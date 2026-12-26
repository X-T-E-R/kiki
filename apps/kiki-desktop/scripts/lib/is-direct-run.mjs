import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function canonicalPath(inputPath) {
  const resolved = resolve(inputPath);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export function isDirectCliInvocation(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  let modulePath;
  try {
    modulePath = fileURLToPath(metaUrl);
  } catch {
    return false;
  }
  const moduleCanonical = canonicalPath(modulePath);
  const argvCanonical = canonicalPath(argv1);
  return process.platform === 'win32'
    ? moduleCanonical.toLowerCase() === argvCanonical.toLowerCase()
    : moduleCanonical === argvCanonical;
}
