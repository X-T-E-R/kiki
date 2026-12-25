import { IInstantiationService, ref, type LiveRef } from '#/_base/di/instantiation';
import { Disposable, type IDisposable } from '#/_base/di/lifecycle';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { LifecycleScope } from '#/app/scopes';
import { IConfigService } from '#/app/config/config';
import { BRANCH_CONFIG_SECTION, type BranchConfig } from '#/app/branch/configSection';
import { MEMORY_SECTION, memoryEnabled, type MemoryConfig } from '#/app/memory/configSection';
import {
  OPTIONAL_CAPABILITIES_SECTION,
  type OptionalCapabilitiesConfig,
} from '#/app/optionalCapability/configSection';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { THREAD_COMMUNICATION_SECTION, type ThreadCommunicationConfig } from '#/app/threadCommunication/configSection';

import { ICapabilitySnapshotService, type CapabilitySnapshotChange } from './capabilitySnapshot';

const MEMORY_TOOLS = new Set(['MemoryWrite', 'MemorySearch', 'MemoryRead']);
const THREAD_TOOLS = new Set(['ThreadList', 'ThreadRead', 'ThreadSend', 'ThreadWait', 'RoomRead', 'RoomAdd']);
const BRANCH_TOOLS = new Set(['Branch']);
const MAX_CACHED_SESSIONS = 4_096;

interface SessionSnapshot {
  readonly workspaceId: string;
  memory: boolean;
  memoryWrite: boolean;
  thread: boolean;
}

export class CapabilitySnapshotService extends Disposable implements ICapabilitySnapshotService {
  declare readonly _serviceBrand: undefined;
  private readonly bySession = new Map<string, SessionSnapshot>();
  private sessionDeleteSubscription: IDisposable | undefined;
  private cachedOptionalPolicy: { readonly value: IOptionalCapabilityPolicy | undefined } | undefined;
  readonly ready: Promise<void>;

  constructor(
    @IConfigService private readonly config: IConfigService,
    @ref(ISessionManager) private readonly sessions?: LiveRef<ISessionManager>,
    @IInstantiationService private readonly instantiation?: IInstantiationService,
  ) {
    super();
    this.bindSessionDeletion(this.sessions?.current);
    if (this.sessions !== undefined) {
      this._register(this.sessions.onDidChange(() => this.bindSessionDeletion(this.sessions?.current)));
    }
    this._register({
      dispose: () => {
        void this.sessionDeleteSubscription?.dispose();
        this.sessionDeleteSubscription = undefined;
        this.bySession.clear();
      },
    });
    this.ready = config.ready.then(() => {
      for (const snapshot of this.bySession.values()) {
        snapshot.memory = this.readMemory(snapshot.workspaceId);
        snapshot.memoryWrite = this.readMemoryWrite(snapshot.workspaceId);
        snapshot.thread = this.readThread();
      }
    });
  }

  private bindSessionDeletion(manager: ISessionManager | undefined): void {
    void this.sessionDeleteSubscription?.dispose();
    this.sessionDeleteSubscription = manager?.onDidDeleteSession?.(({ sessionId }) => {
      this.bySession.delete(sessionId);
    });
  }

  memoryAvailable(workspaceId: string, sessionId: string): boolean {
    return this.snapshot(workspaceId, sessionId).memory;
  }

  threadEnabled(workspaceId?: string, sessionId?: string): boolean {
    if (workspaceId === undefined || sessionId === undefined) return this.readThread();
    return this.snapshot(workspaceId, sessionId).thread;
  }

  anySessionThreadEnabled(): boolean {
    for (const snapshot of this.bySession.values()) {
      if (snapshot.thread) return true;
    }
    return false;
  }

  toolAvailable(name: string, workspaceId: string, sessionId: string): boolean {
    if (name === 'MemoryWrite') return this.snapshot(workspaceId, sessionId).memoryWrite;
    if (MEMORY_TOOLS.has(name)) return this.memoryAvailable(workspaceId, sessionId);
    if (THREAD_TOOLS.has(name)) return this.threadEnabled(workspaceId, sessionId);
    if (BRANCH_TOOLS.has(name)) return this.config.get<BranchConfig>(BRANCH_CONFIG_SECTION)?.enabled !== false;
    if (name === 'WebSearch' || name === 'FetchURL') {
      const optional = this.optionalPolicy();
      if (optional !== undefined) {
        if (!optional.admit('web', { sessionId, workspaceId }).admitted) return false;
      } else {
        try {
          if (this.config.get<OptionalCapabilitiesConfig>(OPTIONAL_CAPABILITIES_SECTION)?.web?.allowed === false) {
            return false;
          }
        } catch {
          return false;
        }
      }
    }
    return true;
  }

  refresh(workspaceId: string, sessionId: string): CapabilitySnapshotChange {
    const snapshot = this.snapshot(workspaceId, sessionId);
    const memory = this.readMemory(workspaceId);
    const memoryWrite = this.readMemoryWrite(workspaceId);
    const thread = this.readThread();
    const changed = { memory: memory !== snapshot.memory || memoryWrite !== snapshot.memoryWrite, thread: thread !== snapshot.thread };
    snapshot.memory = memory;
    snapshot.memoryWrite = memoryWrite;
    snapshot.thread = thread;
    return changed;
  }

  private snapshot(workspaceId: string, sessionId: string): SessionSnapshot {
    let snapshot = this.bySession.get(sessionId);
    if (snapshot === undefined) {
      snapshot = { workspaceId, memory: this.readMemory(workspaceId), memoryWrite: this.readMemoryWrite(workspaceId), thread: this.readThread() };
      this.bySession.set(sessionId, snapshot);
      while (this.bySession.size > MAX_CACHED_SESSIONS) {
        const oldest = this.bySession.keys().next().value;
        if (oldest === undefined) break;
        this.bySession.delete(oldest);
      }
    } else if (snapshot.workspaceId !== workspaceId) {
      throw new Error(`Session "${sessionId}" belongs to another workspace.`);
    } else {
      this.bySession.delete(sessionId);
      this.bySession.set(sessionId, snapshot);
    }
    return snapshot;
  }

  private optionalPolicy(): IOptionalCapabilityPolicy | undefined {
    if (this.cachedOptionalPolicy !== undefined) return this.cachedOptionalPolicy.value;
    if (this.instantiation === undefined) return undefined;
    try {
      const value = this.instantiation.invokeFunction((accessor) => accessor.get(IOptionalCapabilityPolicy)) ?? undefined;
      this.cachedOptionalPolicy = { value };
      return value;
    } catch {
      return undefined;
    }
  }

  private readThread(): boolean {
    return this.config.get<ThreadCommunicationConfig>(THREAD_COMMUNICATION_SECTION)?.enabled ?? false;
  }

  private readMemory(workspaceId: string): boolean {
    return memoryEnabled(this.config.get<MemoryConfig>(MEMORY_SECTION), workspaceId);
  }

  private readMemoryWrite(workspaceId: string): boolean {
    return this.readMemory(workspaceId) && this.config.get<MemoryConfig>(MEMORY_SECTION)?.approval !== 'off';
  }
}

registerScopedService(
  LifecycleScope.App,
  ICapabilitySnapshotService,
  CapabilitySnapshotService,
  ScopeActivation.OnScopeCreated,
  'capabilitySnapshot',
);
