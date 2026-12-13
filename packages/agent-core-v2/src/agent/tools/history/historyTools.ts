import { createHash } from 'node:crypto';

import { z } from 'zod';

import { createDecorator } from '#/_base/di/instantiation';
import { Error2, ErrorCodes } from '#/errors';
import { IWorkspaceService } from '#/app/workspace/workspace';
import { ISessionIndex, type SessionSummary } from '#/app/sessionIndex/sessionIndex';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { COLLABORATION_TASK_NAME_LABEL } from '#/session/agentCollaboration/registry';
import { ISessionMetadata, type AgentMeta } from '#/session/sessionMetadata/sessionMetadata';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { toInputJsonSchema } from '#/tool/input-schema';
import { ToolAccesses, type AgentTool, type ToolExecution, type ExecutableToolErrorResult, type ExecutableToolResult } from '#/tool/toolContract';

const AgentIdSchema = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/).refine((id) => id !== '.' && id !== '..');
const AgentSelectorSchema = z.string().trim().min(1).max(128).refine((id) => id !== '.' && id !== '..');

export const HistorySearchInputSchema = z.object({
  raw: z.boolean().optional().describe('Return the original receipt with all metadata instead of the compact model view. May be combined with cursor.'),
  query: z.string().trim().min(1).max(1024).optional().describe('Distinctive words or a phrase; required on the first page. Omit when continuing with cursor.'),
  mode: z.enum(['auto', 'all', 'any', 'literal', 'terms']).optional().describe('Defaults to auto: matching complete phrases, without requiring every phrase. all requires every phrase; any allows one; literal is contiguous; terms preserves the legacy token-AND behavior.'),
  scope: z.enum(['session', 'this_session', 'workspace', 'peer']).optional().describe('Defaults to session (this session, this agent). workspace searches other sessions; peer searches only cross-thread messages in this workspace, optionally narrowed by session_id, newest-first. this_session is the locked-current-session legacy alias.'),
  session_id: z.string().min(1).max(256).optional().describe('Choose a known session when scope=session. Omit workspace_id to use its indexed workspace. Another session defaults to agent main.'),
  workspace_id: z.string().min(1).max(512).optional().describe('Workspace for the session or search. Omit with session_id to use the indexed workspace. Another workspace requires access approval.'),
  agent_id: AgentSelectorSchema.optional().describe('Agent or branch ID (or branch name/title alias); defaults to this agent in the current session, or main in another session/workspace. Pass agent_id="<branchId>" to search an active or merged side-branch transcript.'),
  include_subagents: z.boolean().optional().describe('Search all readable agents in the selected scope; mutually exclusive with agent_id.'),
  include_tool_output: z.boolean().optional().describe('Include tool-result text; omitted or false searches conversation user and assistant text only. Thinking, tool names, and tool parameters are never searched.'),
  role: z.enum(['user', 'assistant', 'tool', 'record']).optional().describe('Optional exact source role. role=tool explicitly searches tool-result text. record means explicitly saved external material, not a synchronized user or assistant turn. Omit to search conversation text and saved records unless include_tool_output is true.'),
  after: z.iso.datetime({ offset: true }).optional().describe('Include matches at or after this RFC3339 timestamp with timezone.'),
  before: z.iso.datetime({ offset: true }).optional().describe('Exclude matches at or after this RFC3339 timestamp with timezone.'),
  sort: z.enum(['relevance', 'newest', 'oldest']).optional().describe('Defaults to relevance. Transcript fallback ranks lexical match scores only within each bounded page and scans newest-first across pages; later pages may have stronger matches. newest/oldest order matched text by time with stable ID ties. A cold navigation projection may need preparation pages before hits. Peer scope always uses newest-first.'),
  source: z.enum(['auto', 'transcript']).optional().describe('Defaults to auto; transcript scans one specified session beyond indexed tool-output tails.'),
  cursor: z.string().min(1).max(4096).optional().describe('Continue a result or scan page; pass alone, or repeat only matching query parameters.'),
  limit: z.number().int().min(1).max(20).optional().describe('Number of hits per page, defaults to 5.'),
}).strict().refine((input) => input.query !== undefined || input.cursor !== undefined, {
  message: 'Provide query or cursor.',
});

export const HistoryReadInputSchema = z.object({
  raw: z.boolean().optional().describe('Return the original receipt with all metadata instead of the compact model view. May be combined with cursor.'),
  session_id: z.string().min(1).max(256).optional().describe('Session to read; defaults to this session. Omit workspace_id to use its indexed workspace. A cursor or ref supplies its original session.'),
  workspace_id: z.string().min(1).max(512).optional().describe('Workspace for the session or ref. Omit to use the indexed workspace. Another workspace requires explicit access approval.'),
  agent_id: AgentSelectorSchema.optional().describe('Agent or branch ID (or branch name/title alias); defaults to this agent here or main in another session. Pass agent_id="<branchId>" to read an active or merged side-branch transcript on demand.'),
  turn: z.number().int().nonnegative().optional().describe('0-based transcript turn; omit when step_id or cursor identifies it.'),
  step_id: z.string().regex(/^t\d+\.\d+$/).optional().describe('Step ID such as t42.3; sufficient without turn.'),
  ref: z.string().min(1).max(2048).optional().describe('Durable source ref; a List turn ref reads the whole turn as blocks, while a Search hit ref reads one focused text block.'),
  start_char: z.number().int().nonnegative().optional().describe('For one text-block ref, read from this UTF-16 offset (use range.end after a cursor expires).'),
  max_chars: z.number().int().min(1000).max(20_000).optional().describe('Text budget per page, defaults to 6000 UTF-16 characters.'),
  cursor: z.string().min(1).max(4096).optional().describe('Pass alone to continue a previous Read page.'),
}).strict().refine((input) => input.turn !== undefined || input.step_id !== undefined || input.ref !== undefined || input.cursor !== undefined, {
  message: 'Provide ref, turn, step_id, or cursor.',
});

export interface HistoryHit {
  readonly sessionId: string;
  readonly agentId: string;
  readonly role: 'user' | 'assistant' | 'tool' | 'record' | 'title';
  readonly turn?: number;
  readonly stepId?: string;
  readonly snippet: string;
  readonly ref?: string;
  readonly time?: number;
  readonly matched?: readonly string[];
  readonly communication?: Omit<import('#/app/threadCommunication/threadCommunication').ThreadCommunicationMessage, 'content'>;
}

export interface HistorySearchPage {
  readonly items: readonly HistoryHit[];
  readonly hasMore: boolean;
  readonly pageToken?: string;
  readonly incomplete?: string;
  readonly indexState: { readonly state: string; readonly stale?: boolean; readonly degraded?: string };
  readonly warning?: string;
  readonly fallback?: {
    readonly reason: string;
    readonly scope: string;
    readonly maxBytes: number;
    readonly maxRecords: number;
    readonly bytesRead: number;
    readonly recordsRead: number;
    readonly truncated: boolean;
  };
  readonly source: 'live' | 'index' | 'fallback' | 'mailbox';
  readonly coverage?: { readonly complete: boolean; readonly domain: 'indexed_text' | 'full_text'; readonly gaps?: readonly string[]; readonly scanned?: { readonly bytes: number; readonly records: number } };
  readonly continuation?: 'results' | 'scan';
}

export interface HistoryReadBlock {
  readonly ref: string;
  readonly turn: number;
  readonly stepId?: string;
  readonly role?: 'user' | 'assistant' | 'tool' | 'record';
  readonly toolName?: string;
  readonly part?: string;
  readonly text: string;
  readonly range: { readonly start: number; readonly end: number; readonly total: number; readonly unit: 'utf16' };
}

