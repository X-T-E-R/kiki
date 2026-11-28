// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';

import {
  addAnnotation,
  addQuote,
  blockSourceAnchor,
  buildAnnotationBlock,
  buildAnnotationsPrefix,
  buildQuotePrefix,
  canonicalSelectionText,
  isCoarsePointer,
  removeAnnotation,
  removeQuote,
  selectionAnchorRect,
  selectionCarryoverPresentation,
  selectionQuotableTextWithin,
  selectionTextWithin,
  selectionSourceAnchor,
  sourceTextVersion,
  anchoredSelectionRange,
} from './selectionQuote';
import { collectDraftAnnotationTargets, collectTimelineAnnotations, parseSelectionCarryovers } from './timelineAnnotations';

describe('buildQuotePrefix', () => {
  it('prefixes a single line and ends with a blank separator', () => {
    expect(buildQuotePrefix('hello world')).toBe('> hello world\n\n');
  });

  it('prefixes every line of a multiline selection', () => {
    expect(buildQuotePrefix('first\nsecond\nthird')).toBe('> first\n> second\n> third\n\n');
  });

  it('normalizes CRLF and collapses blank lines to a bare >', () => {
    expect(buildQuotePrefix('one\r\n\r\ntwo')).toBe('> one\n>\n> two\n\n');
  });

  it('trims trailing whitespace per line', () => {
    expect(buildQuotePrefix('padded   \nnext\t')).toBe('> padded\n> next\n\n');
  });
});

describe('buildAnnotationBlock', () => {
  it('renders the source as a blockquote followed by the comment line', () => {
    expect(buildAnnotationBlock({ quote: 'source text', comment: 'worth revisiting' })).toBe(
      '> source text\n\nComment: worth revisiting\n\n',
    );
  });

  it('quotes every line of a multiline source and trims the comment', () => {
    expect(buildAnnotationBlock({ quote: 'one\ntwo', comment: '  noted  ' })).toBe(
      '> one\n> two\n\nComment: noted\n\n',
    );
  });

  it('keeps an empty comment as a quote-only segment with no empty Comment line', () => {
    expect(buildAnnotationBlock({ quote: 'source text', comment: '   ' })).toBe('> source text\n\n');
  });
});

describe('buildAnnotationsPrefix', () => {
  it('is empty without annotations', () => {
    expect(buildAnnotationsPrefix([])).toBe('');
  });

  it('concatenates segments in order, each fully self-contained', () => {
    const prefix = buildAnnotationsPrefix([
      { quote: 'first quote', comment: 'first note' },
      { quote: 'second quote', comment: 'second note' },
    ]);
    expect(prefix).toBe(
      '> first quote\n\nComment: first note\n\n> second quote\n\nComment: second note\n\n',
    );
  });

  it('records multiline comments and a second source annotation at exact prefix offsets', () => {
    const source = { blockId: 'assistant-2', version: 'v2', start: 4, end: 10, text: 'second' };
    const annotations = [
      { quote: 'first\nline', comment: 'first note\nwith detail' },
      { quote: 'second', comment: 'second note', source },
    ];
    const carried = selectionCarryoverPresentation(annotations, null);
    const firstEnd = buildAnnotationBlock(annotations[0]!).length;
    expect(carried.prefix).toBe(buildAnnotationsPrefix(annotations));
    expect(carried.presentation.spans).toEqual([
      {
        start: 0,
        end: firstEnd,
        kind: 'selection',
        quote: 'first\nline',
        comment: 'first note\nwith detail',
        source: undefined,
      },
      {
        start: firstEnd,
        end: carried.prefix.length,
        kind: 'selection',
        quote: 'second',
        comment: 'second note',
        source,
      },
    ]);
  });

  it('preserves mixed empty and commented selections in their original order through cold replay', () => {
    const firstSource = { blockId: 'a1', version: 'v1', start: 0, end: 5, text: 'first' };
    const secondSource = { blockId: 'a2', version: 'v2', start: 0, end: 6, text: 'second' };
    const thirdSource = { blockId: 'a3', version: 'v3', start: 0, end: 5, text: 'third' };
    const annotations = [
      { quote: 'first', comment: '', source: firstSource },
      { quote: 'second', comment: 'keep this', source: secondSource },
      { quote: 'third', comment: '', source: thirdSource },
    ];
    const carried = selectionCarryoverPresentation(annotations, []);
    expect(carried.prefix).toBe(annotations.map((annotation) => buildAnnotationBlock(annotation)).join(''));
    expect(carried.presentation.spans.map((span) => span.comment)).toEqual([undefined, 'keep this', undefined]);
    const replayed = parseSelectionCarryovers(`${carried.prefix}follow up`, carried.presentation);
    expect(replayed.selections).toEqual(annotations);
    expect(replayed.body).toBe('follow up');
  });
});

