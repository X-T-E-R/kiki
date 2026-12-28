import { createHash } from 'node:crypto';

import type { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import type { AgentRunRequest } from '#/session/subagent/subagent';
import type { AgentMeta, SessionMeta } from './sessionMetadata';

const DISPATCH_RESUME_LABEL_PREFIX = 'dispatchResume:';
const DISPATCH_RESUME_DOC_PREFIX = 'dispatch-resumes/';
const DISPATCH_RESUME_REF_RE = /^dispatch-resumes\/[a-f0-9]{32}\.json$/;
const MIGRATION_CONCURRENCY = 16;

/** Requests smaller than this UTF-8 JSON size stay inline inside the metadata label instead of writing a sidecar document. */
export const DISPATCH_RESUME_INLINE_MAX_BYTES = 4096;

/** Returns true when a dispatch resume request is large enough to be stored in an external atomic document. */
export function shouldExternalizeDispatchResumeRequest(request: AgentRunRequest): boolean {
  return Buffer.byteLength(JSON.stringify(request), 'utf8') >= DISPATCH_RESUME_INLINE_MAX_BYTES;
}

/** External atomic document storing the large `request` payload for one dispatch resume operation. */
export interface DispatchResumePayloadDocument {
  readonly version: 1;
  readonly agentId: string;
  readonly operationId: string;
  readonly fingerprint: string;
  readonly request: AgentRunRequest;
}

/** Compact label payload stored inside session metadata while the full request lives in an atomic sidecar document. */
export interface CompactDispatchResumeLabel {
  readonly v: 2;
  readonly operationId: string;
  readonly fingerprint: string;
  readonly payloadRef?: string;
  readonly payloadSha256?: string;
  readonly payloadReclaimed?: true;
  readonly requestKind: AgentRunRequest['kind'];
  readonly promptId?: string;
  readonly switchInput: unknown;
  readonly toolOverride?: unknown;
  readonly endpoint?: unknown;
  readonly state: 'accepted' | 'ready' | 'started';
  readonly externalStart?: 'attempting' | 'not_sent' | 'unknown' | 'started';
  readonly turnId?: number;
  readonly taskId?: string;
  readonly createdAt?: number;
  readonly retentionVersion?: 1;
  readonly outcome?: { readonly taskId: string; readonly completedAt: number };
}

/** Validates an externalized dispatch resume document key. */
export function isValidDispatchResumeRef(value: unknown): value is string {
  return typeof value === 'string' && DISPATCH_RESUME_REF_RE.test(value);
}

/** Deterministic atomic document key for one agent's resume operation payload. */
export function dispatchResumePayloadRef(agentId: string, operationId: string): string {
  const hash = createHash('sha256').update(agentId).update('\0').update(operationId).digest('hex').slice(0, 32);
  return `${DISPATCH_RESUME_DOC_PREFIX}${hash}.json`;
}

/** Stable SHA-256 digest of a resume request payload. */
export function dispatchResumeRequestDigest(request: AgentRunRequest): string {
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

/** True when a parsed resume label already uses the compact v2 external-reference format. */
export function isCompactDispatchResumeLabel(value: unknown): value is CompactDispatchResumeLabel {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record['v'] !== 2) return false;
  if (typeof record['operationId'] !== 'string' || typeof record['fingerprint'] !== 'string') return false;
  if (typeof record['requestKind'] !== 'string') return false;
  if (record['payloadRef'] !== undefined && !isValidDispatchResumeRef(record['payloadRef'])) return false;
  if (record['payloadSha256'] !== undefined && typeof record['payloadSha256'] !== 'string') return false;
  return true;
}

function isValidPayloadDocument(
  doc: unknown,
  expectedOperationId: string,
  expectedFingerprint: string,
  expectedSha256?: string,
): doc is DispatchResumePayloadDocument {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return false;
  const candidate = doc as Record<string, unknown>;
  if (candidate['version'] !== 1) return false;
  if (candidate['operationId'] !== expectedOperationId) return false;
  if (candidate['fingerprint'] !== expectedFingerprint) return false;
  const request = candidate['request'];
  if (request === null || typeof request !== 'object' || Array.isArray(request)) return false;
  if (expectedSha256 !== undefined && dispatchResumeRequestDigest(request as AgentRunRequest) !== expectedSha256) {
    return false;
  }
  return true;
}

function requestPromptId(request: AgentRunRequest): string | undefined {
  return request.kind === 'prompt' ? request.promptId : undefined;
}

function toCompactLabel(
  parsed: Record<string, unknown>,
  request: AgentRunRequest,
  payloadRef: string | undefined,
  payloadSha256: string | undefined,
  payloadReclaimed?: true,
): CompactDispatchResumeLabel {
  const promptId = requestPromptId(request);
  return {
    v: 2,
    operationId: parsed['operationId'] as string,
    fingerprint: parsed['fingerprint'] as string,
    payloadRef,
    payloadSha256,
    payloadReclaimed,
    requestKind: request.kind,
    promptId,
    switchInput: parsed['switchInput'],
    toolOverride: parsed['toolOverride'],
    endpoint: parsed['endpoint'],
    state: parsed['state'] as 'accepted' | 'ready' | 'started',
    externalStart: parsed['externalStart'] as CompactDispatchResumeLabel['externalStart'],
    turnId: parsed['turnId'] as number | undefined,
    taskId: parsed['taskId'] as string | undefined,
    createdAt: parsed['createdAt'] as number | undefined,
    retentionVersion: parsed['retentionVersion'] as 1 | undefined,
    outcome: parsed['outcome'] as CompactDispatchResumeLabel['outcome'],
  };
}

function isProvenTerminal(parsed: Record<string, unknown>): boolean {
  if (parsed['state'] !== 'started') return false;
  const taskId = parsed['taskId'];
  const outcome = parsed['outcome'] as { readonly taskId?: unknown; readonly completedAt?: unknown } | undefined;
  return (
    typeof taskId === 'string' &&
    taskId.length > 0 &&
    outcome?.taskId === taskId &&
    typeof outcome.completedAt === 'number' &&
    Number.isFinite(outcome.completedAt)
  );
}

/** Collects external payload refs that were removed or transitioned to reclaimed terminal state between two agent snapshots. */
export function collectReclaimedResumeRefs(
  previous: AgentMeta | undefined,
  next: AgentMeta | undefined,
): string[] {
  const prevLabels = previous?.labels;
  if (prevLabels === undefined) return [];
  const nextLabels = next?.labels;
  const refs: string[] = [];
  for (const [key, rawPrev] of Object.entries(prevLabels)) {
    if (!key.startsWith(DISPATCH_RESUME_LABEL_PREFIX)) continue;
    const rawNext = nextLabels?.[key];
    if (rawNext === rawPrev) continue;
    let prevParsed: unknown;
    try {
      prevParsed = JSON.parse(rawPrev);
    } catch {
      continue;
    }
    if (!isCompactDispatchResumeLabel(prevParsed) || prevParsed.payloadRef === undefined) continue;
    if (rawNext === undefined) {
      refs.push(prevParsed.payloadRef);
      continue;
    }
    let nextParsed: unknown;
    try {
      nextParsed = JSON.parse(rawNext);
    } catch {
      continue;
    }
    if (isCompactDispatchResumeLabel(nextParsed) && nextParsed.payloadRef !== prevParsed.payloadRef) {
      refs.push(prevParsed.payloadRef);
    }
  }
  return refs;
}

/** Collects every external dispatch resume payload ref still attached to an agent. */
export function collectAgentResumeRefs(meta: AgentMeta | undefined): string[] {
  const labels = meta?.labels;
  if (labels === undefined) return [];
  const refs: string[] = [];
  for (const [key, raw] of Object.entries(labels)) {
    if (!key.startsWith(DISPATCH_RESUME_LABEL_PREFIX)) continue;
    try {
      const parsed = JSON.parse(raw);
      if (isCompactDispatchResumeLabel(parsed) && parsed.payloadRef !== undefined) {
        refs.push(parsed.payloadRef);
      }
    } catch {}
  }
  return refs;
}

/** Reads an externalized dispatch resume payload document and verifies its digest. */
export async function readDispatchResumePayloadDocument(
  store: Pick<IAtomicDocumentStore, 'get'>,
  scope: string,
  payloadRef: string,
  operationId: string,
  fingerprint: string,
  expectedSha256?: string,
): Promise<AgentRunRequest | undefined> {
  if (!isValidDispatchResumeRef(payloadRef)) return undefined;
  const doc = await store.get<DispatchResumePayloadDocument>(scope, payloadRef);
  if (!isValidPayloadDocument(doc, operationId, fingerprint, expectedSha256)) return undefined;
  return doc.request;
}

/** Result of projecting session or agent metadata to externalize inline `dispatchResume:*` payloads. */
export interface ProjectedResumeMeta {
  readonly meta: SessionMeta;
  readonly changed: boolean;
  readonly reclaimedRefs: readonly string[];
}

/** Sidecar manager for externalized `dispatchResume:*` request documents using `IAtomicDocumentStore`. */
export class DispatchResumeDocuments {
  private readonly cleanAgents = new WeakSet<AgentMeta>();
  private readonly writtenDigests = new Map<string, string>();

  constructor(
    private readonly store: IAtomicDocumentStore,
    private readonly scope: string,
    private readonly onFailure?: (agentId: string, operationId: string, error: unknown, operation: 'read' | 'write' | 'delete') => void,
  ) {}

  async writePayload(
    agentId: string,
    operationId: string,
    fingerprint: string,
    request: AgentRunRequest,
  ): Promise<{ readonly payloadRef: string; readonly payloadSha256: string }> {
    const payloadRef = dispatchResumePayloadRef(agentId, operationId);
    const payloadSha256 = dispatchResumeRequestDigest(request);
    const cacheToken = `${fingerprint}\0${payloadSha256}`;
    if (this.writtenDigests.get(payloadRef) === cacheToken) {
      return { payloadRef, payloadSha256 };
    }
    const document: DispatchResumePayloadDocument = {
      version: 1,
      agentId,
      operationId,
      fingerprint,
      request,
    };
    await this.store.set(this.scope, payloadRef, document, { cooperative: true });
    this.writtenDigests.set(payloadRef, cacheToken);
    return { payloadRef, payloadSha256 };
  }

  async readPayload(
    payloadRef: string,
    operationId: string,
    fingerprint: string,
    expectedSha256?: string,
  ): Promise<AgentRunRequest | undefined> {
    if (!isValidDispatchResumeRef(payloadRef)) return undefined;
    try {
      return await readDispatchResumePayloadDocument(
        this.store,
        this.scope,
        payloadRef,
        operationId,
        fingerprint,
        expectedSha256,
      );
    } catch (error) {
      this.onFailure?.('', operationId, error, 'read');
      return undefined;
    }
  }

  async deletePayloads(refs: readonly string[]): Promise<void> {
    if (refs.length === 0) return;
    const unique = [...new Set(refs)].filter(isValidDispatchResumeRef);
    for (let offset = 0; offset < unique.length; offset += MIGRATION_CONCURRENCY) {
      const slice = unique.slice(offset, offset + MIGRATION_CONCURRENCY);
      await Promise.all(slice.map(async (ref) => {
        try {
          await this.store.delete(this.scope, ref);
          this.writtenDigests.delete(ref);
        } catch (error) {
          this.onFailure?.('', ref, error, 'delete');
        }
      }));
    }
  }

  async projectAgent(
    agentId: string,
    agent: AgentMeta,
  ): Promise<{ readonly agent: AgentMeta; readonly changed: boolean; readonly reclaimedRefs: readonly string[] }> {
    if (this.cleanAgents.has(agent)) {
      return { agent, changed: false, reclaimedRefs: [] };
    }
    const labels = agent.labels;
    if (labels === undefined) {
      this.cleanAgents.add(agent);
      return { agent, changed: false, reclaimedRefs: [] };
    }
    let nextLabels: Record<string, string> | undefined;
    const reclaimedRefs: string[] = [];
    let allClean = true;
    for (const [key, raw] of Object.entries(labels)) {
      if (!key.startsWith(DISPATCH_RESUME_LABEL_PREFIX)) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const record = parsed as Record<string, unknown>;
      if (isCompactDispatchResumeLabel(record)) {
        if (record.payloadRef !== undefined && isProvenTerminal(record)) {
          reclaimedRefs.push(record.payloadRef);
          nextLabels ??= { ...labels };
          const reclaimed: CompactDispatchResumeLabel = {
            ...record,
            payloadRef: undefined,
            payloadReclaimed: true,
          };
          nextLabels[key] = JSON.stringify(reclaimed);
        }
        continue;
      }
      const operationId = record['operationId'];
      const fingerprint = record['fingerprint'];
      const request = record['request'];
      if (
        typeof operationId !== 'string' ||
        typeof fingerprint !== 'string' ||
        request === null ||
        typeof request !== 'object' ||
        Array.isArray(request)
      ) {
        continue;
      }
      const typedRequest = request as AgentRunRequest;
      if (!shouldExternalizeDispatchResumeRequest(typedRequest)) {
        continue;
      }
      const terminal = isProvenTerminal(record);
      if (terminal) {
        const digest = dispatchResumeRequestDigest(typedRequest);
        const compact = toCompactLabel(record, typedRequest, undefined, digest, true);
        nextLabels ??= { ...labels };
        nextLabels[key] = JSON.stringify(compact);
        continue;
      }
      try {
        const { payloadRef, payloadSha256 } = await this.writePayload(agentId, operationId, fingerprint, typedRequest);
        const compact = toCompactLabel(record, typedRequest, payloadRef, payloadSha256);
        nextLabels ??= { ...labels };
        nextLabels[key] = JSON.stringify(compact);
      } catch (error) {
        allClean = false;
        this.onFailure?.(agentId, operationId, error, 'write');
      }
    }
    if (nextLabels === undefined) {
      if (allClean) this.cleanAgents.add(agent);
      return { agent, changed: false, reclaimedRefs };
    }
    const nextAgent: AgentMeta = { ...agent, labels: nextLabels };
    if (allClean) this.cleanAgents.add(nextAgent);
    return { agent: nextAgent, changed: true, reclaimedRefs };
  }

  async project(meta: SessionMeta): Promise<ProjectedResumeMeta> {
    const sourceAgents = meta.agents;
    if (sourceAgents === undefined) {
      return { meta, changed: false, reclaimedRefs: [] };
    }
    const entries = Object.entries(sourceAgents);
    const dirty: Array<readonly [string, AgentMeta]> = [];
    for (const entry of entries) {
      if (!this.cleanAgents.has(entry[1])) dirty.push(entry);
    }
    if (dirty.length === 0) {
      return { meta, changed: false, reclaimedRefs: [] };
    }
    let nextAgents: Record<string, AgentMeta> | undefined;
    const reclaimedRefs: string[] = [];
    for (let offset = 0; offset < dirty.length; offset += MIGRATION_CONCURRENCY) {
      const slice = dirty.slice(offset, offset + MIGRATION_CONCURRENCY);
      const results = await Promise.all(
        slice.map(async ([id, agent]) => ({ id, ...(await this.projectAgent(id, agent)) })),
      );
      for (const result of results) {
        if (result.reclaimedRefs.length > 0) reclaimedRefs.push(...result.reclaimedRefs);
        if (result.changed) {
          nextAgents ??= { ...sourceAgents };
          nextAgents[result.id] = result.agent;
        }
      }
    }
    if (nextAgents === undefined) {
      return { meta, changed: false, reclaimedRefs };
    }
    return { meta: { ...meta, agents: nextAgents }, changed: true, reclaimedRefs };
  }
}

/** Inlines still-active external dispatch-resume sidecar payloads back into a self-contained session state document for portable export. */
export async function inlineExternalDispatchResumes<
  T extends { readonly agents?: Record<string, AgentMeta> },
>(
  meta: T,
  readDoc: (docKey: string) => Promise<unknown>,
): Promise<T> {
  const sourceAgents = meta.agents;
  if (sourceAgents === undefined) return meta;
  let nextAgents: Record<string, AgentMeta> | undefined;
  for (const [agentId, agent] of Object.entries(sourceAgents)) {
    const labels = agent.labels;
    if (labels === undefined) continue;
    let nextLabels: Record<string, string> | undefined;
    for (const [key, raw] of Object.entries(labels)) {
      if (!key.startsWith(DISPATCH_RESUME_LABEL_PREFIX)) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!isCompactDispatchResumeLabel(parsed) || parsed.payloadReclaimed === true || parsed.payloadRef === undefined) {
        continue;
      }
      const doc = await readDoc(parsed.payloadRef);
      if (!isValidPayloadDocument(doc, parsed.operationId, parsed.fingerprint, parsed.payloadSha256)) {
        continue;
      }
      const inlined = {
        operationId: parsed.operationId,
        fingerprint: parsed.fingerprint,
        request: doc.request,
        switchInput: parsed.switchInput,
        toolOverride: parsed.toolOverride,
        endpoint: parsed.endpoint,
        state: parsed.state,
        externalStart: parsed.externalStart,
        turnId: parsed.turnId,
        taskId: parsed.taskId,
        createdAt: parsed.createdAt,
        retentionVersion: parsed.retentionVersion,
        outcome: parsed.outcome,
      };
      nextLabels ??= { ...labels };
      nextLabels[key] = JSON.stringify(inlined);
    }
    if (nextLabels !== undefined) {
      nextAgents ??= { ...sourceAgents };
      nextAgents[agentId] = { ...agent, labels: nextLabels };
    }
  }
  return nextAgents === undefined ? meta : { ...meta, agents: nextAgents };
}
