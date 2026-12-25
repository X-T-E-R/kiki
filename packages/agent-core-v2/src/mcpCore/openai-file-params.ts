import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import { isAbortError } from '#/_base/utils/abort';
import {
  CODEX_APPS_BINDING_RESET_CODE,
  formatCodexAppsBindingResetMessage,
} from './client-shared';
import type { McpServerHttpConfig } from './config-schema';
import type { MCPClient, MCPFileUploadContext } from './types';
import { redactUrl, sanitizeDiagnosticError } from './url-redaction';

export const OPENAI_FILE_PARAMS_META_KEY = 'openai/fileParams';
export const OPENAI_FILE_PARAM_DESCRIPTION_HINT =
  'This parameter expects an absolute local file path. If you want to upload a file, provide the absolute path to that file here.';
export const OPENAI_FILE_UPLOAD_DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
export const OPENAI_FILE_UPLOAD_DEFAULT_POLL_INTERVAL_MS = 250;
export const OPENAI_FILE_UPLOAD_DEFAULT_POLL_TIMEOUT_MS = 30_000;
export const OPENAI_FILE_UPLOAD_DEFAULT_PUT_TIMEOUT_MS = 300_000;

const PUT_RETRY_STATUSES = new Set([502, 503, 504]);
const PUT_MAX_ATTEMPTS = 5;
const PUT_BASE_DELAY_MS = 125;
const PUT_JITTER_MIN = 0.9;
const PUT_JITTER_SPAN = 0.2;
const POST_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const POST_MAX_REDIRECTS = 5;
const BINDING_RESET_BODY_SCAN_BYTES = 16 * 1024;
const SAFE_DIAGNOSTIC_IDENTIFIER_RE = /^[A-Za-z0-9_.:-]{1,64}$/u;
const FORBIDDEN_UPLOAD_STORAGE_HEADERS = new Set([
  'authorization',
  'cookie',
  'mcp-session-id',
  'x-mcp-affinity-id',
  'x-ms-client-request-id',
]);

export interface OpenAiFileParamDescriptor {
  readonly name: string;
  readonly isArray: boolean;
  readonly acceptsMimeType: boolean;
  readonly acceptsFileName: boolean;
}

export interface OpenAiFileParamTarget {
  readonly key: string;
  readonly fieldName: string;
  readonly descriptor: OpenAiFileParamDescriptor;
  readonly arrayIndex?: number;
  readonly rawPath: string;
}

export interface OpenAiFileReader {
  stat(path: string): Promise<{ readonly isFile: boolean; readonly size: number }>;
  openStream(path: string, size: number): Readable | Promise<Readable>;
}

export type OpenAiFileUploadStage = 'validate' | 'create' | 'upload' | 'finalize';

export class OpenAiFileUploadError extends Error {
  readonly status?: number;
  readonly stage?: OpenAiFileUploadStage;

  constructor(
    message: string,
    options?: {
      readonly cause?: unknown;
      readonly status?: number;
      readonly stage?: OpenAiFileUploadStage;
    },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'OpenAiFileUploadError';
    this.status = options?.status;
    this.stage = options?.stage;
  }
}

const DEFAULT_LOCAL_FILE_READER: OpenAiFileReader = {
  async stat(path: string) {
    const info = await stat(path);
    return { isFile: info.isFile(), size: info.size };
  },
  openStream(path: string) {
    return createReadStream(path);
  },
};

export function resolveMcpFilesUrl(
  config: Pick<McpServerHttpConfig, 'url' | 'filesUrl'>,
): string | undefined {
  if (config.filesUrl !== undefined && config.filesUrl.trim().length > 0) {
    return config.filesUrl.trim();
  }
  let parsed: URL;
  try {
    parsed = new URL(config.url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return undefined;
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/u, '');
  if (!normalizedPath.endsWith('/ps/mcp')) {
    return undefined;
  }
  const derived = new URL(parsed.toString());
  derived.pathname = `${normalizedPath.slice(0, -'/ps/mcp'.length)}/files`;
  derived.search = '';
  derived.hash = '';
  return derived.toString();
}

export function extractOpenAiFileParamNames(
  meta: Record<string, unknown> | undefined,
): readonly string[] {
  if (meta === undefined) return [];
  const raw = meta[OPENAI_FILE_PARAMS_META_KEY];
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    names.push(trimmed);
  }
  return names;
}

export function parseOpenAiFileParams(
  inputSchema: unknown,
  meta: Record<string, unknown> | undefined,
): ReadonlyMap<string, OpenAiFileParamDescriptor> {
  const names = extractOpenAiFileParamNames(meta);
  const descriptors = new Map<string, OpenAiFileParamDescriptor>();
  if (names.length === 0) return descriptors;
  const root = isRecord(inputSchema) ? inputSchema : {};
  const properties = isRecord(root['properties']) ? root['properties'] : undefined;
  for (const name of names) {
    const propSchema =
      properties !== undefined && isRecord(properties[name]) ? properties[name] : undefined;
    if (propSchema === undefined) {
      descriptors.set(name, {
        name,
        isArray: false,
        acceptsMimeType: true,
        acceptsFileName: true,
      });
      continue;
    }
    const isArray = isArraySchema(root, propSchema, new Set());
    const caps = inspectFileObjectCapabilities(root, propSchema, new Set());
    descriptors.set(name, {
      name,
      isArray,
      acceptsMimeType: caps.acceptsMimeType,
      acceptsFileName: caps.acceptsFileName,
    });
  }
  return descriptors;
}

