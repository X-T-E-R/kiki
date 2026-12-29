'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

const tantivy = require('../index.cjs');

void test('tantivy-native is available and exposes async API', () => {
  assert.equal(tantivy.isAvailable(), true, `Expected native binding to load, got error: ${tantivy.loadError()}`);
  assert.equal(tantivy.loadError(), null);
  assert.equal(typeof tantivy.openIndex, 'function');
});

void test('supports CJK 1/2/4-char, mixed English/CJK OR, literal substrings, fullwidth, delete and Windows close+rm', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'kiki-tantivy-unit-'));
  const idx = await tantivy.openIndex(path.join(dir, 'index'));
  try {
    const T = 1_700_000_000_000;
    await idx.upsertBatch([
      {
        docId: 's1/main/root:0:0',
        sessionId: 's1',
        fileKey: 'f1',
        workspaceId: 'ws1',
        agentId: 'main',
        role: 'user',
        sessionTitle: 'Runtime survey',
        sessionIdentity: 'id1',
        time: T + 1,
        turn: 0,
        text: '我们做一次 Bun 和 Deno 替换 Node 的深度调研与调查报告',
      },
      {
        docId: 's1/main/root:1:0',
        sessionId: 's1',
        fileKey: 'f1',
        workspaceId: 'ws1',
        agentId: 'main',
        role: 'assistant',
        sessionTitle: 'Runtime survey',
        sessionIdentity: 'id1',
        time: T + 2,
        turn: 0,
        stepId: 't0.1',
        text: '并发锁和限流以及内存泄漏排查，报错日志显示 CommandCodeSessionId 冲突',
      },
      {
        docId: 's2/main/root:0:0',
        sessionId: 's2',
        fileKey: 'f2',
        workspaceId: 'ws1',
        agentId: 'main',
        role: 'user',
        sessionTitle: 'Path test',
        sessionIdentity: 'id2',
        time: T + 3,
        turn: 0,
        text: '路由片段 xrequestIdentity/requestY 还有全角 ＡＢ 与你好，世界',
      },
      {
        docId: 's2/main/root:1:0',
        sessionId: 's2',
        fileKey: 'f2',
        workspaceId: 'ws1',
        agentId: 'main',
        role: 'user',
        sessionTitle: 'Path test',
        sessionIdentity: 'id2',
        time: T + 4,
        turn: 1,
        text: '你好世界 无逗号版本',
      },
    ]);
    const commitStats = await idx.commit();
    assert.equal(commitStats.numDocs, 4);

    // 1. Original 6-term mixed CJK/EN query
    const mixed = await idx.search({
      query: 'Bun Deno Node 替换 调查 调研',
      mode: 'terms',
      op: 'OR',
      historyMode: 'auto',
      historyClauses: [
        { text: 'bun', weak: false },
        { text: 'deno', weak: false },
        { text: 'node', weak: false },
        { text: '替换', weak: false },
        { text: '调查', weak: false },
        { text: '调研', weak: false },
      ],
      workspaceId: 'ws1',
      includeToolOutput: false,
      sort: 'score',
      limit: 10,
    });
    assert.equal(mixed.hits.length, 1);
    assert.equal(mixed.hits[0].sessionId, 's1');
    assert.ok(mixed.elapsedMs < 200, `Expected fast search, got ${mixed.elapsedMs}ms`);

    // 2. 1-char CJK
    const oneChar = await idx.search({
      query: '锁',
      mode: 'terms',
      op: 'AND',
      includeToolOutput: false,
      sort: 'score',
      limit: 10,
    });
    assert.equal(oneChar.hits.length, 1);
    assert.equal(oneChar.hits[0].docId, 's1/main/root:1:0');

    // 3. 2-char CJK
    for (const q of ['限流', '报错']) {
      const res = await idx.search({
        query: q,
        mode: 'terms',
        op: 'AND',
        includeToolOutput: false,
        sort: 'score',
        limit: 10,
      });
      assert.equal(res.hits.length, 1, `Expected 1 hit for ${q}`);
    }

    // 4. 4-char CJK phrase
    const fourChar = await idx.search({
      query: '内存泄漏',
      mode: 'terms',
      op: 'AND',
      includeToolOutput: false,
      sort: 'score',
      limit: 10,
    });
    assert.equal(fourChar.hits.length, 1);

    // 5. Literal substrings (camelCase, slash, 2-char NFKC fullwidth)
    const sessionIdLit = await idx.search({
      query: 'SessionId',
      mode: 'literal',
      op: 'AND',
      includeToolOutput: false,
      sort: 'time_desc',
      limit: 10,
    });
    assert.equal(sessionIdLit.hits.length, 1);
    assert.equal(sessionIdLit.hits[0].docId, 's1/main/root:1:0');
    assert.equal(typeof sessionIdLit.hits[0].anchor, 'number');

    const slashLit = await idx.search({
      query: 'requestIdentity/request',
      mode: 'literal',
      op: 'AND',
      includeToolOutput: false,
      sort: 'time_desc',
      limit: 10,
    });
    assert.equal(slashLit.hits.length, 1);
    assert.equal(slashLit.hits[0].docId, 's2/main/root:0:0');

    const fullwidthLit = await idx.search({
      query: 'ab',
      mode: 'literal',
      op: 'AND',
      includeToolOutput: false,
      sort: 'time_desc',
      limit: 10,
    });
    assert.equal(fullwidthLit.hits.length, 1);
    assert.equal(fullwidthLit.hits[0].docId, 's2/main/root:0:0');

    // 6. Fullwidth punctuation token equality (SQ2-R5)
    const commaQuery = await idx.search({
      query: '你好，世界',
      mode: 'terms',
      op: 'AND',
      includeToolOutput: false,
      sort: 'score',
      limit: 10,
    });
    assert.deepEqual(commaQuery.hits.map((h) => h.docId), ['s2/main/root:0:0']);

    // 7. Concurrent micro-batch writes + concurrent searches + delete
    await Promise.all([
      idx.deleteBySession('s2'),
      idx.search({
        query: '锁',
        mode: 'terms',
        op: 'AND',
        includeToolOutput: false,
        sort: 'score',
        limit: 10,
      }),
    ]);
    await idx.commit();
    const afterDelete = await idx.search({
      query: '你好',
      mode: 'terms',
      op: 'AND',
      includeToolOutput: false,
      sort: 'score',
      limit: 10,
    });
    assert.equal(afterDelete.hits.length, 0);
  } finally {
    await idx.close();
  }
  // Windows NTFS zero-EBUSY delete right after close()
  await rm(dir, { recursive: true, force: true });
});
