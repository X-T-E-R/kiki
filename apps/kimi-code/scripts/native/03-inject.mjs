import { copyFile, mkdir, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import { usesBuiltInSeaBuild } from './02-sea-blob.mjs';
import { fail, run, tryRun } from './exec.mjs';
import { applyWindowsVersionInfo } from './windows-version-info.mjs';
import {
  appRoot,
  nativeBinDir,
  nativeBinPath,
  nativeBlobPath,
  nativeSeaConfigPath,
  SEA_SENTINEL_FUSE,
  targetTriple,
} from './paths.mjs';

function postjectPath() {
  const command = process.platform === 'win32' ? 'postject.cmd' : 'postject';
  return resolve(appRoot, 'node_modules/.bin', command);
}

async function ensureBlobExists() {
  try {
    await stat(nativeBlobPath());
  } catch {
    fail(`SEA blob not found at ${nativeBlobPath()}. Run 02-sea-blob.mjs first.`);
  }
}

async function ensureSeaConfigExists() {
  try {
    await stat(nativeSeaConfigPath());
  } catch {
    fail(`SEA config not found at ${nativeSeaConfigPath()}. Run 02-sea-blob.mjs first.`);
  }
}

async function buildSeaExecutable(target) {
  await mkdir(nativeBinDir(target), { recursive: true });
  const out = nativeBinPath(target);
  await rm(out, { force: true });
  await run(process.execPath, ['--build-sea', nativeSeaConfigPath()]);
  if (process.platform !== 'win32') {
    await run('chmod', ['755', out]);
  }
}

async function copyNodeExecutable(target) {
  await mkdir(nativeBinDir(target), { recursive: true });
  const out = nativeBinPath(target);
  await rm(out, { force: true });
  await copyFile(process.execPath, out);
  if (process.platform !== 'win32') {
    await run('chmod', ['755', out]);
  }
}

async function removeSignatureIfNeeded(target) {
  const out = nativeBinPath(target);
  if (process.platform === 'darwin') {
    await tryRun('codesign', ['--remove-signature', out]);
  }
  if (process.platform === 'win32') {
    await tryRun('signtool', ['remove', '/s', out]);
  }
}

async function injectSeaBlob(target) {
  const out = nativeBinPath(target);
  const args = [out, 'NODE_SEA_BLOB', nativeBlobPath(), '--sentinel-fuse', SEA_SENTINEL_FUSE];
  if (process.platform === 'darwin') {
    args.push('--macho-segment-name', 'NODE_SEA');
  }
  await run(postjectPath(), args);
}

export async function runInjectStep() {
  const target = targetTriple();
  if (usesBuiltInSeaBuild()) {
    await ensureSeaConfigExists();
    await buildSeaExecutable(target);
    return;
  }
  await ensureBlobExists();
  await copyNodeExecutable(target);
  await removeSignatureIfNeeded(target);
  await applyWindowsVersionInfo(nativeBinPath(target));
  await injectSeaBlob(target);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await runInjectStep();
}
