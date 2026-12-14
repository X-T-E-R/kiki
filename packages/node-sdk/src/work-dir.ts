import { resolve, win32 } from 'node:path';

import { workspaceRootKey } from '@kiki/agent-core-v2/_base/utils/workdir-slug';

/**
 * Work-dir key normalization: Windows-shaped paths resolve through `win32`
 * and fold to forward slashes, everything else resolves against the process
 * cwd. Must stay identical to the engine's own session-store key derivation.
 */
export function normalizeWorkDir(workDir: string): string {
  if (/^[A-Za-z]:[\\/]/.test(workDir) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(workDir)) {
    return win32.resolve(workDir).replaceAll('\\', '/');
  }
  return resolve(workDir);
}

export function sameWorkDir(left: string, right: string): boolean {
  return workspaceRootKey(normalizeWorkDir(left)) === workspaceRootKey(normalizeWorkDir(right));
}
