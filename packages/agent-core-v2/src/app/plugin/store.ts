import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { atomicWrite, syncDir } from '#/_base/utils/fs';
import { Error2, ErrorCodes } from '#/errors';

import type { PluginCapabilityState, PluginGithubMetadata, PluginRollback, PluginSource } from './types';

const INSTALLED_REL = path.join('plugins', 'installed.json');

export interface InstalledRecord {
  readonly id: string;
  readonly root: string;
  readonly source: PluginSource;
  readonly enabled: boolean;
  readonly defaultEnabled?: boolean;
  readonly installedAt: string;
  readonly updatedAt?: string;
  readonly originalSource?: string;
  readonly capabilities?: PluginCapabilityState;
  readonly github?: PluginGithubMetadata;
  readonly zipSha256?: string;
  readonly rollback?: PluginRollback;
}

export interface InstalledFile {
  readonly version: 1;
  readonly plugins: readonly InstalledRecord[];
  readonly removedPresets?: readonly string[];
}

const EMPTY: InstalledFile = { version: 1, plugins: [] };

function isValidInstalledRecord(entry: unknown): entry is InstalledRecord {
  if (typeof entry !== 'object' || entry === null) return false;
  const candidate = entry as { id?: unknown; root?: unknown; enabled?: unknown };
  return (
    typeof candidate.id === 'string'
    && candidate.id.trim() !== ''
    && typeof candidate.root === 'string'
    && candidate.root.trim() !== ''
    && typeof candidate.enabled === 'boolean'
  );
}

export async function readInstalled(kimiHomeDir: string, warn: (message: string) => void = console.warn): Promise<InstalledFile> {
  const filePath = path.join(kimiHomeDir, INSTALLED_REL);
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY;
    throw error;
  }
  let parsed: InstalledFile;
  try {
    parsed = JSON.parse(text) as InstalledFile;
  } catch (error) {
    throw new Error2(
      ErrorCodes.PLUGIN_LOAD_FAILED,
      `Failed to parse ${filePath}: ${(error as Error).message}`,
      { cause: error, details: { path: filePath } },
    );
  }
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray(parsed.plugins)) {
    throw new Error2(
      ErrorCodes.PLUGIN_LOAD_FAILED,
      `Failed to parse ${filePath}: installed.json is not a valid InstalledFile object`,
      { details: { path: filePath } },
    );
  }
  if (parsed.removedPresets !== undefined) {
    const ids = parsed.removedPresets;
    const valid = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id.trim() !== '') : [];
    if (!Array.isArray(ids) || valid.length !== ids.length) warn(`Ignoring invalid removedPresets entries in ${filePath}`);
    parsed = { ...parsed, removedPresets: valid };
  }
  const invalidIndex = parsed.plugins.findIndex((entry) => !isValidInstalledRecord(entry));
  if (invalidIndex >= 0) {
    const offendingId = typeof (parsed.plugins[invalidIndex] as { id?: unknown } | null)?.id === 'string'
      ? ` ("${(parsed.plugins[invalidIndex] as { id: string }).id}")`
      : '';
    throw new Error2(
      ErrorCodes.PLUGIN_LOAD_FAILED,
      `Failed to parse ${filePath}: plugin entry at index ${invalidIndex}${offendingId} is missing id, root, or boolean enabled`,
      { details: { path: filePath, index: invalidIndex } },
    );
  }
  return parsed;
}

export async function readInheritedInstalled(kimiHomeDir: string): Promise<readonly InstalledRecord[]> {
  const filePath = path.join(kimiHomeDir, INSTALLED_REL);
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(text) as { plugins?: unknown };
    if (typeof parsed !== 'object' || parsed === null || !Array.isArray(parsed.plugins)) return [];
    return parsed.plugins.filter(isValidInstalledRecord);
  } catch {
    return [];
  }
}

export async function writeInstalled(kimiHomeDir: string, data: InstalledFile): Promise<void> {
  const dir = path.join(kimiHomeDir, 'plugins');
  await mkdir(dir, { recursive: true });
  await atomicWrite(path.join(dir, 'installed.json'), JSON.stringify(data, null, 2));
  await syncDir(dir);
}
