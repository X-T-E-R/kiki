import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { translate, translatePlural } from '@kiki/session-core/i18n';
import type { ToolBlock } from '@kiki/session-core/session';

import { PathText, splitPath } from './PathText';
import { describeTool, type SemanticContext, type ToolSemantics } from './toolSemantics';

const context: SemanticContext = {
  locale: 'en',
  t: (key, params) => translate('en', key, params),
  tp: (key, count, params) => translatePlural('en', key, count, params),
  threadTitle: () => undefined,
};
const tool = (name: string, output: unknown, args: unknown = {}): ToolBlock => ({
  kind: 'tool', id: 'tool-example', toolCallId: 'call-example', name, args, argsText: JSON.stringify(args),
  output, status: 'done', display: undefined, description: undefined, isError: false,
  durationMs: undefined, progressText: undefined,
});
const semantics = (name: string, output: unknown, args: unknown = {}) => describeTool(tool(name, output, args), context)!;
const native = (value: unknown) => JSON.stringify(value, null, 2);

const document = { url: 'https://example.com/source', final_url: 'https://example.com/article', title: 'Article',
  content: '# Article\nUseful body\n' + 'detail\n'.repeat(20) + 'article tail', content_type: 'text/html',
  media_type: 'text/markdown', truncated: false, warnings: [], source_lane: 'jina.reader' };
const result = { title: 'Search hit', url: 'https://example.com/result', snippet: 'Useful snippet', site_name: 'Example' };

