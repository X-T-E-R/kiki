/**
 * Parses backend `model_switch_confirmation_required` prompt-admission errors
 * raised when `alias_confirm: true` (or a matching switch rule with
 * `confirm: true`) gates an automatic virtual model alias repoint.
 */

import {
  effortMismatchPolicySchema,
  modelSwitchModeSchema,
  modelSwitchOverflowModeSchema,
  type EffortMismatchPolicy,
  type ModelSwitchMode,
  type ModelSwitchOverflowMode,
} from '@kiki/protocol';
import { SendNowError } from '@kiki/session-core/session';

import { ApiError } from '../../lib/client';

export interface AliasRepointConfirmationDetails {
  readonly alias: string;
  readonly fromModel: string | undefined;
  readonly toModel: string;
  readonly mode: ModelSwitchMode;
  readonly overflowMode?: ModelSwitchOverflowMode;
  readonly effortMismatch?: EffortMismatchPolicy;
  readonly matchedRuleId?: string;
}

export function parseAliasRepointConfirmationError(error: unknown): AliasRepointConfirmationDetails | undefined {
  const cause = error instanceof SendNowError ? error.cause : error;
  if (!(cause instanceof ApiError)) return undefined;
  const raw = cause.details;
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const details = raw as Record<string, unknown>;
  if (details['reason'] !== 'model_switch_confirmation_required') return undefined;
  const alias = typeof details['alias'] === 'string' && details['alias'].trim().length > 0 ? details['alias'].trim() : undefined;
  const toModel = typeof details['toModel'] === 'string' && details['toModel'].trim().length > 0 ? details['toModel'].trim() : undefined;
  const modeResult = modelSwitchModeSchema.safeParse(details['mode']);
  if (alias === undefined || toModel === undefined || !modeResult.success) return undefined;
  const fromModel = typeof details['fromModel'] === 'string' && details['fromModel'].trim().length > 0
    ? details['fromModel'].trim()
    : undefined;
  const overflowResult = modelSwitchOverflowModeSchema.safeParse(details['overflowMode']);
  const effortMismatchResult = effortMismatchPolicySchema.safeParse(details['effortMismatch']);
  const matchedRuleId = typeof details['matchedRuleId'] === 'string' && details['matchedRuleId'].trim().length > 0
    ? details['matchedRuleId'].trim()
    : undefined;
  return {
    alias,
    fromModel,
    toModel,
    mode: modeResult.data,
    ...(overflowResult.success ? { overflowMode: overflowResult.data } : {}),
    ...(effortMismatchResult.success ? { effortMismatch: effortMismatchResult.data } : {}),
    ...(matchedRuleId !== undefined ? { matchedRuleId } : {}),
  };
}
