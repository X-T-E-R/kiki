import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { NODE_RUNTIME_RANGE } from '../native/node-runtime.mjs';

export const NPM_DISTRIBUTIONS = [['lite', 'kiki-agent-lite'], ['full', 'kiki-agent']];
const LEGAL_NOTICE_FILES = ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md'];

function resolveLegalNoticePath(root, fileName) {
  const candidates = [
    resolve(root, fileName),
    resolve(root, '../..', fileName),
    resolve(import.meta.dirname, '../../../..', fileName),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Required legal notice file missing: ${fileName}`);
}

export async function stageNpmDistributions(root = resolve(import.meta.dirname, '../..')) {
  const source = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  const destination = resolve(root, 'dist-npm');
  const desktopVersion = JSON.parse(await readFile(resolve(root, '../kiki-gui/package.json'), 'utf8')).version;
  if (source.version !== desktopVersion) throw new Error(`CLI ${source.version} and desktop ${desktopVersion} must use the same release version`);

  await rm(destination, { recursive: true, force: true });
  for (const [kind, name] of NPM_DISTRIBUTIONS) {
    const dir = resolve(destination, kind);
    await mkdir(dir, { recursive: true });
    for (const asset of ['dist', 'native', 'README.md']) {
      await cp(resolve(root, asset), resolve(dir, asset), { recursive: true });
    }
    for (const notice of LEGAL_NOTICE_FILES) {
      await cp(resolveLegalNoticePath(root, notice), resolve(dir, notice));
    }
    const manifest = {
      name,
      version: source.version,
      description: kind === 'lite'
        ? 'Kiki (kiki-agent-lite) — Multi-Model AI Agent Workbench CLI/TUI (Node.js)'
        : 'Kiki (kiki-agent) — Multi-Model AI Agent Workbench (Desktop GUI, TUI, and Web UI)',
      license: source.license,
      homepage: source.homepage,
      repository: source.repository,
      bugs: source.bugs,
      keywords: source.keywords,
      type: 'module',
      bin: { kiki: 'dist/main.mjs' },
      engines: { node: NODE_RUNTIME_RANGE },
      dependencies: { ws: source.dependencies.ws },
      optionalDependencies: source.optionalDependencies,
      files: kind === 'lite'
        ? ['dist', 'native', 'README.md', ...LEGAL_NOTICE_FILES]
        : ['dist', 'native', 'desktop', 'scripts', 'README.md', ...LEGAL_NOTICE_FILES],
      publishConfig: { access: 'public', registry: 'https://registry.npmjs.org/' },
    };
    if (kind === 'full') {
      manifest.scripts = { postinstall: 'node scripts/desktop-postinstall.mjs' };
      await cp(resolve(root, 'scripts/npm/desktop-postinstall.mjs'), resolve(dir, 'scripts/desktop-postinstall.mjs'));
    }
    await writeFile(resolve(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`Staged ${name}@${source.version}: ${dir}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await stageNpmDistributions();
}
