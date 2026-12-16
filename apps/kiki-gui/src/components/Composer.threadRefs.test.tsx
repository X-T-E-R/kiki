// @vitest-environment jsdom

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session, WorkspaceCatalogEntry } from '@kiki/protocol';

import { requestComposerInsert } from '@kiki/session-core/composer';
import { writeSettings } from '@kiki/session-core/settings';
import { I18nProvider } from '../i18n';
import { Composer } from './Composer';
import { composerInput } from './composerInputTestUtils';

const REF_ID = 'session_0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b';
const listModels = vi.fn();
const listSessionSkills = vi.fn();
const getSession = vi.fn();
const getHostId = vi.fn();
vi.mock('../state/connection', () => ({
  useConnection: () => ({
    client: {
      listModels,
      listSessionSkills,
      listWorkspaceSkills: vi.fn().mockResolvedValue({ skills: [] }),
      listDraftSkills: vi.fn().mockResolvedValue({ skills: [] }),
      listNamedAgentProfiles: vi.fn().mockResolvedValue({ items: [] }),
      getAgentCapabilities: vi.fn().mockResolvedValue({ context: 'live', owner: { agent_id: 'main' }, available: true,
        profile: { name: 'agent', restrict_models_to_menu: false }, targets: [] }),
      uploadFile: vi.fn(),
      getSession,
      klient: { global: { threads: { hostId: getHostId } } },
    },
  }),
  useOptionalConnection: () => null,
}));
vi.mock('../host', () => ({ useHost: () => ({ kind: 'browser' }) }));
vi.mock('../host/vscode', () => ({ isVscodeWebview: () => false, vscodeHost: {} }));

const containers: HTMLDivElement[] = [];
const roots: Root[] = [];
const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

function referenced(): Session {
  return {
    id: REF_ID,
    workspace_id: 'wd_kiki',
    title: 'Fix the flaky upload test',
    created_at: '2026-01-01T10:00:00.000Z',
    updated_at: '2026-01-01T11:30:00.000Z',
    busy: true,
    executing: true,
    pending_interaction: 'none',
    metadata: { cwd: 'C:/src/kiki' },
    agent_config: { model: '' },
    usage: {
      input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0,
      total_cost_usd: 0, context_tokens: 0, context_limit: 0, turn_count: 0,
    },
    permission_rules: [],
    message_count: 3,
    last_seq: 3,
  };
}

/** The metadata-only catalog row App caches: no `session_count` / `isGit`. */
const workspace: WorkspaceCatalogEntry = {
  id: 'wd_kiki', root: 'C:/src/kiki', name: 'kiki', created_at: '2026-01-01T00:00:00.000Z',
  last_opened_at: '2026-01-01T00:00:00.000Z', pinned: false,
};

beforeAll(() => {
  vi.stubGlobal('navigator', { language: 'en-US' });
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  writeSettings({ sendShortcut: 'enter' });
  listModels.mockReset().mockResolvedValue({ items: [{ id: 'fixture/kiki-pro', provider_id: 'fixture', remote_id: 'kiki-pro', max_context_size: 128000 }] });
  listSessionSkills.mockReset().mockResolvedValue({ skills: [] });
  getSession.mockReset().mockRejectedValue(new Error('not found'));
  getHostId.mockReset().mockResolvedValue('host-example');
});
afterEach(() => {
  act(() => { for (const root of roots.splice(0)) root.unmount(); });
  for (const container of containers.splice(0)) container.remove();
});
afterAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  vi.unstubAllGlobals();
});

type Props = Partial<Parameters<typeof Composer>[0]>;

function Harness({ initial = '', ...props }: Props & { initial?: string }) {
  const [text, setText] = useState(initial);
  return (
    <Composer
      busy={false} disabled={false} value={text} onChange={setText}
      model={undefined} defaultModel={undefined} serverDefaultModel="fixture/kiki-pro"
      modelSource="server-default" agentProfileCatalogMode={{ mode: 'global' }}
      permissionMode="manual" planMode={false} efforts={undefined} effort={undefined}
      attachments={[]} onChangeAttachments={() => {}} onChangeModel={() => {}}
      onChangePermissionMode={() => {}} onChangePlanMode={() => {}} onChangeEffort={() => {}}
      onSend={() => {}}
      {...props}
    />
  );
}

async function settle(): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
}

async function render(props: Props & { initial?: string }, seed?: (client: QueryClient) => void) {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed?.(client);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider>
          <MemoryRouter>
            <Harness {...props} />
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    );
  });
  for (let index = 0; index < 4; index += 1) await settle();
  return container;
}

