import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { CognitionAnchorDelivery } from '#/kosong/model/model';

import type { CognitionBinding } from './cognitionConfig';

export const COGNITION_ANCHOR_INJECTION_VARIANT = 'cognition_anchor';

export interface CognitionAnchorProjectionInput {
  readonly sourceType: string | undefined;
  readonly turnId: number | undefined;
  readonly step: number | undefined;
  readonly hasExplicitSystemPrompt: boolean;
  readonly binding?: CognitionBinding;
}

export interface EffectiveCognitionAnchor {
  readonly source: 'recipe' | 'manual';
  readonly delivery: CognitionAnchorDelivery;
  readonly steps: number;
  readonly scope: 'session' | 'turn';
  readonly text: string;
  readonly recipeAnchorSystem?: string;
}

export interface CognitionAnchorDisclosure {
  readonly phase: 'active' | 'expired';
  readonly bindingKey: string;
  readonly turnId: number;
  readonly scope: 'session' | 'turn';
  readonly steps: number;
  readonly emittedStep: number;
}

const DEFAULT_ANCHOR_STEPS = 1;
const DEFAULT_ANCHOR_SCOPE = 'session';
const FIRST_TURN_ID = 0;

/** Resolves the effective anchor policy from a bound cognition snapshot, honoring recipe priority. */
export function resolveEffectiveCognitionAnchor(
  binding: CognitionBinding | undefined,
): EffectiveCognitionAnchor | undefined {
  if (binding === undefined) return undefined;
  const recipeBranchAnchor = binding.recipe?.resolved.branches[binding.position]?.anchor;
  if (binding.recipe?.anchorSystem !== undefined || recipeBranchAnchor !== undefined) {
    const raw = binding.slots?.anchor ?? binding.anchor ?? recipeBranchAnchor?.content ?? '';
    if (binding.recipe?.anchorSystem === undefined && raw.trim().length === 0) return undefined;
    return {
      source: 'recipe',
      delivery: 'replace',
      steps: binding.config?.anchorSteps ?? recipeBranchAnchor?.steps ?? DEFAULT_ANCHOR_STEPS,
      scope: binding.config?.anchorScope ?? recipeBranchAnchor?.scope ?? DEFAULT_ANCHOR_SCOPE,
      text: raw,
      recipeAnchorSystem: binding.recipe?.anchorSystem,
    };
  }
  const raw = binding.slots?.anchor ?? binding.anchor;
  if (raw === undefined || raw.trim().length === 0) return undefined;
  return {
    source: 'manual',
    delivery: binding.config?.anchorDelivery ?? 'replace',
    steps: binding.config?.anchorSteps ?? DEFAULT_ANCHOR_STEPS,
    scope: binding.config?.anchorScope ?? DEFAULT_ANCHOR_SCOPE,
    text: raw,
  };
}

/** Checks whether `(turnId, step)` falls within an anchor's active step window. */
export function isWithinCognitionAnchorWindow(
  turnId: number | undefined,
  step: number | undefined,
  steps: number,
  scope: 'session' | 'turn',
): boolean {
  if (turnId === undefined || step === undefined) return false;
  if (scope !== 'turn' && turnId !== FIRST_TURN_ID) return false;
  return step >= 1 && step <= steps;
}

/** `cognition` domain — first-turn system-prompt anchor contract (Agent scope). Projects a slim
 *  replacement `systemPrompt` onto the opening LLM requests of a turn when `anchorDelivery` is
 *  `replace` (default), or delivers a cache-preserving step-head reminder when `anchorDelivery` is
 *  `reminder`; it never mutates profile or turn-config snapshots, lasts
 *  `[models.<alias>.cognition].anchorSteps` (default 1) steps, and restarts each turn only when
 *  `anchorScope` is `turn` (default `session`). */
export interface IAgentCognitionAnchorService {
  readonly _serviceBrand: undefined;

  /**
   * Returns a full replacement system prompt when the step-scoped
   * hard-replace anchor still applies; `undefined` leaves the requester's
   * resolved prompt unchanged (including when `anchorDelivery` is `reminder`).
   */
  project(input: CognitionAnchorProjectionInput): Promise<string | undefined>;
}

export const IAgentCognitionAnchorService: ServiceIdentifier<IAgentCognitionAnchorService> =
  createDecorator<IAgentCognitionAnchorService>('agentCognitionAnchorService');
