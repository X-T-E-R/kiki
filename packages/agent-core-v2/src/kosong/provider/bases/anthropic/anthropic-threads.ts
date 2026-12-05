import { createHash, type Hash } from 'node:crypto';

import { APIError as AnthropicAPIError } from '@anthropic-ai/sdk';
import type { ContentBlockParam, MessageParam } from '@anthropic-ai/sdk/resources/messages/messages.js';

import type { AnthropicThreadDisposition } from '#/kosong/contract/provider';
import { anthropicBreakpointKey, assertAnthropicBreakpointsValid } from './anthropic-cache-breakpoints';

export const MESSAGE_THREADS_BETA = 'message-threads-2026-08-12';

const DEFAULT_MAX_THREAD_ENTRIES = 10_000;
const DEFAULT_MAX_UNSUPPORTED_TARGETS = 256;
const DEFAULT_UNSUPPORTED_TTL_MS = 10 * 60 * 1000;

const REPLAY_THREAD_ERROR_CODES: ReadonlySet<string> = new Set([
  'thread_not_found',
  'thread_already_continued',
  'thread_continue_in_flight',
  'thread_fingerprint_mismatch',
]);

const UNFINISHED_STOP_REASONS: ReadonlySet<string> = new Set(['pause_turn', 'compaction']);

const CACHE_CONTROL_NESTED_KEYS = [
  'content',
  'source',
  'tool',
  'definition',
  'tool_references',
] as const;

export type AnthropicThreadParam =
  | { readonly type: 'create' }
  | { readonly type: 'continue'; readonly previous_message_id: string };

export interface AnthropicThreadEntry {
  readonly responseId: string;
  readonly prefixCount: number;
  readonly prefixHash: string;
  readonly fixedHash: string;
  readonly createBetas: readonly string[];
  readonly replacesLostThread: boolean;
  readonly unfinishedTurn: boolean;
}

export interface PrepareAnthropicThreadInput {
  readonly scopeKey: string;
  readonly baseBody: Readonly<Record<string, unknown>>;
  readonly messages: readonly MessageParam[];
  readonly baseBetas: readonly string[];
  readonly fixedHash: string;
  readonly allowedBreakpoints?: ReadonlySet<string>;
  readonly fixedBreakpointCount?: number;
  readonly serverFixedBreakpointCount?: number;
  readonly serverSawFiveMinute?: boolean;
  readonly threadDisposition?: AnthropicThreadDisposition;
}

export interface PreparedAnthropicThreadRequest {
  readonly kind: 'create' | 'continue';
  readonly scopeKey: string;
  readonly body: Record<string, unknown>;
  readonly betas: readonly string[];
  readonly replacesLostThread: boolean;
  readonly fixedHash: string;
  readonly fullMessages: readonly MessageParam[];
}

export interface AnthropicThreadSettlementContext {
  readonly kind: 'create' | 'continue';
  readonly scopeKey: string;
  readonly betas: readonly string[];
  readonly replacesLostThread: boolean;
  readonly fixedHash: string;
  readonly prefixDigests: readonly string[];
}

export interface PreparedUnthreadedAnthropicRequest {
  readonly kind: 'unthreaded';
  readonly body: Record<string, unknown>;
  readonly betas: readonly string[];
}

export interface AnthropicThreadErrorClassification {
  readonly kind: 'replay' | 'unsupported' | 'passthrough';
  readonly errorCode?: string;
}

