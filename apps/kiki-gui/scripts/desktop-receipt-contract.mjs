import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const RECEIPT_FILE_NAME = 'desktop-build-receipt.json';
export const RECEIPT_SCHEMA_VERSION = 1;
export const RECEIPT_SCHEMA_VERSION_V2 = 2;
export const RECEIPT_SCHEMA_VERSION_V3 = 3;
export const ELECTRON_SINGLE_BINARY_RUNTIME_KIND = 'electron-single-binary';
export const BUNDLED_NODE_RUNTIME_KIND = 'bundled-node';
export const DESKTOP_EXE = 'kiki-desktop.exe';
export const SERVER_EXE = 'kiki-server.exe';
export const BUNDLED_NODE_WIN_REL = 'resources/runtime/node/node.exe';
export const SERVER_ENTRY_MJS = 'server-entry.mjs';
export const NATIVE_ADDONS_JSON = 'native-addons.json';
export const UNPACKED_SERVER_ENTRY_REL = 'resources/app.asar.unpacked/dist/server/server-entry.mjs';
export const UNPACKED_NATIVE_ADDONS_REL = 'resources/app.asar.unpacked/dist/server/native-addons.json';
export const UNPACKED_APP_ASAR_REL = 'resources/app.asar';

export const FULL_COMMIT_RE = /^[0-9a-f]{40}$/;
export const FULL_HASH_RE = /^[0-9a-f]{64}$/;

export function getReceiptSchemaVersion(manifestOrReceipt) {
  if (!manifestOrReceipt || typeof manifestOrReceipt !== 'object' || Array.isArray(manifestOrReceipt)) {
    return null;
  }
  if (manifestOrReceipt.schemaVersion === RECEIPT_SCHEMA_VERSION) {
    return RECEIPT_SCHEMA_VERSION;
  }
  if (
    manifestOrReceipt.schemaVersion === RECEIPT_SCHEMA_VERSION_V2 &&
    manifestOrReceipt.runtimeKind === ELECTRON_SINGLE_BINARY_RUNTIME_KIND
  ) {
    return RECEIPT_SCHEMA_VERSION_V2;
  }
  if (
    manifestOrReceipt.schemaVersion === RECEIPT_SCHEMA_VERSION_V3 &&
    manifestOrReceipt.runtimeKind === BUNDLED_NODE_RUNTIME_KIND
  ) {
    return RECEIPT_SCHEMA_VERSION_V3;
  }
  return null;
}

export function resolveBundledNodeRel(manifestOrReceipt = null) {
  const raw =
    manifestOrReceipt && typeof manifestOrReceipt.nodeRelativePath === 'string'
      ? manifestOrReceipt.nodeRelativePath.trim()
      : '';
  const posix = raw !== '' ? assertSafeRelativeReleasePath(raw, 'V3 nodeRelativePath') : BUNDLED_NODE_WIN_REL;
  return {
    nodePosix: posix,
    nodeRel: join(...posix.split('/')),
  };
}

export function assertSafeRelativeReleasePath(relativePath, label) {
  const raw = typeof relativePath === 'string' ? relativePath.trim() : '';
  if (raw === '') {
    throw new Error(`${label} cannot be empty.`);
  }
  const normalizedPosix = raw.replaceAll('\\', '/');
  if (normalizedPosix.startsWith('/') || /^[a-zA-Z]:/.test(normalizedPosix)) {
    throw new Error(`${label} must be a relative path inside the release directory: ${relativePath}`);
  }
  const segments = normalizedPosix.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`${label} contains an invalid path segment: ${relativePath}`);
    }
  }
  return normalizedPosix;
}

function isFileLeaf(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveV2Layout(dirPath = '', manifestOrReceipt = null) {
  const explicitEntry =
    manifestOrReceipt && typeof manifestOrReceipt.serverEntry === 'string'
      ? manifestOrReceipt.serverEntry.trim()
      : '';
  const explicitAddons =
    manifestOrReceipt && typeof manifestOrReceipt.nativeAddons === 'string'
      ? manifestOrReceipt.nativeAddons.trim()
      : '';
  if (explicitEntry !== '') {
    const serverEntryPosix = assertSafeRelativeReleasePath(explicitEntry, 'V2 serverEntry');
    const parentPosix = dirname(serverEntryPosix);
    const defaultAddonsPosix =
      parentPosix === '.' || parentPosix === ''
        ? NATIVE_ADDONS_JSON
        : `${parentPosix}/${NATIVE_ADDONS_JSON}`;
    const nativeAddonsPosix =
      explicitAddons !== ''
        ? assertSafeRelativeReleasePath(explicitAddons, 'V2 nativeAddons')
        : defaultAddonsPosix;
    const isUnpacked = serverEntryPosix.toLowerCase().startsWith('resources/app.asar.unpacked/');
    const appAsarPosix = isUnpacked ? UNPACKED_APP_ASAR_REL : null;
    return {
      isUnpacked,
      serverEntryPosix,
      nativeAddonsPosix,
      appAsarPosix,
      serverEntryRel: join(...serverEntryPosix.split('/')),
      nativeAddonsRel: join(...nativeAddonsPosix.split('/')),
      appAsarRel: appAsarPosix ? join(...appAsarPosix.split('/')) : null,
    };
  }

  if (typeof dirPath === 'string' && dirPath.trim() !== '') {
    const unpackedEntryRel = join(...UNPACKED_SERVER_ENTRY_REL.split('/'));
    const unpackedAddonsRel = join(...UNPACKED_NATIVE_ADDONS_REL.split('/'));
    const unpackedAsarRel = join(...UNPACKED_APP_ASAR_REL.split('/'));
    if (
      isFileLeaf(join(dirPath, unpackedEntryRel)) &&
      isFileLeaf(join(dirPath, unpackedAddonsRel)) &&
      isFileLeaf(join(dirPath, unpackedAsarRel))
    ) {
      return {
        isUnpacked: true,
        serverEntryPosix: UNPACKED_SERVER_ENTRY_REL,
        nativeAddonsPosix: UNPACKED_NATIVE_ADDONS_REL,
        appAsarPosix: UNPACKED_APP_ASAR_REL,
        serverEntryRel: unpackedEntryRel,
        nativeAddonsRel: unpackedAddonsRel,
        appAsarRel: unpackedAsarRel,
      };
    }
    if (isFileLeaf(join(dirPath, SERVER_ENTRY_MJS)) && isFileLeaf(join(dirPath, NATIVE_ADDONS_JSON))) {
      return {
        isUnpacked: false,
        serverEntryPosix: SERVER_ENTRY_MJS,
        nativeAddonsPosix: NATIVE_ADDONS_JSON,
        appAsarPosix: null,
        serverEntryRel: SERVER_ENTRY_MJS,
        nativeAddonsRel: NATIVE_ADDONS_JSON,
        appAsarRel: null,
      };
    }
  }

  return null;
}

export function assertFullCommit(value) {
  const commit = typeof value === 'string' ? value.trim() : '';
  if (!FULL_COMMIT_RE.test(commit)) {
    throw new Error('sourceCommit must be the full 40-character commit selected for this build.');
  }
  return commit;
}

export function assertEvidenceRef(value, label) {
  const reference = typeof value === 'string' ? value.trim() : '';
  if (reference === '' || /[\r\n]/.test(reference)) {
    throw new Error(`${label} reference is required.`);
  }
  return reference;
}
