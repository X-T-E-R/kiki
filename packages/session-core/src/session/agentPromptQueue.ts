import type { MessageContent, PromptItem } from '@kiki/protocol';
import type { AgentTranscript, AgentTranscriptSnapshot, TranscriptOperation } from '@kiki/transcript';
import { isModelSwitchQueueId, modelSwitchOperationIdFromQueueId } from './modelSwitchQueue';
import { appendLocalUserMessage, projectMessageContent, type SessionViewState } from './transcript';
import type { QueuedPromptMeta } from './transcript/types';

/** One ledger per AgentTimeline. Receipts bridge the gap between HTTP and the ordered transcript. */
export class AgentPromptQueue {
  readonly receipts = new Map<string, PromptItem>();
  readonly steerContents = new Map<string, readonly MessageContent[]>();
  readonly timingWrites = new Map<string, symbol>();
  private pendingMove?: symbol;

  beginMove(): symbol {
    this.pendingMove = Symbol();
    return this.pendingMove;
  }

  invalidateMove(ops?: readonly TranscriptOperation[]): void {
    if (this.pendingMove === undefined) return;
    if (ops === undefined || ops.some(op => op.op === 'reset' || op.op === 'prompt.upsert' ||
      (op.op === 'meta.merge' && op.meta.modelSwitchQueuePositions !== undefined))) this.pendingMove = undefined;
  }

  clear(): void {
    this.invalidateMove();
    this.receipts.clear();
    this.steerContents.clear();
    this.timingWrites.clear();
  }

  adopt(view: SessionViewState, receipt: PromptItem, fallbackText = ''): SessionViewState {
    const projection = projectMessageContent(receipt.content);
    const id = receipt.prompt_id;
    const next = appendLocalUserMessage(view, {
      userMessageId: receipt.user_message_id, promptId: id,
      text: projection.text || fallbackText, media: projection.media, content: receipt.content,
      createdAt: receipt.created_at, status: receipt.status, origin: receipt.origin, appendTiming: receipt.append_timing,
    });
    if (next === view || receipt.status !== 'queued') return next;
    const previous = view.queuedPromptMeta[id];
    const meta: QueuedPromptMeta = {
      ...previous,
      appendTiming: receipt.append_timing ?? previous?.appendTiming ?? 'agent_idle',
      revision: receipt.revision ?? previous?.revision,
      queuePosition: receipt.queue_index ?? previous?.queuePosition,
      runtimeControls: receipt.runtime_controls ?? previous?.runtimeControls,
      userMessageId: receipt.user_message_id,
      content: receipt.content,
    };
    return { ...next, queuedPromptMeta: { ...next.queuedPromptMeta, [id]: meta } };
  }

  reconcile(view: SessionViewState, snapshot: AgentTranscriptSnapshot): SessionViewState {
    if (this.receipts.size === 0) return view;
    for (const prompt of snapshot.prompts) this.receipts.delete(prompt.promptId);
    for (const block of view.blocks) {
      if (block.kind !== 'user' || block.turnId === undefined) continue;
      if (block.promptId !== undefined) this.receipts.delete(block.promptId);
      if (block.userMessageId !== undefined) {
        for (const [id, item] of this.receipts) if (item.user_message_id === block.userMessageId) this.receipts.delete(id);
      }
    }
    if (this.receipts.size === 0) return view;
    let next = view;
    for (const receipt of this.receipts.values()) next = this.adopt(next, receipt);
    const position = (id: string) => next.queuedPromptMeta[id]?.queuePosition ?? Number.MAX_SAFE_INTEGER;
    return { ...next, queuedPromptIds: next.queuedPromptIds.toSorted((a, b) => position(a) - position(b)) };
  }

  /** The move receipt is a complete shared drain order, not an array of message indices. */
  move(view: SessionViewState, store: AgentTranscript, order: readonly string[], write: symbol): SessionViewState {
    if (write !== this.pendingMove) return view;
    this.pendingMove = undefined;
    const queuedPromptMeta: Record<string, QueuedPromptMeta> = {};
    const queuedPromptIds: string[] = [];
    for (const [queuePosition, id] of order.entries()) {
      const previous = view.queuedPromptMeta[id];
      queuedPromptMeta[id] = { ...previous, appendTiming: previous?.appendTiming ?? 'agent_idle', queuePosition };
      if (!isModelSwitchQueueId(id)) queuedPromptIds.push(id);
    }
    for (const id of view.queuedPromptIds) {
      if (this.receipts.has(id) && !Object.hasOwn(queuedPromptMeta, id)) {
        queuedPromptIds.push(id);
        queuedPromptMeta[id] = { ...view.queuedPromptMeta[id]!, queuePosition: undefined };
      }
    }
    this.applyPositions(store, queuedPromptMeta);
    return { ...view, version: view.version + 1, queuedPromptIds, queuedPromptMeta };
  }

  remove(view: SessionViewState, store: AgentTranscript, promptId: string): SessionViewState {
    this.invalidateMove();
    const position = view.queuedPromptMeta[promptId]?.queuePosition;
    const queuedPromptMeta: Record<string, QueuedPromptMeta> = {};
    for (const [id, meta] of Object.entries(view.queuedPromptMeta)) {
      if (id === promptId) continue;
      queuedPromptMeta[id] = position !== undefined && meta.queuePosition !== undefined && meta.queuePosition > position
        ? { ...meta, queuePosition: meta.queuePosition - 1 } : meta;
    }
    this.applyPositions(store, queuedPromptMeta, promptId);
    return { ...view, version: view.version + 1, queuedPromptMeta,
      queuedPromptIds: view.queuedPromptIds.filter(id => id !== promptId),
      blocks: view.blocks.filter(block => !(block.kind === 'user' && block.promptId === promptId && block.promptStatus === 'queued' && block.turnId === undefined)),
    };
  }

  // Keep the new slots through unrelated transcript publications. The next
  // canonical queue op or reset owns them again; never synthesize switch prompts.
  private applyPositions(store: AgentTranscript, meta: Readonly<Record<string, QueuedPromptMeta>>, abortedId?: string): void {
    const switches = new Map<string, number>();
    const ops: TranscriptOperation[] = [];
    const aborted = abortedId === undefined ? undefined : store.getPrompt(abortedId);
    if (aborted?.status === 'queued') {
      ops.push({ op: 'prompt.upsert', prompt: {
        ...aborted, status: 'aborted', abortedBeforeStart: true, queuePosition: undefined,
        deliveryReason: undefined, detailRef: undefined, contentRefs: undefined,
      } });
    }
    for (const [id, { queuePosition }] of Object.entries(meta)) {
      if (isModelSwitchQueueId(id)) {
        if (queuePosition !== undefined) switches.set(modelSwitchOperationIdFromQueueId(id), queuePosition);
        continue;
      }
      const receipt = this.receipts.get(id);
      if (receipt !== undefined) this.receipts.set(id, { ...receipt, queue_index: queuePosition });
      const prompt = store.getPrompt(id);
      if (prompt?.status === 'queued' && prompt.queuePosition !== queuePosition) {
        ops.push({ op: 'prompt.upsert', prompt: { ...prompt, queuePosition } });
      }
    }
    ops.push({ op: 'meta.merge', meta: { modelSwitchQueuePositions: switches.size === 0 ? null : Object.fromEntries(switches) } });
    store.apply(ops);
  }
}
