import type { MessageContent } from '@kiki/protocol';
import type { SessionController } from '@kiki/session-core/session/sessionController';

import { ChoicePickerComponent, type ChoiceOption } from '#/tui/components/dialogs/choice-picker';
import { QUEUE_EDIT_RENEW_MS } from '#/tui/constant/rendering';
import type { TUIState } from '#/tui/tui-state';
import { sanitizeShellOutput } from '#/tui/utils/shell-output';
import type { PreparedDaemonPrompt } from './attachments';
import type { FocusedPendingProjection } from './pending-queue';

/** One editor lease, bound to its original queue even during a focus change. */
export class BranchQueueEdit {
  private readonly read = new AbortController();
  private renewal?: ReturnType<typeof setTimeout>;
  private holding?: Promise<boolean>;
  private held = false;
  private attachments?: readonly MessageContent[];
  private saving?: Promise<void>;

  constructor(
    readonly controller: SessionController,
    readonly agentId: string,
    readonly promptId: string,
    private readonly editor: TUIState['editor'],
    private readonly onError: (error: unknown) => void,
  ) {}

  get active(): boolean { return this.attachments !== undefined && !this.read.signal.aborted; }

  get hint(): string {
    const count = this.attachments?.length ?? 0;
    return `Enter save · Esc cancel${count === 0 ? '' : ` · keeping ${String(count)} attachment${count === 1 ? '' : 's'}`}`;
  }

  private async renew(): Promise<void> {
    this.holding = this.controller.holdQueued(this.promptId, true, this.agentId);
    if (!(await this.holding)) throw new Error('This server cannot hold queued messages for editing.');
    this.held = true;
    if (this.read.signal.aborted) return;
    this.renewal = setTimeout(() => {
      void this.renew().catch(this.onError);
    }, QUEUE_EDIT_RENEW_MS);
    this.renewal.unref();
  }

  async open(): Promise<boolean> {
    await this.renew();
    if (this.read.signal.aborted) return false;
    const content = await this.controller.readQueuedPromptContent(this.promptId, this.read.signal, this.agentId);
    if (this.read.signal.aborted || this.editor.getText() !== '' || this.editor.inputMode !== 'prompt') return false;
    if (content === undefined) throw new Error('That message has already started.');
    this.attachments = content.filter((part) => part.type !== 'text');
    this.editor.setText(content.filter((part) => part.type === 'text').map((part) => part.text).join('\n\n'));
    return true;
  }

  async replace(text: string, prepared?: PreparedDaemonPrompt): Promise<void> {
    if (!this.active) return;
    const parts = prepared?.content;
    const body = parts?.filter((part) => part.type === 'text').map((part) => part.text).join('') ?? text;
    const attachments = [...this.attachments!, ...(parts?.filter((part) => part.type !== 'text') ?? [])];
    if (!body.trim() && attachments.length === 0) throw new Error('Enter a message, or press Esc to cancel the edit.');
    this.saving = this.controller.replaceQueued(this.promptId, body, attachments, undefined, this.agentId);
    await this.saving;
  }

  async close(clearDraft: boolean): Promise<void> {
    if (this.active && clearDraft) this.editor.setText('');
    this.read.abort();
    clearTimeout(this.renewal);
    // The caller already observes request errors. Order release after any late
    // acquisition/renewal or outstanding replacement, never after the content read.
    await Promise.allSettled([this.holding, this.saving]);
    if (this.held) await this.controller.holdQueued(this.promptId, false, this.agentId);
  }
}

interface QueueMenuHost {
  readonly mount: (picker: ChoicePickerComponent) => void;
  readonly restore: () => void;
  readonly current: () => boolean;
  readonly edit: (promptId: string) => Promise<void>;
  readonly report: (message: string, error?: boolean) => void;
  readonly disposition: (result: Awaited<ReturnType<SessionController['steerQueued']>>) => void;
  readonly error: (error: unknown) => void;
}

/** The menu never treats a displayed row number or a switch operation as a prompt ID. */
export function showBranchQueueMenu(
  controller: SessionController,
  agentId: string,
  projection: FocusedPendingProjection,
  host: QueueMenuHost,
): void {
  const items = projection.queuedItems;
  const messages = items.filter((item) => item.editable);
  if (messages.length === 0) {
    host.report('No editable messages in this queue.');
    return;
  }
  const { queuedPromptIds: ids, queuedPromptMeta: meta } = controller.getAgentState(agentId);
  const choose = (title: string, options: readonly ChoiceOption[], action: (value: string) => Promise<void>) => {
    host.mount(new ChoicePickerComponent({
      title, options, onCancel: host.restore,
      onSelect: (value) => {
        host.restore();
        if (!host.current()) return;
        const current = controller.getAgentState(agentId);
        if (current.queuedPromptIds.length !== ids.length || ids.some((id, i) =>
          current.queuedPromptIds[i] !== id || current.queuedPromptMeta[id]?.queuePosition !== meta[id]?.queuePosition ||
          current.queuedPromptMeta[id]?.revision !== meta[id]?.revision)) {
          host.report('Queue changed. Reopen /queue.', true);
          return;
        }
        void action(value).catch(host.error);
      },
    }));
  };
  const options: ChoiceOption[] = messages.map((item, i) => ({
    value: String(i),
    label: `${String(item.canonicalIndex + 1)}. ${sanitizeShellOutput(item.preview).replaceAll(/\s+/gu, ' ')}`,
  }));
  options.push({ value: 'clear', label: 'Clear all queued messages…', tone: 'danger' });
  choose('Branch queue', options, async (value) => {
    if (value === 'clear') {
      choose(`Clear all ${String(ids.length)} queued messages?`, [
        { value: 'cancel', label: 'Keep messages' },
        { value: 'clear', label: 'Clear queue', tone: 'danger' },
      ], async (choice) => {
        if (choice !== 'clear') return;
        const { total, failed } = await controller.clearQueue(agentId);
        host.report(`Cleared ${String(total - failed)} of ${String(total)} queued messages.`, failed > 0);
      });
      return;
    }
    const item = messages[Number(value)]!;
    const id = item.promptId;
    const slot = item.canonicalIndex;
    const actions: ChoiceOption[] = [{ value: 'edit', label: 'Edit message' }, { value: 'steer', label: 'Send now' }];
    if (slot > 0) actions.push({ value: 'up', label: 'Move up' });
    if (slot < items.at(-1)!.canonicalIndex) actions.push({ value: 'down', label: 'Move down' });
    actions.push(
      { value: 'agent_idle', label: 'Run when idle' },
      { value: 'subagents_done', label: 'Wait for subagents' },
      { value: 'tasks_done', label: 'Wait for tasks' },
      { value: 'abort', label: 'Remove message', tone: 'danger' },
    );
    choose(`Queued message ${String(slot + 1)}`, actions, async (action) => {
      switch (action) {
        case 'edit': await host.edit(id); break;
        case 'steer': host.disposition(await controller.steerQueued(id, agentId)); break;
        case 'up': case 'down': await controller.moveQueued(id, slot + (action === 'up' ? -1 : 1), agentId); break;
        case 'agent_idle': case 'subagents_done': case 'tasks_done':
          await controller.setQueuedTiming(id, action, agentId);
          break;
        case 'abort':
          if (!await controller.abortPrompt(id, agentId)) host.report('That message has already started.');
          break;
      }
    });
  });
}