export interface AnthropicThreadTrackerOptions {
  readonly maxEntries?: number;
  readonly maxUnsupportedTargets?: number;
  readonly unsupportedTtlMs?: number;
  readonly now?: () => number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Returns a shallow-cloned copy of a message or content block with `cache_control` removed
 * from nested block structures without mutating inputs or altering `tool_use.input` payloads.
 */
export function withoutCacheControl<T>(value: T): T {
  if (!isPlainRecord(value)) return value;
  const copy: Record<string, unknown> = { ...value };
  delete copy['cache_control'];
  for (const key of CACHE_CONTROL_NESTED_KEYS) {
    const nested = copy[key];
    if (Array.isArray(nested)) {
      copy[key] = nested.map((item) => withoutCacheControl(item));
    } else if (isPlainRecord(nested)) {
      copy[key] = withoutCacheControl(nested);
    }
  }
  return copy as T;
}

/**
 * Strips stale `cache_control` markers from earlier prefix messages on a `create` or replay
 * request while keeping either the selected breakpoint whitelist or the newest message's marker intact.
 */
export function sanitizeCreateMessagesCacheControl(
  messages: readonly MessageParam[],
  allowedBreakpoints?: ReadonlySet<string>,
): MessageParam[] {
  if (allowedBreakpoints !== undefined) {
    return messages.map((message, messageIndex) => {
      if (!Array.isArray(message.content)) return withoutCacheControl(message);
      const nextContent: ContentBlockParam[] = message.content.map((block, blockIndex) =>
        allowedBreakpoints.has(anthropicBreakpointKey(messageIndex, blockIndex))
          ? block
          : withoutCacheControl(block),
      );
      return { ...message, content: nextContent };
    });
  }
  if (messages.length <= 1) return [...messages];
  const lastIndex = messages.length - 1;
  return messages.map((message, index) =>
    index < lastIndex ? withoutCacheControl(message) : message,
  );
}

const messageDigestCache = new WeakMap<object, string>();
const messageDigestKeyMap = new WeakMap<object, object>();

/** Associates a freshly converted provider message with a stable cache key object (e.g. canonical input Message token). */
export function bindThreadMessageDigestKey<T extends object>(message: T, cacheKey: object): T {
  messageDigestKeyMap.set(message, cacheKey);
  return message;
}

function isVacuousAssistantTextBlock(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    value['type'] === 'text' &&
    typeof value['text'] === 'string' &&
    value['text'].trim().length === 0
  );
}

function feedThreadHashValue(
  hash: Hash,
  value: unknown,
  parentKey?: string,
  assistantContent = false,
): void {
  if (value === null || value === undefined) {
    hash.update('n;');
    return;
  }
  const valueType = typeof value;
  if (valueType === 'boolean') {
    hash.update(value ? 'b:1;' : 'b:0;');
    return;
  }
  if (valueType === 'number') {
    const num = value as number;
    hash.update(Number.isFinite(num) ? `d:${num};` : 'n;');
    return;
  }
  if (valueType === 'string') {
    const str = value as string;
    hash.update(`s:${str.length}:`);
    hash.update(str);
    hash.update(';');
    return;
  }
  if (Array.isArray(value)) {
    const items =
      assistantContent && parentKey === 'content'
        ? value.some((item) => !isVacuousAssistantTextBlock(item))
          ? value.filter((item) => !isVacuousAssistantTextBlock(item))
          : value
        : value;
    hash.update(`a:${items.length}:[`);
    for (const item of items) {
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        hash.update('n;');
      } else {
        feedThreadHashValue(hash, item);
      }
    }
    hash.update(']');
    return;
  }
  if (valueType === 'object') {
    const record = value as Record<string, unknown>;
    const isAssistant = record['role'] === 'assistant';
    hash.update('o:{');
    for (const key of Object.keys(record).toSorted()) {
      if (key === 'cache_control') continue;
      const entry = record[key];
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
      hash.update(`k:${key.length}:${key}:`);
      if (key === 'content' && typeof entry === 'string') {
        feedThreadHashValue(hash, [{ type: 'text', text: entry }], 'content', isAssistant);
      } else {
        feedThreadHashValue(hash, entry, key, key === 'content' && isAssistant);
      }
    }
    hash.update('}');
    return;
  }
  hash.update('n;');
}

function hashSingleThreadMessage(message: unknown): string {
  if (typeof message === 'object' && message !== null) {
    const cacheTarget = messageDigestKeyMap.get(message) ?? message;
    const cached = messageDigestCache.get(cacheTarget);
    if (cached !== undefined) return cached;
    const hash = createHash('sha256');
    feedThreadHashValue(hash, message);
    const digest = hash.digest('hex');
    messageDigestCache.set(cacheTarget, digest);
    return digest;
  }
  const hash = createHash('sha256');
  feedThreadHashValue(hash, message);
  return hash.digest('hex');
}

