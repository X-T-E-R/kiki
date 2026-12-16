import { describe, expect, it } from 'vitest';

import type { Session } from '@kiki/protocol';
import { projectPresentedText } from '@kiki/transcript';

import {
  appendThreadRefContext,
  findConversationRefs,
  findThreadRefs,
  prepareThreadRefContext,
  insertThreadRef,
  isAppRouteLink,
  removeThreadRef,
  roomRefTag,
  stripThreadRefContext,
  threadRefDeletionRange,
  threadRefInfoOf,
  threadRefLink,
  threadRefTag,
} from './threadRefs';
import { parseConversationLink } from '../sessions/conversationLinks';

const ID = 'session_0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b';

describe('findThreadRefs', () => {
  it('finds the in-app route the sidebar copies, with its bounds', () => {
    const text = `see /s/${ID} please`;
    expect(findThreadRefs(text)).toEqual([
      { start: 4, end: 4 + `/s/${ID}`.length, raw: `/s/${ID}`, sessionId: ID },
    ]);
  });

  it('accepts full GUI URLs, kiki:// links and sub-routes', () => {
    const text = [
      `http://127.0.0.1:5177/s/${ID}?server=x`,
      `https://tauri.localhost/s/${ID}/agent/a1`,
      `https://electron.localhost/s/${ID}/agent/a2`,
      `electron://localhost/s/${ID}`,
      `kiki://s/${ID}`,
      `kiki://session/${ID}`,
    ].join(' ');
    const refs = findThreadRefs(text);
    expect(refs.map((ref) => ref.sessionId)).toEqual([ID, ID, ID, ID, ID, ID]);
    expect(refs[0]?.raw).toBe(`http://127.0.0.1:5177/s/${ID}?server=x`);
  });

  it('stops at trailing punctuation and ignores non-session routes', () => {
    expect(findThreadRefs(`(/s/${ID}).`)[0]?.raw).toBe(`/s/${ID}`);
    expect(findThreadRefs(`对比 /s/${ID}，再看`)[0]?.raw).toBe(`/s/${ID}`);
    expect(findThreadRefs('/settings/models /s/ /s/not-a-session a/s/session_x')).toEqual([]);
  });
});

