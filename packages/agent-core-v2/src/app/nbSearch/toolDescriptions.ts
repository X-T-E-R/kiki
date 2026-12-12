import type { NbSearchCapabilities } from './nbSearch';

const MISMATCH_PREFIX = 'MANAGED_CREDENTIALS_MISMATCH:';

export function formatManagedCredentialMismatchHint(issues: readonly string[] | undefined): string {
  if (issues === undefined || issues.length === 0) return '';
  const slots = issues
    .filter((issue) => issue.startsWith(MISMATCH_PREFIX))
    .map((issue) => issue.slice(MISMATCH_PREFIX.length))
    .filter((slot) => slot.length > 0);
  if (slots.length === 0) return '';
  return `Managed credential binding mismatch for slot(s): ${slots.join(', ')} (stored gui-credentials.json fingerprint no longer matches current config/base_url). Re-save the API key in Settings -> Search & Fetch, or configure a same-origin [providers.<id>] API key.`;
}

export function describeCapabilities(capabilities: NbSearchCapabilities): { expiresAt: number; search: string; fetch: string } {
  const now = Date.now();
  const available = capabilities.config_source?.availability !== 'unavailable';
  const issues = capabilities.config_source?.issues;
  const sourceStatus = available ? '' : `Configuration source unavailable: ${issues !== undefined && issues.length > 0 ? issues.join(', ') : 'unknown configuration issue'}.`;
  const mismatchWarning = available ? formatManagedCredentialMismatchHint(issues) : '';
  const lanes = available ? capabilities.search.lanes.filter((lane) => lane.availability === 'ready') : [];
  const defaultLane = capabilities.search.default_lane;
  const search = [sourceStatus, mismatchWarning,
    defaultLane === undefined ? 'Default search lane: not configured. Select an available lane or preset explicitly.' : `Configured default search lane: ${defaultLane} (${lanes.some((lane) => lane.id === defaultLane && lane.execution_modes.includes('sync')) ? 'ready for sync' : 'unavailable for sync'}).`,
    'Available search lanes:',
    ...lanes.map((lane) => `- ${lane.id}: ${lane.output.channel === 'results' ? 'ranked source links and snippets' : 'typed provider answer/context; inspect its cited sources'}; output ${lane.output.channel} (${lane.output.schema_id}); execution ${lane.execution_modes.join(', ')}; latency ${lane.latency}, cost ${lane.cost}.`),
    ...(lanes.length === 0 ? ['(none)'] : []),
    `Presets: ${capabilities.search.presets.map((preset) => `${preset.name} [${preset.lanes.join(', ')}] (${preset.availability}; ${preset.execution_modes.join(', ')})`).join('; ') || '(none)'}.`,
    `Search limits: ${JSON.stringify(capabilities.search.limits)}.`,
  ].filter(Boolean).join('\n');
  const fetch = [sourceStatus, mismatchWarning,
    'Configured fetch chains (default representation: markdown):',
    ...capabilities.fetch.chains.map((chain) => `- ${chain.input_kind}/${chain.representation}: ${chain.pipelines.join(' -> ')}.`),
    ...(capabilities.fetch.chains.length === 0 ? ['(none)'] : []),
    `Fetch inputs: ${capabilities.fetch.inputs.length > 0 ? JSON.stringify(capabilities.fetch.inputs) : '(none)'}.`,
    'Fetch pipelines:',
    ...capabilities.fetch.pipelines.map((pipeline) => `- ${pipeline.id}: ${pipeline.availability}; inputs ${pipeline.input_kinds.join(', ')}; representations ${pipeline.representations.join(', ')}; execution ${pipeline.execution_modes.join(', ')}; egress ${pipeline.egress}.`),
    ...(capabilities.fetch.pipelines.length === 0 ? ['(none)'] : []),
    `Fetch limits: ${JSON.stringify(capabilities.fetch.limits)}.`,
    ...(capabilities.fetch.routing === undefined ? [] : [`URL routing: ${capabilities.fetch.routing.enabled ? 'enabled' : 'disabled'}; built-in package ${capabilities.fetch.routing.package.id}@${capabilities.fetch.routing.package.version} (${capabilities.fetch.routing.builtin_enabled ? 'enabled' : 'disabled'}); user rules ${capabilities.fetch.routing.rules.length}. Route and actual attempts are returned in fetch receipts.`]),
  ].filter(Boolean).join('\n');
  return { expiresAt: now + 60_000, search, fetch };
}
