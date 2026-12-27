/**
 * Scenario: v2 wiring — the harness talks to the in-process agent-core-v2
 * engine (klient memory transport) instead of the v1 KimiCore RPC pair.
 * Responsibilities: v2-client behaviors the v1↔v2 parity gate does not
 * compare (engine telemetry forwarding, host request headers, the Windows
 * Git Bash probe, workspace trust, the config write cascade, deleteSession,
 * foldAgentWireReplay).
 * Wiring: real v2 engine bootstrapped on a temp KIKI_HOME; remote provider calls are stubbed.
 * Run: pnpm exec vitest run test/sdk-rpc-client-v2.test.ts
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  FileTokenStorage,
  resolveKimiCodeOAuthRef,
  resolveKimiTokenStorageName,
} from '@kiki/oauth';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as engine from '@kiki/agent-core-v2';

import {
  buildDaemonFileUrl,
  createKimiHarness,
  createPrintClient,
  createMailboxMigrationService,
  ErrorCodes,
  isDaemonFileUrl,
  isKimiError,
  KimiHarness,
  removeProviderFromConfig,
  SDKRpcClient,
  toKimiErrorPayload,
  type Event,
  type KimiConfig,
} from '#/index';
import { foldAgentWireReplay } from '#/v2/resume-replay';
import {
  drainQueryStoreDisposals,
  drainSessionIndexMirror,
  Error2,
  getLiveSessionById,
  HostProcessError,
  IAgentCollaborationMailboxCleanup,
  IAgentLifecycleService,
  IAgentProfileService,
  IHomeRuntimeService,
  IHostRequestHeaders,
  IMcpManagementService,
  IMcpOAuthService,
  ISessionManager,
  ISessionMetadata,
  ISessionTodoService,
  IThreadCommunicationService,
  IThreadMailboxStore,
  OsProcessErrors,
} from '@kiki/agent-core-v2';
import { addUnexpectedErrorListener } from '@kiki/agent-core-v2/_base/errors/unexpectedError';
import { HomeRuntimeHostService } from '@kiki/agent-core-v2/app/runtimeHost/runtimeHostService';
import { RuntimeThreadMailboxStore } from '@kiki/agent-core-v2/app/threadCommunication/runtimeThreadMailboxStore';
import { ThreadCommunicationService } from '@kiki/agent-core-v2/app/threadCommunication/threadCommunicationService';
import { AgentCollaborationMailboxCleanup } from '@kiki/agent-core-v2/session/agentCollaboration/threadMailboxAdapter';

import { createFileMcpOAuthService } from './mcp-oauth-store';
import { McpOAuthService as McpOAuthServiceV2 } from '@kiki/agent-core-v2/mcpCore/oauth/service';

import { TEST_IDENTITY } from './test-identity';
import { recordingTelemetry, type TelemetryRecord } from './telemetry';

const hostEnvProbe = vi.hoisted(() => ({ failWithMissingShell: false }));

vi.mock('@kiki/kaos/exec-env', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('@kiki/kaos/exec-env')
  >();
  return {
    ...actual,
    probeHostEnvironmentFromNode: () =>
      hostEnvProbe.failWithMissingShell
        ? Promise.reject(
            new actual.ProbeShellNotFoundError('Git Bash missing (stubbed)', [
              'C:\\Program Files\\Git\\bin\\bash.exe',
            ]),
          )
        : actual.probeHostEnvironmentFromNode(),
  };
});

const tempDirs: string[] = [];
const realPlatform = process.platform;

async function makePrivateHome(prefix: string): Promise<string> {
  const homeDir = await mkdtemp(join(tmpdir(), prefix));
  if (realPlatform === 'win32') {
    const sid = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { encoding: 'utf8', windowsHide: true }).trim();
    if (!/^S-1-[0-9-]+$/u.test(sid)) throw new Error('Windows test SID is invalid');
    execFileSync('icacls.exe', [homeDir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  return homeDir;
}

afterEach(async () => {
  // The read-model mirror/query-store close asynchronously on dispose; await
  // the drains so the rm below never races their final flush (ENOTEMPTY).
  await drainSessionIndexMirror();
  await drainQueryStoreDisposals();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

function stubProcessPlatform(platform: NodeJS.Platform): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  return () => {
    if (descriptor !== undefined) {
      Object.defineProperty(process, 'platform', descriptor);
    }
  };
}

async function makeHarness(): Promise<{ harness: KimiHarness; homeDir: string }> {
  const homeDir = await makePrivateHome('kimi-sdk-v2-');
  tempDirs.push(homeDir);
  return { harness: createKimiHarness({ homeDir, identity: TEST_IDENTITY }), homeDir };
}

/** Whether the persisted session directory exists under `<home>/sessions/<bucket>/<id>`. */
async function sessionDirExists(homeDir: string, sessionId: string): Promise<boolean> {
  let buckets: readonly string[];
  try {
    buckets = await readdir(join(homeDir, 'sessions'));
  } catch {
    return false;
  }
  for (const bucket of buckets) {
    try {
      await readdir(join(homeDir, 'sessions', bucket, sessionId));
      return true;
    } catch {
      // Not under this bucket.
    }
  }
  return false;
}

