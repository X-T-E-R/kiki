import { realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

export async function resolveNearestRealpath(target: string): Promise<string> {
  let cursor = resolve(target);
  const trailing: string[] = [];
  for (;;) {
    try {
      const resolved = await realpath(cursor);
      return trailing.length === 0 ? resolved : join(resolved, ...trailing.toReversed());
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) {
        return trailing.length === 0 ? cursor : join(cursor, ...trailing.toReversed());
      }
      trailing.push(relative(parent, cursor));
      cursor = parent;
    }
  }
}
