import { createContext, useContext } from 'react';

import type { EmbedContextMessage } from './protocol';

export interface EmbedContextReceiver {
  readonly sessionId: string;
  readonly apply: (message: EmbedContextMessage) => void;
}

export interface EmbedContextBridge {
  dispatch(message: EmbedContextMessage): void;
  registerReceiver(receiver: EmbedContextReceiver): () => void;
  resetPendingForSession(sessionId: string): void;
  getMountedSessionId(): string | null;
}

/**
 * Coordinates `kiki-embed:context` messages between `EmbedApp`'s `window`
 * message listener and the currently mounted `SessionView`. Messages arriving
 * for the active target session before `SessionView` mounts are queued and
 * flushed in order once that exact session registers; switching the target
 * session unconditionally discards any undelivered messages queued for the
 * previous session so context never leaks across sessions.
 */
export function createEmbedContextBridge(
  onReceiverReady?: (sessionId: string) => void,
  initialSessionId?: string,
): EmbedContextBridge {
  let receiver: EmbedContextReceiver | null = null;
  let pending: EmbedContextMessage[] = [];
  let expectedSessionId: string | null =
    initialSessionId !== undefined && initialSessionId !== '' ? initialSessionId : null;

  return {
    dispatch(message) {
      if (receiver !== null && (expectedSessionId === null || receiver.sessionId === expectedSessionId)) {
        receiver.apply(message);
      } else {
        pending.push(message);
      }
    },

    registerReceiver(next) {
      if (expectedSessionId !== null && next.sessionId !== expectedSessionId) {
        return () => {};
      }
      receiver = next;
      const queued = pending;
      pending = [];
      for (const message of queued) {
        next.apply(message);
      }
      onReceiverReady?.(next.sessionId);
      return () => {
        if (receiver === next) {
          receiver = null;
        }
      };
    },

    resetPendingForSession(sessionId) {
      const nextExpected = sessionId === '' ? null : sessionId;
      if (nextExpected !== expectedSessionId) {
        pending = [];
      }
      expectedSessionId = nextExpected;
    },

    getMountedSessionId() {
      return receiver?.sessionId ?? null;
    },
  };
}

export const EmbedContextBridgeContext = createContext<EmbedContextBridge | null>(null);

export function useEmbedContextBridge(): EmbedContextBridge | null {
  return useContext(EmbedContextBridgeContext);
}
