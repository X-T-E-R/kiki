import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, describe, expect, it } from 'vitest';
import type { UsageImportBundle } from '@kiki/protocol';
import { registerUsageSyncCommand } from '../../src/kiki/usage-sync';
import type { RemoteCommandRunner } from '../../src/kiki/remote-transport';

const STUB_SERVER = {
  url: 'http://127.0.0.1:41000',
  token: 'tok',
  homeDir: '/tmp/home',
  port: 41000,
  started: false,
  serverId: 'srv-1',
};

const BUNDLE: UsageImportBundle = {
  version: 1,
  source_id: 'srcbox',
  label: 'SrcBox',
  exported_at: 1000,
  session_count: 1,
  record_count: 2,
  total_tokens: 100,
  earliest_at: 10,
  latest_at: 20,
  pricing_overrides: {},
  ledger_gzip_base64: 'H4sIAAAAAAAAAysuLS5JLUktSrVSqOZS4irlykosSQ2uBABlP5o9KgAAAA==',
};

const SUMMARY = {
  source_id: 'srcbox',
  label: 'SrcBox',
  exported_at: 1000,
  imported_at: 2000,
  session_count: 1,
  record_count: 2,
  total_tokens: 100,
  earliest_at: 10,
  latest_at: 20,
  ledger_bytes: 512,
};

interface RequestCall {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

function harness(overrides: {
  readonly responder?: (call: RequestCall) => unknown;
  readonly runRemote?: RemoteCommandRunner;
} = {}) {
  const calls: RequestCall[] = [];
  const stdout: string[] = [];
  const program = new Command().exitOverride();
  registerUsageSyncCommand(program, {
    ensureServer: async () => STUB_SERVER as never,
    request: (async (_connection: unknown, method: string, path: string, body?: unknown) => {
      const call = { method, path, body };
      calls.push(call);
      if (overrides.responder !== undefined) return overrides.responder(call);
      if (path === '/api/usage/imports:export') return BUNDLE;
      if (path === '/api/usage/imports') return { sources: [] };
      return SUMMARY;
    }) as never,
    runRemote: overrides.runRemote,
    stdout: { write: (chunk: string) => stdout.push(chunk) },
  });
  return { program, calls, stdout };
}

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).toReversed()) await close(); });

async function tempBundleFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kiki-usage-sync-test-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, 'bundle.json');
  await writeFile(path, JSON.stringify(BUNDLE));
  return path;
}

