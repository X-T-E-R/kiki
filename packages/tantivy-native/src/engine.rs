use std::cmp::{Ordering, Reverse};
use std::collections::{BinaryHeap, HashSet};
use std::fs;
use std::ops::Bound;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant};

use tantivy::collector::{Collector, SegmentCollector, TopDocs};
use tantivy::columnar::{Column, StrColumn};
use tantivy::directory::MmapDirectory;
use tantivy::indexer::IndexWriterOptions;
use tantivy::query::{AllQuery, BooleanQuery, Occur, Query, RangeQuery, TermQuery, TermSetQuery, Weight};
use tantivy::schema::{IndexRecordOption, Value};
use tantivy::{
    DocAddress, DocId, Index, IndexReader, IndexWriter, Order, ReloadPolicy, Score, Searcher,
    SegmentOrdinal, SegmentReader, TantivyDocument, Term,
};

use crate::schema::{build_schema, index_settings, register_tokenizers, IndexFields, SCHEMA_VERSION};
use crate::tokenizer::{
    is_cjk_char, match_history_clauses, normalize_literal, query_terms_for_text, sample_trigrams,
};

const DEFAULT_WRITER_HEAP_BYTES: usize = 32 * 1024 * 1024;
const MIN_WRITER_HEAP_BYTES: usize = 16 * 1024 * 1024;
const MAX_WRITER_HEAP_BYTES: usize = 128 * 1024 * 1024;
const SCHEMA_MARKER_FILE: &str = ".kiki-tantivy-schema-v1";
const MAX_PREFIX_TERMS: usize = 4096;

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
    writer_heap_bytes: usize,
    read_only: bool,
}

pub struct TantivyEngine {
    state: RwLock<Option<OpenState>>,
}