export function collectOpenAiFileParamTargets(
  args: Record<string, unknown>,
  descriptors: ReadonlyMap<string, OpenAiFileParamDescriptor>,
): readonly OpenAiFileParamTarget[] {
  const targets: OpenAiFileParamTarget[] = [];
  for (const [fieldName, descriptor] of descriptors) {
    if (!Object.hasOwn(args, fieldName)) continue;
    const value = args[fieldName];
    if (typeof value === 'string') {
      targets.push({
        key: `${fieldName}:`,
        fieldName,
        descriptor,
        rawPath: value,
      });
    } else if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        const item = value[index];
        if (typeof item === 'string') {
          targets.push({
            key: `${fieldName}:${String(index)}`,
            fieldName,
            descriptor,
            arrayIndex: index,
            rawPath: item,
          });
        }
      }
    }
  }
  return targets;
}

export function rewriteToolSchemaForOpenAiFileParams(
  inputSchema: Record<string, unknown>,
  meta: Record<string, unknown> | undefined,
): {
  readonly parameters: Record<string, unknown>;
  readonly descriptors: ReadonlyMap<string, OpenAiFileParamDescriptor>;
} {
  const descriptors = parseOpenAiFileParams(inputSchema, meta);
  if (descriptors.size === 0) {
    return { parameters: inputSchema, descriptors };
  }
  const properties = isRecord(inputSchema['properties']) ? inputSchema['properties'] : undefined;
  if (properties === undefined) {
    return { parameters: inputSchema, descriptors };
  }
  let changed = false;
  const nextProperties: Record<string, unknown> = { ...properties };
  for (const [name, descriptor] of descriptors) {
    const existing = properties[name];
    if (!isRecord(existing)) continue;
    changed = true;
    const description = appendFileParamHint(extractSchemaDescription(inputSchema, existing, new Set()));
    nextProperties[name] = descriptor.isArray
      ? { type: 'array', items: { type: 'string' }, description }
      : { type: 'string', description };
  }
  if (!changed) {
    return { parameters: inputSchema, descriptors };
  }
  return {
    parameters: { ...inputSchema, properties: nextProperties },
    descriptors,
  };
}

export interface RewriteOpenAiFileParamArgsOptions {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly descriptors: ReadonlyMap<string, OpenAiFileParamDescriptor>;
  readonly client: Pick<MCPClient, 'getFileUploadContext'>;
  readonly affinityId?: string;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  readonly maxBytes?: number;
  readonly pollIntervalMs?: number;
  readonly pollTimeoutMs?: number;
  readonly putTimeoutMs?: number;
  readonly fileReader?: OpenAiFileReader;
  readonly resolvedPaths?: ReadonlyMap<string, string>;
}

