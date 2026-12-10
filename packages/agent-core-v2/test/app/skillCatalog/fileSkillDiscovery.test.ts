import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { dirname, join } from 'pathe';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices, type TestInstantiationService } from '#/_base/di/test';
import { ILogService, type LogPayload } from '#/_base/log/log';
import { FileSkillDiscovery } from '#/app/skillCatalog/fileSkillDiscovery';
import { ISkillDiscovery } from '#/app/skillCatalog/skillDiscovery';
import type { SkillRoot } from '#/app/skillCatalog/types';

interface RecordedWarning {
  readonly message: string;
  readonly payload: LogPayload;
}

describe('FileSkillDiscovery', () => {
  let root: string;
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let warnings: RecordedWarning[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'skill-store-'));
    warnings = [];
    disposables = new DisposableStore();
    ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.defineInstance(ILogService, {
          _serviceBrand: undefined,
          level: 'debug',
          setLevel: () => {},
          flush: async () => {},
          error: () => {},
          warn: (message: string, payload?: LogPayload) => {
            warnings.push({ message, payload });
          },
          info: () => {},
          debug: () => {},
          child: () => {
            throw new Error('child loggers are not used by FileSkillDiscovery');
          },
        } satisfies ILogService);
        reg.define(ISkillDiscovery, FileSkillDiscovery);
      },
    });
  });

  afterEach(async () => {
    await disposables.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  function discover(roots: readonly SkillRoot[]) {
    return ix.get(ISkillDiscovery).discover(roots);
  }

  async function writeSkill(rel: string, frontmatter: string, body = 'body'): Promise<void> {
    const full = join(root, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, `---\n${frontmatter}\n---\n${body}`);
  }

  function skillRoot(rel: string, source: SkillRoot['source'] = 'project'): SkillRoot {
    return { path: join(root, rel), source };
  }

  function pluginSkillRoot(
    rel: string,
    pluginId: string,
    scanMode?: SkillRoot['scanMode'],
  ): SkillRoot {
    return {
      path: join(root, rel),
      source: 'extra',
      plugin: { id: pluginId },
      scanMode,
    };
  }

  it('discovers a directory skill under a root', async () => {
    await writeSkill('skills/commit/SKILL.md', 'name: commit\ndescription: commit changes');

    const result = await discover([skillRoot('skills')]);

    expect(result.skills.map((s) => s.name)).toEqual(['commit']);
    expect(result.skills[0]?.source).toBe('project');
  });

  it('warns for an unreadable root but still scans the other roots', async () => {
    const bad = skillRoot('not-a-directory');
    await writeFile(bad.path, '');
    await mkdir(join(root, 'empty'));
    await writeSkill('skills/commit/SKILL.md', 'name: commit\ndescription: commit changes');

    const result = await discover([skillRoot('missing'), skillRoot('empty'), bad, skillRoot('skills')]);

    expect(result.skills.map((skill) => skill.name)).toEqual(['commit']);
    expect(warnings).toEqual([{
      message: expect.stringContaining(bad.path),
      payload: expect.objectContaining({ code: 'ENOTDIR' }),
    }]);
  });

  it('returns an empty result when given no roots', async () => {
    const result = await discover([]);

    expect(result.skills).toEqual([]);
    expect(result.scannedRoots).toEqual([]);
  });

  it('discovers a flat .md skill at the root top level', async () => {
    await writeSkill('skills/summarize.md', 'name: summarize\ndescription: summarize text');

    const result = await discover([skillRoot('skills')]);

    expect(result.skills.map((s) => s.name)).toEqual(['summarize']);
  });

  it('discovers only flat Markdown commands, keeps skill collisions, and reloads edits', async () => {
    await writeSkill('skills/brainstorm/SKILL.md', 'name: brainstorm\ndescription: Existing skill');
    await mkdir(join(root, 'commands'), { recursive: true });
    await writeFile(join(root, 'commands/brainstorm.md'), 'Discuss $ARGUMENTS.');
    await writeSkill('commands/nested/SKILL.md', 'name: nested\ndescription: Not a command');
    await writeFile(join(root, 'commands/.hidden.md'), 'Hidden');
    const roots: SkillRoot[] = [skillRoot('skills'), { ...skillRoot('commands'), scanMode: 'commands' }];
    const result = await discover(roots);
    expect(result.skills).toHaveLength(2);
    const command = result.skills.find((skill) => skill.metadata.promptCommand);
    expect(command).toMatchObject({ name: 'brainstorm', content: 'Discuss $ARGUMENTS.', metadata: { disableModelInvocation: true } });
    await writeFile(join(root, 'commands/brainstorm.md'), 'Updated $ARGUMENTS.');
    expect((await discover(roots)).skills.find((skill) => skill.metadata.promptCommand)?.content).toBe('Updated $ARGUMENTS.');
    await rm(join(root, 'commands/brainstorm.md'));
    expect((await discover(roots)).skills).toHaveLength(1);
  });

  it('discovers only the root SKILL.md for a root-skill-only plugin root', async () => {
    await writeSkill('plugin/SKILL.md', 'name: root-skill\ndescription: at plugin root');
    await writeFile(join(root, 'plugin', 'CHANGELOG.md'), '# Changelog\n');
    await writeSkill('plugin/nested/SKILL.md', 'name: nested\ndescription: nested bundle');

    const result = await discover([pluginSkillRoot('plugin', 'demo', 'root-skill-only')]);

    expect(result.skills.map((s) => s.name)).toEqual(['root-skill']);
    expect(result.skills[0]?.plugin).toEqual({ id: 'demo' });
  });

  it('lets the first root win over a later sibling root on name collision', async () => {
    await writeSkill('brand/dup/SKILL.md', 'name: dup\ndescription: from brand');
    await writeSkill('generic/dup/SKILL.md', 'name: dup\ndescription: from generic');

    const result = await discover([skillRoot('brand'), skillRoot('generic')]);

    expect(result.skills).toHaveLength(1);
    expect(result.skills[0]?.description).toBe('from brand');
  });

  it('keeps the sorted first winner for duplicate names within one root', async () => {
    await writeSkill('skills/a-first/SKILL.md', 'name: duplicate\ndescription: alphabetical winner');
    await writeSkill('skills/z-second/SKILL.md', 'name: DUPLICATE\ndescription: later duplicate');

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = await discover([skillRoot('skills')]);
      expect(result.skills).toHaveLength(1);
      expect(result.skills[0]?.description).toBe('alphabetical winner');
    }
  });

  it('dedupes same-named skills across roots from the same plugin', async () => {
    await writeSkill('plugin-a-first/dup/SKILL.md', 'name: DUP\ndescription: from first root');
    await writeSkill('plugin-a-second/dup/SKILL.md', 'name: dup\ndescription: from second root');

    const result = await discover([
      pluginSkillRoot('plugin-a-first', 'plugin-a'),
      pluginSkillRoot('plugin-a-second', 'plugin-a'),
    ]);

    expect(result.skills).toHaveLength(1);
    expect(result.skills[0]).toEqual(
      expect.objectContaining({
        name: 'DUP',
        description: 'from first root',
        plugin: { id: 'plugin-a' },
      }),
    );
  });

  it('preserves same-named skills from different plugins', async () => {
    await writeSkill('plugin-a/dup/SKILL.md', 'name: DUP\ndescription: from plugin A');
    await writeSkill('plugin-b/dup/SKILL.md', 'name: dup\ndescription: from plugin B');

    const result = await discover([
      pluginSkillRoot('plugin-a', 'plugin-a'),
      pluginSkillRoot('plugin-b', 'plugin-b'),
    ]);

    expect(result.skills).toHaveLength(2);
    expect(
      result.skills
        .map((skill) => ({
          name: skill.name,
          description: skill.description,
          pluginId: skill.plugin?.id,
        }))
        .toSorted((a, b) => (a.pluginId ?? '').localeCompare(b.pluginId ?? '')),
    ).toEqual([
      { name: 'DUP', description: 'from plugin A', pluginId: 'plugin-a' },
      { name: 'dup', description: 'from plugin B', pluginId: 'plugin-b' },
    ]);
  });

  it('discovers sub-skills of a parent that opts in', async () => {
    await writeSkill(
      'skills/parent/SKILL.md',
      'name: parent\ndescription: parent\nhas-sub-skill: true',
    );
    await writeSkill('skills/parent/child/SKILL.md', 'name: child\ndescription: child skill');

    const result = await discover([skillRoot('skills')]);
    const names = result.skills.map((s) => s.name).toSorted();

    expect(names).toEqual(['parent', 'parent.child']);
    expect(result.skills.find((s) => s.name === 'parent.child')?.metadata.isSubSkill).toBe(true);
  });

  it('does not discover nested SKILL.md files when the parent bundle does not opt in', async () => {
    await writeSkill('skills/parent/SKILL.md', 'name: parent\ndescription: parent');
    await writeSkill('skills/parent/child/SKILL.md', 'name: child\ndescription: child skill');

    const result = await discover([skillRoot('skills')]);

    expect(result.skills.map((s) => s.name)).toEqual(['parent']);
  });

  it('discovers nested SKILL.md files when has-sub-skill is nested under metadata', async () => {
    await writeSkill(
      'skills/outer/SKILL.md',
      'name: outer\ndescription: Parent skill\nmetadata:\n  has-sub-skill: true',
    );
    await writeSkill('skills/outer/child/SKILL.md', 'name: child\ndescription: child skill');

    const result = await discover([skillRoot('skills')]);
    const names = result.skills.map((s) => s.name).toSorted();

    expect(names).toEqual(['outer', 'outer.child']);
    expect(result.skills.find((s) => s.name === 'outer.child')?.metadata.isSubSkill).toBe(true);
  });

  it('reports only directories the scanner actually traverses', async () => {
    await writeSkill('skills/terminal/SKILL.md', 'name: terminal\ndescription: terminal');
    await mkdir(join(root, 'skills', 'terminal', 'runtime', 'nested'), { recursive: true });
    await writeSkill(
      'skills/parent/SKILL.md',
      'name: parent\ndescription: parent\nhas-sub-skill: true',
    );
    await writeSkill('skills/parent/child/SKILL.md', 'name: child\ndescription: child');

    const result = await discover([skillRoot('skills')]);

    expect(result.scannedDirectories).toEqual([
      join(root, 'skills'),
      join(root, 'skills', 'parent'),
    ]);
  });

  it('ignores node_modules and dot directories while walking', async () => {
    await writeSkill(
      'skills/node_modules/hidden/SKILL.md',
      'name: hidden\ndescription: hidden',
    );

    const result = await discover([skillRoot('skills')]);

    expect(result.skills.map((s) => s.name)).not.toContain('hidden');
  });

  it('stops traversal beyond the scan-depth budget', async () => {
    const within = Array.from({ length: 8 }, (_, index) => `d${index}`).join('/');
    const beyond = `${within}/d8`;
    await writeSkill(`skills/${within}/within/SKILL.md`, 'name: within\ndescription: within budget');
    await writeSkill(`skills/${beyond}/beyond/SKILL.md`, 'name: beyond\ndescription: beyond budget');

    const result = await discover([skillRoot('skills')]);

    expect(result.skills.map((skill) => skill.name)).toContain('within');
    expect(result.skills.map((skill) => skill.name)).not.toContain('beyond');
  });

  it('warns and skips a skill whose SKILL.md has invalid frontmatter', async () => {
    const skillMdPath = join(root, 'skills/broken/SKILL.md');
    await mkdir(dirname(skillMdPath), { recursive: true });
    await writeFile(skillMdPath, 'no frontmatter here');

    const result = await discover([skillRoot('skills')]);

    expect(result.skills).toEqual([]);
    expect(warnings).toEqual([
      {
        message: `Skipping invalid skill at ${skillMdPath}: Missing frontmatter in ${skillMdPath}`,
        payload: expect.any(Error),
      },
    ]);
  });

  it('records a skill with an unsupported type as skipped instead of warning', async () => {
    await writeSkill('skills/legacy/SKILL.md', 'name: legacy\ndescription: old\ntype: nope');

    const result = await discover([skillRoot('skills')]);

    expect(result.skills).toEqual([]);
    expect(result.skipped).toEqual([
      {
        path: join(root, 'skills/legacy/SKILL.md'),
        type: 'nope',
        reason: 'unsupported skill type "nope"',
      },
    ]);
    expect(warnings).toEqual([]);
  });
});
