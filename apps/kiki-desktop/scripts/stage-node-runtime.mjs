#!/usr/bin/env node
/* eslint-disable no-console -- Build staging script for bundled official Node runtime. */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  closeSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isDirectCliInvocation } from './lib/is-direct-run.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = resolve(SCRIPT_DIR, '..');
const REPO_ROOT = resolve(DESKTOP_ROOT, '..', '..');
const DEFAULT_OUTPUT_DIR = resolve(DESKTOP_ROOT, 'dist', 'runtime', 'node');
const RUNTIME_MANIFEST_SCHEMA = 1;

export const PINNED_NODE_VERSION = '26.15.1';
const NODE_DIST_BASE_URL = `https://nodejs.org/dist/v${PINNED_NODE_VERSION}`;

export const NODE_RUNTIME_TARGETS = Object.freeze({
  'win32-x64': Object.freeze({
    archive: `node-v${PINNED_NODE_VERSION}-win-x64.zip`,
    sha256: 'd2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e',
    binaryRel: 'node.exe',
    archiveBinaryRel: `node-v${PINNED_NODE_VERSION}-win-x64/node.exe`,
    archiveLicenseRel: `node-v${PINNED_NODE_VERSION}-win-x64/LICENSE`,
    format: 'zip',
    arch: 'x64',
    platform: 'win32',
  }),
  'darwin-x64': Object.freeze({
    archive: `node-v${PINNED_NODE_VERSION}-darwin-x64.tar.xz`,
    sha256: 'ebe87985d5839d0a8e44eadaab59b7beb8c06e5f76edd492c3f00c4859311fc9',
    binaryRel: 'bin/node',
    archiveBinaryRel: `node-v${PINNED_NODE_VERSION}-darwin-x64/bin/node`,
    archiveLicenseRel: `node-v${PINNED_NODE_VERSION}-darwin-x64/LICENSE`,
    format: 'tar.xz',
    arch: 'x64',
    platform: 'darwin',
  }),
  'darwin-arm64': Object.freeze({
    archive: `node-v${PINNED_NODE_VERSION}-darwin-arm64.tar.xz`,
    sha256: '6c0bb15defe2f5ce840456c1fbb47a9e53a5783ae6a6da0014b73bb81f0d2d20',
    binaryRel: 'bin/node',
    archiveBinaryRel: `node-v${PINNED_NODE_VERSION}-darwin-arm64/bin/node`,
    archiveLicenseRel: `node-v${PINNED_NODE_VERSION}-darwin-arm64/LICENSE`,
    format: 'tar.xz',
    arch: 'arm64',
    platform: 'darwin',
  }),
  'linux-x64': Object.freeze({
    archive: `node-v${PINNED_NODE_VERSION}-linux-x64.tar.xz`,
    sha256: '382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae',
    binaryRel: 'bin/node',
    archiveBinaryRel: `node-v${PINNED_NODE_VERSION}-linux-x64/bin/node`,
    archiveLicenseRel: `node-v${PINNED_NODE_VERSION}-linux-x64/LICENSE`,
    format: 'tar.xz',
    arch: 'x64',
    platform: 'linux',
  }),
});

export function resolveBundledNodeRelativePath(platform = process.platform) {
  return platform === 'win32'
    ? 'resources/runtime/node/node.exe'
    : 'resources/runtime/node/bin/node';
}

export function readPinnedNvmrcVersion(repoRoot = REPO_ROOT) {
  const nvmrcPath = join(repoRoot, '.nvmrc');
  if (!existsSync(nvmrcPath)) {
    throw new Error(`Missing .nvmrc at ${nvmrcPath}`);
  }
  const version = readFileSync(nvmrcPath, 'utf8').trim().replace(/^v/, '');
  if (version !== PINNED_NODE_VERSION) {
    throw new Error(
      `Node runtime pin mismatch: .nvmrc specifies "${version}" but stage-node-runtime.mjs pins "${PINNED_NODE_VERSION}". Update PINNED_NODE_VERSION and verified SHA-256 checksums together.`,
    );
  }
  return version;
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex').toLowerCase();
}

