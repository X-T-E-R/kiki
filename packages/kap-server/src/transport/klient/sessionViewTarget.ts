import { resyncRequiredReasonSchema, sessionCursorSchema, sessionHistoryRewrittenEventSchema, type SessionCursor, type SessionSnapshotResponse } from '@kiki/protocol';
import type { SessionViewSignal } from '@kiki/klient';
import type { TranscriptEvent } from '@kiki/transcript';

import type { BroadcastDelivery, BroadcastTarget } from '../ws/v1/sessionEventBroadcaster';
import type { EventEnvelope } from '../ws/v1/sessionEventJournal';

export class SessionViewTarget implements BroadcastTarget {
  private generation = 0;
  private attaching = false;
  private streaming = false;
  private bootstrapPending = false;
  private recoveryRequired = false;
  private replaySignals: SessionViewSignal[] = [];
  private liveSignals: SessionViewSignal[] = [];
  private latestSessionCursor: SessionCursor | undefined;
  private readonly rosterActivity = new Map<string, string>();
  private readonly rosterBinding = new Map<string, { model?: string; effort?: string }>();
  private readonly durableSeen = new Set<string>();

  constructor(
    private readonly sessionId: string,
    private readonly emitSignal: (signal: SessionViewSignal) => void,
  ) {}

  sendDurableCursor(cursor: SessionCursor): void {
    if (this.recoveryRequired) return;
    this.latestSessionCursor = cursor;
    const signal: SessionViewSignal = { type: 'sessionCursorAdvanced', cursor, generation: this.generation };
    if (this.bootstrapPending || this.attaching && !this.streaming) this.liveSignals.push(signal);
    else this.publishSignal(signal);
  }

  begin(generation: number, bootstrap = false): void {
    this.generation = generation;
    this.attaching = true;
    this.streaming = false;
    this.bootstrapPending = bootstrap;
    this.recoveryRequired = false;
    this.replaySignals = [];
    this.liveSignals = [];
    this.latestSessionCursor = undefined;
    this.rosterActivity.clear();
    this.rosterBinding.clear();
    this.durableSeen.clear();
  }

  replay(envelope: EventEnvelope): void {
    const signal = this.fromEnvelope(envelope);
    if (signal !== undefined) this.replaySignals.push(signal);
  }

  async drain(): Promise<void> {
    if (!this.bootstrapPending) this.flushSignals();
    this.streaming = true;
  }

  seedSnapshot(snapshot: SessionSnapshotResponse): void {
    if (!this.bootstrapPending) return;
    this.bootstrapPending = false;
    const cursor = { seq: snapshot.as_of_seq, epoch: snapshot.epoch };
    this.emitSignal({ type: 'snapshot', snapshot, generation: this.generation });
    if (this.recoveryRequired) {
      this.flushSignals();
      return;
    }
    const signals = [...this.replaySignals, ...this.liveSignals];
    this.replaySignals = [];
    this.liveSignals = [];
    for (const signal of signals) {
      if (signal.type === 'sessionCursorAdvanced' || signal.type === 'historyRewritten') {
        if (signal.cursor.epoch !== cursor.epoch) {
          this.sendControl({ type: 'resync_required', payload: { reason: 'epoch_changed', current_seq: cursor.seq, epoch: cursor.epoch } });
          break;
        }
        const hasMetaHint = signal.type === 'sessionCursorAdvanced' && (
          signal.title !== undefined ||
          signal.ephemeral !== undefined ||
          signal.ephemeralSavePending !== undefined ||
          signal.ephemeralSaveError !== undefined
        );
        if (signal.type === 'sessionCursorAdvanced' && signal.rosterAgentId === undefined && !hasMetaHint && signal.cursor.seq <= cursor.seq) continue;
        if (signal.type === 'sessionCursorAdvanced' && hasMetaHint && signal.cursor.seq < cursor.seq) continue;
        if (signal.type === 'historyRewritten' && signal.cursor.seq <= cursor.seq) continue;
      }
      this.publishSignal(signal);
    }
  }

  private publishSignal(signal: SessionViewSignal): void {
    if (signal.type === 'sessionCursorAdvanced' || signal.type === 'historyRewritten') {
      if (this.recoveryRequired) return;
      const hasMetaHint = signal.type === 'sessionCursorAdvanced' && (
        signal.title !== undefined ||
        signal.ephemeral !== undefined ||
        signal.ephemeralSavePending !== undefined ||
        signal.ephemeralSaveError !== undefined
      );
      if (this.attaching && (signal.type === 'historyRewritten' || (signal.rosterAgentId === undefined && !hasMetaHint))) {
        const key = `${signal.type}:${signal.cursor.epoch ?? ''}:${signal.cursor.seq}`;
        if (this.durableSeen.has(key)) return;
        this.durableSeen.add(key);
      }
    }
    this.emitSignal(signal);
  }

