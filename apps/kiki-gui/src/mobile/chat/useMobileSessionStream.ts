import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';

import type {
  DeferredAppendTiming,
  MessageContent,
  PermissionMode,
  PromptSkillActivation,
  QuestionAnswer,
} from '@kiki/protocol';
import { SessionController, createViewState, type SessionViewState } from '@kiki/session-core/session';
import { sessionAttentionCursor } from '@kiki/session-core/sessions';
import { API_CODES, isSessionLockedMessage } from '@kiki/session-core/transport';

import { useI18n } from '../../i18n';
import type { KikiClient } from '../../lib/client';
import { commitPendingConversationOpen } from '../../lib/conversationOpen';
import { pushActionableModelOrErrorToast } from '../../lib/modelConfigError';
import { pushToast } from '../../lib/toasts';
import { useControllerRegistry, useOptionalConnection } from '../../state/connection';

const NOOP_UNSUBSCRIBE = () => {};

export interface MobileSessionStreamResult {
  readonly controller: SessionController | null;
  readonly state: SessionViewState;
  readonly loadingOlder: boolean;
  readonly loadOlder: (signal?: AbortSignal) => Promise<boolean>;
  readonly retryLoad: () => Promise<void>;
  readonly sendPrompt: (input: {
    readonly text: string;
    readonly content?: readonly MessageContent[];
    readonly model?: string;
    readonly thinking?: string | null;
    readonly permissionMode?: PermissionMode;
    readonly planMode?: boolean;
    readonly timing?: DeferredAppendTiming;
    readonly personaGreetingReply?: boolean;
    readonly skills?: readonly PromptSkillActivation[];
    readonly now?: boolean;
  }) => Promise<boolean>;
  readonly abort: () => Promise<void>;
  readonly resolveApproval: SessionController['resolveApproval'];
  readonly answerQuestion: (questionId: string, answers: Readonly<Record<string, QuestionAnswer>>) => Promise<void>;
  readonly dismissQuestion: (questionId: string) => Promise<void>;
  readonly regenerateMessage: (userMessageId: string) => Promise<void>;
  readonly resync: () => Promise<void>;
}

