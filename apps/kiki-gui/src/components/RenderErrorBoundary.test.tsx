// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { RenderErrorBoundary } from './RenderErrorBoundary';

const mounts: { container: HTMLDivElement; root: Root }[] = [];
const actEnv = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

beforeAll(() => {
  actEnv.IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const { container, root } of mounts.splice(0)) {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

function MaybeThrow({ boom, label }: { readonly boom: boolean; readonly label: string }) {
  if (boom) throw new Error(`boom:${label}`);
  return <span data-ok={label}>{label}</span>;
}

describe('RenderErrorBoundary', () => {
  it('isolates a single throwing row without unmounting siblings and resets automatically when resetKey changes', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    mounts.push({ container, root });

    try {
      const renderTree = async (firstBoom: boolean, firstKey: string) => {
        await act(async () => {
          root.render(
            <div data-shell>
              <RenderErrorBoundary
                resetKey={firstKey}
                scope="transcript-row"
                fallback={(err) => <pre data-fallback>{err.message}</pre>}
              >
                <MaybeThrow boom={firstBoom} label="row-1" />
              </RenderErrorBoundary>
              <RenderErrorBoundary
                resetKey="row-2"
                scope="transcript-row"
                fallback={(err) => <pre data-fallback>{err.message}</pre>}
              >
                <MaybeThrow boom={false} label="row-2" />
              </RenderErrorBoundary>
            </div>,
          );
        });
      };

      await renderTree(true, 'v1');
      expect(container.querySelector('[data-shell]')).not.toBeNull();
      expect(container.querySelector('[data-fallback]')?.textContent).toBe('boom:row-1');
      expect(container.querySelector('[data-ok="row-2"]')?.textContent).toBe('row-2');

      await renderTree(false, 'v2');
      expect(container.querySelector('[data-fallback]')).toBeNull();
      expect(container.querySelector('[data-ok="row-1"]')?.textContent).toBe('row-1');
      expect(container.querySelector('[data-ok="row-2"]')?.textContent).toBe('row-2');
    } finally {
      consoleError.mockRestore();
    }
  });
});