export interface HistoryReadBlocksPage {
  readonly status: 'ok' | 'stale_ref' | 'source_missing' | 'navigation_building' | 'invalid_ref';
  readonly preparation?: HistoryPreparation;
  readonly scanned?: { readonly bytes: number; readonly records: number };
  readonly blocks?: readonly HistoryReadBlock[];
  readonly next?: { readonly position: number; readonly offset: number; readonly watermark: number;
    readonly asOfBytes: number };
  readonly complete?: boolean;
}

export interface HistoryPreparation {
  readonly offset: number;
  readonly incarnation: string;
}

export type HistoryDirectoryLookup = { readonly status: 'ok'; readonly ref: string } |
  { readonly status: 'navigation_building'; readonly next: HistoryPreparation;
    readonly scanned: { readonly bytes: number; readonly records: number } } |
  { readonly status: 'not_found' | 'source_pending' | 'source_missing' | 'stale_ref' | 'navigation_unavailable'; readonly reason?: string };

export interface IHistoryArchive {
  readonly _serviceBrand: undefined;
  search(query: {
    query: string;
    peer?: boolean;
    mode?: 'auto' | 'all' | 'any' | 'literal' | 'terms';
    workspaceId: string;
    sessionId?: string;
    agentId?: string;
    includeSubagents?: boolean;
    includeToolOutput?: boolean;
    role?: 'user' | 'assistant' | 'tool' | 'record';
    after?: number;
    before?: number;
    sort?: 'relevance' | 'newest' | 'oldest';
    source?: 'auto' | 'transcript';
    pageSize: number;
    pageToken?: string;
    signal?: AbortSignal;
  }): Promise<HistorySearchPage>;
  readTurn(sessionId: string, agentId: string, turn: number, stepId?: string): Promise<string | undefined>;
  readRef?(ref: string, signal?: AbortSignal): Promise<{ status: 'ok'; text?: string; turn: number; stepId?: string;
    role?: 'user' | 'assistant' | 'tool' | 'record'; toolName?: string; part?: string; ref: string } |
    { status: 'stale_ref' | 'source_missing' | 'invalid_ref' } |
    Extract<HistoryDirectoryLookup, { status: 'navigation_building' }>>;
  lookupDirectory?(workspace: string, session: string, agent: string, turn: number, step?: string,
    preparation?: HistoryPreparation, signal?: AbortSignal): Promise<HistoryDirectoryLookup>;
  directoryRef?(workspace: string, session: string, agent: string, turn: number, step?: string): Promise<string | undefined>;
  readDirectory?(ref: string, maxChars: number, cursor?: { readonly position: number;
    readonly offset: number; readonly watermark: number; readonly asOfBytes: number }, signal?: AbortSignal): Promise<HistoryReadBlocksPage>;
  resolveAgentId?(sessionId: string, selector: string): Promise<string | undefined>;
}

export async function prepareHistorySelector<T>(externalRoot: string | undefined, resolve: () => Promise<T>): Promise<() => Promise<T>> {
  if (externalRoot !== undefined) return resolve;
  const local = await resolve();
  return async () => local;
}

export function resolveAgentSelectorFromMeta(
  agents: Readonly<Record<string, AgentMeta>> | undefined,
  selector: string,
): string | undefined {
  const target = selector.trim();
  if (target === 'main') return target;
  if (agents === undefined || target === '') return undefined;
  if (Object.hasOwn(agents, target)) return target;
  const lower = target.toLowerCase();
  const entries = Object.entries(agents);
  const byName = entries.filter(([, meta]) => meta.labels?.[COLLABORATION_TASK_NAME_LABEL]?.toLowerCase() === lower);
  const matches = byName.length > 0 ? byName : entries.filter(([, meta]) =>
    (meta.userLabel ?? meta.labels?.['branchTitle'] ?? meta.displayName)?.toLowerCase() === lower);
  if (matches.length <= 1) return matches[0]?.[0];
  const candidates = matches.map(([id]) => id);
  throw new Error2(ErrorCodes.REQUEST_INVALID, `Ambiguous history agent "${target}". Use an agent_id: ${candidates.join(', ')}.`, {
    details: { selector: target, candidates },
  });
}

export const IHistoryArchive = createDecorator<IHistoryArchive>('historyArchive');
export const IHistorySearchTool = createDecorator<AgentTool<z.infer<typeof HistorySearchInputSchema>>>('historySearchTool');
export const IHistoryReadTool = createDecorator<AgentTool<z.infer<typeof HistoryReadInputSchema>>>('historyReadTool');

const PAGE_CHARS = 3_000;

type HistoryTargetKind = 'session' | 'workspace' | 'ref' | 'cursor' | 'selector';

type HistoryRecoveryCall = { readonly tool: string; readonly arguments: Record<string, unknown> };

export function historyTargetError(options: {
  readonly code: 'history_target_unavailable' | 'workspace_not_found';
  readonly message: string;
  readonly retryable: boolean;
  readonly scope: string;
  readonly targetKind: HistoryTargetKind;
  readonly nextCall: HistoryRecoveryCall;
}): ExecutableToolErrorResult {
  return { isError: true, output: JSON.stringify({ error: {
    code: options.code,
    message: options.message,
    retryable: options.retryable,
    scope: options.scope,
    target_kind: options.targetKind,
    next_call: options.nextCall,
  } }) };
}

export function privateHistoryTargetError(options: {
  readonly scope: string;
  readonly targetKind: HistoryTargetKind;
  readonly nextCall: HistoryRecoveryCall;
}): ExecutableToolErrorResult {
  return historyTargetError({ code: 'history_target_unavailable',
    message: 'The requested session is not available in this scope. Browse the current session instead.',
    retryable: true, scope: options.scope, targetKind: options.targetKind, nextCall: options.nextCall });
}

export async function classifyHistorySession(
  sessions: ISessionIndex,
  current: { readonly sessionId: string; readonly workspaceId: string },
  sessionId: string,
  explicitWorkspaceId: string | undefined,
): Promise<
  | { readonly kind: 'ready'; readonly workspaceId: string }
  | { readonly kind: 'mismatch'; readonly summary: SessionSummary }
  | { readonly kind: 'private'; readonly summary: SessionSummary }
  | { readonly kind: 'unknown' }
> {
  const summary = await sessions.get(sessionId);
  const liveHere = sessionId === current.sessionId &&
    (explicitWorkspaceId === undefined || explicitWorkspaceId === current.workspaceId);
  if (summary === undefined) {
    return liveHere ? { kind: 'ready', workspaceId: current.workspaceId } : { kind: 'unknown' };
  }
  if (summary.private === true && !liveHere) return { kind: 'private', summary };
  if (explicitWorkspaceId !== undefined && explicitWorkspaceId !== summary.workspaceId) {
    return { kind: 'mismatch', summary };
  }
  if (liveHere) return { kind: 'ready', workspaceId: current.workspaceId };
  return { kind: 'ready', workspaceId: explicitWorkspaceId ?? summary.workspaceId };
}

type ReadCursor = { v: 1; session: string; agent: string; turn: number; step?: string; offset: number; hash: string };
type BlockCursor = { v: 2; ref: string; offset: number; maxChars: number };
type DirectoryCursor = { v: 3; ref: string; maxChars: number; position: number; offset: number;
  watermark: number; asOfBytes: number };
