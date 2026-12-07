import { describe, expectTypeOf, it } from 'vitest';

import type { ApprovalRequest, ApprovalResponse, Event, QuestionRequest } from '#/index';

type EventByType<T extends Event['type']> = Extract<Event, { readonly type: T }>;

describe('Event public types', () => {
  it('narrows assistant deltas by type', () => {
    expectTypeOf<EventByType<'assistant.delta'>['delta']>().toEqualTypeOf<string>();
  });

  it('narrows hook results by type', () => {
    expectTypeOf<EventByType<'hook.result'>['hookEvent']>().toEqualTypeOf<string>();
    expectTypeOf<EventByType<'hook.result'>['content']>().toEqualTypeOf<string>();
    expectTypeOf<EventByType<'hook.result'>['blocked']>().toEqualTypeOf<boolean | undefined>();
  });

  it('narrows tool calls by type', () => {
    expectTypeOf<EventByType<'tool.call.started'>['toolCallId']>().toEqualTypeOf<string>();
    expectTypeOf<EventByType<'tool.call.started'>['name']>().toEqualTypeOf<string>();
    expectTypeOf<EventByType<'tool.call.started'>['args']>().toEqualTypeOf<unknown>();
  });

  it('exposes LLM stream timing on step completion events', () => {
    expectTypeOf<EventByType<'turn.step.completed'>['llmFirstTokenLatencyMs']>().toEqualTypeOf<
      number | undefined
    >();
    expectTypeOf<EventByType<'turn.step.completed'>['llmStreamDurationMs']>().toEqualTypeOf<
      number | undefined
    >();
    expectTypeOf<EventByType<'turn.step.completed'>['llmRequestBuildMs']>().toEqualTypeOf<
      number | undefined
    >();
    expectTypeOf<EventByType<'turn.step.completed'>['llmServerFirstTokenMs']>().toEqualTypeOf<
      number | undefined
    >();
    expectTypeOf<EventByType<'turn.step.completed'>['llmServerDecodeMs']>().toEqualTypeOf<
      number | undefined
    >();
    expectTypeOf<EventByType<'turn.step.completed'>['llmClientConsumeMs']>().toEqualTypeOf<
      number | undefined
    >();
  });

  it('narrows a committed prompt outcome by type', () => {
    expectTypeOf<EventByType<'prompt.outcome_committed'>['terminal']['promptId']>().toEqualTypeOf<string>();
    expectTypeOf<EventByType<'prompt.outcome_committed'>['terminal']['state']>().toEqualTypeOf<
      'completed' | 'failed' | 'cancelled' | 'blocked'
    >();
  });

  it('narrows subagent lifecycle events by type', () => {
    expectTypeOf<EventByType<'subagent.spawned'>['subagentId']>().toEqualTypeOf<string>();
    expectTypeOf<EventByType<'subagent.spawned'>['runInBackground']>().toEqualTypeOf<boolean>();
    expectTypeOf<EventByType<'subagent.suspended'>['reason']>().toEqualTypeOf<string>();
  });

  it('narrows cron fired events by type', () => {
    expectTypeOf<EventByType<'cron.fired'>['prompt']>().toEqualTypeOf<string>();
    expectTypeOf<EventByType<'cron.fired'>['origin']['kind']>().toEqualTypeOf<'cron_job'>();
  });

  it('exposes approval and question reverse-RPC requests', () => {
    expectTypeOf<ApprovalRequest['turnId']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<ApprovalRequest['toolName']>().toEqualTypeOf<string>();
    expectTypeOf<QuestionRequest['questions'][number]['question']>().toEqualTypeOf<string>();
  });

  it('exposes optional approval response metadata', () => {
    expectTypeOf<ApprovalResponse['scope']>().toEqualTypeOf<'session' | undefined>();
    expectTypeOf<ApprovalResponse['selectedOptionId']>().toEqualTypeOf<string | undefined>();
  });

  it('covers every event in exhaustive switches', () => {
    function handle(event: Event): void {
      switch (event.type) {
        case 'agent.status.updated':
        case 'agent_message.delivered':
        case 'session.meta.updated':
        case 'session.worktree.changed':
        case 'event.session.created':
        case 'event.session.status_changed':
        case 'event.session.work_changed':
        case 'event.workspace.created':
        case 'event.workspace.updated':
        case 'event.workspace.deleted':
        case 'event.config.changed':
        case 'event.model_catalog.changed':
        case 'event.remote_connections.changed':
        case 'event.plugin.changed':
        case 'event.capability.changed':
        case 'goal.updated':
        case 'skill.activated':
        case 'plugin_command.activated':
        case 'error':
        case 'warning':
        case 'turn.started':
        case 'turn.ended':
        case 'turn.step.started':
        case 'turn.step.completed':
        case 'turn.step.retrying':
        case 'turn.step.interrupted':
        case 'assistant.delta':
        case 'hook.result':
        case 'thinking.delta':
        case 'tool.call.delta':
        case 'tool.call.started':
        case 'tool.progress':
        case 'shell.output':
        case 'shell.started':
        case 'shell.completed':
        case 'tool.result':
        case 'tool.list.updated':
        case 'mcp.server.status':
        case 'subagent.spawned':
        case 'subagent.started':
        case 'subagent.suspended':
        case 'subagent.completed':
        case 'subagent.failed':
        case 'compaction.started':
        case 'compaction.blocked':
        case 'compaction.cancelled':
        case 'compaction.completed':
        case 'task.started':
        case 'task.terminated':
        case 'background.task.started':
        case 'background.task.terminated':
        case 'cron.fired':
        case 'prompt.submitted':
        case 'prompt.started':
        case 'prompt.completed':
        case 'prompt.aborted':
        case 'prompt.steered':
        case 'prompt.queued':
        case 'prompt.enqueued':
        case 'prompt.replaced':
        case 'prompt.timing_changed':
        case 'prompt.launch_committed':
        case 'prompt.moved':
        case 'prompt.delivery_reason_changed':
        case 'prompt.queue_hold_changed':
          return;
        case 'prompt.outcome_committed': {
          const promptId: string = event.terminal.promptId;
          void promptId;
          return;
        }
        case 'agent.created':
        case 'agent.branch_sealed':
        case 'agent.tool_lock_changed':
        case 'agent.disposed':
        case 'event.config.warning':
        case 'event.persona.changed':
        case 'event.portable_spaces.changed':
        case 'event.session.history_rewritten':
          return;
        default:
          assertNever(event);
      }
    }

    expectTypeOf(handle).toEqualTypeOf<(event: Event) => void>();
  });
});

function assertNever(value: never): never {
  throw new Error(String(value));
}
