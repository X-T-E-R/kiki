import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createKimiHarness, ErrorCodes, type Event } from '#/index';
import { makeTempDir, removeTempDirs } from './session-runtime-helpers';
import { TEST_IDENTITY } from './test-identity';

const tempDirs: string[] = [];
afterEach(async () => { await removeTempDirs(tempDirs); });

describe('Session automatic compaction API', () => {
  it('reads, persists and emits the per-model threshold through the in-process client', async () => {
    const homeDir = await makeTempDir(tempDirs, 'kiki-sdk-auto-compact-home-');
    const workDir = await makeTempDir(tempDirs, 'kiki-sdk-auto-compact-work-');
    await writeFile(join(homeDir, 'config.toml'), [
      'default_model = "test-model"',
      '[providers.local]',
      'type = "openai"',
      'base_url = "https://example.test/v1"',
      'api_key = "sk-test"',
      '[models.test-model]',
      'provider = "local"',
      'model = "test-model"',
      'max_context_size = 200000',
      '',
    ].join('\n'));
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });
    try {
      const session = await harness.createSession({ id: 'ses_auto_compact_runtime', workDir });
      expect(await session.getAutoCompact()).toMatchObject({ source: 'legacy', tokens: 150_000 });
      const events: Event[] = [];
      const stop = session.onEvent((event) => { events.push(event); });
      try {
        const updated = await session.setAutoCompact({ tokens: 120_000 });
        expect(updated.effective).toMatchObject({ source: 'session', tokens: 120_000 });
        expect(events).toContainEqual(expect.objectContaining({
          type: 'agent.status.updated', autoCompactTokens: 120_000, autoCompactSource: 'session',
        }));
        expect((await session.setAutoCompact({ tokens: 120_000, save: 'model' }))).toMatchObject({
          overrideCleared: true, effective: { source: 'model', tokens: 120_000 },
        });
        await expect(session.setAutoCompact({ tokens: null, save: 'global' })).rejects.toThrow();
        expect(await session.getAutoCompact()).toMatchObject({ source: 'model', tokens: 120_000 });
      } finally {
        stop();
      }
    } finally {
      await harness.close();
    }
  });

  it.each([
    { executor: 'codex-app-server', profileName: 'sdk-codex' },
    { executor: 'agy-cli', profileName: 'sdk-acp' },
  ] as const)(
    'rejects getAutoCompact and setAutoCompact without mutating native model or profile for external executor $executor',
    async ({ executor, profileName }) => {
      const homeDir = await makeTempDir(tempDirs, 'kiki-sdk-ext-auto-compact-home-');
      const workDir = await makeTempDir(tempDirs, 'kiki-sdk-ext-auto-compact-work-');
      const configPath = join(homeDir, 'config.toml');
      const profileDir = join(homeDir, 'agents');
      const profilePath = join(profileDir, `${profileName}.md`);
      await mkdir(profileDir, { recursive: true });
      if (executor === 'agy-cli') {
        await mkdir(join(homeDir, 'tools', 'agy-cli'), { recursive: true });
        await writeFile(join(homeDir, 'tools', 'agy-cli', 'agy-cli-acp.mjs'), 'export {};\n');
      }
      await writeFile(configPath, [
        'default_model = "test-model"',
        '[providers.local]',
        'type = "openai"',
        'base_url = "https://example.test/v1"',
        'api_key = "sk-test"',
        '[models.test-model]',
        'provider = "local"',
        'model = "test-model"',
        'max_context_size = 200000',
        '',
      ].join('\n'));
      await writeFile(
        profilePath,
        `---\nname: ${profileName}\ndescription: External SDK agent\nmain: true\nexecutor: ${executor}\nmodel_alias: test-model\n---\n\nExternal prompt.\n`,
      );

      const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });
      try {
        const session = await harness.createSession({
          id: `ses_ext_${profileName}`,
          workDir,
          agentProfile: profileName,
          model: 'test-model',
        });
        const configBefore = await readFile(configPath, 'utf8');
        const profileBefore = await readFile(profilePath, 'utf8');
        await expect(session.getAutoCompact()).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
        await expect(session.setAutoCompact({ tokens: 120_000 })).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
        await expect(session.setAutoCompact({ tokens: 120_000, save: 'model' })).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
        await expect(session.setAutoCompact({ tokens: 120_000, save: 'profile' })).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
        await expect(session.setAutoCompact({ tokens: 120_000, save: 'global' })).rejects.toMatchObject({ code: ErrorCodes.REQUEST_INVALID });
        expect(await readFile(configPath, 'utf8')).toBe(configBefore);
        expect(await readFile(profilePath, 'utf8')).toBe(profileBefore);
      } finally {
        await harness.close();
      }
    },
  );
});
