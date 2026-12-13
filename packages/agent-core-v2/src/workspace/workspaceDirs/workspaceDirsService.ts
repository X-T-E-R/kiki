import { Disposable } from '#/_base/di/lifecycle';
import { Emitter, type Event } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { defineState } from '#/state/state';
import { TimeoutTimer } from '#/_base/utils/timer';
import { subtreeWatchFilter } from '#/_base/utils/paths';
import { IProjectLocalConfigService } from '#/app/projectLocalConfig/projectLocalConfig';
import { IHostFsWatchService } from '#/os/interface/hostFsWatch';
import type { ISessionWorkspaceInfo } from '#/session/workspaceInfo/workspaceInfo';
import { IWorkspaceStateService } from '#/workspace/state/workspaceState';
import { IWorkspaceContext } from '#/workspace/workspaceContext/workspaceContext';
import { IWorkspaceTrust } from '#/workspace/workspaceTrust/workspaceTrust';

import {
  IWorkspaceDirs,
  type WorkspaceAddDirInput,
  type WorkspaceAdditionalDirsResult,
} from './workspaceDirs';

const WATCH_DEBOUNCE_MS = 200;

export const workspaceDirsFileDirsKey = defineState<readonly string[]>(
  'workspaceDirs.fileDirs',
  () => [],
);
export const workspaceDirsEphemeralDirsKey = defineState<readonly string[]>(
  'workspaceDirs.ephemeralDirs',
  () => [],
);

export class WorkspaceDirsService extends Disposable implements IWorkspaceDirs {
  declare readonly _serviceBrand: undefined;

  private projectRoot: string;
  private configPath: string;
  readonly ready: Promise<void>;
  private readonly onDidChangeEmitter = this._register(new Emitter<void>());
  readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;
  private readonly watchDebounce = this._register(new TimeoutTimer());
  private mutationTail: Promise<void> = Promise.resolve();
  private watchingLocalToml = false;

  constructor(
    @IWorkspaceContext private readonly workspace: IWorkspaceContext,
    @IProjectLocalConfigService private readonly localConfig: IProjectLocalConfigService,
    @IHostFsWatchService private readonly fsWatch: IHostFsWatchService,
    @ILogService private readonly log: ILogService,
    @IWorkspaceStateService private readonly states: IWorkspaceStateService,
    @IWorkspaceTrust private readonly trust: IWorkspaceTrust,
  ) {
    super();
    this.states.contributeState(workspaceDirsFileDirsKey);
    this.states.contributeState(workspaceDirsEphemeralDirsKey);
    this.projectRoot = workspace.cwd;
    this.configPath = '';
    this.ready = this.enqueue(async () => {
      await this.trust.ready;
      try {
        await this.reloadFromDisk();
      } catch (error) {
        this.log.warn(`local.toml initial load degraded: ${String(error)}`);
      }
    });
    this._register(this.trust.onDidChange(({ trusted }) => {
      if (!trusted) {
        this.fileDirs = [];
        this.onDidChangeEmitter.fire();
      }
      void this.enqueue(() => this.reloadFromDisk()).catch((error) => {
        this.log.warn(`local.toml trust reload failed: ${String(error)}`);
      });
    }));
  }

  private get fileDirs(): readonly string[] {
    return this.states.get(workspaceDirsFileDirsKey);
  }

  private set fileDirs(value: readonly string[]) {
    this.states.set(workspaceDirsFileDirsKey, value);
  }

  private get ephemeralDirs(): readonly string[] {
    return this.states.get(workspaceDirsEphemeralDirsKey);
  }

  private set ephemeralDirs(value: readonly string[]) {
    this.states.set(workspaceDirsEphemeralDirsKey, value);
  }

  get additionalDirs(): readonly string[] {
    return [...new Set([...(this.trust.isTrusted() ? this.fileDirs : []), ...this.ephemeralDirs])];
  }

  addDir(input: WorkspaceAddDirInput): Promise<WorkspaceAdditionalDirsResult> {
    return this.enqueue(() => this.applyAddDir(input));
  }

  mergeAdditionalDirs(baseDir: string, dirs: readonly string[]): Promise<void> {
    if (dirs.length === 0) return Promise.resolve();
    return this.enqueue(async () => {
      const resolved = await this.localConfig.resolveAdditionalDirs(baseDir, dirs);
      if (this.unionEphemeral(resolved)) {
        this.onDidChangeEmitter.fire();
      }
    });
  }

