mod glob;
mod grep;

use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Result, Task};
use napi_derive::napi;

pub(crate) const DEFAULT_TIMEOUT_MS: u64 = 20_000;
pub(crate) const DEFAULT_MAX_OUTPUT_BYTES: usize = 10 * 1024 * 1024;
pub(crate) const CANCEL_ERR_MSG: &str = "__kiki_search_cancelled__";
pub(crate) const DEFAULT_VCS_DIRS: &[&str] = &[".git", ".svn", ".hg", ".bzr", ".jj", ".sl"];

#[napi]
pub struct SearchCancelToken {
    cancelled: Arc<AtomicBool>,
}

#[napi]
impl SearchCancelToken {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
        }
    }

    #[napi]
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    pub(crate) fn shared(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.cancelled)
    }
}

#[derive(Clone)]
pub(crate) struct CancelState {
    cancelled: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
    timed_out: Arc<AtomicBool>,
    truncated: Arc<AtomicBool>,
    deadline: Option<Instant>,
}

impl CancelState {
    pub(crate) fn new(cancelled: Arc<AtomicBool>, timeout_ms: Option<u32>) -> Self {
        let timeout = match timeout_ms {
            Some(0) => None,
            Some(ms) => Some(Duration::from_millis(u64::from(ms))),
            None => Some(Duration::from_millis(DEFAULT_TIMEOUT_MS)),
        };
        Self {
            cancelled,
            stopped: Arc::new(AtomicBool::new(false)),
            timed_out: Arc::new(AtomicBool::new(false)),
            truncated: Arc::new(AtomicBool::new(false)),
            deadline: timeout.map(|d| Instant::now() + d),
        }
    }

    #[inline]
    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    #[inline]
    pub(crate) fn poll_deadline(&self) -> bool {
        if self.timed_out.load(Ordering::Relaxed) {
            return true;
        }
        if let Some(deadline) = self.deadline {
            if Instant::now() >= deadline {
                self.timed_out.store(true, Ordering::Relaxed);
                self.stopped.store(true, Ordering::Relaxed);
                return true;
            }
        }
        false
    }

    #[inline]
    pub(crate) fn is_timed_out(&self) -> bool {
        self.poll_deadline()
    }

    #[inline]
    pub(crate) fn is_truncated(&self) -> bool {
        self.truncated.load(Ordering::Relaxed)
    }

    #[inline]
    pub(crate) fn mark_truncated(&self) {
        self.truncated.store(true, Ordering::Release);
        self.stopped.store(true, Ordering::Release);
    }

    #[inline]
    pub(crate) fn is_stopped_fast(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed) || self.stopped.load(Ordering::Relaxed)
    }
}

pub(crate) struct CancellableReader<'a, R> {
    inner: R,
    cancel: &'a CancelState,
    reads: u32,
}

impl<'a, R> CancellableReader<'a, R> {
    pub(crate) fn new(inner: R, cancel: &'a CancelState) -> Self {
        Self {
            inner,
            cancel,
            reads: 0,
        }
    }
}

impl<R: Read> Read for CancellableReader<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.cancel.is_stopped_fast() {
            return Err(io::Error::new(io::ErrorKind::Other, CANCEL_ERR_MSG));
        }
        let n = self.reads;
        self.reads = n.wrapping_add(1);
        if (n & 15) == 15 && self.cancel.poll_deadline() {
            return Err(io::Error::new(io::ErrorKind::Other, CANCEL_ERR_MSG));
        }
        self.inner.read(buf)
    }
}

pub(crate) fn resolve_threads(requested: Option<u32>) -> usize {
    match requested {
        Some(n) if n > 0 => n as usize,
        _ => std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4),
    }
}

