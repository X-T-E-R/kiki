import type { RequestIdentityWireOptions } from '#/kosong/contract/provider';
import { createHash } from 'node:crypto';
import { arch as hostArch, hostname, release, type as osType } from 'node:os';
import type { Protocol } from '#/kosong/protocol/protocol';
import type { ResolvedRequestIdentityPolicy } from './requestIdentityPolicy';
import type { RequestIdentitySnapshot } from '#/session/requestIdentity/requestIdentityRegistry';
import { Error2 } from '#/_base/errors/errors';
import { isGeminiModel } from '#/kosong/contract/modelFamily';
import { RequestIdentityErrors } from './errors';
import { codexTerminalToken, type RenderedRequestIdentityProfile } from './requestIdentityProfile';

export type CodexRequestKind = 'turn' | 'prewarm' | 'compaction' | 'memory';

export function codexRequestKindForPurpose(purpose: string | undefined): CodexRequestKind {
  if (purpose === undefined) return 'turn';
  if (purpose === 'memory' || purpose === 'memory_advice' || purpose.startsWith('memory_')) {
    return 'memory';
  }
  if (purpose === 'full_compaction' || purpose === 'compact') {
    return 'compaction';
  }
  return 'turn';
}

export function codexSubagentKindForPurpose(
  purpose: string | undefined,
  parentAgentId: string | undefined,
): string | undefined {
  if (parentAgentId === undefined) return undefined;
  if (purpose === 'memory' || purpose === 'memory_advice' || (purpose?.startsWith('memory_') ?? false)) {
    return 'memory_consolidation';
  }
  if (purpose === 'full_compaction' || purpose === 'compact') return 'compact';
  if (purpose === 'review') return 'review';
  return 'thread_spawn';
}

export function codexThreadSourceForPurpose(
  requestKind: CodexRequestKind,
  parentAgentId: string | undefined,
): string {
  if (requestKind === 'memory') return 'memory_consolidation';
  if (parentAgentId !== undefined) return 'subagent';
  return 'system';
}

const MAX_CODEX_TURN_METADATA_BYTES = 8096;
const MAX_CODEX_METADATA_STRING_CHARS = 128;

export const SUPPRESS_USER_AGENT_HEADER = 'x-kiki-internal-suppress-user-agent';
export const SUPPRESS_REQUEST_IDENTITY_HEADER = 'x-kiki-internal-suppress-request-identity';

export interface RequestIdentityProjection {
  readonly headers?: Readonly<Record<string, string>>;
  readonly cacheKey?: string;
  readonly wire?: RequestIdentityWireOptions;
  /** Top-level body fields the identity profile adds; adapters without a params seam ignore them. */
  readonly params?: Readonly<Record<string, string | number | boolean>>;
}

