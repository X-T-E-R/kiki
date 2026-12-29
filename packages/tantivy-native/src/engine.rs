use std::cmp::{Ordering, Reverse};
use std::collections::{BinaryHeap, HashSet};
use std::fs;
use std::ops::Bound;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant};

use tantivy::collector::{Collector, SegmentCollector};
use tantivy::columnar::{Column, StrColumn};
use tantivy::directory::MmapDirectory;
use tantivy::indexer::IndexWriterOptions;
use tantivy::query::{AllQuery, BooleanQuery, Occur, Query, RangeQuery, TermQuery, TermSetQuery, Weight};
use tantivy::schema::{IndexRecordOption, Value};
use tantivy::store::StoreReader;
use tantivy::{
    DocAddress, DocId, Index, IndexReader, IndexWriter, ReloadPolicy, Score, Searcher,
    SegmentOrdinal, SegmentReader, TantivyDocument, TantivyError, Term, TERMINATED,
};

use crate::schema::{build_schema, index_settings, register_tokenizers, IndexFields, SCHEMA_VERSION};
use crate::tokenizer::{
    encode_token_for_tantivy, is_ascii_ident_char, is_norm_cjk_char, match_history_clauses,
    norm_cjk_query_terms, normalize_literal, original_utf16_anchor, query_terms_for_text,
    sample_trigrams,
};

const DEFAULT_WRITER_HEAP_BYTES: usize = 32 * 1024 * 1024;
const MIN_BUDGET_PER_THREAD_BYTES: usize = 15 * 1024 * 1024;
const SCHEMA_MARKER_FILE: &str = ".kiki-tantivy-schema-v2";
const LEGACY_SCHEMA_MARKER_V1: &str = ".kiki-tantivy-schema-v1";
const MAX_PREFIX_TERMS: usize = 4096;

const STOP_NONE: u8 = 0;
const STOP_DEADLINE: u8 = 1;
const STOP_CAP: u8 = 2;

#[derive(Clone, Copy, Debug)]
pub struct WriterConfig {
    pub heap_bytes: Option<usize>,
    pub writer_threads: Option<usize>,
    pub merge_threads: Option<usize>,
}

#[derive(Clone, Debug)]
pub struct DocInput {
    pub doc_id: String,
    pub session_id: String,
    pub file_key: String,
    pub workspace_id: String,
    pub agent_id: String,
    pub role: String,
    pub session_title: String,
    pub session_identity: String,
    pub time: i64,
    pub turn: Option<i64>,
    pub step_id: Option<String>,
    pub text: String,
}

#[derive(Clone, Debug)]
pub struct SearchQueryInput {
    pub query: String,
    pub mode: String,
    pub op: String,
    pub history_mode: Option<String>,
    pub history_clauses: Vec<(String, bool)>,
    pub session_id: Option<String>,
    pub agent_id: Option<String>,
    pub workspace_id: Option<String>,
    pub role: Option<String>,
    pub include_tool_output: bool,
    pub start_time: Option<i64>,
    pub end_time: Option<i64>,
    pub sort: String,
    pub limit: usize,
    pub boundary_score: Option<f64>,
    pub boundary_time: Option<i64>,
    pub boundary_doc_id: Option<String>,
    pub legacy_skip: Option<usize>,
    pub max_candidates: usize,
    pub deadline_ms: u64,
}

#[derive(Clone, Debug)]
pub struct SearchHitOutput {
    pub doc_id: String,
    pub session_id: String,
    pub workspace_id: String,
    pub session_title: String,
    pub session_identity: String,
    pub agent_id: String,
    pub role: String,
    pub text: String,
    pub time: i64,
    pub turn: Option<i64>,
    pub step_id: Option<String>,
    pub score: f64,
    pub anchor: Option<u32>,
}

#[derive(Clone, Debug)]
pub struct SearchOutput {
    pub hits: Vec<SearchHitOutput>,
    pub has_more: bool,
    pub incomplete: Option<String>,
    pub elapsed_ms: f64,
    pub total_candidates: u32,
}

#[derive(Clone, Debug)]
pub struct IndexStatsOutput {
    pub num_docs: u64,
    pub segment_count: u32,
    pub store_bytes: u64,
}

#[derive(Clone, Debug)]
pub struct CommitOutput {
    pub opstamp: u64,
    pub stats: IndexStatsOutput,
}

struct OpenState {
    dir: PathBuf,
    index: Index,
    reader: IndexReader,
    fields: IndexFields,
    writer: Mutex<Option<IndexWriter>>,
    writer_cfg: WriterConfig,
    read_only: bool,
}

pub struct TantivyEngine {
    state: RwLock<Option<OpenState>>,
}

impl TantivyEngine {
    pub fn open(
        dir: PathBuf,
        writer_cfg: WriterConfig,
        read_only: bool,
    ) -> Result<Self, String> {
        fs::create_dir_all(&dir)
            .map_err(|e| format!("failed to create tantivy directory {}: {e}", dir.display()))?;

        let (schema, fields) = build_schema();
        let marker_path = dir.join(SCHEMA_MARKER_FILE);
        let legacy_v1_marker = dir.join(LEGACY_SCHEMA_MARKER_V1);
        let meta_path = dir.join("meta.json");

        if !read_only && meta_path.exists() && !marker_path.exists() {
            if legacy_v1_marker.exists() {
                return Err(format!(
                    "SCHEMA_UPGRADE_REQUIRED: tantivy directory {} uses schema v1",
                    dir.display()
                ));
            }
            return Err(format!(
                "tantivy directory {} contains an unrecognized index layout",
                dir.display()
            ));
        }

        let directory = MmapDirectory::open(&dir)
            .map_err(|e| format!("failed to open mmap directory {}: {e}", dir.display()))?;

        let index = if read_only {
            Index::open(directory)
                .map_err(|e| format!("failed to open tantivy index read-only: {e}"))?
        } else {
            let idx = Index::builder()
                .schema(schema)
                .settings(index_settings())
                .open_or_create(directory)
                .map_err(|e| format!("failed to open or create tantivy index: {e}"))?;
            if !marker_path.exists() {
                fs::write(&marker_path, format!("{SCHEMA_VERSION}\n"))
                    .map_err(|e| format!("failed to write schema marker: {e}"))?;
            }
            idx
        };

        register_tokenizers(&index);

        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::Manual)
            .try_into()
            .map_err(|e| format!("failed to create tantivy reader: {e}"))?;

        let initial_writer = if read_only {
            None
        } else {
            let writer = create_writer(&index, writer_cfg)?;
            Some(writer)
        };