describe('findConversationRefs', () => {
  it.each([
    ['/rooms/example-room', ''],
    ['/r/example-room', ''],
    ['kiki://r/example-room', ''],
    ['kiki://rooms/example-room', ''],
    ['http://localhost:5173/rooms/example-room', ''],
    ['tauri://localhost/r/example-room', ''],
    ['electron://localhost/r/example-room', ''],
    ['http://electron.localhost:5173/rooms/example-room', ''],
    ['/rooms/example-room?workspace=ws#message', '?workspace=ws#message'],
    ['/r/example-room/log#message', '/log#message'],
  ])('finds a room link and canonicalises its route: %s', (raw, tail) => {
    expect(findConversationRefs(raw)).toEqual([
      { start: 0, end: raw.length, raw, kind: 'room', id: 'example-room', href: `/rooms/example-room${tail}` },
    ]);
  });

  it('preserves query, hash, and sub-route tails in session hrefs', () => {
    const text = `/s/${ID}?turn=2#message /s/${ID}/agent/a1`;
    expect(findConversationRefs(text).map((ref) => ({ raw: ref.raw, href: ref.href }))).toEqual([
      { raw: `/s/${ID}?turn=2#message`, href: `/s/${ID}?turn=2#message` },
      { raw: `/s/${ID}/agent/a1`, href: `/s/${ID}/agent/a1` },
    ]);
  });

  it('finds mixed references once in document order and keeps thread-only bounds', () => {
    const thread = `/s/${ID}`;
    const room = '/rooms/example-room';
    const text = `看（${thread}），再看「${room}」。`;
    const refs = findConversationRefs(text);
    expect(refs).toEqual([
      { start: 2, end: 2 + thread.length, raw: thread, kind: 'session', id: ID, href: thread },
      { start: text.indexOf(room), end: text.indexOf(room) + room.length, raw: room, kind: 'room', id: 'example-room', href: room },
    ]);
    expect(refs.map((ref) => text.slice(ref.start, ref.end))).toEqual([thread, room]);
    expect(findThreadRefs(text)).toEqual([{ start: 2, end: 2 + thread.length, raw: thread, sessionId: ID }]);
    expect(findThreadRefs(room)).toEqual([]);
    expect(findConversationRefs(`"${room}" [${room}], '${room}'`).map((ref) => ref.raw)).toEqual([room, room, room]);
  });

  it('accepts opaque room ids within the existing charset and length limit', () => {
    expect(findConversationRefs('/rooms/r1 /rooms/room_2026').map((ref) => ref.id)).toEqual(['r1', 'room_2026']);
    expect(findConversationRefs(`/rooms/${'a'.repeat(128)}`)).toHaveLength(1);
    expect(findConversationRefs(`/rooms/${'a'.repeat(129)}`)).toEqual([]);
    expect(findConversationRefs('/s/not-a-session /rooms/session_abc /rooms/_room /rooms/a%2Fb')).toEqual([]);
  });

  it('rejects foreign origins without matching their bare route tails', () => {
    expect(findConversationRefs('https://example.com/rooms/foo')).toEqual([]);
    expect(findConversationRefs('https://kiki.example.com/rooms/example-room')).toEqual([]);
    expect(findConversationRefs('https://example.com/rooms/foo', { origin: 'https://kiki.example.com' })).toEqual([]);
    expect(findThreadRefs(`https://example.com/s/${ID}`)).toEqual([]);
    expect(findConversationRefs('ftp://localhost/rooms/foo kiki://other/rooms/foo')).toEqual([]);
  });

  it('matches loopback hosts and the caller origin with case-insensitive host and exact port', () => {
    expect(findConversationRefs('http://127.0.0.1:8080/s/session_example')[0]?.kind).toBe('session');
    expect(findConversationRefs('http://[::1]:5173/rooms/r1')[0]?.kind).toBe('room');
    expect(findConversationRefs('http://0.0.0.0:5173/rooms/r1')[0]?.kind).toBe('room');
    const raw = 'https://kiki.example.com:8443/rooms/example-room';
    expect(findConversationRefs(raw, { origin: 'https://KIKI.EXAMPLE.COM:8443' })[0]?.raw).toBe(raw);
    expect(findConversationRefs(raw, { origin: 'kiki.example.com:8443' })[0]?.raw).toBe(raw);
    expect(findConversationRefs(raw, { origin: 'https://kiki.example.com' })).toEqual([]);
    expect(findConversationRefs(raw, { origin: 'not an origin' })).toEqual([]);
    expect(findConversationRefs('http://localhost:5173/rooms/r1', { origin: 'localhost:5173' })[0]?.id).toBe('r1');
    expect(findConversationRefs('/r/r1 kiki://rooms/r1', { origin: 'not an origin' }).map((ref) => ref.id)).toEqual(['r1', 'r1']);
    expect(findThreadRefs(`https://kiki.example.com/s/${ID}`, { origin: 'https://kiki.example.com' })[0]?.sessionId).toBe(ID);
  });
});

describe('isAppRouteLink', () => {
  it('names GUI routes, never a command token', () => {
    expect(isAppRouteLink(`/s/${ID}`)).toBe(true);
    expect(isAppRouteLink('/settings/models')).toBe(true);
    expect(isAppRouteLink('/review')).toBe(false);
    expect(isAppRouteLink('/s')).toBe(false);
  });
});