export function projectRequestIdentity(input: {
  readonly policy: ResolvedRequestIdentityPolicy;
  readonly protocol: Protocol;
  readonly model: string;
  readonly pricingModel?: string;
  readonly rawSessionId: string;
  readonly rawAgentId: string;
  readonly parentAgentId?: string;
  readonly subagentKind?: string;
  readonly requestKind?: CodexRequestKind;
  readonly threadSource?: string;
  readonly turnTrigger?: string;
  readonly isBranch?: boolean;
  readonly compactionWindow?: number;
  readonly isKimiProvider: boolean;
  readonly snapshot: RequestIdentitySnapshot;
  readonly runtimeVersion: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly hostRequestHeaders?: Readonly<Record<string, string>>;
  readonly profile?: RenderedRequestIdentityProfile;
}): RequestIdentityProjection {
  preflightRequestIdentityProjection(input.policy, input.protocol);
  const protocol = protocolFamily(input.protocol);
  const policy = input.policy;
  const trueNone = isTrueNone(policy);
  let resolvedSessionIdentity: string | undefined;
  const sessionIdentity = (): string =>
    (resolvedSessionIdentity ??= requestSessionIdentity(input));
  const cacheKey =
    policy.cache.source !== 'session'
      ? undefined
      : protocol === 'responses' && policy.cache.responses === 'prompt_cache_key'
        ? responsesCacheKey(input, sessionIdentity)
        : protocol === 'messages' && policy.cache.messages === 'metadata_user_id'
          ? policy.lineage.format === 'claude_code'
            ? claudeCodeMetadataUserId(input, sessionIdentity())
            : sessionIdentity()
          : (protocol === 'chat' || protocol === 'other') && policy.lineage.format === 'kimi_code'
            ? sessionIdentity()
            : undefined;
  const headers: Record<string, string> = {};
  const codexRequestKind: CodexRequestKind = input.requestKind ?? 'turn';
  const codexSubagentHeader = codexSubagentHeaderValue(input.subagentKind, codexRequestKind);
  if (policy.lineage.format === 'codex') {
    if (policy.client.installationIdentity === 'persistent_local') {
      headers['x-codex-installation-id'] = requiredSnapshot(
        input.snapshot.installationId,
        'installation identity',
      );
    }
    if (policy.lineage.sessionScope !== 'none') {
      headers['session-id'] = sessionIdentity();
    }
    if (policy.lineage.threadIdentity === 'agent') {
      const threadId = requiredSnapshot(input.snapshot.threadId, 'thread identity');
      headers['thread-id'] = threadId;
      headers['x-client-request-id'] = threadId;
    }
    if (policy.lineage.parentThread === 'immediate_agent' && input.parentAgentId !== undefined) {
      headers['x-codex-parent-thread-id'] = input.snapshot.parentThreadId ?? input.parentAgentId;
    }
    if (policy.lineage.subagentMarker === 'enabled' && codexSubagentHeader !== undefined) {
      headers['x-openai-subagent'] = codexSubagentHeader;
    }
    if (policy.responsesMetadata === 'codex') {
      if (policy.lineage.threadIdentity === 'agent') {
        headers['x-codex-window-id'] = requiredSnapshot(
          input.snapshot.windowId,
          'window identity',
        );
      }
      if (input.snapshot.turnState !== undefined) {
        headers['x-codex-turn-state'] = input.snapshot.turnState;
      }
    }
  } else if (policy.lineage.format === 'grok_build') {
    if (policy.lineage.sessionScope !== 'none') {
      headers['x-grok-conv-id'] = sessionIdentity();
      headers['x-grok-session-id'] = sessionIdentity();
    }
    if (policy.request.logicalId === 'turn') {
      headers['x-grok-req-id'] = requiredSnapshot(input.snapshot.logicalId, 'logical request identity');
    }
    if (policy.request.turnIndex === 'agent_session') {
      headers['x-grok-turn-idx'] = String(requiredSnapshot(input.snapshot.turnIndex, 'turn index'));
    }
    if (policy.client.installationIdentity === 'persistent_local') {
      headers['x-grok-agent-id'] = requiredSnapshot(input.snapshot.installationId, 'installation identity');
    }
    headers['x-grok-client-identifier'] = 'grok-shell';
    headers['x-grok-client-version'] = input.runtimeVersion;
    headers['x-grok-model-override'] = input.model;
  } else if (policy.lineage.format === 'opencode') {
    if (policy.lineage.sessionScope !== 'none') {
      headers['x-opencode-session'] = sessionIdentity();
    }
    if (policy.request.logicalId === 'turn') {
      headers['x-opencode-request'] = requiredSnapshot(input.snapshot.logicalId, 'logical request identity');
    }
  } else if (policy.lineage.format === 'claude_code') {
    if (policy.lineage.sessionScope !== 'none') {
      headers['X-Claude-Code-Session-Id'] = sessionIdentity();
    }
  } else if (policy.lineage.format === 'kimi_code' && input.isKimiProvider) {
    if (policy.client.installationIdentity === 'persistent_local') {
      Object.assign(headers, kimiCodeDeviceHeaders(input));
    }
  }
  if (policy.client.originator.mode === 'codex_default') {
    headers['originator'] = 'codex_cli_rs';
  } else if (policy.client.originator.mode === 'custom') {
    headers['originator'] = policy.client.originator.value;
  }
  if (policy.client.userAgent === 'codex') {
    headers['User-Agent'] = codexUserAgent(input);
  } else if (policy.client.userAgent === 'claude_code') {
    headers['User-Agent'] = `claude-cli/${asciiHeader(input.runtimeVersion)} (external, cli)`;
  } else if (policy.client.userAgent === 'grok_build') {
    headers['User-Agent'] = `grok-shell/${input.runtimeVersion} (${input.platform}; ${input.arch})`;
  } else if (policy.client.userAgent === 'opencode') {
    headers['User-Agent'] = `opencode/${asciiHeader(input.runtimeVersion)}`;
  } else if (policy.client.userAgent === 'kimi_code') {
    headers['User-Agent'] = hostUserAgent(input.hostRequestHeaders) ?? `kiki-cli/${asciiHeader(input.runtimeVersion)}`;
  } else if (policy.client.userAgent === 'none') {
    headers[trueNone ? SUPPRESS_REQUEST_IDENTITY_HEADER : SUPPRESS_USER_AGENT_HEADER] = '1';
  }
  if (input.profile !== undefined && !trueNone) applyProfileHeaders(headers, input.profile, policy);
  let responsesClientMetadata: Record<string, string> | undefined;
  if (policy.responsesMetadata === 'codex') {
    const canonical = codexTurnMetadata(input, codexRequestKind);
    const canonicalJson = boundedCodexTurnMetadataJson(canonical);
    responsesClientMetadata = { 'x-codex-turn-metadata': canonicalJson };
    if (policy.client.installationIdentity === 'persistent_local') {
      responsesClientMetadata['x-codex-installation-id'] = requiredSnapshot(
        input.snapshot.installationId,
        'installation identity',
      );
    }
    if (policy.lineage.sessionScope !== 'none') {
      responsesClientMetadata['session_id'] = sessionIdentity();
    }
    if (policy.lineage.threadIdentity === 'agent') {
      responsesClientMetadata['thread_id'] = requiredSnapshot(input.snapshot.threadId, 'thread identity');
      responsesClientMetadata['x-codex-window-id'] = requiredSnapshot(
        input.snapshot.windowId,
        'window identity',
      );
    }
    if (policy.request.logicalId === 'turn') {
      responsesClientMetadata['turn_id'] = requiredSnapshot(
        input.snapshot.logicalId,
        'logical request identity',
      );
    }
    headers['x-codex-turn-metadata'] = canonicalJson;
    if (headers['x-codex-parent-thread-id'] !== undefined) {
      responsesClientMetadata['x-codex-parent-thread-id'] = headers['x-codex-parent-thread-id'];
    }
    if (policy.lineage.subagentMarker === 'enabled' && codexSubagentHeader !== undefined) {
      responsesClientMetadata['x-openai-subagent'] = codexSubagentHeader;
    }
    if (policy.lineage.turnAncestry === 'spawn_context' && input.snapshot.parentTurnId !== undefined) {
      responsesClientMetadata['parent_turn_id'] = input.snapshot.parentTurnId;
    }
    if (policy.lineage.turnAncestry === 'spawn_context' && input.snapshot.rootTurnId !== undefined) {
      responsesClientMetadata['root_turn_id'] = input.snapshot.rootTurnId;
    }
  }
  const params = input.profile === undefined || trueNone || Object.keys(input.profile.params).length === 0
    ? undefined
    : { ...input.profile.params };
  return {
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    cacheKey,
    params,
    wire: {
      suppressUserAgent: policy.client.userAgent === 'none',
      suppressIdentity: trueNone,
      suppressMessagesMetadataUserId: true,
      responsesClientMetadata,
      getTurnState:
        responsesClientMetadata === undefined
          ? undefined
          : (authScope?: string) =>
              input.snapshot.getTurnState !== undefined
                ? input.snapshot.getTurnState(authScope)
                : input.snapshot.turnState,
      onResponseHeaders:
        responsesClientMetadata === undefined
          ? undefined
          : (responseHeaders, authScope) => {
              const state = responseHeaders.get('x-codex-turn-state');
              if (state !== null && state.length > 0) input.snapshot.setTurnState(state, authScope);
            },
    },
  };
}