  private flushSignals(): void {
    const signals = [...this.replaySignals, ...this.liveSignals];
    this.replaySignals = [];
    this.liveSignals = [];
    for (const signal of signals) {
      if (this.recoveryRequired) this.emitSignal(signal);
      else this.publishSignal(signal);
    }
  }

  finish(currentSessionCursor: SessionCursor, reconnected: boolean): void {
    const latest = this.latestSessionCursor;
    const readyCursor = latest !== undefined && latest.epoch === currentSessionCursor.epoch && latest.seq > currentSessionCursor.seq
      ? latest : currentSessionCursor;
    this.latestSessionCursor = undefined;
    this.flushSignals();
    this.attaching = false;
    this.durableSeen.clear();
    if (!this.recoveryRequired) this.emitSignal({ type: 'ready', currentSessionCursor: readyCursor, reconnected, generation: this.generation });
  }

  send(envelope: EventEnvelope, _delivery?: BroadcastDelivery): void {
    const signal = this.fromEnvelope(envelope);
    if (signal === undefined) return;
    if (this.bootstrapPending) {
      if (signal.type === 'transcript') this.publishSignal(signal);
      else this.liveSignals.push(signal);
    } else if (this.attaching && !this.streaming) this.liveSignals.push(signal);
    else this.publishSignal(signal);
  }

  sendRosterHint(envelope: EventEnvelope): void {
    this.send(envelope);
  }

  sendControl(frame: unknown): void {
    if (frame === null || typeof frame !== 'object') return;
    const record = frame as { type?: unknown; payload?: unknown };
    if (record.type !== 'resync_required') return;
    this.recoveryRequired = true;
    const payload = record.payload as { reason?: unknown; current_seq?: unknown; epoch?: unknown } | null | undefined;
    const reason = resyncRequiredReasonSchema.safeParse(payload?.reason);
    const cursor = sessionCursorSchema.safeParse({ seq: payload?.current_seq, epoch: payload?.epoch });
    const signal: SessionViewSignal = reason.success && cursor.success ? {
      type: 'resyncRequired', reason: reason.data, currentSessionCursor: cursor.data, generation: this.generation,
    } : { type: 'protocolError', detail: 'Invalid session recovery signal', recoverable: true, generation: this.generation };
    if (this.bootstrapPending || (this.attaching && !this.streaming)) {
      const paired = signal.type === 'resyncRequired' && signal.reason === 'history_rewritten'
        ? this.liveSignals.findLast((entry) => entry.type === 'historyRewritten' &&
            entry.cursor.epoch === signal.currentSessionCursor.epoch && entry.cursor.seq === signal.currentSessionCursor.seq)
        : undefined;
      this.replaySignals = [];
      this.liveSignals = [
        ...this.liveSignals.filter((entry) => entry.type === 'transcript'),
        ...(paired === undefined ? [] : [paired]),
        signal,
      ];
    } else {
      this.publishSignal(signal);
    }
  }