impl TantivyEngine {
    pub fn open(
        dir: PathBuf,
        writer_heap_bytes: Option<usize>,
        read_only: bool,
    ) -> Result<Self, String> {
        fs::create_dir_all(&dir)
            .map_err(|e| format!("failed to create tantivy directory {}: {e}", dir.display()))?;

        let (schema, fields) = build_schema();
        let marker_path = dir.join(SCHEMA_MARKER_FILE);
        let meta_path = dir.join("meta.json");

        if !read_only && meta_path.exists() && !marker_path.exists() {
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

        let heap = writer_heap_bytes
            .unwrap_or(DEFAULT_WRITER_HEAP_BYTES)
            .clamp(MIN_WRITER_HEAP_BYTES, MAX_WRITER_HEAP_BYTES);

        let initial_writer = if read_only {
            None
        } else {
            let writer = create_writer(&index, heap)?;
            Some(writer)
        };

        Ok(Self {
            state: RwLock::new(Some(OpenState {
                dir,
                index,
                reader,
                fields,
                writer: Mutex::new(initial_writer),
                writer_heap_bytes: heap,
                read_only,
            })),
        })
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
            let writer = create_writer(&state.index, state.writer_heap_bytes)?;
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
        let deadline = started + Duration::from_millis(req.deadline_ms.max(1));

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
        let needs_post_filter = is_literal
            || has_history_filter
            || req.boundary_doc_id.is_some()
            || req.legacy_skip.is_some();

        let target_needed = req.legacy_skip.unwrap_or(0) + req.limit + 1;
        let max_candidates = req.max_candidates.max(target_needed).min(100_000);

        let initial_fetch = if needs_post_filter {
            (target_needed * 4).max(256).min(max_candidates)
        } else {
            (target_needed + 64).min(max_candidates)
        };

        let mut fetch_limit = initial_fetch;
        let mut final_hits: Vec<SearchHitOutput> = Vec::new();
        let mut incomplete: Option<String> = None;
        let mut total_candidates: usize = 0;

        loop {
            if Instant::now() >= deadline {
                incomplete = Some("deadline".to_owned());
                break;
            }

            let mut collector_timed_out = false;
            let raw_addrs: Vec<(f64, DocAddress)> = match effective_sort {
                "time_desc" => {
                    let top = TopDocs::with_limit(fetch_limit)
                        .order_by_fast_field::<i64>("time", Order::Desc);
                    searcher
                        .search(&*query, &top)
                        .map_err(|e| format!("tantivy search failed: {e}"))?
                        .into_iter()
                        .map(|(_t, addr)| (0.0f64, addr))
                        .collect()
                }
                "time_asc" => {
                    let top = TopDocs::with_limit(fetch_limit)
                        .order_by_fast_field::<i64>("time", Order::Asc);
                    searcher
                        .search(&*query, &top)
                        .map_err(|e| format!("tantivy search failed: {e}"))?
                        .into_iter()
                        .map(|(_t, addr)| (0.0f64, addr))
                        .collect()
                }
                _ => {
                    let collector = FilteredWandCollector {
                        limit: fetch_limit,
                        spec: WandFilterSpec::from_request(req, deadline),
                        timed_out: AtomicBool::new(false),
                    };
                    let results = searcher
                        .search(&*query, &collector)
                        .map_err(|e| format!("tantivy wand search failed: {e}"))?;
                    collector_timed_out = collector.timed_out.load(AtomicOrdering::Relaxed);
                    results
                        .into_iter()
                        .map(|(score, addr)| (score as f64, addr))
                        .collect()
                }
            };

            total_candidates = raw_addrs.len();
            let exhausted = !collector_timed_out && raw_addrs.len() < fetch_limit;

            let mut confirmed: Vec<SearchHitOutput> = Vec::with_capacity(raw_addrs.len().min(target_needed + 64));
            let mut hit_deadline = collector_timed_out;

            for (idx, (score, addr)) in raw_addrs.into_iter().enumerate() {
                if (idx & 63) == 0 && Instant::now() >= deadline {
                    hit_deadline = true;
                    break;
                }
                let doc: TantivyDocument = searcher
                    .doc(addr)
                    .map_err(|e| format!("failed to read stored doc: {e}"))?;
                let mut hit = extract_hit(&doc, fields, score);

                if let Some(ref needle) = literal_needle {
                    let norm_body = normalize_literal(&hit.text);
                    let Some(byte_pos) = norm_body.find(needle.as_str()) else {
                        continue;
                    };
                    let utf16_anchor = norm_body[..byte_pos].encode_utf16().count() as u32;
                    hit.score = 0.0;
                    hit.anchor = Some(utf16_anchor);
                } else if has_history_filter {
                    let mode_str = req.history_mode.as_deref().unwrap_or("auto");
                    if hit.role == "title"
                        || !match_history_clauses(&hit.text, mode_str, &req.history_clauses)
                    {
                        continue;
                    }
                }

                if !after_boundary(effective_sort, req, &hit) {
                    continue;
                }

                confirmed.push(hit);
            }

            sort_hits(effective_sort, &mut confirmed);
            final_hits = confirmed;

            if hit_deadline {
                incomplete = Some("deadline".to_owned());
                break;
            }

            if exhausted || final_hits.len() >= target_needed {
                break;
            }

            if fetch_limit >= max_candidates {
                incomplete = Some("candidate_cap".to_owned());
                break;
            }

            fetch_limit = (fetch_limit * 4).min(max_candidates);
        }

        let skip = req.legacy_skip.unwrap_or(0);
        let sliced: Vec<SearchHitOutput> = if skip > 0 {
            final_hits.into_iter().skip(skip).collect()
        } else {
            final_hits
        };
        let has_more = sliced.len() > req.limit;
        let hits: Vec<SearchHitOutput> = sliced.into_iter().take(req.limit).collect();

        Ok(SearchOutput {
            hits,
            has_more,
            incomplete,
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
            total_candidates: total_candidates as u32,
        })
    }
}

fn create_writer(index: &Index, heap_bytes: usize) -> Result<IndexWriter, String> {
    let num_worker_threads = if heap_bytes >= 64 * 1024 * 1024 { 2 } else { 1 };
    let budget_per_thread = (heap_bytes / num_worker_threads).max(16 * 1024 * 1024);
    let options = IndexWriterOptions::builder()
        .num_worker_threads(num_worker_threads)
        .memory_budget_per_thread(budget_per_thread)
        .num_merge_threads(1)
        .build();
    index
        .writer_with_options(options)
        .map_err(|e| format!("failed to acquire tantivy writer: {e}"))
}

#[inline]
fn prev_f32(v: f32) -> f32 {
    if !v.is_finite() || v <= 0.0 {
        return Score::MIN;
    }
    let bits = v.to_bits();
    if bits == 0 {
        Score::MIN
    } else {
        f32::from_bits(bits - 1)
    }
}

struct WandFilterSpec<'a> {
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
    deadline: Instant,
}

impl<'a> WandFilterSpec<'a> {
    fn from_request(req: &'a SearchQueryInput, deadline: Instant) -> Self {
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
            deadline,
        }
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
    spec: &WandFilterSpec<'_>,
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
}

