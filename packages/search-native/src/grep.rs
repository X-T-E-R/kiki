use std::fs::File;
use std::io::{self, Read};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use encoding_rs_io::DecodeReaderBytesBuilder;
use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkContext, SinkMatch};
use ignore::overrides::OverrideBuilder;
use ignore::types::TypesBuilder;
use ignore::{WalkBuilder, WalkState};
use napi_derive::napi;

use crate::{
    format_entry_path, is_vcs_dir_name, metadata_mtime_parts, normalize_display_root,
    path_has_vcs_component, resolve_threads, resolve_vcs_dirs, to_walk_path, CancelState,
    CancellableReader, CANCEL_ERR_MSG, DEFAULT_MAX_OUTPUT_BYTES,
};

const DEFAULT_PARALLEL_BUFFER_BYTES: usize = 8 * 1024 * 1024;
const LINE_BUFFER_BYTES: usize = 64 * 1024;
const MAX_MULTILINE_LOOKAHEAD_BYTES: usize = 64 * 1024;

#[napi(object)]
pub struct NativeGrepOptions {
    pub root: String,
    pub pattern: String,
    pub literal: Option<bool>,
    pub case_insensitive: Option<bool>,
    pub multiline: Option<bool>,
    pub output_mode: Option<String>,
    pub line_numbers: Option<bool>,
    pub after_context: Option<u32>,
    pub before_context: Option<u32>,
    pub context: Option<u32>,
    pub glob: Option<String>,
    pub file_type: Option<String>,
    pub include_ignored: Option<bool>,
    pub exclude_globs: Option<Vec<String>>,
    pub vcs_dirs: Option<Vec<String>>,
    pub candidates: Option<Vec<String>>,
    pub timeout_ms: Option<u32>,
    pub max_output_bytes: Option<u32>,
    pub max_heap_bytes: Option<u32>,
    pub threads: Option<u32>,
}

#[napi(object)]
pub struct NativeGrepFileMatch {
    pub path: String,
    pub mtime_secs: f64,
}

#[napi(object)]
pub struct NativeGrepCountMatch {
    pub path: String,
    pub count: f64,
}

#[napi(object)]
pub struct NativeGrepContentRecord {
    pub kind: String,
    pub path: Option<String>,
    pub line_number: Option<f64>,
    pub text: Option<String>,
}

#[napi(object)]
pub struct NativeGrepResult {
    pub aborted: bool,
    pub timed_out: bool,
    pub buffer_truncated: bool,
    pub heap_limit_exceeded: Option<bool>,
    pub error: Option<String>,
    pub stderr: Option<String>,
    pub files: Option<Vec<NativeGrepFileMatch>>,
    pub counts: Option<Vec<NativeGrepCountMatch>>,
    pub matches: Option<Vec<NativeGrepContentRecord>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OutputMode {
    FilesWithMatches,
    Content,
    CountMatches,
}

impl OutputMode {
    fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw.unwrap_or("files_with_matches") {
            "files_with_matches" => Ok(Self::FilesWithMatches),
            "content" => Ok(Self::Content),
            "count_matches" => Ok(Self::CountMatches),
            other => Err(format!("Unsupported output_mode: {other}")),
        }
    }
}

fn error_result(message: String) -> NativeGrepResult {
    NativeGrepResult {
        aborted: false,
        timed_out: false,
        buffer_truncated: false,
        heap_limit_exceeded: None,
        error: Some(message),
        stderr: None,
        files: None,
        counts: None,
        matches: None,
    }
}

fn build_searcher(
    mode: OutputMode,
    multiline: bool,
    line_numbers: bool,
    before_context: usize,
    after_context: usize,
    explicit_single_file: bool,
    heap_limit: Option<usize>,
) -> Searcher {
    let mut sb = SearcherBuilder::new();
    sb.bom_sniffing(true);
    sb.heap_limit(heap_limit.map(|limit| limit.min(LINE_BUFFER_BYTES)));
    sb.multi_line(multiline);
    sb.binary_detection(if explicit_single_file {
        BinaryDetection::convert(b'\x00')
    } else {
        BinaryDetection::quit(b'\x00')
    });
    match mode {
        OutputMode::Content => {
            sb.line_number(line_numbers);
            sb.before_context(before_context);
            sb.after_context(after_context);
        }
        OutputMode::FilesWithMatches | OutputMode::CountMatches => {
            sb.line_number(false);
            sb.before_context(0);
            sb.after_context(0);
        }
    }
    sb.build()
}