type PreparingReadCursor = { v: 4; workspace: string; session: string; agent: string; turn: number;
  step?: string; maxChars: number; preparation: HistoryPreparation };
type PreparingRefCursor = { v: 5; ref: string; maxChars: number;
  resume?: Omit<DirectoryCursor, 'ref' | 'maxChars'> | Omit<BlockCursor, 'ref' | 'maxChars'> };
type RefTarget = { workspace: string; session: string; agent: string;
  kind?: 'turn' | 'step' | 'frame'; focus?: number };

function decodePreparingRefCursor(value: string | undefined): PreparingRefCursor | undefined {
  if (value === undefined) return undefined;
  let raw: Partial<PreparingRefCursor>;
  try { raw = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<PreparingRefCursor>; }
  catch { return undefined; }
  if (raw?.v !== 5) return undefined;
  if (typeof raw.ref !== 'string' || !raw.ref.startsWith('h1_') || raw.ref.length > 2048 ||
      !Number.isSafeInteger(raw.maxChars) || raw.maxChars! < 1000 || raw.maxChars! > 20_000) {
    throw new Error('Invalid HistoryRead ref preparation cursor; reopen its ref.');
  }
  if (raw.resume !== undefined) {
    if (raw.resume === null || typeof raw.resume !== 'object' || 'ref' in raw.resume || 'maxChars' in raw.resume) {
      throw new Error('Invalid HistoryRead ref preparation cursor; reopen its ref.');
    }
    const encoded = Buffer.from(JSON.stringify({ ...raw.resume, ref: raw.ref, maxChars: raw.maxChars })).toString('base64url');
    if ((decodeDirectoryCursor(encoded) ?? decodeBlockCursor(encoded)) === undefined) {
      throw new Error('Invalid HistoryRead ref preparation cursor; reopen its ref.');
    }
  }
  return raw as PreparingRefCursor;
}

function decodePreparingReadCursor(value: string | undefined): PreparingReadCursor | undefined {
  if (value === undefined) return undefined;
  let raw: Partial<PreparingReadCursor>;
  try { raw = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<PreparingReadCursor>; }
  catch { return undefined; }
  if (raw?.v !== 4) return undefined;
  if (typeof raw.workspace !== 'string' || !raw.workspace || typeof raw.session !== 'string' || !raw.session ||
      !AgentIdSchema.safeParse(raw.agent).success || !Number.isSafeInteger(raw.turn) || raw.turn! < 0 ||
      raw.step !== undefined && !new RegExp(`^t${raw.turn}\\.\\d+$`).test(raw.step) ||
      !Number.isSafeInteger(raw.maxChars) || raw.maxChars! < 1000 || raw.maxChars! > 20_000 ||
      !Number.isSafeInteger(raw.preparation?.offset) || raw.preparation!.offset < 0 ||
      typeof raw.preparation?.incarnation !== 'string' || !raw.preparation.incarnation) {
    throw new Error('Invalid HistoryRead preparation cursor; restart the selector.');
  }
  return raw as PreparingReadCursor;
}

function decodeDirectoryCursor(cursor: string | undefined): DirectoryCursor | undefined {
  if (cursor === undefined) return undefined;
  let raw: Partial<DirectoryCursor>;
  try { raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<DirectoryCursor>; }
  catch { return undefined; }
  if (raw?.v !== 3) return undefined;
  if (typeof raw.ref !== 'string' || !raw.ref.startsWith('h1_') || raw.ref.length > 2048 ||
      !Number.isSafeInteger(raw.position) || raw.position! < 0 ||
      !Number.isSafeInteger(raw.offset) || raw.offset! < 0 ||
      !Number.isSafeInteger(raw.watermark) || raw.watermark! < raw.position! ||
      !Number.isSafeInteger(raw.asOfBytes) || raw.asOfBytes! < 0 ||
      !Number.isSafeInteger(raw.maxChars) || raw.maxChars! < 1000 || raw.maxChars! > 20_000) {
    throw new Error('Invalid HistoryRead directory cursor; reopen its ref.');
  }
  return raw as DirectoryCursor;
}

function decodeBlockCursor(cursor: string | undefined): BlockCursor | undefined {
  if (cursor === undefined) return undefined;
  try {
    const raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<BlockCursor>;
    if (raw?.v !== 2) return undefined;
    if (typeof raw.ref !== 'string' || !Number.isSafeInteger(raw.offset) || raw.offset! < 0 ||
        !Number.isSafeInteger(raw.maxChars) || raw.maxChars! < 1000 || raw.maxChars! > 20_000) {
      throw new Error('invalid');
    }
    return raw as BlockCursor;
  } catch { return undefined; }
}

function refTarget(ref: string): RefTarget {
  if (!ref.startsWith('h1_') || ref.length > 2048) throw new Error('Invalid HistoryRead ref.');
  try {
    const value = JSON.parse(Buffer.from(ref.slice(3), 'base64url').toString('utf8')) as Partial<RefTarget>;
    if (typeof value.workspace === 'string' && value.workspace.length > 0 &&
        typeof value.session === 'string' && value.session.length > 0 &&
        typeof value.agent === 'string' && AgentIdSchema.safeParse(value.agent).success &&
        (value.kind === undefined || value.kind === 'turn' || value.kind === 'step' || value.kind === 'frame') &&
        (value.focus === undefined || Number.isSafeInteger(value.focus) && value.focus >= 0)) return value as RefTarget;
  } catch {}
  throw new Error('Invalid HistoryRead ref.');
}

function readCursor(value: string | undefined): ReadCursor | undefined {
  if (value === undefined) return undefined;
  try {
    const data: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
      const c = data as Partial<ReadCursor>;
      if (c.v === 1 && typeof c.session === 'string' && typeof c.agent === 'string' &&
          Number.isSafeInteger(c.turn) && (c.step === undefined || typeof c.step === 'string') &&
          Number.isSafeInteger(c.offset) && (c.offset as number) >= 0 && typeof c.hash === 'string') {
        return c as ReadCursor;
      }
    }
  } catch {}
  throw new Error('Invalid HistoryRead cursor.');
}

abstract class HistoryToolBase {
  constructor(
    protected readonly archive: IHistoryArchive,
    protected readonly session: ISessionContext,
    protected readonly workspaces: IWorkspaceService,
    protected readonly metadata?: ISessionMetadata,
  ) {}

  protected async target(workspaceId?: string): Promise<{ id: string; externalRoot?: string } | undefined> {
    const id = workspaceId ?? this.session.workspaceId;
    if (id === this.session.workspaceId) return { id };
    const workspace = await this.workspaces.get(id);
    if (workspace === undefined) return undefined;
    return { id, externalRoot: workspace.root };
  }

  protected async resolveAgentSelector(sessionId: string | undefined, selector: string | undefined): Promise<string | undefined> {
    if (selector === undefined || sessionId === undefined) return selector;
    if (sessionId === this.session.sessionId && this.metadata !== undefined) {
      const fromLive = resolveAgentSelectorFromMeta((await this.metadata.read()).agents, selector);
      if (fromLive !== undefined) return fromLive;
    }
    if (this.archive.resolveAgentId !== undefined) {
      const resolved = await this.archive.resolveAgentId(sessionId, selector);
      if (resolved !== undefined) return resolved;
    }
    return selector;
  }
}

const SEARCH_DEFAULT_LIMIT = 5;

type SearchInput = z.infer<typeof HistorySearchInputSchema>;
type SearchCursor = { v: 2; request: SearchInput; page: string };