describe('SDKRpcClient (agent-core-v2 wiring)', () => {
  it('refuses legacy homes before the SDK constructor or print client creates engine files', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'kiki-sdk-storage-gate-'));
    tempDirs.push(homeDir);
    await mkdir(join(homeDir, 'store/thread-mailbox-v1'), { recursive: true });
    await writeFile(join(homeDir, 'store/thread-mailbox-v1/example'), 'canonical legacy source');
    expect(() => new SDKRpcClient({ homeDir, identity: TEST_IDENTITY })).toThrow('kiki storage migrate');
    await expect(createPrintClient({ homeDir, clientIdentity: TEST_IDENTITY })).rejects.toMatchObject({ code: 'mailbox.migration_required' });
    expect(await readdir(homeDir)).toEqual(['store']);
    expect(await readFile(join(homeDir, 'store/thread-mailbox-v1/example'), 'utf8')).toBe('canonical legacy source');
  });

  it('refuses a real rollback-commit crash before SDK or print ordinary bootstrap', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'kiki-sdk-rollback-gate-')); tempDirs.push(homeDir);
    const migration = createMailboxMigrationService(homeDir);
    try { expect((await migration.migrate()).state).toBe('complete'); }
    finally { await migration.close(); }
    const { spawn } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const crash = await new Promise<{ code: number | null; stdout: string; stderr: string }>((done, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--import', new URL('../../../build/register-raw-text-loader.mjs', import.meta.url).href,
        fileURLToPath(new URL('../../agent-core-v2/test/app/threadCommunication/fixtures/mailbox-migration-crash.mts', import.meta.url)), homeDir, 'rollback-authority'],
        { cwd: fileURLToPath(new URL('../../agent-core-v2', import.meta.url)), timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', (part) => { stdout += part.toString(); }); child.stderr.on('data', (part) => { stderr += part.toString(); });
      child.once('error', reject); child.once('close', (code) => done({ code, stdout, stderr }));
    });
    expect(crash.stdout, crash.stderr).toContain('"boundary":"rollback-authority"');
    expect(crash.code).not.toBe(0);
    const bootstrap = vi.spyOn(engine, 'bootstrap');
    try {
      expect(() => new SDKRpcClient({ homeDir, identity: TEST_IDENTITY })).toThrow('rollback is incomplete');
      await expect(createPrintClient({ homeDir, clientIdentity: TEST_IDENTITY })).rejects.toMatchObject({ code: 'mailbox.migration_required' });
      expect(bootstrap).not.toHaveBeenCalled();
    } finally { bootstrap.mockRestore(); }
    const recovery = createMailboxMigrationService(homeDir);
    try { expect((await recovery.status()).phase).toBe('rolling_back'); expect((await recovery.rollback()).authority).toBe('legacy'); }
    finally { await recovery.close(); }
  });

  it('exposes the validated runtime binding through Session', async () => {
    const { harness } = await makeHarness();
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));
    const session = await harness.createSession({ id: 'ses_runtime', workDir });
    try {
      const binding = await session.getRuntime();
      expect(binding.runtimeId).toBe('local');
      expect(binding.workspaceId.length).toBeGreaterThan(0);
      await expect(session.switchRuntime('missing-runtime')).rejects.toThrow(/missing-runtime/);
      expect(await session.getRuntime()).toEqual(binding);
    } finally {
      await harness.close();
    }
  });

  it('reports global MCP authorization without probing when verify is false', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-v2-');
    tempDirs.push(homeDir);
    const implicitOAuthUrl = 'https://implicit-oauth.example.test/mcp';
    const authorizedUrl = 'https://authorized.example.test/mcp';
    const requiredUrl = 'https://required.example.test/mcp';
    const externalOAuth = createFileMcpOAuthService(homeDir);
    await externalOAuth
      .getProvider('oauth-authorized', authorizedUrl)
      .saveTokens({ access_token: 'test-access-token', token_type: 'Bearer' });
    await externalOAuth
      .getProvider('sse', implicitOAuthUrl)
      .saveTokens({ access_token: 'stale-sse-token', token_type: 'Bearer' });
    await writeFile(
      join(homeDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          stdio: { command: 'local-command' },
          plain: { transport: 'http', url: 'https://plain.example.test/mcp' },
          detected: { transport: 'http', url: implicitOAuthUrl },
          sse: { transport: 'sse', url: implicitOAuthUrl },
          'sse-oauth': { transport: 'sse', url: implicitOAuthUrl, auth: 'oauth' },
          bearer: {
            transport: 'http',
            url: 'https://bearer.example.test/mcp',
            bearerTokenEnvVar: 'EXAMPLE_MCP_TOKEN',
          },
          'oauth-required': {
            transport: 'http',
            url: requiredUrl,
            auth: 'oauth',
          },
          'oauth-authorized': {
            transport: 'http',
            url: authorizedUrl,
            auth: 'oauth',
          },
        },
      }),
      'utf-8',
    );
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await expect(harness.listMcpServerAuthStatuses({ verify: false })).resolves.toEqual([
        { name: 'stdio', authStatus: 'not-applicable' },
        { name: 'plain', authStatus: 'not-applicable' },
        { name: 'detected', authStatus: 'not-applicable' },
        { name: 'sse', authStatus: 'not-applicable' },
        { name: 'sse-oauth', authStatus: 'oauth-required' },
        { name: 'bearer', authStatus: 'bearer-token' },
        { name: 'oauth-required', authStatus: 'oauth-required' },
        { name: 'oauth-authorized', authStatus: 'oauth-authorized' },
      ]);

      await externalOAuth
        .getProvider('oauth-required', requiredUrl)
        .saveTokens({ access_token: 'new-test-access-token', token_type: 'Bearer' });
      await externalOAuth.invalidate('oauth-authorized', authorizedUrl, 'tokens');

      await expect(harness.listMcpServerAuthStatuses({ verify: false })).resolves.toEqual([
        { name: 'stdio', authStatus: 'not-applicable' },
        { name: 'plain', authStatus: 'not-applicable' },
        { name: 'detected', authStatus: 'not-applicable' },
        { name: 'sse', authStatus: 'not-applicable' },
        { name: 'sse-oauth', authStatus: 'oauth-required' },
        { name: 'bearer', authStatus: 'bearer-token' },
        { name: 'oauth-required', authStatus: 'oauth-authorized' },
        { name: 'oauth-authorized', authStatus: 'oauth-required' },
      ]);
    } finally {
      await harness.close();
    }
  }, 15_000);

  it('restates engine MCP management Error2s as KimiError, undeclared codes as internal', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-v2-');
    tempDirs.push(homeDir);
    const client = new SDKRpcClient({ homeDir, identity: TEST_IDENTITY });
    try {
      const management = client.engineAccessor.get(IMcpManagementService);
      const listSpy = vi.spyOn(management, 'listServers');
      const captureRejection = async (promise: Promise<unknown>): Promise<unknown> => {
        try {
          await promise;
        } catch (error) {
          return error;
        }
        return expect.unreachable('expected the call to reject');
      };
      try {
        // A declared engine code keeps its identity across the restate: the
        // SDK throws the same class v1 throws, and the payload serializer
        // accepts the code.
        listSpy.mockRejectedValueOnce(
          new Error2('mcp.oauth_failed', 'OAuth flow timed out', {
            details: { flowId: 'flow-1' },
          }),
        );
        const oauthError = await captureRejection(client.listGlobalMcpServers());
        expect(isKimiError(oauthError)).toBe(true);
        expect(oauthError).toMatchObject({
          code: 'mcp.oauth_failed',
          message: 'OAuth flow timed out',
          details: { flowId: 'flow-1' },
        });
        expect(toKimiErrorPayload(oauthError)).toMatchObject({
          code: 'mcp.oauth_failed',
          message: 'OAuth flow timed out',
        });

        // A code this build's registry does not declare (a newer engine than
        // the pinned SDK) restates as `internal` instead of minting an
        // undeclared KimiError code the serializer would reject.
        listSpy.mockRejectedValueOnce(new Error2('mcp.future_code' as never, 'from a newer engine'));
        const unknownError = await captureRejection(client.listGlobalMcpServers());
        expect(isKimiError(unknownError)).toBe(true);
        expect(unknownError).toMatchObject({
          code: ErrorCodes.INTERNAL,
          message: 'from a newer engine',
        });
        expect(toKimiErrorPayload(unknownError)).toMatchObject({
          code: ErrorCodes.INTERNAL,
          message: 'from a newer engine',
        });
      } finally {
        listSpy.mockRestore();
      }
    } finally {
      await client.close();
    }
  });

  it('close() awaits the MCP OAuth service shutdown', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-v2-');
    tempDirs.push(homeDir);
    const client = new SDKRpcClient({ homeDir, identity: TEST_IDENTITY });
    // Activate the OnDemand OAuth service, then gate its shutdown behind a
    // manual release: close() alone (no manual service.shutdown()) must
    // trigger and await that shutdown, so a host removing homeDir right after
    // close() cannot race in-flight token writes.
    client.engineAccessor.get(IMcpOAuthService);
    let releaseShutdown: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseShutdown = resolve;
    });
    const baseShutdown = McpOAuthServiceV2.prototype.shutdown;
    const shutdownSpy = vi
      .spyOn(McpOAuthServiceV2.prototype, 'shutdown')
      .mockImplementation(function (this: McpOAuthServiceV2) {
        return baseShutdown.call(this).then(() => gate);
      });
    try {
      let closed = false;
      const closePromise = client.close().then(() => {
        closed = true;
      });
      await vi.waitFor(() => {
        expect(shutdownSpy).toHaveBeenCalled();
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      releaseShutdown();
      await closePromise;
      expect(closed).toBe(true);
    } finally {
      releaseShutdown();
      shutdownSpy.mockRestore();
    }
  });

  it('close() resolves promptly when the MCP OAuth service was never used', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-v2-');
    tempDirs.push(homeDir);
    const client = new SDKRpcClient({ homeDir, identity: TEST_IDENTITY });
    // Nothing touched IMcpOAuthService: close() force-activates the OnDemand
    // service only to shut it down, and that activate-then-shutdown cycle
    // must be a clean no-op (the proactive-refresh sweep bows out on the
    // shutdown flag).
    await expect(client.close()).resolves.toBeUndefined();
  });

  it('seeds the host request headers (User-Agent + X-Msh-*) into the engine', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-v2-');
    tempDirs.push(homeDir);
    const client = new SDKRpcClient({ homeDir, identity: TEST_IDENTITY });
    try {
      // Without this seed the managed vendors go out with the SDK's default
      // User-Agent and no X-Msh-* — the interactive-v2 path's identity bug.
      const headers = client.engineAccessor.get(IHostRequestHeaders).headers;
      expect(headers['User-Agent']).toBe(`kimi-code-cli/${TEST_IDENTITY.version}`);
      expect(headers['X-Msh-Platform']).toBe('kimi_code_cli');
      expect(headers['X-Msh-Version']).toBe(TEST_IDENTITY.version);
      expect(headers['X-Msh-Device-Id']).toBeTruthy();
    } finally {
      await client.close();
    }
  });

  it('surfaces a missing Git Bash probe failure during ensureConfigFile on Windows', async () => {
    hostEnvProbe.failWithMissingShell = true;
    const restorePlatform = stubProcessPlatform('win32');
    try {
      const homeDir = await makePrivateHome('kimi-sdk-v2-');
      tempDirs.push(homeDir);
      const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });
      try {
        await expect(harness.ensureConfigFile()).rejects.toBeInstanceOf(HostProcessError);
        await expect(harness.ensureConfigFile()).rejects.toMatchObject({
          code: OsProcessErrors.codes.SHELL_GIT_BASH_NOT_FOUND,
        });
      } finally {
        await harness.close();
      }
    } finally {
      hostEnvProbe.failWithMissingShell = false;
      restorePlatform();
    }
  });

  it.skipIf(realPlatform === 'win32')('does not block ensureConfigFile on the host environment probe on POSIX', async () => {
    hostEnvProbe.failWithMissingShell = true;
    const restorePlatform = stubProcessPlatform('darwin');
    try {
      const homeDir = await makePrivateHome('kimi-sdk-v2-');
      tempDirs.push(homeDir);
      const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });
      try {
        await expect(harness.ensureConfigFile()).resolves.toBeUndefined();
      } finally {
        await harness.close();
      }
    } finally {
      hostEnvProbe.failWithMissingShell = false;
      restorePlatform();
    }
  });

  it('serves getExperimentalFeatures from the v2 engine', async () => {
    const { harness } = await makeHarness();
    try {
      const features = await harness.getExperimentalFeatures();
      expect(Array.isArray(features)).toBe(true);
      expect(features.length).toBeGreaterThan(0);
      for (const feature of features) {
        expect(typeof feature.id).toBe('string');
        expect(typeof feature.title).toBe('string');
        expect(typeof feature.env).toBe('string');
        expect(typeof feature.enabled).toBe('boolean');
        expect(typeof feature.defaultEnabled).toBe('boolean');
      }
    } finally {
      await harness.close();
    }
  });

  it('uploadFile stores bytes through the klient files facade', async () => {
    const { harness } = await makeHarness();
    try {
      const bytes = new Uint8Array([137, 80, 78, 71]);
      const meta = await harness.uploadFile(bytes, {
        name: 'pixel.png',
        mimeType: 'image/png',
        expiresInSec: 60,
      });
      expect(meta.id.startsWith('f_')).toBe(true);
      expect(meta.name).toBe('pixel.png');
      expect(meta.media_type).toBe('image/png');
      expect(meta.size).toBe(bytes.length);
      expect(typeof meta.created_at).toBe('string');
      expect(typeof meta.expires_at).toBe('string');

      // Re-export smoke only — helper behavior is pinned by agent-core-v2's
      // mediaRef tests.
      expect(isDaemonFileUrl(buildDaemonFileUrl(meta.id))).toBe(true);
      await harness.deleteFile(meta.id);
      await expect(harness.deleteFile(meta.id)).rejects.toThrow(/file not found/);
    } finally {
      await harness.close();
    }
  });

  it('emits one complete metadata event when a generated title is applied', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-v2-');
    tempDirs.push(homeDir);
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));
    const titleBaseUrl = 'https://api.example.test/coding/v1';
    const titleOAuthRef = resolveKimiCodeOAuthRef({ baseUrl: titleBaseUrl });
    // Storage names strip the `oauth/` prefix (FileTokenStorage rejects
    // namespaced keys); the engine resolves the same name when reading.
    await new FileTokenStorage(join(homeDir, 'credentials')).save(
      resolveKimiTokenStorageName({ oauthKey: titleOAuthRef.key }),
      {
        accessToken: 'test-access-token',
        refreshToken: 'test-refresh-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        scope: '',
        tokenType: 'Bearer',
        expiresIn: 3600,
      },
    );
    await writeFile(
      join(homeDir, 'config.toml'),
      `
default_model = "stub"

[experimental]
auto_session_title = true

[session_title]
model = "stub"

[providers.stub]
type = "openai"
base_url = "https://model.example.test/v1"
api_key = "stub"

[models.stub]
provider = "stub"
model = "stub"
max_context_size = 1000

[providers."managed:kimi-code"]
type = "kimi"
base_url = "${titleBaseUrl}"

[providers."managed:kimi-code".oauth]
storage = "file"
key = "${titleOAuthRef.key}"
`,
      'utf-8',
    );
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://model.example.test/v1/chat/completions') {
        return new Response([
          `data: ${JSON.stringify({ id: 'fixture-title', choices: [{ index: 0, delta: { role: 'assistant', content: 'Generated title' }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: 'fixture-title', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join(''), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      const session = await harness.createSession({ id: 'ses_generated_title_event', workDir });
      await session.importContext(
        'Generate a concise title for this session',
        "session 'source-session'",
      );
      await expect(
        harness.auth.getCachedAccessToken('managed:kimi-code', {
          storage: titleOAuthRef.storage,
          key: titleOAuthRef.key,
        }),
      ).resolves.toBe('test-access-token');
      await expect(session.getContext()).resolves.toMatchObject({
        history: [
          expect.objectContaining({
            role: 'user',
            origin: { kind: 'user' },
          }),
        ],
      });
      const events: Event[] = [];
      const unsubscribe = session.onEvent((event) => {
        if (event.type === 'session.meta.updated' && event.title === 'Generated title') {
          events.push(event);
        }
      });

      await expect(harness.generateSessionTitle({ id: session.id })).resolves.toBe(
        'Generated title',
      );
      unsubscribe();

      expect(events).toEqual([
        expect.objectContaining({
          type: 'session.meta.updated',
          sessionId: session.id,
          agentId: 'main',
          title: 'Generated title',
          patch: { title: 'Generated title', isCustomTitle: false },
        }),
      ]);
    } finally {
      await harness.close();
      fetchSpy.mockRestore();
    }
  });

  it('serializes a temporary title-generation close against a public resume', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-v2-');
    tempDirs.push(homeDir);
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));
    const titleBaseUrl = 'https://api.example.test/coding/v1';
    const titleOAuthRef = resolveKimiCodeOAuthRef({ baseUrl: titleBaseUrl });
    await new FileTokenStorage(join(homeDir, 'credentials')).save(
      resolveKimiTokenStorageName({ oauthKey: titleOAuthRef.key }),
      {
        accessToken: 'test-access-token',
        refreshToken: 'test-refresh-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        scope: '',
        tokenType: 'Bearer',
        expiresIn: 3600,
      },
    );
    await writeFile(
      join(homeDir, 'config.toml'),
      `
default_model = "stub"

[experimental]
auto_session_title = true

[session_title]
model = "stub"

[providers.stub]
type = "openai"
base_url = "https://model.example.test/v1"
api_key = "stub"

[models.stub]
provider = "stub"
model = "stub"
max_context_size = 1000

[providers."managed:kimi-code"]
type = "kimi"
base_url = "${titleBaseUrl}"

[providers."managed:kimi-code".oauth]
storage = "file"
key = "${titleOAuthRef.key}"
`,
      'utf-8',
    );
    let markFetchStarted!: () => void;
    let resolveFetch!: (response: Response) => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    const fetchResponse = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://model.example.test/v1/chat/completions') {
        markFetchStarted();
        return fetchResponse;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const client = new SDKRpcClient({ homeDir, identity: TEST_IDENTITY });

    try {
      await client.createSession({ id: 'ses_title_race', workDir });
      await client.importContext({
        sessionId: 'ses_title_race',
        content: 'Generate a concise title for this session',
        source: "session 'source-session'",
      });
      await client.closeSession({ sessionId: 'ses_title_race' });

      // The cold session is temporarily resumed for generation; block its
      // cleanup close inside the will-close hooks so the public resume below
      // lands while the close is still in flight.
      const titlePromise = client.generateSessionTitle({ id: 'ses_title_race' });
      await fetchStarted;
      const sessionManager = client.engineAccessor.get(ISessionManager);
      const tempHandle = sessionManager.get('ses_title_race');
      expect(tempHandle).toBeDefined();
      let markCloseStarted!: () => void;
      let openCloseGate!: () => void;
      const closeStarted = new Promise<void>((resolve) => {
        markCloseStarted = resolve;
      });
      const closeGate = new Promise<void>((resolve) => {
        openCloseGate = resolve;
      });
      sessionManager.onWillCloseSession!((event) => {
        if (event.sessionId !== 'ses_title_race') return;
        markCloseStarted();
        event.waitUntil(closeGate);
      });

      resolveFetch(
        new Response([
          `data: ${JSON.stringify({ id: 'fixture-title', choices: [{ index: 0, delta: { role: 'assistant', content: 'Generated title' }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: 'fixture-title', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join(''), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
      );
      await closeStarted;

      // The resume must queue behind the in-flight close instead of merging
      // into the handle that is being torn down.
      const order: string[] = [];
      const resumePromise = client.resumeSession({ id: 'ses_title_race' }).then((summary) => {
        order.push('resumed');
        return summary;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(order).toEqual([]);

      openCloseGate();
      await expect(titlePromise).resolves.toBe('Generated title');
      const summary = await resumePromise;
      expect(summary.id).toBe('ses_title_race');
      expect(order).toEqual(['resumed']);

      // The resumed session is a fresh, fully usable scope — not the handle
      // the temporary path just tore down.
      await client.renameSession({ id: 'ses_title_race', title: 'Resumed title' });
      await expect
        .poll(
          async () =>
            (await client.listSessions({ workDir })).find((item) => item.id === 'ses_title_race')
              ?.title,
          { interval: 50, timeout: 4000 },
        )
        .toBe('Resumed title');
    } finally {
      await client.close();
      fetchSpy.mockRestore();
    }
  });

  it('re-resumes a fresh session facade while the public close is in flight', async () => {
    const { harness } = await makeHarness();
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));

    try {
      const session = await harness.createSession({ id: 'ses_resume_race', workDir });
      // close() flips `isClosed` synchronously; the engine close settles
      // asynchronously. The public resume must not hand back the closing
      // facade — it queues behind the close and materializes a fresh one.
      const closing = session.close();
      const resumed = await harness.resumeSession({ id: 'ses_resume_race' });
      await closing;

      expect(resumed).not.toBe(session);
      expect(session.isClosed).toBe(true);
      expect(resumed.isClosed).toBe(false);
      expect(resumed.getResumeState()).toBeTruthy();
      // The stale facade's late onClose must not evict the live session.
      expect(harness.getSession('ses_resume_race')).toBe(resumed);
    } finally {
      await harness.close();
    }
  });

  it('rejects one of two concurrent creates with the same explicit session id', async () => {
    const { harness } = await makeHarness();
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));

    try {
      const [first, second] = await Promise.allSettled([
        harness.createSession({ id: 'ses_same_id', workDir }),
        harness.createSession({ id: 'ses_same_id', workDir }),
      ]);

      const outcomes = [first, second].map((result) => result.status);
      expect(outcomes.toSorted()).toEqual(['fulfilled', 'rejected']);
      const rejection = [first, second].find((result) => result.status === 'rejected');
      expect((rejection as PromiseRejectedResult).reason).toMatchObject({
        code: 'session.already_exists',
      });
      await expect(harness.resumeSession({ id: 'ses_same_id' })).resolves.toMatchObject({
        id: 'ses_same_id',
      });
    } finally {
      await harness.close();
    }
  });

  it('coalesces concurrent public resumes onto one session facade', async () => {
    const { harness } = await makeHarness();
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));

    try {
      const session = await harness.createSession({ id: 'ses_coalesce', workDir });
      await session.close();

      const [first, second] = await Promise.all([
        harness.resumeSession({ id: 'ses_coalesce' }),
        harness.resumeSession({ id: 'ses_coalesce' }),
      ]);

      // One engine handle, one facade: a later close on either reference
      // must not strand a second live facade over the same handle.
      expect(first).toBe(second);
      expect(harness.getSession('ses_coalesce')).toBe(first);
    } finally {
      await harness.close();
    }
  });

  it('does not coalesce resumes with different options onto one facade', async () => {
    const { harness } = await makeHarness();
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));

    try {
      const session = await harness.createSession({ id: 'ses_no_coalesce', workDir });
      await session.close();

      const [plain, withReplay] = await Promise.all([
        harness.resumeSession({ id: 'ses_no_coalesce' }),
        harness.resumeSession({ id: 'ses_no_coalesce', replayTurnLimit: 3 }),
      ]);

      // Different options must not be silently dropped onto the first
      // caller's facade — each gets its own resume.
      expect(plain).not.toBe(withReplay);
    } finally {
      await harness.close();
    }
  });

  it('reports the title state in the resumed summary', async () => {
    const { harness } = await makeHarness();
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));

    try {
      const session = await harness.createSession({ id: 'ses_title_kind', workDir });
      await harness.renameSession({ id: session.id, title: '我的标题' });

      // The resumed summary is read off the live metadata document, so it
      // carries the canonical title state; the list path (index projection)
      // intentionally does not.
      await session.close();
      const resumed = await harness.resumeSession({ id: session.id });
      expect(resumed.summary?.titleKind).toBe('custom');
    } finally {
      await harness.close();
    }
  });

  it('serves listWorkspaceSkills through the engineAccessor escape hatch', async () => {
    const { harness, homeDir } = await makeHarness();
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));
    await writeSkill(join(homeDir, 'skills', 'demo-user-skill'), 'demo-user-skill');
    await writeSkill(join(workDir, '.kiki', 'skills', 'demo-project-skill'), 'demo-project-skill');
    try {
      const skills = await harness.listWorkspaceSkills(workDir);
      const byName = new Map(skills.map((skill) => [skill.name, skill]));
      expect(byName.get('demo-user-skill')).toMatchObject({
        description: 'Skill demo-user-skill for the escape-hatch test',
        source: 'user',
      });
      expect(byName.get('demo-project-skill')).toMatchObject({
        description: 'Skill demo-project-skill for the escape-hatch test',
        source: 'project',
      });
    } finally {
      await harness.close();
    }
  });

  it('honors skillDirs (explicit dirs) over default user / project discovery', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-v2-');
    tempDirs.push(homeDir);
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));
    const explicitBase = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-explicit-'));
    tempDirs.push(explicitBase);
    const explicitDir = join(explicitBase, 'skills');
    await writeSkill(join(homeDir, 'skills', 'demo-user-skill'), 'demo-user-skill');
    await writeSkill(join(workDir, '.kiki', 'skills', 'demo-project-skill'), 'demo-project-skill');
    await writeSkill(join(explicitDir, 'demo-explicit-skill'), 'demo-explicit-skill');
    const harness = createKimiHarness({
      homeDir,
      identity: TEST_IDENTITY,
      skillDirs: [explicitDir],
    });
    try {
      const skills = await harness.listWorkspaceSkills(workDir);
      const byName = new Map(skills.map((skill) => [skill.name, skill]));
      expect(byName.get('demo-explicit-skill')).toMatchObject({
        description: 'Skill demo-explicit-skill for the escape-hatch test',
        source: 'user',
      });
      expect(byName.has('demo-user-skill')).toBe(false);
      expect(byName.has('demo-project-skill')).toBe(false);

      // The session skill catalog (the Skill tool's listing) goes through the
      // seeded engine runtime options, so it sees the same explicit source.
      const session = await harness.createSession({ workDir });
      const sessionNames = new Set((await session.listSkills()).map((skill) => skill.name));
      expect(sessionNames.has('demo-explicit-skill')).toBe(true);
      expect(sessionNames.has('demo-user-skill')).toBe(false);
      expect(sessionNames.has('demo-project-skill')).toBe(false);
      await session.close();
    } finally {
      await harness.close();
    }
  });

  it('serves the plugin catalog from the v2 engine on an empty home', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-v2-');
    tempDirs.push(homeDir);
    const rpc = new SDKRpcClient({ homeDir, identity: TEST_IDENTITY });
    try {
      expect(await rpc.listPlugins()).toEqual([]);
      expect(await rpc.reloadPlugins()).toEqual({ added: [], removed: [], errors: [] });
      await expect(rpc.getPluginInfo('missing-plugin')).rejects.toThrow();
    } finally {
      await rpc.close();
    }
  });

  it('persists removeProvider as one atomic cascade (providers, models, defaults)', async () => {
    const { harness } = await makeHarness();
    try {
      await harness.setConfig({
        providers: {
          a: { type: 'openai', baseUrl: 'https://a.example.test/v1', apiKey: 'sk-a' },
          b: { type: 'openai', baseUrl: 'https://b.example.test/v1', apiKey: 'sk-b' },
        },
        models: {
          'a/m1': { provider: 'a', model: 'm1', maxContextSize: 100 },
          'b/m1': { provider: 'b', model: 'm1', maxContextSize: 100 },
        },
        defaultModel: 'b/m1',
        defaultProvider: 'b',
      });
      const next = await harness.removeProvider('b');
      expect(next.providers['b']).toBeUndefined();
      expect(next.providers['a']).toBeDefined();
      expect(next.models?.['b/m1']).toBeUndefined();
      expect(next.models?.['a/m1']).toBeDefined();
      expect(next.defaultModel).toBeUndefined();
      expect(next.defaultProvider).toBeUndefined();
      // A fresh read from disk sees the same state — the cascade landed as a
      // single atomic write, never a halfway-removed intermediate.
      const reread = await harness.getConfig({ reload: true });
      expect(reread.providers['b']).toBeUndefined();
      expect(reread.models?.['b/m1']).toBeUndefined();
      expect(reread.defaultModel).toBeUndefined();
      expect(reread.defaultProvider).toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  it('replaces config sections atomically and clears undefined sections', async () => {
    const { harness } = await makeHarness();
    try {
      expect(harness.supportsAtomicSectionReplace()).toBe(true);
      await harness.setConfig({
        providers: { a: { type: 'openai', baseUrl: 'https://a.example.test/v1', apiKey: 'sk-a' } },
        models: { 'a/m1': { provider: 'a', model: 'm1', maxContextSize: 100 } },
        defaultModel: 'a/m1',
      });
      await harness.replaceConfigSections({ defaultModel: undefined });
      const next = await harness.getConfig({ reload: true });
      expect(next.defaultModel).toBeUndefined();
      // Sections absent from the write stay untouched.
      expect(next.providers['a']).toBeDefined();
      expect(next.models?.['a/m1']).toBeDefined();
    } finally {
      await harness.close();
    }
  });

  it('resumes archived sessions through the facade without unarchiving or losing metadata', async () => {
    const homeDir = await makePrivateHome('kiki-sdk-resume-home-');
    const workDir = await mkdtemp(join(tmpdir(), 'kiki-sdk-resume-work-'));
    tempDirs.push(homeDir, workDir);
    await mkdir(join(workDir, '.git'));
    const client = new SDKRpcClient({ homeDir, identity: TEST_IDENTITY });
    const id = 'ses_archived_resume';
    try {
      await client.createSession({ id, workDir, metadata: { label: 'keep' } });
      await client.engineAccessor.get(ISessionManager).archive(id);
      expect(getLiveSessionById(client.engineAccessor, id)).toBeUndefined();
      const resumed = await client.resumeSession({ id, includeSubagents: true, replayTurnLimit: 3 });
      expect(resumed).toMatchObject({ id, metadata: { label: 'keep' } });
      const live = getLiveSessionById(client.engineAccessor, id);
      expect(live).toBeDefined();
      expect((await live!.accessor.get(ISessionMetadata).read()).archived).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('deleteSession removes a session and rejects a missing id with session_not_found', async () => {
    const { harness, homeDir } = await makeHarness();
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));
    try {
      const session = await harness.createSession({ workDir });
      await harness.deleteSession(session.id);
      await expect(harness.resumeSession({ id: session.id })).rejects.toMatchObject({
        code: ErrorCodes.SESSION_NOT_FOUND,
      });
      expect(await sessionDirExists(homeDir, session.id)).toBe(false);
      await expect(harness.deleteSession('session_missing')).rejects.toMatchObject({
        code: ErrorCodes.SESSION_NOT_FOUND,
      });
    } finally {
      await harness.close();
    }
  });

  it('serves getTodos from the live session todo state', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-v2-');
    tempDirs.push(homeDir);
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));
    const client = new SDKRpcClient({ homeDir, identity: TEST_IDENTITY });
    try {
      await client.createSession({ id: 'ses_todos', workDir });
      expect(await client.getTodos({ sessionId: 'ses_todos' })).toEqual([]);

      const handle = getLiveSessionById(client.engineAccessor, 'ses_todos');
      expect(handle).toBeDefined();
      await handle!.accessor.get(IAgentLifecycleService).create({ agentId: 'main' });
      handle!.accessor.get(ISessionTodoService).setTodos([
        { title: 'write tests', status: 'in_progress' },
        { title: 'ship it', status: 'pending' },
      ]);

      expect(await client.getTodos({ sessionId: 'ses_todos' })).toEqual([
        { title: 'write tests', status: 'in_progress' },
        { title: 'ship it', status: 'pending' },
      ]);

      const served = await client.getTodos({ sessionId: 'ses_todos' });
      const stored = handle!.accessor.get(ISessionTodoService).getTodos();
      expect(served).not.toBe(stored);
      expect(served[0]).not.toBe(stored[0]);

      const child = await handle!.accessor.get(IAgentLifecycleService).create({
        agentId: 'todo-child',
      });
      handle!.accessor.get(ISessionTodoService).setTodos(
        [{ title: 'child-only', status: 'done' }],
        child.id,
      );
      await expect(
        client.withInteractiveAgent(child.id, () =>
          client.getTodos({ sessionId: 'ses_todos' }),
        ),
      ).resolves.toEqual([{ title: 'child-only', status: 'done' }]);
      await expect(client.getTodos({ sessionId: 'ses_todos' })).resolves.toEqual([
        { title: 'write tests', status: 'in_progress' },
        { title: 'ship it', status: 'pending' },
      ]);
      await expect(client.getTodos({ sessionId: 'ses_missing' })).rejects.toMatchObject({
        code: ErrorCodes.SESSION_NOT_FOUND,
      });
    } finally {
      await client.close();
    }
  });
});

