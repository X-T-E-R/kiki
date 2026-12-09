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
 * before `SessionView` mounts (or during a `kiki-embed:session` switch) are
 * queued and flushed in order the moment the receiver registers.
 */
export function createEmbedContextBridge(
  onReceiverReady?: (sessionId: string) => void,
): EmbedContextBridge {
  let receiver: EmbedContextReceiver | null = null;
  let pending: EmbedContextMessage[] = [];
  let expectedSessionId: string | null = null;

  return {
    dispatch(message) {
      if (receiver !== null && (expectedSessionId === null || receiver.sessionId === expectedSessionId)) {
        receiver.apply(message);
      } else {
        pending.push(message);
      }
    },

    registerReceiver(next) {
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
      expectedSessionId = sessionId;
      if (receiver !== null && receiver.sessionId !== sessionId) {
        pending = [];
      }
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
