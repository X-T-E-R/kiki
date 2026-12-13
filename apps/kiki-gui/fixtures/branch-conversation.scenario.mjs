import lifecycle from './branch-merged.scenario.mjs';

const id = 'session_fixture_branch_merged';
const identity = { revision: 1, provenance: { source: 'engine' } };
const user = messageId => ({ ...identity, messageId, role: 'user' });
const reply = messageId => ({ ...identity, messageId, partId: `${messageId}-part` });
const snapshot = lifecycle.snapshots[id];
const transcript = snapshot.agent_transcripts['branch-open'];
const [draft] = transcript.items;
const [step] = draft.steps;
const branch = {
  ...transcript,
  items: [
    { kind: 'marker', markerId: 'release-base', marker: 'branch.base', payload: { seedMode: 'fresh', sourceAgentId: 'main' } },
    {
      ...draft, message: user('release-request'), prompt: 'Which changes should go in the release notes?',
      steps: [{ ...step, frames: [{ ...step.frames[0], part: reply('release-response'), text: 'Lead with the offline install fix. The lockfile now stays unchanged on a clean build. I’ll check the upgrade steps next.' }] }],
    },
  ],
  prompts: ['Verify the upgrade on Windows', 'Summarize the remaining test failures'].map((text, index) => ({
    promptId: `release-${index}`, userMessageId: `queued-release-${index}`, status: 'queued',
    content: [{ type: 'text', text }], createdAt: draft.endedAt, queuePosition: index,
    appendTiming: index ? 'tasks_done' : 'agent_idle', revision: 1,
  })),
  interactions: [{
    createdAt: draft.endedAt, interactionId: 'approve-release', interactionKind: 'approval', origin: 'branch-open',
    state: 'pending', toolCallId: 'check-release',
    request: { createdAt: draft.endedAt, turnId: 1, toolCallId: 'check-release', toolName: 'Bash', action: 'Run the upgrade checks', display: { kind: 'command', command: 'pnpm test:upgrade' } },
  }],
};
const merged = snapshot.agent_transcripts['branch-merged'];
const [audit] = merged.items;
const [auditStep] = audit.steps;
const resumed = {
  ...merged,
  items: [
    { ...audit, message: user('inherited') },
    { kind: 'marker', markerId: 'audit-base', marker: 'branch.base', payload: { seedMode: 'verbatim', sourceAgentId: 'main', inheritedMessages: 2 } },
    {
      ...audit, turnId: 't2', ordinal: 2, message: user('audit-request'), prompt: 'Which platforms did the offline check cover?',
      steps: [{ ...auditStep, stepId: 't2.1', turnId: 't2', frames: [{ ...auditStep.frames[0], frameId: 'audit-answer', part: reply('audit-response'), text: 'Linux and macOS passed. Windows is still pending.' }] }],
    },
  ],
};
export default {
  ...lifecycle,
  snapshots: {
    [id]: {
      ...snapshot,
      subagents: snapshot.subagents.map(item => item.agent_id === 'branch-merged' ? { ...item, branch_seed: 'verbatim' } : item),
      agent_transcripts: { ...snapshot.agent_transcripts, 'branch-open': branch, 'branch-merged': resumed },
    },
  },
};
