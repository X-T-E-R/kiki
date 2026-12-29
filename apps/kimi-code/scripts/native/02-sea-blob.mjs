import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { fail, run } from './exec.mjs';
import { parseNodeVersion } from './node-runtime.mjs';
import {
  appRoot,
  nativeBinPath,
  nativeBlobPath,
  nativeIntermediatesDir,
  nativeJsBundlePath,
  nativeManifestDir,
  nativeSeaConfigPath,
  targetTriple,
} from './paths.mjs';
import { collectWebAssets, webAssetManifestKey } from './web-assets.mjs';

async function ensureBundleExists() {
  try {
    await stat(nativeJsBundlePath());
  } catch {
    fail(`Native JS bundle not found at ${nativeJsBundlePath()}. Run 01-bundle.mjs first.`);
  }
}

export function seaExecArgv(_profile) {
  return [];
}

export function seaRuntimeOptions(profile) {
  return {
    execArgv: seaExecArgv(profile),
    execArgvExtension: 'env',
  };
}

export function seaCodeCacheEnabled(target, host = `${process.platform}-${process.arch}`) {
  return target === host;
}

/**
 * @param {string} [version]
 * @param {{ node_use_lief?: unknown } | undefined} [configVariables]
 */
export function nodeSupportsBuildSea(
  version = process.versions.node,
  configVariables = process.config?.variables,
) {
  if (configVariables?.node_use_lief === false) return false;
  const parsed = parseNodeVersion(version);
  if (parsed === null) return false;
  return parsed.major > 25 || (parsed.major === 25 && parsed.minor >= 5);
}

/**
 * Use Node's built-in `--build-sea` on Linux when supported (Node >= 25.5.0
 * with LIEF). `postject@1.0.0-alpha.6` ships an older LIEF build that zeroes
 * out `.gnu.hash` on Linux arm64 Node 26 ELF binaries (nodejs/postject#105),
 * causing `process.dlopen()` to fail on every native addon.
 *
 * @param {{ nodeVersion?: string; platform?: NodeJS.Platform; configVariables?: { node_use_lief?: unknown } | undefined }} [options]
 */
export function usesBuiltInSeaBuild({
  nodeVersion = process.versions.node,
  platform = process.platform,
  configVariables = process.config?.variables,
} = {}) {
  return platform === 'linux' && nodeSupportsBuildSea(nodeVersion, configVariables);
}

/**
 * @param {string} target
 * @param {boolean} [builtInBuild]
 * @param {NodeJS.Platform} [platform]
 */
export function seaOutputPath(
  target,
  builtInBuild = usesBuiltInSeaBuild(),
  platform = process.platform,
) {
  return builtInBuild ? nativeBinPath(target, platform) : nativeBlobPath();
}

async function writeSeaConfig(target, profile, builtInBuild) {
  const { collectNativeAssets, nativeAssetManifestKey, nativeAssetSummary } = await import('./assets.mjs');
  await mkdir(nativeIntermediatesDir(), { recursive: true });
  const { manifest, manifestJson, assets } = await collectNativeAssets({
    appRoot,
    target,
  });
  const web = await collectWebAssets({ appRoot, target });
  const manifestPath = resolve(nativeManifestDir(target), 'manifest.json');
  const webManifestPath = resolve(nativeIntermediatesDir(), 'web-assets', target, 'manifest.json');
  await mkdir(dirname(manifestPath), { recursive: true });
  await mkdir(dirname(webManifestPath), { recursive: true });
  await writeFile(manifestPath, manifestJson);
  await writeFile(webManifestPath, web.manifestJson);

  const seaAssets = {
    [nativeAssetManifestKey(target)]: manifestPath,
    [webAssetManifestKey(target)]: webManifestPath,
    ...assets,
    ...web.assets,
  };
  const config = {
    main: nativeJsBundlePath(),
    output: seaOutputPath(target, builtInBuild),
    assets: Object.fromEntries(
      Object.entries(seaAssets).sort(([a], [b]) => a.localeCompare(b)),
    ),
    disableExperimentalSEAWarning: true,
    useCodeCache: seaCodeCacheEnabled(target),
    useSnapshot: false,
    ...seaRuntimeOptions(profile),
  };
  await writeFile(nativeSeaConfigPath(), `${JSON.stringify(config, null, 2)}\n`);

  console.log(`Collected native assets for ${manifest.target}:`);
  for (const line of nativeAssetSummary(manifest)) {
    console.log(`- ${line}`);
  }
  console.log(
    `Collected web assets for ${web.manifest.target}: ${web.manifest.files.length} files`,
  );
}

export async function runSeaBlobStep({ profile = 'local' } = {}) {
  await ensureBundleExists();
  const target = targetTriple();
  const builtInBuild = usesBuiltInSeaBuild();
  await writeSeaConfig(target, profile, builtInBuild);
  if (builtInBuild) {
    console.log(`Prepared built-in SEA config for ${target}; executable will be built via node --build-sea.`);
    return;
  }
  await run(process.execPath, ['--experimental-sea-config', nativeSeaConfigPath()]);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await runSeaBlobStep();
}