fn is_control_io_error(err: &io::Error) -> bool {
    err.kind() == io::ErrorKind::Other && err.to_string().contains(CANCEL_ERR_MSG)
}

#[inline]
fn strip_line_ending(mut bytes: &[u8]) -> &[u8] {
    if let Some(rest) = bytes.strip_suffix(b"\n") {
        bytes = rest;
    }
    if let Some(rest) = bytes.strip_suffix(b"\r") {
        bytes = rest;
    }
    bytes
}

struct QuietSink {
    matched: bool,
}

impl Sink for QuietSink {
    type Error = io::Error;

    fn matched(&mut self, _searcher: &Searcher, _mat: &SinkMatch<'_>) -> Result<bool, io::Error> {
        self.matched = true;
        Ok(false)
    }
}

struct CountMatchesSink<'m> {
    matcher: &'m RegexMatcher,
    cancel: &'m CancelState,
    count: u64,
}

impl Sink for CountMatchesSink<'_> {
    type Error = io::Error;

    fn begin(&mut self, _searcher: &Searcher) -> Result<bool, io::Error> {
        Ok(!self.cancel.is_stopped_fast())
    }

    fn matched(&mut self, searcher: &Searcher, mat: &SinkMatch<'_>) -> Result<bool, io::Error> {
        if self.cancel.is_stopped_fast() {
            return Ok(false);
        }
        let buf = mat.buffer();
        let range = mat.bytes_range_in_buffer();
        let is_multi_line = searcher.multi_line_with_matcher(self.matcher);
        let mut found = 0u64;
        let mut aborted_mid_line = false;
        if is_multi_line {
            let limit = range
                .end
                .saturating_add(MAX_MULTILINE_LOOKAHEAD_BYTES)
                .min(buf.len());
            self.matcher
                .find_iter_at(&buf[..limit], range.start, |m| {
                    if m.start() >= range.end {
                        return false;
                    }
                    found += 1;
                    if (found & 4095) == 0 && self.cancel.is_stopped_fast() {
                        aborted_mid_line = true;
                        return false;
                    }
                    true
                })
                .map_err(|err| io::Error::new(io::ErrorKind::Other, err.to_string()))?;
        } else {
            let mut end = range.end;
            let lineterm = searcher.line_terminator();
            if lineterm.is_suffix(&buf[range.start..end]) {
                end -= 1;
                if lineterm.is_crlf() && end > range.start && buf[end - 1] == b'\r' {
                    end -= 1;
                }
            }
            self.matcher
                .find_iter(&buf[range.start..end], |_| {
                    found += 1;
                    if (found & 4095) == 0 && self.cancel.is_stopped_fast() {
                        aborted_mid_line = true;
                        return false;
                    }
                    true
                })
                .map_err(|err| io::Error::new(io::ErrorKind::Other, err.to_string()))?;
        }
        self.count += found;
        Ok(!aborted_mid_line)
    }
}

struct ContentSink<'a> {
    walk_root: &'a Path,
    display_root: &'a str,
    file_path: &'a Path,
    display_path: Option<String>,
    cancel: &'a CancelState,
    remaining_budget: Option<usize>,
    line_limit: Option<usize>,
    used_bytes: usize,
    records: Vec<NativeGrepContentRecord>,
}

impl<'a> ContentSink<'a> {
    fn new(
        walk_root: &'a Path,
        display_root: &'a str,
        file_path: &'a Path,
        cancel: &'a CancelState,
        collector: &SharedCollector,
    ) -> Self {
        Self {
            walk_root,
            display_root,
            file_path,
            display_path: None,
            cancel,
            remaining_budget: collector.remaining_budget(),
            line_limit: collector.parallel_limit.map(|_| LINE_BUFFER_BYTES),
            used_bytes: 0,
            records: Vec::new(),
        }
    }

    fn resolve_display_path(&mut self) -> &str {
        self.display_path
            .get_or_insert_with(|| format_entry_path(self.walk_root, self.display_root, self.file_path))
    }

