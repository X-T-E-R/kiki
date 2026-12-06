import { visibleWidth, type TUI } from '@kiki/pi-tui';
import { describe, expect, it, vi } from 'vitest';

import { ThinkingComponent } from '#/tui/components/messages/thinking';
import { THINKING_PREVIEW_LINES } from '#/tui/constant/rendering';
import { STATUS_BULLET } from '#/tui/constant/symbols';

function strip(text: string): string {
  return text.replaceAll(/\u001B\[[0-9;]*m/g, '');
}

const longThinking = ['line1', 'line2', 'line3', 'line4', 'line5', 'line6', 'line7'].join('\n');

describe('ThinkingComponent', () => {
  it('shows the live spinner header before thinking content', () => {
    const component = new ThinkingComponent('working it out', true, 'live');
    const out = strip(component.render(80).join('\n'));

    expect(out).toContain('⠋ thinking...');
    expect(out).not.toContain('  ⠋ thinking...');
    expect(out).not.toContain(`${STATUS_BULLET}⠋`);
    expect(out).toContain('  working it out');
  });

  it('keeps live thinking height-limited to the tail', () => {
    const component = new ThinkingComponent(longThinking, true, 'live');
    const out = strip(component.render(80).join('\n'));

    expect(out).not.toContain('line1');
    expect(out).not.toContain('line4');
    expect(out).not.toContain('line5');
    expect(out).toContain('line6');
    expect(out).toContain('line7');
    expect(out).not.toContain('Ctrl+O to expand');
  });

  it('animates the live spinner and stops on finalize', () => {
    vi.useFakeTimers();
    const requestRender = vi.fn();
    const component = new ThinkingComponent('step', true, 'live', {
      requestRender,
    } as unknown as TUI);

    expect(strip(component.render(80).join('\n'))).toContain('⠋ thinking...');

    vi.advanceTimersByTime(80);
    expect(requestRender).toHaveBeenCalled();
    expect(strip(component.render(80).join('\n'))).toContain('⠙ thinking...');

    component.finalize();
    requestRender.mockClear();
    vi.advanceTimersByTime(160);
    expect(requestRender).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('finalizes in place into a collapsed preview', () => {
    const component = new ThinkingComponent(longThinking, true, 'live');

    component.finalize();

    const out = strip(component.render(80).join('\n'));
    expect(out).toContain('line1');
    expect(out).toContain('line2');
    expect(out).not.toContain('line3');
    expect(out).not.toContain('line4');
    expect(out).toContain('... (5 more lines, Ctrl+O to expand)');
  });

  it.each([1, 2])('uses the correct line count for collapsed thinking (%i)', (remaining) => {
    const text = Array.from(
      { length: THINKING_PREVIEW_LINES + remaining },
      (_, index) => `line${String(index + 1)}`,
    ).join('\n');
    const component = new ThinkingComponent(text);
    const out = strip(component.render(80).join('\n'));

    expect(out).toContain(
      `... (${String(remaining)} more line${remaining === 1 ? '' : 's'}, Ctrl+O to expand)`,
    );
  });

  it('expands and collapses after finalization', () => {
    const component = new ThinkingComponent(longThinking, true, 'live');
    component.finalize();

    component.setExpanded(true);
    const expanded = strip(component.render(80).join('\n'));
    expect(expanded).toContain('line7');
    expect(expanded).not.toContain('Ctrl+O to expand');

    component.setExpanded(false);
    const collapsed = strip(component.render(80).join('\n'));
    expect(collapsed).not.toContain('line7');
    expect(collapsed).toContain('Ctrl+O to expand');
  });

  it('keeps the finalized truncation footer within the requested render width', () => {
    const component = new ThinkingComponent(longThinking, true, 'live');
    component.finalize();

    for (const line of component.render(37)) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(37);
    }
  });

  it('matches one-shot sanitization when lowercase [redacted] or >16-char empty HTML comments arrive across chunks', () => {
    const chunks = [
      'First insight\n',
      '[redacted]\n',
      'Second insight\n',
      '<!--',
      '                    ',
      '                    ',
      '-->',
      '\nThird insight\n',
      '  [Redacted]  ',
      '\nFourth insight',
    ];
    const full = chunks.join('');

    const streamed = new ThinkingComponent(chunks[0]!, true, 'live');
    streamed.setExpanded(true);
    let acc = chunks[0]!;
    for (const chunk of chunks.slice(1)) {
      acc += chunk;
      streamed.setText(acc);
      streamed.render(80);
    }
    const streamedLiveLines = streamed.render(80).slice(2, -1);

    const oneShotLive = new ThinkingComponent(full, true, 'live');
    oneShotLive.setExpanded(true);
    const oneShotLiveLines = oneShotLive.render(80).slice(2, -1);

    expect(streamedLiveLines).toEqual(oneShotLiveLines);
    const livePlain = strip(streamedLiveLines.join('\n'));
    expect(livePlain).toContain('First insight');
    expect(livePlain).toContain('Fourth insight');
    expect(livePlain.toLowerCase()).not.toContain('[redacted]');
    expect(livePlain).not.toContain('<!--');
    expect(livePlain).not.toContain('-->');

    streamed.finalize();
    const oneShotFinal = new ThinkingComponent(full, true, 'finalized');
    oneShotFinal.setExpanded(true);
    expect(streamed.render(80)).toEqual(oneShotFinal.render(80));
  });
});