        Ok(Self {
            state: RwLock::new(Some(OpenState {
                dir,
                index,
                reader,
                fields,
                writer: Mutex::new(initial_writer),
                writer_cfg,
                read_only,
            })),
        })
    }

    pub fn acquire_writer(&self) -> Result<bool, String> {
        let mut guard = self
            .state
            .write()
            .map_err(|_| "tantivy state lock poisoned".to_owned())?;
        let state = guard
            .as_mut()
            .ok_or_else(|| "tantivy index is closed".to_owned())?;
        let mut writer_guard = state
            .writer
            .lock()
            .map_err(|_| "tantivy writer lock poisoned".to_owned())?;
        if writer_guard.is_some() && !state.read_only {
            return Ok(true);
        }
        match create_writer_raw(&state.index, state.writer_cfg) {
            Ok(writer) => {
                *writer_guard = Some(writer);
                drop(writer_guard);
                state.read_only = false;
                let marker_path = state.dir.join(SCHEMA_MARKER_FILE);
                if !marker_path.exists() {
                    let _ = fs::write(&marker_path, format!("{SCHEMA_VERSION}\n"));
                }
                state
                    .reader
                    .reload()
                    .map_err(|e| format!("tantivy reader reload failed after acquiring writer: {e}"))?;
                Ok(true)
            }
            Err(TantivyError::LockFailure(_, _)) => Ok(false),
            Err(e) => Err(format!("failed to acquire tantivy writer: {e}")),
        }
    }

    fn with_writer<F, R>(&self, f: F) -> Result<R, String>
    where
        F: FnOnce(&OpenState, &mut IndexWriter) -> Result<R, String>,
    {
        let guard = self
            .state
            .read()
            .map_err(|_| "tantivy state lock poisoned".to_owned())?;
        let state = guard
            .as_ref()
            .ok_or_else(|| "tantivy index is closed".to_owned())?;
        if state.read_only {
            return Err("tantivy index is open in read-only mode".to_owned());
        }
        let mut writer_guard = state
            .writer
            .lock()
            .map_err(|_| "tantivy writer lock poisoned".to_owned())?;
        if writer_guard.is_none() {
            let writer = create_writer(&state.index, state.writer_cfg)?;
            *writer_guard = Some(writer);
        }
        let writer = writer_guard.as_mut().unwrap();
        f(state, writer)
    }

    pub fn upsert_batch(&self, docs: Vec<DocInput>) -> Result<u32, String> {
        if docs.is_empty() {
            return Ok(0);
        }
        self.with_writer(|state, writer| {
            let f = state.fields;
            let count = docs.len() as u32;
            for input in docs {
                writer.delete_term(Term::from_field_text(f.doc_id, &input.doc_id));
                let mut doc = TantivyDocument::new();
                doc.add_text(f.doc_id, &input.doc_id);
                doc.add_text(f.session_id, &input.session_id);
                doc.add_text(f.file_key, &input.file_key);
                doc.add_text(f.workspace_id, &input.workspace_id);
                doc.add_text(f.agent_id, &input.agent_id);
                doc.add_text(f.role, &input.role);
                doc.add_text(f.session_title, &input.session_title);
                doc.add_text(f.session_identity, &input.session_identity);
                doc.add_i64(f.time, input.time);
                if let Some(turn) = input.turn {
                    doc.add_i64(f.turn, turn);
                }
                if let Some(ref step_id) = input.step_id {
                    doc.add_text(f.step_id, step_id);
                }
                doc.add_text(f.body, &input.text);
                doc.add_text(f.body_norm, &input.text);
                doc.add_text(f.body_sub, &input.text);
                writer
                    .add_document(doc)
                    .map_err(|e| format!("failed to add document: {e}"))?;
            }
            Ok(count)
        })
    }

    pub fn delete_by_session(&self, session_id: &str) -> Result<(), String> {
        self.with_writer(|state, writer| {
            writer.delete_term(Term::from_field_text(state.fields.session_id, session_id));
            Ok(())
        })
    }

    pub fn delete_by_file_key(&self, file_key: &str) -> Result<(), String> {
        self.with_writer(|state, writer| {
            writer.delete_term(Term::from_field_text(state.fields.file_key, file_key));
            Ok(())
        })
    }

    pub fn delete_by_doc_id(&self, doc_id: &str) -> Result<(), String> {
        self.with_writer(|state, writer| {
            writer.delete_term(Term::from_field_text(state.fields.doc_id, doc_id));
            Ok(())
        })
    }

    pub fn commit(&self, payload: Option<String>) -> Result<CommitOutput, String> {
        self.with_writer(|state, writer| {
            let mut prepared = writer
                .prepare_commit()
                .map_err(|e| format!("tantivy prepare_commit failed: {e}"))?;
            if let Some(ref p) = payload {
                prepared.set_payload(p);
            }
            let opstamp = prepared
                .commit()
                .map_err(|e| format!("tantivy commit failed: {e}"))?;
            state
                .reader
                .reload()
                .map_err(|e| format!("tantivy reader reload failed: {e}"))?;
            let _ = writer.garbage_collect_files().wait();
            let stats = collect_stats(state);
            Ok(CommitOutput { opstamp, stats })
        })
    }

    pub fn rollback(&self) -> Result<u64, String> {
        let guard = self
            .state
            .read()
            .map_err(|_| "tantivy state lock poisoned".to_owned())?;
        let state = guard
            .as_ref()
            .ok_or_else(|| "tantivy index is closed".to_owned())?;
        if state.read_only {
            return Ok(0);
        }
        let mut writer_guard = state
            .writer
            .lock()
            .map_err(|_| "tantivy writer lock poisoned".to_owned())?;
        if let Some(writer) = writer_guard.as_mut() {
            let opstamp = writer
                .rollback()
                .map_err(|e| format!("tantivy rollback failed: {e}"))?;
            let _ = writer.garbage_collect_files().wait();
            Ok(opstamp)
        } else {
            Ok(0)
        }
    }

    pub fn commit_payload(&self) -> Result<Option<String>, String> {
        let guard = self
            .state
            .read()
            .map_err(|_| "tantivy state lock poisoned".to_owned())?;
        let state = guard
            .as_ref()
            .ok_or_else(|| "tantivy index is closed".to_owned())?;
        let metas = state
            .index
            .load_metas()
            .map_err(|e| format!("tantivy load_metas failed: {e}"))?;
        Ok(metas.payload)
    }

    pub fn reload(&self) -> Result<IndexStatsOutput, String> {
        let guard = self
            .state
            .read()
            .map_err(|_| "tantivy state lock poisoned".to_owned())?;
        let state = guard
            .as_ref()
            .ok_or_else(|| "tantivy index is closed".to_owned())?;
        state
            .reader
            .reload()
            .map_err(|e| format!("tantivy reader reload failed: {e}"))?;
        Ok(collect_stats(state))
    }

    pub fn clear_all(&self, payload: Option<String>) -> Result<(), String> {
        self.with_writer(|state, writer| {
            writer
                .delete_all_documents()
                .map_err(|e| format!("tantivy clear_all failed: {e}"))?;
            let mut prepared = writer
                .prepare_commit()
                .map_err(|e| format!("tantivy clear_all prepare_commit failed: {e}"))?;
            if let Some(ref p) = payload {
                prepared.set_payload(p);
            }
            prepared
                .commit()
                .map_err(|e| format!("tantivy clear_all commit failed: {e}"))?;
            state
                .reader
                .reload()
                .map_err(|e| format!("tantivy clear_all reload failed: {e}"))?;
            let _ = writer.garbage_collect_files().wait();
            Ok(())
        })
    }

    pub fn stats(&self) -> Result<IndexStatsOutput, String> {
        let guard = self
            .state
            .read()
            .map_err(|_| "tantivy state lock poisoned".to_owned())?;
        let state = guard
            .as_ref()
            .ok_or_else(|| "tantivy index is closed".to_owned())?;
        Ok(collect_stats(state))
    }

    pub fn close(&self) -> Result<(), String> {
        let mut guard = self
            .state
            .write()
            .map_err(|_| "tantivy state lock poisoned".to_owned())?;
        if let Some(state) = guard.take() {
            let writer_opt = state
                .writer
                .into_inner()
                .unwrap_or_else(|poison| poison.into_inner());
            if let Some(writer) = writer_opt {
                let _ = writer.garbage_collect_files().wait();
                let _ = writer.wait_merging_threads();
            }
            drop(state.reader);
            drop(state.index);
        }
        Ok(())
    }

    pub fn search(&self, req: &SearchQueryInput) -> Result<SearchOutput, String> {
        let started = Instant::now();
        let deadline = if req.deadline_ms == 0 {
            None
        } else {
            Some(started + Duration::from_millis(req.deadline_ms))
        };

        let guard = self
            .state
            .read()
            .map_err(|_| "tantivy state lock poisoned".to_owned())?;
        let state = guard
            .as_ref()
            .ok_or_else(|| "tantivy index is closed".to_owned())?;

        let searcher = state.reader.searcher();
        let fields = state.fields;

        let is_literal = req.mode == "literal";
        let effective_sort = if is_literal {
            "time_desc"
        } else {
            req.sort.as_str()
        };
        let use_wand = effective_sort != "time_desc" && effective_sort != "time_asc";

        let Some(query) = (if use_wand {
            build_text_query(&searcher, fields, req)?
        } else {
            build_query(&searcher, fields, req)?
        }) else {
            return Ok(SearchOutput {
                hits: Vec::new(),
                has_more: false,
                incomplete: None,
                elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
                total_candidates: 0,
            });
        };

        let literal_needle = if is_literal {
            Some(normalize_literal(&req.query))
        } else {
            None
        };
        let has_history_filter = req.history_mode.is_some() && !req.history_clauses.is_empty();
        let verify_mode = if let Some(ref needle) = literal_needle {
            ExactVerify::Literal(needle.as_str())
        } else if has_history_filter {
            ExactVerify::History(
                req.history_mode.as_deref().unwrap_or("auto"),
                &req.history_clauses,
            )
        } else {
            ExactVerify::None
        };

        let target_needed = req.legacy_skip.unwrap_or(0) + req.limit + 1;
        let stop_reason = AtomicU8::new(STOP_NONE);
        let checked_candidates = AtomicUsize::new(0);
        let spec = CollectorSpec::from_request(req, deadline, fields, verify_mode, &stop_reason, &checked_candidates);

        let selected: Vec<SegmentHit> = if use_wand {
            let collector = FilteredWandCollector {
                limit: target_needed,
                spec,
            };
            searcher
                .search(&*query, &collector)
                .map_err(|e| format!("tantivy wand search failed: {e}"))?
        } else {
            let collector = FilteredTimeCollector {
                limit: target_needed,
                asc: effective_sort == "time_asc",
                spec,
            };
            searcher
                .search(&*query, &collector)
                .map_err(|e| format!("tantivy time search failed: {e}"))?
        };

        let skip = req.legacy_skip.unwrap_or(0);
        let total_selected = selected.len();
        let has_more = total_selected > skip + req.limit;

        let mut hits = Vec::with_capacity(req.limit.min(total_selected.saturating_sub(skip)));
        for item in selected.into_iter().skip(skip).take(req.limit) {
            let doc: TantivyDocument = searcher
                .doc(item.addr)
                .map_err(|e| format!("failed to read stored doc: {e}"))?;
            let mut hit = extract_hit(&doc, fields, item.score as f64);
            if let Some(ref needle) = literal_needle {
                let norm_body = normalize_literal(&hit.text);
                if let Some(byte_pos) = norm_body.find(needle.as_str()) {
                    hit.anchor = Some(original_utf16_anchor(&hit.text, byte_pos));
                }
                hit.score = 0.0;
            }
            hits.push(hit);
        }

        let incomplete = match stop_reason.load(AtomicOrdering::Relaxed) {
            STOP_DEADLINE => Some("deadline".to_owned()),
            STOP_CAP => Some("candidate_cap".to_owned()),
            _ => None,
        };

        Ok(SearchOutput {
            hits,
            has_more,
            incomplete,
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
            total_candidates: checked_candidates.load(AtomicOrdering::Relaxed) as u32,
        })
    }
}

