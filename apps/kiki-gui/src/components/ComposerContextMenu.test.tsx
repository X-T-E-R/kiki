// @vitest-environment jsdom

import { useRef, useState, type MouseEvent } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../i18n';
import type { ComposerInputHandle } from '../lib/composerInput';
import { ComposerCodeMirror } from './ComposerCodeMirror';
import { useComposerContextMenu } from './ComposerContextMenu';
import { EditableInputContextMenu } from './EditableInputContextMenu';

const containers: HTMLDivElement[] = [];
const roots: ReturnType<typeof createRoot>[] = [];
const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean;
};

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  // Portaled menus live under <body>: only unmounting the root removes them;
  // container.remove() would leave a stale panel for the next test to find.
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  for (const container of containers.splice(0)) container.remove();
  vi.restoreAllMocks();
});

afterAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
});

/** Clipboard mock: writeText records the written string; readText returns the staged text. */
function mockClipboard(nextRead = '') {
  const written: string[] = [];
  const clipboard = {
    writeText: vi.fn((text: string) => {
      written.push(text);
      return Promise.resolve();
    }),
    readText: vi.fn(() => Promise.resolve(nextRead)),
  };
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    get: () => clipboard,
  });
  return { clipboard, written };
}

function Harness({ onPaste, onPasteFiles }: { onPaste?: (text: string) => void; onPasteFiles?: (files: File[]) => void }) {
  const [value, setValue] = useState('hello world');
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const { onContextMenu, menu } = useComposerContextMenu({
    textareaRef: ref,
    onChange: setValue,
    onPastePlainText: onPaste,
    onPasteFiles,
  });
  return (
    <>
      <textarea
        ref={ref}
        value={value}
        onChange={(event) => { setValue(event.target.value); }}
        onContextMenu={onContextMenu}
        data-testarea
      />
      {menu}
    </>
  );
}

async function mount(onPaste?: (text: string) => void, onPasteFiles?: (files: File[]) => void) {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <I18nProvider>
        <Harness onPaste={onPaste} onPasteFiles={onPasteFiles} />
      </I18nProvider>,
    );
  });
  return { container, root };
}

async function openMenu(container: HTMLDivElement, selectStart: number, selectEnd: number) {
  const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
  // Wait one tick so the clipboard-supported effect settles.
  await act(async () => { await Promise.resolve(); });
  textarea.focus();
  textarea.setSelectionRange(selectStart, selectEnd);
  await act(async () => {
    textarea.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }),
    );
  });
}

