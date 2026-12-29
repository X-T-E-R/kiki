import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const packageRoot = resolve(import.meta.dirname, '..');
const target = process.env.KIKI_BUILD_TARGET ?? `${process.platform}-${process.arch}`;
const argIndex = process.argv.indexOf('--artifact-root');
const artifactRootArg = argIndex >= 0 ? process.argv[argIndex + 1] : undefined;
const artifactRoot = artifactRootArg
  ? resolve(process.cwd(), artifactRootArg)
  : process.env.KIKI_TANTIVY_NATIVE_ARTIFACT_ROOT
    ? resolve(process.cwd(), process.env.KIKI_TANTIVY_NATIVE_ARTIFACT_ROOT)
    : resolve(packageRoot, 'dist/artifacts/tantivy-native');

const source = resolve(packageRoot, 'prebuilds', target, 'tantivy-native.node');
if (!existsSync(source)) {
  console.log(`Skipped tantivy-native lane stage for ${target}: prebuild not present`);
  process.exit(0);
}
const destDir = resolve(artifactRoot, target);
mkdirSync(destDir, { recursive: true });
const dest = resolve(destDir, 'tantivy-native.node');
copyFileSync(source, dest);
console.log(`Staged tantivy-native lane artifact: ${target}; ${dest}`);
