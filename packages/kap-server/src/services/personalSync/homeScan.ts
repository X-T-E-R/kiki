import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseTomlText } from 'smol-toml';
import { parseSkillText } from '@kiki/agent-core-v2/app/skillCatalog/parser';
import { isSkillSyncExcluded } from '@kiki/agent-core-v2/app/skillCatalog/skillSyncTransport';
import { installBytes, portableRecipeLocator, readRecipeInstallations, RECIPE_INSTALLATIONS } from '../portableSpace/recipeStore';
import { missing, readBounded } from '../portableSpace/spaceFiles';

export const PERSONAL_SYNC_ASSET_BUDGET_BYTES = 2 * 1024 * 1024;
export const ON_DEMAND_TRANSPORT_PATH = 'personal-sync/on-demand.json';

const SYNC_ROOT_FILES = ['AGENTS.md', 'SYSTEM.md'];
const SYNC_DIRS = ['agents', 'personas', 'prompts', 'recipes', 'skills', 'store/recipes'];
const SKIP_SEGMENTS = /^(?:\.git|node_modules|\.tmp|dist|build)$/;

export interface HomeScanResult {
  readonly files: Map<string, Buffer>;
  readonly invalid: { path: string; reason: string }[];
  readonly assets: { path: string; sha256: string; sizeBytes: number; platforms?: string[] }[];
}

async function walk(dir: string, relPrefix: string, out: string[], depth: number): Promise<void> {
  if (depth > 8) return;
  const entries = await missing(readdir(dir, { withFileTypes: true }));
  if (!entries) return;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const rel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIP_SEGMENTS.test(entry.name)) await walk(join(dir, entry.name), rel, out, depth + 1);
    } else if (entry.isFile()) {
      if (entry.name.endsWith('.sync-conflict') || entry.name.includes('.sync-conflict-')) continue;
      out.push(rel);
    }
  }
}

async function hashFileStreaming(fullPath: string): Promise<string | undefined> {
  try {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(fullPath)) {
      hash.update(chunk as Buffer);
    }
    return hash.digest('hex');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Scans a single Kiki space home into inline files, validation diagnostics, and streamed oversized asset descriptors. */
export async function scanPersonalSyncHome(home: string, options?: { assetBudgetBytes?: number; platform?: string }): Promise<HomeScanResult> {
  const budget = options?.assetBudgetBytes ?? PERSONAL_SYNC_ASSET_BUDGET_BYTES;
  const platform = options?.platform ?? process.platform;
  const files = new Map<string, Buffer>();
  const invalid: { path: string; reason: string }[] = [];
  const assets: { path: string; sha256: string; sizeBytes: number; platforms?: string[] }[] = [];

  const candidates: string[] = [
    'config.toml',
    'config.win32.toml',
    'config.darwin.toml',
    'config.linux.toml',
    'mcp.json',
    'extensions.toml',
    ON_DEMAND_TRANSPORT_PATH,
    ...SYNC_ROOT_FILES,
  ];
  for (const dir of SYNC_DIRS) {
    const paths: string[] = [];
    await walk(join(home, dir), dir, paths, 0);
    candidates.push(...paths);
  }
  const supplementPaths: string[] = [];
  await walk(join(home, 'personal-sync', 'supplements'), 'personal-sync/supplements', supplementPaths, 0);
  candidates.push(...supplementPaths);

  const excludedSkillRoots = new Set<string>();
  for (const rel of candidates) {
    const match = /^skills\/([^/]+)\//.exec(rel);
    if (!match) continue;
    const skillName = match[1]!;
    if (excludedSkillRoots.has(skillName)) continue;
    if (!rel.endsWith('SKILL.md')) continue;
    const bytes = await missing(readBounded(join(home, rel), budget));
    if (!bytes) continue;
    try {
      const metadata = parseSkillText({ text: bytes.toString('utf8'), skillMdPath: rel, skillDirName: skillName, source: 'user' }).metadata;
      if (isSkillSyncExcluded({ name: skillName, frontmatter: metadata, targetPlatform: platform as NodeJS.Platform })) {
        excludedSkillRoots.add(skillName);
      }
    } catch {
      invalid.push({ path: rel, reason: 'Unparseable SKILL.md frontmatter' });
      excludedSkillRoots.add(skillName);
    }
  }

  for (const rel of candidates) {
    const skillMatch = /^skills\/([^/]+)\//.exec(rel);
    if (skillMatch && excludedSkillRoots.has(skillMatch[1]!)) continue;
    const full = join(home, rel);
    const info = await missing(lstat(full));
    if (!info || !info.isFile() || info.isSymbolicLink()) continue;
    if (info.size > budget) {
      const digest = await hashFileStreaming(full);
      if (digest !== undefined) assets.push({ path: rel, sha256: digest, sizeBytes: info.size });
      continue;
    }
    if (rel === 'config.toml' || rel.startsWith('config.') || rel === 'extensions.toml') {
      const bytes = await missing(readBounded(full, budget));
      if (!bytes) continue;
      try {
        parseTomlText(bytes.toString('utf8'));
      } catch {
        invalid.push({ path: rel, reason: 'Invalid TOML syntax' });
        continue;
      }
      files.set(rel, bytes);
      continue;
    }
    if (rel === 'mcp.json' || rel === ON_DEMAND_TRANSPORT_PATH) {
      const bytes = await missing(readBounded(full, budget));
      if (!bytes) continue;
      try {
        JSON.parse(bytes.toString('utf8'));
      } catch {
        invalid.push({ path: rel, reason: 'Invalid JSON syntax' });
        continue;
      }
      files.set(rel, bytes);
      continue;
    }
    if (rel === RECIPE_INSTALLATIONS) {
      const bytes = await missing(readBounded(full, budget));
      if (!bytes) continue;
      try {
        const records = readRecipeInstallations(bytes);
        for (const entry of Object.values(records)) {
          entry.summary.source.locator = portableRecipeLocator(entry.summary.source.locator, home);
          delete entry.trustedHooks;
        }
        files.set(rel, installBytes(records));
      } catch {
        invalid.push({ path: rel, reason: 'Invalid recipe installations manifest' });
      }
      continue;
    }
    const bytes = await missing(readBounded(full, budget));
    if (bytes) files.set(rel, bytes);
  }
  return { files, invalid, assets };
}
