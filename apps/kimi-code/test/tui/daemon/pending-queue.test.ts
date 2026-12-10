import { describe, expect, it } from 'vitest';

import { createViewState } from '@kiki/session-core/session/transcript/types';

import { QueueBannerComponent } from '#/tui/components/chrome/queue-banner';
import { buildFocusedPendingProjection } from '#/tui/daemon/pending-queue';

function stripAnsi(text: string): string {
  return text.replaceAll(/\u001B\[[0-9;]*m/g, '');
}

describe('buildFocusedPendingProjection & QueueBannerComponent', () => {
  it('projects waiting_subagents, waiting_tasks, queued, and needs_review phases and excludes quarantined items from bulk acceleration', () => {
    const view = {
      ...createViewState('session-1'),
      tasks: [
        {
          id: 'sub-1',
          session_id: 'session-1',
          kind: 'subagent' as const,
          description: 'Worker',
          status: 'running' as const,
          created_at: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'svc-1',
          session_id: 'session-1',
          kind: 'bash' as const,
          lifetime: 'service' as const,
          description: 'Dev server',
          status: 'running' as const,
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ],
      queuedPromptIds: ['p-wait-sub', 'p-wait-task', 'p-ready', 'p-ext', 'p-int'],
      queuedPromptMeta: {
        'p-wait-sub': { text: 'Wait for worker', queuePosition: 0, appendTiming: 'subagents_done' as const },
        'p-wait-task': { text: 'Wait for all tasks', queuePosition: 1, appendTiming: 'tasks_done' as const },
        'p-ready': { text: 'Ready now', queuePosition: 2, appendTiming: 'agent_idle' as const },
        'p-ext': {
          text: 'External uncertain',
          queuePosition: 3,
          appendTiming: 'agent_idle' as const,
          deliveryReason: 'external_retry' as const,
        },
        'p-int': {
          text: 'Interrupted cohort',
          queuePosition: 4,
          appendTiming: 'agent_idle' as const,
          deliveryReason: 'interrupted_turn' as const,
        },
      },
    };

    const projection = buildFocusedPendingProjection('main', view, []);
    expect(projection.bannerItems.map((item) => [item.id, item.phase])).toEqual([
      ['p-wait-sub', 'waiting_subagents'],
      ['p-wait-task', 'waiting_tasks'],
      ['p-ready', 'queued'],
      ['p-ext', 'needs_review'],
      ['p-int', 'needs_review'],
    ]);
    expect(projection.acceleratablePromptIds).toEqual(['p-wait-sub', 'p-wait-task', 'p-ready']);
    expect(projection.recallCandidateId).toBe('p-ready');

    const banner = new QueueBannerComponent();
    banner.setItems(projection.bannerItems);
    const rendered = banner.render(100).map(stripAnsi).join('\n');
    expect(rendered).toContain('After subagents');
    expect(rendered).toContain('After tasks');
    expect(rendered).toContain('Next turn');
  });

  it('treats tasks_done as ready when only resident service or question tasks are running', () => {
    const view = {
      ...createViewState('session-1'),
      tasks: [
        {
          id: 'svc-1',
          session_id: 'session-1',
          kind: 'bash' as const,
          lifetime: 'service' as const,
          description: 'Dev server',
          status: 'running' as const,
          created_at: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'q-1',
          session_id: 'session-1',
          kind: 'tool' as const,
          task_kind: 'question' as const,
          description: 'Ask user',
          status: 'running' as const,
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ],
      queuedPromptIds: ['p-tasks', 'p-ext'],
      queuedPromptMeta: {
        'p-tasks': { text: 'Run after finite tasks', queuePosition: 0, appendTiming: 'tasks_done' as const },
        'p-ext': {
          text: 'External uncertain',
          queuePosition: 1,
          appendTiming: 'agent_idle' as const,
          deliveryReason: 'external_retry' as const,
        },
      },
    };

    const projection = buildFocusedPendingProjection('main', view, []);
    expect(projection.bannerItems.map((item) => [item.id, item.phase])).toEqual([
      ['p-tasks', 'queued'],
      ['p-ext', 'needs_review'],
    ]);

    const banner = new QueueBannerComponent();
    banner.setItems(projection.bannerItems);
    const rendered = banner.render(100).map(stripAnsi).join('\n');
    expect(rendered).toContain('Needs review');
  });
});