describe('network tool previews', () => {
  it.each([
    ['current compact', 'The returned content is the main text extracted from the page. Cite it.\n\n# Article\nUseful body'],
    ['old compact', 'Fetched https://example.com/article. Cite it.\n\n# Article\nUseful body'],
  ])('reads %s fetch text and keeps the source without boundary disclaimer fields', (_label, output) => {
    const view = semantics('FetchURL', output, { url: 'https://example.com/article' });
    expect(view.preview).toContain('Useful body');
    expect(view.fields?.map((field) => field.value).join(' ')).toContain('https://example.com/article');
    expect(view.fields?.find((field) => field.label === 'Completeness')).toBeUndefined();
  });

  it('extracts full fetch content from a native pretty-printed JSON envelope without secondary slicing', () => {
    const output = native({ schema_version: 1, mode: 'fetch', action: 'run', execution: 'sync', status: 'succeeded', documents: [document], hints: [] });
    expect(output).not.toContain('\n\n');
    const view = semantics('FetchURL', output);
    expect(view.object).toBe(document.final_url);
    expect(view.preview).toBe(document.content);
    expect(view.preview).toContain('article tail');
    expect(view.fields?.map((field) => field.value)).toContain('text/html');
    expect(view.fields?.find((field) => field.label === 'Completeness')).toBeUndefined();
  });

  it.each(['partial', 'succeeded'])('preserves provider warnings for %s fetch without completeness disclaimers', (status) => {
    const view = semantics('FetchURL', native({ action: 'run', status, documents: [{ ...document, truncated: true,
      warnings: [{ code: 'CONTENT_LIMIT', message: 'Source text was limited' }] }], hints: [{ code: 'FALLBACK', message: 'Fallback provider used' }] }));
    expect(view.preview).toContain('Useful body');
    expect(view.fields?.find((field) => field.label === 'Completeness')).toBeUndefined();
    expect(view.previewNotice).toContain('Source text was limited');
    expect(view.previewNotice).toContain('Fallback provider used');
  });

  it('surfaces extraction warnings without completeness filler fields', () => {
    const view = semantics('FetchURL', native({ action: 'run', status: 'succeeded', documents: [{ ...document, warnings: [{ message: 'Extraction warning' }] }] }));
    expect(view.fields?.find((field) => field.label === 'Completeness')).toBeUndefined();
    expect(view.previewNotice).toContain('Extraction warning');
  });

  it.each([native({ action: 'run', status: 'succeeded', output: { channel: 'results', results: [result] } }),
    { action: 'run', status: 'succeeded', output: { channel: 'results', results: [result] } },
    'Title: Search hit\nSite: Example\nURL: https://example.com/result\nSnippet: Useful snippet\n\n'])('reads ranked results in native or legacy output', (output) => {
    const view = semantics('WebSearch', output, { query: 'example query' });
    expect(view.count).toBe('1 result');
    expect(view.items?.[0]?.primary).toBe('Search hit');
    expect(view.items?.[0]?.secondary).toBe('Useful snippet');
    expect(view.items?.[0]?.link?.kind).toBe('external');
  });

  it.each([
    native({ action: 'run', status: 'succeeded', output: { channel: 'typed', schema_id: 'nb-search.docs-context@1',
      data: { answer: 'Typed answer with useful detail', sources: [result] } } }),
    'Schema: nb-search.docs-context@1\nSource lane: context7.docs\nSources:\n- Search hit: https://example.com/result\n\nContent:\nTyped answer with useful detail\n',
  ])('shows typed answer and source instead of zero ranked results', (output) => {
    const view = semantics('WebSearch', output);
    expect(view.count).toBeUndefined();
    expect(view.preview).toContain('Typed answer with useful detail');
    expect(view.items?.[0]?.link?.kind).toBe('external');
  });

  it('shows typed structured data when no answer text exists', () => {
    const view = semantics('WebSearch', native({ output: { channel: 'typed', schema_id: 'nb-search.research@1', data: { findings: ['Evidence'] } } }));
    expect(view.preview).toContain('Evidence');
    expect(view.count).toBeUndefined();
  });

  it.each(['WebSearch', 'FetchURL'])('%s previews async receipts and get/read/cancel as jobs', (name) => {
    const queued = semantics(name, native({ action: 'run', execution: 'async', status: 'queued', job: { job_id: 'job-example', state: 'queued' }, poll_after_ms: 1000 }));
    expect(queued.object).toBe('job-example');
    expect(queued.state?.text).toBe('Queued');
    expect(queued.fields?.some((field) => field.value === '1000')).toBe(true);
    for (const action of ['get', 'cancel']) {
      const view = semantics(name, native({ action, job_id: 'job-example', state: 'running', cancel_requested: action === 'cancel' }), { action, job_id: 'job-example' });
      expect(view.object).toBe('job-example');
      expect(view.state?.text).toBe('Running');
      expect(view.fields?.find((field) => field.label === 'Cancellation requested')?.value).toBe(action === 'cancel' ? 'Yes' : 'No');
      expect(view.count).toBeUndefined();
      if (name === 'FetchURL') expect(view.verb).not.toBe('Fetch page');
    }
    const read = semantics(name, native({ action: 'read', job_id: 'job-example', state: 'succeeded', artifact: { media_type: 'application/json', byte_length: 900 },
      chunks: [{ index: 0, offset: 0, byte_length: 10, data_base64: 'eyJ0ZXh0Ijoi' }], next_cursor: 'cursor-example' }), { action: 'read' });
    expect(read.preview).toContain('offset 0');
    expect(read.previewNotice).toBeUndefined();
    expect(read.count).toBeUndefined();
  });

  it.each(['WebSearch', 'FetchURL'])('%s gives readable fallback for unknown text, JSON and streamed partial JSON', (name) => {
    for (const output of ['Unrecognized but useful output', native({ future_shape: { content: 'Unrecognized but useful output' } }), '{"documents": [{"content":"Unrecognized but useful output']) {
      const view = semantics(name, output);
      expect(view.previewNotice).toBe('Preview unavailable');
      expect(view.preview).toContain('Unrecognized but useful output');
      expect(view.count).toBeUndefined();
    }
  });

  it('preserves partial search results, warnings and the reported outcome', () => {
    const view = semantics('WebSearch', native({ action: 'run', status: 'partial', output: { channel: 'results', results: [result],
      hints: [{ code: 'LANE_FAILED', message: 'One lane failed' }] }, hints: [] }));
    expect(view.count).toBe('1 result');
    expect(view.state?.text).toBe('Partial');
    expect(view.previewNotice).toContain('One lane failed');
  });

  it.each(['WebSearch', 'FetchURL'])('%s never calls unknown or contradictory content empty', (name) => {
    const outputs = [native({ status: 'empty', future_content: 'Evidence found' }),
      name === 'FetchURL' ? native({ status: 'empty', documents: [{ future_body: 'Evidence found' }] })
        : native({ status: 'empty', output: { results: [{ future_body: 'Evidence found' }] } })];
    for (const output of outputs) {
      const view = semantics(name, output);
      expect(view.count).toBeUndefined();
      expect(view.state?.text).not.toBe('Empty');
      expect(view.previewNotice).toBe('Preview unavailable');
      expect(view.preview).toContain('Evidence found');
    }
  });

  it('does not infer zero from malformed results', () => {
    const view = semantics('WebSearch', native({ status: 'succeeded', output: { results: [{ future_url: 'https://example.com/result', body: 'Evidence found' }] } }));
    expect(view.count).toBeUndefined();
    expect(view.previewNotice).toBe('Preview unavailable');
    expect(view.preview).toContain('Evidence found');
  });

  it.each(['No search results found.', native({ action: 'run', status: 'empty', output: { channel: 'results', results: [] } })])('only counts known empty search output as zero', (output) => {
    expect(semantics('WebSearch', output).count).toBe('0 results');
  });
});