export function preflightRequestIdentityProjection(
  policy: ResolvedRequestIdentityPolicy,
  inputProtocol: Protocol,
): void {
  const protocol = protocolFamily(inputProtocol);
  if (policy.responsesMetadata === 'codex' && protocol !== 'responses') {
    throw unsupported('Codex-compatible request identity only supports OpenAI Responses');
  }
  if (policy.lineage.format === 'codex' && protocol !== 'responses') {
    throw unsupported('Codex-compatible request identity only supports OpenAI Responses');
  }
  if (policy.lineage.format === 'claude_code' && protocol !== 'messages') {
    throw unsupported('Claude Code-compatible request identity only supports Anthropic Messages');
  }
  if (policy.lineage.format === 'grok_build' && protocol === 'other') {
    throw unsupported('Grok Build-compatible request identity requires Chat Completions, Responses or Messages');
  }
  if (policy.client.userAgent === 'none' && protocol === 'other') {
    throw unsupported('true none requires an adapter with a final fetch suppression seam');
  }
}

function applyProfileHeaders(
  headers: Record<string, string>,
  profile: RenderedRequestIdentityProfile,
  policy: ResolvedRequestIdentityPolicy,
): void {
  const set = (name: string, value: string): void => {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === name.toLowerCase()) Reflect.deleteProperty(headers, key);
    }
    if (value.length > 0) headers[name] = value;
  };
  if (profile.userAgent !== undefined && policy.client.userAgent !== 'none') {
    set('User-Agent', profile.userAgent);
  }
  for (const header of profile.headers) set(header.name, header.value);
}

