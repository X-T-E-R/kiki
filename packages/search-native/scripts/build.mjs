import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const packageRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(packageRoot, '../..');
const optional = process.argv.includes('--optional');
const target = process.env.KIKI_BUILD_TARGET ?? `${process.platform}-${process.arch}`;
const REQUIRED_TARGETS = new Set(['win32-x64']);
const allowSkipOnFailure = optional && !REQUIRED_TARGETS.has(target);

if (process.env.KIKI_AUTH_NATIVE_ARTIFACT_ROOT && target !== `${process.platform}-${process.arch}`) {
  console.log(`Skipping host search-native build for ${target} during prebuilt artifact assembly`);
  process.exit(0);
}

const triples = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'win32-x64': 'x86_64-pc-windows-msvc',
};
if (!Object.hasOwn(triples, target)) {
  throw new Error(`Unsupported search-native build target: ${target}`);
}
if (target !== `${process.platform}-${process.arch}`) {
  if (allowSkipOnFailure) {
    console.warn(`Skipping optional search-native build for ${target} on host ${process.platform}-${process.arch}`);
    process.exit(0);
  }
  throw new Error(`Build search-native ${target} on its matching host lane; current host is ${process.platform}-${process.arch}`);
}
const scratch = resolve(repoRoot, '.tmp/search-native-build');
const cargoTarget = process.env.CARGO_TARGET_DIR
  ? resolve(packageRoot, process.env.CARGO_TARGET_DIR)
  : resolve(scratch, 'target');
const env = {
  ...process.env,
  CARGO_TARGET_DIR: cargoTarget,
};
if (!env.CARGO_HOME) {
  env.CARGO_HOME = resolve(scratch, 'cargo-home');
}
mkdirSync(env.CARGO_HOME, { recursive: true });
const args = ['build', '--release', '--target', triples[target]];
if (existsSync(resolve(packageRoot, 'Cargo.lock'))) {
  args.push('--locked');
}
const result = spawnSync('cargo', args, {
  cwd: packageRoot,
  env,
  stdio: 'inherit',
});
if (result.error || result.status !== 0) {
  if (allowSkipOnFailure) {
    const reason = result.error ? result.error.message : `exit code ${result.status ?? 1}`;
    console.warn(`Skipping optional search-native build for ${target}: ${reason}`);
    process.exit(0);
  }
  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}
const library = target.startsWith('win32-')
  ? 'kiki_search_native.dll'
  : target.startsWith('darwin-')
    ? 'libkiki_search_native.dylib'
    : 'libkiki_search_native.so';
const destination = resolve(packageRoot, 'prebuilds', target);
mkdirSync(destination, { recursive: true });
copyFileSync(
  resolve(cargoTarget, triples[target], 'release', library),
  resolve(destination, 'search-native.node'),
);
console.log(`Built search-native N-API 8 binding: ${target}`);
