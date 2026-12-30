import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import release from '../../../../packages/agent-core-v2/src/app/plugin/diveRelease.json' with { type: 'json' };

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function collectDiveAssets({ appRoot, target, assetDir = process.env.KIKI_DIVE_PREREQUISITE_ASSET_DIR }) {
  const runtimeFiles = [];
  const assets = {};
  if (!assetDir) return { runtimeFiles, assets };
  const root = resolve(assetDir);
  const index = join(root, 'neutral-assets-manifest.json');
  const manifest = JSON.parse(await readFile(index, 'utf8'));
  const { runtime } = release;
  if (manifest.manifestVersion !== 2 || manifest.product !== release.id || manifest.line !== 'engine-neutral' ||
      manifest.version !== runtime.version || manifest.plugin?.version !== release.version ||
      manifest.plugin.archive !== release.archive || manifest.plugin.bytes !== release.bytes || manifest.plugin.sha256 !== release.sha256) {
    throw new Error('Kiki Dive release does not match the pinned plugin and neutral runtime');
  }
  const spec = runtime.targets.find((item) => `${item.platform}-${item.arch}` === target);
  if (!spec) throw new Error(`Missing pinned Kiki Dive release for ${target}`);
  const item = manifest.targets?.[spec.target];
  const prefix = `native/${spec.target}/runtime`;
  if (item?.sha256 !== spec.sha256 || item.target !== spec.target || item.binary !== spec.binary ||
      item.bundlePath !== `${runtime.version}/${spec.target}` || item.archive !== spec.archive ||
      item.runtimeAssetKey !== `${prefix}/${spec.binary}` || item.platform !== spec.platform || item.arch !== spec.arch) {
    throw new Error(`Invalid Kiki Dive runtime metadata for ${target}`);
  }
  const add = async (key, file, relativePath, mode) => {
    const assetKey = `${prefix}/${relativePath}`;
    const sha256 = digest(await readFile(file));
    runtimeFiles.push({ key, assetKey, relativePath: `${prefix}/${relativePath}`, sha256, mode });
    assets[assetKey] = file;
    return sha256;
  };
  if (await add('dive-plugin', join(root, release.archive), release.archive) !== release.sha256) {
    throw new Error('Kiki Dive plugin SHA-256 mismatch');
  }
  await add('dive-release', index, 'neutral-assets-manifest.json');
  const nested = join(root, item.bundlePath, spec.archive);
  const archive = existsSync(nested) ? nested : join(root, spec.archive);
  if (!existsSync(archive)) return { runtimeFiles, assets };
  if (digest(await readFile(archive)) !== spec.sha256) throw new Error('Kiki Dive runtime SHA-256 mismatch');
  const stage = resolve(appRoot, 'dist-native', 'intermediates', 'native-assets', target, 'dive');
  await rm(stage, { recursive: true, force: true });
  const { extractBinaryZip } = await import('../../../../packages/agent-core-v2/src/os/backends/node-local/binaryArchive.ts');
  await extractBinaryZip(archive, stage);
  const bundle = join(stage, item.bundlePath);
  const files = (await readdir(bundle, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  for (const entry of files) {
    const file = join(entry.parentPath, entry.name);
    const name = file.slice(bundle.length + 1).replaceAll('\\', '/');
    await add(`dive/${name}`, file, name, name === spec.binary ? 0o755 : undefined);
  }
  for (const name of [spec.binary, ...runtime.requiredAssets, ...item.requiredAssets]) {
    if (!assets[`${prefix}/${name}`]) throw new Error(`Missing Kiki Dive runtime asset: ${name}`);
  }
  return { runtimeFiles, assets };
}
