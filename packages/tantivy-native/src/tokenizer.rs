use std::collections::HashSet;
use std::hash::Hasher;

use fnv::FnvHasher;
use tantivy::tokenizer::{NgramTokenizer, Token, TokenStream, Tokenizer, MAX_TOKEN_LEN};
use unicode_normalization::char::canonical_combining_class;
use unicode_normalization::UnicodeNormalization;

pub const KIKI_TERMS_TOKENIZER: &str = "kiki_terms";
pub const KIKI_NORM_TOKENIZER: &str = "kiki_norm";
pub const KIKI_SUB_TOKENIZER: &str = "kiki_sub";
const MAX_TERM_CHARS: usize = 0xffff;

pub fn encode_token_for_tantivy(word: String) -> String {
    if word.len() <= MAX_TOKEN_LEN {
        return word;
    }
    let bytes = word.as_bytes();
    let mut hasher = FnvHasher::default();
    hasher.write(bytes);
    let digest = hasher.finish();
    let head_end = word.floor_char_boundary(32);
    let tail_start = word.ceil_char_boundary(word.len().saturating_sub(32));
    format!(
        "\x01h:{}:{:016x}:{}:{}",
        bytes.len(),
        digest,
        &word[..head_end],
        &word[tail_start..]
    )
}

#[inline]
pub fn is_cjk_char(ch: char) -> bool {
    let cp = ch as u32;
    (0x3400..=0x9FFF).contains(&cp)
        || (0x3040..=0x30FF).contains(&cp)
        || (0xFF00..=0xFFEF).contains(&cp)
}

#[inline]
pub fn is_norm_cjk_char(ch: char) -> bool {
    let cp = ch as u32;
    (0x3400..=0x9FFF).contains(&cp) || (0x3040..=0x30FF).contains(&cp)
}

#[inline]
pub fn is_ascii_word_char(ch: char) -> bool {
    ch.is_ascii_lowercase() || ch.is_ascii_digit()
}

#[inline]
pub fn is_ascii_ident_char(ch: char) -> bool {
    ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_'
}

pub fn normalize_literal(text: &str) -> String {
    if text.is_ascii() {
        text.to_ascii_lowercase()
    } else {
        text.nfkc().collect::<String>().to_lowercase()
    }
}

pub fn original_utf16_anchor(text: &str, norm_byte_start: usize) -> u32 {
    if text.is_ascii() {
        return norm_byte_start.min(text.len()) as u32;
    }
    let mut norm_bytes = 0usize;
    let mut orig_utf16 = 0usize;
    let mut chars = text.char_indices().peekable();

    while let Some((cluster_start, first_ch)) = chars.next() {
        let mut cluster_end = cluster_start + first_ch.len_utf8();
        let mut cluster_utf16 = first_ch.len_utf16();

        while let Some(&(next_idx, next_ch)) = chars.peek() {
            if canonical_combining_class(next_ch) == 0 {
                break;
            }
            chars.next();
            cluster_end = next_idx + next_ch.len_utf8();
            cluster_utf16 += next_ch.len_utf16();
        }

        let cluster = &text[cluster_start..cluster_end];
        let next_norm_bytes = norm_bytes + normalize_literal(cluster).len();
        if norm_bytes <= norm_byte_start && norm_byte_start < next_norm_bytes {
            return orig_utf16 as u32;
        }
        norm_bytes = next_norm_bytes;
        orig_utf16 += cluster_utf16;
    }

    orig_utf16 as u32
}

fn push_cjk_index_tokens(run: &[(usize, usize, char)], tokens: &mut Vec<Token>) {
    for i in 0..run.len() {
        let (start, end, ch) = run[i];
        let mut s = String::with_capacity(4);
        s.push(ch);
        tokens.push(Token {
            offset_from: start,
            offset_to: end,
            position: tokens.len(),
            text: s,
            position_length: 1,
        });
        if i + 1 < run.len() {
            let (_, end2, ch2) = run[i + 1];
            let mut bi = String::with_capacity(8);
            bi.push(ch);
            bi.push(ch2);
            tokens.push(Token {
                offset_from: start,
                offset_to: end2,
                position: tokens.len(),
                text: bi,
                position_length: 1,
            });
        }
    }
}

