mod engine;
mod schema;
mod tokenizer;

use std::path::PathBuf;
use std::sync::Arc;

use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Error, Result, Task};
use napi_derive::napi;

use crate::engine::{
    CommitOutput, DocInput, IndexStatsOutput, SearchHitOutput, SearchOutput, SearchQueryInput,
    TantivyEngine, WriterConfig,
};

#[napi(object)]
pub struct TantivyOpenOptions {
    pub writer_heap_bytes: Option<f64>,
    pub writer_threads: Option<u32>,
    pub merge_threads: Option<u32>,
    pub read_only: Option<bool>,
}

#[napi(object)]
pub struct TantivyDocInput {
    pub doc_id: String,
    pub session_id: String,
    pub file_key: String,
    pub workspace_id: String,
    pub agent_id: String,
    pub role: String,
    pub session_title: String,
    pub session_identity: String,
    pub time: f64,
    pub turn: Option<i64>,
    pub step_id: Option<String>,
    pub text: String,
}

#[napi(object)]
pub struct TantivyHistoryClause {
    pub text: String,
    pub weak: bool,
}

#[napi(object)]
pub struct TantivySearchRequest {
    pub query: String,
    pub mode: String,
    pub op: String,
    pub history_mode: Option<String>,
    pub history_clauses: Option<Vec<TantivyHistoryClause>>,
    pub session_id: Option<String>,
    pub agent_id: Option<String>,
    pub workspace_id: Option<String>,
    pub role: Option<String>,
    pub include_tool_output: bool,
    pub start_time: Option<f64>,
    pub end_time: Option<f64>,
    pub sort: String,
    pub limit: u32,
    pub boundary_score: Option<f64>,
    pub boundary_time: Option<f64>,
    pub boundary_doc_id: Option<String>,
    pub legacy_skip: Option<u32>,
    pub max_candidates: Option<u32>,
    pub deadline_ms: Option<u32>,
}

#[napi(object)]
pub struct TantivySearchHit {
    pub doc_id: String,
    pub session_id: String,
    pub workspace_id: String,
    pub session_title: String,
    pub session_identity: String,
    pub agent_id: String,
    pub role: String,
    pub text: String,
    pub time: f64,
    pub turn: Option<i64>,
    pub step_id: Option<String>,
    pub score: f64,
    pub anchor: Option<u32>,
}

#[napi(object)]
pub struct TantivySearchResponse {
    pub hits: Vec<TantivySearchHit>,
    pub has_more: bool,
    pub incomplete: Option<String>,
    pub elapsed_ms: f64,
    pub total_candidates: u32,
}

#[napi(object)]
pub struct TantivyStats {
    pub num_docs: f64,
    pub segment_count: u32,
    pub store_bytes: f64,
}

#[napi(object)]
pub struct TantivyCommitStats {
    pub opstamp: f64,
    pub num_docs: f64,
    pub segment_count: u32,
    pub store_bytes: f64,
}

fn to_i64_trunc(value: f64) -> i64 {
    if value.is_finite() {
        value.trunc() as i64
    } else {
        0
    }
}

fn to_positive_usize(value: f64) -> Option<usize> {
    if value.is_finite() && value >= 1.0 {
        Some(value.trunc() as usize)
    } else {
        None
    }
}

impl From<TantivyDocInput> for DocInput {
    fn from(d: TantivyDocInput) -> Self {
        Self {
            doc_id: d.doc_id,
            session_id: d.session_id,
            file_key: d.file_key,
            workspace_id: d.workspace_id,
            agent_id: d.agent_id,
            role: d.role,
            session_title: d.session_title,
            session_identity: d.session_identity,
            time: to_i64_trunc(d.time),
            turn: d.turn,
            step_id: d.step_id,
            text: d.text,
        }
    }
}

impl From<TantivySearchRequest> for SearchQueryInput {
    fn from(r: TantivySearchRequest) -> Self {
        Self {
            query: r.query,
            mode: r.mode,
            op: r.op,
            history_mode: r.history_mode,
            history_clauses: r
                .history_clauses
                .unwrap_or_default()
                .into_iter()
                .map(|c| (c.text, c.weak))
                .collect(),
            session_id: r.session_id,
            agent_id: r.agent_id,
            workspace_id: r.workspace_id,
            role: r.role,
            include_tool_output: r.include_tool_output,
            start_time: r.start_time.map(to_i64_trunc),
            end_time: r.end_time.map(to_i64_trunc),
            sort: r.sort,
            limit: r.limit.max(1) as usize,
            boundary_score: r.boundary_score,
            boundary_time: r.boundary_time.map(to_i64_trunc),
            boundary_doc_id: r.boundary_doc_id,
            legacy_skip: r.legacy_skip.map(|v| v as usize),
            max_candidates: r.max_candidates.unwrap_or(0) as usize,
            deadline_ms: r.deadline_ms.unwrap_or(0) as u64,
        }
    }
}

