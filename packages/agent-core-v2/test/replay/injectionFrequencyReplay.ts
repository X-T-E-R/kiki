import { createHash } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import nodePath from 'node:path';
import { basename, dirname, isAbsolute, join, normalize } from 'pathe';

import { AsyncEmitter, Emitter, type Event } from '#/_base/event';
import { toDisposable, type IDisposable } from '#/_base/di/lifecycle';
import {
  analyzeInstructionCoverage,
  classifyDiscoveredChain,
  instructionKey,
  instructionVersion,
  type InstructionAliasFile,
  type InstructionDisclosure,
  type InstructionFile,
} from '#/agent/agentsMdReminder/instructionCoverage';
import { AGENTS_MD_PLAIN_NAMES, dotKikiAgentsMdPath, instructionDirectories } from '#/agent/profile/context';
import { IAgentsMdDiscoveryService } from '#/agent/agentsMdReminder/agentsMdDiscoveryService';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { capabilityDeltaParts } from '#/agent/contextInjector/capabilityDelta';
import {
  ContextAppendLoopEvent,
  ContextAppendMessage,
  type ContextApplyCompactionPayload,
} from '#/agent/contextMemory/contextEvents';
import { applyContextCompactionRecord, computeUndoCut, isFullyUndoable } from '#/agent/contextMemory/contextOps';
import { createLoopEventFold, type LoopRecordedEvent } from '#/agent/contextMemory/loopEventFold';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import type { ContextMessage, PromptOrigin } from '#/agent/contextMemory/types';
import { IAgentContextProjectorService } from '#/agent/contextProjector/contextProjector';
import { IAgentLoopService } from '#/agent/loop/loop';
import { TurnStarted } from '#/agent/loop/turnEvents';
import {
  IDynamicPromptInjection,
  ProfileDynamicSnapshot,
  dynamicPromptContent,
  dynamicPromptSnapshotHash,
} from '#/agent/profile/dynamicPrompt';
import { IAgentProfileService, type SystemPromptContext } from '#/agent/profile/profile';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { ISshConnectionGateService, sessionSshHostsKey, sshHostFingerprint } from '#/agent/ssh/sshConnectionGateService';
import { IAgentTaskService, type AgentTask, type AgentTaskInfo, type AgentTaskInfoBase, type AgentTaskKind } from '#/agent/task/task';
import type { AgentTaskSettlement, AgentTaskSettlementStatus, AgentTaskSink } from '#/agent/task/types';
import { BeforeToolExecuteEmitter } from '#/agent/toolExecutor/beforeToolExecuteEvent';
import {
  IAgentToolExecutorService,
  type MissingToolDescriber,
  type ToolCallDupType,
  type ToolCallGuard,
  type ToolExecutionResult,
  type ToolExecutorExecuteOptions,
  type UnavailableToolDescriber,
} from '#/agent/toolExecutor/toolExecutor';
import type {
  BeforeResolveToolContext,
  BeforeToolExecuteEvent,
  ToolDidExecuteContext,
  ToolExecutionOutcome,
  WillExecuteToolEvent,
} from '#/agent/toolExecutor/toolHooks';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { IAgentToolSelectService, SELECT_TOOLS_TOOL_NAME } from '#/agent/toolSelect/toolSelect';
import { resolveSshToolTarget } from '#/agent/tools/os/sshToolTarget';
import '#/agent/tools/select-tools/selectToolsTool';
import '#/features/modelSteering/modelSteeringFeature';
import '#/features/externalHooks/externalHooksFeature';
import { DEFAULT_AGENT_PROFILE_NAME } from '#/app/agentProfileCatalog/agentProfileCatalog';
import { IBuiltinAgentProfileLoader } from '#/app/agentProfileCatalog/builtinAgentProfileLoader';
import { IEventBus } from '#/app/event/eventBus';
import { advisorStatus } from '#/app/memory/memoryAdvisorTypes';
import { IMemorySelector, type MemorySelectorAnswer, type MemorySelectorCall } from '#/app/memory/memorySelector';
import type {
  MemoryEntry,
  MemoryInventory,
  MemoryJournalRecord,
  MemoryPersonaDeleteResult,
  MemoryPersonaEntry,
  MemoryStatus,
  MemoryStoreChange,
  MemoryStoreSnapshot,
} from '#/app/memory/memoryStore';
import { IMemoryStore } from '#/app/memory/memoryStore';
import type { MemoryScope } from '#/app/memory/memoryScopes';
import { INbSearchService } from '#/app/nbSearch/nbSearch';
import { IPluginExtensionPortRegistryReader } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistry';
import type { ResolvedSshConfig } from '#/app/ssh/sshConfig';
import type { SshHostRecord } from '#/app/ssh/sshHosts';
import { ISshHostService } from '#/app/ssh/sshService';
import { IAgentHookRules } from '#/features/externalHooks/agent/hookRules';
import { IExternalHooksRunnerService } from '#/features/externalHooks/app/externalHooksRunner';
import { HookRuleSchema, hookHash, type HookEvent, type HookRule, type HookRulesSnapshot } from '#/features/externalHooks/internal/rules';
import { IHookRulesSession } from '#/features/externalHooks/session/hookRules';
import { OrderedHookSlot } from '#/hooks';
import type { ContentPart, ToolCall } from '#/kosong/contract/message';
import type { HostDirEntry, HostFileStat, IHostFileSystem } from '#/os/interface/hostFileSystem';
import type { IHostProcessService } from '#/os/interface/hostProcess';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { openPinnedLogicalRead } from '#/persistence/coldSegmentLog';
import type { IFileSystemStorageService, StorageReadOptions, StorageReadRange } from '#/persistence/interface/storage';
import { wireFileAddress } from '#/persistence/logicalWireFile';
import { ISessionInstructionsProvider } from '#/session/sessionInstructions/instructionsProvider';
import { ISessionStateService } from '#/session/state/sessionState';
import { IEventDispatcher } from '#/state/eventDispatcher';
import type { ExecutableToolResult, ToolAccesses } from '#/tool/toolContract';
import { migrateWireRecord, resolveWireMigrations, type WireMigration } from '#/wire/migration/migration';
import { isWireMetadataRecord, isWireRecord, type WireRecord } from '#/wire/record';
import {
  agentService,
  appService,
  execEnvServices,
  hostEnvironmentServices,
  permissionModeServices,
  sessionService,
  testAgent,
  type TestAgentOptions,
} from '../harness';

export const PRIMARY_SESSIONS = ['afecd3f8', 'ea337cc6', '348236ce', 'c07e8e59', 'cace5efd'] as const;
export const SECONDARY_SESSIONS = ['5ddda5f2', 'b3269324', '6aa6a5a3', '7411bf92'] as const;
export const ALL_SESSIONS = [...PRIMARY_SESSIONS, ...SECONDARY_SESSIONS] as const;

export type EvidenceTier = 'exact' | 'projection-only' | 'fork' | 'unknown';

export interface GuardrailCounters {
  providerAttempts: number;
  selectorTransportAttempts: number;
  toolSideEffects: number;
  networkAttempts: number;
  readOnlyViolations: number;
}

export interface WireAuditCategoryRef {
  readonly count: number;
  readonly total_chars: number;
}

export interface WireAuditEntryRef {
  readonly session: string;
  readonly window_bytes: number;
  readonly logical_start: number;
  readonly time_span?: readonly [number, number];
  readonly n_events: number;
  readonly n_bad_lines?: number;
  readonly llm_steps: number;
  readonly user_turns?: number;
  readonly compactions: number;
  readonly total_stream_chars?: number;
  readonly inj_chars_total: number;
  readonly inj_count: number;
  readonly cat_stats?: Readonly<Record<string, WireAuditCategoryRef>>;
}

export interface ReplayWindowSpec {
  readonly sessionKey: string;
  readonly sessionPrefix: string;
  readonly group: 'primary' | 'secondary';
  readonly logicalStart: number;
  readonly windowBytes: number;
  readonly wirePath?: string;
  readonly auditRef?: WireAuditEntryRef;
}

export interface WireIntegrityReport {
  readonly wirePathLabel: string;
  readonly logicalStart: number;
  readonly windowEnd: number;
  readonly logicalSize: number | undefined;
  readonly sealed: boolean;
  readonly protocolVersion: string | undefined;
  readonly migrationsApplied: number;
  readonly windowSha256: string;
  readonly warmupLines: number;
  readonly windowLines: number;
  readonly badLines: number;
  readonly truncated: boolean;
  readonly migrationFailed: boolean;
  readonly integrityOk: boolean;
  readonly timeSpan: readonly [number | null, number | null];
  readonly issues: readonly string[];
}

export interface VariantMetrics {
  readonly count: number;
  readonly per100Steps: number;
  readonly utf16CharsTotal: number;
  readonly utf8BytesTotal: number;
  readonly avgChars: number;
  readonly p50Chars: number;
  readonly p95Chars: number;
  readonly maxChars: number;
  readonly sameStepExtra: number;
  readonly postCompactionFirstStep: number;
  readonly postCompaction5Steps: number;
  readonly humanTriggeredCount: number;
  readonly nonHumanTriggeredCount: number;
}

export interface AgentsMdNotableEvent {
  readonly step: number;
  readonly ordinal: number;
  readonly chars: number;
  readonly filesCount: number;
  readonly aliasesCount: number;
  readonly duplicateFullFiles: number;
  readonly paths: readonly string[];
}

export interface AgentsMdDomainMetrics {
  readonly count: number;
  readonly utf16CharsTotal: number;
  readonly utf8BytesTotal: number;
  readonly peakSingleStepChars: number;
  readonly peakStep: number | null;
  readonly totalFullFileBlocks: number;
  readonly totalAliasBlocks: number;
  readonly duplicateFullCount: number;
  readonly duplicateFullUniqueFiles: number;
  readonly duplicateFullChars: number;
  readonly sameBatchDuplicateContentCount: number;
  readonly postCompactionRevisitCount: number;
  readonly vetoCount: number;
  readonly vetoRetryPassCount: number;
  readonly unapprovedWritePassCount: number;
  readonly assessedWriteCount: number;
  readonly unassessedWriteCount: number;
  readonly notableEvents: readonly AgentsMdNotableEvent[];
}

export interface CompactionBoundaryEvidence {
  readonly compactionIndex: number;
  readonly step: number;
  readonly ordinal: number;
  readonly time: number | null;
  readonly tokensBefore: number | null;
  readonly tokensAfter: number | null;
  readonly strategy: string | null;
  readonly reasonCodes: readonly string[];
  readonly compactedCount: number;
  readonly nextFullRev: number | null;
  readonly nextFullStep: number | null;
  readonly nextFullChars: number | null;
  readonly deltaMsToNextFull: number | null;
  readonly activeBackgroundTasks: number;
}

export interface MemorySnapshotTraceEntry {
  readonly step: number;
  readonly ordinal: number;
  readonly time: number | null;
  readonly revision: number | null;
  readonly previousRevision: number | null;
  readonly isFull: boolean;
  readonly isMemOnly: boolean;
  readonly chars: number;
  readonly generation: string | null;
  readonly referenceIds: readonly string[];
  readonly completeReferenceIds: readonly string[];
  readonly reusedUnitIds: readonly string[];
  readonly uses: Readonly<Record<string, string>>;
}

export interface MemoryDomainMetrics {
  readonly runtimeSnapshotFullCount: number;
  readonly runtimeSnapshotFullChars: number;
  readonly runtimeSnapshotIncCount: number;
  readonly runtimeSnapshotMemOnlyCount: number;
  readonly runtimeSnapshotMemOnlyChars: number;
  readonly adjacentMemOnlyPairs: number;
  readonly sameStepMultiEmitCount: number;
  readonly abaTripleCount: number;
  readonly semanticEquivalentRepeatCount: number;
  readonly reusedCompleteUnitEvents: number;
  readonly useTagCounts: Readonly<Record<string, number>>;
  readonly memoryAuthorityCount: number;
  readonly compactionBoundaries: readonly CompactionBoundaryEvidence[];
  readonly notableSnapshots: readonly MemorySnapshotTraceEntry[];
}

export interface E5SectionStat {
  readonly count: number;
  readonly chars: number;
  readonly bytes: number;
  readonly coldCount: number;
  readonly activeCount: number;
  readonly unknownCount: number;
}

export interface E5DomainMetrics {
  readonly messageCount: number;
  readonly sectionEmitCount: number;
  readonly utf16CharsTotal: number;
  readonly utf8BytesTotal: number;
  readonly bySection: Readonly<Record<string, E5SectionStat>>;
  readonly coldNormalBroadcastCount: number;
  readonly activationLagMaxSteps: number | null;
}

export interface SteeringDomainMetrics {
  readonly count: number;
  readonly utf16CharsTotal: number;
  readonly exactDuplicateCount: number;
  readonly sameStepExtra: number;
  readonly byOrigin: Readonly<Record<string, number>>;
  readonly byBindingKey: Readonly<Record<string, number>>;
}

export interface SshDomainMetrics {
  readonly count: number;
  readonly utf16CharsTotal: number;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly sameIdReplacementCount: number;
  readonly unknownEnvironmentLines: number;
  readonly probedEnvironmentLines: number;
}

export interface HookRuleStat {
  readonly count: number;
  readonly chars: number;
  readonly sameLogicalStepDupCount: number;
  readonly contentHashRepeatCount: number;
}

export interface HookDomainMetrics {
  readonly count: number;
  readonly utf16CharsTotal: number;
  readonly byRule: Readonly<Record<string, HookRuleStat>>;
  readonly stopHookTriggerCount: number;
}

export interface BackgroundTaskDomainMetrics {
  readonly count: number;
  readonly utf16CharsTotal: number;
  readonly activeAtCompactionCount: number;
}

export interface TrackMetrics {
  readonly track: 'O' | 'B';
  readonly loopSteps: number;
  readonly logicalSteps: number;
  readonly retryAttempts: number;
  readonly compactions: number;
  readonly undos: number;
  readonly turnOriginCounts: Readonly<Record<string, number>>;
  readonly totalInjections: number;
  readonly totalInjectionsUtf16Chars: number;
  readonly totalInjectionsCodePoints: number;
  readonly totalInjectionsUtf8Bytes: number;
  readonly projectedInjectionMessages: number | null;
  readonly dynamicSnapshotRecordCount: number;
  readonly stopHookTriggerCount: number;
  readonly byVariant: Readonly<Record<string, VariantMetrics>>;
  readonly capabilityDeltaParts: Readonly<Record<string, VariantMetrics>>;
  readonly agentsMd: AgentsMdDomainMetrics;
  readonly memory: MemoryDomainMetrics;
  readonly e5: E5DomainMetrics;
  readonly steering: SteeringDomainMetrics;
  readonly ssh: SshDomainMetrics;
  readonly hooks: HookDomainMetrics;
  readonly backgroundTasks: BackgroundTaskDomainMetrics;
}

export interface DomainEvidenceRecord {
  readonly domain: string;
  readonly evidenceTier: EvidenceTier;
  readonly inputGaps: readonly string[];
  readonly notes?: string;
}

export interface AuditCrossCheck {
  readonly auditEvents: number;
  readonly observedEvents: number;
  readonly auditLoopSteps: number;
  readonly observedLoopSteps: number;
  readonly auditCompactions: number;
  readonly observedCompactions: number;
  readonly auditInjections: number;
  readonly observedInjections: number;
  readonly auditInjectionChars: number;
  readonly observedInjectionChars: number;
  readonly observedInjectionCodePoints: number;
  readonly auditAgentsMdChars: number | null;
  readonly observedAgentsMdChars: number;
  readonly matchesAudit: boolean;
}

export interface FixedTrajectoryPressureSummary {
  readonly metrics: TrackMetrics;
  readonly vetoForks: number;
  readonly vetoRetryChecked: number;
  readonly vetoRetryPassed: number;
}

export interface SessionReplayResult {
  readonly sessionKey: string;
  readonly sessionPrefix: string;
  readonly group: 'primary' | 'secondary';
  readonly headCommit?: string;
  readonly integrity: WireIntegrityReport;
  readonly guardrails: GuardrailCounters;
  readonly auditCrossCheck?: AuditCrossCheck;
  readonly trackO: TrackMetrics;
  readonly trackOCommonPrefix?: TrackMetrics;
  readonly trackB: TrackMetrics;
  readonly fixedTrajectoryPressure?: FixedTrajectoryPressureSummary;
  readonly domainEvidence: readonly DomainEvidenceRecord[];
  readonly divergenceSummary: {
    readonly vetoForks: number;
    readonly stoppedAtVeto: boolean;
    readonly vetoRetryChecked: number;
    readonly vetoRetryPassed: number;
    readonly compactionAnchorRemaps: number;
    readonly firstDivergenceStep: number | null;
    readonly firstDivergenceOrdinal: number | null;
    readonly obVariantDeltas: Readonly<Record<string, { readonly oCount: number; readonly bCount: number; readonly oChars: number; readonly bChars: number }>>;
  };
  readonly finalHistoryMessages?: readonly ContextMessage[];
  readonly summaryDigest: string;
}

export interface ReplaySuiteReport {
  readonly schemaVersion: 2;
  readonly headCommit: string;
  readonly sessionsRootLabel: string;
  readonly sessionsCount: number;
  readonly primaryCount: number;
  readonly secondaryCount: number;
  readonly deterministicVerified: boolean;
  readonly deterministicScope: 'all' | 'subset' | 'none';
  readonly deterministicVerifiedSessions: readonly string[];
  readonly totalsO: {
    readonly loopSteps: number;
    readonly compactions: number;
    readonly totalInjections: number;
    readonly totalInjectionsUtf16Chars: number;
    readonly totalInjectionsUtf8Bytes: number;
    readonly agentsMdCount: number;
    readonly agentsMdChars: number;
    readonly agentsMdSharePct: number;
    readonly runtimeSnapshotFullCount: number;
    readonly runtimeSnapshotMemOnlyCount: number;
    readonly e5Count: number;
    readonly steeringCount: number;
    readonly sshCount: number;
    readonly hookRuleCount: number;
    readonly backgroundTaskStatusCount: number;
  };
  readonly totalsOCommonPrefix: {
    readonly loopSteps: number;
    readonly compactions: number;
    readonly totalInjections: number;
    readonly totalInjectionsUtf16Chars: number;
    readonly totalInjectionsUtf8Bytes: number;
    readonly agentsMdCount: number;
    readonly agentsMdChars: number;
    readonly agentsMdSharePct: number;
    readonly runtimeSnapshotFullCount: number;
    readonly runtimeSnapshotMemOnlyCount: number;
    readonly e5Count: number;
    readonly steeringCount: number;
    readonly sshCount: number;
    readonly hookRuleCount: number;
    readonly backgroundTaskStatusCount: number;
  };
  readonly totalsB: {
    readonly loopSteps: number;
    readonly compactions: number;
    readonly totalInjections: number;
    readonly totalInjectionsUtf16Chars: number;
    readonly totalInjectionsUtf8Bytes: number;
    readonly agentsMdCount: number;
    readonly agentsMdChars: number;
    readonly agentsMdSharePct: number;
    readonly runtimeSnapshotFullCount: number;
    readonly runtimeSnapshotMemOnlyCount: number;
    readonly e5Count: number;
    readonly steeringCount: number;
    readonly sshCount: number;
    readonly hookRuleCount: number;
    readonly backgroundTaskStatusCount: number;
    readonly vetoForks: number;
    readonly stoppedAtVetoCount: number;
    readonly vetoRetryChecked: number;
    readonly vetoRetryPassed: number;
    readonly unapprovedWritePassCount: number;
    readonly assessedWriteCount: number;
    readonly unassessedWriteCount: number;
  };
  readonly totalsFixedTrajectoryPressure?: {
    readonly loopSteps: number;
    readonly compactions: number;
    readonly totalInjections: number;
    readonly totalInjectionsUtf16Chars: number;
    readonly totalInjectionsUtf8Bytes: number;
    readonly agentsMdCount: number;
    readonly agentsMdChars: number;
    readonly agentsMdSharePct: number;
    readonly runtimeSnapshotFullCount: number;
    readonly runtimeSnapshotMemOnlyCount: number;
    readonly e5Count: number;
    readonly steeringCount: number;
    readonly sshCount: number;
    readonly hookRuleCount: number;
    readonly backgroundTaskStatusCount: number;
    readonly vetoForks: number;
    readonly vetoRetryChecked: number;
    readonly vetoRetryPassed: number;
    readonly unapprovedWritePassCount: number;
    readonly assessedWriteCount: number;
    readonly unassessedWriteCount: number;
  };
  readonly guardrailsTotal: GuardrailCounters;
  readonly sessions: readonly SessionReplayResult[];
}

export interface NormalizedWireRecord {
  readonly ordinal: number;
  readonly byteStart: number;
  readonly byteEnd: number;
  readonly inWindow: boolean;
  readonly record: WireRecord;
}

export interface WarmupStateSnapshot {
  readonly initialContextMessages: readonly ContextMessage[];
  readonly initialDynamicSnapshot: { readonly enabled: boolean; readonly revision: number; readonly context: SystemPromptContext; readonly content: string; readonly hash: string } | undefined;
  readonly initialWorkspaceCwd: string;
  readonly initialPathClass: 'posix' | 'win32';
  readonly initialHistoricalFiles: ReadonlyMap<string, string>;
  readonly initialSshDisclosures: Readonly<Record<string, string>>;
  readonly initialPluginSections: Readonly<Record<string, { readonly body: string; readonly hostTopology: boolean }>>;
  readonly initialHookRules: readonly HookRule[];
  readonly initialSteeringText: string | undefined;
  readonly initialNbSearch: { readonly search?: string; readonly fetch?: string };
  readonly initialActiveTasks: ReadonlyMap<string, AgentTaskInfo>;
  readonly initialCalledTools: ReadonlySet<string>;
  readonly initialTurnId: number;
  readonly initialTurnOrigin: PromptOrigin | undefined;
  readonly initialRootInstructionFiles: readonly InstructionFile[];
  readonly initialRootAgentsMdText: string;
}