fn resolve_writer_options(cfg: WriterConfig) -> IndexWriterOptions {
    let cpus = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    let requested_heap = cfg.heap_bytes.unwrap_or(DEFAULT_WRITER_HEAP_BYTES);
    let num_worker_threads = match cfg.writer_threads {
        Some(n) if n > 0 => n,
        _ => {
            if requested_heap >= 64 * 1024 * 1024 && cpus >= 4 {
                2
            } else {
                1
            }
        }
    };
    let budget_per_thread = (requested_heap / num_worker_threads).max(MIN_BUDGET_PER_THREAD_BYTES);
    let num_merge_threads = match cfg.merge_threads {
        Some(n) if n > 0 => n,
        _ => 1,
    };
    IndexWriterOptions::builder()
        .num_worker_threads(num_worker_threads)
        .memory_budget_per_thread(budget_per_thread)
        .num_merge_threads(num_merge_threads)
        .build()
}

fn create_writer_raw(index: &Index, cfg: WriterConfig) -> tantivy::Result<IndexWriter> {
    index.writer_with_options(resolve_writer_options(cfg))
}

fn create_writer(index: &Index, cfg: WriterConfig) -> Result<IndexWriter, String> {
    create_writer_raw(index, cfg).map_err(|e| match e {
        TantivyError::LockFailure(_, _) => format!("LOCK_BUSY: failed to acquire tantivy writer: {e}"),
        other => format!("failed to acquire tantivy writer: {other}"),
    })
}

#[inline]
fn score_threshold_below(score: Score) -> Score {
    if !score.is_finite() || score <= 0.0 {
        Score::MIN
    } else {
        score.next_down()
    }
}

#[derive(Clone, Copy)]
enum ExactVerify<'a> {
    None,
    Literal(&'a str),
    History(&'a str, &'a [(String, bool)]),
}

impl ExactVerify<'_> {
    #[inline]
    fn is_needed(&self) -> bool {
        !matches!(self, ExactVerify::None)
    }

    fn matches(&self, doc: &TantivyDocument, fields: IndexFields) -> bool {
        match *self {
            ExactVerify::None => true,
            ExactVerify::Literal(needle) => {
                let text = doc
                    .get_first(fields.body)
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                normalize_literal(text).contains(needle)
            }
            ExactVerify::History(mode, clauses) => {
                let role = doc
                    .get_first(fields.role)
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if role == "title" {
                    return false;
                }
                let text = doc
                    .get_first(fields.body)
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                match_history_clauses(text, mode, clauses)
            }
        }
    }
}

struct CollectorSpec<'a> {
    session_id: Option<&'a str>,
    agent_id: Option<&'a str>,
    workspace_id: Option<&'a str>,
    role: Option<&'a str>,
    exclude_tool: bool,
    exclude_title: bool,
    min_time: Option<i64>,
    max_time: Option<i64>,
    boundary_score: Option<f64>,
    boundary_time: Option<i64>,
    boundary_doc_id: Option<&'a str>,
    max_candidates: usize,
    deadline: Option<Instant>,
    fields: IndexFields,
    verify: ExactVerify<'a>,
    stop_reason: &'a AtomicU8,
    checked_candidates: &'a AtomicUsize,
}

impl<'a> CollectorSpec<'a> {
    fn from_request(
        req: &'a SearchQueryInput,
        deadline: Option<Instant>,
        fields: IndexFields,
        verify: ExactVerify<'a>,
        stop_reason: &'a AtomicU8,
        checked_candidates: &'a AtomicUsize,
    ) -> Self {
        Self {
            session_id: req.session_id.as_deref(),
            agent_id: req.agent_id.as_deref(),
            workspace_id: req.workspace_id.as_deref(),
            role: req.role.as_deref(),
            exclude_tool: req.role.is_none() && !req.include_tool_output,
            exclude_title: req.agent_id.is_some() || req.history_mode.is_some(),
            min_time: req.start_time,
            max_time: req.end_time,
            boundary_score: req.boundary_score,
            boundary_time: req.boundary_time,
            boundary_doc_id: req.boundary_doc_id.as_deref(),
            max_candidates: req.max_candidates,
            deadline,
            fields,
            verify,
            stop_reason,
            checked_candidates,
        }
    }

    #[inline]
    fn stopped(&self) -> bool {
        self.stop_reason.load(AtomicOrdering::Relaxed) != STOP_NONE
    }

    #[inline]
    fn check_deadline(&self) -> bool {
        if let Some(dl) = self.deadline {
            if Instant::now() >= dl {
                let _ = self.stop_reason.compare_exchange(
                    STOP_NONE,
                    STOP_DEADLINE,
                    AtomicOrdering::Relaxed,
                    AtomicOrdering::Relaxed,
                );
                return true;
            }
        }
        false
    }

    #[inline]
    fn record_candidate(&self) -> bool {
        let prev = self
            .checked_candidates
            .fetch_add(1, AtomicOrdering::Relaxed);
        if self.max_candidates > 0 && prev >= self.max_candidates {
            let _ = self.stop_reason.compare_exchange(
                STOP_NONE,
                STOP_CAP,
                AtomicOrdering::Relaxed,
                AtomicOrdering::Relaxed,
            );
            return false;
        }
        true
    }
}

struct SegmentStrFilter {
    col: StrColumn,
    required_ord: Option<u64>,
    excluded_ord_a: Option<u64>,
    excluded_ord_b: Option<u64>,
}

impl SegmentStrFilter {
    #[inline]
    fn matches(&self, doc: DocId) -> bool {
        let ord = self.col.ords().first(doc);
        if let Some(req) = self.required_ord {
            if ord != Some(req) {
                return false;
            }
        }
        if let Some(ex) = self.excluded_ord_a {
            if ord == Some(ex) {
                return false;
            }
        }
        if let Some(ex) = self.excluded_ord_b {
            if ord == Some(ex) {
                return false;
            }
        }
        true
    }
}

