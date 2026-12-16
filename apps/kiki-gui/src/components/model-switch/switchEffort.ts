/**
 * The thinking effort a model switch preselects for its target. A hand-picked
 * effort carries over verbatim when the target offers it; otherwise it maps
 * via the shared `@kiki/protocol` `resolveEffortWithMismatchPolicy` helper
 * honoring `[model_switch].effort_mismatch` (and per-alias `effort_mismatch`
 * overrides: `'nearest'`, `'target_default'`, or `'clamp_down'`). When the
 * target offers no effort levels at all, a hand-picked effort drops to
 * undefined while recording `adjustedFrom` so the dialog can note it. An
 * automatic effort (`carried === undefined`, e.g. Follow target) stays
 * automatic without adjustment.
 */

import { resolveEffortWithMismatchPolicy, type EffortMismatchPolicy } from '@kiki/protocol';

export interface SwitchEffortSelection {
  /** Concrete level to send; undefined keeps the target's own default. */
  readonly effort: string | undefined;
  /** The carried effort the target lacks or ignores, when not carried verbatim. */
  readonly adjustedFrom?: string;
}

export function resolveSwitchEffort(input: {
  /** Levels the target model offers, in display order. Empty: no effort control. */
  readonly targetEfforts: readonly string[];
  /** The user's own effort pick; undefined when the effort is automatic. */
  readonly carried: string | undefined;
  /** The target's default level; used by `target_default` and `nearest` tie-breaks. */
  readonly targetDefault?: string;
  /** Configured mismatch policy; defaults to `'nearest'`. */
  readonly effortMismatch?: EffortMismatchPolicy;
}): SwitchEffortSelection {
  const { targetEfforts, carried, targetDefault, effortMismatch = 'nearest' } = input;
  if (carried === undefined) return { effort: undefined };
  if (targetEfforts.length === 0) return { effort: undefined, adjustedFrom: carried };
  const exact = targetEfforts.find((level) => level.toLowerCase() === carried.toLowerCase());
  if (exact !== undefined) return { effort: exact };
  const mapped = resolveEffortWithMismatchPolicy(carried, targetEfforts, targetDefault, effortMismatch);
  return { effort: mapped, adjustedFrom: carried };
}
