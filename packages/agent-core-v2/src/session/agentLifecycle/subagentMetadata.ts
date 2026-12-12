import { Error2, ErrorCodes } from '#/errors';
import type { RuntimeWorkspaceRoots } from '#/runtime/runtime';
import type { AgentMeta, DelegatorRef } from '#/session/sessionMetadata/sessionMetadata';

const AGENT_WORKSPACE_ROOTS_LABEL = 'agentWorkspaceRoots';
const REQUEST_IDENTITY_PARENT_TURN_LABEL = 'requestIdentityParentTurn';
const REQUEST_IDENTITY_ROOT_AGENT_LABEL = 'requestIdentityRootAgent';
const REQUEST_IDENTITY_ROOT_TURN_LABEL = 'requestIdentityRootTurn';
const REQUEST_IDENTITY_TURN_TRIGGER_LABEL = 'requestIdentityTurnTrigger';

/** `agentLifecycle` domain — persisted subagent relationship labels: the helpers that record and read
 *  the requester → subagent relationship without making the flat lifecycle registry interpret
 *  parentage itself. */
export function subagentLabels(parentAgentId: string): Readonly<Record<string, string>> {
  return { parentAgentId };
}

export function workspaceRootsLabels(roots: RuntimeWorkspaceRoots): Readonly<Record<string, string>> {
  return {
    [AGENT_WORKSPACE_ROOTS_LABEL]: JSON.stringify({
      workDir: roots.workDir,
      additionalDirs: [...new Set(roots.additionalDirs ?? [])],
    }),
  };
}

export function subagentWorkspaceRoots(
  meta: AgentMeta | undefined,
  agentId?: string,
): RuntimeWorkspaceRoots | undefined {
  const raw = meta?.labels?.[AGENT_WORKSPACE_ROOTS_LABEL];
  if (raw === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw invalidWorkspaceRoots(agentId, 'invalid JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidWorkspaceRoots(agentId, 'workspace roots must be an object');
  }
  const parsed = value as { workDir?: unknown; additionalDirs?: unknown };
  if (typeof parsed.workDir !== 'string' || parsed.workDir.trim().length === 0) {
    throw invalidWorkspaceRoots(agentId, 'workDir must be a non-empty string');
  }
  if (parsed.additionalDirs !== undefined && (!Array.isArray(parsed.additionalDirs) ||
    parsed.additionalDirs.some((dir) => typeof dir !== 'string' || dir.trim().length === 0))) {
    throw invalidWorkspaceRoots(agentId, 'additionalDirs must be an array of non-empty strings');
  }
  return {
    workDir: parsed.workDir,
    additionalDirs: parsed.additionalDirs as string[] | undefined,
  };
}

function invalidWorkspaceRoots(agentId: string | undefined, reason: string): Error2 {
  return new Error2(
    ErrorCodes.CONFIG_INVALID,
    `Persisted workspace roots${agentId === undefined ? '' : ` for agent "${agentId}"`} are invalid: ${reason}`,
    { details: { agentId, label: AGENT_WORKSPACE_ROOTS_LABEL, reason } },
  );
}

export function withSubagentProfile(
  labels: Readonly<Record<string, string>> | undefined,
  profileName: string | undefined,
): Readonly<Record<string, string>> | undefined {
  if (profileName === undefined || profileName.length === 0) return labels;
  return { ...labels, profileName };
}

export function requestIdentitySpawnLabels(
  parentAgentId: string,
  parentTurnId: number,
  parentMeta: AgentMeta | undefined,
  parentTurnTrigger?: string,
): Readonly<Record<string, string>> {
  const inheritedTurnTrigger =
    parentTurnTrigger ?? parentMeta?.labels?.[REQUEST_IDENTITY_TURN_TRIGGER_LABEL];
  return {
    [REQUEST_IDENTITY_PARENT_TURN_LABEL]: String(parentTurnId),
    [REQUEST_IDENTITY_ROOT_AGENT_LABEL]:
      parentMeta?.labels?.[REQUEST_IDENTITY_ROOT_AGENT_LABEL] ?? parentAgentId,
    [REQUEST_IDENTITY_ROOT_TURN_LABEL]:
      parentMeta?.labels?.[REQUEST_IDENTITY_ROOT_TURN_LABEL] ?? String(parentTurnId),
    ...(inheritedTurnTrigger === undefined
      ? {}
      : { [REQUEST_IDENTITY_TURN_TRIGGER_LABEL]: inheritedTurnTrigger }),
  };
}

export function requestIdentitySpawnContext(meta: AgentMeta | undefined): {
  readonly parentTurnKey?: string;
  readonly rootAgentId?: string;
  readonly rootTurnKey?: string;
  readonly inheritedTurnTrigger?: string;
} {
  const parentTurn = meta?.labels?.[REQUEST_IDENTITY_PARENT_TURN_LABEL];
  const rootAgentId = meta?.labels?.[REQUEST_IDENTITY_ROOT_AGENT_LABEL];
  const rootTurn = meta?.labels?.[REQUEST_IDENTITY_ROOT_TURN_LABEL];
  const inheritedTurnTrigger = meta?.labels?.[REQUEST_IDENTITY_TURN_TRIGGER_LABEL];
  return {
    parentTurnKey: parentTurn === undefined ? undefined : `turn:${parentTurn}`,
    rootAgentId,
    rootTurnKey: rootTurn === undefined ? undefined : `turn:${rootTurn}`,
    inheritedTurnTrigger,
  };
}

export function delegatorRef(meta: AgentMeta | undefined): DelegatorRef | undefined {
  if (meta?.delegator !== undefined) return meta.delegator;
  const agentId = firstNonEmpty(meta?.labels?.['parentAgentId'], meta?.parentAgentId ?? undefined);
  return agentId === undefined ? undefined : { kind: 'agent', agentId };
}

export function labelsFromAgentMeta(
  meta: AgentMeta,
): Readonly<Record<string, string>> | undefined {
  const labels: Record<string, string> = { ...meta.labels };
  const parentAgentId = subagentParentAgentId(meta);
  if (parentAgentId !== undefined) {
    labels['parentAgentId'] = parentAgentId;
  }
  return Object.keys(labels).length > 0 ? labels : undefined;
}

export function isSubagentMeta(meta: AgentMeta | undefined): boolean {
  if (meta === undefined) return false;
  if (subagentParentAgentId(meta) !== undefined) return true;
  return meta.type === 'sub';
}

export function subagentParentAgentId(meta: AgentMeta | undefined): string | undefined {
  const ref = delegatorRef(meta);
  return ref?.kind === 'agent' ? ref.agentId : undefined;
}

export function subagentProfileName(meta: AgentMeta | undefined): string | undefined {
  if (meta === undefined) return undefined;
  return firstNonEmpty(meta.labels?.['profileName'], meta.labels?.['collaborationAgentType']);
}

function firstNonEmpty(...values: readonly (string | undefined)[]): string | undefined {
  return values.find((value) => value !== undefined && value.length > 0);
}
