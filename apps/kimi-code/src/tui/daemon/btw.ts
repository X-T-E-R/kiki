import type { SessionController } from '@kiki/session-core/session/sessionController';
import { normalizeTurnId } from '@kiki/session-core/session/transcript/project';

import type { DaemonClient } from './client';

interface SideQuestion {
  readonly parentId: string;
  branchId?: string;
  readonly stop: (reason: string) => void;
}

/** A side question owns a view independently of the transcript the user is reading. */
export class SideQuestions {
  private readonly pending = new Set<SideQuestion>();

  current(agentId: string): SideQuestion | undefined {
    return [...this.pending].findLast((item) => item.parentId === agentId || item.branchId === agentId);
  }

  close(reason: string): void {
    for (const item of this.pending) item.stop(reason);
  }

  async ask(
    client: DaemonClient,
    controller: SessionController,
    parentId: string,
    question: string,
    update: (label: string, answer?: string) => void,
  ): Promise<string | undefined> {
    const done = Promise.withResolvers<string | undefined>();
    let unsubscribe: (() => void) | undefined;
    let viewId: string | undefined;
    const release = () => {
      if (!this.pending.delete(item)) return;
      unsubscribe?.();
      if (viewId !== undefined) controller.releaseAgentView(viewId);
    };
    const item: SideQuestion = {
      parentId,
      stop: (reason) => {
        release();
        update(`\n${reason}`);
        done.resolve(undefined);
      },
    };
    this.pending.add(item);
    const launch = async () => {
      const branch = await client.createBranch(controller.sessionId, {
        parent_agent_id: parentId,
        seed: 'verbatim',
        tools_locked: true,
        title: `btw · ${question.slice(0, 48)}`,
      });
      if (!this.pending.has(item)) return;
      const branchId = branch.agent_id;
      item.branchId = branchId;
      viewId = `btw:${branchId}`;
      controller.retainAgentView(viewId, branchId, 'delta');
      let turnId: string | undefined;
      const render = () => {
        const view = controller.getAgentState(branchId);
        if (view.loadError !== undefined) {
          done.resolve(view.loadError);
          return;
        }
        if (turnId === undefined) return;
        const answer = view.blocks.findLast((block) => block.kind === 'assistant' && block.turnId === turnId);
        const tail = view.turnTerminals?.[turnId] ?? view.turnTail;
        if (answer?.kind === 'assistant') update(` (${branchId})`, answer.text);
        if (tail?.turnId !== turnId) return;
        if (tail.state === 'cancelled') done.resolve(`Side branch ${branchId} was cancelled.`);
        else if (tail.state === 'failed') done.resolve(tail.error ?? `Side branch ${branchId} failed.`);
        else if (answer === undefined) done.resolve(`Side branch ${branchId} ended without an answer.`);
        else done.resolve(undefined);
      };
      unsubscribe = controller.subscribeAgent(branchId, render);
      const result = await client.klient.session(controller.sessionId).agent(branchId)
        .prompt({ input: [{ type: 'text', text: question }] });
      if (!this.pending.has(item)) return;
      turnId = normalizeTurnId(result?.turn_id);
      if (turnId === undefined) done.resolve(`Side branch ${branchId} did not start.`);
      else render(); // The final frame can precede the launch receipt.
    };
    try {
      void launch().catch(done.reject);
      return await done.promise;
    } finally {
      release();
    }
  }
}
