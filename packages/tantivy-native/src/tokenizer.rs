use std::collections::HashSet;
use tantivy::tokenizer::{Token, TokenStream, Tokenizer};
use unicode_normalization::UnicodeNormalization;

pub const KIKI_TERMS_TOKENIZER: &str = "kiki_terms";
pub const KIKI_SUB_TOKENIZER: &str = "kiki_sub";
const MAX_TERM_CHARS: usize = 0xffff;
const SAFE_TANTIVY_TOKEN_BYTES: usize = 60_000;

fn fnv1a_64(bytes: &[u8], basis: u64, prime: u64) -> u64 {
    let mut hash = basis;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(prime);
    }
    hash
}

fn floor_char_boundary(s: &str, max_bytes: usize) -> usize {
    if max_bytes >= s.len() {
        return s.len();
    }
    let mut idx = max_bytes;
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn ceil_char_boundary(s: &str, min_bytes: usize) -> usize {
    if min_bytes == 0 {
        return 0;
    }
    let mut idx = min_bytes.min(s.len());
    while idx < s.len() && !s.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

pub fn encode_token_for_tantivy(word: String) -> String {
    if word.len() <= SAFE_TANTIVY_TOKEN_BYTES {
        return word;
    }
    let bytes = word.as_bytes();
    let h1 = fnv1a_64(bytes, 0xcbf29ce484222325, 0x00000100000001b3);
    let h2 = fnv1a_64(bytes, 0x84222325cbf29ce4, 0x9e3779b185ebca87);
    let head_end = floor_char_boundary(&word, 32);
    let tail_start = ceil_char_boundary(&word, word.len().saturating_sub(32));
    format!(
        "\x01h:{}:{:016x}:{:016x}:{}:{}",
        bytes.len(),
        h1,
        h2,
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
pub fn is_ascii_word_char(ch: char) -> bool {
    ch.is_ascii_lowercase() || ch.is_ascii_digit()
}

pub fn normalize_literal(text: &str) -> String {
    if text.is_ascii() {
        text.to_ascii_lowercase()
    } else {
        text.nfkc().collect::<String>().to_lowercase()
    }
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

pub fn tokenize_sub_for_index(text: &str) -> Vec<Token> {
    let norm = normalize_literal(text);
    let chars: Vec<(usize, char)> = norm.char_indices().collect();
    let n = chars.len();
    if n < 2 {
        return Vec::new();
    }
    if n == 2 {
        return vec![Token {
            offset_from: 0,
            offset_to: norm.len(),
            position: 0,
            text: norm,
            position_length: 1,
        }];
    }
    let mut tokens = Vec::with_capacity(n - 1);
    for i in 0..=(n - 3) {
        let start = chars[i].0;
        let end = if i + 3 < n { chars[i + 3].0 } else { norm.len() };
        tokens.push(Token {
            offset_from: start,
            offset_to: end,
            position: tokens.len(),
            text: norm[start..end].to_owned(),
            position_length: 1,
        });
    }
    let tail_start = chars[n - 2].0;
    tokens.push(Token {
        offset_from: tail_start,
        offset_to: norm.len(),
        position: tokens.len(),
        text: norm[tail_start..].to_owned(),
        position_length: 1,
    });
    tokens
}

pub fn sample_trigrams(normalized: &str, max_count: usize) -> Vec<String> {
    let chars: Vec<(usize, char)> = normalized.char_indices().collect();
    let n = chars.len();
    if n < 3 {
        return Vec::new();
    }
    let total = n - 2;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    if total <= max_count {
        for i in 0..total {
            let start = chars[i].0;
            let end = if i + 3 < n {
                chars[i + 3].0
            } else {
                normalized.len()
            };
            let slice = &normalized[start..end];
            if seen.insert(slice.to_owned()) {
                out.push(slice.to_owned());
            }
        }
        return out;
    }
    let step = (total as f64) / (max_count as f64);
    for k in 0..max_count {
        let i = ((k as f64) * step).floor() as usize;
        let i = i.min(total - 1);
        let start = chars[i].0;
        let end = if i + 3 < n {
            chars[i + 3].0
        } else {
            normalized.len()
        };
        let slice = &normalized[start..end];
        if seen.insert(slice.to_owned()) {
            out.push(slice.to_owned());
        }
    }
    let last_start = chars[total - 1].0;
    let last_slice = &normalized[last_start..];
    if seen.insert(last_slice.to_owned()) {
        out.push(last_slice.to_owned());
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
pub struct KikiSubTokenizer;

impl Tokenizer for KikiSubTokenizer {
    type TokenStream<'a> = VecTokenStream;

    fn token_stream<'a>(&'a mut self, text: &'a str) -> Self::TokenStream<'a> {
        VecTokenStream {
            tokens: tokenize_sub_for_index(text),
            index: 0,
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
    let needs_word_boundary =
        !literal && clause.bytes().all(is_ascii_ident_byte);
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
    fn literal_nfkc_and_sub_tokens() {
        assert_eq!(normalize_literal("ＡＢ C++"), "ab c++");
        let sub: Vec<String> = tokenize_sub_for_index("苹果 ＡＢ")
            .into_iter()
            .map(|t| t.text)
            .collect();
        assert!(sub.iter().any(|t| t.starts_with("ab")));
    }

    #[test]
    fn history_clause_word_boundary() {
        assert!(clause_position("state badge granted", "state badge", false).is_some());
        assert!(clause_position("state-badge not granted", "state badge", false).is_none());
        assert!(clause_position("foo_bar baz", "foo", false).is_none());
        assert!(clause_position("foo-bar baz", "foo", false).is_some());
    }
}
