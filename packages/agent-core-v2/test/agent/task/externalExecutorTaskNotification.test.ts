import { describe, expect, it, vi } from 'vitest';

import type { ContextMessage } from '#/agent/contextMemory/types';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentTaskService, type AgentTask } from '#/agent/task/task';
import { createTestAgent } from '../../harness';

function fakeProcessTask(): AgentTask {
  return {
    idPrefix: 'test',
    kind: 'process',
    description: 'fake process task',
    start: () => {},
    toInfo: (base) => ({ ...base, kind: 'process', command: 'echo', pid: 0, exitCode: null }),
  };
}

describe('AgentTaskService external executor routing', () => {
  it('routes background task completion notifications through IAgentPromptService on external executors instead of IAgentLoopService', async () => {
    const ctx = createTestAgent();
    try {
      ctx.configure();
      const enqueued: Array<{ readonly message: ContextMessage; readonly appendTiming?: string; readonly parentReceiptManaged?: boolean }> = [];
      vi.spyOn(ctx.get(IAgentPromptService), 'enqueue').mockImplementation(async (input) => {
        enqueued.push({
          message: input.message,
          appendTiming: input.appendTiming,
          parentReceiptManaged: input.parentReceiptManaged,
        });
        return {
          id: 'ext-task-notify-1',
          state: 'running' as const,
          launched: Promise.resolve(undefined),
          completion: Promise.resolve({ state: 'completed' as const }),
          abort: () => false,
        } as unknown as Awaited<ReturnType<IAgentPromptService['enqueue']>>;
      });
      const profile = ctx.get(IAgentProfileService);
      profile.applyBindingSnapshot({ ...profile.data(), executorId: 'codex-app-server' });
      const loopEnqueueSpy = vi.spyOn(ctx.get(IAgentLoopService), 'enqueue');
      const tasks = ctx.get(IAgentTaskService);

      let finishTask!: () => void;
      const done = new Promise<void>((resolve) => {
        finishTask = resolve;
      });
      tasks.registerTask({
        ...fakeProcessTask(),
        start: async (sink) => {
          await done;
          sink.appendOutput('external task done');
          await sink.settle({ status: 'completed' });
        },
      });
      finishTask();

      await vi.waitFor(() => expect(enqueued).toHaveLength(1));
      expect(loopEnqueueSpy).not.toHaveBeenCalled();
      expect(enqueued[0]).toMatchObject({
        appendTiming: 'agent_idle',
        parentReceiptManaged: false,
      });
      expect(JSON.stringify(enqueued[0]!.message.content)).toContain('fake process task completed');
    } finally {
      await ctx.dispose();
    }
  });
});