function readHeaderBytes(filePath, maxBytes = 512) {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

export function verifyBinaryArchitecture(binaryPath, target) {
  if (!existsSync(binaryPath)) {
    throw new Error(`Bundled Node binary missing: ${binaryPath}`);
  }
  const header = readHeaderBytes(binaryPath, 512);
  if (header.length < 64) {
    throw new Error(`Bundled Node binary is truncated (${header.length} bytes): ${binaryPath}`);
  }

  if (target === 'win32-x64') {
    if (header.readUInt16LE(0) !== 0x5a4d) {
      throw new Error(`Expected Windows PE (MZ) binary for ${target}: ${binaryPath}`);
    }
    const peOffset = header.readUInt32LE(0x3c);
    if (peOffset + 6 > header.length) {
      const fullHeader = readHeaderBytes(binaryPath, peOffset + 8);
      if (fullHeader.readUInt32LE(peOffset) !== 0x00004550) {
        throw new Error(`Invalid PE signature for ${target}: ${binaryPath}`);
      }
      const machine = fullHeader.readUInt16LE(peOffset + 4);
      if (machine !== 0x8664) {
        throw new Error(`Expected PE x64 (0x8664) for ${target}, got 0x${machine.toString(16)}: ${binaryPath}`);
      }
      return;
    }
    if (header.readUInt32LE(peOffset) !== 0x00004550) {
      throw new Error(`Invalid PE signature for ${target}: ${binaryPath}`);
    }
    const machine = header.readUInt16LE(peOffset + 4);
    if (machine !== 0x8664) {
      throw new Error(`Expected PE x64 (0x8664) for ${target}, got 0x${machine.toString(16)}: ${binaryPath}`);
    }
    return;
  }

  if (target === 'darwin-x64' || target === 'darwin-arm64') {
    const magicBE = header.readUInt32BE(0);
    const magicLE = header.readUInt32LE(0);
    const isMachO64LE = magicLE === 0xfeedfacf;
    const isMachO64BE = magicBE === 0xfeedfacf;
    const isFat = magicBE === 0xcafebabe || magicLE === 0xcafebabe;
    if (!isMachO64LE && !isMachO64BE && !isFat) {
      throw new Error(`Expected Mach-O 64-bit binary for ${target}, got magic 0x${magicBE.toString(16)}: ${binaryPath}`);
    }
    if (!isFat) {
      const cpuType = isMachO64LE ? header.readUInt32LE(4) : header.readUInt32BE(4);
      const expectedCpu = target === 'darwin-arm64' ? 0x0100000c : 0x01000007;
      if (cpuType !== expectedCpu) {
        throw new Error(
          `Expected Mach-O cpuType 0x${expectedCpu.toString(16)} for ${target}, got 0x${cpuType.toString(16)}: ${binaryPath}`,
        );
      }
    }
    return;
  }

  if (target === 'linux-x64') {
    if (
      header[0] !== 0x7f ||
      header[1] !== 0x45 ||
      header[2] !== 0x4c ||
      header[3] !== 0x46
    ) {
      throw new Error(`Expected ELF binary for ${target}: ${binaryPath}`);
    }
    const elfClass = header[4];
    const machine = header.readUInt16LE(18);
    if (elfClass !== 2 || machine !== 0x3e) {
      throw new Error(
        `Expected ELF64 x86_64 (class=2, machine=0x3e) for ${target}, got class=${elfClass} machine=0x${machine.toString(16)}: ${binaryPath}`,
      );
    }
    return;
  }

  throw new Error(`Unsupported desktop Node runtime target: ${target}`);
}

function resolveCacheDir(explicitCacheDir, env = process.env) {
  const configured =
    explicitCacheDir?.trim() ||
    env['KIKI_NODE_RUNTIME_CACHE']?.trim() ||
    env['KIKI_NODE_RUNTIME_CACHE_DIR']?.trim();
  if (configured) return resolve(configured);
  return resolve(tmpdir(), 'kiki-node-runtime-cache');
}

async function downloadFile(url, destPath) {
  const mirrorBase = process.env['KIKI_NODE_DIST_MIRROR']?.trim().replace(/\/+$/, '');
  const urls = mirrorBase ? [`${mirrorBase}/v${PINNED_NODE_VERSION}/${url.split('/').at(-1)}`, url] : [url];
  const errors = [];

  for (const candidateUrl of urls) {
    try {
      const response = await fetch(candidateUrl, {
        redirect: 'follow',
        signal: AbortSignal.timeout(180_000),
      });
      if (!response.ok || !response.body) {
        errors.push(`${candidateUrl} -> HTTP ${response.status}`);
        continue;
      }
      await pipeline(Readable.fromWeb(response.body), createWriteStream(destPath));
      return;
    } catch (error) {
      errors.push(`${candidateUrl} -> ${error instanceof Error ? error.message : String(error)}`);
      rmSync(destPath, { force: true });
    }
  }

  for (const candidateUrl of urls) {
    const curl = spawnSync('curl', ['-fsSL', '--retry', '2', '-o', destPath, candidateUrl], {
      encoding: 'utf8',
      timeout: 180_000,
    });
    if (curl.status === 0 && existsSync(destPath)) {
      return;
    }
    errors.push(`curl ${candidateUrl} -> exit=${curl.status} ${(curl.stderr || '').trim()}`);
    rmSync(destPath, { force: true });
  }

  throw new Error(`Failed to download Node ${PINNED_NODE_VERSION} runtime archive:\n  - ${errors.join('\n  - ')}`);
}

async function ensureVerifiedArchive(spec, { cacheDir, explicitArchive }) {
  if (explicitArchive) {
    const resolvedArchive = resolve(explicitArchive);
    if (!existsSync(resolvedArchive)) {
      throw new Error(`Explicit Node runtime archive does not exist: ${resolvedArchive}`);
    }
    const actual = await sha256File(resolvedArchive);
    if (actual !== spec.sha256) {
      throw new Error(
        `SHA-256 mismatch for ${resolvedArchive}: expected ${spec.sha256}, got ${actual}`,
      );
    }
    return resolvedArchive;
  }

  mkdirSync(cacheDir, { recursive: true });
  const cachedArchive = join(cacheDir, spec.archive);
  if (existsSync(cachedArchive)) {
    const actual = await sha256File(cachedArchive);
    if (actual === spec.sha256) {
      return cachedArchive;
    }
    console.warn(`[stage-node-runtime] Discarding corrupted cached archive ${cachedArchive} (sha256=${actual})`);
    rmSync(cachedArchive, { force: true });
  }

  const downloadTemp = join(cacheDir, `.${spec.archive}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  const url = `${NODE_DIST_BASE_URL}/${spec.archive}`;
  console.log(`[stage-node-runtime] Downloading ${url}...`);
  try {
    await downloadFile(url, downloadTemp);
    const actual = await sha256File(downloadTemp);
    if (actual !== spec.sha256) {
      throw new Error(
        `Downloaded Node runtime archive failed SHA-256 verification for ${spec.archive}: expected ${spec.sha256}, got ${actual}`,
      );
    }
    try {
      renameSync(downloadTemp, cachedArchive);
    } catch {
      if (!existsSync(cachedArchive) || (await sha256File(cachedArchive)) !== spec.sha256) {
        copyFileSync(downloadTemp, cachedArchive);
      }
      rmSync(downloadTemp, { force: true });
    }
    return cachedArchive;
  } catch (error) {
    rmSync(downloadTemp, { force: true });
    throw error;
  }
}

function extractOnlyBinaryAndLicense(archivePath, spec, stagingDir) {
  const extractTmp = join(stagingDir, '.extract');
  mkdirSync(extractTmp, { recursive: true });
  try {
    const tarArgs =
      spec.format === 'zip'
        ? ['-xf', archivePath, '-C', extractTmp, spec.archiveBinaryRel, spec.archiveLicenseRel]
        : ['-xJf', archivePath, '-C', extractTmp, spec.archiveBinaryRel, spec.archiveLicenseRel];

    const tarCmd =
      process.platform === 'win32' && existsSync(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe'))
        ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe')
        : 'tar';

    const tarRes = spawnSync(tarCmd, tarArgs, { encoding: 'utf8', timeout: 120_000 });
    if (tarRes.status !== 0) {
      throw new Error(
        `Failed to extract ${spec.archiveBinaryRel} from ${archivePath} using ${tarCmd} (exit=${tarRes.status}): ${tarRes.stderr || tarRes.stdout}`,
      );
    }

    const extractedBin = join(extractTmp, ...spec.archiveBinaryRel.split('/'));
    const extractedLicense = join(extractTmp, ...spec.archiveLicenseRel.split('/'));
    if (!existsSync(extractedBin)) {
      throw new Error(`Archive ${archivePath} did not contain expected binary ${spec.archiveBinaryRel}`);
    }
    if (!existsSync(extractedLicense)) {
      throw new Error(`Archive ${archivePath} did not contain expected LICENSE ${spec.archiveLicenseRel}`);
    }

    const destBin = join(stagingDir, ...spec.binaryRel.split('/'));
    mkdirSync(dirname(destBin), { recursive: true });
    copyFileSync(extractedBin, destBin);
    if (spec.platform !== 'win32') {
      chmodSync(destBin, 0o755);
    }

    const destLicense = join(stagingDir, 'LICENSE');
    copyFileSync(extractedLicense, destLicense);
    return destBin;
  } finally {
    rmSync(extractTmp, { recursive: true, force: true });
  }
}

function probeHostNodeBinary(binaryPath) {
  const probeCode = [
    "import { getHeapStatistics } from 'node:v8';",
    `if (process.version !== 'v${PINNED_NODE_VERSION}') throw new Error('Unexpected Node version: ' + process.version);`,
    "if (process.versions.electron !== undefined) throw new Error('Bundled Node must not be Electron');",
    "if (process.config?.variables?.v8_enable_pointer_compression === 1) throw new Error('Bundled Node must not have 4 GiB V8 pointer compression cage enabled');",
    'const heapMb = Math.round(getHeapStatistics().heap_size_limit / 1048576);',
    'if (heapMb < 7500) throw new Error("Expected uncaged 8192 MiB heap limit, got " + heapMb + " MiB");',
    "console.log(JSON.stringify({ version: process.version, modules: process.versions.modules, heapMb }));",
  ].join('\n');

  const env = { ...process.env };
  delete env['ELECTRON_RUN_AS_NODE'];
  delete env['NODE_OPTIONS'];

  const probe = spawnSync(
    binaryPath,
    ['--use-system-ca', '--max-old-space-size=8192', '--input-type=module', '-e', probeCode],
    {
      env,
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  if (probe.status !== 0) {
    throw new Error(
      `Bundled Node ${PINNED_NODE_VERSION} runtime probe failed (exit=${probe.status}):\nstdout: ${probe.stdout}\nstderr: ${probe.stderr}`,
    );
  }
  return JSON.parse(probe.stdout.trim());
}

export async function stageNodeRuntime({
  target = process.env['KIKI_BUILD_TARGET'] ?? `${process.platform}-${process.arch}`,
  outputDir = DEFAULT_OUTPUT_DIR,
  cacheDir,
  explicitArchive = process.env['KIKI_NODE_ARCHIVE_PATH'],
  force = false,
  env = process.env,
} = {}) {
  const pinnedVersion = readPinnedNvmrcVersion(REPO_ROOT);
  const spec = NODE_RUNTIME_TARGETS[target];
  if (!spec) {
    throw new Error(
      `Unsupported desktop Node runtime target "${target}". Supported desktop targets: ${Object.keys(NODE_RUNTIME_TARGETS).join(', ')}`,
    );
  }

  const resolvedOutput = resolve(outputDir);
  const resolvedCache = resolveCacheDir(cacheDir, env);
  const expectedBinPath = join(resolvedOutput, ...spec.binaryRel.split('/'));
  const expectedLicensePath = join(resolvedOutput, 'LICENSE');
  const manifestPath = join(resolvedOutput, 'runtime-manifest.json');

  if (!force && existsSync(manifestPath) && existsSync(expectedBinPath) && existsSync(expectedLicensePath)) {
    try {
      const existing = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (
        existing.schemaVersion === RUNTIME_MANIFEST_SCHEMA &&
        existing.nodeVersion === pinnedVersion &&
        existing.target === target &&
        existing.archiveSha256 === spec.sha256 &&
        existing.binaryRelativePath === spec.binaryRel &&
        (await sha256File(expectedBinPath)) === existing.sha256
      ) {
        verifyBinaryArchitecture(expectedBinPath, target);
        if (spec.platform !== 'win32') {
          chmodSync(expectedBinPath, 0o755);
        }
        return {
          reused: true,
          target,
          nodeVersion: pinnedVersion,
          outputDir: resolvedOutput,
          binaryPath: expectedBinPath,
          binaryRelativePath: spec.binaryRel,
          sha256: existing.sha256,
          bytes: existing.bytes,
        };
      }
    } catch {
      // Rebuild cleanly if existing staged runtime cannot be verified.
    }
  }

  const archivePath = await ensureVerifiedArchive(spec, {
    cacheDir: resolvedCache,
    explicitArchive,
  });

  const stagingDir = `${resolvedOutput}.staging-${process.pid}-${randomUUID().slice(0, 8)}`;
  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(stagingDir, { recursive: true });

  try {
    const stagedBin = extractOnlyBinaryAndLicense(archivePath, spec, stagingDir);
    verifyBinaryArchitecture(stagedBin, target);
    if (target === `${process.platform}-${process.arch}`) {
      const probe = probeHostNodeBinary(stagedBin);
      console.log(
        `[stage-node-runtime] Verified host Node runtime ${probe.version} (ABI ${probe.modules}, uncaged 8GiB probe=${probe.heapMb} MiB)`,
      );
    }

    const binStat = statSync(stagedBin);
    const binSha256 = await sha256File(stagedBin);
    const manifest = {
      schemaVersion: RUNTIME_MANIFEST_SCHEMA,
      nodeVersion: pinnedVersion,
      target,
      platform: spec.platform,
      arch: spec.arch,
      binaryRelativePath: spec.binaryRel,
      sha256: binSha256,
      bytes: binStat.size,
      archive: spec.archive,
      archiveSha256: spec.sha256,
    };
    writeFileSync(
      join(stagingDir, 'runtime-manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );

    rmSync(resolvedOutput, { recursive: true, force: true });
    mkdirSync(dirname(resolvedOutput), { recursive: true });
    try {
      renameSync(stagingDir, resolvedOutput);
    } catch {
      mkdirSync(resolvedOutput, { recursive: true });
      const destBin = join(resolvedOutput, ...spec.binaryRel.split('/'));
      mkdirSync(dirname(destBin), { recursive: true });
      copyFileSync(stagedBin, destBin);
      if (spec.platform !== 'win32') {
        chmodSync(destBin, 0o755);
      }
      copyFileSync(join(stagingDir, 'LICENSE'), join(resolvedOutput, 'LICENSE'));
      copyFileSync(
        join(stagingDir, 'runtime-manifest.json'),
        join(resolvedOutput, 'runtime-manifest.json'),
      );
      rmSync(stagingDir, { recursive: true, force: true });
    }

    return {
      reused: false,
      target,
      nodeVersion: pinnedVersion,
      outputDir: resolvedOutput,
      binaryPath: expectedBinPath,
      binaryRelativePath: spec.binaryRel,
      sha256: binSha256,
      bytes: binStat.size,
    };
  } catch (error) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

if (isDirectCliInvocation(import.meta.url)) {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== '--'),
    options: {
      target: { type: 'string' },
      output: { type: 'string' },
      'cache-dir': { type: 'string' },
      archive: { type: 'string' },
      force: { type: 'boolean', default: false },
    },
  });
  const result = await stageNodeRuntime({
    target: values.target,
    outputDir: values.output,
    cacheDir: values['cache-dir'],
    explicitArchive: values.archive,
    force: Boolean(values.force),
  });
  const mb = (result.bytes / (1024 * 1024)).toFixed(2);
  console.log(
    `[stage-node-runtime] ${result.reused ? 'Reused' : 'Staged'} Node v${result.nodeVersion} (${result.target}, ${mb} MiB) -> ${result.binaryPath}`,
  );
}
