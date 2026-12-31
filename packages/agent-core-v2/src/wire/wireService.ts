import { createHash, randomUUID, type Hash } from 'node:crypto';

import { ref, type LiveRef } from '#/_base/di/instantiation';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { abortable } from '#/_base/utils/abort';
import { Service } from '#/_base/di/service';
import { ILogService } from '#/_base/log/log';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { IAgentBlobService } from '#/agent/blob/agentBlobService';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { ICpuWorkerService } from '#/app/cpuWorker/cpuWorkerService';
import { CpuWorkerError } from '#/app/cpuWorker/host';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import type { ContentPart } from '#/kosong/contract/message';
import {
  AppendLogCorruptedError,
  type AppendLogTruncation,
  type AppendLogSourceRevision,
  IAppendLogStore,
} from '#/persistence/interface/appendLogStore';
import {
  COLD_SEGMENT_HEAD_BYTES,
  coldManifestKey,
  logicalByteSize,
  readLogicalBytes,
  verifyColdSegments,
  type ColdLogicalReadOptions,
} from '#/persistence/coldSegmentLog';
import { readJsonLinesAsync } from '#/persistence/jsonLines';
import { IFileSystemStorageService, StorageError, StorageErrors, type StorageReadRange } from '#/persistence/interface/storage';
import {
  REPLAY_CHECKPOINT_SUBSCOPE,
  readReplayCheckpointPriorWireSize,
} from '#/session/replayCheckpointArchive';

import {
  IWireService,
  JOURNAL_BOUNDARY_HASH_BYTES,
  JOURNAL_HEAD_HASH_BYTES,
  JournalTailUnreadableError,
  type WireJournalIdentity,
  type WireJournalProgress,
  type WireJournalReadOptions,
  type WireTranscriptReplayVerifier,
} from './wire';
import { WireError, WireErrors } from './errors';
import { hasValidRecordsAfterLine, repairWireJournal } from './repair';
import { validateWireRecordBoundary } from './recordValidation';
import {
  readWorkerJournalBatches,
  WORKER_JOURNAL_REPLAY_MIN_BYTES,
} from './workerJournalReader';
import {
  WIRE_PROTOCOL_VERSION,
  isNewerWireVersion,
  migrateWireRecord,
  resolveWireMigrations,
  type WireMigration,
} from './migration/migration';
import {
  AGENT_WIRE_RECORD_KEY,
  createWireMetadataRecord,
  isWireRecord,
  isWireMetadataRecord,
  type PartsTransformer,
  type RecordDehydrator,
  type WireRecord,
} from './record';
import {
  WIRE_TRANSCRIPT_RECEIPT_KEY,
  extendWireDigest,
  type WireDigestState,
  parseWireTranscriptReceipt,
  type WireTranscriptReceipt,
} from './transcriptReceipt';

const JOURNAL_HEAD_HASH_HEX_LENGTH = 32;
const FIRST_RECORD_HEAD_BYTES = Math.min(COLD_SEGMENT_HEAD_BYTES, 4 * 1024);
const WIRE_DIGEST_BOUNDARY_BYTES = 4096;

/** Recommended UTF-8 byte ceiling (including trailing LF) for a single encoded canonical wire record, matching the search-index skip limit. */
export const CANONICAL_WIRE_RECORD_WARN_BYTES = 8 * 1024 * 1024;

interface WireRewritePlan {
  readonly hasRecords: boolean;
  readonly prependMetadata: boolean;
  readonly migrations: readonly WireMigration[];
  readonly newerWireVersion: boolean;
  readonly validRecordCount: number;
}

export class WireService extends Service implements IWireService {
  declare readonly _serviceBrand: undefined;

  private readonly wireScope: string;
  private readonly agentId: string;
  private persistQueue: Promise<void> | undefined;
  private pendingRepair:
    | { readonly plan: WireRewritePlan; readonly truncation: AppendLogTruncation }
    | undefined;
  private persistFailure: { readonly error: unknown } | undefined;
  private readOnlyNewerVersion: string | undefined;
  private freshJournal = false;
  private freshInitialization: {
    readonly ownsLock: () => boolean;
    readonly metadata: Buffer;
  } | undefined;
  private epochReanchorable = false;
  private epochAppendFailed = false;
  private openingEpoch = false;
  private openingAppends: {
    records: number;
    readonly hash: Hash;
    bytes: number;
  } | undefined;
  private transcriptEpoch: WireTranscriptReceipt | undefined;
  private epochBase: {
    readonly generation: number;
    readonly identity: AppendLogSourceRevision | undefined;
    readonly state: WireDigestState;
    readonly boundary: Buffer;
  } | undefined;
  private replayBase?: { readonly size: number; readonly sha256: string };
  private epochAcceptedRecords = 0;
  private epochExpectedHash: Hash | undefined;
  private epochExpectedSize = 0;
  private verifiedAcceptedRecords = -1;
  private verifiedJournal: {
    readonly generation: number;
    readonly source: AppendLogSourceRevision;
    readonly state: WireDigestState;
    readonly boundary: Buffer;
  } | undefined;
  private sealedPrefix: { readonly size: number; readonly sha256: string } | undefined;
  private prefixHash: Hash | undefined;
  private prefixHashLength = 0;
  private journalGeneration = 0;
  private sealedFirstRecord: { readonly generation: number; readonly validMetadata: boolean } | undefined;
  private journalHashOperation: Promise<void> = Promise.resolve();
  private appendedBytes = 0;
  private readonly appendListeners = new Set<(appendedBytes: number) => void>();
  private transcriptVerification: {
    readonly epoch: WireTranscriptReceipt;
    readonly accepted: number;
    readonly promise: Promise<boolean>;
  } | undefined;

  constructor(
    @IAgentScopeContext scopeContext: IAgentScopeContext,
    @IAppendLogStore private readonly log: IAppendLogStore,
    @IAgentBlobService private readonly blobService: IAgentBlobService,
    @IFileSystemStorageService private readonly storage: IFileSystemStorageService,
    @ILogService private readonly logger: ILogService,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @ref(ICpuWorkerService) private readonly cpuWorkers?: LiveRef<ICpuWorkerService>,
  ) {
    super();
    this.wireScope = scopeContext.scope();
    this.agentId = scopeContext.agentId;
    this._register(this.log.acquire(this.wireScope, AGENT_WIRE_RECORD_KEY));
  }

  private async readFirstRecord(onTruncate?: (info: AppendLogTruncation) => void): Promise<unknown> {
    let headTruncation: AppendLogTruncation | undefined;
    for await (const record of this.log.read(this.wireScope, AGENT_WIRE_RECORD_KEY, {
      endOffset: FIRST_RECORD_HEAD_BYTES,
      onTruncate: (info) => {
        headTruncation = info;
      },
    })) {
      return record;
    }
    if (headTruncation === undefined) return undefined;
    if (headTruncation.reason === 'corrupted') {
      if (onTruncate === undefined) throw headTruncation.cause;
      onTruncate(headTruncation);
      return undefined;
    }
    for await (const record of this.log.read(this.wireScope, AGENT_WIRE_RECORD_KEY, {
      onTruncate,
    })) {
      return record;
    }
    return undefined;
  }

