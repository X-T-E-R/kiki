import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { Emitter } from '@kiki/agent-core-v2/_base/event';
import {
  DEFAULT_RESTRICTED_PEER_CAPABILITIES,
  DEFAULT_TRUSTED_PERSONAL_CAPABILITIES,
  PAIRING_CODE_ALPHABET,
  bridgeOperationsSchema,
  connectionGrantSchema,
  meshCapabilitySchema,
  normalizePairingCode,
  peerTrustTierSchema,
  type BridgeOperation,
  type ConnectionIdentity,
  type ConnectionGrant,
  type InboundStatus,
  type MeshCapability,
  type PeerTrustTier,
} from '@kiki/protocol';
import { generateServerToken } from '../auth/persistentToken';
import { backupCorruptPrivateFile, readPrivateFile, writePrivateFile } from '../auth/privateFiles';
import { createServerLogger, type ServerLogger } from '../pinoLoggerService';

const DEFAULT_PAIR_BRIDGE_OPERATIONS: readonly BridgeOperation[] = ['read', 'send', 'wait'];
const DEFAULT_TRUSTED_PAIR_BRIDGE_OPERATIONS: readonly BridgeOperation[] = ['read', 'send', 'wait', 'wake', 'create'];
const DEFAULT_APPROVED_BRIDGE_OPERATIONS: readonly BridgeOperation[] = ['read', 'send', 'wait', 'wake', 'create', 'tools'];
const LAST_CONNECTED_AT_PERSIST_INTERVAL_MS = 5 * 60 * 1000;
interface StoredGrant extends Omit<ConnectionGrant, 'activeLeases'> { digest: string; allowBridge?: boolean; bridgeOperations?: BridgeOperation[]; trustTier?: PeerTrustTier; meshCapabilities?: MeshCapability[] }
interface PairingCode { digest: string; expiresAt: number; allowBridge: boolean; bridgeOperations?: BridgeOperation[]; trustTier?: PeerTrustTier; meshCapabilities?: MeshCapability[]; failures: number; consumed: boolean; label: string }
interface State { enabled: boolean; grants: StoredGrant[]; pairingCodes: PairingCode[] }
export interface AdmittedPeer { id: string; revision: number; source: ConnectionIdentity; allowBridge: boolean; bridgeOperations?: readonly BridgeOperation[]; trustTier?: PeerTrustTier; meshCapabilities?: readonly MeshCapability[] }
export interface PeerApproval { grantId: string; revision: number; peerToken: string; target: ConnectionIdentity; allowBridge: boolean; bridgeOperations: BridgeOperation[]; trustTier: PeerTrustTier; meshCapabilities: MeshCapability[] }
export interface ConnectionAdmissionChange {
  readonly kind: 'enabled' | 'revoked';
  readonly enabled: boolean;
  readonly grantId?: string;
  readonly source?: ConnectionIdentity;
  readonly reason?: 'created' | 'updated' | 'deleted' | 'paired' | 'state_changed';
}
export interface HandshakeProofInspection { status: 'approved' | 'revoked' | 'inbound_disabled' | 'invited'; proof: string }
export class AdmissionError extends Error {
  constructor(readonly status: number, readonly reason: string) { super(reason); }
}
function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function readPairingCodes(
  value: unknown,
  logger: Pick<ServerLogger, 'warn'>,
): { readonly codes: PairingCode[]; readonly skipped: number } {
  if (value === undefined) return { codes: [], skipped: 0 };
  if (!Array.isArray(value)) {
    logger.warn({ actual_type: value === null ? 'null' : typeof value }, 'ignoring invalid pairingCodes field in inbound connections store');
    return { codes: [], skipped: 1 };
  }
  const codes: PairingCode[] = [];
  let skipped = 0;
  for (const [index, entry] of value.entries()) {
    try {
      const code = entry as Partial<PairingCode>;
      if (typeof code.digest !== 'string' || !/^[a-f0-9]{64}$/.test(code.digest) || typeof code.expiresAt !== 'number' || typeof code.allowBridge !== 'boolean' || typeof code.failures !== 'number' || typeof code.consumed !== 'boolean' || typeof code.label !== 'string') throw new Error('Invalid pairing code');
      const bridgeOperations = code.bridgeOperations === undefined ? undefined : bridgeOperationsSchema.parse(code.bridgeOperations);
      const trustTier = code.trustTier === undefined ? undefined : peerTrustTierSchema.parse(code.trustTier);
      const meshCapabilities = code.meshCapabilities === undefined ? undefined : meshCapabilitySchema.array().parse(code.meshCapabilities);
      codes.push({ digest: code.digest, expiresAt: code.expiresAt, allowBridge: code.allowBridge, bridgeOperations, trustTier, meshCapabilities, failures: code.failures, consumed: code.consumed, label: code.label });
    } catch (error) {
      skipped += 1;
      logger.warn({ index, err: error }, 'skipping corrupt pairing code entry during startup');
    }
  }
  return { codes, skipped };
}
export function sameIdentity(a: ConnectionIdentity, b: ConnectionIdentity): boolean { return a.homeId === b.homeId && a.hostId === b.hostId && a.protocol === b.protocol; }
interface AdmissionLease { readonly close: () => void; readonly passive: boolean }
export class ConnectionAdmission {
  private state: State = { enabled: false, grants: [], pairingCodes: [] };
  private readonly leases = new Map<string, Set<AdmissionLease>>();
  private readonly persistedConnectedAt = new Map<string, number>();
  private tail: Promise<unknown> = Promise.resolve();
  private connectionWriteScheduled = false;
  private readonly path: string;
  private readonly persistedChange = new Emitter<{ readonly reason?: ConnectionAdmissionChange['reason']; readonly grantId?: string }>();
  readonly onDidPersistChange = this.persistedChange.event;
  private pendingChange?: { readonly reason?: ConnectionAdmissionChange['reason']; readonly grantId?: string };
  private readonly changeListeners = new Set<(change: ConnectionAdmissionChange) => void | Promise<void>>();
  onDidChange(listener: (change: ConnectionAdmissionChange) => void | Promise<void>): { dispose(): void } {
    this.changeListeners.add(listener); return { dispose: () => { this.changeListeners.delete(listener); } };
  }
  private async emit(change: ConnectionAdmissionChange): Promise<void> {
    this.pendingChange = {
      reason: change.reason ?? (change.kind === 'revoked' ? 'deleted' : 'updated'),
      grantId: change.grantId ?? this.pendingChange?.grantId,
    };
    const listeners = [...this.changeListeners];
    const results = await Promise.allSettled(listeners.map(async (listener) => listener(change)));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        this.logger.warn({ listener: listeners[index]!.name || 'anonymous', listener_index: index,
          err: new Error('Connection admission observer failed', { cause: result.reason }),
        }, 'connection admission observer failed');
      }
    }
  }
  constructor(homeDir: string, readonly identity: ConnectionIdentity, readonly unavailableReason?: 'dangerous_auth_bypass',
    private readonly logger: Pick<ServerLogger, 'warn'> = createServerLogger({ level: 'warn' }),
  ) { this.path = join(homeDir, 'server', 'inbound-connections.json'); }
  private requireEnabled(): void {
    if (this.unavailableReason !== undefined) throw new AdmissionError(403, this.unavailableReason);
    if (!this.state.enabled) throw new AdmissionError(403, 'inbound_disabled');
  }
  async ready(): Promise<void> {
    let rawText: string;
    try {
      rawText = (await readPrivateFile(this.path)).toString('utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const resetCorruptStore = async (msg: string, extra?: Record<string, unknown>): Promise<void> => {
      const backupPath = await backupCorruptPrivateFile(this.path, rawText);
      this.logger.warn({ path: this.path, backup_path: backupPath, ...extra }, msg);
      this.state = { enabled: false, grants: [], pairingCodes: [] };
      this.persistedConnectedAt.clear();
      if (backupPath !== undefined) {
        try {
          await this.persistState();
        } catch (writeError) {
          this.logger.warn({ path: this.path, err: writeError }, 'failed to reset corrupt inbound connections store during startup');
        }
      }
    };
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (error) {
      await resetCorruptStore('inbound connections store contained invalid JSON; starting with empty admission state', { err: error });
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      await resetCorruptStore('inbound connections store root is invalid; starting with empty admission state');
      return;
    }
    const state = parsed as Partial<State>;
    if (typeof state.enabled !== 'boolean' || !Array.isArray(state.grants)) {
      await resetCorruptStore('inbound connections store missing required fields; starting with empty admission state');
      return;
    }
    const grants: StoredGrant[] = [];
    const seenGrantIds = new Set<string>();
    let corruptCount = 0;
    for (const [index, entry] of state.grants.entries()) {
      try {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new Error('Invalid admission grant entry');
        const rawAllowBridge = (entry as { allowBridge?: unknown }).allowBridge;
        if (rawAllowBridge !== undefined && typeof rawAllowBridge !== 'boolean') throw new Error('Invalid admission grant bridge flag');
        const rawBridgeOperations = (entry as { bridgeOperations?: unknown }).bridgeOperations;
        const parsedBridgeOperations = rawBridgeOperations === undefined ? undefined : bridgeOperationsSchema.parse(rawBridgeOperations);
        const { allowBridge: _allowBridge, bridgeOperations: _bridgeOperations, ...rest } = entry as StoredGrant;
        const grant = connectionGrantSchema.omit({ activeLeases: true }).parse(rest);
        if (typeof entry.digest !== 'string' || !/^[a-f0-9]{64}$/.test(entry.digest)) throw new Error('Invalid admission digest');
        if (seenGrantIds.has(grant.id)) throw new Error('Duplicate admission grant');
        seenGrantIds.add(grant.id);
        grants.push({ ...grant, digest: entry.digest, allowBridge: rawAllowBridge, bridgeOperations: parsedBridgeOperations });
      } catch (error) {
        corruptCount += 1;
        const rawId = typeof entry === 'object' && entry !== null && 'id' in entry && typeof (entry as { id?: unknown }).id === 'string'
          ? (entry as { id: string }).id
          : undefined;
        this.logger.warn(
          { index, ...(rawId === undefined ? {} : { grant_id: rawId }), err: error },
          'skipping corrupt inbound admission grant during startup',
        );
      }
    }
    const { codes: pairingCodes, skipped: skippedCodes } = readPairingCodes((state as { pairingCodes?: unknown }).pairingCodes, this.logger);
    corruptCount += skippedCodes;
    this.state = { enabled: state.enabled, grants, pairingCodes };
    this.persistedConnectedAt.clear();
    for (const grant of grants) if (grant.lastConnectedAt !== undefined) this.persistedConnectedAt.set(grant.id, grant.lastConnectedAt);
    if (corruptCount > 0) {
      const backupPath = await backupCorruptPrivateFile(this.path, rawText);
      this.logger.warn(
        { path: this.path, backup_path: backupPath, corrupt_count: corruptCount, loaded_grants: grants.length },
        'quarantined corrupt inbound connections store backup after partial recovery',
      );
      if (backupPath !== undefined) {
        try {
          await this.persistState();
        } catch (error) {
          this.logger.warn({ path: this.path, err: error }, 'failed to persist recovered inbound connections store during startup');
        }
      }
    }
  }
  async close(): Promise<void> {
    while (true) {
      await this.tail;
      if (!this.hasUnsavedConnectedAt()) return;
      await this.queueStateWrite(true);
    }
  }
  status(): InboundStatus {
    return { enabled: this.state.enabled && this.unavailableReason === undefined, configuredEnabled: this.state.enabled, unavailableReason: this.unavailableReason, identity: this.identity, grants: this.state.grants.map(({ digest: _digest, allowBridge: _allowBridge, bridgeOperations: _bridgeOperations, ...entry }) => ({ ...entry, activeLeases: this.leases.get(entry.id)?.size ?? 0 })) };
  }
  approvedPeer(grantId: string): AdmittedPeer | undefined {
    if (!this.status().enabled) return undefined;
    const entry = this.state.grants.find((grant) => grant.id === grantId && grant.status === 'approved');
    if (entry === undefined || !sameIdentity(entry.target, this.identity)) return undefined;
    return { id: entry.id, revision: entry.revision, source: entry.source, allowBridge: entry.allowBridge !== false, bridgeOperations: entry.bridgeOperations === undefined ? undefined : [...entry.bridgeOperations], ...(entry.trustTier === undefined ? {} : { trustTier: entry.trustTier }), ...(entry.meshCapabilities === undefined ? {} : { meshCapabilities: [...entry.meshCapabilities] }) };
  }
  setEnabled(enabled: boolean): Promise<InboundStatus> {
    return this.change(async () => {
      if (enabled && this.unavailableReason !== undefined) throw new AdmissionError(403, this.unavailableReason);
      const changed = this.state.enabled !== enabled;
      this.state.enabled = enabled; if (!enabled) this.closeAll();
      if (changed) await this.emit({ kind: 'enabled', enabled: this.status().enabled, reason: 'state_changed' });
      return this.status();
    });
  }
  invite(source: ConnectionIdentity, label: string, expiresInMs = 600000): Promise<{ grant: ConnectionGrant; invitation: string }> {
    return this.change(async () => {
      this.requireEnabled();
      const invitation = generateServerToken();
      const entry: StoredGrant = { id: randomUUID(), source, target: this.identity, purpose: 'gui', revision: 1, status: 'invited', label, createdAt: Date.now(), expiresAt: Date.now() + expiresInMs, digest: digest(invitation) };
      this.state.grants.push(entry);
      await this.emit({ kind: 'enabled', enabled: this.status().enabled, grantId: entry.id, source, reason: 'created' });
      return { grant: connectionGrantSchema.parse({ ...entry, activeLeases: 0 }), invitation };
    });
  }
  claim(invitation: string, source: ConnectionIdentity): Promise<{ grantId: string; revision: number; grant: string; target: ConnectionIdentity }> {
    return this.change(async () => {
      this.requireEnabled();
      const entry = this.find(invitation);
      if (entry === undefined || entry.status !== 'invited' || (entry.expiresAt ?? 0) <= Date.now()) throw new AdmissionError(401, 'invalid_invitation');
      if (!sameIdentity(source, entry.source) || !sameIdentity(this.identity, entry.target)) throw new AdmissionError(403, 'identity_changed');
      const grant = generateServerToken();
      await this.revokePrevious(source);
      entry.digest = digest(grant); entry.status = 'approved'; delete entry.expiresAt;
      await this.emit({ kind: 'enabled', enabled: this.status().enabled, grantId: entry.id, source, reason: 'paired' });
      return { grantId: entry.id, revision: entry.revision, grant, target: this.identity };
    });
  }
  revoke(id: string): Promise<InboundStatus> {
    return this.change(async () => {
      const entry = this.state.grants.find((g) => g.id === id);
      if (entry === undefined) throw new AdmissionError(404, 'grant_not_found');
      await this.revokeGrant(entry); return this.status();
    });
  }
  authorize(secret: string | undefined): StoredGrant {
    this.requireEnabled();
    const entry = secret === undefined ? undefined : this.find(secret);
    if (entry === undefined || entry.status !== 'approved') throw new AdmissionError(401, 'connection_not_approved');
    if (!sameIdentity(entry.target, this.identity)) throw new AdmissionError(403, 'identity_changed');
    this.markConnected(entry);
    return entry;
  }
  matchBearer(secret: string): AdmittedPeer | undefined {
    const entry = this.find(secret);
    if (entry === undefined) return undefined;
    if (this.unavailableReason !== undefined) throw new AdmissionError(403, this.unavailableReason);
    if (!this.state.enabled) throw new AdmissionError(403, 'inbound_disabled');
    if (entry.status !== 'approved') throw new AdmissionError(401, 'connection_not_approved');
    if (!sameIdentity(entry.target, this.identity)) throw new AdmissionError(403, 'identity_changed');
    this.markConnected(entry);
    return { id: entry.id, revision: entry.revision, source: entry.source, allowBridge: entry.allowBridge !== false, bridgeOperations: entry.bridgeOperations === undefined ? undefined : [...entry.bridgeOperations], ...(entry.trustTier === undefined ? {} : { trustTier: entry.trustTier }), ...(entry.meshCapabilities === undefined ? {} : { meshCapabilities: [...entry.meshCapabilities] }) };
  }
  inspectHandshakeProof(input: { grantId?: string; nonce?: string; proof?: string }): HandshakeProofInspection | undefined {
    const nonce = typeof input.nonce === 'string' ? input.nonce.trim().toLowerCase() : '';
    const proof = typeof input.proof === 'string' ? input.proof.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{32,128}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(proof)) return undefined;
    const candidate = Buffer.from(proof, 'hex');
    const matches = (entry: StoredGrant): boolean => {
      if (!sameIdentity(entry.target, this.identity) || (entry.status === 'invited' && (entry.expiresAt ?? 0) <= Date.now())) return false;
      const expected = createHmac('sha256', entry.digest).update(`kiki-handshake-req-v1:${nonce}`).digest();
      return expected.length === candidate.length && timingSafeEqual(candidate, expected);
    };
    const grantId = typeof input.grantId === 'string' && input.grantId.trim() !== '' ? input.grantId.trim() : undefined;
    let matched: StoredGrant | undefined;
    if (grantId !== undefined) {
      const byId = this.state.grants.find((entry) => entry.id === grantId);
      if (byId !== undefined && matches(byId)) matched = byId;
    }
    if (matched === undefined) {
      for (const entry of this.state.grants) {
        if (entry.id !== grantId && matches(entry) && entry.status === 'approved') {
          matched = entry;
          break;
        }
      }
    }
    if (matched === undefined) {
      for (const entry of this.state.grants) {
        if (entry.id !== grantId && matches(entry)) {
          matched = entry;
          break;
        }
      }
    }
    if (matched === undefined) return undefined;
    const targetSuffix = `${nonce}:${this.identity.homeId}:${this.identity.hostId}`;
    if (matched.status === 'revoked') {
      return {
        status: 'revoked',
        proof: createHmac('sha256', matched.digest).update(`kiki-handshake-revoked-v1:${targetSuffix}`).digest('hex'),
      };
    }
    if (this.unavailableReason !== undefined || !this.state.enabled) {
      return {
        status: 'inbound_disabled',
        proof: createHmac('sha256', matched.digest).update(`kiki-handshake-disabled-v1:${targetSuffix}`).digest('hex'),
      };
    }
    if (matched.status === 'invited') return { status: 'invited', proof: createHmac('sha256', matched.digest).update(`kiki-handshake-invited-v1:${targetSuffix}`).digest('hex') };
    return {
      status: 'approved',
      proof: createHmac('sha256', matched.digest).update(`kiki-handshake-res-v1:${targetSuffix}`).digest('hex'),
    };
  }
  verifyHandshakeProof(input: { grantId?: string; nonce?: string; proof?: string }): string | undefined {
    const inspected = this.inspectHandshakeProof(input);
    return inspected?.status === 'approved' ? inspected.proof : undefined;
  }
  createPairCode(input: { label?: string; expiresInMs?: number; allowBridge?: boolean; bridgeOperations?: readonly BridgeOperation[]; trustTier?: PeerTrustTier; meshCapabilities?: readonly MeshCapability[] } = {}): Promise<{ code: string; expiresAt: number; allowBridge: boolean; bridgeOperations: BridgeOperation[]; trustTier: PeerTrustTier; meshCapabilities: MeshCapability[] }> {
    return this.change(async () => {
      if (this.unavailableReason !== undefined) throw new AdmissionError(403, this.unavailableReason);
      const enabled = this.state.enabled;
      this.state.enabled = true;
      if (!enabled) await this.emit({ kind: 'enabled', enabled: this.status().enabled, reason: 'state_changed' });
      const bytes = randomBytes(8);
      let compact = '';
      for (const byte of bytes) compact += PAIRING_CODE_ALPHABET[byte % PAIRING_CODE_ALPHABET.length];
      const code = `${compact.slice(0, 4)}-${compact.slice(4)}`;
      const expiresAt = Date.now() + (input.expiresInMs ?? 600_000);
      const trustTier: PeerTrustTier = input.trustTier ?? 'restricted_peer';
      const defaultOps = trustTier === 'trusted_personal' ? DEFAULT_TRUSTED_PAIR_BRIDGE_OPERATIONS : DEFAULT_PAIR_BRIDGE_OPERATIONS;
      const bridgeOperations = [...new Set(input.bridgeOperations ?? defaultOps)];
      const defaultCaps = trustTier === 'restricted_peer' ? DEFAULT_RESTRICTED_PEER_CAPABILITIES : DEFAULT_TRUSTED_PERSONAL_CAPABILITIES;
      const meshCapabilities = [...new Set(input.meshCapabilities ?? defaultCaps)];
      for (const entry of this.state.pairingCodes) if (!entry.consumed) entry.consumed = true;
      this.state.pairingCodes.push({ digest: digest(code), expiresAt, allowBridge: input.allowBridge !== false, bridgeOperations, trustTier, meshCapabilities, failures: 0, consumed: false, label: input.label ?? '' });
      if (this.state.pairingCodes.length > 32) this.state.pairingCodes = this.state.pairingCodes.slice(-32);
      await this.emit({ kind: 'enabled', enabled: this.status().enabled, reason: 'created' });
      return { code, expiresAt, allowBridge: input.allowBridge !== false, bridgeOperations, trustTier, meshCapabilities };
    });
  }
  claimPair(raw: string, source: ConnectionIdentity, sourceLabel: string, requestBridge = true, bridgeOperations?: readonly BridgeOperation[]): Promise<PeerApproval> {
    return this.change(async () => {
      if (this.unavailableReason !== undefined) throw new AdmissionError(403, this.unavailableReason);
      if (!this.state.enabled) throw new AdmissionError(403, 'inbound_disabled');
      const now = Date.now();
      const code = normalizePairingCode(raw);
      const match = code === undefined ? undefined : this.pairingMatch(code);
      if (match === undefined || match.consumed || match.expiresAt <= now || match.failures >= 5) {
        this.notePairingFailure(now);
        throw new AdmissionError(401, 'invalid_pairing_code');
      }
      if (sameIdentity(source, this.identity)) {
        match.failures += 1;
        if (match.failures >= 5) match.consumed = true;
        throw new AdmissionError(409, 'identity_changed');
      }
      match.consumed = true;
      const peerToken = generateServerToken();
      const allowBridge = match.allowBridge && requestBridge;
      const approved = [...(match.bridgeOperations ?? DEFAULT_PAIR_BRIDGE_OPERATIONS)];
      const trustTier: PeerTrustTier = match.trustTier ?? 'restricted_peer';
      const meshCapabilities: MeshCapability[] = [...(match.meshCapabilities ?? (trustTier === 'restricted_peer' ? DEFAULT_RESTRICTED_PEER_CAPABILITIES : DEFAULT_TRUSTED_PERSONAL_CAPABILITIES))];
      const entry: StoredGrant = { id: randomUUID(), source, target: this.identity, purpose: 'gui', revision: 1, status: 'approved', label: sourceLabel, createdAt: now, digest: digest(peerToken), allowBridge: match.allowBridge, bridgeOperations: approved, trustTier, meshCapabilities };
      await this.revokePrevious(source);
      this.state.grants.push(entry);
      await this.emit({ kind: 'enabled', enabled: this.status().enabled, grantId: entry.id, source, reason: 'paired' });
      const effectiveOperations = bridgeOperations === undefined ? [...approved] : approved.filter((op) => bridgeOperations.includes(op));
      return { grantId: entry.id, revision: entry.revision, peerToken, target: this.identity, allowBridge, bridgeOperations: effectiveOperations, trustTier, meshCapabilities };
    });
  }
  approvePeer(source: ConnectionIdentity, label: string, allowBridge = true, bridgeOperations?: readonly BridgeOperation[], trustTier: PeerTrustTier = 'restricted_peer', meshCapabilities?: readonly MeshCapability[], enableInbound = true): Promise<PeerApproval> {
    return this.change(async () => {
      if (this.unavailableReason !== undefined) throw new AdmissionError(403, this.unavailableReason);
      if (!enableInbound) {
        this.requireEnabled();
      } else {
        const enabled = this.state.enabled;
        this.state.enabled = true;
        if (!enabled) await this.emit({ kind: 'enabled', enabled: this.status().enabled, reason: 'state_changed' });
      }
      if (sameIdentity(source, this.identity)) throw new AdmissionError(409, 'identity_changed');
      const peerToken = generateServerToken();
      const approved = [...new Set(bridgeOperations ?? DEFAULT_APPROVED_BRIDGE_OPERATIONS)];
      const resolvedCaps = [...new Set(meshCapabilities ?? (trustTier === 'restricted_peer' ? DEFAULT_RESTRICTED_PEER_CAPABILITIES : DEFAULT_TRUSTED_PERSONAL_CAPABILITIES))];
      const entry: StoredGrant = { id: randomUUID(), source, target: this.identity, purpose: 'gui', revision: 1, status: 'approved', label, createdAt: Date.now(), digest: digest(peerToken), allowBridge, bridgeOperations: approved, trustTier, meshCapabilities: resolvedCaps };
      await this.revokePrevious(source);
      this.state.grants.push(entry);
      await this.emit({ kind: 'enabled', enabled: this.status().enabled, grantId: entry.id, source, reason: 'paired' });
      return { grantId: entry.id, revision: entry.revision, peerToken, target: this.identity, allowBridge, bridgeOperations: [...approved], trustTier, meshCapabilities: resolvedCaps };
    });
  }
  setBridgeOperations(id: string, operations: readonly BridgeOperation[]): Promise<void> {
    const next = bridgeOperationsSchema.parse([...new Set(operations)]);
    return this.change(async () => {
      const entry = this.state.grants.find((grant) => grant.id === id && grant.status === 'approved');
      if (entry !== undefined) {
        entry.bridgeOperations = next;
        await this.emit({ kind: 'enabled', enabled: this.status().enabled, grantId: entry.id, source: entry.source, reason: 'updated' });
      }
    });
  }
  getGrantTrust(id: string): { readonly trustTier: PeerTrustTier; readonly meshCapabilities: readonly MeshCapability[] } | undefined {
    const entry = this.state.grants.find((grant) => grant.id === id && grant.status === 'approved');
    if (entry === undefined) return undefined;
    const trustTier: PeerTrustTier = entry.trustTier ?? 'restricted_peer';
    const meshCapabilities = entry.meshCapabilities ?? (trustTier === 'restricted_peer' ? DEFAULT_RESTRICTED_PEER_CAPABILITIES : DEFAULT_TRUSTED_PERSONAL_CAPABILITIES);
    return { trustTier, meshCapabilities };
  }
  setTrust(id: string, trustTier: PeerTrustTier, meshCapabilities?: readonly MeshCapability[]): Promise<ConnectionGrant> {
    const validatedTier = peerTrustTierSchema.parse(trustTier);
    const defaultCaps = validatedTier === 'restricted_peer' ? DEFAULT_RESTRICTED_PEER_CAPABILITIES : DEFAULT_TRUSTED_PERSONAL_CAPABILITIES;
    const resolvedCaps = meshCapabilitySchema.array().parse([...new Set(meshCapabilities ?? defaultCaps)]);
    return this.change(async () => {
      const entry = this.state.grants.find((grant) => grant.id === id && grant.status === 'approved');
      if (entry === undefined) throw new AdmissionError(404, 'grant_not_found');
      entry.trustTier = validatedTier;
      entry.meshCapabilities = resolvedCaps;
      entry.revision += 1;
      this.closeGrant(id);
      await this.emit({ kind: 'enabled', enabled: this.status().enabled, grantId: entry.id, source: entry.source, reason: 'updated' });
      const { digest: _, ...pub } = entry;
      return { ...pub, activeLeases: this.leases.get(entry.id)?.size ?? 0 };
    });
  }
  attach(id: string, close: () => void, options?: { readonly passive?: boolean }): () => void {
    if (!this.status().enabled || this.state.grants.find((entry) => entry.id === id)?.status !== 'approved') { close(); return () => {}; }
    const lease: AdmissionLease = { close, passive: options?.passive === true };
    const set = this.leases.get(id) ?? new Set<AdmissionLease>(); set.add(lease); this.leases.set(id, set);
    return () => { set.delete(lease); if (set.size === 0) this.leases.delete(id); };
  }
  activeCount(): number { return [...this.leases.values()].reduce((sum, set) => sum + set.size, 0); }
  interactiveActiveCount(): number {
    let count = 0;
    for (const set of this.leases.values()) {
      for (const lease of set) {
        if (!lease.passive) count += 1;
      }
    }
    return count;
  }
  closeAll(): void { for (const id of this.leases.keys()) this.closeGrant(id); }
  private async revokePrevious(source: ConnectionIdentity): Promise<void> {
    for (const entry of this.state.grants) if (entry.status === 'approved' && sameIdentity(entry.source, source) && sameIdentity(entry.target, this.identity)) await this.revokeGrant(entry);
  }
  private async revokeGrant(entry: StoredGrant): Promise<void> {
    entry.status = 'revoked'; entry.revision += 1;
    this.closeGrant(entry.id);
    await this.emit({ kind: 'revoked', enabled: this.state.enabled, grantId: entry.id, source: entry.source, reason: 'deleted' });
  }
  private closeGrant(id: string): void { const set = this.leases.get(id); this.leases.delete(id); for (const lease of set ?? []) lease.close(); }
  private find(secret: string): StoredGrant | undefined {
    const candidate = Buffer.from(digest(secret));
    return this.state.grants.find((entry) => { const expected = Buffer.from(entry.digest); return expected.length === candidate.length && timingSafeEqual(candidate, expected); });
  }
  private pairingMatch(code: string): PairingCode | undefined {
    const candidate = Buffer.from(digest(code));
    return this.state.pairingCodes.find((entry) => { const expected = Buffer.from(entry.digest); return expected.length === candidate.length && timingSafeEqual(candidate, expected); });
  }
  private notePairingFailure(now: number): void {
    for (const entry of this.state.pairingCodes) {
      if (entry.consumed || entry.expiresAt <= now) continue;
      entry.failures += 1;
      if (entry.failures >= 5) entry.consumed = true;
    }
  }
  private markConnected(entry: StoredGrant): void {
    const now = Date.now();
    entry.lastConnectedAt = Math.max(entry.lastConnectedAt ?? now, now);
    const persistedAt = this.persistedConnectedAt.get(entry.id);
    if (persistedAt === undefined || entry.lastConnectedAt - persistedAt >= LAST_CONNECTED_AT_PERSIST_INTERVAL_MS) this.scheduleConnectionWrite();
  }
  private hasDueConnectedAt(): boolean {
    return this.state.grants.some((entry) => {
      if (entry.lastConnectedAt === undefined) return false;
      const persistedAt = this.persistedConnectedAt.get(entry.id);
      return persistedAt === undefined || entry.lastConnectedAt - persistedAt >= LAST_CONNECTED_AT_PERSIST_INTERVAL_MS;
    });
  }
  private hasUnsavedConnectedAt(): boolean {
    return this.state.grants.some((entry) => {
      const persistedAt = this.persistedConnectedAt.get(entry.id);
      return entry.lastConnectedAt !== persistedAt;
    });
  }
  private scheduleConnectionWrite(): void {
    if (this.connectionWriteScheduled) return;
    this.connectionWriteScheduled = true;
    const pending = this.queueStateWrite(false);
    void pending.then(
      () => {
        this.connectionWriteScheduled = false;
        if (this.hasDueConnectedAt()) this.scheduleConnectionWrite();
      },
      () => { this.connectionWriteScheduled = false; },
    );
  }
  private queueStateWrite(force: boolean): Promise<void> {
    const result = this.tail.then(async () => {
      if (!force && !this.hasDueConnectedAt()) return;
      await this.persistState();
    });
    this.tail = result.catch(() => undefined);
    return result;
  }
  private change<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      this.pendingChange = undefined;
      const value = await fn();
      const emitted = this.pendingChange;
      this.pendingChange = undefined;
      await this.persistState();
      this.persistedChange.fire(emitted ?? { reason: 'updated' });
      return value;
    });
    this.tail = result.catch(() => undefined); return result;
  }
  private async persistState(): Promise<void> {
    const snapshot = JSON.stringify(this.state);
    const watermarks = this.state.grants.map(({ id, lastConnectedAt }) => ({ id, lastConnectedAt }));
    await writePrivateFile(this.path, snapshot);
    this.persistedConnectedAt.clear();
    for (const watermark of watermarks) if (watermark.lastConnectedAt !== undefined) this.persistedConnectedAt.set(watermark.id, watermark.lastConnectedAt);
  }
}
