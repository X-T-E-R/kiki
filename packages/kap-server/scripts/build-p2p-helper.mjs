import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const builds = new Map();
const serverRoot = fileURLToPath(new URL('../', import.meta.url));
const goModuleDir = join(serverRoot, 'go-p2p-helper');

function resolveGoEnv(target) {
  const [platform, arch] = String(target).split('-');
  const goos = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : 'linux';
  const goarch = arch === 'arm64' ? 'arm64' : 'amd64';
  return { goos, goarch, binaryName: goos === 'windows' ? 'kiki-p2p-helper.exe' : 'kiki-p2p-helper' };
}

export function p2pHelperBinaryName(target = `${process.platform}-${process.arch}`) {
  return resolveGoEnv(target).binaryName;
}

export async function buildP2pHelper({
  target = `${process.platform}-${process.arch}`,
  outputDir = join(serverRoot, 'dist', 'bin'),
  prebuiltPath,
} = {}) {
  const root = resolve(outputDir);
  const { goos, goarch, binaryName } = resolveGoEnv(target);
  const key = `${root}:${target}:${prebuiltPath ?? ''}`;
  if (builds.has(key)) return builds.get(key);
  const build = (async () => {
    await mkdir(root, { recursive: true });
    const scratch = await mkdtemp(join(root, '.p2p-build-'));
    const temporary = join(scratch, binaryName);
    const destination = join(root, binaryName);
    try {
      if (prebuiltPath) {
        const bytes = await readFile(prebuiltPath);
        await writeFile(temporary, bytes);
      } else {
        await execute(
          'go',
          ['build', '-trimpath', '-ldflags=-s -w', '-o', temporary, '.'],
          {
            cwd: goModuleDir,
            env: {
              ...process.env,
              CGO_ENABLED: '0',
              GOOS: goos,
              GOARCH: goarch,
            },
            timeout: 180_000,
            windowsHide: true,
          },
        );
      }
      const bytes = await readFile(temporary);
      await rename(temporary, destination);
      return { path: destination, binaryName, bytes };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  })();
  builds.set(key, build);
  void build.catch(() => { builds.delete(key); });
  return build;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await buildP2pHelper();
  process.stdout.write(`Built ${result.path} (${result.bytes.byteLength} bytes)\n`);
}
