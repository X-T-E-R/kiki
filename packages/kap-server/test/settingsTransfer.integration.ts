import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKlient } from '@kiki/klient/http';
import {
  portableSpaceApplyReceiptSchema,
  portableSpaceInspectResultSchema,
  portableSpacePreviewResultSchema,
  settingsTransferPackageSchema,
  spaceDetailSchema,
  spacePreferenceValuesSchema,
  type SettingsTransferPackage,
} from '@kiki/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type RunningServer, startServer } from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

const sourceProfile = '---\nname: legacy-helper\ndescription: Migrated legacy helper\n---\n\nKeep replies concise.\n';

let root: string;
let targetHome: string;
let target: RunningServer;
let client: ReturnType<typeof createKlient>;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'kiki-legacy-settings-transfer-'));
  targetHome = join(root, 'target');
  target = await startServer({
    hostIdentity: TEST_HOST_IDENTITY,
    host: '127.0.0.1',
    port: 0,
    homeDir: targetHome,
    logLevel: 'silent',
  });
  client = createKlient({ endpoint: `http://127.0.0.1:${target.port}`, token: target.localOwnerToken });
}, 60_000);

afterAll(async () => {
  await client?.close();
  await target?.close();
  if (root !== undefined) await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}, 30_000);

describe('legacy kiki.settings v1 JSON compatibility via PortableSpace', () => {
  it('inspects and imports a legacy kiki.settings v1 JSON bundle via PortableSpace while whitelisting space preferences', async () => {
    const legacyBundle: SettingsTransferPackage = settingsTransferPackageSchema.parse({
      format: 'kiki.settings',
      version: 1,
      createdAt: '2026-10-01T00:00:00.000Z',
      categories: ['models', 'agents', 'permissions', 'tools', 'appearance'],
      includesCredentials: false,
      config: {
        providers: {
          legacy: {
            type: 'openai',
            baseUrl: 'https://legacy.example.test/v1',
          },
        },
        models: {
          'legacy/chat': {
            provider: 'legacy',
            model: 'legacy-chat',
            maxContextSize: 16384,
          },
        },
        defaultModel: 'legacy/chat',
        tools: { enabled: ['Read'], disabled: ['Write'] },
        defaultPermissionMode: 'manual',
      },
      resources: [
        { kind: 'profile', key: 'agents/legacy-helper.md', text: sourceProfile, category: 'agents' },
        {
          kind: 'mcp',
          key: 'legacy-docs',
          value: { transport: 'http', url: 'https://docs.example.test/mcp', enabled: false },
        },
      ],
      preferences: {
        settings: {
          theme: 'light',
          proseFont: 'serif',
          sendShortcut: 'cmd-enter',
        },
        locale: 'zh',
      },
      notices: ['localScope'],
    });

    const bundlePath = join(root, 'legacy-export.kiki.json');
    await writeFile(bundlePath, JSON.stringify(legacyBundle, null, 2), 'utf8');

    const endpoint = { kind: 'archive' as const, path: bundlePath };
    const inspected = portableSpaceInspectResultSchema.parse(
      await client.rest!.portableSpaces.inspect({ endpoint }),
    );
    expect(inspected.items.some((item) => item.id === 'config:providers.legacy')).toBe(true);
    expect(inspected.items.some((item) => item.id === 'config:models.legacy/chat')).toBe(true);
    expect(inspected.items.some((item) => item.id === 'agents:agents/legacy-helper%2Emd')).toBe(true);
    expect(inspected.items.some((item) => item.id === 'mcp:legacy-docs')).toBe(true);
    expect(inspected.excluded?.map((entry) => entry.id)).toEqual(
      expect.arrayContaining(['appearance:legacy.settings.sendShortcut', 'appearance:legacy.locale']),
    );

    const preview = portableSpacePreviewResultSchema.parse(
      await client.rest!.portableSpaces.preview({
        sources: [endpoint],
        target: { kind: 'live', spaceId: 'main' },
        mode: 'merge',
      }),
    );
    expect(preview.rows.length).toBeGreaterThan(0);

    const receipt = portableSpaceApplyReceiptSchema.parse(
      await client.rest!.portableSpaces.apply({
        previewToken: preview.previewToken,
        createBackup: false,
      }),
    );
    expect(receipt.appliedIds).toContain('config:providers.legacy');
    expect(receipt.appliedIds).toContain('config:models.legacy/chat');
    expect(receipt.appliedIds).toContain('agents:agents/legacy-helper%2Emd');
    expect(receipt.appliedIds).toContain('mcp:legacy-docs');

    expect(await client.global.config.get('providers')).toMatchObject({
      legacy: { baseUrl: 'https://legacy.example.test/v1' },
    });
    expect(await client.global.config.get('models')).toMatchObject({
      'legacy/chat': { provider: 'legacy', model: 'legacy-chat', maxContextSize: 16384 },
    });
    expect(await client.global.config.get('defaultPermissionMode')).toBe('manual');
    expect(await readFile(join(targetHome, 'agents', 'legacy-helper.md'), 'utf8')).toBe(sourceProfile);
    expect((await client.global.mcp.list()).find((entry) => entry.name === 'legacy-docs')).toMatchObject({
      config: { enabled: false },
    });
    const prefs = JSON.parse(await readFile(join(targetHome, 'space-preferences.json'), 'utf8')) as {
      schema: number;
      preferences: Record<string, unknown>;
    };
    expect(prefs).toEqual({
      schema: 2,
      preferences: { theme: 'light', proseFont: 'serif' },
    });
    expect(spacePreferenceValuesSchema.partial().safeParse(prefs.preferences).success).toBe(true);

    const settingsRes = await fetch(`http://127.0.0.1:${target.port}/api/homes/main/settings`, {
      headers: { authorization: `Bearer ${target.localOwnerToken}` },
    });
    expect(settingsRes.status).toBe(200);
    const settingsEnvelope = (await settingsRes.json()) as { code: number; data?: unknown };
    expect(settingsEnvelope.code).toBe(0);
    const detail = spaceDetailSchema.parse(settingsEnvelope.data);
    expect(detail.preferences.theme).toBe('light');
    expect(detail.preferences.proseFont).toBe('serif');
  });

  it('rejects malformed legacy settings JSON packages cleanly without modifying target home', async () => {
    const invalidPath = join(root, 'invalid-legacy.json');
    await writeFile(invalidPath, JSON.stringify({ format: 'kiki.settings', version: 99 }), 'utf8');
    const beforeConfig = await readFile(join(targetHome, 'config.toml'), 'utf8');
    const beforePrefs = await readFile(join(targetHome, 'space-preferences.json'), 'utf8');

    const endpoint = { kind: 'archive' as const, path: invalidPath };
    await expect(client.rest!.portableSpaces.inspect({ endpoint })).rejects.toThrow();
    await expect(
      client.rest!.portableSpaces.preview({
        sources: [endpoint],
        target: { kind: 'live', spaceId: 'main' },
        mode: 'merge',
      }),
    ).rejects.toThrow();

    expect(await readFile(join(targetHome, 'config.toml'), 'utf8')).toBe(beforeConfig);
    expect(await readFile(join(targetHome, 'space-preferences.json'), 'utf8')).toBe(beforePrefs);
  });
});