pub fn tokenize_terms_for_index(text: &str) -> Vec<Token> {
    let lower = text.to_lowercase();
    let mut tokens: Vec<Token> = Vec::new();
    let mut iter = lower.char_indices().peekable();

    while let Some(&(start, ch)) = iter.peek() {
        if is_ascii_word_char(ch) {
            let mut end = start;
            let mut word = String::new();
            let mut len = 0usize;
            while let Some(&(idx, c)) = iter.peek() {
                if !is_ascii_word_char(c) {
                    break;
                }
                iter.next();
                end = idx + c.len_utf8();
                if len < MAX_TERM_CHARS {
                    word.push(c);
                }
                len += 1;
            }
            if len > 0 && len <= MAX_TERM_CHARS {
                tokens.push(Token {
                    offset_from: start,
                    offset_to: end,
                    position: tokens.len(),
                    text: encode_token_for_tantivy(word),
                    position_length: 1,
                });
            }
        } else if is_cjk_char(ch) {
            let mut run: Vec<(usize, usize, char)> = Vec::new();
            while let Some(&(idx, c)) = iter.peek() {
                if !is_cjk_char(c) {
                    break;
                }
                iter.next();
                run.push((idx, idx + c.len_utf8(), c));
            }
            push_cjk_index_tokens(&run, &mut tokens);
        } else if !ch.is_ascii() && ch.is_alphanumeric() {
            let mut end = start;
            let mut word = String::new();
            let mut len = 0usize;
            while let Some(&(idx, c)) = iter.peek() {
                if c.is_ascii() || is_cjk_char(c) || !c.is_alphanumeric() {
                    break;
                }
                iter.next();
                end = idx + c.len_utf8();
                if len < MAX_TERM_CHARS {
                    word.push(c);
                }
                len += 1;
            }
            if len > 0 && len <= MAX_TERM_CHARS {
                tokens.push(Token {
                    offset_from: start,
                    offset_to: end,
                    position: tokens.len(),
                    text: encode_token_for_tantivy(word),
                    position_length: 1,
                });
            }
        } else {
            iter.next();
        }
    }

    tokens
}

pub fn tokenize_norm_for_index(text: &str) -> Vec<Token> {
    let norm = normalize_literal(text);
    let mut tokens: Vec<Token> = Vec::new();
    let mut iter = norm.char_indices().peekable();

    while let Some(&(start, ch)) = iter.peek() {
        if is_ascii_ident_char(ch) {
            let mut end = start;
            let mut word = String::new();
            let mut len = 0usize;
            while let Some(&(idx, c)) = iter.peek() {
                if !is_ascii_ident_char(c) {
                    break;
                }
                iter.next();
                end = idx + c.len_utf8();
                if len < MAX_TERM_CHARS {
                    word.push(c);
                }
                len += 1;
            }
            if len > 0 && len <= MAX_TERM_CHARS {
                tokens.push(Token {
                    offset_from: start,
                    offset_to: end,
                    position: tokens.len(),
                    text: encode_token_for_tantivy(word),
                    position_length: 1,
                });
            }
        } else if is_norm_cjk_char(ch) {
            let mut run: Vec<(usize, usize, char)> = Vec::new();
            while let Some(&(idx, c)) = iter.peek() {
                if !is_norm_cjk_char(c) {
                    break;
                }
                iter.next();
                run.push((idx, idx + c.len_utf8(), c));
            }
            push_cjk_index_tokens(&run, &mut tokens);
        } else {
            iter.next();
        }
    }

    tokens
}

pub fn query_terms_for_text(text: &str) -> Vec<String> {
    let lower = text.to_lowercase();
    let mut terms: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut iter = lower.chars().peekable();

    let mut push_unique = |term: String| {
        if seen.insert(term.clone()) {
            terms.push(term);
        }
    };

    while let Some(&ch) = iter.peek() {
        if is_ascii_word_char(ch) {
            let mut word = String::new();
            let mut len = 0usize;
            while let Some(&c) = iter.peek() {
                if !is_ascii_word_char(c) {
                    break;
                }
                iter.next();
                if len < MAX_TERM_CHARS {
                    word.push(c);
                }
                len += 1;
            }
            if len > 0 && len <= MAX_TERM_CHARS {
                push_unique(encode_token_for_tantivy(word));
            }
        } else if is_cjk_char(ch) {
            let mut run: Vec<char> = Vec::new();
            while let Some(&c) = iter.peek() {
                if !is_cjk_char(c) {
                    break;
                }
                iter.next();
                run.push(c);
            }
            if run.len() == 1 {
                push_unique(run[0].to_string());
            } else {
                for pair in run.windows(2) {
                    let mut bi = String::with_capacity(8);
                    bi.push(pair[0]);
                    bi.push(pair[1]);
                    push_unique(bi);
                }
            }
        } else if !ch.is_ascii() && ch.is_alphanumeric() {
            let mut word = String::new();
            let mut len = 0usize;
            while let Some(&c) = iter.peek() {
                if c.is_ascii() || is_cjk_char(c) || !c.is_alphanumeric() {
                    break;
                }
                iter.next();
                if len < MAX_TERM_CHARS {
                    word.push(c);
                }
                len += 1;
            }
            if len > 0 && len <= MAX_TERM_CHARS {
                push_unique(encode_token_for_tantivy(word));
            }
        } else {
            iter.next();
        }
    }

    terms
}

