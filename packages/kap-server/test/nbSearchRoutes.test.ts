import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { INbSearchService, type Scope } from '@kiki/agent-core-v2';
import { ErrorCode, nbSearchKeyUsageViewSchema, nbSearchProbeResultSchema } from '@kiki/protocol';
import { registerNbSearchRoutes } from '../src/routes/nbSearch';

describe('nb-search usage REST contract', () => {
  it('does not poll on registration; validates explicit request bodies and gives a safe failure for unavailable usage', async () => {
    const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    const view = { provider_instance_id: 'account-two', provider_id: 'exa', balance_supported: false, keys: [{ key_index: 1, state: 'unknown' }] };
    const keyUsage = vi.fn(async () => view);
    const scope = { accessor: { get: (token: unknown) => { expect(token).toBe(INbSearchService); return { keyUsage }; } } } as unknown as Scope;
    registerNbSearchRoutes(app, scope);
    expect(keyUsage).not.toHaveBeenCalled();
    try {
      const response = await app.inject({ method: 'POST', url: '/nb-search/keys/usage', payload: { instance_id: 'account-two' } });
      expect(response.statusCode).toBe(200);
      expect(response.json().code).toBe(0);
      expect(nbSearchKeyUsageViewSchema.parse(response.json().data)).toEqual(view);
      expect(keyUsage).toHaveBeenCalledWith('account-two', false);
      const invalid = await app.inject({ method: 'POST', url: '/nb-search/keys/usage', payload: { instance_id: 'account-two', refresh: true, secret: 'fixture-key' } });
      expect(invalid.statusCode).toBe(400);
      expect(keyUsage).toHaveBeenCalledTimes(1);
      keyUsage.mockRejectedValueOnce(new Error('fixture-private-error'));
      const failure = await app.inject({ method: 'POST', url: '/nb-search/keys/usage', payload: { instance_id: 'account-two', refresh: true } });
      expect(failure.json().code).not.toBe(0);
      expect(failure.body).not.toContain('fixture-private-error');
    } finally { await app.close(); }
  });

  it('validates POST /nb-search/probe bodies and returns structured secret-free probe results', async () => {
    const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    const probeResult = {
      ok: true,
      operation: 'search' as const,
      provider_id: 'exa',
      latency_ms: 88,
      status: 'succeeded' as const,
      result_count: 2,
      preview: 'Example Search Result',
    };
    const probe = vi.fn(async () => probeResult);
    const scope = { accessor: { get: (token: unknown) => { expect(token).toBe(INbSearchService); return { probe }; } } } as unknown as Scope;
    registerNbSearchRoutes(app, scope);
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/nb-search/probe',
        payload: { instance_id: 'exa.default', operation: 'search', query: 'example' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().code).toBe(0);
      expect(nbSearchProbeResultSchema.parse(response.json().data)).toEqual(probeResult);
      expect(probe).toHaveBeenCalledTimes(1);

      const missingTarget = await app.inject({
        method: 'POST',
        url: '/nb-search/probe',
        payload: { operation: 'search' },
      });
      expect(missingTarget.statusCode).toBe(200);
      expect(missingTarget.json().code).toBe(ErrorCode.VALIDATION_FAILED);
      expect(probe).toHaveBeenCalledTimes(1);

      const unknownField = await app.inject({
        method: 'POST',
        url: '/nb-search/probe',
        payload: { provider_id: 'exa', unexpected_secret: 'fixture-key' },
      });
      expect(unknownField.statusCode).toBe(400);
      expect(probe).toHaveBeenCalledTimes(1);

      probe.mockRejectedValueOnce(new Error('fixture-secret-leak'));
      const failure = await app.inject({
        method: 'POST',
        url: '/nb-search/probe',
        payload: { provider_id: 'exa' },
      });
      expect(failure.json().code).not.toBe(0);
      expect(failure.body).not.toContain('fixture-secret-leak');
    } finally { await app.close(); }
  });

  it('does not abort POST /nb-search/probe on normal HTTP request body completion over a real socket', async () => {
    const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    let observedAborted = true;
    const probe = vi.fn(async (_input: unknown, context?: { signal?: AbortSignal }) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      observedAborted = context?.signal?.aborted ?? true;
      return {
        ok: true,
        operation: 'search' as const,
        provider_id: 'exa',
        latency_ms: 25,
        status: 'succeeded' as const,
        result_count: 1,
      };
    });
    const scope = { accessor: { get: () => ({ probe }) } } as unknown as Scope;
    registerNbSearchRoutes(app, scope);
    try {
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`${address}/nb-search/probe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider_id: 'exa', operation: 'search' }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { code: number; data: { ok: boolean } };
      expect(body.code).toBe(0);
      expect(body.data.ok).toBe(true);
      expect(observedAborted).toBe(false);
    } finally {
      await app.close();
    }
  });
});