impl From<SearchHitOutput> for TantivySearchHit {
    fn from(h: SearchHitOutput) -> Self {
        Self {
            doc_id: h.doc_id,
            session_id: h.session_id,
            workspace_id: h.workspace_id,
            session_title: h.session_title,
            session_identity: h.session_identity,
            agent_id: h.agent_id,
            role: h.role,
            text: h.text,
            time: h.time as f64,
            turn: h.turn,
            step_id: h.step_id,
            score: h.score,
            anchor: h.anchor,
        }
    }
}

impl From<SearchOutput> for TantivySearchResponse {
    fn from(o: SearchOutput) -> Self {
        Self {
            hits: o.hits.into_iter().map(Into::into).collect(),
            has_more: o.has_more,
            incomplete: o.incomplete,
            elapsed_ms: o.elapsed_ms,
            total_candidates: o.total_candidates,
        }
    }
}

impl From<IndexStatsOutput> for TantivyStats {
    fn from(s: IndexStatsOutput) -> Self {
        Self {
            num_docs: s.num_docs as f64,
            segment_count: s.segment_count,
            store_bytes: s.store_bytes as f64,
        }
    }
}

impl From<CommitOutput> for TantivyCommitStats {
    fn from(c: CommitOutput) -> Self {
        Self {
            opstamp: c.opstamp as f64,
            num_docs: c.stats.num_docs as f64,
            segment_count: c.stats.segment_count,
            store_bytes: c.stats.store_bytes as f64,
        }
    }
}

pub struct OpenIndexTask {
    dir: PathBuf,
    writer_cfg: WriterConfig,
    read_only: bool,
}

impl Task for OpenIndexTask {
    type Output = Arc<TantivyEngine>;
    type JsValue = TantivyIndexHandle;

    fn compute(&mut self) -> Result<Self::Output> {
        TantivyEngine::open(self.dir.clone(), self.writer_cfg, self.read_only)
            .map(Arc::new)
            .map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(TantivyIndexHandle { engine: output })
    }
}

#[napi]
pub fn open_index(
    dir: String,
    options: Option<TantivyOpenOptions>,
) -> AsyncTask<OpenIndexTask> {
    let writer_cfg = WriterConfig {
        heap_bytes: options
            .as_ref()
            .and_then(|o| o.writer_heap_bytes)
            .and_then(to_positive_usize),
        writer_threads: options
            .as_ref()
            .and_then(|o| o.writer_threads)
            .filter(|&v| v > 0)
            .map(|v| v as usize),
        merge_threads: options
            .as_ref()
            .and_then(|o| o.merge_threads)
            .filter(|&v| v > 0)
            .map(|v| v as usize),
    };
    let read_only = options.as_ref().and_then(|o| o.read_only).unwrap_or(false);
    AsyncTask::new(OpenIndexTask {
        dir: PathBuf::from(dir),
        writer_cfg,
        read_only,
    })
}

pub struct AcquireWriterTask {
    engine: Arc<TantivyEngine>,
}

impl Task for AcquireWriterTask {
    type Output = bool;
    type JsValue = bool;

    fn compute(&mut self) -> Result<bool> {
        self.engine.acquire_writer().map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: bool) -> Result<bool> {
        Ok(output)
    }
}

pub struct UpsertBatchTask {
    engine: Arc<TantivyEngine>,
    docs: Vec<DocInput>,
}

impl Task for UpsertBatchTask {
    type Output = u32;
    type JsValue = u32;

    fn compute(&mut self) -> Result<u32> {
        let docs = std::mem::take(&mut self.docs);
        self.engine.upsert_batch(docs).map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: u32) -> Result<u32> {
        Ok(output)
    }
}

pub enum DeleteTarget {
    Session(String),
    FileKey(String),
    DocId(String),
}

pub struct DeleteTask {
    engine: Arc<TantivyEngine>,
    target: DeleteTarget,
}

impl Task for DeleteTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> Result<()> {
        match &self.target {
            DeleteTarget::Session(id) => self.engine.delete_by_session(id),
            DeleteTarget::FileKey(key) => self.engine.delete_by_file_key(key),
            DeleteTarget::DocId(id) => self.engine.delete_by_doc_id(id),
        }
        .map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, _output: ()) -> Result<()> {
        Ok(())
    }
}

pub struct CommitTask {
    engine: Arc<TantivyEngine>,
    payload: Option<String>,
}

impl Task for CommitTask {
    type Output = CommitOutput;
    type JsValue = TantivyCommitStats;

    fn compute(&mut self) -> Result<CommitOutput> {
        self.engine
            .commit(self.payload.clone())
            .map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: CommitOutput) -> Result<TantivyCommitStats> {
        Ok(output.into())
    }
}

pub struct RollbackTask {
    engine: Arc<TantivyEngine>,
}

impl Task for RollbackTask {
    type Output = u64;
    type JsValue = f64;

    fn compute(&mut self) -> Result<u64> {
        self.engine.rollback().map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: u64) -> Result<f64> {
        Ok(output as f64)
    }
}

pub struct CommitPayloadTask {
    engine: Arc<TantivyEngine>,
}

impl Task for CommitPayloadTask {
    type Output = Option<String>;
    type JsValue = Option<String>;

