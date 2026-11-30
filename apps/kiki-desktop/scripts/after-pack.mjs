import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { flipFuses, FuseV1Options, FuseVersion } from '@electron/fuses';
import { verifyBinaryArchitecture } from './stage-node-runtime.mjs';
import { verifyElectronBinaryFuses } from './verify-fuses.mjs';

const ARCH_NUM_TO_NODE = new Map([
  [1, 'x64'],
  [3, 'arm64'],
]);

function resolvePackagedBinaryPath(context) {
  const { electronPlatformName, appOutDir, packager } = context;
  const executableName = packager.executableName || 'kiki-desktop';
  const productFilename = packager.appInfo.productFilename;
  if (electronPlatformName === 'win32') {
    return join(appOutDir, `${executableName}.exe`);
  }
  if (electronPlatformName === 'darwin') {
    return join(appOutDir, `${productFilename}.app`, 'Contents', 'MacOS', productFilename);
  }
  return join(appOutDir, executableName);
}

function resolvePackagedResourcesPath(context) {
  const { electronPlatformName, appOutDir, packager } = context;
  const productFilename = packager.appInfo.productFilename;
  if (electronPlatformName === 'darwin') {
    return join(appOutDir, `${productFilename}.app`, 'Contents', 'Resources');
  }
  return join(appOutDir, 'resources');
}

export default async function afterPack(context) {
  const binaryPath = resolvePackagedBinaryPath(context);
  await flipFuses(binaryPath, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: context.electronPlatformName === 'darwin',
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });

  const verification = await verifyElectronBinaryFuses(binaryPath, { packaged: true });
  if (!verification.ok) {
    throw new Error(
      `Electron fuse verification failed after packaging ${binaryPath}:\n${verification.failures.join('\n')}`,
    );
  }

  const resourcesDir = resolvePackagedResourcesPath(context);
  const bundledNodePath =
    context.electronPlatformName === 'win32'
      ? join(resourcesDir, 'runtime', 'node', 'node.exe')
      : join(resourcesDir, 'runtime', 'node', 'bin', 'node');
  if (!existsSync(bundledNodePath)) {
    throw new Error(`Bundled Node 24 runtime missing after pack: ${bundledNodePath}`);
  }
  const archName =
    typeof context.arch === 'string'
      ? context.arch
      : ARCH_NUM_TO_NODE.get(context.arch) ?? process.arch;
  const target = `${context.electronPlatformName}-${archName}`;
  verifyBinaryArchitecture(bundledNodePath, target);
  if (context.electronPlatformName !== 'win32') {
    chmodSync(bundledNodePath, 0o755);
  }

  const serverEntryPath = join(
    resourcesDir,
    'app.asar.unpacked',
    'dist',
    'server',
    'server-entry.mjs',
  );
  if (!existsSync(serverEntryPath)) {
    throw new Error(`Unpacked server-entry.mjs missing after pack: ${serverEntryPath}`);
  }
}
