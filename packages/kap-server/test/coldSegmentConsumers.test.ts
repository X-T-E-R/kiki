import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

import { ISessionIndex, ISessionManager, type IHistoryArchive, type Scope } from '@kiki/agent-core-v2';
import { exportSessionDirectory } from '@kiki/agent-core-v2/app/sessionExport/sessionExportService';
import { AppendLogStore } from '@kiki/agent-core-v2/persistence/backends/node-fs/appendLogStore';
import { FileStorageService } from '@kiki/agent-core-v2/persistence/backends/node-fs/fileStorageService';
import { closeSparseFileWorker } from '@kiki/agent-core-v2/persistence/backends/node-fs/sparseFile';
import {
  compactRetainedSession,
  discardRetainedSession,
  sealRetainedSession,
  unsealRetainedSession,
} from '@kiki/agent-core-v2/persistence/retainedJournal';
import { digestWireBytes } from '@kiki/agent-core-v2/wire/transcriptReceipt';
import { tokenize } from '@kiki/lexical';
import { afterEach, describe, expect, it } from 'vitest';

import { SqliteSearchIndex } from '../src/search/sqlite/index';
import { HistoryNavigationDb } from '../src/services/history/historyNavigationDb';
import { HistoryLocatorStore } from '../src/services/history/historyLocatorStore';
import { historyArchiveSeed } from '../src/services/historyArchive';
import { TranscriptService } from '../src/services/transcript/transcriptService';

const SESSION_ID = 'session_2fd93c4b-8945-479b-b61a-cf106bcf2e9b';
const WORKSPACE_ID = 'wd_ws';

function line(value: Record<string, unknown>): string {
  return `${JSON.stringify(value)}\n`;
}

async function readZipEntry(path: string, target: string): Promise<Buffer> {
  const buf = await readFile(path);
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('zip directory is missing');
  let cursor = buf.readUInt32LE(eocd + 16);
  while (cursor + 46 <= eocd) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) break;
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const nameLength = buf.readUInt16LE(cursor + 28);
    const extraLength = buf.readUInt16LE(cursor + 30);
    const commentLength = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    if (name === target) {
      const localName = buf.readUInt16LE(localOffset + 26);
      const localExtra = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localName + localExtra;
      const compressed = buf.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) return Buffer.from(compressed);
      if (method === 8) return Buffer.from(inflateRawSync(compressed));
      throw new Error(`zip method ${method} is not deflate`);
    }
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error(`zip entry ${target} is missing`);
}