    fn compute(&mut self) -> Result<Option<String>> {
        self.engine.commit_payload().map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Option<String>) -> Result<Option<String>> {
        Ok(output)
    }
}

pub struct ReloadTask {
    engine: Arc<TantivyEngine>,
}

impl Task for ReloadTask {
    type Output = IndexStatsOutput;
    type JsValue = TantivyStats;

    fn compute(&mut self) -> Result<IndexStatsOutput> {
        self.engine.reload().map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: IndexStatsOutput) -> Result<TantivyStats> {
        Ok(output.into())
    }
}

pub struct ClearAllTask {
    engine: Arc<TantivyEngine>,
    payload: Option<String>,
}

impl Task for ClearAllTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> Result<()> {
        self.engine
            .clear_all(self.payload.clone())
            .map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, _output: ()) -> Result<()> {
        Ok(())
    }
}

pub struct StatsTask {
    engine: Arc<TantivyEngine>,
}

impl Task for StatsTask {
    type Output = IndexStatsOutput;
    type JsValue = TantivyStats;

    fn compute(&mut self) -> Result<IndexStatsOutput> {
        self.engine.stats().map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: IndexStatsOutput) -> Result<TantivyStats> {
        Ok(output.into())
    }
}

pub struct SearchTask {
    engine: Arc<TantivyEngine>,
    request: SearchQueryInput,
}

impl Task for SearchTask {
    type Output = SearchOutput;
    type JsValue = TantivySearchResponse;

    fn compute(&mut self) -> Result<SearchOutput> {
        self.engine.search(&self.request).map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: SearchOutput) -> Result<TantivySearchResponse> {
        Ok(output.into())
    }
}

pub struct CloseTask {
    engine: Arc<TantivyEngine>,
}

impl Task for CloseTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> Result<()> {
        self.engine.close().map_err(Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, _output: ()) -> Result<()> {
        Ok(())
    }
}

#[napi]
pub struct TantivyIndexHandle {
    engine: Arc<TantivyEngine>,
}

#[napi]
impl TantivyIndexHandle {
    #[napi]
    pub fn acquire_writer(&self) -> AsyncTask<AcquireWriterTask> {
        AsyncTask::new(AcquireWriterTask {
            engine: Arc::clone(&self.engine),
        })
    }

    #[napi]
    pub fn upsert_batch(&self, docs: Vec<TantivyDocInput>) -> AsyncTask<UpsertBatchTask> {
        AsyncTask::new(UpsertBatchTask {
            engine: Arc::clone(&self.engine),
            docs: docs.into_iter().map(Into::into).collect(),
        })
    }

    #[napi]
    pub fn delete_by_session(&self, session_id: String) -> AsyncTask<DeleteTask> {
        AsyncTask::new(DeleteTask {
            engine: Arc::clone(&self.engine),
            target: DeleteTarget::Session(session_id),
        })
    }

    #[napi]
    pub fn delete_by_file_key(&self, file_key: String) -> AsyncTask<DeleteTask> {
        AsyncTask::new(DeleteTask {
            engine: Arc::clone(&self.engine),
            target: DeleteTarget::FileKey(file_key),
        })
    }

    #[napi]
    pub fn delete_by_doc_id(&self, doc_id: String) -> AsyncTask<DeleteTask> {
        AsyncTask::new(DeleteTask {
            engine: Arc::clone(&self.engine),
            target: DeleteTarget::DocId(doc_id),
        })
    }

    #[napi]
    pub fn commit(&self, payload: Option<String>) -> AsyncTask<CommitTask> {
        AsyncTask::new(CommitTask {
            engine: Arc::clone(&self.engine),
            payload,
        })
    }

    #[napi]
    pub fn rollback(&self) -> AsyncTask<RollbackTask> {
        AsyncTask::new(RollbackTask {
            engine: Arc::clone(&self.engine),
        })
    }

    #[napi]
    pub fn commit_payload(&self) -> AsyncTask<CommitPayloadTask> {
        AsyncTask::new(CommitPayloadTask {
            engine: Arc::clone(&self.engine),
        })
    }

    #[napi]
    pub fn reload(&self) -> AsyncTask<ReloadTask> {
        AsyncTask::new(ReloadTask {
            engine: Arc::clone(&self.engine),
        })
    }

    #[napi]
    pub fn clear_all(&self, payload: Option<String>) -> AsyncTask<ClearAllTask> {
        AsyncTask::new(ClearAllTask {
            engine: Arc::clone(&self.engine),
            payload,
        })
    }

    #[napi]
    pub fn stats(&self) -> AsyncTask<StatsTask> {
        AsyncTask::new(StatsTask {
            engine: Arc::clone(&self.engine),
        })
    }

    #[napi]
    pub fn search(&self, request: TantivySearchRequest) -> AsyncTask<SearchTask> {
        AsyncTask::new(SearchTask {
            engine: Arc::clone(&self.engine),
            request: request.into(),
        })
    }

    #[napi]
    pub fn close(&self) -> AsyncTask<CloseTask> {
        AsyncTask::new(CloseTask {
            engine: Arc::clone(&self.engine),
        })
    }
}
