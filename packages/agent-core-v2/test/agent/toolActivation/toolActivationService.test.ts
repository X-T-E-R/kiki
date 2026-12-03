import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DisposableStore, toDisposable } from '#/_base/di/lifecycle';
import { addUnexpectedErrorListener } from '#/_base/errors/unexpectedError';
import { type CollectionView } from '#/_base/di/collection';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { createDecorator } from '#/_base/di/instantiation';
import { Service } from '#/_base/di/service';
import { LifecycleScope } from '#/app/scopes';
import {
  ScopeActivation,
  _clearScopedRegistryForTests,
  createAppScope,
  registerScopedService,
  type ScopeSeed,
} from '#/_base/di/scope';
import { createServices } from '#/_base/di/test';
import { IEventBus } from '#/app/event/eventBus';
import { AgentStatusUpdated } from '#/agent/usage/usageEvents';
import { IConfigService, type ConfigSectionChangedEvent } from '#/app/config/config';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { IShippedAgentProfileManager } from '#/app/shippedAgentProfiles/shippedAgentProfileManager';
import { Emitter, Event } from '#/_base/event';
import { ISessionDeliveryService } from '#/session/delivery/delivery';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { IAgentProfileService, type ProfileData } from '#/agent/profile/profile';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { isToolActive, isToolActiveComposed } from '#/agent/toolPolicy/evaluate';
import { isSubagentToolAllowed } from '@kiki/agent-profiles/subagentToolPolicy';
import { IAgentToolActivationService } from '#/agent/toolActivation/toolActivation';
import { AgentToolActivationService } from '#/agent/toolActivation/toolActivationService';
import {
  BuiltinToolAssemblyService,
  IBuiltinToolAssemblyService,
} from '#/agent/toolRegistry/builtinToolAssemblyService';
import {
  _clearAgentToolContributionsForTests,
  AgentToolContribution,
  getAgentToolContributions,
  registerAgentToolService,
} from '#/agent/toolRegistry/toolContribution';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { AgentToolRegistryService } from '#/agent/toolRegistry/toolRegistryService';
import { ISessionToolPolicyGate } from '#/session/sessionToolPolicyGate/sessionToolPolicyGate';
import { IAgentToolSelectService, SELECT_TOOLS_TOOL_NAME } from '#/agent/toolSelect/toolSelect';
import type { RuntimeCapability } from '#/runtime/runtime';
import type { AgentTool, ToolExecution } from '#/tool/toolContract';
import '#/agent/tools/agent/agentTool';
import '#/agent/tools/agent-notify/agentNotifyTool';
import '#/agent/tools/ask-user-question/askUserQuestionTool';
import '#/agent/tools/edit/editTool';
import '#/agent/tools/fetch-url/fetchUrlTool';
import '#/agent/tools/goal/create-goal/createGoalTool';
import '#/agent/tools/goal/get-goal/getGoalTool';
import '#/agent/tools/goal/set-goal-budget/setGoalBudgetTool';
import '#/agent/tools/goal/update-goal/updateGoalTool';
import '#/agent/tools/os/bash/bashTool';
import '#/agent/tools/os/glob/globTool';
import '#/agent/tools/os/grep/grepTool';
import '#/agent/tools/os/read/readTool';
import '#/agent/tools/os/write/writeTool';
import '#/agent/tools/select-tools/selectToolsTool';
import '#/agent/tools/skill/skillTool';
import '#/agent/tools/task/task-list/taskListTool';
import '#/agent/tools/task/task-output/taskOutputTool';
import '#/agent/tools/task/task-stop/taskStopTool';
import '#/agent/tools/todo-list/todoListTool';
import '#/agent/tools/web-search/webSearchTool';

class StubTool implements AgentTool {
  declare readonly _serviceBrand: undefined;
  readonly foregroundPolicy = 'instant' as const;
  readonly description = 'stub';
  readonly parameters: Record<string, unknown> = {};
  constructor(readonly name: string) {}
  resolveExecution(): ToolExecution {
    return { isError: true, output: 'stub' };
  }
}

const IAlphaTool = createDecorator<AgentTool>('activationTestAlphaTool');
const IBetaTool = createDecorator<AgentTool>('activationTestBetaTool');
const IGammaTool = createDecorator<AgentTool>('activationTestGammaTool');
const IAgentStubTool = createDecorator<AgentTool>('activationTestAgentTool');
const INotifyStubTool = createDecorator<AgentTool>('activationTestNotifyTool');
const ISendMessageStubTool = createDecorator<AgentTool>('activationTestSendMessageTool');

let alphaConstructions = 0;
let betaConstructions = 0;
let gammaConstructions = 0;

class AlphaTool extends StubTool {
  constructor() {
    super('Alpha');
    alphaConstructions += 1;
  }
}

class BetaTool extends StubTool {
  constructor() {
    super('Beta');
    betaConstructions += 1;
  }
}

class GammaTool extends StubTool {
  constructor() {
    super('Gamma');
    gammaConstructions += 1;
  }
}

class AgentStubTool extends StubTool {
  constructor() {
    super('AgentRun');
  }
}

class NotifyStubTool extends StubTool {
  constructor() {
    super('AgentNotify');
  }
}

class SendMessageStubTool extends StubTool {
  constructor() {
    super('SendMessage');
  }
}