export interface NormalizedWireWindow {
  readonly spec: ReplayWindowSpec;
  readonly integrity: WireIntegrityReport;
  readonly warmup: WarmupStateSnapshot;
  readonly windowRecords: readonly NormalizedWireRecord[];
}

interface VariantAccumulator {
  count: number;
  charsList: number[];
  utf16CharsTotal: number;
  utf8BytesTotal: number;
  maxChars: number;
  sameStepExtra: number;
  postCompactionFirstStep: number;
  postCompaction5Steps: number;
  humanTriggeredCount: number;
  nonHumanTriggeredCount: number;
  lastStepSeen: number;
}

interface ParsedAgentsMdBlock {
  readonly sourcePath: string;
  readonly runtimeId: string;
  readonly scope: string;
  readonly body: string;
  readonly isAlias: boolean;
}

interface ParsedSshEntry {
  readonly id: string;
  readonly line: string;
  readonly record: SshHostRecord;
  readonly target: ResolvedSshConfig;
  readonly environment: string | undefined;
  readonly fingerprint: string;
}

const WARMUP_NEEDED_TYPES = new Set([
  'metadata',
  'context.append_message',
  'context.append_loop_event',
  'context.apply_compaction',
  'context.undo',
  'context.clear',
  'branch.base',
  'agent.model_switch',
  'external.text',
  'profile.bind',
  'profile.dynamic_snapshot',
  'runtime.set_binding',
  'task.started',
  'task.terminated',
  'hook.rules.configured',
  'turn.prompt',
  'turn.ended',
]);

function createEmptyGuardrails(): GuardrailCounters {
  return {
    providerAttempts: 0,
    selectorTransportAttempts: 0,
    toolSideEffects: 0,
    networkAttempts: 0,
    readOnlyViolations: 0,
  };
}

function assertGuardrailsZero(guardrails: GuardrailCounters, context: string): void {
  if (
    guardrails.providerAttempts !== 0 ||
    guardrails.selectorTransportAttempts !== 0 ||
    guardrails.toolSideEffects !== 0 ||
    guardrails.networkAttempts !== 0 ||
    guardrails.readOnlyViolations !== 0
  ) {
    throw new Error(
      `Replay guardrail violated (${context}): ${JSON.stringify(guardrails)}`,
    );
  }
}

function messageText(message: ContextMessage): string {
  const parts: string[] = [];
  for (const part of message.content) {
    if (part.type === 'text') parts.push(part.text);
  }
  return parts.join('\n');
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx]!;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function isHumanOrigin(origin: PromptOrigin | undefined): boolean {
  if (origin === undefined) return false;
  if (origin.kind === 'user') return true;
  if (origin.kind === 'plugin_command') return true;
  if (origin.kind === 'skill_activation' && origin.trigger === 'user-slash') return true;
  if (origin.kind === 'merged') return origin.origins.some(isHumanOrigin);
  return false;
}

function unwrapSystemReminder(text: string): string {
  const match = /^<system-reminder>\r?\n?([\s\S]*?)\r?\n?<\/system-reminder>$/.exec(text.trim());
  return match === null ? text : match[1]!;
}

function detectRecordTypeFast(line: string): string | undefined {
  const match = /^\s*\{\s*"type"\s*:\s*"([^"]+)"/.exec(line);
  if (match !== null) return match[1];
  const anyMatch = /"type"\s*:\s*"([^"]+)"/.exec(line);
  return anyMatch?.[1];
}

function parseAgentsMdBlocks(text: string): readonly ParsedAgentsMdBlock[] {
  const unwrapped = unwrapSystemReminder(text);
  const blocks: ParsedAgentsMdBlock[] = [];
  const headerRe = /<!-- From: ([^\n]+) -->\r?\n(?:Host: ([^;\n]+); scope: ([^\n]+)\r?\n)?/g;
  const matches: Array<{ index: number; end: number; sourcePath: string; runtimeId: string; scope: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = headerRe.exec(unwrapped)) !== null) {
    const sourcePath = m[1]!.trim();
    const rawRuntime = m[2]?.trim();
    const runtimeId = rawRuntime !== undefined && rawRuntime.length > 0 ? rawRuntime : 'local';
    const rawScope = m[3]?.trim();
    const parent = dirname(sourcePath);
    const scope = rawScope ?? (basename(parent).toLowerCase() === '.kiki' ? dirname(parent) : parent);
    matches.push({ index: m.index, end: m.index + m[0].length, sourcePath, runtimeId, scope });
  }
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i]!;
    const nextStart = i + 1 < matches.length ? matches[i + 1]!.index : unwrapped.length;
    const body = unwrapped.slice(cur.end, nextStart).trimEnd();
    const isAlias = body.startsWith('(Identical to ') && body.includes('already in context above');
    blocks.push({ sourcePath: cur.sourcePath, runtimeId: cur.runtimeId, scope: cur.scope, body, isAlias });
  }
  return blocks;
}

function parseSshDisclosure(disclosure: unknown): readonly ParsedSshEntry[] {
  if (disclosure === null || typeof disclosure !== 'object' || Array.isArray(disclosure)) return [];
  const out: ParsedSshEntry[] = [];
  for (const [id, raw] of Object.entries(disclosure as Record<string, unknown>)) {
    if (typeof raw !== 'string') continue;
    const sep = raw.lastIndexOf('\n');
    if (sep <= 0) continue;
    const line = raw.slice(0, sep);
    const fingerprint = raw.slice(sep + 1);
    try {
      const parsed = JSON.parse(fingerprint) as { record?: SshHostRecord; target?: ResolvedSshConfig };
      if (parsed.record === undefined || parsed.target === undefined) continue;
      const platIdx = line.indexOf(', platform: ');
      let environment: string | undefined;
      if (platIdx >= 0) {
        const afterPlat = line.slice(platIdx);
        const rootsIdx = afterPlat.indexOf(', roots: ');
        const dotIdx = afterPlat.indexOf(' · ');
        const endCandidates = [rootsIdx, dotIdx].filter((v) => v > 0);
        const envSlice = endCandidates.length > 0 ? afterPlat.slice(0, Math.min(...endCandidates)) : afterPlat;
        if (!envSlice.includes('not yet probed')) environment = envSlice;
      }
      out.push({ id, line, record: parsed.record, target: parsed.target, environment, fingerprint });
    } catch {
      continue;
    }
  }
  return out;
}

function parseMemoryWorksetDetails(text: string): {
  readonly generation: string | null;
  readonly reusedUnitIds: readonly string[];
  readonly uses: Readonly<Record<string, string>>;
} {
  const genMatch = /<memory-workset generation=([^>\s]+)>/.exec(text);
  const generation = genMatch?.[1] ?? null;
  const uses: Record<string, string> = {};
  const reusedUnitIds: string[] = [];
  const fullUnitRe = /^\[(m_[a-zA-Z0-9_]+)\] [^\n]*\[full;[^\]]*\]/gm;
  let m: RegExpExecArray | null;
  while ((m = fullUnitRe.exec(text)) !== null) {
    const id = m[1]!;
    const useMatch = /;\s*use=([a-zA-Z0-9_-]+)/.exec(m[0]);
    uses[id] = useMatch?.[1] ?? 'none';
  }
  const reuseIdx = text.indexOf('Reused complete units from earlier history');
  if (reuseIdx >= 0) {
    const tail = text.slice(reuseIdx);
    const lineRe = /^- (\{[^\n]+\})/gm;
    let rm: RegExpExecArray | null;
    while ((rm = lineRe.exec(tail)) !== null) {
      try {
        const obj = JSON.parse(rm[1]!) as { id?: string; use?: string };
        if (typeof obj.id === 'string') {
          reusedUnitIds.push(obj.id);
          uses[obj.id] = typeof obj.use === 'string' ? obj.use : 'none';
        }
      } catch {
        continue;
      }
    }
  }
  return { generation, reusedUnitIds, uses };
}

function parseE5BlocksFromText(text: string): Readonly<Record<string, { readonly body: string; readonly hostTopology: boolean }>> {
  const out: Record<string, { body: string; hostTopology: boolean }> = {};
  const re = /<plugin_prompt_section plugin="([^"]+)" section="([^"]+)">\r?\n?([\s\S]*?)\r?\n?<\/plugin_prompt_section>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out[`${m[1]}/${m[2]}`] = { body: m[3]!.trim(), hostTopology: true };
  }
  return out;
}

function extractPluginNamespaceFromTool(toolName: string): string | undefined {
  if (toolName.startsWith('plugin__')) {
    const rest = toolName.slice('plugin__'.length);
    const sep = rest.indexOf('__');
    if (sep > 0) return `plugin:${rest.slice(0, sep).replaceAll('_', '-')}`;
  }
  if (toolName.startsWith('mcp__plugin-')) {
    const rest = toolName.slice('mcp__plugin-'.length);
    const sep = rest.indexOf('_');
    if (sep > 0) return `plugin:${rest.slice(0, sep)}`;
  }
  return undefined;
}

function extractSelectToolsNamespaces(args: unknown): readonly string[] {
  if (args === null || typeof args !== 'object') return [];
  const obj = args as Record<string, unknown>;
  const namespaces = new Set<string>();
  if (typeof obj['namespace'] === 'string' && obj['namespace'].startsWith('plugin:')) {
    namespaces.add(obj['namespace']);
  }
  if (Array.isArray(obj['names'])) {
    for (const item of obj['names']) {
      if (typeof item !== 'string') continue;
      const ns = extractPluginNamespaceFromTool(item);
      if (ns !== undefined) namespaces.add(ns);
    }
  }
  return [...namespaces];
}

function isWriteToolName(name: string): boolean {
  return name === 'Write' || name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit';
}

function resolveReplayToolTarget(args: unknown): { readonly host?: string; readonly path?: string } {
  if (args === null || typeof args !== 'object') return {};
  const rec = args as Record<string, unknown>;
  const rawHost = typeof rec['host'] === 'string' && rec['host'].length > 0 ? rec['host'] : undefined;
  const rawPath =
    typeof rec['path'] === 'string' && rec['path'].length > 0
      ? rec['path']
      : typeof rec['file_path'] === 'string' && rec['file_path'].length > 0
        ? rec['file_path']
        : undefined;
  if (rawPath !== undefined && rawPath.startsWith('ssh://')) {
    try {
      return resolveSshToolTarget(rawHost, rawPath);
    } catch {
      return { host: rawHost, path: rawPath };
    }
  }
  return { host: rawHost, path: rawPath };
}

function inferToolAccesses(name: string, args: unknown, cwd: string): ToolAccesses {
  if (args === null || typeof args !== 'object') return [];
  const target = resolveReplayToolTarget(args);
  const pathArg = target.path;
  const resolvePath = (p: string) => (isAbsolute(p) ? normalize(p) : normalize(join(cwd, p)));
  const out: ToolAccesses[number][] = [];
  if (name === 'Read' || name === 'ReadMediaFile') {
    if (pathArg !== undefined) out.push({ kind: 'file', path: resolvePath(pathArg), operation: 'read' });
  } else if (isWriteToolName(name)) {
    if (pathArg !== undefined) out.push({ kind: 'file', path: resolvePath(pathArg), operation: 'write' });
  } else if (name === 'Grep' || name === 'Glob') {
    const dir = pathArg !== undefined ? resolvePath(pathArg) : normalize(cwd);
    out.push({ kind: 'file', path: dir, operation: 'read' });
  }
  return out;
}

function normalizePathKey(p: string, pathClass: 'posix' | 'win32'): string {
  const n = normalize(p);
  return pathClass === 'win32' ? n.toLowerCase() : n;
}

/** Resolves a unique `wd_*\/session_<prefix>*\/agents\/main\/wire.jsonl` file under a read-only sessions root. */
export async function resolveUniqueSessionWirePath(
  sessionsRoot: string,
  sessionPrefix: string,
): Promise<string> {
  const wdEntries = await readdir(sessionsRoot, { withFileTypes: true });
  const matches: string[] = [];
  const targetPrefix = sessionPrefix.startsWith('session_') ? sessionPrefix : `session_${sessionPrefix}`;
  for (const wd of wdEntries) {
    if (!wd.isDirectory() || !wd.name.startsWith('wd_')) continue;
    const wdPath = join(sessionsRoot, wd.name);
    const sessionEntries = await readdir(wdPath, { withFileTypes: true });
    for (const s of sessionEntries) {
      if (!s.isDirectory() || !s.name.startsWith(targetPrefix)) continue;
      const candidate = join(wdPath, s.name, 'agents', 'main', 'wire.jsonl');
      try {
        const info = await stat(candidate);
        if (info.isFile()) matches.push(candidate);
      } catch {
        continue;
      }
    }
  }
  if (matches.length !== 1) {
    throw new Error(`Expected unique wire.jsonl for prefix "${sessionPrefix}" under "${sessionsRoot}", found ${matches.length}`);
  }
  return matches[0]!;
}

/** Wraps FileStorageService in a strict read-only adapter that forbids all mutations and lock files. */
export function createStrictReadOnlyStorage(
  baseDir: string,
  guardrails: GuardrailCounters,
): IFileSystemStorageService {
  const inner = new FileStorageService(baseDir, undefined, undefined, false);
  const rejectWrite = (op: string): never => {
    guardrails.readOnlyViolations += 1;
    throw new Error(`Strict read-only storage blocked ${op}`);
  };
  return {
    _serviceBrand: undefined,
    read: (scope: string, key: string, options?: StorageReadOptions) =>
      inner.read(scope, key, { ...options, recoverMissing: false }),
    readStream: (scope: string, key: string, range?: StorageReadRange, options?: StorageReadOptions) =>
      inner.readStream(scope, key, range, options),
    write: async () => rejectWrite('write'),
    writeStream: async () => rejectWrite('writeStream'),
    append: async () => rejectWrite('append'),
    acquireLock: async () => rejectWrite('acquireLock'),
    list: (scope: string, prefix?: string) => inner.list(scope, prefix),
    delete: async () => rejectWrite('delete'),
    moveDirectory: async () => rejectWrite('moveDirectory'),
    size: (scope: string, key: string) => inner.size(scope, key),
    mtime: (scope: string, key: string) => inner.mtime(scope, key),
    statMeta: (scope: string, key: string) => inner.statMeta(scope, key),
    stat: (scope: string, key: string) => inner.stat(scope, key),
    pathFor: () => undefined,
    flush: async () => {},
    close: () => inner.close(),
  };
}

/** Executes a callback while blocking outbound network APIs and counting any blocked attempt. */
export async function withZeroExternalGuard<T>(
  guardrails: GuardrailCounters,
  run: () => Promise<T>,
): Promise<T> {
  const origFetch = globalThis.fetch;
  const origHttpRequest = http.request;
  const origHttpGet = http.get;
  const origHttpsRequest = https.request;
  const origHttpsGet = https.get;
  const origNetConnect = net.connect;
  const origNetCreateConnection = net.createConnection;
  const origTlsConnect = tls.connect;

  const blockNetwork = (channel: string): never => {
    guardrails.networkAttempts += 1;
    throw new Error(`Zero-external replay guardrail blocked network attempt via ${channel}`);
  };

  globalThis.fetch = (() => blockNetwork('globalThis.fetch')) as typeof globalThis.fetch;
  http.request = (() => blockNetwork('http.request')) as typeof http.request;
  http.get = (() => blockNetwork('http.get')) as typeof http.get;
  https.request = (() => blockNetwork('https.request')) as typeof https.request;
  https.get = (() => blockNetwork('https.get')) as typeof https.get;
  net.connect = (() => blockNetwork('net.connect')) as typeof net.connect;
  net.createConnection = (() => blockNetwork('net.createConnection')) as typeof net.createConnection;
  tls.connect = (() => blockNetwork('tls.connect')) as typeof tls.connect;

  try {
    return await run();
  } finally {
    globalThis.fetch = origFetch;
    http.request = origHttpRequest;
    http.get = origHttpGet;
    https.request = origHttpsRequest;
    https.get = origHttpsGet;
    net.connect = origNetConnect;
    net.createConnection = origNetCreateConnection;
    tls.connect = origTlsConnect;
  }
}

class HistoryAccumulator {
  messages: ContextMessage[] = [];
  private readonly fold = createLoopEventFold({
    openAssistant: (_time, source) => {
      this.messages.push({ role: 'assistant', content: [], toolCalls: [], source });
    },
    appendOpenContent: (part) => {
      const open = this.messages.at(-1);
      if (open === undefined || open.role !== 'assistant') return;
      this.messages[this.messages.length - 1] = { ...open, content: [...open.content, part] };
    },
    appendOpenToolCall: (call, source) => {
      const open = this.messages.at(-1);
      if (open === undefined || open.role !== 'assistant') return;
      const toolCallSources = source === undefined ? open.toolCallSources : { ...open.toolCallSources, [call.id]: source };
      this.messages[this.messages.length - 1] = { ...open, toolCalls: [...open.toolCalls, call], toolCallSources };
    },
    dropOpenAssistant: () => {
      if (this.messages.at(-1)?.role === 'assistant') this.messages.pop();
    },
    sealOpenAssistant: (search) => {
      const open = this.messages.at(-1);
      if (open !== undefined && open.role === 'assistant' && search !== undefined) {
        this.messages[this.messages.length - 1] = { ...open, responsesHostedSearch: search };
      }
    },
    pushToolMessage: (message, _time, source) => {
      this.messages.push(source === undefined ? message : { ...message, source });
    },
    pushMessage: (message) => {
      this.messages.push(message);
    },
  });

  applyRecord(record: WireRecord): void {
    const time = typeof record.time === 'number' ? record.time : undefined;
    if (record.type === 'context.append_message') {
      const msg = record['message'] as ContextMessage | undefined;
      if (msg !== undefined) this.fold.appendMessage(msg, time);
      return;
    }
    if (record.type === 'context.append_loop_event') {
      const event = record['event'] as LoopRecordedEvent | undefined;
      if (event !== undefined) this.fold.loopEvent(event, time);
      return;
    }
    if (record.type === 'context.apply_compaction') {
      const payload = record as unknown as ContextApplyCompactionPayload;
      this.fold.settle(time);
      this.messages = [...applyContextCompactionRecord(this.messages, payload)];
      this.fold.reset();
      return;
    }
    if (record.type === 'context.undo') {
      const count = typeof record['count'] === 'number' ? record['count'] : 0;
      if (count > 0) {
        this.fold.settle(time);
        const cut = computeUndoCut(this.messages, count);
        if (isFullyUndoable(cut, count)) {
          this.messages = this.messages.slice(0, cut.cutIndex);
          this.fold.reset();
        }
      }
      return;
    }
    if (record.type === 'context.clear') {
      this.messages = [];
      this.fold.reset();
      return;
    }
    if (record.type === 'agent.model_switch') {
      const next = record['context'] as readonly ContextMessage[] | undefined;
      if (Array.isArray(next)) {
        this.messages = [...next];
        this.fold.reset();
      }
      return;
    }
    if (record.type === 'external.text') {
      const text = typeof record['text'] === 'string' ? record['text'] : '';
      this.fold.appendMessage({ role: 'user', content: [{ type: 'text', text }], toolCalls: [], origin: { kind: 'unknown' } }, time);
    }
  }
}