/**
 * Computes a stable SHA-256 fingerprint over message prefixes, ignoring transient
 * `cache_control` markers, normalizing string user content to single text blocks,
 * and streaming per-message digests cached by object identity to avoid re-stringifying
 * multi-megabyte media payloads on every turn.
 */
export function hashThreadMessages(messages: readonly unknown[]): string {
  const hash = createHash('sha256');
  hash.update(`m:${messages.length}:`);
  for (const message of messages) {
    hash.update(hashSingleThreadMessage(message));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * Extracts a compact settlement context holding per-message SHA-256 digests so
 * in-flight SSE streams can release outbound request bodies and converted
 * message arrays immediately after receiving response headers.
 */
export function extractAnthropicThreadSettlementContext(
  attempt: PreparedAnthropicThreadRequest,
): AnthropicThreadSettlementContext {
  return {
    kind: attempt.kind,
    scopeKey: attempt.scopeKey,
    betas: attempt.betas,
    replacesLostThread: attempt.replacesLostThread,
    fixedHash: attempt.fixedHash,
    prefixDigests: attempt.fullMessages.map((message) => hashSingleThreadMessage(message)),
  };
}

/**
 * Computes the same prefix hash as `hashThreadMessages([...prefix, nextMessage])`
 * from precomputed per-message SHA-256 digests without retaining full messages.
 */
export function hashThreadMessagePrefixDigests(
  prefixDigests: readonly string[],
  nextMessage: unknown,
): string {
  const hash = createHash('sha256');
  hash.update(`m:${prefixDigests.length + 1}:`);
  for (const digest of prefixDigests) {
    hash.update(digest);
    hash.update('\0');
  }
  hash.update(hashSingleThreadMessage(nextMessage));
  hash.update('\0');
  return hash.digest('hex');
}

/**
 * Computes a stable SHA-256 fingerprint over fixed Anthropic thread settings whose
 * mutation requires starting a fresh thread.
 */
export function hashThreadFixedFields(input: {
  readonly endpoint: string;
  readonly model: string;
  readonly system: unknown;
  readonly tools: unknown;
  readonly toolChoice: unknown;
  readonly thinking: unknown;
  readonly outputConfig: unknown;
  readonly contextManagement: unknown;
  readonly cacheControl: unknown;
  readonly fallbacks: unknown;
  readonly betas: readonly string[];
}): string {
  const sortedBetas = [...new Set(input.betas)].toSorted();
  const payload = JSON.stringify([
    input.endpoint,
    input.model,
    input.system,
    input.tools,
    input.toolChoice,
    input.thinking,
    input.outputConfig,
    input.contextManagement,
    input.cacheControl,
    input.fallbacks,
    sortedBetas,
  ]);
  return createHash('sha256').update(payload).digest('hex');
}

export function isUnfinishedAnthropicStopReason(raw: string | null | undefined): boolean {
  return typeof raw === 'string' && UNFINISHED_STOP_REASONS.has(raw);
}

export function extractHeaderBetaTokens(
  headers: Readonly<Record<string, string | null | undefined>> | undefined,
): string[] {
  if (headers === undefined) return [];
  const tokens: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'anthropic-beta' || typeof value !== 'string') continue;
    for (const part of value.split(',')) {
      const trimmed = part.trim();
      if (trimmed.length > 0) tokens.push(trimmed);
    }
  }
  return tokens;
}

export function mergeBetaTokens(...groups: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const group of groups) {
    for (const token of group) {
      const trimmed = token.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      merged.push(trimmed);
    }
  }
  return merged;
}

export function stripBetaToken(betas: readonly string[], token: string): string[] {
  return betas.filter((entry) => entry !== token);
}

