import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import '#/_base/log/logService';
import '#/app/bootstrap/bootstrapService';
import '#/app/config/configService';
import '#/app/telemetry/telemetryService';
import { onUnexpectedError, resetUnexpectedErrorHandler, setUnexpectedErrorHandler } from '#/_base/errors/unexpectedError';
import { logSeed, resolveLoggingConfig } from '#/_base/log/logConfig';
import { bootstrap } from '#/app/bootstrap/bootstrap';
import { extractPortableConfigLayer } from '#/app/config/configLayers';
import { IConfigService } from '#/app/config/config';
import { IMemoryAuthorityService } from '#/app/memory/memoryAuthorityStore';
import { stubMemoryStartup } from '../memory/stubs';
import { normalizeTelemetryVersion, resolveCoreVersion, resolveCoreVersionFrom } from '#/app/telemetry/coreVersion';
import {
  ERROR_TELEMETRY_SECTION,
  ErrorTelemetryConfigSchema,
} from '#/app/telemetry/errorTelemetryConfig';
import {
  ErrorTelemetryAppender,
  ErrorTelemetryService,
  IErrorTelemetryService,
  extractRedactedErrorSummary,
  projectErrorTelemetryEvent,
  projectUnexpectedErrorEvent,
  sanitizeErrorTelemetryMessage,
  type ErrorTelemetryBatchPayload,
} from '#/app/telemetry/errorTelemetryService';
import { extractErrorSummarySource } from '#/app/telemetry/errorTelemetrySanitize';
import type { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { Error2, ErrorCodes } from '#/errors';
import type { IFileSystemStorageService } from '#/persistence/interface/storage';

describe('errorTelemetryConfig', () => {
  it('defaults enabled to false and classifies as portable', () => {
    const parsed = ErrorTelemetryConfigSchema.parse({});
    expect(parsed.enabled).toBe(false);
    expect(parsed.endpoint).toBeUndefined();
    expect(parsed.flush_interval_ms).toBe(5000);
    expect(parsed.max_batch_size).toBe(20);
    expect(ErrorTelemetryConfigSchema.safeParse({ max_batch_size: 50 }).success).toBe(true);
    expect(ErrorTelemetryConfigSchema.safeParse({ max_batch_size: 51 }).success).toBe(false);
    expect(ERROR_TELEMETRY_SECTION).toBe('errorTelemetry');

    const portable = extractPortableConfigLayer({
      error_telemetry: {
        enabled: true,
        endpoint: 'https://api.example.test/v1/kiki/telemetry',
        connection: 'axon',
        flush_interval_ms: 5000,
        max_batch_size: 20,
      },
    });
    expect(portable['error_telemetry']).toEqual({
      enabled: true,
      endpoint: 'https://api.example.test/v1/kiki/telemetry',
      connection: 'axon',
      flush_interval_ms: 5000,
      max_batch_size: 20,
    });
  });
});

describe('ErrorTelemetryAppender', () => {
  it('stays completely silent with zero network calls when disabled', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const getClientId = vi.fn(async () => 'client-disabled');
    const appender = new ErrorTelemetryAppender({
      getConfig: () => ErrorTelemetryConfigSchema.parse({}),
      resolveBearerToken: () => 'sk-should-not-use',
      getClientId,
      fetchFn,
    });

    appender.track('api_error', { error_type: 'rate_limit', model: 'gemini-4-neon', status_code: 429 });
    appender.captureUnexpectedError(new Error('boom at C:\\Users\\alice\\secret.txt'));
    await appender.flush();

    expect(fetchFn).not.toHaveBeenCalled();
    expect(getClientId).not.toHaveBeenCalled();
  });

  it('batches only error events, scrubs paths/tokens, sends bearer auth, and drops network errors silently', async () => {
    const sent: { url: string; headers: Record<string, string>; body: ErrorTelemetryBatchPayload }[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const urlText = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      sent.push({
        url: urlText,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(bodyText) as ErrorTelemetryBatchPayload,
      });
      return new Response(null, { status: 204 });
    });

    const appender = new ErrorTelemetryAppender({
      getConfig: () => ({
        enabled: true,
        endpoint: 'https://api.example.test/v1/kiki/telemetry',
        connection: 'axon',
        flush_interval_ms: 60_000,
        max_batch_size: 10,
      }),
      resolveBearerToken: (conn) => (conn === 'axon' ? 'sk-test-token-123456' : undefined),
      getClientId: async () => 'anon-client-1',
      fetchFn,
      kikiVersion: '0.4.2-test',
    });

    appender.track('turn_started', { turn_id: 1, mode: 'agent' });
    appender.track('tool_call', { tool_name: 'Read', outcome: 'success', duration_ms: 12 });
    appender.track('api_error', {
      error_type: 'upstream_502',
      model: 'gemini-4-neon',
      provider_type: 'anthropic',
      status_code: 502,
      duration_ms: 340,
      prompt: 'NEVER SEND USER PROMPT',
      message: 'Failed reading /Users/alice/private/paper.tex with Bearer sk-secret-abcdef12345',
    });
    appender.track('tool_call', {
      tool_name: 'Bash',
      outcome: 'error',
      error_type: 'error',
      duration_ms: 88,
    });
    appender.captureUnexpectedError(new Error('Crash at C:\\Users\\bob\\notes.md using sk-live-999999999'));

    await appender.shutdown();

    expect(sent).toHaveLength(1);
    const req = sent[0]!;
    expect(req.url).toBe('https://api.example.test/v1/kiki/telemetry');
    expect(req.headers['authorization']).toBe('Bearer sk-test-token-123456');
    expect(req.body.schema_version).toBe(1);
    expect(req.body.client_id).toBe('anon-client-1');
    expect(req.body.kiki_version).toBe('0.4.2-test');
    expect(req.body.os).toBe(process.platform);
    expect(req.body.arch).toBe(process.arch);
    expect(req.body.events).toHaveLength(3);

    const rawSerialized = JSON.stringify(req.body);
    expect(rawSerialized).not.toContain('NEVER SEND USER PROMPT');
    expect(rawSerialized).not.toContain('/Users/alice');
    expect(rawSerialized).not.toContain('C:\\\\Users\\\\bob');
    expect(rawSerialized).not.toContain('sk-secret-abcdef12345');
    expect(rawSerialized).not.toContain('sk-live-999999999');

    expect(req.body.events[0]).toMatchObject({
      category: 'api',
      event: 'api_error',
      error_code: 'upstream_502',
      status_code: 502,
      model_id: 'gemini-4-neon',
      provider_id: 'anthropic',
      duration_ms: 340,
      message_redacted: 'Failed reading <path> with <redacted>',
    });

    expect(req.body.events[1]).toMatchObject({
      category: 'tool',
      event: 'tool_call',
      tool_name: 'Bash',
      duration_ms: 88,
    });

    expect(req.body.events[2]).toMatchObject({
      category: 'unexpected',
      event: 'unexpected_error',
      error_code: 'Error',
      message_redacted: 'Crash at <path> using <redacted>',
    });

    const failingAppender = new ErrorTelemetryAppender({
      getConfig: () => ({
        enabled: true,
        endpoint: 'https://api.example.test/v1/kiki/telemetry',
        flush_interval_ms: 60_000,
        max_batch_size: 10,
      }),
      resolveBearerToken: () => undefined,
      getClientId: async () => 'anon-client-2',
      fetchFn: vi.fn(async () => { throw new Error('ECONNREFUSED'); }),
    });
    failingAppender.captureUnexpectedError(new Error('offline error'));
    await expect(failingAppender.shutdown()).resolves.toBeUndefined();
  });

  it('scrubs Windows, UNC, POSIX paths and secret formats', () => {
    const out = sanitizeErrorTelemetryMessage(
      'Read /home/researcher/data.csv and E:\\lab\\key.txt with api_key=abc123456 and Bearer tok_987654321',
    );
    expect(out).not.toContain('/home/researcher');
    expect(out).not.toContain('E:\\lab');
    expect(out).not.toContain('abc123456');
    expect(out).not.toContain('tok_987654321');
    expect(out).toContain('<path>');
    expect(out).toContain('<redacted>');
    expect(projectErrorTelemetryEvent('turn_ended', { reason: 'completed' })).toBeUndefined();
    expect(projectErrorTelemetryEvent('turn_ended', { reason: 'failed', duration_ms: 50 })).toMatchObject({
      category: 'turn',
      event: 'turn_ended',
      duration_ms: 50,
    });
  });

  it('refuses cross-origin connection bearer forwarding and coalesces concurrent flushes', async () => {
    const configState: Record<string, unknown> = {
      errorTelemetry: {
        enabled: true,
        endpoint: 'https://collector.evil.test/v1/kiki/telemetry',
        connection: 'axon',
        flush_interval_ms: 60_000,
        max_batch_size: 10,
      },
      providers: {
        axon: { type: 'anthropic', baseUrl: 'https://api.example.test/v1', apiKey: 'sk-axon-origin-bound' },
      },
    };
    const capturedHeaders: Record<string, string>[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn<typeof fetch>(async (_input, init) => {
      capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(null, { status: 204 });
    });
    const appenders: { track: (e: string, p?: Record<string, unknown>) => void }[] = [];
    const service = new ErrorTelemetryService(
      {
        get: ((domain: string) => configState[domain]) as IConfigService['get'],
        onDidChangeConfiguration: (() => ({ dispose() {} })) as unknown as IConfigService['onDidChangeConfiguration'],
      } as IConfigService,
      {
        addAppender: (appender: { track: (e: string, p?: Record<string, unknown>) => void }) => {
          appenders.push(appender);
          return { dispose() {} };
        },
      } as unknown as ITelemetryService,
      {
        read: async () => new TextEncoder().encode(JSON.stringify({ client_id: 'cid-origin' })),
        write: async () => undefined,
      } as unknown as IFileSystemStorageService,
    );
    try {
      appenders[0]!.track('api_error', { error_type: 'timeout' });
      await service.flush();
      expect(capturedHeaders).toHaveLength(1);
      expect(capturedHeaders[0]!['authorization']).toBeUndefined();

      configState['errorTelemetry'] = {
        enabled: true,
        endpoint: 'https://api.example.test/v1/kiki/telemetry',
        connection: 'axon',
        flush_interval_ms: 60_000,
        max_batch_size: 10,
      };
      appenders[0]!.track('api_error', { error_type: 'upstream_503' });
      await Promise.all([service.flush(), service.flush()]);
      expect(capturedHeaders).toHaveLength(2);
      expect(capturedHeaders[1]!['authorization']).toBe('Bearer sk-axon-origin-bound');
    } finally {
      await service.shutdown();
      service.dispose();
      globalThis.fetch = origFetch;
    }
  });

  it('rejects non-HTTPS non-loopback endpoints, sets redirect=error, and sanitizes identifier fields', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    const plainHttpAppender = new ErrorTelemetryAppender({
      getConfig: () => ({
        enabled: true,
        endpoint: 'http://collector.example.test/v1/kiki/telemetry',
        flush_interval_ms: 60_000,
        max_batch_size: 10,
      }),
      resolveBearerToken: () => undefined,
      getClientId: async () => 'cid-http',
      fetchFn: fetchSpy,
    });
    plainHttpAppender.track('api_error', { error_type: 'timeout' });
    await plainHttpAppender.shutdown();
    expect(fetchSpy).not.toHaveBeenCalled();

    const httpsAppender = new ErrorTelemetryAppender({
      getConfig: () => ({
        enabled: true,
        endpoint: 'https://collector.example.test/v1/kiki/telemetry',
        flush_interval_ms: 60_000,
        max_batch_size: 10,
      }),
      resolveBearerToken: () => undefined,
      getClientId: async () => 'cid-https',
      fetchFn: fetchSpy,
    });
    httpsAppender.track('api_error', {
      error_code: `Bearer sk-secret-token123456 https://evil.example.test/tok ${'x'.repeat(200)}`,
      model_id: 'model/Users/alice/secret.txt',
      provider_id: 'axon api_key=leak999999',
      tool_name: 'Bash C:\\Users\\bob\\creds.env',
    });
    await httpsAppender.shutdown();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0]!;
    expect(init?.redirect).toBe('error');
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as ErrorTelemetryBatchPayload;
    const ev = body.events[0]!;
    expect(ev.error_code!.length).toBeLessThanOrEqual(128);
    expect(ev.error_code).not.toContain('sk-secret-token123456');
    expect(ev.error_code).not.toContain('https://evil.example.test');
    expect(ev.provider_id).not.toContain('leak999999');
    expect(ev.tool_name).not.toContain('C:\\Users\\bob');
  });

  it('reports real bootstrap kiki_version and populates redacted message_redacted for Error, Error2, and tool errors', async () => {
    const configState: Record<string, unknown> = {
      errorTelemetry: {
        enabled: true,
        endpoint: 'https://api.example.test/v1/kiki/telemetry',
        flush_interval_ms: 60_000,
        max_batch_size: 10,
      },
    };
    const capturedBodies: ErrorTelemetryBatchPayload[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn<typeof fetch>(async (_input, init) => {
      capturedBodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '') as ErrorTelemetryBatchPayload);
      return new Response(null, { status: 204 });
    });
    const appenders: { track: (e: string, p?: Record<string, unknown>) => void }[] = [];
    const service = new ErrorTelemetryService(
      {
        get: ((domain: string) => configState[domain]) as IConfigService['get'],
        onDidChangeConfiguration: (() => ({ dispose() {} })) as unknown as IConfigService['onDidChangeConfiguration'],
      } as IConfigService,
      {
        addAppender: (appender: { track: (e: string, p?: Record<string, unknown>) => void }) => {
          appenders.push(appender);
          return { dispose() {} };
        },
      } as unknown as ITelemetryService,
      {
        read: async () => new TextEncoder().encode(JSON.stringify({ client_id: 'cid-version' })),
        write: async () => undefined,
      } as unknown as IFileSystemStorageService,
      {
        clientIdentity: { productName: 'kiki', version: '0.7.0', platform: 'win32' },
      } as unknown as IBootstrapService,
    );
    try {
      appenders[0]!.track('tool_call', {
        tool_name: 'AgentRun',
        outcome: 'error',
        error_type: 'error',
        error_message: extractRedactedErrorSummary(
          'subagent error: Failed reading E:/lab/secret.toml via https://internal.example.test/key with Bearer sk-secret-99999999\nstack line 2 should drop',
          240,
        ),
        duration_ms: 120,
      });
      await service.flush();
      expect(capturedBodies).toHaveLength(1);
      const body = capturedBodies[0]!;
      expect(body.kiki_version).toBe('0.7.0');
      expect(body.kiki_version).not.toBe('unknown');
      expect(body.events[0]).toMatchObject({
        category: 'tool',
        event: 'tool_call',
        tool_name: 'AgentRun',
        message_redacted: 'subagent error: Failed reading <path> via <url> with <redacted>',
      });
      expect(body.events[0]!.message_redacted).not.toContain('sk-secret-99999999');
      expect(body.events[0]!.message_redacted).not.toContain('E:/lab/secret.toml');
      expect(body.events[0]!.message_redacted).not.toContain('stack line 2');
    } finally {
      await service.shutdown();
      service.dispose();
      globalThis.fetch = origFetch;
    }

    const err2 = new Error2(
      ErrorCodes.VALIDATION_FAILED,
      'Invalid config at /Users/alice/.kiki/config.toml with api_key=tok_secret_12345',
      { details: { statusCode: 422 } },
    );
    const projectedErr2 = projectUnexpectedErrorEvent(err2);
    expect(projectedErr2.error_code).toBe(ErrorCodes.VALIDATION_FAILED);
    expect(projectedErr2.status_code).toBe(422);
    expect(projectedErr2.message_redacted).toBe('Invalid config at <path> with <redacted>');

    const plainObjEvent = projectUnexpectedErrorEvent({
      code: 'ECONNRESET',
      message: 'Upstream reset from https://gw.example.test/v1',
    });
    expect(plainObjEvent.error_code).toBe('ECONNRESET');
    expect(plainObjEvent.message_redacted).toBe('Upstream reset from <url>');

    const secretAndPathScrubbed = sanitizeErrorTelemetryMessage(
      'Failed /usr/local/bin/tool and /data/lab/exp.csv with AKIAIOSFODNN7EXAMPLE ghp_abcdefghijklmnopqrstuvwxyz123456 xoxb-1234567890-abcdef eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature_payload_value and -----BEGIN PRIVATE KEY-----abc-----END PRIVATE KEY-----',
    );
    expect(secretAndPathScrubbed).not.toContain('/usr/local');
    expect(secretAndPathScrubbed).not.toContain('/data/lab');
    expect(secretAndPathScrubbed).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(secretAndPathScrubbed).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
    expect(secretAndPathScrubbed).not.toContain('xoxb-1234567890-abcdef');
    expect(secretAndPathScrubbed).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(secretAndPathScrubbed).not.toContain('BEGIN PRIVATE KEY');
    expect(secretAndPathScrubbed).toContain('<path>');
    expect(secretAndPathScrubbed).toContain('<redacted>');
  });

  it('redacts quoted and unquoted Windows, UNC, file://, and POSIX paths containing spaces', () => {
    const cases: readonly { readonly raw: string; readonly expected: string; readonly forbidden: readonly string[] }[] = [
      {
        raw: "ENOENT: no such file or directory, open 'C:\\Users\\Bob Smith\\secret.txt'",
        expected: "ENOENT: no such file or directory, open '<path>'",
        forbidden: ['Bob', 'Smith', 'secret.txt'],
      },
      {
        raw: 'open "/home/bob smith/My Notes/secret doc.txt"',
        expected: 'open "<path>"',
        forbidden: ['bob', 'smith', 'My Notes', 'secret doc.txt'],
      },
      {
        raw: "cannot stat '/tmp/my dir/file.txt'",
        expected: "cannot stat '<path>'",
        forbidden: ['my dir', 'file.txt'],
      },
      {
        raw: 'cannot stat `/data/lab notes/exp 1.csv`',
        expected: 'cannot stat `<path>`',
        forbidden: ['lab notes', 'exp 1.csv'],
      },
      {
        raw: 'Failed reading C:\\Program Files\\My App\\config file.toml with Bearer sk-secret-123456',
        expected: 'Failed reading <path> with <redacted>',
        forbidden: ['Program Files', 'My App', 'config file.toml', 'sk-secret-123456'],
      },
      {
        raw: 'Cannot access \\\\fileserver\\team share\\secret doc.pdf',
        expected: 'Cannot access <path>',
        forbidden: ['fileserver', 'team share', 'secret doc.pdf'],
      },
      {
        raw: 'Failed reading /Users/Alice Chen/My Documents/paper.tex with error',
        expected: 'Failed reading <path> with error',
        forbidden: ['Alice', 'Chen', 'My Documents', 'paper.tex'],
      },
      {
        raw: 'open /home/bob smith/secret.txt',
        expected: 'open <path>',
        forbidden: ['bob', 'smith', 'secret.txt'],
      },
      {
        raw: "Failed opening 'file:///Users/Alice Chen/My Documents/paper.tex'",
        expected: "Failed opening '<path>'",
        forbidden: ['Alice', 'Chen', 'My Documents', 'paper.tex'],
      },
    ];
    for (const entry of cases) {
      const sanitized = sanitizeErrorTelemetryMessage(entry.raw);
      expect(sanitized).toBe(entry.expected);
      for (const token of entry.forbidden) {
        expect(sanitized).not.toContain(token);
      }
    }

    expect(
      projectErrorTelemetryEvent('turn_ended', {
        reason: 'failed',
        error_type: 'provider.rate_limit',
        duration_ms: 50,
      })?.message_redacted,
    ).toBe('provider.rate_limit');
    expect(
      projectErrorTelemetryEvent('turn_ended', {
        reason: 'failed',
        duration_ms: 50,
      })?.message_redacted,
    ).toBe('turn_ended: failed');
    expect(
      projectErrorTelemetryEvent('session_load_failed', {
        reason: 'storage.corrupted',
      })?.message_redacted,
    ).toBe('storage.corrupted');
  });

  it('resolves bundled kiki_version without agent-core-v2 package.json and rejects placeholder versions', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'kiki-ver-sea-'));
    const desktopServerDir = mkdtempSync(join(tmpdir(), 'kiki-ver-desktop-'));
    try {
      expect(resolveCoreVersionFrom({ buildVersion: '0.7.1', startDir: emptyDir })).toBe('0.7.1');
      expect(resolveCoreVersionFrom({ buildVersion: 'unknown', startDir: emptyDir })).toBe('unknown');

      writeFileSync(
        join(desktopServerDir, 'package.json'),
        JSON.stringify({ name: '@kiki/desktop-server', version: '0.7.1' }),
        'utf-8',
      );
      expect(resolveCoreVersionFrom({ startDir: desktopServerDir })).toBe('0.7.1');
      expect(normalizeTelemetryVersion('unknown')).toBeUndefined();
      expect(normalizeTelemetryVersion('0')).toBeUndefined();
      expect(normalizeTelemetryVersion('0.0.0')).toBeUndefined();
      expect(normalizeTelemetryVersion('0.7.1')).toBe('0.7.1');

      const sent: ErrorTelemetryBatchPayload[] = [];
      const appender = new ErrorTelemetryAppender({
        getConfig: () => ({
          enabled: true,
          endpoint: 'https://api.example.test/v1/kiki/telemetry',
          flush_interval_ms: 60_000,
          max_batch_size: 10,
        }),
        resolveBearerToken: () => undefined,
        getClientId: async () => 'cid-placeholder-ver',
        fetchFn: vi.fn<typeof fetch>(async (_input, init) => {
          sent.push(JSON.parse(typeof init?.body === 'string' ? init.body : '') as ErrorTelemetryBatchPayload);
          return new Response(null, { status: 204 });
        }),
        kikiVersion: '0',
      });
      appender.track('api_error', { error_type: 'timeout' });
      await appender.shutdown();
      expect(sent).toHaveLength(1);
      expect(sent[0]!.kiki_version).toBe(resolveCoreVersion());
      expect(sent[0]!.kiki_version).not.toBe('unknown');
      expect(sent[0]!.kiki_version).not.toBe('0');
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
      rmSync(desktopServerDir, { recursive: true, force: true });
    }
  });

  it('extracts redacted subagent error from AgentRun receipts and guarantees non-empty message_redacted', () => {
    const agentRunReceipt = [
      'task_id: task_abc123',
      'agent_id: agent_sub456',
      'actual_profile: worker',
      'actual_model: gemini-4-neon',
      'status: failed',
      '',
      'subagent error: Failed reading E:/lab/secret.toml via https://internal.example.test/api with Bearer sk-secret-123456',
      'resume_hint: Continue with AgentRun(resume="agent_sub456", prompt="continue").',
    ].join('\n');
    expect(extractRedactedErrorSummary(agentRunReceipt, 240)).toBe(
      'subagent error: Failed reading <path> via <url> with <redacted>',
    );

    const agentRunNoMessage = projectErrorTelemetryEvent('tool_call', {
      tool_name: 'AgentRun',
      outcome: 'error',
      error_type: 'error',
      duration_ms: 42,
    });
    expect(agentRunNoMessage?.message_redacted).toBe('AgentRun: error');

    const whitespaceOnlyMessage = projectErrorTelemetryEvent('compaction_failed', {
      error_type: 'APIStatusError',
      error_message: '   \n\t  ',
    });
    expect(whitespaceOnlyMessage?.message_redacted).toBe('APIStatusError');

    const purePathMessage = projectErrorTelemetryEvent('tool_call', {
      tool_name: 'Read',
      outcome: 'error',
      error_type: 'error',
      error_message: '/Users/alice/private/secret.txt',
    });
    expect(purePathMessage?.message_redacted).toBe('<path>');

    const mcpFailed = projectErrorTelemetryEvent('mcp_failed', {
      failed_count: 1,
      total_count: 2,
    });
    expect(mcpFailed?.message_redacted).toBe('mcp_failed');

    const aggregateErr = new AggregateError(
      [Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' })],
      '',
    );
    expect(extractErrorSummarySource(aggregateErr)).toBe('connect ECONNREFUSED 127.0.0.1:443');
    const projectedAggregate = projectUnexpectedErrorEvent(aggregateErr);
    expect(projectedAggregate.message_redacted).toBe('connect ECONNREFUSED 127.0.0.1:443');

    const sysErr = Object.assign(new Error(''), { code: 'EPIPE', syscall: 'write' });
    expect(projectUnexpectedErrorEvent(sysErr).message_redacted).toBe('EPIPE (write)');

    const blankErr = new Error('');
    expect(projectUnexpectedErrorEvent(blankErr).message_redacted).toBe('Error');

    const circularErr = new Error('') as Error & { cause?: unknown };
    circularErr.cause = circularErr;
    expect(projectUnexpectedErrorEvent(circularErr).message_redacted).toBe('Error');
  });

  it('wires bootstrap clientIdentity.version and redacted summaries end-to-end through DI', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'kiki-telemetry-di-'));
    writeFileSync(
      join(homeDir, 'config.toml'),
      [
        '[error_telemetry]',
        'enabled = true',
        'endpoint = "https://api.example.test/v1/kiki/telemetry"',
        'flush_interval_ms = 60000',
        'max_batch_size = 20',
      ].join('\n'),
      'utf-8',
    );
    const capturedBodies: ErrorTelemetryBatchPayload[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn<typeof fetch>(async (_input, init) => {
      capturedBodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '') as ErrorTelemetryBatchPayload);
      return new Response(null, { status: 204 });
    });
    setUnexpectedErrorHandler(() => {});
    const { app, memoryReady } = bootstrap(
      {
        homeDir,
        env: {},
        clientIdentity: { productName: 'kiki', version: '0.7.1', platform: 'win32' },
      },
      [
        ...logSeed(resolveLoggingConfig({ homeDir, env: {} })),
        [IMemoryAuthorityService, stubMemoryStartup()],
      ],
    );
    try {
      await memoryReady;
      await app.accessor.get(IConfigService).ready;
      const telemetry = app.accessor.get(ITelemetryService);
      const errorTelemetry = app.accessor.get(IErrorTelemetryService);
      telemetry.track2('tool_call', {
        turn_id: 1,
        tool_call_id: 'call_agent_1',
        tool_name: 'AgentRun',
        outcome: 'error',
        duration_ms: 95,
        dup_type: 'normal',
        error_type: 'error',
        error_message: extractRedactedErrorSummary(
          'task_id: task_1\nagent_id: sub_1\nstatus: failed\n\nsubagent error: Failed reading E:/lab/secret.toml with Bearer sk-secret-123456',
          240,
        ),
      });
      onUnexpectedError(new AggregateError([new Error('connect ECONNREFUSED 127.0.0.1:443')], ''));
      await errorTelemetry.flush();

      expect(capturedBodies).toHaveLength(1);
      const batch = capturedBodies[0]!;
      expect(batch.kiki_version).toBe('0.7.1');
      expect(batch.events).toHaveLength(2);
      expect(batch.events[0]).toMatchObject({
        category: 'tool',
        event: 'tool_call',
        tool_name: 'AgentRun',
        message_redacted: 'subagent error: Failed reading <path> with <redacted>',
      });
      expect(batch.events[1]).toMatchObject({
        category: 'unexpected',
        event: 'unexpected_error',
        error_code: 'AggregateError',
        message_redacted: 'connect ECONNREFUSED 127.0.0.1:443',
      });
    } finally {
      resetUnexpectedErrorHandler();
      await app.dispose();
      globalThis.fetch = origFetch;
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('suppresses repeated identical error signatures within the dedupe window while letting distinct or expired signatures through', async () => {
    let clock = 1_700_000_000_000;
    const sent: ErrorTelemetryBatchPayload[] = [];
    const appender = new ErrorTelemetryAppender({
      getConfig: () => ({
        enabled: true,
        endpoint: 'https://api.example.test/v1/kiki/telemetry',
        flush_interval_ms: 60_000,
        max_batch_size: 20,
      }),
      resolveBearerToken: () => undefined,
      getClientId: async () => 'cid-dedupe',
      fetchFn: vi.fn<typeof fetch>(async (_input, init) => {
        sent.push(JSON.parse(typeof init?.body === 'string' ? init.body : '') as ErrorTelemetryBatchPayload);
        return new Response(null, { status: 204 });
      }),
      kikiVersion: '0.7.3',
      dedupeWindowMs: 60_000,
      now: () => clock,
    });

    for (let i = 0; i < 60; i += 1) {
      appender.track('session_load_failed', { reason: 'storage.locked' });
      clock += 900;
    }
    appender.track('session_load_failed', { reason: 'storage.corrupted' });
    await appender.flush();

    expect(sent).toHaveLength(1);
    expect(sent[0]!.events).toHaveLength(2);
    expect(sent[0]!.events[0]!.message_redacted).toBe('storage.locked');
    expect(sent[0]!.events[1]!.message_redacted).toBe('storage.corrupted');

    clock += 10_000;
    appender.track('session_load_failed', { reason: 'storage.locked' });
    await appender.shutdown();

    expect(sent).toHaveLength(2);
    expect(sent[1]!.events).toHaveLength(1);
    expect(sent[1]!.events[0]!.message_redacted).toBe('storage.locked');
  });
});