describe('sealed journal consumers', () => {
  let home: string | undefined;

  afterEach(async () => {
    if (home !== undefined) await rm(home, { recursive: true, force: true });
  });

  it('keeps search, read, detail, receipt, and export on the sealed bytes when the retained prefix changes', async () => {
    home = await mkdtemp(join(tmpdir(), 'cold-consumers-'));
    const sessionDir = join(home, 'sessions', WORKSPACE_ID, SESSION_ID);
    const agentDir = join(sessionDir, 'agents', 'main');
    const wirePath = join(agentDir, 'wire.jsonl');
    const journal = Buffer.from([
      line({ type: 'turn.prompt', turnId: 1, promptId: 'prompt-1', input: [{ type: 'text', text: 'NEEDLE_COLD' }], origin: { kind: 'user' }, time: 1000 }),
      line({ type: 'turn.ended', turnId: 1, reason: 'completed', time: 3000 }),
    ].join(''));
    const needleAt = journal.indexOf('NEEDLE_COLD');
    expect(needleAt).toBeGreaterThanOrEqual(0);
    const flipped = Buffer.from(journal);
    flipped[needleAt] = flipped[needleAt]! ^ 0x01;
    expect(flipped.byteLength).toBe(journal.byteLength);
    expect(flipped.includes(Buffer.from('NEEDLE_COLD'))).toBe(false);
    const digest = await digestWireBytes((async function* () { yield journal; })());
    await mkdir(agentDir, { recursive: true });
    await writeFile(wirePath, journal);
    await writeFile(join(agentDir, 'wire.transcript-receipt.json'), JSON.stringify({
      format: 1,
      epoch: 'cold-consumer',
      state: 'sealed',
      trusted: true,
      wire: { size: digest.size, sha256: digest.sha256 },
    }));
    const sealed = await sealRetainedSession(sessionDir);
    expect(sealed).toHaveLength(1);
    expect(sealed[0]?.originalRetained).toBe(true);
    await writeFile(wirePath, flipped);

    const core = {
      accessor: {
        get: (token: unknown) => token === ISessionIndex
          ? { get: async (id: string) => id === SESSION_ID ? { workspaceId: WORKSPACE_ID } : undefined }
          : token === ISessionManager
            ? { get: () => undefined, list: () => [] }
            : undefined,
      },
    } as unknown as Scope;
    const service = new TranscriptService({ homeDir: home, core });
    const db = HistoryNavigationDb.lazy(join(home, 'navigation.sqlite'));
    const nav = new HistoryLocatorStore(db, service);
    service.setHistoryLocatorReader(() => nav);
    const archive = historyArchiveSeed(() => core, () => service, () => nav)[0]![1] as IHistoryArchive;
    const request = {
      query: 'NEEDLE_COLD',
      mode: 'auto' as const,
      sort: 'newest' as const,
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      agentId: 'main',
      pageSize: 5,
    };
    try {
      const page = await archive.search(request);
      expect(page.items.length).toBeGreaterThan(0);
      expect(JSON.stringify(page)).toContain('NEEDLE_COLD');
      expect(JSON.stringify(page)).not.toContain('OEDLE_COLD');
      const ref = page.items[0]?.ref;
      expect(ref).toBeDefined();
      if (archive.readRef === undefined || ref === undefined) throw new Error('history read is missing');
      const read = await archive.readRef(ref);
      expect(read).toMatchObject({ status: 'ok' });
      expect(JSON.stringify(read)).toContain('NEEDLE_COLD');
      const header = await nav.readCanonicalTurnHeader(SESSION_ID, 'main', 't1');
      expect(header.status).toBe('found');
      expect(JSON.stringify(header)).toContain('NEEDLE_COLD');
      const entity = await service.readCanonicalEntity(SESSION_ID, 'main', { kind: 'turn', id: 't1' });
      expect(JSON.stringify(entity)).toContain('NEEDLE_COLD');
      const snapshot = await service.readColdSnapshot(SESSION_ID, 'main');
      expect(snapshot?.toolCallCountKnown).toBe(true);
      expect(JSON.stringify(snapshot)).toContain('NEEDLE_COLD');
      const outputPath = join(home, 'export.zip');
      await exportSessionDirectory({
        request: { sessionId: SESSION_ID, outputPath, version: '0.0.0-test' },
        summary: { id: SESSION_ID, sessionDir },
      });
      expect(await readZipEntry(outputPath, 'agents/main/wire.jsonl')).toEqual(journal);
      expect(await readFile(wirePath)).toEqual(flipped);
      const proofHead = createHash('sha256').update(journal).digest('hex');
      expect(proofHead).not.toBe(createHash('sha256').update(flipped).digest('hex'));

      expect(await discardRetainedSession(sessionDir)).toBe(1);
      expect(await readFile(wirePath)).toEqual(flipped);
      const afterPath = join(home, 'after.zip');
      await exportSessionDirectory({
        request: { sessionId: SESSION_ID, outputPath: afterPath, version: '0.0.0-test' },
        summary: { id: SESSION_ID, sessionDir },
      });
      expect(await readZipEntry(afterPath, 'agents/main/wire.jsonl')).toEqual(flipped);
      const afterSnapshot = await service.readColdSnapshot(SESSION_ID, 'main');
      expect(afterSnapshot?.toolCallCountKnown).toBe(false);
      expect(JSON.stringify(afterSnapshot)).not.toContain('NEEDLE_COLD');
      await expect(nav.readCanonicalTurnHeader(SESSION_ID, 'main', 't1')).rejects.toThrow('history_source_changed');
      const afterPage = await archive.search(request);
      expect(JSON.stringify(afterPage)).not.toContain('NEEDLE_COLD');
    } finally {
      service.dispose();
      await db.close();
    }
  }, 30_000);

  it('serves SqliteSearchIndex, TranscriptService, HistorySearch, export, incremental append, and lossless unseal over sparse-holed zstd journals', async () => {
    home = await mkdtemp(join(tmpdir(), 'cold-zstd-consumers-'));
    const sessionDir = join(home, 'sessions', WORKSPACE_ID, SESSION_ID);
    const agentDir = join(sessionDir, 'agents', 'main');
    const wirePath = join(agentDir, 'wire.jsonl');
    const records: string[] = [];
    for (let i = 1; i <= 140; i += 1) {
      const marker = i === 60 ? 'SPARSE_INTERIOR_TOKEN_60' : `TURN_FILL_${i}`;
      records.push(
        line({
          type: 'turn.prompt',
          turnId: i,
          promptId: `p-${i}`,
          input: [{ type: 'text', text: `${marker} ${'PADDING_BLOCK_'.repeat(180)}` }],
          origin: { kind: 'user' },
          time: 1000 + i * 10,
        }),
        line({
          type: 'context.append_message',
          time: 1000 + i * 10,
          message: {
            role: 'user',
            origin: { kind: 'user' },
            content: [{ type: 'text', text: `${marker} ${'PADDING_BLOCK_'.repeat(180)}` }],
          },
        }),
        line({ type: 'turn.ended', turnId: i, reason: 'completed', time: 1005 + i * 10 }),
      );
    }
    const journal = Buffer.from(records.join(''));
    await mkdir(agentDir, { recursive: true });
    await writeFile(wirePath, journal);
    await writeFile(join(sessionDir, 'state.json'), JSON.stringify({ title: 'Sparse Zstd Session' }));

    const compacted = await compactRetainedSession(sessionDir, {
      segmentBytes: 128 * 1024,
      hotTailBytes: 64 * 1024,
    });
    expect(compacted.compactedJournals).toBe(1);
    if (process.platform === 'win32') {
      const rawDisk = await readFile(wirePath);
      expect(rawDisk.includes(Buffer.from('SPARSE_INTERIOR_TOKEN_60'))).toBe(false);
    }

    const searchIndex = await SqliteSearchIndex.open(join(home, 'search.sqlite'));
    const core = {
      accessor: {
        get: (token: unknown) => token === ISessionIndex
          ? { get: async (id: string) => id === SESSION_ID ? { workspaceId: WORKSPACE_ID } : undefined }
          : token === ISessionManager
            ? { get: () => undefined, list: () => [] }
            : undefined,
      },
    } as unknown as Scope;
    const service = new TranscriptService({ homeDir: home, core });
    const db = HistoryNavigationDb.lazy(join(home, 'navigation.sqlite'));
    const nav = new HistoryLocatorStore(db, service);
    service.setHistoryLocatorReader(() => nav);
    const archive = historyArchiveSeed(() => core, () => service, () => nav)[0]![1] as IHistoryArchive;

    try {
      await searchIndex.syncSession({
        id: SESSION_ID,
        workspaceId: WORKSPACE_ID,
        dir: sessionDir,
        updatedAt: 5000,
      });
      const initialHits = await searchIndex.search({
        query: 'SPARSE_INTERIOR_TOKEN_60',
        mode: 'terms',
        sort: 'time_asc',
        pageSize: 10,
        op: 'AND',
        termsQuery: [...new Set(tokenize('SPARSE_INTERIOR_TOKEN_60'))],
      });
      expect(initialHits.rows.length).toBeGreaterThan(0);

      const archivePage = await archive.search({
        query: 'SPARSE_INTERIOR_TOKEN_60',
        mode: 'auto',
        sort: 'newest',
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        agentId: 'main',
        pageSize: 5,
      });
      expect(archivePage.items.length).toBeGreaterThan(0);

      const exportZip = join(home, 'sparse-export.zip');
      await exportSessionDirectory({
        request: { sessionId: SESSION_ID, outputPath: exportZip, version: '0.0.0-test' },
        summary: { id: SESSION_ID, sessionDir },
      });
      expect(await readZipEntry(exportZip, 'agents/main/wire.jsonl')).toEqual(journal);

      const appendedChunk = Buffer.from([
        line({
          type: 'turn.prompt',
          turnId: 141,
          promptId: 'p-141',
          input: [{ type: 'text', text: 'LIVE_APPENDED_TOKEN_141' }],
          origin: { kind: 'user' },
          time: 9000,
        }),
        line({
          type: 'context.append_message',
          time: 9000,
          message: {
            role: 'user',
            origin: { kind: 'user' },
            content: [{ type: 'text', text: 'LIVE_APPENDED_TOKEN_141' }],
          },
        }),
        line({ type: 'turn.ended', turnId: 141, reason: 'completed', time: 9005 }),
      ].join(''));
      await appendFile(wirePath, appendedChunk);

      await searchIndex.syncSession({
        id: SESSION_ID,
        workspaceId: WORKSPACE_ID,
        dir: sessionDir,
        updatedAt: 9005,
      });
      const appendedHits = await searchIndex.search({
        query: 'LIVE_APPENDED_TOKEN_141',
        mode: 'terms',
        sort: 'time_asc',
        pageSize: 10,
        op: 'AND',
        termsQuery: [...new Set(tokenize('LIVE_APPENDED_TOKEN_141'))],
      });
      expect(appendedHits.rows.length).toBeGreaterThan(0);
      const stillInteriorHits = await searchIndex.search({
        query: 'SPARSE_INTERIOR_TOKEN_60',
        mode: 'terms',
        sort: 'time_asc',
        pageSize: 10,
        op: 'AND',
        termsQuery: [...new Set(tokenize('SPARSE_INTERIOR_TOKEN_60'))],
      });
      expect(stillInteriorHits.rows.length).toBeGreaterThan(0);

      const unsealed = await unsealRetainedSession(sessionDir);
      expect(unsealed.unsealedJournals).toBe(1);
      const expectedTotal = Buffer.concat([journal, appendedChunk]);
      expect(createHash('sha256').update(await readFile(wirePath)).digest('hex')).toBe(
        createHash('sha256').update(expectedTotal).digest('hex'),
      );
    } finally {
      searchIndex.close();
      service.dispose();
      await db.close();
      closeSparseFileWorker();
    }
  }, 30_000);

  it('coordinates SqliteSearchIndex unsealed batch scanning with concurrent first sparse punch via shared reader leases (P1-1)', async () => {
    home = await mkdtemp(join(tmpdir(), 'cold-search-race-'));
    const sessionDir = join(home, 'sessions', WORKSPACE_ID, SESSION_ID);
    const agentDir = join(sessionDir, 'agents', 'main');
    const wirePath = join(agentDir, 'wire.jsonl');
    const records: string[] = [];
    for (let i = 1; i <= 160; i += 1) {
      const marker = i === 120 ? 'LATE_DENSE_BATCH_TOKEN_120' : `BATCH_ROW_${i}`;
      records.push(
        line({
          type: 'turn.prompt',
          turnId: i,
          promptId: `p-${i}`,
          input: [{ type: 'text', text: `${marker} ${'SEARCH_RACE_PAD_'.repeat(180)}` }],
          origin: { kind: 'user' },
          time: 2000 + i * 10,
        }),
        line({
          type: 'context.append_message',
          time: 2000 + i * 10,
          message: {
            role: 'user',
            origin: { kind: 'user' },
            content: [{ type: 'text', text: `${marker} ${'SEARCH_RACE_PAD_'.repeat(180)}` }],
          },
        }),
        line({ type: 'turn.ended', turnId: i, reason: 'completed', time: 2005 + i * 10 }),
      );
    }
    await mkdir(agentDir, { recursive: true });
    await writeFile(wirePath, Buffer.from(records.join('')));
    await writeFile(join(sessionDir, 'state.json'), JSON.stringify({ title: 'Concurrent Search Sync' }));

    let compacting: ReturnType<typeof compactRetainedSession> | undefined;
    let compactSettled = false;
    let hookedOnce = false;
    const searchIndex = await SqliteSearchIndex.open(join(home, 'race-search.sqlite'), {
      batchMaxDocs: () => 25,
      afterBatch: async () => {
        if (hookedOnce) return;
        hookedOnce = true;
        compacting = compactRetainedSession(sessionDir, {
          segmentBytes: 128 * 1024,
          hotTailBytes: 64 * 1024,
        }).then((res) => {
          compactSettled = true;
          return res;
        });
        await new Promise((r) => setTimeout(r, 80));
        if (process.platform === 'win32') {
          expect(compactSettled).toBe(false);
        }
      },
    });
    try {
      await searchIndex.syncSession({
        id: SESSION_ID,
        workspaceId: WORKSPACE_ID,
        dir: sessionDir,
        updatedAt: 5000,
      });
      expect(compacting).toBeDefined();
      const compactRes = await compacting!;
      expect(compactRes.compactedJournals).toBe(1);

      const hits = await searchIndex.search({
        query: 'LATE_DENSE_BATCH_TOKEN_120',
        mode: 'terms',
        sort: 'time_asc',
        pageSize: 10,
        op: 'AND',
        termsQuery: [...new Set(tokenize('LATE_DENSE_BATCH_TOKEN_120'))],
      });
      expect(hits.rows.length).toBeGreaterThan(0);
    } finally {
      searchIndex.close();
      closeSparseFileWorker();
    }
  }, 30_000);

  it('keeps TranscriptService cold snapshots and tail reads healthy after torn-tail repair and resumed appends on a compacted sparse journal', async () => {
    home = await mkdtemp(join(tmpdir(), 'cold-torn-resume-'));
    const sessionDir = join(home, 'sessions', WORKSPACE_ID, SESSION_ID);
    const agentDir = join(sessionDir, 'agents', 'main');
    const wirePath = join(agentDir, 'wire.jsonl');
    const records: string[] = [];
    for (let i = 1; i <= 110; i += 1) {
      records.push(
        line({
          type: 'turn.prompt',
          turnId: i,
          promptId: `p-${i}`,
          input: [{ type: 'text', text: `TURN_${i} ${'RESUMED_COLD_PAD_'.repeat(180)}` }],
          origin: { kind: 'user' },
          time: 1000 + i * 10,
        }),
        line({
          type: 'context.append_message',
          time: 1000 + i * 10,
          message: {
            role: 'user',
            origin: { kind: 'user' },
            content: [{ type: 'text', text: `TURN_${i} ${'RESUMED_COLD_PAD_'.repeat(180)}` }],
          },
        }),
        line({ type: 'turn.ended', turnId: i, reason: 'completed', time: 1005 + i * 10 }),
      );
    }
    await mkdir(agentDir, { recursive: true });
    await writeFile(wirePath, Buffer.from(records.join('')));
    await writeFile(join(sessionDir, 'state.json'), JSON.stringify({ title: 'Torn Tail Resume Session' }));

    const compacted = await compactRetainedSession(sessionDir, {
      segmentBytes: 128 * 1024,
      hotTailBytes: 64 * 1024,
    });
    expect(compacted.compactedJournals).toBe(1);

    await appendFile(wirePath, '{"type":"turn.prompt","turnId":111,"promptId":"torn');

    const storage = new FileStorageService(sessionDir);
    const appendLog = new AppendLogStore(storage);
    const core = {
      accessor: {
        get: (token: unknown) => token === ISessionIndex
          ? { get: async (id: string) => id === SESSION_ID ? { workspaceId: WORKSPACE_ID } : undefined }
          : token === ISessionManager
            ? { get: () => undefined, list: () => [] }
            : undefined,
      },
    } as unknown as Scope;
    const service = new TranscriptService({ homeDir: home, core });
    try {
      appendLog.append('agents/main', 'wire.jsonl', {
        type: 'turn.prompt',
        turnId: 111,
        promptId: 'p-111',
        input: [{ type: 'text', text: 'RESUMED_AFTER_TORN_TAIL_111' }],
        origin: { kind: 'user' },
        time: 9110,
      });
      appendLog.append('agents/main', 'wire.jsonl', {
        type: 'turn.ended',
        turnId: 111,
        reason: 'completed',
        time: 9115,
      });
      await appendLog.flush('agents/main', 'wire.jsonl');

      const coldSnap = await service.readColdSnapshot(SESSION_ID, 'main');
      expect(coldSnap).toBeDefined();
      expect(
        coldSnap!.items.some((item) => item.kind === 'turn' && item.prompt?.startsWith('TURN_1 ')),
      ).toBe(true);
      expect(
        coldSnap!.items.some((item) => item.kind === 'turn' && item.prompt === 'RESUMED_AFTER_TORN_TAIL_111'),
      ).toBe(true);

      const tailSnap = await service.readColdSnapshot(SESSION_ID, 'main', undefined, undefined, undefined, true);
      expect(tailSnap).toBeDefined();
      expect(
        tailSnap!.items.some((item) => item.kind === 'turn' && item.prompt === 'RESUMED_AFTER_TORN_TAIL_111'),
      ).toBe(true);

      expect((await service.readColdTodos(SESSION_ID, 'main'))?.todos).toEqual([]);

      const unsealed = await unsealRetainedSession(sessionDir);
      expect(unsealed.unsealedJournals).toBe(1);
    } finally {
      await appendLog.dispose();
      await storage.close();
      service.dispose();
      closeSparseFileWorker();
    }
  }, 30_000);

  it('slims oversized profile.bind/model_switch records, incrementally extends tail windows on appends, and invalidates on visibility resets', async () => {
    home = await mkdtemp(join(tmpdir(), 'cold-window-tail-extend-'));
    const sessionDir = join(home, 'sessions', WORKSPACE_ID, SESSION_ID);
    const agentDir = join(sessionDir, 'agents', 'main');
    const wirePath = join(agentDir, 'wire.jsonl');
    const bigPad = 'P'.repeat(64 * 1024);
    const lines: string[] = [];
    lines.push(line({
      type: 'profile.bind',
      modelAlias: 'model-alpha',
      thinkingEffort: 'medium',
      boundProfile: { blob: bigPad },
      time: 1000,
    }));
    for (let i = 1; i <= 24; i += 1) {
      lines.push(line({
        type: 'turn.prompt',
        turnId: i,
        promptId: `p-${i}`,
        input: [{ type: 'text', text: `TURN_${i}_${'M'.repeat(48 * 1024)}` }],
        origin: { kind: 'user' },
        time: 2000 + i * 100,
      }));
      lines.push(line({ type: 'turn.ended', turnId: i, reason: 'completed', time: 2050 + i * 100 }));
    }
    lines.push(line({
      type: 'profile.bind',
      modelAlias: 'model-beta',
      thinkingEffort: 'high',
      boundProfile: { blob: bigPad },
      time: 9000,
    }));
    lines.push(line({
      type: 'agent.model_switch',
      operationId: 'op-switch-1',
      fromModel: 'model-beta',
      toModel: 'model-gamma',
      thinking: 'xhigh',
      mode: 'direct',
      config: { huge: bigPad },
      context: { huge: bigPad },
      time: 9100,
    }));
    await mkdir(agentDir, { recursive: true });
    await writeFile(wirePath, Buffer.from(lines.join('')));
    const compacted = await compactRetainedSession(sessionDir, {
      segmentBytes: 256 * 1024,
      hotTailBytes: 128 * 1024,
    });
    expect(compacted.compactedJournals).toBe(1);

    const core = {
      accessor: {
        get: (token: unknown) => token === ISessionIndex
          ? { get: async (id: string) => id === SESSION_ID ? { workspaceId: WORKSPACE_ID } : undefined }
          : token === ISessionManager
            ? { get: () => undefined, list: () => [] }
            : undefined,
      },
    } as unknown as Scope;
    const service = new TranscriptService({ homeDir: home, core });
    const internal = service as unknown as {
      readScreenSnapshot(
        sessionId: string,
        agentId: string,
        preserve?: () => readonly string[],
        signal?: AbortSignal,
        capture?: (s: unknown) => void,
        tailFirst?: boolean,
      ): Promise<import('@kiki/transcript').AgentTranscriptSnapshot | undefined>;
      coldWireWindows: Map<string, { start: number; end: number; records: Array<{ record: Record<string, unknown> }> }>;
    };
    try {
      const initial = await internal.readScreenSnapshot(SESSION_ID, 'main', () => [], undefined, undefined, true);
      expect(initial).toBeDefined();
      expect(initial!.meta.agent?.model).toBe('model-gamma');
      expect(initial!.meta.agent?.thinkingEffort).toBe('xhigh');
      expect(initial!.items.some((item) => item.kind === 'marker' && item.marker === 'model.switch')).toBe(true);
      const win0 = internal.coldWireWindows.get(wirePath);
      expect(win0).toBeDefined();
      const bindRec = win0!.records.find((entry) => entry.record['type'] === 'profile.bind');
      expect(bindRec?.record['boundProfile']).toBeUndefined();
      const switchRec = win0!.records.find((entry) => entry.record['type'] === 'agent.model_switch');
      expect(switchRec?.record['config']).toBeUndefined();
      const initialStart = win0!.start;

      await appendFile(wirePath, line({ type: 'llm.request', time: 9200, body: 'ignored' }));
      const afterOpaque = await internal.readScreenSnapshot(SESSION_ID, 'main', () => [], undefined, undefined, true);
      expect(afterOpaque?.meta.agent?.model).toBe('model-gamma');
      expect(internal.coldWireWindows.get(wirePath)?.start).toBe(initialStart);

      await appendFile(wirePath, line({ type: 'token_counting.measured', tokens: 42424, time: 9300 }));
      const afterMeta = await internal.readScreenSnapshot(SESSION_ID, 'main', () => [], undefined, undefined, true);
      expect(afterMeta?.meta.agent?.contextTokens).toBe(42424);
      expect(internal.coldWireWindows.get(wirePath)?.start).toBe(initialStart);

      await appendFile(wirePath, line({
        type: 'turn.prompt',
        turnId: 25,
        promptId: 'p-25',
        input: [{ type: 'text', text: 'LIVE_OPEN_TURN_25' }],
        origin: { kind: 'user' },
        time: 9400,
      }));
      const afterOpenCold = await internal.readScreenSnapshot(SESSION_ID, 'main', () => [], undefined, undefined, true);
      const turn25Closed = afterOpenCold?.items.find((item) => item.kind === 'turn' && item.turnId === 't25');
      expect(turn25Closed?.kind === 'turn' && turn25Closed.state).toBe('cancelled');
      const afterOpenLive = await internal.readScreenSnapshot(SESSION_ID, 'main', () => ['t25'], undefined, undefined, true);
      const turn25Running = afterOpenLive?.items.find((item) => item.kind === 'turn' && item.turnId === 't25');
      expect(turn25Running?.kind === 'turn' && turn25Running.state).toBe('running');

      await appendFile(wirePath, line({ type: 'context.clear', time: 9500 }));
      const afterClear = await internal.readScreenSnapshot(SESSION_ID, 'main', () => [], undefined, undefined, true);
      expect(afterClear?.items.filter((item) => item.kind === 'turn')).toHaveLength(0);
    } finally {
      service.dispose();
      closeSparseFileWorker();
    }
  }, 30_000);
});
