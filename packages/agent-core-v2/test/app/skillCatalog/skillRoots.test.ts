import { promises as fs } from 'node:fs';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { join } from 'pathe';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configuredRoots, projectRoots, userRoots } from '#/app/skillCatalog/skillRoots';

describe('skillRoots', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'skill-roots-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  async function markGitRoot(dir: string = root): Promise<void> {
    await mkdir(join(dir, '.git'), { recursive: true });
  }

  describe('projectRoots', () => {
    it.each(['ENOENT', 'ENOTDIR'])('continues to the generic root when a checked brand root disappears (%s)', async (code) => {
      await markGitRoot();
      await mkdir(join(root, '.kiki/skills'), { recursive: true });
      const generic = join(root, '.agents/skills');
      await mkdir(generic, { recursive: true });
      const canonicalGeneric = (await realpath(generic)).replaceAll('\\', '/');
      vi.spyOn(fs, 'realpath').mockRejectedValueOnce(Object.assign(new Error('root disappeared'), { code }));

      await expect(projectRoots(root)).resolves.toEqual([
        { path: canonicalGeneric, source: 'project', scanMode: undefined },
      ]);
    });

    it('skips a root whose realpath fails with EACCES and reports a warning instead of failing discovery', async () => {
      await markGitRoot();
      await mkdir(join(root, '.kiki/skills'), { recursive: true });
      const generic = join(root, '.agents/skills');
      await mkdir(generic, { recursive: true });
      const canonicalGeneric = (await realpath(generic)).replaceAll('\\', '/');
      const denied = Object.assign(new Error('access denied'), { code: 'EACCES' });
      vi.spyOn(fs, 'realpath').mockRejectedValueOnce(denied);

      const warnings: string[] = [];
      await expect(projectRoots(root, { warn: (message) => warnings.push(message) })).resolves.toEqual([
        { path: canonicalGeneric, source: 'project', scanMode: undefined },
      ]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('EACCES');

      vi.spyOn(fs, 'realpath').mockRejectedValueOnce(denied);
      await expect(projectRoots(root)).resolves.toEqual([
        { path: canonicalGeneric, source: 'project', scanMode: undefined },
      ]);
    });

    it('resolves the brand .kiki/skills directory at the .git root', async () => {
      await markGitRoot();
      await mkdir(join(root, '.kiki/skills/commit'), { recursive: true });

      const roots = await projectRoots(root);

      expect(roots.some((r) => r.path.endsWith('.kiki/skills') && r.source === 'project')).toBe(
        true,
      );
    });

    it('falls back to the generic .agents/skills directory', async () => {
      await markGitRoot();
      await mkdir(join(root, '.agents/skills/review'), { recursive: true });

      const roots = await projectRoots(root);

      expect(roots.some((r) => r.path.endsWith('.agents/skills') && r.source === 'project')).toBe(
        true,
      );
      expect(roots.some((r) => r.path.endsWith('.kiki/skills'))).toBe(false);
    });

    it('walks up from a child directory to the .git root', async () => {
      await markGitRoot();
      await mkdir(join(root, '.kiki/skills/commit'), { recursive: true });
      const child = join(root, 'src/pkg');
      await mkdir(child, { recursive: true });

      const roots = await projectRoots(child);

      expect(roots.some((r) => r.path.endsWith('.kiki/skills'))).toBe(true);
    });

    it('orders the brand directory before the generic directory', async () => {
      await markGitRoot();
      await mkdir(join(root, '.kiki/skills'), { recursive: true });
      await mkdir(join(root, '.agents/skills'), { recursive: true });

      const roots = await projectRoots(root);
      const brandIdx = roots.findIndex((r) => r.path.endsWith('.kiki/skills'));
      const genericIdx = roots.findIndex((r) => r.path.endsWith('.agents/skills'));

      expect(brandIdx).toBeGreaterThanOrEqual(0);
      expect(genericIdx).toBeGreaterThan(brandIdx);
    });
  });

  describe('userRoots', () => {
    it('resolves the brand skills directory under homeDir', async () => {
      await mkdir(join(root, 'skills/notes'), { recursive: true });

      const roots = await userRoots(root, root);

      expect(roots.some((r) => r.path.endsWith('/skills') && r.source === 'user')).toBe(true);
    });

    it('falls back to the generic .agents/skills under osHomeDir', async () => {
      const homeDir = join(root, 'brand-home');
      const osHomeDir = join(root, 'os-home');
      await mkdir(homeDir, { recursive: true });
      await mkdir(join(osHomeDir, '.agents/skills/notes'), { recursive: true });

      const roots = await userRoots(homeDir, osHomeDir);

      expect(roots.some((r) => r.path.endsWith('.agents/skills') && r.source === 'user')).toBe(
        true,
      );
    });

    it('hides the generic .agents/skills root when genericRoots is false', async () => {
      const homeDir = join(root, 'brand-home');
      const osHomeDir = join(root, 'os-home');
      await mkdir(join(homeDir, 'skills/notes'), { recursive: true });
      await mkdir(join(osHomeDir, '.agents/skills/notes'), { recursive: true });

      const roots = await userRoots(homeDir, osHomeDir, { genericRoots: false });

      expect(roots.some((r) => r.path.endsWith('.agents/skills'))).toBe(false);
      expect(roots.some((r) => r.path.endsWith('/skills'))).toBe(true);
    });

    it('orders the base home skills and commands after this home and before the generic root', async () => {
      const homeDir = join(root, 'brand-home');
      const baseHomeDir = join(root, 'main-home');
      const osHomeDir = join(root, 'os-home');
      await mkdir(join(homeDir, 'skills/notes'), { recursive: true });
      await mkdir(join(baseHomeDir, 'skills/notes'), { recursive: true });
      await mkdir(join(baseHomeDir, 'commands'), { recursive: true });
      await mkdir(join(osHomeDir, '.agents/skills/notes'), { recursive: true });

      const roots = await userRoots(homeDir, osHomeDir, { inheritedHomeDir: baseHomeDir });
      const index = (suffix: string): number =>
        roots.findIndex((entry) => entry.path.replaceAll('\\', '/').endsWith(suffix));

      expect(index('/brand-home/skills')).toBeLessThan(index('/main-home/skills'));
      expect(index('/main-home/skills')).toBeLessThan(index('/os-home/.agents/skills'));
      expect(index('/brand-home/commands')).toBeLessThan(index('/main-home/commands'));
      expect(roots.find((entry) => entry.path.replaceAll('\\', '/').endsWith('/main-home/commands'))?.scanMode)
        .toBe('commands');
    });

    it('adds no base roots when inheritedHomeDir equals the home directory', async () => {
      await mkdir(join(root, 'skills/notes'), { recursive: true });

      const roots = await userRoots(root, root, { inheritedHomeDir: root });

      expect(roots).toHaveLength(1);
    });
  });

  it('adds user and project command roots independently of skill merge settings', async () => {
    await markGitRoot();
    for (const dir of ['commands', 'skills', '.kiki/commands', '.kimi-code/commands', '.kiki/skills']) {
      await mkdir(join(root, dir), { recursive: true });
    }
    expect((await userRoots(root, root, { mergeAllAvailableSkills: false }))
      .find((entry) => entry.path.endsWith('/commands'))).toMatchObject({ source: 'user', scanMode: 'commands' });
    const project = await projectRoots(root);
    expect(project.filter((entry) => entry.scanMode === 'commands').map((entry) => entry.path))
      .toEqual([join(root, '.kiki/commands')]);
    expect((await projectRoots(root, { mergeAllAvailableSkills: false }))
      .filter((entry) => entry.scanMode === 'commands')).toHaveLength(1);
  });

  describe('configuredRoots', () => {
    it('resolves ~, ~/, absolute, and project-relative paths', async () => {
      await markGitRoot();
      const homeDir = join(root, 'home');
      const absDir = join(root, 'abs');
      await mkdir(homeDir, { recursive: true });
      await mkdir(join(homeDir, 'notes'), { recursive: true });
      await mkdir(absDir, { recursive: true });
      await mkdir(join(root, 'relative'), { recursive: true });

      const roots = await configuredRoots(['~', '~/notes', absDir, 'relative'], root, homeDir, 'extra');
      const paths = roots.map((root) => root.path);

      expect(roots.every((root) => root.source === 'extra')).toBe(true);
      expect(paths).toContain((await realpath(homeDir)).replaceAll('\\', '/'));
      expect(paths).toContain((await realpath(join(homeDir, 'notes'))).replaceAll('\\', '/'));
      expect(paths).toContain((await realpath(absDir)).replaceAll('\\', '/'));
      expect(paths).toContain((await realpath(join(root, 'relative'))).replaceAll('\\', '/'));
    });
  });
});