    fn push_line(&mut self, kind: &str, line_number: Option<u64>, raw: &[u8]) -> io::Result<bool> {
        if self.cancel.is_stopped_fast() {
            return Ok(false);
        }
        let raw = strip_line_ending(raw);
        if self.line_limit.is_some_and(|limit| raw.len() > limit) {
            return Err(io::ErrorKind::OutOfMemory.into());
        }
        let path_str = self.resolve_display_path().to_owned();
        let remaining = self
            .remaining_budget
            .unwrap_or(usize::MAX)
            .saturating_sub(self.used_bytes)
            .saturating_sub(path_str.len() + 12);
        if raw.len() > remaining {
            self.cancel.mark_truncated();
            return Ok(false);
        }
        let text = String::from_utf8_lossy(raw);
        let cost = path_str.len() + text.len() + 12;
        if self
            .remaining_budget
            .is_some_and(|budget| self.used_bytes.saturating_add(cost) > budget)
        {
            self.cancel.mark_truncated();
            return Ok(false);
        }
        self.records
            .try_reserve(1)
            .map_err(|_| io::ErrorKind::OutOfMemory)?;
        let text = match text {
            std::borrow::Cow::Borrowed(s) => {
                let mut owned = String::new();
                owned
                    .try_reserve_exact(s.len())
                    .map_err(|_| io::ErrorKind::OutOfMemory)?;
                owned.push_str(s);
                owned
            }
            std::borrow::Cow::Owned(s) => s,
        };
        self.used_bytes += cost;
        self.records.push(NativeGrepContentRecord {
            kind: kind.to_owned(),
            path: Some(path_str),
            line_number: line_number.map(|n| n as f64),
            text: Some(text),
        });
        Ok(true)
    }
}

impl Sink for ContentSink<'_> {
    type Error = io::Error;

    fn begin(&mut self, _searcher: &Searcher) -> Result<bool, io::Error> {
        Ok(!self.cancel.is_stopped_fast())
    }

    fn matched(&mut self, _searcher: &Searcher, mat: &SinkMatch<'_>) -> Result<bool, io::Error> {
        let base_line = mat.line_number();
        for (idx, line) in mat.lines().enumerate() {
            let line_no = base_line.map(|n| n + idx as u64);
            if !self.push_line("match", line_no, line)? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn context(
        &mut self,
        _searcher: &Searcher,
        context: &SinkContext<'_>,
    ) -> Result<bool, io::Error> {
        self.push_line("context", context.line_number(), context.bytes())
    }

    fn context_break(&mut self, _searcher: &Searcher) -> Result<bool, io::Error> {
        if self.cancel.is_stopped_fast() {
            return Ok(false);
        }
        if let Some(budget) = self.remaining_budget {
            if self.used_bytes.saturating_add(3) > budget {
                self.cancel.mark_truncated();
                return Ok(false);
            }
        }
        self.records
            .try_reserve(1)
            .map_err(|_| io::ErrorKind::OutOfMemory)?;
        self.used_bytes += 3;
        self.records.push(NativeGrepContentRecord {
            kind: "separator".to_owned(),
            path: None,
            line_number: None,
            text: None,
        });
        Ok(true)
    }
}

struct SharedCollector {
    mode: OutputMode,
    has_context: bool,
    max_output_bytes: Option<usize>,
    parallel_limit: Option<usize>,
    heap_limit_exceeded: AtomicBool,
    written_bytes: AtomicUsize,
    files: Mutex<Vec<(String, u64)>>,
    counts: Mutex<Vec<(String, u64)>>,
    file_matches: Mutex<Vec<(String, Vec<NativeGrepContentRecord>)>>,
    stderr: Mutex<Vec<String>>,
}

impl SharedCollector {
    fn new(
        mode: OutputMode,
        has_context: bool,
        max_output_bytes: Option<usize>,
        parallel_limit: Option<usize>,
    ) -> Self {
        Self {
            mode,
            has_context,
            max_output_bytes,
            parallel_limit,
            heap_limit_exceeded: AtomicBool::new(false),
            written_bytes: AtomicUsize::new(0),
            files: Mutex::new(Vec::new()),
            counts: Mutex::new(Vec::new()),
            file_matches: Mutex::new(Vec::new()),
            stderr: Mutex::new(Vec::new()),
        }
    }

    fn remaining_budget(&self) -> Option<usize> {
        self.max_output_bytes
            .map(|limit| limit.saturating_sub(self.written_bytes.load(Ordering::Relaxed)))
    }

    fn record_file(&self, path: String, mtime_secs: u64, cancel: &CancelState) {
        if let Some(limit) = self.max_output_bytes {
            let cost = path.len() + 1;
            let prev = self.written_bytes.fetch_add(cost, Ordering::Relaxed);
            if prev.saturating_add(cost) > limit {
                cancel.mark_truncated();
                return;
            }
        }
        if let Ok(mut guard) = self.files.lock() {
            guard.push((path, mtime_secs));
        }
    }

    fn record_count(&self, path: String, count: u64, cancel: &CancelState) {
        if let Some(limit) = self.max_output_bytes {
            let cost = path.len() + 16;
            let prev = self.written_bytes.fetch_add(cost, Ordering::Relaxed);
            if prev.saturating_add(cost) > limit {
                cancel.mark_truncated();
                return;
            }
        }
        if let Ok(mut guard) = self.counts.lock() {
            guard.push((path, count));
        }
    }

    fn append_matches(
        &self,
        file_key: String,
        mut records: Vec<NativeGrepContentRecord>,
        used_bytes: usize,
        cancel: &CancelState,
    ) {
        if self.heap_limit_exceeded.load(Ordering::Relaxed) {
            return;
        }
        let Ok(mut guard) = self.file_matches.lock() else {
            return;
        };
        if guard.try_reserve(1).is_err() {
            self.heap_limit_exceeded.store(true, Ordering::Relaxed);
            cancel.mark_truncated();
            return;
        }
        let Some(limit) = self.max_output_bytes else {
            guard.push((file_key, records));
            return;
        };
        let current = self.written_bytes.load(Ordering::Relaxed);
        let sep_cost = if self.has_context && !guard.is_empty() { 3 } else { 0 };
        if current.saturating_add(sep_cost) >= limit {
            cancel.mark_truncated();
            return;
        }
        let mut total = current + sep_cost;
        if total.saturating_add(used_bytes) <= limit {
            guard.push((file_key, records));
            self.written_bytes.store(total + used_bytes, Ordering::Relaxed);
            return;
        }
        let mut kept = 0;
        for rec in &records {
            let cost = rec.path.as_ref().map_or(0, String::len)
                + rec.text.as_ref().map_or(0, String::len)
                + 12;
            if total.saturating_add(cost) > limit {
                cancel.mark_truncated();
                break;
            }
            total += cost;
            kept += 1;
        }
        if kept > 0 {
            records.truncate(kept);
            guard.push((file_key, records));
        }
        self.written_bytes.store(total, Ordering::Relaxed);
    }

    fn record_stderr(&self, message: String) {
        if let Ok(mut guard) = self.stderr.lock() {
            if guard.len() < 64 {
                guard.push(message);
            }
        }
    }
}

static MULTILINE_BYTES: AtomicUsize = AtomicUsize::new(0);

struct MultilineLease(usize);

impl MultilineLease {
    fn acquire(bytes: usize, limit: usize) -> io::Result<Self> {
        MULTILINE_BYTES
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |used| {
                used.checked_add(bytes).filter(|&total| total <= limit)
            })
            .map(|_| Self(bytes))
            .map_err(|_| io::ErrorKind::OutOfMemory.into())
    }
}