describe('SDKRpcClient workspace trust', () => {
  it('reports an untrusted workspace with the project MCP servers it gates', async () => {
    const { harness } = await makeHarness();
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));
    await writeFile(
      join(workDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'root-server': {
            command: 'root-cmd',
            args: ['--safe'],
            cwd: '/tmp/root',
            env: { SECRET: 'hidden' },
          },
          'http-server': {
            transport: 'http',
            url: 'https://example.test/mcp',
            headers: { Authorization: 'Bearer hidden' },
            bearerTokenEnvVar: 'TOKEN',
          },
        },
      }),
      'utf-8',
    );
    await mkdir(join(workDir, '.kiki'), { recursive: true });
    await writeFile(
      join(workDir, '.kiki', 'mcp.json'),
      JSON.stringify({ mcpServers: { 'nested-server': { command: 'nested-cmd' } } }),
      'utf-8',
    );
    try {
      const info = await harness.getWorkspaceTrustInfo(workDir);
      expect(info.trusted).toBe(false);
      expect(info.gatedMcpServers).toEqual([
        { name: 'http-server', transport: 'http', url: 'https://example.test/mcp', origin: join(workDir, '.mcp.json').replaceAll('\\', '/') },
        { name: 'nested-server', transport: 'stdio', command: 'nested-cmd', origin: join(workDir, '.kiki', 'mcp.json').replaceAll('\\', '/') },
        {
          name: 'root-server',
          transport: 'stdio',
          command: 'root-cmd',
          args: ['--safe'],
          // The engine's config loader hands back a host-absolute cwd, which on
          // Windows means the declared root-relative path gains a drive letter.
          cwd: resolve(workDir, '/tmp/root').replaceAll('\\', '/'),
          origin: join(workDir, '.mcp.json').replaceAll('\\', '/'),
        },
      ]);
      const serialized = JSON.stringify(info);
      expect(serialized).not.toContain('hidden');
      expect(serialized).not.toContain('SECRET');
      expect(serialized).not.toContain('TOKEN');
    } finally {
      await harness.close();
    }
  });

  it('degrades the gated-server list to empty on an invalid project mcp.json', async () => {
    const { harness } = await makeHarness();
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));
    await writeFile(join(workDir, '.mcp.json'), '{not json', 'utf-8');
    try {
      const info = await harness.getWorkspaceTrustInfo(workDir);
      expect(info).toMatchObject({ trusted: false, gatedMcpServers: [] });
      expect(info.warnings).toEqual([expect.stringContaining('Could not inspect MCP configuration')]);
    } finally {
      await harness.close();
    }
  });

  it('trustWorkspace flips the state and persists the marker in the kimi home', async () => {
    const { harness, homeDir } = await makeHarness();
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));
    try {
      await harness.trustWorkspace(workDir);
      expect(await harness.getWorkspaceTrustInfo(workDir)).toEqual({
        trusted: true,
        gatedMcpServers: [],
      });
      // The trust marker lives in the kimi home, never in the checkout.
      const markers = await readdir(join(homeDir, 'workspace-trust'));
      expect(markers.length).toBe(1);
      expect(await readdir(workDir)).not.toContain('workspace-trust');
    } finally {
      await harness.close();
    }
  });
});