impl SegmentFastFilter {
    fn open(reader: &SegmentReader, spec: &WandFilterSpec<'_>) -> tantivy::Result<Option<Self>> {
        if let (Some(lo), Some(hi)) = (spec.min_time, spec.max_time) {
            if lo > hi {
                return Ok(None);
            }
        }
        let Some(session) = resolve_required_str_filter(reader, "session_id", spec.session_id)? else {
            return Ok(None);
        };
        let Some(agent) = resolve_required_str_filter(reader, "agent_id", spec.agent_id)? else {
            return Ok(None);
        };
        let Some(workspace) = resolve_required_str_filter(reader, "workspace_id", spec.workspace_id)? else {
            return Ok(None);
        };
        let Some(role) = resolve_role_filter(reader, spec)? else {
            return Ok(None);
        };
        let time = reader.fast_fields().i64("time").ok();
        Ok(Some(Self {
            session,
            agent,
            workspace,
            role,
            time,
        }))
    }

    #[inline]
    fn doc_time(&self, doc: DocId) -> i64 {
        self.time.as_ref().and_then(|c| c.first(doc)).unwrap_or(0)
    }

    #[inline]
    fn matches(&self, doc: DocId, doc_time: i64, spec: &WandFilterSpec<'_>) -> bool {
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
}

#[derive(Clone, Copy)]
struct WandEntry {
    score: Score,
    time: i64,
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
            .then_with(|| other.doc.cmp(&self.doc))
    }
}

struct DummySegmentCollector;

impl SegmentCollector for DummySegmentCollector {
    type Fruit = Vec<(Score, i64, DocAddress)>;

    fn collect(&mut self, _doc: DocId, _score: Score) {}

    fn harvest(self) -> Self::Fruit {
        Vec::new()
    }
}

struct FilteredWandCollector<'a> {
    limit: usize,
    spec: WandFilterSpec<'a>,
    timed_out: AtomicBool,
}