function claudeCodeMetadataUserId(
  input: Parameters<typeof projectRequestIdentity>[0],
  sessionId: string,
): string {
  const installation = input.policy.client.installationIdentity === 'persistent_local'
    ? requiredSnapshot(input.snapshot.installationId, 'installation identity')
    : input.rawSessionId;
  return JSON.stringify({
    device_id: createHash('sha256').update(installation).digest('hex'),
    account_uuid: '',
    session_id: sessionId,
  });
}

function codexSubagentHeaderValue(
  subagentKind: string | undefined,
  requestKind: CodexRequestKind,
): string | undefined {
  if (subagentKind !== undefined) {
    if (subagentKind === 'thread_spawn' || subagentKind === 'agent') return 'collab_spawn';
    return subagentKind;
  }
  if (requestKind === 'memory') return 'memory_consolidation';
  return undefined;
}

function defaultCodexThreadSource(
  input: Parameters<typeof projectRequestIdentity>[0],
  requestKind: CodexRequestKind,
): string {
  if (requestKind === 'memory') return 'memory_consolidation';
  if (input.isBranch === true) return 'tui_side_chat';
  if (input.subagentKind !== undefined) return 'subagent';
  return 'user';
}

function codexTurnMetadata(
  input: Parameters<typeof projectRequestIdentity>[0],
  requestKind: CodexRequestKind,
): Record<string, string | number | boolean> {
  const policy = input.policy;
  const hasThreadIdentity = requestKind !== 'memory';
  const metadata: Record<string, string | number | boolean> = { request_kind: requestKind };
  if (hasThreadIdentity) {
    if (policy.client.installationIdentity === 'persistent_local') {
      metadata['installation_id'] = requiredSnapshot(
        input.snapshot.installationId,
        'installation identity',
      );
    }
    if (policy.lineage.sessionScope !== 'none') metadata['session_id'] = requestSessionIdentity(input);
    if (policy.lineage.threadIdentity === 'agent') {
      metadata['thread_id'] = requiredSnapshot(input.snapshot.threadId, 'thread identity');
      metadata['window_id'] = requiredSnapshot(input.snapshot.windowId, 'window identity');
      const windowNumber = input.snapshot.windowNumber ?? input.compactionWindow;
      if (windowNumber !== undefined) metadata['window_number'] = windowNumber;
      if (input.snapshot.contextWindowId !== undefined) {
        metadata['context_window_id'] = input.snapshot.contextWindowId;
      }
    }
  }
  if (policy.request.logicalId === 'turn') {
    metadata['turn_id'] = requiredSnapshot(input.snapshot.logicalId, 'logical request identity');
  }
  if (policy.lineage.parentThread === 'immediate_agent' && input.parentAgentId !== undefined) {
    metadata['parent_thread_id'] = input.snapshot.parentThreadId ?? input.parentAgentId;
  }
  if (policy.lineage.turnAncestry === 'spawn_context' && input.snapshot.parentTurnId !== undefined) {
    metadata['parent_turn_id'] = input.snapshot.parentTurnId;
  }
  if (policy.lineage.turnAncestry === 'spawn_context' && input.snapshot.rootTurnId !== undefined) {
    metadata['root_turn_id'] = input.snapshot.rootTurnId;
  }
  if (policy.lineage.subagentMarker === 'enabled' && input.subagentKind !== undefined) {
    metadata['subagent_kind'] = input.subagentKind;
  }
  const threadSource = input.threadSource ?? defaultCodexThreadSource(input, requestKind);
  metadata['thread_source'] = threadSource;
  metadata['turn_trigger'] =
    input.turnTrigger ??
    input.snapshot.turnTrigger ??
    (requestKind === 'memory'
      ? 'memory_consolidation'
      : threadSource === 'system'
        ? 'system'
        : 'user');
  if (
    input.snapshot.turnStartedAtUnixMs !== undefined &&
    Number.isFinite(input.snapshot.turnStartedAtUnixMs)
  ) {
    metadata['turn_started_at_unix_ms'] = Math.trunc(input.snapshot.turnStartedAtUnixMs);
  }
  return metadata;
}