describe('kiki usage sync CLI', () => {
  it('exports with selection filters mapped onto the export query contract', async () => {
    const { program, calls, stdout } = harness();
    await program.parseAsync([
      'node', 'kiki', 'usage', 'sync', 'export',
      '--source-id', 'srcbox', '--label', 'SrcBox',
      '--workspace-id', 'ws-a', '--workspace-id', 'ws-b',
      '--session-id', 'live-1',
      '--target-workspace', 'Combined',
      '--since', '100', '--until', '200',
      '--anonymize-workspaces',
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.path).toBe('/api/usage/imports:export');
    expect(calls[0]?.body).toEqual({
      source_id: 'srcbox',
      label: 'SrcBox',
      anonymize_workspaces: true,
      start_at: 100,
      end_at: 200,
      workspace_ids: ['ws-a', 'ws-b'],
      session_ids: ['live-1'],
      target_workspace_label: 'Combined',
    });
    expect(JSON.parse(stdout.join(''))).toMatchObject({ source_id: 'srcbox', version: 1 });
  });

  it('writes export bundles to a file with -o and prints a receipt', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kiki-usage-sync-test-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
    const output = join(dir, 'out.json');
    const { program, stdout } = harness();
    await program.parseAsync(['node', 'kiki', 'usage', 'sync', 'export', '-o', output]);
    expect(JSON.parse(await readFile(output, 'utf8'))).toMatchObject({ source_id: 'srcbox' });
    expect(JSON.parse(stdout.join(''))).toMatchObject({ file: output, record_count: 2 });
  });

  it('imports a bundle file with PUT to the bundle source id', async () => {
    const file = await tempBundleFile();
    const { program, calls, stdout } = harness();
    await program.parseAsync(['node', 'kiki', 'usage', 'sync', 'import', file]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('PUT');
    expect(calls[0]?.path).toBe('/api/usage/imports/srcbox');
    expect((calls[0]?.body as UsageImportBundle).ledger_gzip_base64).toBe(BUNDLE.ledger_gzip_base64);
    expect(JSON.parse(stdout.join(''))).toMatchObject({ source_id: 'srcbox', imported_at: 2000 });
  });

  it('rejects malformed import files before touching the server', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kiki-usage-sync-test-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
    const file = join(dir, 'bad.json');
    await writeFile(file, JSON.stringify({ version: 2 }));
    const { program, calls } = harness();
    await expect(program.parseAsync(['node', 'kiki', 'usage', 'sync', 'import', file])).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('lists and removes imported sources', async () => {
    const { program, calls } = harness({ responder: () => ({ sources: [SUMMARY] }) });
    await program.parseAsync(['node', 'kiki', 'usage', 'sync', 'list']);
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/api/usage/imports' });
    const removal = harness({ responder: () => ({ removed: true }) });
    await removal.program.parseAsync(['node', 'kiki', 'usage', 'sync', 'remove', 'srcbox']);
    expect(removal.calls[0]).toMatchObject({ method: 'DELETE', path: '/api/usage/imports/srcbox' });
    expect(JSON.parse(removal.stdout.join(''))).toEqual({ removed: true });
  });

  it('pushes and pulls through paired peers with the full export selection contract', async () => {
    const push = harness();
    await push.program.parseAsync([
      'node', 'kiki', 'usage', 'sync', 'push', 'wuhan-mac',
      '--source-id', 'srcbox', '--label', 'SrcBox', '--anonymize-workspaces',
      '--since', '100', '--until', '200',
      '--workspace-id', 'ws-a', '--workspace-id', 'ws-b',
      '--session-id', 'live-1', '--target-workspace', 'Combined',
    ]);
    expect(push.calls).toHaveLength(1);
    expect(push.calls[0]?.method).toBe('POST');
    expect(push.calls[0]?.path).toBe('/api/usage/imports/peers/wuhan-mac/push');
    expect(push.calls[0]?.body).toEqual({
      source_id: 'srcbox',
      label: 'SrcBox',
      anonymize_workspaces: true,
      start_at: 100,
      end_at: 200,
      workspace_ids: ['ws-a', 'ws-b'],
      session_ids: ['live-1'],
      target_workspace_label: 'Combined',
    });

    const pull = harness();
    await pull.program.parseAsync([
      'node', 'kiki', 'usage', 'sync', 'pull', 'wuhan-mac',
      '--label', 'SrcBox', '--session-id', 'live-9', '--since', '50',
    ]);
    expect(pull.calls[0]?.path).toBe('/api/usage/imports/peers/wuhan-mac/pull');
    expect(pull.calls[0]?.body).toEqual({
      label: 'SrcBox',
      session_ids: ['live-9'],
      start_at: 50,
    });
  });

  it('pushes to ssh targets by streaming the bundle into a remote import', async () => {
    const remote: Array<{ program: string; args: string[]; archived?: unknown }> = [];
    const runRemote: RemoteCommandRunner = async (program, args, archive) => {
      remote.push({ program, args, archived: archive === undefined ? undefined : JSON.parse(await readFile(archive, 'utf8')) });
      return '';
    };
    const { program, calls, stdout } = harness({ runRemote });
    await program.parseAsync(['node', 'kiki', 'usage', 'sync', 'push', 'ssh://user@example.test', '--source-id', 'srcbox']);
    expect(calls[0]?.path).toBe('/api/usage/imports:export');
    expect(remote).toHaveLength(1);
    expect(remote[0]?.program).toBe('ssh');
    const script = remote[0]?.args.at(-1);
    expect(script).toBe('kiki usage sync import -');
    expect((remote[0]?.archived as UsageImportBundle).source_id).toBe('srcbox');
    expect(JSON.parse(stdout.join(''))).toMatchObject({ direction: 'push', transferred: true });
  });

  it('pulls from ssh targets by capturing a remote export with forwarded flags', async () => {
    const remote: Array<{ args: string[]; outputArchive?: string }> = [];
    const runRemote: RemoteCommandRunner = async (_program, args, _archive, outputArchive) => {
      remote.push({ args, outputArchive });
      if (outputArchive !== undefined) await writeFile(outputArchive, JSON.stringify(BUNDLE));
      return '';
    };
    const { program, calls, stdout } = harness({ runRemote });
    await program.parseAsync([
      'node', 'kiki', 'usage', 'sync', 'pull', 'ssh://user@example.test',
      '--source-id', 'src box', '--label', 'My Label', '--since', '100', '--anonymize-workspaces',
    ]);
    expect(remote).toHaveLength(1);
    const script = remote[0]?.args.at(-1) ?? '';
    expect(script).toContain('kiki usage sync export -o -');
    expect(script).toContain("--source-id 'src box'");
    expect(script).toContain("--label 'My Label'");
    expect(script).toContain('--anonymize-workspaces');
    const put = calls.find((call) => call.method === 'PUT');
    expect(put?.path).toBe('/api/usage/imports/srcbox');
    expect(JSON.parse(stdout.join(''))).toMatchObject({ imported_at: 2000 });
  });

  it('rejects invalid epoch flags before any request', async () => {
    const { program, calls } = harness();
    await expect(program.parseAsync(['node', 'kiki', 'usage', 'sync', 'export', '--since', 'abc'])).rejects.toThrow(/--since/);
    expect(calls).toHaveLength(0);
  });
});