pub(crate) fn to_walk_path(root: &str) -> PathBuf {
    #[cfg(windows)]
    {
        let normalized = root.replace('/', "\\");
        if normalized.len() >= 240
            && !normalized.starts_with(r"\\?\")
            && !normalized.starts_with(r"\\.\")
        {
            if let Some(unc) = normalized.strip_prefix(r"\\") {
                return PathBuf::from(format!(r"\\?\UNC\{unc}"));
            }
            if normalized.len() >= 3 && normalized.as_bytes()[1] == b':' {
                return PathBuf::from(format!(r"\\?\{normalized}"));
            }
        }
        PathBuf::from(normalized)
    }
    #[cfg(not(windows))]
    {
        PathBuf::from(root)
    }
}

pub(crate) fn normalize_display_root(root: &str) -> String {
    let mut s = root.replace('\\', "/");
    while s.len() > 1 && s.ends_with('/') && !(s.len() == 3 && s.as_bytes()[1] == b':') {
        s.pop();
    }
    s
}

pub(crate) fn format_entry_path(walk_root: &Path, display_root: &str, entry_path: &Path) -> String {
    if let Ok(rel) = entry_path.strip_prefix(walk_root) {
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if rel_str.is_empty() || rel_str == "." {
            return display_root.to_owned();
        }
        let trimmed = rel_str.strip_prefix("./").unwrap_or(&rel_str);
        if display_root.ends_with('/') {
            return format!("{display_root}{trimmed}");
        }
        return format!("{display_root}/{trimmed}");
    }
    let raw = entry_path.to_string_lossy().replace('\\', "/");
    raw.strip_prefix("//?/UNC/")
        .map(|rest| format!("//{rest}"))
        .or_else(|| raw.strip_prefix("//?/").map(str::to_owned))
        .unwrap_or(raw)
}

pub(crate) fn metadata_mtime_parts(metadata: Option<&std::fs::Metadata>) -> (u64, u32) {
    let Some(md) = metadata else {
        return (0, 0);
    };
    let Ok(modified) = md.modified() else {
        return (0, 0);
    };
    system_time_parts(modified)
}

pub(crate) fn system_time_parts(time: SystemTime) -> (u64, u32) {
    match time.duration_since(UNIX_EPOCH) {
        Ok(d) => (d.as_secs(), d.subsec_nanos()),
        Err(_) => (0, 0),
    }
}

pub(crate) fn is_vcs_dir_name(name: &std::ffi::OsStr, vcs_dirs: &[String]) -> bool {
    let Some(s) = name.to_str() else {
        return false;
    };
    #[cfg(windows)]
    {
        vcs_dirs.iter().any(|v| v.eq_ignore_ascii_case(s))
    }
    #[cfg(not(windows))]
    {
        vcs_dirs.iter().any(|v| v == s)
    }
}

pub(crate) fn path_has_vcs_component(path: &Path, vcs_dirs: &[String]) -> bool {
    path.components().any(|comp| match comp {
        std::path::Component::Normal(name) => is_vcs_dir_name(name, vcs_dirs),
        _ => false,
    })
}

pub(crate) fn resolve_vcs_dirs(custom: Option<Vec<String>>) -> Vec<String> {
    match custom {
        Some(list) => list,
        None => DEFAULT_VCS_DIRS.iter().map(|s| (*s).to_owned()).collect(),
    }
}

pub use glob::{NativeGlobOptions, NativeGlobResult};
pub use grep::{
    NativeGrepContentRecord, NativeGrepCountMatch, NativeGrepFileMatch, NativeGrepOptions,
    NativeGrepResult,
};

pub struct GrepTask {
    options: NativeGrepOptions,
    cancelled: Arc<AtomicBool>,
}

impl Task for GrepTask {
    type Output = NativeGrepResult;
    type JsValue = NativeGrepResult;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(grep::execute_grep(&self.options, Arc::clone(&self.cancelled)))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn grep_native(
    options: NativeGrepOptions,
    cancel_token: Option<&SearchCancelToken>,
) -> AsyncTask<GrepTask> {
    let cancelled = cancel_token
        .map(SearchCancelToken::shared)
        .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    AsyncTask::new(GrepTask { options, cancelled })
}

pub struct GlobTask {
    options: NativeGlobOptions,
    cancelled: Arc<AtomicBool>,
}

impl Task for GlobTask {
    type Output = NativeGlobResult;
    type JsValue = NativeGlobResult;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(glob::execute_glob(&self.options, Arc::clone(&self.cancelled)))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn glob_native(
    options: NativeGlobOptions,
    cancel_token: Option<&SearchCancelToken>,
) -> AsyncTask<GlobTask> {
    let cancelled = cancel_token
        .map(SearchCancelToken::shared)
        .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    AsyncTask::new(GlobTask { options, cancelled })
}
