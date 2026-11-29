import { IWorkspaceService, type Scope } from '@kiki/agent-core-v2';
import { IPersonaStore } from '@kiki/agent-core-v2/app/persona/personaStore';

import { AdmissionError } from './admission';

/** Resolve a workspace ID or root path and enforce registered-workspace admission for peers. */
export async function resolvePeerHomeWorkspace(
  core: Scope,
  configured: string | undefined,
  isPeer: boolean,
): Promise<string | undefined> {
  if (configured === undefined) return undefined;
  const workspaces = core.accessor.get(IWorkspaceService);
  const resolved = (await workspaces.get(configured)) ?? (await workspaces.findRegisteredByRoot(configured));
  if (isPeer && resolved === undefined) {
    throw new AdmissionError(403, 'peer_workspace_not_registered');
  }
  return resolved?.root ?? configured;
}

/** Reject peer access to a persona whose configured `homeWorkspace` is not registered. */
export async function assertPeerPersonaHomeWorkspaceRegistered(
  core: Scope,
  personaId: string,
): Promise<void> {
  const persona = await core.accessor.get(IPersonaStore).get(personaId);
  if (persona === undefined) return;
  await resolvePeerHomeWorkspace(core, persona.definition.homeWorkspace, true);
}
