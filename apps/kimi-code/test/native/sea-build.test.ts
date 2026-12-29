import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  nodeSupportsBuildSea,
  seaCodeCacheEnabled,
  seaExecArgv,
  seaOutputPath,
  usesBuiltInSeaBuild,
} from '../../scripts/native/02-sea-blob.mjs';
import { checkBundle } from '../../scripts/native/check-bundle.mjs';
import { nativeBinPath, nativeBlobPath } from '../../scripts/native/paths.mjs';
import { formatSmokeError } from '#/native/smoke';

// Cache blobs are tied to the V8 build host, not a cross-target asset label.
describe('SEA build options', () => {
  it.each(['win32-x64', 'linux-x64', 'darwin-arm64'])('uses code cache only for native builds on %s', (host) => {
    expect(seaCodeCacheEnabled(host, host)).toBe(true);
    expect(seaCodeCacheEnabled('cross-target', host)).toBe(false);
  });

  it('defaults to the actual build host', () => {
    expect(seaCodeCacheEnabled(`${process.platform}-${process.arch}`)).toBe(true);
  });

  it('uses Node hardware sizing and preserves each profile heap override policy', () => {
    expect(seaExecArgv('local')).toEqual([]);
    expect(seaExecArgv('release')).toEqual([]);
  });

  it('selects built-in --build-sea on Linux Node >= 25.5 with LIEF and preserves legacy postject elsewhere', () => {
    expect(nodeSupportsBuildSea('24.22.1', { node_use_lief: true })).toBe(false);
    expect(nodeSupportsBuildSea('25.4.9', { node_use_lief: true })).toBe(false);
    expect(nodeSupportsBuildSea('25.5.0', { node_use_lief: true })).toBe(true);
    expect(nodeSupportsBuildSea('26.15.1', { node_use_lief: true })).toBe(true);
    expect(nodeSupportsBuildSea('v26.15.1', undefined)).toBe(true);
    expect(nodeSupportsBuildSea('26.15.1', { node_use_lief: false })).toBe(false);
    expect(nodeSupportsBuildSea('not-a-version', { node_use_lief: true })).toBe(false);

    expect(usesBuiltInSeaBuild({ nodeVersion: '26.15.1', platform: 'linux', configVariables: { node_use_lief: true } })).toBe(true);
    expect(usesBuiltInSeaBuild({ nodeVersion: '24.22.1', platform: 'linux', configVariables: { node_use_lief: true } })).toBe(false);
    expect(usesBuiltInSeaBuild({ nodeVersion: '26.15.1', platform: 'linux', configVariables: { node_use_lief: false } })).toBe(false);
    expect(usesBuiltInSeaBuild({ nodeVersion: '26.15.1', platform: 'darwin', configVariables: { node_use_lief: true } })).toBe(false);
    expect(usesBuiltInSeaBuild({ nodeVersion: '26.15.1', platform: 'win32', configVariables: { node_use_lief: true } })).toBe(false);

    expect(seaOutputPath('linux-arm64', true, 'linux')).toBe(nativeBinPath('linux-arm64', 'linux'));
    expect(seaOutputPath('linux-arm64', false, 'linux')).toBe(nativeBlobPath());
  });
});

