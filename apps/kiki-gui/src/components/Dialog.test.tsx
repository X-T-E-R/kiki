// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { ConfirmDialog } from './ConfirmDialog';
import { Dialog } from './Dialog';
import { MiniContextMenu } from './MiniContextMenu';
import { SidePanel } from './SidePanel';
import { SearchableSelect } from './SearchableSelect';
import { useDirtyGuardState } from './dirtyGuard';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let mount: HTMLDivElement;
beforeEach(() => { mount = document.createElement('div'); document.body.append(mount); root = createRoot(mount); });
afterEach(async () => { await act(async () => root.unmount()); mount.remove(); });

// The confirmation keeps its own state (as the shipped-agent restore control
// does), so opening it does not re-render the sheet or re-register its keys.
function RestoreControl() {
  const [confirming, setConfirming] = useState(false);
  return <>
    <button onClick={() => setConfirming(true)}>Restore</button>
    <ConfirmDialog open={confirming} title="Restore?" confirmLabel="Restore original"
      onConfirm={() => setConfirming(false)} onCancel={() => setConfirming(false)} />
  </>;
}
function Sheet() {
  const [sheet, setSheet] = useState(true);
  return <I18nProvider>
    {sheet ? <Dialog ariaLabel="Sheet" overlayId="sheet-test" onClose={() => setSheet(false)}>
      <RestoreControl />
    </Dialog> : null}
  </I18nProvider>;
}
const escape = () => act(async () => {
  (document.activeElement ?? window).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
});

it('lets a confirmation inside a sheet take Escape before the sheet does', async () => {
  await act(async () => root.render(<Sheet />));
  await act(async () => { [...document.querySelectorAll('button')].find((b) => b.textContent === 'Restore')!.click(); });
  expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
  await escape();
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(document.querySelector('[aria-label="Sheet"]')).not.toBeNull();
  await escape();
  expect(document.querySelector('[aria-label="Sheet"]')).toBeNull();
});

const discard = vi.fn();
let dirtyGuard: ReturnType<typeof useDirtyGuardState>;
function GlobalDirtySheet({ nested = false }: { nested?: boolean }) {
  const [sheet, setSheet] = useState(true);
  dirtyGuard = useDirtyGuardState({ pathname: '/capabilities', search: '?tab=mcp', hash: '' }, vi.fn());
  const close = () => dirtyGuard.value.confirmDiscard!('editor', () => { discard(); setSheet(false); });
  const editor = <SidePanel title="Editor" overlayId="global-dirty-editor" onClose={close}>
    <input defaultValue="example draft" />
  </SidePanel>;
  return <I18nProvider>
    {sheet ? nested ? <Dialog stacked ariaLabel="Parent" overlayId="global-dirty-parent" onClose={close}>{editor}</Dialog> : editor : null}
    <ConfirmDialog stacked open={dirtyGuard.pending} title="Discard draft?" confirmLabel="Discard" cancelLabel="Keep editing"
      onCancel={dirtyGuard.cancel} onConfirm={() => { void dirtyGuard.confirm(); }} />
  </I18nProvider>;
}
async function openGlobalDirtySheet(nested = false) {
  discard.mockClear();
  await act(async () => root.render(<GlobalDirtySheet nested={nested} />));
  await act(async () => dirtyGuard.value.reportDirty('editor', true));
  const input = document.querySelector('input')!;
  input.focus();
  await escape();
  return input;
}

it('gives the global sibling confirmation Escape ownership and restores the editor draft and focus', async () => {
  const input = await openGlobalDirtySheet();
  expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
  await escape();
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('example draft');
  expect(dirtyGuard.value.dirty).toBe(true);
  expect(discard).not.toHaveBeenCalled();
});

