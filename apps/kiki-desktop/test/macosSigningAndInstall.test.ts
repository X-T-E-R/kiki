import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { isDirectCliInvocation } from '../scripts/lib/is-direct-run.mjs';
import {
  formatCodesignSummary,
  parseCodesignDetails,
  parseDeveloperIdIdentities,
  probeDeveloperIdIdentities,
  resolvePackageDirSigningConfig,
  type CommandResult,
  type RunCommand,
} from '../scripts/macos-signing.mjs';
import {
  installMacosApp,
  parseInstallMacosArgs,
  resolveDefaultMacosAppSource,
  resolvePrevAppPath,
} from '../scripts/install-macos-app.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeBundle(bundlePath: string, marker: string): void {
  mkdirSync(join(bundlePath, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(bundlePath, 'Contents', 'MacOS', 'Kiki'), marker, 'utf8');
}

function readBundleMarker(bundlePath: string): string {
  return readFileSync(join(bundlePath, 'Contents', 'MacOS', 'Kiki'), 'utf8');
}

function signedCodesignOutput(teamId: string, authority = `Developer ID Application: Example Corp (${teamId})`): string {
  return [
    'Executable=/Applications/Kiki.app/Contents/MacOS/Kiki',
    'Identifier=com.kiki.desktop',
    'Format=app bundle with Mach-O thin (arm64)',
    'CodeDirectory v=20500 size=1234 flags=0x10000(runtime) hashes=30+7 location=embedded',
    'Signature size=90497',
    `Authority=${authority}`,
    'Authority=Developer ID Certification Authority',
    'Authority=Apple Root CA',
    `TeamIdentifier=${teamId}`,
    'Sealed Resources version=2 rules=13 files=20',
  ].join('\n');
}

function adhocCodesignOutput(): string {
  return [
    'Executable=/Applications/Kiki.app/Contents/MacOS/Kiki',
    'Identifier=com.kiki.desktop',
    'Format=app bundle with Mach-O thin (arm64)',
    'CodeDirectory v=20400 size=512 flags=0x2(adhoc) hashes=12+5 location=embedded',
    'Signature=adhoc',
    'TeamIdentifier=not set',
    'Sealed Resources version=2 rules=13 files=20',
  ].join('\n');
}

function ok(stdout = '', stderr = ''): CommandResult {
  return { status: 0, stdout, stderr, error: null };
}