function decodeSearchCursor(value: string): SearchCursor {
  try {
    const raw: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (raw !== null && typeof raw === 'object' && 'v' in raw && raw.v === 2 &&
        'request' in raw && 'page' in raw && typeof raw.page === 'string') {
      const request = HistorySearchInputSchema.safeParse(raw.request);
      if (request.success && request.data.query !== undefined && request.data.cursor === undefined) {
        return { v: 2, request: request.data, page: raw.page };
      }
    }
  } catch {}
  throw new Error('Invalid HistorySearch cursor; restart with {query:"..."}.');
}

export class HistorySearchTool extends HistoryToolBase implements AgentTool<SearchInput> {
  declare readonly _serviceBrand: undefined;
  readonly name = 'HistorySearch';
  readonly foregroundPolicy = 'bounded_io' as const;
  readonly description = 'Find earlier conversation text. Defaults to this session and this agent, with auto phrase matching over user and assistant text only; set include_tool_output=true or role=tool to include tool results. Pass agent_id="<branchId>" (or a branch name/alias) to search an active or merged side-branch transcript on demand; include_subagents explicitly expands to all readable agents in the selected scope. Thinking, tool names, and tool parameters are never searched. To search other sessions use scope=workspace or select a session_id. scope=peer searches only cross-thread messages in the selected workspace, newest-first, with optional session_id; peer hits carry communication message/endpoints rather than transcript turns or HistoryRead refs. This is lexical search. Transcript fallback prepares visibility before returning hits; relevance is page-local, not a global ranking, and continuation scans newest-first. Check coverage when results may be partial; use a hit ref when present or its turn/step with HistoryRead. Pass only cursor to continue available pages; use HistoryList without search words. A known session_id can omit workspace_id; the indexed workspace is used and another workspace still requires access approval. An explicit mismatch returns a recovery call for that indexed target and does not read it. An unknown session is not replaced with this session.';
  readonly parameters = toInputJsonSchema(HistorySearchInputSchema, (schema) => {
    schema['anyOf'] = [{ required: ['query'] }, { required: ['cursor'] }];
  });

  constructor(
    @IHistoryArchive archive: IHistoryArchive,
    @ISessionContext session: ISessionContext,
    @IWorkspaceService workspaces: IWorkspaceService,
    @IAgentScopeContext private readonly caller: IAgentScopeContext,
    @ISessionIndex private readonly sessions: ISessionIndex,
    @ISessionMetadata metadata?: ISessionMetadata,
  ) { super(archive, session, workspaces, metadata); }

  private async visibleItems(items: readonly HistoryHit[], scope: string, workspaceId: string): Promise<readonly HistoryHit[]> {
    if (scope !== 'workspace' && scope !== 'peer') return items;
    const privateSessions = new Map<string, boolean>();
    const isPrivate = async (sessionId: string, targetWorkspace: string): Promise<boolean> => {
      const key = `${targetWorkspace}\0${sessionId}`;
      const known = privateSessions.get(key);
      if (known !== undefined) return known;
      const summary = await this.sessions.get(sessionId, targetWorkspace);
      const value = summary?.private === true;
      privateSessions.set(key, value);
      return value;
    };
    const visible: HistoryHit[] = [];
    for (const item of items) {
      if (scope === 'workspace' && await isPrivate(item.sessionId, workspaceId)) continue;
      if (scope === 'peer') {
        const refs = item.communication === undefined ? [] : [
          ...(item.communication.source.kind === 'thread' ? [item.communication.source.thread.ref] : []),
          item.communication.target.ref,
        ];
        if (await Promise.all(refs.map((ref) => isPrivate(ref.sessionId, ref.workspaceId))).then((values) => values.some(Boolean))) continue;
      }
      visible.push(item);
    }
    return visible;
  }

