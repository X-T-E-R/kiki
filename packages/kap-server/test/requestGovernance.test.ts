import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { IAppendLogStore, IFileSystemStorageService, IInstantiationService, IRequestGovernance, type Scope } from '@kiki/agent-core-v2';
import { agentActivitySnapshotSchema, requestGovernanceSnapshotSchema } from '@kiki/protocol';
import { registerV2UsageRoutes } from '../src/routes/v2/usage';

it('reads realtime request state from the App authority without scanning historical usage or resuming sessions', async () => {
  const app = Fastify();
  app.setValidatorCompiler(() => () => true);
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));
  const snapshot = requestGovernanceSnapshotSchema.parse({
    domainId: 'this-service', runtimeEpoch: 'epoch-example', seq: 4, asOf: '2026-01-01T00:00:00Z',
    active: 2, queued: 1, coverage: { native: 'managed', external: 'unmanaged' },
    dimensions: [{ dimension: 'model', id: 'model-example', active: 2, queued: 1 }],
    rules: [], waiting: [],
  });
  const agents = agentActivitySnapshotSchema.parse({
    domainId: 'this-service', runtimeEpoch: 'epoch-example', seq: 4, asOf: '2026-01-01T00:00:00Z',
    coverage: 'this_process', unit: 'agent_execution', active: 3, queued: 0, main: 1, subagent: 1, independent: 1,
    queuedMain: 0, queuedSubagent: 0, queuedIndependent: 0, dimensions: [], agents: [], waiting: [], rules: [],
  });
  const get = vi.fn((token: unknown) => {
    if (token === IRequestGovernance) return { snapshot: () => snapshot, agentSnapshot: () => agents };
    if (token === IFileSystemStorageService) return { pathFor: () => undefined };
    if (token === IAppendLogStore) return { onDidWrite: () => ({ dispose() {} }) };
    if (token === IInstantiationService) return { onWillDispose: () => {} };
    throw new Error('realtime usage read resolved an unexpected service');
  });
  const core = { accessor: { get } } as unknown as Scope;
  try {
    registerV2UsageRoutes(app, core);
    const governanceReads = () => get.mock.calls.filter((call) => call[0] === IRequestGovernance).length;
    expect(governanceReads()).toBe(0);
    const realtimeRes = await app.inject({ method: 'GET', url: '/usage/realtime' });
    expect(realtimeRes.json()).toMatchObject({ code: 0, data: snapshot });
    expect(governanceReads()).toBe(1);
    const agentsRes = await app.inject({ method: 'GET', url: '/usage/realtime/agents' });
    expect(agentsRes.json()).toMatchObject({ code: 0, data: agents });
    expect(governanceReads()).toBe(2);
  } finally {
    await app.close();
  }
});