describe('thread context block', () => {
  const info = {
    sessionId: ID,
    hostId: 'host-example',
    title: 'Fix "flaky" <tests>',
    workspaceId: 'wd_1',
    workspaceName: 'kiki',
    cwd: 'C:/src/kiki',
    status: 'running' as const,
    updatedAt: '2026-01-01T12:00:00.000Z',
  };

  it('writes one escaped tag per referenced thread plus the tool hint', () => {
    const body = `compare with /s/${ID} and /s/${ID}`;
    const sent = appendThreadRefContext(body, () => info);
    expect(sent).toBe(
      `${body}\n\n<thread_refs>\n` +
        `<thread_ref id="${ID}" host_id="host-example" title="Fix &quot;flaky&quot; &lt;tests&gt;" workspace="kiki" workspace_id="wd_1" ` +
        'cwd="C:/src/kiki" status="running" updated_at="2026-01-01T12:00:00.000Z"/>\n' +
        'The user linked the Kiki threads above. Read one with ThreadRead({ thread: { session_id: "<id>", host_id?, connection_id?, bridge_id?, workspace_id? } }) — pass host_id, connection_id, bridge_id and workspace_id when shown above (workspace_id may be omitted; ThreadRead auto-resolves local or paired remote threads). Only use HistorySearch (scope=session, session_id=<id>) when the thread belongs to this same host and workspace.' +
        ' A <room_ref> is a Kiki room the user linked; when it belongs to this space, read it with RoomRead({ room: "<id>" }) and speak there with ThreadSend({ room: "<id>", content, mentions? }). Cross-space rooms (carrying connection_id or local_home_id) are not directly reachable through local RoomRead or ThreadSend({ room }).\n</thread_refs>',
    );
    expect(stripThreadRefContext(sent)).toBe(sent);
    const prepared = prepareThreadRefContext(body, () => info);
    expect(prepared).toEqual({
      text: sent,
      presentation: { spans: [{ start: body.length, end: sent.length, kind: 'context' }] },
    });
    expect(projectPresentedText(prepared.text, prepared.presentation)).toBe(body);
  });

  it('leaves link-free text alone and keeps user-authored markup literal', () => {
    expect(appendThreadRefContext('plain text', () => info)).toBe('plain text');
    const authored = `/s/${ID}\n\n<thread_refs>\nuser-authored note\n</thread_refs>\n\n> a literal blockquote`;
    expect(stripThreadRefContext(authored)).toBe(authored);
    expect(projectPresentedText(authored)).toBe(authored);
  });

  it('omits what is unknown instead of guessing', () => {
    expect(threadRefTag({ sessionId: ID, status: 'unknown' })).toBe(`<thread_ref id="${ID}" status="unknown"/>`);
  });

  it('adds each linked room once in the same block and marks generated context explicitly', () => {
    const text = `/rooms/example-room /s/${ID} /r/example-room /s/${ID}`;
    const resolveRoom = (id: string) => ({ id, name: ' Planning "A&B" <room> ', workspaceId: 'ws-example', memberCount: 2 });
    const once = appendThreadRefContext(text, () => info, resolveRoom);
    expect(once.split('\n').filter((line) => line.startsWith('<room_ref ') || line.startsWith('<thread_ref '))).toEqual([
      '<room_ref id="example-room" name="Planning &quot;A&amp;B&quot; &lt;room&gt;" workspace_id="ws-example" member_count="2"/>',
      threadRefTag(info),
    ]);
    expect(stripThreadRefContext(once)).toBe(once);
    const prepared = prepareThreadRefContext(text, () => info, resolveRoom);
    expect(prepared.presentation).toEqual({ spans: [{ start: text.length, end: once.length, kind: 'context' }] });
    expect(projectPresentedText(prepared.text, prepared.presentation)).toBe(text);
    expect(roomRefTag({ id: 'r1' })).toBe('<room_ref id="r1"/>');
    expect(roomRefTag({ id: 'r1', name: ' ', workspaceId: '', memberCount: 0 })).toBe('<room_ref id="r1" member_count="0"/>');
    expect(
      roomRefTag({
        id: 'remote-room',
        space: 'MacBook Air',
        hostId: 'host-mba',
        connectionId: 'conn-1',
        name: 'Release room',
        memberCount: 3,
      }),
    ).toBe('<room_ref id="remote-room" space="MacBook Air" host_id="host-mba" connection_id="conn-1" name="Release room" member_count="3"/>');
    expect(
      roomRefTag({
        id: 'subspace-room',
        space: 'Lab',
        localHomeId: 'h-lab',
      }),
    ).toBe('<room_ref id="subspace-room" space="Lab" local_home_id="h-lab"/>');
    const crossSpaceText = '/p/11111111-2222-4333-8444-555555555555/rooms/remote-room and /h/h-lab/rooms/subspace-room';
    const crossSpace = appendThreadRefContext(
      crossSpaceText,
      () => info,
      (id, ref) => ({
        id,
        connectionId: ref?.connectionId,
        localHomeId: ref?.localHomeId,
      }),
    );
    expect(crossSpace).toContain('<room_ref id="remote-room" connection_id="11111111-2222-4333-8444-555555555555"/>');
    expect(crossSpace).toContain('<room_ref id="subspace-room" local_home_id="h-lab"/>');
  });

  it('skips room context without a room resolver and keeps thread context', () => {
    const text = '/rooms/example-room';
    expect(() => appendThreadRefContext(text, () => info)).not.toThrow();
    expect(appendThreadRefContext(text, () => info)).toBe(text);
    const mixed = appendThreadRefContext(`${text} /s/${ID}`, () => info);
    expect(mixed).toContain(threadRefTag(info));
    expect(mixed).not.toContain('<room_ref id=');
  });

  it('shares caller-origin options between finding, context and whole-link editing', () => {
    const options = { origin: 'https://kiki.example.com' };
    const text = 'https://kiki.example.com/rooms/example-room';
    expect(findConversationRefs(text, options)[0]?.raw).toBe(text);
    expect(appendThreadRefContext(text, () => info, (id) => ({ id }), options)).toContain('<room_ref id="example-room"/>');
    expect(threadRefDeletionRange(text, text.length, text.length, 'Backspace', options)).toEqual({ start: 0, end: text.length });
    expect(appendThreadRefContext(text, () => info, (id) => ({ id }))).toBe(text);
    expect(threadRefDeletionRange(text, text.length, text.length, 'Backspace')).toBeNull();
  });

  it('preserves and escapes the host ID, including for unloaded threads', () => {
    const resolved = threadRefInfoOf(ID, undefined, undefined, 'host-"example&');
    expect(resolved.hostId).toBe('host-"example&');
    expect(threadRefTag(resolved)).toBe(`<thread_ref id="${ID}" host_id="host-&quot;example&amp;" status="unknown"/>`);
  });

  it.each([
    [{ busy: true, executing: false, main_turn_active: false }, 'idle'],
    [{ busy: true, executing: true, main_turn_active: false }, 'running'],
    [{ busy: false, executing: true, main_turn_active: false }, 'running'],
    [{ busy: true, main_turn_active: true }, 'running'],
    [{ busy: true, main_turn_active: false }, 'idle'],
    [{ busy: true }, 'unknown'],
    [{ busy: true, executing: false, execution_phase: 'paused' }, 'idle'],
    [{ busy: true, executing: false, cleanup_pending: true }, 'cleanup_pending'],
    [{ busy: true, executing: true, cleanup_pending: true }, 'cleanup_pending'],
    [{ busy: true, cleanup_pending: true, pending_interaction: 'approval' }, 'awaiting_approval'],
    [{ busy: true, cleanup_pending: true, pending_interaction: 'question' }, 'awaiting_answer'],
    [{ busy: true, executing: true, pending_interaction: 'approval' }, 'awaiting_approval'],
    [{ busy: true, executing: true, pending_interaction: 'question' }, 'awaiting_answer'],
    [{ busy: true, executing: true, archived: true }, 'archived'],
  ] as const)('projects execution facts into reference status: %j', (facts, status) => {
    const record = { id: ID, workspace_id: 'wd_1', title: 'Example', updated_at: '2026-01-01T00:00:00.000Z', metadata: {}, ...facts } as unknown as Session;
    const info = threadRefInfoOf(ID, record, undefined);
    expect(info.status).toBe(status);
    expect(threadRefTag(info)).toContain(`status="${status}"`);
  });

  it('derives status from the record, pending interaction first', () => {
    const record = {
      id: ID, workspace_id: 'wd_1', title: '', updated_at: '2026-01-01T00:00:00.000Z',
      busy: true, pending_interaction: 'question', metadata: { cwd: 'C:/x' },
    } as unknown as Session;
    expect(threadRefInfoOf(ID, record, undefined)).toMatchObject({ status: 'awaiting_answer', title: undefined, cwd: 'C:/x' });
    expect(threadRefInfoOf(ID, undefined, undefined)).toEqual({ sessionId: ID, status: 'unknown' });
    // The catalog's metadata-only row carries no counts or Git flag, and still
    // names the thread it belongs to.
    expect(threadRefInfoOf(ID, record, { name: 'catalog-only' })).toMatchObject({ workspaceName: 'catalog-only', workspaceId: 'wd_1' });
    const summaryWithoutMetadata = {
      id: ID, workspace_id: 'wd_1', title: 'Sidebar summary row', updated_at: '2026-01-01T00:00:00.000Z',
      busy: false, executing: false,
    } as unknown as Session;
    expect(threadRefInfoOf(ID, summaryWithoutMetadata, { name: 'catalog-only' })).toMatchObject({
      sessionId: ID,
      title: 'Sidebar summary row',
      workspaceName: 'catalog-only',
      workspaceId: 'wd_1',
      cwd: undefined,
      status: 'idle',
    });
  });
});