  async resolveExecution(input: SearchInput): Promise<ToolExecution> {
    const cursor = input.cursor === undefined ? undefined : input.query === undefined
      ? decodeSearchCursor(input.cursor) : (() => { try { return decodeSearchCursor(input.cursor); } catch { return undefined; } })();
    const supplied = { ...input, cursor: undefined, raw: undefined };
    const prior = cursor?.request;
    const request = prior ?? supplied;
    const scope = request.scope ?? 'session';
    if (request.include_subagents && request.agent_id !== undefined) throw new Error('agent_id and include_subagents are mutually exclusive.');
    if (scope === 'workspace' && request.session_id !== undefined) throw new Error('session_id requires scope=session.');
    if (scope === 'this_session' && request.session_id !== undefined && request.session_id !== this.session.sessionId) {
      throw new Error('this_session cannot target another session; use scope=session.');
    }
    if (request.after !== undefined && request.before !== undefined && Date.parse(request.after) >= Date.parse(request.before)) {
      throw new Error('after must be earlier than before.');
    }
    if (scope === 'peer' && (request.include_subagents === true ||
        request.agent_id !== undefined && request.agent_id !== 'main' ||
        request.source === 'transcript' || request.sort !== undefined && request.sort !== 'newest')) {
      throw new Error('peer searches main-thread communication, newest-first; subagents and source=transcript are not supported.');
    }
    const sessionId = scope === 'workspace' ? undefined : scope === 'peer' ? request.session_id : request.session_id ?? this.session.sessionId;
    const rawAgentId = scope === 'peer' ? 'main' : request.include_subagents ? undefined : request.agent_id ??
      (sessionId === this.session.sessionId && scope !== 'workspace' ? this.caller.agentId : 'main');
    const classified = sessionId === undefined ? undefined : await classifyHistorySession(
      this.sessions, { sessionId: this.session.sessionId, workspaceId: this.session.workspaceId }, sessionId, request.workspace_id);
    const discovered = request.query !== undefined
      ? { tool: 'HistorySearch', arguments: { query: request.query, scope: scope === 'peer' ? 'peer' : 'workspace' } }
      : { tool: 'HistoryList', arguments: { kind: 'turns' } };
    if (classified?.kind === 'private') {
      return privateHistoryTargetError({ scope, targetKind: cursor === undefined ? 'session' : 'cursor', nextCall: discovered });
    }
    if (classified?.kind === 'mismatch') {
      return historyTargetError({ code: 'history_target_unavailable', message: 'The session is indexed in a different workspace. Retry that workspace and session; this call does not read it.', retryable: true,
        scope, targetKind: cursor === undefined ? 'session' : 'cursor', nextCall: { tool: 'HistorySearch', arguments: {
          ...request, cursor: undefined, scope: scope === 'peer' ? 'peer' : 'session',
          session_id: classified.summary.id, workspace_id: classified.summary.workspaceId,
        } } });
    }
    if (classified?.kind === 'unknown') {
      if (input.cursor !== undefined) {
        return historyTargetError({ code: 'history_target_unavailable', message: 'The cursor session is not in the session index. Retry the same selector without the cursor; do not read a different session.', retryable: true,
          scope, targetKind: 'cursor', nextCall: { tool: 'HistorySearch', arguments: { ...request, cursor: undefined } } });
      }
      return historyTargetError({ code: 'history_target_unavailable', message: 'The requested session is not in the session index. Search without that session_id or use HistoryList. Do not repeat the unknown session.', retryable: true,
        scope, targetKind: 'session', nextCall: discovered });
    }
    const target = await this.target(classified?.kind === 'ready' ? classified.workspaceId : request.workspace_id);
    if (target === undefined) {
      return historyTargetError({ code: 'workspace_not_found', message: 'The requested workspace is unavailable; use a real workspace_id or search the current workspace.', retryable: false,
        scope, targetKind: 'workspace', nextCall: discovered });
    }
    if (request.source === 'transcript' && sessionId === undefined) throw new Error('source=transcript requires one session.');
    const filterMismatch = prior !== undefined && Object.entries(supplied).some(
      ([key, value]) => key !== 'agent_id' && value !== undefined && value !== prior[key as keyof SearchInput],
    );
    const select = await prepareHistorySelector(target.externalRoot, async () => {
      if (filterMismatch) return { agentId: rawAgentId, mismatch: true };
      const agentId = await this.resolveAgentSelector(sessionId, rawAgentId);
      const mismatch = prior !== undefined && supplied.agent_id !== undefined &&
        await this.resolveAgentSelector(sessionId, supplied.agent_id) !== agentId;
      return { agentId, mismatch };
    });
    return {
      approvalRule: this.name,
      description: 'Searching history',
      accesses: target.externalRoot === undefined ? ToolAccesses.none() : ToolAccesses.searchTree(target.externalRoot, true),
      execute: async (context) => {
        context.signal.throwIfAborted();
        const { agentId, mismatch } = await select();
        if (mismatch) return { isError: true, output: JSON.stringify({ scope_used: scope,
          mode_used: request.mode ?? 'auto', target: { workspace_id: target.id, session_id: sessionId,
            agent_id: agentId, all_agents: request.include_subagents === true ? true : undefined }, error: {
            code: 'cursor_mismatch', message: 'HistorySearch cursor conflicts with the query.',
            retryable: true, next_call: { tool: 'HistorySearch', arguments: request },
          } }) };
        let page: HistorySearchPage;
        try {
          page = await this.archive.search({
            query: request.query!, peer: scope === 'peer', mode: request.mode ?? 'auto', workspaceId: target.id,
            sessionId, agentId, includeSubagents: request.include_subagents,
            includeToolOutput: request.include_tool_output,
            role: request.role, after: request.after === undefined ? undefined : Date.parse(request.after),
            before: request.before === undefined ? undefined : Date.parse(request.before),
            sort: request.sort, source: request.source, pageSize: request.limit ?? SEARCH_DEFAULT_LIMIT,
            pageToken: cursor?.page ?? (cursor === undefined ? input.cursor : undefined),
            signal: context.signal,
          });
          context.signal.throwIfAborted();
        } catch (error) {
          if (error instanceof Error && (error.message === 'stale_scan_cursor' || error.message === 'invalid_scan_cursor' ||
              error.message === 'history_source_changed')) {
            const sourceChanged = error.message === 'history_source_changed' ||
              error.message === 'stale_scan_cursor' && input.cursor === undefined;
            return { isError: true, output: JSON.stringify({ scope_used: scope,
              mode_used: request.mode ?? 'auto', target: { workspace_id: target.id, session_id: sessionId,
                agent_id: agentId, all_agents: request.include_subagents === true ? true : undefined },
              error: { code: sourceChanged ? 'source_changed' : error.message,
                message: sourceChanged ? 'The transcript was replaced or its captured range changed; restart the query without cursor.' :
                  'HistorySearch scan cursor no longer matches its source or query; restart without cursor.',
                retryable: true, next_call: { tool: 'HistorySearch', arguments: request },
              } }) };
          }
          throw error;
        }
        const next = page.pageToken === undefined ? undefined : Buffer.from(JSON.stringify({
          v: 2, request: { ...request, agent_id: agentId, cursor: undefined }, page: page.pageToken,
        } satisfies SearchCursor)).toString('base64url');
        const hits = (await this.visibleItems(page.items, scope, target.id)).filter(
          (hit) => (hit.turn !== undefined || scope === 'peer' && hit.communication !== undefined) && hit.role !== 'title');
        const expandedMode = request.mode === 'literal' || request.mode === 'terms' ? request.mode : 'terms';
        return { output: JSON.stringify({
          schema_version: 2, status: page.incomplete !== undefined ||
            (page.coverage !== undefined ? !page.coverage.complete :
              (page.indexState.state !== 'ready' && page.source !== 'live') || request.include_subagents === true)
            ? 'partial' : hits.length > 0 ? 'ok' : 'no_match',
          target: { workspace_id: target.id, session_id: sessionId, agent_id: agentId,
            all_agents: request.include_subagents === true ? true : undefined },
          scope_used: scope, mode_used: request.mode ?? 'auto',
          expand_hint: scope !== 'workspace' && scope !== 'peer' && hits.length < (request.limit ?? SEARCH_DEFAULT_LIMIT)
            ? { message: expandedMode === (request.mode ?? 'auto')
              ? "Need results beyond this session? Retry with scope='workspace'."
              : "Need results beyond this session? Retry with scope='workspace', mode='terms' (indexed token-AND matching).",
              next_call: { tool: 'HistorySearch', arguments: { ...request, mode: expandedMode,
                scope: 'workspace', session_id: undefined, source: undefined, cursor: undefined } } }
            : undefined,
          hits: hits.map((hit) => ({ session_id: hit.sessionId, agent_id: hit.agentId, role: hit.role,
              turn: hit.turn, step_id: hit.stepId, ref: hit.ref, time: hit.time,
              snippet: hit.snippet, matched: hit.matched, communication: hit.communication })),
          next_cursor: next, has_more: next !== undefined, continuation: page.continuation,
          incomplete: page.incomplete, index_state: page.indexState,
          warning: page.warning, fallback: page.fallback, source: page.source,
          coverage: page.coverage ?? { complete: page.incomplete === undefined &&
            (page.indexState.state === 'ready' || page.source === 'live') && request.include_subagents !== true,
            domain: page.source === 'live' ? 'full_text' : 'indexed_text',
            gaps: page.source === 'live' ? [] : request.include_subagents ? ['subagents_may_be_unindexed', 'tool_tail_not_indexed'] :
              ['tool_tail_not_indexed'] },
        }) };
      },
    };
  }
}

export class HistoryReadTool extends HistoryToolBase implements AgentTool<z.infer<typeof HistoryReadInputSchema>> {
  declare readonly _serviceBrand: undefined;
  readonly name = 'HistoryRead';
  readonly foregroundPolicy = 'bounded_io' as const;
  readonly description = 'Read original history as bounded source blocks. Pass agent_id="<branchId>" (or a branch name/alias) to inspect an active or merged side-branch transcript on demand. A HistoryList turn ref opens the entire turn; step_id such as t42.3 or a 0-based turn also selects a block directory. A Search hit ref starts near its match and stays bound to its workspace, session, and agent. Pass cursor alone for more blocks or navigation preparation; a partial scan with empty blocks is not a no-match result. Reopen one block by ref plus start_char=range.end. For a stale ref, use the returned recovery call to obtain a fresh source. An unknown session is not read as this session\'s turn.';
  readonly parameters = toInputJsonSchema(HistoryReadInputSchema, (schema) => {
    schema['anyOf'] = [{ required: ['ref'] }, { required: ['turn'] }, { required: ['step_id'] }, { required: ['cursor'] }];
  });

  constructor(
    @IHistoryArchive archive: IHistoryArchive,
    @ISessionContext session: ISessionContext,
    @IWorkspaceService workspaces: IWorkspaceService,
    @ISessionIndex private readonly sessions: ISessionIndex,
    @IAgentScopeContext private readonly caller: IAgentScopeContext,
    @ISessionMetadata metadata?: ISessionMetadata,
  ) { super(archive, session, workspaces, metadata); }

