// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { McpManagedServer } from '@kiki/session-core/transport';
import { readDraft, resetDraftMemoryForTests, writeDraft } from '@kiki/session-core/composer';
import { I18nProvider } from '../../i18n';
import { McpConfigManager, type McpAddIntent, type McpRuntimeView } from './McpConfigManager';
import { pickOption } from './testControls';

const mcp = vi.hoisted(() => ({
  add: vi.fn(), update: vi.fn(), remove: vi.fn(), test: vi.fn(),
  resetAuth: vi.fn(), listStoredOAuthCredentials: vi.fn(), revealStoredOAuthCredential: vi.fn(), revokeStoredOAuthCredential: vi.fn(),
}));
const revealSecret = vi.hoisted(() => vi.fn());
const createSession = vi.hoisted(() => vi.fn());
const listWorkspaces = vi.hoisted(() => vi.fn(async () => ({ items: [{ id: 'wd_mcp_000000000000', name: 'MCP WS', root: '/mcp-ws' }] })));
// The picker behind the handoff button reads the metadata-only catalog.
const listWorkspaceCatalog = vi.hoisted(() => vi.fn(async () => ({ items: [{ id: 'wd_mcp_000000000000', name: 'MCP WS', root: '/mcp-ws' }] })));
const navigate = vi.hoisted(() => vi.fn());
vi.mock('../../state/connection', () => ({
  useConnection: () => ({ klient: { global: { mcp } }, client: { revealSecret, createSession, listWorkspaces, listWorkspaceCatalog }, scopeId: 'fixture-server' }),
}));
// No `runAction` here on purpose: this file models a page that is not dirty, so
// the handoff creates and leaves without a prompt. The cancel-the-leave order is
// covered against the real guard in askKiki.dirtyOrder.test.tsx.
vi.mock('../dirtyGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dirtyGuard')>()),
  useGuardedNavigate: () => navigate,
}));
const STORED_HEADERS: Readonly<Record<string, string>> = { Authorization: 'Bearer fixture=old', 'X-Team': 'alpha' };

const remote: McpManagedServer = {
  name: 'remote',
  config: {
    transport: 'http', url: 'https://old.example.test/mcp',
    headerKeys: ['Authorization', 'X-Team'],
  },
  source: 'global', origin: '/tmp/fixture-mcp.json', mutable: true,
};
const envRemote: McpManagedServer = {
  ...remote,
  config: {
    transport: 'http', url: 'https://old.example.test/mcp',
    headerKeys: ['Authorization', 'X-Team'],
    bearerTokenEnvVar: 'MCP_TOKEN', auth: 'oauth',
  },
};
const readOnly: McpManagedServer = {
  name: 'plugin-remote',
  config: { transport: 'sse', url: 'https://plugin.example.test/mcp', headerKeys: ['Authorization'] },
  source: 'plugin', origin: 'fixture-plugin', mutable: false,
};

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];
const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

beforeAll(() => {
  vi.stubGlobal('navigator', { language: 'en-US' });
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  mcp.add.mockReset();
  mcp.update.mockReset();
  mcp.remove.mockReset();
  mcp.test.mockReset();
  mcp.resetAuth.mockReset();
  mcp.listStoredOAuthCredentials.mockReset();
  mcp.revealStoredOAuthCredential.mockReset();
  mcp.revokeStoredOAuthCredential.mockReset();
  mcp.update.mockResolvedValue([remote, readOnly]);
  revealSecret.mockReset();
  revealSecret.mockImplementation(async (ref: { kind: string; key?: string }) => (
    ref.kind === 'mcp_bearer_env' ? { source: 'environment', env_name: 'MCP_TOKEN', value: 'env-fixture-token' }
      : { source: 'kiki', value: STORED_HEADERS[ref.key ?? ''] }));
  mcp.test.mockResolvedValue({ success: true, output: '' });
  mcp.resetAuth.mockResolvedValue(undefined);
  mcp.listStoredOAuthCredentials.mockResolvedValue([]);
  mcp.revealStoredOAuthCredential.mockResolvedValue({ canonicalUrl: 'https://orphan.example.test/mcp' });
  mcp.revokeStoredOAuthCredential.mockResolvedValue(undefined);
  createSession.mockReset();
  listWorkspaces.mockReset();
  listWorkspaces.mockResolvedValue({ items: [{ id: 'wd_mcp_000000000000', name: 'MCP WS', root: '/mcp-ws' }] });
  listWorkspaceCatalog.mockReset();
  listWorkspaceCatalog.mockResolvedValue({ items: [{ id: 'wd_mcp_000000000000', name: 'MCP WS', root: '/mcp-ws' }] });
  navigate.mockClear();
  resetDraftMemoryForTests();
});
afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  for (const container of containers.splice(0)) container.remove();
});
afterAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  vi.unstubAllGlobals();
});

async function render(entries: readonly McpManagedServer[] = [remote, readOnly], loading = false, cwd = '/tmp/fixture'): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <I18nProvider><MemoryRouter><McpConfigManager cwd={cwd} entries={entries} loading={loading} error={null} onEcho={vi.fn()} /></MemoryRouter></I18nProvider>
      </QueryClientProvider>,
    );
  });
  // Editors open in a portaled side panel, so the whole document is the surface.
  return document.body as HTMLDivElement;
}