impl<'a> Collector for FilteredWandCollector<'a> {
    type Fruit = Vec<(Score, DocAddress)>;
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
        let mut all: Vec<(Score, i64, DocAddress)> = segment_fruits.into_iter().flatten().collect();
        all.sort_by(|a, b| {
            b.0.total_cmp(&a.0)
                .then_with(|| b.1.cmp(&a.1))
                .then_with(|| a.2.cmp(&b.2))
        });
        all.truncate(self.limit);
        Ok(all.into_iter().map(|(s, _t, addr)| (s, addr)).collect())
    }

    fn collect_segment(
        &self,
        weight: &dyn Weight,
        segment_ord: u32,
        reader: &SegmentReader,
    ) -> tantivy::Result<<Self::Child as SegmentCollector>::Fruit> {
        if self.limit == 0 || self.timed_out.load(AtomicOrdering::Relaxed) {
            return Ok(Vec::new());
        }
        let Some(seg_filter) = SegmentFastFilter::open(reader, &self.spec)? else {
            return Ok(Vec::new());
        };
        let alive_bitset = reader.alive_bitset();
        let k = self.limit;
        let mut heap: BinaryHeap<Reverse<WandEntry>> = BinaryHeap::with_capacity(k + 1);
        let mut threshold = Score::MIN;
        let mut visits: u32 = 0;

        weight.for_each_pruning(Score::MIN, reader, &mut |doc, score| {
            visits = visits.wrapping_add(1);
            if (visits & 4095) == 0 && Instant::now() >= self.spec.deadline {
                self.timed_out.store(true, AtomicOrdering::Relaxed);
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
            if let Some(b_score) = self.spec.boundary_score {
                let s64 = score as f64;
                if s64 > b_score {
                    return threshold;
                }
                if s64 == b_score {
                    if let Some(b_time) = self.spec.boundary_time {
                        if doc_time > b_time {
                            return threshold;
                        }
                    }
                }
            }
            let entry = WandEntry {
                score,
                time: doc_time,
                doc,
            };
            if heap.len() < k {
                heap.push(Reverse(entry));
                if heap.len() == k {
                    if let Some(Reverse(min_entry)) = heap.peek() {
                        threshold = prev_f32(min_entry.score);
                    }
                }
            } else if let Some(Reverse(min_entry)) = heap.peek() {
                if entry > *min_entry {
                    heap.pop();
                    heap.push(Reverse(entry));
                    if let Some(Reverse(new_min)) = heap.peek() {
                        threshold = prev_f32(new_min.score);
                    }
                }
            }
            threshold
        })?;

        Ok(heap
            .into_vec()
            .into_iter()
            .map(|Reverse(e)| (e.score, e.time, DocAddress::new(segment_ord, e.doc)))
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
        let Some(q) = build_history_query(searcher, fields, history_mode, &req.history_clauses)? else {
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
        if is_cjk_char(chars[0]) && is_cjk_char(chars[1]) {
            return Ok(Some(Box::new(TermQuery::new(
                Term::from_field_text(fields.body, &needle),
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
        let mut parts: Vec<(Occur, Box<dyn Query>)> = Vec::new();
        let terms = query_terms_for_text(clause_text);
        for t in &terms {
            parts.push((
                Occur::Must,
                Box::new(TermQuery::new(
                    Term::from_field_text(fields.body, t),
                    IndexRecordOption::WithFreqs,
                )),
            ));
        }

        let norm = normalize_literal(clause_text);
        let has_non_term_chars = norm
            .chars()
            .any(|c| !c.is_ascii_lowercase() && !c.is_ascii_digit() && !is_cjk_char(c));
        let char_len = norm.chars().count();
        if has_non_term_chars && char_len >= 3 {
            for tri in sample_trigrams(&norm, 16) {
                parts.push((
                    Occur::Must,
                    Box::new(TermQuery::new(
                        Term::from_field_text(fields.body_sub, &tri),
                        IndexRecordOption::Basic,
                    )),
                ));
            }
        } else if parts.is_empty() && char_len == 2 {
            if let Some(sub_q) = build_sub_prefix_query(searcher, fields, &norm)? {
                parts.push((Occur::Must, sub_q));
            } else {
                if history_mode == "all" {
                    return Ok(None);
                }
                continue;
            }
        } else if parts.is_empty() {
            parts.push((Occur::Must, Box::new(AllQuery)));
        }

        let clause_query: Box<dyn Query> = if parts.len() == 1 {
            parts.pop().unwrap().1
        } else {
            Box::new(BooleanQuery::new(parts))
        };
        clause_queries.push((occur, clause_query));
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

fn after_boundary(effective_sort: &str, req: &SearchQueryInput, hit: &SearchHitOutput) -> bool {
    let Some(ref bk) = req.boundary_doc_id else {
        return true;
    };
    let Some(bt) = req.boundary_time else {
        return true;
    };
    match effective_sort {
        "score" => {
            let bs = req.boundary_score.unwrap_or(0.0);
            match bs.partial_cmp(&hit.score).unwrap_or(Ordering::Equal) {
                Ordering::Greater => true,
                Ordering::Less => false,
                Ordering::Equal => match bt.cmp(&hit.time) {
                    Ordering::Greater => true,
                    Ordering::Less => false,
                    Ordering::Equal => hit.doc_id.as_str() > bk.as_str(),
                },
            }
        }
        "time_asc" => match hit.time.cmp(&bt) {
            Ordering::Greater => true,
            Ordering::Less => false,
            Ordering::Equal => hit.doc_id.as_str() > bk.as_str(),
        },
        _ => match bt.cmp(&hit.time) {
            Ordering::Greater => true,
            Ordering::Less => false,
            Ordering::Equal => hit.doc_id.as_str() > bk.as_str(),
        },
    }
}

fn sort_hits(effective_sort: &str, hits: &mut [SearchHitOutput]) {
    hits.sort_by(|a, b| match effective_sort {
        "score" => b
            .score
            .partial_cmp(&a.score)
            .unwrap_or(Ordering::Equal)
            .then_with(|| b.time.cmp(&a.time))
            .then_with(|| a.doc_id.cmp(&b.doc_id)),
        "time_asc" => a
            .time
            .cmp(&b.time)
            .then_with(|| a.doc_id.cmp(&b.doc_id)),
        _ => b
            .time
            .cmp(&a.time)
            .then_with(|| a.doc_id.cmp(&b.doc_id)),
    });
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

    struct TempDirGuard(PathBuf);
    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "kiki-tantivy-test-{label}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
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
            max_candidates: 10_000,
            deadline_ms: 5_000,
        }
    }

    #[test]
    fn filtered_wand_never_raises_threshold_on_filtered_docs_and_persists_payload() {
        let dir = TempDirGuard::new("wand");
        let engine = TantivyEngine::open(dir.path().to_path_buf(), Some(32 * 1024 * 1024), false).unwrap();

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
        docs.push(mk_doc("tool-1", "ws-target", "tool", 2000, "Bun Deno Node 替换 调查 调研"));
        docs.push(mk_doc("hit-low", "ws-target", "user", 3000, "Node 替换"));
        docs.push(mk_doc("hit-high", "ws-target", "assistant", 2500, "Bun Deno Node 替换 调查 调研"));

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
        let dir = TempDirGuard::new("longtok");
        let engine = TantivyEngine::open(dir.path().to_path_buf(), Some(32 * 1024 * 1024), false).unwrap();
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
}