/** Streams a pinned logical wire from byte 0 to `logicalStart + windowBytes`, warming up pre-window state and capturing window records. */
export async function readPinnedWireWindow(
  spec: ReplayWindowSpec,
  guardrails: GuardrailCounters,
): Promise<NormalizedWireWindow> {
  if (spec.wirePath === undefined) {
    throw new Error(`ReplayWindowSpec for ${spec.sessionKey} requires wirePath`);
  }
  const addr = wireFileAddress(spec.wirePath);
  const roStorage = createStrictReadOnlyStorage(addr.baseDir, guardrails);
  const windowEnd = spec.logicalStart + spec.windowBytes;
  const issues: string[] = [];
  let logicalSize: number | undefined;
  let sealed = false;
  let protocolVersion: string | undefined;
  let migrations: readonly WireMigration[] = [];
  let migrationsApplied = 0;
  let migrationFailed = false;
  let truncated = false;
  let warmupLines = 0;
  let windowLines = 0;
  let badLines = 0;
  let firstWindowTime: number | null = null;
  let lastWindowTime: number | null = null;

  const sha = createHash('sha256');
  const warmupHistory = new HistoryAccumulator();
  const historicalFiles = new Map<string, string>();
  const sshDisclosures: Record<string, string> = {};
  const pluginSections: Record<string, { body: string; hostTopology: boolean }> = {};
  const hookRulesById = new Map<string, HookRule>();
  let steeringText: string | undefined;
  let nbSearch: { search?: string; fetch?: string } = {};
  const activeTasks = new Map<string, AgentTaskInfo>();
  const calledTools = new Set<string>();
  let dynamicSnapshot: WarmupStateSnapshot['initialDynamicSnapshot'];
  let workspaceCwd = '/workspace';
  let pathClass: 'posix' | 'win32' = 'posix';
  let turnId = 0;
  let turnOrigin: PromptOrigin | undefined;
  let rootInstructionFiles: readonly InstructionFile[] = [];
  let rootAgentsMdText = '';
  const windowRecords: NormalizedWireRecord[] = [];
  let ordinal = 0;

  const absorbWarmupFacts = (record: WireRecord): void => {
    warmupHistory.applyRecord(record);
    if (record.type === 'profile.dynamic_snapshot') {
      const ctx = record['context'] as SystemPromptContext | undefined;
      if (ctx !== undefined) {
        const content = typeof record['content'] === 'string' ? record['content'] : dynamicPromptContent(ctx);
        const hash = typeof record['hash'] === 'string' ? record['hash'] : dynamicPromptSnapshotHash(ctx);
        dynamicSnapshot = {
          enabled: record['enabled'] === true,
          revision: typeof record['revision'] === 'number' ? record['revision'] : 1,
          context: ctx,
          content,
          hash,
        };
        if (typeof ctx.cwd === 'string' && ctx.cwd.length > 0 && !ctx.cwd.startsWith('See ')) {
          workspaceCwd = ctx.cwd;
          pathClass = /^[A-Za-z]:[\\/]/.test(ctx.cwd) ? 'win32' : 'posix';
        }
        if (Array.isArray(ctx.agentsMdFiles)) {
          rootInstructionFiles = ctx.agentsMdFiles;
        }
        if (typeof ctx.agentsMd === 'string' && ctx.agentsMd.includes('<!-- From: ')) {
          rootAgentsMdText = ctx.agentsMd;
          for (const block of parseAgentsMdBlocks(ctx.agentsMd)) {
            if (!block.isAlias) historicalFiles.set(normalize(block.sourcePath), block.body);
          }
        }
      }
      return;
    }
    if (record.type === 'turn.prompt') {
      if (typeof record['turnId'] === 'number') turnId = record['turnId'];
      if (record['origin'] !== undefined) turnOrigin = record['origin'] as PromptOrigin;
      return;
    }
    if (record.type === 'task.started') {
      const info = record['info'] as AgentTaskInfo | undefined;
      if (info !== undefined && typeof info.taskId === 'string') activeTasks.set(info.taskId, info);
      return;
    }
    if (record.type === 'task.terminated') {
      const info = record['info'] as AgentTaskInfo | undefined;
      if (info !== undefined && typeof info.taskId === 'string') activeTasks.delete(info.taskId);
      return;
    }
    if (record.type === 'context.append_loop_event') {
      const ev = record['event'] as LoopRecordedEvent | undefined;
      if (ev?.type === 'tool.call') calledTools.add(ev.name);
      return;
    }
    if (record.type === 'context.append_message') {
      const msg = record['message'] as ContextMessage | undefined;
      if (msg?.origin?.kind !== 'injection') return;
      const variant = msg.origin.variant;
      const text = messageText(msg);
      if (variant === 'agents_md') {
        for (const block of parseAgentsMdBlocks(text)) {
          if (!block.isAlias) historicalFiles.set(normalize(block.sourcePath), block.body);
        }
      } else if (variant === 'ssh_hosts' && msg.origin.disclosure !== undefined && typeof msg.origin.disclosure === 'object') {
        for (const key of Object.keys(sshDisclosures)) delete sshDisclosures[key];
        for (const [k, v] of Object.entries(msg.origin.disclosure as Record<string, unknown>)) {
          if (typeof v === 'string') sshDisclosures[k] = v;
        }
      } else if (variant === 'plugin_prompt_sections' && msg.origin.disclosure !== undefined && typeof msg.origin.disclosure === 'object') {
        for (const key of Object.keys(pluginSections)) delete pluginSections[key];
        for (const [k, v] of Object.entries(msg.origin.disclosure as Record<string, unknown>)) {
          if (v !== null && typeof v === 'object' && typeof (v as { body?: unknown }).body === 'string') {
            pluginSections[k] = {
              body: (v as { body: string }).body,
              hostTopology: (v as { hostTopology?: boolean }).hostTopology !== false,
            };
          }
        }
      } else if (variant === 'model_steering') {
        steeringText = unwrapSystemReminder(text);
      } else if (variant === 'capability_delta') {
        for (const part of capabilityDeltaParts(msg)) {
          if (part.variant === 'nb_search_capabilities' && part.disclosure !== undefined && typeof part.disclosure === 'object') {
            const d = part.disclosure as { search?: string; fetch?: string };
            nbSearch = { search: d.search, fetch: d.fetch };
          }
        }
      } else if (variant.startsWith('hook_rule/')) {
        const d = msg.origin.disclosure as { hookId?: string; eventId?: string } | undefined;
        const hookId = d?.hookId ?? variant.slice('hook_rule/'.length);
        const shortId = hookId.includes('/') ? hookId.slice(hookId.indexOf('/') + 1) : hookId;
        const body = unwrapSystemReminder(text).replace(/^Hook guidance \([^)]+\):\r?\n/, '').trim();
        const eventName = d?.eventId?.startsWith('prompt/') ? 'prompt.submit' : 'step.before';
        const parsed = HookRuleSchema.safeParse({
          id: shortId,
          event: eventName,
          action: { type: 'inject', text: body || 'Hook guidance.' },
        });
        if (parsed.success) hookRulesById.set(hookId, parsed.data);
      }
    }
  };

  const pinned = await openPinnedLogicalRead(roStorage, addr.scope, addr.key);
  try {
    logicalSize = pinned.size;
    sealed = pinned.sealed;
    if (logicalSize === undefined) {
      truncated = true;
      issues.push('missing_logical_size');
    } else if (logicalSize < windowEnd) {
      truncated = true;
      issues.push(`logical_size_shorter_than_window:${logicalSize}<${windowEnd}`);
    }
    const readEnd = logicalSize === undefined ? windowEnd : Math.min(logicalSize, windowEnd);
    let offset = 0;
    let carry = Buffer.alloc(0);

    for await (const chunk of pinned.read({ start: 0, end: Math.max(0, readEnd - 1) }, { chunkBytes: 1048576 })) {
      const chunkStart = offset + carry.length;
      const chunkEnd = chunkStart + chunk.byteLength;
      if (chunkEnd > spec.logicalStart && chunkStart < readEnd) {
        const sliceStart = Math.max(0, spec.logicalStart - chunkStart);
        const sliceEnd = Math.min(chunk.byteLength, readEnd - chunkStart);
        if (sliceEnd > sliceStart) sha.update(chunk.subarray(sliceStart, sliceEnd));
      }

      const buf = carry.length > 0
        ? Buffer.concat([carry, chunk])
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      let pos = 0;
      let nl: number;
      while ((nl = buf.indexOf(10, pos)) >= 0) {
        const lineStart = offset + pos;
        const lineEnd = offset + nl + 1;
        const rawLine = buf.subarray(pos, nl).toString('utf8');
        pos = nl + 1;
        const trimmed = rawLine.trim();
        if (trimmed.length === 0) continue;

        const inWindow = lineStart >= spec.logicalStart && lineEnd <= readEnd;
        if (!inWindow) {
          warmupLines += 1;
          const fastType = detectRecordTypeFast(trimmed);
          if (fastType !== undefined && !WARMUP_NEEDED_TYPES.has(fastType)) continue;
        } else {
          windowLines += 1;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          if (inWindow) {
            badLines += 1;
            issues.push(`bad_json_line_at:${lineStart}`);
          }
          continue;
        }
        if (!isWireRecord(parsed)) {
          if (inWindow) {
            badLines += 1;
            issues.push(`non_wire_record_at:${lineStart}`);
          }
          continue;
        }
        if (lineStart === 0 && isWireMetadataRecord(parsed)) {
          protocolVersion = parsed.protocol_version;
          try {
            migrations = resolveWireMigrations(protocolVersion);
          } catch (error) {
            migrationFailed = true;
            issues.push(`migration_resolve_failed:${error instanceof Error ? error.message : String(error)}`);
          }
          continue;
        }

        let migrated: WireRecord = parsed;
        if (migrations.length > 0) {
          try {
            migrated = migrateWireRecord(parsed, migrations);
            migrationsApplied += 1;
          } catch (error) {
            migrationFailed = true;
            issues.push(`migration_failed_at:${lineStart}:${error instanceof Error ? error.message : String(error)}`);
            continue;
          }
        }

        ordinal += 1;
        if (!inWindow) {
          absorbWarmupFacts(migrated);
        } else {
          if (typeof migrated.time === 'number') {
            firstWindowTime ??= migrated.time;
            lastWindowTime = migrated.time;
          }
          windowRecords.push({
            ordinal,
            byteStart: lineStart,
            byteEnd: lineEnd,
            inWindow: true,
            record: migrated,
          });
        }
      }
      carry = pos < buf.length ? Buffer.from(buf.subarray(pos)) : Buffer.alloc(0);
      offset += buf.length - carry.length;
    }

    if (carry.length > 0 && offset >= spec.logicalStart && offset + carry.length === readEnd) {
      const trimmed = carry.toString('utf8').trim();
      if (trimmed.length > 0) {
        try {
          const parsed = JSON.parse(trimmed);
          if (isWireRecord(parsed)) {
            const migrated = migrations.length > 0 ? migrateWireRecord(parsed, migrations) : parsed;
            windowLines += 1;
            ordinal += 1;
            if (typeof migrated.time === 'number') {
              firstWindowTime ??= migrated.time;
              lastWindowTime = migrated.time;
            }
            windowRecords.push({
              ordinal,
              byteStart: offset,
              byteEnd: offset + carry.length,
              inWindow: true,
              record: migrated,
            });
          }
        } catch {
          issues.push(`trailing_partial_line_at:${offset}`);
        }
      }
    }
  } finally {
    pinned.close();
    await roStorage.close();
  }

  const integrityOk = !truncated && !migrationFailed && badLines === 0 && guardrails.readOnlyViolations === 0;
  return {
    spec,
    integrity: {
      wirePathLabel: `${basename(dirname(dirname(dirname(spec.wirePath))))}/agents/main/wire.jsonl`,
      logicalStart: spec.logicalStart,
      windowEnd,
      logicalSize,
      sealed,
      protocolVersion,
      migrationsApplied,
      windowSha256: sha.digest('hex'),
      warmupLines,
      windowLines,
      badLines,
      truncated,
      migrationFailed,
      integrityOk,
      timeSpan: [firstWindowTime, lastWindowTime],
      issues,
    },
    warmup: {
      initialContextMessages: warmupHistory.messages,
      initialDynamicSnapshot: dynamicSnapshot,
      initialWorkspaceCwd: workspaceCwd,
      initialPathClass: pathClass,
      initialHistoricalFiles: historicalFiles,
      initialSshDisclosures: sshDisclosures,
      initialPluginSections: pluginSections,
      initialHookRules: [...hookRulesById.values()],
      initialSteeringText: steeringText,
      initialNbSearch: nbSearch,
      initialActiveTasks: activeTasks,
      initialCalledTools: calledTools,
      initialTurnId: turnId,
      initialTurnOrigin: turnOrigin,
      initialRootInstructionFiles: rootInstructionFiles,
      initialRootAgentsMdText: rootAgentsMdText,
    },
    windowRecords,
  };
}

function unicodeCodePointLength(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i);
    count += 1;
    if (cp !== undefined && cp > 0xffff) i += 1;
  }
  return count;
}

class MetricsCollector {
  loopSteps = 0;
  logicalSteps = 0;
  retryAttempts = 0;
  compactions = 0;
  undos = 0;
  dynamicSnapshotRecordCount = 0;
  stopHookTriggerCount = 0;
  totalInjections = 0;
  totalInjectionsUtf16Chars = 0;
  totalInjectionsCodePoints = 0;
  totalInjectionsUtf8Bytes = 0;
  projectedInjectionMessages: number | null = null;

  readonly turnOriginCounts = new Map<string, number>();
  private readonly variantStats = new Map<string, VariantAccumulator>();
  private readonly partStats = new Map<string, VariantAccumulator>();

  private lastCompactionStep = -9999;
  private currentStepIndex = 0;
  private currentLogicalStepId = '';
  private currentTurnOrigin: PromptOrigin | undefined;

  private agentsMdCount = 0;
  private agentsMdChars = 0;
  private agentsMdBytes = 0;
  private agentsMdPeakChars = 0;
  private agentsMdPeakStep: number | null = null;
  private agentsMdFullBlocks = 0;
  private agentsMdAliasBlocks = 0;
  private agentsMdDupFullCount = 0;
  private readonly agentsMdDupFullKeys = new Set<string>();
  private agentsMdDupFullChars = 0;
  private agentsMdSameBatchDupCount = 0;
  private agentsMdPostCompactionRevisits = 0;
  private readonly agentsMdEverSeenKeys = new Set<string>();
  private readonly agentsMdNotable: AgentsMdNotableEvent[] = [];
  agentsMdVetoCount = 0;
  agentsMdVetoRetryPassCount = 0;
  agentsMdUnapprovedWritePassCount = 0;
  agentsMdAssessedWriteCount = 0;
  agentsMdUnassessedWriteCount = 0;

  private rtFullCount = 0;
  private rtFullChars = 0;
  private rtIncCount = 0;
  private rtMemOnlyCount = 0;
  private rtMemOnlyChars = 0;
  private adjacentMemOnlyPairs = 0;
  private sameStepMultiEmitCount = 0;
  private abaTripleCount = 0;
  private semanticEquivalentRepeatCount = 0;
  private reusedCompleteUnitEvents = 0;
  private readonly useTagCounts = new Map<string, number>();
  private memoryAuthorityCount = 0;
  private lastMemOnlyStep = -9999;
  private lastRuntimeSnapStep = -9999;
  private readonly memSelectionHistory: string[] = [];
  private lastMemSemanticSignature: string | undefined;
  private readonly compactionBoundaries: CompactionBoundaryEvidence[] = [];
  private pendingCompactionIdx: number | null = null;
  private readonly notableSnapshots: MemorySnapshotTraceEntry[] = [];

  private e5MessageCount = 0;
  private e5SectionEmitCount = 0;
  private e5Chars = 0;
  private e5Bytes = 0;
  private readonly e5BySection = new Map<string, { count: number; chars: number; bytes: number; coldCount: number; activeCount: number; unknownCount: number }>();
  private e5ColdNormalBroadcastCount = 0;
  private e5ActivationLagMaxSteps: number | null = null;
  private readonly pluginActivatedAtStep = new Map<string, number>();
  private readonly pluginFirstHotVisibleLagRecorded = new Set<string>();

  private steeringCount = 0;
  private steeringChars = 0;
  private steeringExactDupCount = 0;
  private steeringSameStepExtra = 0;
  private steeringLastStep = -9999;
  private readonly steeringSeenHashes = new Set<string>();
  private readonly steeringByOrigin = new Map<string, number>();
  private readonly steeringByBinding = new Map<string, number>();

  private sshCount = 0;
  private sshChars = 0;
  private sshAddedLines = 0;
  private sshRemovedLines = 0;
  private sshSameIdReplacementCount = 0;
  private sshUnknownEnvLines = 0;
  private sshProbedEnvLines = 0;

  private hookCount = 0;
  private hookChars = 0;
  private readonly hookByRule = new Map<string, { count: number; chars: number; sameLogicalStepDupCount: number; contentHashRepeatCount: number; lastLogicalStep: string; seenContentHashes: Set<string> }>();

  private bgTaskCount = 0;
  private bgTaskChars = 0;
  private bgTaskActiveAtCompactionCount = 0;

  constructor(
    private readonly track: 'O' | 'B',
    private readonly pathClass: 'posix' | 'win32',
    private readonly sessionPrefix: string,
    initialTurnOrigin?: PromptOrigin,
    initialCalledTools?: ReadonlySet<string>,
  ) {
    this.currentTurnOrigin = initialTurnOrigin;
    if (initialCalledTools !== undefined) {
      for (const tool of initialCalledTools) {
        const ns = extractPluginNamespaceFromTool(tool);
        if (ns !== undefined) this.pluginActivatedAtStep.set(ns, 0);
      }
    }
  }

  noteTurn(origin: PromptOrigin | undefined): void {
    this.currentTurnOrigin = origin;
    const kind = origin?.kind ?? 'unknown';
    this.turnOriginCounts.set(kind, (this.turnOriginCounts.get(kind) ?? 0) + 1);
  }

  noteLoopStep(logicalStepId?: string): void {
    this.loopSteps += 1;
    this.currentStepIndex = this.loopSteps;
    if (logicalStepId !== undefined && logicalStepId !== this.currentLogicalStepId) {
      this.logicalSteps += 1;
      this.currentLogicalStepId = logicalStepId;
    } else if (logicalStepId === undefined) {
      this.logicalSteps += 1;
      this.currentLogicalStepId = `step#${this.loopSteps}`;
    }
  }

  noteRetry(): void {
    this.retryAttempts += 1;
  }

  notePluginToolActivation(namespace: string): void {
    if (!this.pluginActivatedAtStep.has(namespace)) {
      this.pluginActivatedAtStep.set(namespace, this.currentStepIndex);
    }
  }

  noteCompaction(
    ordinal: number,
    time: number | null,
    payload: Record<string, unknown>,
    activeBackgroundTasks: number,
  ): void {
    this.compactions += 1;
    this.lastCompactionStep = this.currentStepIndex;
    this.lastMemSemanticSignature = undefined;
    if (activeBackgroundTasks > 0) this.bgTaskActiveAtCompactionCount += 1;
    const boundary: CompactionBoundaryEvidence = {
      compactionIndex: this.compactions,
      step: this.currentStepIndex,
      ordinal,
      time,
      tokensBefore: typeof payload['tokensBefore'] === 'number' ? payload['tokensBefore'] : null,
      tokensAfter: typeof payload['tokensAfter'] === 'number' ? payload['tokensAfter'] : null,
      strategy: typeof payload['strategy'] === 'string' ? payload['strategy'] : null,
      reasonCodes: Array.isArray(payload['reasonCodes']) ? payload['reasonCodes'].filter((v): v is string => typeof v === 'string') : [],
      compactedCount: typeof payload['compactedCount'] === 'number' ? payload['compactedCount'] : 0,
      nextFullRev: null,
      nextFullStep: null,
      nextFullChars: null,
      deltaMsToNextFull: null,
      activeBackgroundTasks,
    };
    this.compactionBoundaries.push(boundary);
    this.pendingCompactionIdx = this.compactionBoundaries.length - 1;
  }

  noteUndo(): void {
    this.undos += 1;
    this.lastMemSemanticSignature = undefined;
  }

  noteDynamicSnapshotRecord(): void {
    this.dynamicSnapshotRecordCount += 1;
  }

  noteStopHookTrigger(): void {
    this.stopHookTriggerCount += 1;
  }

  private recordVariant(map: Map<string, VariantAccumulator>, key: string, chars: number, bytes: number): void {
    let acc = map.get(key);
    if (acc === undefined) {
      acc = {
        count: 0,
        charsList: [],
        utf16CharsTotal: 0,
        utf8BytesTotal: 0,
        maxChars: 0,
        sameStepExtra: 0,
        postCompactionFirstStep: 0,
        postCompaction5Steps: 0,
        humanTriggeredCount: 0,
        nonHumanTriggeredCount: 0,
        lastStepSeen: -9999,
      };
      map.set(key, acc);
    }
    acc.count += 1;
    acc.charsList.push(chars);
    acc.utf16CharsTotal += chars;
    acc.utf8BytesTotal += bytes;
    if (chars > acc.maxChars) acc.maxChars = chars;
    if (acc.lastStepSeen === this.currentStepIndex) acc.sameStepExtra += 1;
    acc.lastStepSeen = this.currentStepIndex;
    const sinceComp = this.currentStepIndex - this.lastCompactionStep;
    if (sinceComp >= 0 && sinceComp <= 1) acc.postCompactionFirstStep += 1;
    if (sinceComp >= 0 && sinceComp <= 5) acc.postCompaction5Steps += 1;
    if (isHumanOrigin(this.currentTurnOrigin)) acc.humanTriggeredCount += 1;
    else acc.nonHumanTriggeredCount += 1;
  }

  recordInjection(
    message: ContextMessage,
    historyBeforeAppend: readonly ContextMessage[],
    ordinal: number,
    time: number | null,
    e5ToolContextBySection?: ReadonlyMap<string, 'cold' | 'active' | 'unknown'>,
  ): void {
    if (message.origin?.kind !== 'injection') return;
    const variant = message.origin.variant;
    const text = messageText(message);
    const chars = text.length;
    const bytes = Buffer.byteLength(text, 'utf8');

    this.totalInjections += 1;
    this.totalInjectionsUtf16Chars += chars;
    this.totalInjectionsCodePoints += unicodeCodePointLength(text);
    this.totalInjectionsUtf8Bytes += bytes;

    const bucketKey = variant.startsWith('hook_rule/') ? 'hook_rule/*' : variant;
    this.recordVariant(this.variantStats, bucketKey, chars, bytes);

    if (variant === 'capability_delta') {
      for (const part of capabilityDeltaParts(message)) {
        const pChars = part.content.length;
        const pBytes = Buffer.byteLength(part.content, 'utf8');
        this.recordVariant(this.partStats, part.variant, pChars, pBytes);
      }
    } else if (variant === 'agents_md') {
      this.recordAgentsMd(message, text, chars, bytes, historyBeforeAppend, ordinal);
    } else if (variant === 'runtime_snapshot') {
      this.recordRuntimeSnapshot(message, text, chars, ordinal, time);
    } else if (variant === 'memory_authority') {
      this.memoryAuthorityCount += 1;
      this.lastMemSemanticSignature = undefined;
    } else if (variant === 'plugin_prompt_sections') {
      this.recordE5(message, text, chars, bytes, e5ToolContextBySection);
    } else if (variant === 'model_steering') {
      this.recordSteering(message, text, chars);
    } else if (variant === 'ssh_hosts') {
      this.recordSsh(text, chars);
    } else if (variant.startsWith('hook_rule/')) {
      this.recordHookRule(variant, message, text, chars);
    } else if (variant === 'background_task_status') {
      this.bgTaskCount += 1;
      this.bgTaskChars += chars;
    }
  }

