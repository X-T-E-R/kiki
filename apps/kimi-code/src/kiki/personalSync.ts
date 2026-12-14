import { createKlient } from '@kiki/klient/http';
import { startPersonalSyncStore } from '@kiki/kap-server';
import type { Command } from 'commander';
import { resolveKikiHome } from './home';
import { ensureServer } from './serve';
import type { SyncCommandDependencies } from './sync';

interface AutoCommandOptions {
  readonly home?: string;
  readonly json?: boolean;
}

async function withClient<T>(
  dependencies: SyncCommandDependencies,
  options: AutoCommandOptions,
  command: Command,
  run: (client: ReturnType<typeof createKlient>) => Promise<T>,
): Promise<T> {
  const homeDir = resolveKikiHome((options.home ?? command.optsWithGlobals()['home']) as string | undefined);
  const connection = await (dependencies.ensureServer ?? ensureServer)({ homeDir });
  const client = (dependencies.createKlient ?? createKlient)({ endpoint: connection.url, token: connection.token });
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

function print(value: unknown, options: AutoCommandOptions, stdout: { write(chunk: string): unknown }): void {
  stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
}

export function registerPersonalSyncCommands(syncGroup: Command, dependencies: SyncCommandDependencies = {}): void {
  const stdout = dependencies.stdout ?? process.stdout;

  const store = syncGroup.command('store').description('Self-hosted encrypted personal sync store.');
  store
    .command('serve')
    .description('Serve a zero-knowledge encrypted personal sync store on this machine.')
    .requiredOption('--data-dir <dir>', 'Directory holding encrypted vault data.')
    .option('--host <addr>', 'Bind address.', '127.0.0.1')
    .option('--port <port>', 'Listen port.', (value) => Number.parseInt(value, 10), 4100)
    .action(async (options: { dataDir: string; host: string; port: number }) => {
      const handle = await startPersonalSyncStore({ host: options.host, port: options.port, dataDir: options.dataDir, log: (message) => process.stderr.write(`${message}\n`) });
      stdout.write(`personal sync store listening on http://${options.host}:${handle.port} (data: ${options.dataDir})\n`);
      await new Promise<void>((resolve) => {
        const shutdown = () => {
          void handle.close().then(() => resolve());
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
      });
    });

  const auto = syncGroup.command('auto').description('Multi-device automatic personal sync (one Kiki across machines).');
  const run = <T>(action: (client: ReturnType<typeof createKlient>) => Promise<T>) =>
    async (options: AutoCommandOptions, command: Command) => {
      const result = await withClient(dependencies, options, command, action);
      print(result, options, stdout);
    };

  auto.command('status').option('--json').description('Show device, vault and per-space sync truth.')
    .action(run((client) => client.rest!.personalSync.status()));

  auto.command('init')
    .description('Initialize a new encrypted sync vault on a self-hosted store.')
    .requiredOption('--store <url>', 'Base URL of the personal sync store (kiki sync store serve).')
    .requiredOption('--space <id>', 'Sync space id (repeatable).', (value, previous: string[] = []) => [...previous, value])
    .option('--vault <id>', 'Vault id (default random).')
    .option('--label <name>', 'Device label.')
    .option('--json')
    .action(async (options: { store: string; space: string[]; vault?: string; label?: string } & AutoCommandOptions, command: Command) => {
      const result = await withClient(dependencies, options, command, (client) =>
        client.rest!.personalSync.init({
          storeUrl: options.store,
          spaceIds: options.space,
          vaultId: options.vault,
          deviceLabel: options.label,
        }));
      print(result, options, stdout);
    });

  auto.command('invite').option('--json').description('Create a one-time invite for a new device.')
    .action(run((client) => client.rest!.personalSync.createInvite()));

  auto.command('join <joinUri>')
    .description('Join an existing vault using a one-time join URI.')
    .option('--label <name>', 'Device label.')
    .option('--json')
    .action(async (joinUri: string, options: { label?: string } & AutoCommandOptions, command: Command) => {
      const result = await withClient(dependencies, options, command, async (client) => {
        const submitted = await client.rest!.personalSync.join({ joinUri, deviceLabel: options.label });
        return {
          ...submitted,
          hint: `Verify SAS code ${submitted.sasConfirmCode ?? ''} matches on a trusted machine, approve it with \`kiki sync auto approve ${submitted.deviceId} --confirm-sas ${submitted.sasConfirmCode ?? '<code>'}\`, then run \`kiki sync auto confirm\` here.`,
        };
      });
      print(result, options, stdout);
    });

  auto.command('approve [deviceId]')
    .option('--confirm-sas <code>', '6-digit SAS confirmation code verified against the joining device.')
    .option('--json')
    .description('Verify SAS confirmation code and approve a pending join request on this trusted device.')
    .action(async (deviceId: string | undefined, options: { confirmSas?: string } & AutoCommandOptions, command: Command) => {
      const result = await withClient(dependencies, options, command, async (client) => {
        const pending = await client.rest!.personalSync.listJoinRequests();
        const list = (pending.requests ?? []) as Record<string, unknown>[];
        const summarize = (request: Record<string, unknown>): string => {
          const device = request['device'] as Record<string, unknown> | undefined;
          const id = typeof device?.['deviceId'] === 'string' ? device['deviceId'] : '';
          const label = typeof device?.['label'] === 'string' ? ` (${device['label']})` : '';
          const sas = typeof request['sasConfirmCode'] === 'string' ? request['sasConfirmCode'] : 'unknown';
          return `${id}${label} [SAS ${sas}]`;
        };
        if (deviceId === undefined) {
          const rows = list.map(summarize).filter((row) => row.length > 0);
          if (rows.length === 0) throw new Error('No pending join requests. Nothing to approve.');
          throw new Error(`A device id and verified --confirm-sas code are required: kiki sync auto approve <deviceId> --confirm-sas <6-digit-code>. Pending: ${rows.join(', ')}`);
        }
        const matched = list.find((request) => {
          const device = request['device'] as Record<string, unknown> | undefined;
          return device?.['deviceId'] === deviceId;
        });
        const expectedSas = options.confirmSas?.trim();
        if (!expectedSas) {
          if (!matched) throw new Error(`No pending join request for device ${deviceId}.`);
          const sas = typeof matched['sasConfirmCode'] === 'string' ? matched['sasConfirmCode'] : '';
          throw new Error(`Verify that SAS code ${sas} matches the joining device, then re-run: kiki sync auto approve ${deviceId} --confirm-sas ${sas}`);
        }
        const matchedInviteId = typeof matched?.['inviteId'] === 'string' ? matched['inviteId'] : undefined;
        const approved = await client.rest!.personalSync.approve({
          deviceId,
          expectedSasCode: expectedSas,
          expectedInviteId: matchedInviteId,
        });
        return approved;
      });
      print(result, options, stdout);
    });

  auto.command('preview').option('--json').description('Preview what joining will receive, keep local, or conflict.')
    .action(run((client) => client.rest!.personalSync.joinPreview()));

  auto.command('confirm').option('--json').description('Confirm the join after approval and start syncing.')
    .action(run((client) => client.rest!.personalSync.joinConfirm()));

  auto.command('devices').option('--json').description('List vault devices and their reported sync status.')
    .action(run((client) => client.rest!.personalSync.devices()));

  auto.command('remove <deviceId>').option('--json').description('Remove a device and rotate keys so it cannot read future commits.')
    .action(async (deviceId: string, options: AutoCommandOptions, command: Command) => {
      const result = await withClient(dependencies, options, command, (client) => client.rest!.personalSync.removeDevice(deviceId));
      print(result, options, stdout);
    });

  for (const action of ['pause', 'resume'] as const) {
    auto.command(`${action} [spaceId]`).option('--json').description(`${action === 'pause' ? 'Pause' : 'Resume'} sync for a space (local files are preserved).`)
      .action(async (spaceId: string | undefined, options: AutoCommandOptions, command: Command) => {
        const result = await withClient(dependencies, options, command, (client) =>
          action === 'pause' ? client.rest!.personalSync.pause(spaceId ?? 'main') : client.rest!.personalSync.resume(spaceId ?? 'main'));
        print(result, options, stdout);
      });
  }

  auto.command('conflicts [spaceId]').option('--json').description('List unresolved sync conflicts.')
    .action(async (spaceId: string | undefined, options: AutoCommandOptions, command: Command) => {
      const result = await withClient(dependencies, options, command, (client) => client.rest!.personalSync.conflicts(spaceId ?? 'main'));
      print(result, options, stdout);
    });

  auto.command('credentials').option('--json').description('List per-item credential shares (never prints secret values).')
    .action(run((client) => client.rest!.personalSync.listCredentialShares()));
}
