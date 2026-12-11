import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  usageImportBundleSchema,
  usageImportExportQuerySchema,
  usageImportListResponseSchema,
  usageImportSourceSummarySchema,
  type UsageImportBundle,
} from '@kiki/protocol';
import { quotePosixShellArg } from '@kiki/shell-quoting';
import type { Command } from 'commander';
import { resolveKikiHome } from './home';
import { isRemoteTarget, remoteCommand, resolveRemoteTarget, type RemoteCommandRunner } from './remote-transport';
import { daemonRequest } from './seat';
import { ensureServer, type ServerConnection } from './serve';

const IMPORT_FILE_CAP_BYTES = 128 * 1024 * 1024;

export interface UsageSyncCommandDependencies {
  readonly ensureServer?: typeof ensureServer;
  readonly request?: typeof daemonRequest;
  readonly runRemote?: RemoteCommandRunner;
  readonly stdout?: { write(chunk: string): unknown };
}

interface UsageSyncSelectionOptions {
  readonly home?: string;
  readonly sourceId?: string;
  readonly label?: string;
  readonly workspaceId?: string[];
  readonly sessionId?: string[];
  readonly targetWorkspace?: string;
  readonly since?: string;
  readonly until?: string;
  readonly anonymizeWorkspaces?: boolean;
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function epochMilliseconds(flag: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${flag} expects a nonnegative integer epoch millisecond timestamp.`);
  return value;
}

function exportQuery(options: UsageSyncSelectionOptions) {
  return usageImportExportQuerySchema.parse({
    source_id: options.sourceId,
    label: options.label,
    anonymize_workspaces: options.anonymizeWorkspaces === true ? true : undefined,
    start_at: epochMilliseconds('--since', options.since),
    end_at: epochMilliseconds('--until', options.until),
    workspace_ids: options.workspaceId !== undefined && options.workspaceId.length > 0 ? options.workspaceId : undefined,
    session_ids: options.sessionId !== undefined && options.sessionId.length > 0 ? options.sessionId : undefined,
    target_workspace_label: options.targetWorkspace,
  });
}

function addSelectionOptions(command: Command): Command {
  return command
    .option('--home <dir>', 'Local Kiki home directory.')
    .option('--source-id <id>', 'Stable lowercase id identifying the source machine (defaults to the exporting host).')
    .option('--label <label>', 'Human label prefix for imported workspaces, e.g. XXOYpc.')
    .option('--workspace-id <id>', 'Restrict export to this workspace id; may be repeated.', collect, [])
    .option('--session-id <id>', 'Restrict export to this session id; may be repeated.', collect, [])
    .option('--target-workspace <label>', 'Merge every exported session under one workspace label.')
    .option('--since <ms>', 'Export usage at or after this epoch millisecond timestamp.')
    .option('--until <ms>', 'Export usage before this epoch millisecond timestamp.')
    .option('--anonymize-workspaces', 'Replace workspace names with numbered anonymized labels.');
}

async function readImportInput(path: string): Promise<UsageImportBundle> {
  const text = path === '-'
    ? await (async () => {
      let input = '';
      for await (const chunk of process.stdin) {
        input += String(chunk);
        if (Buffer.byteLength(input) > IMPORT_FILE_CAP_BYTES) throw new Error('Usage import input exceeds 128 MiB.');
      }
      return input;
    })()
    : await (async () => {
      const content = await readFile(path, 'utf8');
      if (Buffer.byteLength(content) > IMPORT_FILE_CAP_BYTES) throw new Error('Usage import input exceeds 128 MiB.');
      return content;
    })();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error('Usage import file is not valid JSON.', { cause: error });
  }
  return usageImportBundleSchema.parse(value);
}

function buildRemoteExportScript(options: UsageSyncSelectionOptions): string {
  const parts = ['kiki usage sync export -o -'];
  if (options.sourceId !== undefined) parts.push('--source-id', quotePosixShellArg(options.sourceId));
  if (options.label !== undefined) parts.push('--label', quotePosixShellArg(options.label));
  for (const id of options.workspaceId ?? []) parts.push('--workspace-id', quotePosixShellArg(id));
  for (const id of options.sessionId ?? []) parts.push('--session-id', quotePosixShellArg(id));
  if (options.targetWorkspace !== undefined) parts.push('--target-workspace', quotePosixShellArg(options.targetWorkspace));
  if (options.since !== undefined) parts.push('--since', quotePosixShellArg(options.since));
  if (options.until !== undefined) parts.push('--until', quotePosixShellArg(options.until));
  if (options.anonymizeWorkspaces === true) parts.push('--anonymize-workspaces');
  return parts.join(' ');
}

export function registerUsageSyncCommand(program: Command, dependencies: UsageSyncCommandDependencies = {}): Command {
  const usage = program.command('usage').description('Local usage accounting utilities.');
  const group = usage.command('sync').description('Export, import, and transfer content-free usage ledgers across machines.');

  const connect = async (options: { readonly home?: string }, command: Command): Promise<ServerConnection> => {
    const homeDir = resolveKikiHome((options.home ?? command.optsWithGlobals()['home']) as string | undefined);
    return (dependencies.ensureServer ?? ensureServer)({ homeDir });
  };
  const request = dependencies.request ?? daemonRequest;
  const stdout = dependencies.stdout ?? process.stdout;
  const print = (value: unknown): void => { stdout.write(`${JSON.stringify(value, null, 2)}\n`); };

  const exportBundle = async (options: UsageSyncSelectionOptions, command: Command): Promise<UsageImportBundle> => {
    const connection = await connect(options, command);
    return usageImportBundleSchema.parse(await request(connection, 'POST', '/api/usage/imports:export', exportQuery(options)));
  };

  const importBundle = async (bundle: UsageImportBundle, options: { readonly home?: string }, command: Command) => {
    const connection = await connect(options, command);
    return usageImportSourceSummarySchema.parse(await request(connection, 'PUT', `/api/usage/imports/${encodeURIComponent(bundle.source_id)}`, bundle));
  };

  group.command('list').description('List imported usage sources on this machine.')
    .option('--home <dir>', 'Local Kiki home directory.')
    .action(async (options: { readonly home?: string }, command: Command) => {
      const connection = await connect(options, command);
      print(usageImportListResponseSchema.parse(await request(connection, 'GET', '/api/usage/imports')));
    });

  addSelectionOptions(group.command('export').description('Export this machine\'s sanitized usage ledger as a JSON bundle.'))
    .option('-o, --output <file>', 'Write the bundle to this file; - or omitted writes stdout.')
    .action(async (options: UsageSyncSelectionOptions & { readonly output?: string }, command: Command) => {
      const bundle = await exportBundle(options, command);
      const text = `${JSON.stringify(bundle)}\n`;
      if (options.output !== undefined && options.output !== '-') {
        await writeFile(options.output, text, { mode: 0o600 });
        print({ file: options.output, source_id: bundle.source_id, session_count: bundle.session_count, record_count: bundle.record_count, total_tokens: bundle.total_tokens });
        return;
      }
      stdout.write(text);
    });

  group.command('import <file>').description('Import a usage bundle file into this machine; - reads stdin.')
    .option('--home <dir>', 'Local Kiki home directory.')
    .action(async (file: string, options: { readonly home?: string }, command: Command) => {
      const bundle = await readImportInput(file);
      print(await importBundle(bundle, options, command));
    });

  group.command('remove <sourceId>').description('Remove an imported usage source and zero its contribution.')
    .option('--home <dir>', 'Local Kiki home directory.')
    .action(async (sourceId: string, options: { readonly home?: string }, command: Command) => {
      const connection = await connect(options, command);
      print(await request(connection, 'DELETE', `/api/usage/imports/${encodeURIComponent(sourceId)}`));
    });

  const runTransfer = async (direction: 'push' | 'pull', target: string, options: UsageSyncSelectionOptions, command: Command): Promise<void> => {
    if (isRemoteTarget(target)) {
      const { invoke } = await resolveRemoteTarget(target, dependencies.runRemote ?? remoteCommand);
      const scratch = await mkdtemp(join(tmpdir(), `kiki-usage-sync-${direction}-`));
      try {
        if (direction === 'push') {
          const bundle = await exportBundle(options, command);
          const uploadPath = join(scratch, 'bundle.json');
          await writeFile(uploadPath, JSON.stringify(bundle), { mode: 0o600 });
          await invoke('kiki usage sync import -', uploadPath);
          print({ direction, target, source_id: bundle.source_id, record_count: bundle.record_count, transferred: true });
          return;
        }
        const downloadPath = join(scratch, 'bundle.json');
        await invoke(buildRemoteExportScript(options), undefined, downloadPath);
        const bundle = usageImportBundleSchema.parse(JSON.parse(await readFile(downloadPath, 'utf8')) as unknown);
        print(await importBundle(bundle, options, command));
        return;
      } finally {
        await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
      }
    }
    const connection = await connect(options, command);
    const summary = await request(
      connection,
      'POST',
      `/api/usage/imports/peers/${encodeURIComponent(target)}/${direction}`,
      exportQuery(options),
    );
    print(usageImportSourceSummarySchema.parse(summary));
  };

  addSelectionOptions(group.command('push <target>').description('Push this machine\'s usage ledger to a paired peer, ssh:// host, or ccp: runtime.'))
    .action(async (target: string, options: UsageSyncSelectionOptions, command: Command) => runTransfer('push', target, options, command));

  addSelectionOptions(group.command('pull <source>').description('Pull a usage ledger from a paired peer, ssh:// host, or ccp: runtime into this machine.'))
    .action(async (source: string, options: UsageSyncSelectionOptions, command: Command) => runTransfer('pull', source, options, command));

  return group;
}
