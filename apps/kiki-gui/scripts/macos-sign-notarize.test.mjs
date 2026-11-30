import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildBundleCodesignPlan,
  buildNotaryAuthArgs,
  buildSingleCodesignArgs,
  discoverNestedBinaries,
  isMachOBinary,
  isNotaryAccepted,
  parseNotarySubmissionId,
  resolveNotarizationAuth,
  resolveSigningConfig,
  runCodesignWithRetry,
  verifySidecarEntitlements,
} from './macos-sign-notarize.mjs';

const VALID_SEA_ENTITLEMENTS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.disable-executable-page-protection</key>
  <true/>
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
</dict>
</plist>`;

test('resolveSigningConfig falls back cleanly to ad-hoc when identity is omitted or blank', () => {
  const empty = resolveSigningConfig({}, {});
  assert.equal(empty.identity, '-');
  assert.equal(empty.adHoc, true);
  assert.equal(empty.keychainPath, null);

  const blank = resolveSigningConfig({}, { APPLE_SIGNING_IDENTITY: '   ' });
  assert.equal(blank.identity, '-');
  assert.equal(blank.adHoc, true);

  const devId = resolveSigningConfig(
    {},
    {
      APPLE_SIGNING_IDENTITY: 'Developer ID Application: Example Corp (TEAM123456)',
      APPLE_KEYCHAIN_PATH: '/tmp/signing.keychain-db',
    },
  );
  assert.equal(devId.identity, 'Developer ID Application: Example Corp (TEAM123456)');
  assert.equal(devId.adHoc, false);
  assert.equal(devId.keychainPath, '/tmp/signing.keychain-db');
});

test('resolveNotarizationAuth supports dual-mode: keychain profile and App Store Connect API key', () => {
  assert.equal(resolveNotarizationAuth({}, {}), null);

  const profileAuth = resolveNotarizationAuth(
    { keychainProfile: 'kiki-notary' },
    { APPLE_KEYCHAIN_PATH: '/tmp/sign.keychain-db' },
  );
  assert.deepEqual(profileAuth, {
    mode: 'keychain-profile',
    profile: 'kiki-notary',
    keychainPath: '/tmp/sign.keychain-db',
  });
  assert.deepEqual(buildNotaryAuthArgs(profileAuth), [
    '--keychain-profile',
    'kiki-notary',
    '--keychain',
    '/tmp/sign.keychain-db',
  ]);

  const apiFileAuth = resolveNotarizationAuth(
    {},
    {
      APPLE_API_KEY: 'KEY1234567',
      APPLE_API_ISSUER: '00000000-0000-0000-0000-000000000001',
      APPLE_API_KEY_PATH: '/tmp/AuthKey_KEY1234567.p8',
    },
  );
  assert.equal(apiFileAuth.mode, 'api-key-file');
  assert.deepEqual(buildNotaryAuthArgs(apiFileAuth), [
    '--key',
    apiFileAuth.keyPath,
    '--key-id',
    'KEY1234567',
    '--issuer',
    '00000000-0000-0000-0000-000000000001',
  ]);

  const apiBase64Auth = resolveNotarizationAuth(
    {},
    {
      APPLE_NOTARIZATION_KEY_ID: 'KEY9999999',
      APPLE_NOTARIZATION_ISSUER_ID: '00000000-0000-0000-0000-000000000002',
      APPLE_NOTARIZATION_KEY_P8: 'ZmFrZS1wOA==',
    },
  );
  assert.equal(apiBase64Auth.mode, 'api-key-p8-base64');
  assert.deepEqual(buildNotaryAuthArgs(apiBase64Auth, '/tmp/materialized.p8'), [
    '--key',
    '/tmp/materialized.p8',
    '--key-id',
    'KEY9999999',
    '--issuer',
    '00000000-0000-0000-0000-000000000002',
  ]);

  assert.throws(
    () => resolveNotarizationAuth({}, { APPLE_API_KEY: 'KEY_ONLY' }),
    /Incomplete App Store Connect API Key/,
  );
});

test('buildBundleCodesignPlan signs inside-out without --deep and preserves SEA entitlements on kiki-server', () => {
  const plan = buildBundleCodesignPlan({
    appPath: '/build/Kiki.app',
    identity: 'Developer ID Application: Example Corp (TEAM123456)',
    entitlementsPath: '/repo/apps/kimi-code/scripts/native/entitlements.plist',
    appEntitlementsPath: '/repo/apps/kiki-desktop/build/entitlements.mac.plist',
    keychainPath: '/tmp/sign.keychain-db',
    nestedBinaries: ['/build/Kiki.app/Contents/Resources/libfoo.dylib'],
  });

  assert.equal(plan.length, 3);
  assert.equal(plan[0].label, 'nested:libfoo.dylib');
  assert.equal(plan[1].label, 'sidecar:kiki-server');
  assert.equal(plan[2].label, 'bundle:Kiki.app');

  for (const step of plan) {
    assert.ok(!step.args.includes('--deep'), `${step.label} must never pass --deep`);
    assert.ok(step.args.includes('--options'));
    assert.ok(step.args.includes('runtime'));
    assert.ok(step.args.includes('--timestamp'));
  }

  assert.ok(plan[1].args.includes('--entitlements'));
  assert.ok(plan[1].args.includes('/repo/apps/kimi-code/scripts/native/entitlements.plist'));
  assert.ok(plan[2].args.includes('/repo/apps/kiki-desktop/build/entitlements.mac.plist'));
});

test('buildSingleCodesignArgs retains entitlements in ad-hoc mode for local SEA execution', () => {
  const args = buildSingleCodesignArgs({
    identity: '-',
    targetPath: '/build/Kiki.app/Contents/MacOS/kiki-server',
    entitlementsPath: '/repo/entitlements.plist',
  });
  assert.deepEqual(args, [
    '--force',
    '--sign',
    '-',
    '--entitlements',
    '/repo/entitlements.plist',
    '/build/Kiki.app/Contents/MacOS/kiki-server',
  ]);
});

test('verifySidecarEntitlements enforces required SEA JIT entitlements on bundled kiki-server', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kiki-macos-sign-test-'));
  try {
    const appPath = join(root, 'Kiki.app');
    const macosDir = join(appPath, 'Contents', 'MacOS');
    const resourcesDir = join(appPath, 'Contents', 'Resources');
    mkdirSync(macosDir, { recursive: true });
    mkdirSync(resourcesDir, { recursive: true });
    writeFileSync(join(macosDir, 'kiki-desktop'), 'desktop');
    writeFileSync(join(macosDir, 'kiki-server'), 'server');
    writeFileSync(join(resourcesDir, 'helper.node'), 'addon');

    assert.deepEqual(discoverNestedBinaries(appPath), [join(resourcesDir, 'helper.node')]);

    const passed = await verifySidecarEntitlements(appPath, async (cmd, args) => {
      assert.equal(cmd, 'codesign');
      assert.deepEqual(args, ['-d', '--entitlements', ':-', join(macosDir, 'kiki-server')]);
      return { exitCode: 0, stdout: VALID_SEA_ENTITLEMENTS_XML, stderr: '' };
    });
    assert.equal(passed.verifiedEntitlements.length, 4);

    await assert.rejects(
      () =>
        verifySidecarEntitlements(appPath, async () => ({
          exitCode: 0,
          stdout: '<plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>',
          stderr: '',
        })),
      /missing required Node\.js SEA Hardened Runtime entitlements/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('notarytool output helpers extract submission ID and acceptance status', () => {
  const accepted = 'Conducting pre-submission checks...\n  id: 12345678-1234-1234-1234-1234567890ab\n  status: Accepted\n';
  assert.equal(parseNotarySubmissionId(accepted), '12345678-1234-1234-1234-1234567890ab');
  assert.equal(isNotaryAccepted(accepted), true);

  const rejected = '  id: abcdefab-1234-1234-1234-1234567890ab\n  status: Invalid\n';
  assert.equal(parseNotarySubmissionId(rejected), 'abcdefab-1234-1234-1234-1234567890ab');
  assert.equal(isNotaryAccepted(rejected), false);
});

test('discoverNestedBinaries detects extensionless Mach-O helpers while reserving bundled Node 24 for entitlements.node.plist', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kiki-macos-node24-sign-'));
  try {
    const appPath = join(root, 'Kiki.app');
    const nodeBinDir = join(appPath, 'Contents', 'Resources', 'runtime', 'node', 'bin');
    const helperDir = join(appPath, 'Contents', 'Resources', 'app.asar.unpacked', 'dist', 'server');
    mkdirSync(nodeBinDir, { recursive: true });
    mkdirSync(helperDir, { recursive: true });

    const macho64 = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00, 0x00, 0x00]);
    const bundledNode = join(nodeBinDir, 'node');
    const spawnHelper = join(helperDir, 'spawn-helper');
    const p2pHelper = join(helperDir, 'kiki-p2p-helper');
    const plainScript = join(helperDir, 'server-entry.mjs');

    writeFileSync(bundledNode, macho64);
    writeFileSync(spawnHelper, macho64);
    writeFileSync(p2pHelper, macho64);
    writeFileSync(plainScript, 'export default {};\n');

    assert.equal(isMachOBinary(spawnHelper), true);
    assert.equal(isMachOBinary(plainScript), false);

    const discovered = discoverNestedBinaries(appPath);
    assert.deepEqual(discovered, [p2pHelper, spawnHelper]);
    assert.ok(!discovered.includes(bundledNode), 'bundled Node 24 must be signed with entitlements.node.plist, not generic null entitlements');

    const plan = buildBundleCodesignPlan({
      appPath,
      identity: 'Developer ID Application: Example Corp (TEAM123456)',
      entitlementsPath: '/repo/entitlements.plist',
      appEntitlementsPath: '/repo/entitlements.mac.plist',
      nodeEntitlementsPath: '/repo/entitlements.node.plist',
      nestedBinaries: discovered,
      includeSidecar: false,
      includeBundledNode: true,
    });
    const nodeStep = plan.find((step) => step.label === 'runtime:node');
    assert.ok(nodeStep, 'plan must include runtime:node step');
    assert.equal(nodeStep.targetPath, bundledNode);
    assert.ok(nodeStep.args.includes('--entitlements'));
    assert.ok(nodeStep.args.includes('/repo/entitlements.node.plist'));

    const validNodeEntitlements = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
  <key>com.apple.security.cs.allow-dyld-environment-variables</key><true/>
</dict></plist>`;
    const ok = await verifySidecarEntitlements(appPath, async (_cmd, args) => {
      assert.deepEqual(args, ['-d', '--entitlements', ':-', bundledNode]);
      return { exitCode: 0, stdout: validNodeEntitlements, stderr: '' };
    });
    assert.equal(ok.sidecarPath, bundledNode);
    assert.equal(ok.verifiedEntitlements.length, 3);

    const forbiddenNodeEntitlements = validNodeEntitlements.replace(
      '</dict>',
      '  <key>com.apple.security.cs.disable-library-validation</key><true/>\n</dict>',
    );
    await assert.rejects(
      () =>
        verifySidecarEntitlements(appPath, async () => ({
          exitCode: 0,
          stdout: forbiddenNodeEntitlements,
          stderr: '',
        })),
      /must NOT carry forbidden entitlements/,
    );

    let attempts = 0;
    const delays = [];
    await runCodesignWithRetry(['--force', '--sign', 'id', bundledNode], {
      maxAttempts: 3,
      baseDelayMs: 10,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
      execRunner: async () => {
        attempts += 1;
        if (attempts < 3) {
          return { exitCode: 1, stdout: '', stderr: 'The timestamp service is not available.' };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(attempts, 3);
    assert.deepEqual(delays, [10, 20]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