  private renderRefPreparation(cursor: PreparingRefCursor,
    progress: Extract<HistoryDirectoryLookup, { status: 'navigation_building' }>): ExecutableToolResult {
    const next = Buffer.from(JSON.stringify(cursor)).toString('base64url');
    const source = refTarget(cursor.ref);
    return { output: JSON.stringify({ schema_version: 2, status: 'partial', ref: cursor.ref,
      target: { workspace_id: source.workspace, session_id: source.session, agent_id: source.agent },
      source: 'transcript', blocks: [], coverage: { complete: false, domain: 'full_text',
        gaps: ['navigation_building'], scanned: progress.scanned },
      progress: { through_bytes: progress.next.offset }, next_cursor: next, has_more: true,
      continuation: 'scan', next_call: { tool: 'HistoryRead', arguments: { cursor: next } },
      message: 'Navigation preparation advanced. Continue with the cursor to read the original source.',
    }) };
  }

  private async renderDirectory(ref: string, maxChars: number, signal: AbortSignal,
    cursor?: DirectoryCursor): Promise<ExecutableToolResult> {
    signal.throwIfAborted();
    const page = await this.archive.readDirectory?.(ref, maxChars, cursor === undefined ? undefined : {
      position: cursor.position, offset: cursor.offset, watermark: cursor.watermark,
      asOfBytes: cursor.asOfBytes,
    }, signal);
    signal.throwIfAborted();
    if (page?.status === 'navigation_building' && page.preparation !== undefined && page.scanned !== undefined) {
      return this.renderRefPreparation({ v: 5, ref, maxChars, resume: cursor === undefined ? undefined : {
        v: 3, position: cursor.position, offset: cursor.offset, watermark: cursor.watermark, asOfBytes: cursor.asOfBytes,
      } }, { status: 'navigation_building', next: page.preparation, scanned: page.scanned });
    }
    if (page === undefined || page.status !== 'ok') {
      const target = refTarget(ref);
      return { isError: true, output: JSON.stringify({ error: {
        code: page?.status ?? 'source_missing',
        message: page?.status === 'navigation_building' ? 'This directory ref is not prepared; use HistoryList to advance navigation and obtain a fresh ref.' :
          'The historical source is missing or stale; use HistoryList to find a current source ref.',
        retryable: false, next_call: { tool: 'HistoryList', arguments: { workspace_id: target.workspace,
          session_id: target.session, agent_id: target.agent, kind: 'turns' } },
      } }) };
    }
    const next = page.next === undefined ? undefined : Buffer.from(JSON.stringify({
      v: 3, ref, maxChars, ...page.next,
    } satisfies DirectoryCursor)).toString('base64url');
    const source = refTarget(ref);
    return { output: JSON.stringify({ schema_version: 2,
      status: page.complete === false ? 'partial' : (page.blocks?.length ?? 0) > 0 || next !== undefined ? 'ok' : 'no_match',
      target: { workspace_id: source.workspace, session_id: source.session, agent_id: source.agent },
      ref, source: 'transcript', coverage: { complete: page.complete === true,
        domain: 'full_text', gaps: page.complete ? [] : ['active_turn_or_step'] },
      blocks: page.blocks?.map((block) => ({ ref: block.ref, turn: block.turn,
        step_id: block.stepId, role: block.role, tool_name: block.toolName,
        part: block.part, text: block.text, range: block.range,
        has_earlier: block.range.start > 0 })), next_cursor: next, has_more: next !== undefined,
      continuation: next === undefined ? undefined : 'results',
    }) };
  }

  private async bindRefTarget(ref: string, source: RefTarget, input: {
    readonly workspace_id?: string; readonly session_id?: string; readonly agent_id?: string;
  }): Promise<{ readonly ok: true; readonly target: { id: string; externalRoot?: string };
    readonly checkAgent?: () => Promise<ExecutableToolErrorResult | undefined> } |
    { readonly ok: false; readonly error: ExecutableToolErrorResult }> {
    const summary = await this.sessions.get(source.session);
    if (summary !== undefined && summary.private === true && source.session !== this.session.sessionId) {
      return { ok: false, error: privateHistoryTargetError({ scope: 'ref', targetKind: 'ref',
        nextCall: { tool: 'HistoryList', arguments: { kind: 'turns' } } }) };
    }
    if (summary !== undefined && summary.workspaceId !== source.workspace) {
      return { ok: false, error: historyTargetError({ code: 'history_target_unavailable', message: 'The ref session is indexed in a different workspace. List that session there; this call does not read the ref.', retryable: true,
        scope: 'ref', targetKind: 'ref', nextCall: { tool: 'HistoryList', arguments: {
          kind: 'turns', session_id: summary.id, workspace_id: summary.workspaceId, agent_id: source.agent,
        } } }) };
    }
    if (summary === undefined) {
      return { ok: false, error: historyTargetError({ code: 'history_target_unavailable', message: 'The ref session is not in the session index. Discard the ref and browse this session; do not repeat the missing session.', retryable: true,
        scope: 'ref', targetKind: 'ref', nextCall: { tool: 'HistoryList', arguments: { kind: 'turns' } } }) };
    }
    const conflict = () => historyTargetError({ code: 'history_target_unavailable', message: 'The ref stays bound to its original workspace, session, and agent. Retry with the ref alone.', retryable: true,
      scope: 'ref', targetKind: 'ref', nextCall: { tool: 'HistoryRead', arguments: { ref } } });
    if (input.workspace_id !== undefined && input.workspace_id !== source.workspace ||
        input.session_id !== undefined && input.session_id !== source.session) {
      return { ok: false, error: conflict() };
    }
    const target = await this.target(source.workspace);
    if (target === undefined) {
      return { ok: false, error: historyTargetError({ code: 'workspace_not_found', message: 'The ref workspace is unavailable. Browse this workspace and obtain a fresh ref.', retryable: false,
        scope: 'ref', targetKind: 'workspace', nextCall: { tool: 'HistoryList', arguments: { kind: 'turns' } } }) };
    }
    const selector = input.agent_id;
    if (selector === undefined || selector === source.agent) return { ok: true, target };
    const checkAgent = async () => await this.resolveAgentSelector(source.session, selector) === source.agent ? undefined : conflict();
    if (target.externalRoot !== undefined) return { ok: true, target, checkAgent };
    const error = await checkAgent();
    return error === undefined ? { ok: true, target } : { ok: false, error };
  }

  private async resolveDirectory(input: z.infer<typeof HistoryReadInputSchema>, ref: string,
    cursor?: DirectoryCursor): Promise<ToolExecution> {
    const source = refTarget(ref);
    if (source.kind !== 'turn' && source.kind !== 'step') throw new Error('Directory cursor requires a turn or step ref.');
    if (input.turn !== undefined || input.step_id !== undefined || input.start_char !== undefined ||
        input.cursor !== undefined && cursor === undefined ||
        cursor !== undefined && (input.ref !== undefined && input.ref !== ref ||
          input.max_chars !== undefined && input.max_chars !== cursor.maxChars)) {
      throw new Error('HistoryRead directory cursor conflicts with another selector.');
    }
    const bound = await this.bindRefTarget(ref, source, input);
    if (!bound.ok) return bound.error;
    const target = bound.target;
    const maxChars = cursor?.maxChars ?? input.max_chars ?? 6000;
    return { approvalRule: this.name, description: 'Reading historical turn or step blocks',
      accesses: target.externalRoot === undefined ? ToolAccesses.none() : ToolAccesses.readFile(target.externalRoot, true),
      execute: async (context) => {
        context.signal.throwIfAborted();
        return await bound.checkAgent?.() ?? this.renderDirectory(ref, maxChars, context.signal, cursor);
      } };
  }

