import { afterEach, describe, expect, it } from 'vitest';
import { Event } from '#/_base/event';
import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices } from '#/_base/di/test';
import { IAgentContextInjectorService, type ContextInjectionProvider, type ContextInjectionResult } from '#/agent/contextInjector/contextInjector';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import { ISubagentTool } from '#/agent/tools/agent/agent';
import type { AgentDispatchDirectorySnapshot, DispatchCapabilitiesSummary, DispatchDirectoryEntry } from '#/agent/tools/agent/dispatchDirectory';
import {
  AgentProfileAnnouncementsService,
  IAgentProfileAnnouncementsService,
  describeProfileDelta,
  type ProfileDirectoryDisclosure,
} from '#/agent/tools/agent/agentProfileAnnouncementsService';
import { registerLogServices } from '../../_base/log/stubs';

function visible(...entries: readonly (readonly [string, string, string])[]) {
  return new Map<string, DispatchDirectoryEntry>(
    entries.map(([name, line, signature]) => [name, { line, signature }]),
  );
}

function snapshotOf(overrides: Partial<AgentDispatchDirectorySnapshot> = {}): AgentDispatchDirectorySnapshot {
  const capabilities: DispatchCapabilitiesSummary = overrides.capabilities ?? {
    canSpawnSubagents: true,
    canRunInBackground: true,
    timeout: '5 hours',
    parentNotifyEnabled: true,
    dispatchQueryAvailable: true,
  };
  return {
    capabilities,
    capabilitiesSignature: overrides.capabilitiesSignature ?? JSON.stringify(capabilities),
    profiles: overrides.profiles ?? visible(['general', '- general: General work.', 'v1']),
    omittedProfiles: overrides.omittedProfiles ?? 0,
    routes: overrides.routes ?? new Map(),
    omittedRoutes: overrides.omittedRoutes ?? 0,
    modelSummary: overrides.modelSummary ?? 'Model aliases available across the targets above: mock-model',
    modelSignature: overrides.modelSignature ?? JSON.stringify(overrides.modelSummary ?? 'mock-model'),
  };
}

const resources = new DisposableStore();
afterEach(() => resources.clear());

function harness(ready = Promise.resolve()) {
  let snapshot = snapshotOf();
  let active = true;
  let provider: ContextInjectionProvider | undefined;
  const ix = createServices(resources, {
    base: [registerLogServices],
    additionalServices: (reg) => {
      reg.definePartialInstance(ISessionAgentProfileCatalog, { ready, onDidChange: Event.None as Event<string> });
      reg.definePartialInstance(ISubagentTool, {
        dispatchDirectorySnapshot: () => snapshot,
        visibleProfileDescriptions: () => snapshot.profiles,
      });
      reg.definePartialInstance(IAgentToolPolicyService, { isToolActive: () => active });
      reg.definePartialInstance(IAgentContextInjectorService, {
        register: (_name, callback) => {
          provider = callback as ContextInjectionProvider;
          return { dispose() {} };
        },
      });
      reg.define(IAgentProfileAnnouncementsService, AgentProfileAnnouncementsService);
    },
  });
  ix.get(IAgentProfileAnnouncementsService);
  return {
    set: (value: AgentDispatchDirectorySnapshot) => { snapshot = value; },
    active: (value: boolean) => { active = value; },
    evaluate: (lastDisclosure?: unknown) =>
      provider!({
        isNewTurn: false,
        injectedPositions: [],
        lastInjectedAt: null,
        lastDisclosure,
      }),
  };
}

