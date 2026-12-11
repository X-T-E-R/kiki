import { describe, expect, it } from 'vitest';

import {
  VIBE_CAFE_INGEST_ENDPOINT,
  VIBE_CAFE_ORIGIN,
  VIBE_FRIENDS_INGEST_ENDPOINT,
  VIBE_FRIENDS_ORIGIN,
  VIBE_LEGACY_ORIGINS,
  canonicalVibeIngestEndpoint,
  canonicalVibeOrigin,
  collectorHandoffIdentitySchema,
  isLegacyVibeOrigin,
  isOfficialVibeIngestEndpoint,
  isOfficialVibeOrigin,
  sameVibeIngestEndpoint,
  usageExportTargetSchema,
  usageImportBundleSchema,
  usageImportExportQuerySchema,
  usageImportListResponseSchema,
  usageImportPeerTransferSchema,
  usageImportSourceIdSchema,
  usageImportSourceSummarySchema,
  usagePricingQuerySchema,
  usagePricingResponseSchema,
  usagePricingUpdateSchema,
  usageQuerySchema,
  usageResponseSchema,
} from '../index';
import { matchConnectionOperation, connectionOperationPath } from '../rest/connection-operations';

function makeBaselineResponse() {
  return {
    query: {
      granularity: 'day',
      range: { preset: 'all', start_at: null, end_at: null, defaulted_to_all_history: true },
      dimension: 'model',
      models: [],
      providers: [],
      agent_ids: [],
      workspace_ids: [],
      include_archived: false,
      timezone_offset_minutes: 0,
    },
    summary: {
      tokens: { input_other: 0, output: 0, input_cache_read: 0, input_cache_creation: 0 },
      cost_usd_estimated: 0,
      cost_unknown: false,
      session_count: 0,
    },
    trend: [],
    sessions: { items: [], total: 0, has_more: false, next_page_token: null },
    reliability: {
      complete: true,
      coverage: { earliest_at: null, latest_at: null },
      scanned_sessions: 0,
      incomplete_sessions: 0,
      unknown_price_models: [],
      includes_deleted_sessions: false,
      incomplete_reason: null,
    },
  };
}

