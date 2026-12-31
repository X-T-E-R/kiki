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

void test('grepNative bounds multiline heap before buffering binary trees and distinguishes a scan limit from a miss', async () => {
  const root = makeTempDir('kiki-search-native-memory-');
  try {
    const small = writeFile(root, 'small.txt', 'needle\nsecond\n');
    writeFile(root, 'binary.bin', Buffer.alloc(1024 * 1024));
    const options = { root, pattern: 'needle.*?second', multiline: true, maxHeapBytes: 65536 };
    const first = await searchNative.grepNative({ ...options, threads: 1 });
    assert.equal(first.heapLimitExceeded, undefined);
    assert.equal(first.stderr, undefined);
    assert.deepEqual(first.files.map((f) => path.basename(f.path)), [path.basename(small)]);
    const utf16 = writeFile(root, 'utf16.txt', Buffer.from('\uFEFFneedle\nsecond\n', 'utf16le'));
    const encoded = await searchNative.grepNative({ ...options, root: utf16, outputMode: 'content' });
    assert.deepEqual(encoded.matches.map((m) => m.text), ['needle', 'second']);
    const edge = path.join(root, 'edge.txt');
    for (const maxHeapBytes of [4096, 65536, undefined]) {
      const limit = maxHeapBytes ?? 8 * 1024 * 1024;
      for (const delta of [-1, 0, 1, -1]) {
        fs.writeFileSync(edge, 'x'.repeat(limit + delta - 15) + '\nneedle\nsecond\n');
        const result = await searchNative.grepNative({ ...options, root: edge, maxHeapBytes });
        assert.equal(result.heapLimitExceeded, delta < 0 ? undefined : true);
        assert.equal(result.files.length, delta < 0 ? 1 : 0);
      }
    }
    fs.unlinkSync(edge);
    const large = writeFile(root, 'large.txt', 'x\n'.repeat(4_500_000) + 'needle\nsecond\nneedle\nsecond\n');
    const query = { root, pattern: options.pattern, multiline: true, outputMode: 'count_matches' };
    const capped = await searchNative.grepNative(query);
    assert.equal(capped.heapLimitExceeded, true);
    for (const maxHeapBytes of [0, 16 * 1024 * 1024]) {
      const counts = await searchNative.grepNative({ ...query, maxHeapBytes });
      assert.equal(counts.heapLimitExceeded, undefined);
      assert.equal(counts.stderr, undefined);
      assert.deepEqual(Object.fromEntries(counts.counts.map((f) => [path.basename(f.path), f.count])), {
        'small.txt': 1, 'utf16.txt': 1, 'large.txt': 2,
      });
    }
    const limited = await searchNative.grepNative({ ...options, root: large });
    assert.equal(limited.heapLimitExceeded, true);
    const uncapped = await searchNative.grepNative({ ...options, root: large, maxHeapBytes: 0 });
    assert.equal(uncapped.files.length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

void test('grepNative hands off oversized reader lines and content before copying them across N-API', async () => {
  const root = makeTempDir('kiki-search-native-lines-');
  try {
    const file = writeFile(root, 'long.txt', 'z'.repeat(65535) + '\nneedle\n');
    const options = { root: file, pattern: 'needle', multiline: true };
    assert.equal((await searchNative.grepNative(options)).files.length, 1);
    fs.writeFileSync(file, 'z'.repeat(65536) + '\nneedle\n');
    assert.equal((await searchNative.grepNative(options)).heapLimitExceeded, true);
    assert.equal((await searchNative.grepNative({ ...options, maxHeapBytes: 0 })).files.length, 1);
    fs.writeFileSync(file, 'needle' + 'z'.repeat(8_388_593) + '\nsecond\n');
    const query = { ...options, pattern: 'needle.*?second' };
    assert.equal((await searchNative.grepNative(query)).files.length, 1);
    const content = await searchNative.grepNative({ ...query, outputMode: 'content' });
    assert.equal(content.heapLimitExceeded, true);
    assert.deepEqual(content.matches, []);
    const full = await searchNative.grepNative({ ...query, outputMode: 'content', maxHeapBytes: 0 });
    assert.equal(full.heapLimitExceeded, undefined);
    assert.deepEqual(full.matches.map((record) => record.text.length), [8_388_599, 6]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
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
      allTs.paths.map((p) => path.relative(root, p).replaceAll('\\', '/')),
      ['src/deep/b.ts', 'src/a.ts', 'nested/c.ts', 'top.ts'],
    );

    const topOnly = await searchNative.globNative({ root, pattern: '/top.ts' });
    assert.deepEqual(
      topOnly.paths.map((p) => path.relative(root, p).replaceAll('\\', '/')),
      ['top.ts'],
    );

    const srcShallow = await searchNative.globNative({ root, pattern: 'src/*.ts' });
    assert.deepEqual(
      srcShallow.paths.map((p) => path.relative(root, p).replaceAll('\\', '/')),
      ['src/a.ts'],
    );

    const brace = await searchNative.globNative({ root, pattern: '{src,nested}/*.ts' });
    assert.deepEqual(
      brace.paths.map((p) => path.relative(root, p).replaceAll('\\', '/')).toSorted(),
      ['nested/c.ts', 'src/a.ts'],
    );

    const negated = await searchNative.globNative({ root, pattern: '!src/*.ts' });
    const negatedRel = new Set(negated.paths.map((p) => path.relative(root, p).replaceAll('\\', '/')));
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

void test('R1 regressions: maxOutputBytes=0 unlimited, count_matches anchors, .rgignore, VCS roots/pointers, single-file validation, deterministic content order', async () => {
  const root = makeTempDir('kiki-search-r1-');
  try {
    writeFile(root, '.git/HEAD', 'ref: refs/heads/main\n');
    writeFile(root, '.git/inside.ts', 'VCS_SECRET_NEEDLE\n');
    writeFile(root, 'sub/.git', 'gitdir: ../.git/modules/sub\nVCS_SECRET_NEEDLE\n');
    writeFile(root, '.github/ci.ts', 'VCS_SECRET_NEEDLE\n');
    writeFile(root, 'foo.git/ok.ts', 'VCS_SECRET_NEEDLE\n');
    writeFile(root, '.rgignore', 'drop_rg.ts\ncache/\n');
    writeFile(root, 'drop_rg.ts', 'RGIGN_NEEDLE\n');
    writeFile(root, 'cache/build.ts', 'RGIGN_NEEDLE\n');
    writeFile(root, 'keep.ts', 'RGIGN_NEEDLE\n');
    writeFile(root, 'anchors_lf.txt', 'foo bar\nfoo foo\n');
    writeFile(root, 'anchors_crlf.txt', 'foo bar\r\nfoo foo\r\n');
    writeFile(root, 'anchors_noeof.txt', 'foo bar\nfoo foo');

    const unlimited = await searchNative.grepNative({
      root,
      pattern: 'RGIGN_NEEDLE',
      outputMode: 'content',
      maxOutputBytes: 0,
    });
    assert.equal(unlimited.bufferTruncated, false);
    assert.equal(unlimited.matches.length, 1);

    const grepRgign = await searchNative.grepNative({
      root,
      pattern: 'RGIGN_NEEDLE',
      outputMode: 'files_with_matches',
    });
    assert.deepEqual(
      grepRgign.files.map((f) => path.relative(root, f.path).replaceAll('\\', '/')),
      ['keep.ts'],
    );
    const globRgign = await searchNative.globNative({ root, pattern: '**/*.ts' });
    const globRel = new Set(globRgign.paths.map((p) => path.relative(root, p).replaceAll('\\', '/')));
    assert.equal(globRel.has('keep.ts'), true);
    assert.equal(globRel.has('drop_rg.ts'), false);
    assert.equal(globRel.has('cache/build.ts'), false);

    const vcsRootGrep = await searchNative.grepNative({
      root: path.join(root, '.git'),
      pattern: 'VCS_SECRET_NEEDLE',
      includeIgnored: true,
      outputMode: 'files_with_matches',
    });
    assert.deepEqual(vcsRootGrep.files, []);
    const vcsRootGlob = await searchNative.globNative({
      root: path.join(root, '.git'),
      pattern: '*.ts',
      includeIgnored: true,
    });
    assert.deepEqual(vcsRootGlob.paths, []);
    const vcsAllGrep = await searchNative.grepNative({
      root,
      pattern: 'VCS_SECRET_NEEDLE',
      includeIgnored: true,
      outputMode: 'files_with_matches',
    });
    assert.deepEqual(
      vcsAllGrep.files.map((f) => path.relative(root, f.path).replaceAll('\\', '/')).toSorted(),
      ['.github/ci.ts', 'foo.git/ok.ts'],
    );
    const vcsAllGlob = await searchNative.globNative({
      root,
      pattern: '**',
      includeIgnored: true,
    });
    assert.equal(
      vcsAllGlob.paths.some((p) => path.relative(root, p).replaceAll('\\', '/') === 'sub/.git'),
      false,
    );

    for (const file of ['anchors_lf.txt', 'anchors_crlf.txt', 'anchors_noeof.txt']) {
      for (const [pattern, expected] of [
        ['^', 2],
        ['$', 2],
        ['.*', 2],
        ['^.*$', 2],
        ['foo', 3],
      ]) {
        const res = await searchNative.grepNative({
          root: path.join(root, file),
          pattern,
          outputMode: 'count_matches',
        });
        assert.equal(res.counts?.[0]?.count, expected, `${file} single-line ${pattern}`);
      }
    }
    const mlNoEofDollar = await searchNative.grepNative({
      root: path.join(root, 'anchors_noeof.txt'),
      pattern: '$',
      multiline: true,
      outputMode: 'count_matches',
    });
    assert.equal(mlNoEofDollar.counts?.[0]?.count, 1);

    const badType = await searchNative.grepNative({
      root: path.join(root, 'anchors_lf.txt'),
      pattern: 'foo',
      fileType: 'nosuchlang',
    });
    assert.ok(badType.error && badType.error.includes('nosuchlang'));
    const badGlob = await searchNative.grepNative({
      root: path.join(root, 'anchors_lf.txt'),
      pattern: 'foo',
      glob: '[abc',
    });
    assert.ok(badGlob.error);
    const validTypeDifferentExt = await searchNative.grepNative({
      root: path.join(root, 'anchors_lf.txt'),
      pattern: 'foo',
      fileType: 'py',
      outputMode: 'files_with_matches',
    });
    assert.equal(validTypeDifferentExt.error, undefined);
    assert.equal(validTypeDifferentExt.files.length, 1);

    for (let d = 0; d < 10; d++) {
      for (let f = 0; f < 20; f++) {
        writeFile(root, `paged/d${String(d).padStart(2, '0')}/f${String(f).padStart(2, '0')}.txt`, `PAGED_TOKEN_${d}_${f}\n`);
      }
    }
    const run1 = await searchNative.grepNative({
      root: path.join(root, 'paged'),
      pattern: 'PAGED_TOKEN_',
      outputMode: 'content',
    });
    const run2 = await searchNative.grepNative({
      root: path.join(root, 'paged'),
      pattern: 'PAGED_TOKEN_',
      outputMode: 'content',
    });
    assert.equal(run1.matches.length, 200);
    assert.deepEqual(
      run1.matches.map((m) => m.path),
      run2.matches.map((m) => m.path),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
