import { z } from 'zod';
import { Service } from '#/_base/di/service';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { Emitter } from '#/_base/event';
import { IFlagService } from '#/app/flag/flag';
import { LifecycleScope } from '#/app/scopes';
import { currentPluginId } from '#/app/plugin/renamedPlugins';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { Error2, ErrorCodes } from '#/errors';
import { IPluginUsageService, type PluginStateReader, type PluginUsageChange, type PluginUsageSnapshot, type PluginUsageOverride } from './pluginUsage';
import { PLUGIN_WORKSPACE_USAGE_FLAG } from './flag';

const storedSchema = z.object({ revision: z.number().int().nonnegative().default(0), overrides: z.record(z.string(), z.boolean()).default({}) });
type StoredUsage = z.infer<typeof storedSchema>;

export class PluginUsageService extends Service implements IPluginUsageService {
  declare readonly _serviceBrand: undefined;
  private readonly documents = new Map<string, Promise<StoredUsage>>();
  private readonly sessionReadFlights = new Map<string, Promise<StoredUsage>>();
  private readonly ephemeralSessions = new Map<string, StoredUsage>();
  private readonly application = new Map<string, { revision: number; applyState: PluginUsageSnapshot['applyState']; errors: string[] }>();
  private readonly sessionApplication = new Map<string, PluginUsageSnapshot>();
  private writes: Promise<unknown> = Promise.resolve();
  private readonly changed = this._register(new Emitter<PluginUsageChange>());
  readonly onDidChange = this.changed.event;
  private readonly applied = this._register(new Emitter<PluginUsageSnapshot>());
  readonly onDidApply = this.applied.event;
  constructor(
    @IAtomicDocumentStore private readonly store: IAtomicDocumentStore,
    @IFlagService private readonly flags: IFlagService,
  ) { super(); }
  enabled(): boolean { return this.flags.enabled(PLUGIN_WORKSPACE_USAGE_FLAG); }
  async read(workspaceId: string): Promise<PluginUsageSnapshot> {
    this.assertWorkspace(workspaceId);
    const stored = this.enabled() ? await this.load(workspaceId) : { revision: 0, overrides: {} };
    const application = this.application.get(workspaceId);
    return { workspaceId, revision: stored.revision, overrides: { ...stored.overrides },
      applyState: application?.revision === stored.revision ? application.applyState : 'applied',
      errors: application?.revision === stored.revision ? [...application.errors] : [] };
  }
  private pluginStateReader?: PluginStateReader;
  registerPluginStateReader(reader: PluginStateReader) {
    this.pluginStateReader = reader;
    return { dispose: () => { if (this.pluginStateReader === reader) this.pluginStateReader = undefined; } };
  }
  async allows(workspaceId: string | undefined, pluginId: string, sessionId?: string): Promise<boolean> {
    const id = currentPluginId(pluginId.toLowerCase());
    const state = this.pluginStateReader?.(id);
    if (state?.allowed === false) return false;
    const global = state?.globalEnabled ?? true;
    if (!this.enabled() || workspaceId === undefined) return global;
    const workspace = (await this.load(workspaceId)).overrides;
    const session = sessionId === undefined ? undefined : (await this.loadSession(sessionId)).overrides;
    const selected = (key: string, fallback: boolean) => session?.[key] ?? workspace[key] ?? fallback;
    if (!selected(id, global)) return false;
    if (!state?.supersededBy) return true;
    const replacement = this.pluginStateReader?.(state.supersededBy);
    return !replacement?.allowed || !selected(state.supersededBy, replacement.globalEnabled);
  }
  async readSession(workspaceId: string, sessionId: string): Promise<PluginUsageSnapshot> {
    const stored = await this.loadSession(sessionId);
    const application = this.sessionApplication.get(sessionId);
    return { workspaceId, sessionId, ...stored,
      applyState: application?.revision === stored.revision ? application.applyState : 'applied',
      errors: application?.revision === stored.revision ? [...application.errors] : [] };
  }
  setEphemeralSession(sessionId: string, state: { readonly revision: number; readonly overrides: Readonly<Record<string, boolean>> }): void {
    this.ephemeralSessions.set(sessionId, { revision: state.revision, overrides: { ...state.overrides } });
    this.sessionReadFlights.delete(sessionId);
  }
  clearEphemeralSession(sessionId: string): void {
    this.ephemeralSessions.delete(sessionId);
    this.sessionApplication.delete(sessionId);
    this.sessionReadFlights.delete(sessionId);
  }
  async promoteEphemeralSession(sessionId: string): Promise<void> {
    const stored = this.ephemeralSessions.get(sessionId);
    if (stored === undefined) return;
    await this.store.set('session-plugin-usage', sessionId, { revision: stored.revision, overrides: { ...stored.overrides } });
    this.ephemeralSessions.delete(sessionId);
    this.sessionReadFlights.delete(sessionId);
  }
  private loadSession(sessionId: string): Promise<StoredUsage> {
    const ephemeral = this.ephemeralSessions.get(sessionId);
    if (ephemeral !== undefined) {
      return Promise.resolve({ revision: ephemeral.revision, overrides: { ...ephemeral.overrides } });
    }
    let flight = this.sessionReadFlights.get(sessionId);
    if (flight === undefined) {
      flight = this.store.get('session-plugin-usage', sessionId)
        .then((value) => value === undefined ? { revision: 0, overrides: {} } : storedSchema.parse(value))
        .finally(() => {
          if (this.sessionReadFlights.get(sessionId) === flight) this.sessionReadFlights.delete(sessionId);
        });
      this.sessionReadFlights.set(sessionId, flight);
    }
    return flight;
  }
  async applySession(snapshot: PluginUsageSnapshot, pluginId: string): Promise<PluginUsageSnapshot> {
    const work: Promise<unknown>[] = [];
    const pending: PluginUsageSnapshot = { ...snapshot, applyState: 'pending' };
    if (snapshot.sessionId !== undefined) this.sessionApplication.set(snapshot.sessionId, pending);
    this.changed.fire({ workspaceId: snapshot.workspaceId, sessionId: snapshot.sessionId, pluginId, revision: snapshot.revision, waitUntil: promise => { work.push(promise); } });
    const results = await Promise.allSettled(work);
    const errors = [...snapshot.errors, ...results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => String(result.reason))];
    const applied: PluginUsageSnapshot = { ...snapshot, applyState: errors.length === 0 ? 'applied' : 'failed', errors };
    if (snapshot.sessionId !== undefined && this.sessionApplication.get(snapshot.sessionId) === pending) this.sessionApplication.set(snapshot.sessionId, applied);
    this.applied.fire(applied);
    return applied;
  }
  set(input: { workspaceId: string; pluginId: string; override: PluginUsageOverride }): Promise<PluginUsageSnapshot> {
    const write = this.writes.catch(() => undefined).then(async () => {
      if (!this.enabled()) throw new Error2(ErrorCodes.NOT_IMPLEMENTED, 'Workspace plugin selection is not enabled in this build');
      this.assertWorkspace(input.workspaceId);
      const pluginId = currentPluginId(input.pluginId.toLowerCase());
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(pluginId)) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Invalid plugin id');
      const stored = await this.load(input.workspaceId);
      const overrides = { ...stored.overrides };
      if (input.override === 'inherit') delete overrides[pluginId];
      else overrides[pluginId] = input.override === 'on';
      if (JSON.stringify(overrides) === JSON.stringify(stored.overrides) &&
        this.application.get(input.workspaceId)?.applyState !== 'failed') return this.read(input.workspaceId);
      const next = { revision: stored.revision + 1, overrides };
      await this.store.set('plugin-usage', input.workspaceId, next);
      this.documents.set(input.workspaceId, Promise.resolve(next));
      const application = { revision: next.revision, applyState: 'pending' as PluginUsageSnapshot['applyState'], errors: [] as string[] };
      this.application.set(input.workspaceId, application);
      const work: Promise<unknown>[] = [];
      this.changed.fire({ workspaceId: input.workspaceId, pluginId, revision: next.revision, waitUntil: (promise) => { work.push(promise); } });
      if (work.length === 0) application.applyState = 'applied';
      else void Promise.allSettled(work).then(async (results) => {
        application.errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => String(result.reason));
        if (this.application.get(input.workspaceId) !== application) return;
        application.applyState = application.errors.length === 0 ? 'applied' : 'failed';
        this.applied.fire(await this.read(input.workspaceId));
      });
      return this.read(input.workspaceId);
    });
    this.writes = write;
    return write;
  }
  private load(workspaceId: string): Promise<StoredUsage> {
    this.assertWorkspace(workspaceId);
    let document = this.documents.get(workspaceId);
    if (document === undefined) {
      document = this.store.get('plugin-usage', workspaceId).then((value) => value === undefined ? { revision: 0, overrides: {} } : storedSchema.parse(value));
      this.documents.set(workspaceId, document);
    }
    return document;
  }
  private assertWorkspace(workspaceId: string): void {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(workspaceId)) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Invalid workspace id');
  }
}
registerScopedService(LifecycleScope.App, IPluginUsageService, PluginUsageService, ScopeActivation.OnScopeCreated, 'pluginUsage');
