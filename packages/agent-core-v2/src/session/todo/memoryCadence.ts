import type { ContinuityClock } from './continuityState';
import type { MemoryWriteReceipt } from '#/tool/toolContract';

export type MemoryMaintenanceReason = 'M1' | 'M2' | 'M3';
export interface MemoryMaintenanceOffer {
  readonly reason: MemoryMaintenanceReason;
  readonly source: string;
  readonly humanTurnOrdinal: number;
  readonly workStepOrdinal: number;
  readonly workTokens: number;
  readonly inputRevision: number;
  readonly epoch: number;
}
export interface MemoryWriteAttempt {
  readonly source: string;
  readonly target: string;
  readonly handedOff?: boolean;
}
export interface MemoryWriteFailure extends MemoryWriteAttempt {
  readonly callId: string;
  readonly code: string;
}
export interface MemoryMaintenanceState {
  readonly offer?: MemoryMaintenanceOffer;
  readonly periodicEpoch?: number;
  readonly inputIds: readonly string[];
  readonly renewalEpoch?: number;
  readonly receipts: readonly (MemoryWriteReceipt & { readonly source: string })[];
  readonly calls: Readonly<Record<string, MemoryWriteAttempt | string>>;
  readonly failures?: readonly MemoryWriteFailure[];
}
export function initialMemoryMaintenance(): MemoryMaintenanceState {
  return { inputIds: [], receipts: [], calls: {}, failures: [] };
}
export function memoryWriteAttempt(callId: string, source: string, args: unknown): MemoryWriteAttempt {
  const input = args !== null && typeof args === 'object' ? args as Record<string, unknown> : {};
  const scope = typeof input['scope'] === 'string' ? input['scope'] : 'visible';
  const subject = typeof input['id'] === 'string' ? `id:${input['id']}` : typeof input['title'] === 'string' ? `title:${input['title'].trim()}` : `call:${callId}`;
  return { source, target: `${scope}/${subject}` };
}
export function normalizeMemoryAttempt(callId: string, attempt: MemoryWriteAttempt | string): MemoryWriteAttempt {
  return typeof attempt === 'string' ? { source: attempt, target: `visible/call:${callId}` } : attempt;
}
export function memoryWriteResolves(failure: MemoryWriteFailure, attempt: MemoryWriteAttempt, receipt: MemoryWriteReceipt): boolean {
  if (failure.target === attempt.target) return true;
  const targets = [receipt.target, receipt.proposedTarget].filter((target) => target !== undefined);
  if (targets.some((target) => failure.target === `${target.scope}/id:${target.id}`)) return true;
  return failure.code === 'revision_conflict' && targets.some((target) => failure.target === `visible/id:${target.id}`);
}
export function unresolvedMemoryWrites(state: MemoryMaintenanceState): readonly MemoryWriteFailure[] {
  return [...(state.failures ?? []), ...Object.entries(state.calls).map(([callId, value]) => ({ ...normalizeMemoryAttempt(callId, value), callId, code: 'result_unknown' }))]
    .filter((failure) => !failure.handedOff);
}
export function memoryMaintenanceCandidate(input: { clock: ContinuityClock; epoch: number; available: boolean; periodic?: boolean; active?: boolean; nearWindow: boolean; directive?: boolean }): MemoryMaintenanceOffer | undefined {
  if (!input.available) return undefined;
  const clock = input.clock;
  const state = clock.memoryMaintenance ?? initialMemoryMaintenance();
  const unresolved = unresolvedMemoryWrites(state);
  if (!input.nearWindow || state.renewalEpoch === input.epoch || unresolved.length === 0) return undefined;
  const workSteps = clock.materialWorkStepOrdinal ?? clock.workStepOrdinal;
  const workTokens = clock.materialWorkTokens ?? clock.workTokens ?? 0;
  return {
    reason: 'M2',
    source: `writes:${unresolved.map((failure) => failure.callId).join(',')}`,
    humanTurnOrdinal: clock.humanTurnOrdinal,
    workStepOrdinal: workSteps,
    workTokens,
    inputRevision: clock.humanInputRevision,
    epoch: input.epoch,
  };
}

export function memoryMaintenanceText(offer: MemoryMaintenanceOffer, state?: MemoryMaintenanceState): string {
  const failures = offer.reason === 'M2' && state !== undefined
    ? ` Unresolved attempts: ${unresolvedMemoryWrites(state).map((failure) => `${failure.callId} → ${failure.target} (${failure.code})`).join('; ')}.`
    : '';
  return `A memory write attempted in this window still has an unresolved result or error. Before context renewal, check current state once if a small lookup resolves the uncertainty, or record the unsaved change, target, and recovery pointer in the existing task handoff. Do not create a replacement entry, repeat a proposal, delay compaction, or wait for approval.${failures}`;
}