function toAsciiJsonString(value: unknown): string {
  return JSON.stringify(value).replaceAll(/[^\u0020-\u007E]/gu, (ch) => {
    let escaped = '';
    for (let index = 0; index < ch.length; index += 1) {
      // oxlint-disable-next-line unicorn/prefer-code-point
      escaped += `\\u${ch.charCodeAt(index).toString(16).padStart(4, '0')}`;
    }
    return escaped;
  });
}

function truncateCodePoints(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return Array.from(value).slice(0, maxChars).join('');
}

function boundedCodexTurnMetadataJson(
  metadata: Readonly<Record<string, string | number | boolean>>,
): string {
  const full = toAsciiJsonString(metadata);
  if (full.length <= MAX_CODEX_TURN_METADATA_BYTES) return full;
  const trimmed: Record<string, string | number | boolean> = { ...metadata };
  for (const key of ['turn_trigger', 'thread_source', 'subagent_kind']) {
    const value = trimmed[key];
    if (typeof value === 'string' && value.length > MAX_CODEX_METADATA_STRING_CHARS) {
      trimmed[key] = truncateCodePoints(value, MAX_CODEX_METADATA_STRING_CHARS);
    }
  }
  let candidate = toAsciiJsonString(trimmed);
  if (candidate.length <= MAX_CODEX_TURN_METADATA_BYTES) return candidate;
  for (const key of [
    'turn_trigger',
    'subagent_kind',
    'parent_turn_id',
    'root_turn_id',
    'parent_thread_id',
    'context_window_id',
    'turn_started_at_unix_ms',
    'window_number',
  ]) {
    if (!Object.hasOwn(trimmed, key)) continue;
    Reflect.deleteProperty(trimmed, key);
    candidate = toAsciiJsonString(trimmed);
    if (candidate.length <= MAX_CODEX_TURN_METADATA_BYTES) return candidate;
  }
  for (const key of Object.keys(trimmed)) {
    const value = trimmed[key];
    if (typeof value === 'string' && value.length > MAX_CODEX_METADATA_STRING_CHARS) {
      trimmed[key] = truncateCodePoints(value, MAX_CODEX_METADATA_STRING_CHARS);
      candidate = toAsciiJsonString(trimmed);
      if (candidate.length <= MAX_CODEX_TURN_METADATA_BYTES) return candidate;
    }
  }
  return candidate;
}