class TestContributionAssembly extends Service {
  constructor() {
    super();
    for (const record of getAgentToolContributions()) {
      this.provide(AgentToolContribution, record);
    }
  }
}

const IDynamicToolProvider = createDecorator<DynamicToolProvider>(
  'activationTestDynamicToolProvider',
);
class DynamicToolProvider extends Service {
  declare readonly _serviceBrand: undefined;
  constructor() {
    super();
    this.provide(AgentToolContribution, {
      id: IGammaTool,
      ctor: GammaTool,
      options: { name: 'Gamma' },
    });
  }
}

const ICollectionProbe = createDecorator<CollectionProbe>('activationTestCollectionProbe');
class CollectionProbe extends Service {
  declare readonly _serviceBrand: undefined;
  constructor(
    @AgentToolContribution readonly view: CollectionView<AgentToolContribution>,
  ) {
    super();
  }
}

describe('AgentToolActivationService', () => {
  let savedContributions: readonly AgentToolContribution[];
  let disposables: DisposableStore;
  const profileData: {
    activeToolNames?: readonly string[];
    disallowedTools?: readonly string[];
    disabledToolGroups?: readonly string[];
    allowParentNotify?: boolean;
    profileName?: string;
    profileDefinitionId?: string;
  } = {};
  let deliveryMode: 'reply' | 'message' = 'reply';
  const gateData: { disabledTools: readonly string[] } = { disabledTools: [] };
  const runtimeChangeEmitter = new Emitter<void>();
  const configChangeEmitter = new Emitter<ConfigSectionChangedEvent>();
  const runtimeData = {
    available: true,
    capabilities: new Set<RuntimeCapability>(['fs', 'process']),
  };
  const mainScopeContext: IAgentScopeContext = {
    _serviceBrand: undefined,
    agentId: 'main',
    parentAgentId: undefined,
    scope: (subKey?: string) => (subKey === undefined ? 'agents/main' : `agents/main/${subKey}`),
  };
  let scopeContext = mainScopeContext;
  let notifyParent = true;
  let sendMessageChoice: 'on' | 'off' | 'inherit' = 'inherit';
  let publishStatusUpdated = (): void => {};

  function createActivationHost() {
    disposables = new DisposableStore();
    const ix = createServices(disposables, {
      strict: true,
      additionalServices: (reg) => {
        reg.definePartialInstance(IAgentProfileService, {
          data: () => profileData as ProfileData,
        });
        reg.definePartialInstance(IEventBus, {
          subscribe: ((...args: unknown[]) => {
            const listener = args.at(-1);
            if (typeof listener === 'function') publishStatusUpdated = listener as () => void;
            return toDisposable(() => {});
          }) as IEventBus['subscribe'],
        });
        reg.defineInstance(IAgentScopeContext, scopeContext);
        reg.definePartialInstance(ISessionContext, { sessionId: 'session', workspaceId: 'workspace' });
        reg.definePartialInstance(IAgentToolPolicyService, {
          isToolActive: () => true,
          isToolActiveForProfile: (profile, name, source) => isToolActive(profile, name, source),
          isToolActiveForDisclosure: (name, source) => name === 'SendMessage' && sendMessageChoice === 'on' || isToolActive({
            tools: name === SELECT_TOOLS_TOOL_NAME || name === 'CallTool' ? undefined : profileData.activeToolNames,
            disallowedTools: profileData.disallowedTools,
            disabledToolGroups: (profileData as ProfileData).disabledToolGroups,
          }, name, source),
        });
        reg.definePartialInstance(IConfigService, {
          get: (() => ({ notify_parent: notifyParent })) as IConfigService['get'],
          onDidSectionChange: configChangeEmitter.event,
        });
        reg.definePartialInstance(IOptionalCapabilityPolicy, {
          onDidChange: Event.None as Event<{ readonly sessionId?: string }>,
          admit: (id) => id === 'send_message'
            ? { admitted: sendMessageChoice !== 'off', reason: sendMessageChoice === 'off' ? 'session_off' : 'admitted' }
            : { admitted: true, reason: 'admitted' },
          choice: () => sendMessageChoice,
          globalState: () => ({ allowed: true, hostLocked: false, defaultOn: false, origin: 'default', unresolved: false }),
          load: async () => {},
        });
        reg.definePartialInstance(IAgentRuntimeService, {
          onDidChange: runtimeChangeEmitter.event,
          isAvailable: (required = []) =>
            runtimeData.available && required.every((capability) => runtimeData.capabilities.has(capability)),
        });
        reg.defineInstance(ISessionToolPolicyGate, {
          _serviceBrand: undefined,
          get disabledTools() {
            return gateData.disabledTools;
          },
          onDidChange: Event.None as Event<void>,
        } satisfies ISessionToolPolicyGate);
        reg.definePartialInstance(ISessionDeliveryService, {
          effectiveMode: () => deliveryMode,
          onDidChangeEffective: Event.None as Event<'reply' | 'message'>,
        });
        reg.definePartialInstance(IShippedAgentProfileManager, {
          ready: Promise.resolve(),
          isCleanActivePath: (path: string) => path.includes('/agents/builtin/'),
          onDidChange: Event.None as Event<void>,
        });
        reg.define(IAgentToolRegistryService, AgentToolRegistryService);
        reg.define(IAgentToolActivationService, AgentToolActivationService);
        reg.define(IAlphaTool, AlphaTool);
        reg.define(IBetaTool, BetaTool);
        reg.define(IGammaTool, GammaTool);
        reg.define(IAgentStubTool, AgentStubTool);
        reg.define(INotifyStubTool, NotifyStubTool);
        reg.define(ISendMessageStubTool, SendMessageStubTool);
      },
    });
    disposables.add(ix.createInstance(TestContributionAssembly));
    return ix;
  }

  beforeEach(() => {
    savedContributions = [...getAgentToolContributions()];
    disposables = new DisposableStore();
    alphaConstructions = 0;
    betaConstructions = 0;
    gammaConstructions = 0;
    runtimeData.available = true;
    runtimeData.capabilities.clear();
    runtimeData.capabilities.add('fs');
    runtimeData.capabilities.add('process');
    _clearScopedRegistryForTests();
    _clearAgentToolContributionsForTests();
    delete profileData.activeToolNames;
    delete profileData.disallowedTools;
    delete profileData.disabledToolGroups;
    delete profileData.allowParentNotify;
    delete profileData.profileName;
    delete profileData.profileDefinitionId;
    deliveryMode = 'reply';
    sendMessageChoice = 'inherit';
    gateData.disabledTools = [];
    scopeContext = mainScopeContext;
    notifyParent = true;
    publishStatusUpdated = () => {};
  });

  afterEach(async () => {
    await disposables.dispose();
    _clearScopedRegistryForTests();
    _clearAgentToolContributionsForTests();
    for (const contribution of savedContributions) {
      registerAgentToolService(contribution.id, contribution.ctor, contribution.options);
    }
  });

  it('keeps an AgentTool unconstructed during scope creation and resolves a real instance', async () => {
    _clearScopedRegistryForTests();
    registerAgentToolService(IAlphaTool, AlphaTool, { name: 'Alpha' });

    const app = createAppScope();
    const session = app.createChild(LifecycleScope.Session, 'session');
    const agent = session.createChild(LifecycleScope.Agent, 'agent');

    expect(alphaConstructions).toBe(0);
    const tool = agent.accessor.get(IAlphaTool);
    expect(tool).toBeInstanceOf(AlphaTool);
    expect(alphaConstructions).toBe(1);
    await app.dispose();
  });

  it('activates every contribution when the profile has no allowlist', async () => {
    registerAgentToolService(IAlphaTool, AlphaTool, { name: 'Alpha' });
    registerAgentToolService(IBetaTool, BetaTool, { name: 'Beta' });
    const ix = createActivationHost();

    await ix.get(IAgentToolActivationService).activate();

    const registry = ix.get(IAgentToolRegistryService);
    expect(registry.resolve('Alpha')).toBeInstanceOf(AlphaTool);
    expect(registry.resolve('Beta')).toBeInstanceOf(BetaTool);
  });

  it('declares the runtime requirements used by every static runtime-bound tool', () => {
    const requirements = Object.fromEntries(
      savedContributions.map((contribution) => [
        contribution.options.name,
        contribution.options.requiredRuntimeCapabilities,
      ]),
    );

    expect(requirements).toMatchObject({
      AgentRun: ['process'],
      Read: ['fs'],
      Write: ['fs'],
      Edit: ['fs'],
      Bash: ['process'],
      Grep: ['fs', 'process'],
      Glob: ['fs', 'process'],
    });
  });

  it('keeps AgentRun and runtime-independent tools on a process-only runtime', async () => {
    runtimeData.capabilities.delete('fs');
    const agentOptions = savedContributions.find((record) => record.options.name === 'AgentRun')!.options;
    registerAgentToolService(IAlphaTool, AlphaTool, {
      name: 'Alpha',
      requiredRuntimeCapabilities: ['fs'],
    });
    registerAgentToolService(IAgentStubTool, AgentStubTool, agentOptions);
    registerAgentToolService(IGammaTool, GammaTool, { name: 'Gamma' });
    const ix = createActivationHost();

    await ix.get(IAgentToolActivationService).activate();

    const registry = ix.get(IAgentToolRegistryService);
    expect(registry.resolve('Alpha')).toBeUndefined();
    expect(registry.resolve('AgentRun')).toBeInstanceOf(AgentStubTool);
    expect(registry.resolve('Gamma')).toBeInstanceOf(GammaTool);
    expect(alphaConstructions).toBe(0);
  });

  it('withdraws AgentRun when process becomes unavailable and restores it later', async () => {
    const agentOptions = savedContributions.find((record) => record.options.name === 'AgentRun')!.options;
    registerAgentToolService(IAgentStubTool, AgentStubTool, agentOptions);
    const ix = createActivationHost();
    const registry = ix.get(IAgentToolRegistryService);
    await ix.get(IAgentToolActivationService).activate();
    expect(registry.resolve('AgentRun')).toBeInstanceOf(AgentStubTool);

    runtimeData.capabilities.delete('process');
    runtimeChangeEmitter.fire();
    expect(registry.resolve('AgentRun')).toBeUndefined();

    runtimeData.capabilities.add('process');
    runtimeChangeEmitter.fire();
    expect(registry.resolve('AgentRun')).toBeInstanceOf(AgentStubTool);
  });

  it('withdraws and restores only runtime-bound tools on capability and status changes', async () => {
    registerAgentToolService(IAlphaTool, AlphaTool, {
      name: 'Alpha',
      requiredRuntimeCapabilities: ['fs'],
    });
    registerAgentToolService(IBetaTool, BetaTool, {
      name: 'Beta',
      requiredRuntimeCapabilities: ['process'],
    });
    registerAgentToolService(IGammaTool, GammaTool, { name: 'Gamma' });
    const ix = createActivationHost();
    const registry = ix.get(IAgentToolRegistryService);
    await ix.get(IAgentToolActivationService).activate();

    runtimeData.capabilities.delete('fs');
    runtimeChangeEmitter.fire();
    expect(registry.resolve('Alpha')).toBeUndefined();
    expect(registry.resolve('Beta')).toBeInstanceOf(BetaTool);
    expect(registry.resolve('Gamma')).toBeInstanceOf(GammaTool);

    runtimeData.capabilities.add('fs');
    runtimeChangeEmitter.fire();
    expect(registry.resolve('Alpha')).toBeInstanceOf(AlphaTool);

    runtimeData.available = false;
    runtimeChangeEmitter.fire();
    expect(registry.resolve('Alpha')).toBeUndefined();
    expect(registry.resolve('Beta')).toBeUndefined();
    expect(registry.resolve('Gamma')).toBeInstanceOf(GammaTool);

    runtimeData.available = true;
    runtimeChangeEmitter.fire();
    expect(registry.resolve('Alpha')).toBeInstanceOf(AlphaTool);
    expect(registry.resolve('Beta')).toBeInstanceOf(BetaTool);
  });

  it('activates only the tools allowed by the profile allowlist', async () => {
    profileData.activeToolNames = ['Alpha'];
    registerAgentToolService(IAlphaTool, AlphaTool, { name: 'Alpha' });
    registerAgentToolService(IBetaTool, BetaTool, { name: 'Beta' });
    const ix = createActivationHost();

    await ix.get(IAgentToolActivationService).activate();

    const registry = ix.get(IAgentToolRegistryService);
    expect(registry.resolve('Alpha')).toBeInstanceOf(AlphaTool);
    expect(registry.resolve('Beta')).toBeUndefined();
    expect(betaConstructions).toBe(0);
  });

  it('adds SendMessage for an old clean shipped binding in message delivery mode', async () => {
    profileData.activeToolNames = ['Read'];
    profileData.profileName = 'agent';
    profileData.profileDefinitionId = '/home/.kiki/agents/builtin/agent.md';
    deliveryMode = 'message';
    registerAgentToolService(ISendMessageStubTool, SendMessageStubTool, {
      name: 'SendMessage',
      when: () => deliveryMode === 'message',
    });
    const ix = createActivationHost();

    await ix.get(IAgentToolActivationService).activate();

    expect(ix.get(IAgentToolRegistryService).resolve('SendMessage')).toBeInstanceOf(SendMessageStubTool);
  });

  it('hot-opens and withdraws SendMessage from a default-off session choice', async () => {
    profileData.activeToolNames = ['Read'];
    sendMessageChoice = 'on';
    registerAgentToolService(ISendMessageStubTool, SendMessageStubTool, {
      name: 'SendMessage',
      when: () => true,
    });
    const ix = createActivationHost();
    const activation = ix.get(IAgentToolActivationService);
    const registry = ix.get(IAgentToolRegistryService);

    await activation.activate();
    expect(registry.resolve('SendMessage')).toBeInstanceOf(SendMessageStubTool);

    sendMessageChoice = 'off';
    await activation.activate();
    expect(registry.resolve('SendMessage')).toBeUndefined();
  });

  it('does not add SendMessage for a custom profile with the same delivery mode', async () => {
    profileData.activeToolNames = ['Read'];
    profileData.profileName = 'custom-agent';
    profileData.profileDefinitionId = '/home/.kiki/agents/custom-agent.md';
    deliveryMode = 'message';
    registerAgentToolService(ISendMessageStubTool, SendMessageStubTool, {
      name: 'SendMessage',
      when: () => deliveryMode === 'message',
    });
    const ix = createActivationHost();

    await ix.get(IAgentToolActivationService).activate();

    expect(ix.get(IAgentToolRegistryService).resolve('SendMessage')).toBeUndefined();
  });

  it('honors the profile disallowedTools', async () => {
    profileData.disallowedTools = ['Beta'];
    registerAgentToolService(IAlphaTool, AlphaTool, { name: 'Alpha' });
    registerAgentToolService(IBetaTool, BetaTool, { name: 'Beta' });
    const ix = createActivationHost();

    await ix.get(IAgentToolActivationService).activate();

    const registry = ix.get(IAgentToolRegistryService);
    expect(registry.resolve('Alpha')).toBeInstanceOf(AlphaTool);
    expect(registry.resolve('Beta')).toBeUndefined();
    expect(betaConstructions).toBe(0);
  });

  it('honors the profile disabled tool groups', async () => {
    profileData.disabledToolGroups = ['fsRead'];
    registerAgentToolService(IAlphaTool, AlphaTool, { name: 'Read' });
    registerAgentToolService(IBetaTool, BetaTool, { name: 'Bash' });
    const ix = createActivationHost();

    await ix.get(IAgentToolActivationService).activate();

    const registry = ix.get(IAgentToolRegistryService);
    expect(registry.resolve('Alpha')).toBeUndefined();
    expect(alphaConstructions).toBe(0);
    expect(registry.resolve('Beta')).toBeInstanceOf(BetaTool);
  });

  it('lets an explicit profile tools list re-allow a tool from a disabled group', async () => {
    profileData.activeToolNames = ['Read'];
    profileData.disabledToolGroups = ['fsRead'];
    registerAgentToolService(IAlphaTool, AlphaTool, { name: 'Read' });
    registerAgentToolService(IBetaTool, BetaTool, { name: 'Write' });
    const ix = createActivationHost();

    await ix.get(IAgentToolActivationService).activate();

    const registry = ix.get(IAgentToolRegistryService);
    expect(registry.resolve('Alpha')).toBeInstanceOf(AlphaTool);
    expect(registry.resolve('Beta')).toBeUndefined();
    expect(betaConstructions).toBe(0);
  });

  it('exposes the stable tool group on capability entries', () => {
    registerAgentToolService(IAlphaTool, AlphaTool, { name: 'Alpha' });
    registerAgentToolService(IBetaTool, BetaTool, { name: 'Read' });
    const ix = createActivationHost();

    const capabilities = ix.get(IAgentToolActivationService).capabilities();

    expect(capabilities.find((capability) => capability.name === 'Read')?.group).toBe('fsRead');
    expect(capabilities.find((capability) => capability.name === 'Alpha')?.group).toBeUndefined();
  });

  it('uses the shared explicit opt-in instead of a registration identity veto for AskUserQuestion', () => {
    const record = savedContributions.find((contribution) => contribution.options.name === 'AskUserQuestion');
    expect(record).toBeDefined();
    expect(record!.options.when).toBeUndefined();
    expect(isSubagentToolAllowed({}, 'AskUserQuestion')).toBe(false);
    expect(isSubagentToolAllowed({ explicitProfileTools: ['*', 'AskUserQuestion'] }, 'AskUserQuestion')).toBe(true);
  });

  it('offers AgentNotify only when parent, binding, global config, and tool policy allow it', () => {
    const record = savedContributions.find(
      (contribution) => contribution.options.name === 'AgentNotify',
    );
    expect(record).toBeDefined();
    const when = record!.options.when!;
    const accessorFor = (
      parentAgentId: string | undefined,
      notifyParent: boolean,
      allowParentNotify: boolean | undefined = undefined,
      toolPolicyEnabled = true,
    ) =>
      ({
        get: (id: unknown) => {
          if (id === IAgentScopeContext) {
            return {
              _serviceBrand: undefined,
              agentId: parentAgentId === undefined ? 'main' : 'agent-1',
              parentAgentId,
              scope: () => 'agents/scope',
            };
          }
          if (id === IConfigService) {
            return { get: () => ({ notify_parent: notifyParent }) };
          }
          if (id === IAgentProfileService) {
            return { data: () => ({ allowParentNotify }) };
          }
          if (id === IAgentToolPolicyService) {
            return { isToolActive: () => toolPolicyEnabled };
          }
          return undefined;
        },
      }) as never;

    expect(when(accessorFor(undefined, true))).toBe(false);
    expect(when(accessorFor('main', true))).toBe(true);
    expect(when(accessorFor('main', true, false))).toBe(false);
    expect(when(accessorFor('main', true, true, false))).toBe(false);
    expect(when(accessorFor('main', false, true))).toBe(false);
  });

  it('withholds the AgentNotify contribution from main-agent scopes', async () => {
    const record = savedContributions.find(
      (contribution) => contribution.options.name === 'AgentNotify',
    )!;
    registerAgentToolService(record.id, record.ctor, record.options);
    const ix = createActivationHost();

    await ix.get(IAgentToolActivationService).activate();

    expect(ix.get(IAgentToolRegistryService).resolve('AgentNotify')).toBeUndefined();
  });

  it('reconciles AgentNotify registration when a resume changes the saved binding', async () => {
    const record = savedContributions.find(
      (contribution) => contribution.options.name === 'AgentNotify',
    )!;
    scopeContext = {
      _serviceBrand: undefined,
      agentId: 'agent-1',
      parentAgentId: 'main',
      scope: () => 'agents/agent-1',
    };
    registerAgentToolService(INotifyStubTool, NotifyStubTool, record.options);
    const ix = createActivationHost();
    const activation = ix.get(IAgentToolActivationService);
    const registry = ix.get(IAgentToolRegistryService);

    await activation.activate();
    expect(registry.resolve('AgentNotify')).toBeDefined();

    profileData.allowParentNotify = false;
    publishStatusUpdated();
    expect(registry.resolve('AgentNotify')).toBeUndefined();

    profileData.allowParentNotify = true;
    publishStatusUpdated();
    expect(registry.resolve('AgentNotify')).toBeDefined();
  });

  it('skips tool reconciliation for usage and context meter status updates', async () => {
    let evaluations = 0;
    registerAgentToolService(IAlphaTool, AlphaTool, {
      name: 'Alpha',
      when: () => {
        evaluations += 1;
        return notifyParent;
      },
    });
    const ix = createActivationHost();
    const registry = ix.get(IAgentToolRegistryService);
    await ix.get(IAgentToolActivationService).activate();
    const publish = publishStatusUpdated as (event?: AgentStatusUpdated) => void;
    const baseline = evaluations;

    publish(new AgentStatusUpdated({ contextTokens: 10 }));
    publish(new AgentStatusUpdated({ usage: { contextTokens: 10 } as unknown as AgentStatusUpdated['usage'] }));
    expect(evaluations).toBe(baseline);

    notifyParent = false;
    publish(new AgentStatusUpdated({ model: 'm', contextTokens: 10 }));
    expect(evaluations).toBeGreaterThan(baseline);
    expect(registry.resolve('Alpha')).toBeUndefined();
  });

  it('reconciles conditional tool exposure when configuration changes', async () => {
    registerAgentToolService(IAlphaTool, AlphaTool, {
      name: 'Alpha',
      when: () => notifyParent,
    });
    const ix = createActivationHost();
    const activation = ix.get(IAgentToolActivationService);
    const registry = ix.get(IAgentToolRegistryService);

    await activation.activate();
    expect(registry.resolve('Alpha')).toBeDefined();

    notifyParent = false;
    configChangeEmitter.fire({
      domain: 'agents',
      source: 'set',
      value: { notify_parent: false },
      previousValue: { notify_parent: true },
    });
    expect(registry.resolve('Alpha')).toBeUndefined();

    notifyParent = true;
    configChangeEmitter.fire({
      domain: 'agents',
      source: 'set',
      value: { notify_parent: true },
      previousValue: { notify_parent: false },
    });
    expect(registry.resolve('Alpha')).toBeDefined();
  });

  it('skips contributions whose when predicate fails', async () => {
    registerAgentToolService(IGammaTool, GammaTool, { name: 'Gamma', when: () => false });
    const ix = createActivationHost();

    await ix.get(IAgentToolActivationService).activate();

    expect(ix.get(IAgentToolRegistryService).resolve('Gamma')).toBeUndefined();
    expect(gammaConstructions).toBe(0);
  });

  it('honors the workspace tool-policy veto before the profile', async () => {
    gateData.disabledTools = ['Beta'];
    registerAgentToolService(IAlphaTool, AlphaTool, { name: 'Alpha' });
    registerAgentToolService(IBetaTool, BetaTool, { name: 'Beta' });
    const ix = createActivationHost();

    await ix.get(IAgentToolActivationService).activate();

    const registry = ix.get(IAgentToolRegistryService);
    expect(registry.resolve('Alpha')).toBeInstanceOf(AlphaTool);
    expect(registry.resolve('Beta')).toBeUndefined();
    expect(registry.list().map((t) => t.name)).not.toContain('Beta');
    expect(betaConstructions).toBe(0);
  });

  it('lets the workspace veto win over a profile allowlist', async () => {
    profileData.activeToolNames = ['Alpha', 'Beta'];
    gateData.disabledTools = ['Beta'];
    registerAgentToolService(IAlphaTool, AlphaTool, { name: 'Alpha' });
    registerAgentToolService(IBetaTool, BetaTool, { name: 'Beta' });
    const ix = createActivationHost();

    await ix.get(IAgentToolActivationService).activate();

    const registry = ix.get(IAgentToolRegistryService);
    expect(registry.resolve('Alpha')).toBeInstanceOf(AlphaTool);
    expect(registry.resolve('Beta')).toBeUndefined();
  });

  it('is idempotent and picks up newly allowed tools on re-activation', async () => {
    profileData.activeToolNames = ['Alpha'];
    registerAgentToolService(IAlphaTool, AlphaTool, { name: 'Alpha' });
    registerAgentToolService(IBetaTool, BetaTool, { name: 'Beta' });
    const ix = createActivationHost();
    const activation = ix.get(IAgentToolActivationService);
    const registry = ix.get(IAgentToolRegistryService);

    await activation.activate();
    const alpha = registry.resolve('Alpha');
    expect(alpha).toBeInstanceOf(AlphaTool);
    expect(registry.resolve('Beta')).toBeUndefined();

    profileData.activeToolNames = ['Alpha', 'Beta'];
    await activation.activate();

    expect(registry.resolve('Alpha')).toBe(alpha);
    expect(registry.resolve('Beta')).toBeInstanceOf(BetaTool);
  });

  describe('collection fold (scoped tree)', () => {
    beforeEach(() => {
      _clearScopedRegistryForTests();
      registerScopedService(
        LifecycleScope.App,
        IBuiltinToolAssemblyService,
        BuiltinToolAssemblyService,
        ScopeActivation.OnScopeCreated,
        'toolRegistry',
      );
      registerScopedService(
        LifecycleScope.App,
        ICollectionProbe,
        CollectionProbe,
        ScopeActivation.OnDemand,
        'toolActivation',
      );
      registerScopedService(
        LifecycleScope.Agent,
        IAgentToolRegistryService,
        AgentToolRegistryService,
        ScopeActivation.OnScopeCreated,
        'toolRegistry',
      );
      registerScopedService(
        LifecycleScope.Agent,
        IAgentToolActivationService,
        AgentToolActivationService,
        ScopeActivation.OnScopeCreated,
        'toolActivation',
      );
      registerScopedService(
        LifecycleScope.Agent,
        IDynamicToolProvider,
        DynamicToolProvider,
        ScopeActivation.OnDemand,
        'toolActivation',
      );
    });

    function agentSeeds(extra: ScopeSeed = []): ScopeSeed {
      return [
        [IAgentProfileService, { data: () => profileData as ProfileData }],
        [IEventBus, { subscribe: () => toDisposable(() => {}) }],
        [IAgentScopeContext, mainScopeContext],
        [IAgentToolPolicyService, { isToolActiveForDisclosure: (name: string) => isToolActiveComposed({
          profile: { tools: name === SELECT_TOOLS_TOOL_NAME || name === 'CallTool' ? undefined : profileData.activeToolNames, disallowedTools: profileData.disallowedTools },
          subagent: (extra.find(([id]) => id === IAgentScopeContext)?.[1] as IAgentScopeContext | undefined)?.parentAgentId === undefined ? undefined : { explicitProfileTools: profileData.activeToolNames },
        }, name) }],
        [
          IAgentRuntimeService,
          {
            _serviceBrand: undefined,
            onDidChange: runtimeChangeEmitter.event,
            isAvailable: (required: readonly RuntimeCapability[] = []) =>
              runtimeData.available && required.every((capability) => runtimeData.capabilities.has(capability)),
          },
        ],
        [
          IAgentToolSelectService,
          {
            _serviceBrand: undefined,
            enabled: () => false,
            load: () => ({ toLoad: [], alreadyAvailable: [], unknown: [] }),
          },
        ],
        ...extra,
      ];
    }

    function createScopeTree(agentExtra: ScopeSeed = []) {
      const app = createAppScope({
        seeds: [
          [
            IConfigService,
            {
              _serviceBrand: undefined,
              get: (() => ({ notify_parent: notifyParent })) as IConfigService['get'],
              onDidSectionChange: configChangeEmitter.event,
            },
          ],
          [
            IShippedAgentProfileManager,
            {
              _serviceBrand: undefined,
              ready: Promise.resolve(),
              onDidChange: Event.None as Event<void>,
              status: async () => [],
              isCleanActivePath: () => false,
              restoreOriginal: async () => {
                throw new Error('restoreOriginal is not available in this harness');
              },
            },
          ],
        ],
      });
      const session = app.createChild(LifecycleScope.Session, 'session', {
        seeds: [
          [
            ISessionToolPolicyGate,
            {
              _serviceBrand: undefined,
              get disabledTools() {
                return gateData.disabledTools;
              },
              onDidChange: Event.None as Event<void>,
            } satisfies ISessionToolPolicyGate,
          ],
          [
            ISessionDeliveryService,
            {
              _serviceBrand: undefined,
              effectiveMode: () => deliveryMode,
              onDidChangeEffective: Event.None as Event<'reply' | 'message'>,
            },
          ],
        ],
      });
      const agent = session.createChild(LifecycleScope.Agent, 'agent', {
        seeds: agentSeeds(agentExtra),
      });
      return { app, session, agent };
    }

    it('activates the built-in records provided once at App scope, in every agent scope', async () => {
      registerAgentToolService(IAlphaTool, AlphaTool, { name: 'Alpha' });
      registerAgentToolService(IBetaTool, BetaTool, { name: 'Beta' });
      const { app, session, agent } = createScopeTree();
      expect(alphaConstructions).toBe(0);

      await agent.accessor.get(IAgentToolActivationService).activate();
      const registry = agent.accessor.get(IAgentToolRegistryService);
      expect(registry.resolve('Alpha')).toBeInstanceOf(AlphaTool);
      expect(registry.resolve('Beta')).toBeInstanceOf(BetaTool);

      const agent2 = session.createChild(LifecycleScope.Agent, 'agent-2', {
        seeds: agentSeeds(),
      });
      await agent2.accessor.get(IAgentToolActivationService).activate();
      expect(agent2.accessor.get(IAgentToolRegistryService).resolve('Alpha')).toBeInstanceOf(
        AlphaTool,
      );
      await app.dispose();
    });

    it('folds a unit-provided record incrementally and withdraws it when the provider dies', async () => {
      const { app, agent } = createScopeTree([[IGammaTool, new SyncDescriptor(GammaTool, [])]]);
      const registry = agent.accessor.get(IAgentToolRegistryService);
      const activation = agent.accessor.get(IAgentToolActivationService);

      await activation.activate();
      expect(registry.resolve('Gamma')).toBeUndefined();
      expect(gammaConstructions).toBe(0);

      const provider = agent.accessor.get(IDynamicToolProvider);
      expect(registry.resolve('Gamma')).toBeInstanceOf(GammaTool);
      expect(gammaConstructions).toBe(1);

      await provider.dispose();
      expect(registry.resolve('Gamma')).toBeUndefined();
      await activation.activate();
      expect(registry.resolve('Gamma')).toBeUndefined();
      await app.dispose();
    });

    it('withholds the AskUserQuestion contribution from subagent scopes', async () => {
      const record = savedContributions.find(
        (contribution) => contribution.options.name === 'AskUserQuestion',
      )!;
      registerAgentToolService(record.id, record.ctor, record.options);
      const { app, agent } = createScopeTree([
        [
          IAgentScopeContext,
          {
            _serviceBrand: undefined,
            agentId: 'agent-1',
            parentAgentId: 'main',
            scope: () => 'agents/agent-1',
          } satisfies IAgentScopeContext,
        ],
      ]);

      await agent.accessor.get(IAgentToolActivationService).activate();

      expect(agent.accessor.get(IAgentToolRegistryService).resolve('AskUserQuestion')).toBeUndefined();
      await app.dispose();
    });

    it('feeds every built-in contribution through the App-scope assembly unchanged', async () => {
      expect(savedContributions).toHaveLength(21);
      for (const contribution of savedContributions) {
        registerAgentToolService(contribution.id, contribution.ctor, contribution.options);
      }
      profileData.activeToolNames = [];
      const { app, agent } = createScopeTree();

      const probe = app.accessor.get(ICollectionProbe);
      expect(probe.view.items).toHaveLength(savedContributions.length);
      const seenByName = new Map(probe.view.items.map((r) => [r.options.name, r] as const));
      for (const contribution of savedContributions) {
        const seen = seenByName.get(contribution.options.name);
        expect(seen?.id).toBe(contribution.id);
        expect(seen?.ctor).toBe(contribution.ctor);
        expect(seen?.options).toBe(contribution.options);
      }

      await agent.accessor.get(IAgentToolActivationService).activate();
      expect(agent.accessor.get(IAgentToolRegistryService).list().map((tool) => tool.name)).toEqual([
        SELECT_TOOLS_TOOL_NAME,
      ]);
      await app.dispose();
    });

    it('stops external emitter reactions synchronously at onWillDispose before async teardown finishes', async () => {
      registerAgentToolService(IAlphaTool, AlphaTool, { name: 'Alpha', when: () => notifyParent });
      const gateEmitter = new Emitter<void>();
      const deliveryEmitter = new Emitter<'reply' | 'message'>();
      const capabilityEmitter = new Emitter<{ readonly sessionId?: string }>();
      let releaseTeardown!: () => void;
      const teardownBlocked = new Promise<void>((resolve) => { releaseTeardown = resolve; });

      const app = createAppScope({
        seeds: [
          [
            IConfigService,
            {
              _serviceBrand: undefined,
              get: (() => ({ notify_parent: notifyParent })) as IConfigService['get'],
              onDidSectionChange: configChangeEmitter.event,
            },
          ],
          [
            IOptionalCapabilityPolicy,
            {
              _serviceBrand: undefined,
              onDidChange: capabilityEmitter.event,
              admit: () => ({ admitted: true, reason: 'admitted' }),
              choice: () => 'inherit',
              globalState: () => ({ allowed: true, hostLocked: false, defaultOn: false, origin: 'default', unresolved: false }),
              load: async () => {},
            },
          ],
          [
            IShippedAgentProfileManager,
            {
              _serviceBrand: undefined,
              ready: Promise.resolve(),
              onDidChange: Event.None as Event<void>,
              status: async () => [],
              isCleanActivePath: () => false,
              restoreOriginal: async () => {
                throw new Error('restoreOriginal is not available in this harness');
              },
            },
          ],
        ],
      });
      const session = app.createChild(LifecycleScope.Session, 'session', {
        seeds: [
          [
            ISessionToolPolicyGate,
            {
              _serviceBrand: undefined,
              get disabledTools() {
                return gateData.disabledTools;
              },
              onDidChange: gateEmitter.event,
            } satisfies ISessionToolPolicyGate,
          ],
          [
            ISessionDeliveryService,
            {
              _serviceBrand: undefined,
              effectiveMode: () => deliveryMode,
              onDidChangeEffective: deliveryEmitter.event,
            },
          ],
        ],
      });
      const agent = session.createChild(LifecycleScope.Agent, 'agent', {
        seeds: agentSeeds([[IGammaTool, new SyncDescriptor(GammaTool, [])]]),
      });

      const activation = agent.accessor.get(IAgentToolActivationService);
      await activation.activate();
      expect(agent.accessor.get(IAgentToolRegistryService).resolve('Alpha')).toBeInstanceOf(AlphaTool);

      const IBlockingService = createDecorator<Service>('activationTestBlockingService');
      class BlockingService extends Service {
        override async dispose(): Promise<void> {
          await teardownBlocked;
          await super.dispose();
        }
      }
      agent.instantiation.provide(IBlockingService, new SyncDescriptor(BlockingService, []));
      agent.accessor.get(IBlockingService);

      const unexpectedErrors: unknown[] = [];
      const detachErrorListener = addUnexpectedErrorListener((error) => {
        unexpectedErrors.push(error);
      });
      const disposePromise = agent.dispose();
      try {
        configChangeEmitter.fire({
          domain: 'agents',
          source: 'set',
          value: { notify_parent: false },
          previousValue: { notify_parent: true },
        });
        gateEmitter.fire();
        capabilityEmitter.fire({ sessionId: 'session' });
        deliveryEmitter.fire('message');
        runtimeChangeEmitter.fire();
        expect(unexpectedErrors).toEqual([]);
      } finally {
        detachErrorListener();
        releaseTeardown();
        await disposePromise;
        await app.dispose();
      }
    });
  });
});