  sessionInfo(): ISessionWorkspaceInfo {
    const currentDirs = (): readonly string[] => this.additionalDirs;
    return {
      _serviceBrand: undefined,
      ready: this.ready,
      onDidChange: this.onDidChange,
      get additionalDirs() {
        return currentDirs();
      },
    };
  }

  private async applyAddDir(input: WorkspaceAddDirInput): Promise<WorkspaceAdditionalDirsResult> {
    const persist = input.persist ?? true;

    if (persist) {
      if (!this.trust.isTrusted()) {
        throw new Error('Trust the workspace before persisting additional directories.');
      }
      const persisted = await this.localConfig.appendAdditionalDir(
        this.workspace.cwd,
        input.path,
      );
      if (this.trust.isTrusted()) {
        this.projectRoot = persisted.projectRoot;
        this.configPath = persisted.configPath;
        if (this.setFileDirs(persisted.additionalDirs)) this.onDidChangeEmitter.fire();
      }
      return {
        projectRoot: persisted.projectRoot,
        configPath: persisted.configPath,
        additionalDirs: this.additionalDirs,
        persisted: true,
      };
    }

    if (this.trust.isTrusted()) {
      const onDisk = await this.localConfig.readAdditionalDirs(this.workspace.cwd);
      if (this.trust.isTrusted()) {
        this.projectRoot = onDisk.projectRoot;
        this.configPath = onDisk.configPath;
      }
    }
    const resolved = await this.localConfig.resolveAdditionalDirs(this.workspace.cwd, [
      input.path,
    ]);
    if (this.unionEphemeral(resolved)) this.onDidChangeEmitter.fire();
    return {
      projectRoot: this.projectRoot,
      configPath: this.configPath,
      additionalDirs: this.additionalDirs,
      persisted: false,
    };
  }

  private async reloadFromDisk(): Promise<void> {
    if (!this.trust.isTrusted()) {
      if (this.setFileDirs([])) this.onDidChangeEmitter.fire();
      return;
    }
    if (this.localConfig.locateConfig !== undefined) {
      const located = await this.localConfig.locateConfig(this.workspace.cwd);
      if (!this.trust.isTrusted()) return;
      this.projectRoot = located.projectRoot;
      this.configPath = located.configPath;
      await this.watchLocalToml();
    }
    const onDisk = await this.localConfig.readAdditionalDirs(this.workspace.cwd);
    if (!this.trust.isTrusted()) return;
    this.projectRoot = onDisk.projectRoot;
    this.configPath = onDisk.configPath;
    await this.watchLocalToml();
    for (const warning of onDisk.warnings ?? []) {
      this.log.warn(`local.toml: ${warning}`);
    }
    if (this.setFileDirs(onDisk.additionalDirs)) this.onDidChangeEmitter.fire();
  }

  private setFileDirs(dirs: readonly string[]): boolean {
    const before = this.additionalDirs;
    this.fileDirs = dirs;
    return !sameStringList(before, this.additionalDirs);
  }

  private unionEphemeral(dirs: readonly string[]): boolean {
    const before = this.additionalDirs;
    this.ephemeralDirs = [...new Set([...this.ephemeralDirs, ...dirs])];
    return !sameStringList(before, this.additionalDirs);
  }

  private async watchLocalToml(): Promise<void> {
    if (this.watchingLocalToml) return;
    try {
      const handle = this.fsWatch.watch(this.projectRoot, {
        recursive: true,
        ignored: subtreeWatchFilter(this.projectRoot, [this.configPath]),
        signal: true,
      });
      this._register(handle);
      this._register(
        handle.onDidChange(() => {
          this.watchDebounce.cancelAndSet(() => {
            void this.enqueue(() => this.reloadFromDisk()).catch((error) => {
              this.log.warn(`local.toml reload failed: ${String(error)}`);
            });
          }, WATCH_DEBOUNCE_MS);
        }),
      );
      await handle.ready;
      this.watchingLocalToml = true;
    } catch (error) {
      this.log.warn(`cannot watch project-local config ${this.configPath}: ${String(error)}`);
    }
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.mutationTail.then(work, work);
    this.mutationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

