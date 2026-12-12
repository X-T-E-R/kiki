import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import { Service } from '#/_base/di/service';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import {
  IAgentContextInjectorService,
  type ContextInjectionContext,
  type ContextInjectionResult,
} from '#/agent/contextInjector/contextInjector';
import { IAgentProfileService } from '#/agent/profile/profile';

import {
  COGNITION_ANCHOR_INJECTION_VARIANT,
  IAgentCognitionAnchorService,
  isWithinCognitionAnchorWindow,
  resolveEffectiveCognitionAnchor,
  type CognitionAnchorDisclosure,
  type CognitionAnchorProjectionInput,
  type EffectiveCognitionAnchor,
} from './cognitionAnchor';
import { IAgentLLMRequesterService } from '#/agent/llmRequester/llmRequester';

/** Projects the current binding's hard-replace anchor onto eligible turn requests. */
export class AgentCognitionAnchorService implements IAgentCognitionAnchorService {
  declare readonly _serviceBrand: undefined;

  constructor(
    @IAgentProfileService private readonly profile: IAgentProfileService,
  ) {}

  async project(input: CognitionAnchorProjectionInput): Promise<string | undefined> {
    if (input.sourceType !== 'turn' || input.turnId === undefined || input.hasExplicitSystemPrompt) return undefined;
    const binding = input.binding ?? await this.profile.getCognitionBinding();
    const effective = resolveEffectiveCognitionAnchor(binding);
    if (effective === undefined || effective.delivery !== 'replace') return undefined;
    if (!isWithinCognitionAnchorWindow(input.turnId, input.step, effective.steps, effective.scope)) {
      return undefined;
    }
    return effective.recipeAnchorSystem === undefined
      ? effective.text
      : this.profile.getSystemPrompt({ recipeAnchor: effective.recipeAnchorSystem });
  }
}

export interface IAgentCognitionAnchorReminderService {
  readonly _serviceBrand: undefined;
}

export const IAgentCognitionAnchorReminderService: ServiceIdentifier<IAgentCognitionAnchorReminderService> =
  createDecorator<IAgentCognitionAnchorReminderService>('agentCognitionAnchorReminderService');

/** Delivers step-head soft anchor reminders (`anchor_delivery = "reminder"`) via contextInjector. */
export class AgentCognitionAnchorReminderService
  extends Service
  implements IAgentCognitionAnchorReminderService
{
  declare readonly _serviceBrand: undefined;

  constructor(
    @IAgentProfileService private readonly profile: IAgentProfileService,
    @IAgentLLMRequesterService private readonly requester: IAgentLLMRequesterService,
    @IAgentContextInjectorService injector: IAgentContextInjectorService,
  ) {
    super();
    this._register(
      injector.register<CognitionAnchorDisclosure>(COGNITION_ANCHOR_INJECTION_VARIANT, (ctx) =>
        this.reminder(ctx),
      ),
    );
  }

  private async reminder(
    ctx: ContextInjectionContext<CognitionAnchorDisclosure>,
  ): Promise<ContextInjectionResult<CognitionAnchorDisclosure> | undefined> {
    if (ctx.step === undefined) return undefined;
    const profileData = this.profile.data();
    if (
      profileData.driver === 'external' ||
      (profileData.boundProfile?.executor !== undefined && profileData.boundProfile.executor !== 'native')
    ) {
      return undefined;
    }
    const { turnId, step } = ctx.step;
    const binding = await this.requester.turnCognitionBinding?.(turnId);
    if (binding === undefined) return undefined;
    const effective = resolveEffectiveCognitionAnchor(binding);
    const last = isAnchorDisclosure(ctx.lastDisclosure) ? ctx.lastDisclosure : undefined;

    if (effective !== undefined && effective.delivery === 'reminder') {
      const bindingKey = `${binding.modelAlias}:${binding.position}:${binding.revision}:${binding.contentRevision}`;
      if (isWithinCognitionAnchorWindow(turnId, step, effective.steps, effective.scope)) {
        if (
          last !== undefined &&
          last.phase === 'active' &&
          last.bindingKey === bindingKey &&
          last.turnId === turnId &&
          last.scope === effective.scope &&
          last.steps === effective.steps
        ) {
          return undefined;
        }
        return {
          content: formatActiveSoftAnchor(effective, step),
          disclosure: {
            phase: 'active',
            bindingKey,
            turnId,
            scope: effective.scope,
            steps: effective.steps,
            emittedStep: step,
          },
        };
      }
    }

    if (
      last !== undefined &&
      last.phase === 'active' &&
      last.steps > 1 &&
      (turnId !== last.turnId || step > last.steps)
    ) {
      return {
        content: formatExpiredSoftAnchor(last),
        disclosure: {
          phase: 'expired',
          bindingKey: last.bindingKey,
          turnId: last.turnId,
          scope: last.scope,
          steps: last.steps,
          emittedStep: step,
        },
      };
    }

    return undefined;
  }

}

function isAnchorDisclosure(value: unknown): value is CognitionAnchorDisclosure {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    (record['phase'] === 'active' || record['phase'] === 'expired') &&
    typeof record['bindingKey'] === 'string' &&
    typeof record['turnId'] === 'number' &&
    (record['scope'] === 'session' || record['scope'] === 'turn') &&
    typeof record['steps'] === 'number' &&
    typeof record['emittedStep'] === 'number'
  );
}

function formatActiveSoftAnchor(effective: EffectiveCognitionAnchor, currentStep: number): string {
  const scopeLabel = effective.scope === 'session' ? 'session opening' : 'each turn';
  const range = effective.steps === 1
    ? `step 1 of this turn only (${scopeLabel})`
    : currentStep > 1
      ? `steps ${currentStep}-${effective.steps} of this turn (${scopeLabel})`
      : `steps 1-${effective.steps} of this turn (${scopeLabel})`;
  return `[Cognition anchor · active for ${range}]\n${effective.text}`;
}

function formatExpiredSoftAnchor(last: CognitionAnchorDisclosure): string {
  return `Cognition anchor window ended (was active for steps 1-${last.steps} of turn ${last.turnId}); follow the standard system instructions from this step onward.`;
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentCognitionAnchorService,
  AgentCognitionAnchorService,
  ScopeActivation.OnScopeCreated,
  'cognition',
);

registerScopedService(
  LifecycleScope.Agent,
  IAgentCognitionAnchorReminderService,
  AgentCognitionAnchorReminderService,
  ScopeActivation.OnScopeCreated,
  'cognition',
);
