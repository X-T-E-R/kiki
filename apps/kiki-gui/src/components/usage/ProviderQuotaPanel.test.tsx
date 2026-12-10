// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerQuotaSnapshotSchema, type OAuthFlowSnapshot, type ProviderQuotaMeter, type ProviderQuotaSnapshot, type ProviderQuotaSource } from '@kiki/protocol';
import { I18nProvider } from '../../i18n';
import { pickValue } from '../settings/testControls';
import { ProviderQuotaPanel } from './ProviderQuotaPanel';

const mockUseProviderQuotas = vi.fn();
let realQuotas = false;
vi.mock('../../lib/providerQuota', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/providerQuota')>();
  return { ...actual, useProviderQuotas: () => realQuotas ? actual.useProviderQuotas() : mockUseProviderQuotas() };
});
const harnessQuotaCached = vi.fn();
const harnessQuotaRead = vi.fn();
const harnessQuotaPerformAction = vi.fn();
const patchConfig = vi.fn();
const client = {
  listOAuthMethods: vi.fn(), startOAuthLogin: vi.fn(), getOAuthStatus: vi.fn(), cancelOAuthLogin: vi.fn(),
  listProviders: vi.fn(), getConfig: vi.fn(), patchConfig, listExecutors: vi.fn(),
  getProviderQuotas: vi.fn(), refreshProviderQuota: vi.fn(), setProviderQuotaEnabled: vi.fn(),
  klient: { rest: { harnessQuota: { cached: harnessQuotaCached, read: harnessQuotaRead, performAction: harnessQuotaPerformAction } } } as {
    rest?: {
      harnessQuota?: {
        cached: typeof harnessQuotaCached;
        read: typeof harnessQuotaRead;
        performAction?: typeof harnessQuotaPerformAction;
      };
    };
  },
};
vi.mock('../../state/connection', () => ({ useConnection: () => ({ client, scopeId: 'local', wsStatus: 'open' }) }));
vi.mock('../../host', () => ({ useHost: () => ({ kind: 'browser' }) }));
const refreshSource = vi.fn();
const setSourceEnabled = vi.fn();
const refetch = vi.fn();
const disposals: Array<() => void> = [];
const pending: OAuthFlowSnapshot = {
  flow_id: 'flow-1', provider: 'managed:openai-codex', status: 'pending',
  verification_uri: 'https://auth.example.test/device', verification_uri_complete: 'https://auth.example.test/device?code=TEST',
  user_code: 'TEST-1234', expires_in: 900, interval: 60, expires_at: '2099-01-01T00:00:00Z',
};
function meter(patch: Partial<ProviderQuotaMeter> = {}): ProviderQuotaMeter {
  return { id: 'm1', label: 'Balance', unit: 'money', unit_label: 'USD', currency: 'USD', used: null, limit: null, remaining: null, scope: 'account', ...patch };
}
function source(patch: Partial<ProviderQuotaSource> = {}): ProviderQuotaSource {
  return { id: 'account-1', label: 'Example account', kind: 'provider', provider_id: 'example', account_label: 'person@example.test',
    enabled: true, supported: true, status: 'ready', refreshing: false, refresh_mode: 'explicit',
    auth: { action: 'provider_settings', provider: 'example' }, source: { label: 'Official API', url: 'https://api.example.test/usage' }, meters: [], ...patch };
}
function show(sources: ProviderQuotaSource[], stale = false) {
  const snapshot: ProviderQuotaSnapshot = { schema_version: '1', generated_at: '2026-10-10T12:00:00Z', sources };
  expect(providerQuotaSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  mockUseProviderQuotas.mockReturnValue({ snapshot, loading: false, isError: false, stale, refetch, isRefetching: false,
    refreshSource, setSourceEnabled, refreshingSourceId: undefined });
}
function Location() { const location = useLocation(); return <><output data-location>{location.pathname}{location.hash}</output><output data-location-full>{location.pathname}{location.search}{location.hash}</output></>; }
async function mount() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(<QueryClientProvider client={query}><MemoryRouter initialEntries={['/usage?panel=quota']}><I18nProvider><ProviderQuotaPanel /><Location /></I18nProvider></MemoryRouter></QueryClientProvider>); });
  disposals.push(() => { root.unmount(); query.clear(); container.remove(); });
  return container;
}
async function click(container: Element, selector: string) {
  const button = container.querySelector<HTMLButtonElement>(selector)!;
  expect(button).not.toBeNull();
  await act(async () => { button.click(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
}
async function selectOption(container: Element, selector: string, value: string) {
  const select = container.querySelector<HTMLElement>(selector)!;
  expect(select).not.toBeNull();
  await pickValue(select, 'data-option-value', value);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
}
beforeEach(() => {
  vi.resetAllMocks(); localStorage.setItem('kiki.locale', 'en');
  realQuotas = false;
  refreshSource.mockResolvedValue(undefined); setSourceEnabled.mockResolvedValue(undefined);
  client.listProviders.mockResolvedValue({ items: [] });
  client.getConfig.mockResolvedValue({ raw: {} });
  patchConfig.mockResolvedValue({ raw: {} });
  client.listExecutors.mockResolvedValue({ items: [] });
  client.klient = { rest: { harnessQuota: { cached: harnessQuotaCached, read: harnessQuotaRead, performAction: harnessQuotaPerformAction } } };
  harnessQuotaCached.mockResolvedValue({ sources: [] });
  harnessQuotaRead.mockResolvedValue({ sources: [] });
  harnessQuotaPerformAction.mockResolvedValue({ ok: true });
  client.listOAuthMethods.mockResolvedValue([{ id: 'openai-codex', provider: 'managed:openai-codex', label: 'ChatGPT' }]);
  client.startOAuthLogin.mockResolvedValue(pending);
  client.getOAuthStatus.mockResolvedValue(pending);
  client.cancelOAuthLogin.mockImplementation(async () => { client.getOAuthStatus.mockResolvedValue({ ...pending, status: 'cancelled' }); return { cancelled: true, status: 'cancelled' }; });
});
afterEach(() => { for (const dispose of disposals.splice(0)) act(dispose); });

describe('ProviderQuotaPanel', () => {
  it('renders truthful empty and stale states without requesting credentials', async () => {
    show([], true); const container = await mount();
    expect(container.querySelector('[data-quota-empty]')?.textContent).toContain('No quota information available');
    const stale = container.querySelector<HTMLButtonElement>('[data-quota-stale]');
    expect(stale).not.toBeNull();
    expect(stale?.querySelector('[data-icon="refresh"]')).not.toBeNull();
    expect(stale?.getAttribute('aria-label')).toContain('Retry');
    await click(container, '[data-quota-stale]');
    expect(refetch).toHaveBeenCalledOnce();
    expect(client.startOAuthLogin).not.toHaveBeenCalled();
    expect(client.listOAuthMethods).not.toHaveBeenCalled();
  });
  it('preserves independent accounts, real zero, units, windows and partial meter failures', async () => {
    show([source({ meters: [
      meter({ id: 'zero', remaining: 0 }),
      meter({ id: 'tokens', label: 'Rolling tokens', unit: 'tokens', unit_label: 'tokens', currency: undefined, used: 24500, limit: 100000, window: { label: '5h', duration_seconds: 18000, reset_at: '2026-10-10T15:00:00Z' } }),
      meter({ id: 'requests', unit: 'requests', unit_label: 'requests', used: 0, limit: 500, window: { label: '1d' } }),
      meter({ id: 'credits', unit: 'credits', unit_label: 'credits', remaining: 500, scope: 'team' }),
      meter({ id: 'percent', unit: 'percent', unit_label: '%', used: 0, limit: 100, remaining: 100 }),
      meter({ id: 'count', unit: 'count', unit_label: 'calls', remaining: 2 }),
      meter({ id: 'failed-key', status: 'error', message: 'Key usage unavailable' }),
    ] }), source({ id: 'account-2', account_label: 'other@example.test', status: 'stale', meters: [meter({ remaining: 42.5 })] })]);
    const container = await mount();
    expect(container.querySelectorAll('[data-quota-item]')).toHaveLength(2);
    const first = container.querySelector('[data-quota-item="account-1"]')!;
    expect(first.textContent).toContain('0.00 USD'); expect(first.textContent).not.toContain('42.50 USD');
    expect(first.querySelector('[data-quota-meter="tokens"]')?.textContent).toContain('75%');
    expect(first.querySelector('[data-quota-meter="tokens"]')?.textContent).toContain('5h');
    expect(first.querySelector('[data-quota-meter="tokens"]')?.getAttribute('data-meter-detail')).toBe('24500/100000 · 25% tokens');
    expect(first.querySelector('[data-quota-meter="requests"]')?.textContent).toContain('100%');
    expect(first.querySelector('[data-quota-meter="requests"]')?.getAttribute('data-meter-detail')).toBe('0/500 · 0% requests');
    expect(first.querySelector('[data-quota-meter="credits"]')?.textContent).toContain('500 credits');
    expect(first.querySelector('[data-quota-meter="credits"]')?.textContent).toContain('Team');
    expect(first.querySelector('[data-quota-meter="percent"]')?.textContent).toContain('100%');
    expect(first.querySelector('[data-quota-meter="count"]')?.textContent).toContain('2 calls');
    expect(first.querySelector('[data-quota-meter="failed-key"] [data-meter-status="error"]')).not.toBeNull();
    expect(first.querySelector('[data-quota-meter="failed-key"]')?.textContent).toContain('Unknown');
    expect(first.querySelector('[data-quota-meter="zero"] [data-quota-progress]')).toBeNull();
    expect(container.querySelector('[data-quota-item="account-2"] [data-meter-status="stale"]')).not.toBeNull();
  });
  it('refreshes just the clicked source, toggles collection, and reports a failed action', async () => {
    show([source(), source({ id: 'off', enabled: false, status: 'off' })]);
    const container = await mount();
    expect(refreshSource).not.toHaveBeenCalled();
    await click(container, '[data-quota-source-refresh="account-1"]');
    expect(refreshSource).toHaveBeenCalledExactlyOnceWith('account-1');
    expect(container.querySelector('[data-quota-source-refresh="off"]')).toBeNull();
    await click(container, '[data-quota-menu-trigger="account-1"]');
    const disableBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-quota-row-menu] button'))
      .find((btn) => btn.textContent?.includes('Turn off quota check'))!;
    expect(disableBtn).toBeDefined();
    await act(async () => { disableBtn.click(); await new Promise((resolve) => setTimeout(resolve, 5)); });
    expect(setSourceEnabled).toHaveBeenCalledExactlyOnceWith('account-1', false);
    refreshSource.mockRejectedValueOnce(new Error('offline'));
    await click(container, '[data-quota-source-refresh="account-1"]');
    expect(container.textContent).toContain('offline');
    await click(container, '[data-quota-refresh-button]');
    expect(refreshSource).toHaveBeenLastCalledWith('account-1');
    expect(refreshSource).not.toHaveBeenCalledWith('off');
  });
  it('header refresh calls refreshSource for enabled supported sources respecting cooldown and keeping errors on the card', async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    show([
      source({ id: 'src-ready', enabled: true, supported: true }),
      source({ id: 'src-locked', enabled: true, supported: true, refresh_after: future }),
      source({ id: 'src-off', enabled: false, supported: true }),
      source({ id: 'src-unsupported', enabled: true, supported: false }),
    ]);
    refreshSource.mockRejectedValueOnce(new Error('upstream quota unavailable'));
    const container = await mount();
    await click(container, '[data-quota-refresh-button]');
    expect(refreshSource).toHaveBeenCalledExactlyOnceWith('src-ready');
    expect(refreshSource).not.toHaveBeenCalledWith('src-locked');
    expect(refreshSource).not.toHaveBeenCalledWith('src-off');
    expect(refreshSource).not.toHaveBeenCalledWith('src-unsupported');
    const failedCard = container.querySelector('[data-quota-item="src-ready"]')!;
    expect(failedCard.textContent).toContain('upstream quota unavailable');
  });
  it('header refresh falls back to refetch when no source is eligible to refresh', async () => {
    show([]);
    const container = await mount();
    await click(container, '[data-quota-refresh-button]');
    expect(refetch).toHaveBeenCalledOnce();
    expect(refreshSource).not.toHaveBeenCalled();
  });
  it('starts the real method only on click, shows the returned device flow and can cancel it', async () => {
    show([source({ status: 'auth_required', auth: { action: 'oauth_login', provider: 'managed:openai-codex' } })]);
    const container = await mount();
    expect(client.startOAuthLogin).not.toHaveBeenCalled();
    await click(container, '[data-quota-auth-action]');
    expect(client.startOAuthLogin).toHaveBeenCalledExactlyOnceWith({ provider: 'openai-codex' });
    expect(container.textContent).toContain('TEST-1234');
    expect(container.querySelector('[data-location]')?.textContent).toBe('/usage');
    expect(refreshSource).not.toHaveBeenCalled();
    await click(container, '[data-oauth-cancel]');
    expect(client.cancelOAuthLogin).toHaveBeenCalledExactlyOnceWith({ provider: 'managed:openai-codex' });
    expect(container.querySelector('[data-oauth-terminal="cancelled"]')).not.toBeNull();
  });
  it.each(['polled', 'already authenticated'] as const)('re-reads account and cached quota after %s sign-in without querying the vendor', async (completion) => {
    realQuotas = true;
    const account = source({ provider_id: pending.provider, auth: { action: 'oauth_login', provider: pending.provider } });
    const off = source({ id: 'off', enabled: false, status: 'off' });
    const snapshot = (status: ProviderQuotaSource['status']) => providerQuotaSnapshotSchema.parse({
      schema_version: '1', generated_at: '2026-10-10T12:00:00Z', sources: [{ ...account, status }, off],
    });
    client.getProviderQuotas.mockResolvedValueOnce(snapshot('auth_required')).mockResolvedValue(snapshot('unknown'));
    client.listProviders.mockResolvedValueOnce({ items: [{ id: pending.provider, oauth: { signed_in: false } }] })
      .mockResolvedValue({ items: [{ id: pending.provider, oauth: { signed_in: true } }] });
    const authenticated: OAuthFlowSnapshot = { ...pending, status: 'authenticated' };
    client.getOAuthStatus.mockResolvedValue(authenticated);
    if (completion === 'already authenticated') client.startOAuthLogin.mockResolvedValue({ flow_id: pending.flow_id, provider: pending.provider, status: 'authenticated' });
    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(container.querySelector('[data-quota-status="auth_required"]')).not.toBeNull();
    await click(container, '[data-quota-auth-action]');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(client.listProviders).toHaveBeenCalledTimes(2);
    expect(client.getProviderQuotas).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-quota-auth-action]')).toBeNull();
    expect(container.querySelector('[data-quota-not-queried="account-1"]')).not.toBeNull();
    expect(container.querySelector('[data-quota-item="account-1"]')?.textContent).toContain('person@example.test');
    expect(container.querySelector<HTMLInputElement>('[data-quota-off-item="off"] input')?.checked).toBe(false);
    expect(container.querySelector('[data-location]')?.textContent).toBe('/usage');
    expect(client.refreshProviderQuota).not.toHaveBeenCalled();
    expect(client.setProviderQuotaEnabled).not.toHaveBeenCalled();
  });
  it('keeps a failed login visible and retryable without navigation or quota refresh', async () => {
    show([source({ status: 'auth_required', auth: { action: 'oauth_login', provider: 'openai-codex' } })]);
    client.startOAuthLogin.mockRejectedValueOnce(new Error('Login unavailable'));
    const container = await mount(); await click(container, '[data-quota-auth-action]');
    expect(container.textContent).toContain('Login unavailable');
    expect(container.querySelector('[data-location]')?.textContent).toBe('/usage');
    expect(refreshSource).not.toHaveBeenCalled();
    await click(container, '[data-quota-auth-action]'); expect(container.textContent).toContain('TEST-1234');
  });
  it.each([
    ['provider_settings', '/settings/ai#st-card-providers'],
    ['external_service_settings', '/settings/search#st-card-search-providers'],
    ['executor_login', '/settings/ai#st-card-engines'],
  ] as const)('routes %s recovery to its actual settings surface', async (action, target) => {
    show([source({ status: 'auth_required', auth: { action, provider: 'example' } })]);
    const container = await mount(); await click(container, '[data-quota-auth-action]');
    expect(container.querySelector('[data-location]')?.textContent).toBe(target);
    expect(client.startOAuthLogin).not.toHaveBeenCalled();
  });
  it('folds no-quota engines into unsupported while listing native-supported or plugin-backed engines and hiding explicit off choices', async () => {
    const engine = (id: string, supported = false) => source({ id: `executor:${id}`, provider_id: id, label: id, kind: 'executor', supported, status: supported ? 'unknown' : 'unsupported' });
    show([engine('agy-native', true), engine('grok-acp'), engine('custom-acp'), engine('off-acp'), engine('unused-acp')]);
    client.getConfig.mockResolvedValue({ raw: {
      agent_executor_overrides: { 'agy-native': { show_in_profile_list: true }, 'grok-acp': { show_in_profile_list: true }, 'off-acp': { show_in_profile_list: false } },
      agent_executors: { 'custom-acp': {}, 'off-acp': {} },
    } });
    client.listExecutors.mockResolvedValue({ items: [{ id: 'grok-acp', status: 'unavailable' }] });
    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(container.querySelector('[data-quota-engine="agy-native"]')).not.toBeNull();
    expect(container.querySelector('[data-quota-engine="grok-acp"]')).toBeNull();
    expect(container.querySelector('[data-quota-engine="custom-acp"]')).toBeNull();
    expect(container.querySelector('[data-quota-unsupported-item="executor:grok-acp"]')).not.toBeNull();
    expect(container.querySelector('[data-quota-unsupported-item="executor:custom-acp"]')).not.toBeNull();
    expect(container.querySelector('[data-quota-settings-link="executor:grok-acp"]')?.getAttribute('href')).toBe('/settings/ai#st-card-engines');
    expect(container.querySelector('[data-quota-engine="off-acp"]')).toBeNull();
    expect(container.querySelector('[data-quota-engine="unused-acp"]')).toBeNull();
    expect(container.querySelector('[data-quota-hidden-engines]')?.getAttribute('data-quota-hidden-engines')).toBe('2');
    expect(setSourceEnabled).not.toHaveBeenCalled();
  });
  it('honors the global external visibility switch without deleting sources', async () => {
    show([source({ id: 'executor:grok-acp', provider_id: 'grok-acp', kind: 'executor' })]);
    client.getConfig.mockResolvedValue({ raw: { agent_executor_display: { externals_visible: false }, agent_executor_overrides: { 'grok-acp': { show_in_profile_list: true } } } });
    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(container.querySelector('[data-quota-engine]')).toBeNull();
    expect(container.querySelector('[data-quota-hidden-engines]')?.textContent).toContain('1');
    expect(setSourceEnabled).not.toHaveBeenCalled();
  });
  it('keeps connection failures visible and retries engine preferences', async () => {
    show([source({ id: 'executor:grok-acp', provider_id: 'grok-acp', kind: 'executor' })]);
    client.getConfig.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ raw: {} });
    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(container.querySelector('[data-quota-engine-config-error]')?.textContent).toContain('could not be loaded');
    expect(container.querySelector('[data-quota-engine="grok-acp"]')).not.toBeNull();
    await click(container, '[data-quota-engine-config-error] button');
    expect(container.querySelector('[data-quota-engine-config-error]')).toBeNull();
    expect(container.querySelector('[data-quota-engine]')).toBeNull();
  });
  it('keeps signed-out accounts actionable and preserves account identity and known metrics', async () => {
    show([source({ meters: [meter({ remaining: 0 })], auth: { action: 'oauth_login', provider: 'example' } })]);
    client.listProviders.mockResolvedValue({ items: [{ id: 'example', oauth: { signed_in: false } }] });
    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(container.querySelector('[data-quota-status="auth_required"]')).not.toBeNull();
    expect(container.textContent).toContain('person@example.test');
    expect(container.textContent).toContain('0.00 USD');
    expect(container.querySelector('[data-quota-source-refresh]')).toBeNull();
    expect(container.querySelector('[data-quota-settings-link]')?.getAttribute('href')).toBe('/settings/ai?tab=providers');
    await click(container, '[data-quota-refresh-button]');
    expect(refreshSource).not.toHaveBeenCalled();
  });
  it('folds unsupported connections and links each source to its existing configuration', async () => {
    show([source({ id: 'api', supported: false, status: 'unsupported' }), source({ id: 'service', kind: 'external_service', supported: false, status: 'unsupported' })]);
    const container = await mount();
    const section = container.querySelector<HTMLDetailsElement>('[data-quota-unsupported]')!;
    expect(section.open).toBe(false);
    expect(section.querySelectorAll('[data-quota-unsupported-item]')).toHaveLength(2);
    expect(container.querySelector('[data-quota-settings-link="api"]')?.getAttribute('href')).toBe('/settings/ai#st-card-providers');
    expect(container.querySelector('[data-quota-settings-link="service"]')?.getAttribute('href')).toBe('/settings/search#st-card-search-providers');
    expect(container.querySelector('[data-quota-source-refresh]')).toBeNull();
    expect(section.textContent).not.toContain('Their allowance is unknown.');
  });
  it('shows enable failures and server-retained off state without fabricating a successful save', async () => {
    const off = source({ id: 'off', enabled: false, status: 'off' });
    show([off]);
    setSourceEnabled.mockRejectedValueOnce(new Error('save unavailable'));
    const container = await mount();
    await click(container, '[data-quota-off-item="off"] input');
    expect(container.textContent).toContain('save unavailable');
    setSourceEnabled.mockResolvedValueOnce({ sources: [off] });
    await click(container, '[data-quota-off-item="off"] input');
    expect(container.textContent).toContain('still off');
    expect(container.querySelector<HTMLInputElement>('[data-quota-off-item="off"] input')?.checked).toBe(false);
  });
  it('separates attention band from ledger, offers local usage link only when provider_id matches catalog, and retries snapshot error', async () => {
    client.listProviders.mockResolvedValue({ items: [{ id: 'openrouter' }] });
    show([
      source({ id: 'src-unknown', label: 'OpenRouter', provider_id: 'openrouter', status: 'unknown', meters: [] }),
      source({ id: 'src-ready-empty', label: 'Queried Empty', provider_id: 'kimi', status: 'ready', checked_at: '2026-10-10T11:55:00Z', meters: [] }),
      source({ id: 'src-managed', provider_id: 'managed:kimi-code', status: 'ready', meters: [meter({ unit: 'percent', unit_label: '%', used: null, remaining: 52, limit: 100 })] }),
      source({ id: 'src-prov-err', provider_id: 'anthropic', kind: 'provider', status: 'error', message: 'Provider gateway timeout' }),
      source({ id: 'src-err', provider_id: 'tavily', kind: 'external_service', status: 'error', message: 'Upstream timeout' }),
    ]);
    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

    // Top attention band contains only primary provider errors; external_service renders quietly below engines
    expect(container.querySelector('[data-quota-attention] [data-quota-item="src-prov-err"]')).not.toBeNull();
    expect(container.querySelector('[data-quota-attention] [data-quota-item="src-err"]')).toBeNull();
    expect(container.querySelector('[data-quota-external-services] [data-quota-item="src-err"]')).not.toBeNull();
    expect(container.querySelector('[data-quota-ledger] [data-quota-item="src-unknown"]')).not.toBeNull();
    expect(container.querySelector('[data-quota-ledger] [data-quota-item="src-ready-empty"]')).not.toBeNull();
    expect(container.querySelector('[data-quota-ledger] [data-quota-item="src-managed"]')).not.toBeNull();

    // Remaining percent renders clean '52%' without duplicate 'Used 48%' or 'Remaining' prose
    const managedRow = container.querySelector('[data-quota-item="src-managed"]')!;
    expect(managedRow.textContent).toContain('52%');
    expect(managedRow.textContent).not.toContain('Used 48%');
    expect(managedRow.querySelector('[data-quota-progress]')?.getAttribute('data-remaining-percent')).toBe('52');

    // Never-queried source (status='unknown', no checked_at, empty meters) shows 'Not queried yet' + 'Query' button
    expect(container.querySelector('[data-quota-not-queried="src-unknown"]')?.textContent).toContain('Not queried yet');
    expect(container.querySelector('[data-quota-no-meters="src-unknown"]')).toBeNull();
    await click(container, '[data-quota-query-now="src-unknown"]');
    expect(refreshSource).toHaveBeenCalledWith('src-unknown');

    // Already-queried source with empty meters (status='ready') shows truthful empty-limit copy instead of 'Not queried yet'
    expect(container.querySelector('[data-quota-not-queried="src-ready-empty"]')).toBeNull();
    expect(container.querySelector('[data-quota-no-meters="src-ready-empty"]')?.textContent).toContain('The account reports no limits.');

    // Menu trigger aria-label uses 'More actions for {name}' rather than toggle switch label
    expect(container.querySelector('[data-quota-menu-trigger="src-unknown"]')?.getAttribute('aria-label')).toBe('More actions for OpenRouter');

    // Local usage menu entry is present for openrouter (exact match in listProviders)
    await click(container, '[data-quota-menu-trigger="src-unknown"]');
    const localUsageBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-quota-row-menu] button'))
      .find((btn) => btn.textContent?.includes('View local usage'));
    expect(localUsageBtn).toBeDefined();
    await act(async () => { localUsageBtn!.click(); await new Promise((resolve) => setTimeout(resolve, 5)); });
    expect(container.querySelector('[data-location-full]')?.textContent).toBe('/usage?panel=history&provider=openrouter');

    // Local usage menu entry is NOT present for managed:kimi-code (not in listProviders with same id)
    await click(container, '[data-quota-menu-trigger="src-managed"]');
    const managedLocalBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-quota-row-menu] button'))
      .find((btn) => btn.textContent?.includes('View local usage'));
    expect(managedLocalBtn).toBeUndefined();
  });
  it('renders a retry button when the quota snapshot query fails', async () => {
    mockUseProviderQuotas.mockReturnValue({
      snapshot: undefined, loading: false, isError: true, stale: true, refetch, isRefetching: false,
      refreshSource, setSourceEnabled, refreshingSourceId: undefined,
    });
    const container = await mount();
    expect(container.querySelector('[data-quota-snapshot-error]')).not.toBeNull();
    await click(container, '[data-quota-snapshot-retry]');
    expect(refetch).toHaveBeenCalledOnce();
  });
  it('switches an engine with native readings between Native, Plugin A, and Plugin B without calling plugin read or affecting other rows', async () => {
    let configState: Record<string, unknown> = {
      agent_executor_overrides: {
        'claude-acp': { show_in_profile_list: true },
        'codex-acp': { show_in_profile_list: true },
      },
    };
    client.getConfig.mockImplementation(async () => ({ raw: configState }));
    patchConfig.mockImplementation(async (patch: { agent_executor_overrides?: Record<string, { quota_source?: string | null }> }) => {
      const prevOverrides = (configState['agent_executor_overrides'] ?? {}) as Record<string, Record<string, unknown>>;
      const nextOverrides = { ...prevOverrides };
      for (const [engineId, entry] of Object.entries(patch.agent_executor_overrides ?? {})) {
        const current = { ...nextOverrides[engineId] };
        if (entry.quota_source === null) delete current['quota_source'];
        else if (entry.quota_source !== undefined) current['quota_source'] = entry.quota_source;
        nextOverrides[engineId] = current;
      }
      configState = { ...configState, agent_executor_overrides: nextOverrides };
      return { raw: configState };
    });
    const freshReadAt = new Date(Date.now() - 60_000).toISOString();
    harnessQuotaCached.mockResolvedValue({
      sources: [
        {
          id: 'plugin:alpha/claude',
          label: 'Alpha Quota Bridge',
          engineIds: ['claude-acp'],
          minRefreshIntervalMs: 300_000,
          readAt: freshReadAt,
          readings: [
            { accountId: 'alpha-work@example.test', pool: 'Claude', window: '5h', remaining: 78, unit: 'percent', resetAt: '2026-10-10T16:00:00Z' },
          ],
        },
        {
          id: 'plugin:beta/claude',
          label: 'Beta Telemetry',
          engineIds: ['claude-acp'],
          minRefreshIntervalMs: 600_000,
          readAt: freshReadAt,
          readings: [
            { accountId: 'beta-team@example.test', pool: 'Daily budget', remaining: 42.5, unit: 'money' },
          ],
        },
      ],
    });
    show([
      source({ id: 'provider-native', label: 'Native Provider', kind: 'provider', meters: [meter({ remaining: 19.5 })] }),
      source({
        id: 'executor:claude-acp',
        provider_id: 'claude-acp',
        label: 'Claude Code',
        kind: 'executor',
        supported: true,
        status: 'ready',
        checked_at: '2026-10-10T11:59:00Z',
        meters: [meter({ id: 'native-5h', label: 'Native 5h window', unit: 'percent', unit_label: '%', used: 35, limit: 100 })],
      }),
      source({
        id: 'executor:codex-acp',
        provider_id: 'codex-acp',
        label: 'Codex CLI',
        kind: 'executor',
        supported: true,
        status: 'ready',
        meters: [meter({ id: 'codex-native', label: 'Codex window', unit: 'percent', unit_label: '%', used: 12, limit: 100 })],
      }),
    ]);

    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });

    // Opening the page only reads cache, never calls plugin read
    expect(harnessQuotaCached).toHaveBeenCalledTimes(1);
    expect(harnessQuotaRead).not.toHaveBeenCalled();

    const claudeRow = container.querySelector<HTMLElement>('[data-quota-engine="claude-acp"]')!;
    const codexRow = container.querySelector<HTMLElement>('[data-quota-engine="codex-acp"]')!;
    expect(claudeRow.dataset['engineQuotaMode']).toBe('native');
    expect(claudeRow.textContent).toContain('Native 5h window');
    expect(claudeRow.textContent).toContain('65%');
    expect(claudeRow.querySelector('[data-engine-quota-source="claude-acp"]')?.getAttribute('title')).toContain('Auto instance selection');
    expect(container.textContent).not.toContain('Auto instance selection');

    // Switch to Plugin A
    await selectOption(container, '[data-engine-quota-source="claude-acp"]', 'plugin:alpha/claude');
    expect(patchConfig).toHaveBeenCalledWith({
      agent_executor_overrides: { 'claude-acp': { quota_source: 'plugin:alpha/claude' } },
    });
    expect(harnessQuotaRead).not.toHaveBeenCalled();
    expect(claudeRow.dataset['engineQuotaMode']).toBe('plugin');
    expect(claudeRow.textContent).not.toContain('Native 5h window');
    expect(claudeRow.textContent).toContain('alpha-work@example.test');
    expect(claudeRow.textContent).toContain('78%');

    // Switch to Plugin B
    await selectOption(container, '[data-engine-quota-source="claude-acp"]', 'plugin:beta/claude');
    expect(patchConfig).toHaveBeenLastCalledWith({
      agent_executor_overrides: { 'claude-acp': { quota_source: 'plugin:beta/claude' } },
    });
    expect(harnessQuotaRead).not.toHaveBeenCalled();
    expect(claudeRow.textContent).toContain('beta-team@example.test');
    expect(claudeRow.textContent).toContain('42.50 USD');

    // Other engine and native provider remain completely unaffected
    expect(codexRow.dataset['engineQuotaMode']).toBe('native');
    expect(codexRow.textContent).toContain('Codex window');
    expect(container.querySelector('[data-quota-item="provider-native"]')?.textContent).toContain('19.50 USD');

    // Switch back to Native
    await selectOption(container, '[data-engine-quota-source="claude-acp"]', '');
    expect(patchConfig).toHaveBeenLastCalledWith({
      agent_executor_overrides: { 'claude-acp': { quota_source: null } },
    });
    expect(claudeRow.dataset['engineQuotaMode']).toBe('native');
    expect(claudeRow.textContent).toContain('Native 5h window');
  });
  it('fills in an engine without native quota using multi-bucket plugin readings, distinguishing 0 from unknown and folding model lists', async () => {
    client.getConfig.mockResolvedValue({
      raw: {
        agent_executor_overrides: {
          'agy-cli': { show_in_profile_list: true, quota_source: 'plugin:magpie/agy' },
        },
      },
    });
    harnessQuotaCached.mockResolvedValue({
      sources: [
        {
          id: 'plugin:magpie/agy',
          label: 'Magpie AGY Quota',
          engineIds: ['agy-cli'],
          minRefreshIntervalMs: 300_000,
          readAt: new Date(Date.now() - 60_000).toISOString(),
          readings: [
            {
              accountId: 'work@example.test',
              pool: 'Gemini',
              window: '5h',
              remaining: 84,
              unit: 'percent',
              resetAt: '2026-10-10T15:00:00Z',
              modelIds: ['gemini-3.1-pro-high', 'gemini-3-flash', 'gemini-2.5-pro'],
            },
            {
              accountId: 'work@example.test',
              pool: 'Claude / GPT',
              window: '5h',
              remaining: 0,
              unit: 'percent',
              resetAt: '2026-10-10T14:00:00Z',
              modelIds: ['claude-opus-4-6-thinking', 'claude-sonnet-4-6', 'gpt-5.4'],
            },
            {
              accountId: 'work@example.test',
              pool: 'Claude / GPT',
              window: '7d',
              remaining: undefined,
              unit: 'percent',
              modelIds: ['claude-opus-4-6-thinking'],
            },
            {
              accountId: 'personal@example.test',
              pool: 'Gemini',
              window: '5h',
              remaining: 100,
              unit: 'percent',
              modelIds: ['gemini-3.1-pro-high'],
            },
          ],
        },
      ],
    });
    show([
      source({
        id: 'executor:agy-cli',
        provider_id: 'agy-cli',
        label: 'AGY CLI',
        kind: 'executor',
        supported: false,
        status: 'unsupported',
        meters: [],
      }),
    ]);

    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });

    const agyRow = container.querySelector<HTMLElement>('[data-quota-engine="agy-cli"]')!;
    expect(agyRow.dataset['engineQuotaMode']).toBe('plugin');
    expect(agyRow.querySelector<HTMLElement>('[data-engine-plugin-quota="agy-cli"]')?.dataset['engineQuotaStatus']).toBe('ready');

    // Multi-account fleet defaults to collapsed pool summary; click toggle to expand per-account rows
    expect(agyRow.querySelector('[data-quota-fleet-summary="agy-cli"]')).not.toBeNull();
    expect(agyRow.querySelectorAll('[data-quota-account]')).toHaveLength(0);
    await click(agyRow, '[data-quota-fleet-toggle="agy-cli"]');
    expect(agyRow.querySelectorAll('[data-quota-account]')).toHaveLength(2);

    const workAccount = agyRow.querySelector('[data-quota-account="work@example.test"]')!;
    const buckets = workAccount.querySelectorAll('[data-quota-bucket]');
    expect(buckets).toHaveLength(3);

    // Bucket 0: 84% remaining, foldable 3 models (collapsed by default, expands on click)
    expect(buckets[0]!.textContent).toContain('Gemini');
    expect(buckets[0]!.textContent).toContain('5h');
    expect(buckets[0]!.textContent).toContain('84%');
    expect(buckets[0]!.textContent).not.toContain('gemini-2.5-pro');
    const toggleModelsBtn = buckets[0]!.querySelector<HTMLButtonElement>('[data-reading-models-toggle]')!;
    expect(toggleModelsBtn.textContent).toContain('3 models');
    await act(async () => { toggleModelsBtn.click(); });
    expect(buckets[0]!.textContent).toContain('gemini-2.5-pro');

    // Bucket 1: remaining 0 is explicitly '0%' with exhausted state, NOT 'Unknown'
    expect(buckets[1]!.textContent).toContain('Claude / GPT');
    expect(buckets[1]!.querySelector('[data-reading-state="exhausted"]')?.textContent).toBe('0%');

    // Bucket 2: remaining undefined is explicitly 'Unknown', NOT converted to 0%
    expect(buckets[2]!.textContent).toContain('Claude / GPT');
    expect(buckets[2]!.textContent).toContain('7d');
    expect(buckets[2]!.querySelector('[data-reading-state="exhausted"]')).toBeNull();
    expect(buckets[2]!.querySelector('[data-reading-state="unknown"]')?.textContent).toBe('Unknown');
  });
  it('preserves unread, expired, and failed plugin states and never lets native data masquerade as plugin data on failure', async () => {
    client.getConfig.mockResolvedValue({
      raw: {
        agent_executor_overrides: {
          'claude-acp': { show_in_profile_list: true, quota_source: 'plugin:alpha/claude' },
          'agy-cli': { show_in_profile_list: true, quota_source: 'plugin:magpie/agy' },
        },
      },
    });
    harnessQuotaCached.mockResolvedValue({
      sources: [
        {
          id: 'plugin:alpha/claude',
          label: 'Alpha Quota Bridge',
          engineIds: ['claude-acp'],
          minRefreshIntervalMs: 300_000,
          readAt: '2026-10-10T11:40:00Z',
          readings: undefined,
        },
        {
          id: 'plugin:magpie/agy',
          label: 'Magpie AGY Quota',
          engineIds: ['agy-cli'],
          minRefreshIntervalMs: 300_000,
        },
      ],
    });
    show([
      source({
        id: 'executor:claude-acp',
        provider_id: 'claude-acp',
        label: 'Claude Code',
        kind: 'executor',
        supported: true,
        status: 'ready',
        meters: [meter({ id: 'claude-native-meter', label: 'Native Claude Meter', unit: 'percent', unit_label: '%', used: 22, limit: 100 })],
      }),
      source({
        id: 'executor:agy-cli',
        provider_id: 'agy-cli',
        label: 'AGY CLI',
        kind: 'executor',
        supported: false,
        status: 'unsupported',
        meters: [],
      }),
    ]);

    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });

    const claudeRow = container.querySelector<HTMLElement>('[data-quota-engine="claude-acp"]')!;
    const agyRow = container.querySelector<HTMLElement>('[data-quota-engine="agy-cli"]')!;

    // Expired state on claude-acp (readAt present, readings cleared after TTL) uses compact refresh icon + prompt without misleading credential-expired text
    expect(claudeRow.querySelector<HTMLElement>('[data-engine-plugin-quota="claude-acp"]')?.dataset['engineQuotaStatus']).toBe('expired');
    const expiredBox = claudeRow.querySelector('[data-engine-quota-expired="claude-acp"]')!;
    expect(expiredBox).not.toBeNull();
    expect(expiredBox.textContent).toBe('');
    expect(claudeRow.textContent).not.toContain('Cached reading expired');
    expect(claudeRow.textContent).not.toContain('Expired');
    expect(claudeRow.querySelector('[data-engine-quota-query="claude-acp"]')?.getAttribute('title')).toContain('Cached reading expired');
    expect(claudeRow.textContent).not.toContain('Native Claude Meter');

    // Both unqueried (agy-cli) and expired (claude-acp) selected plugin sources auto-refresh on initial panel open
    expect(harnessQuotaRead).toHaveBeenCalledTimes(2);
    expect(harnessQuotaRead).toHaveBeenCalledWith('plugin:magpie/agy');
    expect(harnessQuotaRead).toHaveBeenCalledWith('plugin:alpha/claude');
    expect(agyRow.querySelector<HTMLElement>('[data-engine-plugin-quota="agy-cli"]')?.dataset['engineQuotaStatus']).toBe('unqueried');
    expect(agyRow.querySelector('[data-engine-quota-unqueried="agy-cli"]')).not.toBeNull();

    // Failing refresh on claude-acp shows error and never falls back to Native Claude Meter
    harnessQuotaRead.mockRejectedValueOnce(new Error('Magpie local bridge unreachable'));
    await click(container, '[data-engine-quota-query="claude-acp"]');
    expect(harnessQuotaRead).toHaveBeenLastCalledWith('plugin:alpha/claude');
    expect(claudeRow.querySelector('[data-engine-quota-error="claude-acp"]')?.textContent).toContain('Magpie local bridge unreachable');
    expect(claudeRow.textContent).not.toContain('Native Claude Meter');
    expect(claudeRow.textContent).not.toContain('22%');

    // Successful refresh on agy-cli updates readings in place
    harnessQuotaRead.mockResolvedValueOnce({
      sources: [
        {
          id: 'plugin:magpie/agy',
          label: 'Magpie AGY Quota',
          engineIds: ['agy-cli'],
          minRefreshIntervalMs: 300_000,
          readAt: new Date(Date.now() - 5_000).toISOString(),
          readings: [{ accountId: 'main@example.test', pool: 'Gemini', window: '5h', remaining: 91, unit: 'percent' }],
        },
      ],
    });
    await click(container, '[data-engine-quota-query="agy-cli"]');
    expect(harnessQuotaRead).toHaveBeenLastCalledWith('plugin:magpie/agy');
    expect(agyRow.querySelector<HTMLElement>('[data-engine-plugin-quota="agy-cli"]')?.dataset['engineQuotaStatus']).toBe('ready');
    expect(agyRow.textContent).toContain('main@example.test');
    expect(agyRow.textContent).toContain('91%');
  });
  it('degrades gracefully when connected to an older server without the harness-quota route', async () => {
    client.klient = { rest: {} };
    client.getConfig.mockResolvedValue({
      raw: { agent_executor_overrides: { 'claude-acp': { show_in_profile_list: true } } },
    });
    show([
      source({
        id: 'executor:claude-acp',
        provider_id: 'claude-acp',
        label: 'Claude Code',
        kind: 'executor',
        supported: true,
        status: 'ready',
        meters: [meter({ id: 'm-native', label: 'Native Window', unit: 'percent', unit_label: '%', used: 10, limit: 100 })],
      }),
    ]);
    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
    const claudeRow = container.querySelector<HTMLElement>('[data-quota-engine="claude-acp"]')!;
    expect(claudeRow.dataset['engineQuotaMode']).toBe('native');
    expect(claudeRow.textContent).toContain('Native Window');
    expect(claudeRow.querySelector('[data-engine-quota-source="claude-acp"]')).toBeNull();
  });
  it('treats HTTP 404 on harnessQuota.cached as an older server while surfacing non-404 catalog errors with retry and preserving loaded sources', async () => {
    client.getConfig.mockResolvedValue({
      raw: {
        agent_executor_overrides: {
          'claude-acp': { show_in_profile_list: true, quota_source: 'plugin:alpha/claude' },
        },
      },
    });
    show([
      source({
        id: 'executor:claude-acp',
        provider_id: 'claude-acp',
        label: 'Claude Code',
        kind: 'executor',
        supported: true,
        status: 'ready',
        meters: [meter({ id: 'm-native', label: 'Native Window', unit: 'percent', unit_label: '%', used: 10, limit: 100 })],
      }),
    ]);

    // 1. Explicit 404 or 40101 local_owner_required is treated as unsupported on this connection (no plugin catalog error banner)
    harnessQuotaCached.mockRejectedValueOnce(Object.assign(new Error('HTTP 404: Not Found'), { code: 404 }));
    const oldServerContainer = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
    expect(oldServerContainer.querySelector('[data-quota-engine-plugin-error]')).toBeNull();

    harnessQuotaCached.mockRejectedValueOnce(Object.assign(new Error('local_owner_required'), { code: 40101, status: 403 }));
    const peerContainer = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
    expect(peerContainer.querySelector('[data-quota-engine-plugin-error]')).toBeNull();

    // 2. Non-404 failure on initial load surfaces error + retry and does not masquerade as pluginMissing
    const freshReadAt = new Date(Date.now() - 30_000).toISOString();
    harnessQuotaCached
      .mockRejectedValueOnce(new Error('Quota service offline'))
      .mockResolvedValueOnce({
        sources: [
          {
            id: 'plugin:alpha/claude',
            label: 'Alpha Quota Bridge',
            engineIds: ['claude-acp'],
            minRefreshIntervalMs: 300_000,
            readAt: freshReadAt,
            readings: [{ accountId: 'alpha@example.test', pool: 'Claude', window: '5h', remaining: 75, unit: 'percent' }],
          },
        ],
      })
      .mockRejectedValueOnce(new Error('Transient network failure'))
      .mockResolvedValueOnce({
        sources: [
          {
            id: 'plugin:alpha/claude',
            label: 'Alpha Quota Bridge',
            engineIds: ['claude-acp'],
            minRefreshIntervalMs: 300_000,
            readAt: freshReadAt,
            readings: [{ accountId: 'alpha@example.test', pool: 'Claude', window: '5h', remaining: 75, unit: 'percent' }],
          },
        ],
      });

    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });

    const claudeRow = container.querySelector<HTMLElement>('[data-quota-engine="claude-acp"]')!;
    expect(container.querySelector('[data-quota-engine-plugin-error]')?.textContent).toContain('Quota service offline');
    expect(claudeRow.querySelector<HTMLElement>('[data-engine-plugin-quota="claude-acp"]')?.dataset['engineQuotaStatus']).toBe('error');
    expect(claudeRow.textContent).not.toContain('unavailable or not enabled');

    // Retry initial load -> succeeds and renders readings
    await click(container, '[data-quota-engine-plugin-retry]');
    expect(container.querySelector('[data-quota-engine-plugin-error]')).toBeNull();
    expect(claudeRow.querySelector<HTMLElement>('[data-engine-plugin-quota="claude-acp"]')?.dataset['engineQuotaStatus']).toBe('ready');
    expect(claudeRow.textContent).toContain('alpha@example.test');
    expect(claudeRow.textContent).toContain('75%');

    // Trigger a config save that invalidates queries while next cached() refetch fails -> preserves loaded catalog & readings
    await selectOption(container, '[data-engine-quota-source="claude-acp"]', 'plugin:alpha/claude');
    expect(claudeRow.querySelector<HTMLElement>('[data-engine-plugin-quota="claude-acp"]')?.dataset['engineQuotaStatus']).toBe('ready');
    expect(claudeRow.textContent).toContain('alpha@example.test');
  });
  it('transitions cached plugin readings from ready to expired once minRefreshIntervalMs elapses on an open page without polling', async () => {
    vi.useFakeTimers();
    try {
      const baseTime = new Date('2026-11-08T12:00:00Z').getTime();
      vi.setSystemTime(baseTime);
      const readAt = new Date(baseTime - 180_000).toISOString();
      client.getConfig.mockResolvedValue({
        raw: {
          agent_executor_overrides: {
            'agy-cli': { show_in_profile_list: true, quota_source: 'plugin:magpie/agy' },
          },
        },
      });
      harnessQuotaCached.mockResolvedValue({
        sources: [
          {
            id: 'plugin:magpie/agy',
            label: 'Magpie AGY Quota',
            engineIds: ['agy-cli'],
            minRefreshIntervalMs: 300_000,
            readAt,
            readings: [{ accountId: 'work@example.test', pool: 'Gemini', window: '5h', remaining: 80, unit: 'percent' }],
          },
        ],
      });
      show([
        source({
          id: 'executor:agy-cli',
          provider_id: 'agy-cli',
          label: 'AGY CLI',
          kind: 'executor',
          supported: false,
          status: 'unsupported',
          meters: [],
        }),
      ]);

      const container = document.createElement('div');
      document.body.append(container);
      const query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <QueryClientProvider client={query}>
            <MemoryRouter initialEntries={['/usage?panel=quota']}>
              <I18nProvider><ProviderQuotaPanel /></I18nProvider>
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
      disposals.push(() => { root.unmount(); query.clear(); container.remove(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });

      const agyRow = container.querySelector<HTMLElement>('[data-quota-engine="agy-cli"]')!;
      expect(agyRow.querySelector<HTMLElement>('[data-engine-plugin-quota="agy-cli"]')?.dataset['engineQuotaStatus']).toBe('ready');
      expect(agyRow.textContent).toContain('80%');
      expect(harnessQuotaCached).toHaveBeenCalledTimes(1);
      expect(harnessQuotaRead).not.toHaveBeenCalled();

      // Advance 119 seconds (total age 299.02s < 300s): still ready
      await act(async () => { await vi.advanceTimersByTimeAsync(119_000); });
      expect(agyRow.querySelector<HTMLElement>('[data-engine-plugin-quota="agy-cli"]')?.dataset['engineQuotaStatus']).toBe('ready');

      // Advance past the 300s minRefreshIntervalMs boundary: transitions to expired without polling while retaining cached meters
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(agyRow.querySelector<HTMLElement>('[data-engine-plugin-quota="agy-cli"]')?.dataset['engineQuotaStatus']).toBe('expired');
      expect(agyRow.querySelector('[data-engine-quota-expired="agy-cli"]')).not.toBeNull();
      expect(agyRow.textContent).toContain('80%');
      expect(harnessQuotaCached).toHaveBeenCalledTimes(1);
      expect(harnessQuotaRead).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('transitions an engine row cleanly when async harnessQuota catalog hydrates (no React #310 hook-order crash) and deduplicates multi-seat model chips', async () => {
    let configState: Record<string, unknown> = {
      agent_executor_overrides: {
        'agy-cli': { show_in_profile_list: true },
      },
    };
    client.getConfig.mockImplementation(async () => ({ raw: configState }));
    patchConfig.mockImplementation(async (patch: { agent_executor_overrides?: Record<string, { quota_source?: string | null }> }) => {
      configState = {
        agent_executor_overrides: {
          'agy-cli': {
            show_in_profile_list: true,
            quota_source: patch.agent_executor_overrides?.['agy-cli']?.quota_source ?? undefined,
          },
        },
      };
      return { raw: configState };
    });

    let resolveCached!: (value: { sources: unknown[] }) => void;
    harnessQuotaCached.mockImplementationOnce(
      () => new Promise((resolve) => { resolveCached = resolve; }),
    );
    show([
      source({
        id: 'executor:agy-cli',
        provider_id: 'agy-cli',
        label: 'AGY CLI',
        kind: 'executor',
        supported: false,
        status: 'unsupported',
        meters: [],
      }),
    ]);

    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

    // Initially !hasQuotaControls (supported=false, selectedSourceId='', matchingPluginSources=[])
    const initialRow = container.querySelector<HTMLElement>('[data-quota-engine="agy-cli"]')!;
    expect(initialRow).not.toBeNull();
    expect(initialRow.dataset['engineQuotaMode']).toBeUndefined();

    // Now async plugin catalog resolves -> hasQuotaControls flips false -> true on the mounted EngineQuotaRow!
    const sharedGeminiModels = ['gemini-3.1-pro-high', 'gemini-3-flash', 'gemini-2.5-pro'];
    await act(async () => {
      resolveCached({
        sources: [
          {
            id: 'plugin:magpie/agy',
            label: 'Magpie AGY Quota',
            engineIds: ['agy-cli'],
            minRefreshIntervalMs: 300_000,
            readAt: new Date(Date.now() - 15_000).toISOString(),
            readings: [
              { accountId: 'seat-1@example.test', pool: 'Gemini', window: '5h', remaining: 88, unit: 'percent', modelIds: sharedGeminiModels },
              { accountId: 'seat-1@example.test', pool: 'Gemini', window: '7d', remaining: 94, unit: 'percent', modelIds: sharedGeminiModels },
              { accountId: 'seat-2@example.test', pool: 'Gemini', window: '5h', remaining: 18, unit: 'percent', modelIds: sharedGeminiModels },
              { accountId: 'seat-2@example.test', pool: 'Gemini', window: '7d', remaining: 62, unit: 'percent', modelIds: sharedGeminiModels },
              { accountId: 'seat-3@example.test', pool: 'Gemini', window: '5h', remaining: 0, unit: 'percent', modelIds: sharedGeminiModels },
              { accountId: 'seat-3@example.test', pool: 'Gemini', window: '7d', remaining: 40, unit: 'percent', modelIds: sharedGeminiModels },
            ],
          },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

    const hydratedRow = container.querySelector<HTMLElement>('[data-quota-engine="agy-cli"]')!;
    // Unset quota_source on an engine without native quota auto-selects the matching plugin source
    expect(hydratedRow.dataset['engineQuotaMode']).toBe('plugin');
    expect(hydratedRow.querySelector('[data-quota-fleet-toggle="agy-cli"]')?.textContent).toContain('2/3 available');

    // Explicitly opting into Native persists 'native' and switches to native mode cleanly
    await selectOption(container, '[data-engine-quota-source="agy-cli"]', '');
    expect(hydratedRow.dataset['engineQuotaMode']).toBe('native');

    // Switching back to the plugin source restores the collapsed pool summary ('2/3 available')
    await selectOption(container, '[data-engine-quota-source="agy-cli"]', 'plugin:magpie/agy');
    expect(hydratedRow.dataset['engineQuotaMode']).toBe('plugin');
    expect(hydratedRow.querySelector('[data-quota-fleet-toggle="agy-cli"]')?.textContent).toContain('2/3 available');
    expect(hydratedRow.querySelector('[data-quota-fleet-summary="agy-cli"]')).not.toBeNull();
    expect(hydratedRow.querySelectorAll('[data-quota-account]')).toHaveLength(0);

    // Expand the multi-account fleet -> renders single matrix header + 3 aligned seat rows with deduplicated desktop header toggle and mobile fallback toggle
    await click(hydratedRow, '[data-quota-fleet-toggle="agy-cli"]');
    expect(hydratedRow.querySelector('[data-quota-matrix-header]')).not.toBeNull();
    expect(hydratedRow.querySelectorAll('[data-quota-account]')).toHaveLength(3);
    expect(hydratedRow.querySelectorAll('[data-quota-matrix-header] [data-reading-models-toggle]')).toHaveLength(1);
    expect(hydratedRow.querySelectorAll('[data-reading-models-toggle="mobile"]')).toHaveLength(1);
    expect(container.textContent).not.toContain('Updated ');
    expect(container.textContent).not.toContain('Read ');
  });

  it('auto-refreshes only never_fetched enabled sources on mount and caps concurrency at 4 for mount and Refresh All', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: Array<() => void> = [];
    refreshSource.mockImplementation(() => new Promise<void>((resolve) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      resolvers.push(() => {
        inFlight -= 1;
        resolve();
      });
    }));

    const unqueriedSources = Array.from({ length: 6 }, (_, index) =>
      source({
        id: `never-fetched-${index}`,
        label: `Fresh ${index}`,
        provider_id: `prov-${index}`,
        status: 'unknown',
        meters: [],
      }),
    );
    const cachedReady = source({
      id: 'already-cached',
      label: 'Cached',
      provider_id: 'cached-prov',
      status: 'ready',
      checked_at: '2026-10-10T11:55:00Z',
      meters: [meter({ id: 'm-cached', unit: 'percent', unit_label: '%', used: 20, remaining: 80, limit: 100 })],
    });
    const disabledSource = source({
      id: 'disabled-never',
      label: 'Disabled',
      provider_id: 'disabled-prov',
      enabled: false,
      status: 'off',
      meters: [],
    });
    show([...unqueriedSources, cachedReady, disabledSource]);

    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    // Initial cached render is immediately visible while bounded background refresh runs (max 4 in-flight)
    expect(container.querySelector('[data-quota-item="already-cached"]')?.textContent).toContain('80%');
    expect(maxInFlight).toBe(4);
    expect(refreshSource).not.toHaveBeenCalledWith('already-cached');
    expect(refreshSource).not.toHaveBeenCalledWith('disabled-never');

    while (resolvers.length > 0) {
      await act(async () => {
        const batch = resolvers.splice(0);
        batch.forEach((fn) => fn());
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    expect(refreshSource).toHaveBeenCalledTimes(6);
    expect(maxInFlight).toBe(4);

    // Refresh All across all 7 enabled sources also caps concurrency at <= 4
    refreshSource.mockClear();
    maxInFlight = 0;
    inFlight = 0;
    const refreshBtn = container.querySelector<HTMLButtonElement>('[data-quota-refresh-button]')!;
    await act(async () => { refreshBtn.click(); await new Promise((resolve) => setTimeout(resolve, 15)); });
    expect(maxInFlight).toBe(4);
    while (resolvers.length > 0) {
      await act(async () => {
        const batch = resolvers.splice(0);
        batch.forEach((fn) => fn());
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    expect(refreshSource).toHaveBeenCalledTimes(7);
    expect(maxInFlight).toBe(4);
  });

  it('renders declared pool and account plugin actions, dispatches performAction to the owning plugin source, and refreshes state', async () => {
    const freshAt = new Date(Date.now() - 5_000).toISOString();
    client.getConfig.mockResolvedValue({
      raw: {
        agent_executor_overrides: {
          'agy-cli': { show_in_profile_list: true, quota_source: 'plugin:magpie/agy' },
        },
      },
    });
    const baseSnapshot = {
      id: 'plugin:magpie/agy',
      label: 'Magpie AGY Quota',
      engineIds: ['agy-cli'],
      minRefreshIntervalMs: 300_000,
      readAt: freshAt,
      actions: [
        { id: 'manage' as const, label: 'Manage pool', scope: 'pool' as const },
        { id: 'set_primary' as const, label: 'Set primary', scope: 'account' as const },
        { id: 'toggle_pause' as const, label: 'Pause', scope: 'account' as const },
      ],
      readings: [
        { accountId: 'acc-1', accountLabel: 'alpha@example.test', pool: 'Gemini', window: '5h', remaining: 75, unit: 'percent' as const },
        { accountId: 'acc-2', accountLabel: 'beta@example.test', pool: 'Gemini', window: '5h', remaining: 40, unit: 'percent' as const },
      ],
    };
    harnessQuotaCached.mockResolvedValue({ sources: [baseSnapshot] });
    harnessQuotaPerformAction.mockResolvedValue({ ok: true, message: 'Switched primary account' });
    harnessQuotaRead.mockResolvedValue({
      sources: [
        {
          ...baseSnapshot,
          readAt: new Date(Date.now() - 1_000).toISOString(),
          readings: [
            { accountId: 'acc-1', accountLabel: 'alpha@example.test', pool: 'Gemini', window: '5h', remaining: 75, unit: 'percent' as const },
            { accountId: 'acc-2', accountLabel: 'beta@example.test', pool: 'Gemini', window: '5h', remaining: 92, unit: 'percent' as const },
          ],
        },
      ],
    });
    show([
      source({
        id: 'executor:agy-cli',
        provider_id: 'agy-cli',
        label: 'AGY CLI',
        kind: 'executor',
        supported: false,
        status: 'unsupported',
        meters: [],
      }),
    ]);

    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    // Pool-scope action renders in row controls and invokes performAction without account_id
    const poolBtn = container.querySelector<HTMLButtonElement>('[data-quota-plugin-action="manage"][data-quota-plugin-source="plugin:magpie/agy"]');
    expect(poolBtn).not.toBeNull();
    await click(container, '[data-quota-plugin-action="manage"][data-quota-plugin-source="plugin:magpie/agy"]');
    expect(harnessQuotaPerformAction).toHaveBeenCalledWith('plugin:magpie/agy', { action: 'manage' });
    expect(harnessQuotaRead).toHaveBeenCalledWith('plugin:magpie/agy');

    // Expand multi-seat fleet matrix and invoke account-scope set_primary & toggle_pause on acc-2
    await click(container, '[data-quota-fleet-summary="agy-cli"]');
    await click(container, '[data-quota-account-action="set_primary"][data-quota-account-action-target="acc-2"]');
    expect(harnessQuotaPerformAction).toHaveBeenCalledWith('plugin:magpie/agy', { action: 'set_primary', account_id: 'acc-2' });
    expect(container.textContent).toContain('92%');

    await click(container, '[data-quota-account-action="toggle_pause"][data-quota-account-action-target="acc-2"]');
    expect(harnessQuotaPerformAction).toHaveBeenCalledWith('plugin:magpie/agy', { action: 'toggle_pause', account_id: 'acc-2' });
  });

  it('ranks endangered sources into overview calibration dials, prints sibling windows visibly, and omits fake rings on limit===null balances', async () => {
    const nowIso = new Date(Date.now() - 2_000).toISOString();
    const reset2h = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const reset3h = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const reset3d = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const reset4h = new Date(Date.now() + 4 * 3_600_000).toISOString();

    client.listExecutors.mockResolvedValue({
      items: [
        { id: 'agy-cli', name: 'AGY CLI', kind: 'cli', enabled: true, detected: true, ready: true, version: '1.0' },
        { id: 'codex', name: 'Codex', kind: 'cli', enabled: true, detected: true, ready: true, version: '1.0' },
      ],
    });
    client.getConfig.mockResolvedValue({
      raw: {
        agent_executor_overrides: {
          'agy-cli': { show_in_profile_list: true, quota_source: 'plugin:magpie/agy' },
          codex: { show_in_profile_list: true, quota_source: 'plugin:magpie/codex' },
        },
      },
    });
    harnessQuotaCached.mockResolvedValue({
      sources: [
        {
          id: 'plugin:magpie/agy',
          label: 'Magpie AGY Pool',
          engineIds: ['agy-cli'],
          minRefreshIntervalMs: 300_000,
          readAt: nowIso,
          readings: [
            { accountId: 'seat-1', accountLabel: 'Seat 01', pool: 'Gemini 4', window: '5h', remaining: 71, unit: 'percent' as const, resetAt: reset3h },
            { accountId: 'seat-1', accountLabel: 'Seat 01', pool: 'Claude / GPT', window: '5h', remaining: 14, unit: 'percent' as const, resetAt: reset2h },
            { accountId: 'seat-1', accountLabel: 'Seat 01', pool: 'Weekly Cap', window: '7d', remaining: 42, unit: 'percent' as const, resetAt: reset3d },
            { accountId: 'seat-2', accountLabel: 'Seat 02', pool: 'Gemini 4', window: '5h', remaining: 88, unit: 'percent' as const, resetAt: reset3h },
            { accountId: 'seat-2', accountLabel: 'Seat 02', pool: 'Claude / GPT', window: '5h', remaining: 90, unit: 'percent' as const, resetAt: reset3h },
            { accountId: 'seat-2', accountLabel: 'Seat 02', pool: 'Weekly Cap', window: '7d', remaining: 80, unit: 'percent' as const, resetAt: reset3d },
          ],
        },
        {
          id: 'plugin:magpie/codex',
          label: 'Magpie Codex Pool',
          engineIds: ['codex'],
          minRefreshIntervalMs: 300_000,
          readAt: nowIso,
          readings: [
            { accountId: 'c-1', accountLabel: 'Codex 01', pool: 'Codex Plus', window: '5h', remaining: 64, unit: 'percent' as const, resetAt: reset4h },
          ],
        },
      ],
    });

    show([
      source({
        id: 'provider:kimi',
        provider_id: 'kimi',
        label: 'Kimi Official',
        meters: [meter({
          id: 'bal',
          label: 'Remaining balance',
          unit: 'money',
          currency: 'USD',
          used: 18,
          limit: 100,
          remaining: 82,
          scope: 'account',
        })],
      }),
      source({
        id: 'provider:anthropic',
        provider_id: 'anthropic',
        label: 'Anthropic Pro',
        meters: [meter({
          id: 'prepaid',
          label: 'Prepaid credits',
          unit: 'money',
          currency: 'USD',
          used: 142,
          limit: 200,
          remaining: 58,
          scope: 'account',
        })],
      }),
      source({
        id: 'provider:deepseek',
        provider_id: 'deepseek',
        label: 'DeepSeek API',
        meters: [meter({
          id: 'wallet',
          label: 'Balance',
          unit: 'money',
          unit_label: 'CNY',
          currency: 'CNY',
          used: null,
          limit: null,
          remaining: 82.4,
          scope: 'account',
        })],
      }),
      source({
        id: 'executor:agy-cli',
        provider_id: 'agy-cli',
        label: 'AGY CLI',
        kind: 'executor',
        supported: false,
        status: 'unsupported',
        meters: [],
      }),
      source({
        id: 'executor:codex',
        provider_id: 'codex',
        label: 'Codex',
        kind: 'executor',
        supported: false,
        status: 'unsupported',
        meters: [],
      }),
    ]);

    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    // Top 3 dials (>=800px default): AGY CLI (14% depleting), Anthropic Pro (29% low), Codex (64% fast burn)
    const dials = [...container.querySelectorAll<HTMLElement>('[data-quota-overview-dials] [data-quota-dial]')].map(
      (el) => el.dataset['quotaDial'],
    );
    expect(dials).toEqual(['engine:agy-cli', 'provider:anthropic', 'engine:codex']);

    // AGY CLI dial visibly prints outer (Claude / GPT), inner (Weekly Cap), AND sibling (Gemini 4)
    const agyDial = container.querySelector('[data-quota-dial="engine:agy-cli"]')!;
    expect(agyDial.textContent).toContain('Claude / GPT');
    expect(agyDial.textContent).toContain('Weekly Cap');
    expect(agyDial.textContent).toContain('Gemini 4');
    expect(agyDial.textContent).toContain('71%');

    // DeepSeek (limit: null) renders clean typography with zero progress gauge
    const deepseekRow = container.querySelector('[data-quota-item="provider:deepseek"]')!;
    expect(deepseekRow.textContent).toContain('82.40 CNY');
    expect(deepseekRow.querySelector('[data-quota-progress]')).toBeNull();
  });

  it('caps combined mount + header refresh concurrency at <= 4 with in-flight deduplication', async () => {
    const resolvers: Array<() => void> = [];
    let inFlight = 0;
    let peakInFlight = 0;

    refreshSource.mockImplementation(async (id: string) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise<void>((resolve) => { resolvers.push(resolve); });
      inFlight -= 1;
      return source({ id, provider_id: id.replace('provider:', ''), status: 'ready', checked_at: '2026-11-24T12:00:00Z' });
    });

    const sixNeverFetched = Array.from({ length: 6 }, (_, idx) =>
      source({
        id: `provider:p${idx}`,
        provider_id: `p${idx}`,
        label: `Provider ${idx}`,
        status: 'unknown',
        checked_at: undefined,
        data_as_of: undefined,
        meters: [],
      }),
    );
    show(sixNeverFetched);
    client.listProviders.mockResolvedValue({
      items: sixNeverFetched.map((s) => ({
        id: s.provider_id,
        label: s.label,
        protocol: 'openai',
        capabilities: [],
        configured: true,
        auth_state: 'ready',
      })),
    });

    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
    expect(peakInFlight).toBeLessThanOrEqual(4);

    // Click Header Refresh while mount auto-refresh still holds all 4 slots:
    const headerBtn = container.querySelector<HTMLButtonElement>('[data-quota-refresh-button]')!;
    await act(async () => { headerBtn.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
    expect(peakInFlight).toBeLessThanOrEqual(4);

    while (resolvers.length > 0) {
      const batch = resolvers.splice(0);
      await act(async () => {
        for (const r of batch) r();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    expect(inFlight).toBe(0);
    // In-flight deduplication prevented duplicate concurrent calls for already-queued sources:
    expect(refreshSource).toHaveBeenCalledTimes(6);
  });

  it('renders native Antigravity 5h/weekly meters with account label and multi-account token renewal settings link', async () => {
    client.getConfig.mockResolvedValue({
      raw: {
        agent_executor_overrides: {
          'antigravity-acp': { show_in_profile_list: true },
        },
        agent_executor_instances: {
          'instance-agy-work': {
            source_executor: 'antigravity-acp',
            display_name: 'Antigravity · Work',
            show_in_profile_list: true,
          },
        },
      },
    });
    show([
      source({
        id: 'executor:antigravity-acp',
        provider_id: 'antigravity-acp',
        label: 'Antigravity',
        account_label: 'alex@example.com',
        kind: 'executor',
        supported: true,
        status: 'ready',
        meters: [
          meter({ id: 'gemini-5h', label: 'Gemini · 5h', remaining: 82, used: 18, limit: 100 }),
          meter({ id: 'gemini-weekly', label: 'Gemini · Weekly', remaining: 64, used: 36, limit: 100 }),
          meter({ id: 'claude-5h', label: 'Claude & GPT · 5h', remaining: 55, used: 45, limit: 100 }),
          meter({ id: 'claude-weekly', label: 'Claude & GPT · Weekly', remaining: 40, used: 60, limit: 100 }),
        ],
      }),
      source({
        id: 'executor:antigravity-acp:instance-agy-work',
        provider_id: 'instance-agy-work',
        label: 'Antigravity · Work',
        account_label: 'work@example.com',
        kind: 'executor',
        supported: true,
        status: 'auth_required',
        message: 'Antigravity CLI token expired',
        meters: [],
      }),
    ]);

    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    expect(container.querySelector('[data-quota-empty]')).toBeNull();
    expect(container.textContent).not.toContain('No quota information available');

    const primaryRow = container.querySelector('[data-quota-engine="antigravity-acp"]');
    expect(primaryRow).not.toBeNull();
    expect(primaryRow?.textContent).toContain('alex@example.com');
    expect(primaryRow?.textContent).toContain('82%');
    expect(primaryRow?.textContent).toContain('40%');
    expect(primaryRow?.querySelectorAll('[data-quota-progress]').length).toBe(4);

    const workRow = container.querySelector('[data-quota-engine="instance-agy-work"]');
    expect(workRow).not.toBeNull();
    expect(workRow?.textContent).toContain('work@example.com');
    expect(workRow?.textContent).toContain('Antigravity CLI token expired');
    expect(workRow?.querySelector('[data-quota-engine-auth-settings]')).not.toBeNull();
  });

  it('links open_plugin_panel auth actions directly to the plugin settings panel and renders model/window meters', async () => {
    show([
      source({
        id: 'plugin-quota:acme-bridge-plugin/acme-quota/acct-1',
        provider_id: 'acme-bridge',
        label: 'Acme Bridge (Alice)',
        account_label: 'alice@example.test',
        revision: '1:rev-1',
        kind: 'provider',
        status: 'ready',
        auth: {
          action: 'open_plugin_panel',
          provider: 'acme-bridge',
          plugin_id: 'acme-bridge-plugin',
          panel_id: 'accounts',
        },
        meters: [
          {
            id: 'model-alpha',
            label: 'Alpha 1',
            unit: 'percent',
            unit_label: '%',
            scope: 'model',
            used: 20,
            limit: 100,
            remaining: 80,
            status: 'ready',
          },
          {
            id: 'win-5h',
            label: '5h window',
            unit: 'percent',
            unit_label: '%',
            scope: 'window',
            used: 35,
            limit: 100,
            remaining: 65,
            status: 'ready',
          },
        ],
      }),
      source({
        id: 'plugin-quota:acme-auth-plugin/acme-quota:signin',
        provider_id: 'acme-auth',
        label: 'Acme Sign-In',
        account_label: 'Not signed in',
        revision: '1:empty',
        kind: 'provider',
        status: 'auth_required',
        auth: {
          action: 'open_plugin_panel',
          provider: 'acme-auth',
          plugin_id: 'acme-auth-plugin',
          panel_id: 'login',
        },
        meters: [],
      }),
    ]);

    const container = await mount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    expect(container.textContent).toContain('Alpha 1');
    expect(container.textContent).toContain('5h window');
    const authLink = container.querySelector<HTMLAnchorElement>(
      'a[href="/settings/plugins?plugin=acme-auth-plugin&panel=login"]',
    );
    expect(authLink).not.toBeNull();
  });

  it('renders exhausted 0% remaining cleanly without bogus depleting ETA, keeps 0% used warning-free, and places dial subtitle below SVG', async () => {
    localStorage.setItem('kiki.locale', 'zh');
    const reset5h = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const reset7d = new Date(Date.now() + 28 * 3_600_000).toISOString();
    show([
      source({
        id: 'provider:axon',
        provider_id: 'axon',
        label: 'axon',
        account_label: '此提供商的 API Key',
        meters: [
          meter({
            id: 'pool-kimi-5h',
            label: 'Kimi K3.1 Pro · 5h',
            unit: 'percent',
            unit_label: '%',
            currency: undefined,
            used: 52,
            limit: 100,
            remaining: 48,
            window: { label: 'Kimi K3.1 Pro · 5h', duration_seconds: 18_000, reset_at: reset5h },
          }),
          meter({
            id: 'pool-kimi-7d',
            label: 'Kimi K3.1 Pro · 7d',
            unit: 'percent',
            unit_label: '%',
            currency: undefined,
            used: 100,
            limit: 100,
            remaining: 0,
            window: { label: 'Kimi K3.1 Pro · 7d', duration_seconds: 604_800, reset_at: reset7d },
          }),
        ],
      }),
    ]);

    const container = await mount();
    const dial = container.querySelector('[data-quota-dial="provider:axon"]')!;
    expect(dial).not.toBeNull();
    expect(dial.textContent).not.toContain('将在重置前用完');
    expect(dial.textContent).not.toContain('即将耗尽');
    expect(dial.querySelector('[data-quota-pace="exhausted"]')?.textContent).toBe('已耗尽');
    const subtitle = dial.querySelector('[data-quota-dial-subtitle]');
    expect(subtitle?.textContent).toBe('Kimi K3.1 Pro · 7d');
    expect(dial.querySelector('svg')?.contains(subtitle)).toBe(false);

    // Unused 7d (0% used / 100% remaining): 5h (48%) is selected as hero with zero depletion warning.
    show([
      source({
        id: 'provider:axon-fresh',
        provider_id: 'axon-fresh',
        label: 'axon-fresh',
        account_label: '此提供商的 API Key',
        meters: [
          meter({
            id: 'pool-kimi-5h',
            label: 'Kimi K3.1 Pro · 5h',
            unit: 'percent',
            unit_label: '%',
            currency: undefined,
            used: 52,
            limit: 100,
            remaining: 48,
            window: { label: 'Kimi K3.1 Pro · 5h', duration_seconds: 18_000, reset_at: reset5h },
          }),
          meter({
            id: 'pool-kimi-7d',
            label: 'Kimi K3.1 Pro · 7d',
            unit: 'percent',
            unit_label: '%',
            currency: undefined,
            used: 0,
            limit: 100,
            remaining: 100,
            window: { label: 'Kimi K3.1 Pro · 7d', duration_seconds: 604_800, reset_at: reset7d },
          }),
        ],
      }),
    ]);
    const container2 = await mount();
    const dial2 = container2.querySelector('[data-quota-dial="provider:axon-fresh"]')!;
    expect(dial2.querySelector('[data-quota-dial-subtitle]')?.textContent).toBe('Kimi K3.1 Pro · 5h');
    expect(dial2.querySelector('[data-quota-pace]')).toBeNull();
  });

  it('rounds CNY dial titles consistently and compacts large unbounded spent/token meters without conflating used with balance', async () => {
    show([
      source({
        id: 'kiki-quota-cny',
        provider_id: 'kiki-quota',
        label: 'Kiki Quota',
        meters: [
          meter({
            id: 'cny-balance',
            label: 'Remaining balance',
            unit: 'money',
            unit_label: 'CNY',
            currency: 'CNY',
            used: 700.001,
            limit: 2000,
            remaining: 1299.999,
          }),
          meter({
            id: 'personal-tokens-7d',
            label: 'Personal · 7d tokens',
            unit: 'count',
            unit_label: 'tokens',
            currency: undefined,
            used: 4_638_000_000,
            limit: null,
            remaining: null,
          }),
        ],
      }),
      source({
        id: 'openrouter-unlimited',
        provider_id: 'openrouter',
        label: 'OpenRouter Key',
        meters: [
          meter({
            id: 'key-limit',
            label: 'API Key limit',
            unit: 'money',
            unit_label: 'USD',
            currency: 'USD',
            scope: 'key',
            used: 4140.05,
            limit: null,
            remaining: null,
          }),
        ],
      }),
      source({
        id: 'balance-large',
        provider_id: 'deepseek',
        label: 'DeepSeek',
        meters: [
          meter({
            id: 'large-balance',
            label: 'Balance',
            unit: 'money',
            unit_label: 'USD',
            currency: 'USD',
            used: null,
            limit: null,
            remaining: 4140.05,
          }),
          meter({
            id: 'capped-used-only',
            label: 'Monthly cap',
            unit: 'money',
            unit_label: 'CNY',
            currency: 'CNY',
            used: 700.001,
            limit: 2000,
            remaining: null,
          }),
          meter({
            id: 'pct-used-only',
            label: '5h window',
            unit: 'percent',
            unit_label: '%',
            currency: undefined,
            used: 20,
            limit: 100,
            remaining: null,
          }),
          meter({
            id: 'credits-frac-large',
            label: 'Bonus credits',
            unit: 'credits',
            unit_label: 'credits',
            currency: undefined,
            used: null,
            limit: null,
            remaining: 4140.05,
          }),
          meter({
            id: 'credits-frac-small',
            label: 'Trial credits',
            unit: 'credits',
            unit_label: 'credits',
            currency: undefined,
            used: null,
            limit: null,
            remaining: 12.5,
          }),
        ],
      }),
    ]);

    const container = await mount();

    const kikiDial = container.querySelector('[data-quota-dial="kiki-quota-cny"]')!;
    const dialHeadline = kikiDial.querySelector<HTMLElement>('[title="¥1,300.00"]');
    expect(dialHeadline?.textContent).toBe('¥1.30k');
    expect(kikiDial.querySelector('[title="¥1,299.00"]')).toBeNull();
    const cnyRow = kikiDial.querySelector('[data-quota-meter="cny-balance"]')!;
    expect(cnyRow.textContent).toContain('¥1.30k / ¥2.00k');
    expect(cnyRow.textContent).not.toContain('Used');
    expect(cnyRow.querySelector('[data-meter-exact]')?.textContent).toBe('1,300.00 / 2,000.00 CNY');

    const tokensRow = kikiDial.querySelector('[data-quota-meter="personal-tokens-7d"]')!;
    expect(tokensRow.textContent).toContain('Used 4.64B tokens');
    expect(tokensRow.getAttribute('data-meter-detail')).toBe('Used 4,638,000,000 tokens');
    expect(tokensRow.querySelector('[data-meter-exact]')?.textContent).toBe('4,638,000,000 tokens');

    const openRouterRow = container.querySelector('[data-quota-meter="key-limit"]')!;
    expect(openRouterRow.textContent).toContain('Used $4.14k');
    expect(openRouterRow.getAttribute('data-meter-detail')).toBe('Used 4,140.05 USD');
    expect(openRouterRow.querySelector('[data-meter-exact]')?.textContent).toBe('4,140.05 USD');

    const balanceRow = container.querySelector('[data-quota-meter="large-balance"]')!;
    expect(balanceRow.textContent).toContain('$4.14k');
    expect(balanceRow.textContent).not.toContain('Used');
    expect(balanceRow.querySelector('[data-meter-exact]')?.textContent).toBe('4,140.05 USD');

    const cappedUsedOnlyRow = container.querySelector('[data-quota-meter="capped-used-only"]')!;
    expect(cappedUsedOnlyRow.textContent).toContain('¥1.30k / ¥2.00k');
    expect(cappedUsedOnlyRow.textContent).not.toContain('Used');
    expect(cappedUsedOnlyRow.querySelector('[data-meter-exact]')?.textContent).toBe('1,300.00 / 2,000.00 CNY');

    const pctUsedOnlyRow = container.querySelector('[data-quota-meter="pct-used-only"]')!;
    expect(pctUsedOnlyRow.textContent).toContain('80%');
    expect(pctUsedOnlyRow.textContent).not.toContain('Used');
    expect(pctUsedOnlyRow.querySelector('[data-meter-exact]')).toBeNull();

    const creditsFracLargeRow = container.querySelector('[data-quota-meter="credits-frac-large"]')!;
    expect(creditsFracLargeRow.textContent).toContain('4.14k credits');
    expect(creditsFracLargeRow.querySelector('[data-meter-exact]')?.textContent).toBe('4,140.05 credits');

    const creditsFracSmallRow = container.querySelector('[data-quota-meter="credits-frac-small"]')!;
    expect(creditsFracSmallRow.textContent).toContain('12.5 credits');
    expect(creditsFracSmallRow.querySelector('[data-meter-exact]')).toBeNull();
  });
});