impl Drop for MultilineLease {
    fn drop(&mut self) {
        MULTILINE_BYTES.fetch_sub(self.0, Ordering::Relaxed);
    }
}

fn has_bom(prefix: &[u8]) -> bool {
    prefix.starts_with(b"\xff\xfe")
        || prefix.starts_with(b"\xfe\xff")
        || prefix.starts_with(b"\xef\xbb\xbf")
}

fn run_search_sink<S: Sink<Error = io::Error>>(
    searcher: &mut Searcher,
    matcher: &RegexMatcher,
    file: File,
    collector: &SharedCollector,
    cancel: &CancelState,
    sink: &mut S,
) -> Result<(), io::Error> {
    let result = if searcher.multi_line_with_matcher(matcher) {
        search_multiline(
            searcher,
            matcher,
            &file,
            collector.parallel_limit,
            cancel,
            sink,
        )
    } else {
        searcher.search_reader(matcher, CancellableReader::new(file, cancel), sink)
    };
    if result.as_ref().is_err_and(|err| {
        err.kind() == io::ErrorKind::OutOfMemory
            || (err.kind() == io::ErrorKind::Other
                && err.to_string().starts_with("configured allocation limit ("))
    }) {
        collector.heap_limit_exceeded.store(true, Ordering::Relaxed);
        cancel.mark_truncated();
        return Ok(());
    }
    result
}