  private async resolveRef(input: z.infer<typeof HistoryReadInputSchema>, cursor?: BlockCursor): Promise<ToolExecution> {
    const ref = cursor?.ref ?? input.ref!;
    const source = refTarget(ref);
    if (input.turn !== undefined || input.step_id !== undefined ||
        (input.cursor !== undefined && cursor === undefined) ||
        (cursor !== undefined && (input.ref !== undefined && input.ref !== ref ||
          input.start_char !== undefined && input.start_char !== cursor.offset ||
          input.max_chars !== undefined && input.max_chars !== cursor.maxChars))) {
      throw new Error('HistoryRead ref or cursor conflicts with another selector.');
    }
    const bound = await this.bindRefTarget(ref, source, input);
    if (!bound.ok) return bound.error;
    const target = bound.target;
    const limit = cursor?.maxChars ?? input.max_chars ?? 6000;
    const start = cursor?.offset ?? input.start_char ?? Math.max(0, (source.focus ?? 0) - 160);
    return {
      approvalRule: this.name, description: 'Reading historical source block',
      accesses: target.externalRoot === undefined ? ToolAccesses.none() : ToolAccesses.readFile(target.externalRoot, true),
      execute: async (context) => {
        context.signal.throwIfAborted();
        const conflict = await bound.checkAgent?.();
        if (conflict !== undefined) return conflict;
        const read = await this.archive.readRef?.(ref, context.signal);
        context.signal.throwIfAborted();
        if (read?.status === 'navigation_building') {
          return this.renderRefPreparation({ v: 5, ref, maxChars: limit,
            resume: { v: 2, offset: start } }, read);
        }
        if (read === undefined || read.status !== 'ok') return { isError: true, output: JSON.stringify({ error: {
          code: read?.status ?? 'source_missing',
          message: read?.status === 'invalid_ref' ? 'Invalid historical source ref; search for a fresh hit.' :
            'Historical source is missing or no longer matches this ref.',
          retryable: read?.status === 'stale_ref',
          next_call: { tool: 'HistoryList', arguments: {
            kind: 'turns', session_id: source.session, workspace_id: source.workspace, agent_id: source.agent,
          } },
        } }) };
        if (read.text === undefined) return { isError: true, output: JSON.stringify({ error: {
          code: 'no_text_block', message: 'This ref identifies a turn or step directory entry; read by its turn or step_id.',
          next_call: { tool: 'HistoryRead', arguments: { session_id: source.session, agent_id: source.agent,
            turn: read.turn, step_id: read.stepId } },
        } }) };
        if (start > read.text.length) return { isError: true, output: JSON.stringify({ error: {
          code: 'range_out_of_bounds', message: 'start_char exceeds the verified block length.',
          next_call: { tool: 'HistoryRead', arguments: { ref: read.ref, start_char: 0 } },
        } }) };
        let end = Math.min(read.text.length, start + limit);
        if (end < read.text.length && /[\uD800-\uDBFF]/.test(read.text[end - 1]!)) end -= 1;
        const next = end < read.text.length ? Buffer.from(JSON.stringify({ v: 2, ref: read.ref,
          offset: end, maxChars: limit } satisfies BlockCursor)).toString('base64url') : undefined;
        return { output: JSON.stringify({ schema_version: 2, status: 'ok', ref, target: {
          workspace_id: source.workspace, session_id: source.session, agent_id: source.agent },
          source: 'transcript', coverage: { complete: true, domain: 'full_text' },
          blocks: [{ ref: read.ref, turn: read.turn, step_id: read.stepId, role: read.role,
            tool_name: read.toolName, part: read.part, text: read.text.slice(start, end),
            range: { start, end, total: read.text.length, unit: 'utf16' },
            has_earlier: start > 0 }], next_cursor: next, has_more: next !== undefined,
          continuation: next === undefined ? undefined : 'results',
        }) };
      },
    };
  }