fn resolve_required_str_filter(
    reader: &SegmentReader,
    field: &str,
    target: Option<&str>,
) -> tantivy::Result<Option<Option<SegmentStrFilter>>> {
    let Some(val) = target else {
        return Ok(Some(None));
    };
    let Some(col) = reader.fast_fields().str(field)? else {
        return Ok(None);
    };
    let Some(ord) = col.dictionary().term_ord(val.as_bytes())? else {
        return Ok(None);
    };
    Ok(Some(Some(SegmentStrFilter {
        col,
        required_ord: Some(ord),
        excluded_ord_a: None,
        excluded_ord_b: None,
    })))
}

fn resolve_role_filter(
    reader: &SegmentReader,
    spec: &CollectorSpec<'_>,
) -> tantivy::Result<Option<Option<SegmentStrFilter>>> {
    if spec.role.is_none() && !spec.exclude_tool && !spec.exclude_title {
        return Ok(Some(None));
    }
    let Some(col) = reader.fast_fields().str("role")? else {
        return if spec.role.is_some() {
            Ok(None)
        } else {
            Ok(Some(None))
        };
    };
    let required_ord = if let Some(role) = spec.role {
        let Some(ord) = col.dictionary().term_ord(role.as_bytes())? else {
            return Ok(None);
        };
        Some(ord)
    } else {
        None
    };
    let excluded_ord_a = if spec.exclude_tool {
        col.dictionary().term_ord(b"tool")?
    } else {
        None
    };
    let excluded_ord_b = if spec.exclude_title {
        col.dictionary().term_ord(b"title")?
    } else {
        None
    };
    if required_ord.is_none() && excluded_ord_a.is_none() && excluded_ord_b.is_none() {
        return Ok(Some(None));
    }
    Ok(Some(Some(SegmentStrFilter {
        col,
        required_ord,
        excluded_ord_a,
        excluded_ord_b,
    })))
}

struct SegmentFastFilter {
    session: Option<SegmentStrFilter>,
    agent: Option<SegmentStrFilter>,
    workspace: Option<SegmentStrFilter>,
    role: Option<SegmentStrFilter>,
    time: Option<Column<i64>>,
    doc_id: Option<StrColumn>,
    min_doc_id_ord: Option<u64>,
}

impl SegmentFastFilter {
    fn open(reader: &SegmentReader, spec: &CollectorSpec<'_>) -> tantivy::Result<Option<Self>> {
        if let (Some(lo), Some(hi)) = (spec.min_time, spec.max_time) {
            if lo > hi {
                return Ok(None);
            }
        }
        let Some(session) = resolve_required_str_filter(reader, "session_id", spec.session_id)?
        else {
            return Ok(None);
        };
        let Some(agent) = resolve_required_str_filter(reader, "agent_id", spec.agent_id)? else {
            return Ok(None);
        };
        let Some(workspace) =
            resolve_required_str_filter(reader, "workspace_id", spec.workspace_id)?
        else {
            return Ok(None);
        };
        let Some(role) = resolve_role_filter(reader, spec)? else {
            return Ok(None);
        };
        let time = reader.fast_fields().i64("time").ok();
        let doc_id = reader.fast_fields().str("doc_id")?;
        let min_doc_id_ord = match (spec.boundary_doc_id, doc_id.as_ref()) {
            (Some(bk), Some(col)) => {
                let (lower, _) = col
                    .dictionary()
                    .term_bounds_to_ord(Bound::Excluded(bk.as_bytes()), Bound::Unbounded)?;
                match lower {
                    Bound::Included(v) => Some(v),
                    Bound::Excluded(v) => Some(v.saturating_add(1)),
                    Bound::Unbounded => None,
                }
            }
            _ => None,
        };
        Ok(Some(Self {
            session,
            agent,
            workspace,
            role,
            time,
            doc_id,
            min_doc_id_ord,
        }))
    }

    #[inline]
    fn doc_time(&self, doc: DocId) -> i64 {
        self.time.as_ref().and_then(|c| c.first(doc)).unwrap_or(0)
    }

    #[inline]
    fn doc_id_ord(&self, doc: DocId) -> u64 {
        self.doc_id
            .as_ref()
            .and_then(|c| c.ords().first(doc))
            .unwrap_or(0)
    }

    fn doc_id_str(&self, ord: u64) -> String {
        let mut out = String::new();
        if let Some(ref col) = self.doc_id {
            let _ = col.ord_to_str(ord, &mut out);
        }
        out
    }

    #[inline]
    fn matches(&self, doc: DocId, doc_time: i64, spec: &CollectorSpec<'_>) -> bool {
        if let Some(lo) = spec.min_time {
            if doc_time < lo {
                return false;
            }
        }
        if let Some(hi) = spec.max_time {
            if doc_time > hi {
                return false;
            }
        }
        if let Some(ref f) = self.workspace {
            if !f.matches(doc) {
                return false;
            }
        }
        if let Some(ref f) = self.role {
            if !f.matches(doc) {
                return false;
            }
        }
        if let Some(ref f) = self.session {
            if !f.matches(doc) {
                return false;
            }
        }
        if let Some(ref f) = self.agent {
            if !f.matches(doc) {
                return false;
            }
        }
        true
    }

    #[inline]
    fn after_keyset_score(
        &self,
        spec: &CollectorSpec<'_>,
        score: Score,
        doc_time: i64,
        doc_id_ord: u64,
    ) -> bool {
        if spec.boundary_doc_id.is_none() {
            return true;
        }
        let Some(bt) = spec.boundary_time else {
            return true;
        };
        let bs = spec.boundary_score.unwrap_or(0.0);
        let s64 = score as f64;
        if s64 > bs {
            return false;
        }
        if s64 < bs {
            return true;
        }
        if doc_time > bt {
            return false;
        }
        if doc_time < bt {
            return true;
        }
        self.min_doc_id_ord
            .is_none_or(|min_ord| doc_id_ord >= min_ord)
    }

    #[inline]
    fn after_keyset_time(
        &self,
        spec: &CollectorSpec<'_>,
        asc: bool,
        doc_time: i64,
        doc_id_ord: u64,
    ) -> bool {
        if spec.boundary_doc_id.is_none() {
            return true;
        }
        let Some(bt) = spec.boundary_time else {
            return true;
        };
        if asc {
            if doc_time < bt {
                return false;
            }
            if doc_time > bt {
                return true;
            }
        } else {
            if doc_time > bt {
                return false;
            }
            if doc_time < bt {
                return true;
            }
        }
        self.min_doc_id_ord
            .is_none_or(|min_ord| doc_id_ord >= min_ord)
    }
}

struct SegmentHit {
    score: Score,
    time: i64,
    doc_id: String,
    addr: DocAddress,
}

#[derive(Clone, Copy)]
struct WandEntry {
    score: Score,
    time: i64,
    doc_id_ord: u64,
    doc: DocId,
}

impl Eq for WandEntry {}

impl PartialEq for WandEntry {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl PartialOrd for WandEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for WandEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        self.score
            .total_cmp(&other.score)
            .then_with(|| self.time.cmp(&other.time))
            .then_with(|| other.doc_id_ord.cmp(&self.doc_id_ord))
            .then_with(|| other.doc.cmp(&self.doc))
    }
}

#[derive(Clone, Copy)]
struct TimeEntry {
    time: i64,
    doc_id_ord: u64,
    doc: DocId,
    asc: bool,
}

impl Eq for TimeEntry {}

impl PartialEq for TimeEntry {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl PartialOrd for TimeEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for TimeEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        let time_ord = if self.asc {
            other.time.cmp(&self.time)
        } else {
            self.time.cmp(&other.time)
        };
        time_ord
            .then_with(|| other.doc_id_ord.cmp(&self.doc_id_ord))
            .then_with(|| other.doc.cmp(&self.doc))
    }
}

struct DummySegmentCollector;

impl SegmentCollector for DummySegmentCollector {
    type Fruit = Vec<SegmentHit>;

    fn collect(&mut self, _doc: DocId, _score: Score) {}

    fn harvest(self) -> Self::Fruit {
        Vec::new()
    }
}

struct FilteredWandCollector<'a> {
    limit: usize,
    spec: CollectorSpec<'a>,
}

impl<'a> Collector for FilteredWandCollector<'a> {
    type Fruit = Vec<SegmentHit>;
    type Child = DummySegmentCollector;

