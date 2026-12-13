import { createDecorator, ref, type LiveRef, type ServiceIdentifier } from '#/_base/di/instantiation';
import { Disposable, DisposableStore } from '#/_base/di/lifecycle';
import { Emitter, type Event } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { TimeoutTimer } from '#/_base/utils/timer';
import { subtreeWatchFilter } from '#/_base/utils/paths';
import { IConfigService } from '#/app/config/config';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import {
  MERGE_ALL_AVAILABLE_SKILLS_SECTION,
  type MergeAllAvailableSkillsConfig,
} from '#/app/skillCatalog/configSection';
import { ISkillDiscovery } from '#/app/skillCatalog/skillDiscovery';
import { projectRoots, projectSkillRootCandidates } from '#/app/skillCatalog/skillRoots';
import {
  SKILL_SOURCE_PRIORITY,
  type ISkillSource,
  type SkillContribution,
} from '#/app/skillCatalog/skillSource';
import { IHostFsWatchService } from '#/os/interface/hostFsWatch';
import { IWorkspaceContext } from '#/workspace/workspaceContext/workspaceContext';

export const WORKSPACE_ROOT_SKILL_SOURCE_ID = 'workspace';

const WATCH_DEBOUNCE_MS = 200;

export interface IWorkspaceRootSkillSource extends ISkillSource {
  readonly _serviceBrand: undefined;
}

export const IWorkspaceRootSkillSource: ServiceIdentifier<IWorkspaceRootSkillSource> =
  createDecorator<IWorkspaceRootSkillSource>('workspaceRootSkillSource');

export class WorkspaceRootSkillSource extends Disposable implements IWorkspaceRootSkillSource {
  declare readonly _serviceBrand: undefined;

  readonly id = WORKSPACE_ROOT_SKILL_SOURCE_ID;
  readonly priority = SKILL_SOURCE_PRIORITY.workspace;
  private readonly onDidChangeEmitter = this._register(new Emitter<void>());
  readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;
  private readonly watchDebounce = this._register(new TimeoutTimer());
  private readonly watchResources = this._register(new DisposableStore());
  private activeWatchResources: DisposableStore | undefined;
  private watchSignature: string | undefined;

  constructor(
    @ISkillDiscovery private readonly discovery: ISkillDiscovery,
    @IWorkspaceContext private readonly workspace: IWorkspaceContext,
    @IConfigService private readonly config: IConfigService,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IHostFsWatchService private readonly fsWatch: IHostFsWatchService,
    @ref(ILogService) private readonly logRef?: LiveRef<ILogService>,
  ) {
    super();
    this._register(
      this.config.onDidSectionChange((event) => {
        if (event.domain === MERGE_ALL_AVAILABLE_SKILLS_SECTION) this.onDidChangeEmitter.fire();
      }),
    );
  }

  async load(): Promise<SkillContribution> {
    const warnings = new Set<string>();
    const warn = (message: string): void => {
      if (warnings.has(message)) return;
      warnings.add(message);
      this.logRef?.current?.warn(`skill source "${this.id}": ${message}`);
    };
    if (this.watchSignature === undefined) await this.updateProjectSkillRootWatch([], warn);
    if ((this.bootstrap.args.skillDirs?.length ?? 0) > 0) {
      return { skills: [] };
    }
    await this.config.ready;
    const mergeAllAvailableSkills =
      this.config.get<MergeAllAvailableSkillsConfig>(MERGE_ALL_AVAILABLE_SKILLS_SECTION) ?? true;
    const discover = async () =>
      this.discovery.discover(
        await projectRoots(this.workspace.cwd, { mergeAllAvailableSkills, warn }),
      );
    let contribution = await discover();
    while (await this.updateProjectSkillRootWatch(contribution.scannedDirectories, warn)) {
      contribution = await discover();
    }
    return contribution;
  }

  private async updateProjectSkillRootWatch(
    scannedDirectories: readonly string[],
    warn?: (message: string) => void,
  ): Promise<boolean> {
    const { projectRoot, candidates } = await projectSkillRootCandidates(this.workspace.cwd, warn);
    const signature = [...scannedDirectories].toSorted().join('\0');
    if (signature === this.watchSignature) return false;
    const resources = this.watchResources.add(new DisposableStore());
    const handle = this.fsWatch.watch(projectRoot, {
      ignored: subtreeWatchFilter(projectRoot, candidates, {
        scannedDirectories,
        keepEntryFile: 'SKILL.md',
      }),
      signal: true,
    });
    resources.add(handle);
    resources.add(
      handle.onDidChange(() => {
        this.watchDebounce.cancelAndSet(() => this.onDidChangeEmitter.fire(), WATCH_DEBOUNCE_MS);
      }),
    );
    try {
      await handle.ready;
    } catch (error) {
      await this.watchResources.delete(resources);
      throw error;
    }
    if (this.watchResources.isDisposed) return false;
    const previous = this.activeWatchResources;
    this.activeWatchResources = resources;
    this.watchSignature = signature;
    if (previous !== undefined) await this.watchResources.delete(previous);
    return true;
  }
}