it('portals the global confirmation above nested modal depth and traps Tab in its safe actions', async () => {
  // jsdom has no layout; model visible controls for the shared focus trap.
  const visible = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(document.body);
  try {
    const input = await openGlobalDirtySheet(true);
    const alert = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(alert.closest('[data-base-ui-portal]')?.parentElement).toBe(document.body);
    const layers = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].map((el) => Number(el.parentElement?.style.zIndex || 50));
    expect(Number(alert.parentElement?.style.zIndex)).toBeGreaterThan(Math.max(...layers));
    const [keep, leave] = [...alert.querySelectorAll('button')];
    expect(document.activeElement).toBe(keep);
    await act(async () => { keep!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(leave);
    await act(async () => { leave!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(keep);
    await act(async () => { keep!.click(); });
    expect(document.activeElement).toBe(input);
    expect(discard).not.toHaveBeenCalled();
    await escape();
    const confirm = document.querySelector<HTMLButtonElement>('[data-confirm-action="confirm"]')!;
    await act(async () => { confirm.click(); confirm.click(); });
    expect(discard).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.querySelector('[aria-label="Editor"]')).toBeNull();
  } finally { visible.mockRestore(); }
});

it('closes a clean editor directly without a confirmation', async () => {
  discard.mockClear();
  await act(async () => root.render(<GlobalDirtySheet />));
  await escape();
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(document.querySelector('[aria-label="Editor"]')).toBeNull();
  expect(discard).toHaveBeenCalledTimes(1);
});

/**
 * A picker inside a stacked dialog portals its panel to <body>, so it is no
 * longer a DOM descendant of the dialog panel. The trap must still treat it as
 * the dialog's own: otherwise the first keystroke in the filter is yanked back
 * out to the dialog's first control and the field is unusable.
 */
const SHORT_PICKER_OPTIONS = Array.from({ length: 8 }, (_, index) => ({
  value: index === 0 ? 'a' : index === 1 ? 'b' : `opt-${index}`,
  label: index === 0 ? 'Alpha' : index === 1 ? 'Beta' : `Option ${index}`,
}));

function DialogWithPortaledField() {
  const [sheet, setSheet] = useState(true);
  return <I18nProvider>
    {sheet ? <Dialog stacked ariaLabel="Picker sheet" overlayId="picker-sheet-test" onClose={() => setSheet(false)}>
      <SearchableSelect id="sheet-model" value="a" options={SHORT_PICKER_OPTIONS}
        ariaLabel="Pick a model" onChange={() => {}} />
    </Dialog> : null}
  </I18nProvider>;
}

it('leaves focus in a portaled picker panel instead of pulling it back into the dialog', async () => {
  await act(async () => root.render(<DialogWithPortaledField />));
  const trigger = document.querySelector<HTMLButtonElement>('#sheet-model')!;
  await act(async () => { trigger.click(); });
  const filter = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
  // The panel is in <body>, outside the dialog panel, and focus is on it.
  expect(document.querySelector('[role="dialog"]')!.contains(filter)).toBe(false);
  expect(document.activeElement).toBe(filter);
  // Moving focus within the portaled panel must not be undone by the trap.
  const rows = document.querySelectorAll<HTMLElement>('[data-select-panel] [role="option"]');
  await act(async () => { (rows[1] as HTMLElement).focus(); });
  expect(document.activeElement).toBe(rows[1]);
});

/**
 * The exemption is per owning dialog, not a bare marker: a portaled panel is
 * only exempt from the dialog it belongs to, and only while that dialog is
 * still on top. Without the id, a picker under a lower dialog — or one opened
 * on the page behind a dialog — would keep focus while an unrelated dialog
 * sits on top of it, and Tab there would be swallowed by the wrong trap.
 */
function Picker({ id }: { id: string }) {
  return <SearchableSelect id={id} value="a" ariaLabel={`pick ${id}`}
    options={SHORT_PICKER_OPTIONS} onChange={() => {}} />;
}

function TwoDialogs() {
  const [outer, setOuter] = useState(true);
  const [inner, setInner] = useState(false);
  return <I18nProvider>
    {outer ? <Dialog stacked ariaLabel="Outer" overlayId="outer-dialog" onClose={() => setOuter(false)}>
      <Picker id="outer-picker" />
      <button type="button" onClick={() => setInner(true)}>Open inner</button>
      <button type="button">Outer last</button>
    </Dialog> : null}
    {inner ? <Dialog stacked ariaLabel="Inner" overlayId="inner-dialog" onClose={() => setInner(false)}>
      <button type="button">Inner only</button>
    </Dialog> : null}
  </I18nProvider>;
}

const openPanelFilter = () => document.querySelector<HTMLInputElement>('[data-select-panel] input[role="combobox"]')!;
const clickByText = (text: string) =>
  act(async () => { [...document.querySelectorAll('button')].find((b) => b.textContent === text)!.click(); });

it('does not let a lower dialog picker hold focus once another dialog is on top', async () => {
  await act(async () => root.render(<TwoDialogs />));
  await act(async () => { document.querySelector<HTMLButtonElement>('#outer-picker')!.click(); });
  const outerFilter = openPanelFilter();
  // The panel names the dialog it belongs to, so the trap can tell.
  expect(outerFilter.closest('[data-modal-escape]')?.getAttribute('data-modal-escape')).toBe('outer-dialog');
  await clickByText('Open inner');
  const inner = document.querySelector<HTMLElement>('[aria-label="Inner"]')!;
  // Focus lands on the foreign panel: the top dialog takes it back.
  await act(async () => { outerFilter.focus(); });
  expect(document.activeElement).not.toBe(outerFilter);
  expect(inner.contains(document.activeElement)).toBe(true);
});

it('does not let a page picker hold focus through a dialog opened above it', async () => {
  function OverPage() {
    const [open, setOpen] = useState(true);
    return <I18nProvider>
      <Picker id="page-picker" />
      {open ? <Dialog stacked ariaLabel="On top" overlayId="on-top-dialog" onClose={() => setOpen(false)}>
        <button type="button">Top only</button>
      </Dialog> : null}
    </I18nProvider>;
  }
  await act(async () => root.render(<OverPage />));
  await act(async () => { document.querySelector<HTMLButtonElement>('#page-picker')!.click(); });
  const pageFilter = openPanelFilter();
  // No dialog owns it, so it claims no exemption at all.
  expect(pageFilter.closest('[data-modal-escape]')).toBeNull();
  const top = document.querySelector<HTMLElement>('[aria-label="On top"]')!;
  await act(async () => { pageFilter.focus(); });
  expect(document.activeElement).not.toBe(pageFilter);
  expect(top.contains(document.activeElement)).toBe(true);
});

it('gives the exemption back to the dialog that owns the picker when it is on top again', async () => {
  function Switcher() {
    const [inner, setInner] = useState(false);
    return <I18nProvider>
      <Dialog stacked ariaLabel="Outer" overlayId="switch-outer" onClose={() => {}}>
        <Picker id="switch-picker" />
        <button type="button" onClick={() => setInner((value) => !value)}>Toggle</button>
      </Dialog>
      {inner ? <Dialog stacked ariaLabel="Inner" overlayId="switch-inner" onClose={() => setInner(false)}>
        <button type="button">Inner only</button>
      </Dialog> : null}
    </I18nProvider>;
  }
  await act(async () => root.render(<Switcher />));
  await act(async () => { document.querySelector<HTMLButtonElement>('#switch-picker')!.click(); });
  const filter = openPanelFilter();
  // Owned and on top: the trap leaves it alone.
  await act(async () => { filter.focus(); });
  expect(document.activeElement).toBe(filter);
  // Another dialog opens: the same panel is no longer exempt.
  await clickByText('Toggle');
  await act(async () => { filter.focus(); });
  expect(document.activeElement).not.toBe(filter);
  // Close it: ownership returns to the dialog that owns the picker.
  await clickByText('Toggle');
  await act(async () => { filter.focus(); });
  expect(document.activeElement).toBe(filter);
});

/**
 * Phone back (coarse pointer): a dismissible dialog owns one history entry, a
 * stacked confirmation one more on top of it. Back peels them one at a time,
 * and a confirmation that closes its dialog in the same beat consumes both
 * entries — no dead back press is left behind.
 */
function stubCoarsePointer() {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(pointer: coarse)', media: query,
    addEventListener: () => {}, removeEventListener: () => {},
  }));
}
const historyPop = () => new Promise<void>((resolve) => { window.addEventListener('popstate', () => { resolve(); }, { once: true }); });
const layerMarker = () => (window.history.state as { usr?: { kikiLayer?: string } } | null)?.usr?.kikiLayer;