describe('question tool history', () => {
  const args = { background: true, questions: [{ question: 'Which checks?', options: [{ label: 'Typecheck' }] }] };

  it('keeps a background task receipt neutral instead of claiming the user is still answering', () => {
    const output = 'task_id: question-example\ndescription: Which checks?\nstatus: running\nautomatic_notification: true\nnext_step: Continue your current work; the answer will arrive automatically when the user responds.';
    const view = semantics('AskUserQuestion', output, args);
    expect(view.verb).toBe('Ask');
    expect(view.object).toBe('Which checks?');
    expect(view.state).toBeUndefined();
    expect(view.items).toEqual([]);
  });

  it.each([undefined, 'Unrecognized question receipt', {}, { cancelled: true }, { answers: null }])('keeps an unknown outcome neutral: %j', (output) => {
    const view = semantics('AskUserQuestion', output, args);
    expect(view.state).toBeUndefined();
    expect(view.items).toEqual([]);
  });

  it.each([false, true])('uses explicit answers for a synchronous result (JSON text: %s)', (asText) => {
    const result = { answers: { 'Which checks?': 'Typecheck' } };
    const answered = semantics('AskUserQuestion', asText ? native(result) : result, args);
    expect(answered.state).toEqual({ text: 'Answered', tone: 'plain' });
    expect(answered.items).toEqual([{ key: 'Which checks?', primary: 'Typecheck', secondary: 'Which checks?' }]);
    const dismissed = { answers: {}, note: 'User dismissed the question without answering.' };
    expect(semantics('AskUserQuestion', asText ? native(dismissed) : dismissed, args).state).toEqual({ text: 'Dismissed', tone: 'warn' });
  });
});