function fail(stderr: string, status = 1): CommandResult {
  return { status, stdout: '', stderr, error: null };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('macos-signing', () => {
  it('parses only valid Developer ID Application identities from security find-identity output', () => {
    const output = [
      '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Apple Development: Dev Example (DEV1234567)"',
      '  2) 1111111111111111111111111111111111111111 "Developer ID Application: Example Corp (ABCD123456)"',
      '  3) 2222222222222222222222222222222222222222 "Developer ID Application: Revoked Corp (ZZZZ999999)" (CSSMERR_TP_CERT_REVOKED)',
      '  4) 3333333333333333333333333333333333333333 "Developer ID Installer: Example Corp (ABCD123456)"',
      '     4 valid identities found',
    ].join('\n');

    expect(parseDeveloperIdIdentities(output)).toEqual([
      {
        hash: '1111111111111111111111111111111111111111',
        name: 'Developer ID Application: Example Corp (ABCD123456)',
        teamId: 'ABCD123456',
      },
    ]);
  });

  it('probes macOS Keychain via /usr/bin/security with 5s timeout and handles errors cleanly', () => {
    const seenCalls: Array<{ cmd: string; args: readonly string[]; timeoutMs?: number }> = [];
    const probeOk = probeDeveloperIdIdentities({
      runCommand: (cmd, args, opts) => {
        seenCalls.push({ cmd, args, timeoutMs: opts?.timeoutMs });
        return ok(
          '  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: Example Labs (WXYZ987654)"\n',
        );
      },
    });
    expect(seenCalls).toEqual([
      {
        cmd: '/usr/bin/security',
        args: ['find-identity', '-v', '-p', 'codesigning'],
        timeoutMs: 5_000,
      },
    ]);
    expect(probeOk).toEqual({
      identities: [
        {
          hash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          name: 'Developer ID Application: Example Labs (WXYZ987654)',
          teamId: 'WXYZ987654',
        },
      ],
      error: null,
    });

    const probeFail = probeDeveloperIdIdentities({
      runCommand: () => fail('security: SecKeychainSearchCopyNext: User interaction is not allowed.'),
    });
    expect(probeFail.identities).toEqual([]);
    expect(probeFail.error).toContain('User interaction is not allowed');
  });

  it('resolves signing policy across darwin Keychain discovery, explicit adhoc, env credentials, and non-darwin', () => {
    const keychainPlan = resolvePackageDirSigningConfig({
      platform: 'darwin',
      env: {},
      adhocSign: false,
      probeIdentities: () => ({
        identities: [
          {
            hash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
            name: 'Developer ID Application: Example Corp (ABCD123456)',
            teamId: 'ABCD123456',
          },
        ],
        error: null,
      }),
    });
    expect(keychainPlan.mode).toBe('keychain-developer-id');
    expect(keychainPlan.cscAutoDiscovery).toBe('true');
    expect(keychainPlan.macConfig).toBeUndefined();
    expect(keychainPlan.discoveredIdentity?.teamId).toBe('ABCD123456');

    const fallbackPlan = resolvePackageDirSigningConfig({
      platform: 'darwin',
      env: {},
      adhocSign: false,
      probeIdentities: () => ({ identities: [], error: null }),
    });
    expect(fallbackPlan.mode).toBe('adhoc-fallback');
    expect(fallbackPlan.cscAutoDiscovery).toBe('false');
    expect(fallbackPlan.macConfig).toEqual({ identity: null });

    const explicitFlagPlan = resolvePackageDirSigningConfig({
      platform: 'darwin',
      env: { CSC_NAME: 'Developer ID Application: Example Corp (ABCD123456)' },
      adhocSign: true,
      probeIdentities: () => {
        throw new Error('should not probe Keychain when --adhoc-sign is set');
      },
    });
    expect(explicitFlagPlan.mode).toBe('adhoc-explicit');
    expect(explicitFlagPlan.cscAutoDiscovery).toBe('false');
    expect(explicitFlagPlan.macConfig).toEqual({ identity: null });

    const explicitEnvFalsePlan = resolvePackageDirSigningConfig({
      platform: 'darwin',
      env: { CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
      adhocSign: false,
      probeIdentities: () => {
        throw new Error('should not probe Keychain when CSC_IDENTITY_AUTO_DISCOVERY=false');
      },
    });
    expect(explicitEnvFalsePlan.mode).toBe('adhoc-explicit');
    expect(explicitEnvFalsePlan.cscAutoDiscovery).toBe('false');
    expect(explicitEnvFalsePlan.macConfig).toEqual({ identity: null });

    const envCredsPlan = resolvePackageDirSigningConfig({
      platform: 'darwin',
      env: { CSC_LINK: 'base64-p12-placeholder' },
      adhocSign: false,
      probeIdentities: () => {
        throw new Error('should not probe Keychain when CSC_LINK is set');
      },
    });
    expect(envCredsPlan.mode).toBe('env-credentials');
    expect(envCredsPlan.cscAutoDiscovery).toBe('true');
    expect(envCredsPlan.macConfig).toBeUndefined();

    const winUnsigned = resolvePackageDirSigningConfig({
      platform: 'win32',
      env: {},
      adhocSign: false,
    });
    expect(winUnsigned.mode).toBe('disabled');
    expect(winUnsigned.cscAutoDiscovery).toBe('false');
    expect(winUnsigned.macConfig).toBeUndefined();

    const winWithCreds = resolvePackageDirSigningConfig({
      platform: 'win32',
      env: { CSC_LINK: 'cert.pfx' },
      adhocSign: false,
    });
    expect(winWithCreds.mode).toBe('env-credentials');
    expect(winWithCreds.cscAutoDiscovery).toBeUndefined();
  });

  it('parses Developer ID and ad-hoc codesign -dv --verbose=2 details accurately', () => {
    const signed = parseCodesignDetails(signedCodesignOutput('ABCD123456'));
    expect(signed).toMatchObject({
      identifier: 'com.kiki.desktop',
      signature: 'size=90497',
      teamId: 'ABCD123456',
      isAdhoc: false,
    });
    expect(formatCodesignSummary(signed)).toContain('TeamIdentifier=ABCD123456');

    const adhoc = parseCodesignDetails(adhocCodesignOutput());
    expect(adhoc).toMatchObject({
      identifier: 'com.kiki.desktop',
      signature: 'adhoc',
      teamId: null,
      isAdhoc: true,
    });
    expect(formatCodesignSummary(adhoc)).toBe('Signature=adhoc TeamIdentifier=not set');
  });
});

describe('install-macos-app', () => {
  it('parses CLI flags and resolves default macOS source and .prev.app paths', () => {
    expect(
      parseInstallMacosArgs([
        '--',
        '--source',
        '/tmp/Kiki.app',
        '--dest',
        '/Applications/Kiki.app',
        '--require-team-id',
        'ABCD123456',
        '--allow-adhoc',
        '--launch',
      ]),
    ).toEqual({
      source: '/tmp/Kiki.app',
      dest: '/Applications/Kiki.app',
      requireTeamId: 'ABCD123456',
      allowAdhoc: true,
      launch: true,
    });

    const root = makeTempDir('kiki-macos-src-');
    const armSource = join(root, 'out', 'mac-arm64', 'Kiki.app');
    makeFakeBundle(armSource, 'arm64');
    expect(resolveDefaultMacosAppSource(root, { arch: 'arm64' })).toBe(armSource);
    const desktopNameRoot = makeTempDir('kiki-macos-src-desktop-');
    const desktopNameSource = join(desktopNameRoot, 'out', 'mac-arm64', 'kiki-desktop.app');
    makeFakeBundle(desktopNameSource, 'arm64-desktop');
    expect(resolveDefaultMacosAppSource(desktopNameRoot, { arch: 'arm64' })).toBe(desktopNameSource);
    expect(resolvePrevAppPath(join(root, 'Applications', 'Kiki.app'))).toBe(
      join(root, 'Applications', 'Kiki.prev.app'),
    );
  });

  it('atomically swaps signed app via /usr/bin/ditto, purges stale .prev.app, and deletes $TMPDIR rollback backup on success', async () => {
    const root = makeTempDir('kiki-macos-install-');
    const appsDir = join(root, 'Applications');
    const rollbackTmp = join(root, 'tmp');
    mkdirSync(appsDir, { recursive: true });
    mkdirSync(rollbackTmp, { recursive: true });

    const source = join(root, 'out', 'mac-arm64', 'Kiki.app');
    const dest = join(appsDir, 'Kiki.app');
    const prevApp = join(appsDir, 'Kiki.prev.app');
    makeFakeBundle(source, 'new-signed-v2');
    makeFakeBundle(dest, 'old-signed-v1');
    makeFakeBundle(prevApp, 'stale-prev-collision');

    const commands: Array<{ cmd: string; args: readonly string[] }> = [];
    const runCommand: RunCommand = (cmd, args) => {
      commands.push({ cmd, args });
      if (cmd === '/usr/bin/codesign' && args[0] === '--verify') return ok();
      if (cmd === '/usr/bin/codesign' && args[0] === '-dv') {
        return ok('', signedCodesignOutput('ABCD123456'));
      }
      if (cmd === '/usr/bin/ditto') {
        cpSync(args[0]!, args[1]!, { recursive: true });
        return ok();
      }
      if (cmd === '/usr/bin/xattr') return ok();
      if (cmd === '/usr/bin/osascript') return ok();
      if (cmd === '/usr/bin/ps') {
        return ok(
          [
            `  999 ${dest}/Contents/MacOS/Kiki server-entry.mjs`,
            ` 1000 ${dest}/Contents/MacOS/Kiki hostRunner.mjs`,
          ].join('\n') + '\n',
        );
      }
      if (cmd === '/usr/bin/open') return ok();
      return fail(`unexpected command: ${cmd}`);
    };

    const result = await installMacosApp(
      { source, dest, requireTeamId: 'ABCD123456', launch: true },
      { platform: 'darwin', runCommand, tmpdir: rollbackTmp, pid: 4242, log: () => {} },
    );

    expect(result.purgedPrevApp).toBe(prevApp);
    expect(result.codesign.teamId).toBe('ABCD123456');
    expect(result.launched).toBe(true);
    expect(readBundleMarker(dest)).toBe('new-signed-v2');
    expect(existsSync(prevApp)).toBe(false);
    expect(existsSync(join(appsDir, '.Kiki.staging-4242'))).toBe(false);
    expect(commands.some((entry) => entry.cmd === '/usr/bin/ditto')).toBe(true);
    expect(commands.some((entry) => entry.cmd === '/usr/bin/osascript')).toBe(true);
    expect(commands.some((entry) => entry.cmd === '/usr/bin/open' && entry.args[1] === dest)).toBe(true);
    expect(readdirSync(rollbackTmp)).toEqual([]);
    expect(readdirSync(appsDir)).toEqual(['Kiki.app']);
  });

  it('refuses TeamIdentifier -> ad-hoc downgrade before touching /Applications unless --allow-adhoc is set', async () => {
    const root = makeTempDir('kiki-macos-downgrade-');
    const appsDir = join(root, 'Applications');
    const rollbackTmp = join(root, 'tmp');
    mkdirSync(appsDir, { recursive: true });
    mkdirSync(rollbackTmp, { recursive: true });

    const source = join(root, 'out', 'mac-arm64', 'Kiki.app');
    const dest = join(appsDir, 'Kiki.app');
    const prevApp = join(appsDir, 'Kiki.prev.app');
    makeFakeBundle(source, 'adhoc-candidate');
    makeFakeBundle(dest, 'existing-signed');
    makeFakeBundle(prevApp, 'untouched-prev');

    const runCommand: RunCommand = (cmd, args) => {
      if (cmd === '/usr/bin/codesign' && args[0] === '--verify') return ok();
      if (cmd === '/usr/bin/codesign' && args[0] === '-dv') {
        const target = args[2]!;
        if (readBundleMarker(target) === 'existing-signed') {
          return ok('', signedCodesignOutput('ABCD123456'));
        }
        return ok('', adhocCodesignOutput());
      }
      if (cmd === '/usr/bin/ditto') {
        cpSync(args[0]!, args[1]!, { recursive: true });
        return ok();
      }
      if (cmd === '/usr/bin/xattr') return ok();
      return fail(`unexpected command: ${cmd}`);
    };

    await expect(
      installMacosApp(
        { source, dest },
        { platform: 'darwin', runCommand, tmpdir: rollbackTmp, pid: 1001, log: () => {} },
      ),
    ).rejects.toThrow(/Refusing to downgrade signed.*ABCD123456.*--allow-adhoc/);

    expect(readBundleMarker(dest)).toBe('existing-signed');
    expect(existsSync(prevApp)).toBe(true);

    // Explicit --allow-adhoc permits the swap and cleans up stale .prev.app.
    const allowed = await installMacosApp(
      { source, dest, allowAdhoc: true },
      { platform: 'darwin', runCommand, tmpdir: rollbackTmp, pid: 1002, log: () => {} },
    );
    expect(allowed.codesign.isAdhoc).toBe(true);
    expect(readBundleMarker(dest)).toBe('adhoc-candidate');
    expect(existsSync(prevApp)).toBe(false);
  });

  it('rejects --require-team-id mismatch or ad-hoc candidate before touching /Applications', async () => {
    const root = makeTempDir('kiki-macos-teamid-');
    const appsDir = join(root, 'Applications');
    mkdirSync(appsDir, { recursive: true });

    const source = join(root, 'out', 'mac-arm64', 'Kiki.app');
    const dest = join(appsDir, 'Kiki.app');
    makeFakeBundle(source, 'wrong-team');
    makeFakeBundle(dest, 'existing-good');

    const runCommand: RunCommand = (cmd, args) => {
      if (cmd === '/usr/bin/codesign' && args[0] === '--verify') return ok();
      if (cmd === '/usr/bin/codesign' && args[0] === '-dv') {
        return ok('', signedCodesignOutput('WXYZ987654'));
      }
      return fail(`unexpected command: ${cmd}`);
    };

    await expect(
      installMacosApp(
        { source, dest, requireTeamId: 'ABCD123456' },
        { platform: 'darwin', runCommand, tmpdir: root, pid: 2001, log: () => {} },
      ),
    ).rejects.toThrow(/failed --require-team-id ABCD123456/);
    expect(readBundleMarker(dest)).toBe('existing-good');
  });

  it('restores original app from $TMPDIR rollback backup if post-swap codesign verify fails (including EXDEV fallback)', async () => {
    const root = makeTempDir('kiki-macos-rollback-');
    const appsDir = join(root, 'Applications');
    const rollbackTmp = join(root, 'tmp');
    mkdirSync(appsDir, { recursive: true });
    mkdirSync(rollbackTmp, { recursive: true });

    const source = join(root, 'out', 'mac-arm64', 'Kiki.app');
    const dest = join(appsDir, 'Kiki.app');
    makeFakeBundle(source, 'broken-after-swap');
    makeFakeBundle(dest, 'healthy-original');

    let verifyCount = 0;
    const runCommand: RunCommand = (cmd, args) => {
      if (cmd === '/usr/bin/codesign' && args[0] === '--verify') {
        verifyCount += 1;
        if (verifyCount === 1) return ok();
        return fail('code object is not signed at all');
      }
      if (cmd === '/usr/bin/codesign' && args[0] === '-dv') {
        return ok('', signedCodesignOutput('ABCD123456'));
      }
      if (cmd === '/usr/bin/ditto') {
        cpSync(args[0]!, args[1]!, { recursive: true });
        return ok();
      }
      return fail(`unexpected command: ${cmd}`);
    };

    // Simulate cross-device EXDEV on renameSync so /usr/bin/ditto fallback is verified too.
    const exdevRename = () => {
      const error = new Error('EXDEV: cross-device link not permitted') as NodeJS.ErrnoException;
      error.code = 'EXDEV';
      throw error;
    };

    await expect(
      installMacosApp(
        { source, dest },
        {
          platform: 'darwin',
          runCommand,
          renameSync: exdevRename,
          tmpdir: rollbackTmp,
          pid: 3001,
          log: () => {},
        },
      ),
    ).rejects.toThrow(/codesign --verify --deep --strict failed/);

    expect(readBundleMarker(dest)).toBe('healthy-original');
    expect(existsSync(join(appsDir, '.Kiki.staging-3001'))).toBe(false);
    expect(existsSync(join(appsDir, 'Kiki.prev.app'))).toBe(false);
    expect(readdirSync(rollbackTmp)).toEqual([]);
    expect(readdirSync(appsDir)).toEqual(['Kiki.app']);
  });

  it('detects direct CLI invocation and rejects missing argv1 or other scripts', () => {
    const scriptsDir = fileURLToPath(new URL('../scripts', import.meta.url));
    const scriptPath = join(scriptsDir, 'install-macos-app.mjs');
    const scriptUrl = pathToFileURL(scriptPath).href;
    expect(isDirectCliInvocation(scriptUrl, scriptPath)).toBe(true);
    expect(isDirectCliInvocation(scriptUrl, '')).toBe(false);
    expect(isDirectCliInvocation(scriptUrl, join(scriptsDir, 'verify-fuses.mjs'))).toBe(false);
    expect(isDirectCliInvocation('not-a-file-url', scriptPath)).toBe(false);
  });

  it('enters the real CLI entrypoint when invoked through a symlinked scripts directory', () => {
    const root = makeTempDir('kiki-macos-symlink-');
    const scriptsDir = resolve(fileURLToPath(new URL('../scripts', import.meta.url)));
    const linkedScriptsDir = join(root, 'linked-scripts');
    symlinkSync(scriptsDir, linkedScriptsDir, process.platform === 'win32' ? 'junction' : 'dir');
    const linkedScript = join(linkedScriptsDir, 'install-macos-app.mjs');
    const missingSource = join(root, 'Missing.app');
    expect(
      isDirectCliInvocation(
        pathToFileURL(join(scriptsDir, 'install-macos-app.mjs')).href,
        linkedScript,
      ),
    ).toBe(true);
    let status: number | null = null;
    let stdout = '';
    let stderr = '';
    try {
      const output = execFileSync(
        process.execPath,
        [linkedScript, '--source', missingSource],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      stdout = output;
    } catch (error) {
      const failure = error as { status?: number | null; stdout?: string; stderr?: string };
      status = failure.status ?? null;
      stdout = failure.stdout ?? '';
      stderr = failure.stderr ?? '';
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    expect(status).toBe(1);
    expect(stdout).toBe('');
    if (process.platform === 'darwin') {
      expect(stderr).toContain('[install-macos-app] Candidate macOS app bundle not found:');
      expect(stderr).toContain('Missing.app');
    } else {
      expect(stderr).toContain(
        `[install-macos-app] install-macos-app can only run on macOS (darwin); current platform is ${process.platform}.`,
      );
    }
  });

  it('cleans up failed fresh-install destination bundle when post-swap codesign verify fails', async () => {
    const root = makeTempDir('kiki-macos-fresh-fail-');
    const appsDir = join(root, 'Applications');
    const rollbackTmp = join(root, 'tmp');
    mkdirSync(appsDir, { recursive: true });
    mkdirSync(rollbackTmp, { recursive: true });

    const source = join(root, 'out', 'mac-arm64', 'Kiki.app');
    const dest = join(appsDir, 'Kiki.app');
    makeFakeBundle(source, 'corrupt-on-copy');

    let verifyCount = 0;
    const runCommand: RunCommand = (cmd, args) => {
      if (cmd === '/usr/bin/codesign' && args[0] === '--verify') {
        verifyCount += 1;
        return verifyCount === 1 ? ok() : fail('sealed resource is missing or invalid');
      }
      if (cmd === '/usr/bin/codesign' && args[0] === '-dv') {
        return ok('', signedCodesignOutput('ABCD123456'));
      }
      if (cmd === '/usr/bin/ditto') {
        cpSync(args[0]!, args[1]!, { recursive: true });
        return ok();
      }
      return fail(`unexpected command: ${cmd}`);
    };

    await expect(
      installMacosApp(
        { source, dest },
        { platform: 'darwin', runCommand, tmpdir: rollbackTmp, pid: 3002, log: () => {} },
      ),
    ).rejects.toThrow(/codesign --verify --deep --strict failed/);

    expect(readdirSync(appsDir)).toEqual([]);
    expect(readdirSync(rollbackTmp)).toEqual([]);
  });
});