it('closes on the phone back, a stacked confirmation first', async () => {
  stubCoarsePointer();
  window.history.pushState({ usr: { kikiNav: { visitId: 'dialog-back' } }, key: 'dialog-back' }, '');
  const base = window.history.state as unknown;
  function Editor() {
    const [open, setOpen] = useState(true);
    const [confirming, setConfirming] = useState(false);
    return <I18nProvider>
      {open ? <Dialog stacked ariaLabel="Editor" overlayId="back-editor" onClose={() => setOpen(false)}>
        <button type="button" onClick={() => setConfirming(true)}>Delete</button>
        <ConfirmDialog open={confirming} title="Delete?" confirmLabel="Delete" overlayId="back-confirm"
          onConfirm={() => { setConfirming(false); setOpen(false); }} onCancel={() => setConfirming(false)} />
      </Dialog> : null}
    </I18nProvider>;
  }
  try {
    await act(async () => root.render(<Editor />));
    expect(layerMarker()).toBe('back-editor');
    await clickByText('Delete');
    expect(layerMarker()).toBe('back-confirm');
    await act(async () => { const pop = historyPop(); window.history.back(); await pop; });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.querySelector('[aria-label="Editor"]')).not.toBeNull();
    expect(layerMarker()).toBe('back-editor');
    await clickByText('Delete');
    await act(async () => {
      const pop = historyPop();
      document.querySelector<HTMLButtonElement>('[data-confirm-action="confirm"]')!.click();
      await pop;
    });
    expect(document.querySelector('[aria-label="Editor"]')).toBeNull();
    expect(window.history.state).toEqual(base);
  } finally { vi.unstubAllGlobals(); }
});