const seedLists = (client: QueryClient) => {
  client.setQueryData(['sessions', false, undefined], { pages: [{ items: [referenced()], has_more: false }], pageParams: [undefined] });
  // App's directory cache: the metadata-only catalog key, not a full listing.
  client.setQueryData(['workspaces', 'catalog'], { items: [workspace] });
};

const sendButton = (container: HTMLDivElement) => container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!;

async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
}

describe('Composer thread links', () => {
  it('sends a message that starts with /s/<id> without the unknown-command prompt', async () => {
    const onSend = vi.fn();
    const container = await render({ sessionId: 'session_current', onSend, initial: `/s/${REF_ID} what did this thread decide?` }, seedLists);
    await click(sendButton(container));
    await settle();
    expect(container.querySelector('[data-slash-confirm]')).toBeNull();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toMatch(new RegExp(`^/s/${REF_ID} what did this thread decide\\?\\n\\n<thread_refs>`));
  });

  it('still stops a real unknown command for confirmation', async () => {
    const onSend = vi.fn();
    const container = await render({ sessionId: 'session_current', onSend, initial: '/sessionz list' });
    await click(sendButton(container));
    await settle();
    expect(container.querySelector('[data-slash-confirm]')?.textContent).toContain('No command /sessionz');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('attaches the thread context block the model reads, shaped from the cached record', async () => {
    const onSend = vi.fn();
    const container = await render({ sessionId: 'session_current', onSend, initial: `compare with /s/${REF_ID}` }, seedLists);
    await click(sendButton(container));
    await settle();
    expect(onSend.mock.calls[0]?.[0]).toBe(
      `compare with /s/${REF_ID}\n\n<thread_refs>\n` +
        `<thread_ref id="${REF_ID}" host_id="host-example" title="Fix the flaky upload test" workspace="kiki" workspace_id="wd_kiki" ` +
        'cwd="C:/src/kiki" status="running" updated_at="2026-01-01T11:30:00.000Z"/>\n' +
        'The user linked the Kiki threads above. Read one with ThreadRead({ thread: { session_id: "<id>", host_id?, connection_id?, bridge_id?, workspace_id? } }) ' +
        '— pass host_id, connection_id, bridge_id and workspace_id when shown above (workspace_id may be omitted; ThreadRead auto-resolves local or paired remote threads). ' +
        'Only use HistorySearch (scope=session, session_id=<id>) when the thread belongs to this same host and workspace.' +
        ' A <room_ref> is a Kiki room the user linked; when it belongs to this space, read it with RoomRead({ room: "<id>" }) and speak there with ' +
        'ThreadSend({ room: "<id>", content, mentions? }). Cross-space rooms (carrying connection_id or local_home_id) are not directly reachable through local RoomRead or ThreadSend({ room }).\n</thread_refs>',
    );
    // The record came from the cache: no extra fetch.
    expect(getSession).not.toHaveBeenCalled();
    expect(getHostId).toHaveBeenCalledTimes(1);
  });

  it('uses the local alias while the host ID is loading', async () => {
    getHostId.mockReturnValue(new Promise<string>(() => {}));
    const onSend = vi.fn();
    const container = await render({ sessionId: 'session_current', onSend, initial: `/s/${REF_ID}` }, seedLists);
    await click(sendButton(container));
    await settle();
    expect(onSend.mock.calls[0]?.[0]).toContain(`id="${REF_ID}" host_id="local"`);
  });

  it('renders an inline thread token with title and raw link tooltip without duplicating a tray chip', async () => {
    const container = await render({ sessionId: 'session_current', initial: `see /s/${REF_ID} now` }, seedLists);
    expect(container.querySelector('[data-thread-ref-chip]')).toBeNull();
    const token = container.querySelector<HTMLElement>('[data-thread-ref-token]');
    expect(token?.textContent).toBe('Fix the flaky upload test');
    expect(token?.getAttribute('data-ref-kind')).toBe('session');
    expect(token).toBe(container.querySelector('[data-thread-ref-overlay-token]'));
    expect(token?.title).toBe(`Fix the flaky upload test\n/s/${REF_ID}`);
    const input = composerInput(container);
    const afterLink = `see /s/${REF_ID}`.length;
    await act(async () => {
      input.focus();
      input.setSelectionRange(afterLink, afterLink);
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    });
    await settle();
    expect(composerInput(container).value).toBe('see now');
    expect(container.querySelector('[data-thread-ref-token]')).toBeNull();
  });

  it('names a thread workspace from the catalog cache and follows a workspace rename in it', async () => {
    let queryClient: QueryClient | undefined;
    const onSend = vi.fn();
    const container = await render({ sessionId: 'session_current', onSend, initial: `see /s/${REF_ID} now` }, (client) => {
      seedLists(client);
      // A stale full listing under the retired key: the thread ref must ignore it.
      client.setQueryData(['workspaces'], { items: [{ id: 'wd_kiki', name: 'stale-full-list-name' }] });
      queryClient = client;
    });
    await click(sendButton(container));
    await settle();
    expect(onSend.mock.calls[0]?.[0]).toContain('workspace="kiki"');
    expect(onSend.mock.calls[0]?.[0]).not.toContain('stale-full-list-name');

    await act(async () => {
      queryClient!.setQueryData(['workspaces', 'catalog'], { items: [{ ...workspace, name: 'kiki-renamed' }] });
    });
    await settle();
    await act(async () => {
      requestComposerInsert('session_current', `again /s/${REF_ID}`);
    });
    await settle();
    await click(sendButton(container));
    await settle();
    expect(onSend.mock.calls[1]?.[0]).toContain('workspace="kiki-renamed"');
  });

  it('falls back to the short id for a thread it cannot resolve', async () => {
    const container = await render({ sessionId: 'session_current', initial: `/s/${REF_ID}` });
    expect(getSession).toHaveBeenCalledWith(REF_ID);
    const token = container.querySelector<HTMLElement>('[data-thread-ref-token][data-ref-kind="session"]');
    expect(token?.textContent).toBe('@Thread · 0f8e2a4c-1b3…');
  });

  it('keeps the caret when a thread title resolves after the link', async () => {
    let resolveSession!: (session: Session) => void;
    getSession.mockReturnValue(new Promise<Session>((resolve) => { resolveSession = resolve; }));
    const link = `/s/${REF_ID}`;
    const container = await render({ sessionId: 'session_current', initial: `before ${link} after` });
    const node = composerInput(container);
    const cursor = 'before '.length + link.length;
    await act(async () => {
      node.focus();
      node.setSelectionRange(cursor, cursor);
    });
    await act(async () => { resolveSession(referenced()); });
    await settle();
    expect(container.querySelector('.composer-reference')?.textContent).toBe('Fix the flaky upload test');
    expect(node.selectionStart).toBe(cursor);
    expect(node.selectionEnd).toBe(cursor);
  });

  it('deletes a link as one token on Backspace', async () => {
    const draft = `a /s/${REF_ID}`;
    const container = await render({ sessionId: 'session_current', initial: draft }, seedLists);
    const node = composerInput(container);
    node.setSelectionRange(draft.length, draft.length);
    await act(async () => { node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true })); });
    await settle();
    expect(node.value).toBe('a ');
  });

  it('inserts a link at the caret when the sidebar asks this session\'s composer', async () => {
    const container = await render({ sessionId: 'session_current', initial: 'before after' }, seedLists);
    const node = composerInput(container);
    await act(async () => {
      node.focus();
      node.setSelectionRange(7, 7);
    });
    let accepted = false;
    await act(async () => { accepted = requestComposerInsert('session_current', `/s/${REF_ID}`); });
    await settle();
    expect(accepted).toBe(true);
    expect(node.value).toBe(`before /s/${REF_ID} after`);
    expect(requestComposerInsert('session_other', '/s/x')).toBe(false);
  });
});