function isTrueNone(policy: ResolvedRequestIdentityPolicy): boolean {
  return (
    policy.lineage.format === 'none' &&
    policy.lineage.sessionScope === 'none' &&
    policy.lineage.threadIdentity === 'none' &&
    policy.lineage.parentThread === 'none' &&
    policy.lineage.subagentMarker === 'none' &&
    policy.lineage.turnAncestry === 'none' &&
    policy.client.installationIdentity === 'none' &&
    policy.client.originator.mode === 'none' &&
    policy.client.userAgent === 'none' &&
    policy.request.logicalId === 'none' &&
    policy.request.turnIndex === 'none' &&
    policy.cache.source === 'none' &&
    policy.cache.responses === 'none' &&
    policy.cache.messages === 'none' &&
    policy.responsesMetadata === 'none'
  );
}

export function resolveRequestIdentitySessionScope(input: {
  readonly policy: ResolvedRequestIdentityPolicy;
  readonly protocol: Protocol;
  readonly model: string;
  readonly pricingModel?: string;
  readonly isBranch?: boolean;
}): ResolvedRequestIdentityPolicy['lineage']['sessionScope'] {
  const { sessionScope, branchSessionScope } = input.policy.lineage;
  if (!input.isBranch || sessionScope === 'none') return sessionScope;
  if (branchSessionScope !== 'follow_session_scope') return branchSessionScope;
  return input.protocol === 'google-genai' || isGeminiModel(input.model) ||
    (input.pricingModel !== undefined && isGeminiModel(input.pricingModel))
    ? 'agent_session' : sessionScope;
}

function responsesCacheKey(
  input: Parameters<typeof projectRequestIdentity>[0],
  sessionIdentity: () => string,
): string {
  if (
    input.policy.lineage.format === 'codex' &&
    input.policy.lineage.threadIdentity === 'agent' &&
    resolveRequestIdentitySessionScope(input) === 'shared_session'
  ) {
    return requiredSnapshot(input.snapshot.threadId, 'thread identity');
  }
  return sessionIdentity();
}

function requestSessionIdentity(input: Parameters<typeof projectRequestIdentity>[0]): string {
  const compactionWindow = input.compactionWindow ?? 0;
  if (resolveRequestIdentitySessionScope(input) === 'agent_session') {
    const base = requiredSnapshot(input.snapshot.agentSessionId, 'agent-session identity');
    const rotated = compactionWindow > 0 ? deriveWindowUuid(base, compactionWindow) : base;
    return input.policy.lineage.format === 'kimi_code' ? `session_${rotated}` : rotated;
  }
  return input.policy.lineage.format === 'kimi_code'
    ? input.rawSessionId
    : requiredSnapshot(input.snapshot.sharedSessionId, 'shared-session identity');
}