pub fn norm_cjk_query_terms(norm: &str) -> Vec<String> {
    let chars: Vec<char> = norm.chars().collect();
    if chars.is_empty() {
        return Vec::new();
    }
    if chars.len() == 1 {
        return vec![chars[0].to_string()];
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for pair in chars.windows(2) {
        let mut bi = String::with_capacity(8);
        bi.push(pair[0]);
        bi.push(pair[1]);
        if seen.insert(bi.clone()) {
            out.push(bi);
        }
    }
    out
}

pub fn sample_trigrams(normalized: &str, max_count: usize) -> Vec<String> {
    let mut tokenizer = NgramTokenizer::new(3, 3, false).expect("valid 3-gram bounds");
    let mut stream = tokenizer.token_stream(normalized);
    let mut all: Vec<String> = Vec::new();
    while stream.advance() {
        all.push(stream.token().text.clone());
    }
    let total = all.len();
    if total == 0 {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    if total <= max_count {
        for tri in all {
            if seen.insert(tri.clone()) {
                out.push(tri);
            }
        }
        return out;
    }
    let step = (total as f64) / (max_count as f64);
    for k in 0..max_count {
        let i = (((k as f64) * step).floor() as usize).min(total - 1);
        let tri = &all[i];
        if seen.insert(tri.clone()) {
            out.push(tri.clone());
        }
    }
    if let Some(last) = all.last() {
        if seen.insert(last.clone()) {
            out.push(last.clone());
        }
    }
    out
}

pub struct VecTokenStream {
    tokens: Vec<Token>,
    index: usize,
}

impl TokenStream for VecTokenStream {
    fn advance(&mut self) -> bool {
        if self.index < self.tokens.len() {
            self.index += 1;
            true
        } else {
            false
        }
    }

    fn token(&self) -> &Token {
        &self.tokens[self.index - 1]
    }

    fn token_mut(&mut self) -> &mut Token {
        &mut self.tokens[self.index - 1]
    }
}

#[derive(Clone)]
pub struct KikiTermsTokenizer;

impl Tokenizer for KikiTermsTokenizer {
    type TokenStream<'a> = VecTokenStream;

    fn token_stream<'a>(&'a mut self, text: &'a str) -> Self::TokenStream<'a> {
        VecTokenStream {
            tokens: tokenize_terms_for_index(text),
            index: 0,
        }
    }
}

#[derive(Clone)]
pub struct KikiNormTokenizer;

impl Tokenizer for KikiNormTokenizer {
    type TokenStream<'a> = VecTokenStream;

    fn token_stream<'a>(&'a mut self, text: &'a str) -> Self::TokenStream<'a> {
        VecTokenStream {
            tokens: tokenize_norm_for_index(text),
            index: 0,
        }
    }
}

#[derive(Clone)]
pub struct KikiSubTokenizer {
    ngram: NgramTokenizer,
    buf: String,
    tail: Token,
}

impl KikiSubTokenizer {
    pub fn new() -> Self {
        Self {
            ngram: NgramTokenizer::new(3, 3, false).expect("valid 3-gram bounds"),
            buf: String::new(),
            tail: Token::default(),
        }
    }
}

pub struct KikiSubTokenStream<'a> {
    inner: <NgramTokenizer as Tokenizer>::TokenStream<'a>,
    tail: &'a mut Token,
    has_tail: bool,
    emitted_tail: bool,
    in_tail: bool,
}

impl TokenStream for KikiSubTokenStream<'_> {
    fn advance(&mut self) -> bool {
        if !self.in_tail && self.inner.advance() {
            return true;
        }
        if self.has_tail && !self.emitted_tail {
            self.in_tail = true;
            self.emitted_tail = true;
            return true;
        }
        false
    }

    fn token(&self) -> &Token {
        if self.in_tail {
            self.tail
        } else {
            self.inner.token()
        }
    }

    fn token_mut(&mut self) -> &mut Token {
        if self.in_tail {
            self.tail
        } else {
            self.inner.token_mut()
        }
    }
}

impl Tokenizer for KikiSubTokenizer {
    type TokenStream<'a> = KikiSubTokenStream<'a>;

    fn token_stream<'a>(&'a mut self, text: &'a str) -> Self::TokenStream<'a> {
        self.buf = normalize_literal(text);
        self.tail.reset();

        let mut rev = self.buf.char_indices().rev();
        let last = rev.next();
        let second_last = rev.next();
        let has_tail = if let (Some(_), Some((tail_start, _))) = (last, second_last) {
            self.tail.position = 0;
            self.tail.offset_from = tail_start;
            self.tail.offset_to = self.buf.len();
            self.tail.position_length = 1;
            self.tail.text.clear();
            self.tail.text.push_str(&self.buf[tail_start..]);
            true
        } else {
            false
        };

        let inner = self.ngram.token_stream(self.buf.as_str());
        KikiSubTokenStream {
            inner,
            tail: &mut self.tail,
            has_tail,
            emitted_tail: false,
            in_tail: false,
        }
    }
}