    fn for_segment(
        &self,
        _segment_local_id: SegmentOrdinal,
        _segment: &SegmentReader,
    ) -> tantivy::Result<Self::Child> {
        Ok(DummySegmentCollector)
    }

    fn requires_scoring(&self) -> bool {
        true
    }

    fn merge_fruits(
        &self,
        segment_fruits: Vec<<Self::Child as SegmentCollector>::Fruit>,
    ) -> tantivy::Result<Self::Fruit> {
        let mut all: Vec<SegmentHit> = segment_fruits.into_iter().flatten().collect();
        all.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| b.time.cmp(&a.time))
                .then_with(|| a.doc_id.cmp(&b.doc_id))
        });
        all.truncate(self.limit);
        Ok(all)
    }

    fn collect_segment(
        &self,
        weight: &dyn Weight,
        segment_ord: u32,
        reader: &SegmentReader,
    ) -> tantivy::Result<<Self::Child as SegmentCollector>::Fruit> {
        if self.limit == 0 || self.spec.stopped() {
            return Ok(Vec::new());
        }
        let Some(seg_filter) = SegmentFastFilter::open(reader, &self.spec)? else {
            return Ok(Vec::new());
        };
        let alive_bitset = reader.alive_bitset();
        let store_reader: Option<StoreReader> = if self.spec.verify.is_needed() {
            Some(reader.get_store_reader(1)?)
        } else {
            None
        };
        let k = self.limit;
        let mut heap: BinaryHeap<Reverse<WandEntry>> = BinaryHeap::with_capacity(k + 1);
        let mut threshold = Score::MIN;
        let mut visits: u32 = 0;

        weight.for_each_pruning(Score::MIN, reader, &mut |doc, score| {
            if self.spec.stopped() {
                return Score::INFINITY;
            }
            visits = visits.wrapping_add(1);
            if (visits & 4095) == 0 && self.spec.check_deadline() {
                return Score::INFINITY;
            }
            if let Some(ref alive) = alive_bitset {
                if alive.is_deleted(doc) {
                    return threshold;
                }
            }
            let doc_time = seg_filter.doc_time(doc);
            if !seg_filter.matches(doc, doc_time, &self.spec) {
                return threshold;
            }
            let doc_id_ord = seg_filter.doc_id_ord(doc);
            if !seg_filter.after_keyset_score(&self.spec, score, doc_time, doc_id_ord) {
                return threshold;
            }
            if !self.spec.record_candidate() {
                return Score::INFINITY;
            }
            let entry = WandEntry {
                score,
                time: doc_time,
                doc_id_ord,
                doc,
            };
            if heap.len() == k {
                if let Some(Reverse(min_entry)) = heap.peek() {
                    if entry <= *min_entry {
                        return threshold;
                    }
                }
            }
            if let Some(ref store) = store_reader {
                match store.get::<TantivyDocument>(doc) {
                    Ok(stored_doc) => {
                        if !self.spec.verify.matches(&stored_doc, self.spec.fields) {
                            return threshold;
                        }
                    }
                    Err(_) => return threshold,
                }
            }
            if heap.len() < k {
                heap.push(Reverse(entry));
                if heap.len() == k {
                    if let Some(Reverse(min_entry)) = heap.peek() {
                        threshold = score_threshold_below(min_entry.score);
                    }
                }
            } else {
                heap.pop();
                heap.push(Reverse(entry));
                if let Some(Reverse(new_min)) = heap.peek() {
                    threshold = score_threshold_below(new_min.score);
                }
            }
            threshold
        })?;

        Ok(heap
            .into_vec()
            .into_iter()
            .map(|Reverse(e)| SegmentHit {
                score: e.score,
                time: e.time,
                doc_id: seg_filter.doc_id_str(e.doc_id_ord),
                addr: DocAddress::new(segment_ord, e.doc),
            })
            .collect())
    }
}

struct FilteredTimeCollector<'a> {
    limit: usize,
    asc: bool,
    spec: CollectorSpec<'a>,
}

impl<'a> Collector for FilteredTimeCollector<'a> {
    type Fruit = Vec<SegmentHit>;
    type Child = DummySegmentCollector;

    fn for_segment(
        &self,
        _segment_local_id: SegmentOrdinal,
        _segment: &SegmentReader,
    ) -> tantivy::Result<Self::Child> {
        Ok(DummySegmentCollector)
    }

    fn requires_scoring(&self) -> bool {
        false
    }

    fn merge_fruits(
        &self,
        segment_fruits: Vec<<Self::Child as SegmentCollector>::Fruit>,
    ) -> tantivy::Result<Self::Fruit> {
        let mut all: Vec<SegmentHit> = segment_fruits.into_iter().flatten().collect();
        if self.asc {
            all.sort_by(|a, b| a.time.cmp(&b.time).then_with(|| a.doc_id.cmp(&b.doc_id)));
        } else {
            all.sort_by(|a, b| b.time.cmp(&a.time).then_with(|| a.doc_id.cmp(&b.doc_id)));
        }
        all.truncate(self.limit);
        Ok(all)
    }

    fn collect_segment(
        &self,
        weight: &dyn Weight,
        segment_ord: u32,
        reader: &SegmentReader,
    ) -> tantivy::Result<<Self::Child as SegmentCollector>::Fruit> {
        if self.limit == 0 || self.spec.stopped() {
            return Ok(Vec::new());
        }
        let Some(seg_filter) = SegmentFastFilter::open(reader, &self.spec)? else {
            return Ok(Vec::new());
        };
        let alive_bitset = reader.alive_bitset();
        let store_reader: Option<StoreReader> = if self.spec.verify.is_needed() {
            Some(reader.get_store_reader(1)?)
        } else {
            None
        };
        let mut scorer = weight.scorer(reader, 1.0)?;
        let k = self.limit;
        let mut heap: BinaryHeap<Reverse<TimeEntry>> = BinaryHeap::with_capacity(k + 1);
        let mut visits: u32 = 0;

        let mut doc = scorer.doc();
        while doc != TERMINATED {
            visits = visits.wrapping_add(1);
            if (visits & 4095) == 0 && self.spec.check_deadline() {
                break;
            }
            let skip_deleted = alive_bitset
                .as_ref()
                .is_some_and(|alive| alive.is_deleted(doc));
            if !skip_deleted {
                let doc_time = seg_filter.doc_time(doc);
                if seg_filter.matches(doc, doc_time, &self.spec) {
                    let doc_id_ord = seg_filter.doc_id_ord(doc);
                    if seg_filter.after_keyset_time(&self.spec, self.asc, doc_time, doc_id_ord) {
                        if !self.spec.record_candidate() {
                            break;
                        }
                        let entry = TimeEntry {
                            time: doc_time,
                            doc_id_ord,
                            doc,
                            asc: self.asc,
                        };
                        let qualifies = if heap.len() < k {
                            true
                        } else if let Some(Reverse(min_entry)) = heap.peek() {
                            entry > *min_entry
                        } else {
                            true
                        };
                        if qualifies {
                            let passed = match store_reader {
                                Some(ref store) => match store.get::<TantivyDocument>(doc) {
                                    Ok(stored_doc) => {
                                        self.spec.verify.matches(&stored_doc, self.spec.fields)
                                    }
                                    Err(_) => false,
                                },
                                None => true,
                            };
                            if passed {
                                if heap.len() < k {
                                    heap.push(Reverse(entry));
                                } else {
                                    heap.pop();
                                    heap.push(Reverse(entry));
                                }
                            }
                        }
                    }
                }
            }
            doc = scorer.advance();
        }

        Ok(heap
            .into_vec()
            .into_iter()
            .map(|Reverse(e)| SegmentHit {
                score: 0.0,
                time: e.time,
                doc_id: seg_filter.doc_id_str(e.doc_id_ord),
                addr: DocAddress::new(segment_ord, e.doc),
            })
            .collect())
    }
}

fn build_text_query(
    searcher: &Searcher,
    fields: IndexFields,
    req: &SearchQueryInput,
) -> Result<Option<Box<dyn Query>>, String> {
    if req.mode == "literal" {
        build_literal_query(searcher, fields, &req.query)
    } else if let Some(ref history_mode) = req.history_mode {
        build_history_query(searcher, fields, history_mode, &req.history_clauses)
    } else {
        Ok(build_terms_query(fields, &req.query, &req.op))
    }
}

