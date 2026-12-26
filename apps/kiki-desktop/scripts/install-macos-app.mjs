#!/usr/bin/env node
/* eslint-disable no-console -- Atomic macOS .app installer with codesign verification, TCC downgrade protection, and $TMPDIR rollback. */
import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isDirectCliInvocation } from './lib/is-direct-run.mjs';
import {
  defaultRunCommand,
  formatCodesignSummary,
  inspectCodesign,
  verifyAndInspectCodesign,
} from './macos-signing.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = resolve(SCRIPT_DIR, '..');
const DITTO_BIN = '/usr/bin/ditto';
const XATTR_BIN = '/usr/bin/xattr';
const OPEN_BIN = '/usr/bin/open';
const OSASCRIPT_BIN = '/usr/bin/osascript';
const PS_BIN = '/usr/bin/ps';
const DEFAULT_BUNDLE_ID = 'com.kiki.desktop';
const SAFE_BUNDLE_ID_RE = /^[A-Za-z0-9.-]+$/;

export function resolveDefaultMacosAppSource(desktopRoot = DESKTOP_ROOT, options = {}) {
  const arch = options.arch ?? process.arch;
  const exists = options.existsSync ?? existsSync;
  const outDirs =
    arch === 'arm64'
      ? [join(desktopRoot, 'out', 'mac-arm64'), join(desktopRoot, 'out', 'mac')]
      : [join(desktopRoot, 'out', 'mac'), join(desktopRoot, 'out', 'mac-arm64')];
  const candidates = outDirs.flatMap((dir) => [join(dir, 'Kiki.app'), join(dir, 'kiki-desktop.app')]);
  return candidates.find((candidate) => exists(candidate)) ?? candidates[0];
}

export function resolvePrevAppPath(destPath) {
  const appBase = basename(destPath, '.app');
  return join(dirname(destPath), `${appBase}.prev.app`);
}

function defaultSleep(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function isRunningDesktopGuiProcess(psOutput, destPath) {
  const macosPrefix = `${destPath}/Contents/MacOS/`;
  for (const line of psOutput.split(/\r?\n/)) {
    if (!line.includes(macosPrefix)) continue;
    if (
      line.includes('server-entry.mjs') ||
      line.includes('sqlite-indexer.mjs') ||
      line.includes('hostRunner.mjs')
    ) {
      continue;
    }
    if (line.includes('--type=')) continue;
    return true;
  }
  return false;
}

async function defaultQuitRunningDesktopShell({
  dest,
  bundleId,
  runCommand,
  sleep,
  log,
}) {
  const safeBundleId =
    typeof bundleId === 'string' && SAFE_BUNDLE_ID_RE.test(bundleId)
      ? bundleId
      : DEFAULT_BUNDLE_ID;
  log(`[install-macos-app] Requesting graceful quit for ${safeBundleId}...`);
  runCommand(OSASCRIPT_BIN, ['-e', `tell application id "${safeBundleId}" to quit`], {
    timeoutMs: 10_000,
  });
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const ps = runCommand(PS_BIN, ['-axo', 'pid=,command='], { timeoutMs: 5_000 });
    if (ps.status !== 0 || !isRunningDesktopGuiProcess(ps.stdout, dest)) {
      return;
    }
    await sleep(200);
  }
  log(`[install-macos-app] Warning: ${dest} GUI process still exiting after quit timeout; proceeding with atomic swap.`);
}

function runDitto(fromPath, toPath, runCommand) {
  const result = runCommand(DITTO_BIN, [fromPath, toPath], { timeoutMs: 120_000 });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || 'unknown error').trim();
    throw new Error(`/usr/bin/ditto failed copying ${fromPath} -> ${toPath}: ${detail}`);
  }
}

function moveBundle(fromPath, toPath, fsOps, runCommand) {
  try {
    fsOps.renameSync(fromPath, toPath);
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'EXDEV') {
      runDitto(fromPath, toPath, runCommand);
      fsOps.rmSync(fromPath, { recursive: true, force: true });
      return;
    }
    throw error;
  }
}

