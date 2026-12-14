import type { NbSearchCapabilities } from './nbSearch';

const MISMATCH_PREFIX = 'MANAGED_CREDENTIALS_MISMATCH:';
const EXECUTION_MODE_ORDER = ['sync', 'async'] as const;
const FETCH_INPUT_KIND_ORDER = ['url', 'inline_text', 'inline_bytes', 'file'] as const;
const FETCH_REPRESENTATION_ORDER = ['markdown', 'text'] as const;
const SEARCH_LIMIT_KEY_ORDER = ['max_queries', 'max_results', 'max_timeout_ms', 'max_inline_bytes'] as const;
const FETCH_LIMIT_KEY_ORDER = ['max_source_bytes', 'max_response_bytes', 'max_content_chars', 'max_redirects', 'max_timeout_ms', 'max_inline_bytes'] as const;
const FETCH_INPUT_KEY_ORDER = ['kind', 'enabled', 'max_bytes', 'media_types', 'scope_ids'] as const;

function compareLex(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareCanonical(left: string, right: string, order: readonly string[]): number {
  const leftIndex = order.indexOf(left);
  const rightIndex = order.indexOf(right);
  if (leftIndex !== -1 && rightIndex !== -1) return leftIndex - rightIndex;
  if (leftIndex !== -1) return -1;
  if (rightIndex !== -1) return 1;
  return compareLex(left, right);
}

function sortUniqueStrings(values: readonly string[], order?: readonly string[]): string[] {
  const unique = [...new Set(values)];
  return order === undefined
    ? unique.toSorted(compareLex)
    : unique.toSorted((left, right) => compareCanonical(left, right, order));
}

function canonicalRecord(
  record: object,
  preferredKeys: readonly string[],
): Record<string, unknown> {
  const ordered: Record<string, unknown> = {};
  const entries = Object.entries(record).toSorted(([left], [right]) => compareCanonical(left, right, preferredKeys));
  for (const [key, value] of entries) {
    if (value !== undefined) ordered[key] = value;
  }
  return ordered;
}

function canonicalFetchInput(
  input: NbSearchCapabilities['fetch']['inputs'][number],
): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...input };
  if (input.media_types !== undefined) {
    normalized['media_types'] = sortUniqueStrings(input.media_types);
  }
  if ('scope_ids' in input && Array.isArray(input.scope_ids)) {
    normalized['scope_ids'] = sortUniqueStrings(input.scope_ids);
  }
  return canonicalRecord(normalized, FETCH_INPUT_KEY_ORDER);
}

export function formatManagedCredentialMismatchHint(issues: readonly string[] | undefined): string {
  if (issues === undefined || issues.length === 0) return '';
  const slots = sortUniqueStrings(
    issues
      .filter((issue) => issue.startsWith(MISMATCH_PREFIX))
      .map((issue) => issue.slice(MISMATCH_PREFIX.length))
      .filter((slot) => slot.length > 0),
  );
  if (slots.length === 0) return '';
  return `Managed credential binding mismatch for slot(s): ${slots.join(', ')} (stored gui-credentials.json fingerprint no longer matches current config/base_url). Re-save the API key in Settings -> Search & Fetch, or configure a same-origin [providers.<id>] API key.`;
}