fn build_query(
    searcher: &Searcher,
    fields: IndexFields,
    req: &SearchQueryInput,
) -> Result<Option<Box<dyn Query>>, String> {
    let mut clauses: Vec<(Occur, Box<dyn Query>)> = Vec::new();

    if let Some(ref sid) = req.session_id {
        clauses.push((
            Occur::Must,
            Box::new(TermQuery::new(
                Term::from_field_text(fields.session_id, sid),
                IndexRecordOption::Basic,
            )),
        ));
    }
    if let Some(ref aid) = req.agent_id {
        clauses.push((
            Occur::Must,
            Box::new(TermQuery::new(
                Term::from_field_text(fields.agent_id, aid),
                IndexRecordOption::Basic,
            )),
        ));
        clauses.push((
            Occur::MustNot,
            Box::new(TermQuery::new(
                Term::from_field_text(fields.role, "title"),
                IndexRecordOption::Basic,
            )),
        ));
    }
    if let Some(ref wid) = req.workspace_id {
        clauses.push((
            Occur::Must,
            Box::new(TermQuery::new(
                Term::from_field_text(fields.workspace_id, wid),
                IndexRecordOption::Basic,
            )),
        ));
    }
    if let Some(ref role) = req.role {
        clauses.push((
            Occur::Must,
            Box::new(TermQuery::new(
                Term::from_field_text(fields.role, role),
                IndexRecordOption::Basic,
            )),
        ));
    } else if !req.include_tool_output {
        clauses.push((
            Occur::MustNot,
            Box::new(TermQuery::new(
                Term::from_field_text(fields.role, "tool"),
                IndexRecordOption::Basic,
            )),
        ));
    }
    if req.history_mode.is_some() {
        clauses.push((
            Occur::MustNot,
            Box::new(TermQuery::new(
                Term::from_field_text(fields.role, "title"),
                IndexRecordOption::Basic,
            )),
        ));
    }

    let mut min_time = req.start_time;
    let mut max_time = req.end_time;
    let is_literal = req.mode == "literal";
    let effective_sort = if is_literal {
        "time_desc"
    } else {
        req.sort.as_str()
    };
    if let Some(bt) = req.boundary_time {
        if effective_sort == "time_desc" {
            max_time = Some(max_time.map_or(bt, |m| m.min(bt)));
        } else if effective_sort == "time_asc" {
            min_time = Some(min_time.map_or(bt, |m| m.max(bt)));
        }
    }
    if min_time.is_some() || max_time.is_some() {
        let lower = match min_time {
            Some(v) => Bound::Included(Term::from_field_i64(fields.time, v)),
            None => Bound::Unbounded,
        };
        let upper = match max_time {
            Some(v) => Bound::Included(Term::from_field_i64(fields.time, v)),
            None => Bound::Unbounded,
        };
        if let (Some(lo), Some(hi)) = (min_time, max_time) {
            if lo > hi {
                return Ok(None);
            }
        }
        clauses.push((Occur::Must, Box::new(RangeQuery::new(lower, upper))));
    }

    let text_query: Box<dyn Query> = if is_literal {
        let Some(q) = build_literal_query(searcher, fields, &req.query)? else {
            return Ok(None);
        };
        q
    } else if let Some(ref history_mode) = req.history_mode {
        let Some(q) = build_history_query(searcher, fields, history_mode, &req.history_clauses)?
        else {
            return Ok(None);
        };
        q
    } else {
        let Some(q) = build_terms_query(fields, &req.query, &req.op) else {
            return Ok(None);
        };
        q
    };

    clauses.push((Occur::Must, text_query));
    Ok(Some(Box::new(BooleanQuery::new(clauses))))
}

fn build_terms_query(fields: IndexFields, query: &str, op: &str) -> Option<Box<dyn Query>> {
    if op == "OR" {
        let mut word_queries: Vec<(Occur, Box<dyn Query>)> = Vec::new();
        for chunk in query.split_whitespace() {
            let terms = query_terms_for_text(chunk);
            if terms.is_empty() {
                continue;
            }
            if terms.len() == 1 {
                word_queries.push((
                    Occur::Should,
                    Box::new(TermQuery::new(
                        Term::from_field_text(fields.body, &terms[0]),
                        IndexRecordOption::WithFreqs,
                    )),
                ));
            } else {
                let sub: Vec<(Occur, Box<dyn Query>)> = terms
                    .into_iter()
                    .map(|t| {
                        (
                            Occur::Must,
                            Box::new(TermQuery::new(
                                Term::from_field_text(fields.body, &t),
                                IndexRecordOption::WithFreqs,
                            )) as Box<dyn Query>,
                        )
                    })
                    .collect();
                word_queries.push((Occur::Should, Box::new(BooleanQuery::new(sub))));
            }
        }
        if word_queries.is_empty() {
            return None;
        }
        let mut bq = BooleanQuery::new(word_queries);
        bq.set_minimum_number_should_match(1);
        return Some(Box::new(bq));
    }

    let terms = query_terms_for_text(query);
    if terms.is_empty() {
        return None;
    }
    if terms.len() == 1 {
        return Some(Box::new(TermQuery::new(
            Term::from_field_text(fields.body, &terms[0]),
            IndexRecordOption::WithFreqs,
        )));
    }
    let sub: Vec<(Occur, Box<dyn Query>)> = terms
        .into_iter()
        .map(|t| {
            (
                Occur::Must,
                Box::new(TermQuery::new(
                    Term::from_field_text(fields.body, &t),
                    IndexRecordOption::WithFreqs,
                )) as Box<dyn Query>,
            )
        })
        .collect();
    Some(Box::new(BooleanQuery::new(sub)))
}

fn build_literal_query(
    searcher: &Searcher,
    fields: IndexFields,
    raw_query: &str,
) -> Result<Option<Box<dyn Query>>, String> {
    let needle = normalize_literal(raw_query);
    let chars: Vec<char> = needle.chars().collect();
    if chars.len() < 2 {
        return Ok(None);
    }
    if chars.len() == 2 {
        if is_norm_cjk_char(chars[0]) && is_norm_cjk_char(chars[1]) {
            return Ok(Some(Box::new(TermQuery::new(
                Term::from_field_text(fields.body_norm, &needle),
                IndexRecordOption::Basic,
            ))));
        }
        return build_sub_prefix_query(searcher, fields, &needle);
    }

    let trigrams = sample_trigrams(&needle, 32);
    if trigrams.is_empty() {
        return Ok(None);
    }
    if trigrams.len() == 1 {
        return Ok(Some(Box::new(TermQuery::new(
            Term::from_field_text(fields.body_sub, &trigrams[0]),
            IndexRecordOption::Basic,
        ))));
    }
    let sub: Vec<(Occur, Box<dyn Query>)> = trigrams
        .into_iter()
        .map(|tri| {
            (
                Occur::Must,
                Box::new(TermQuery::new(
                    Term::from_field_text(fields.body_sub, &tri),
                    IndexRecordOption::Basic,
                )) as Box<dyn Query>,
            )
        })
        .collect();
    Ok(Some(Box::new(BooleanQuery::new(sub))))
}

fn build_sub_prefix_query(
    searcher: &Searcher,
    fields: IndexFields,
    prefix: &str,
) -> Result<Option<Box<dyn Query>>, String> {
    let prefix_bytes = prefix.as_bytes();
    let mut matched_terms: HashSet<Vec<u8>> = HashSet::new();
    let mut overflow = false;

    for segment_reader in searcher.segment_readers() {
        let inverted = segment_reader
            .inverted_index(fields.body_sub)
            .map_err(|e| format!("failed to open body_sub inverted index: {e}"))?;
        let terms = inverted.terms();
        let mut stream = terms
            .range()
            .ge(prefix_bytes)
            .into_stream()
            .map_err(|e| format!("failed to scan body_sub term dict: {e}"))?;
        while stream.advance() {
            let key = stream.key();
            if !key.starts_with(prefix_bytes) {
                break;
            }
            matched_terms.insert(key.to_vec());
            if matched_terms.len() > MAX_PREFIX_TERMS {
                overflow = true;
                break;
            }
        }
        if overflow {
            break;
        }
    }

    if overflow {
        return Ok(Some(Box::new(AllQuery)));
    }
    if matched_terms.is_empty() {
        return Ok(None);
    }
    let terms: Vec<Term> = matched_terms
        .into_iter()
        .filter_map(|bytes| String::from_utf8(bytes).ok())
        .map(|text| Term::from_field_text(fields.body_sub, &text))
        .collect();
    if terms.is_empty() {
        return Ok(None);
    }
    Ok(Some(Box::new(TermSetQuery::new(terms))))
}