function deriveWindowUuid(baseId: string, compactionWindow: number): string {
  const bytes = createHash('sha256').update([baseId, 'window', String(compactionWindow)].join('\u0000')).digest().subarray(0, 16);
  const baseTimestamp = Number.parseInt(baseId.replaceAll('-', '').slice(0, 12), 16);
  let time = BigInt((Number.isFinite(baseTimestamp) ? baseTimestamp : 0) + Math.max(0, compactionWindow));
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = Number(time & 0xffn);
    time >>= 8n;
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, '$1-$2-$3-$4-$5');
}

function kimiCodeDeviceHeaders(
  input: Parameters<typeof projectRequestIdentity>[0],
): Record<string, string> {
  return {
    'X-Msh-Platform': 'kimi_code_cli',
    'X-Msh-Version': asciiHeader(input.runtimeVersion),
    'X-Msh-Device-Name': donorHeader(input, 'x-msh-device-name') ?? asciiHeader(hostname()),
    'X-Msh-Device-Model': donorHeader(input, 'x-msh-device-model') ?? asciiHeader(deviceModel()),
    'X-Msh-Os-Version': donorHeader(input, 'x-msh-os-version') ?? asciiHeader(release()),
    'X-Msh-Device-Id':
      donorHeader(input, 'x-msh-device-id') ??
      requiredSnapshot(input.snapshot.installationId, 'installation identity'),
  };
}

function donorHeader(
  input: Parameters<typeof projectRequestIdentity>[0],
  expectedName: string,
): string | undefined {
  for (const [name, value] of Object.entries(input.hostRequestHeaders ?? {})) {
    if (name.toLowerCase() !== expectedName) continue;
    const cleaned = asciiHeader(value);
    return cleaned === 'unknown' ? undefined : cleaned;
  }
  return undefined;
}

function hostUserAgent(headers: Readonly<Record<string, string>> | undefined): string | undefined {
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (name.toLowerCase() !== 'user-agent') continue;
    const cleaned = asciiHeader(value);
    return cleaned === 'unknown' ? undefined : cleaned;
  }
  return undefined;
}

function codexUserAgent(
  input: Parameters<typeof projectRequestIdentity>[0],
): string {
  const originator = input.policy.client.originator;
  const originatorValue = originator.mode === 'custom' ? originator.value : 'codex_cli_rs';
  return `${originatorValue}/${input.runtimeVersion} (${codexOsType(input.platform)} ${asciiHeader(release())}; ${codexArch(input.arch)}) ${codexTerminalToken()}`;
}

function codexOsType(platform: NodeJS.Platform): string {
  if (platform === 'win32') return 'Windows';
  if (platform === 'darwin') return 'Mac OS';
  if (platform === 'linux') return 'Linux';
  return platform;
}

function codexArch(arch: string): string {
  if (arch === 'x64') return 'x86_64';
  if (arch === 'arm64') return 'aarch64';
  if (arch === 'ia32') return 'x86';
  return arch;
}

function deviceModel(): string {
  const type = osType();
  const version = release();
  const arch = hostArch();
  if (type === 'Windows_NT') return `Windows ${version} ${arch}`;
  return `${type} ${version} ${arch}`;
}

function asciiHeader(value: string): string {
  const cleaned = value.replaceAll(/[^\u0020-\u007E]/gu, '').trim();
  return cleaned.length > 0 ? cleaned : 'unknown';
}

function requiredSnapshot<T>(value: T | undefined, dimension: string): T {
  if (value === undefined) {
    throw new Error(`request identity ${dimension} was not allocated`);
  }
  return value;
}

function protocolFamily(protocol: Protocol): 'responses' | 'messages' | 'chat' | 'other' {
  if (protocol === 'openai_responses') return 'responses';
  if (protocol === 'anthropic') return 'messages';
  if (protocol === 'openai') return 'chat';
  return 'other';
}

function unsupported(message: string): Error {
  return new Error2(RequestIdentityErrors.codes.REQUEST_IDENTITY_UNSUPPORTED, message);
}