export function stripAnthropicBetaHeader(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  let removed = false;
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'anthropic-beta') {
      removed = true;
      continue;
    }
    next[key] = value;
  }
  if (!removed) return { ...headers };
  return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * Extracts Anthropic's structured thread error code (`error.details.error_code` or `error.code`).
 */
export function getAnthropicThreadErrorCode(error: unknown): string | undefined {
  if (!(error instanceof AnthropicAPIError)) return undefined;
  const body = error.error as
    | { error?: { details?: { error_code?: unknown }; code?: unknown } }
    | undefined;
  const detailCode = body?.error?.details?.error_code;
  if (typeof detailCode === 'string' && detailCode.length > 0) return detailCode;
  const flatCode = body?.error?.code;
  if (typeof flatCode === 'string' && flatCode.length > 0) return flatCode;
  return undefined;
}

const CONTINUE_ORPHANED_DELTA_PATTERNS: readonly RegExp[] = [
  /function response turn comes immediately after a function call turn/iu,
  /unexpected\s+`?tool_use_id`?/iu,
  /each\s+`?tool_result`?\s+block\s+must\s+have\s+a\s+corresponding\s+`?tool_use`?/iu,
  /\btool_result\b[\s\S]*\b(?:without|missing|no matching|no corresponding|must follow|preceding)\b[\s\S]*\btool_use\b/iu,
  /\bmessages(?::\s*roles)?\s+must\s+alternate\b/iu,
  /\bfirst message must use the "?user"? role\b/iu,
  /\bfunction_?response\b[\s\S]*\bfunction_?call\b/iu,
];

/**
 * Classifies an Anthropic API rejection on a threaded request as replayable under a new thread,
 * permanently unsupported by the endpoint/request, or a normal error to surface to callers.
 */
export function classifyAnthropicThreadError(
  error: unknown,
  attemptKind?: 'create' | 'continue',
): AnthropicThreadErrorClassification {
  if (!(error instanceof AnthropicAPIError) || typeof error.status !== 'number') {
    return { kind: 'passthrough' };
  }
  const errorCode = getAnthropicThreadErrorCode(error);
  if (errorCode !== undefined && REPLAY_THREAD_ERROR_CODES.has(errorCode)) {
    return { kind: 'replay', errorCode };
  }
  if (errorCode === 'thread_unsupported_request') {
    return { kind: 'unsupported', errorCode };
  }
  if (error.status === 400 || error.status === 422) {
    const body = error.error as { error?: { message?: unknown } } | undefined;
    const nestedMessage = typeof body?.error?.message === 'string' ? body.error.message : '';
    const combined = `${error.message} ${nestedMessage}`;
    if (
      attemptKind === 'continue' &&
      CONTINUE_ORPHANED_DELTA_PATTERNS.some((pattern) => pattern.test(combined))
    ) {
      return { kind: 'unsupported', errorCode };
    }
    if (
      errorCode === undefined &&
      (/\bthread\b/iu.test(combined) ||
        /message-threads-2026-08-12/iu.test(combined) ||
        (/anthropic-beta/iu.test(combined) &&
          /invalid|unsupported|unexpected|unknown|unrecognized/iu.test(combined)))
    ) {
      return { kind: 'unsupported' };
    }
  }
  return { kind: 'passthrough', errorCode };
}

/**
 * Bounded per-conversation LRU tracker and per-target unsupported TTL cache for
 * Anthropic Message Threads (`message-threads-2026-08-12`).
 */
export class AnthropicThreadTracker {
  private readonly entries = new Map<string, AnthropicThreadEntry>();
  private readonly unsupportedTargets = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly maxUnsupportedTargets: number;
  private readonly unsupportedTtlMs: number;
  private readonly now: () => number;