fn build_history_clause_query(
    searcher: &Searcher,
    fields: IndexFields,
    clause_text: &str,
) -> Result<Option<Box<dyn Query>>, String> {
    let norm = normalize_literal(clause_text);
    if norm.is_empty() {
        return Ok(None);
    }

    if norm.chars().all(is_ascii_ident_char) {
        let encoded = encode_token_for_tantivy(norm);
        return Ok(Some(Box::new(TermQuery::new(
            Term::from_field_text(fields.body_norm, &encoded),
            IndexRecordOption::WithFreqs,
        ))));
    }

    if norm.chars().all(is_norm_cjk_char) {
        let terms = norm_cjk_query_terms(&norm);
        if terms.is_empty() {
            return Ok(None);
        }
        if terms.len() == 1 {
            return Ok(Some(Box::new(TermQuery::new(
                Term::from_field_text(fields.body_norm, &terms[0]),
                IndexRecordOption::WithFreqs,
            ))));
        }
        let sub: Vec<(Occur, Box<dyn Query>)> = terms
            .into_iter()
            .map(|t| {
                (
                    Occur::Must,
                    Box::new(TermQuery::new(
                        Term::from_field_text(fields.body_norm, &t),
                        IndexRecordOption::WithFreqs,
                    )) as Box<dyn Query>,
                )
            })
            .collect();
        return Ok(Some(Box::new(BooleanQuery::new(sub))));
    }

    let char_len = norm.chars().count();
    if char_len >= 3 {
        let trigrams = sample_trigrams(&norm, 16);
        if trigrams.is_empty() {
            return Ok(Some(Box::new(AllQuery)));
        }
        if trigrams.len() == 1 {
            return Ok(Some(Box::new(TermQuery::new(
                Term::from_field_text(fields.body_sub, &trigrams[0]),
                IndexRecordOption::Basic,
            ))));
        }
        let sub: Vec<(Occur, Box<dyn Query>)> = trigrams
            .into_iter()
            .map(|tri| {
                (
                    Occur::Must,
                    Box::new(TermQuery::new(
                        Term::from_field_text(fields.body_sub, &tri),
                        IndexRecordOption::Basic,
                    )) as Box<dyn Query>,
                )
            })
            .collect();
        return Ok(Some(Box::new(BooleanQuery::new(sub))));
    }

    if char_len == 2 {
        return build_sub_prefix_query(searcher, fields, &norm);
    }

    Ok(Some(Box::new(AllQuery)))
}

fn build_history_query(
    searcher: &Searcher,
    fields: IndexFields,
    history_mode: &str,
    clauses: &[(String, bool)],
) -> Result<Option<Box<dyn Query>>, String> {
    if clauses.is_empty() {
        return Ok(None);
    }
    let has_strong = clauses.iter().any(|(_, weak)| !*weak);
    let active: Vec<&(String, bool)> = if history_mode == "auto" && has_strong {
        clauses.iter().filter(|(_, weak)| !*weak).collect()
    } else {
        clauses.iter().collect()
    };

    let mut clause_queries: Vec<(Occur, Box<dyn Query>)> = Vec::new();
    let occur = if history_mode == "all" {
        Occur::Must
    } else {
        Occur::Should
    };

    for (clause_text, _) in active {
        match build_history_clause_query(searcher, fields, clause_text)? {
            Some(q) => clause_queries.push((occur, q)),
            None => {
                if history_mode == "all" {
                    return Ok(None);
                }
            }
        }
    }

    if clause_queries.is_empty() {
        return Ok(None);
    }
    let mut bq = BooleanQuery::new(clause_queries);
    if history_mode != "all" {
        bq.set_minimum_number_should_match(1);
    }
    Ok(Some(Box::new(bq)))
}

fn get_str_field(doc: &TantivyDocument, field: tantivy::schema::Field) -> String {
    doc.get_first(field)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned()
}

fn extract_hit(doc: &TantivyDocument, fields: IndexFields, score: f64) -> SearchHitOutput {
    let time = doc.get_first(fields.time).and_then(|v| v.as_i64()).unwrap_or(0);
    let turn = doc.get_first(fields.turn).and_then(|v| v.as_i64());
    let step_id = doc
        .get_first(fields.step_id)
        .and_then(|v| v.as_str())
        .map(|s| s.to_owned());

    SearchHitOutput {
        doc_id: get_str_field(doc, fields.doc_id),
        session_id: get_str_field(doc, fields.session_id),
        workspace_id: get_str_field(doc, fields.workspace_id),
        session_title: get_str_field(doc, fields.session_title),
        session_identity: get_str_field(doc, fields.session_identity),
        agent_id: get_str_field(doc, fields.agent_id),
        role: get_str_field(doc, fields.role),
        text: get_str_field(doc, fields.body),
        time,
        turn,
        step_id,
        score,
        anchor: None,
    }
}

fn collect_stats(state: &OpenState) -> IndexStatsOutput {
    let searcher = state.reader.searcher();
    let num_docs = searcher.num_docs();
    let segment_count = searcher.segment_readers().len() as u32;
    let store_bytes = dir_size(&state.dir);
    IndexStatsOutput {
        num_docs,
        segment_count,
        store_bytes,
    }
}