describe('composer editing', () => {
  const text = `a /s/${ID} b`;
  const start = 2;
  const end = start + `/s/${ID}`.length;

  it('widens Backspace after, Delete before, and overlapping selections to the whole link', () => {
    expect(threadRefDeletionRange(text, end, end, 'Backspace')).toEqual({ start, end });
    expect(threadRefDeletionRange(text, start, start, 'Delete')).toEqual({ start, end });
    expect(threadRefDeletionRange(text, 0, start + 3, 'Backspace')).toEqual({ start: 0, end });
    expect(threadRefDeletionRange(text, start, start, 'Backspace')).toBeNull();
    expect(threadRefDeletionRange(text, 1, 1, 'Backspace')).toBeNull();
  });

  it('removes a link with one separating space', () => {
    expect(removeThreadRef(text, { start, end })).toEqual({ text: 'a b', cursor: 2 });
  });

  it('widens deletion around or inside a room link and removes one separating space', () => {
    const link = '/rooms/example-room?workspace=ws#message';
    const draft = `a ${link} b`;
    const ref = findConversationRefs(draft)[0]!;
    expect(threadRefDeletionRange(draft, ref.end, ref.end, 'Backspace')).toEqual({ start: ref.start, end: ref.end });
    expect(threadRefDeletionRange(draft, ref.start, ref.start, 'Delete')).toEqual({ start: ref.start, end: ref.end });
    expect(threadRefDeletionRange(draft, ref.start + 3, ref.start + 3, 'Backspace')).toEqual({ start: ref.start, end: ref.end });
    expect(threadRefDeletionRange(draft, ref.start + 3, ref.start + 3, 'Delete')).toEqual({ start: ref.start, end: ref.end });
    expect(threadRefDeletionRange(draft, 0, ref.start + 3, 'Backspace')).toEqual({ start: 0, end: ref.end });
    expect(threadRefDeletionRange(draft, ref.start, ref.start, 'Backspace')).toBeNull();
    expect(removeThreadRef(draft, ref)).toEqual({ text: 'a b', cursor: 2 });
  });

  it('inserts at the caret with spaces only where needed', () => {
    expect(insertThreadRef('hello', { start: 5, end: 5 }, `/s/${ID}`)).toEqual({
      text: `hello /s/${ID} `,
      cursor: `hello /s/${ID} `.length,
    });
    expect(insertThreadRef('ab', { start: 1, end: 1 }, '/s/x')).toEqual({ text: 'a /s/x b', cursor: 7 });
  });

  it('builds, parses, and formats space-aware remote and child-home thread links', () => {
    const connId = '11111111-2222-4333-8444-555555555555';
    expect(threadRefLink(ID)).toBe(`/s/${ID}`);
    expect(threadRefLink(ID, { connectionId: connId })).toBe(`/p/${connId}/s/${ID}`);
    expect(threadRefLink(ID, { localHomeId: 'whisper' })).toBe(`/h/whisper/s/${ID}`);
    expect(threadRefLink(ID, { localHomeId: 'main' })).toBe(`/s/${ID}`);

    expect(isAppRouteLink(`/p/${connId}/s/${ID}`)).toBe(true);
    expect(isAppRouteLink(`/h/whisper/s/${ID}`)).toBe(true);

    expect(parseConversationLink(`/p/${connId}/s/${ID}?turn=3`)).toEqual({
      kind: 'session',
      id: ID,
      href: `/p/${connId}/s/${ID}?turn=3`,
      connectionId: connId,
    });
    expect(parseConversationLink(`kiki://p/${connId}/s/${ID}`)).toEqual({
      kind: 'session',
      id: ID,
      href: `/p/${connId}/s/${ID}`,
      connectionId: connId,
    });
    expect(parseConversationLink(`kiki-app://localhost/p/${connId}/s/${ID}`)).toEqual({
      kind: 'session',
      id: ID,
      href: `/p/${connId}/s/${ID}`,
      connectionId: connId,
    });
    expect(parseConversationLink(`kiki-app://localhost/h/whisper/s/${ID}`)).toEqual({
      kind: 'session',
      id: ID,
      href: `/h/whisper/s/${ID}`,
      localHomeId: 'whisper',
    });
    expect(parseConversationLink(`http://127.0.0.1:5173/p/${connId}/s/${ID}?turn=2`)).toEqual({
      kind: 'session',
      id: ID,
      href: `/p/${connId}/s/${ID}?turn=2`,
      connectionId: connId,
    });
    expect(parseConversationLink(`https://evil.example/p/${connId}/s/${ID}`)).toBeUndefined();

    const draft = `check /p/${connId}/s/${ID} and kiki-app://localhost/h/whisper/s/${ID}`;
    const found = findConversationRefs(draft);
    expect(found).toHaveLength(2);
    expect(found[0]).toMatchObject({ kind: 'session', id: ID, connectionId: connId, href: `/p/${connId}/s/${ID}` });
    expect(found[1]).toMatchObject({ kind: 'session', id: ID, localHomeId: 'whisper', href: `/h/whisper/s/${ID}` });

    const appended = appendThreadRefContext(draft, (sessionId, ref) =>
      ref?.connectionId === connId
        ? threadRefInfoOf(sessionId, undefined, undefined, 'host-mba', {
            space: '奶龙的 MacBook Air',
            connectionId: connId,
            bridgeId: '22222222-3333-4444-8555-666666666666',
          })
        : threadRefInfoOf(sessionId, undefined, undefined, undefined, {
            space: '私语',
            localHomeId: ref?.localHomeId,
          }),
    );
    expect(appended).toContain(`space="奶龙的 MacBook Air" host_id="host-mba" connection_id="${connId}" bridge_id="22222222-3333-4444-8555-666666666666"`);
    expect(appended).toContain(`space="私语" local_home_id="whisper"`);
    expect(appended).not.toContain('host_id="local"');
  });
});

describe('stripThreadRefContext presentation spans', () => {
  it('removes generated spans but keeps user-authored markup and links', () => {
    const userText = '/s/session_user <thread_refs>handwritten</thread_refs>';
    const generated = '\n\n<thread_refs>generated context</thread_refs>';
    const text = userText + generated;
    expect(stripThreadRefContext(text, { spans: [{ start: userText.length, end: text.length, kind: 'context' }] })).toBe(userText);
    expect(stripThreadRefContext(userText)).toBe(userText);
  });
});
