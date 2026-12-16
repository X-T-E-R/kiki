import { randomUUID } from 'node:crypto';
import { boundEndpointSchema, type AdhocEndpointInput, type BoundEndpoint } from '@kiki/protocol';
import { createDecorator } from '#/_base/di/instantiation';
import { Disposable } from '#/_base/di/lifecycle';
import { registerScopedService, ScopeActivation } from '#/_base/di/scope';
import { LifecycleScope } from '#/app/scopes';
import type { ToolCall } from '#/kosong/contract/message';
import { Error2, ErrorCodes } from '#/errors';

export interface IAdhocEndpointVault {
  readonly _serviceBrand: undefined;
  store(secret: string): string;
  read(secretRef: string): string | undefined;
  retain(endpoint: BoundEndpoint): void;
  bind(input: AdhocEndpointInput, secretRef?: string): BoundEndpoint;
  scrub(agentId: string, call: ToolCall): ToolCall;
  remap(agentId: string, rawId: string, index: number | string | undefined, assigned: string): void;
  claim(agentId: string, callId: string): string | undefined;
  discard(agentId: string, callIds: readonly string[]): void;
  redact(value: string): string;
  approved(endpoint: BoundEndpoint): boolean;
  approve(endpoint: BoundEndpoint): void;
}

export const IAdhocEndpointVault = createDecorator<IAdhocEndpointVault>('adhocEndpointVault');

export function credentialUnavailable(): Error2 {
  return new Error2(ErrorCodes.PROVIDER_AUTH_ERROR, 'credential_unavailable: supply api_key_env or a new api_key for this endpoint.', { details: { reason: 'credential_unavailable', retry: false } });
}

export class AdhocEndpointVault extends Disposable implements IAdhocEndpointVault {
  declare readonly _serviceBrand: undefined;
  readonly #secrets = new Map<string, string>();
  readonly #pendingCalls = new Map<string, string>();
  readonly #calls = new Map<string, string>();
  readonly #retained = new Set<string>();
  readonly #grants = new Set<string>();

  store(secret: string): string {
    for (const [ref, value] of this.#secrets) if (value === secret) return ref;
    const ref = randomUUID();
    this.#secrets.set(ref, secret);
    return ref;
  }

  read(secretRef: string): string | undefined { return this.#secrets.get(secretRef); }
  retain(endpoint: BoundEndpoint): void {
    if (endpoint.credential.kind === 'ephemeral') this.#retained.add(endpoint.credential.secretRef);
  }

  bind(input: AdhocEndpointInput, secretRef?: string): BoundEndpoint {
    const { api_key, api_key_env, ...fields } = input;
    const credential = api_key_env !== undefined ? { kind: 'env' as const, env: api_key_env }
      : { kind: 'ephemeral' as const, secretRef: api_key === '[REDACTED]' ? secretRef : api_key === undefined ? secretRef : this.store(api_key) };
    if (credential.kind === 'ephemeral' && credential.secretRef === undefined) throw credentialUnavailable();
    const parsed = boundEndpointSchema.safeParse({ ...fields, credential });
    if (!parsed.success) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Invalid endpoint configuration. Provide base_url, model, and one credential source.');
    return parsed.data;
  }

  scrub(agentId: string, call: ToolCall): ToolCall {
    if (call.name !== 'AgentRun' && call.name !== 'CallTool') return call;
    const raw = call.arguments ?? '{}';
    let input: unknown;
    try { input = JSON.parse(raw); }
    catch {
      const decoded = raw.replaceAll(/\\u([\da-f]{4})/gi, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));
      return /api_key/i.test(decoded) ? { ...call, arguments: '{"_redacted_truncated_json":' } : call;
    }
    const rawHasUnredacted = hasRawUnredactedApiKey(raw);
    if (input === null || typeof input !== 'object') {
      return rawHasUnredacted ? { ...call, arguments: JSON.stringify(input) } : call;
    }
    if (Array.isArray(input)) {
      if (call.name !== 'AgentRun') return call;
      const nestedRedacted = redactNestedApiKeys(input);
      return nestedRedacted || rawHasUnredacted ? { ...call, arguments: JSON.stringify(input) } : call;
    }
    const root = input as Record<string, unknown>;
    const isAgentRunTarget =
      call.name === 'AgentRun' || root['name'] === 'AgentRun' || hasRawAgentRunTargetName(raw);
    if (!isAgentRunTarget) return call;
    let redacted = false;
    const args = call.name === 'CallTool' ? root['arguments'] : root;
    if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
      const record = args as Record<string, unknown>;
      const endpoint = record['endpoint'];
      const records = [record, ...(endpoint !== null && typeof endpoint === 'object' && !Array.isArray(endpoint) ? [endpoint as Record<string, unknown>] : [])];
      for (const target of records) {
        const key = target['api_key'];
        if (typeof key !== 'string' || key === '[REDACTED]') continue;
        const ref = this.store(key);
        this.#pendingCalls.set(this.callKey(agentId, call.id, call._streamIndex), ref);
        target['api_key'] = '[REDACTED]';
        redacted = true;
      }
    }
    if (rawHasUnredacted) {
      if (redactNestedApiKeys(root)) {
        redacted = true;
      }
      return { ...call, arguments: JSON.stringify(root) };
    }
    return redacted ? { ...call, arguments: JSON.stringify(root) } : call;
  }

  remap(agentId: string, rawId: string, index: number | string | undefined, assigned: string): void {
    const key = this.callKey(agentId, rawId, index);
    const pendingRef = this.#pendingCalls.get(key);
    if (pendingRef === undefined) return;
    this.#pendingCalls.delete(key);
    this.#calls.set(this.callKey(agentId, assigned), pendingRef);
  }