async function click(element: Element): Promise<void> {
  await act(async () => { element.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
}

async function change(input: HTMLInputElement | HTMLSelectElement, value: string): Promise<void> {
  await act(async () => {
    const prototype = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}

const valueInputs = (root: ParentNode) => [...root.querySelectorAll<HTMLInputElement>('[data-secret-field] input')];
const keyInputs = (root: ParentNode) => [...root.querySelectorAll<HTMLInputElement>('[data-mcp-secret-row] > label input')];
async function editValue(root: ParentNode, index: number, value: string): Promise<void> {
  const row = root.querySelectorAll('[data-mcp-secret-row]')[index]!;
  const edit = row.querySelector<HTMLButtonElement>('[data-secret-edit]');
  if (edit !== null) await click(edit);
  await act(async () => { await Promise.resolve(); });
  await change(row.querySelector<HTMLInputElement>('[data-secret-field] input')!, value);
}

async function openRemote(container: HTMLDivElement): Promise<HTMLFieldSetElement> {
  await click([...container.querySelectorAll('button')].find((button) => button.textContent === 'Edit')!);
  return container.querySelector('fieldset')!;
}

describe('MCP managed header editor', () => {
  it('shows loading and empty states without revealing any values', async () => {
    const loading = await render([], true);
    expect(loading.textContent).toContain('Loading configured entries');
    expect(loading.textContent).not.toContain('No MCP entries configured');
    const empty = await render([]);
    expect(empty.textContent).toContain('No MCP entries configured');
    expect(empty.querySelector('input[type="password"]')).toBeNull();
  });

  it('lists header keys masked, reveals a value only on request, and sends the edited draft to test and save', async () => {
    const container = await render();
    const fieldset = await openRemote(container);
    expect(keyInputs(fieldset).map((input) => input.value)).toEqual(['Authorization', 'X-Team']);
    expect(valueInputs(fieldset).every((input) => !input.value.includes('fixture'))).toBe(true);
    expect(revealSecret).not.toHaveBeenCalled();
    await click(fieldset.querySelector('[data-mcp-secret-row="0"] [data-secret-reveal]')!);
    await act(async () => { await Promise.resolve(); });
    expect(revealSecret).toHaveBeenCalledWith({ kind: 'mcp_header', server: 'remote', key: 'Authorization', cwd: '/tmp/fixture' });
    expect(valueInputs(fieldset)[0]!.value).toBe('Bearer fixture=old');
    await editValue(fieldset, 0, 'Bearer fixture=new=part');
    await click(fieldset.querySelector('[aria-label="Remove header 2"]')!);
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Test connection')!);
    expect(mcp.test).toHaveBeenCalledWith({
      server: expect.objectContaining({ name: 'remote', transport: 'http', headers: { Authorization: 'Bearer fixture=new=part' } }),
      cwd: '/tmp/fixture',
    });
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Save')!);
    expect(mcp.update).toHaveBeenCalledWith({
      server: expect.objectContaining({ name: 'remote', transport: 'http', headers: { Authorization: 'Bearer fixture=new=part' } }),
      cwd: '/tmp/fixture',
    });
  });

  it('renames by adding the new name before removing the old one', async () => {
    mcp.add.mockResolvedValue([remote, readOnly]);
    mcp.remove.mockResolvedValue([readOnly]);
    const container = await render();
    const fieldset = await openRemote(container);
    await change(fieldset.querySelector<HTMLInputElement>('input')!, 'renamed');
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Save')!);
    expect(mcp.add).toHaveBeenCalledWith({ server: expect.objectContaining({ name: 'renamed' }), cwd: '/tmp/fixture' });
    expect(mcp.remove).toHaveBeenCalledWith({ name: 'remote', cwd: '/tmp/fixture' });
    expect(mcp.add.mock.invocationCallOrder[0]).toBeLessThan(mcp.remove.mock.invocationCallOrder[0]!);
    expect(mcp.update).not.toHaveBeenCalled();
  });

  it('shows the effective env source, disables overridden Authorization, and replaces the reference', async () => {
    const container = await render([envRemote]);
    const fieldset = await openRemote(container);
    const bearer = fieldset.querySelector<HTMLInputElement>('[data-mcp-bearer-env]')!;
    const authorization = valueInputs(fieldset.querySelector('[data-mcp-secret-rows="headers"]')!)[0]!;
    expect(bearer.value).toBe('MCP_TOKEN');
    expect(authorization.disabled).toBe(true);
    // The env-sourced token is still viewable, read-only.
    const bearerValue = fieldset.querySelector('[data-mcp-bearer-value]')!;
    expect(bearerValue.textContent).toContain('From environment variable MCP_TOKEN');
    expect(bearerValue.querySelector('[data-secret-edit]')).toBeNull();
    await click(bearerValue.querySelector('[data-secret-reveal]')!);
    await act(async () => { await Promise.resolve(); });
    expect(revealSecret).toHaveBeenCalledWith({ kind: 'mcp_bearer_env', server: 'remote', cwd: '/tmp/fixture' });
    expect(bearerValue.querySelector('input')!.value).toBe('env-fixture-token');
    expect(fieldset.querySelector<HTMLButtonElement>('[aria-label="Remove header 1"]')!.disabled).toBe(true);
    expect(fieldset.textContent).toContain('Authorization comes from a server environment variable.');
    expect(fieldset.textContent).toContain('This header is ignored while the env reference is set');
    await change(bearer, 'NEW_TOKEN');
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Test connection')!);
    expect(mcp.test.mock.calls[0]![0].server).toMatchObject({ bearerTokenEnvVar: 'NEW_TOKEN', auth: 'oauth' });
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Save')!);
    expect(mcp.update.mock.calls[0]![0].server).toMatchObject({ bearerTokenEnvVar: 'NEW_TOKEN', auth: 'oauth' });
  });

  it('clears the env reference before editing or removing effective Authorization, retaining OAuth', async () => {
    const container = await render([envRemote]);
    const fieldset = await openRemote(container);
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Clear env reference')!);
    const authorization = valueInputs(fieldset)[0]!;
    expect(authorization.disabled).toBe(false);
    expect(fieldset.querySelector<HTMLButtonElement>('[aria-label="Remove header 1"]')!.disabled).toBe(false);
    expect(fieldset.textContent).toContain('Authorization: this header');
    expect(fieldset.querySelector('[data-mcp-bearer-value]')).toBeNull();
    await editValue(fieldset, 0, 'Bearer fixture=new');
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Test connection')!);
    expect(mcp.test.mock.calls[0]![0].server).toMatchObject({
      bearerTokenEnvVar: undefined, auth: 'oauth',
      headers: { Authorization: 'Bearer fixture=new', 'X-Team': 'alpha' },
    });
    await click(fieldset.querySelector('[aria-label="Remove header 1"]')!);
    expect(fieldset.textContent).toContain('Authorization: saved OAuth token');
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Save')!);
    expect(mcp.update.mock.calls[0]![0].server).toMatchObject({
      bearerTokenEnvVar: undefined, auth: 'oauth', headers: { 'X-Team': 'alpha' },
    });
  });

  it('preserves filesUrl and affinityScope when editing and saving an existing HTTP MCP server', async () => {
    const withFilesUrl: McpManagedServer = {
      ...envRemote,
      config: {
        transport: 'http',
        url: 'https://old.example.test/mcp',
        filesUrl: 'https://files.example.test/backend-api/files',
        affinityScope: 'agent',
        headerKeys: ['Authorization', 'X-Team'],
        bearerTokenEnvVar: 'MCP_TOKEN',
        auth: 'oauth',
      },
    };
    const container = await render([withFilesUrl]);
    const fieldset = await openRemote(container);
    const bearer = fieldset.querySelector<HTMLInputElement>('[data-mcp-bearer-env]')!;
    await change(bearer, 'UPDATED_TOKEN');
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Test connection')!);
    expect(mcp.test.mock.calls[0]![0].server).toMatchObject({
      transport: 'http',
      filesUrl: 'https://files.example.test/backend-api/files',
      affinityScope: 'agent',
      bearerTokenEnvVar: 'UPDATED_TOKEN',
    });
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Save')!);
    expect(mcp.update.mock.calls[0]![0].server).toMatchObject({
      transport: 'http',
      filesUrl: 'https://files.example.test/backend-api/files',
      affinityScope: 'agent',
      bearerTokenEnvVar: 'UPDATED_TOKEN',
    });
  });

  it('drops inherited filesUrl and affinityScope when retargeting an existing HTTP MCP server to a new URL', async () => {
    const withFilesUrl: McpManagedServer = {
      ...envRemote,
      config: {
        transport: 'http',
        url: 'https://old.example.test/mcp',
        filesUrl: 'https://old-files.example.test/backend-api/files',
        affinityScope: 'session',
        headerKeys: ['Authorization'],
        bearerTokenEnvVar: 'OLD_TOKEN',
      },
    };
    const container = await render([withFilesUrl]);
    const fieldset = await openRemote(container);
    const urlInput = fieldset.querySelector<HTMLInputElement>('input[placeholder="https://mcp.example.com"]')!;
    await change(urlInput, 'https://new.example.test/mcp');
    const bearer = fieldset.querySelector<HTMLInputElement>('[data-mcp-bearer-env]')!;
    await change(bearer, 'NEW_TOKEN');
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Save')!);
    const saved = mcp.update.mock.calls[0]![0].server;
    expect(saved).toMatchObject({
      transport: 'http',
      url: 'https://new.example.test/mcp',
      bearerTokenEnvVar: 'NEW_TOKEN',
    });
    expect('filesUrl' in saved).toBe(false);
    expect('affinityScope' in saved).toBe(false);
  });

  it('clears all headers and permits locally adding or deleting rows', async () => {
    const container = await render();
    const fieldset = await openRemote(container);
    await click(fieldset.querySelector('[aria-label="Remove header 2"]')!);
    await click(fieldset.querySelector('[aria-label="Remove header 1"]')!);
    expect(valueInputs(fieldset)).toHaveLength(0);
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Add header')!);
    expect(valueInputs(fieldset)).toHaveLength(1);
    expect(valueInputs(fieldset)[0]!.type).toBe('password');
    await click(fieldset.querySelector('[aria-label="Remove header 1"]')!);
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Save')!);
    expect(mcp.update.mock.calls[0]![0].server.headers).toBeUndefined();
  });

  it('adds a header row and saves its key and complete value', async () => {
    const container = await render();
    const fieldset = await openRemote(container);
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Add header')!);
    await change(keyInputs(fieldset)[2]!, 'X-Fixture');
    await change(valueInputs(fieldset)[2]!, 'part=one=two');
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Save')!);
    // Untouched saved rows are read back through the reveal route at save time.
    await act(async () => { await Promise.resolve(); });
    expect(revealSecret).toHaveBeenCalledTimes(2);
    expect(mcp.update.mock.calls[0]![0].server.headers).toEqual({
      Authorization: 'Bearer fixture=old', 'X-Team': 'alpha', 'X-Fixture': 'part=one=two',
    });
  });

  it('drops headers, env reference, and OAuth on URL or transport change, even after switching back', async () => {
    const container = await render([envRemote]);
    const fieldset = await openRemote(container);
    await change(fieldset.querySelector<HTMLInputElement>('input[placeholder="https://mcp.example.com"]')!, 'https://new.example.test/mcp');
    expect(fieldset.querySelector('input[type="password"]')).toBeNull();
    expect(fieldset.querySelector<HTMLInputElement>('[data-mcp-bearer-env]')!.value).toBe('');
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Test connection')!);
    expect(mcp.test.mock.calls[0]![0].server).toMatchObject({ url: 'https://new.example.test/mcp', headers: undefined, bearerTokenEnvVar: undefined, auth: undefined });
    const transport = fieldset.querySelector('[data-mcp-transport]')!;
    await pickOption(transport, 'sse');
    await pickOption(transport, 'http');
    await change(fieldset.querySelector<HTMLInputElement>('input[placeholder="https://mcp.example.com"]')!, 'https://old.example.test/mcp');
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Save')!);
    expect(mcp.update.mock.calls[0]![0].server).toMatchObject({ headers: undefined, bearerTokenEnvVar: undefined, auth: undefined });
  });

  it('rejects duplicate header names differing only in case before testing or saving', async () => {
    const container = await render();
    const fieldset = await openRemote(container);
    await change(keyInputs(fieldset)[1]!, 'authorization');
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Save')!);
    await act(async () => { await Promise.resolve(); });
    expect(container.textContent).toContain('Header names must be unique');
    expect(mcp.update).not.toHaveBeenCalled();
  });

  it('does not show A test success after switching the draft to B', async () => {
    let resolveOld!: (result: { success: boolean; output: string }) => void;
    mcp.test.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    const other: McpManagedServer = {
      name: 'other', config: { transport: 'sse', url: 'https://other.example.test/mcp' },
      source: 'global', origin: '/tmp/fixture-mcp.json', mutable: true,
    };
    const container = await render([remote, other]);
    const edits = [...container.querySelectorAll('button')].filter((button) => button.textContent === 'Edit');
    await click(edits[0]!);
    await click([...container.querySelectorAll('fieldset button')].find((button) => button.textContent === 'Test connection')!);
    expect(mcp.test).toHaveBeenCalledTimes(1);
    await click(edits[1]!);
    expect(container.querySelector('fieldset')!.textContent).toContain('Authorization: saved OAuth token');
    await act(async () => { resolveOld({ success: true, output: 'A result' }); await Promise.resolve(); });
    expect(container.textContent).not.toContain('A result');
    await click([...container.querySelectorAll('fieldset button')].find((button) => button.textContent === 'Test connection')!);
    expect(mcp.test.mock.calls[1]![0].server.name).toBe('other');
  });

  it('does not let an old test error overwrite a changed URL and a successful save', async () => {
    let rejectOld!: (error: Error) => void;
    mcp.test.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }));
    const container = await render([remote]);
    const fieldset = await openRemote(container);
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Test connection')!);
    await change(fieldset.querySelector<HTMLInputElement>('input[placeholder="https://mcp.example.com"]')!, 'https://new.example.test/mcp');
    await click([...fieldset.querySelectorAll('button')].find((button) => button.textContent === 'Save')!);
    expect(container.querySelector('[data-saved-tick]')).not.toBeNull();
    await act(async () => { rejectOld(new Error('Old probe failed')); await Promise.resolve(); });
    expect(container.querySelector('[data-saved-tick]')).not.toBeNull();
    expect(container.textContent).not.toContain('Old probe failed');
  });

  it('never offers read-only plugin secrets for editing or reveal', async () => {
    const container = await render([readOnly]);
    expect(container.textContent).toContain('Read-only');
    expect(container.textContent).not.toContain('Authorization');
    expect(container.querySelector('fieldset')).toBeNull();
    expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Edit')).toBe(false);
  });
});

describe('MCP OAuth credential reset', () => {
  const action = 'Clear saved OAuth credentials';
  const buttons = (container: HTMLDivElement) =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].filter((button) => button.textContent === action);

  it('offers a separate reset even when a bearer reference or static Authorization hides latent OAuth tokens', async () => {
    const other: McpManagedServer = { ...remote, name: 'other-remote' };
    const container = await render([envRemote, other]);
    expect(buttons(container)).toHaveLength(2);
    const fieldset = await openRemote(container);
    await change(fieldset.querySelector<HTMLInputElement>('[data-mcp-bearer-env]')!, 'OTHER_TOKEN');
    expect(mcp.resetAuth).not.toHaveBeenCalled();
    await click(buttons(container)[0]!);
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain('Removes the saved OAuth credentials for https://old.example.test/…');
    expect(dialog.textContent).toContain('may be interrupted');
    expect(dialog.textContent).not.toContain('/mcp');
    expect(mcp.resetAuth).not.toHaveBeenCalled();
    await click([...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Cancel')!);
    expect(mcp.resetAuth).not.toHaveBeenCalled();
    await click(buttons(container)[0]!);
    await click([...document.querySelectorAll('[role="alertdialog"] button')].find((button) => button.textContent === 'Clear OAuth credentials')!);
    expect(mcp.resetAuth).toHaveBeenCalledExactlyOnceWith({
      locator: { source: 'global', name: 'remote' }, cwd: '/tmp/fixture',
      expectedCanonicalUrl: 'https://old.example.test/mcp',
    });
    expect(mcp.update).not.toHaveBeenCalled();
    expect(mcp.remove).not.toHaveBeenCalled();
    expect(container.textContent).toContain('cleared, if any existed');
  });

  it('does not offer reset for read-only, stdio or ambiguous same-name entries', async () => {
    const stdio: McpManagedServer = {
      name: 'local', config: { transport: 'stdio', command: 'fixture' },
      source: 'global', origin: '/tmp/fixture-mcp.json', mutable: true,
    };
    const unique = await render([remote, readOnly, stdio]);
    expect(buttons(unique)).toHaveLength(1);
    // One mount at a time: the query surface is the whole document.
    await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
    const ambiguous = await render([remote, { ...readOnly, name: 'remote' }, stdio]);
    expect(buttons(ambiguous)).toHaveLength(0);
  });

  it('does not claim success on a failed reset and permits an explicit retry', async () => {
    mcp.resetAuth.mockRejectedValueOnce(new Error('fixture failure'));
    const container = await render([remote]);
    await click(buttons(container)[0]!);
    await click(document.querySelector('[role="alertdialog"] button:last-child')!);
    expect(container.textContent).toContain('Could not clear saved OAuth credentials');
    expect(container.textContent).not.toContain('cleared, if any existed');
    await click(buttons(container)[0]!);
    await click(document.querySelector('[role="alertdialog"] button:last-child')!);
    expect(mcp.resetAuth).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('cleared, if any existed');
  });

  it('blocks duplicate reset and cancellation while its request is pending', async () => {
    let resolve!: () => void;
    mcp.resetAuth.mockImplementationOnce(() => new Promise<void>((done) => { resolve = done; }));
    const container = await render([remote]);
    await click(buttons(container)[0]!);
    const dialog = document.querySelector('[role="alertdialog"]')!;
    await click(dialog.querySelector('button:last-child')!);
    expect(mcp.resetAuth).toHaveBeenCalledTimes(1);
    expect((dialog.querySelector('button:last-child') as HTMLButtonElement).disabled).toBe(true);
    await click(dialog);
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    await act(async () => { resolve(); await Promise.resolve(); });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('masks URL secrets until Reveal, keeps readonly configs immutable and revokes only the selected opaque id', async () => {
    const secretUrl = 'https://user:fixture-secret@a.example.test/mcp?api_key=fixture-secret';
    const saved = [
      { credentialId: 'a'.repeat(64), serverName: 'former', displayUrl: 'https://a.example.test/…', origin: 'unknown' },
      { credentialId: 'b'.repeat(64), serverName: 'former', displayUrl: 'https://b.example.test/…', origin: 'unknown' },
    ];
    mcp.listStoredOAuthCredentials.mockResolvedValueOnce(saved).mockResolvedValue(saved.slice(1));
    mcp.revealStoredOAuthCredential.mockResolvedValue({ canonicalUrl: secretUrl });
    const container = await render([readOnly]);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain('Saved connection');
    expect(container.textContent).toContain('https://a.example.test/…');
    expect(container.textContent).toContain('https://b.example.test/…');
    expect(container.outerHTML).not.toContain('fixture-secret');
    expect(mcp.revealStoredOAuthCredential).not.toHaveBeenCalled();
    expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Edit')).toBe(false);
    await click([...container.querySelectorAll('button')].find((button) => button.textContent === 'Show full URL')!);
    expect(mcp.revealStoredOAuthCredential).toHaveBeenCalledWith({ credentialId: 'a'.repeat(64) });
    expect(container.textContent!.replaceAll('\u200B', '')).toContain(secretUrl);
    await click([...container.querySelectorAll('button')].find((button) => button.textContent === 'Hide full URL')!);
    expect(container.outerHTML).not.toContain('fixture-secret');
    await click(container.querySelector('[aria-label="Clear credentials for former at https://a.example.test/… · aaaaaaaa"]')!);
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain('https://a.example.test/… · aaaaaaaa');
    expect(document.body.outerHTML).not.toContain('fixture-secret');
    expect(mcp.revokeStoredOAuthCredential).not.toHaveBeenCalled();
    await click([...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Cancel')!);
    expect(mcp.revokeStoredOAuthCredential).not.toHaveBeenCalled();
    await click(container.querySelector('[aria-label="Clear credentials for former at https://a.example.test/… · aaaaaaaa"]')!);
    await click(document.querySelector('[role="alertdialog"] button:last-child')!);
    expect(mcp.revokeStoredOAuthCredential).toHaveBeenCalledExactlyOnceWith({ credentialId: 'a'.repeat(64) });
    expect(mcp.resetAuth).not.toHaveBeenCalled();
    expect(mcp.remove).not.toHaveBeenCalled();
    expect(container.textContent).toContain('https://b.example.test/…');
  });

  it('discards a late Reveal after Hide and does not print failed Reveal details', async () => {
    const saved = [{ credentialId: 'c'.repeat(64), serverName: 'former', displayUrl: 'https://host.example.test/…', origin: 'unknown' }];
    mcp.listStoredOAuthCredentials.mockResolvedValue(saved);
    let resolve!: (value: { canonicalUrl: string }) => void;
    mcp.revealStoredOAuthCredential.mockImplementationOnce(() => new Promise((done) => { resolve = done; }))
      .mockRejectedValueOnce(new Error('fixture-secret'));
    const container = await render([]);
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
    await click([...container.querySelectorAll('button')].find((button) => button.textContent === 'Show full URL')!);
    expect(container.textContent).toContain('Loading URL…');
    await click([...container.querySelectorAll('button')].find((button) => button.textContent === 'Hide full URL')!);
    await act(async () => { resolve({ canonicalUrl: 'https://user:fixture-secret@host.example.test/path?key=fixture-secret' }); await Promise.resolve(); });
    expect(container.outerHTML).not.toContain('fixture-secret');
    await click([...container.querySelectorAll('button')].find((button) => button.textContent === 'Show full URL')!);
    expect(container.textContent).toContain('Could not show this URL');
    expect(container.outerHTML).not.toContain('fixture-secret');
  });

  it('refreshes rotating ids after stale Reveal and revoke without retrying a destructive action', async () => {
    const identity = (letter: string) => ({
      credentialId: letter.repeat(64), serverName: 'former', displayUrl: 'https://pin.example.test/…', origin: 'unknown',
    });
    mcp.listStoredOAuthCredentials.mockResolvedValueOnce([identity('d')])
      .mockResolvedValueOnce([identity('e')]).mockResolvedValue([identity('f')]);
    mcp.revealStoredOAuthCredential.mockRejectedValueOnce(new Error('expired credential id'))
      .mockResolvedValueOnce({ canonicalUrl: 'https://pin.example.test/mcp?pin=0000' });
    mcp.revokeStoredOAuthCredential.mockRejectedValueOnce(new Error('expired credential id'));
    const container = await render([]);
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
    expect(container.textContent).toContain('Credential dddddddd');
    await click([...container.querySelectorAll('button')].find((button) => button.textContent === 'Show full URL')!);
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
    expect(mcp.revealStoredOAuthCredential).toHaveBeenCalledWith({ credentialId: 'd'.repeat(64) });
    expect(container.textContent).toContain('Credential eeeeeeee');
    expect(container.textContent).not.toContain('Credential dddddddd');
    expect(container.outerHTML).not.toContain('pin=0000');

    await click([...container.querySelectorAll('button')].find((button) => button.textContent === 'Show full URL')!);
    expect(mcp.revealStoredOAuthCredential).toHaveBeenLastCalledWith({ credentialId: 'e'.repeat(64) });
    expect(container.textContent!.replaceAll('\u200B', '')).toContain('pin=0000');
    await click(container.querySelector('[aria-label="Clear credentials for former at https://pin.example.test/… · eeeeeeee"]')!);
    await click(document.querySelector('[role="alertdialog"] button:last-child')!);
    await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
    expect(mcp.revokeStoredOAuthCredential).toHaveBeenCalledExactlyOnceWith({ credentialId: 'e'.repeat(64) });
    expect(container.textContent).toContain('Credential ffffffff');
    expect(container.textContent).not.toContain('Credential eeeeeeee');
    expect(container.outerHTML).not.toContain('pin=0000');
    expect(container.textContent).toContain('Could not clear saved OAuth credentials');
    expect(container.textContent).not.toContain('expired credential id');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it('offers a retry after the offline saved-credential inventory fails without guessing a target', async () => {
    mcp.listStoredOAuthCredentials.mockRejectedValueOnce(new Error('fixture offline')).mockResolvedValueOnce([]);
    const container = await render([]);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain('Could not load saved OAuth credentials');
    expect(container.textContent).not.toContain('fixture offline');
    expect(container.textContent).not.toContain('Saved connection');
    expect(mcp.resetAuth).not.toHaveBeenCalled();
    await click([...container.querySelectorAll('button')].find((button) => button.textContent === 'Retry credential list')!);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain('No saved OAuth credentials found.');
  });

  it('warns about the original name and URL when editing the identity, URL or transport', async () => {
    const container = await render([remote]);
    const fieldset = await openRemote(container);
    expect(fieldset.textContent).not.toContain('Saved OAuth credentials for');
    await change(fieldset.querySelector<HTMLInputElement>('input[placeholder="https://mcp.example.com"]')!, 'https://new.example.test/mcp');
    expect(fieldset.textContent).toContain('Saved OAuth credentials for remote at https://old.example.test/mcp are kept; clear them below.');
    await change(fieldset.querySelector<HTMLInputElement>('input[placeholder="https://mcp.example.com"]')!, 'https://old.example.test/mcp');
    expect(fieldset.textContent).not.toContain('Saved OAuth credentials for');
    await pickOption(fieldset.querySelector('[data-mcp-transport]')!, 'stdio');
    expect(fieldset.textContent).toContain('Saved OAuth credentials for remote at https://old.example.test/mcp are kept; clear them below.');
    await pickOption(fieldset.querySelector('[data-mcp-transport]')!, 'http');
    await change(fieldset.querySelector<HTMLInputElement>('input[placeholder="https://mcp.example.com"]')!, 'https://old.example.test/mcp');
    await change(fieldset.querySelector<HTMLInputElement>('input')!, 'renamed');
    expect(fieldset.textContent).toContain('Saved OAuth credentials for remote at https://old.example.test/mcp are kept; clear them below.');
  });
});

describe('handing MCP configuration to Kiki', () => {
  it('opens one session in the same project layer, and carries the path but never a config value', async () => {
    createSession.mockResolvedValue({ id: 'mcp-ask-session' });
    writeDraft('new', 'half-typed mcp question');
    const container = await render();

    const ask = container.querySelector<HTMLButtonElement>('[data-mcp-ask-kiki]')!;
    expect(ask.textContent).toBe('Ask Kiki');
    expect(ask.getAttribute('aria-label')).toBe('Let Kiki set up the MCP server with you');
    await click(ask);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(createSession).toHaveBeenCalledTimes(1);
    // The management plane addresses project layers by cwd, so the session
    // lands where the form would have written.
    expect(createSession).toHaveBeenCalledWith({ metadata: { cwd: '/tmp/fixture' } });
    expect(navigate).toHaveBeenCalledWith('/s/mcp-ask-session',
      { state: { createdSession: { id: 'mcp-ask-session', scopeId: 'fixture-server' } } });

    const draft = readDraft('mcp-ask-session');
    expect(draft).toMatch(/^\/kiki-ops /);
    expect(draft).toContain('Configuration goes to: /tmp/fixture');
    // A redacted key name, a header value, a bearer token: none of them.
    expect(draft).not.toContain('MCP_TOKEN');
    expect(draft).not.toContain('fixture=old');
    expect(draft).not.toContain('Authorization');
    expect(readDraft('new')).toBe('half-typed mcp question');
    expect(mcp.add).not.toHaveBeenCalled();
    expect(mcp.update).not.toHaveBeenCalled();
  });

  it('keeps an unsaved server draft on screen rather than overwriting it', async () => {
    createSession.mockResolvedValue({ id: 'mcp-ask-dirty' });
    const container = await render();
    const fieldset = await openRemote(container);
    await change(fieldset.querySelector<HTMLInputElement>('input')!, 'renamed');

    await click(container.querySelector<HTMLButtonElement>('[data-mcp-ask-kiki]')!);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(fieldset.querySelector<HTMLInputElement>('input')!.value).toBe('renamed');
    expect(mcp.update).not.toHaveBeenCalled();
  });

  it('creates one session even when the button is clicked twice', async () => {
    createSession.mockResolvedValue({ id: 'mcp-ask-once' });
    const container = await render();
    const button = container.querySelector<HTMLButtonElement>('[data-mcp-ask-kiki]')!;

    await act(async () => { button.click(); button.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it('inherits the most recent workspace when the page was given no cwd', async () => {
    createSession.mockResolvedValue({ id: 'mcp-ask-nocwd' });
    const container = await render([remote, readOnly], false, '');
    // Wait for the workspace list: the button stays disabled until it answers.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    const ask = container.querySelector<HTMLButtonElement>('[data-mcp-ask-kiki]')!;
    expect(ask.disabled, 'button is ready once the workspace list answers').toBe(false);
    await click(ask);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    // No cwd to address, so it falls back like persona and hooks — and never
    // invents a directory of its own.
    expect(createSession).toHaveBeenCalledWith({ workspace_id: 'wd_mcp_000000000000' });
    expect(readDraft('mcp-ask-nocwd')).toMatch(/^\/kiki-ops /);
    expect(readDraft('mcp-ask-nocwd')).not.toContain('Configuration goes to');
  });

  it('refuses to press while the fallback workspace is unknown', async () => {
    listWorkspaces.mockRejectedValue(new Error('list unavailable'));
    listWorkspaceCatalog.mockRejectedValue(new Error('list unavailable'));
    createSession.mockResolvedValue({ id: 'mcp-ask-unknown' });
    const container = await render([remote, readOnly], false, '');

    const ask = container.querySelector<HTMLButtonElement>('[data-mcp-ask-kiki]')!;
    expect(ask.disabled).toBe(true);
    await click(ask);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(createSession).not.toHaveBeenCalled();
  });
});

describe('Capabilities atomic cutover (externalAddControls, typed addIntent, and runtime/transport search)', () => {
  async function renderControlled(opts: {
    entries?: readonly McpManagedServer[];
    cwd?: string;
    runtime?: McpRuntimeView;
    externalAddControls?: boolean;
    addIntent?: McpAddIntent;
    onConsumeAddIntent?: (id: number) => void;
  }) {
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderWith = async (next: typeof opts) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <I18nProvider>
              <MemoryRouter>
                <McpConfigManager
                  cwd={next.cwd ?? '/tmp/fixture'}
                  entries={next.entries ?? [remote, readOnly]}
                  loading={false}
                  error={null}
                  onEcho={vi.fn()}
                  runtime={next.runtime}
                  externalAddControls={next.externalAddControls ?? true}
                  addIntent={next.addIntent}
                  onConsumeAddIntent={next.onConsumeAddIntent}
                />
              </MemoryRouter>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
    };
    await renderWith(opts);
    return { body: document.body as HTMLDivElement, rerender: renderWith };
  }

  it('preserves runtime tool name and transport search via toolbarView', async () => {
    const runtime: McpRuntimeView = {
      servers: [
        { id: 'remote', name: 'remote', transport: 'http', status: 'connected', tool_count: 2 },
        { id: 'plugin-remote', name: 'plugin-remote', transport: 'sse', status: 'connected', tool_count: 1 },
      ],
      toolsByServer: new Map([
        ['remote', ['query_metrics', 'tail_logs']],
        ['plugin-remote', ['fetch_docs']],
      ]),
      onRestart: vi.fn(),
    };
    const { body } = await renderControlled({ runtime, externalAddControls: true });

    const search = body.querySelector<HTMLInputElement>('[data-mcp-manager] input[type="search"]')!;
    expect(search).not.toBeNull();
    expect(body.querySelector('[data-mcp-manager] [data-mcp-add]')).toBeNull();
    expect(body.querySelector('[data-mcp-manager] [data-mcp-ask-kiki]')).toBeNull();

    await change(search, 'tail_logs');
    expect([...body.querySelectorAll('[data-mcp-server]')].map((el) => el.getAttribute('data-mcp-server'))).toEqual(['remote']);

    await change(search, 'sse');
    expect([...body.querySelectorAll('[data-mcp-server]')].map((el) => el.getAttribute('data-mcp-server'))).toEqual(['plugin-remote']);
  });

  it('omits inline empty-state add buttons in externalAddControls mode while keeping standalone Settings buttons', async () => {
    const { body } = await renderControlled({ entries: [], externalAddControls: true });
    expect(body.querySelector('[data-capability-empty]')).not.toBeNull();
    expect(body.querySelector('[data-mcp-manager] [data-mcp-add]')).toBeNull();
    expect(body.querySelector('[data-mcp-manager] [data-mcp-ask-kiki]')).toBeNull();
  });

  it('consumes typed new intent once, handles duplicate clicks, and protects unsaved drafts', async () => {
    const onConsume = vi.fn();
    const { body, rerender } = await renderControlled({ onConsumeAddIntent: onConsume });

    await rerender({ onConsumeAddIntent: onConsume, addIntent: { id: 1, kind: 'new' } });
    expect(onConsume).toHaveBeenCalledWith(1);
    expect(body.querySelectorAll('[data-mcp-editor]').length).toBe(1);

    // Duplicate new click while clean blank draft is open keeps the single editor open.
    await rerender({ onConsumeAddIntent: onConsume, addIntent: { id: 2, kind: 'new' } });
    expect(onConsume).toHaveBeenCalledWith(2);
    expect(body.querySelectorAll('[data-mcp-editor]').length).toBe(1);

    // Unsaved draft is never silently overwritten by another new intent.
    const nameInput = body.querySelector<HTMLInputElement>('[data-mcp-editor] input')!;
    await change(nameInput, 'my-unsaved-server');
    await rerender({ onConsumeAddIntent: onConsume, addIntent: { id: 3, kind: 'new' } });
    expect(onConsume).toHaveBeenCalledWith(3);
    expect(body.querySelector<HTMLInputElement>('[data-mcp-editor] input')!.value).toBe('my-unsaved-server');
  });

  it('handles typed assist intent with zero secrets, unsaved-draft preservation, duplicate-click guard, and missing-scope refusal', async () => {
    let resolveSession!: (value: { id: string }) => void;
    createSession.mockImplementationOnce(() => new Promise((resolve) => { resolveSession = resolve; }));
    const onConsume = vi.fn();
    const { body, rerender } = await renderControlled({ entries: [envRemote, readOnly], onConsumeAddIntent: onConsume });

    // Open and dirty a draft first so assist must preserve it.
    await rerender({ entries: [envRemote, readOnly], onConsumeAddIntent: onConsume, addIntent: { id: 1, kind: 'new' } });
    await change(body.querySelector<HTMLInputElement>('[data-mcp-editor] input')!, 'draft-kept');

    // Fire two assist intents while the first session creation is in flight.
    await rerender({ entries: [envRemote, readOnly], onConsumeAddIntent: onConsume, addIntent: { id: 2, kind: 'assist' } });
    await rerender({ entries: [envRemote, readOnly], onConsumeAddIntent: onConsume, addIntent: { id: 3, kind: 'assist' } });
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith({ metadata: { cwd: '/tmp/fixture' } });

    await act(async () => {
      resolveSession({ id: 'mcp-assist-typed' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const draft = readDraft('mcp-assist-typed');
    expect(draft).toMatch(/^\/kiki-ops /);
    expect(draft).toContain('Configuration goes to: /tmp/fixture');
    expect(draft).not.toContain('MCP_TOKEN');
    expect(draft).not.toContain('fixture=old');
    expect(body.querySelector<HTMLInputElement>('[data-mcp-editor] input')!.value).toBe('draft-kept');

    // Missing scope / failed workspace catalog refuses to create a session.
    createSession.mockReset();
    listWorkspaces.mockRejectedValue(new Error('list unavailable'));
    listWorkspaceCatalog.mockRejectedValue(new Error('list unavailable'));
    const failConsume = vi.fn();
    const { rerender: rerenderNoScope } = await renderControlled({ cwd: '', onConsumeAddIntent: failConsume });
    await rerenderNoScope({ cwd: '', onConsumeAddIntent: failConsume, addIntent: { id: 4, kind: 'assist' } });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(failConsume).toHaveBeenCalledWith(4);
    expect(createSession).not.toHaveBeenCalled();
  });
});