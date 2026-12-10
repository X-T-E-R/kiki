import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const appRoot = resolve(import.meta.dirname, '../..');
const req = createRequire(import.meta.url);
const root = await mkdtemp(join(tmpdir(), 'kiki-cli-install-'));
try {
  const home = join(root, 'home');
  const temp = join(root, 'temp');
  const cache = join(root, 'cache');
  for (const path of [home, temp, cache]) await mkdir(path);
  const env = {
    ...process.env, NODE_PATH: '', NODE_OPTIONS: '',
    KIKI_HOME: home, KIKI_CACHE_DIR: cache, KIKI_AUTH_NATIVE_SMOKE: '1',
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TMP: temp, TEMP: temp, TMPDIR: temp, npm_config_cache: join(root, 'npm-cache'),
  };
  const options = { cwd: root, env, encoding: 'utf8' };
  function npm(args, cwd = root) {
    return process.platform === 'win32'
      ? execFileSync(process.execPath, [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args], { ...options, cwd })
      : execFileSync('npm', args, { ...options, cwd });
  }
  function pack(dir) {
    const filename = npm(['pack', '--silent', '--ignore-scripts', '--pack-destination', root], dir).trim();
    return join(root, filename);
  }

  const tarball = pack(join(appRoot, 'dist-npm/lite'));
  const ws = pack(dirname(req.resolve('ws/package.json')));
  npm(['install', '--prefix', root, '--offline', '--ignore-scripts', '--omit=optional', '--no-audit', '--no-fund', ws, tarball]);
  const installed = join(root, 'node_modules/kiki-agent-lite');
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
  if (manifest.dependencies?.['@kiki/auth-native']) throw new Error('npm payload unexpectedly depends on unpublished native package');
  const output = execFileSync(process.execPath, [join(installed, manifest.bin.kiki), '--version'], { ...options, timeout: 120_000 });
  if (!output.includes('Auth native smoke passed:')) throw new Error(output);
  console.log(output.trim());
} finally {
  await rm(root, { recursive: true, force: true });
}