  async seal(ownsFreshSessionLock?: () => boolean): Promise<void> {
    this.freshInitialization = undefined;
    await verifyColdSegments(this.storage, this.wireScope, AGENT_WIRE_RECORD_KEY);
    let truncation: AppendLogTruncation | undefined;
    const generation = this.journalGeneration;
    const record = await this.readFirstRecord((info) => {
      truncation = info;
    });
    if (record !== undefined) {
      const validMetadata = isWireRecord(record) && isWireMetadataRecord(record);
      if (validMetadata && isNewerWireVersion(record.protocol_version)) {
        this.readOnlyNewerVersion = record.protocol_version;
      }
      this.sealedFirstRecord = {
        generation,
        validMetadata,
      };
      return;
    }
    if (truncation !== undefined) {
      const interior = truncation.interior === true
        || (truncation.reason === 'corrupted'
          && await hasValidRecordsAfterLine(this.storage, this.wireScope, AGENT_WIRE_RECORD_KEY, truncation.lineNumber));
      if (interior) {
        throw new StorageError(
          StorageErrors.codes.STORAGE_CORRUPTED,
          `Wire journal ${this.wireScope}/${AGENT_WIRE_RECORD_KEY} has interior corruption at line ${truncation.lineNumber}`,
          {
            cause: truncation.cause,
            details: {
              scope: this.wireScope,
              key: AGENT_WIRE_RECORD_KEY,
              lineNumber: truncation.lineNumber,
              interior: true,
            },
          },
        );
      }
      await this.assertNoJournalRegression();
      return;
    }
    await this.assertNoJournalRegression();
    const metadata = createWireMetadataRecord();
    this.appendRecordLow(metadata);
    this.freshJournal = true;
    this.recordFreshInitialization(truncation !== undefined, ownsFreshSessionLock, generation, metadata);
  }

  private recordFreshInitialization(
    truncated: boolean,
    ownsFreshSessionLock: (() => boolean) | undefined,
    generation: number,
    metadata: WireRecord,
  ): void {
    if (!truncated && ownsFreshSessionLock?.() === true && this.journalGeneration === generation) {
      this.freshInitialization = {
        ownsLock: ownsFreshSessionLock,
        metadata: Buffer.from(`${JSON.stringify(metadata)}\n`),
      };
    }
  }

  private async assertNoJournalRegression(): Promise<void> {
    const checkpointEvidence = await this.readCheckpointPriorSize();
    if (checkpointEvidence !== undefined) {
      throw new StorageError(
        StorageErrors.codes.STORAGE_CORRUPTED,
        'Wire journal is missing or empty while replay checkpoint proves prior history existed',
        {
          details: {
            scope: this.wireScope,
            key: AGENT_WIRE_RECORD_KEY,
            reason: 'journal_regressed',
            evidence: 'replay_checkpoint',
            expectedSize: checkpointEvidence,
          },
        },
      );
    }
    const receiptEvidence = await this.readSealedReceiptPriorSize();
    if (receiptEvidence !== undefined) {
      throw new StorageError(
        StorageErrors.codes.STORAGE_CORRUPTED,
        'Wire journal is missing or empty while sealed transcript receipt proves prior history existed',
        {
          details: {
            scope: this.wireScope,
            key: AGENT_WIRE_RECORD_KEY,
            reason: 'journal_regressed',
            evidence: 'transcript_receipt',
            expectedSize: receiptEvidence,
          },
        },
      );
    }
    const stateEvidence = await this.hasSessionStatePriorActivity();
    if (stateEvidence) {
      throw new StorageError(
        StorageErrors.codes.STORAGE_CORRUPTED,
        'Wire journal is missing or empty while session state proves prior turns existed',
        {
          details: {
            scope: this.wireScope,
            key: AGENT_WIRE_RECORD_KEY,
            reason: 'journal_regressed',
            evidence: 'session_state',
          },
        },
      );
    }
  }

  private readCheckpointPriorSize(): Promise<number | undefined> {
    return readReplayCheckpointPriorWireSize(this.storage, `${this.wireScope}/${REPLAY_CHECKPOINT_SUBSCOPE}`);
  }

  private async readSealedReceiptPriorSize(): Promise<number | undefined> {
    try {
      const bytes = await this.storage.read(this.wireScope, WIRE_TRANSCRIPT_RECEIPT_KEY);
      if (bytes === undefined || bytes.byteLength === 0) return undefined;
      const receipt = parseWireTranscriptReceipt(JSON.parse(Buffer.from(bytes).toString('utf8')));
      if (receipt?.state === 'sealed' && (receipt.wire?.size ?? 0) > 0) return receipt.wire!.size;
      return undefined;
    } catch {
      return undefined;
    }
  }