describe('usage REST schemas', () => {
  it('validates per-token currency prices and explicit override removal', () => {
    const price = { input_cost_per_token: 0, output_cost_per_token: 0.01, currency: 'USD' };
    expect(usagePricingUpdateSchema.parse({ overrides: { model: price, removed: null } }))
      .toEqual({ overrides: { model: price, removed: null } });
    for (const invalid of [NaN, Infinity, -1]) {
      expect(usagePricingUpdateSchema.safeParse({ overrides: { model: { ...price, input_cost_per_token: invalid } } }).success).toBe(false);
    }
    expect(usagePricingUpdateSchema.safeParse({ overrides: { model: { ...price, currency: 'usd' } } }).success).toBe(false);
    expect(usagePricingQuerySchema.parse({ model: ['proxy/model', 'unknown'] }).model).toEqual(['proxy/model', 'unknown']);
    expect(
      usagePricingResponseSchema.parse({
        items: [{ model: 'unknown', pricing_model: null, matched_key: null, source: 'unknown', prices: null }],
        overrides: {},
      }).items[0]?.source,
    ).toBe('unknown');
  });

  it('accepts historical baseline responses and additive coverage/bucket attribution', () => {
    const baseline = makeBaselineResponse();
    expect(usageResponseSchema.safeParse(baseline).success).toBe(true);
    expect(usageResponseSchema.parse(baseline).query.profiles).toBeUndefined();

    const enriched = {
      ...baseline,
      summary: { ...baseline.summary, tokens_unknown: true },
      trend: [{
        key: '0', start_at: 0, end_at: 1, turn_count: 2, request_count: 3,
        groups: [], drilldown: { sessions: [], sessions_truncated: false },
      }],
      sessions: {
        ...baseline.sessions,
        items: [{
          id: 's', workspace_id: 'w', title: null, created_at: 0, updated_at: 0,
          archived: false, deleted: false, usage: baseline.summary, unknown_price_models: [],
          primary_model: 'model-a', profile_names: ['reviewer', 'worker'],
        }],
      },
      reliability: {
        ...baseline.reliability,
        usage_coverage: { known_records: 2, missing_records: 1, legacy_zero_records: 1 },
        import_progress: { verified_sources: 2, total_sources: 5, read_bytes: 1024, total_bytes: 4096 },
      },
    };
    const parsed = usageResponseSchema.parse(enriched);
    expect(parsed.summary.tokens_unknown).toBe(true);
    expect(parsed.reliability.usage_coverage?.missing_records).toBe(1);
    expect(parsed.reliability.import_progress).toEqual(enriched.reliability.import_progress);
    expect(parsed.trend[0]?.request_count).toBe(3);
    expect(parsed.sessions.items[0]?.profile_names).toEqual(['reviewer', 'worker']);

    expect(
      usageResponseSchema.safeParse({
        ...enriched,
        reliability: { ...enriched.reliability, import_progress: { ...enriched.reliability.import_progress, verified_sources: -1 } },
      }).success,
    ).toBe(false);
    expect(
      usageResponseSchema.safeParse({
        ...enriched,
        reliability: { ...enriched.reliability, usage_coverage: { known_records: 0, missing_records: -1, legacy_zero_records: 0 } },
      }).success,
    ).toBe(false);
    expect(
      usageResponseSchema.safeParse({ ...enriched, trend: [{ ...enriched.trend[0], turn_count: -1 }] }).success,
    ).toBe(false);
  });

  it.each(['agent', 'model', 'project', 'session', 'provider', 'profile'] as const)(
    'accepts dimension %s and additive profile filters',
    (dimension) => {
      expect(usageQuerySchema.parse({ dimension, profile: ['explore', 'general'] }))
        .toEqual({ dimension, profile: ['explore', 'general'] });
      const baseline = makeBaselineResponse();
      expect(
        usageResponseSchema.parse({ ...baseline, query: { ...baseline.query, dimension, profiles: ['explore'] } }).query.profiles,
      ).toEqual(['explore']);
    },
  );

  it('validates profile filters, attribution queries, and required reliability metadata', () => {
    expect(usageQuerySchema.parse({ profile: 'explore' }).profile).toBe('explore');
    for (const profile of ['', [], ['']]) {
      expect(usageQuerySchema.safeParse({ profile }).success).toBe(false);
    }
    expect(
      usageQuerySchema.parse({
        model: ['model-a', 'model-b'],
        provider: 'provider-a',
        'agent.id': ['agent-a'],
        'workspace.id': 'workspace-a',
      }),
    ).toMatchObject({
      model: ['model-a', 'model-b'],
      provider: 'provider-a',
      'agent.id': ['agent-a'],
      'workspace.id': 'workspace-a',
    });

    const missingComplete = makeBaselineResponse();
    const missingDeleted = makeBaselineResponse();
    delete (missingComplete.reliability as { complete?: boolean }).complete;
    delete (missingDeleted.reliability as { includes_deleted_sessions?: boolean }).includes_deleted_sessions;
    expect(usageResponseSchema.safeParse(missingComplete).success).toBe(false);
    expect(usageResponseSchema.safeParse(missingDeleted).success).toBe(false);
  });

  it('canonicalizes and compares official Vibe Friends and legacy VibeCafe URLs strictly', () => {
    expect(VIBE_FRIENDS_ORIGIN).toBe('https://vibefriends.com');
    expect(VIBE_FRIENDS_INGEST_ENDPOINT).toBe('https://vibefriends.com/api/usage/ingest');
    expect(VIBE_LEGACY_ORIGINS).toEqual(['https://vibecafe.ai', 'https://www.vibecafe.ai']);
    expect(VIBE_CAFE_ORIGIN).toBe(VIBE_FRIENDS_ORIGIN);
    expect(VIBE_CAFE_INGEST_ENDPOINT).toBe(VIBE_FRIENDS_INGEST_ENDPOINT);

    for (const origin of ['https://vibecafe.ai', 'https://www.vibecafe.ai', 'https://VibeCafe.ai/', 'https://vibecafe.ai:443']) {
      expect(isLegacyVibeOrigin(origin)).toBe(true);
      expect(isOfficialVibeOrigin(origin)).toBe(true);
      expect(canonicalVibeOrigin(origin)).toBe(VIBE_FRIENDS_ORIGIN);
    }
    expect(isLegacyVibeOrigin('https://vibefriends.com')).toBe(false);
    expect(isOfficialVibeOrigin('https://vibefriends.com')).toBe(true);
    expect(isOfficialVibeOrigin('https://vibefriends.com/')).toBe(true);
    expect(canonicalVibeOrigin('https://vibefriends.com/')).toBe(VIBE_FRIENDS_ORIGIN);

    for (const endpoint of [
      'https://vibefriends.com/api/usage/ingest',
      'https://vibecafe.ai/api/usage/ingest',
      'https://www.vibecafe.ai/api/usage/ingest',
      'https://VibeCafe.ai:443/api/usage/ingest',
    ]) {
      expect(isOfficialVibeIngestEndpoint(endpoint)).toBe(true);
      expect(canonicalVibeIngestEndpoint(endpoint)).toBe(VIBE_FRIENDS_INGEST_ENDPOINT);
      expect(sameVibeIngestEndpoint(endpoint, VIBE_FRIENDS_INGEST_ENDPOINT)).toBe(true);
      expect(sameVibeIngestEndpoint(endpoint, 'https://vibecafe.ai/api/usage/ingest')).toBe(true);
    }

    for (const invalidOrigin of [
      '',
      'not-a-url',
      'http://vibefriends.com',
      'http://vibecafe.ai',
      'https://user:pass@vibefriends.com',
      'https://vibefriends.com/usage',
      'https://vibefriends.com?a=1',
      'https://vibefriends.com#frag',
      'https://vibefriends.com:8443',
      'https://evil.vibefriends.com',
      'https://custom.example.test',
      'https://vibefriends.com\t',
      'https://vibecafe.ai\\',
      'https://vibecafe.ai?',
      'https://vibecafe.ai#',
      'https://@vibecafe.ai',
      'https://vibecafe.ai//',
    ]) {
      expect(isLegacyVibeOrigin(invalidOrigin)).toBe(false);
      expect(isOfficialVibeOrigin(invalidOrigin)).toBe(false);
      expect(canonicalVibeOrigin(invalidOrigin)).toBe(invalidOrigin);
    }

    for (const invalidEndpoint of [
      '',
      'http://vibefriends.com/api/usage/ingest',
      'http://vibecafe.ai/api/usage/ingest',
      'https://user@vibecafe.ai/api/usage/ingest',
      'https://vibefriends.com/api/usage/ingest?token=1',
      'https://vibefriends.com/api/usage/ingest#frag',
      'https://vibefriends.com/api/usage/ingest/',
      'https://vibefriends.com/api/usage/other',
      'https://vibefriends.com:8443/api/usage/ingest',
      'https://evil.vibefriends.com/api/usage/ingest',
      'https://custom.example.test/api/usage/ingest',
      'https://vibefriends.com/api/usage/ingest\n',
      'https://vibecafe.ai/api/usage/ingest?',
      'https://vibecafe.ai/api/usage/ingest#',
      'https://@vibecafe.ai/api/usage/ingest',
      'https://vibecafe.ai/api/usage/../usage/ingest',
    ]) {
      expect(isOfficialVibeIngestEndpoint(invalidEndpoint)).toBe(false);
      expect(canonicalVibeIngestEndpoint(invalidEndpoint)).toBe(invalidEndpoint);
      expect(sameVibeIngestEndpoint(invalidEndpoint, VIBE_FRIENDS_INGEST_ENDPOINT)).toBe(false);
    }

    expect(sameVibeIngestEndpoint('https://custom.example.test/api/usage/ingest', 'https://custom.example.test/api/usage/ingest')).toBe(true);
    expect(sameVibeIngestEndpoint('https://a.example.test/api/usage/ingest', 'https://b.example.test/api/usage/ingest')).toBe(false);

    expect(usageExportTargetSchema.safeParse({ kind: 'vibe', endpoint: `${VIBE_FRIENDS_INGEST_ENDPOINT}\t` }).success).toBe(false);
    expect(usageExportTargetSchema.safeParse({ kind: 'webhook', endpoint: ' https://example.test/usage', gzip: true, authentication: 'none' }).success).toBe(false);
    expect(collectorHandoffIdentitySchema.safeParse({ apiUrl: `${VIBE_FRIENDS_ORIGIN}\t`, keyFingerprint: '0123456789abcdef', ingest_endpoint: VIBE_FRIENDS_INGEST_ENDPOINT }).success).toBe(false);
    expect(collectorHandoffIdentitySchema.safeParse({ apiUrl: VIBE_FRIENDS_ORIGIN, keyFingerprint: '0123456789abcdef', ingest_endpoint: `${VIBE_FRIENDS_INGEST_ENDPOINT}\n` }).success).toBe(false);
  });

  it('validates usage import source ids, summaries, queries and bundles', () => {
    for (const id of ['g4c', 'mac-mini.v42', 'lab_node-1', 'a'.repeat(63)]) {
      expect(usageImportSourceIdSchema.safeParse(id).success).toBe(true);
    }
    for (const id of ['', 'Peers', 'peers', 'a/b', ' space', '.hidden', '-lead', '_lead', 'a'.repeat(64), 'tab\tid']) {
      expect(usageImportSourceIdSchema.safeParse(id).success).toBe(false);
    }

    const summary = {
      source_id: 'g4c', label: 'G4C box', host_id: 'host-1', exported_at: 1, imported_at: 2,
      session_count: 3, record_count: 4, total_tokens: 5, earliest_at: 10, latest_at: 20, ledger_bytes: 1024,
    };
    expect(usageImportSourceSummarySchema.parse(summary)).toEqual(summary);
    expect(usageImportSourceSummarySchema.parse({ ...summary, host_id: undefined, earliest_at: null, latest_at: null, imported_at: null }))
      .toEqual({ ...summary, host_id: undefined, earliest_at: null, latest_at: null, imported_at: null });
    expect(usageImportSourceSummarySchema.safeParse({ ...summary, total_tokens: -1 }).success).toBe(false);
    expect(usageImportListResponseSchema.parse({ sources: [summary] }).sources).toHaveLength(1);

    expect(usageImportExportQuerySchema.parse({})).toEqual({});
    expect(usageImportExportQuerySchema.parse({
      source_id: 'g4c', label: 'G4C box', start_at: '100', end_at: '200',
      workspace_ids: ['ws-1'], session_ids: ['session-example'], target_workspace_label: 'Lab', anonymize_workspaces: 'true',
    })).toEqual({
      source_id: 'g4c', label: 'G4C box', start_at: 100, end_at: 200,
      workspace_ids: ['ws-1'], session_ids: ['session-example'], target_workspace_label: 'Lab', anonymize_workspaces: true,
    });
    expect(usageImportExportQuerySchema.parse({ anonymize_workspaces: 'false' }).anonymize_workspaces).toBe(false);
    expect(usageImportExportQuerySchema.safeParse({ start_at: 200, end_at: 100 }).success).toBe(false);
    expect(usageImportExportQuerySchema.safeParse({ workspace_ids: [] }).success).toBe(false);
    expect(usageImportExportQuerySchema.safeParse({ surprise: 1 }).success).toBe(false);

    const bundle = {
      version: 1, source_id: 'g4c', label: 'G4C box', host_id: 'host-1', exported_at: 1,
      session_count: 1, record_count: 2, total_tokens: 300, earliest_at: 10, latest_at: 20,
      pricing_overrides: { 'proxy/model': { input_cost_per_token: 0, output_cost_per_token: 0.01, currency: 'USD' } },
      ledger_gzip_base64: 'H4sIAAAAAA',
    };
    expect(usageImportBundleSchema.parse(bundle)).toEqual(bundle);
    expect(usageImportBundleSchema.safeParse({ ...bundle, version: 2 }).success).toBe(false);
    expect(usageImportBundleSchema.safeParse({ ...bundle, ledger_gzip_base64: '' }).success).toBe(false);
    expect(usageImportBundleSchema.safeParse({ ...bundle, earliest_at: null }).success).toBe(true);
    expect(usageImportBundleSchema.safeParse({ ...bundle, pricing_overrides: { 'proxy/model': { input_cost_per_token: NaN, output_cost_per_token: 0, currency: 'USD' } } }).success).toBe(false);

    expect(usageImportPeerTransferSchema.parse({})).toEqual({});
    expect(usageImportPeerTransferSchema.parse({
      source_id: 'g4c', label: 'G4C box', anonymize_workspaces: true,
      start_at: 100, end_at: 200, workspace_ids: ['ws-1'], session_ids: ['session-example'], target_workspace_label: 'Lab',
    })).toEqual({
      source_id: 'g4c', label: 'G4C box', anonymize_workspaces: true,
      start_at: 100, end_at: 200, workspace_ids: ['ws-1'], session_ids: ['session-example'], target_workspace_label: 'Lab',
    });
    expect(usageImportPeerTransferSchema.safeParse({ source_id: 'peers' }).success).toBe(false);
    expect(usageImportPeerTransferSchema.safeParse({ start_at: 200, end_at: 100 }).success).toBe(false);
    expect(usageImportPeerTransferSchema.safeParse({ surprise: 1 }).success).toBe(false);
  });

  it('matches usage import connection operations without shadowing peers routes', () => {
    expect(matchConnectionOperation('GET', '/api/usage/imports')).toEqual({ operation: 'usageImportList', params: {} });
    expect(matchConnectionOperation('POST', '/api/usage/imports:export')).toEqual({ operation: 'usageImportExport', params: {} });
    expect(matchConnectionOperation('PUT', '/api/usage/imports/g4c')).toEqual({ operation: 'usageImportPut', params: { sourceId: 'g4c' } });
    expect(matchConnectionOperation('DELETE', '/api/usage/imports/g4c')).toEqual({ operation: 'usageImportDelete', params: { sourceId: 'g4c' } });
    expect(matchConnectionOperation('POST', '/api/usage/imports/peers/peer-1/push'))
      .toEqual({ operation: 'usageImportPeerPush', params: { peerId: 'peer-1' } });
    expect(matchConnectionOperation('POST', '/api/usage/imports/peers/peer-1/pull'))
      .toEqual({ operation: 'usageImportPeerPull', params: { peerId: 'peer-1' } });
    expect(matchConnectionOperation('GET', '/api/usage/imports/g4c')).toBeUndefined();
    expect(matchConnectionOperation('POST', '/api/usage/imports/peers')).toBeUndefined();
    expect(matchConnectionOperation('PUT', '/api/usage/imports/peers/peer-1/push')).toBeUndefined();
    expect(connectionOperationPath('usageImportPut', { sourceId: 'g4c' })).toBe('/api/usage/imports/g4c');
    expect(connectionOperationPath('usageImportPeerPull', { peerId: 'peer-1' })).toBe('/api/usage/imports/peers/peer-1/pull');
  });
});