describe('formatSmokeError', () => {
  it('preserves the full error.cause chain and error codes without printing trailing null causes', () => {
    const localMissing = Object.assign(new Error("Cannot find module './keyring.linux-arm64-gnu.node'"), {
      code: 'MODULE_NOT_FOUND',
      cause: null,
    });
    const dlopenFailed = Object.assign(
      new Error('/cache/keyring.linux-arm64-gnu.node: undefined symbol: napi_create_promise'),
      { code: 'ERR_DLOPEN_FAILED', cause: localMissing },
    );
    const wasiMissing = new Error("Cannot find module '@napi-rs/keyring-wasm32-wasi'", {
      cause: dlopenFailed,
    });
    const outer = new Error('Cannot find native binding.', { cause: wasiMissing });

    const formatted = formatSmokeError(outer);
    expect(formatted).toBe(
      [
        'Cannot find native binding.',
        "  Caused by: Cannot find module '@napi-rs/keyring-wasm32-wasi'",
        '    Caused by: [ERR_DLOPEN_FAILED] /cache/keyring.linux-arm64-gnu.node: undefined symbol: napi_create_promise',
        "      Caused by: [MODULE_NOT_FOUND] Cannot find module './keyring.linux-arm64-gnu.node'",
      ].join('\n'),
    );
    expect(formatted).not.toContain('null');
  });

  it('formats AggregateError members and terminates on circular causes', () => {
    const cyclic = new Error('outer cycle');
    (cyclic as { cause?: unknown }).cause = cyclic;
    expect(formatSmokeError(cyclic)).toBe('outer cycle\n  Caused by: [Circular cause]');

    const aggregate = new AggregateError([new Error('first failure'), new Error('second failure')], 'multiple failures');
    expect(formatSmokeError(aggregate)).toBe(
      ['multiple failures', '  Caused by: first failure', '  Caused by: second failure'].join('\n'),
    );

    expect(formatSmokeError('plain failure')).toBe('plain failure');
  });
});

describe('SEA bundle dependency check', () => {
  let dir: string;
  let bundle: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kiki-bundle-check-'));
    bundle = join(dir, 'main.cjs');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  it('allows Discord optional compression probes and existing optional native requires', () => {
    writeFileSync(bundle, `
try { require('zlib-sync'); } catch {}
const getZlibSync = () => import('zlib-sync').then(mod => mod.default).catch(() => null);
require('bufferutil');
require('utf-8-validate');
require('node:zlib');
`);
    expect(checkBundle(bundle)).toEqual([]);
  });

  it.each([
    ["require('example-required-package');", 'external require remains: example-required-package'],
    ["try { require('example-required-package'); } catch {}", 'external require remains: example-required-package'],
    ["import('example-required-package').catch(() => null);", 'external dynamic import remains: example-required-package'],
    ["import dependency from 'example-required-package';", 'external import remains: example-required-package'],
    ["import 'example-required-package';", 'external import remains: example-required-package'],
    ["require('zlib-sync/unknown');", 'external require remains: zlib-sync/unknown'],
    ["require('./missing.cjs');", 'relative require remains: ./missing.cjs'],
  ])('still rejects an unbundled dependency in %s', (source, error) => {
    writeFileSync(bundle, source);
    expect(checkBundle(bundle)).toEqual([error]);
  });

  it('does not allow optional main-bundle dependencies in self-contained workers', () => {
    writeFileSync(bundle, "try { require('zlib-sync'); } catch {}\nimport('zlib-sync').catch(() => null);\n");
    expect(checkBundle(bundle, { worker: true })).toEqual([
      'external require remains: zlib-sync',
      'external dynamic import remains: zlib-sync',
    ]);
  });

  it('ignores multi-line JSDoc block comments without leading stars such as highlight.js typedefs', () => {
    writeFileSync(bundle, `
/**
@typedef {import('highlight.js').CallbackResponse} CallbackResponse
@typedef {import('./relative-types').Highlighter} Highlighter
require('never-executed-in-comment')
*/
const ok = require('node:fs');
`);
    expect(checkBundle(bundle)).toEqual([]);
  });

  it('still rejects executable requires after inline block comments or after strings/regexes containing /*', () => {
    writeFileSync(bundle, `
/* leading comment */ require('after-inline-block');
const glob = 'src/*/*.js'; require('after-string-comment-token');
const mime = \`image/*\`; require('after-template-comment-token');
const re = /\\/\\*/; require('after-regex-comment-token');
`);
    expect(checkBundle(bundle)).toEqual([
      'external require remains: after-inline-block',
      'external require remains: after-string-comment-token',
      'external require remains: after-template-comment-token',
      'external require remains: after-regex-comment-token',
    ]);
  });
});
