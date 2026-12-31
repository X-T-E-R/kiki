import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('kimi.plugin.json', import.meta.url), 'utf8'))['x-kiki'];
let handle;
export function register(api) {
  handle = api.registerLlmProvider(manifest.llmProviders[0], {
    async describe({ settings, signal }) {
      const { baseUrl, auth, key, revision } = JSON.parse(settings.connection);
      const identity = await fetch(`${baseUrl}/identity`, { signal, redirect: 'error' });
      if (!identity.ok || await identity.text() !== 'relay') throw new Error('Not a relay');
      const response = await fetch(`${baseUrl}/catalog`, {
        signal, redirect: 'error', headers: key ? { authorization: `Bearer ${key}` } : {},
      });
      if (!response.ok) throw new Error('Catalog unavailable');
      const { models, sessionHeader, targetUrl, statusText } = await response.json();
      return { readiness: 'ready', statusText, models, target: { baseUrl: targetUrl ?? baseUrl, auth, revision, sessionHeader } };
    },
  });
  api.registerProviderQuotaSource(manifest.providerQuotaSources[0], {
    async listTargets({ settings }) {
      return [{ id: 'pool', label: 'Pool', active: true, revision: JSON.parse(settings.connection).revision }];
    },
    async read(_target, { settings, signal }) {
      const { baseUrl } = JSON.parse(settings.connection);
      return (await fetch(`${baseUrl}/quota`, { signal })).json();
    },
  });
}

export function handlePanelRequest(action, args, ctx) {
  if (action === 'bind') return ctx.credentials.set('connection', args.value);
  if (action === 'process') return ctx.managedProcess(args);
  if (action === 'refresh') { handle.invalidate(); return true; }
  if (action === 'leak') return { value: JSON.parse(ctx.settings.connection).key };
  return ctx.credentials.status('connection');
}
