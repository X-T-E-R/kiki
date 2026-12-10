import { normalizeLiteral, tokenize } from '@kiki/lexical';

const CAMEL_BOUNDARY = /(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g;

const NAME_PREFIX = /^(?:mcp|plugin|browser)__/;

/** Splits camelCase and acronym runs into space-separated words so the latin tokenizer
 *  sees each segment: `createIssue` becomes `create Issue` and `HTMLParser` becomes `HTML Parser`. */
export function splitCamelCase(text: string): string {
  return text.replace(CAMEL_BOUNDARY, ' ');
}

/** Tokens of a tool's canonical name: the transport prefix (`mcp__`/`plugin__`/`browser__`)
 *  is stripped, camelCase segments are pre-split, and the remainder tokenizes into latin
 *  words and CJK uni/bigrams. Namespace and server segments are kept because they are
 *  legitimate search terms. */
export function canonicalToolTokens(name: string): string[] {
  return tokenize(splitCamelCase(name.replace(NAME_PREFIX, '')));
}

export interface ToolSearchDocumentInput {
  readonly name: string;
  readonly namespace: string;
  readonly displayLabel?: string;
  readonly subgroup?: string;
  readonly description: string;
}

const FIELD_WEIGHTS = {
  name: 3,
  namespace: 2,
  displayLabel: 2,
  subgroup: 1.5,
  description: 1,
} as const;

export interface PreparedToolSearchDocument {
  readonly name: string;
  readonly nameNorm: string;
  readonly canonicalNorm: string;
  readonly length: number;
  readonly terms: ReadonlyMap<string, number>;
}

/** Precomputes the weighted term vector of one loadable tool for BM25 ranking. Field weights
 *  follow the recall precedent: canonical name tokens dominate, namespace and label tokens
 *  matter, subgroup and description tokens provide recall. */
export function buildToolSearchDocument(input: ToolSearchDocumentInput): PreparedToolSearchDocument {
  const terms = new Map<string, number>();
  let length = 0;
  const add = (tokens: readonly string[], weight: number): void => {
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    for (const [token, count] of counts) {
      terms.set(token, (terms.get(token) ?? 0) + count * weight);
      length += count;
    }
  };
  add(canonicalToolTokens(input.name), FIELD_WEIGHTS.name);
  add(tokenize(splitCamelCase(input.namespace)), FIELD_WEIGHTS.namespace);
  if (input.displayLabel !== undefined) add(tokenize(splitCamelCase(input.displayLabel)), FIELD_WEIGHTS.displayLabel);
  if (input.subgroup !== undefined) add(tokenize(splitCamelCase(input.subgroup)), FIELD_WEIGHTS.subgroup);
  add(tokenize(splitCamelCase(input.description)), FIELD_WEIGHTS.description);
  return {
    name: input.name,
    nameNorm: normalizeLiteral(input.name),
    canonicalNorm: normalizeLiteral(input.name.replace(NAME_PREFIX, '')),
    length: Math.max(1, length),
    terms,
  };
}

export interface ToolSearchHit {
  readonly name: string;
  readonly score: number;
}

/** Ranks prepared tool documents against a free-text query with BM25 (k1 = 1.2, b = 0.75,
 *  the same shape as memory recall, without any rarest-token rejection so mixed-language
 *  queries keep every term that hits). A query exactly equal to a full or canonical
 *  (prefix-stripped) tool name ranks first with an infinite score; remaining hits require a
 *  positive score, sort descending, and break ties by UTF-16 name order. */
export function rankToolSearch(
  documents: readonly PreparedToolSearchDocument[],
  query: string,
): ToolSearchHit[] {
  const queryTerms = [...new Set(tokenize(splitCamelCase(query)))];
  const normalized = normalizeLiteral(query.trim());
  const totalLength = documents.reduce((sum, doc) => sum + doc.length, 0);
  const averageLength = Math.max(1, totalLength / Math.max(1, documents.length));
  const docFrequency = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const doc of documents) {
      if (doc.terms.has(term)) count++;
    }
    if (count > 0) docFrequency.set(term, count);
  }
  const hits: ToolSearchHit[] = [];
  for (const doc of documents) {
    const exact = normalized.length > 0 && (doc.nameNorm === normalized || doc.canonicalNorm === normalized);
    if (exact) {
      hits.push({ name: doc.name, score: Number.POSITIVE_INFINITY });
      continue;
    }
    let bm25 = 0;
    for (const term of queryTerms) {
      const tf = doc.terms.get(term);
      if (tf === undefined) continue;
      const df = docFrequency.get(term) ?? 0;
      if (df === 0) continue;
      const idf = Math.log(1 + (documents.length - df + 0.5) / (df + 0.5));
      bm25 += (idf * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * doc.length) / averageLength));
    }
    const literalBonus = normalized.length >= 3 && doc.nameNorm.includes(normalized) ? 0.1 : 0;
    const score = bm25 / (1 + bm25) + literalBonus;
    if (score > 0) hits.push({ name: doc.name, score });
  }
  hits.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return hits;
}
