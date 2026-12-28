import { Disposable, DisposableStore } from '#/_base/di/lifecycle';
import { ref, type LiveRef } from '#/_base/di/instantiation';
import { IModelAliasService } from '#/app/modelAliases/modelAlias';
import { isPromiseLike } from '#/_base/lifecycle/disposer';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { ScopeActivation, registerScopedService, type IAgentScopeHandle } from '#/_base/di/scope';
import { Error2 } from '#/_base/errors/errors';
import { toErrorMessage } from '#/_base/errors/errorMessage';
import { ILogService } from '#/_base/log/log';
import { sliceUtf16 } from '#/_base/text/utf16';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { PromptSubmitted } from '#/agent/prompt/promptService';
import { promptMetadataTextFromText } from '#/agent/prompt/promptMetadataText';
import { ContextApplyCompaction } from '#/agent/contextMemory/contextEvents';
import { TurnPrompt, TurnEnded, turnKey } from '#/agent/loop/turnOps';
import { IAgentStateService } from '#/agent/state/agentState';
import { LifecycleScope } from '#/app/scopes';
import { IConfigService } from '#/app/config/config';
import { IRetainedUsageService, type OperationUsageSession } from '#/app/retainedUsage/retainedUsage';
import { RETRY_SECTION, type RetryConfig } from '#/agent/stepRetry/configSection';
import { requestModelWithRetry } from '#/agent/stepRetry/modelRequestRetry';
import { IFlagService } from '#/app/flag/flag';
import { IEventService } from '#/app/event/event';
import { IEventBus } from '#/app/event/eventBus';
import { IAgentLifecycleService, MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import { IAgentUsageService } from '#/agent/usage/usage';
import { SessionErrors } from '#/session/errors';
import { readGenerateFailureUsage } from '#/kosong/contract/generate';
import { emptyUsage, type TokenUsage } from '#/kosong/contract/usage';
import { IModelCatalog } from '#/kosong/model/catalog';
import type { ModelRequester } from '#/kosong/model/modelRequester';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { SessionMetaUpdated } from '#/session/sessionMetadata/sessionMetaEvents';

import { IAgentTitlePromptSource } from './agentTitlePromptSource';
import { resolveSessionTitleModelAlias, resolveSessionTitlePrompt, resolveSessionTitleTriggers, type SessionTitleTrigger } from './configSection';
import { AUTO_SESSION_TITLE_FLAG_ID } from './flag';
import { ISessionTitleService, type SessionTitleSource } from './sessionTitle';

const MAX_GENERATED_TITLE_LENGTH = 200;
const MAX_TITLE_PROMPTS = 3;
const MAX_TITLE_INITIAL_USER = 2200;
const MAX_TITLE_FIRST_TURN_USER = 4000;
const MAX_TITLE_FIRST_TURN_ASSISTANT = 1800;
const MAX_TITLE_OPENING_USER = 1600;
const MAX_TITLE_RECENT_USER = 600;
const MAX_TITLE_SUMMARY = 1800;
const MAX_TITLE_DIGEST_ASSISTANT = 500;

export class SessionTitleService extends Disposable implements ISessionTitleService {
  declare readonly _serviceBrand: undefined;

  private _shared: Promise<string | undefined> | undefined;
  private automatic = Promise.resolve();
  private readonly mainSubscriptions = this._register(new DisposableStore());
  private readonly requestController = new AbortController();

  constructor(
    @ISessionContext private readonly ctx: ISessionContext,
    @ISessionMetadata private readonly metadata: ISessionMetadata,
    @IAgentLifecycleService private readonly agentLifecycle: IAgentLifecycleService,
    @IEventService private readonly eventService: IEventService,
    @IFlagService private readonly flags: IFlagService,
    @ILogService private readonly log: ILogService,
    @IConfigService private readonly config: IConfigService,
    @IModelCatalog private readonly modelCatalog: IModelCatalog,
    @IRetainedUsageService private readonly retainedUsage: IRetainedUsageService,
    @ref(IModelAliasService) private readonly modelAliases?: LiveRef<IModelAliasService>,
  ) {
    super();
    this._register({ dispose: () => this.requestController.abort(new Error('Session title service disposed')) });
    const main = this.agentLifecycle.get(MAIN_AGENT_ID);
    if (main !== undefined) this.attachMain(main);
    this._register(this.agentLifecycle.onDidCreate((handle) => {
      if (handle.id === MAIN_AGENT_ID) this.attachMain(handle);
    }));
    this._register(this.agentLifecycle.onDidDispose((id) => {
      if (id !== MAIN_AGENT_ID) return;
      const result = this.mainSubscriptions.clear();
      if (isPromiseLike(result)) result.catch(onUnexpectedError);
    }));
  }

  private attachMain(handle: IAgentScopeHandle): void {
    const previous = this.mainSubscriptions.clear();
    if (isPromiseLike(previous)) previous.catch(onUnexpectedError);
    const bus = handle.accessor.get(IEventBus);
    const queue = handle.accessor.get(IAgentPromptService).list();
    let firstUserSeen = handle.accessor.get(IAgentStateService).get(turnKey).nextTurnId > 0 ||
      queue.active !== undefined || queue.pending.length > 0 || queue.launching !== undefined;
    let openingPromptId: string | undefined;
    let openingTurnId: number | undefined;
    this.mainSubscriptions.add(bus.subscribe(PromptSubmitted, (event) => {
      if (firstUserSeen) return;
      firstUserSeen = true;
      openingPromptId = event.promptId;
      this.trigger('first_user_message', 'user_prompts');
    }));
    this.mainSubscriptions.add(bus.subscribe(TurnPrompt, (event) => {
      if (event.origin.kind !== 'user') return;
      if (!firstUserSeen) {
        firstUserSeen = true;
        openingTurnId = event.turnId;
        this.trigger('first_user_message', 'user_prompts');
      } else if (openingPromptId !== undefined && event.promptId === openingPromptId) {
        openingTurnId = event.turnId;
        openingPromptId = undefined;
      }
    }));
    this.mainSubscriptions.add(bus.subscribe(TurnEnded, (event) => {
      if (event.turnId !== openingTurnId) return;
      openingTurnId = undefined;
      if (event.reason === 'completed') this.trigger('first_turn_completed', 'first_turn');
    }));
    this.mainSubscriptions.add(bus.subscribe(ContextApplyCompaction, () => {
      this.trigger('context_compacted', 'digest');
    }));
  }

  private trigger(trigger: SessionTitleTrigger, source: SessionTitleSource): void {
    if (!resolveSessionTitleTriggers(this.config).includes(trigger)) return;
    if (!this.flags.enabled(AUTO_SESSION_TITLE_FLAG_ID) || resolveSessionTitleModelAlias(this.config) === undefined) return;
    const main = this.agentLifecycle.get(MAIN_AGENT_ID);
    if (main === undefined) return;
    this.automatic = this.automatic.then(async () => {
      if (!resolveSessionTitleTriggers(this.config).includes(trigger)) return;
      if ((await this.metadata.read()).titleKind === 'custom') return;
      const text = await composeTitleInput(main.accessor.get(IAgentTitlePromptSource), source);
      if (text !== undefined) await this.generateAndApply(text, false, source);
    }).catch((error) => {
      this.log.warn(`automatic session title generation failed: ${toErrorMessage(error)}`);
    });
  }

  async generateTitle(opts?: { force?: boolean; source?: SessionTitleSource }): Promise<string | undefined> {
    const force = opts?.force === true;
    const source = opts?.source ?? 'user_prompts';
    if (force) return this.generateTitleOnce(true, source);
    if (this._shared !== undefined) return this._shared;
    const tracked = this.generateTitleOnce(false, source).finally(() => {
      if (this._shared === tracked) this._shared = undefined;
    });
    this._shared = tracked;
    return tracked;
  }

  private async generateTitleOnce(force: boolean, source: SessionTitleSource): Promise<string | undefined> {
    if (!this.flags.enabled(AUTO_SESSION_TITLE_FLAG_ID) || resolveSessionTitleModelAlias(this.config) === undefined) return undefined;
    const current = await this.metadata.read();
    if (!force && (current.titleKind === 'custom' || current.titleKind === 'generated')) return undefined;
    const main = this.agentLifecycle.get(MAIN_AGENT_ID);
    if (main === undefined) return undefined;
    const input = await composeTitleInput(main.accessor.get(IAgentTitlePromptSource), source);
    if (input === undefined) return undefined;
    return this.generateAndApply(input, force, source);
  }

  private async generateAndApply(chatContent: string, force: boolean, source: SessionTitleSource): Promise<string | undefined> {
    if (!this.flags.enabled(AUTO_SESSION_TITLE_FLAG_ID)) return undefined;
    const alias = resolveSessionTitleModelAlias(this.config);
    if (alias === undefined) return undefined;
    const current = await this.metadata.read();
    if (!force && current.titleKind === 'custom') return undefined;
    const previousTitle = source === 'digest' && current.titleKind === 'generated'
      ? titleSection('previous_generated_title', promptMetadataTextFromText(current.title ?? ''), MAX_GENERATED_TITLE_LENGTH)
      : undefined;
    const expected = { title: current.title, titleKind: current.titleKind };
    const operationSession: OperationUsageSession = {
      id: this.ctx.sessionId,
      workspaceId: this.ctx.workspaceId,
      createdAt: current.createdAt,
      updatedAt: current.updatedAt,
      archived: current.archived,
      private: this.ctx.isPrivate?.() === true || current.private === true ? true : undefined,
    };
    const title = await this.requestModelTitle(joinTitleSections([chatContent, previousTitle])!, alias, operationSession);
    this.requestController.signal.throwIfAborted();
    const applied = await this.metadata.setGeneratedTitleIfUncustomized(title, { force, expected });
    if (!applied) return undefined;
    this.eventService.publish(new SessionMetaUpdated({
      payload: {
        agentId: MAIN_AGENT_ID,
        sessionId: this.ctx.sessionId,
        title,
        patch: { title, isCustomTitle: false },
      },
    }));
    return title;
  }

  private async requestModelTitle(chatContent: string, alias: string, session: OperationUsageSession): Promise<string> {
    const collected: string[] = [];
    let finishReason: string | undefined;
    try {
      const resolvedAlias = this.modelAliases?.current?.resolvePrimary(alias);
      const concreteModel = resolvedAlias !== undefined ? resolvedAlias.concreteModel : alias;
      const requester = this.modelCatalog.getRequester(concreteModel);
      const modelName = requester.model.name ?? requester.model.id;
      const providerName = requester.model.providerName;
      const recordAttempt = (recorded: TokenUsage | undefined): void => {
        if (session.private === true) return;
        const usage = recorded ?? emptyUsage();
        const usageKnown = recorded !== undefined;
        if (this.ctx.ephemeral === true) {
          const main = this.agentLifecycle.get(MAIN_AGENT_ID);
          if (main === undefined) return;
          try {
            main.accessor.get(IAgentUsageService).record(
              modelName,
              usage,
              { type: 'operation', requestKind: 'session_title' },
              { provider: providerName, modelAlias: alias, executorId: 'native', usageKnown },
            );
          } catch (recordError) {
            this.log.warn(`ephemeral session title usage recording failed: ${toErrorMessage(recordError)}`);
          }
          return;
        }
        try {
          void this.retainedUsage.recordOperation(session, {
            time: Date.now(),
            model: modelName,
            agentId: MAIN_AGENT_ID,
            provider: providerName,
            modelAlias: alias,
            executorId: 'native',
            requestKind: 'session_title',
            usage,
            usageKnown,
          }).catch((recordError: unknown) => {
            this.log.warn(`session title usage recording failed: ${toErrorMessage(recordError)}`);
          });
        } catch (recordError) {
          this.log.warn(`session title usage recording failed: ${toErrorMessage(recordError)}`);
        }
      };
      let onAttempt: (() => void) | undefined;
      const trackedRequester: ModelRequester = {
        model: requester.model,
        request: (input, signal, params) => (async function* () {
          let attempted = false;
          let usage: TokenUsage | undefined;
          onAttempt = () => { attempted = true; };
          const flushAttempt = (): void => {
            if (!attempted) return;
            const recorded = usage;
            usage = undefined;
            attempted = false;
            recordAttempt(recorded);
          };
          try {
            for await (const event of requester.request(input, signal, params)) {
              if (event.type === 'usage') {
                usage = event.usage;
                attempted = true;
              } else if (event.type === 'attempt.discarded') {
                flushAttempt();
              } else if (event.type === 'finish') {
                attempted = true;
              }
              yield event;
            }
            flushAttempt();
          } catch (error) {
            const failureUsage = readGenerateFailureUsage(error);
            if (failureUsage !== undefined) {
              usage = failureUsage;
              attempted = true;
            }
            flushAttempt();
            throw error;
          } finally {
            onAttempt = undefined;
          }
        })(),
      };
      for await (const event of requestModelWithRetry(trackedRequester, {
        systemPrompt: resolveSessionTitlePrompt(this.config),
        tools: [],
        messages: [{ role: 'user', content: [{ type: 'text', text: chatContent }], toolCalls: [] }],
      }, this.requestController.signal, {
        onRequestAttempt: () => { onAttempt?.(); },
        attribution: {
          logicalRequestId: crypto.randomUUID(), sessionId: this.ctx.sessionId,
          agentId: MAIN_AGENT_ID, purpose: 'session_title', waitBudget: { waitedMs: 0 },
        },
      }, () => this.config.get<RetryConfig | undefined>(RETRY_SECTION))) {
        if (event.type === 'attempt.discarded') {
          collected.length = 0;
          continue;
        }
        if (event.type !== 'finish') continue;
        finishReason = event.rawFinishReason ?? event.providerFinishReason;
        for (const part of event.message.content) {
          if (part.type === 'text') collected.push(part.text);
        }
      }
    } catch (error) {
      throw new Error2(SessionErrors.codes.SESSION_TITLE_GENERATION_FAILED,
        `Title model request failed: ${toErrorMessage(error)}`, { cause: error, details: { model: alias } });
    }
    const title = normalizeGeneratedTitle(collected.join(''));
    if (title.length === 0) {
      throw new Error2(SessionErrors.codes.SESSION_TITLE_GENERATION_FAILED,
        'The title model returned no title text.', { details: { model: alias, finishReason } });
    }
    return title;
  }
}

function normalizeGeneratedTitle(raw: string): string {
  const firstLine = raw.split(/\r?\n/).find((line) => line.trim().length > 0) ?? '';
  const title = firstLine.replaceAll(/\s+/g, ' ').trim().replace(/^(?:title|标题)\s*[:：]\s*/i, '');
  const quoted = [['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['`', '`']]
    .some(([open, close]) => title.startsWith(open!) && title.endsWith(close!) && title.length >= 2);
  return sliceUtf16(quoted ? title.slice(1, -1).trim() : title, 0, MAX_GENERATED_TITLE_LENGTH);
}

function titleSection(label: string, text: string | undefined, budget: number): string | undefined {
  if (text === undefined) return undefined;
  const value = text.replace(/[\uD800-\uDBFF]$/, '');
  if (value.length === 0) return undefined;
  if (value.length <= budget) return `${label}: ${value}`;
  const marker = ' … [excerpt clipped] … ';
  const head = Math.ceil((budget - marker.length) * 0.75);
  const tail = budget - marker.length - head;
  const prefix = value.slice(0, head).replace(/[\uD800-\uDBFF]$/, '');
  const suffix = value.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '');
  return `${label}: ${prefix}${marker}${suffix}`;
}

function joinTitleSections(sections: readonly (string | undefined)[]): string | undefined {
  const text = sections.filter(section => section !== undefined).join('\n');
  return text.length > 0 ? text : undefined;
}

async function composeTitleInput(
  promptSource: IAgentTitlePromptSource,
  source: SessionTitleSource,
): Promise<string | undefined> {
  if (source === 'first_turn') {
    const excerpt = await promptSource.firstTurnExcerpt();
    if (excerpt.user === undefined || excerpt.assistant === undefined) return undefined;
    return joinTitleSections([
      titleSection('earliest_available_user', excerpt.user, MAX_TITLE_FIRST_TURN_USER),
      titleSection('paired_assistant_reply', excerpt.assistant, MAX_TITLE_FIRST_TURN_ASSISTANT),
    ]);
  }
  if (source === 'digest') {
    const excerpt = await promptSource.digestExcerpt();
    return joinTitleSections([
      titleSection('earliest_available_user', excerpt.firstUser, MAX_TITLE_OPENING_USER),
      titleSection('compaction_summary', excerpt.summary, MAX_TITLE_SUMMARY),
      ...excerpt.recentUsers.map((text, index) => titleSection(`recent_user_${index + 1}`, text, MAX_TITLE_RECENT_USER)),
      titleSection('latest_user_assistant_reply', excerpt.assistant, MAX_TITLE_DIGEST_ASSISTANT),
    ]);
  }
  const prompts = await promptSource.firstUserPrompts(MAX_TITLE_PROMPTS);
  return joinTitleSections(prompts.map((text, index) => titleSection(`initial_user_${index + 1}`, text, MAX_TITLE_INITIAL_USER)));
}

registerScopedService(
  LifecycleScope.Session,
  ISessionTitleService,
  SessionTitleService,
  ScopeActivation.OnScopeCreated,
  'sessionTitle',
);
