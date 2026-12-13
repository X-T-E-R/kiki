import { join } from 'node:path';
import {
  Error2, ErrorCodes, IAgentProfileService, IBootstrapService, IFileService, ISessionContext,
  ISessionMediaStore, ISessionMetadata, ISessionSubagentService, ITelemetryService, MAIN_AGENT_ID,
  sessionMediaOriginalsDir, type IAgentScopeHandle, type ISessionScopeHandle, type Scope,
} from '@kiki/agent-core-v2';
import type { PromptSubmission } from '@kiki/protocol';
import { ensureSessionAgent } from '../../lib/sessionAgent';
import { assertPromptFileRefs, resolvePromptMediaFiles, resolvePromptSessionMediaRefs, sessionPromptFiles } from '../../lib/promptMedia';
import { parseInlineMediaIdentity } from '../inlineMedia';
import { publishedInlineMediaReader } from '../publishedMedia';
import type { TranscriptService } from '../transcript/transcriptService';

export async function retainConversationTarget(core: Scope, session: ISessionScopeHandle, agentId = MAIN_AGENT_ID) {
  if (agentId !== MAIN_AGENT_ID) {
    const { agents } = await session.accessor.get(ISessionMetadata).read();
    if (!agents || !Object.hasOwn(agents, agentId)) throw new Error2(ErrorCodes.AGENT_NOT_FOUND, `Agent ${agentId} does not exist`);
    if (agents[agentId]?.labels?.['branch'] !== 'true') {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'This action requires main or a native branch.');
    }
  }
  const agent = await ensureSessionAgent(core, session, agentId);
  if (agentId === MAIN_AGENT_ID) return { agent, pin: undefined };
  if ((agent.accessor.get(IAgentProfileService).data().executorId ?? 'native') !== 'native') {
    throw new Error2(ErrorCodes.REQUEST_INVALID, 'This action requires a native branch.');
  }
  return { agent, pin: session.accessor.get(ISessionSubagentService).retain(agentId) };
}

export async function prepareReplacementMedia(
  core: Scope,
  session: ISessionScopeHandle,
  agent: IAgentScopeHandle,
  transcriptService: TranscriptService | undefined,
  content: PromptSubmission['content'],
  signal: AbortSignal,
  model?: string,
) {
  const sessionMedia = session.accessor.get(ISessionMediaStore);
  const files = sessionPromptFiles(core.accessor.get(IFileService), sessionMedia);
  await assertPromptFileRefs(content, files);
  const read = transcriptService === undefined ? undefined : publishedInlineMediaReader(core, transcriptService, session.id, signal);
  const resolved = await resolvePromptSessionMediaRefs(content, sessionMedia, async (fileId) => {
    if (parseInlineMediaIdentity(fileId)?.agentId !== agent.id) return undefined;
    return read?.(fileId);
  }, files);
  const { sessionDir } = session.accessor.get(ISessionContext);
  return resolvePromptMediaFiles(resolved, files, core.accessor.get(IBootstrapService).cacheDir, {
    telemetry: core.accessor.get(ITelemetryService).withContext({ sessionId: session.id, agentId: agent.id }),
    sessionMedia,
    providerType: agent.accessor.get(IAgentProfileService).getModelProviderType(model),
    resolveOriginalsDir: async () => sessionMediaOriginalsDir(sessionDir),
    resolveAttachmentsDir: async () => join(sessionDir, 'attachments'),
  });
}