describe('SDKRpcClient createSession profile binding', () => {
  it('applies create-time thinking and permission without a model source', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-v2-');
    tempDirs.push(homeDir);
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });
    try {
      const session = await harness.createSession({
        id: 'ses_thinking_permission_no_model',
        workDir,
        thinking: 'low',
        permission: 'auto',
      });
      await expect(session.getStatus()).resolves.toMatchObject({
        thinkingEffort: 'low',
        permission: 'auto',
      });
      expect(await sessionDirExists(homeDir, session.id)).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('binds a named agent profile when a default model is configured', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-v2-');
    tempDirs.push(homeDir);
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));
    await writeFile(
      join(homeDir, 'config.toml'),
      `
default_model = "kimi-test-model"

[providers.local]
type = "kimi"
base_url = "https://example.test/v1"
api_key = "sk-test"

[models."kimi-test-model"]
provider = "local"
model = "kimi-test-model"
max_context_size = 1000
`,
      'utf-8',
    );
    const agentDir = join(workDir, '.kiki', 'agents');
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, 'reviewer.md'),
      '---\nname: reviewer\ndescription: Reviews code.\nallowed_subagents:\n  - explore\n---\n\nReview the requested change.\n',
      'utf-8',
    );
    const client = new SDKRpcClient({ homeDir, identity: TEST_IDENTITY });
    try {
      await client.createSession({
        id: 'ses_named_profile',
        workDir,
        agentProfile: 'reviewer',
      });
      const handle = getLiveSessionById(client.engineAccessor, 'ses_named_profile');
      const main = handle?.accessor.get(IAgentLifecycleService).get('main');
      expect(main?.accessor.get(IAgentProfileService).data()).toMatchObject({
        profileName: 'reviewer',
        modelAlias: 'kimi-test-model',
      });
    } finally {
      await client.close();
    }
  });

  it('does not persist a session when the requested agent profile is missing', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-v2-');
    tempDirs.push(homeDir);
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });
    try {
      await expect(
        harness.createSession({
          id: 'ses_missing_profile',
          workDir,
          agentProfile: 'missing-agent',
        }),
      ).rejects.toMatchObject({
        name: 'KimiError',
        code: 'agent.not_found',
      });
      expect(await sessionDirExists(homeDir, 'ses_missing_profile')).toBe(false);
    } finally {
      await harness.close();
    }
  });
});