describe('TodoList working note previews', () => {
  it.each([
    ['goal', 'Goal'], ['directives', 'User instructions'], ['decided', 'Decided'], ['rejected', 'Ruled out'],
    ['evidence', 'Evidence'], ['files', 'Files'], ['next', 'Next'], ['open', 'Open questions'],
  ])('previews a %s-only update without needing tool output and preserves line breaks', (section, label) => {
    const view = semantics('TodoList', undefined, { notes: { [section]: 'Useful\n  section content' } });
    expect(view.verb).toBe('Update notes');
    expect(view.note).toBe(label);
    expect(view.fields).toEqual([{ label, value: 'Useful\n  section content' }]);
    expect(view.previewNotice).toBeUndefined();
  });

  it('previews todos and only the supplied note sections together', () => {
    const view = semantics('TodoList', 'Todo list updated', {
      todos: [{ title: 'Run tests', status: 'in_progress' }, { title: 'Read code', status: 'done' }],
      notes: { next: 'Run targeted tests', goal: 'Ship feature' },
    });
    expect(view.verb).toBe('Update todos');
    expect(view.object).toBe('Run tests');
    expect(view.count).toBe('1/2');
    expect(view.items).toHaveLength(2);
    expect(view.note).toBe('Goal · Next');
    expect(view.fields).toEqual([{ label: 'Goal', value: 'Ship feature' }, { label: 'Next', value: 'Run targeted tests' }]);
  });

  it.each([{}, { notes: {} }, { notes: { future: 'Unknown section', goal: undefined } }])('does not invent a notes update from %j', (args) => {
    const view = semantics('TodoList', '', args);
    expect(view.verb).toBe('Read todos');
    expect(view.note).toBeUndefined();
    expect(view.fields).toBeUndefined();
    expect(view.previewNotice).toBeUndefined();
  });

  it('keeps an empty notes patch quiet alongside a todo update', () => {
    const view = semantics('TodoList', '', { todos: [], notes: {} });
    expect(view.verb).toBe('Clear todos');
    expect(view.note).toBeUndefined();
    expect(view.fields).toBeUndefined();
  });

  it.each(['', '   \n'])('shows section deletion for empty text %j', (value) => {
    expect(semantics('TodoList', '', { notes: { open: value } }).fields).toEqual([{ label: 'Open questions', value: 'Cleared' }]);
  });

  it('distinguishes clearing all notes from an empty patch', () => {
    const view = semantics('TodoList', '', { notes: null });
    expect(view.verb).toBe('Update notes');
    expect(view.fields).toEqual([{ label: 'Working notes', value: 'Cleared' }]);
  });

  it('keeps long working-note sections intact on expand without secondary truncation or disclaimer copy', () => {
    const args = { notes: { goal: `${'g'.repeat(161)}\nsecond line`, next: 'n'.repeat(160) } };
    const block = tool('TodoList', 'Updated', args);
    const view = describeTool(block, context)!;
    expect(view.fields?.[0]?.value).toBe(`${'g'.repeat(161)}\nsecond line`);
    expect(view.fields?.[1]?.value).toBe('n'.repeat(160));
    expect(view.previewNotice).toBeUndefined();
    expect(block.args).toEqual(args);
    expect(block.argsText).toBe(JSON.stringify(args));
  });

  it('localizes section labels and deletion without truncation notices', () => {
    const zhContext: SemanticContext = { ...context, locale: 'zh',
      t: (key, params) => translate('zh', key, params), tp: (key, count, params) => translatePlural('zh', key, count, params) };
    const view = describeTool(tool('TodoList', '', { notes: { goal: '中'.repeat(161), next: '' } }), zhContext)!;
    expect(view.verb).toBe('更新笔记');
    expect(view.note).toBe('目标 · 下一步');
    expect(view.fields?.[0]?.value).toBe('中'.repeat(161));
    expect(view.fields?.[1]?.value).toBe('已清除');
    expect(view.previewNotice).toBeUndefined();
  });
});