  private recordAgentsMd(
    message: ContextMessage,
    text: string,
    chars: number,
    bytes: number,
    historyBeforeAppend: readonly ContextMessage[],
    ordinal: number,
  ): void {
    this.agentsMdCount += 1;
    this.agentsMdChars += chars;
    this.agentsMdBytes += bytes;
    if (chars > this.agentsMdPeakChars) {
      this.agentsMdPeakChars = chars;
      this.agentsMdPeakStep = this.currentStepIndex;
    }
    const disclosure = message.origin?.kind === 'injection'
      ? (message.origin.disclosure as InstructionDisclosure | undefined)
      : undefined;
    const blocks = parseAgentsMdBlocks(text);
    const fullFiles: readonly InstructionFile[] = disclosure?.files ?? blocks.filter((b) => !b.isAlias).map((b) => ({
      path: b.sourcePath,
      scope: b.scope,
      runtimeId: b.runtimeId,
      version: instructionVersion(b.body),
    }));
    const aliases: readonly InstructionAliasFile[] = disclosure?.aliases ?? [];
    this.agentsMdFullBlocks += fullFiles.length;
    this.agentsMdAliasBlocks += aliases.length;

    const blockCharsByKey = new Map<string, number>();
    for (const block of blocks) {
      const k = `${block.runtimeId}:${normalizePathKey(block.sourcePath, this.pathClass)}:${normalizePathKey(block.scope, this.pathClass)}`;
      blockCharsByKey.set(k, block.body.length);
    }

    const coverage = analyzeInstructionCoverage(historyBeforeAppend, this.pathClass);
    const batchVersions = new Set<string>();
    let dupFullInMsg = 0;

    for (const file of fullFiles) {
      const key = instructionKey(file, this.pathClass);
      const scopeCov = coverage.scopeByKey.get(key);
      const rv = `${file.runtimeId}:${file.version}`;
      if (scopeCov !== undefined && scopeCov.version === file.version && coverage.fullByVersion.has(rv)) {
        dupFullInMsg += 1;
        this.agentsMdDupFullCount += 1;
        this.agentsMdDupFullKeys.add(`${key}:${file.version}`);
        this.agentsMdDupFullChars += blockCharsByKey.get(key) ?? Math.floor(chars / Math.max(1, fullFiles.length));
      } else if (this.agentsMdEverSeenKeys.has(key) && this.compactions > 0) {
        this.agentsMdPostCompactionRevisits += 1;
      }
      if (batchVersions.has(rv)) {
        this.agentsMdSameBatchDupCount += 1;
      } else {
        batchVersions.add(rv);
      }
      this.agentsMdEverSeenKeys.add(key);
    }

    if (chars >= 20_000 || dupFullInMsg > 0 || this.agentsMdNotable.length < 12) {
      this.agentsMdNotable.push({
        step: this.currentStepIndex,
        ordinal,
        chars,
        filesCount: fullFiles.length,
        aliasesCount: aliases.length,
        duplicateFullFiles: dupFullInMsg,
        paths: fullFiles.map((f) => f.path).slice(0, 8),
      });
    }
  }

  private recordRuntimeSnapshot(
    message: ContextMessage,
    text: string,
    chars: number,
    ordinal: number,
    time: number | null,
  ): void {
    const disclosure = message.origin?.kind === 'injection'
      ? (message.origin.disclosure as {
          revision?: number;
          previousRevision?: number;
          sectionBytes?: Readonly<Record<string, number>>;
          memoryReferences?: readonly { readonly id: string; readonly observed_revision: string; readonly scope?: MemoryScope }[];
          memoryCompleteReferences?: readonly { readonly id: string; readonly observed_revision: string }[];
        } | undefined)
      : undefined;

    const revision = typeof disclosure?.revision === 'number' ? disclosure.revision : null;
    const previousRevision = typeof disclosure?.previousRevision === 'number' ? disclosure.previousRevision : null;
    const isFull = previousRevision === null && (text.includes('Full snapshot; all sections replace earlier values.') || (disclosure?.sectionBytes !== undefined && Object.keys(disclosure.sectionBytes).length > 1));
    const sectionKeys = disclosure?.sectionBytes !== undefined ? Object.keys(disclosure.sectionBytes) : [];
    const isMemOnly = !isFull && (
      (sectionKeys.length === 1 && sectionKeys[0] === 'memory') ||
      (sectionKeys.length === 0 && text.includes('## Scoped memory — ') && !text.includes('## Space\n') && !text.includes('## Available skills\n'))
    );

    if (this.lastRuntimeSnapStep === this.currentStepIndex) {
      this.sameStepMultiEmitCount += 1;
    }
    this.lastRuntimeSnapStep = this.currentStepIndex;

    if (isFull) {
      this.rtFullCount += 1;
      this.rtFullChars += chars;
      if (this.pendingCompactionIdx !== null) {
        const prev = this.compactionBoundaries[this.pendingCompactionIdx]!;
        this.compactionBoundaries[this.pendingCompactionIdx] = {
          ...prev,
          nextFullRev: revision,
          nextFullStep: this.currentStepIndex,
          nextFullChars: chars,
          deltaMsToNextFull: prev.time !== null && time !== null ? time - prev.time : null,
        };
        this.pendingCompactionIdx = null;
      }
      this.lastMemSemanticSignature = undefined;
    } else {
      this.rtIncCount += 1;
    }

    const workset = parseMemoryWorksetDetails(text);
    if (workset.reusedUnitIds.length > 0) {
      this.reusedCompleteUnitEvents += 1;
    }
    for (const tag of Object.values(workset.uses)) {
      this.useTagCounts.set(tag, (this.useTagCounts.get(tag) ?? 0) + 1);
    }

    const refIds = (disclosure?.memoryReferences ?? []).map((r) => r.id);
    const completeIds = (disclosure?.memoryCompleteReferences ?? []).map((r) => r.id);
    const semanticSig = JSON.stringify({
      refs: (disclosure?.memoryReferences ?? []).map((r) => `${r.scope?.kind ?? ''}:${r.id}@${r.observed_revision}`).toSorted(),
      uses: Object.entries(workset.uses).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    });

    if (isMemOnly) {
      this.rtMemOnlyCount += 1;
      this.rtMemOnlyChars += chars;
      if (this.currentStepIndex - this.lastMemOnlyStep <= 1 && this.lastMemOnlyStep >= 0) {
        this.adjacentMemOnlyPairs += 1;
      }
      this.lastMemOnlyStep = this.currentStepIndex;
      if (this.lastMemSemanticSignature !== undefined && this.lastMemSemanticSignature === semanticSig) {
        this.semanticEquivalentRepeatCount += 1;
      }
      this.lastMemSemanticSignature = semanticSig;

      this.memSelectionHistory.push(semanticSig);
      const n = this.memSelectionHistory.length;
      if (n >= 3 && this.memSelectionHistory[n - 1] === this.memSelectionHistory[n - 3] && this.memSelectionHistory[n - 1] !== this.memSelectionHistory[n - 2]) {
        this.abaTripleCount += 1;
      }
    }

    const isAfecdTarget = this.sessionPrefix === 'afecd3f8' && revision !== null && revision >= 2395 && revision <= 2406;
    const isEa33Target = this.sessionPrefix === 'ea337cc6' && ((this.currentStepIndex >= 90 && this.currentStepIndex <= 100) || (this.currentStepIndex >= 150 && this.currentStepIndex <= 162));
    if (isAfecdTarget || isEa33Target || isFull || workset.reusedUnitIds.length > 0 || this.notableSnapshots.length < 15) {
      this.notableSnapshots.push({
        step: this.currentStepIndex,
        ordinal,
        time,
        revision,
        previousRevision,
        isFull,
        isMemOnly,
        chars,
        generation: workset.generation,
        referenceIds: refIds,
        completeReferenceIds: completeIds,
        reusedUnitIds: workset.reusedUnitIds,
        uses: workset.uses,
      });
    }
  }

  private recordE5(
    message: ContextMessage,
    text: string,
    chars: number,
    bytes: number,
    e5ToolContextBySection?: ReadonlyMap<string, 'cold' | 'active' | 'unknown'>,
  ): void {
    this.e5MessageCount += 1;
    this.e5Chars += chars;
    this.e5Bytes += bytes;
    const parsedFromText = parseE5BlocksFromText(text);
    const disclosure = message.origin?.kind === 'injection' && message.origin.disclosure !== undefined && typeof message.origin.disclosure === 'object'
      ? (message.origin.disclosure as Record<string, { readonly body?: string; readonly hostTopology?: boolean }>)
      : undefined;
    const sectionEntries: Array<readonly [string, string]> = Object.keys(parsedFromText).length > 0
      ? Object.entries(parsedFromText).map(([k, v]) => [k, v.body] as const)
      : disclosure !== undefined
        ? Object.entries(disclosure)
          .filter(([, v]) => typeof v?.body === 'string')
          .map(([k, v]) => [k, v.body!] as const)
        : [];
    for (const [key, body] of sectionEntries) {
      this.e5SectionEmitCount += 1;
      const pluginId = key.split('/')[0] ?? key;
      const namespace = `plugin:${pluginId}`;
      const activatedAt = this.pluginActivatedAtStep.get(namespace);
      const explicitCtx = e5ToolContextBySection?.get(key);
      const mode: 'cold' | 'active' | 'unknown' = explicitCtx ?? (activatedAt !== undefined ? 'active' : 'cold');
      let stat = this.e5BySection.get(key);
      if (stat === undefined) {
        stat = { count: 0, chars: 0, bytes: 0, coldCount: 0, activeCount: 0, unknownCount: 0 };
        this.e5BySection.set(key, stat);
      }
      stat.count += 1;
      stat.chars += body.length;
      stat.bytes += Buffer.byteLength(body, 'utf8');
      if (mode === 'cold') {
        stat.coldCount += 1;
        if (!body.toLowerCase().includes('takeover')) {
          this.e5ColdNormalBroadcastCount += 1;
        }
      } else if (mode === 'active') {
        stat.activeCount += 1;
        if (activatedAt !== undefined && !this.pluginFirstHotVisibleLagRecorded.has(namespace)) {
          this.pluginFirstHotVisibleLagRecorded.add(namespace);
          const lag = Math.max(0, this.currentStepIndex - activatedAt);
          this.e5ActivationLagMaxSteps = this.e5ActivationLagMaxSteps === null ? lag : Math.max(this.e5ActivationLagMaxSteps, lag);
        }
      } else {
        stat.unknownCount += 1;
      }
    }
  }

  private recordSteering(message: ContextMessage, text: string, chars: number): void {
    this.steeringCount += 1;
    this.steeringChars += chars;
    if (this.steeringLastStep === this.currentStepIndex) this.steeringSameStepExtra += 1;
    this.steeringLastStep = this.currentStepIndex;
    const h = createHash('sha256').update(text).digest('hex').slice(0, 16);
    if (this.steeringSeenHashes.has(h)) this.steeringExactDupCount += 1;
    else this.steeringSeenHashes.add(h);
    const originKind = this.currentTurnOrigin?.kind ?? 'unknown';
    this.steeringByOrigin.set(originKind, (this.steeringByOrigin.get(originKind) ?? 0) + 1);
    const d = message.origin?.kind === 'injection' ? (message.origin.disclosure as { bindingKey?: string } | undefined) : undefined;
    const bk = d?.bindingKey ?? 'unknown';
    this.steeringByBinding.set(bk, (this.steeringByBinding.get(bk) ?? 0) + 1);
  }