it('keeps a non-dismissible dialog out of the phone back stack', async () => {
  stubCoarsePointer();
  window.history.pushState({ usr: { kikiNav: { visitId: 'dialog-locked' } }, key: 'dialog-locked' }, '');
  try {
    await act(async () => root.render(<Dialog ariaLabel="Locked" overlayId="locked-dialog" dismissible={false} onClose={() => {}}>
      <button type="button">Stay</button>
    </Dialog>));
    expect(layerMarker()).toBeUndefined();
  } finally { vi.unstubAllGlobals(); }
});

it('keeps focus and the latest Escape callback through a Dialog rerender', async () => {
  const firstClose = vi.fn();
  const latestClose = vi.fn();
  await act(async () => root.render(<Dialog ariaLabel="Latest callback" overlayId="latest-dialog" onClose={firstClose}>
    <input aria-label="Dialog field" />
  </Dialog>));
  const input = document.querySelector<HTMLInputElement>('[aria-label="Dialog field"]')!;
  input.focus();

  await act(async () => root.render(<Dialog ariaLabel="Latest callback" overlayId="latest-dialog" onClose={latestClose}>
    <input aria-label="Dialog field" />
  </Dialog>));
  expect(document.activeElement).toBe(input);
  await escape();
  expect(firstClose).not.toHaveBeenCalled();
  expect(latestClose).toHaveBeenCalledOnce();
});