  constructor(options: AnthropicThreadTrackerOptions = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_THREAD_ENTRIES;
    this.maxUnsupportedTargets = options.maxUnsupportedTargets ?? DEFAULT_MAX_UNSUPPORTED_TARGETS;
    this.unsupportedTtlMs = options.unsupportedTtlMs ?? DEFAULT_UNSUPPORTED_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  get(scopeKey: string): AnthropicThreadEntry | undefined {
    return this.entries.get(scopeKey);
  }

  commit(scopeKey: string, entry: AnthropicThreadEntry): void {
    this.entries.delete(scopeKey);
    this.entries.set(scopeKey, entry);
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  delete(scopeKey: string): void {
    this.entries.delete(scopeKey);
  }

  isTargetUnsupported(targetKey: string): boolean {
    const expiresAt = this.unsupportedTargets.get(targetKey);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.now()) {
      this.unsupportedTargets.delete(targetKey);
      return false;
    }
    return true;
  }

  markTargetUnsupported(targetKey: string): void {
    this.unsupportedTargets.delete(targetKey);
    this.unsupportedTargets.set(targetKey, this.now() + this.unsupportedTtlMs);
    if (this.unsupportedTargets.size > this.maxUnsupportedTargets) {
      const oldest = this.unsupportedTargets.keys().next().value;
      if (oldest !== undefined) this.unsupportedTargets.delete(oldest);
    }
  }

  prepare(input: PrepareAnthropicThreadInput): PreparedAnthropicThreadRequest {
    const disposition = input.threadDisposition ?? 'turn';
    if (disposition === 'auxiliary_readonly' || disposition === 'auxiliary_force_create') {
      return this.buildCreate(input, false);
    }
    const state = this.entries.get(input.scopeKey);
    if (state !== undefined && state.fixedHash === input.fixedHash) {
      const hasDelta = input.messages.length > state.prefixCount;
      const resumesUnfinished =
        state.unfinishedTurn && input.messages.length === state.prefixCount;
      if (
        (hasDelta || resumesUnfinished) &&
        hashThreadMessages(input.messages.slice(0, state.prefixCount)) === state.prefixHash
      ) {
        const { system: _system, tools: _tools, ...rest } = input.baseBody;
        const deltaRaw = input.messages.slice(state.prefixCount);
        const deltaMessages =
          input.fixedBreakpointCount !== undefined && input.fixedBreakpointCount >= 4
            ? deltaRaw.map((msg) => withoutCacheControl(msg))
            : deltaRaw;
        const continueBody: Record<string, unknown> = {
          ...rest,
          messages: deltaMessages,
          thread: { type: 'continue', previous_message_id: state.responseId },
        };
        assertAnthropicBreakpointsValid(
          continueBody,
          input.serverFixedBreakpointCount ?? 0,
          input.serverSawFiveMinute ?? false,
        );
        this.entries.delete(input.scopeKey);
        return {
          kind: 'continue',
          scopeKey: input.scopeKey,
          body: continueBody,
          betas: [...state.createBetas],
          replacesLostThread: state.replacesLostThread,
          fixedHash: input.fixedHash,
          fullMessages: input.messages,
        };
      }
    }
    return this.buildCreate(input, false);
  }

  buildCreate(
    input: PrepareAnthropicThreadInput,
    replacesLostThread: boolean,
  ): PreparedAnthropicThreadRequest {
    const betas = mergeBetaTokens(input.baseBetas, [MESSAGE_THREADS_BETA]);
    const messages = sanitizeCreateMessagesCacheControl(input.messages, input.allowedBreakpoints);
    return {
      kind: 'create',
      scopeKey: input.scopeKey,
      body: {
        ...input.baseBody,
        messages,
        thread: { type: 'create' },
      },
      betas,
      replacesLostThread,
      fixedHash: input.fixedHash,
      fullMessages: input.messages,
    };
  }

  buildUnthreaded(
    input: Pick<PrepareAnthropicThreadInput, 'baseBody' | 'messages' | 'baseBetas' | 'allowedBreakpoints'>,
  ): PreparedUnthreadedAnthropicRequest {
    const { thread: _thread, ...rest } = input.baseBody;
    return {
      kind: 'unthreaded',
      body: {
        ...rest,
        messages: sanitizeCreateMessagesCacheControl(input.messages, input.allowedBreakpoints),
      },
      betas: stripBetaToken(input.baseBetas, MESSAGE_THREADS_BETA),
    };
  }
}