export function useMobileSessionStream(
  client: KikiClient,
  spaceKey: string,
  sessionId: string,
  onOpenProviderSettings?: () => void,
): MobileSessionStreamResult {
  const { t } = useI18n();
  const registry = useControllerRegistry();
  const connection = useOptionalConnection();
  const scopeId = connection?.client === client ? connection.scopeId :
    spaceKey === 'local' || spaceKey.startsWith('remote:') ? spaceKey : `local:${spaceKey}`;
  const [loadingOlder, setLoadingOlder] = useState(false);

  const createController = useCallback(
    () => new SessionController(client.sessions, client.sessionView(sessionId), sessionId, { scopeId }),
    [client, sessionId, scopeId],
  );
  const [controller, setController] = useState<SessionController | null>(null);
  const emptyState = useMemo(() => createViewState(sessionId), [sessionId]);

  useLayoutEffect(() => {
    const lease = registry.acquire(sessionId, client, createController, 'main');
    setController(lease.controller);
    return () => {
      lease.release();
    };
  }, [client, createController, registry, sessionId]);

  const subscribe = useCallback(
    (listener: () => void) => (controller === null ? NOOP_UNSUBSCRIBE : controller.subscribe(listener)),
    [controller],
  );
  const getSnapshot = useCallback(() => controller?.getState() ?? emptyState, [controller, emptyState]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (!state.loaded || state.session === undefined) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    commitPendingConversationOpen(
      { spaceKey, kind: 'session', id: sessionId },
      sessionAttentionCursor(state.session),
    );
  }, [sessionId, spaceKey, state.loaded, state.session]);

  const loadOlder = useCallback(async (signal?: AbortSignal): Promise<boolean> => {
    if (controller === null || loadingOlder || !state.hasMoreHistory) return false;
    setLoadingOlder(true);
    try {
      const result = await controller.loadOlderHistory(undefined, signal);
      return result.changed;
    } finally {
      setLoadingOlder(false);
    }
  }, [controller, loadingOlder, state.hasMoreHistory]);

  const sendPrompt = useCallback(
    async (input: {
      readonly text: string;
      readonly content?: readonly MessageContent[];
      readonly model?: string;
      readonly thinking?: string | null;
      readonly permissionMode?: PermissionMode;
      readonly planMode?: boolean;
      readonly timing?: DeferredAppendTiming;
      readonly personaGreetingReply?: boolean;
      readonly skills?: readonly PromptSkillActivation[];
      readonly now?: boolean;
    }): Promise<boolean> => {
      if (controller === null) return false;
      const trimmed = input.text.trim();
      const hasMedia = input.content?.some((part) => part.type !== 'text') === true;
      if (trimmed === '' && !hasMedia) return false;
      const canReleaseDraft = (outcome: string | undefined) => {
        if (outcome !== 'failed' && outcome !== 'cancelled') return true;
        pushToast({
          tone: outcome === 'cancelled' ? 'info' : 'error',
          text: t(outcome === 'cancelled' ? 'sv.submissionRecovery.cancelled' : 'sv.submissionRecovery.failed'),
        });
        return false;
      };
      try {
        if (input.now === true) {
          const result = await controller.sendPromptNow({
            text: trimmed,
            ...(input.content !== undefined ? { content: [...input.content] } : {}),
          });
          return canReleaseDraft(result.outcome);
        }
        const result = await controller.sendPrompt({
          text: trimmed,
          ...(input.content !== undefined ? { content: [...input.content] } : {}),
          ...(input.model !== undefined && input.model !== '' ? { model: input.model } : {}),
          ...(input.thinking !== undefined ? { thinking: input.thinking } : {}),
          ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
          ...(input.planMode === true ? { planMode: true } : {}),
          ...(input.timing !== undefined ? { appendTiming: input.timing } : {}),
          ...(input.personaGreetingReply === true ? { personaGreetingReply: true } : {}),
          ...(input.skills !== undefined && input.skills.length > 0 ? { skills: [...input.skills] } : {}),
        });
        return canReleaseDraft(result.admission);
      } catch (error) {
        pushActionableModelOrErrorToast(error, t, onOpenProviderSettings);
        return false;
      }
    },
    [controller, onOpenProviderSettings, t],
  );

  const abort = useCallback(async () => {
    if (controller === null) return;
    try {
      await controller.abortActive();
    } catch (error) {
      pushToast({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  }, [controller]);

  const resolveApproval = useCallback<SessionController['resolveApproval']>(
    async (...args) => {
      if (controller === null) throw new Error(t('transcript.opening'));
      await controller.resolveApproval(...args);
    },
    [controller, t],
  );

  const answerQuestion = useCallback(
    async (questionId: string, answers: Readonly<Record<string, QuestionAnswer>>) => {
      if (controller === null) return;
      try {
        await controller.answerQuestion(questionId, { ...answers });
      } catch (error) {
        pushToast({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
      }
    },
    [controller],
  );

  const dismissQuestion = useCallback(
    async (questionId: string) => {
      if (controller === null) return;
      try {
        await controller.dismissQuestion(questionId);
      } catch (error) {
        pushToast({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
      }
    },
    [controller],
  );

  const retryLoad = useCallback(async () => {
    if (controller === null) return;
    try {
      const locked =
        state.resyncError?.code === API_CODES.SESSION_LOCKED ||
        isSessionLockedMessage(state.resyncError?.message);
      if (state.loadError !== undefined) {
        await controller.retryOpen();
      } else if (state.resyncFailed && (state.resyncError?.retryable !== false || locked)) {
        await controller.resync();
      }
    } catch (error) {
      pushToast({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  }, [controller, state.loadError, state.resyncError?.code, state.resyncError?.message, state.resyncError?.retryable, state.resyncFailed]);

  const regenerateMessage = useCallback(
    async (userMessageId: string) => {
      if (controller === null) return;
      try {
        await controller.regenerateMessage(userMessageId);
      } catch (error) {
        pushActionableModelOrErrorToast(error, t, onOpenProviderSettings);
      }
    },
    [controller, onOpenProviderSettings, t],
  );

  const resync = useCallback(async () => {
    if (controller === null) return;
    try {
      await controller.resync();
    } catch (error) {
      pushToast({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  }, [controller]);

  return {
    controller,
    state,
    loadingOlder,
    loadOlder,
    retryLoad,
    sendPrompt,
    abort,
    resolveApproval,
    answerQuestion,
    dismissQuestion,
    regenerateMessage,
    resync,
  };
}
