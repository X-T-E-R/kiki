import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const packageRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(packageRoot, '../..');
if (process.env.KIKI_TANTIVY_NATIVE_ARTIFACT_ROOT || process.env.KIKI_AUTH_NATIVE_ARTIFACT_ROOT) {
  console.log('Skipping host tantivy-native rebuild during multi-lane artifact assembly');
  process.exit(0);
}
const target = process.env.KIKI_BUILD_TARGET ?? `${process.platform}-${process.arch}`;
const triples = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'win32-x64': 'x86_64-pc-windows-msvc',
};
if (!Object.hasOwn(triples, target)) {
  throw new Error(`Unsupported tantivy-native build target: ${target}`);
}
if (target !== `${process.platform}-${process.arch}`) {
  throw new Error(
    `Build tantivy-native ${target} on its matching host lane; current host is ${process.platform}-${process.arch}`,
  );
}
const scratch = resolve(repoRoot, '.tmp/tantivy-native-build');
const cargoTarget = process.env.CARGO_TARGET_DIR
  ? resolve(packageRoot, process.env.CARGO_TARGET_DIR)
  : resolve(scratch, 'target');
const env = {
  ...process.env,
  CARGO_TARGET_DIR: cargoTarget,
};
if (process.env.CARGO_HOME) {
  env.CARGO_HOME = resolve(packageRoot, process.env.CARGO_HOME);
}
const lockFile = resolve(packageRoot, 'Cargo.lock');
const cargoArgs = ['build', '--release', '--target', triples[target]];
if (existsSync(lockFile)) cargoArgs.push('--locked');
const result = spawnSync('cargo', cargoArgs, {
  cwd: packageRoot,
  env,
  stdio: 'inherit',
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
const library = target.startsWith('win32-')
  ? 'kiki_tantivy_native.dll'
  : target.startsWith('darwin-')
    ? 'libkiki_tantivy_native.dylib'
    : 'libkiki_tantivy_native.so';
const destination = resolve(packageRoot, 'prebuilds', target);
mkdirSync(destination, { recursive: true });
copyFileSync(
  resolve(cargoTarget, triples[target], 'release', library),
  resolve(destination, 'tantivy-native.node'),
);
console.log(`Built tantivy-native N-API 8 binding: ${target}`);