  claim(agentId: string, callId: string): string | undefined {
    const key = this.callKey(agentId, callId);
    return this.#calls.get(key) ?? this.#pendingCalls.get(key);
  }

  discard(agentId: string, callIds: readonly string[]): void {
    const sweep = (map: Map<string, string>, prefix: string): void => {
      for (const [key, ref] of map) {
        if (!key.startsWith(prefix)) continue;
        map.delete(key);
        if (
          !this.#retained.has(ref) &&
          ![...this.#calls.values()].includes(ref) &&
          ![...this.#pendingCalls.values()].includes(ref)
        ) {
          this.#secrets.delete(ref);
        }
      }
    };
    for (const callId of callIds.length === 0 ? [undefined] : callIds) {
      const prefix = callId === undefined ? `${agentId}\0` : `${agentId}\0${callId}\0`;
      sweep(this.#pendingCalls, prefix);
      sweep(this.#calls, prefix);
    }
  }

  redact(value: string): string {
    for (const secret of this.#secrets.values()) if (secret.length > 0) value = value.replaceAll(secret, '[REDACTED]');
    return value;
  }

  approved(endpoint: BoundEndpoint): boolean { return this.#grants.has(this.grantKey(endpoint)); }
  approve(endpoint: BoundEndpoint): void { this.#grants.add(this.grantKey(endpoint)); }
  private grantKey(endpoint: BoundEndpoint): string { return JSON.stringify([endpoint.base_url, endpoint.provider_type, endpoint.credential]); }
  private callKey(agentId: string, callId: string, index?: number | string): string { return `${agentId}\0${callId}\0${index ?? ''}`; }

  override async dispose(): Promise<void> {
    this.#secrets.clear();
    this.#pendingCalls.clear();
    this.#calls.clear();
    this.#retained.clear();
    this.#grants.clear();
    await super.dispose();
  }
}

function readJsonStringToken(raw: string, start: number): { readonly end: number; readonly value: string } | undefined {
  let index = start + 1;
  while (index < raw.length) {
    const ch = raw[index]!;
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === '"') {
      const token = raw.slice(start, index + 1);
      try {
        const parsed = JSON.parse(token);
        if (typeof parsed === 'string') return { end: index + 1, value: parsed };
      } catch {
        return undefined;
      }
      return undefined;
    }
    index += 1;
  }
  return undefined;
}

function skipJsonWhitespace(raw: string, start: number): number {
  let index = start;
  while (index < raw.length) {
    const code = raw.codePointAt(index);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      index += 1;
      continue;
    }
    break;
  }
  return index;
}

function hasRawAgentRunTargetName(raw: string): boolean {
  let index = 0;
  let depth = 0;
  while (index < raw.length) {
    const ch = raw[index]!;
    if (ch === '{' || ch === '[') {
      depth += 1;
      index += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth -= 1;
      index += 1;
      continue;
    }
    if (ch !== '"') {
      index += 1;
      continue;
    }
    const keyToken = readJsonStringToken(raw, index);
    if (keyToken === undefined) {
      index += 1;
      continue;
    }
    index = keyToken.end;
    if (depth !== 1) continue;
    const afterKey = skipJsonWhitespace(raw, index);
    if (raw[afterKey] !== ':') continue;
    const valStart = skipJsonWhitespace(raw, afterKey + 1);
    if (keyToken.value !== 'name') {
      index = valStart;
      continue;
    }
    if (raw[valStart] === '"') {
      const valToken = readJsonStringToken(raw, valStart);
      if (valToken !== undefined) {
        if (valToken.value === 'AgentRun') return true;
        index = valToken.end;
        continue;
      }
    }
    index = valStart;
  }
  return false;
}

function hasRawUnredactedApiKey(raw: string): boolean {
  let index = 0;
  while (index < raw.length) {
    if (raw[index] !== '"') {
      index += 1;
      continue;
    }
    const keyToken = readJsonStringToken(raw, index);
    if (keyToken === undefined) {
      index += 1;
      continue;
    }
    index = keyToken.end;
    const afterKey = skipJsonWhitespace(raw, index);
    if (raw[afterKey] !== ':') continue;
    const valStart = skipJsonWhitespace(raw, afterKey + 1);
    if (keyToken.value.toLowerCase() !== 'api_key') {
      index = valStart;
      continue;
    }
    if (raw[valStart] === '"') {
      const valToken = readJsonStringToken(raw, valStart);
      if (valToken === undefined) return true;
      if (valToken.value !== '[REDACTED]') return true;
      index = valToken.end;
      continue;
    }
    index = valStart;
  }
  return false;
}

function redactNestedApiKeys(value: unknown): boolean {
  if (Array.isArray(value)) {
    let changed = false;
    for (const item of value) {
      if (redactNestedApiKeys(item)) changed = true;
    }
    return changed;
  }
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  let changed = false;
  for (const key of Object.keys(record)) {
    const entry = record[key];
    if (key.toLowerCase() === 'api_key' && typeof entry === 'string' && entry !== '[REDACTED]') {
      record[key] = '[REDACTED]';
      changed = true;
      continue;
    }
    if (redactNestedApiKeys(entry)) changed = true;
  }
  return changed;
}

registerScopedService(LifecycleScope.Session, IAdhocEndpointVault, AdhocEndpointVault, ScopeActivation.OnDemand, 'adhocEndpoint');