  private async hasSessionStatePriorActivity(): Promise<boolean> {
    const marker = '/agents/';
    const idx = this.wireScope.lastIndexOf(marker);
    if (idx <= 0) return false;
    const sessionScope = this.wireScope.slice(0, idx);
    const agentId = this.wireScope.slice(idx + marker.length);
    if (agentId.length === 0 || agentId.includes('/')) return false;
    try {
      const bytes = await this.storage.read(sessionScope, 'state.json');
      if (bytes === undefined || bytes.byteLength === 0) return false;
      const parsed: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      const meta = parsed as Record<string, unknown>;
      const agents = meta['agents'];
      const agent =
        agents !== null && typeof agents === 'object' && !Array.isArray(agents)
          ? (agents as Record<string, unknown>)[agentId]
          : undefined;
      if (agent !== null && typeof agent === 'object' && !Array.isArray(agent)) {
        const entry = agent as Record<string, unknown>;
        if (
          (typeof entry['toolCallCount'] === 'number' && entry['toolCallCount'] > 0) ||
          (typeof entry['contextTokens'] === 'number' && entry['contextTokens'] > 0) ||
          (entry['usage'] !== undefined && entry['usage'] !== null) ||
          entry['status'] === 'completed' ||
          entry['status'] === 'failed' ||
          (typeof entry['resultSummary'] === 'string' && entry['resultSummary'].length > 0)
        ) {
          return true;
        }
      }
      if (agentId === 'main') {
        if (
          (typeof meta['lastPrompt'] === 'string' && meta['lastPrompt'].length > 0) ||
          (typeof meta['lastTurnReason'] === 'string' && meta['lastTurnReason'].length > 0) ||
          (meta['usage'] !== undefined && meta['usage'] !== null)
        ) {
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  async beginTranscriptEpoch(): Promise<void> {
    if (this.transcriptEpoch !== undefined || this.openingEpoch) throw new Error('Transcript epoch has already begun');
    this.openingEpoch = true;
    try {
      await this.flush();
      const previousBytes = await this.storage.read(this.wireScope, WIRE_TRANSCRIPT_RECEIPT_KEY);
      const base = await this.readJournalBase();
      if (base === undefined) throw new Error('Transcript wire changed while opening its epoch');
      this.openingAppends = { records: 0, hash: createHash('sha256'), bytes: 0 };
      const endsWithNewline = base.boundary.at(-1) === 0x0a;
      let trusted = this.freshJournal && previousBytes === undefined;
      if (previousBytes !== undefined) {
        this.freshInitialization = undefined;
        let previous: WireTranscriptReceipt | undefined;
        try {
          previous = parseWireTranscriptReceipt(JSON.parse(Buffer.from(previousBytes).toString('utf8')));
        } catch {
          previous = undefined;
        }
        const sealed = previous?.state === 'sealed' && (previous.trusted || previous.reanchor === true) ? previous.wire : undefined;
        if (previous?.trusted === true && sealed?.sha256 !== undefined) this.sealedPrefix = { size: sealed.size, sha256: sealed.sha256 };
        trusted = sealed !== undefined && base.size === sealed.size;
      }
      trusted = trusted && base.size > 0 && endsWithNewline;
      if (trusted) {
        if (this.sealedFirstRecord !== undefined && this.sealedFirstRecord.generation === this.journalGeneration) {
          trusted = this.sealedFirstRecord.validMetadata;
        } else {
          const first = await this.readFirstRecord();
          trusted = first !== undefined && isWireRecord(first) && isWireMetadataRecord(first);
        }
      }
      const epoch: WireTranscriptReceipt = { format: 2, epoch: randomUUID(), state: 'open', trusted };
      await this.storage.write(
        this.wireScope,
        WIRE_TRANSCRIPT_RECEIPT_KEY,
        Buffer.from(JSON.stringify(epoch)),
        { atomic: true },
      );
      const concurrent = this.openingAppends;
      this.openingAppends = undefined;
      this.transcriptEpoch = epoch;
      this.epochReanchorable = trusted;
      this.epochAppendFailed = false;
      this.epochBase = {
        generation: this.journalGeneration,
        identity: base.identity,
        state: { hash: createHash('sha256'), size: base.size, lines: 0, endsWithNewline },
        boundary: base.boundary,
      };
      this.verifiedJournal = undefined;
      this.epochAcceptedRecords = concurrent.records;
      this.epochExpectedHash = concurrent.hash;
      this.epochExpectedSize = base.size + concurrent.bytes;
      this.verifiedAcceptedRecords = -1;
    } finally {
      this.openingEpoch = false;
      this.openingAppends = undefined;
    }
  }

  verifyFreshJournal(): Promise<(() => boolean) | undefined> | undefined {
    const initialization = this.freshInitialization;
    this.freshInitialization = undefined;
    const base = this.epochBase;
    const proof = base?.identity;
    const stillEmpty = () => initialization?.ownsLock() === true && this.transcriptEpoch?.state === 'open' &&
      this.transcriptEpoch.trusted && this.journalGeneration === base?.generation && this.epochAcceptedRecords === 0 &&
      this.persistQueue === undefined && this.persistFailure === undefined && this.pendingRepair === undefined;
    if (initialization === undefined || base === undefined || proof?.identity === undefined ||
      base.state.size !== initialization.metadata.byteLength ||
      !base.boundary.equals(initialization.metadata) || proof.size !== initialization.metadata.byteLength || !stillEmpty()) {
      return undefined;
    }
    return this.log.sourceRevision?.(this.wireScope, AGENT_WIRE_RECORD_KEY).then((source) => {
      if (source === undefined || source.identity !== proof.identity || source.revision !== proof.revision ||
        source.unexplained !== proof.unexplained || source.size !== proof.size) return undefined;
      return stillEmpty;
    }, () => undefined);
  }

  async sealTranscriptEpoch(): Promise<void> {
    if (this.transcriptEpoch?.state !== 'open') throw new Error('Transcript epoch is not open');
    await this.flush();
    let expectedRecords = this.epochAcceptedRecords;
    let digest = this.transcriptEpoch.trusted ? await this.readEpochDigest() : undefined;
    if (this.transcriptEpoch?.state !== 'open') throw new Error('Transcript epoch is not open');
    for (
      let attempt = 0;
      attempt < 3 &&
      this.transcriptEpoch.trusted &&
      (digest === undefined || !this.transcriptDigestMatches(digest.state, expectedRecords));
      attempt += 1
    ) {
      await this.flush();
      if (this.transcriptEpoch?.state !== 'open') throw new Error('Transcript epoch is not open');
      expectedRecords = this.epochAcceptedRecords;
      digest = await this.readEpochDigest();
      if (this.transcriptEpoch?.state !== 'open') throw new Error('Transcript epoch is not open');
    }
    const reanchor = digest === undefined && await this.appendedRegionMatches();
    for (let attempt = 0; attempt < 3 && digest === undefined; attempt += 1) {
      if (attempt > 0) await this.flush();
      if (this.transcriptEpoch?.state !== 'open') throw new Error('Transcript epoch is not open');
      digest = await this.readUnverifiedTail();
    }
    if (digest === undefined) {
      this.verifiedAcceptedRecords = -1;
      if (this.transcriptEpoch?.state === 'open') {
        this.transcriptEpoch = { ...this.transcriptEpoch, state: 'sealed', trusted: false };
      }
      this.logger.warn('Transcript wire changed while sealing its epoch; skipping sealed receipt', {
        scope: this.wireScope,
      });
      return;
    }
    const open = this.transcriptEpoch;
    if (open?.state !== 'open') throw new Error('Transcript epoch is not open');
    const certified = open.trusted && !reanchor && this.transcriptDigestMatches(digest.state, this.epochAcceptedRecords);
    if (open.trusted && !certified) {
      this.verifiedAcceptedRecords = -1;
      this.transcriptEpoch = { ...open, trusted: false };
      if (!reanchor) onUnexpectedError(new Error('Transcript wire contents do not match accepted events'));
    }
    const sealing = this.transcriptEpoch;
    if (sealing?.state !== 'open') throw new Error('Transcript epoch is not open');
    const sealed: WireTranscriptReceipt = {
      ...sealing,
      format: 2,
      state: 'sealed',
      trusted: sealing.trusted,
      wire: { size: digest.state.size },
      reanchor: reanchor && digest.state.size === this.epochExpectedSize && digest.state.endsWithNewline ? true : undefined,
    };
    await this.storage.write(
      this.wireScope,
      WIRE_TRANSCRIPT_RECEIPT_KEY,
      Buffer.from(JSON.stringify(sealed)),
      { atomic: true },
    );
    this.transcriptEpoch = sealed;
  }

  async verifyTranscriptLiveEpoch(): Promise<boolean> {
    const epoch = this.transcriptEpoch;
    if (epoch?.state !== 'open' || !epoch.trusted || this.persistFailure !== undefined) return false;
    const accepted = this.epochAcceptedRecords;
    const pending = this.transcriptVerification;
    if (pending?.epoch === epoch && pending.accepted === accepted) return pending.promise;
    this.verifiedAcceptedRecords = -1;
    const verification = { epoch, accepted, promise: this.verifyTranscriptFence(epoch, accepted) };
    this.transcriptVerification = verification;
    try {
      return await verification.promise;
    } finally {
      if (this.transcriptVerification === verification) this.transcriptVerification = undefined;
    }
  }

  private async verifyTranscriptFence(epoch: WireTranscriptReceipt, accepted: number): Promise<boolean> {
    await this.flush();
    const stored = await this.storage.read(this.wireScope, WIRE_TRANSCRIPT_RECEIPT_KEY);
    if (stored === undefined || Buffer.from(stored).toString('utf8') !== JSON.stringify(epoch)) return false;
    const digest = await this.readEpochDigest();
    const verified = this.transcriptEpoch === epoch && this.persistFailure === undefined &&
      this.epochAcceptedRecords === accepted && digest !== undefined && this.transcriptDigestMatches(digest.state, accepted);
    if (this.transcriptEpoch === epoch && this.epochAcceptedRecords === accepted) {
      this.verifiedAcceptedRecords = verified ? accepted : -1;
    }
    return verified;
  }

  private transcriptDigestMatches(digest: WireDigestState, acceptedRecords: number): boolean {
    return digest.size > 0 && digest.endsWithNewline && digest.lines === acceptedRecords &&
      this.epochExpectedHash !== undefined && digest.size === this.epochExpectedSize &&
      digest.hash.copy().digest('hex') === this.epochExpectedHash.copy().digest('hex');
  }

  isTranscriptLiveEpochVerified(): boolean {
    return this.transcriptEpoch?.state === 'open' && this.transcriptEpoch.trusted &&
      this.persistFailure === undefined && this.epochAcceptedRecords === this.verifiedAcceptedRecords;
  }

  captureTranscriptReplayBase() {
    const base = this.epochBase;
    if (this.replayBase !== undefined || base === undefined || base.generation !== this.journalGeneration ||
        base.state.size === base.boundary.length || this.transcriptEpoch?.state !== 'open') return undefined;
    const size = base.state.size;
    const boundaryStart = size - base.boundary.length;
    const hash = createHash('sha256');
    let consumed = 0;
    let sameBoundary = true;
    return {
      accept: (raw: Uint8Array) => {
        const start = consumed;
        consumed += raw.length;
        if (start >= size) return;
        const bytes = raw.subarray(0, size - start);
        hash.update(bytes);
        if (consumed > boundaryStart) {
          const overlap = Math.max(start, boundaryStart);
          sameBoundary &&= base.boundary.subarray(overlap - boundaryStart, consumed - boundaryStart).equals(bytes.subarray(overlap - start));
        }
      },
      finish: async (endOffset: number) => {
        if (!sameBoundary || consumed < size || consumed !== endOffset) return;
        if (base.identity !== undefined) {
          const source = await this.log.sourceRevision?.(this.wireScope, AGENT_WIRE_RECORD_KEY);
          if (source?.identity !== base.identity.identity || source?.unexplained !== base.identity.unexplained) return;
        }
        if (base.generation === this.journalGeneration) this.replayBase ??= { size, sha256: hash.digest('hex') };
      },
    };
  }

  async prepareTranscriptRewrite(): Promise<void> {
    if (this.replayBase !== undefined) return;
    const base = this.epochBase;
    if (base === undefined || this.transcriptEpoch?.state !== 'open') return;
    const generation = this.journalGeneration;
    const migrated = base.generation !== generation;
    let size = base.state.size;
    if (migrated) {
      await this.flush();
      const accepted = this.epochAcceptedRecords;
      const current = await this.journalSize();
      if (current === undefined || accepted !== this.epochAcceptedRecords) return;
      size = current;
      this.epochExpectedSize = size;
      this.epochExpectedHash = createHash('sha256');
    } else if (size > base.boundary.length) {
      const capture = this.captureTranscriptReplayBase()!;
      for await (const chunk of this.journalBytes({ start: 0, end: size - 1 })) capture.accept(chunk);
      await capture.finish(size);
      return;
    }
    const sha256 = migrated ? await this.journalSha256(size) : createHash('sha256').update(base.boundary).digest('hex');
    if (sha256 !== undefined && generation === this.journalGeneration) this.replayBase = { size, sha256 };
  }

  createTranscriptReplayVerifier(): WireTranscriptReplayVerifier | undefined {
    const base = this.replayBase;
    if (base === undefined) return undefined;
    const prefix = createHash('sha256');
    const appended = createHash('sha256');
    let size = 0;
    return {
      accept: (raw) => {
        const split = Math.max(0, base.size - size);
        if (split > 0) prefix.update(raw.subarray(0, split));
        if (split < raw.length) appended.update(raw.subarray(split));
        size += raw.length;
      },
      matches: (endOffset) => this.replayBase === base && this.transcriptEpoch?.state === 'open' &&
        this.persistFailure === undefined && size === endOffset && size === this.epochExpectedSize && size > base.size &&
        prefix.digest('hex') === base.sha256 && appended.digest('hex') === this.epochExpectedHash?.copy().digest('hex'),
    };
  }

  appendRecord(record: WireRecord, dehydrate?: RecordDehydrator): void {
    this.freshInitialization = undefined;
    if (this.transcriptEpoch?.state === 'sealed') throw new Error('Transcript epoch has been sealed');
    if (this.readOnlyNewerVersion !== undefined) {
      throw new WireError(
        WireErrors.codes.RECORDS_WRITE_FAILED,
        `Refusing to append to wire journal with newer protocol_version ${this.readOnlyNewerVersion} (current: ${WIRE_PROTOCOL_VERSION}); upgrade Kiki before writing`,
        {
          details: {
            scope: this.wireScope,
            key: AGENT_WIRE_RECORD_KEY,
            wireVersion: this.readOnlyNewerVersion,
            currentVersion: WIRE_PROTOCOL_VERSION,
          },
        },
      );
    }
    if (
      this.pendingRepair === undefined &&
      dehydrate === undefined &&
      this.persistQueue === undefined
    ) {
      try {
        this.appendRecordLow(record);
      } catch (error) {
        this.reportPersistFailure(error);
      }
      return;
    }
    const transform: PartsTransformer = (parts) =>
      this.blobService.offloadParts(
        parts as readonly ContentPart[],
      ) as Promise<readonly unknown[]>;
    const queued = (this.persistQueue ?? Promise.resolve())
      .then(async () => {
        if (this.pendingRepair !== undefined) {
          await this.repairPendingJournal();
        }
        const output = dehydrate === undefined ? record : await dehydrate(record, transform);
        this.appendRecordLow(output);
      })
      .catch((error: unknown) => this.reportPersistFailure(error));
    this.persistQueue = queued;
    void queued.then(() => {
      if (this.persistQueue === queued) this.persistQueue = undefined;
    });
  }

  async *readJournal(options?: WireJournalReadOptions): AsyncIterable<WireRecord> {
    const signal = options?.signal;
    const onProgress = options?.onProgress;
    signal?.throwIfAborted();
    if (options?.startByte !== undefined && options.startByte > 0) {
      for await (const record of this.readJournalTail(options.startByte, signal, onProgress)) {
        signal?.throwIfAborted();
        yield record;
      }
      return;
    }
    let truncation: AppendLogTruncation | undefined;
    let migrations: readonly WireMigration[] = [];
    let needsRewrite = false;
    let prependMetadata = false;
    let newerWireVersion = false;
    let recordIndex = 0;
    let validRecordCount = 0;
    let hasRecords = false;

    const acceptSourceRecord = (sourceRecord: unknown): WireRecord | undefined => {
      if (!isWireRecord(sourceRecord)) {
        throw new StorageError(
          StorageErrors.codes.STORAGE_CORRUPTED,
          `Malformed wire record at index ${recordIndex}: expected JSON object with string type`,
          {
            details: {
              scope: this.wireScope,
              key: AGENT_WIRE_RECORD_KEY,
              recordIndex,
            },
          },
        );
      }
      if (!hasRecords) {
        hasRecords = true;
        if (sourceRecord.type !== 'metadata') {
          needsRewrite = true;
          prependMetadata = true;
          validRecordCount += 1;
          migrations = resolveWireMigrations('1.4');
        } else if (!isWireMetadataRecord(sourceRecord)) {
          throw new StorageError(
            StorageErrors.codes.STORAGE_CORRUPTED,
            'Agent wire metadata is malformed',
            { details: { scope: this.wireScope, key: AGENT_WIRE_RECORD_KEY } },
          );
        } else if (isNewerWireVersion(sourceRecord.protocol_version)) {
          newerWireVersion = true;
          this.readOnlyNewerVersion = sourceRecord.protocol_version;
        } else {
          migrations = resolveWireMigrations(sourceRecord.protocol_version);
          if (sourceRecord.protocol_version !== WIRE_PROTOCOL_VERSION) {
            needsRewrite = true;
          }
        }
      }
      const migratedRecord = migrateWireRecord(sourceRecord, migrations);
      const record =
        !newerWireVersion && migratedRecord.type === 'metadata'
          ? { ...migratedRecord, protocol_version: WIRE_PROTOCOL_VERSION }
          : migratedRecord;
      const boundaryVerdict = record.type === 'metadata'
        ? 'ok'
        : validateWireRecordBoundary(record, this.wireScope, AGENT_WIRE_RECORD_KEY, recordIndex);
      if (boundaryVerdict === 'skip') {
        this.reportSkippedRecord(record.type, recordIndex, true);
        recordIndex++;
        return undefined;
      }
      validRecordCount += 1;
      if (record.type !== 'metadata') {
        recordIndex++;
      }
      return record;
    };

    const workers = this.cpuWorkers?.current;
    let usedWorker = false;
    if (workers !== undefined) {
      const flushChain = (this.persistQueue ?? Promise.resolve()).then(() =>
        this.log.flush(this.wireScope, AGENT_WIRE_RECORD_KEY),
      );
      await (signal === undefined ? flushChain : abortable(flushChain, signal));
      signal?.throwIfAborted();
      const size = (await this.journalSize()) ?? 0;
      if (size >= WORKER_JOURNAL_REPLAY_MIN_BYTES) {
        usedWorker = true;
        try {
          for await (const batch of readWorkerJournalBatches(
            (op, opts) => workers.request(op, opts),
            this.storage,
            this.wireScope,
            AGENT_WIRE_RECORD_KEY,
            0,
            size,
            {
              requireTrailingNewline: false,
              canCompactPayloads: () => hasRecords && !newerWireVersion,
              onFailure: (failure) => {
                truncation = failure.unterminatedEof
                  ? { lineNumber: failure.lineNumber, reason: 'truncated' }
                  : {
                      lineNumber: failure.lineNumber,
                      reason: 'corrupted',
                      cause: new AppendLogCorruptedError(
                        this.wireScope,
                        AGENT_WIRE_RECORD_KEY,
                        failure.lineNumber,
                        new SyntaxError(failure.message),
                      ),
                    };
              },
            },
            signal,
          )) {
            for (const entry of batch.entries) {
              signal?.throwIfAborted();
              const record = acceptSourceRecord(entry.record);
              const progress: WireJournalProgress = {
                byteOffset: entry.endByteOffset,
                canCheckpoint:
                  entry.newlineTerminated &&
                  hasRecords &&
                  !needsRewrite &&
                  truncation === undefined,
              };
              onProgress?.(progress);
              if (record !== undefined) {
                yield record;
              }
            }
          }
        } catch (error) {
          if (
            !hasRecords &&
            error instanceof CpuWorkerError &&
            (error.code === 'CPU_POOL_CLOSED' || error.code === 'CPU_QUEUE_FULL')
          ) {
            usedWorker = false;
          } else {
            throw error;
          }
        }
      }
    }

    if (!usedWorker) {
      let currentOffset = 0;
      const source = this.log.read<WireRecord>(this.wireScope, AGENT_WIRE_RECORD_KEY, {
        signal,
        onPosition: (pos) => {
          currentOffset = pos;
        },
        onTruncate: (info) => {
          truncation = info;
        },
      });
      for await (const candidate of source) {
        const record = acceptSourceRecord(candidate);
        onProgress?.({
          byteOffset: currentOffset,
          canCheckpoint:
            hasRecords &&
            !needsRewrite &&
            truncation === undefined,
        });
        if (record !== undefined) {
          yield record;
        }
      }
    }

    signal?.throwIfAborted();
    if (truncation !== undefined) {
      const interior = truncation.interior === true
        || (truncation.reason === 'corrupted'
          && await hasValidRecordsAfterLine(
            this.storage,
            this.wireScope,
            AGENT_WIRE_RECORD_KEY,
            truncation.lineNumber,
            signal,
          ));
      if (interior) {
        throw new StorageError(
          StorageErrors.codes.STORAGE_CORRUPTED,
          `Wire journal ${this.wireScope}/${AGENT_WIRE_RECORD_KEY} has interior corruption at line ${truncation.lineNumber}; refusing to truncate following valid records`,
          {
            cause: truncation.cause,
            details: {
              scope: this.wireScope,
              key: AGENT_WIRE_RECORD_KEY,
              lineNumber: truncation.lineNumber,
              interior: true,
            },
          },
        );
      }
    }
    if (!hasRecords) {
      await this.assertNoJournalRegression();
      needsRewrite = true;
      prependMetadata = true;
      validRecordCount = 1;
    }
    const plan: WireRewritePlan = {
      hasRecords,
      prependMetadata,
      migrations,
      newerWireVersion,
      validRecordCount,
    };
    if (truncation !== undefined || needsRewrite) {
      if (this.transcriptEpoch?.state === 'open') this.transcriptEpoch = { ...this.transcriptEpoch, trusted: false };
      this.epochReanchorable = false;
    }
    if (truncation !== undefined) {
      this.resetJournalPrefix();
      await this.repairJournal(truncation, plan);
    } else if (needsRewrite) {
      this.resetJournalPrefix();
      if (!plan.hasRecords) {
        await this.log.rewrite(this.wireScope, AGENT_WIRE_RECORD_KEY, [createWireMetadataRecord()]);
      } else if (this.log.rewriteStream !== undefined) {
        await this.log.rewriteStream(
          this.wireScope,
          AGENT_WIRE_RECORD_KEY,
          this.streamRewrittenRecords(plan, true),
        );
      } else {
        const collected: WireRecord[] = [];
        for await (const record of this.streamRewrittenRecords(plan, false)) {
          collected.push(record);
        }
        await this.log.rewrite(this.wireScope, AGENT_WIRE_RECORD_KEY, collected);
      }
    }
  }

  private async *streamRewrittenRecords(
    plan: WireRewritePlan,
    fromStorageBytes: boolean,
  ): AsyncGenerator<WireRecord> {
    if (plan.prependMetadata) {
      yield createWireMetadataRecord();
    }
    if (!plan.hasRecords) return;
    const rawRecords = fromStorageBytes
      ? readJsonLinesAsync<unknown>(readLogicalBytes(this.storage, this.wireScope, AGENT_WIRE_RECORD_KEY))
      : this.log.read<unknown>(this.wireScope, AGENT_WIRE_RECORD_KEY, { onTruncate: () => {} });
    for await (const sourceRecord of rawRecords) {
      if (!isWireRecord(sourceRecord)) continue;
      const migratedRecord = migrateWireRecord(sourceRecord, plan.migrations);
      yield !plan.newerWireVersion && migratedRecord.type === 'metadata'
        ? { ...migratedRecord, protocol_version: WIRE_PROTOCOL_VERSION }
        : migratedRecord;
    }
  }

  private async repairJournal(
    truncation: AppendLogTruncation,
    plan: WireRewritePlan,
  ): Promise<void> {
    const useStreaming = this.log.rewriteStream !== undefined;
    const outcome = await repairWireJournal(
      {
        appendLog: this.log,
        storage: this.storage,
        log: this.logger,
        telemetry: this.telemetry,
      },
      this.wireScope,
      AGENT_WIRE_RECORD_KEY,
      {
        recordCount: plan.validRecordCount,
        stream: () => this.streamRewrittenRecords(plan, useStreaming),
      },
      truncation,
    );
    this.pendingRepair = outcome === 'failed' ? { plan, truncation } : undefined;
  }

  private async repairPendingJournal(): Promise<void> {
    const pending = this.pendingRepair;
    if (pending === undefined) return;
    this.resetJournalPrefix();
    await this.repairJournal(pending.truncation, pending.plan);
    if (this.pendingRepair !== undefined) {
      const error = new WireError(
        WireErrors.codes.RECORDS_WRITE_FAILED,
        'Wire journal repair did not complete; record was not appended',
        {
          details: {
            scope: this.wireScope,
            key: AGENT_WIRE_RECORD_KEY,
            lineNumber: pending.truncation.lineNumber,
          },
        },
      );
      throw error;
    }
  }

  async flush(): Promise<void> {
    await this.persistQueue;
    try {
      await this.log.flush(this.wireScope, AGENT_WIRE_RECORD_KEY);
    } catch (error) {
      this.epochAppendFailed = true;
      if (this.persistFailure !== undefined) throw this.persistFailure.error;
      throw error;
    }
    if (this.persistFailure !== undefined) throw this.persistFailure.error;
  }

  sealedJournalDigest(): { readonly size: number; readonly sha256: string } | undefined {
    return this.sealedPrefix;
  }

  appendedByteCount(): number {
    return this.appendedBytes;
  }

  onDidAppendBytes(listener: (appendedBytes: number) => void): { dispose(): void } {
    this.appendListeners.add(listener);
    return { dispose: () => { this.appendListeners.delete(listener); } };
  }

  async journalBoundarySha256(byteLength: number): Promise<string | undefined> {
    if (!Number.isSafeInteger(byteLength) || byteLength < 0) return undefined;
    await this.flush();
    const generation = this.journalGeneration;
    if (byteLength === 0) return createHash('sha256').digest('hex');
    const start = Math.max(0, byteLength - JOURNAL_BOUNDARY_HASH_BYTES);
    const hash = createHash('sha256');
    let read = 0;
    for await (const chunk of this.journalBytes({ start, end: byteLength - 1 })) {
      hash.update(chunk);
      read += chunk.byteLength;
    }
    if (read !== byteLength - start || generation !== this.journalGeneration) return undefined;
    return hash.digest('hex');
  }

  async journalSha256(byteLength: number): Promise<string | undefined> {
    if (!Number.isSafeInteger(byteLength) || byteLength < 0) return undefined;
    const previous = this.journalHashOperation;
    const operation = previous.then(() => this.computeJournalSha256(byteLength));
    this.journalHashOperation = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async computeJournalSha256(byteLength: number): Promise<string | undefined> {
    await this.flush();
    const generation = this.journalGeneration;
    const size = await this.journalSize() ?? 0;
    if (byteLength > size) return undefined;
    const hash = this.prefixHash !== undefined && this.prefixHashLength <= byteLength
      ? this.prefixHash.copy()
      : createHash('sha256');
    const start = this.prefixHash !== undefined && this.prefixHashLength <= byteLength
      ? this.prefixHashLength
      : 0;
    if (start < byteLength) {
      let read = 0;
      for await (const chunk of this.journalBytes({
        start,
        end: byteLength - 1,
      })) {
        hash.update(chunk);
        read += chunk.byteLength;
      }
      if (read !== byteLength - start || generation !== this.journalGeneration) return undefined;
    }
    if (generation !== this.journalGeneration) return undefined;
    this.prefixHash = hash;
    this.prefixHashLength = byteLength;
    return hash.copy().digest('hex');
  }

  private async readJournalBase(): Promise<{
    readonly size: number;
    readonly boundary: Buffer;
    readonly identity: AppendLogSourceRevision | undefined;
  } | undefined> {
    const generation = this.journalGeneration;
    const source = await this.log.sourceRevision?.(this.wireScope, AGENT_WIRE_RECORD_KEY);
    const cold = await this.storage.read(this.wireScope, coldManifestKey(AGENT_WIRE_RECORD_KEY)) !== undefined;
    const size = (cold ? undefined : source?.size) ?? await this.journalSize() ?? 0;
    const chunks: Uint8Array[] = [];
    if (size > 0) {
      for await (const chunk of this.journalBytes({ start: Math.max(0, size - WIRE_DIGEST_BOUNDARY_BYTES), end: size - 1 })) {
        chunks.push(chunk);
      }
    }
    const boundary = Buffer.concat(chunks);
    const after = await this.log.sourceRevision?.(this.wireScope, AGENT_WIRE_RECORD_KEY);
    if (generation !== this.journalGeneration || boundary.byteLength !== Math.min(size, WIRE_DIGEST_BOUNDARY_BYTES) ||
      source?.revision !== after?.revision || source?.identity !== after?.identity || source?.size !== after?.size) return undefined;
    return { size, boundary, identity: cold ? undefined : source };
  }

  private async readEpochDigest(): Promise<{ state: WireDigestState; boundary: Buffer } | undefined> {
    const base = this.epochBase;
    if (base === undefined || base.generation !== this.journalGeneration) return undefined;
    const generation = this.journalGeneration;
    const source = await this.log.sourceRevision?.(this.wireScope, AGENT_WIRE_RECORD_KEY);
    const cold = await this.storage.read(this.wireScope, coldManifestKey(AGENT_WIRE_RECORD_KEY)) !== undefined;
    const chained = !cold && source?.identity !== undefined && base.identity?.identity !== undefined;
    if (chained && (source.revision !== base.identity!.revision || source.identity !== base.identity!.identity)) return undefined;
    const size = (cold ? undefined : source?.size) ?? await this.journalSize() ?? 0;
    if (size < base.state.size) return undefined;
    if (size === 0) return { state: base.state, boundary: base.boundary };
    const cached = this.verifiedJournal;
    const start = chained && cached !== undefined && cached.generation === generation &&
      cached.source.revision === source.revision && cached.source.identity === source.identity && cached.state.size <= size
      ? cached
      : base;
    const result = await this.resumeJournalDigest(start, size);
    const after = await this.log.sourceRevision?.(this.wireScope, AGENT_WIRE_RECORD_KEY);
    if (result === undefined || generation !== this.journalGeneration || source?.revision !== after?.revision ||
      source?.identity !== after?.identity || (!cold && source?.size !== after?.size)) return undefined;
    if (chained) {
      const current = this.verifiedJournal;
      if (!(current !== undefined && current.generation === generation && current.source.revision === source.revision &&
        current.state.size > size)) {
        this.verifiedJournal = { generation, source, ...result };
      }
    }
    return result;
  }

  private async appendedRegionMatches(): Promise<boolean> {
    const base = this.epochBase;
    if (!this.epochReanchorable || !this.epochAppendFailed || this.persistFailure !== undefined ||
      base === undefined || base.generation !== this.journalGeneration) return false;
    const generation = this.journalGeneration;
    const before = await this.log.sourceRevision?.(this.wireScope, AGENT_WIRE_RECORD_KEY);
    if (before === undefined || base.identity?.identity === undefined || before.identity !== base.identity.identity ||
      before.unexplained !== base.identity.unexplained) return false;
    const size = before.size;
    if (size < base.state.size) return false;
    const result = await this.resumeJournalDigest(base, size);
    const after = await this.log.sourceRevision?.(this.wireScope, AGENT_WIRE_RECORD_KEY);
    return result !== undefined && generation === this.journalGeneration && before?.revision === after?.revision &&
      before?.identity === after?.identity && before?.size === after?.size &&
      this.transcriptDigestMatches(result.state, this.epochAcceptedRecords);
  }

  private async readUnverifiedTail(): Promise<{ state: WireDigestState; boundary: Buffer } | undefined> {
    const base = await this.readJournalBase();
    if (base === undefined) return undefined;
    return {
      state: { hash: createHash('sha256'), size: base.size, lines: -1, endsWithNewline: base.boundary.at(-1) === 0x0a },
      boundary: base.boundary,
    };
  }

  private async resumeJournalDigest(
    cached: { readonly state: WireDigestState; readonly boundary: Buffer },
    size: number,
  ): Promise<{ state: WireDigestState; boundary: Buffer } | undefined> {
    const boundaryStart = cached.state.size - cached.boundary.byteLength;
    const observed: Uint8Array[] = [];
    let observedBytes = 0;
    const tail = new WireBoundaryCapture(cached.boundary);
    const source = this.journalBytes({ start: boundaryStart, end: size - 1 });
    const appended = async function* (): AsyncIterable<Uint8Array> {
      for await (const chunk of source) {
        let offset = 0;
        if (observedBytes < cached.boundary.byteLength) {
          offset = Math.min(chunk.byteLength, cached.boundary.byteLength - observedBytes);
          observed.push(chunk.subarray(0, offset));
          observedBytes += offset;
          if (observedBytes === cached.boundary.byteLength && !Buffer.concat(observed).equals(cached.boundary)) {
            throw new WireBoundaryMismatch();
          }
        }
        if (offset < chunk.byteLength) yield chunk.subarray(offset);
      }
    };
    let state: WireDigestState;
    try {
      state = await extendWireDigest(cached.state, tail.observe(appended()));
    } catch (error) {
      if (error instanceof WireBoundaryMismatch) return undefined;
      throw error;
    }
    if (observedBytes !== cached.boundary.byteLength || state.size !== size) return undefined;
    return { state, boundary: tail.bytes() };
  }

  private resetJournalPrefix(): void {
    this.replayBase = undefined;
    this.freshInitialization = undefined;
    this.verifiedJournal = undefined;
    this.journalGeneration += 1;
    this.prefixHash = undefined;
    this.prefixHashLength = 0;
    this.appendedBytes = 0;
    for (const listener of this.appendListeners) listener(0);
  }

  private async *readJournalTail(
    startByte: number,
    signal?: AbortSignal,
    onProgress?: (progress: WireJournalProgress) => void,
  ): AsyncIterable<WireRecord> {
    if (!Number.isSafeInteger(startByte) || startByte <= 0) throw new JournalTailUnreadableError();
    const size = await this.journalSize() ?? 0;
    if (startByte > size) throw new JournalTailUnreadableError();
    if (startByte === size) {
      let marker: number | undefined;
      for await (const chunk of this.journalBytes({
        start: startByte - 1,
        end: startByte - 1,
      })) {
        marker = chunk[0];
      }
      if (marker !== 0x0a) throw new JournalTailUnreadableError();
      return;
    }
    const workers = this.cpuWorkers?.current;
    if (workers !== undefined && size - startByte >= WORKER_JOURNAL_REPLAY_MIN_BYTES) {
      let failed = false;
      let invalidPrecedingNewline = false;
      let yieldedAny = false;
      try {
        for await (const batch of readWorkerJournalBatches(
          (op, opts) => workers.request(op, opts),
          this.storage,
          this.wireScope,
          AGENT_WIRE_RECORD_KEY,
          startByte,
          size,
          {
            requireTrailingNewline: true,
            canCompactPayloads: () => true,
            verifyPrecedingNewline: true,
            onInvalidPrecedingNewline: () => {
              invalidPrecedingNewline = true;
            },
            onFailure: () => {
              failed = true;
            },
          },
          signal,
        )) {
          for (const entry of batch.entries) {
            signal?.throwIfAborted();
            if (!isWireRecord(entry.record)) throw new JournalTailUnreadableError();
            yieldedAny = true;
            onProgress?.({ byteOffset: entry.endByteOffset, canCheckpoint: entry.newlineTerminated });
            yield entry.record;
          }
        }
        if (invalidPrecedingNewline || failed) throw new JournalTailUnreadableError();
        return;
      } catch (error) {
        if (
          !yieldedAny &&
          error instanceof CpuWorkerError &&
          (error.code === 'CPU_POOL_CLOSED' || error.code === 'CPU_QUEUE_FULL')
        ) {
          // oxlint-disable-next-line no-empty
        } else {
          throw error;
        }
      }
    }
    let pendingChunks: Uint8Array[] = [];
    let pendingBytes = 0;
    let byteOffset = startByte;
    let precedingChecked = false;
    const parseWireLine = (line: string): WireRecord => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new JournalTailUnreadableError();
      }
      if (!isWireRecord(parsed)) throw new JournalTailUnreadableError();
      return parsed;
    };
    for await (const rawChunk of this.journalBytes({
      start: startByte - 1,
      end: size - 1,
    })) {
      let chunk = rawChunk;
      if (chunk.byteLength === 0) continue;
      if (!precedingChecked) {
        precedingChecked = true;
        if (chunk[0] !== 0x0a) throw new JournalTailUnreadableError();
        chunk = chunk.subarray(1);
        if (chunk.byteLength === 0) continue;
      }
      let cursor = 0;
      if (pendingBytes > 0) {
        const firstNewline = chunk.indexOf(0x0a, 0);
        if (firstNewline === -1) {
          const tail = Buffer.from(chunk);
          pendingChunks.push(tail);
          pendingBytes += tail.byteLength;
          continue;
        }
        const head = chunk.subarray(0, firstNewline);
        const consumed = pendingBytes + head.byteLength + 1;
        pendingChunks.push(head);
        const merged = Buffer.concat(pendingChunks, pendingBytes + head.byteLength);
        pendingChunks = [];
        pendingBytes = 0;
        cursor = firstNewline + 1;
        byteOffset += consumed;
        const trimEnd = merged.byteLength > 0 && merged[merged.byteLength - 1] === 0x0d ? merged.byteLength - 1 : merged.byteLength;
        if (trimEnd > 0) {
          const parsed = parseWireLine(merged.toString('utf8', 0, trimEnd));
          onProgress?.({ byteOffset, canCheckpoint: true });
          yield parsed;
        }
      }
      let newline = chunk.indexOf(0x0a, cursor);
      while (newline !== -1) {
        const consumed = newline - cursor + 1;
        const trimEnd = newline > cursor && chunk[newline - 1] === 0x0d ? newline - 1 : newline;
        const lineLen = trimEnd - cursor;
        const lineStart = cursor;
        cursor = newline + 1;
        byteOffset += consumed;
        if (lineLen > 0) {
          const lineBuf = Buffer.from(chunk.buffer, chunk.byteOffset + lineStart, lineLen);
          const parsed = parseWireLine(lineBuf.toString('utf8'));
          onProgress?.({ byteOffset, canCheckpoint: true });
          yield parsed;
        }
        newline = chunk.indexOf(0x0a, cursor);
      }
      if (cursor < chunk.byteLength) {
        const tail = Buffer.from(chunk.subarray(cursor));
        pendingChunks.push(tail);
        pendingBytes += tail.byteLength;
      }
    }
    if (!precedingChecked || pendingBytes > 0) throw new JournalTailUnreadableError();
  }

  async journalIdentity(): Promise<WireJournalIdentity> {
    await this.flush();
    const [size, mtimeMs, headHash, storeGeneration] = await Promise.all([
      this.journalSize(),
      this.storage.mtime(this.wireScope, AGENT_WIRE_RECORD_KEY),
      this.journalHeadHash(),
      this.log.generation(this.wireScope, AGENT_WIRE_RECORD_KEY),
    ]);
    return {
      size: size ?? 0,
      mtimeMs: mtimeMs ?? 0,
      headHash,
      storeGeneration,
    };
  }

  private async journalHeadHash(): Promise<string> {
    const hash = createHash('sha256');
    for await (const chunk of this.journalBytes(
      {
        start: 0,
        end: JOURNAL_HEAD_HASH_BYTES - 1,
      },
      { verifyAllSegments: true },
    )) {
      hash.update(chunk);
    }
    return hash.digest('hex').slice(0, JOURNAL_HEAD_HASH_HEX_LENGTH);
  }

  private journalBytes(range?: StorageReadRange, options?: ColdLogicalReadOptions): AsyncIterable<Uint8Array> {
    return readLogicalBytes(this.storage, this.wireScope, AGENT_WIRE_RECORD_KEY, range, options);
  }

  private journalSize(): Promise<number | undefined> {
    return logicalByteSize(this.storage, this.wireScope, AGENT_WIRE_RECORD_KEY);
  }

  private reportPersistFailure(error: unknown): void {
    this.persistFailure ??= { error };
    onUnexpectedError(error);
  }

  private reportSkippedRecord(type: string | undefined, index: number, malformed = false): void {
    onUnexpectedError(
      new WireError(
        WireErrors.codes.WIRE_UNKNOWN_RECORD,
        type === undefined
          ? 'Malformed wire record skipped during restore'
          : malformed
            ? `Malformed wire record type '${type}' skipped during restore`
            : `Unknown wire record type '${type}' skipped during restore`,
        { details: { type, index } },
      ),
    );
  }

  private appendRecordLow(record: WireRecord): void {
    const encodedLine = wireTextEncoder.encode(`${JSON.stringify(record)}\n`);
    if (encodedLine.byteLength > CANONICAL_WIRE_RECORD_WARN_BYTES) {
      this.logger.warn('wire record exceeds recommended byte ceiling', {
        type: record.type,
        bytes: encodedLine.byteLength,
        limitBytes: CANONICAL_WIRE_RECORD_WARN_BYTES,
        agentId: this.agentId,
      });
    }
    const isOpen = this.transcriptEpoch?.state === 'open';
    this.log.append(this.wireScope, AGENT_WIRE_RECORD_KEY, record, {
      encodedLine,
      onError: (error) => { this.epochAppendFailed = true; onUnexpectedError(error); },
    });
    if (isOpen) {
      this.epochAcceptedRecords += 1;
      this.epochExpectedHash!.update(encodedLine);
      this.epochExpectedSize += encodedLine.byteLength;
    } else if (this.openingAppends !== undefined) {
      this.openingAppends.records += 1;
      this.openingAppends.hash.update(encodedLine);
      this.openingAppends.bytes += encodedLine.byteLength;
    }
    this.appendedBytes += encodedLine.byteLength;
    for (const listener of this.appendListeners) listener(this.appendedBytes);
  }
}

const wireTextEncoder = new TextEncoder();

class WireBoundaryMismatch extends Error {}

class WireBoundaryCapture {
  private tail: Buffer;

  constructor(initial: Buffer = Buffer.alloc(0)) {
    this.tail = initial;
  }

  async *observe(chunks: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
    for await (const chunk of chunks) {
      this.tail = chunk.byteLength >= WIRE_DIGEST_BOUNDARY_BYTES
        ? Buffer.from(chunk.subarray(chunk.byteLength - WIRE_DIGEST_BOUNDARY_BYTES))
        : Buffer.concat([this.tail.subarray(Math.max(0, this.tail.byteLength + chunk.byteLength - WIRE_DIGEST_BOUNDARY_BYTES)), chunk]);
      yield chunk;
    }
  }

  bytes(): Buffer {
    return this.tail;
  }
}

registerScopedService(
  LifecycleScope.Agent,
  IWireService,
  WireService,
  ScopeActivation.OnScopeCreated,
  'wire',
);