describe('useComposerContextMenu', () => {
  it('renders the four actions and disables cut/copy with no selection', async () => {
    mockClipboard('');
    const { container } = await mount();
    await openMenu(container, 3, 3);

    // The shared MiniContextMenu portals to <body>.
    const menu = document.querySelector('[data-composer-context-menu]');
    expect(menu).not.toBeNull();
    const labels = Array.from(menu!.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent);
    expect(labels).toEqual(['Cut', 'Copy', 'Paste', 'Select all']);

    const cut = menu!.querySelector('[data-menu-action="cut"]') as HTMLButtonElement;
    const copy = menu!.querySelector('[data-menu-action="copy"]') as HTMLButtonElement;
    expect(cut.disabled).toBe(true);
    expect(copy.disabled).toBe(true);
    // Paste is enabled even with a caret; select-all enabled when there is content.
    expect((menu!.querySelector('[data-menu-action="paste"]') as HTMLButtonElement).disabled).toBe(false);
    expect((menu!.querySelector('[data-menu-action="select-all"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it('copies the selected slice and closes the menu', async () => {
    const { clipboard, written } = mockClipboard('');
    const { container } = await mount();
    await openMenu(container, 6, 11); // "world"

    const copy = document.querySelector('[data-menu-action="copy"]') as HTMLButtonElement;
    expect(copy.disabled).toBe(false);
    await act(async () => { copy.click(); await Promise.resolve(); });

    expect(written).toEqual(['world']);
    expect(document.querySelector('[data-composer-context-menu]')).toBeNull();
    expect(clipboard.writeText).toHaveBeenCalledWith('world');
  });

  it('does not fall through to the native menu when the clipboard API is present', async () => {
    mockClipboard('pasted');
    const { container } = await mount();
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => { await Promise.resolve(); });
    textarea.focus();
    textarea.setSelectionRange(0, 5);
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
    await act(async () => { textarea.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
  });
});

describe('useComposerContextMenu clipping behaviours', () => {
  it('cut removes the selection and stages the text on the clipboard', async () => {
    const { written } = mockClipboard('');
    const { container } = await mount();
    await openMenu(container, 0, 5); // "hello"

    const cut = document.querySelector('[data-menu-action="cut"]') as HTMLButtonElement;
    await act(async () => { cut.click(); await Promise.resolve(); });

    expect(written).toEqual(['hello']);
    expect(container.querySelector('textarea')!.value).toBe(' world');
  });

  it('paste inserts plain text into the pinned range', async () => {
    mockClipboard('PASTED');
    const { container } = await mount();
    await openMenu(container, 6, 11); // select "world"

    const paste = document.querySelector('[data-menu-action="paste"]') as HTMLButtonElement;
    await act(async () => { paste.click(); await Promise.resolve(); await Promise.resolve(); });

    expect(container.querySelector('textarea')!.value).toBe('hello PASTED');
  });

  it('paste hands clipboard images to the attachment path and inserts the text', async () => {
    const { clipboard } = mockClipboard('');
    const png = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
    const items = [
      { types: ['image/png'], getType: vi.fn(() => Promise.resolve(png)) },
      // jsdom's Blob lacks text(); the engine's clipboard blobs have it.
      { types: ['text/plain'], getType: vi.fn(() => Promise.resolve({ text: () => Promise.resolve('caption') })) },
    ];
    Object.assign(clipboard, { read: vi.fn(() => Promise.resolve(items)) });
    const onPasteFiles = vi.fn();
    const { container } = await mount(undefined, onPasteFiles);
    await openMenu(container, 11, 11);

    const paste = document.querySelector('[data-menu-action="paste"]') as HTMLButtonElement;
    await act(async () => { paste.click(); for (let i = 0; i < 6; i += 1) await Promise.resolve(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(onPasteFiles).toHaveBeenCalledTimes(1);
    const [files] = onPasteFiles.mock.calls[0] as [File[]];
    expect(files.map((file) => [file.name, file.type])).toEqual([['image.png', 'image/png']]);
    expect(container.querySelector('textarea')!.value).toBe('hello worldcaption');
    expect(clipboard.readText).not.toHaveBeenCalled();
  });

  it('preserves text and supported media on the same clipboard item', async () => {
    const { clipboard } = mockClipboard('');
    const png = new Blob(['png'], { type: 'image/png' });
    const getType = vi.fn((type: string) => Promise.resolve(type === 'text/plain' ? { text: async (): Promise<string> => 'caption' } : png));
    Object.assign(clipboard, { read: async () => [{ types: ['image/png', 'text/plain'], getType }] });
    const onPasteFiles = vi.fn();
    const { container } = await mount(undefined, onPasteFiles);
    await openMenu(container, 6, 11);
    await act(async () => { (document.querySelector('[data-menu-action="paste"]') as HTMLButtonElement).click(); });
    expect(onPasteFiles.mock.calls[0]?.[0][0].type).toBe('image/png');
    expect(container.querySelector('textarea')!.value).toBe('hello caption');
  });

  it('signals unsupported file data without reading its body', async () => {
    const { clipboard } = mockClipboard('');
    const getType = vi.fn();
    Object.assign(clipboard, { read: async () => [{ types: ['application/pdf'], getType }] });
    const onPasteFiles = vi.fn();
    const { container } = await mount(undefined, onPasteFiles);
    await openMenu(container, 6, 11);
    await act(async () => { (document.querySelector('[data-menu-action="paste"]') as HTMLButtonElement).click(); });
    expect(getType).not.toHaveBeenCalled();
    expect(onPasteFiles.mock.calls[0]?.[0][0]).toMatchObject({ type: 'application/pdf', size: 0 });
    expect(container.querySelector('textarea')!.value).toBe('hello world');
  });

  it('falls back to readText when the rich read is refused', async () => {
    const { clipboard } = mockClipboard('plain');
    Object.assign(clipboard, { read: vi.fn(() => Promise.reject(new Error('denied'))) });
    const onPasteFiles = vi.fn();
    const { container } = await mount(undefined, onPasteFiles);
    await openMenu(container, 0, 5);

    const paste = document.querySelector('[data-menu-action="paste"]') as HTMLButtonElement;
    await act(async () => { paste.click(); for (let i = 0; i < 6; i += 1) await Promise.resolve(); });

    expect(onPasteFiles).not.toHaveBeenCalled();
    expect(container.querySelector('textarea')!.value).toBe('plain world');
  });

  it('select-all selects the whole value', async () => {
    mockClipboard('');
    const { container } = await mount();
    await openMenu(container, 0, 0);

    const selectAll = document.querySelector('[data-menu-action="select-all"]') as HTMLButtonElement;
    await act(async () => { selectAll.click(); });

    const textarea = container.querySelector('textarea')!;
    expect(textarea.selectionStart).toBe(0);
    expect(textarea.selectionEnd).toBe(textarea.value.length);
  });

  it('pastes plain text cleanly without a bogus clipboard-file sentinel when rich text also carries non-text MIME types', async () => {
    const { clipboard } = mockClipboard('');
    const getType = vi.fn((type: string) =>
      Promise.resolve({ text: async (): Promise<string> => (type === 'text/plain' ? 'from-feishu' : '<p>from-feishu</p>') }),
    );
    Object.assign(clipboard, {
      read: vi.fn(async () => [{ types: ['text/plain', 'text/html', 'application/rtf', 'web custom/format'], getType }]),
    });
    const onPasteFiles = vi.fn();
    const { container } = await mount(undefined, onPasteFiles);
    await openMenu(container, 6, 11);

    await act(async () => {
      (document.querySelector('[data-menu-action="paste"]') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    expect(onPasteFiles).not.toHaveBeenCalled();
    expect(container.querySelector('textarea')!.value).toBe('hello from-feishu');
  });

  it('falls back to readText when clipboard.read() returns empty items', async () => {
    const { clipboard } = mockClipboard('fallback-text');
    Object.assign(clipboard, { read: vi.fn(async () => []) });
    const onPasteFiles = vi.fn();
    const { container } = await mount(undefined, onPasteFiles);
    await openMenu(container, 6, 11);

    await act(async () => {
      (document.querySelector('[data-menu-action="paste"]') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    expect(clipboard.readText).toHaveBeenCalled();
    expect(container.querySelector('textarea')!.value).toBe('hello fallback-text');
  });

  it('stays open when an unrelated sibling transcript container scrolls during streaming', async () => {
    mockClipboard('pasted');
    const { container } = await mount();
    const siblingScroller = document.createElement('div');
    document.body.append(siblingScroller);
    try {
      await openMenu(container, 0, 5);
      expect(document.querySelector('[data-composer-context-menu]')).not.toBeNull();
      await act(async () => {
        siblingScroller.dispatchEvent(new Event('scroll', { bubbles: false }));
      });
      expect(document.querySelector('[data-composer-context-menu]')).not.toBeNull();
    } finally {
      siblingScroller.remove();
    }
  });

  it('supports Cut, Copy, Paste, and Select All on real CodeMirror ComposerInputHandle even inside a dialog', async () => {
    const { written } = mockClipboard('CODE_MIRROR');
    let latestValue = 'alpha beta';
    function CodeMirrorHarness() {
      const [value, setValue] = useState('alpha beta');
      latestValue = value;
      const inputRef = useRef<ComposerInputHandle | null>(null);
      const { onContextMenu, menu } = useComposerContextMenu({
        textareaRef: inputRef,
        onChange: setValue,
      });
      return (
        <div role="dialog" aria-label="Modal composer">
          <div data-composer-editor onContextMenu={onContextMenu}>
            <ComposerCodeMirror
              inputRef={inputRef}
              value={value}
              references={[]}
              disabled={false}
              label="Prompt"
              placeholder=""
              agentId="main"
              onChange={(next) => { setValue(next); }}
              onSelection={() => {}}
              onKeyDown={() => {}}
              onFocus={() => {}}
              onBlur={() => {}}
              onCompositionStart={() => {}}
              onCompositionEnd={() => {}}
              onPaste={() => {}}
            />
          </div>
          {menu}
        </div>
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <CodeMirrorHarness />
        </I18nProvider>,
      );
    });

    const content = container.querySelector<HTMLElement>('[data-composer-input]')!;
    const line = content.querySelector<HTMLElement>('.cm-line') ?? content;
    const handle = (await import('../lib/composerInput')).composerInputOf(content)!;
    expect(handle).not.toBeNull();

    handle.setSelectionRange(6, 10); // "beta"
    await act(async () => {
      line.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 24, clientY: 24 }));
    });
    expect(document.querySelector('[data-composer-context-menu]')).not.toBeNull();

    // Cut "beta"
    await act(async () => {
      (document.querySelector('[data-menu-action="cut"]') as HTMLButtonElement).click();
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    expect(written).toEqual(['beta']);
    expect(latestValue).toBe('alpha ');

    // Paste "CODE_MIRROR" at caret
    handle.setSelectionRange(6, 6);
    await act(async () => {
      line.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 24, clientY: 24 }));
    });
    await act(async () => {
      (document.querySelector('[data-menu-action="paste"]') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(latestValue).toBe('alpha CODE_MIRROR');
  });
});

describe('EditableInputContextMenu global fallback', () => {
  it('provides Cut, Copy, Paste, and Select All on controlled inputs and textareas without overriding prevented menus', async () => {
    const { written } = mockClipboard('REPLACED');
    let fieldValue = 'note draft';

    function InputHarness() {
      const [val, setVal] = useState('note draft');
      fieldValue = val;
      return (
        <>
          <textarea
            data-annotation-panel-input=""
            value={val}
            onChange={(event) => { setVal(event.target.value); }}
          />
          <input
            data-custom-prevented=""
            value="guarded"
            readOnly
            onContextMenu={(event) => { event.preventDefault(); }}
          />
          <EditableInputContextMenu />
        </>
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <InputHarness />
        </I18nProvider>,
      );
    });

    const guarded = container.querySelector<HTMLInputElement>('[data-custom-prevented]')!;
    await act(async () => {
      guarded.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    expect(document.querySelector('[data-editable-context-menu]')).toBeNull();

    const area = container.querySelector<HTMLTextAreaElement>('[data-annotation-panel-input]')!;
    area.focus();
    area.setSelectionRange(5, 10); // "draft"
    await act(async () => {
      area.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 30 }));
    });
    expect(document.querySelector('[data-editable-context-menu]')).not.toBeNull();

    await act(async () => {
      (document.querySelector('[data-menu-action="copy"]') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(written).toEqual(['draft']);

    area.setSelectionRange(5, 10);
    await act(async () => {
      area.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 30 }));
    });
    await act(async () => {
      (document.querySelector('[data-menu-action="paste"]') as HTMLButtonElement).click();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(fieldValue).toBe('note REPLACED');
    expect(area.value).toBe('note REPLACED');
  });
});