fn is_ascii_ident_byte(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'
}

pub fn clause_position(normalized_text: &str, clause: &str, literal: bool) -> Option<usize> {
    if clause.is_empty() {
        return None;
    }
    let needs_word_boundary = !literal && clause.bytes().all(is_ascii_ident_byte);
    let bytes = normalized_text.as_bytes();
    let mut offset = 0usize;
    while offset <= normalized_text.len() {
        let rel = normalized_text[offset..].find(clause)?;
        let at = offset + rel;
        if !needs_word_boundary {
            return Some(at);
        }
        let left_ok = at == 0 || !is_ascii_ident_byte(bytes[at - 1]);
        let end = at + clause.len();
        let right_ok = end == bytes.len() || !is_ascii_ident_byte(bytes[end]);
        if left_ok && right_ok {
            return Some(at);
        }
        if let Some(ch) = normalized_text[at..].chars().next() {
            offset = at + ch.len_utf8();
        } else {
            break;
        }
    }
    None
}

pub fn match_history_clauses(
    text: &str,
    history_mode: &str,
    clauses: &[(String, bool)],
) -> bool {
    if clauses.is_empty() {
        return false;
    }
    let normalized = normalize_literal(text);
    let mut present_total = 0usize;
    let mut present_strong = 0usize;
    let mut has_any_strong = false;

    for (clause, weak) in clauses {
        if !*weak {
            has_any_strong = true;
        }
        let matched = clause_position(&normalized, clause, false).is_some();
        if matched {
            present_total += 1;
            if !*weak {
                present_strong += 1;
            }
        } else if history_mode == "all" {
            return false;
        }
    }

    match history_mode {
        "all" => present_total == clauses.len(),
        "any" => present_total > 0,
        "auto" => {
            if has_any_strong {
                present_strong > 0
            } else {
                present_total > 0
            }
        }
        _ => present_total > 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cjk_and_fullwidth_punctuation_parity() {
        let doc1: Vec<String> = tokenize_terms_for_index("你好，世界")
            .into_iter()
            .map(|t| t.text)
            .collect();
        let doc2: Vec<String> = tokenize_terms_for_index("你好世界")
            .into_iter()
            .map(|t| t.text)
            .collect();
        let q = query_terms_for_text("你好，世界");
        assert!(q.iter().all(|t| doc1.contains(t)));
        assert!(!q.iter().all(|t| doc2.contains(t)));
    }

    #[test]
    fn query_terms_use_bigrams_for_multichar_cjk() {
        assert_eq!(query_terms_for_text("锁"), vec!["锁"]);
        assert_eq!(query_terms_for_text("替换"), vec!["替换"]);
        assert_eq!(
            query_terms_for_text("内存泄漏"),
            vec!["内存", "存泄", "泄漏"]
        );
    }

    #[test]
    fn literal_nfkc_sub_tokens_and_original_anchor() {
        assert_eq!(normalize_literal("ＡＢ C++"), "ab c++");
        let mut sub_tok = KikiSubTokenizer::new();
        let mut stream = sub_tok.token_stream("苹果 ＡＢ");
        let mut sub = Vec::new();
        while stream.advance() {
            sub.push(stream.token().text.clone());
        }
        assert!(sub.iter().any(|t| t.starts_with("ab")));

        let combining = format!("{}needle", "e\u{0301}".repeat(110));
        let norm = normalize_literal(&combining);
        let pos = norm.find("needle").unwrap();
        assert_eq!(original_utf16_anchor(&combining, pos), 220);

        let ligatures = "ﬃ".repeat(100);
        let lig_norm = normalize_literal(&ligatures);
        let last_ffi = lig_norm.len() - 3;
        assert_eq!(original_utf16_anchor(&ligatures, last_ffi), 99);
    }

    #[test]
    fn norm_tokenizer_handles_fullwidth_and_halfwidth_katakana() {
        let ab: Vec<String> = tokenize_norm_for_index("ＡＢ")
            .into_iter()
            .map(|t| t.text)
            .collect();
        assert_eq!(ab, vec!["ab"]);

        let kata: Vec<String> = tokenize_norm_for_index("ｶﾀｶﾅ")
            .into_iter()
            .map(|t| t.text)
            .collect();
        assert!(kata.contains(&"カタ".to_owned()));
    }

    #[test]
    fn history_clause_word_boundary() {
        assert!(clause_position("state badge granted", "state badge", false).is_some());
        assert!(clause_position("state-badge not granted", "state badge", false).is_none());
        assert!(clause_position("foo_bar baz", "foo", false).is_none());
        assert!(clause_position("foo-bar baz", "foo", false).is_some());
    }
}