it('keeps focus and the latest Escape callback through a ConfirmDialog rerender', async () => {
  const firstCancel = vi.fn();
  const latestCancel = vi.fn();
  const props = { open: true, title: 'Latest confirmation', confirmLabel: 'Confirm' } as const;
  await act(async () => root.render(<I18nProvider>
    <ConfirmDialog {...props} onConfirm={() => {}} onCancel={firstCancel} />
  </I18nProvider>));
  const cancel = document.querySelector<HTMLButtonElement>('[role="alertdialog"] button')!;
  expect(document.activeElement).toBe(cancel);

  await act(async () => root.render(<I18nProvider>
    <ConfirmDialog {...props} onConfirm={() => {}} onCancel={latestCancel} />
  </I18nProvider>));
  expect(document.activeElement).toBe(cancel);
  await escape();
  expect(firstCancel).not.toHaveBeenCalled();
  expect(latestCancel).toHaveBeenCalledOnce();
});

it('leaves an Escape that ends an IME composition to the field', async () => {
  const onClose = vi.fn();
  await act(async () => root.render(<Dialog ariaLabel="Compose" overlayId="ime-dialog" onClose={onClose}>
    <input aria-label="Name" />
  </Dialog>));
  const input = document.querySelector<HTMLInputElement>('[aria-label="Name"]')!;
  input.focus();
  await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })); });
  expect(onClose).not.toHaveBeenCalled();
  await escape();
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('lets a portaled picker inside a SidePanel or plain Dialog peel on Escape before the modal and paint above z-50', async () => {
  function SidePanelWithPicker() {
    const [open, setOpen] = useState(true);
    return <I18nProvider>
      {open ? (
        <SidePanel title="New task" overlayId="side-panel-picker-test" onClose={() => setOpen(false)}>
          <input defaultValue="unsaved draft" aria-label="Draft title" />
          <SearchableSelect id="panel-priority" value="a" options={SHORT_PICKER_OPTIONS}
            ariaLabel="Priority" onChange={() => {}} />
        </SidePanel>
      ) : null}
    </I18nProvider>;
  }
  await act(async () => root.render(<SidePanelWithPicker />));
  const trigger = document.querySelector<HTMLButtonElement>('#panel-priority')!;
  await act(async () => { trigger.click(); });
  const selectPanel = document.querySelector<HTMLElement>('[data-select-panel]')!;
  expect(selectPanel.getAttribute('data-modal-escape')).toBe('side-panel-picker-test');
  expect(Number(selectPanel.style.zIndex)).toBeGreaterThan(50);
  // First Escape closes only the dropdown, keeping the SidePanel and its draft intact.
  await escape();
  expect(document.querySelector('[data-select-panel]')).toBeNull();
  expect(document.querySelector('[aria-label="New task"]')).not.toBeNull();
  expect(document.querySelector<HTMLInputElement>('[aria-label="Draft title"]')!.value).toBe('unsaved draft');
  // Second Escape closes the SidePanel itself.
  await escape();
  expect(document.querySelector('[aria-label="New task"]')).toBeNull();
});

it('exempts a MiniContextMenu opened inside a Dialog from the focus trap so menu items remain clickable', async () => {
  const onPick = vi.fn();
  function DialogWithContextMenu() {
    const [menuOpen, setMenuOpen] = useState(false);
    return <I18nProvider>
      <Dialog stacked ariaLabel="Context dialog" overlayId="context-dialog-test" onClose={() => {}}>
        <button type="button" data-open-menu onClick={() => setMenuOpen(true)}>More</button>
        {menuOpen ? (
          <MiniContextMenu
            x={120}
            y={120}
            ariaLabel="Row actions"
            overlayId="dialog-row-actions"
            dataAttribute="data-mini-context-menu"
            onClose={() => setMenuOpen(false)}
            entries={[
              { key: 'pin', label: 'Pin item', run: onPick },
            ]}
          />
        ) : null}
      </Dialog>
    </I18nProvider>;
  }

  await act(async () => root.render(<DialogWithContextMenu />));
  const trigger = document.querySelector<HTMLButtonElement>('[data-open-menu]')!;
  trigger.focus();
  await act(async () => { trigger.click(); });

  const menu = document.querySelector<HTMLElement>('[data-mini-context-menu]')!;
  expect(menu).not.toBeNull();
  expect(menu.getAttribute('data-modal-escape')).toBe('context-dialog-test');
  expect(Number(menu.style.zIndex)).toBeGreaterThan(50);

  const item = menu.querySelector<HTMLButtonElement>('[data-menu-item="pin"]')!;
  await act(async () => { item.focus(); });
  expect(document.activeElement).toBe(item);
  await act(async () => { item.click(); });
  expect(onPick).toHaveBeenCalledTimes(1);
});

