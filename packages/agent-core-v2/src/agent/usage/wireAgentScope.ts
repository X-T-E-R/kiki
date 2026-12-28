/** Parsed five-segment owner coordinates of a canonical agent wire scope (`sessions/<workspaceId>/<sessionId>/agents/<agentId>`). */
export interface WireAgentScopeOwner {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly agentId: string;
}

/** Parses a canonical five-segment agent wire scope (`sessions/<workspaceId>/<sessionId>/agents/<agentId>`). */
export function parseWireAgentScope(scope: string): WireAgentScopeOwner | undefined {
  if (!scope.startsWith('sessions/')) return undefined;
  const parts = scope.split('/');
  if (parts.length !== 5 || parts[0] !== 'sessions' || parts[3] !== 'agents') return undefined;
  const workspaceId = parts[1]!;
  const sessionId = parts[2]!;
  const agentId = parts[4]!;
  if (workspaceId.length === 0 || sessionId.length === 0 || agentId.length === 0) return undefined;
  return { workspaceId, sessionId, agentId };
}
