import { text } from 'node:stream/consumers';
import type { Command } from 'commander';
import { createKlient } from '@kiki/klient/http';
import { runMagpie, type MagpieRequest, type MagpieResult } from '@kiki/klient/magpie';
import { resolveKikiHome } from '#/kiki/home';
import { ensureServer } from '#/kiki/serve';

interface Options {
  home?: string;
  json?: boolean;
  url?: string;
  keyStdin?: boolean;
  keyEnv?: string;
  defaultModel?: string;
}

function format(result: MagpieResult): string {
  const lines = [result.message];
  if (result.connection?.configured) lines.push(result.connection.baseUrl);
  if (result.managed) lines.push('随 Kiki 服务停止。');
  if (result.quota) lines.push(`额度：${result.quota.status} · ${result.quota.meters} 项`);
  if (result.defaultModel) lines.push(`默认模型：${result.defaultModel}`);
  if (result.state === 'choose') {
    lines.push('kiki provider magpie select <id>');
    for (const item of result.models ?? []) lines.push(`  ${item.id}`);
  }
  if (result.state === 'not-running') lines.push('kiki provider magpie start');
  if (result.usage) lines.push(JSON.stringify(result.usage, null, 2));
  return lines.join('\n');
}

async function execute(action: MagpieRequest['action'], options: Options, model?: string) {
  let result: MagpieResult;
  let key: string | undefined;
  try {
    if (options.keyStdin && !process.stdin.isTTY) key = (await text(process.stdin)).trim();
    else if (options.keyEnv) key = process.env[options.keyEnv]?.trim();
    if ((options.keyStdin || options.keyEnv !== undefined || options.url !== undefined) && !key) {
      result = { ok: false, state: 'failed', message: '请通过 --key-stdin 管道或 --key-env <name> 提供网关密钥。' };
    } else {
      const request: MagpieRequest = action === 'connect' && options.url !== undefined
        ? { action, args: { mode: 'remote', baseUrl: options.url, key: key! }, model: options.defaultModel }
        : action === 'connect' || action === 'start'
          ? { action, args: { mode: 'local', auth: key ? 'key' : undefined, key }, model: options.defaultModel }
          : action === 'select' ? { action, model: model! } : { action };
      const server = await ensureServer({ homeDir: resolveKikiHome(options.home) });
      const client = createKlient({ endpoint: server.url, token: server.token });
      try {
        result = await runMagpie(client, request);
      } finally {
        await client.close();
      }
    }
  } catch {
    result = { ok: false, state: 'failed', message: '无法完成 Magpie 请求，请检查 Kiki 服务和 Magpie 插件是否已启用。' };
  }
  const safe = (value: string) => key ? value.replaceAll(key, '[redacted]') : value;
  const output = options.json
    ? JSON.stringify(result, (_field, value: unknown) => typeof value === 'string' ? safe(value) : value)
    : safe(format(result));
  const destination = result.ok || options.json ? process.stdout : process.stderr;
  destination.write(`${output}\n`);
  if (!result.ok) process.exitCode = 1;
}

export function registerMagpieCommand(provider: Command) {
  const group = provider.command('magpie')
    .description('Manage the Magpie gateway on the Kiki server.');
  const subcommand = (name: string) => group.command(name)
    .option('--home <dir>', 'Kiki server home.')
    .option('--json', 'Print a structured result.');
  for (const action of ['connect', 'start', 'status', 'refresh', 'usage', 'disconnect'] as const) {
    const command = subcommand(action);
    if (action === 'connect') command.option('--url <https-url>', 'Remote Magpie gateway; requires a key.');
    if (action === 'connect' || action === 'start') {
      command.option('--key-stdin', 'Read the gateway key from a pipe.')
        .option('--key-env <name>', 'Read the gateway key from this environment variable.')
        .option('--default-model <id>', 'Select from the published models if no default is set.');
    }
    command.action(async () => execute(action, command.optsWithGlobals()));
  }
  const select = subcommand('select <id>').description('Choose a first default from the published Magpie models.');
  select.action(async (model: string) => execute('select', select.optsWithGlobals(), model));
}