it('dismisses on backdrop click rather than pointerdown so underlying elements never receive click-through', async () => {
  const onBehindClick = vi.fn();
  const onClose = vi.fn();
  function Stack() {
    const [open, setOpen] = useState(true);
    return (
      <I18nProvider>
        <button type="button" data-behind-btn onClick={onBehindClick}>Behind</button>
        {open ? (
          <Dialog
            ariaLabel="Backdrop guard"
            overlayId="backdrop-guard-test"
            onClose={() => {
              onClose();
              setOpen(false);
            }}
          >
            <button type="button" data-inside-btn>Inside</button>
          </Dialog>
        ) : null}
      </I18nProvider>
    );
  }

  await act(async () => root.render(<Stack />));
  const popup = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Backdrop guard"]')!;
  const viewport = popup.parentElement as HTMLElement;
  const inside = document.querySelector<HTMLButtonElement>('[data-inside-btn]')!;
  expect(viewport.className).toContain('[-webkit-app-region:no-drag]');

  // Dragging from inside the dialog onto the backdrop must not close it.
  await act(async () => {
    inside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    viewport.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  expect(onClose).not.toHaveBeenCalled();

  // Pointerdown on the backdrop alone must not unmount before mouseup/click.
  await act(async () => {
    viewport.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
  });
  expect(onClose).not.toHaveBeenCalled();
  expect(document.querySelector('[role="dialog"][aria-label="Backdrop guard"]')).not.toBeNull();

  // Full backdrop click dismisses cleanly without firing the underlying button.
  await act(async () => {
    viewport.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onBehindClick).not.toHaveBeenCalled();
});

it('does not dismiss the owning Dialog on backdrop click while an owned MiniContextMenu is open', async () => {
  const onClose = vi.fn();
  function DialogWithMenu() {
    const [menuOpen, setMenuOpen] = useState(false);
    return (
      <I18nProvider>
        <Dialog ariaLabel="Menu owner" overlayId="menu-owner-dialog" onClose={onClose}>
          <button type="button" data-open-menu onClick={() => setMenuOpen(true)}>Open menu</button>
          {menuOpen ? (
            <MiniContextMenu
              x={40}
              y={40}
              ariaLabel="Actions"
              overlayId="menu-owner-actions"
              dataAttribute="data-owned-menu"
              modalOwnerId="menu-owner-dialog"
              onClose={() => setMenuOpen(false)}
              entries={[{ key: 'copy', label: 'Copy', run: () => {} }]}
            />
          ) : null}
        </Dialog>
      </I18nProvider>
    );
  }

  await act(async () => root.render(<DialogWithMenu />));
  const popup = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Menu owner"]')!;
  const viewport = popup.parentElement as HTMLElement;
  await act(async () => { document.querySelector<HTMLButtonElement>('[data-open-menu]')!.click(); });
  expect(document.querySelector('[data-owned-menu]')).not.toBeNull();

  // First backdrop click closes the owned menu without dismissing the Dialog.
  await act(async () => {
    viewport.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    viewport.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  expect(document.querySelector('[data-owned-menu]')).toBeNull();
  expect(onClose).not.toHaveBeenCalled();

  // Subsequent backdrop click dismisses the Dialog.
  await act(async () => {
    viewport.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    viewport.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});

