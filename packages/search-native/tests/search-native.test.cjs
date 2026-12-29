'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const searchNative = require('../index.cjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(dir, rel, content, mtimeSeconds) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  if (mtimeSeconds !== undefined) {
    fs.utimesSync(full, mtimeSeconds, mtimeSeconds);
  }
  return full;
}

void test('native binding loads cleanly on supported platform', () => {
  assert.equal(searchNative.isNativeSearchAvailable(), true);
  assert.equal(searchNative.getNativeSearchLoadError(), null);
});

void test('grepNative files_with_matches sorts by mtime DESC with deterministic tie-breaking', async () => {
  const root = makeTempDir('kiki-search-native-mtime-');
  try {
    writeFile(root, 'old.ts', 'needle\n', 1_700_000_010);
    writeFile(root, 'b_same.ts', 'needle\n', 1_700_000_050);
    writeFile(root, 'a_same.ts', 'needle\n', 1_700_000_050);
    writeFile(root, 'newest.ts', 'needle\n', 1_700_000_090);
    writeFile(root, '.git/ignored.ts', 'needle\n', 1_700_000_999);

    const res = await searchNative.grepNative({
      root,
      pattern: 'needle',
      outputMode: 'files_with_matches',
    });

    assert.equal(res.aborted, false);
    assert.equal(res.timedOut, false);
    assert.equal(res.error, undefined);
    const names = (res.files ?? []).map((f) => path.basename(f.path));
    assert.deepEqual(names, ['newest.ts', 'a_same.ts', 'b_same.ts', 'old.ts']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('grepNative content mode preserves null path terminator, context, -n=false, multiline, literal', async () => {
  const root = makeTempDir('kiki-search-native-content-');
  try {
    writeFile(root, 'a.ts', 'line1\nalpha(1)\nline3\nline4\nalpha(2)\nline6\n');
    writeFile(root, 'b.ts', 'start\nmiddle\nend\n');

    const withContext = await searchNative.grepNative({
      root,
      pattern: 'alpha(1)',
      literal: true,
      outputMode: 'content',
      lineNumbers: true,
      context: 1,
    });
    assert.equal(withContext.error, undefined);
    const records = withContext.matches ?? [];
    assert.deepEqual(
      records.map((r) => ({
        kind: r.kind,
        file: r.path ? path.basename(r.path) : undefined,
        lineNumber: r.lineNumber,
        text: r.text,
      })),
      [
        { kind: 'context', file: 'a.ts', lineNumber: 1, text: 'line1' },
        { kind: 'match', file: 'a.ts', lineNumber: 2, text: 'alpha(1)' },
        { kind: 'context', file: 'a.ts', lineNumber: 3, text: 'line3' },
      ],
    );

    const noLineNums = await searchNative.grepNative({
      root,
      pattern: 'alpha(1)',
      literal: true,
      outputMode: 'content',
      lineNumbers: false,
      context: 1,
    });
    assert.deepEqual(
      (noLineNums.matches ?? []).map((r) => ({
        kind: r.kind,
        lineNumber: r.lineNumber,
        text: r.text,
      })),
      [
        { kind: 'context', lineNumber: undefined, text: 'line1' },
        { kind: 'match', lineNumber: undefined, text: 'alpha(1)' },
        { kind: 'context', lineNumber: undefined, text: 'line3' },
      ],
    );

    const multilineContent = await searchNative.grepNative({
      root,
      pattern: 'start.*end',
      multiline: true,
      outputMode: 'content',
      lineNumbers: true,
    });
    assert.deepEqual(
      (multilineContent.matches ?? []).map((r) => ({ lineNumber: r.lineNumber, text: r.text })),
      [
        { lineNumber: 1, text: 'start' },
        { lineNumber: 2, text: 'middle' },
        { lineNumber: 3, text: 'end' },
      ],
    );

    const multilineRes = await searchNative.grepNative({
      root,
      pattern: 'start.*end',
      multiline: true,
      outputMode: 'files_with_matches',
    });
    assert.deepEqual(
      (multilineRes.files ?? []).map((f) => path.basename(f.path)),
      ['b.ts'],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('grepNative count_matches counts occurrences per line, not lines', async () => {
  const root = makeTempDir('kiki-search-native-count-');
  try {
    writeFile(root, 'hits.ts', 'foo bar foo baz foo\nfoo\n');
    const res = await searchNative.grepNative({
      root,
      pattern: 'foo',
      outputMode: 'count_matches',
    });
    assert.equal(res.error, undefined);
    assert.equal(res.counts?.length, 1);
    assert.equal(res.counts?.[0]?.count, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('grepNative respects fileType, excludeGlobs, .env.example exemption, and invalid regex/type errors', async () => {
  const root = makeTempDir('kiki-search-native-filters-');
  try {
    writeFile(root, '.gitignore', 'ignored.ts\n');
    writeFile(root, '.git/HEAD', 'ref: refs/heads/main\n');
    writeFile(root, 'ignored.ts', 'SECRET_TOKEN\n');
    writeFile(root, 'keep.ts', 'SECRET_TOKEN\n');
    writeFile(root, 'keep.py', 'SECRET_TOKEN\n');
    writeFile(root, '.env', 'SECRET_TOKEN\n');
    writeFile(root, '.env.example', 'SECRET_TOKEN\n');

    const tsOnly = await searchNative.grepNative({
      root,
      pattern: 'SECRET_TOKEN',
      fileType: 'ts',
      excludeGlobs: ['**/.env'],
      outputMode: 'files_with_matches',
    });
    assert.deepEqual(
      (tsOnly.files ?? []).map((f) => path.basename(f.path)),
      ['keep.ts'],
    );

    const allWithEnvExample = await searchNative.grepNative({
      root,
      pattern: 'SECRET_TOKEN',
      excludeGlobs: ['**/.env'],
      outputMode: 'files_with_matches',
    });
    const names = (allWithEnvExample.files ?? []).map((f) => path.basename(f.path)).toSorted();
    assert.deepEqual(names, ['.env.example', 'keep.py', 'keep.ts']);

    const withIgnored = await searchNative.grepNative({
      root,
      pattern: 'SECRET_TOKEN',
      includeIgnored: true,
      excludeGlobs: ['**/.env'],
      outputMode: 'files_with_matches',
    });
    assert.ok((withIgnored.files ?? []).some((f) => path.basename(f.path) === 'ignored.ts'));

    const badRegex = await searchNative.grepNative({
      root,
      pattern: '(unclosed',
      outputMode: 'files_with_matches',
    });
    assert.ok(badRegex.error && badRegex.error.includes('regex'));

    const badType = await searchNative.grepNative({
      root,
      pattern: 'SECRET_TOKEN',
      fileType: 'definitely_not_a_real_rg_type_xyz',
      outputMode: 'files_with_matches',
    });
    assert.ok(badType.error && badType.error.toLowerCase().includes('unrecognized'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('grepNative supports single-file target, candidates list, and maxOutputBytes truncation at complete record boundary', async () => {
  const root = makeTempDir('kiki-search-native-cap-');
  try {
    const single = writeFile(root, 'single.txt', 'hello world\n');
    const singleRes = await searchNative.grepNative({
      root: single,
      pattern: 'hello',
      outputMode: 'content',
    });
    assert.deepEqual(
      (singleRes.matches ?? []).map((r) => ({
        kind: r.kind,
        file: r.path ? path.basename(r.path) : undefined,
        lineNumber: r.lineNumber,
        text: r.text,
      })),
      [{ kind: 'match', file: 'single.txt', lineNumber: 1, text: 'hello world' }],
    );

    const candidates = [];
    for (let i = 0; i < 12; i++) {
      const rel = `sub/file_${String(i).padStart(2, '0')}.ts`;
      writeFile(root, rel, `const v${i} = "${'x'.repeat(80)}";\n`);
      candidates.push(rel);
    }
    const candRes = await searchNative.grepNative({
      root,
      pattern: 'const v',
      candidates,
      outputMode: 'files_with_matches',
    });
    assert.equal(candRes.files?.length, 12);

    const capped = await searchNative.grepNative({
      root,
      pattern: 'const v',
      outputMode: 'content',
      maxOutputBytes: 350,
    });
    assert.equal(capped.bufferTruncated, true);
    const recs = capped.matches ?? [];
    assert.ok(recs.length > 0 && recs.length < 12);
    for (const rec of recs) {
      assert.equal(rec.kind, 'match');
      assert.ok(rec.text && rec.text.endsWith('";'));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

void test('globNative matches pattern matrix, ignores .gitignore without .git, sorts by mtime DESC, and handles abort + long paths', async () => {
  const root = makeTempDir('kiki-search-native-glob-');
  try {
    writeFile(root, '.gitignore', 'ignored.ts\n');
    writeFile(root, 'ignored.ts', 'x\n', 1_700_000_500);
    writeFile(root, 'top.ts', 'x\n', 1_700_000_100);
    writeFile(root, 'src/a.ts', 'x\n', 1_700_000_300);
    writeFile(root, 'src/deep/b.ts', 'x\n', 1_700_000_400);
    writeFile(root, 'nested/c.ts', 'x\n', 1_700_000_200);

    const allTs = await searchNative.globNative({ root, pattern: '*.ts' });
    assert.equal(allTs.error, undefined);
    assert.deepEqual(
      allTs.paths.map((p) => path.relative(root, p).replaceAll(/\\/g, '/')),
      ['src/deep/b.ts', 'src/a.ts', 'nested/c.ts', 'top.ts'],
    );

    const topOnly = await searchNative.globNative({ root, pattern: '/top.ts' });
    assert.deepEqual(
      topOnly.paths.map((p) => path.relative(root, p).replaceAll(/\\/g, '/')),
      ['top.ts'],
    );

    const srcShallow = await searchNative.globNative({ root, pattern: 'src/*.ts' });
    assert.deepEqual(
      srcShallow.paths.map((p) => path.relative(root, p).replaceAll(/\\/g, '/')),
      ['src/a.ts'],
    );

    const brace = await searchNative.globNative({ root, pattern: '{src,nested}/*.ts' });
    assert.deepEqual(
      brace.paths.map((p) => path.relative(root, p).replaceAll(/\\/g, '/')).toSorted(),
      ['nested/c.ts', 'src/a.ts'],
    );

    const negated = await searchNative.globNative({ root, pattern: '!src/*.ts' });
    const negatedRel = new Set(negated.paths.map((p) => path.relative(root, p).replace(/\\/g, '/')));
    assert.equal(negatedRel.has('src/a.ts'), false);
    assert.equal(negatedRel.has('top.ts'), true);

    const includeIgnored = await searchNative.globNative({
      root,
      pattern: '*.ts',
      includeIgnored: true,
    });
    assert.equal(
      includeIgnored.paths.some((p) => path.basename(p) === 'ignored.ts'),
      true,
    );

    const ac = new AbortController();
    ac.abort();
    const aborted = await searchNative.globNative({ root, pattern: '*.ts' }, ac.signal);
    assert.equal(aborted.aborted, true);
    assert.deepEqual(aborted.paths, []);

    if (process.platform === 'win32') {
      const deepSegs = Array.from({ length: 10 }, (_, i) => `long_segment_directory_${String(i).padStart(2, '0')}`);
      const longRoot = path.join(root, ...deepSegs);
      assert.ok(longRoot.length >= 260, `Expected >= 260 chars, got ${longRoot.length}`);
      fs.mkdirSync(`\\\\?\\${longRoot}`, { recursive: true });
      fs.writeFileSync(`\\\\?\\${path.join(longRoot, 'deep.ts')}`, 'export const ok = 1;\n', 'utf8');
      const longRes = await searchNative.globNative({ root: longRoot, pattern: '*.ts' });
      assert.equal(longRes.error, undefined);
      assert.equal(longRes.paths.length, 1);
      assert.equal(path.basename(longRes.paths[0]), 'deep.ts');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
