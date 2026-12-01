import { ref, type LiveRef } from '#/_base/di/instantiation';
import {
  analyzeDangerousBash,
  DANGEROUS_BASH_PARSE_OPTIONS,
} from '#/agent/permission/dangerousBash/analyzeDangerousBash';
import type {
  PermissionPolicy,
  PermissionPolicyResult,
} from '#/agent/permissionPolicy/types';
import { IAgentPermissionRulesService } from '#/agent/permissionRules/permissionRules';
import { IAgentProfileService } from '#/agent/profile/profile';
import { resolveAgentEffectiveTrustTier } from '#/agent/profile/trustTier';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { sessionSshHostsKey } from '#/agent/ssh/sshConnectionGateService';
import type { ResolvedToolExecutionHookContext } from '#/agent/toolExecutor/toolHooks';
import { resolveSshToolTarget } from '#/agent/tools/os/sshToolTarget';
import { IBashParserService } from '#/app/bashParser/bashParser';
import { IGitService } from '#/app/git/git';
import { IModelService } from '#/kosong/model/model';
import { IProviderService } from '#/kosong/provider/provider';
import { isUntrustedTrustTier, type ProviderTrustTier } from '#/kosong/provider/trustTier';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { ISessionStateService } from '#/session/state/sessionState';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import { isSensitiveFile } from '#/tool/path-access';
import { fileAccesses, gitControlFileAccesses } from './path-utils';
import { sessionApprovalKey } from './session-approval-history';

const SSH_TARGET_TOOLS = new Set(['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'ReadMediaFile']);

/**
 * Forces interactive confirmation for high-risk actions whenever the agent's
 * effective trust tier is `untrusted_ephemeral`, including under `yolo` mode,
 * while honoring existing per-session approval history.
 */
export class UntrustedTierGuardPermissionPolicyService implements PermissionPolicy {
  readonly name = 'untrusted-tier-guard';

  constructor(
    @IBashParserService private readonly bashParser: IBashParserService,
    @IAgentRuntimeService private readonly runtime: IAgentRuntimeService,
    @ISessionWorkspaceContext private readonly workspace: ISessionWorkspaceContext,
    @IGitService private readonly git: IGitService,
    @IAgentPermissionRulesService private readonly rulesService: IAgentPermissionRulesService,
    @ref(IAgentProfileService) private readonly profile: LiveRef<IAgentProfileService>,
    @ref(IAgentScopeContext) private readonly scope: LiveRef<IAgentScopeContext>,
    @ref(IModelService) private readonly models: LiveRef<IModelService>,
    @ref(IProviderService) private readonly providers: LiveRef<IProviderService>,
    @ref(IAgentLifecycleService) private readonly lifecycle: LiveRef<IAgentLifecycleService>,
    @ref(ISessionMetadata) private readonly metadata: LiveRef<ISessionMetadata>,
    @ref(ISessionStateService) private readonly sessionState: LiveRef<ISessionStateService>,
  ) {}

  async evaluate(
    context: ResolvedToolExecutionHookContext,
  ): Promise<PermissionPolicyResult | undefined> {
    let tier: ProviderTrustTier;
    try {
      tier = resolveAgentEffectiveTrustTier({
        modelAlias: this.profile.current?.data().modelAlias,
        scope: this.scope.current,
        models: this.models.current,
        providers: this.providers.current,
        lifecycle: this.lifecycle.current,
        metadata: this.metadata.current,
      });
    } catch {
      tier = 'untrusted_ephemeral';
    }
    if (!isUntrustedTrustTier(tier)) return undefined;

    const gitTargets = context.permissionAuthority === 'owner'
      ? []
      : await gitControlFileAccesses(context, this.runtime, this.workspace, this.git);

    const approvalKey = sessionApprovalKey(context, gitTargets);
    if (approvalKey !== undefined && this.rulesService.sessionApprovalRulePatterns.includes(approvalKey)) {
      return undefined;
    }

    const accesses = fileAccesses(context);
    if (accesses.some((access) => isSensitiveFile(access.path))) {
      return { kind: 'ask', reason: { untrusted_tier: 'sensitive_file' } };
    }

    if (context.toolCall.name === 'Bash') {
      const command = bashCommandText(context.args);
      if (command !== undefined) {
        const verdict = analyzeDangerousBash(command, (source) =>
          this.bashParser.parse(source, DANGEROUS_BASH_PARSE_OPTIONS),
        );
        if (verdict?.kind === 'dangerous') {
          return {
            kind: 'ask',
            reason: { untrusted_tier: 'dangerous_bash', dangerous_command: verdict.command },
          };
        }
      }
    }

    if (gitTargets.length > 0) {
      return { kind: 'ask', reason: { untrusted_tier: 'git_control_path' } };
    }

    if (accesses.some((access) => access.implicitExternal === true)) {
      return { kind: 'ask', reason: { untrusted_tier: 'external_link' } };
    }

    const unknownSshHost = this.unknownSshTarget(context);
    if (unknownSshHost !== undefined) {
      return { kind: 'ask', reason: { untrusted_tier: 'ssh_host', ssh_host: unknownSshHost } };
    }

    return undefined;
  }

  private unknownSshTarget(context: ResolvedToolExecutionHookContext): string | undefined {
    const shellRuntime = context.execution.shellContext?.runtimeId;
    let host: string | undefined;
    if (shellRuntime?.startsWith('ssh:')) {
      host = shellRuntime.slice(4);
    } else if (SSH_TARGET_TOOLS.has(context.toolCall.name) && typeof context.args === 'object' && context.args !== null) {
      const args = context.args as { readonly host?: unknown; readonly path?: unknown };
      try {
        const resolved = resolveSshToolTarget(
          typeof args.host === 'string' ? args.host : undefined,
          typeof args.path === 'string' ? args.path : undefined,
        );
        if (resolved.host !== undefined && resolved.host !== 'local') {
          host = resolved.host.startsWith('ssh:') ? resolved.host.slice(4) : resolved.host;
        }
      } catch {
      }
    }
    if (host === undefined || host.length === 0) return undefined;
    const state = this.sessionState.current;
    const joined = state !== undefined && state.has(sessionSshHostsKey)
      ? state.get(sessionSshHostsKey)
      : undefined;
    return joined?.[host] === undefined ? host : undefined;
  }
}

function bashCommandText(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const command = (args as { readonly command?: unknown }).command;
  return typeof command === 'string' ? command : undefined;
}