describe('room sends', () => {
  const roomOut = (delivery: string, messageId: unknown = 'msg_1') =>
    native({ roomId: 'contract', messageId, delivery });
  const withRooms = (names: Record<string, string>): SemanticContext => ({
    ...context,
    roomName: (roomId) => names[roomId],
  });
  /** A send as the engine reports it: args plus a receipt, unless one is given. */
  const sent = (args: Record<string, unknown>, output: unknown = roomOut('delivered')) =>
    describeTool(tool('ThreadSend', output, { room: 'contract', ...args }), withRooms({ contract: 'Release contract' }))!;
  /** The same call with no receipt yet, as a running row carries. */
  const sending = (args: Record<string, unknown>) => sent(args, null);
  const field = (view: ToolSemantics, label: string) => view.fields?.find((f) => f.label === label)?.value;

  it('names the room and says who was asked, never that they were woken', () => {
    const view = sent({ content: 'ship the release', mentions: ['session_a', 'persona_b'] });
    expect(view.icon).toBe('room');
    expect(view.verb).toBe('Post to room');
    expect(view.object).toBe('Release contract');
    expect(view.note).toBe('ship the release');
    // The receipt proves the room recorded the line. It carries no wake result,
    // so the row asks for attention and stops there.
    expect(view.state?.text).toBe('Logged, 2 members asked');
    expect(view.state?.text).not.toContain('woken');
    expect(field(view, 'Asked')).toBe('session_a, persona_b');
    expect(field(view, 'Message id')).toBe('msg_1');
    expect(view.link).toEqual({ kind: 'route', path: '/rooms/contract', label: 'Open room' });
  });

  it('reads a bot send with no mentions as waking nobody', () => {
    // roomService: only a USER message with no mentions defaults to the host; a
    // bot send with no mentions wakes nobody at all.
    const view = sent({ content: 'hi' });
    expect(view.state?.text).toBe('Logged, no one woken');
    expect(field(view, 'Asked')).toBe('No one asked');
  });

  it('does not claim a send is logged before the room has answered', () => {
    const streaming = sending({ content: 'hi' });
    expect(streaming.state?.text).toBe('Sending…');
    expect(streaming.state?.tone).toBe('plain');
  });

  it('marks an undeliverable send as a failure and claims no attention', () => {
    const view = sent({ content: 'hi', mentions: ['session_a'] }, roomOut('undeliverable'));
    expect(view.state).toEqual({ text: 'Not delivered', tone: 'danger' });
    expect(view.object).toBe('Release contract');
    // A refused message asked nobody, so no mention row is shown at all.
    expect(field(view, 'Asked')).toBeUndefined();
    expect(view.fields?.map((f) => f.label)).toEqual(['Room', 'Message id']);
  });

  it('never draws a room send as a peer thread target', () => {
    const view = sent({ content: 'hi' });
    expect(view.object).not.toContain('session');
    expect(view.fields?.map((f) => f.label)).not.toContain('Thread');
    expect(view.link).toEqual({ kind: 'route', path: '/rooms/contract', label: 'Open room' });
  });

  it('falls back to the room id when the client holds no room record', () => {
    const view = describeTool(tool('ThreadSend', roomOut('delivered'), { room: 'room_long_identifier', content: 'hi' }), context)!;
    expect(view.object).toBe('room_long_identi…');
    expect(field(view, 'Room')).toBe('room_long_identi…');
  });

  it('reads a long room body whole on expand, with no second show-full inside the preview', () => {
    const content = Array.from({ length: 40 }, (_, index) => `line ${index} of the room message`).join('\n');
    const view = sent({ content });
    expect(view.preview).toBe(content);
  });

  it('renders an outbound peer send with arrowUpRight, full preview markdown, and queue state', () => {
    const view = describeTool(tool('ThreadSend', native({ messageId: 'm', delivery: 'pending' }), { thread: { session_id: 'session_peer' }, content: 'ping' }), context)!;
    expect(view.icon).toBe('arrowUpRight');
    expect(view.previewMarkdown).toBe(true);
    expect(view.verb).toBe('Send to');
    expect(view.state?.text).toBe('Pending delivery');
    expect(view.link).toEqual({ kind: 'session', sessionId: 'session_peer', turn: undefined, label: 'Open thread' });
  });

  it('tolerates an unparsed result and a result that carries only an id', () => {
    const failed = describeTool(tool('ThreadSend', 'not json at all', { room: 'contract', content: 'hi' }), context)!;
    expect(failed.object).toBe('contract');
    // An unparseable result is not a receipt, so nothing is claimed as logged.
    expect(failed.state?.text).toBe('Sending…');
    const sparse = sent({ content: 'hi' }, native({ messageId: 'm' }));
    expect(sparse.state?.text).toBe('Sending…');
  });
});

describe('PathText', () => {
  it('splits a path into its directory and its whole file name', () => {
    expect(splitPath('C:/fixture/workshop/bench.md')).toEqual({ dir: 'C:/fixture/workshop/', name: 'bench.md' });
    expect(splitPath('src\\lib\\paths.ts')).toEqual({ dir: 'src\\lib\\', name: 'paths.ts' });
    expect(splitPath('/bench.md')).toEqual({ dir: '/', name: 'bench.md' });
    expect(splitPath('bench.md')).toEqual({ dir: '', name: 'bench.md' });
    expect(splitPath('src/components/')).toEqual({ dir: 'src/', name: 'components/' });
  });

  it('renders a long path with the file name whole and only the directory able to give way', () => {
    const path = '/Users/example/projects/kiki/apps/kiki-gui/src/components/workshop/bench-notes.test.md';
    const html = renderToStaticMarkup(createElement(PathText, { path }));
    expect(html).toContain(`title="${path}"`);
    // The directory is the part that shrinks and is cut on its left...
    expect(/<span data-path-dir[^>]*><bdi dir="ltr">([^<]*)<\/bdi><\/span>/.exec(html)?.[1])
      .toBe('/Users/example/projects/kiki/apps/kiki-gui/src/components/workshop/');
    // ...while the file name is one part that keeps its width, and only its
    // middle may give way when the name alone does not fit.
    const name = /<span data-path-name[^>]*><span[^>]*>([^<]*)<\/span><span[^>]*>([^<]*)<\/span><\/span>/.exec(html);
    expect(`${name?.[1] ?? ''}${name?.[2] ?? ''}`).toBe('bench-notes.test.md');
    expect(name?.[2]).toBe('s.test.md');
  });
});
