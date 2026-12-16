import { lstatSync } from 'node:fs';

export function mailboxRevision(database: string): string {
  return [database, `${database}-wal`].map((path) => {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return stat === undefined || stat.size === 0n ? '' : `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  }).join('/');
}