fn search_multiline<S: Sink<Error = io::Error>>(
    searcher: &mut Searcher,
    matcher: &RegexMatcher,
    file: &File,
    limit: Option<usize>,
    cancel: &CancelState,
    sink: &mut S,
) -> io::Result<()> {
    use io::ErrorKind::OutOfMemory;

    let mut reader = CancellableReader::new(file, cancel);
    let length = file.metadata()?.len();
    let probe_size = length
        .saturating_add(1)
        .min(limit.unwrap_or(usize::MAX).min(LINE_BUFFER_BYTES) as u64)
        as usize;
    let _probe = limit
        .map(|max| MultilineLease::acquire(probe_size, max))
        .transpose()?;
    let mut prefix = Vec::new();
    prefix
        .try_reserve_exact(probe_size)
        .map_err(|_| OutOfMemory)?;
    reader
        .by_ref()
        .take(probe_size as u64)
        .read_to_end(&mut prefix)?;
    let bom = has_bom(&prefix);
    if searcher.binary_detection().quit_byte().is_some() && !bom && prefix.contains(&0) {
        return Ok(());
    }
    let Some(limit) = limit else {
        return searcher.search_reader(matcher, prefix.as_slice().chain(reader), sink);
    };
    if prefix.len() >= limit {
        return Err(OutOfMemory.into());
    }
    if prefix.len() < probe_size && !bom {
        return searcher.search_slice(matcher, &prefix, sink);
    }
    if length >= limit as u64 {
        return Err(OutOfMemory.into());
    }
    let length = length as usize;
    let capacity = limit.min(if bom { length * 2 + 1 } else { length + 1 });
    let extra = capacity
        .checked_sub(if bom { 0 } else { prefix.len() })
        .ok_or(OutOfMemory)?;
    let _lease = MultilineLease::acquire(extra, limit)?;
    let mut bytes = if bom {
        Vec::new()
    } else {
        std::mem::take(&mut prefix)
    };
    bytes.try_reserve_exact(extra).map_err(|_| OutOfMemory)?;
    if bom {
        DecodeReaderBytesBuilder::new()
            .utf8_passthru(true)
            .strip_bom(true)
            .build(prefix.as_slice().chain(reader))
            .take(extra as u64)
            .read_to_end(&mut bytes)?;
    } else {
        reader.take(extra as u64).read_to_end(&mut bytes)?;
    }
    if bytes.len() == capacity || has_bom(&bytes) {
        return Err(OutOfMemory.into());
    }
    searcher.search_slice(matcher, &bytes, sink)
}

fn search_one_file(
    searcher: &mut Searcher,
    matcher: &RegexMatcher,
    walk_root: &Path,
    display_root: &str,
    file_path: &Path,
    entry: Option<&ignore::DirEntry>,
    collector: &SharedCollector,
    cancel: &CancelState,
) {
    if cancel.is_stopped_fast() {
        return;
    }
    let file = match File::open(file_path) {
        Ok(f) => f,
        Err(err) => {
            let disp = format_entry_path(walk_root, display_root, file_path);
            collector.record_stderr(format!("{disp}: {err}"));
            return;
        }
    };
    match collector.mode {
        OutputMode::FilesWithMatches => {
            let mut sink = QuietSink { matched: false };
            match run_search_sink(searcher, matcher, file, collector, cancel, &mut sink) {
                Ok(()) => {
                    if sink.matched {
                        let mtime_secs = if let Some(e) = entry {
                            e.metadata()
                                .ok()
                                .map(|md| metadata_mtime_parts(Some(&md)).0)
                                .unwrap_or(0)
                        } else {
                            std::fs::metadata(file_path)
                                .ok()
                                .map(|md| metadata_mtime_parts(Some(&md)).0)
                                .unwrap_or(0)
                        };
                        let disp = format_entry_path(walk_root, display_root, file_path);
                        collector.record_file(disp, mtime_secs, cancel);
                    }
                }
                Err(err) if is_control_io_error(&err) => {}
                Err(err) => {
                    let disp = format_entry_path(walk_root, display_root, file_path);
                    collector.record_stderr(format!("{disp}: {err}"));
                }
            }
        }
        OutputMode::CountMatches => {
            let mut sink = CountMatchesSink {
                matcher,
                cancel,
                count: 0,
            };
            match run_search_sink(searcher, matcher, file, collector, cancel, &mut sink) {
                Ok(()) => {
                    if sink.count > 0 && !cancel.is_cancelled() {
                        let disp = format_entry_path(walk_root, display_root, file_path);
                        collector.record_count(disp, sink.count, cancel);
                    }
                }
                Err(err) if is_control_io_error(&err) => {}
                Err(err) => {
                    let disp = format_entry_path(walk_root, display_root, file_path);
                    collector.record_stderr(format!("{disp}: {err}"));
                }
            }
        }
        OutputMode::Content => {
            let mut sink = ContentSink::new(walk_root, display_root, file_path, cancel, collector);
            if sink.remaining_budget == Some(0) {
                cancel.mark_truncated();
                return;
            }
            match run_search_sink(searcher, matcher, file, collector, cancel, &mut sink) {
                Ok(()) => {
                    if !cancel.is_cancelled() && !sink.records.is_empty() {
                        let key = sink.resolve_display_path().to_owned();
                        collector.append_matches(key, sink.records, sink.used_bytes, cancel);
                    }
                }
                Err(err) if is_control_io_error(&err) => {
                    if !cancel.is_cancelled() && !sink.records.is_empty() {
                        let key = sink.resolve_display_path().to_owned();
                        collector.append_matches(key, sink.records, sink.used_bytes, cancel);
                    }
                }
                Err(err) => {
                    let disp = format_entry_path(walk_root, display_root, file_path);
                    collector.record_stderr(format!("{disp}: {err}"));
                }
            }
        }
    }
}