  private fromEnvelope(envelope: EventEnvelope): SessionViewSignal | undefined {
    if (envelope.session_id !== this.sessionId) return undefined;
    if (envelope.type === 'transcript.reset' || envelope.type === 'transcript.ops') {
      return { type: 'transcript', event: envelope.payload as TranscriptEvent, generation: this.generation };
    }
    if (this.recoveryRequired) return undefined;
    if (envelope.volatile === true) {
      if (envelope.type === 'session.meta.updated' && envelope.payload !== null && typeof envelope.payload === 'object') {
        const metaHint = extractSessionMetaCursorHints(envelope.payload);
        if (metaHint !== undefined) return { type: 'sessionCursorAdvanced', cursor: { seq: envelope.seq, epoch: envelope.epoch }, ...metaHint, generation: this.generation };
        return undefined;
      }
      if (envelope.type !== 'agent.status.updated' || envelope.payload === null || typeof envelope.payload !== 'object') return undefined;
      const event = envelope.payload as { agentId?: unknown; model?: unknown; thinkingEffort?: unknown; phase?: { kind?: unknown; turnId?: unknown; reason?: unknown } };
      if (typeof event.agentId !== 'string' || event.agentId === '' || event.agentId === 'main') return undefined;
      const kind = typeof event.phase?.kind === 'string' ? event.phase.kind : undefined;
      let activityChanged = false;
      if (kind !== undefined) {
        const terminal = kind === 'ended' || kind === 'interrupted';
        const status = terminal || kind === 'idle' || kind === 'awaiting_approval' ? kind : 'active';
        const key = JSON.stringify([status, event.phase?.turnId, terminal ? event.phase?.reason : undefined]);
        activityChanged = this.rosterActivity.get(event.agentId) !== key;
        if (activityChanged) this.rosterActivity.set(event.agentId, key);
      }
      const previous = this.rosterBinding.get(event.agentId);
      const model = typeof event.model === 'string' ? event.model : previous?.model;
      const effort = typeof event.thinkingEffort === 'string' ? event.thinkingEffort : previous?.effort;
      const bindingChanged = model !== previous?.model || effort !== previous?.effort;
      if (bindingChanged) this.rosterBinding.set(event.agentId, { model, effort });
      if (!activityChanged && !bindingChanged) return undefined;
      return { type: 'sessionCursorAdvanced', cursor: { seq: envelope.seq, epoch: envelope.epoch }, generation: this.generation, rosterAgentId: event.agentId };
    }
    const cursor = { seq: envelope.seq, epoch: envelope.epoch };
    if (this.latestSessionCursor === undefined || this.latestSessionCursor.epoch !== cursor.epoch || cursor.seq > this.latestSessionCursor.seq) this.latestSessionCursor = cursor;
    const payload = envelope.payload;
    if (payload !== null && typeof payload === 'object') {
      const event = payload as { type?: unknown; agentId?: unknown; subagentId?: unknown; info?: unknown; title?: unknown; patch?: { title?: unknown } };
      if (event.type === 'session.meta.updated') {
        const metaHint = extractSessionMetaCursorHints(payload);
        if (metaHint !== undefined) return { type: 'sessionCursorAdvanced', cursor, ...metaHint, generation: this.generation };
      }
      if ((event.type === 'agent.created' || event.type === 'agent.disposed' || event.type === 'agent.branch_sealed' || event.type === 'agent.tool_lock_changed' ||
          ((event.type === 'turn.started' || event.type === 'turn.ended') && event.agentId !== 'main')) && typeof event.agentId === 'string' && event.agentId !== '') {
        return { type: 'sessionCursorAdvanced', cursor, generation: this.generation, rosterAgentId: event.agentId };
      }
      if ((event.type === 'task.started' || event.type === 'task.terminated') && event.info !== null && typeof event.info === 'object') {
        const info = event.info as { kind?: unknown; agentId?: unknown };
        if (info.kind === 'agent' && typeof info.agentId === 'string' && info.agentId !== '' && info.agentId !== 'main') {
          return { type: 'sessionCursorAdvanced', cursor, generation: this.generation, rosterAgentId: info.agentId };
        }
      }
      if ((event.type === 'subagent.spawned' || event.type === 'subagent.started' || event.type === 'subagent.suspended' ||
          event.type === 'subagent.completed' || event.type === 'subagent.failed') && typeof event.subagentId === 'string' && event.subagentId !== '') {
        return { type: 'sessionCursorAdvanced', cursor, generation: this.generation, rosterAgentId: event.subagentId };
      }
      if (event.type === 'event.session.history_rewritten') {
        const rewrite = sessionHistoryRewrittenEventSchema.parse(payload);
        const signal = { type: 'historyRewritten' as const, agentId: rewrite.agentId, reason: rewrite.reason,
          targetMessageId: rewrite.target_message_id, cursor, generation: this.generation };
        return signal;
      }
    }
    return { type: 'sessionCursorAdvanced', cursor, generation: this.generation };
  }
}

function extractSessionMetaCursorHints(payload: unknown): {
  readonly title?: string;
  readonly ephemeral?: boolean;
  readonly ephemeralSavePending?: boolean;
  readonly ephemeralSaveError?: string | null;
} | undefined {
  if (payload === null || typeof payload !== 'object') return undefined;
  const event = payload as {
    readonly title?: unknown;
    readonly patch?: {
      readonly title?: unknown;
      readonly ephemeral?: unknown;
      readonly ephemeralSavePending?: unknown;
      readonly ephemeralSaveError?: unknown;
    };
  };
  const title = typeof event.patch?.title === 'string'
    ? event.patch.title
    : typeof event.title === 'string'
      ? event.title
      : undefined;
  const ephemeral = typeof event.patch?.ephemeral === 'boolean' ? event.patch.ephemeral : undefined;
  const ephemeralSavePending = typeof event.patch?.ephemeralSavePending === 'boolean'
    ? event.patch.ephemeralSavePending
    : undefined;
  const ephemeralSaveError = typeof event.patch?.ephemeralSaveError === 'string' || event.patch?.ephemeralSaveError === null
    ? event.patch.ephemeralSaveError
    : undefined;
  if (
    title === undefined &&
    ephemeral === undefined &&
    ephemeralSavePending === undefined &&
    ephemeralSaveError === undefined
  ) {
    return undefined;
  }
  return { title, ephemeral, ephemeralSavePending, ephemeralSaveError };
}