fn dir_size(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn default_cfg() -> WriterConfig {
        WriterConfig {
            heap_bytes: Some(32 * 1024 * 1024),
            writer_threads: None,
            merge_threads: None,
        }
    }

    fn mk_doc(id: &str, ws: &str, role: &str, time: i64, text: &str) -> DocInput {
        DocInput {
            doc_id: id.to_owned(),
            session_id: format!("sess-{ws}"),
            file_key: format!("file-{ws}"),
            workspace_id: ws.to_owned(),
            agent_id: "main".to_owned(),
            role: role.to_owned(),
            session_title: "title".to_owned(),
            session_identity: "id-1".to_owned(),
            time,
            turn: Some(0),
            step_id: Some("t0.1".to_owned()),
            text: text.to_owned(),
        }
    }

    fn base_req(query: &str) -> SearchQueryInput {
        SearchQueryInput {
            query: query.to_owned(),
            mode: "terms".to_owned(),
            op: "OR".to_owned(),
            history_mode: None,
            history_clauses: Vec::new(),
            session_id: None,
            agent_id: None,
            workspace_id: None,
            role: None,
            include_tool_output: false,
            start_time: None,
            end_time: None,
            sort: "score".to_owned(),
            limit: 10,
            boundary_score: None,
            boundary_time: None,
            boundary_doc_id: None,
            legacy_skip: None,
            max_candidates: 0,
            deadline_ms: 0,
        }
    }

    #[test]
    fn filtered_wand_never_raises_threshold_on_filtered_docs_and_persists_payload() {
        let dir = tempdir().unwrap();
        let engine = TantivyEngine::open(dir.path().to_path_buf(), default_cfg(), false).unwrap();

        let mut docs = Vec::new();
        for i in 0..30 {
            docs.push(mk_doc(
                &format!("noise-{i}"),
                "ws-other",
                "user",
                1000 + i,
                "Bun Deno Node 替换 调查 调研 Bun Deno Node 替换 调查 调研",
            ));
        }
        docs.push(mk_doc(
            "tool-1",
            "ws-target",
            "tool",
            2000,
            "Bun Deno Node 替换 调查 调研",
        ));
        docs.push(mk_doc("hit-low", "ws-target", "user", 3000, "Node 替换"));
        docs.push(mk_doc(
            "hit-high",
            "ws-target",
            "assistant",
            2500,
            "Bun Deno Node 替换 调查 调研",
        ));

        engine.upsert_batch(docs).unwrap();
        engine.commit(Some("gen:7".to_owned())).unwrap();
        assert_eq!(engine.commit_payload().unwrap().as_deref(), Some("gen:7"));

        let mut req = base_req("Bun Deno Node 替换 调查 调研");
        req.workspace_id = Some("ws-target".to_owned());
        req.limit = 1;
        let page1 = engine.search(&req).unwrap();
        assert_eq!(page1.hits.len(), 1);
        assert_eq!(page1.hits[0].doc_id, "hit-high");
        assert!(page1.has_more);

        req.boundary_score = Some(page1.hits[0].score);
        req.boundary_time = Some(page1.hits[0].time);
        req.boundary_doc_id = Some(page1.hits[0].doc_id.clone());
        let page2 = engine.search(&req).unwrap();
        assert_eq!(page2.hits.len(), 1);
        assert_eq!(page2.hits[0].doc_id, "hit-low");
        assert!(!page2.has_more);

        engine.close().unwrap();
    }

    #[test]
    fn handles_65535_char_tokens_without_tantivy_truncation_alias() {
        let dir = tempdir().unwrap();
        let engine = TantivyEngine::open(dir.path().to_path_buf(), default_cfg(), false).unwrap();
        let longest = "a".repeat(65_535);
        let almost = format!("{}b", "a".repeat(65_534));
        engine
            .upsert_batch(vec![
                mk_doc("d-a", "ws", "user", 10, &longest),
                mk_doc("d-b", "ws", "user", 20, &almost),
            ])
            .unwrap();
        engine.commit(Some("gen:1".to_owned())).unwrap();

        let mut req = base_req(&longest);
        req.op = "AND".to_owned();
        let res = engine.search(&req).unwrap();
        assert_eq!(res.hits.len(), 1);
        assert_eq!(res.hits[0].doc_id, "d-a");

        engine.close().unwrap();
    }

    #[test]
    fn paginates_330_same_timestamp_docs_completely_across_all_modes() {
        let dir = tempdir().unwrap();
        let engine = TantivyEngine::open(dir.path().to_path_buf(), default_cfg(), false).unwrap();

        let mut docs = Vec::with_capacity(330);
        for i in (0..330).rev() {
            docs.push(mk_doc(
                &format!("doc-{i:04}"),
                "ws1",
                "user",
                1_700_000_000_000,
                "tie exact payload",
            ));
        }
        engine.upsert_batch(docs).unwrap();
        engine.commit(Some("gen:1".to_owned())).unwrap();

        for (label, mode, sort, history_mode) in [
            ("score", "terms", "score", None),
            ("time_asc", "terms", "time_asc", None),
            ("literal", "literal", "time_desc", None),
            ("history_auto", "terms", "score", Some("auto")),
        ] {
            let mut req = base_req("tie");
            req.mode = mode.to_owned();
            req.sort = sort.to_owned();
            req.limit = 10;
            if let Some(hm) = history_mode {
                req.history_mode = Some(hm.to_owned());
                req.history_clauses = vec![("tie".to_owned(), false)];
            }
            let mut seen = Vec::new();
            loop {
                let page = engine.search(&req).unwrap();
                assert!(page.incomplete.is_none(), "{label} unexpectedly incomplete");
                for h in &page.hits {
                    seen.push(h.doc_id.clone());
                }
                if !page.has_more {
                    break;
                }
                let last = page.hits.last().unwrap();
                req.boundary_score = Some(last.score);
                req.boundary_time = Some(last.time);
                req.boundary_doc_id = Some(last.doc_id.clone());
            }
            assert_eq!(seen.len(), 330, "{label} lost pages");
            let mut sorted = seen.clone();
            sorted.sort();
            sorted.dedup();
            assert_eq!(sorted.len(), 330, "{label} had duplicates");
            assert_eq!(seen, sorted, "{label} out of doc_id order");
        }

        engine.close().unwrap();
    }

    #[test]
    fn f5_nfkc_katakana_fullwidth_and_slash_history_superset() {
        let dir = tempdir().unwrap();
        let engine = TantivyEngine::open(dir.path().to_path_buf(), default_cfg(), false).unwrap();

        engine
            .upsert_batch(vec![
                mk_doc("d-kata", "ws1", "user", 10, "半角 ｶﾀｶﾅ テスト"),
                mk_doc("d-fw", "ws1", "user", 20, "全角 ＡＢ 样本"),
                mk_doc("d-slash", "ws1", "user", 30, "路由 xrequestIdentity/requestY 命中"),
                mk_doc(
                    "d-comb",
                    "ws1",
                    "user",
                    40,
                    &format!("{}needle", "e\u{0301}".repeat(110)),
                ),
            ])
            .unwrap();
        engine.commit(Some("gen:1".to_owned())).unwrap();

        let mut lit_kata = base_req("カタ");
        lit_kata.mode = "literal".to_owned();
        let r1 = engine.search(&lit_kata).unwrap();
        assert_eq!(r1.hits.len(), 1);
        assert_eq!(r1.hits[0].doc_id, "d-kata");

        let mut auto_ab = base_req("ab");
        auto_ab.history_mode = Some("auto".to_owned());
        auto_ab.history_clauses = vec![("ab".to_owned(), false)];
        let r2 = engine.search(&auto_ab).unwrap();
        assert_eq!(r2.hits.len(), 1);
        assert_eq!(r2.hits[0].doc_id, "d-fw");

        let mut auto_slash = base_req("requestIdentity/request");
        auto_slash.history_mode = Some("auto".to_owned());
        auto_slash.history_clauses = vec![("requestidentity/request".to_owned(), false)];
        let r3 = engine.search(&auto_slash).unwrap();
        assert_eq!(r3.hits.len(), 1);
        assert_eq!(r3.hits[0].doc_id, "d-slash");

        let mut lit_comb = base_req("needle");
        lit_comb.mode = "literal".to_owned();
        let r4 = engine.search(&lit_comb).unwrap();
        assert_eq!(r4.hits.len(), 1);
        assert_eq!(r4.hits[0].anchor, Some(220));

        engine.close().unwrap();
    }

    #[test]
    fn readonly_instance_can_acquire_writer_after_owner_closes() {
        let dir = tempdir().unwrap();
        let writer = TantivyEngine::open(dir.path().to_path_buf(), default_cfg(), false).unwrap();
        writer
            .upsert_batch(vec![mk_doc("d1", "ws1", "user", 10, "first word")])
            .unwrap();
        writer.commit(Some("gen:1".to_owned())).unwrap();

        let second = TantivyEngine::open(dir.path().to_path_buf(), default_cfg(), true).unwrap();
        assert!(!second.acquire_writer().unwrap());

        writer.close().unwrap();

        assert!(second.acquire_writer().unwrap());
        second
            .upsert_batch(vec![mk_doc("d2", "ws1", "user", 20, "pastlease recovered")])
            .unwrap();
        second.commit(Some("gen:2".to_owned())).unwrap();

        let res = second.search(&base_req("pastlease")).unwrap();
        assert_eq!(res.hits.len(), 1);
        assert_eq!(res.hits[0].doc_id, "d2");
        second.close().unwrap();
    }

    #[test]
    fn rollback_discards_uncommitted_adds_and_deletes_before_next_commit() {
        let dir = tempdir().unwrap();
        let engine = TantivyEngine::open(dir.path().to_path_buf(), default_cfg(), false).unwrap();
        engine
            .upsert_batch(vec![mk_doc("d0", "ws1", "user", 10, "baseline keepword")])
            .unwrap();
        engine.commit(Some("1".to_owned())).unwrap();

        engine
            .upsert_batch(vec![
                mk_doc("d1", "ws1", "user", 20, "badfirst staged"),
                mk_doc("d2", "ws1", "user", 21, "badsecond staged"),
            ])
            .unwrap();
        engine.delete_by_doc_id("d0").unwrap();
        engine.rollback().unwrap();

        engine
            .upsert_batch(vec![mk_doc("d1", "ws1", "user", 22, "goodretry committed")])
            .unwrap();
        let stats = engine.commit(Some("2".to_owned())).unwrap();
        assert_eq!(stats.stats.num_docs, 2);
        assert_eq!(engine.search(&base_req("keepword")).unwrap().hits.len(), 1);
        assert_eq!(engine.search(&base_req("goodretry")).unwrap().hits.len(), 1);
        assert_eq!(engine.search(&base_req("badfirst")).unwrap().hits.len(), 0);
        assert_eq!(engine.search(&base_req("badsecond")).unwrap().hits.len(), 0);
        engine.close().unwrap();
    }
}