describe('AgentRun profile change reminders', () => {
  it('describes unavailability as caller policy, not file deletion', () => {
    const text = describeProfileDelta(
      visible(['old', '- old: Old work.', 'v1']),
      visible(['new', '- new: New work.', 'v1']),
    );
    expect(text).toContain('Available now:\n- new: New work.');
    expect(text).toContain('Now unavailable to this caller:\nold');
    expect(text).not.toContain('agent_profiles_removed');
  });

  it('ignores unchanged effective dispatchable views', () => {
    const same = visible(['general', '- general: General work.', 'v1']);
    expect(describeProfileDelta(same, new Map(same))).toBeUndefined();
  });

  it('delivers the first full bounded directory on step 1 without waiting for llm.request schema scraping', async () => {
    const h = harness();
    h.set(snapshotOf({
      profiles: visible(['explore', '- explore: Research. [default: model=fast]', 'v1']),
      routes: visible(['review-fast', '- review-fast: Quick review. (base: explore) [default: model=fast]', 'r1']),
    }));
    const first = await h.evaluate() as ContextInjectionResult<ProfileDirectoryDisclosure>;
    expect(first).toBeDefined();
    expect(first.content).toContain('AgentRun dispatch directory for this caller');
    expect(first.content).toContain('- explore: Research. [default: model=fast]');
    expect(first.content).toContain('- review-fast: Quick review. (base: explore) [default: model=fast]');
    expect(first.content).toContain('Subagent timeout: 5 hours.');
    expect(first.disclosure?.version).toBe(2);

    expect(await h.evaluate(first.disclosure)).toBeUndefined();
  });

  it('re-emits full directory when history has a legacy incomplete disclosure or drops disclosure after compaction/undo', async () => {
    const h = harness();
    h.set(snapshotOf({
      profiles: visible(['explore', '- explore: Research.', 'v1']),
      routes: visible(['fast', '- fast: Fast route. (base: explore)', 'r1']),
    }));
    const legacyDisclosure = { entries: [['explore', { line: '- explore: Research.', signature: 'v1' }]] };
    const rebuiltFromLegacy = await h.evaluate(legacyDisclosure) as ContextInjectionResult<ProfileDirectoryDisclosure>;
    expect(rebuiltFromLegacy.content).toContain('AgentRun dispatch directory for this caller');
    expect(rebuiltFromLegacy.content).toContain('- fast: Fast route. (base: explore)');
    expect(rebuiltFromLegacy.disclosure?.version).toBe(2);

    const rebuiltAfterCompaction = await h.evaluate(undefined) as ContextInjectionResult<ProfileDirectoryDisclosure>;
    expect(rebuiltAfterCompaction.content).toContain('AgentRun dispatch directory for this caller');
    expect(rebuiltAfterCompaction.disclosure).toEqual(rebuiltFromLegacy.disclosure);
  });

  it('tracks incremental deltas across profiles, routes, default bindings, capabilities, models, and empty revocations', async () => {
    const h = harness();
    h.set(snapshotOf({
      profiles: visible(['explore', '- explore: Research. [default: model=fast]', 'p1']),
      routes: visible(['route-a', '- route-a: Route A. (base: explore)', 'r1']),
      modelSummary: 'Model aliases available across the targets above: fast',
      modelSignature: 'm1',
    }));
    const first = await h.evaluate() as ContextInjectionResult<ProfileDirectoryDisclosure>;

    h.set(snapshotOf({
      profiles: visible(['explore', '- explore: Research. [default: model=smart]', 'p2']),
      routes: visible(['route-a', '- route-a: Route A. (base: explore) [default: model=smart]', 'r2']),
      modelSummary: 'Model aliases available across the targets above: fast, smart',
      modelSignature: 'm2',
    }));
    const updated = await h.evaluate(first.disclosure) as ContextInjectionResult<ProfileDirectoryDisclosure>;
    expect(updated.content).toContain('Updated:\n- explore: Research. [default: model=smart]');
    expect(updated.content).toContain('Routes updated:\n- route-a: Route A. (base: explore) [default: model=smart]');
    expect(updated.content).toContain('Model aliases updated:\nModel aliases available across the targets above: fast, smart');
    expect(await h.evaluate(updated.disclosure)).toBeUndefined();

    h.set(snapshotOf({
      capabilities: {
        canSpawnSubagents: false,
        canRunInBackground: false,
        timeout: '10 minutes',
        parentNotifyEnabled: false,
        dispatchQueryAvailable: false,
      },
      profiles: new Map(),
      routes: new Map(),
      modelSummary: undefined,
      modelSignature: 'm-none',
    }));
    const revoked = await h.evaluate(updated.disclosure) as ContextInjectionResult<ProfileDirectoryDisclosure>;
    expect(revoked.content).toContain('Dispatch capabilities updated:');
    expect(revoked.content).toContain('can_spawn_subagents: false');
    expect(revoked.content).toContain('Now unavailable to this caller:\nexplore');
    expect(revoked.content).toContain('Available profiles: (none)');
    expect(revoked.content).toContain('Routes now unavailable to this caller:\nroute-a');
    expect(revoked.content).toContain('Available routes: (none)');
    expect(revoked.content).toContain('unavailability does not mean a file was deleted');
    expect(await h.evaluate(revoked.disclosure)).toBeUndefined();
  });

  it('only advances when a change is committed into context and stays silent when AgentRun is inactive', async () => {
    const h = harness();
    h.set(snapshotOf({ profiles: visible(['new', '- new: New work.', 'v1']) }));
    const first = await h.evaluate() as ContextInjectionResult<ProfileDirectoryDisclosure>;
    expect(await h.evaluate()).toEqual(first);
    expect(await h.evaluate(first.disclosure)).toBeUndefined();
    h.active(false);
    expect(await h.evaluate()).toBeUndefined();
    expect(await h.evaluate(first.disclosure)).toMatchObject({ content: expect.stringContaining('no longer available') });
    h.active(true);
    expect(await h.evaluate(first.disclosure)).toBeUndefined();
  });

  it('handles catalog readiness failure at the safe boundary', async () => {
    const h = harness(Promise.reject(new Error('Catalog unavailable')));
    expect(await h.evaluate()).toBeUndefined();
  });
});
