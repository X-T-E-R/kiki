import { z } from 'zod';
import { ErrorCode, modelEntitySchema, modelProtocolSchema, type ProviderQuotaSnapshot } from '@kiki/protocol';
import type { Klient } from './core/klient.js';

export const MAGPIE_ID = 'magpie-bridge';
export const MAGPIE_PANEL = 'connection';

export type MagpieRequest =
  | { action: 'connect'; args: { mode: 'remote'; baseUrl: string; key: string }; model?: string }
  | { action: 'connect' | 'start'; args: { mode: 'local'; auth?: 'anonymous' | 'key'; key?: string }; model?: string }
  | { action: 'status' | 'refresh' | 'usage' | 'disconnect' }
  | { action: 'select'; model: string };

const configuredAliases = modelEntitySchema.pick({ aliases: true });
const count = z.int().nonnegative();
const reply = z.object({
  ok: z.boolean(), message: z.string().optional(), canStart: z.boolean().optional(),
  connection: z.discriminatedUnion('configured', [
    z.object({ configured: z.literal(false) }),
    z.object({ configured: z.literal(true), baseUrl: z.string(), auth: z.enum(['anonymous', 'key', 'attribution']) }),
  ]).optional(),
  managed: z.boolean().optional(),
  details: z.object({
    statusText: z.string(), failed: z.boolean().optional(), readOnly: z.boolean().optional(), source: z.string().optional(),
    items: z.array(z.object({ id: z.string(), reason: z.string(), protocol: modelProtocolSchema.optional() })).optional(),
  }).optional(),
  usage: z.object({
    period: z.string(), since: z.string(), calls: count, errors: count, input: count, output: count,
    cache_read: count, cache_write: count, reasoning: count, cost: z.number(), unpriced: count,
  }).optional(),
});

export interface MagpieResult {
  ok: boolean;
  state: 'disconnected' | 'failed' | 'not-running' | 'unpublished' | 'read-only' | 'empty' | 'pending' | 'choose' | 'ready' | 'usage';
  message: string;
  connection?: z.infer<typeof reply>['connection'];
  managed?: boolean;
  models?: { id: string; label: string }[];
  defaultModel?: string;
  quota?: { status: string; enabled: boolean; meters: number };
  usage?: z.infer<typeof reply>['usage'];
}

function source(snapshot: ProviderQuotaSnapshot) {
  return snapshot.sources.find(item => item.provider_id === MAGPIE_ID && item.auth.action === 'open_plugin_panel'
    && item.auth.plugin_id === MAGPIE_ID && item.auth.panel_id === MAGPIE_PANEL);
}

export async function runMagpie(client: Klient, request: MagpieRequest): Promise<MagpieResult> {
  const current = client.captureOperation?.();
  const action = request.action === 'select' ? 'status' : request.action;
  const { result } = await client.rest!.plugins.panelBridge(MAGPIE_ID, MAGPIE_PANEL, {
    method: 'plugin.call', action, args: 'args' in request ? request.args : {},
  });
  current?.();
  return finishMagpie(client, request.action, result, 'model' in request ? request.model : undefined);
}

