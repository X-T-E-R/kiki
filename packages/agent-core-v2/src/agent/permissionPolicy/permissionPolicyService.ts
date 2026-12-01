import { IInstantiationService } from '#/_base/di/instantiation';
import { Service } from '#/_base/di/service';
import type { ResolvedToolExecutionHookContext } from '#/agent/toolExecutor/toolHooks';
import { AutoModeApprovePermissionPolicyService } from '#/agent/permissionPolicy/policies/auto-mode-approve';
import { DangerousBashPermissionPolicyService } from '#/agent/permissionPolicy/policies/dangerous-bash';
import { DefaultToolApprovePermissionPolicyService } from '#/agent/permissionPolicy/policies/default-tool-approve';
import { ExternalLinkAccessAskPermissionPolicyService } from '#/agent/permissionPolicy/policies/external-link-access-ask';
import { FallbackAskPermissionPolicyService } from '#/agent/permissionPolicy/policies/fallback-ask';
import { GitControlPathAccessAskPermissionPolicyService } from '#/agent/permissionPolicy/policies/git-control-path-access-ask';
import { GitCwdWriteApprovePermissionPolicyService } from '#/agent/permissionPolicy/policies/git-cwd-write-approve';
import { SensitiveFileAccessAskPermissionPolicyService } from '#/agent/permissionPolicy/policies/sensitive-file-access-ask';
import { SessionApprovalHistoryPermissionPolicyService } from '#/agent/permissionPolicy/policies/session-approval-history';
import { UntrustedTierGuardPermissionPolicyService } from '#/agent/permissionPolicy/policies/untrusted-tier-guard';
import { UserConfiguredAllowPermissionPolicyService } from '#/agent/permissionPolicy/policies/user-configured-allow';
import { UserConfiguredAskPermissionPolicyService } from '#/agent/permissionPolicy/policies/user-configured-ask';
import { UserConfiguredDenyPermissionPolicyService } from '#/agent/permissionPolicy/policies/user-configured-deny';
import { WorktreeIsolationDenyPermissionPolicyService } from '#/agent/permissionPolicy/policies/worktree-isolation-deny';
import { YoloModeApprovePermissionPolicyService } from '#/agent/permissionPolicy/policies/yolo-mode-approve';
import {
  IAgentPermissionPolicyService,
  PermissionPolicyAllowlistContribution,
  type PermissionPolicyAllowlistView,
  type PermissionPolicyEvaluation,
} from './permissionPolicy';
import type { PermissionPolicy } from './types';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';

export class AgentPermissionPolicyService
  extends Service
  implements IAgentPermissionPolicyService
{
  declare readonly _serviceBrand: undefined;

  private readonly adjudicationPolicies: readonly PermissionPolicy[];
  private readonly allowlistPolicies: readonly PermissionPolicy[];
  private readonly fallbackPolicy: PermissionPolicy;
  private readonly dangerousBashPolicy: DangerousBashPermissionPolicyService;

  constructor(
    @IInstantiationService private readonly instantiation: IInstantiationService,
    @PermissionPolicyAllowlistContribution
    private readonly allowlistContributions: PermissionPolicyAllowlistView,
  ) {
    super();
    this.adjudicationPolicies = [
      this.instantiation.createInstance(UserConfiguredDenyPermissionPolicyService),
      this.instantiation.createInstance(WorktreeIsolationDenyPermissionPolicyService),
      this.instantiation.createInstance(UntrustedTierGuardPermissionPolicyService),
      this.instantiation.createInstance(YoloModeApprovePermissionPolicyService),
      this.instantiation.createInstance(SessionApprovalHistoryPermissionPolicyService),
      this.instantiation.createInstance(UserConfiguredAskPermissionPolicyService),
      this.instantiation.createInstance(SensitiveFileAccessAskPermissionPolicyService),
      this.instantiation.createInstance(ExternalLinkAccessAskPermissionPolicyService),
      this.instantiation.createInstance(GitControlPathAccessAskPermissionPolicyService),
      this.instantiation.createInstance(AutoModeApprovePermissionPolicyService),
    ];
    this.allowlistPolicies = [
      this.instantiation.createInstance(UserConfiguredAllowPermissionPolicyService),
      this.instantiation.createInstance(DefaultToolApprovePermissionPolicyService),
      this.instantiation.createInstance(GitCwdWriteApprovePermissionPolicyService),
    ];
    this.fallbackPolicy = this.instantiation.createInstance(FallbackAskPermissionPolicyService);
    this.dangerousBashPolicy = this.instantiation.createInstance(
      DangerousBashPermissionPolicyService,
    );
  }

  async evaluate(
    context: ResolvedToolExecutionHookContext,
  ): Promise<PermissionPolicyEvaluation | undefined> {
    if (context.permissionAuthority === 'owner') {
      return evaluatePolicies([...this.adjudicationPolicies.filter((policy) =>
        ['user-configured-deny', 'worktree-isolation-deny', 'yolo-mode-approve', 'session-approval-history'].includes(policy.name)),
      this.fallbackPolicy], context);
    }
    if (context.permissionAuthority === 'external-inherit') {
      return evaluatePolicies([...this.adjudicationPolicies, ...this.allowlistPolicies].filter((policy) =>
        ['user-configured-deny', 'worktree-isolation-deny', 'user-configured-ask', 'user-configured-allow'].includes(policy.name)), context);
    }
    const adjudication = await evaluatePolicies(this.adjudicationPolicies, context);
    if (adjudication !== undefined) {
      return adjudication.policyName === 'session-approval-history' || adjudication.policyName === 'yolo-mode-approve'
        ? adjudication : this.dangerousBashPolicy.upgradeApprove(adjudication, context);
    }

    const allowlist = await evaluatePolicies(this.allowlistPolicies, context);
    if (allowlist !== undefined) {
      return this.dangerousBashPolicy.upgradeApprove(allowlist, context);
    }

    for (const id of this.allowlistContributions.items) {
      const policy = this.instantiation.invokeFunction((accessor) => accessor.get(id));
      const result = await policy.evaluate(context);
      if (result !== undefined) {
        return this.dangerousBashPolicy.upgradeApprove(
          { policyName: policy.name, result },
          context,
        );
      }
    }

    const dangerous = this.dangerousBashPolicy.evaluate(context);
    if (dangerous !== undefined) return { policyName: this.dangerousBashPolicy.name, result: dangerous };
    return evaluatePolicies([this.fallbackPolicy], context);
  }
}

async function evaluatePolicies(
  policies: readonly PermissionPolicy[],
  context: ResolvedToolExecutionHookContext,
): Promise<PermissionPolicyEvaluation | undefined> {
  for (const policy of policies) {
    const result = await policy.evaluate(context);
    if (result !== undefined) return { policyName: policy.name, result };
  }
  return undefined;
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentPermissionPolicyService,
  AgentPermissionPolicyService,
  ScopeActivation.OnScopeCreated,
  'permissionPolicy',
);