describe('foldAgentWireReplay', () => {
  async function foldRecords(records: readonly object[]) {
    const dir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-fold-'));
    tempDirs.push(dir);
    const wirePath = join(dir, 'wire.jsonl');
    await writeFile(
      wirePath,
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
      'utf-8',
    );
    return foldAgentWireReplay(wirePath);
  }

  const message = (role: 'user' | 'assistant', text: string, origin?: object) => ({
    role,
    content: [{ type: 'text', text }],
    toolCalls: [],
    ...(origin === undefined ? {} : { origin }),
  });

  it('folds a journal into v1 replay records and the tool store', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-fold-'));
    tempDirs.push(dir);
    const wirePath = join(dir, 'wire.jsonl');
    const records = [
      { type: 'metadata', protocol_version: '1.5', created_at: 1000 },
      {
        type: 'context.append_message',
        message: { role: 'user', content: [{ type: 'text', text: 'hello' }], toolCalls: [] },
        time: 1001,
      },
      { type: 'permission.set_mode', mode: 'auto', time: 1002 },
      {
        type: 'tools.update_store',
        key: 'todo',
        value: [{ title: 'old', status: 'done' }],
        time: 1003,
      },
      {
        type: 'tools.update_store',
        key: 'todo',
        value: [{ title: 'new', status: 'pending' }],
        time: 1004,
      },
      // A v2-only op the v1 restore switch does not know: ignored.
      { type: 'profile.bind', profileName: 'agent', systemPrompt: 'x', thinkingEffort: 'off', disallowedTools: [], time: 1005 },
    ];
    await writeFile(wirePath, records.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf-8');
    const folded = await foldAgentWireReplay(wirePath);
    expect(folded.replay).toEqual([
      {
        type: 'message',
        message: { role: 'user', content: [{ type: 'text', text: 'hello' }], toolCalls: [] },
        time: 1001,
      },
      { type: 'permission_updated', mode: 'auto', time: 1002 },
    ]);
    // Last write wins per store key.
    expect(folded.toolStore).toEqual({ todo: [{ title: 'new', status: 'pending' }] });
  });

  it('folds a modern partial compaction and filters injected tail messages', async () => {
    const folded = await foldRecords([
      { type: 'metadata', protocol_version: '1.5', created_at: 1000 },
      { type: 'context.append_message', message: message('user', 'old user'), time: 1001 },
      { type: 'context.append_message', message: message('assistant', 'old assistant'), time: 1002 },
      { type: 'context.append_message', message: message('user', 'recent user'), time: 1003 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', uuid: 's1' }, time: 1004 },
      {
        type: 'context.append_loop_event',
        event: { type: 'tool.call', stepUuid: 's1', toolCallId: 'c1', name: 'Read' },
        time: 1005,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'tool.result', toolCallId: 'c1', result: { output: 'done' } },
        time: 1006,
      },
      { type: 'context.append_loop_event', event: { type: 'step.end', uuid: 's1' }, time: 1007 },
      {
        type: 'context.append_message',
        message: message('user', 'stale reminder', { kind: 'injection', variant: 'test' }),
        time: 1008,
      },
      { type: 'full_compaction.begin', source: 'auto', time: 1009 },
      {
        type: 'context.apply_compaction',
        summary: 'summary',
        contextSummary: 'prefixed summary',
        compactedCount: 2,
        tokensBefore: 100,
        tokensAfter: 20,
        keptUserMessageCount: 1,
        time: 1010,
      },
    ]);

    expect(
      folded.replay
        .filter((record) => record.type === 'message')
        .map((record) => record.message.role),
    ).toEqual(['user', 'assistant', 'user', 'assistant', 'tool']);
    expect(
      folded.replay
        .filter((record) => record.type === 'message')
        .map((record) => record.message.content[0])
        .filter((part) => part?.type === 'text')
        .map((part) => part.text),
    ).not.toContain('stale reminder');
    expect(folded.replay.at(-1)).toMatchObject({
      type: 'compaction',
      result: { compactedCount: 2, contextSummary: 'prefixed summary' },
    });
  });

  it('undo removes a modern partial assistant and tool tail from replay', async () => {
    const folded = await foldRecords([
      { type: 'metadata', protocol_version: '1.5', created_at: 1000 },
      { type: 'context.append_message', message: message('user', 'old user'), time: 1001 },
      { type: 'context.append_message', message: message('assistant', 'old assistant'), time: 1002 },
      { type: 'context.append_message', message: message('user', 'recent user'), time: 1003 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', uuid: 's1' }, time: 1004 },
      {
        type: 'context.append_loop_event',
        event: { type: 'tool.call', stepUuid: 's1', toolCallId: 'c1', name: 'Read' },
        time: 1005,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'tool.result', toolCallId: 'c1', result: { output: 'done' } },
        time: 1006,
      },
      { type: 'context.append_loop_event', event: { type: 'step.end', uuid: 's1' }, time: 1007 },
      { type: 'full_compaction.begin', source: 'auto', time: 1008 },
      {
        type: 'context.apply_compaction',
        summary: 'summary',
        contextSummary: 'prefixed summary',
        compactedCount: 2,
        tokensBefore: 100,
        tokensAfter: 20,
        keptUserMessageCount: 1,
        time: 1009,
      },
      { type: 'context.undo', count: 1, time: 1010 },
    ]);

    expect(
      folded.replay
        .filter((record) => record.type === 'message')
        .map((record) => record.message.role),
    ).toEqual(['user', 'assistant']);
    expect(folded.replay.at(-1)).toMatchObject({
      type: 'compaction',
      result: { compactedCount: 2 },
    });
  });

  it('keeps full modern and legacy compaction records as undo boundaries', async () => {
    const modern = await foldRecords([
      { type: 'metadata', protocol_version: '1.5', created_at: 1000 },
      { type: 'context.append_message', message: message('user', 'modern user'), time: 1001 },
      { type: 'context.append_message', message: message('assistant', 'modern answer'), time: 1002 },
      { type: 'full_compaction.begin', source: 'manual', time: 1003 },
      {
        type: 'context.apply_compaction',
        summary: 'modern summary',
        contextSummary: 'prefixed modern summary',
        compactedCount: 2,
        tokensBefore: 100,
        tokensAfter: 20,
        keptUserMessageCount: 1,
        time: 1004,
      },
      { type: 'context.undo', count: 1, time: 1005 },
    ]);
    const legacy = await foldRecords([
      { type: 'metadata', protocol_version: '1.5', created_at: 1000 },
      { type: 'context.append_message', message: message('user', 'legacy user'), time: 1001 },
      { type: 'context.append_message', message: message('assistant', 'legacy answer'), time: 1002 },
      { type: 'full_compaction.begin', source: 'manual', time: 1003 },
      {
        type: 'context.apply_compaction',
        count: 2,
        summary: message('assistant', 'legacy summary', { kind: 'compaction_summary' }),
        tokensBefore: 100,
        tokensAfter: 20,
        time: 1004,
      },
      { type: 'context.undo', count: 1, time: 1005 },
    ]);

    expect(modern.replay.filter((record) => record.type === 'message')).toHaveLength(2);
    expect(legacy.replay.filter((record) => record.type === 'message')).toHaveLength(2);
    expect(modern.replay.at(-1)?.type).toBe('compaction');
    expect(legacy.replay.at(-1)?.type).toBe('compaction');
  });

  it('degrades to an empty fold on a missing or corrupt journal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-fold-'));
    tempDirs.push(dir);
    const empty = { replay: [], toolStore: {} };
    await expect(foldAgentWireReplay(join(dir, 'missing.jsonl'))).resolves.toEqual(empty);
    const emptyFile = join(dir, 'empty.jsonl');
    await writeFile(emptyFile, '', 'utf-8');
    await expect(foldAgentWireReplay(emptyFile)).resolves.toEqual(empty);
    const corrupt = join(dir, 'corrupt.jsonl');
    await writeFile(
      corrupt,
      '{"type":"metadata","protocol_version":"1.5","created_at":1}\n{not json\n{"type":"permission.set_mode","mode":"auto"}\n',
      'utf-8',
    );
    await expect(foldAgentWireReplay(corrupt)).resolves.toEqual(empty);
    // A truncated TAIL line is tolerated: everything before it still folds.
    const truncatedTail = join(dir, 'truncated.jsonl');
    await writeFile(
      truncatedTail,
      '{"type":"metadata","protocol_version":"1.5","created_at":1}\n{"type":"permission.set_mode","mode":"auto","time":2}\n{"type":"context.append_messa',
      'utf-8',
    );
    const folded = await foldAgentWireReplay(truncatedTail);
    expect(folded.replay).toEqual([{ type: 'permission_updated', mode: 'auto', time: 2 }]);
  });
});