describe('addAnnotation / removeAnnotation', () => {
  it('accumulates annotations with unique ids and never overwrites', () => {
    const one = addAnnotation([], 'quote-a', 'note-a');
    const two = addAnnotation(one, 'quote-b', 'note-b');
    expect(one).toHaveLength(1); // the input list is untouched
    expect(two).toHaveLength(2);
    expect(two[0]).toMatchObject({ quote: 'quote-a', comment: 'note-a' });
    expect(two[1]).toMatchObject({ quote: 'quote-b', comment: 'note-b' });
    expect(two[0]!.id).not.toBe(two[1]!.id);
  });

  it('removes only the targeted annotation, preserving order', () => {
    const list = addAnnotation(addAnnotation(addAnnotation([], 'q1', 'c1'), 'q2', 'c2'), 'q3', 'c3');
    const next = removeAnnotation(list, list[1]!.id);
    expect(next.map((annotation) => annotation.comment)).toEqual(['c1', 'c3']);
    expect(list).toHaveLength(3); // the input list is untouched
  });
});

describe('addQuote / removeQuote', () => {
  it('accumulates quotes with unique ids in selection order and never overwrites', () => {
    const one = addQuote([], 'first quote', { blockId: 'b1', version: 'v1', start: 0, end: 5, text: 'first' });
    const two = addQuote(one, 'second quote', { blockId: 'b2', version: 'v2', start: 10, end: 16, text: 'second' });
    expect(one).toHaveLength(1);
    expect(two).toHaveLength(2);
    expect(two[0]).toMatchObject({ quote: 'first quote', source: { blockId: 'b1' } });
    expect(two[1]).toMatchObject({ quote: 'second quote', source: { blockId: 'b2' } });
    expect(two[0]!.id).not.toBe(two[1]!.id);
  });

  it('removes only the targeted quote, preserving order and others', () => {
    const list = addQuote(addQuote(addQuote([], 'q1'), 'q2'), 'q3');
    const next = removeQuote(list, list[1]!.id);
    expect(next.map((item) => item.quote)).toEqual(['q1', 'q3']);
    expect(list).toHaveLength(3);
  });
});