export async function rewriteOpenAiFileParamArguments(
  options: RewriteOpenAiFileParamArgsOptions,
): Promise<Record<string, unknown>> {
  const { args, descriptors, signal } = options;
  if (descriptors.size === 0) return args;
  signal?.throwIfAborted();

  const targets = collectOpenAiFileParamTargets(args, descriptors);
  if (targets.length === 0) {
    return args;
  }

  const uploadContext = await options.client.getFileUploadContext?.(
    options.affinityId !== undefined ? { affinityId: options.affinityId } : undefined,
  );
  if (uploadContext === undefined) {
    return args;
  }

  interface PendingUpload {
    readonly fieldName: string;
    readonly descriptor: OpenAiFileParamDescriptor;
    readonly arrayIndex?: number;
    readonly resolvedPath: string;
    readonly fileName: string;
    readonly fileSize: number;
  }

  const fileReader = options.fileReader ?? DEFAULT_LOCAL_FILE_READER;
  const maxBytes = resolveMaxUploadBytes(options.maxBytes);
  const pending: PendingUpload[] = [];

  for (const target of targets) {
    signal?.throwIfAborted();
    const preResolved = options.resolvedPaths?.get(target.key);
    let resolvedPath: string;
    if (preResolved !== undefined) {
      resolvedPath = preResolved;
    } else {
      const trimmed = target.rawPath.trim();
      if (trimmed.length === 0) {
        throw new OpenAiFileUploadError(
          `Parameter "${target.fieldName}" for tool "${options.toolName}" must be a non-empty local file path`,
          { stage: 'validate' },
        );
      }
      resolvedPath = isAbsolute(trimmed)
        ? trimmed
        : resolve(options.cwd ?? process.cwd(), trimmed);
    }

    let fileStat: { readonly isFile: boolean; readonly size: number };
    try {
      fileStat = await fileReader.stat(resolvedPath);
    } catch (error) {
      throw new OpenAiFileUploadError(
        `Local file for parameter "${target.fieldName}" could not be accessed (${resolvedPath}): ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error, stage: 'validate' },
      );
    }
    if (!fileStat.isFile) {
      throw new OpenAiFileUploadError(
        `Path for parameter "${target.fieldName}" is not a regular file: ${resolvedPath}`,
        { stage: 'validate' },
      );
    }
    const fileName = basename(resolvedPath);
    if (fileStat.size > maxBytes) {
      throw new OpenAiFileUploadError(
        `File "${fileName}" (${String(fileStat.size)} bytes) for parameter "${target.fieldName}" exceeds upload limit (${formatByteLimit(maxBytes)})`,
        { stage: 'validate' },
      );
    }
    pending.push({
      fieldName: target.fieldName,
      descriptor: target.descriptor,
      arrayIndex: target.arrayIndex,
      resolvedPath,
      fileName,
      fileSize: fileStat.size,
    });
  }

  const rewritten: Record<string, unknown> = { ...args };
  const arrayClones = new Map<string, unknown[]>();
  const pollIntervalMs = resolvePositiveMs(
    options.pollIntervalMs,
    OPENAI_FILE_UPLOAD_DEFAULT_POLL_INTERVAL_MS,
  );
  const pollTimeoutMs = resolvePositiveMs(
    options.pollTimeoutMs,
    OPENAI_FILE_UPLOAD_DEFAULT_POLL_TIMEOUT_MS,
  );
  const putTimeoutMs = resolveOptionalTimeoutMs(
    options.putTimeoutMs,
    OPENAI_FILE_UPLOAD_DEFAULT_PUT_TIMEOUT_MS,
  );

  for (const item of pending) {
    signal?.throwIfAborted();
    const uploaded = await uploadLocalFileToOpenAiFiles({
      resolvedPath: item.resolvedPath,
      fileName: item.fileName,
      fileSize: item.fileSize,
      context: uploadContext,
      fileReader,
      signal,
      pollIntervalMs,
      pollTimeoutMs,
      putTimeoutMs,
    });
    const replacement = buildUploadedFileArgument(uploaded, item.descriptor);
    if (item.arrayIndex !== undefined) {
      let cloned = arrayClones.get(item.fieldName);
      if (cloned === undefined) {
        const original = args[item.fieldName];
        cloned = Array.isArray(original) ? [...original] : [];
        arrayClones.set(item.fieldName, cloned);
        rewritten[item.fieldName] = cloned;
      }
      cloned[item.arrayIndex] = replacement;
    } else {
      rewritten[item.fieldName] = replacement;
    }
  }

  return rewritten;
}

interface UploadedOpenAiFile {
  readonly fileId: string;
  readonly downloadUrl: string;
  readonly fileName: string;
  readonly mimeType?: string;
}

interface UploadLocalFileInput {
  readonly resolvedPath: string;
  readonly fileName: string;
  readonly fileSize: number;
  readonly context: MCPFileUploadContext;
  readonly fileReader: OpenAiFileReader;
  readonly signal?: AbortSignal;
  readonly pollIntervalMs: number;
  readonly pollTimeoutMs: number;
  readonly putTimeoutMs?: number;
}

async function uploadLocalFileToOpenAiFiles(
  input: UploadLocalFileInput,
): Promise<UploadedOpenAiFile> {
  const { resolvedPath, fileName, fileSize, context, fileReader, signal } = input;
  signal?.throwIfAborted();

  let filesEndpoint: URL;
  try {
    filesEndpoint = new URL(context.filesUrl);
  } catch (error) {
    throw new OpenAiFileUploadError(
      'Invalid MCP filesUrl configured for file upload',
      { cause: error, stage: 'create' },
    );
  }
  if (filesEndpoint.protocol !== 'https:' && filesEndpoint.protocol !== 'http:') {
    throw new OpenAiFileUploadError(
      `Unsupported MCP filesUrl scheme "${filesEndpoint.protocol}" — only http(s) URLs are allowed`,
      { stage: 'create' },
    );
  }

  const fetchImpl = context.fetch ?? fetch;
  const gatewayHeaders = buildGatewayJsonHeaders(context.headers, context.sessionId);
  const createRequest = {
    file_name: fileName,
    file_size: fileSize,
    use_case: 'codex',
  };

  const { response: createResponse, finalUrl: createFinalUrl } = await fetchPostWithinOrigin(
    fetchImpl,
    filesEndpoint,
    {
      method: 'POST',
      headers: gatewayHeaders,
      body: JSON.stringify(createRequest),
      credentials: 'omit',
      signal,
    },
    signal,
    `initiate upload for "${fileName}"`,
    'create',
  );

  if (!createResponse.ok) {
    if (await responseIndicatesCodexAppsBindingReset(createResponse)) {
      throw new OpenAiFileUploadError(
        formatCodexAppsBindingResetMessage(`File upload for "${fileName}"`),
        { status: createResponse.status, stage: 'create' },
      );
    }
    throw new OpenAiFileUploadError(
      `Failed to initiate file upload for "${fileName}" (HTTP ${String(createResponse.status)} from ${redactUrl(createFinalUrl)})`,
      { status: createResponse.status, stage: 'create' },
    );
  }

  const createPayload = await parseJsonRecord(
    createResponse,
    `file upload initiation response for "${fileName}"`,
    'create',
  );
  const fileId = readNonEmptyString(createPayload['file_id']);
  const rawUploadUrl = readNonEmptyString(createPayload['upload_url']);
  if (fileId === undefined || rawUploadUrl === undefined) {
    throw new OpenAiFileUploadError(
      `File upload initiation for "${fileName}" returned an incomplete response (missing file_id or upload_url)`,
      { stage: 'create' },
    );
  }

  let uploadUrl: URL;
  try {
    uploadUrl = new URL(rawUploadUrl);
  } catch (error) {
    throw new OpenAiFileUploadError(
      `File upload initiation for "${fileName}" returned an invalid upload_url`,
      { cause: error, stage: 'upload' },
    );
  }
  if (uploadUrl.protocol !== 'https:' && uploadUrl.protocol !== 'http:') {
    throw new OpenAiFileUploadError(
      `Unsupported upload_url scheme "${uploadUrl.protocol}" — only http(s) URLs are allowed`,
      { stage: 'upload' },
    );
  }

  const uploadHeaders = buildStorageUploadHeaders(fileSize, createPayload['upload_headers']);
  const pdfC2paReservation = createPayload['pdf_c2pa_reservation'] === true;

  await putFileWithRetries({
    fetchImpl,
    uploadUrl,
    rawUploadUrl,
    resolvedPath,
    fileName,
    fileSize,
    headers: uploadHeaders,
    fileReader,
    signal,
    putTimeoutMs: input.putTimeoutMs,
  });

  const finalizeUrl = new URL(filesEndpoint.toString());
  const basePath = finalizeUrl.pathname.replace(/\/+$/u, '');
  finalizeUrl.pathname = `${basePath}/${encodeURIComponent(fileId)}/uploaded`;
  finalizeUrl.hash = '';

  const finalizeBody = JSON.stringify(
    pdfC2paReservation ? { pdf_c2pa_create_request: createRequest } : {},
  );
  const deadline = Date.now() + input.pollTimeoutMs;

  while (true) {
    signal?.throwIfAborted();
    const { response: finalizeResponse, finalUrl: finalizeFinalUrl } = await fetchPostWithinOrigin(
      fetchImpl,
      finalizeUrl,
      {
        method: 'POST',
        headers: gatewayHeaders,
        body: finalizeBody,
        credentials: 'omit',
        signal,
      },
      signal,
      `finalize upload for "${fileName}"`,
      'finalize',
    );

    if (!finalizeResponse.ok) {
      if (await responseIndicatesCodexAppsBindingReset(finalizeResponse)) {
        throw new OpenAiFileUploadError(
          formatCodexAppsBindingResetMessage(`File upload finalization for "${fileName}"`),
          { status: finalizeResponse.status, stage: 'finalize' },
        );
      }
      throw new OpenAiFileUploadError(
        `Failed to finalize file upload for "${fileName}" (HTTP ${String(finalizeResponse.status)} from ${redactUrl(finalizeFinalUrl)})`,
        { status: finalizeResponse.status, stage: 'finalize' },
      );
    }

    const finalizePayload = await parseJsonRecord(
      finalizeResponse,
      `file upload finalization response for "${fileName}"`,
      'finalize',
    );
    const status = readNonEmptyString(finalizePayload['status']);
    if (status === 'retry') {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new OpenAiFileUploadError(
          `Timed out after ${String(input.pollTimeoutMs)} ms waiting for uploaded file "${fileName}" to finalize`,
          { stage: 'finalize' },
        );
      }
      await abortableDelay(Math.min(input.pollIntervalMs, remainingMs), signal);
      continue;
    }

    if (status === 'success') {
      const downloadUrl = readNonEmptyString(finalizePayload['download_url']);
      if (downloadUrl === undefined) {
        throw new OpenAiFileUploadError(
          `File upload finalization for "${fileName}" succeeded without a download_url`,
          { stage: 'finalize' },
        );
      }
      const uploadedName = readNonEmptyString(finalizePayload['file_name']) ?? fileName;
      const mimeType = readNonEmptyString(finalizePayload['mime_type']);
      return {
        fileId,
        downloadUrl,
        fileName: uploadedName,
        mimeType,
      };
    }

    throw new OpenAiFileUploadError(
      formatFinalizeFailureMessage(fileName, status, finalizePayload, finalizeResponse.status),
      { stage: 'finalize' },
    );
  }
}

interface PutFileInput {
  readonly fetchImpl: typeof fetch;
  readonly uploadUrl: URL;
  readonly rawUploadUrl: string;
  readonly resolvedPath: string;
  readonly fileName: string;
  readonly fileSize: number;
  readonly headers: Record<string, string>;
  readonly fileReader: OpenAiFileReader;
  readonly signal?: AbortSignal;
  readonly putTimeoutMs?: number;
}

type NodeStreamRequestInit = RequestInit & { readonly duplex?: 'half' };

function computePutBackoffDelayMs(attempt: number): number {
  const jitter = PUT_JITTER_MIN + Math.random() * PUT_JITTER_SPAN;
  return Math.max(1, Math.round(PUT_BASE_DELAY_MS * 2 ** (attempt - 1) * jitter));
}

function unwrapOpenAiFileUploadError(error: unknown): OpenAiFileUploadError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined; depth += 1) {
    if (current instanceof OpenAiFileUploadError) {
      return current;
    }
    if (typeof current !== 'object' || current === null || !('cause' in current)) {
      return undefined;
    }
    current = (current as { readonly cause?: unknown }).cause;
  }
  return undefined;
}

async function putFileWithRetries(input: PutFileInput): Promise<void> {
  const {
    fetchImpl,
    uploadUrl,
    rawUploadUrl,
    resolvedPath,
    fileName,
    fileSize,
    headers,
    fileReader,
    signal,
    putTimeoutMs,
  } = input;
  const deadlineAt = putTimeoutMs === undefined ? undefined : Date.now() + putTimeoutMs;

  for (let attempt = 1; attempt <= PUT_MAX_ATTEMPTS; attempt += 1) {
    signal?.throwIfAborted();
    let attemptSignal = signal;
    let deadlineSignal: AbortSignal | undefined;
    if (deadlineAt !== undefined) {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        throw new OpenAiFileUploadError(
          `Timed out after ${String(putTimeoutMs)} ms uploading file "${fileName}"`,
          { stage: 'upload' },
        );
      }
      deadlineSignal = AbortSignal.timeout(remainingMs);
      attemptSignal =
        signal === undefined ? deadlineSignal : AbortSignal.any([signal, deadlineSignal]);
    }

    const attemptHeaders = { ...headers, 'x-ms-client-request-id': randomUUID() };
    const nodeStream = await fileReader.openStream(resolvedPath, fileSize);
    const webStream = Readable.toWeb(nodeStream);
    let response: Response;
    try {
      const init: NodeStreamRequestInit = {
        method: 'PUT',
        headers: attemptHeaders,
        body: webStream as RequestInit['body'],
        duplex: 'half',
        credentials: 'omit',
        redirect: 'manual',
        signal: attemptSignal,
      };
      response = await fetchImpl(uploadUrl.toString(), init);
    } catch (error) {
      nodeStream.destroy();
      const uploadError = unwrapOpenAiFileUploadError(error);
      if (uploadError !== undefined) {
        throw uploadError;
      }
      if (signal?.aborted === true) {
        throw error;
      }
      if (deadlineSignal?.aborted === true) {
        throw new OpenAiFileUploadError(
          `Timed out after ${String(putTimeoutMs)} ms uploading file "${fileName}"`,
          { cause: error, stage: 'upload' },
        );
      }
      if (isAbortError(error)) {
        throw error;
      }
      if (attempt < PUT_MAX_ATTEMPTS) {
        const waitMs = computePutBackoffDelayMs(attempt);
        if (deadlineAt === undefined || waitMs < deadlineAt - Date.now()) {
          await abortableDelay(waitMs, signal);
          continue;
        }
        throw new OpenAiFileUploadError(
          `Timed out after ${String(putTimeoutMs)} ms uploading file "${fileName}"`,
          { cause: error, stage: 'upload' },
        );
      }
      throw new OpenAiFileUploadError(
        `Failed to upload file "${fileName}" to ${redactUrl(uploadUrl)}: ${sanitizeDiagnosticError(
          error,
          [{ raw: rawUploadUrl, parsed: uploadUrl }],
          'Unknown network error',
        )}`,
        { cause: error, stage: 'upload' },
      );
    }

    if (response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return;
    }

    const retryAfterMs = parseRetryDelayMs(response.headers);
    await response.body?.cancel().catch(() => undefined);
    if (PUT_RETRY_STATUSES.has(response.status) && attempt < PUT_MAX_ATTEMPTS) {
      const waitMs = retryAfterMs ?? computePutBackoffDelayMs(attempt);
      if (deadlineAt === undefined || waitMs < deadlineAt - Date.now()) {
        await abortableDelay(waitMs, signal);
        continue;
      }
    }

    throw new OpenAiFileUploadError(
      `Failed to upload file "${fileName}" (HTTP ${String(response.status)} from ${redactUrl(uploadUrl)})`,
      { status: response.status, stage: 'upload' },
    );
  }
}

async function responseIndicatesCodexAppsBindingReset(response: Response): Promise<boolean> {
  if (response.status !== 409) {
    await response.body?.cancel().catch(() => undefined);
    return false;
  }
  const body = response.body;
  if (body === null) {
    try {
      const text = await response.text();
      return text.slice(0, BINDING_RESET_BODY_SCAN_BYTES).includes(CODEX_APPS_BINDING_RESET_CODE);
    } catch {
      return false;
    }
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let collected = '';
  let received = 0;
  try {
    while (received < BINDING_RESET_BODY_SCAN_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      const remaining = BINDING_RESET_BODY_SCAN_BYTES - received;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      received += slice.byteLength;
      collected += decoder.decode(slice, { stream: true });
      if (collected.includes(CODEX_APPS_BINDING_RESET_CODE)) {
        return true;
      }
    }
    collected += decoder.decode();
    return collected.includes(CODEX_APPS_BINDING_RESET_CODE);
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function fetchPostWithinOrigin(
  fetchImpl: typeof fetch,
  initialUrl: URL,
  init: RequestInit,
  signal: AbortSignal | undefined,
  action: string,
  stage: OpenAiFileUploadStage,
): Promise<{ readonly response: Response; readonly finalUrl: URL }> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= POST_MAX_REDIRECTS; hop += 1) {
    signal?.throwIfAborted();
    const urlText = currentUrl.toString();
    let response: Response;
    try {
      response = await fetchImpl(urlText, { ...init, redirect: 'manual' });
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) {
        throw error;
      }
      throw new OpenAiFileUploadError(
        `Failed to ${action} (${redactUrl(currentUrl)}): ${sanitizeDiagnosticError(
          error,
          [{ raw: urlText, parsed: currentUrl }],
          'Unknown network error',
        )}`,
        { cause: error, stage },
      );
    }

    if (!POST_REDIRECT_STATUSES.has(response.status)) {
      return { response, finalUrl: currentUrl };
    }

    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => undefined);
    if (response.status !== 307 && response.status !== 308) {
      throw new OpenAiFileUploadError(
        `Refused HTTP ${String(response.status)} redirect while attempting to ${action} (${redactUrl(currentUrl)})`,
        { status: response.status, stage },
      );
    }
    if (location === null || location.trim().length === 0) {
      throw new OpenAiFileUploadError(
        `HTTP ${String(response.status)} redirect without Location header while attempting to ${action} (${redactUrl(currentUrl)})`,
        { status: response.status, stage },
      );
    }
    if (hop === POST_MAX_REDIRECTS) {
      throw new OpenAiFileUploadError(
        `Too many redirects (>${String(POST_MAX_REDIRECTS)}) while attempting to ${action} (${redactUrl(initialUrl)})`,
        { status: response.status, stage },
      );
    }

    let target: URL;
    try {
      target = new URL(location, currentUrl);
    } catch {
      throw new OpenAiFileUploadError(
        `Invalid redirect target while attempting to ${action} (${redactUrl(currentUrl)})`,
        { status: response.status, stage },
      );
    }

    const addsOrChangesUserinfo =
      (target.username.length > 0 || target.password.length > 0) &&
      (target.username !== currentUrl.username || target.password !== currentUrl.password);
    if (
      addsOrChangesUserinfo ||
      target.origin !== currentUrl.origin ||
      target.protocol !== currentUrl.protocol
    ) {
      throw new OpenAiFileUploadError(
        `Cross-origin redirect to ${redactUrl(target)} not followed while attempting to ${action}`,
        { status: response.status, stage },
      );
    }

    currentUrl = target;
  }

  throw new OpenAiFileUploadError(
    `Too many redirects while attempting to ${action} (${redactUrl(initialUrl)})`,
    { stage },
  );
}

async function parseJsonRecord(
  response: Response,
  label: string,
  stage: OpenAiFileUploadStage,
): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch (error) {
    throw new OpenAiFileUploadError(`Invalid JSON in ${label}`, { cause: error, stage });
  }
  if (!isRecord(parsed)) {
    throw new OpenAiFileUploadError(`Expected JSON object in ${label}`, { stage });
  }
  return parsed;
}

function pickSafeDiagnosticIdentifier(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SAFE_DIAGNOSTIC_IDENTIFIER_RE.test(trimmed) ? trimmed : undefined;
}

function formatFinalizeFailureMessage(
  fileName: string,
  status: string | undefined,
  payload: Record<string, unknown>,
  httpStatus?: number,
): string {
  const safeStatus = pickSafeDiagnosticIdentifier(status) ?? 'unknown';
  const safeCode =
    pickSafeDiagnosticIdentifier(payload['error_code']) ??
    pickSafeDiagnosticIdentifier(payload['code']);
  const meta: string[] = [];
  if (httpStatus !== undefined) meta.push(`http=${String(httpStatus)}`);
  meta.push(`status=${safeStatus}`);
  if (safeCode !== undefined) meta.push(`code=${safeCode}`);
  return `File upload finalization for "${fileName}" failed (${meta.join(', ')})`;
}

function parseRetryDelayMs(headers: Headers): number | undefined {
  const msHeader = headers.get('x-ms-retry-after-ms');
  if (msHeader !== null) {
    const trimmed = msHeader.trim();
    if (/^\d+$/u.test(trimmed)) {
      const ms = Number(trimmed);
      if (Number.isFinite(ms) && ms >= 0) {
        return ms;
      }
    }
  }
  return parseRetryAfterMs(headers.get('retry-after'));
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
    return undefined;
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.max(0, timestamp - Date.now());
}

function buildGatewayJsonHeaders(
  baseHeaders: Readonly<Record<string, string>> | undefined,
  sessionId: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (baseHeaders !== undefined) {
    for (const [key, value] of Object.entries(baseHeaders)) {
      const lower = key.toLowerCase();
      if (lower === 'content-type' || lower === 'accept' || lower === 'mcp-session-id') continue;
      headers[key] = value;
    }
  }
  headers['Content-Type'] = 'application/json';
  headers['Accept'] = 'application/json';
  if (sessionId !== undefined && sessionId.length > 0) {
    headers['Mcp-Session-Id'] = sessionId;
  }
  return headers;
}

function buildStorageUploadHeaders(
  fileSize: number,
  rawUploadHeaders: unknown,
): Record<string, string> {
  const headers: Record<string, string> = {};
  let hasBlobType = false;
  if (isRecord(rawUploadHeaders)) {
    for (const [key, value] of Object.entries(rawUploadHeaders)) {
      if (typeof value !== 'string') continue;
      const lower = key.toLowerCase();
      if (FORBIDDEN_UPLOAD_STORAGE_HEADERS.has(lower) || lower === 'content-length') continue;
      if (lower === 'x-ms-blob-type') {
        hasBlobType = true;
      }
      headers[key] = value;
    }
  }
  if (!hasBlobType) {
    headers['x-ms-blob-type'] = 'BlockBlob';
  }
  headers['Content-Length'] = String(fileSize);
  return headers;
}

function buildUploadedFileArgument(
  uploaded: UploadedOpenAiFile,
  descriptor: OpenAiFileParamDescriptor,
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    download_url: uploaded.downloadUrl,
    file_id: uploaded.fileId,
  };
  if (descriptor.acceptsMimeType && uploaded.mimeType !== undefined && uploaded.mimeType.length > 0) {
    result['mime_type'] = uploaded.mimeType;
  }
  if (descriptor.acceptsFileName && uploaded.fileName.length > 0) {
    result['file_name'] = uploaded.fileName;
  }
  return result;
}

function resolveLocalSchemaRef(
  root: Record<string, unknown>,
  ref: string,
): Record<string, unknown> | undefined {
  if (!ref.startsWith('#/')) return undefined;
  const segments = ref
    .slice(2)
    .split('/')
    .map((segment) => segment.replaceAll('~1', '/').replaceAll('~0', '~'));
  let current: unknown = root;
  for (const segment of segments) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return isRecord(current) ? current : undefined;
}

function isNullSchema(schema: Record<string, unknown>): boolean {
  return schema['type'] === 'null';
}

function isArraySchema(
  root: Record<string, unknown>,
  schema: Record<string, unknown>,
  visited: Set<string>,
): boolean {
  const ref = readNonEmptyString(schema['$ref']);
  if (ref !== undefined && !visited.has(ref)) {
    const resolved = resolveLocalSchemaRef(root, ref);
    if (resolved !== undefined) {
      const nextVisited = new Set([...visited, ref]);
      if (isArraySchema(root, resolved, nextVisited)) return true;
    }
  }
  if (schema['type'] === 'array') return true;
  if (Array.isArray(schema['type']) && schema['type'].includes('array')) return true;
  if ('items' in schema && schema['items'] !== undefined) return true;
  for (const combinator of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = schema[combinator];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (isRecord(branch) && !isNullSchema(branch) && isArraySchema(root, branch, visited)) {
        return true;
      }
    }
  }
  return false;
}

function isFileObjectBranch(
  root: Record<string, unknown>,
  schema: Record<string, unknown>,
  visited: Set<string>,
): boolean {
  const ref = readNonEmptyString(schema['$ref']);
  if (ref !== undefined && !visited.has(ref)) {
    const resolved = resolveLocalSchemaRef(root, ref);
    if (resolved !== undefined) {
      return isFileObjectBranch(root, resolved, new Set([...visited, ref]));
    }
  }
  if ('items' in schema && schema['items'] !== undefined) {
    const items = schema['items'];
    if (isRecord(items)) return isFileObjectBranch(root, items, visited);
    if (Array.isArray(items)) {
      return items.some(
        (item) => isRecord(item) && !isNullSchema(item) && isFileObjectBranch(root, item, visited),
      );
    }
  }
  for (const combinator of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = schema[combinator];
    if (!Array.isArray(branches)) continue;
    if (
      branches.some(
        (branch) =>
          isRecord(branch) && !isNullSchema(branch) && isFileObjectBranch(root, branch, visited),
      )
    ) {
      return true;
    }
  }
  if (schema['type'] === 'object') return true;
  if (Array.isArray(schema['type']) && schema['type'].includes('object')) return true;
  return isRecord(schema['properties']);
}

function resolveDirectRef(
  root: Record<string, unknown>,
  schema: Record<string, unknown>,
  visited: Set<string>,
): Record<string, unknown> {
  const ref = readNonEmptyString(schema['$ref']);
  if (ref === undefined || visited.has(ref)) return schema;
  const resolved = resolveLocalSchemaRef(root, ref);
  return resolved === undefined
    ? schema
    : resolveDirectRef(root, resolved, new Set([...visited, ref]));
}

function inspectFileObjectCapabilities(
  root: Record<string, unknown>,
  schema: Record<string, unknown>,
  visited: Set<string>,
): { readonly acceptsMimeType: boolean; readonly acceptsFileName: boolean } {
  const ref = readNonEmptyString(schema['$ref']);
  if (ref !== undefined && !visited.has(ref)) {
    const resolved = resolveLocalSchemaRef(root, ref);
    if (resolved !== undefined) {
      const nextVisited = new Set([...visited, ref]);
      return inspectFileObjectCapabilities(root, resolved, nextVisited);
    }
  }

  if ('items' in schema && schema['items'] !== undefined) {
    const items = schema['items'];
    if (isRecord(items)) {
      return inspectFileObjectCapabilities(root, items, visited);
    }
    if (Array.isArray(items)) {
      let acceptsMimeType = false;
      let acceptsFileName = false;
      let matched = false;
      for (const item of items) {
        if (!isRecord(item) || isNullSchema(item) || !isFileObjectBranch(root, item, visited)) {
          continue;
        }
        matched = true;
        const caps = inspectFileObjectCapabilities(root, item, visited);
        acceptsMimeType ||= caps.acceptsMimeType;
        acceptsFileName ||= caps.acceptsFileName;
      }
      if (matched) return { acceptsMimeType, acceptsFileName };
    }
  }

  for (const combinator of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = schema[combinator];
    if (!Array.isArray(branches)) continue;
    const nonNull = branches.filter(
      (branch): branch is Record<string, unknown> => isRecord(branch) && !isNullSchema(branch),
    );
    if (nonNull.length === 0) continue;
    if (combinator === 'allOf') {
      let acceptsMimeType = true;
      let acceptsFileName = true;
      let hasExplicitMime = false;
      let hasExplicitName = false;
      let restricted = false;
      for (const branch of nonNull) {
        const resolvedBranch = resolveDirectRef(root, branch, visited);
        const caps = inspectFileObjectCapabilities(root, branch, visited);
        const props = isRecord(resolvedBranch['properties'])
          ? resolvedBranch['properties']
          : undefined;
        if (props !== undefined) {
          if (Object.hasOwn(props, 'mime_type')) hasExplicitMime = true;
          if (Object.hasOwn(props, 'file_name')) hasExplicitName = true;
        }
        if (
          resolvedBranch['additionalProperties'] === false ||
          isRecord(resolvedBranch['additionalProperties'])
        ) {
          restricted = true;
        }
        acceptsMimeType &&= caps.acceptsMimeType;
        acceptsFileName &&= caps.acceptsFileName;
      }
      return {
        acceptsMimeType: hasExplicitMime || (!restricted && acceptsMimeType),
        acceptsFileName: hasExplicitName || (!restricted && acceptsFileName),
      };
    }
    const objectBranches = nonNull.filter((branch) => isFileObjectBranch(root, branch, visited));
    if (objectBranches.length === 0) continue;
    let acceptsMimeType = false;
    let acceptsFileName = false;
    for (const branch of objectBranches) {
      const caps = inspectFileObjectCapabilities(root, branch, visited);
      acceptsMimeType ||= caps.acceptsMimeType;
      acceptsFileName ||= caps.acceptsFileName;
    }
    return { acceptsMimeType, acceptsFileName };
  }

  const properties = isRecord(schema['properties']) ? schema['properties'] : undefined;
  const additionalProperties = schema['additionalProperties'];
  const allowsExtra = additionalProperties === undefined || additionalProperties === true;
  const hasMimeType = properties !== undefined && Object.hasOwn(properties, 'mime_type');
  const hasFileName = properties !== undefined && Object.hasOwn(properties, 'file_name');
  return {
    acceptsMimeType: hasMimeType || allowsExtra,
    acceptsFileName: hasFileName || allowsExtra,
  };
}

function extractSchemaDescription(
  root: Record<string, unknown>,
  schema: Record<string, unknown>,
  visited: Set<string>,
): string | undefined {
  const direct = readNonEmptyString(schema['description']);
  if (direct !== undefined) return direct;
  const ref = readNonEmptyString(schema['$ref']);
  if (ref !== undefined && !visited.has(ref)) {
    const resolved = resolveLocalSchemaRef(root, ref);
    if (resolved !== undefined) {
      const nextVisited = new Set([...visited, ref]);
      const fromRef = extractSchemaDescription(root, resolved, nextVisited);
      if (fromRef !== undefined) return fromRef;
    }
  }
  for (const combinator of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = schema[combinator];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (!isRecord(branch) || isNullSchema(branch)) continue;
      const fromBranch = extractSchemaDescription(root, branch, visited);
      if (fromBranch !== undefined) return fromBranch;
    }
  }
  return undefined;
}

function appendFileParamHint(existing: string | undefined): string {
  if (existing === undefined || existing.trim().length === 0) {
    return OPENAI_FILE_PARAM_DESCRIPTION_HINT;
  }
  if (existing.includes(OPENAI_FILE_PARAM_DESCRIPTION_HINT)) {
    return existing;
  }
  return `${existing.trimEnd()} ${OPENAI_FILE_PARAM_DESCRIPTION_HINT}`;
}

function resolveMaxUploadBytes(configured: number | undefined): number {
  if (configured === undefined) return OPENAI_FILE_UPLOAD_DEFAULT_MAX_BYTES;
  if (configured === 0 || configured === Number.POSITIVE_INFINITY) {
    return Number.POSITIVE_INFINITY;
  }
  return Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : OPENAI_FILE_UPLOAD_DEFAULT_MAX_BYTES;
}

function resolvePositiveMs(configured: number | undefined, fallback: number): number {
  return configured !== undefined && Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : fallback;
}

function resolveOptionalTimeoutMs(
  configured: number | undefined,
  fallback: number,
): number | undefined {
  if (configured === undefined) return fallback;
  if (configured === 0 || configured === Number.POSITIVE_INFINITY) return undefined;
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : fallback;
}

function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) {
    return `${String(bytes)} bytes (${String(bytes / (1024 * 1024))} MiB)`;
  }
  return `${String(bytes)} bytes`;
}

async function abortableDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) {
    signal?.throwIfAborted();
    return;
  }
  try {
    await delay(ms, undefined, { signal, ref: false });
  } catch (error) {
    if (signal?.aborted === true) {
      throw signal.reason ?? error;
    }
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