describe('SDKRpcClient engine telemetry', () => {
  it('forwards engine-side events to the host-supplied telemetry client', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-v2-tel-');
    tempDirs.push(homeDir);
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-v2-tel-work-'));
    tempDirs.push(workDir);
    await mkdir(join(workDir, '.git'));
    const records: TelemetryRecord[] = [];
    const harness = createKimiHarness({
      homeDir,
      identity: TEST_IDENTITY,
      telemetry: recordingTelemetry(records),
    });
    try {
      const session = await harness.createSession({ workDir });
      await session.setPermission('yolo');
      expect(records.some((record) => record.event === 'yolo_toggle')).toBe(true);
      await session.close();
    } finally {
      await harness.close();
    }
  });

});

describe('removeProviderFromConfig', () => {
  it('drops the provider, its models and dangling default pointers without mutating the input', () => {
    const config = {
      providers: {
        a: { type: 'openai', baseUrl: 'https://a.example.test/v1' },
        b: { type: 'openai', baseUrl: 'https://b.example.test/v1' },
      },
      models: {
        'a/m1': { provider: 'a', model: 'm1', maxContextSize: 100 },
        'b/m1': { provider: 'b', model: 'm1', maxContextSize: 100 },
        'my-b': { provider: 'b', model: 'm1', maxContextSize: 100 },
      },
      defaultModel: 'my-b',
      defaultProvider: 'b',
    } as unknown as KimiConfig;

    const next = removeProviderFromConfig(config, 'b');

    expect(Object.keys(next.providers)).toEqual(['a']);
    expect(Object.keys(next.models ?? {})).toEqual(['a/m1']);
    expect(next.defaultModel).toBeUndefined();
    expect(next.defaultProvider).toBeUndefined();
    // The input config is left untouched (the staging host threads the copy).
    expect(config.providers['b']).toBeDefined();
    expect(config.models?.['b/m1']).toBeDefined();
    expect(config.defaultModel).toBe('my-b');
  });

  it('keeps the default pointers when they do not dangle', () => {
    const config = {
      providers: {
        a: { type: 'openai' },
        b: { type: 'openai' },
      },
      models: {
        'a/m1': { provider: 'a', model: 'm1', maxContextSize: 100 },
        'b/m1': { provider: 'b', model: 'm1', maxContextSize: 100 },
      },
      defaultModel: 'a/m1',
      defaultProvider: 'a',
    } as unknown as KimiConfig;

    const next = removeProviderFromConfig(config, 'b');

    expect(Object.keys(next.providers)).toEqual(['a']);
    expect(Object.keys(next.models ?? {})).toEqual(['a/m1']);
    expect(next.defaultModel).toBe('a/m1');
    expect(next.defaultProvider).toBe('a');
  });
});