pub(crate) fn execute_grep(
    options: &NativeGrepOptions,
    cancelled: Arc<AtomicBool>,
) -> NativeGrepResult {
    let cancel = CancelState::new(cancelled, options.timeout_ms);
    if cancel.is_cancelled() {
        return NativeGrepResult {
            aborted: true,
            timed_out: false,
            buffer_truncated: false,
            heap_limit_exceeded: None,
            error: None,
            stderr: None,
            files: None,
            counts: None,
            matches: None,
        };
    }

    let mode = match OutputMode::parse(options.output_mode.as_deref()) {
        Ok(m) => m,
        Err(msg) => return error_result(msg),
    };
    let literal = options.literal.unwrap_or(false);
    let case_insensitive = options.case_insensitive.unwrap_or(false);
    let multiline = options.multiline.unwrap_or(false);
    let line_numbers = options.line_numbers.unwrap_or(true);
    let (before_context, after_context) = if mode == OutputMode::Content {
        match options.context {
            Some(c) => (c as usize, c as usize),
            None => (
                options.before_context.unwrap_or(0) as usize,
                options.after_context.unwrap_or(0) as usize,
            ),
        }
    } else {
        (0, 0)
    };
    let has_context = before_context > 0 || after_context > 0;
    let max_output_bytes = match options.max_output_bytes {
        Some(0) => None,
        Some(v) => Some(v as usize),
        None => Some(DEFAULT_MAX_OUTPUT_BYTES),
    };

    let mut matcher_builder = RegexMatcherBuilder::new();
    matcher_builder
        .case_insensitive(case_insensitive)
        .fixed_strings(literal)
        .multi_line(true)
        .dot_matches_new_line(multiline)
        .line_terminator(if multiline { None } else { Some(b'\n') });
    let matcher = match matcher_builder.build(&options.pattern) {
        Ok(m) => Arc::new(m),
        Err(err) => return error_result(format!("regex parse error:\nerror: {err}")),
    };

    let walk_root = to_walk_path(&options.root);
    let display_root = normalize_display_root(&options.root);

    let vcs_dirs = Arc::new(resolve_vcs_dirs(options.vcs_dirs.clone()));
    let mut overrides_builder = OverrideBuilder::new(&walk_root);
    for dir in vcs_dirs.iter() {
        if let Err(err) = overrides_builder.add(&format!("!{dir}")) {
            return error_result(format!("error: invalid vcs glob {dir}: {err}"));
        }
    }
    if let Some(glob) = &options.glob {
        if let Err(err) = overrides_builder.add(glob) {
            return error_result(format!("error: invalid glob '{glob}': {err}"));
        }
    }
    if let Some(excludes) = &options.exclude_globs {
        for excl in excludes {
            let pat = if excl.starts_with('!') {
                excl.clone()
            } else {
                format!("!{excl}")
            };
            if let Err(err) = overrides_builder.add(&pat) {
                return error_result(format!("error: invalid exclude glob '{excl}': {err}"));
            }
        }
    }
    let overrides = match overrides_builder.build() {
        Ok(o) => o,
        Err(err) => return error_result(format!("error: invalid glob overrides: {err}")),
    };

    let types = if let Some(ref file_type) = options.file_type {
        let mut tb = TypesBuilder::new();
        tb.add_defaults();
        tb.select(file_type);
        match tb.build() {
            Ok(t) => Some(t),
            Err(err) => return error_result(format!("error: {err}")),
        }
    } else {
        None
    };

    let root_meta = match std::fs::metadata(&walk_root) {
        Ok(m) => m,
        Err(err) => return error_result(format!("{}: {err}", options.root)),
    };

    let parallel_limit = match options.max_heap_bytes {
        None => Some(DEFAULT_PARALLEL_BUFFER_BYTES),
        Some(0) => None,
        Some(bytes) => Some(bytes as usize),
    };
    let collector = Arc::new(SharedCollector::new(
        mode,
        has_context,
        max_output_bytes,
        parallel_limit,
    ));

    if path_has_vcs_component(&walk_root, &vcs_dirs) {
        return finalize_grep(collector, cancel, mode);
    }

    if root_meta.is_file() {
        let mut searcher = build_searcher(
            mode,
            multiline,
            line_numbers,
            before_context,
            after_context,
            true,
            parallel_limit,
        );
        search_one_file(
            &mut searcher,
            &matcher,
            &walk_root,
            &display_root,
            &walk_root,
            None,
            &collector,
            &cancel,
        );
        return finalize_grep(collector, cancel, mode);
    }

    if let Some(candidates) = &options.candidates {
        let filtered_candidates: Vec<&String> = candidates
            .iter()
            .filter(|rel| !path_has_vcs_component(Path::new(rel.as_str()), &vcs_dirs))
            .collect();
        let threads = resolve_threads(options.threads).min(filtered_candidates.len().max(1));
        if threads <= 1 || filtered_candidates.len() <= 8 {
            let mut searcher = build_searcher(
                mode,
                multiline,
                line_numbers,
                before_context,
                after_context,
                false,
                parallel_limit,
            );
            for (i, rel) in filtered_candidates.iter().enumerate() {
                if cancel.is_stopped_fast() || ((i & 63) == 63 && cancel.poll_deadline()) {
                    break;
                }
                let abs = walk_root.join(rel);
                search_one_file(
                    &mut searcher,
                    &matcher,
                    &walk_root,
                    &display_root,
                    &abs,
                    None,
                    &collector,
                    &cancel,
                );
            }
        } else {
            let next_idx = AtomicUsize::new(0);
            std::thread::scope(|scope| {
                for _ in 0..threads {
                    let matcher = Arc::clone(&matcher);
                    let collector = Arc::clone(&collector);
                    let cancel = cancel.clone();
                    let walk_root = &walk_root;
                    let display_root = &display_root;
                    let next_idx = &next_idx;
                    let filtered_candidates = &filtered_candidates;
                    scope.spawn(move || {
                        let mut searcher = build_searcher(
                            mode,
                            multiline,
                            line_numbers,
                            before_context,
                            after_context,
                            false,
                            parallel_limit,
                        );
                        let mut ops: u32 = 0;
                        loop {
                            if cancel.is_stopped_fast() {
                                break;
                            }
                            let tick = ops;
                            ops = tick.wrapping_add(1);
                            if (tick & 63) == 63 && cancel.poll_deadline() {
                                break;
                            }
                            let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                            let Some(rel) = filtered_candidates.get(idx) else {
                                break;
                            };
                            let abs = walk_root.join(rel);
                            search_one_file(
                                &mut searcher,
                                &matcher,
                                walk_root,
                                display_root,
                                &abs,
                                None,
                                &collector,
                                &cancel,
                            );
                        }
                    });
                }
            });
        }
        return finalize_grep(collector, cancel, mode);
    }

    let include_ignored = options.include_ignored.unwrap_or(false);
    let mut wb = WalkBuilder::new(&walk_root);
    wb.hidden(false)
        .threads(resolve_threads(options.threads))
        .overrides(overrides);
    if include_ignored {
        wb.ignore(false)
            .git_ignore(false)
            .git_global(false)
            .git_exclude(false)
            .parents(false);
    } else {
        wb.standard_filters(true)
            .hidden(false)
            .add_custom_ignore_filename(".rgignore");
    }
    if let Some(t) = types {
        wb.types(t);
    }
    let vcs_filter = Arc::clone(&vcs_dirs);
    wb.filter_entry(move |entry| {
        if entry.depth() > 0 && is_vcs_dir_name(entry.file_name(), &vcs_filter) {
            return false;
        }
        true
    });

    let walk_root_arc = Arc::new(walk_root);
    let display_root_arc = Arc::new(display_root);
    wb.build_parallel().run(|| {
        let matcher = Arc::clone(&matcher);
        let collector = Arc::clone(&collector);
        let cancel = cancel.clone();
        let walk_root = Arc::clone(&walk_root_arc);
        let display_root = Arc::clone(&display_root_arc);
        let mut searcher = build_searcher(
            mode,
            multiline,
            line_numbers,
            before_context,
            after_context,
            false,
            parallel_limit,
        );
        let mut ops: u32 = 0;
        Box::new(move |entry_res| {
            if cancel.is_stopped_fast() {
                return WalkState::Quit;
            }
            let tick = ops;
            ops = tick.wrapping_add(1);
            if (tick & 63) == 63 && cancel.poll_deadline() {
                return WalkState::Quit;
            }
            let entry = match entry_res {
                Ok(e) => e,
                Err(err) => {
                    collector.record_stderr(err.to_string());
                    return WalkState::Continue;
                }
            };
            if entry.depth() == 0 {
                return WalkState::Continue;
            }
            if !entry.file_type().map_or(false, |ft| ft.is_file()) {
                return WalkState::Continue;
            }
            search_one_file(
                &mut searcher,
                &matcher,
                &walk_root,
                &display_root,
                entry.path(),
                Some(&entry),
                &collector,
                &cancel,
            );
            if cancel.is_stopped_fast() {
                WalkState::Quit
            } else {
                WalkState::Continue
            }
        })
    });

    finalize_grep(collector, cancel, mode)
}