describe('Composer room links', () => {
  const ROOM_ID = 'release-contract';

  const withRooms = (client: QueryClient, rooms: readonly { id: string; name: string; members: readonly unknown[] }[]) => {
    seedLists(client);
    // The key the sidebar and every room surface share.
    client.setQueryData(['rooms', 'items'], rooms);
  };

  it('recognises a pasted room link as an inline token that rides along as context', async () => {
    const onSend = vi.fn();
    const container = await render({ sessionId: 'session_current', onSend, initial: `what did /rooms/${ROOM_ID} decide` }, (client) => {
      withRooms(client, [{ id: ROOM_ID, name: 'Release contract', members: [{}, {}] }]);
    });
    const token = container.querySelector<HTMLElement>('[data-thread-ref-token][data-ref-kind="room"]');
    expect(token).not.toBeNull();
    expect(token?.textContent).toBe('Release contract');
    expect(token?.title).toBe(`Release contract\n/rooms/${ROOM_ID}`);
    // The raw link stays the user's own text in the draft, never rewritten.
    expect(composerInput(container).value).toContain(`/rooms/${ROOM_ID}`);
    await click(sendButton(container));
    await settle();
    const sent = onSend.mock.calls[0]?.[0] as string;
    expect(sent).toContain(`<room_ref id="${ROOM_ID}" name="Release contract" member_count="2"/>`);
    expect(sent).toContain('read it with RoomRead({ room: "<id>" }) and speak there with ThreadSend({ room: "<id>", content, mentions? }).');
  });

  it('preserves cross-space room metadata instead of attributing remote rooms to the local space', async () => {
    const connId = '11111111-2222-4333-8444-555555555555';
    const onSend = vi.fn();
    const container = await render(
      { sessionId: 'session_current', onSend, initial: `check /p/${connId}/rooms/${ROOM_ID}` },
      (client) => {
        withRooms(client, [{ id: ROOM_ID, name: 'Local collision room', members: [{}] }]);
        client.setQueryData(['remote-connections', 'list', null], [{
          id: connId,
          label: 'Remote Mac',
          enabled: true,
          state: 'online',
          target: { hostId: 'host-remote-mac', homeId: 'home-remote-mac', serverId: 'srv-remote' },
        }]);
      },
    );
    await click(sendButton(container));
    await settle();
    const sent = onSend.mock.calls[0]?.[0] as string;
    expect(sent).toContain(`<room_ref id="${ROOM_ID}" space="Remote Mac" host_id="host-remote-mac" connection_id="${connId}"/>`);
    expect(sent).not.toContain('Local collision room');
  });

  it('links a room and a thread in one draft and keeps them distinct', async () => {
    const onSend = vi.fn();
    const container = await render({ sessionId: 'session_current', onSend, initial: `/rooms/${ROOM_ID} versus /s/${REF_ID}` }, (client) => {
      withRooms(client, [{ id: ROOM_ID, name: 'Release contract', members: [{}] }]);
    });
    const tokens = [...container.querySelectorAll<HTMLElement>('[data-thread-ref-token]')];
    expect(tokens.map((node) => node.getAttribute('data-ref-kind'))).toEqual(['room', 'session']);
    expect(tokens.map((node) => node.textContent)).toEqual(['Release contract', 'Fix the flaky upload test']);
    await click(sendButton(container));
    await settle();
    const sent = onSend.mock.calls[0]?.[0] as string;
    expect(sent).toContain('<room_ref ');
    expect(sent).toContain(`<thread_ref id="${REF_ID}"`);
  });

  it('falls back to a compact room token for an unknown room without blocking the send', async () => {
    const onSend = vi.fn();
    const container = await render({ sessionId: 'session_current', onSend, initial: `look at /rooms/${ROOM_ID}` }, (client) => {
      withRooms(client, []);
    });
    const token = container.querySelector<HTMLElement>('[data-thread-ref-token][data-ref-kind="room"]');
    expect(token?.textContent).toBe('@Room · release-cont…');
    expect(token?.title).toContain(`/rooms/${ROOM_ID}`);
    await click(sendButton(container));
    await settle();
    const sent = onSend.mock.calls[0]?.[0] as string;
    // Only the id is known, and only the id is claimed.
    expect(sent).toContain(`<room_ref id="${ROOM_ID}"/>`);
    expect(sent).not.toContain('name=');
  });

  it('deletes a room link whole with Backspace and removes its inline token', async () => {
    const container = await render({ sessionId: 'session_current', initial: `go /rooms/${ROOM_ID} now` }, (client) => {
      withRooms(client, [{ id: ROOM_ID, name: 'Release contract', members: [{}] }]);
    });
    expect(container.querySelector('[data-thread-ref-token][data-ref-kind="room"]')).not.toBeNull();
    const input = composerInput(container);
    const afterLink = `go /rooms/${ROOM_ID}`.length;
    await act(async () => {
      input.focus();
      input.setSelectionRange(afterLink, afterLink);
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    });
    await settle();
    expect(container.querySelector('[data-thread-ref-token][data-ref-kind="room"]')).toBeNull();
    expect(composerInput(container).value).not.toContain('/rooms/');
  });

  it('leaves an external same-shaped URL as ordinary text', async () => {
    const onSend = vi.fn();
    const container = await render({ sessionId: 'session_current', onSend, initial: 'see https://example.com/rooms/other' }, (client) => {
      withRooms(client, [{ id: ROOM_ID, name: 'Release contract', members: [{}] }]);
    });
    expect(container.querySelector('[data-room-ref-chip]')).toBeNull();
    expect(container.querySelector('[data-thread-ref-backdrop]')).toBeNull();
    await click(sendButton(container));
    await settle();
    expect(onSend.mock.calls[0]?.[0]).toBe('see https://example.com/rooms/other');
  });
});