export async function installMacosApp(options = {}, deps = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin') {
    throw new Error(`install-macos-app can only run on macOS (darwin); current platform is ${platform}.`);
  }

  const fsOps = {
    existsSync: deps.existsSync ?? existsSync,
    mkdtempSync: deps.mkdtempSync ?? mkdtempSync,
    renameSync: deps.renameSync ?? renameSync,
    rmSync: deps.rmSync ?? rmSync,
  };
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const tempRoot = deps.tmpdir ?? tmpdir();
  const pid = deps.pid ?? process.pid;
  const log = deps.log ?? ((msg) => console.log(msg));
  const sleep = deps.sleep ?? defaultSleep;
  const quitRunningDesktopShell = deps.quitRunningDesktopShell ?? defaultQuitRunningDesktopShell;

  const sourceInput = options.source?.trim() || resolveDefaultMacosAppSource(DESKTOP_ROOT, {
    arch: deps.arch ?? process.arch,
    existsSync: fsOps.existsSync,
  });
  const destInput = options.dest?.trim() || '/Applications/Kiki.app';
  const requireTeamId = options.requireTeamId?.trim() || null;
  const allowAdhoc = Boolean(options.allowAdhoc);
  const launch = Boolean(options.launch);

  const source = resolve(sourceInput);
  const dest = resolve(destInput);

  if (!dest.endsWith('.app') || basename(dest, '.app').trim() === '') {
    throw new Error(`Destination path must be a valid .app bundle path, received: ${dest}`);
  }
  if (source === dest) {
    throw new Error(`Source and destination .app paths must differ: ${source}`);
  }
  if (!fsOps.existsSync(source)) {
    throw new Error(`Candidate macOS app bundle not found: ${source}`);
  }

  const sourceCodesign = verifyAndInspectCodesign(source, { runCommand });
  log(`[install-macos-app] Verified candidate ${source} (${formatCodesignSummary(sourceCodesign)})`);

  if (requireTeamId !== null) {
    if (sourceCodesign.isAdhoc || sourceCodesign.teamId !== requireTeamId) {
      throw new Error(
        `Candidate ${source} failed --require-team-id ${requireTeamId}: got ${formatCodesignSummary(sourceCodesign)}. Refusing to touch ${dest}.`,
      );
    }
  }

  let existingCodesign = null;
  if (fsOps.existsSync(dest)) {
    try {
      existingCodesign = inspectCodesign(dest, { runCommand });
    } catch {
      existingCodesign = null;
    }
    const existingSigned =
      existingCodesign !== null &&
      existingCodesign.teamId !== null &&
      !existingCodesign.isAdhoc;
    const candidateAdhoc = sourceCodesign.isAdhoc || sourceCodesign.teamId === null;
    if (existingSigned && candidateAdhoc && !allowAdhoc) {
      throw new Error(
        `Refusing to downgrade signed ${dest} (TeamIdentifier=${existingCodesign.teamId}) to ad-hoc candidate (${formatCodesignSummary(sourceCodesign)}), which breaks macOS TCC permissions. Sign the candidate with a Developer ID Application certificate or pass --allow-adhoc.`,
      );
    }
  }

  if (launch && fsOps.existsSync(dest)) {
    await quitRunningDesktopShell({
      dest,
      bundleId: sourceCodesign.identifier ?? existingCodesign?.identifier ?? DEFAULT_BUNDLE_ID,
      runCommand,
      sleep,
      log,
    });
  }

  const destDir = dirname(dest);
  const appBase = basename(dest, '.app');
  const prevAppPath = resolvePrevAppPath(dest);
  let purgedPrevApp = null;
  if (fsOps.existsSync(prevAppPath)) {
    fsOps.rmSync(prevAppPath, { recursive: true, force: true });
    purgedPrevApp = prevAppPath;
    log(`[install-macos-app] Purged stale duplicate bundle ${prevAppPath} to prevent macOS TCC collisions.`);
  }

  const stagingPath = join(destDir, `.${appBase}.staging-${pid}`);
  if (fsOps.existsSync(stagingPath)) {
    fsOps.rmSync(stagingPath, { recursive: true, force: true });
  }

  let rollbackDir = null;
  let backupPath = null;
  let movedExistingToBackup = false;
  let movedStagingToDest = false;
  let installedCodesign = null;

  try {
    log(`[install-macos-app] Staging ${source} -> ${stagingPath} via /usr/bin/ditto...`);
    runDitto(source, stagingPath, runCommand);

    rollbackDir = fsOps.mkdtempSync(join(tempRoot, 'kiki-macos-rollback-'));
    backupPath = join(rollbackDir, `${appBase}.backup.app`);

    if (fsOps.existsSync(dest)) {
      moveBundle(dest, backupPath, fsOps, runCommand);
      movedExistingToBackup = true;
    }

    moveBundle(stagingPath, dest, fsOps, runCommand);
    movedStagingToDest = true;

    installedCodesign = verifyAndInspectCodesign(dest, { runCommand });
    if (
      requireTeamId !== null &&
      (installedCodesign.isAdhoc || installedCodesign.teamId !== requireTeamId)
    ) {
      throw new Error(
        `Installed ${dest} failed post-swap --require-team-id ${requireTeamId}: got ${formatCodesignSummary(installedCodesign)}.`,
      );
    }

    runCommand(XATTR_BIN, ['-dr', 'com.apple.quarantine', dest], { timeoutMs: 15_000 });

    fsOps.rmSync(rollbackDir, { recursive: true, force: true });
    rollbackDir = null;
  } catch (error) {
    if (fsOps.existsSync(stagingPath)) {
      try {
        fsOps.rmSync(stagingPath, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of staging directory.
      }
    }

    if (movedExistingToBackup && backupPath !== null && fsOps.existsSync(backupPath)) {
      try {
        if (fsOps.existsSync(dest)) {
          fsOps.rmSync(dest, { recursive: true, force: true });
        }
        moveBundle(backupPath, dest, fsOps, runCommand);
        if (rollbackDir !== null) {
          fsOps.rmSync(rollbackDir, { recursive: true, force: true });
        }
      } catch (restoreError) {
        const restoreMsg =
          restoreError instanceof Error ? restoreError.message : String(restoreError);
        const origMsg = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Install failed (${origMsg}) AND rollback from ${backupPath} failed (${restoreMsg}). Your previous app backup remains at: ${backupPath}`,
        );
      }
    } else {
      if (movedStagingToDest && fsOps.existsSync(dest)) {
        try {
          fsOps.rmSync(dest, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of failed fresh install bundle.
        }
      }
      if (rollbackDir !== null) {
        try {
          fsOps.rmSync(rollbackDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of unused rollback directory.
        }
      }
    }

    throw error;
  }

  log(
    `[install-macos-app] Installed ${dest} (${formatCodesignSummary(installedCodesign)})`,
  );

  if (launch) {
    const openResult = runCommand(OPEN_BIN, ['-a', dest], { timeoutMs: 15_000 });
    if (openResult.status !== 0) {
      const detail = (openResult.stderr || openResult.stdout || 'unknown error').trim();
      throw new Error(`Installed ${dest}, but failed to launch via /usr/bin/open: ${detail}`);
    }
    log(`[install-macos-app] Launched ${dest}`);
  }

  return {
    source,
    dest,
    purgedPrevApp,
    codesign: installedCodesign,
    launched: launch,
  };
}

export function parseInstallMacosArgs(argv) {
  const { values } = parseArgs({
    args: argv.filter((arg) => arg !== '--'),
    options: {
      source: { type: 'string' },
      dest: { type: 'string' },
      'require-team-id': { type: 'string' },
      'allow-adhoc': { type: 'boolean', default: false },
      launch: { type: 'boolean', default: false },
    },
  });
  return {
    source: values.source,
    dest: values.dest,
    requireTeamId: values['require-team-id'],
    allowAdhoc: Boolean(values['allow-adhoc']),
    launch: Boolean(values.launch),
  };
}

if (isDirectCliInvocation(import.meta.url)) {
  try {
    const cliOptions = parseInstallMacosArgs(process.argv.slice(2));
    await installMacosApp(cliOptions);
  } catch (error) {
    process.stderr.write(
      `[install-macos-app] ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