/** The settings iframe already made the same plugin.call; consume that receipt, never replay it. */
export async function finishMagpie(client: Klient, action: string, result: unknown, choice?: string): Promise<MagpieResult> {
  const { ok, message, canStart, connection, details, managed, usage } = reply.parse(result);
  if (!ok) return { ok, state: canStart ? 'not-running' : 'failed', message: message ?? 'Magpie 操作未完成。' };
  if (action === 'usage' && usage) return { ok, state: 'usage', message: '网关用量', usage };
  if (!connection) throw new Error('Missing Magpie connection receipt');
  if (!connection.configured) return { ok: action === 'status' || action === 'disconnect', state: 'disconnected', message: '未连接 Magpie。', connection };
  const rest = client.rest!;
  const { kosong } = client.global;
  const assertCurrent = client.captureOperation?.();
  const binding = action === 'connect' || action === 'start';
  const updating = binding || action === 'refresh' || action === 'override';
  const unavailable: MagpieResult = { ok: false, state: 'unpublished', connection, managed, message: '没有读到本次连接的目录，请刷新并检查是否已有同名连接。' };
  if (!details || details.failed || !details.items) return { ...unavailable, message: details?.statusText ?? unavailable.message };
  const expected = new Map(details.items.filter(item => !item.reason).map(item => [item.id, item.protocol]));
  // A connect commits synchronously. A panel refresh/override invalidates asynchronously.
  const readCatalog = async () => {
    const [providers, items] = await Promise.all([kosong.listProviders(), kosong.listModels()]);
    const provider = providers.find(item => item.id === MAGPIE_ID && item.plugin?.plugin_id === MAGPIE_ID);
    if (provider?.plugin?.readiness !== 'ready') return undefined;
    const models = items.filter(item => item.provider_id === MAGPIE_ID && item.protocol_source === 'plugin' && item.enabled !== false);
    if (models.length !== expected.size || models.some(item => !expected.has(item.remote_id)
      || item.id !== `${MAGPIE_ID}/${details.source}/${item.remote_id}` || expected.get(item.remote_id) !== item.effective_protocol)) return undefined;
    return { items, models: models.map(item => ({ id: item.id, label: item.display_name ?? item.remote_id })), gatewayDefault: provider.default_model };
  };
  let catalog = await readCatalog();
  if (!catalog && (action === 'refresh' || action === 'override')) {
    for (const delay of [40, 100, 250, 500, 1000]) {
      await new Promise(resolve => setTimeout(resolve, delay));
      assertCurrent?.();
      catalog = await readCatalog();
      if (catalog) break;
    }
  }
  if (!catalog) return unavailable;
  assertCurrent?.();
  const before = source(await rest.providerQuotas.snapshot());
  assertCurrent?.();
  const after = binding && before?.enabled ? source(await rest.providerQuotas.refresh(before.id)) : before;
  if (after?.revision !== before?.revision) return unavailable;
  if (binding) {
    catalog = await readCatalog();
    if (!catalog) return unavailable;
  }
  const { items, models, gatewayDefault } = catalog;
  const quota = after && { enabled: after.enabled, status: after.status, meters: after.meters.length };
  const summary = { connection, managed, models, quota };
  if (models.length === 0 || details.readOnly) {
    const state = details.readOnly ? 'read-only' : details.items.length > 0 ? 'pending' : 'empty';
    const next = details.readOnly ? '请换用可对话的网关密钥。' : details.items.length > 0 ? '请补全模型接口或上下文。' : '请在 Magpie 中添加模型后刷新。';
    return { ...summary, ok: !binding && action !== 'select', state, message: `${details.statusText}。${next}` };
  }
  const config = await rest.config.get();
  const current = config.default_model;
  let defaultModel = current;
  if (current && !items.some(item => item.id === current && item.enabled !== false)) {
    const alias = (await rest.modelAliases.list()).items.find(item => item.name === current);
    const slash = current.lastIndexOf('/');
    const prefix = current.slice(0, slash);
    let resolved = alias
      ? alias.targets[0]?.resolved
      : items.some(item => {
          if (item.enabled === false) return false;
          const record = config.models?.[item.id];
          if (record && configuredAliases.safeParse(record).data?.aliases?.includes(current)) return true;
          // Configured models also accept short or provider-qualified names; plugin IDs are exact.
          if (item.protocol_source === 'plugin') return false;
          return slash < 0
            ? item.id.endsWith(`/${current}`) || item.remote_id === current || item.remote_id.endsWith(`/${current}`)
            : item.id === current.slice(slash + 1) && (item.provider_id === prefix || item.provider_id.endsWith(`:${prefix}`));
        });
    // Managed duplicates can be folded out of listModels without losing their saved IDs.
    if (!alias && !resolved) {
      try {
        resolved = (await kosong.readModel(current)).enabled !== false;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === ErrorCode.MODEL_NOT_FOUND)) throw error;
      }
    }
    if (!resolved) defaultModel = undefined;
  }
  if (action === 'select' && defaultModel && defaultModel !== choice) {
    return { ...summary, ok: false, state: 'failed', defaultModel, message: '已有默认模型，未更改。' };
  }
  if (!defaultModel) {
    const selected = choice ?? (models.find(item => item.id === gatewayDefault)?.id ?? (models.length === 1 ? models[0]!.id : undefined));
    if (!selected || !models.some(item => item.id === selected) || (!updating && action !== 'select')) {
      return { ...summary, ok: action !== 'select' && !choice, state: 'choose', message: '请选择默认模型。' };
    }
    assertCurrent?.();
    defaultModel = (await kosong.setDefaultModel(selected)).default_model;
    if (defaultModel !== selected) return unavailable;
  }
  return { ...summary, ok, state: 'ready', defaultModel, message: details.statusText };
}