  async resolveExecution(input: z.infer<typeof HistoryReadInputSchema>): Promise<ToolExecution> {
    const preparingRef = decodePreparingRefCursor(input.cursor);
    if (preparingRef !== undefined) {
      if (input.ref !== undefined && input.ref !== preparingRef.ref ||
          input.max_chars !== undefined && input.max_chars !== preparingRef.maxChars) {
        throw new Error('HistoryRead ref preparation cursor conflicts with another selector.');
      }
      const resume = preparingRef.resume === undefined ? undefined :
        { ...preparingRef.resume, ref: preparingRef.ref, maxChars: preparingRef.maxChars };
      const resumed = { ...input, ref: preparingRef.ref, max_chars: preparingRef.maxChars,
        cursor: resume === undefined ? undefined : Buffer.from(JSON.stringify(resume)).toString('base64url') };
      const kind = refTarget(preparingRef.ref).kind;
      if (kind === 'turn' || kind === 'step') {
        if (resume?.v === 2) throw new Error('Directory preparation requires a directory cursor.');
        return this.resolveDirectory(resumed, preparingRef.ref, resume);
      }
      if (resume?.v === 3) throw new Error('Text-block preparation requires a text-block cursor.');
      return this.resolveRef(resumed, resume);
    }
    const directoryCursor = decodeDirectoryCursor(input.cursor);
    if (directoryCursor !== undefined) return this.resolveDirectory(input, directoryCursor.ref, directoryCursor);
    const refKind = input.ref === undefined ? undefined : refTarget(input.ref).kind;
    if (input.ref !== undefined && (refKind === 'turn' || refKind === 'step')) {
      return this.resolveDirectory(input, input.ref);
    }
    const blockCursor = decodeBlockCursor(input.cursor);
    if (input.ref !== undefined || blockCursor !== undefined) return this.resolveRef(input, blockCursor);
    if (input.start_char !== undefined) throw new Error('start_char requires a text-block ref.');
    const preparing = decodePreparingReadCursor(input.cursor);
    const cursor = preparing === undefined ? readCursor(input.cursor) : undefined;
    const selector = preparing ?? cursor;
    const stepTurn = input.step_id === undefined ? undefined : Number(input.step_id.match(/^t(\d+)\.\d+$/)?.[1]);
    if (input.turn === undefined && stepTurn === undefined && selector === undefined) {
      throw new Error('Provide turn, step_id, or cursor.');
    }
    const turn = input.turn ?? stepTurn ?? selector!.turn;
    if (!Number.isSafeInteger(turn) || turn < 0 ||
      (stepTurn !== undefined && input.turn !== undefined && stepTurn !== input.turn)) {
      throw new Error('step_id does not belong to turn.');
    }
    const sessionId = input.session_id ?? selector?.session ?? this.session.sessionId;
    const classified = await classifyHistorySession(this.sessions,
      { sessionId: this.session.sessionId, workspaceId: this.session.workspaceId }, sessionId, input.workspace_id ?? preparing?.workspace);
    const selectorAgent = input.agent_id ?? selector?.agent;
    const selectorStep = input.step_id ?? selector?.step;
    if (classified.kind === 'mismatch') {
      return historyTargetError({ code: 'history_target_unavailable', message: 'The session is indexed in a different workspace. Retry that workspace and session; this call does not read it.', retryable: true,
        scope: 'selector', targetKind: selector === undefined ? 'session' : 'cursor', nextCall: { tool: 'HistoryRead', arguments: {
          session_id: classified.summary.id, workspace_id: classified.summary.workspaceId, turn,
          ...(selectorAgent !== undefined ? { agent_id: selectorAgent } : {}),
          ...(selectorStep !== undefined ? { step_id: selectorStep } : {}),
        } } });
    }
    if (classified.kind === 'private') {
      return privateHistoryTargetError({ scope: 'selector', targetKind: selector === undefined ? 'session' : 'cursor',
        nextCall: { tool: 'HistoryList', arguments: { kind: 'turns' } } });
    }
    if (classified.kind === 'unknown') {
      if (selector !== undefined && input.cursor !== undefined) {
        return historyTargetError({ code: 'history_target_unavailable', message: 'The cursor session is not in the session index. Retry the same selector without the cursor; do not read a different session.', retryable: true,
          scope: 'selector', targetKind: 'cursor', nextCall: { tool: 'HistoryRead', arguments: {
            session_id: sessionId, turn,
            ...(selectorAgent !== undefined ? { agent_id: selectorAgent } : {}),
            ...(selectorStep !== undefined ? { step_id: selectorStep } : {}),
          } } });
      }
      return historyTargetError({ code: 'history_target_unavailable', message: 'The requested session is not in the session index. Browse this session with HistoryList; do not read this turn on another session.', retryable: true,
        scope: 'selector', targetKind: 'session', nextCall: { tool: 'HistoryList', arguments: { kind: 'turns' } } });
    }
    const target = await this.target(classified.workspaceId);
    if (target === undefined) {
      return historyTargetError({ code: 'workspace_not_found', message: 'The requested workspace is unavailable; use a real workspace_id and restart the selector.', retryable: false,
        scope: 'selector', targetKind: 'workspace', nextCall: { tool: 'HistoryList', arguments: { kind: 'turns' } } });
    }
    const rawAgentId = input.agent_id ?? selector?.agent ??
      (sessionId === this.session.sessionId ? this.caller.agentId : 'main');
    const stepId = input.step_id ?? selector?.step;
    const maxChars = input.max_chars ?? preparing?.maxChars ?? 6000;
    const filterMismatch = selector !== undefined && (selector.session !== sessionId ||
      selector.turn !== turn || selector.step !== stepId || preparing !== undefined &&
      (preparing.workspace !== target.id || preparing.maxChars !== maxChars));
    const select = await prepareHistorySelector(target.externalRoot, async () =>
      filterMismatch ? rawAgentId : (await this.resolveAgentSelector(sessionId, rawAgentId))!);
    return {
      approvalRule: this.name,
      description: 'Reading historical transcript',
      accesses: target.externalRoot === undefined ? ToolAccesses.none() : ToolAccesses.readFile(target.externalRoot, true),
      execute: async (context) => {
        context.signal.throwIfAborted();
        const agentId = await select();
        if (filterMismatch || selector !== undefined && selector.agent !== agentId) return { isError: true, output: JSON.stringify({ error: {
          code: 'cursor_mismatch', message: 'HistoryRead cursor conflicts with the selector.',
          retryable: true, next_call: { tool: 'HistoryRead', arguments: { session_id: sessionId, agent_id: agentId, turn, step_id: stepId } },
        } }) };
        if (cursor === undefined && this.archive.lookupDirectory !== undefined) {
          const lookup = await this.archive.lookupDirectory(target.id, sessionId, agentId, turn, stepId,
            preparing?.preparation, context.signal);
          context.signal.throwIfAborted();
          if (lookup.status === 'ok') return this.renderDirectory(lookup.ref, maxChars, context.signal);
          const selected = { workspace_id: target.id, session_id: sessionId, agent_id: agentId, turn, step_id: stepId };
          if (lookup.status === 'not_found') return { output: JSON.stringify({ schema_version: 2,
            status: 'no_match', target: selected, source: 'transcript', blocks: [], has_more: false,
            coverage: { complete: true, domain: 'full_text', gaps: [] },
            message: 'The persisted transcript has no visible turn or step matching this selector.',
          }) };
          if (lookup.status === 'source_pending') return { output: JSON.stringify({ schema_version: 2,
            status: 'partial', target: selected, source: 'transcript', blocks: [], has_more: false,
            coverage: { complete: false, domain: 'full_text', gaps: ['source_pending'] },
            message: 'The persisted transcript ends in an unfinished record. Retry the selector after its writer settles.',
          }) };
          if (lookup.status === 'navigation_building') {
            const next = Buffer.from(JSON.stringify({ v: 4, workspace: target.id, session: sessionId,
              agent: agentId, turn, step: stepId, maxChars, preparation: lookup.next } satisfies PreparingReadCursor)).toString('base64url');
            return { output: JSON.stringify({ schema_version: 2, status: 'partial', target: selected,
              source: 'transcript', blocks: [], coverage: { complete: false, domain: 'full_text',
                gaps: ['navigation_building'], scanned: lookup.scanned },
              progress: { through_bytes: lookup.next.offset }, next_cursor: next, has_more: true,
              continuation: 'scan', next_call: { tool: 'HistoryRead', arguments: { cursor: next } },
              message: 'Navigation preparation advanced. Continue with the cursor before interpreting empty blocks as no match.',
            }) };
          }
          return { isError: true, output: JSON.stringify({ error: { code: lookup.status,
            message: lookup.status === 'source_missing' ? 'The persisted agent transcript is unavailable; use HistoryList kind=agents to check the agent ID.' :
              lookup.status === 'stale_ref' ? 'The persisted source changed; restart this selector without cursor.' :
                `Navigation cannot advance (${lookup.reason ?? 'unavailable'}); do not repeat the same call.`,
            retryable: lookup.status === 'stale_ref', next_call: { tool: 'HistoryList', arguments: {
              session_id: sessionId, agent_id: lookup.status === 'source_missing' ? undefined : agentId,
              kind: lookup.status === 'source_missing' ? 'agents' : 'turns', workspace_id: target.id } },
          } }) };
        }
        if (cursor === undefined && this.archive.directoryRef !== undefined && this.archive.readDirectory !== undefined) {
          const ref = await this.archive.directoryRef(target.id, sessionId, agentId, turn, stepId);
          if (ref !== undefined) return this.renderDirectory(ref, maxChars, context.signal);
        }
        const text = await this.archive.readTurn(sessionId, agentId, turn, stepId);
        if (text === undefined) return { isError: true, output: 'Turn or step not found.' };
        const hash = createHash('sha256').update(text).digest('hex').slice(0, 16);
        if (cursor !== undefined && (cursor.hash !== hash || cursor.offset >= text.length)) {
          return { isError: true, output: JSON.stringify({ error: {
            code: 'cursor_mismatch', message: 'HistoryRead cursor no longer matches this transcript.',
            retryable: true, next_call: { tool: 'HistoryRead', arguments: { session_id: sessionId, agent_id: agentId, turn, step_id: stepId } },
          } }) };
        }
        const offset = cursor?.offset ?? 0;
        let end = Math.min(text.length, offset + PAGE_CHARS);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end -= 1;
        const next = end < text.length ? Buffer.from(JSON.stringify({ v: 1, session: sessionId, agent: agentId,
          turn, step: stepId, offset: end, hash } satisfies ReadCursor)).toString('base64url') : undefined;
        return { output: JSON.stringify({ session_id: sessionId, agent_id: agentId, turn,
          step_id: stepId, text: text.slice(offset, end), next_cursor: next,
          has_more: next !== undefined, truncated: next !== undefined, offset, total_chars: text.length }) };
      },
    };
  }
}