describe('mailbox cleanup shutdown ordering', () => {
  it('createPrintClient drains in-flight session-deletion mailbox discard before closing mailbox store', async () => {
    const homeDir = await makePrivateHome('kimi-print-mailbox-drain-');
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-print-mailbox-work-'));
    tempDirs.push(homeDir, workDir);

    const unexpected: unknown[] = [];
    const removeUnexpected = addUnexpectedErrorListener((error) => unexpected.push(error));
    const order: string[] = [];
    const cleanupShutdownArgs: unknown[] = [];

    const origThreadShutdown = ThreadCommunicationService.prototype.shutdown;
    const origCleanupShutdown = AgentCollaborationMailboxCleanup.prototype.shutdown;
    const origListPendingTargets = RuntimeThreadMailboxStore.prototype.listPendingTargets;
    const origMailboxClose = RuntimeThreadMailboxStore.prototype.close;
    const origRuntimeClose = HomeRuntimeHostService.prototype.close;

    const threadShutdownSpy = vi
      .spyOn(ThreadCommunicationService.prototype, 'shutdown')
      .mockImplementation(function (this: ThreadCommunicationService) {
        order.push('threadCommunication.shutdown');
        return origThreadShutdown.call(this);
      });
    const cleanupShutdownSpy = vi
      .spyOn(AgentCollaborationMailboxCleanup.prototype, 'shutdown')
      .mockImplementation(function (this: AgentCollaborationMailboxCleanup, options) {
        if (!order.includes('mailboxCleanup.shutdown')) {
          order.push('mailboxCleanup.shutdown');
          cleanupShutdownArgs.push(options);
        }
        return origCleanupShutdown.call(this, options);
      });
    const listPendingTargetsSpy = vi
      .spyOn(RuntimeThreadMailboxStore.prototype, 'listPendingTargets')
      .mockImplementation(async function (this: RuntimeThreadMailboxStore, options) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        const targets = await origListPendingTargets.call(this, options);
        order.push('listPendingTargets:done');
        return targets;
      });
    const mailboxCloseSpy = vi
      .spyOn(RuntimeThreadMailboxStore.prototype, 'close')
      .mockImplementation(function (this: RuntimeThreadMailboxStore) {
        order.push('mailbox.close');
        return origMailboxClose.call(this);
      });
    const runtimeCloseSpy = vi
      .spyOn(HomeRuntimeHostService.prototype, 'close')
      .mockImplementation(function (this: HomeRuntimeHostService) {
        order.push('homeRuntime.close');
        return origRuntimeClose.call(this);
      });

    let host: Awaited<ReturnType<typeof createPrintClient>> | undefined;
    try {
      host = await createPrintClient({ homeDir, clientIdentity: TEST_IDENTITY });
      const created = await host.klient.global.sessions.create({ workDir, ephemeral: true });
      await host.klient.session(created.id).delete();
      await host.dispose();
      host = undefined;
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(unexpected).toEqual([]);
      expect(cleanupShutdownArgs).toEqual([expect.objectContaining({ timeoutMs: expect.any(Number) })]);
      expect(order).toEqual([
        'threadCommunication.shutdown',
        'mailboxCleanup.shutdown',
        'listPendingTargets:done',
        'mailbox.close',
        'homeRuntime.close',
      ]);
    } finally {
      await host?.dispose();
      removeUnexpected();
      threadShutdownSpy.mockRestore();
      cleanupShutdownSpy.mockRestore();
      listPendingTargetsSpy.mockRestore();
      mailboxCloseSpy.mockRestore();
      runtimeCloseSpy.mockRestore();
    }
  });

  it('createPrintClient cancels stalled mailbox discard on timeout and still closes mailbox and runtime without unexpected errors', async () => {
    const homeDir = await makePrivateHome('kimi-print-mailbox-timeout-');
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-print-mailbox-timeout-work-'));
    tempDirs.push(homeDir, workDir);

    const unexpected: unknown[] = [];
    const removeUnexpected = addUnexpectedErrorListener((error) => unexpected.push(error));
    const order: string[] = [];
    let seenSignal: AbortSignal | undefined;
    let rejectOnMailboxClose: ((error: Error) => void) | undefined;

    const origThreadShutdown = ThreadCommunicationService.prototype.shutdown;
    const origCleanupShutdown = AgentCollaborationMailboxCleanup.prototype.shutdown;
    const origMailboxClose = RuntimeThreadMailboxStore.prototype.close;
    const origRuntimeClose = HomeRuntimeHostService.prototype.close;

    const threadShutdownSpy = vi
      .spyOn(ThreadCommunicationService.prototype, 'shutdown')
      .mockImplementation(function (this: ThreadCommunicationService) {
        order.push('threadCommunication.shutdown');
        return origThreadShutdown.call(this);
      });
    const cleanupShutdownSpy = vi
      .spyOn(AgentCollaborationMailboxCleanup.prototype, 'shutdown')
      .mockImplementation(function (this: AgentCollaborationMailboxCleanup, options) {
        if (!order.includes('mailboxCleanup.shutdown')) {
          order.push('mailboxCleanup.shutdown');
        }
        return origCleanupShutdown.call(this, options);
      });
    const listPendingTargetsSpy = vi
      .spyOn(RuntimeThreadMailboxStore.prototype, 'listPendingTargets')
      .mockImplementation(function (this: RuntimeThreadMailboxStore, options) {
        seenSignal = options?.signal;
        return new Promise((_resolve, reject) => {
          rejectOnMailboxClose = reject;
          const onAbort = () => {
            order.push('discard:aborted');
            reject(seenSignal?.reason instanceof Error ? seenSignal.reason : new Error('aborted'));
          };
          if (seenSignal?.aborted) {
            onAbort();
            return;
          }
          seenSignal?.addEventListener('abort', onAbort, { once: true });
        });
      });
    const mailboxCloseSpy = vi
      .spyOn(RuntimeThreadMailboxStore.prototype, 'close')
      .mockImplementation(function (this: RuntimeThreadMailboxStore) {
        order.push('mailbox.close');
        rejectOnMailboxClose?.(new Error('Thread mailbox store is closed.'));
        return origMailboxClose.call(this);
      });
    const runtimeCloseSpy = vi
      .spyOn(HomeRuntimeHostService.prototype, 'close')
      .mockImplementation(function (this: HomeRuntimeHostService) {
        order.push('homeRuntime.close');
        return origRuntimeClose.call(this);
      });

    let host: Awaited<ReturnType<typeof createPrintClient>> | undefined;
    try {
      host = await createPrintClient({ homeDir, clientIdentity: TEST_IDENTITY });
      const created = await host.klient.global.sessions.create({ workDir, ephemeral: true });
      await host.klient.session(created.id).delete();
      await host.dispose();
      host = undefined;
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(seenSignal?.aborted).toBe(true);
      expect(unexpected).toEqual([]);
      expect(order).toEqual([
        'threadCommunication.shutdown',
        'mailboxCleanup.shutdown',
        'discard:aborted',
        'mailbox.close',
        'homeRuntime.close',
      ]);
    } finally {
      await host?.dispose();
      removeUnexpected();
      threadShutdownSpy.mockRestore();
      cleanupShutdownSpy.mockRestore();
      listPendingTargetsSpy.mockRestore();
      mailboxCloseSpy.mockRestore();
      runtimeCloseSpy.mockRestore();
    }
  });

  it('SDKRpcClient.close() shuts down thread communication and drains mailbox cleanup before closing mailbox store', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-mailbox-drain-');
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-mailbox-work-'));
    tempDirs.push(homeDir, workDir);

    const unexpected: unknown[] = [];
    const removeUnexpected = addUnexpectedErrorListener((error) => unexpected.push(error));
    const client = new SDKRpcClient({ homeDir, identity: TEST_IDENTITY });
    const order: string[] = [];

    const threadService = client.engineAccessor.get(IThreadCommunicationService);
    const cleanup = client.engineAccessor.get(IAgentCollaborationMailboxCleanup);
    const mailbox = client.engineAccessor.get(IThreadMailboxStore);
    const runtime = client.engineAccessor.get(IHomeRuntimeService);

    const origThreadShutdown = threadService.shutdown.bind(threadService);
    const origCleanupShutdown = cleanup.shutdown.bind(cleanup);
    const origListPendingTargets = mailbox.listPendingTargets.bind(mailbox);
    const origMailboxClose = mailbox.close.bind(mailbox);
    const origRuntimeClose = runtime.close.bind(runtime);

    vi.spyOn(threadService, 'shutdown').mockImplementation(() => {
      order.push('threadCommunication.shutdown');
      return origThreadShutdown();
    });
    const cleanupShutdownSpy = vi.spyOn(cleanup, 'shutdown').mockImplementation((options) => {
      if (!order.includes('mailboxCleanup.shutdown')) {
        order.push('mailboxCleanup.shutdown');
      }
      return origCleanupShutdown(options);
    });
    vi.spyOn(mailbox, 'listPendingTargets').mockImplementation(async (options) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const targets = await origListPendingTargets(options);
      order.push('listPendingTargets:done');
      return targets;
    });
    vi.spyOn(mailbox, 'close').mockImplementation(() => {
      order.push('mailbox.close');
      return origMailboxClose();
    });
    vi.spyOn(runtime, 'close').mockImplementation(() => {
      order.push('homeRuntime.close');
      return origRuntimeClose();
    });

    let closed = false;
    try {
      const session = await client.createSession({ workDir });
      await client.deleteSession({ sessionId: session.id });
      await client.close();
      closed = true;
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(unexpected).toEqual([]);
      expect(cleanupShutdownSpy).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: expect.any(Number) }));
      expect(order).toEqual([
        'threadCommunication.shutdown',
        'mailboxCleanup.shutdown',
        'listPendingTargets:done',
        'mailbox.close',
        'homeRuntime.close',
      ]);
    } finally {
      if (!closed) await client.close();
      removeUnexpected();
    }
  });

  it('SDKRpcClient.close() cancels stalled mailbox discard on timeout and still closes mailbox and runtime without unexpected errors', async () => {
    const homeDir = await makePrivateHome('kimi-sdk-mailbox-timeout-');
    const workDir = await mkdtemp(join(tmpdir(), 'kimi-sdk-mailbox-timeout-work-'));
    tempDirs.push(homeDir, workDir);

    const unexpected: unknown[] = [];
    const removeUnexpected = addUnexpectedErrorListener((error) => unexpected.push(error));
    const client = new SDKRpcClient({ homeDir, identity: TEST_IDENTITY });
    const order: string[] = [];
    let seenSignal: AbortSignal | undefined;
    let rejectOnMailboxClose: ((error: Error) => void) | undefined;

    const threadService = client.engineAccessor.get(IThreadCommunicationService);
    const cleanup = client.engineAccessor.get(IAgentCollaborationMailboxCleanup);
    const mailbox = client.engineAccessor.get(IThreadMailboxStore);
    const runtime = client.engineAccessor.get(IHomeRuntimeService);

    const origThreadShutdown = threadService.shutdown.bind(threadService);
    const origCleanupShutdown = cleanup.shutdown.bind(cleanup);
    const origMailboxClose = mailbox.close.bind(mailbox);
    const origRuntimeClose = runtime.close.bind(runtime);

    vi.spyOn(threadService, 'shutdown').mockImplementation(() => {
      order.push('threadCommunication.shutdown');
      return origThreadShutdown();
    });
    vi.spyOn(cleanup, 'shutdown').mockImplementation((options) => {
      if (!order.includes('mailboxCleanup.shutdown')) {
        order.push('mailboxCleanup.shutdown');
      }
      return origCleanupShutdown(options);
    });
    vi.spyOn(mailbox, 'listPendingTargets').mockImplementation((options) => {
      seenSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        rejectOnMailboxClose = reject;
        const onAbort = () => {
          order.push('discard:aborted');
          reject(seenSignal?.reason instanceof Error ? seenSignal.reason : new Error('aborted'));
        };
        if (seenSignal?.aborted) {
          onAbort();
          return;
        }
        seenSignal?.addEventListener('abort', onAbort, { once: true });
      });
    });
    vi.spyOn(mailbox, 'close').mockImplementation(() => {
      order.push('mailbox.close');
      rejectOnMailboxClose?.(new Error('Thread mailbox store is closed.'));
      return origMailboxClose();
    });
    vi.spyOn(runtime, 'close').mockImplementation(() => {
      order.push('homeRuntime.close');
      return origRuntimeClose();
    });

    let closed = false;
    try {
      const session = await client.createSession({ workDir });
      await client.deleteSession({ sessionId: session.id });
      await client.close();
      closed = true;
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(seenSignal?.aborted).toBe(true);
      expect(unexpected).toEqual([]);
      expect(order).toEqual([
        'threadCommunication.shutdown',
        'mailboxCleanup.shutdown',
        'discard:aborted',
        'mailbox.close',
        'homeRuntime.close',
      ]);
    } finally {
      if (!closed) await client.close();
      removeUnexpected();
    }
  });
});

async function writeSkill(dir: string, name: string): Promise<void> {  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Skill ${name} for the escape-hatch test\n---\n\nBody of ${name}.\n`,
    'utf-8',
  );
}