fn finalize_grep(
    collector: Arc<SharedCollector>,
    cancel: CancelState,
    mode: OutputMode,
) -> NativeGrepResult {
    let aborted = cancel.is_cancelled();
    let timed_out = !aborted && cancel.is_timed_out();
    let buffer_truncated = !aborted && cancel.is_truncated();

    if aborted {
        return NativeGrepResult {
            aborted: true,
            timed_out: false,
            buffer_truncated: false,
            heap_limit_exceeded: None,
            error: None,
            stderr: None,
            files: None,
            counts: None,
            matches: None,
        };
    }

    let heap_limit_exceeded = collector
        .heap_limit_exceeded
        .load(Ordering::Relaxed)
        .then_some(true);
    let stderr = collector
        .stderr
        .lock()
        .ok()
        .and_then(|g| if g.is_empty() { None } else { Some(g.join("\n")) });

    match mode {
        OutputMode::FilesWithMatches => {
            let mut items = collector
                .files
                .lock()
                .map(|mut g| std::mem::take(&mut *g))
                .unwrap_or_default();
            if !timed_out {
                items.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            }
            let files = items
                .into_iter()
                .map(|(path, mtime_secs)| NativeGrepFileMatch {
                    path,
                    mtime_secs: mtime_secs as f64,
                })
                .collect();
            NativeGrepResult {
                aborted: false,
                timed_out,
                buffer_truncated,
                heap_limit_exceeded,
                error: None,
                stderr,
                files: Some(files),
                counts: None,
                matches: None,
            }
        }
        OutputMode::CountMatches => {
            let mut items = collector
                .counts
                .lock()
                .map(|mut g| std::mem::take(&mut *g))
                .unwrap_or_default();
            items.sort_by(|a, b| a.0.cmp(&b.0));
            let counts = items
                .into_iter()
                .map(|(path, count)| NativeGrepCountMatch {
                    path,
                    count: count as f64,
                })
                .collect();
            NativeGrepResult {
                aborted: false,
                timed_out,
                buffer_truncated,
                heap_limit_exceeded,
                error: None,
                stderr,
                files: None,
                counts: Some(counts),
                matches: None,
            }
        }
        OutputMode::Content => {
            let mut file_groups = collector
                .file_matches
                .lock()
                .map(|mut g| std::mem::take(&mut *g))
                .unwrap_or_default();
            file_groups.sort_unstable_by(|a, b| a.0.cmp(&b.0));
            let total_records: usize = file_groups.iter().map(|(_, recs)| recs.len()).sum();
            let sep_count = if collector.has_context && file_groups.len() > 1 {
                file_groups.len() - 1
            } else {
                0
            };
            let mut matches = Vec::new();
            let exhausted = heap_limit_exceeded.is_some()
                || matches
                    .try_reserve_exact(total_records + sep_count)
                    .is_err();
            if !exhausted {
                for (idx, (_, mut recs)) in file_groups.into_iter().enumerate() {
                    if collector.has_context && idx > 0 {
                        matches.push(NativeGrepContentRecord {
                            kind: "separator".to_owned(),
                            path: None,
                            line_number: None,
                            text: None,
                        });
                    }
                    matches.append(&mut recs);
                }
            }
            NativeGrepResult {
                aborted: false,
                timed_out,
                buffer_truncated: buffer_truncated || exhausted,
                heap_limit_exceeded: exhausted.then_some(true),
                error: None,
                stderr,
                files: None,
                counts: None,
                matches: Some(matches),
            }
        }
    }
}
