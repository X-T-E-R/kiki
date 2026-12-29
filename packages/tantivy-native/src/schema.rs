use tantivy::schema::{
    Field, IndexRecordOption, NumericOptions, Schema, TextFieldIndexing, TextOptions, FAST,
    STORED, STRING,
};
use tantivy::store::{Compressor, ZstdCompressor};
use tantivy::{Index, IndexSettings};

use crate::tokenizer::{
    KikiNormTokenizer, KikiSubTokenizer, KikiTermsTokenizer, KIKI_NORM_TOKENIZER,
    KIKI_SUB_TOKENIZER, KIKI_TERMS_TOKENIZER,
};

pub const SCHEMA_VERSION: u32 = 2;

#[derive(Clone, Copy)]
pub struct IndexFields {
    pub doc_id: Field,
    pub session_id: Field,
    pub file_key: Field,
    pub workspace_id: Field,
    pub agent_id: Field,
    pub role: Field,
    pub session_title: Field,
    pub session_identity: Field,
    pub time: Field,
    pub turn: Field,
    pub step_id: Field,
    pub body: Field,
    pub body_norm: Field,
    pub body_sub: Field,
}

pub fn build_schema() -> (Schema, IndexFields) {
    let mut builder = Schema::builder();

    let doc_id = builder.add_text_field("doc_id", STRING | FAST | STORED);
    let session_id = builder.add_text_field("session_id", STRING | FAST | STORED);
    let file_key = builder.add_text_field("file_key", STRING | STORED);
    let workspace_id = builder.add_text_field("workspace_id", STRING | FAST | STORED);
    let agent_id = builder.add_text_field("agent_id", STRING | FAST | STORED);
    let role = builder.add_text_field("role", STRING | FAST | STORED);
    let session_title = builder.add_text_field("session_title", STORED);
    let session_identity = builder.add_text_field("session_identity", STORED);

    let time_opts = NumericOptions::default()
        .set_indexed()
        .set_fast()
        .set_stored();
    let time = builder.add_i64_field("time", time_opts);
    let turn = builder.add_i64_field("turn", STORED);
    let step_id = builder.add_text_field("step_id", STORED);

    let body_indexing = TextFieldIndexing::default()
        .set_tokenizer(KIKI_TERMS_TOKENIZER)
        .set_index_option(IndexRecordOption::WithFreqs);
    let body_opts = TextOptions::default()
        .set_indexing_options(body_indexing)
        .set_stored();
    let body = builder.add_text_field("body", body_opts);

    let norm_indexing = TextFieldIndexing::default()
        .set_tokenizer(KIKI_NORM_TOKENIZER)
        .set_index_option(IndexRecordOption::WithFreqs);
    let norm_opts = TextOptions::default().set_indexing_options(norm_indexing);
    let body_norm = builder.add_text_field("body_norm", norm_opts);

    let sub_indexing = TextFieldIndexing::default()
        .set_tokenizer(KIKI_SUB_TOKENIZER)
        .set_index_option(IndexRecordOption::Basic);
    let sub_opts = TextOptions::default().set_indexing_options(sub_indexing);
    let body_sub = builder.add_text_field("body_sub", sub_opts);

    let schema = builder.build();
    let fields = IndexFields {
        doc_id,
        session_id,
        file_key,
        workspace_id,
        agent_id,
        role,
        session_title,
        session_identity,
        time,
        turn,
        step_id,
        body,
        body_norm,
        body_sub,
    };

    (schema, fields)
}

pub fn index_settings() -> IndexSettings {
    let mut settings = IndexSettings::default();
    settings.docstore_compression = Compressor::Zstd(ZstdCompressor::default());
    settings
}

pub fn register_tokenizers(index: &Index) {
    let manager = index.tokenizers();
    manager.register(KIKI_TERMS_TOKENIZER, KikiTermsTokenizer);
    manager.register(KIKI_NORM_TOKENIZER, KikiNormTokenizer);
    manager.register(KIKI_SUB_TOKENIZER, KikiSubTokenizer::new());
}