  private recordSsh(text: string, chars: number): void {
    this.sshCount += 1;
    this.sshChars += chars;
    const removedIds = new Set<string>();
    const addedIds = new Set<string>();
    const remMatch = /<ssh_hosts_removed>\r?\n([\s\S]*?)\r?\n<\/ssh_hosts_removed>/.exec(text);
    if (remMatch !== null) {
      for (const line of remMatch[1]!.split(/\r?\n/)) {
        const t = line.trim();
        if (t.length === 0) continue;
        this.sshRemovedLines += 1;
        removedIds.add(t);
      }
    }
    const addMatch = /<ssh_hosts_added>\r?\n([\s\S]*?)\r?\n<\/ssh_hosts_added>/.exec(text);
    if (addMatch !== null) {
      for (const line of addMatch[1]!.split(/\r?\n/)) {
        const t = line.trim();
        if (t.length === 0) continue;
        this.sshAddedLines += 1;
        const idMatch = /^host:\s*"([^"]+)"/.exec(t);
        if (idMatch !== null) addedIds.add(idMatch[1]!);
        if (t.includes('platform: not yet probed')) this.sshUnknownEnvLines += 1;
        else if (t.includes('platform: ')) this.sshProbedEnvLines += 1;
      }
    }
    for (const id of removedIds) {
      if (addedIds.has(id)) this.sshSameIdReplacementCount += 1;
    }
  }

  private recordHookRule(variant: string, message: ContextMessage, text: string, chars: number): void {
    this.hookCount += 1;
    this.hookChars += chars;
    const ruleId = variant.slice('hook_rule/'.length);
    const d = message.origin?.kind === 'injection' ? (message.origin.disclosure as { eventId?: string } | undefined) : undefined;
    const logicalKey = d?.eventId ?? this.currentLogicalStepId;
    const contentHash = createHash('sha256').update(text).digest('hex').slice(0, 16);
    let stat = this.hookByRule.get(ruleId);
    if (stat === undefined) {
      stat = { count: 0, chars: 0, sameLogicalStepDupCount: 0, contentHashRepeatCount: 0, lastLogicalStep: '', seenContentHashes: new Set() };
      this.hookByRule.set(ruleId, stat);
    }
    stat.count += 1;
    stat.chars += chars;
    if (stat.lastLogicalStep === logicalKey && logicalKey.length > 0) stat.sameLogicalStepDupCount += 1;
    stat.lastLogicalStep = logicalKey;
    if (stat.seenContentHashes.has(contentHash)) stat.contentHashRepeatCount += 1;
    else stat.seenContentHashes.add(contentHash);
  }

  private finalizeMap(map: Map<string, VariantAccumulator>): Readonly<Record<string, VariantMetrics>> {
    const out: Record<string, VariantMetrics> = {};
    const denom = Math.max(1, this.loopSteps);
    for (const key of [...map.keys()].toSorted()) {
      const a = map.get(key)!;
      const sorted = [...a.charsList].toSorted((x, y) => x - y);
      out[key] = {
        count: a.count,
        per100Steps: round2((a.count * 100) / denom),
        utf16CharsTotal: a.utf16CharsTotal,
        utf8BytesTotal: a.utf8BytesTotal,
        avgChars: a.count === 0 ? 0 : round2(a.utf16CharsTotal / a.count),
        p50Chars: percentile(sorted, 0.5),
        p95Chars: percentile(sorted, 0.95),
        maxChars: a.maxChars,
        sameStepExtra: a.sameStepExtra,
        postCompactionFirstStep: a.postCompactionFirstStep,
        postCompaction5Steps: a.postCompaction5Steps,
        humanTriggeredCount: a.humanTriggeredCount,
        nonHumanTriggeredCount: a.nonHumanTriggeredCount,
      };
    }
    return out;
  }

  finalize(): TrackMetrics {
    const bySection: Record<string, E5SectionStat> = {};
    for (const k of [...this.e5BySection.keys()].toSorted()) bySection[k] = { ...this.e5BySection.get(k)! };
    const byRule: Record<string, HookRuleStat> = {};
    for (const k of [...this.hookByRule.keys()].toSorted()) {
      const r = this.hookByRule.get(k)!;
      byRule[k] = {
        count: r.count,
        chars: r.chars,
        sameLogicalStepDupCount: r.sameLogicalStepDupCount,
        contentHashRepeatCount: r.contentHashRepeatCount,
      };
    }
    return {
      track: this.track,
      loopSteps: this.loopSteps,
      logicalSteps: this.logicalSteps,
      retryAttempts: this.retryAttempts,
      compactions: this.compactions,
      undos: this.undos,
      turnOriginCounts: Object.fromEntries([...this.turnOriginCounts.entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      totalInjections: this.totalInjections,
      totalInjectionsUtf16Chars: this.totalInjectionsUtf16Chars,
      totalInjectionsCodePoints: this.totalInjectionsCodePoints,
      totalInjectionsUtf8Bytes: this.totalInjectionsUtf8Bytes,
      projectedInjectionMessages: this.projectedInjectionMessages,
      dynamicSnapshotRecordCount: this.dynamicSnapshotRecordCount,
      stopHookTriggerCount: this.stopHookTriggerCount,
      byVariant: this.finalizeMap(this.variantStats),
      capabilityDeltaParts: this.finalizeMap(this.partStats),
      agentsMd: {
        count: this.agentsMdCount,
        utf16CharsTotal: this.agentsMdChars,
        utf8BytesTotal: this.agentsMdBytes,
        peakSingleStepChars: this.agentsMdPeakChars,
        peakStep: this.agentsMdPeakStep,
        totalFullFileBlocks: this.agentsMdFullBlocks,
        totalAliasBlocks: this.agentsMdAliasBlocks,
        duplicateFullCount: this.agentsMdDupFullCount,
        duplicateFullUniqueFiles: this.agentsMdDupFullKeys.size,
        duplicateFullChars: this.agentsMdDupFullChars,
        sameBatchDuplicateContentCount: this.agentsMdSameBatchDupCount,
        postCompactionRevisitCount: this.agentsMdPostCompactionRevisits,
        vetoCount: this.agentsMdVetoCount,
        vetoRetryPassCount: this.agentsMdVetoRetryPassCount,
        unapprovedWritePassCount: this.agentsMdUnapprovedWritePassCount,
        assessedWriteCount: this.agentsMdAssessedWriteCount,
        unassessedWriteCount: this.agentsMdUnassessedWriteCount,
        notableEvents: this.agentsMdNotable.slice(0, 20),
      },
      memory: {
        runtimeSnapshotFullCount: this.rtFullCount,
        runtimeSnapshotFullChars: this.rtFullChars,
        runtimeSnapshotIncCount: this.rtIncCount,
        runtimeSnapshotMemOnlyCount: this.rtMemOnlyCount,
        runtimeSnapshotMemOnlyChars: this.rtMemOnlyChars,
        adjacentMemOnlyPairs: this.adjacentMemOnlyPairs,
        sameStepMultiEmitCount: this.sameStepMultiEmitCount,
        abaTripleCount: this.abaTripleCount,
        semanticEquivalentRepeatCount: this.semanticEquivalentRepeatCount,
        reusedCompleteUnitEvents: this.reusedCompleteUnitEvents,
        useTagCounts: Object.fromEntries([...this.useTagCounts.entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
        memoryAuthorityCount: this.memoryAuthorityCount,
        compactionBoundaries: this.compactionBoundaries,
        notableSnapshots: [...this.notableSnapshots],
      },
      e5: {
        messageCount: this.e5MessageCount,
        sectionEmitCount: this.e5SectionEmitCount,
        utf16CharsTotal: this.e5Chars,
        utf8BytesTotal: this.e5Bytes,
        bySection,
        coldNormalBroadcastCount: this.e5ColdNormalBroadcastCount,
        activationLagMaxSteps: this.e5ActivationLagMaxSteps,
      },
      steering: {
        count: this.steeringCount,
        utf16CharsTotal: this.steeringChars,
        exactDuplicateCount: this.steeringExactDupCount,
        sameStepExtra: this.steeringSameStepExtra,
        byOrigin: Object.fromEntries([...this.steeringByOrigin.entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
        byBindingKey: Object.fromEntries([...this.steeringByBinding.entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      },
      ssh: {
        count: this.sshCount,
        utf16CharsTotal: this.sshChars,
        addedLines: this.sshAddedLines,
        removedLines: this.sshRemovedLines,
        sameIdReplacementCount: this.sshSameIdReplacementCount,
        unknownEnvironmentLines: this.sshUnknownEnvLines,
        probedEnvironmentLines: this.sshProbedEnvLines,
      },
      hooks: {
        count: this.hookCount,
        utf16CharsTotal: this.hookChars,
        byRule,
        stopHookTriggerCount: this.stopHookTriggerCount,
      },
      backgroundTasks: {
        count: this.bgTaskCount,
        utf16CharsTotal: this.bgTaskChars,
        activeAtCompactionCount: this.bgTaskActiveAtCompactionCount,
      },
    };
  }
}

/** Folds Track O (pure recorded facts in physical record order) over a normalized wire window. */
export function foldTrackO(window: NormalizedWireWindow, stopBeforeOrdinal?: number): TrackMetrics {
  const collector = new MetricsCollector(
    'O',
    window.warmup.initialPathClass,
    window.spec.sessionPrefix,
    window.warmup.initialTurnOrigin,
    window.warmup.initialCalledTools,
  );
  const history = new HistoryAccumulator();
  history.messages = [...window.warmup.initialContextMessages];
  const activeTasks = new Set<string>(window.warmup.initialActiveTasks.keys());
  let pendingLogicalStepId: string | undefined;

  for (const item of window.windowRecords) {
    if (stopBeforeOrdinal !== undefined && item.ordinal >= stopBeforeOrdinal) break;
    const rec = item.record;
    const time = typeof rec.time === 'number' ? rec.time : null;
    if (rec.type === 'turn.prompt') {
      collector.noteTurn(rec['origin'] as PromptOrigin | undefined);
    } else if (rec.type === 'hook.step.prepared') {
      if (typeof rec['logicalStepId'] === 'string') pendingLogicalStepId = rec['logicalStepId'];
    } else if (rec.type === 'turn.step.retrying') {
      collector.noteRetry();
    } else if (rec.type === 'llm.request') {
      const kind = rec['kind'];
      if (kind === undefined || kind === 'loop') {
        collector.noteLoopStep(pendingLogicalStepId);
        pendingLogicalStepId = undefined;
      }
    } else if (rec.type === 'profile.dynamic_snapshot') {
      collector.noteDynamicSnapshotRecord();
    } else if (rec.type === 'task.started') {
      const info = rec['info'] as AgentTaskInfo | undefined;
      if (info?.taskId !== undefined) activeTasks.add(info.taskId);
    } else if (rec.type === 'task.terminated') {
      const info = rec['info'] as AgentTaskInfo | undefined;
      if (info?.taskId !== undefined) activeTasks.delete(info.taskId);
    } else if (rec.type === 'context.apply_compaction') {
      collector.noteCompaction(item.ordinal, time, rec, activeTasks.size);
    } else if (rec.type === 'context.undo') {
      collector.noteUndo();
    } else if (rec.type === 'context.append_loop_event') {
      const ev = rec['event'] as LoopRecordedEvent | undefined;
      if (ev?.type === 'tool.call') {
        const directNs = extractPluginNamespaceFromTool(ev.name);
        if (directNs !== undefined) collector.notePluginToolActivation(directNs);
        if (ev.name === SELECT_TOOLS_TOOL_NAME) {
          for (const ns of extractSelectToolsNamespaces(ev.args)) collector.notePluginToolActivation(ns);
        }
      }
    } else if (rec.type === 'context.append_message') {
      const msg = rec['message'] as ContextMessage | undefined;
      if (msg !== undefined) {
        if (msg.origin?.kind === 'system_trigger' && msg.origin.name === 'stop_hook') {
          collector.noteStopHookTrigger();
        } else if (msg.origin?.kind === 'injection') {
          collector.recordInjection(msg, history.messages, item.ordinal, time);
        }
      }
    }
    history.applyRecord(rec);
  }
  collector.projectedInjectionMessages = history.messages.filter((m) => m.origin?.kind === 'injection').length;
  return collector.finalize();
}

class InMemoryHistoricalFs implements IHostFileSystem {
  declare readonly _serviceBrand: undefined;
  private readonly files = new Map<string, { readonly path: string; readonly content: string; readonly mtimeMs: number }>();
  private readonly dirs = new Set<string>();
  private versionCounter = 1;
  private scratchHomePrefix: string | undefined;

  constructor(
    private readonly pathClass: 'posix' | 'win32',
    private readonly guardrails: GuardrailCounters,
    initialFiles?: ReadonlyMap<string, string>,
    scratchHome?: string,
  ) {
    if (scratchHome !== undefined) {
      this.scratchHomePrefix = normalize(nodePath.resolve(scratchHome)).toLowerCase();
      this.seedDir(scratchHome);
      this.seedDir(normalize(nodePath.resolve(scratchHome)));
    }
    if (initialFiles !== undefined) {
      for (const [p, content] of initialFiles) this.seedFile(p, content);
    }
  }

  private isAllowedScratchHomePath(targetPath: string): boolean {
    if (this.scratchHomePrefix === undefined) return false;
    const key = normalize(nodePath.resolve(targetPath)).toLowerCase();
    return key === this.scratchHomePrefix || key.startsWith(`${this.scratchHomePrefix}/`);
  }

  seedFile(filePath: string, content: string): void {
    const norm = normalize(filePath);
    const key = normalizePathKey(norm, this.pathClass);
    const prev = this.files.get(key);
    if (prev?.content === content) return;
    this.versionCounter += 1;
    this.files.set(key, { path: norm, content, mtimeMs: 1_700_000_000_000 + this.versionCounter * 1000 });
    let cur = dirname(norm);
    while (cur.length > 0) {
      const dk = normalizePathKey(cur, this.pathClass);
      if (this.dirs.has(dk)) break;
      this.dirs.add(dk);
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }

  seedDir(dirPath: string): void {
    let cur = normalize(dirPath);
    while (cur.length > 0) {
      const dk = normalizePathKey(cur, this.pathClass);
      if (this.dirs.has(dk)) break;
      this.dirs.add(dk);
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }

  listSeededAgentsMdChain(
    rootDir: string,
    targetDir: string,
  ): readonly { readonly path: string; readonly scope: string; readonly content: string }[] {
    const normRoot = normalize(rootDir);
    const normTarget = normalize(targetDir);
    const rootKey = normalizePathKey(normRoot, this.pathClass);
    const targetKey = normalizePathKey(normTarget, this.pathClass);
    let dirs: readonly string[];
    if (targetKey === rootKey || targetKey.startsWith(`${rootKey}/`)) {
      dirs = instructionDirectories(normRoot, normTarget, this.pathClass);
    } else {
      const ancestors: string[] = [normTarget];
      while (true) {
        const parent = dirname(ancestors[0]!);
        if (parent === ancestors[0]) break;
        ancestors.unshift(parent);
      }
      dirs = ancestors;
    }
    const out: Array<{ readonly path: string; readonly scope: string; readonly content: string }> = [];
    for (const dir of dirs) {
      const dotKiki = normalize(dotKikiAgentsMdPath(dir));
      const dotKikiHit = this.files.get(normalizePathKey(dotKiki, this.pathClass));
      if (dotKikiHit !== undefined && dotKikiHit.content.trim().length > 0) {
        out.push({ path: dotKikiHit.path, scope: dir, content: dotKikiHit.content.trim() });
      }
      for (const plainName of AGENTS_MD_PLAIN_NAMES) {
        const plainPath = normalize(join(dir, plainName));
        const plainHit = this.files.get(normalizePathKey(plainPath, this.pathClass));
        if (plainHit !== undefined && plainHit.content.trim().length > 0) {
          out.push({ path: plainHit.path, scope: dir, content: plainHit.content.trim() });
          break;
        }
      }
    }
    return out;
  }

  private rejectWrite(op: string, targetPath?: string): never {
    this.guardrails.toolSideEffects += 1;
    throw new Error(`InMemoryHistoricalFs blocked mutation: ${op} ${targetPath ?? ''}`);
  }

  private enoent(p: string): NodeJS.ErrnoException {
    const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    return err;
  }

  async readText(filePath: string): Promise<string> {
    const hit = this.files.get(normalizePathKey(filePath, this.pathClass));
    if (hit === undefined) throw this.enoent(filePath);
    return hit.content;
  }

  async writeText(p: string, data: string): Promise<void> {
    if (this.isAllowedScratchHomePath(p)) {
      this.seedFile(p, data);
      return;
    }
    this.rejectWrite('writeText', p);
  }

  async appendText(p: string, data: string): Promise<void> {
    if (this.isAllowedScratchHomePath(p)) {
      const prev = this.files.get(normalizePathKey(p, this.pathClass))?.content ?? '';
      this.seedFile(p, prev + data);
      return;
    }
    this.rejectWrite('appendText', p);
  }

  async readBytes(filePath: string, n?: number, offset = 0): Promise<Uint8Array> {
    const text = await this.readText(filePath);
    const buf = Buffer.from(text, 'utf8');
    return n === undefined ? buf.subarray(offset) : buf.subarray(offset, offset + n);
  }

  async writeBytes(p: string, data: Uint8Array): Promise<void> {
    if (this.isAllowedScratchHomePath(p)) {
      this.seedFile(p, Buffer.from(data).toString('utf8'));
      return;
    }
    this.rejectWrite('writeBytes', p);
  }

  async *readLines(filePath: string): AsyncGenerator<string> {
    const text = await this.readText(filePath);
    for (const line of text.split(/\r?\n/)) yield `${line}\n`;
  }

  async createExclusive(p: string, data: Uint8Array): Promise<boolean> {
    if (this.isAllowedScratchHomePath(p)) {
      const key = normalizePathKey(p, this.pathClass);
      if (this.files.has(key)) return false;
      this.seedFile(p, Buffer.from(data).toString('utf8'));
      return true;
    }
    this.rejectWrite('createExclusive', p);
  }

  async stat(filePath: string): Promise<HostFileStat> {
    const key = normalizePathKey(filePath, this.pathClass);
    const file = this.files.get(key);
    if (file !== undefined) {
      return { isFile: true, isDirectory: false, size: Buffer.byteLength(file.content, 'utf8'), mtimeMs: file.mtimeMs };
    }
    if (this.dirs.has(key)) {
      return { isFile: false, isDirectory: true, size: 0, mtimeMs: 1_700_000_000_000 };
    }
    throw this.enoent(filePath);
  }

  lstat(filePath: string): Promise<HostFileStat> {
    return this.stat(filePath);
  }

  async readdir(dirPath: string): Promise<readonly HostDirEntry[]> {
    const normDir = normalize(dirPath);
    const dirKey = normalizePathKey(normDir, this.pathClass);
    if (!this.dirs.has(dirKey)) throw this.enoent(dirPath);
    const seen = new Map<string, HostDirEntry>();
    for (const file of this.files.values()) {
      const parentKey = normalizePathKey(dirname(file.path), this.pathClass);
      if (parentKey === dirKey) {
        const name = basename(file.path);
        seen.set(name, { name, isFile: true, isDirectory: false });
      }
    }
    for (const dk of this.dirs) {
      if (dk === dirKey) continue;
      const parentKey = normalizePathKey(dirname(dk), this.pathClass);
      if (parentKey === dirKey) {
        const name = basename(dk);
        if (!seen.has(name)) seen.set(name, { name, isFile: false, isDirectory: true });
      }
    }
    return [...seen.values()];
  }

  async mkdir(p: string): Promise<void> {
    if (this.isAllowedScratchHomePath(p)) {
      this.seedDir(p);
      return;
    }
    this.rejectWrite('mkdir', p);
  }
  async remove(p: string): Promise<void> {
    if (this.isAllowedScratchHomePath(p)) {
      this.files.delete(normalizePathKey(p, this.pathClass));
      return;
    }
    this.rejectWrite('remove', p);
  }

  async realpath(filePath: string): Promise<string> {
    const key = normalizePathKey(filePath, this.pathClass);
    const file = this.files.get(key);
    if (file !== undefined) return file.path;
    return normalize(filePath);
  }
}

class ReplayNoopToolExecutor implements IAgentToolExecutorService {
  declare readonly _serviceBrand: undefined;
  private readonly beforeExecuteEmitter = new BeforeToolExecuteEmitter();
  readonly onBeforeExecuteTool: Event<BeforeToolExecuteEvent> = this.beforeExecuteEmitter.event;
  private readonly willExecuteEmitter = new AsyncEmitter<WillExecuteToolEvent>();
  readonly onWillExecuteTool: Event<WillExecuteToolEvent> = this.willExecuteEmitter.event;
  readonly hooks = {
    onDidExecuteTool: new OrderedHookSlot<ToolDidExecuteContext>(),
  };
  private readonly beforeResolveHandlers = new Set<(context: BeforeResolveToolContext) => Promise<string | undefined>>();

  constructor(private readonly guardrails: GuardrailCounters) {}

  execute(_calls: ToolCall[], _options: ToolExecutorExecuteOptions): AsyncIterable<ToolExecutionResult> {
    this.guardrails.toolSideEffects += 1;
    throw new Error('ReplayNoopToolExecutor forbids direct live execute()');
  }

  registerBeforeResolveTool(handler: (context: BeforeResolveToolContext) => Promise<string | undefined>): IDisposable {
    this.beforeResolveHandlers.add(handler);
    return toDisposable(() => { this.beforeResolveHandlers.delete(handler); });
  }

  recordDupType(_toolCallId: string, _dupType: ToolCallDupType): void {}
  registerToolCallGuard(_guard: ToolCallGuard): IDisposable { return toDisposable(() => {}); }
  registerUnavailableToolDescriber(_describer: UnavailableToolDescriber): IDisposable { return toDisposable(() => {}); }
  registerMissingToolDescriber(_describer: MissingToolDescriber): IDisposable { return toDisposable(() => {}); }

  async checkWillExecute(
    turnId: number,
    toolCall: ToolCall,
    args: unknown,
    accesses: ToolAccesses,
    signal: AbortSignal,
  ): Promise<ExecutableToolResult | undefined> {
    let vetoResult: ExecutableToolResult | undefined;
    await this.willExecuteEmitter.fireAsync(
      {
        turnId,
        toolCall,
        args,
        execution: {
          approvalRule: toolCall.name,
          accesses,
          execute: async () => {
            this.guardrails.toolSideEffects += 1;
            throw new Error('ReplayNoopToolExecutor terminal execution blocked');
          },
        },
        veto: (result) => {
          vetoResult ??= result;
        },
      },
      signal,
    );
    return vetoResult;
  }

  async emitDidExecute(
    turnId: number,
    toolCall: ToolCall,
    args: unknown,
    accesses: ToolAccesses,
    outcome: ToolExecutionOutcome,
    result: ExecutableToolResult,
    signal: AbortSignal,
  ): Promise<void> {
    await this.hooks.onDidExecuteTool.run({
      turnId,
      signal,
      toolCall,
      toolCalls: [toolCall],
      args,
      outcome,
      accesses,
      result,
    });
  }
}

class ReplayInMemoryStore implements IMemoryStore {
  declare readonly _serviceBrand: undefined;
  private readonly changeEmitter = new Emitter<MemoryStoreChange>();
  readonly onDidChange = this.changeEmitter.event;
  private generationValue = 'replay:0';
  private readonly entries = new Map<string, MemoryEntry & { readonly scope: MemoryScope }>();

  setEntries(generation: string, items: readonly (MemoryEntry & { readonly scope: MemoryScope })[]): void {
    this.generationValue = generation;
    this.entries.clear();
    for (const item of items) {
      this.entries.set(`${item.scope.kind}:${item.id}`, item);
    }
  }

  async prepare(): Promise<void> {}
  async checkpoint(): Promise<string> { return this.generationValue; }

  async snapshot(
    scopes: readonly MemoryScope[],
    options?: { readonly statuses?: readonly MemoryStatus[] },
  ): Promise<MemoryStoreSnapshot> {
    const allowedKinds = new Set(scopes.map((s) => s.kind));
    const allowedStatuses = options?.statuses === undefined ? undefined : new Set(options.statuses);
    const out = [...this.entries.values()].filter((e) =>
      allowedKinds.has(e.scope.kind) && (allowedStatuses === undefined || allowedStatuses.has(e.status)),
    );
    return { generation: this.generationValue, entries: out };
  }

  async inventory(scope: MemoryScope): Promise<MemoryInventory> {
    const entries = [...this.entries.values()].filter((e) => e.scope.kind === scope.kind);
    return { entries, complete: true, warnings: [], fingerprint: this.generationValue };
  }

  async list(scope: MemoryScope): Promise<readonly MemoryEntry[]> {
    return [...this.entries.values()].filter((e) => e.scope.kind === scope.kind);
  }

  async get(scope: MemoryScope, id: string): Promise<MemoryEntry | undefined> {
    return this.entries.get(`${scope.kind}:${id}`);
  }

  async put(): Promise<never> { throw new Error('ReplayInMemoryStore is read-only'); }
  async query(): Promise<never> { throw new Error('ReplayInMemoryStore query not used'); }
  async delete(): Promise<never> { throw new Error('ReplayInMemoryStore is read-only'); }
  async journal(): Promise<readonly MemoryJournalRecord[]> { return []; }
  async undo(): Promise<MemoryEntry | undefined> { return undefined; }
  async search(): Promise<readonly (MemoryEntry & { score: number; scope: MemoryScope })[]> { return []; }
  async listPersonaEntries(): Promise<readonly MemoryPersonaEntry[]> { return []; }
  async deletePersonaNamespaces(): Promise<MemoryPersonaDeleteResult> {
    return { namespaceCount: 0, entryCount: 0 };
  }
  async importLorebook(): Promise<never> { throw new Error('ReplayInMemoryStore is read-only'); }
}

function createNoopAgentTask(info: AgentTaskInfo): {
  readonly task: AgentTask;
  readonly settle: (status: AgentTaskSettlementStatus) => void;
} {
  let sinkRef: AgentTaskSink | undefined;
  let pendingSettlement: AgentTaskSettlement | undefined;
  const kind: AgentTaskKind = info.kind === 'process' || info.kind === 'question' || info.kind === 'media' ? info.kind : 'agent';
  const task: AgentTask = {
    idPrefix: 'replay',
    kind,
    description: info.description || 'replay task',
    start(sink: AgentTaskSink) {
      sinkRef = sink;
      if (pendingSettlement !== undefined) {
        const s = pendingSettlement;
        pendingSettlement = undefined;
        void sink.settle(s);
      }
    },
    toInfo(base: AgentTaskInfoBase): AgentTaskInfo {
      if (kind === 'process') return { ...base, kind: 'process', command: 'replay', pid: 0, exitCode: null };
      if (kind === 'question') return { ...base, kind: 'question', questionCount: 0 };
      if (kind === 'media') return { ...base, kind: 'media', jobId: info.taskId };
      return { ...base, kind: 'agent', agentId: info.taskId };
    },
  };
  return {
    task,
    settle: (status: AgentTaskSettlementStatus) => {
      const settlement: AgentTaskSettlement = { status };
      if (sinkRef !== undefined) void sinkRef.settle(settlement);
      else pendingSettlement = settlement;
    },
  };
}

export type ReplayVetoPolicy = 'stop_at_veto' | 'fixed_trajectory_pressure';

export interface TrackBOptions {
  readonly maxWindowRecords?: number;
  readonly stopBeforeOrdinal?: number;
  readonly vetoPolicy?: ReplayVetoPolicy;
  readonly suppressWriteVetoForTest?: boolean;
  readonly scriptedSelectorAnswers?: ReadonlyMap<string, readonly MemorySelectorAnswer[]>;
  readonly initialMemoryEntries?: readonly (MemoryEntry & { readonly scope: MemoryScope })[];
  readonly steeringConfig?: {
    readonly steering?: string;
    readonly steeringOnTurn?: boolean;
    readonly steeringOnInput?: boolean;
    readonly steeringIntervalSteps?: number;
  };
  readonly testAgentOptions?: TestAgentOptions;
}

export interface TrackBResult {
  readonly metrics: TrackMetrics;
  readonly vetoForks: number;
  readonly compactionAnchorRemaps: number;
  readonly firstDivergenceStep: number | null;
  readonly firstDivergenceOrdinal: number | null;
  readonly stoppedAtVeto: boolean;
  readonly vetoRetryChecked: number;
  readonly vetoRetryPassed: number;
  readonly finalHistoryMessages: readonly ContextMessage[];
}

function hasUncoveredRequiredInstruction(
  writeFileAccesses: readonly Extract<ToolAccesses[number], { readonly kind: 'file' }>[],
  historicalFs: InMemoryHistoricalFs,
  cwd: string,
  pathClass: 'posix' | 'win32',
  history: readonly ContextMessage[],
  rootSystemFiles: readonly InstructionFile[],
  selfMutatedScopes: ReadonlySet<string>,
): boolean {
  const normCwd = normalize(cwd);
  const coverage = analyzeInstructionCoverage(history, pathClass, rootSystemFiles);
  for (const access of writeFileAccesses) {
    const targetDir = normalize(access.recursive ? access.path : dirname(access.path));
    const chain = historicalFs.listSeededAgentsMdChain(normCwd, targetDir).map((entry) => ({
      pathClass,
      file: {
        path: entry.path,
        scope: entry.scope,
        runtimeId: 'local',
        version: instructionVersion(entry.content),
      },
    }));
    if (chain.length === 0) continue;
    const actions = classifyDiscoveredChain(chain, coverage);
    const hasBlocking = actions.some(
      (action) => !selfMutatedScopes.has(normalizePathKey(action.item.file.scope, pathClass)),
    );
    if (hasBlocking) return true;
  }
  return false;
}

/** Runs Track B by feeding normalized historical frames into real DI-assembled engine services under strict zero-external guardrails. */
export async function runTrackB(
  window: NormalizedWireWindow,
  guardrails: GuardrailCounters,
  options: TrackBOptions = {},
): Promise<TrackBResult> {
  const pathClass = window.warmup.initialPathClass;
  const cwd = window.warmup.initialWorkspaceCwd;
  const virtualHome = normalize(nodePath.resolve('/tmp/kimi-code-agent-app-v2-test'));
  const preSeededFiles = new Map<string, string>(window.warmup.initialHistoricalFiles);
  let hasSshInSession = Object.keys(window.warmup.initialSshDisclosures).length > 0;
  const preSeededHookRules = new Map<string, HookRule>();
  for (const r of window.warmup.initialHookRules) preSeededHookRules.set(`user/${r.id}`, r);
  for (const item of window.windowRecords) {
    const rec = item.record;
    if (rec.type === 'profile.dynamic_snapshot') {
      const ctx = rec['context'] as SystemPromptContext | undefined;
      if (typeof ctx?.agentsMd === 'string' && ctx.agentsMd.includes('<!-- From: ')) {
        for (const block of parseAgentsMdBlocks(ctx.agentsMd)) {
          const normPath = normalize(block.sourcePath);
          if (!block.isAlias && !preSeededFiles.has(normPath)) preSeededFiles.set(normPath, block.body);
        }
      }
    } else if (rec.type === 'context.append_message') {
      const msg = rec['message'] as ContextMessage | undefined;
      if (msg?.origin?.kind !== 'injection') continue;
      const v = msg.origin.variant;
      if (v === 'agents_md') {
        for (const block of parseAgentsMdBlocks(messageText(msg))) {
          const normPath = normalize(block.sourcePath);
          if (!block.isAlias && !preSeededFiles.has(normPath)) preSeededFiles.set(normPath, block.body);
        }
      } else if (v === 'ssh_hosts') {
        hasSshInSession = true;
      } else if (v.startsWith('hook_rule/')) {
        const d = msg.origin.disclosure as { hookId?: string; eventId?: string } | undefined;
        const hookId = d?.hookId ?? v.slice('hook_rule/'.length);
        if (!preSeededHookRules.has(hookId)) {
          const shortId = hookId.includes('/') ? hookId.slice(hookId.indexOf('/') + 1) : hookId;
          const body = unwrapSystemReminder(messageText(msg)).replace(/^Hook guidance \([^)]+\):\r?\n/, '').trim();
          const eventName = d?.eventId?.startsWith('prompt/') ? 'prompt.submit' : 'step.before';
          const parsed = HookRuleSchema.safeParse({
            id: shortId,
            event: eventName,
            action: { type: 'inject', text: body || 'Hook guidance.' },
          });
          if (parsed.success) preSeededHookRules.set(hookId, parsed.data);
        }
      }
    }
  }
  const historicalFs = new InMemoryHistoricalFs(pathClass, guardrails, preSeededFiles, virtualHome);
  historicalFs.seedDir(cwd);

  const replayExecutor = new ReplayNoopToolExecutor(guardrails);
  const memoryStore = new ReplayInMemoryStore();
  if (options.initialMemoryEntries !== undefined) {
    memoryStore.setEntries('replay:init', options.initialMemoryEntries);
  }

  let currentHookRules: HookRulesSnapshot = {
    revision: hookHash([...preSeededHookRules.values()]),
    rules: [...preSeededHookRules.entries()].map(([hookId, rule]) => ({
      rule,
      id: hookId,
      namespace: 'user',
      path: '/replay/hooks.toml',
      mutable: true,
      active: true,
      contentHash: hookHash(rule),
      semanticHash: hookHash({ event: rule.event, match: rule.match, cadence: rule.cadence }),
      text: rule.action.type === 'inject' ? rule.action.text : undefined,
    })),
    diagnostics: [],
  };

  const sshRecords = new Map<string, ParsedSshEntry>();
  for (const entry of parseSshDisclosure(window.warmup.initialSshDisclosures)) {
    sshRecords.set(entry.id, entry);
  }

  let currentNbSearch = { ...window.warmup.initialNbSearch };
  const currentE5Bodies = new Map<string, { body: string; hostTopology: boolean }>(
    Object.entries(window.warmup.initialPluginSections),
  );
  const stepE5ToolContexts = new Map<string, 'cold' | 'active' | 'unknown'>();
  const registeredE5Keys = new Set<string>();
  const registeredPluginTools = new Set<string>();

  const voidEventEmitter = new Emitter<void>();
  const hookObserveEmitter = new Emitter<HookEvent & { readonly hookId: string }>();

  const guardedProcessService: IHostProcessService = {
    _serviceBrand: undefined,
    spawn: (cmd) => {
      guardrails.toolSideEffects += 1;
      throw new Error(`Zero-external replay guardrail blocked process spawn: ${cmd}`);
    },
  };

  const guardedHookRunner: IExternalHooksRunnerService = {
    _serviceBrand: undefined,
    ready: Promise.resolve(),
    onDidReload: voidEventEmitter.event,
    trigger: async () => [],
    triggerBlock: async () => undefined,
    fireAndForgetTrigger: async () => [],
    hasHooksFor: () => false,
  };

  const guardedSelector: IMemorySelector = {
    _serviceBrand: undefined,
    describe: () => advisorStatus('off'),
    call: async (input: MemorySelectorCall) => {
      const scripted = options.scriptedSelectorAnswers?.get(input.query);
      if (scripted !== undefined) return scripted;
      guardrails.selectorTransportAttempts += 1;
      throw new Error('Zero-external replay guardrail blocked IMemorySelector.call');
    },
    probe: async () => {
      guardrails.selectorTransportAttempts += 1;
      throw new Error('Zero-external replay guardrail blocked IMemorySelector.probe');
    },
  };

  const replaySshService = {
    _serviceBrand: undefined,
    list: async () => [...sshRecords.values()].map((e) => e.record),
    listRuntimeHosts: async () => [...sshRecords.values()].map((e) => e.record),
    refreshRuntimeHosts: async () => {},
    addTransient: async () => {},
    removeTransient: async () => {},
    removeSessionTransients: async () => {},
    resolveTarget: async (id: string) => {
      const hit = sshRecords.get(id);
      if (hit === undefined) throw new Error(`Unknown replay SSH host: ${id}`);
      return hit.target;
    },
    discover: async () => {
      guardrails.networkAttempts += 1;
      throw new Error('Zero-external replay guardrail blocked SSH discover');
    },
    configSync: async () => ({ enabled: false }),
    hostKeys: async () => {
      guardrails.networkAttempts += 1;
      throw new Error('Zero-external replay guardrail blocked SSH hostKeys');
    },
    setSyncSshConfig: async () => {},
    connectionApprovalEnabled: async () => false,
    setConnectionApproval: async () => {},
    copySharedCredentialsToIsolated: async () => [],
    upsert: async () => {
      guardrails.toolSideEffects += 1;
      throw new Error('Zero-external replay guardrail blocked SSH upsert');
    },
    remove: async () => {
      guardrails.toolSideEffects += 1;
      throw new Error('Zero-external replay guardrail blocked SSH remove');
    },
    writeBack: async () => {
      guardrails.toolSideEffects += 1;
      throw new Error('Zero-external replay guardrail blocked SSH writeBack');
    },
    connect: async () => {
      guardrails.networkAttempts += 1;
      throw new Error('Zero-external replay guardrail blocked SSH connect');
    },
    disconnect: async () => {},
    status: (id: string) => {
      const hit = sshRecords.get(id);
      return { hostId: id, state: hit !== undefined ? ('ready' as const) : ('disconnected' as const), generation: 1 };
    },
    onStatus: () => () => {},
    onReceipt: () => () => {},
    onHostsChanged: () => () => {},
  } as unknown as ISshHostService;

  const replayNbSearch: INbSearchService = {
    _serviceBrand: undefined,
    captureFetchFileIdentity: async () => ({ dev: '0', ino: '0' }),
    search: (async () => {
      guardrails.networkAttempts += 1;
      throw new Error('Zero-external replay guardrail blocked nbSearch.search');
    }) as INbSearchService['search'],
    fetch: (async () => {
      guardrails.networkAttempts += 1;
      throw new Error('Zero-external replay guardrail blocked nbSearch.fetch');
    }) as INbSearchService['fetch'],
    resolveFetchFile: async () => undefined,
    prepareToolDescriptions: async () => {},
    toolDescription: (tool) => (tool === 'WebSearch' ? currentNbSearch.search ?? '' : currentNbSearch.fetch ?? ''),
    capabilities: async () => {
      guardrails.networkAttempts += 1;
      throw new Error('Zero-external replay guardrail blocked nbSearch.capabilities');
    },
    test: async () => {
      guardrails.networkAttempts += 1;
      throw new Error('Zero-external replay guardrail blocked nbSearch.test');
    },
    probe: async () => {
      guardrails.networkAttempts += 1;
      throw new Error('Zero-external replay guardrail blocked nbSearch.probe');
    },
    quotaSources: async () => [],
    keyUsage: async () => {
      guardrails.networkAttempts += 1;
      throw new Error('Zero-external replay guardrail blocked nbSearch.keyUsage');
    },
    validateConfiguration: async () => {},
    readManagedCredential: async () => {
      guardrails.readOnlyViolations += 1;
      throw new Error('Zero-external replay guardrail blocked nbSearch.readManagedCredential');
    },
    writeManagedCredential: async () => {
      guardrails.readOnlyViolations += 1;
      throw new Error('Zero-external replay guardrail blocked nbSearch.writeManagedCredential');
    },
  };

  const firstWindowSteering = window.windowRecords
    .map((r) => r.record)
    .find((r) => r.type === 'context.append_message' && (r['message'] as ContextMessage | undefined)?.origin?.kind === 'injection' && ((r['message'] as ContextMessage).origin as { variant?: string }).variant === 'model_steering');
  const firstWindowSteeringText = firstWindowSteering !== undefined
    ? unwrapSystemReminder(messageText(firstWindowSteering['message'] as ContextMessage))
    : undefined;
  const steeringText = options.steeringConfig?.steering ?? window.warmup.initialSteeringText ?? firstWindowSteeringText;
  if (steeringText !== undefined && steeringText.trim().length > 0) {
    historicalFs.seedFile(join(virtualHome, 'cognition', 'steering.md'), steeringText);
  }
  const agent = testAgent(
    {
      cwd,
      autoConfigure: false,
      generate: async () => {
        guardrails.providerAttempts += 1;
        throw new Error('Zero-external replay guardrail blocked LLM generate()');
      },
      initialConfig: {
        ...options.testAgentOptions?.initialConfig,
        memory: { enabled: false },
      },
      ...options.testAgentOptions,
    },
    hostEnvironmentServices(virtualHome, pathClass),
    execEnvServices({ hostFs: historicalFs, processRunner: guardedProcessService }),
    permissionModeServices('yolo'),
    appService(IExternalHooksRunnerService, guardedHookRunner),
    appService(IMemorySelector, guardedSelector),
    appService(IMemoryStore, memoryStore),
    appService(ISshHostService, replaySshService),
    appService(INbSearchService, replayNbSearch),
    sessionService(ISessionInstructionsProvider, {
      _serviceBrand: undefined,
      ready: Promise.resolve(),
      agentsMd: window.warmup.initialRootAgentsMdText,
      agentsMdWarning: undefined,
      agentsMdPaths: window.warmup.initialRootInstructionFiles.map((f) => f.path),
      agentsMdFiles: window.warmup.initialRootInstructionFiles,
      onDidChange: voidEventEmitter.event,
    }),
    sessionService(IHookRulesSession, {
      _serviceBrand: undefined,
      ready: Promise.resolve(),
      onDidChange: voidEventEmitter.event,
      onDidObserve: hookObserveEmitter.event,
      snapshot: () => currentHookRules,
      reload: async () => {},
      observe: () => {},
    }),
    agentService(IAgentToolExecutorService, replayExecutor),
  );

  const collector = new MetricsCollector(
    'B',
    pathClass,
    window.spec.sessionPrefix,
    window.warmup.initialTurnOrigin,
    window.warmup.initialCalledTools,
  );
  const vetoPolicy: ReplayVetoPolicy = options.vetoPolicy ?? 'stop_at_veto';
  let vetoForks = 0;
  let compactionAnchorRemaps = 0;
  let firstDivergenceStep: number | null = null;
  let firstDivergenceOrdinal: number | null = null;
  let stoppedAtVeto = false;
  let vetoRetryChecked = 0;
  let vetoRetryPassed = 0;
  let matchedMetricsBeforeIsolatedRetry: TrackMetrics | undefined;
  const selfMutatedScopesOracle = new Set<string>();
  const activeTaskHandles = new Map<string, { readonly localId: string; readonly settle: (s: AgentTaskSettlement['status']) => void }>();

  try {
    await agent.ready;
    agent.get(IDynamicPromptInjection);
    agent.get(ISshConnectionGateService);
    agent.get(IAgentHookRules);
    const defaultProfile = agent.get(IBuiltinAgentProfileLoader).getDefault();
    await agent.get(IAgentProfileService).applyProfile(defaultProfile);
    agent.configure({ tools: ['*'] });
    if (steeringText !== undefined && steeringText.trim().length > 0 && agent.kimiConfig.models?.['mock-model'] !== undefined) {
      const currentModel = agent.kimiConfig.models['mock-model'];
      agent.kimiConfig = {
        ...agent.kimiConfig,
        models: {
          ...agent.kimiConfig.models,
          'mock-model': {
            ...currentModel,
            cognition: {
              steering: 'cognition/steering.md',
              steeringOnTurn: options.steeringConfig?.steeringOnTurn ?? true,
              steeringOnInput: options.steeringConfig?.steeringOnInput ?? true,
              steeringIntervalSteps: options.steeringConfig?.steeringIntervalSteps ?? 0,
            },
          },
        },
      };
      await agent.get(IAgentProfileService).bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: 'mock-model' });
    }

    const contextMemory = agent.get(IAgentContextMemoryService);
    const dispatcher = agent.get(IEventDispatcher);
    const loop = agent.get(IAgentLoopService);
    const eventBus = agent.get(IEventBus);
    const injector = agent.get(IAgentContextInjectorService);
    const projector = agent.get(IAgentContextProjectorService);
    const ports = agent.get(IPluginExtensionPortRegistryReader);
    const toolRegistry = agent.get(IAgentToolRegistryService);
    const toolSelect = agent.get(IAgentToolSelectService);
    const taskService = agent.get(IAgentTaskService);
    const sessionState = agent.get(ISessionStateService);
    const discovery = agent.get(IAgentsMdDiscoveryService);
    const runtimeSvc = agent.get(IAgentRuntimeService);
    if (hasSshInSession) {
      Object.defineProperty(runtimeSvc, 'nativeSshEnabled', { value: () => true, configurable: true });
    }

    const ensureE5Registered = (sectionKey: string): void => {
      if (registeredE5Keys.has(sectionKey)) return;
      const slash = sectionKey.indexOf('/');
      if (slash <= 0) return;
      const pluginId = sectionKey.slice(0, slash);
      const sectionId = sectionKey.slice(slash + 1);
      registeredE5Keys.add(sectionKey);
      const ns = `plugin:${pluginId}`;
      const toolName = `plugin__${pluginId.replaceAll('-', '_')}__probe`;
      if (!registeredPluginTools.has(toolName)) {
        registeredPluginTools.add(toolName);
        toolRegistry.register(
          {
            name: toolName,
            description: `Replay proxy tool for ${pluginId}`,
            parameters: { type: 'object', properties: {} },
            foregroundPolicy: 'instant',
            resolveExecution: () => ({
              approvalRule: toolName,
              accesses: [],
              execute: async () => {
                guardrails.toolSideEffects += 1;
                throw new Error('Replay proxy tool execution blocked');
              },
            }),
          },
          {
            source: 'plugin',
            disclosure: 'deferred',
            discovery: { namespace: ns },
          },
        );
      }
      ports.registerPromptSection({
        pluginId,
        sectionId,
        order: 0,
        hostTopology: currentE5Bodies.get(sectionKey)?.hostTopology ?? true,
        render: (ctx) => {
          const mode: 'cold' | 'active' | 'unknown' = ctx.toolContext === 'cold' ? 'cold' : ctx.toolContext === 'active' ? 'active' : 'unknown';
          stepE5ToolContexts.set(sectionKey, mode);
          const entry = currentE5Bodies.get(sectionKey);
          if (entry === undefined) return '';
          if (mode === 'cold' && (pluginId === 'kiki-cua' || pluginId === 'kiki-v42') && !entry.body.toLowerCase().includes('takeover')) {
            return '';
          }
          return entry.body;
        },
      });
    };

    for (const k of currentE5Bodies.keys()) ensureE5Registered(k);

    if (window.warmup.initialDynamicSnapshot !== undefined) {
      await dispatcher.dispatch(new ProfileDynamicSnapshot(window.warmup.initialDynamicSnapshot));
    }

    if (sshRecords.size > 0) {
      const memberships: Record<string, string> = {};
      for (const entry of sshRecords.values()) {
        memberships[entry.id] = sshHostFingerprint(entry.record, entry.target);
      }
      if (sessionState.has(sessionSshHostsKey)) {
        sessionState.set(sessionSshHostsKey, memberships);
      }
    }

    for (const info of window.warmup.initialActiveTasks.values()) {
      const handle = createNoopAgentTask(info);
      const localId = taskService.registerTask(handle.task, { detached: true, terminalNotificationSuppressed: true });
      activeTaskHandles.set(info.taskId, { localId, settle: handle.settle });
    }

    const sourceTagByMessage = new WeakMap<ContextMessage, string>();
    const oShadowHistory = new HistoryAccumulator();
    oShadowHistory.messages = [...window.warmup.initialContextMessages];

    let warmupSeedIdx = 0;
    for (const msg of window.warmup.initialContextMessages) {
      if (msg.origin?.kind === 'injection') continue;
      warmupSeedIdx += 1;
      const tag = `warmup#${warmupSeedIdx}`;
      const tagged: ContextMessage = { ...msg, source: { ...msg.source, ref: tag } };
      sourceTagByMessage.set(msg, tag);
      contextMemory.append(tagged);
    }

    let currentTurnId = window.warmup.initialTurnId;
    let currentStepInTurn = 0;
    let pendingLogicalStepId: string | undefined;
    let pendingAttempt = 1;
    let firstStepOfTurn = false;
    let activeToolCalls = new Map<string, { readonly call: ToolCall; readonly args: unknown; readonly accesses: ToolAccesses; readonly vetoed: boolean; readonly vetoResult?: ExecutableToolResult }>();
    let pendingVetoRetryChecks: Array<{ readonly call: ToolCall; readonly args: unknown; readonly accesses: ToolAccesses }> = [];
    const signal = new AbortController().signal;

    const recordNewInjectionsSince = (beforeCount: number, ordinal: number, time: number | null): void => {
      const afterHistory = contextMemory.get();
      for (let i = beforeCount; i < afterHistory.length; i++) {
        const msg = afterHistory[i]!;
        if (msg.origin?.kind === 'injection') {
          collector.recordInjection(msg, afterHistory.slice(0, i), ordinal, time, stepE5ToolContexts);
        }
      }
      stepE5ToolContexts.clear();
    };

    const recordsToProcess = options.maxWindowRecords === undefined
      ? window.windowRecords
      : window.windowRecords.slice(0, options.maxWindowRecords);

    for (const item of recordsToProcess) {
      if (options.stopBeforeOrdinal !== undefined && item.ordinal >= options.stopBeforeOrdinal) break;
      const rec = item.record;
      const time = typeof rec.time === 'number' ? rec.time : null;

      if (rec.type === 'turn.prompt') {
        currentTurnId = typeof rec['turnId'] === 'number' ? rec['turnId'] : currentTurnId + 1;
        currentStepInTurn = 0;
        firstStepOfTurn = true;
        const origin = (rec['origin'] as PromptOrigin | undefined) ?? { kind: 'user' };
        collector.noteTurn(origin);
        eventBus.publish(new TurnStarted({ turnId: currentTurnId, origin }));
      } else if (rec.type === 'hook.step.prepared') {
        if (typeof rec['logicalStepId'] === 'string') pendingLogicalStepId = rec['logicalStepId'];
      } else if (rec.type === 'turn.step.retrying') {
        collector.noteRetry();
        pendingAttempt = typeof rec['nextAttempt'] === 'number' ? rec['nextAttempt'] : pendingAttempt + 1;
      } else if (rec.type === 'profile.dynamic_snapshot') {
        collector.noteDynamicSnapshotRecord();
        const ctx = rec['context'] as SystemPromptContext | undefined;
        if (ctx !== undefined) {
          if (typeof ctx.agentsMd === 'string' && ctx.agentsMd.includes('<!-- From: ')) {
            for (const block of parseAgentsMdBlocks(ctx.agentsMd)) {
              if (!block.isAlias) {
                historicalFs.seedFile(block.sourcePath, block.body);
                discovery.invalidate(runtimeSvc.inspect(), block.scope);
              }
            }
          }
          const content = typeof rec['content'] === 'string' ? rec['content'] : dynamicPromptContent(ctx);
          const hash = typeof rec['hash'] === 'string' ? rec['hash'] : dynamicPromptSnapshotHash(ctx);
          await dispatcher.dispatch(new ProfileDynamicSnapshot({
            enabled: rec['enabled'] === true,
            revision: typeof rec['revision'] === 'number' ? rec['revision'] : 1,
            context: ctx,
            content,
            hash,
          }));
        }
      } else if (rec.type === 'task.started') {
        const info = rec['info'] as AgentTaskInfo | undefined;
        if (info?.taskId !== undefined && !activeTaskHandles.has(info.taskId)) {
          const handle = createNoopAgentTask(info);
          const localId = taskService.registerTask(handle.task, { detached: true, terminalNotificationSuppressed: true });
          activeTaskHandles.set(info.taskId, { localId, settle: handle.settle });
        }
      } else if (rec.type === 'task.terminated') {
        const info = rec['info'] as AgentTaskInfo | undefined;
        if (info?.taskId !== undefined) {
          const handle = activeTaskHandles.get(info.taskId);
          if (handle !== undefined) {
            handle.settle(info.status === 'failed' ? 'failed' : info.status === 'killed' ? 'killed' : 'completed');
            activeTaskHandles.delete(info.taskId);
          }
        }
      } else if (rec.type === 'context_rebuild.reported') {
        const before = contextMemory.get().length;
        await injector.reconcileAllAtSafeBoundary();
        recordNewInjectionsSince(before, item.ordinal, time);
      } else if (rec.type === 'context.apply_compaction') {
        const payload = rec as unknown as ContextApplyCompactionPayload;
        const oBefore = oShadowHistory.messages;
        const origCompacted = 'compactedCount' in payload && typeof payload.compactedCount === 'number'
          ? payload.compactedCount
          : 'count' in payload && typeof payload.count === 'number'
            ? payload.count
            : oBefore.length;
        let anchorTag: string | undefined;
        for (let i = origCompacted; i < oBefore.length; i++) {
          const candidate = oBefore[i]!;
          if (candidate.origin?.kind !== 'injection') {
            anchorTag = sourceTagByMessage.get(candidate) ?? candidate.source?.ref;
            if (anchorTag !== undefined) break;
          }
        }
        const bMsgs = contextMemory.get();
        let mappedCompactedCount = bMsgs.length;
        if (anchorTag !== undefined) {
          const idx = bMsgs.findIndex((m) => m.source?.ref === anchorTag);
          if (idx >= 0) mappedCompactedCount = idx;
        }
        if (mappedCompactedCount !== origCompacted) compactionAnchorRemaps += 1;
        collector.noteCompaction(item.ordinal, time, rec, activeTaskHandles.size);
        const summaryText = 'summary' in payload && typeof payload.summary === 'string'
          ? payload.summary
          : 'contextSummary' in payload && typeof payload.contextSummary === 'string'
            ? payload.contextSummary
            : 'compacted';
        const contextSummaryText = 'contextSummary' in payload && typeof payload.contextSummary === 'string'
          ? payload.contextSummary
          : undefined;
        contextMemory.applyCompaction({
          summary: summaryText,
          contextSummary: contextSummaryText,
          fileReads: payload.fileReads,
          compactedCount: mappedCompactedCount,
          tokensBefore: payload.tokensBefore ?? 0,
          tokensAfter: payload.tokensAfter,
          summaryOutputTokens: payload.summaryOutputTokens,
          keptUserMessageCount: payload.keptUserMessageCount,
          keptHeadUserMessageCount: payload.keptHeadUserMessageCount,
          appendedInjectionCount: payload.appendedInjectionCount,
          droppedCount: payload.droppedCount,
          strategy: payload.strategy,
          shapeVersion: payload.shapeVersion,
          reasonCodes: payload.reasonCodes,
          fallbackFrom: payload.fallbackFrom,
        });
        await dispatcher.flush();
      } else if (rec.type === 'context.undo') {
        const count = typeof rec['count'] === 'number' ? rec['count'] : 0;
        if (count > 0) {
          collector.noteUndo();
          contextMemory.undo(count);
          await dispatcher.flush();
        }
      } else if (rec.type === 'context.clear') {
        await contextMemory.clear();
        await dispatcher.flush();
      } else if (rec.type === 'context.append_message') {
        const msg = rec['message'] as ContextMessage | undefined;
        if (msg !== undefined) {
          if (msg.origin?.kind === 'injection') {
            const variant = msg.origin.variant;
            const text = messageText(msg);
            if (variant === 'agents_md') {
              for (const block of parseAgentsMdBlocks(text)) {
                if (!block.isAlias) {
                  historicalFs.seedFile(block.sourcePath, block.body);
                  discovery.invalidate(runtimeSvc.inspect(), block.scope);
                }
              }
            } else if (variant === 'plugin_prompt_sections') {
              const parsed = parseE5BlocksFromText(text);
              for (const [k, v] of Object.entries(parsed)) {
                currentE5Bodies.set(k, { body: v.body, hostTopology: v.hostTopology });
                ensureE5Registered(k);
              }
              if (msg.origin.disclosure !== undefined && typeof msg.origin.disclosure === 'object') {
                for (const [k, v] of Object.entries(msg.origin.disclosure as Record<string, { body?: string; hostTopology?: boolean }>)) {
                  if (typeof v?.body === 'string') {
                    currentE5Bodies.set(k, { body: v.body, hostTopology: v.hostTopology !== false });
                    ensureE5Registered(k);
                  }
                }
              }
            } else if (variant === 'ssh_hosts') {
              const entries = parseSshDisclosure(msg.origin.disclosure);
              const nextMembership: Record<string, string> = {};
              for (const entry of entries) {
                sshRecords.set(entry.id, entry);
                nextMembership[entry.id] = entry.fingerprint;
              }
              if (sessionState.has(sessionSshHostsKey)) {
                sessionState.set(sessionSshHostsKey, nextMembership);
              }
            } else if (variant === 'capability_delta') {
              for (const part of capabilityDeltaParts(msg)) {
                if (part.variant === 'nb_search_capabilities' && part.disclosure !== undefined && typeof part.disclosure === 'object') {
                  const d = part.disclosure as { search?: string; fetch?: string };
                  currentNbSearch = { search: d.search, fetch: d.fetch };
                }
              }
            } else if (variant.startsWith('hook_rule/')) {
              const d = msg.origin.disclosure as { hookId?: string; eventId?: string } | undefined;
              const hookId = d?.hookId ?? variant.slice('hook_rule/'.length);
              const shortId = hookId.includes('/') ? hookId.slice(hookId.indexOf('/') + 1) : hookId;
              const body = unwrapSystemReminder(text).replace(/^Hook guidance \([^)]+\):\r?\n/, '').trim();
              const eventName = d?.eventId?.startsWith('prompt/') ? 'prompt.submit' : 'step.before';
              if (!currentHookRules.rules.some((r) => r.id === hookId)) {
                const parsed = HookRuleSchema.safeParse({
                  id: shortId,
                  event: eventName,
                  action: { type: 'inject', text: body || 'Hook guidance.' },
                });
                if (parsed.success) {
                  const nextRules = [...currentHookRules.rules, {
                    rule: parsed.data,
                    id: hookId,
                    namespace: 'user' as const,
                    path: '/replay/hooks.toml',
                    mutable: true,
                    active: true,
                    contentHash: hookHash(parsed.data),
                    semanticHash: hookHash({ event: parsed.data.event, match: parsed.data.match, cadence: parsed.data.cadence }),
                    text: parsed.data.action.type === 'inject' ? parsed.data.action.text : undefined,
                  }];
                  currentHookRules = { revision: hookHash(nextRules.map((r) => r.rule)), rules: nextRules, diagnostics: [] };
                }
              }
            }
          } else {
            if (msg.origin?.kind === 'system_trigger' && msg.origin.name === 'stop_hook') {
              collector.noteStopHookTrigger();
            }
            const tag = `src#${item.ordinal}`;
            sourceTagByMessage.set(msg, tag);
            await dispatcher.dispatch(new ContextAppendMessage({
              message: { ...msg, source: { ...msg.source, ref: tag } },
            }));
          }
        }
      } else if (rec.type === 'llm.request') {
        const kind = rec['kind'];
        if (kind === undefined || kind === 'loop') {
          currentStepInTurn += 1;
          const logicalStepId = pendingLogicalStepId ?? `step#${collector.loopSteps + 1}`;
          pendingLogicalStepId = undefined;
          const stepId = `${logicalStepId}:a${pendingAttempt}`;
          collector.noteLoopStep(logicalStepId);
          const beforeCount = contextMemory.get().length;
          selfMutatedScopesOracle.clear();
          await loop.hooks.onWillBeginStep.run({
            turnId: currentTurnId,
            step: currentStepInTurn,
            stepId,
            logicalStepId,
            attempt: pendingAttempt,
            firstStepOfTurn,
            signal,
          });
          firstStepOfTurn = false;
          pendingAttempt = 1;
          recordNewInjectionsSince(beforeCount, item.ordinal, time);

          if (pendingVetoRetryChecks.length > 0) {
            const checks = pendingVetoRetryChecks;
            pendingVetoRetryChecks = [];
            for (const check of checks) {
              vetoRetryChecked += 1;
              const retryVeto = await replayExecutor.checkWillExecute(currentTurnId, check.call, check.args, check.accesses, signal);
              if (retryVeto === undefined) {
                vetoRetryPassed += 1;
                collector.agentsMdVetoRetryPassCount += 1;
              }
            }
          }

          const projected = projector.project(contextMemory.get());
          collector.projectedInjectionMessages = projected.filter((m) =>
            m.role === 'user' && m.content.some((p) => p.type === 'text' && p.text.startsWith('<system-reminder>')),
          ).length;
          assertGuardrailsZero(guardrails, `session=${window.spec.sessionPrefix} step=${collector.loopSteps}`);
        }
      } else if (rec.type === 'context.append_loop_event') {
        const ev = rec['event'] as LoopRecordedEvent | undefined;
        if (ev !== undefined) {
          if (ev.type === 'tool.call') {
            const directNs = extractPluginNamespaceFromTool(ev.name);
            if (directNs !== undefined) collector.notePluginToolActivation(directNs);
            if (ev.name === SELECT_TOOLS_TOOL_NAME) {
              for (const ns of extractSelectToolsNamespaces(ev.args)) {
                collector.notePluginToolActivation(ns);
                const proxyName = `plugin__${ns.slice('plugin:'.length).replaceAll('-', '_')}__probe`;
                if (registeredPluginTools.has(proxyName)) {
                  toolSelect.load([proxyName]);
                }
              }
            }
            const call: ToolCall = {
              type: 'function',
              id: ev.toolCallId,
              name: ev.name,
              arguments: ev.args === undefined ? null : JSON.stringify(ev.args),
            };
            const accesses = inferToolAccesses(ev.name, ev.args, cwd);
            const veto = options.suppressWriteVetoForTest === true
              ? undefined
              : await replayExecutor.checkWillExecute(currentTurnId, call, ev.args, accesses, signal);
            const vetoed = veto !== undefined;
            if (!vetoed) {
              const writeFileAccesses = accesses.filter(
                (a): a is Extract<ToolAccesses[number], { readonly kind: 'file' }> =>
                  a.kind === 'file' && a.workspaceRoot !== true && (a.operation === 'write' || a.operation === 'readwrite'),
              );
              const writeTarget = resolveReplayToolTarget(ev.args);
              const isRemoteHost = writeTarget.host !== undefined && writeTarget.host !== 'local';
              if (isWriteToolName(ev.name)) {
                if (isRemoteHost || writeFileAccesses.length === 0) {
                  collector.agentsMdUnassessedWriteCount += 1;
                } else {
                  collector.agentsMdAssessedWriteCount += 1;
                  if (
                    hasUncoveredRequiredInstruction(
                      writeFileAccesses,
                      historicalFs,
                      cwd,
                      pathClass,
                      contextMemory.get(),
                      window.warmup.initialRootInstructionFiles,
                      selfMutatedScopesOracle,
                    )
                  ) {
                    collector.agentsMdUnapprovedWritePassCount += 1;
                  }
                }
              }
              for (const acc of writeFileAccesses) {
                if (basename(acc.path).toLowerCase() === 'agents.md') {
                  const dir = dirname(acc.path);
                  const scope = basename(dir).toLowerCase() === '.kiki' ? dirname(dir) : dir;
                  selfMutatedScopesOracle.add(normalizePathKey(scope, pathClass));
                }
              }
            }
            if (vetoed) {
              collector.agentsMdVetoCount += 1;
              vetoForks += 1;
              firstDivergenceStep ??= collector.loopSteps;
              firstDivergenceOrdinal ??= item.ordinal;
              if (vetoPolicy === 'stop_at_veto') {
                await replayExecutor.emitDidExecute(currentTurnId, call, ev.args, accesses, 'vetoed', veto, signal);
                const projected = projector.project(contextMemory.get());
                collector.projectedInjectionMessages = projected.filter((m) =>
                  m.role === 'user' && m.content.some((p) => p.type === 'text' && p.text.startsWith('<system-reminder>')),
                ).length;
                vetoRetryChecked += 1;
                const retryBeforeCount = contextMemory.get().length;
                await loop.hooks.onWillBeginStep.run({
                  turnId: currentTurnId,
                  step: currentStepInTurn + 1,
                  stepId: `isolated-veto-retry#${item.ordinal}:a1`,
                  logicalStepId: `isolated-veto-retry#${item.ordinal}`,
                  attempt: 1,
                  firstStepOfTurn: false,
                  signal,
                });
                const retryVeto = await replayExecutor.checkWillExecute(currentTurnId, call, ev.args, accesses, signal);
                if (retryVeto === undefined) {
                  vetoRetryPassed += 1;
                  collector.agentsMdVetoRetryPassCount += 1;
                }
                const afterRetry = contextMemory.get();
                if (afterRetry.length > retryBeforeCount) {
                  stepE5ToolContexts.clear();
                }
                matchedMetricsBeforeIsolatedRetry = collector.finalize();
                stoppedAtVeto = true;
                break;
              }
              pendingVetoRetryChecks.push({ call, args: ev.args, accesses });
            }
            activeToolCalls.set(ev.toolCallId, { call, args: ev.args, accesses, vetoed, vetoResult: veto });
          } else if (ev.type === 'tool.result') {
            const tracked = activeToolCalls.get(ev.toolCallId);
            if (tracked !== undefined) {
              activeToolCalls.delete(ev.toolCallId);
              if (ev.result.fileRead !== undefined) {
                const f = ev.result.fileRead.file;
                if (!historicalFs.realpath) {
                  historicalFs.seedDir(f.scope);
                }
              }
              const toolRes: ExecutableToolResult = tracked.vetoed && tracked.vetoResult !== undefined
                ? tracked.vetoResult
                : {
                    output: typeof ev.result.output === 'string' ? ev.result.output : [...ev.result.output] as ContentPart[],
                    isError: ev.result.isError,
                    note: ev.result.note,
                    runtimeId: ev.result.runtimeId,
                    fileRead: ev.result.fileRead,
                  };
              await replayExecutor.emitDidExecute(
                currentTurnId,
                tracked.call,
                tracked.args,
                tracked.accesses,
                tracked.vetoed ? 'vetoed' : 'executed',
                toolRes,
                signal,
              );
              if (tracked.vetoed) {
                oShadowHistory.applyRecord(rec);
                continue;
              }
            }
          }
          await dispatcher.dispatch(new ContextAppendLoopEvent({ event: ev }));
        }
      }

      oShadowHistory.applyRecord(rec);
    }

    assertGuardrailsZero(guardrails, `session=${window.spec.sessionPrefix} final`);
    const finalHistoryMessages = [...contextMemory.get()];
    return {
      metrics: matchedMetricsBeforeIsolatedRetry ?? collector.finalize(),
      vetoForks,
      compactionAnchorRemaps,
      firstDivergenceStep,
      firstDivergenceOrdinal,
      stoppedAtVeto,
      vetoRetryChecked,
      vetoRetryPassed,
      finalHistoryMessages,
    };
  } finally {
    for (const handle of activeTaskHandles.values()) handle.settle('killed');
    activeTaskHandles.clear();
    await agent.dispose();
  }
}

function buildDomainEvidence(
  trackO: TrackMetrics,
  trackB: TrackMetrics,
  vetoForks: number,
  isSyntheticExact: boolean,
): readonly DomainEvidenceRecord[] {
  if (isSyntheticExact) {
    return [
      { domain: 'agents_md', evidenceTier: vetoForks > 0 ? 'fork' : 'exact', inputGaps: [] },
      { domain: 'memory', evidenceTier: 'exact', inputGaps: [] },
      { domain: 'e5_plugin_prompt_sections', evidenceTier: 'exact', inputGaps: [] },
      { domain: 'model_steering', evidenceTier: 'exact', inputGaps: [] },
      { domain: 'ssh_hosts', evidenceTier: 'exact', inputGaps: [] },
      { domain: 'hook_rules', evidenceTier: 'exact', inputGaps: [] },
      { domain: 'background_task_status', evidenceTier: 'exact', inputGaps: [] },
      { domain: 'capability_delta', evidenceTier: 'exact', inputGaps: [] },
    ];
  }
  return [
    {
      domain: 'agents_md',
      evidenceTier: vetoForks > 0 ? 'fork' : 'projection-only',
      inputGaps: [
        'Historical filesystem tree outside disclosed AGENTS.md files is not persisted in wire.jsonl; first known directory bodies are seeded from observed disclosures in the window',
        'Recorded tool args alone do not preserve exact resolved accesses for arbitrary shell/MCP writes',
      ],
      notes: `O count=${trackO.agentsMd.count} (${trackO.agentsMd.utf16CharsTotal}c), B count=${trackB.agentsMd.count} (${trackB.agentsMd.utf16CharsTotal}c), vetoForks=${vetoForks}`,
    },
    {
      domain: 'memory',
      evidenceTier: 'projection-only',
      inputGaps: [
        'Unselected memory store entries and historical SQLite store snapshots at each step are not persisted in wire.jsonl',
        'Raw IMemorySelector discover/judge RPC prompts, latencies, and non-selected candidate verdicts are not persisted in wire.jsonl',
      ],
      notes: `O FULL=${trackO.memory.runtimeSnapshotFullCount}, memOnly=${trackO.memory.runtimeSnapshotMemOnlyCount}; B FULL=${trackB.memory.runtimeSnapshotFullCount}, memOnly=${trackB.memory.runtimeSnapshotMemOnlyCount}`,
    },
    {
      domain: 'e5_plugin_prompt_sections',
      evidenceTier: 'projection-only',
      inputGaps: [
        'Unemitted cold device/seat/phone inventories and external plugin IPC probe responses are not persisted in wire.jsonl',
        'Replay uses a synthetic CUA/v42-only text-based takeover proxy renderer rather than production plugin slot execution',
      ],
      notes: `O msgs=${trackO.e5.messageCount} sections=${trackO.e5.sectionEmitCount}; B msgs=${trackB.e5.messageCount} sections=${trackB.e5.sectionEmitCount}`,
    },
    {
      domain: 'model_steering',
      evidenceTier: 'projection-only',
      inputGaps: [
        'Historical hot-switched cognition config.toml files and per-source steering overrides are inferred from wire disclosures/revisions; zero events on both sides do not establish exactness',
      ],
    },
    {
      domain: 'ssh_hosts',
      evidenceTier: 'projection-only',
      inputGaps: [
        'Transient SSH lease cache probes between steps are not persisted in wire.jsonl; zero events on both sides do not establish exactness',
      ],
    },
    {
      domain: 'hook_rules',
      evidenceTier: 'projection-only',
      inputGaps: [
        'Full historical hooks.toml matchers/cadence definitions beyond observed hook_rule/* disclosures are not persisted in wire.jsonl; zero events on both sides do not establish exactness',
      ],
    },
    {
      domain: 'background_task_status',
      evidenceTier: 'projection-only',
      inputGaps: [
        'Live external process and media recovery handles outside wire.jsonl are not persisted; zero events on both sides do not establish exactness',
      ],
    },
    {
      domain: 'capability_delta',
      evidenceTier: 'projection-only',
      inputGaps: [
        'Historical nb-search provider probe results and full caller profile catalog state outside emitted capability_delta parts are not persisted in wire.jsonl',
      ],
    },
  ];
}

function buildAuditCrossCheck(
  auditRef: WireAuditEntryRef | undefined,
  integrity: WireIntegrityReport,
  trackO: TrackMetrics,
): AuditCrossCheck | undefined {
  if (auditRef === undefined) return undefined;
  const auditMdChars = auditRef.cat_stats?.['agents_md']?.total_chars ?? null;
  const matchesAudit =
    auditRef.llm_steps === trackO.loopSteps &&
    auditRef.compactions === trackO.compactions &&
    auditRef.inj_count === trackO.totalInjections &&
    (auditRef.inj_chars_total === trackO.totalInjectionsUtf16Chars ||
      auditRef.inj_chars_total === trackO.totalInjectionsCodePoints);
  return {
    auditEvents: auditRef.n_events,
    observedEvents: integrity.windowLines,
    auditLoopSteps: auditRef.llm_steps,
    observedLoopSteps: trackO.loopSteps,
    auditCompactions: auditRef.compactions,
    observedCompactions: trackO.compactions,
    auditInjections: auditRef.inj_count,
    observedInjections: trackO.totalInjections,
    auditInjectionChars: auditRef.inj_chars_total,
    observedInjectionChars: trackO.totalInjectionsUtf16Chars,
    observedInjectionCodePoints: trackO.totalInjectionsCodePoints,
    auditAgentsMdChars: auditMdChars,
    observedAgentsMdChars: trackO.agentsMd.utf16CharsTotal,
    matchesAudit,
  };
}

function computeSummaryDigest(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export interface ReplayOptions {
  readonly headCommit?: string;
  readonly trackBOptions?: TrackBOptions;
  readonly isSyntheticExact?: boolean;
  readonly includeFixedTrajectoryPressure?: boolean;
  readonly includeFinalHistoryMessages?: boolean;
}

/** Runs end-to-end strictly read-only, zero-external-request Track O + Track B replay on a single pinned wire window. */
export async function replaySessionWindow(
  spec: ReplayWindowSpec,
  options: ReplayOptions = {},
): Promise<SessionReplayResult> {
  const guardrails = createEmptyGuardrails();
  return withZeroExternalGuard(guardrails, async () => {
    const normalized = await readPinnedWireWindow(spec, guardrails);
    const trackO = foldTrackO(normalized);
    const trackBResult = await runTrackB(normalized, guardrails, options.trackBOptions);
    const commonPrefixCutoff =
      options.trackBOptions?.stopBeforeOrdinal ??
      (trackBResult.stoppedAtVeto ? (trackBResult.firstDivergenceOrdinal ?? undefined) : undefined);
    const trackOCommonPrefix =
      commonPrefixCutoff !== undefined ? foldTrackO(normalized, commonPrefixCutoff) : trackO;

    let fixedTrajectoryPressure: FixedTrajectoryPressureSummary | undefined;
    if (options.includeFixedTrajectoryPressure === true && trackBResult.stoppedAtVeto) {
      const pressureResult = await runTrackB(normalized, guardrails, {
        ...options.trackBOptions,
        stopBeforeOrdinal: undefined,
        vetoPolicy: 'fixed_trajectory_pressure',
      });
      fixedTrajectoryPressure = {
        metrics: pressureResult.metrics,
        vetoForks: pressureResult.vetoForks,
        vetoRetryChecked: pressureResult.vetoRetryChecked,
        vetoRetryPassed: pressureResult.vetoRetryPassed,
      };
    }

    assertGuardrailsZero(guardrails, `replaySessionWindow(${spec.sessionKey})`);

    const allVariants = new Set([...Object.keys(trackOCommonPrefix.byVariant), ...Object.keys(trackBResult.metrics.byVariant)]);
    const obVariantDeltas: Record<string, { readonly oCount: number; readonly bCount: number; readonly oChars: number; readonly bChars: number }> = {};
    for (const v of [...allVariants].toSorted()) {
      const o = trackOCommonPrefix.byVariant[v];
      const b = trackBResult.metrics.byVariant[v];
      obVariantDeltas[v] = {
        oCount: o?.count ?? 0,
        bCount: b?.count ?? 0,
        oChars: o?.utf16CharsTotal ?? 0,
        bChars: b?.utf16CharsTotal ?? 0,
      };
    }

    const domainEvidence = buildDomainEvidence(
      trackOCommonPrefix,
      trackBResult.metrics,
      trackBResult.vetoForks,
      options.isSyntheticExact === true,
    );
    const auditCrossCheck = buildAuditCrossCheck(spec.auditRef, normalized.integrity, trackO);

    const summaryCore = {
      sessionKey: spec.sessionKey,
      windowSha256: normalized.integrity.windowSha256,
      trackO,
      trackOCommonPrefix,
      trackB: trackBResult.metrics,
      fixedTrajectoryPressure,
      vetoForks: trackBResult.vetoForks,
      stoppedAtVeto: trackBResult.stoppedAtVeto,
      vetoRetryChecked: trackBResult.vetoRetryChecked,
      vetoRetryPassed: trackBResult.vetoRetryPassed,
      compactionAnchorRemaps: trackBResult.compactionAnchorRemaps,
      firstDivergenceStep: trackBResult.firstDivergenceStep,
      firstDivergenceOrdinal: trackBResult.firstDivergenceOrdinal,
    };

    return {
      sessionKey: spec.sessionKey,
      sessionPrefix: spec.sessionPrefix,
      group: spec.group,
      headCommit: options.headCommit,
      integrity: normalized.integrity,
      guardrails,
      auditCrossCheck,
      trackO,
      trackOCommonPrefix,
      trackB: trackBResult.metrics,
      ...(fixedTrajectoryPressure !== undefined ? { fixedTrajectoryPressure } : {}),
      domainEvidence,
      divergenceSummary: {
        vetoForks: trackBResult.vetoForks,
        stoppedAtVeto: trackBResult.stoppedAtVeto,
        vetoRetryChecked: trackBResult.vetoRetryChecked,
        vetoRetryPassed: trackBResult.vetoRetryPassed,
        compactionAnchorRemaps: trackBResult.compactionAnchorRemaps,
        firstDivergenceStep: trackBResult.firstDivergenceStep,
        firstDivergenceOrdinal: trackBResult.firstDivergenceOrdinal,
        obVariantDeltas,
      },
      ...(options.includeFinalHistoryMessages === true ? { finalHistoryMessages: trackBResult.finalHistoryMessages } : {}),
      summaryDigest: computeSummaryDigest(summaryCore),
    };
  });
}

export interface SuiteReplayOptions {
  readonly sessionsRoot: string;
  readonly auditData: Readonly<Record<string, WireAuditEntryRef>>;
  readonly headCommit: string;
  readonly sessionPrefixes?: readonly string[];
  readonly verifyDeterminismPrefix?: string;
  readonly verifyDeterminismAll?: boolean;
  readonly includeFixedTrajectoryPressure?: boolean;
  readonly stopBeforeOrdinalsBySession?: Readonly<Record<string, number>>;
}

/** Runs the full real-session baseline suite across the 5 primary + 4 secondary frozen windows. */
export async function replayAuditSuite(options: SuiteReplayOptions): Promise<ReplaySuiteReport> {
  const prefixes = options.sessionPrefixes ?? ALL_SESSIONS;
  const primarySet = new Set<string>(PRIMARY_SESSIONS);
  const results: SessionReplayResult[] = [];
  const guardrailsTotal = createEmptyGuardrails();

  const buildSpec = async (prefix: string): Promise<ReplayWindowSpec> => {
    const sessionKey = `session_${prefix}`;
    const auditRef = options.auditData[sessionKey];
    if (auditRef === undefined) {
      throw new Error(`Missing audit window metadata for ${sessionKey}`);
    }
    const wirePath = await resolveUniqueSessionWirePath(options.sessionsRoot, prefix);
    return {
      sessionKey,
      sessionPrefix: prefix,
      group: primarySet.has(prefix) ? 'primary' : 'secondary',
      logicalStart: auditRef.logical_start,
      windowBytes: auditRef.window_bytes,
      wirePath,
      auditRef,
    };
  };

  for (const prefix of prefixes) {
    const spec = await buildSpec(prefix);
    const stopBeforeOrdinal = options.stopBeforeOrdinalsBySession?.[prefix];
    const res = await replaySessionWindow(spec, {
      headCommit: options.headCommit,
      includeFixedTrajectoryPressure: options.includeFixedTrajectoryPressure,
      trackBOptions: stopBeforeOrdinal !== undefined ? { stopBeforeOrdinal } : undefined,
    });
    results.push(res);
    guardrailsTotal.providerAttempts += res.guardrails.providerAttempts;
    guardrailsTotal.selectorTransportAttempts += res.guardrails.selectorTransportAttempts;
    guardrailsTotal.toolSideEffects += res.guardrails.toolSideEffects;
    guardrailsTotal.networkAttempts += res.guardrails.networkAttempts;
    guardrailsTotal.readOnlyViolations += res.guardrails.readOnlyViolations;
  }

  let deterministicVerified = false;
  let deterministicScope: 'all' | 'subset' | 'none' = 'none';
  const deterministicVerifiedSessions: string[] = [];
  const toVerify = options.verifyDeterminismAll === true
    ? [...prefixes]
    : options.verifyDeterminismPrefix !== undefined
      ? [options.verifyDeterminismPrefix]
      : [];
  if (toVerify.length > 0) {
    let allMatched = true;
    for (const prefix of toVerify) {
      const first = results.find((r) => r.sessionPrefix === prefix);
      if (first === undefined) {
        allMatched = false;
        continue;
      }
      const spec = await buildSpec(prefix);
      const stopBeforeOrdinal = options.stopBeforeOrdinalsBySession?.[prefix];
      const second = await replaySessionWindow(spec, {
        headCommit: options.headCommit,
        includeFixedTrajectoryPressure: options.includeFixedTrajectoryPressure,
        trackBOptions: stopBeforeOrdinal !== undefined ? { stopBeforeOrdinal } : undefined,
      });
      if (first.summaryDigest === second.summaryDigest) {
        deterministicVerifiedSessions.push(prefix);
      } else {
        allMatched = false;
      }
    }
    deterministicVerified = allMatched && deterministicVerifiedSessions.length === toVerify.length;
    deterministicScope = toVerify.length === prefixes.length ? 'all' : 'subset';
  }

  const sumTrack = (pick: (r: SessionReplayResult) => TrackMetrics) => {
    let loopSteps = 0;
    let compactions = 0;
    let totalInjections = 0;
    let totalInjectionsUtf16Chars = 0;
    let totalInjectionsUtf8Bytes = 0;
    let agentsMdCount = 0;
    let agentsMdChars = 0;
    let runtimeSnapshotFullCount = 0;
    let runtimeSnapshotMemOnlyCount = 0;
    let e5Count = 0;
    let steeringCount = 0;
    let sshCount = 0;
    let hookRuleCount = 0;
    let backgroundTaskStatusCount = 0;
    for (const r of results) {
      const t = pick(r);
      loopSteps += t.loopSteps;
      compactions += t.compactions;
      totalInjections += t.totalInjections;
      totalInjectionsUtf16Chars += t.totalInjectionsUtf16Chars;
      totalInjectionsUtf8Bytes += t.totalInjectionsUtf8Bytes;
      agentsMdCount += t.agentsMd.count;
      agentsMdChars += t.agentsMd.utf16CharsTotal;
      runtimeSnapshotFullCount += t.memory.runtimeSnapshotFullCount;
      runtimeSnapshotMemOnlyCount += t.memory.runtimeSnapshotMemOnlyCount;
      e5Count += t.e5.messageCount;
      steeringCount += t.steering.count;
      sshCount += t.ssh.count;
      hookRuleCount += t.hooks.count;
      backgroundTaskStatusCount += t.backgroundTasks.count;
    }
    return {
      loopSteps,
      compactions,
      totalInjections,
      totalInjectionsUtf16Chars,
      totalInjectionsUtf8Bytes,
      agentsMdCount,
      agentsMdChars,
      agentsMdSharePct: totalInjectionsUtf16Chars === 0 ? 0 : round2((agentsMdChars * 100) / totalInjectionsUtf16Chars),
      runtimeSnapshotFullCount,
      runtimeSnapshotMemOnlyCount,
      e5Count,
      steeringCount,
      sshCount,
      hookRuleCount,
      backgroundTaskStatusCount,
    };
  };

  const totalsO = sumTrack((r) => r.trackO);
  const totalsOCommonPrefix = sumTrack((r) => r.trackOCommonPrefix ?? r.trackO);
  const totalsBBase = sumTrack((r) => r.trackB);
  const vetoForks = results.reduce((acc, r) => acc + r.divergenceSummary.vetoForks, 0);
  const stoppedAtVetoCount = results.filter((r) => r.divergenceSummary.stoppedAtVeto).length;
  const vetoRetryChecked = results.reduce((acc, r) => acc + r.divergenceSummary.vetoRetryChecked, 0);
  const vetoRetryPassed = results.reduce((acc, r) => acc + r.divergenceSummary.vetoRetryPassed, 0);
  const unapprovedWritePassCount = results.reduce((acc, r) => acc + r.trackB.agentsMd.unapprovedWritePassCount, 0);
  const assessedWriteCount = results.reduce((acc, r) => acc + r.trackB.agentsMd.assessedWriteCount, 0);
  const unassessedWriteCount = results.reduce((acc, r) => acc + r.trackB.agentsMd.unassessedWriteCount, 0);

  const hasPressure = options.includeFixedTrajectoryPressure === true;
  const totalsFixedTrajectoryPressure = hasPressure
    ? {
        ...sumTrack((r) => r.fixedTrajectoryPressure?.metrics ?? r.trackB),
        vetoForks: results.reduce((acc, r) => acc + (r.fixedTrajectoryPressure?.vetoForks ?? r.divergenceSummary.vetoForks), 0),
        vetoRetryChecked: results.reduce((acc, r) => acc + (r.fixedTrajectoryPressure?.vetoRetryChecked ?? r.divergenceSummary.vetoRetryChecked), 0),
        vetoRetryPassed: results.reduce((acc, r) => acc + (r.fixedTrajectoryPressure?.vetoRetryPassed ?? r.divergenceSummary.vetoRetryPassed), 0),
        unapprovedWritePassCount: results.reduce(
          (acc, r) => acc + (r.fixedTrajectoryPressure?.metrics.agentsMd.unapprovedWritePassCount ?? r.trackB.agentsMd.unapprovedWritePassCount),
          0,
        ),
        assessedWriteCount: results.reduce(
          (acc, r) => acc + (r.fixedTrajectoryPressure?.metrics.agentsMd.assessedWriteCount ?? r.trackB.agentsMd.assessedWriteCount),
          0,
        ),
        unassessedWriteCount: results.reduce(
          (acc, r) => acc + (r.fixedTrajectoryPressure?.metrics.agentsMd.unassessedWriteCount ?? r.trackB.agentsMd.unassessedWriteCount),
          0,
        ),
      }
    : undefined;

  return {
    schemaVersion: 2,
    headCommit: options.headCommit,
    sessionsRootLabel: basename(options.sessionsRoot),
    sessionsCount: results.length,
    primaryCount: results.filter((r) => r.group === 'primary').length,
    secondaryCount: results.filter((r) => r.group === 'secondary').length,
    deterministicVerified,
    deterministicScope,
    deterministicVerifiedSessions,
    totalsO,
    totalsOCommonPrefix,
    totalsB: {
      ...totalsBBase,
      vetoForks,
      stoppedAtVetoCount,
      vetoRetryChecked,
      vetoRetryPassed,
      unapprovedWritePassCount,
      assessedWriteCount,
      unassessedWriteCount,
    },
    ...(totalsFixedTrajectoryPressure !== undefined ? { totalsFixedTrajectoryPressure } : {}),
    guardrailsTotal,
    sessions: results,
  };
}

/** Formats a concise Markdown summary report for the frozen Track O + Track B/C replay ledger. */
export function formatBaselineMarkdown(report: ReplaySuiteReport): string {
  const detText = report.deterministicVerified
    ? `PASS (${report.deterministicScope}: ${report.deterministicVerifiedSessions.length}/${report.sessionsCount} 窗 summaryDigest 逐字节一致)`
    : report.deterministicScope === 'none'
      ? 'NOT_RUN'
      : `FAIL (${report.deterministicVerifiedSessions.length}/${report.sessionsCount})`;
  const lines: string[] = [
    '# 离线零请求重放账本（Track O 与服务重算 matched-prefix / pressure 分列）',
    '',
    `- 提交：\`${report.headCommit}\``,
    `- 窗口范围：${report.primaryCount} 条主线程 + ${report.secondaryCount} 条补充线程（共 ${report.sessionsCount} 窗，与 \`wire_injection_audit.json\` 逻辑区间严格对齐）`,
    `- 确定性复验：\`${detText}\``,
    `- 零外部请求护栏：\`providerAttempts=${report.guardrailsTotal.providerAttempts}, selectorTransportAttempts=${report.guardrailsTotal.selectorTransportAttempts}, toolSideEffects=${report.guardrailsTotal.toolSideEffects}, networkAttempts=${report.guardrailsTotal.networkAttempts}, readOnlyViolations=${report.guardrailsTotal.readOnlyViolations}\``,
    '',
    '## 1. 成对共同前缀总账（遇写前 veto 即停分叉，隔离无副作用重试核验）',
    '',
    '| 指标 | Track O（同前缀观察线） | 服务重算（matched-prefix） | Track O（全窗参照） |',
    '| --- | ---: | ---: | ---: |',
    `| loop 步数 | ${report.totalsOCommonPrefix.loopSteps} | ${report.totalsB.loopSteps} | ${report.totalsO.loopSteps} |`,
    `| 压缩次数 | ${report.totalsOCommonPrefix.compactions} | ${report.totalsB.compactions} | ${report.totalsO.compactions} |`,
    `| 注入总条数 | ${report.totalsOCommonPrefix.totalInjections} | ${report.totalsB.totalInjections} | ${report.totalsO.totalInjections} |`,
    `| 注入总 UTF-16 字符 | ${report.totalsOCommonPrefix.totalInjectionsUtf16Chars.toLocaleString('en-US')} | ${report.totalsB.totalInjectionsUtf16Chars.toLocaleString('en-US')} | ${report.totalsO.totalInjectionsUtf16Chars.toLocaleString('en-US')} |`,
    `| 注入总 UTF-8 字节 | ${report.totalsOCommonPrefix.totalInjectionsUtf8Bytes.toLocaleString('en-US')} | ${report.totalsB.totalInjectionsUtf8Bytes.toLocaleString('en-US')} | ${report.totalsO.totalInjectionsUtf8Bytes.toLocaleString('en-US')} |`,
    `| agents_md 条数 / 字符 / 占比 | ${report.totalsOCommonPrefix.agentsMdCount} / ${report.totalsOCommonPrefix.agentsMdChars.toLocaleString('en-US')}c (${report.totalsOCommonPrefix.agentsMdSharePct}%) | ${report.totalsB.agentsMdCount} / ${report.totalsB.agentsMdChars.toLocaleString('en-US')}c (${report.totalsB.agentsMdSharePct}%) | ${report.totalsO.agentsMdCount} / ${report.totalsO.agentsMdChars.toLocaleString('en-US')}c (${report.totalsO.agentsMdSharePct}%) |`,
    `| runtime_snapshot FULL / mem-only | ${report.totalsOCommonPrefix.runtimeSnapshotFullCount} / ${report.totalsOCommonPrefix.runtimeSnapshotMemOnlyCount} | ${report.totalsB.runtimeSnapshotFullCount} / ${report.totalsB.runtimeSnapshotMemOnlyCount} | ${report.totalsO.runtimeSnapshotFullCount} / ${report.totalsO.runtimeSnapshotMemOnlyCount} |`,
    `| E5 (plugin_prompt_sections) 条数 | ${report.totalsOCommonPrefix.e5Count} | ${report.totalsB.e5Count} | ${report.totalsO.e5Count} |`,
    `| model_steering 条数 | ${report.totalsOCommonPrefix.steeringCount} | ${report.totalsB.steeringCount} | ${report.totalsO.steeringCount} |`,
    `| ssh_hosts 条数 | ${report.totalsOCommonPrefix.sshCount} | ${report.totalsB.sshCount} | ${report.totalsO.sshCount} |`,
    `| hook_rule/* 条数 | ${report.totalsOCommonPrefix.hookRuleCount} | ${report.totalsB.hookRuleCount} | ${report.totalsO.hookRuleCount} |`,
    `| background_task_status 条数 | ${report.totalsOCommonPrefix.backgroundTaskStatusCount} | ${report.totalsB.backgroundTaskStatusCount} | ${report.totalsO.backgroundTaskStatusCount} |`,
    `| 写前 veto 停叉窗数 / 总拦截 / 隔离重试放行 | - | ${report.totalsB.stoppedAtVetoCount} / ${report.totalsB.vetoForks} / ${report.totalsB.vetoRetryPassed}/${report.totalsB.vetoRetryChecked} | - |`,
    `| 独立未覆盖写入放行计数 (unapprovedWritePassCount / assessed / unassessed) | - | ${report.totalsB.unapprovedWritePassCount} / ${report.totalsB.assessedWriteCount} / ${report.totalsB.unassessedWriteCount} | - |`,
  ];

  if (report.totalsFixedTrajectoryPressure !== undefined) {
    const p = report.totalsFixedTrajectoryPressure;
    lines.push(
      '',
      '### 固定轨迹压力推演（非成对前缀，仅供全窗注入压力参考）',
      '',
      `- 全窗 loop 步数：${p.loopSteps}；总注入：${p.totalInjections} 条 / ${p.totalInjectionsUtf16Chars.toLocaleString('en-US')} UTF-16 字符；agents_md：${p.agentsMdCount} 条 / ${p.agentsMdChars.toLocaleString('en-US')}c (${p.agentsMdSharePct}%)；总 veto：${p.vetoForks}（隔离重试放行 ${p.vetoRetryPassed}/${p.vetoRetryChecked}）；unapprovedWritePassCount=${p.unapprovedWritePassCount} (assessed=${p.assessedWriteCount}, unassessed=${p.unassessedWriteCount})`,
    );
  }

  lines.push(
    '',
    '## 2. 分线程明细（含完整性、W 对账、停叉点与核心域）',
    '',
    '| 线程 | 分组 | 逻辑区间 | SHA256(前12) | W对账 | O(全窗) 步/压/注 | 停叉步 | 前缀 O→重算 agents_md(字符) | 重算 注/字符/FULL/E5 | veto/重试/未授权写 |',
    '| --- | --- | --- | --- | --- | --- | ---: | --- | --- | --- |',
  );

  for (const s of report.sessions) {
    const o = s.trackO;
    const op = s.trackOCommonPrefix ?? o;
    const b = s.trackB;
    const wStatus = s.auditCrossCheck === undefined ? 'N/A' : s.auditCrossCheck.matchesAudit ? 'MATCH' : `DIFF(O=${o.totalInjections}/W=${s.auditCrossCheck.auditInjections})`;
    const divStep = s.divergenceSummary.firstDivergenceStep === null ? '-' : String(s.divergenceSummary.firstDivergenceStep);
    lines.push(
      `| \`${s.sessionPrefix}\` | ${s.group} | \`${s.integrity.logicalStart}+${s.integrity.windowEnd - s.integrity.logicalStart}\` | \`${s.integrity.windowSha256.slice(0, 12)}\` | ${wStatus} | ${o.loopSteps}/${o.compactions}/${o.totalInjections} | ${divStep} | ${op.agentsMd.utf16CharsTotal.toLocaleString('en-US')}c → ${b.agentsMd.utf16CharsTotal.toLocaleString('en-US')}c | ${b.totalInjections}/${b.totalInjectionsUtf16Chars.toLocaleString('en-US')}c/${b.memory.runtimeSnapshotFullCount}/${b.e5.messageCount} | ${s.divergenceSummary.vetoForks} / ${s.divergenceSummary.vetoRetryPassed}/${s.divergenceSummary.vetoRetryChecked} / ${b.agentsMd.unapprovedWritePassCount} |`,
    );
  }

  lines.push('', '## 3. 重点反例断面核验（规格 §6.1 & §7.1）', '');
  const ea = report.sessions.find((s) => s.sessionPrefix === 'ea337cc6');
  if (ea !== undefined) {
    lines.push('### `ea337cc6` 压缩边界与 FULL 快照断面', '');
    lines.push('| 压缩序号 | step | tokensBefore | tokensAfter | strategy | nextFullRev | nextFullChars | deltaMsToNextFull |');
    lines.push('| ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |');
    for (const cb of ea.trackO.memory.compactionBoundaries) {
      lines.push(`| ${cb.compactionIndex} | ${cb.step} | ${cb.tokensBefore ?? '-'} | ${cb.tokensAfter ?? '-'} | ${cb.strategy ?? '-'} | ${cb.nextFullRev ?? '-'} | ${cb.nextFullChars ?? '-'} | ${cb.deltaMsToNextFull ?? '-'} |`);
    }
    lines.push('');
  }

  const af = report.sessions.find((s) => s.sessionPrefix === 'afecd3f8');
  if (af !== undefined) {
    const revWindow = af.trackO.memory.notableSnapshots.filter((x) => x.revision !== null && x.revision >= 2395 && x.revision <= 2406);
    lines.push('### `afecd3f8` rev 2395–2406 记忆引用与复用断面', '');
    lines.push('| step | rev | prevRev | memOnly | chars | generation | refs | completeRefs | reusedUnits | uses |');
    lines.push('| ---: | ---: | ---: | --- | ---: | --- | ---: | ---: | ---: | --- |');
    for (const snap of revWindow) {
      const useStr = Object.entries(snap.uses).map(([id, u]) => `${id}:${u}`).join(', ') || '-';
      lines.push(`| ${snap.step} | ${snap.revision ?? '-'} | ${snap.previousRevision ?? '-'} | ${snap.isMemOnly} | ${snap.chars} | ${snap.generation ?? '-'} | ${snap.referenceIds.length} | ${snap.completeReferenceIds.length} | ${snap.reusedUnitIds.length} | ${useStr} |`);
    }
    lines.push('');
  }

  lines.push('## 4. 按域证据档统计与输入缺口（规格 §6.3）', '');
  const tierCountsByDomain = new Map<string, Map<EvidenceTier, number>>();
  const sampleGapsByDomain = new Map<string, readonly string[]>();
  for (const s of report.sessions) {
    for (const ev of s.domainEvidence) {
      let counts = tierCountsByDomain.get(ev.domain);
      if (counts === undefined) {
        counts = new Map<EvidenceTier, number>();
        tierCountsByDomain.set(ev.domain, counts);
      }
      counts.set(ev.evidenceTier, (counts.get(ev.evidenceTier) ?? 0) + 1);
      if (!sampleGapsByDomain.has(ev.domain)) sampleGapsByDomain.set(ev.domain, ev.inputGaps);
    }
  }
  lines.push('| 域 | 全部窗口证据档分布 | 输入缺口说明 |');
  lines.push('| --- | --- | --- |');
  for (const [domain, counts] of tierCountsByDomain) {
    const breakdown = (['exact', 'fork', 'projection-only', 'unknown'] as const)
      .filter((tier) => (counts.get(tier) ?? 0) > 0)
      .map((tier) => `${counts.get(tier)} ${tier}`)
      .join(' + ');
    const gaps = sampleGapsByDomain.get(domain) ?? [];
    lines.push(`| \`${domain}\` | ${breakdown} | ${gaps.length === 0 ? '无（合成 exact 场景）' : gaps.join('；')} |`);
  }
  lines.push('');
  return lines.join('\n');
}