function selectText(node: Node): Selection {
  const selection = window.getSelection()!;
  const range = document.createRange();
  range.selectNodeContents(node);
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

describe('selectionTextWithin', () => {
  it('returns the trimmed selection text when fully inside the container', () => {
    const container = document.createElement('div');
    container.innerHTML = '<p>hello <b>brave</b> world</p>';
    document.body.appendChild(container);
    const selection = selectText(container.querySelector('p')!);
    expect(selectionTextWithin(container, selection)).toBe('hello brave world');
    container.remove();
  });

  it('returns null for a collapsed or empty selection', () => {
    const container = document.createElement('div');
    container.textContent = 'text';
    document.body.appendChild(container);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    expect(selectionTextWithin(container, selection)).toBeNull();
    selection.collapse(container.firstChild!, 1);
    expect(selectionTextWithin(container, selection)).toBeNull();
    container.remove();
  });

  it('returns null when the selection lives outside the container', () => {
    const container = document.createElement('div');
    container.textContent = 'inside';
    const outside = document.createElement('p');
    outside.textContent = 'outside text';
    document.body.append(container, outside);
    const selection = selectText(outside);
    expect(selectionTextWithin(container, selection)).toBeNull();
    container.remove();
    outside.remove();
  });

  it('returns null when the selection crosses the container boundary', () => {
    const container = document.createElement('div');
    container.textContent = 'in';
    const outside = document.createElement('p');
    outside.textContent = 'out';
    document.body.append(container, outside);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.setBaseAndExtent(container.firstChild!, 0, outside.firstChild!, 3);
    expect(selectionTextWithin(container, selection)).toBeNull();
    container.remove();
    outside.remove();
  });
});

describe('selectionAnchorRect', () => {
  it('returns null for a range-less selection', () => {
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    expect(selectionAnchorRect(selection)).toBeNull();
  });

  it('returns null for a zero-size rect (jsdom geometry)', () => {
    const node = document.createElement('p');
    node.textContent = 'some text';
    document.body.appendChild(node);
    const selection = selectText(node);
    // jsdom reports all-zero rects; the guard treats them as "no anchor".
    expect(selectionAnchorRect(selection)).toBeNull();
    node.remove();
  });
});


describe('source selection anchors', () => {
  it('captures the second occurrence across inline nodes, sends it and reconstructs it from cold text', () => {
    const raw = 'same **same**\n\nnext';
    const container = document.createElement('div');
    container.dataset['sourceBlockId'] = 'source-older';
    container.dataset['sourceVersion'] = sourceTextVersion(raw);
    container.innerHTML = '<p>same <b>same</b></p><p>next</p><button>Copy</button>';
    document.body.append(container);
    try {
      const selection = selectText(container.querySelector('b')!);
      const source = selectionSourceAnchor(selection)!;
      expect(source).toEqual({ blockId: 'source-older', version: sourceTextVersion(raw), start: 4, end: 8, text: 'same' });
      expect(anchoredSelectionRange('same same\nnext', source)).toEqual({ start: 5, end: 9 });
      const note = addAnnotation([], 'same', 'second only', source)[0]!;
      const carried = selectionCarryoverPresentation([note], 'same', source);
      const coldText = JSON.parse(JSON.stringify(carried.prefix + 'follow up')) as string;
      const parsed = parseSelectionCarryovers(coldText, carried.presentation);
      expect(parsed).toMatchObject({ annotations: [{ quote: 'same', comment: 'second only', source }], quote: 'same', quoteSource: source, body: 'follow up' });
      const blocks = [{ id: 'source-older', kind: 'assistant', text: raw }, { id: 'source-newer', kind: 'assistant', text: raw }];
      expect([...collectDraftAnnotationTargets(blocks, [note]).keys()]).toEqual(['source-older']);
      const carrier = { id: 'carrier', kind: 'user', text: coldText, presentation: carried.presentation };
      const sent = collectTimelineAnnotations([...blocks, carrier]);
      expect([...sent.keys()]).toEqual(['source-older']);
      expect(sent.get('source-older')).toHaveLength(2);
      expect(collectTimelineAnnotations([{ ...blocks[0]!, text: raw + ' changed' }, blocks[1]!, carrier]).size).toBe(0);
      expect(collectTimelineAnnotations([blocks[1]!, carrier]).size).toBe(0);
      expect(anchoredSelectionRange('same different', source)).toBeNull();
    } finally { container.remove(); }
  });

  it('accumulates multiple distinct quotes alongside annotations in carryover presentation and reconstructs them', () => {
    const s1 = { blockId: 'a1', version: 'v1', start: 0, end: 5, text: 'hello' };
    const s2 = { blockId: 'a2', version: 'v2', start: 6, end: 11, text: 'world' };
    const quotes = [
      { quote: 'hello', source: s1 },
      { quote: 'world', source: s2 },
    ];
    const annotations = [
      { quote: 'note this', comment: 'first comment', source: s1 },
    ];
    const carried = selectionCarryoverPresentation(annotations, quotes);
    const coldText = `${carried.prefix}my follow-up question`;
    const parsed = parseSelectionCarryovers(coldText, carried.presentation);
    expect(parsed.quotes).toEqual(quotes);
    expect(parsed.quote).toBe('hello');
    expect(parsed.annotations).toEqual(annotations);
    expect(parsed.body).toBe('my follow-up question');
  });

  it('rejects cross-message selection and malformed explicit anchors without quote fallback', () => {
    const container = document.createElement('div');
    container.innerHTML = '<p data-source-block-id="a" data-source-version="v">same</p><p data-source-block-id="b" data-source-version="v">same</p>';
    document.body.append(container);
    try {
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.setBaseAndExtent(container.firstChild!.firstChild!, 0, container.lastChild!.firstChild!, 4);
      expect(selectionSourceAnchor(selection)).toBeNull();
      const text = '> same\n\n<!-- kiki-source:invalid -->\n\nComment: note\n\nbody';
      const presentation = {
        spans: [{ start: 0, end: text.length - 'body'.length, kind: 'selection' as const, quote: 'same', comment: 'note', source: null }],
      };
      expect(parseSelectionCarryovers(text, presentation)).toMatchObject({ annotations: [{ source: null }], body: 'body' });
      expect(parseSelectionCarryovers(text)).toMatchObject({ annotations: [], quote: null, body: text });
      expect(collectTimelineAnnotations([
        { id: 'a', kind: 'assistant', text: 'same' },
        { id: 'u', kind: 'user', text, presentation },
      ]).size).toBe(0);
    } finally { container.remove(); }
  });

  it('compensates canonical offsets for prose after collapsed code blocks carrying omitted canonical lengths', () => {
    const fullCode = 'line1()\nline2()\nline3()\nline4()';
    const previewCode = 'line1()\nline2()';
    const omitted = canonicalSelectionText(fullCode.slice(previewCode.length)).length;
    const prose = 'Trailing conclusion paragraph.';
    const container = document.createElement('div');
    container.innerHTML =
      `<div data-source-block-id="b-code" data-source-version="v1">` +
      `<div data-streamdown="code-block-body" data-source-omitted-canonical-chars="${omitted}"><pre><code>${previewCode}</code></pre></div>` +
      `<p>${prose}</p>` +
      `</div>`;
    document.body.append(container);
    try {
      const pText = container.querySelector('p')!.firstChild!;
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.setBaseAndExtent(pText, 0, pText, 'Trailing conclusion'.length);
      const anchor = selectionSourceAnchor(selection);
      const expectedStart = canonicalSelectionText(fullCode).length;
      expect(anchor).toEqual({
        blockId: 'b-code',
        version: 'v1',
        start: expectedStart,
        end: expectedStart + canonicalSelectionText('Trailing conclusion').length,
        text: canonicalSelectionText('Trailing conclusion'),
      });
      const expandedText = `${fullCode}\n${prose}`;
      expect(anchoredSelectionRange(expandedText, anchor!)).toEqual({
        start: fullCode.length + 1,
        end: fullCode.length + 1 + 'Trailing conclusion'.length,
      });

      // Selection starting right at the collapsed code-body end boundary must match the same canonical start.
      const codeBody = container.querySelector('[data-streamdown="code-block-body"]')!;
      const boundaryRange = document.createRange();
      boundaryRange.setStart(codeBody, codeBody.childNodes.length);
      boundaryRange.setEnd(pText, 'Trailing conclusion'.length);
      selection.removeAllRanges();
      selection.addRange(boundaryRange);
      expect(selectionSourceAnchor(selection)).toEqual(anchor);

      // Selection starting in trailing whitespace of the collapsed preview and selecting trailing prose must still match the same canonical start.
      const wsContainer = document.createElement('div');
      wsContainer.innerHTML =
        `<div data-source-block-id="b-code" data-source-version="v1">` +
        `<div data-streamdown="code-block-body" data-source-omitted-canonical-chars="${omitted}"><pre><code>${previewCode}   \n</code></pre></div>` +
        `<p>${prose}</p>` +
        `</div>`;
      document.body.append(wsContainer);
      try {
        const wsCodeText = wsContainer.querySelector('code')!.firstChild!;
        const wsProseText = wsContainer.querySelector('p')!.firstChild!;
        const wsRange = document.createRange();
        wsRange.setStart(wsCodeText, previewCode.length);
        wsRange.setEnd(wsProseText, 'Trailing conclusion'.length);
        selection.removeAllRanges();
        selection.addRange(wsRange);
        expect(selectionSourceAnchor(selection)).toEqual(anchor);
      } finally {
        wsContainer.remove();
      }

      // Selection crossing omitted lines inside the collapsed code block into trailing prose must not emit a bogus contiguous anchor.
      const codeText = codeBody.querySelector('code')!.firstChild!;
      const crossingRange = document.createRange();
      crossingRange.setStart(codeText, 0);
      crossingRange.setEnd(pText, 'Trailing'.length);
      selection.removeAllRanges();
      selection.addRange(crossingRange);
      expect(selectionSourceAnchor(selection)).toBeNull();
    } finally {
      container.remove();
    }
  });

  it('tolerates triple-click / drag boundary drift onto outer wrappers or next sibling offset 0', () => {
    const container = document.createElement('div');
    container.innerHTML =
      '<div class="row"><div data-source-block-id="msg-1" data-source-version="v1"><p>First paragraph text</p></div></div>' +
      '<div class="row"><div data-source-block-id="msg-2" data-source-version="v2"><p>Second paragraph text</p></div></div>';
    document.body.append(container);
    try {
      const p1Text = container.querySelector('[data-source-block-id="msg-1"] p')!.firstChild!;
      const p2Text = container.querySelector('[data-source-block-id="msg-2"] p')!.firstChild!;
      const selection = window.getSelection()!;
      const range = document.createRange();
      range.setStart(p1Text, 0);
      range.setEnd(p2Text, 0);
      selection.removeAllRanges();
      selection.addRange(range);

      expect(selectionQuotableTextWithin(container, selection)).toBe('First paragraph text');
      expect(selectionSourceAnchor(selection)).toEqual({
        blockId: 'msg-1',
        version: 'v1',
        start: 0,
        end: canonicalSelectionText('First paragraph text').length,
        text: canonicalSelectionText('First paragraph text'),
      });
      expect(blockSourceAnchor(container.querySelector<HTMLElement>('[data-source-block-id="msg-1"]')!)).toEqual({
        blockId: 'msg-1',
        version: 'v1',
        start: 0,
        end: canonicalSelectionText('First paragraph text').length,
        text: canonicalSelectionText('First paragraph text'),
      });
    } finally {
      container.remove();
    }
  });

  it('allows multi-block and streaming-prose selections while still rejecting system reminders and folds', () => {
    const container = document.createElement('div');
    container.innerHTML =
      '<div data-source-block-id="msg-1" data-source-version="v1"><p>First block</p></div>' +
      '<div data-source-block-id="msg-2" data-source-version="v2"><p>Second block</p></div>' +
      '<div data-assistant-prose><p>Streaming answer without block id</p></div>' +
      '<div data-system-reminder><p>Internal reminder</p></div>' +
      '<div data-history-fold><p>Folded step</p></div>';
    document.body.append(container);
    try {
      const selection = window.getSelection()!;

      const multiRange = document.createRange();
      multiRange.setStart(container.querySelector('[data-source-block-id="msg-1"] p')!.firstChild!, 0);
      multiRange.setEnd(container.querySelector('[data-source-block-id="msg-2"] p')!.firstChild!, 6);
      selection.removeAllRanges();
      selection.addRange(multiRange);
      expect(selectionQuotableTextWithin(container, selection)).toBe('First blockSecond');
      expect(selectionSourceAnchor(selection)).toBeNull();

      selectText(container.querySelector('[data-assistant-prose] p')!);
      expect(selectionQuotableTextWithin(container, selection)).toBe('Streaming answer without block id');

      selectText(container.querySelector('[data-system-reminder] p')!);
      expect(selectionQuotableTextWithin(container, selection)).toBeNull();

      selectText(container.querySelector('[data-history-fold] p')!);
      expect(selectionQuotableTextWithin(container, selection)).toBeNull();
    } finally {
      container.remove();
    }
  });

  it('treats hybrid touch+mouse devices as non-coarse even when ontouchstart exists', () => {
    const originalMatchMedia = window.matchMedia;
    const hadOntouchstart = 'ontouchstart' in window;
    try {
      Object.defineProperty(window, 'ontouchstart', { configurable: true, value: null });
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: (query: string) => ({
          matches: query === '(any-pointer: fine)',
        }),
      });
      expect(isCoarsePointer()).toBe(false);

      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: (query: string) => ({
          matches: query === '(pointer: coarse)' || query === '(any-pointer: fine)',
        }),
      });
      expect(isCoarsePointer()).toBe(false);

      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: (query: string) => ({
          matches: query === '(pointer: coarse)',
        }),
      });
      expect(isCoarsePointer()).toBe(true);
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia });
      if (!hadOntouchstart) {
        delete (window as unknown as Record<string, unknown>)['ontouchstart'];
      }
    }
  });
});
