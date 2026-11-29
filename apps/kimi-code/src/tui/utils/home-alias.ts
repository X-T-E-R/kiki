import { homedir } from 'node:os';

function normalizeWindowsDrivePrefix(value: string): string {
  return /^[A-Za-z]:(?:\/|$)/.test(value)
    ? value[0]!.toLowerCase() + value.slice(1)
    : value;
}

/** Display alias only: compare both separator shapes without rewriting the path. */
export function homeAlias(path: string, home = homedir(), platform: NodeJS.Platform = process.platform): string {
  const normalizedPath = path.replaceAll('\\', '/');
  const normalizedHome = home.replaceAll('\\', '/');
  if (normalizedHome === '') return path;
  const comparePath = platform === 'win32' ? normalizeWindowsDrivePrefix(normalizedPath) : normalizedPath;
  const compareHome = platform === 'win32' ? normalizeWindowsDrivePrefix(normalizedHome) : normalizedHome;
  if (comparePath === compareHome || comparePath.startsWith(`${compareHome}/`)) {
    return '~' + path.slice(home.length);
  }
  return path;
}
