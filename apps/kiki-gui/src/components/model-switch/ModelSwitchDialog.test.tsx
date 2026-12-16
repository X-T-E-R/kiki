// @vitest-environment jsdom

/**
 * The three-way confirm: vertical radio rows with their consequence line, the
 * remember checkbox with its scope caption, and a same-model entry that only
 * offers the two context-renewing modes (a direct switch onto the bound model
 * changes nothing).
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../i18n';
import { ModelSwitchDialog } from './ModelSwitchDialog';
import { resolveSwitchEffort } from './switchEffort';

const containers: HTMLDivElement[] = [];
const roots: Root[] = [];

beforeAll(() => {
  vi.stubGlobal('navigator', { language: 'en-US' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(async () => {
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  for (const container of containers.splice(0)) container.remove();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

async function renderDialog(
  props: Partial<Parameters<typeof ModelSwitchDialog>[0]> = {},
): Promise<{ container: HTMLElement; root: Root; onConfirm: ReturnType<typeof vi.fn>; onCancel: ReturnType<typeof vi.fn> }> {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  await act(async () => {
    root.render(
      <I18nProvider>
        <ModelSwitchDialog
          open
          fromModel="example/old"
          toModel="example/new"
          initialMode="fresh"
          onConfirm={onConfirm}
          onCancel={onCancel}
          {...props}
        />
      </I18nProvider>,
    );
  });
  return { container, root, onConfirm, onCancel };
}

function modeRow(container: HTMLElement, mode: string): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>(`[data-model-switch-mode="${mode}"]`)!;
}

describe('ModelSwitchDialog', () => {
  it('offers the three modes with fresh first as default, their consequence lines, and names both models', async () => {
    const { container } = await renderDialog();
    expect(container.textContent).toContain('Switch to example/new');
    expect(container.textContent).toContain('Currently using example/old');
    expect(
      [...container.querySelectorAll<HTMLElement>('[data-model-switch-mode]')].map((el) => el.dataset['modelSwitchMode']),
    ).toEqual(['fresh', 'direct', 'compact']);
    expect(modeRow(container, 'fresh').getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).toContain('example/new picks up the current context as-is.');
    expect(container.textContent).toContain('example/old writes a conversation summary for example/new');
    expect(container.textContent).toContain('Keeps todos, memory and subagents');
  });

  it('adds the no-summary line only while the fresh row is selected', async () => {
    const { container } = await renderDialog();
    expect(container.querySelector('[data-model-switch-fresh-extra]')).not.toBeNull();
    expect(container.textContent).toContain('Reads the saved task state directly — no call to example/old.');
    await act(async () => { modeRow(container, 'direct').click(); });
    expect(container.querySelector('[data-model-switch-fresh-extra]')).toBeNull();
    await act(async () => { modeRow(container, 'fresh').click(); });
    expect(container.textContent).toContain('Reads the saved task state directly — no call to example/old.');
  });

  it('confirms the picked mode and reports the remember choice', async () => {
    const { container, onConfirm } = await renderDialog();
    await act(async () => { modeRow(container, 'compact').click(); });
    const remember = container.querySelector<HTMLInputElement>('[data-model-switch-remember]')!;
    await act(async () => { remember.click(); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-confirm-action="confirm"]')!.click();
    });
    expect(onConfirm).toHaveBeenCalledWith({ mode: 'compact', remember: true });
  });

  it('keeps the rule scope visible under the remember checkbox', async () => {
    const { container } = await renderDialog({ matchedRuleId: 'work-rule' });
    await act(async () => { container.querySelector<HTMLInputElement>('[data-model-switch-remember]')!.click(); });
    expect(container.textContent).toContain('Applies to rule “work-rule”');
  });

  it('cancels without confirming when Esc is pressed', async () => {
    const { container, onCancel, onConfirm } = await renderDialog();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    // The pick state is untouched: no server call, so the model select keeps
    // rendering the bound model.
    expect(container.ownerDocument.body.querySelector('[data-model-switch-mode]')).not.toBeNull();
  });

  it('drops the direct row for a same-model switch, keeps fresh first, and renames the panel', async () => {
    const { container, onConfirm } = await renderDialog({ fromModel: 'example/only', toModel: 'example/only', initialMode: 'direct' });
    expect(container.textContent).toContain('Continue with a new context');
    expect(container.querySelector('[data-model-switch-mode="direct"]')).toBeNull();
    expect(
      [...container.querySelectorAll<HTMLElement>('[data-model-switch-mode]')].map((el) => el.dataset['modelSwitchMode']),
    ).toEqual(['fresh', 'compact']);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-confirm-action="confirm"]')!.click();
    });
    expect(onConfirm).toHaveBeenCalledWith({ mode: 'fresh', remember: false });
  });

  it('reads as queued while the agent is busy, and as an edit when changing a pending switch', async () => {
    const busy = await renderDialog({ busy: true });
    expect(busy.container.textContent).toContain('Switch at next step');
    const editing = await renderDialog({ editing: true });
    expect(editing.container.textContent).toContain('Save changes');
  });

  it('offers the settings shortcut', async () => {
    const onOpenSettings = vi.fn();
    const { container } = await renderDialog({ onOpenSettings });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-switch-open-settings]')!.click();
    });
    expect(onOpenSettings).toHaveBeenCalled();
  });

  it('honors configured effort_mismatch policies, shows the adjustment notice, and submits the chosen target effort', async () => {
    expect(resolveSwitchEffort({ targetEfforts: ['low', 'medium', 'high'], carried: undefined, targetDefault: 'medium' }))
      .toEqual({ effort: undefined });
    expect(resolveSwitchEffort({ targetEfforts: [], carried: undefined }))
      .toEqual({ effort: undefined });
    expect(resolveSwitchEffort({ targetEfforts: ['low', 'medium', 'high'], carried: 'high', targetDefault: 'medium' }))
      .toEqual({ effort: 'high' });
    // Nearest (default) picks the closest supported level; tie breaks toward targetDefault.
    expect(resolveSwitchEffort({ targetEfforts: ['low', 'high'], carried: 'xhigh', targetDefault: 'low', effortMismatch: 'nearest' }))
      .toEqual({ effort: 'high', adjustedFrom: 'xhigh' });
    expect(resolveSwitchEffort({ targetEfforts: ['low', 'medium', 'high'], carried: 'xhigh', targetDefault: 'medium' }))
      .toEqual({ effort: 'high', adjustedFrom: 'xhigh' });
    expect(resolveSwitchEffort({ targetEfforts: ['low', 'xhigh'], carried: 'high', targetDefault: 'xhigh', effortMismatch: 'nearest' }))
      .toEqual({ effort: 'xhigh', adjustedFrom: 'high' });
    expect(resolveSwitchEffort({ targetEfforts: ['low', 'high', 'max'], carried: 'medium', targetDefault: 'high', effortMismatch: 'nearest' }))
      .toEqual({ effort: 'high', adjustedFrom: 'medium' });
    // Clamp down picks the highest supported level <= carried (or lowest if all are higher).
    expect(resolveSwitchEffort({ targetEfforts: ['low', 'high'], carried: 'xhigh', targetDefault: 'low', effortMismatch: 'clamp_down' }))
      .toEqual({ effort: 'high', adjustedFrom: 'xhigh' });
    expect(resolveSwitchEffort({ targetEfforts: ['low', 'high'], carried: 'medium', targetDefault: 'high', effortMismatch: 'clamp_down' }))
      .toEqual({ effort: 'low', adjustedFrom: 'medium' });
    expect(resolveSwitchEffort({ targetEfforts: ['medium', 'high'], carried: 'low', targetDefault: 'high', effortMismatch: 'clamp_down' }))
      .toEqual({ effort: 'medium', adjustedFrom: 'low' });
    // Target default lands on targetDefault when unsupported.
    expect(resolveSwitchEffort({ targetEfforts: ['low', 'high'], carried: 'xhigh', targetDefault: 'low', effortMismatch: 'target_default' }))
      .toEqual({ effort: 'low', adjustedFrom: 'xhigh' });
    expect(resolveSwitchEffort({ targetEfforts: ['low', 'medium', 'high'], carried: 'xhigh', targetDefault: 'medium', effortMismatch: 'target_default' }))
      .toEqual({ effort: 'medium', adjustedFrom: 'xhigh' });
    expect(resolveSwitchEffort({ targetEfforts: [], carried: 'high' }))
      .toEqual({ effort: undefined, adjustedFrom: 'high' });

    const resolved = resolveSwitchEffort({ targetEfforts: ['low', 'medium', 'high'], carried: 'xhigh', targetDefault: 'medium', effortMismatch: 'target_default' });
    const { container, onConfirm } = await renderDialog({
      efforts: ['low', 'medium', 'high'],
      initialEffort: resolved.effort,
      defaultEffort: 'medium',
      effortAdjustedFrom: resolved.adjustedFrom,
    });
    expect(container.querySelector('[data-model-switch-effort="medium"]')?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[data-model-switch-effort=""]')?.textContent).toContain('Default');
    const adjustedNote = container.querySelector('[data-model-switch-effort-adjusted]')?.textContent;
    expect(adjustedNote).toBe('Very high isn’t available; preselected Medium.');
    expect(adjustedNote).not.toContain('example/new');
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-switch-effort="low"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-confirm-action="confirm"]')!.click();
    });
    expect(onConfirm).toHaveBeenCalledWith({ mode: 'fresh', remember: false, effort: 'low' });

    const silentNone = await renderDialog({ efforts: [] });
    expect(silentNone.container.querySelector('[data-model-switch-effort-none]')).toBeNull();
    expect(silentNone.container.querySelector('[data-model-switch-effort-row]')).toBeNull();

    const droppedManual = await renderDialog({ efforts: [], effortAdjustedFrom: 'high' });
    const droppedNote = droppedManual.container.querySelector('[data-model-switch-effort-none]')?.textContent;
    expect(droppedNote).toBe('Thinking effort isn’t used here; High won’t apply.');
    expect(droppedNote).not.toContain('example/new');
  });
});
