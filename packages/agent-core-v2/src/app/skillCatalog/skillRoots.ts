import { promises as fs } from 'node:fs';
import path from 'pathe';

import { findUpwardRoot } from '#/_base/utils/paths';
import { OsFsErrors, toHostFsError } from '#/os/interface/hostFsErrors';

import type { SkillRoot, SkillSource } from './types';

const USER_BRAND_DIRS = ['skills'] as const;
const USER_GENERIC_DIRS = ['.agents/skills'] as const;
const PROJECT_BRAND_DIRS = ['.kiki/skills'] as const;
const PROJECT_GENERIC_DIRS = ['.agents/skills'] as const;
const PROJECT_COMMAND_DIRS = ['.kiki/commands'] as const;

export interface SkillRootsOptions {
  readonly warn?: (message: string) => void;
  readonly mergeAllAvailableSkills?: boolean;
  readonly genericRoots?: boolean;
  readonly inheritedHomeDir?: string;
}

export async function userRoots(
  homeDir: string,
  osHomeDir: string,
  options: SkillRootsOptions = {},
): Promise<readonly SkillRoot[]> {
  const roots: SkillRoot[] = [];
  await pushBrandGroup(roots, USER_BRAND_DIRS, homeDir, 'user', options);
  if (options.inheritedHomeDir !== undefined && options.inheritedHomeDir !== homeDir) {
    await pushBrandGroup(roots, USER_BRAND_DIRS, options.inheritedHomeDir, 'user', options);
  }
  if (options.genericRoots !== false) {
    await pushFirstExisting(roots, USER_GENERIC_DIRS, osHomeDir, 'user', options.warn);
  }
  await pushExistingRoot(roots, path.join(homeDir, 'commands'), 'user', options.warn);
  if (options.inheritedHomeDir !== undefined && options.inheritedHomeDir !== homeDir) {
    await pushExistingRoot(roots, path.join(options.inheritedHomeDir, 'commands'), 'user', options.warn);
  }
  return roots;
}

export async function projectRoots(
  workDir: string,
  options: SkillRootsOptions = {},
): Promise<readonly SkillRoot[]> {
  const projectRoot = await findProjectRoot(workDir);
  const roots: SkillRoot[] = [];
  await pushBrandGroup(roots, PROJECT_BRAND_DIRS, projectRoot, 'project', options);
  await pushFirstExisting(roots, PROJECT_GENERIC_DIRS, projectRoot, 'project', options.warn);
  await pushBrandGroup(roots, PROJECT_COMMAND_DIRS, projectRoot, 'project', options);
  return roots;
}

export interface ProjectSkillRootCandidates {
  readonly projectRoot: string;
  readonly candidates: readonly string[];
}

export async function projectSkillRootCandidates(
  workDir: string,
  warn?: SkillRootsOptions['warn'],
): Promise<ProjectSkillRootCandidates> {
  const root = await findProjectRoot(workDir);
  const projectRoot = await resolveRoot(root, warn) ?? root.replaceAll('\\', '/');
  return {
    projectRoot,
    candidates: [...PROJECT_BRAND_DIRS, ...PROJECT_GENERIC_DIRS, ...PROJECT_COMMAND_DIRS].map((dir) =>
      path.join(projectRoot, dir),
    ),
  };
}

export async function configuredRoots(
  dirs: readonly string[],
  workDir: string,
  osHomeDir: string,
  source: SkillSource,
  warn?: SkillRootsOptions['warn'],
): Promise<readonly SkillRoot[]> {
  const projectRoot = await findProjectRoot(workDir);
  const roots: SkillRoot[] = [];
  for (const dir of dirs) {
    await pushExistingRoot(roots, resolveConfiguredDir(dir, projectRoot, osHomeDir), source, warn);
  }
  return roots;
}

async function findProjectRoot(workDir: string): Promise<string> {
  return findUpwardRoot(workDir, '.git', exists);
}

async function pushFirstExisting(
  out: SkillRoot[],
  dirs: readonly string[],
  base: string,
  source: SkillSource,
  warn?: SkillRootsOptions['warn'],
): Promise<void> {
  for (const dir of dirs) {
    if (await pushExistingRoot(out, path.join(base, dir), source, warn)) return;
  }
}

async function pushBrandGroup(
  out: SkillRoot[],
  dirs: readonly string[],
  base: string,
  source: SkillSource,
  options: SkillRootsOptions,
): Promise<void> {
  if (options.mergeAllAvailableSkills === false) {
    await pushFirstExisting(out, dirs, base, source, options.warn);
    return;
  }
  for (const dir of dirs) {
    await pushExistingRoot(out, path.join(base, dir), source, options.warn);
  }
}

async function pushExistingRoot(
  out: SkillRoot[],
  dir: string,
  source: SkillSource,
  warn?: SkillRootsOptions['warn'],
): Promise<boolean> {
  if (!(await isDir(dir))) return false;
  const resolved = await resolveRoot(dir, warn);
  if (resolved === undefined) return false;
  if (!out.some((root) => root.path === resolved)) {
    out.push({ path: resolved, source, scanMode: path.basename(dir) === 'commands' ? 'commands' : undefined });
  }
  return true;
}

function resolveConfiguredDir(dir: string, projectRoot: string, osHomeDir: string): string {
  if (dir === '~') return osHomeDir;
  if (dir.startsWith('~/')) return path.join(osHomeDir, dir.slice(2));
  if (path.isAbsolute(dir)) return dir;
  return path.resolve(projectRoot, dir);
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function resolveRoot(dir: string, warn?: SkillRootsOptions['warn']): Promise<string | undefined> {
  try {
    return (await fs.realpath(dir)).replaceAll('\\', '/');
  } catch (error) {
    const failure = toHostFsError(error, { path: dir, op: 'realpath' });
    if (failure.code === OsFsErrors.codes.OS_FS_NOT_FOUND || failure.code === OsFsErrors.codes.OS_FS_NOT_DIRECTORY) return undefined;
    if (warn === undefined) throw error;
    const errno = failure.details?.['errno'];
    warn(`realpath failed for ${dir} (${typeof errno === 'string' ? errno : failure.code})`);
    return undefined;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}
