import { createDecorator, ref, type LiveRef } from '#/_base/di/instantiation';
import { Service } from '#/_base/di/service';
import type { IDisposable } from '#/_base/di/lifecycle';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import type { StepContextReminderContribution } from '#/app/plugin/extensionSlots';
import { IPluginExtensionPortRegistryReader } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistry';
import { IAgentContextInjectorService, type ContextInjectionContext } from '#/agent/contextInjector/contextInjector';
import { ContextSpliced } from '#/agent/contextMemory/contextEvents';
import { IAgentProfileService } from '#/agent/profile/profile';
import { resolveAgentEffectiveTrustTier } from '#/agent/profile/trustTier';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IEventBus } from '#/app/event/eventBus';
import { IModelService } from '#/kosong/model/model';
import { IProviderService } from '#/kosong/provider/provider';
import { isUntrustedTrustTier } from '#/kosong/provider/trustTier';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';

export interface IAgentExtensionPortService {
  readonly _serviceBrand: undefined;
}

export const IAgentExtensionPortService = createDecorator<IAgentExtensionPortService>('agentExtensionPortService');

import { PLUGIN_PROMPT_SECTIONS_INJECTOR, type PluginPromptSectionsDisclosure } from './promptSectionInjection';

export { PLUGIN_PROMPT_SECTIONS_INJECTOR };

function compareSectionKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function escapeXmlAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function disclosuresEqual(a: PluginPromptSectionsDisclosure, b: PluginPromptSectionsDisclosure): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const entry = b[key];
    if (entry === undefined) return false;
    if (entry.body !== a[key]!.body || entry.hostTopology !== a[key]!.hostTopology) return false;
  }
  return true;
}

export class AgentExtensionPortService extends Service implements IAgentExtensionPortService {
  declare readonly _serviceBrand: undefined;
  private readonly reminders = new Map<string, { readonly contribution: StepContextReminderContribution; readonly registration: IDisposable }>();
  private rearmPending = false;

  constructor(
    @IPluginExtensionPortRegistryReader private readonly extensions: IPluginExtensionPortRegistryReader,
    @IAgentContextInjectorService private readonly injector: IAgentContextInjectorService,
    @IAgentScopeContext private readonly agent: IAgentScopeContext,
    @ISessionContext private readonly session: ISessionContext,
    @IAgentProfileService private readonly profile: IAgentProfileService,
    @ISessionMetadata private readonly sessionMetadata: ISessionMetadata,
    @IModelService private readonly modelService: IModelService,
    @IProviderService private readonly providers: IProviderService,
    @IEventBus eventBus: IEventBus,
    @ref(IAgentLifecycleService) private readonly agentLifecycle?: LiveRef<IAgentLifecycleService>,
  ) {
    super();
    this._register(eventBus.subscribe(ContextSpliced, (splice) => {
      if (splice.deleteCount > 0) this.rearmPending = true;
    }));
    this._register(this.injector.register<PluginPromptSectionsDisclosure>(PLUGIN_PROMPT_SECTIONS_INJECTOR, (context) => this.reconcilePromptSections(context)));
    this.synchronizeReminders();
    this._register(this.extensions.onDidChange(() => this.synchronizeReminders()));
    this._register({ dispose: async () => {
      for (const entry of this.reminders.values()) await entry.registration.dispose();
      this.reminders.clear();
    } });
  }

  private async reconcilePromptSections(context: ContextInjectionContext<PluginPromptSectionsDisclosure>) {
    const step = context.step;
    if (step === undefined) return undefined;
    const profileData = this.profile.data();
    const trustTier = resolveAgentEffectiveTrustTier({
      modelAlias: profileData.modelAlias,
      scope: this.agent,
      models: this.modelService,
      providers: this.providers,
      lifecycle: this.agentLifecycle?.current,
      metadata: this.sessionMetadata,
    });
    const untrusted = isUntrustedTrustTier(trustTier);
    const renderContext = {
      sessionId: this.session.sessionId,
      agentId: this.agent.agentId,
      workspaceId: this.session.workspaceId,
      profileName: profileData.profileName,
      modelAlias: profileData.modelAlias,
      workspaceRoot: this.session.cwd,
      trustTier,
    };
    const rearm = context.isCompactionRearm === true || this.rearmPending;
    const retained = context.lastDisclosure ?? {};
    const previous = rearm ? {} : retained;
    const next: PluginPromptSectionsDisclosure = {};
    const contributions = [...this.extensions.activePromptSections()].toSorted((a, b) =>
      compareSectionKeys(`${a.pluginId}/${a.sectionId}`, `${b.pluginId}/${b.sectionId}`));
    for (const contribution of contributions) {
      if (untrusted && contribution.hostTopology !== false) continue;
      const key = `${contribution.pluginId}/${contribution.sectionId}`;
      const rendered = await this.extensions.renderPromptSection(contribution, renderContext);
      step.signal.throwIfAborted();
      if (rendered === undefined) {
        const kept = retained[key];
        if (kept !== undefined) next[key] = kept;
        continue;
      }
      const body = rendered.trim();
      if (body.length === 0) continue;
      next[key] = { body, hostTopology: contribution.hostTopology !== false };
    }
    this.rearmPending = false;
    if (disclosuresEqual(previous, next) && disclosuresEqual(retained, next)) return undefined;
    const blocks: string[] = [];
    for (const key of Object.keys(next).toSorted(compareSectionKeys)) {
      if (previous[key]?.body === next[key]!.body && previous[key]?.hostTopology === next[key]!.hostTopology) continue;
      const separator = key.indexOf('/');
      const pluginId = key.slice(0, separator);
      const sectionId = key.slice(separator + 1);
      blocks.push(`<plugin_prompt_section plugin="${escapeXmlAttribute(pluginId)}" section="${escapeXmlAttribute(sectionId)}">\n${next[key]!.body}\n</plugin_prompt_section>`);
    }
    for (const key of Object.keys(retained).toSorted(compareSectionKeys)) {
      if (next[key] !== undefined) continue;
      const separator = key.indexOf('/');
      const pluginId = key.slice(0, separator);
      const sectionId = key.slice(separator + 1);
      blocks.push(`<plugin_prompt_section_removed plugin="${escapeXmlAttribute(pluginId)}" section="${escapeXmlAttribute(sectionId)}"/>`);
    }
    if (blocks.length === 0) return undefined;
    return { content: blocks.join('\n\n'), disclosure: next };
  }

  private synchronizeReminders(): void {
    const active = new Map<string, StepContextReminderContribution>(this.extensions.activeStepContextReminders().map(contribution =>
      [`${contribution.pluginId}/${contribution.reminderKey}`, contribution] as const));
    for (const [key, entry] of this.reminders) {
      if (active.get(key) === entry.contribution) continue;
      this.reminders.delete(key);
      void entry.registration.dispose();
    }
    for (const [key, contribution] of active) {
      if (this.reminders.has(key)) continue;
      const registration = this.injector.register(`plugin_extension/${key}`, ({ isNewTurn, step }) => {
        if (step === undefined) return undefined;
        return this.extensions.collectStepContextReminder(contribution, {
          sessionId: this.session.sessionId, agentId: this.agent.agentId,
          turnId: step.turnId, step: step.step, isNewTurn, signal: step.signal,
        });
      });
      this.reminders.set(key, { contribution, registration });
    }
  }
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentExtensionPortService,
  AgentExtensionPortService,
  ScopeActivation.OnScopeCreated,
  'pluginExtensionPorts',
);