export function describeCapabilities(capabilities: NbSearchCapabilities): { expiresAt: number; search: string; fetch: string } {
  const now = Date.now();
  const available = capabilities.config_source?.availability !== 'unavailable';
  const issues = capabilities.config_source?.issues;
  const sortedIssues = issues === undefined ? [] : sortUniqueStrings(issues);
  const sourceStatus = available ? '' : `Configuration source unavailable: ${sortedIssues.length > 0 ? sortedIssues.join(', ') : 'unknown configuration issue'}.`;
  const mismatchWarning = available ? formatManagedCredentialMismatchHint(issues) : '';
  const lanes = available
    ? capabilities.search.lanes
      .filter((lane) => lane.availability === 'ready')
      .toSorted((left, right) => compareLex(left.id, right.id))
    : [];
  const presets = [...capabilities.search.presets].toSorted((left, right) => compareLex(left.name, right.name));
  const chains = [...capabilities.fetch.chains].toSorted((left, right) =>
    compareCanonical(left.input_kind, right.input_kind, FETCH_INPUT_KIND_ORDER)
    || compareCanonical(left.representation, right.representation, FETCH_REPRESENTATION_ORDER),
  );
  const inputs = [...capabilities.fetch.inputs]
    .toSorted((left, right) => compareCanonical(left.kind, right.kind, FETCH_INPUT_KIND_ORDER))
    .map(canonicalFetchInput);
  const pipelines = [...capabilities.fetch.pipelines].toSorted((left, right) => compareLex(left.id, right.id));
  const defaultLane = capabilities.search.default_lane;
  const search = [sourceStatus, mismatchWarning,
    defaultLane === undefined ? 'Default search lane: not configured. Select an available lane or preset explicitly.' : `Configured default search lane: ${defaultLane} (${lanes.some((lane) => lane.id === defaultLane && lane.execution_modes.includes('sync')) ? 'ready for sync' : 'unavailable for sync'}).`,
    'Available search lanes:',
    ...lanes.map((lane) => `- ${lane.id}: ${lane.output.channel === 'results' ? 'ranked source links and snippets' : 'typed provider answer/context; inspect its cited sources'}; output ${lane.output.channel} (${lane.output.schema_id}); execution ${sortUniqueStrings(lane.execution_modes, EXECUTION_MODE_ORDER).join(', ')}; latency ${lane.latency}, cost ${lane.cost}.`),
    ...(lanes.length === 0 ? ['(none)'] : []),
    `Presets: ${presets.map((preset) => `${preset.name} [${preset.lanes.join(', ')}] (${preset.availability}; ${sortUniqueStrings(preset.execution_modes, EXECUTION_MODE_ORDER).join(', ')})`).join('; ') || '(none)'}.`,
    `Search limits: ${JSON.stringify(canonicalRecord(capabilities.search.limits, SEARCH_LIMIT_KEY_ORDER))}.`,
  ].filter(Boolean).join('\n');
  const fetch = [sourceStatus, mismatchWarning,
    'Configured fetch chains (default representation: markdown):',
    ...chains.map((chain) => `- ${chain.input_kind}/${chain.representation}: ${chain.pipelines.join(' -> ')}.`),
    ...(chains.length === 0 ? ['(none)'] : []),
    `Fetch inputs: ${inputs.length > 0 ? JSON.stringify(inputs) : '(none)'}.`,
    'Fetch pipelines:',
    ...pipelines.map((pipeline) => `- ${pipeline.id}: ${pipeline.availability}; inputs ${sortUniqueStrings(pipeline.input_kinds, FETCH_INPUT_KIND_ORDER).join(', ')}; representations ${sortUniqueStrings(pipeline.representations, FETCH_REPRESENTATION_ORDER).join(', ')}; execution ${sortUniqueStrings(pipeline.execution_modes, EXECUTION_MODE_ORDER).join(', ')}; egress ${pipeline.egress}.`),
    ...(pipelines.length === 0 ? ['(none)'] : []),
    `Fetch limits: ${JSON.stringify(canonicalRecord(capabilities.fetch.limits, FETCH_LIMIT_KEY_ORDER))}.`,
    ...(capabilities.fetch.routing === undefined ? [] : [`URL routing: ${capabilities.fetch.routing.enabled ? 'enabled' : 'disabled'}; built-in package ${capabilities.fetch.routing.package.id}@${capabilities.fetch.routing.package.version} (${capabilities.fetch.routing.builtin_enabled ? 'enabled' : 'disabled'}); user rules ${capabilities.fetch.routing.rules.length}. Route and actual attempts are returned in fetch receipts.`]),
  ].filter(Boolean).join('\n');
  return { expiresAt: now + 60_000, search, fetch };
}
