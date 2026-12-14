import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { dirname, join } from 'pathe';
import { describe, expect, it } from 'vitest';

import { instructionVersion, type InstructionFile } from '#/agent/agentsMdReminder/instructionCoverage';
import { dynamicPromptContent, dynamicPromptSnapshotHash } from '#/agent/profile/dynamicPrompt';
import { sshHostFingerprint } from '#/agent/ssh/sshConnectionGateService';
import type { SystemPromptContext } from '#/agent/profile/profile';
import type { WireRecord } from '#/wire/record';
import { createTestTempDir } from '../helpers/temp';
import {
  ALL_SESSIONS,
  createStrictReadOnlyStorage,
  formatBaselineMarkdown,
  readPinnedWireWindow,
  replayAuditSuite,
  replaySessionWindow,
  withZeroExternalGuard,
  type GuardrailCounters,
  type WireAuditEntryRef,
} from './injectionFrequencyReplay';

function makeSyntheticWireRecords(
  cwd: string,
  options: { readonly includeUncoveredWrite?: boolean } = {},
): {
  readonly warmupLines: readonly string[];
  readonly windowLines: readonly string[];
} {
  const rootPath = join(cwd, 'AGENTS.md');
  const subDir = join(cwd, 'packages', 'sub');
  const subPath = join(subDir, 'AGENTS.md');
  const rootBody = '# Root Rule\nAlways verify before writing.';
  const subBody = '# Sub Rule\nDo not run destructive migrations.\nSUB_TAIL_BAN';
  const rootFile: InstructionFile = {
    path: rootPath,
    scope: cwd,
    runtimeId: 'local',
    version: instructionVersion(rootBody),
  };
  const subFile: InstructionFile = {
    path: subPath,
    scope: subDir,
    runtimeId: 'local',
    version: instructionVersion(subBody),
  };

  const baseCtx: SystemPromptContext = {
    cwd,
    timeZone: 'UTC',
    now: '2026-12-14T00:00:00.000Z',
    agentsMd: `<!-- From: ${rootPath} -->\nHost: local; scope: ${cwd}\n${rootBody}`,
    agentsMdFiles: [rootFile],
    memory: '<memory-workset generation=sqlite:1:10>\n[m_alpha] global · Rule Alpha [full; revision=r1; applicability=unrecorded; use=apply]\nBody alpha\n</memory-workset>',
    skills: '',
    skillActive: true,
    pluginSections: '',
  };

  const updatedCtx: SystemPromptContext = {
    ...baseCtx,
    memory: '<memory-workset generation=sqlite:1:11>\nReused complete units from earlier history, selected for this workset; the latest Memory authority update governs validity:\n- {"scope":{"kind":"global"},"id":"m_alpha","revision":"r1","use":"apply"}\n</memory-workset>',
  };

  const sshRecord = { id: 'lab-box', name: 'Lab Box', source: 'kiki' as const };
  const sshTarget = { hostname: 'lab.example.test', user: 'tester', port: 22, identityFiles: [], userKnownHostsFiles: [] };
  const sshFp = sshHostFingerprint(sshRecord, sshTarget);
  const sshUnknownLine = 'host: "lab-box" — Lab Box — tester@lab.example.test:22, platform: not yet probed, shell: not yet probed';
  const sshProbedLine = 'host: "lab-box" — Lab Box — tester@lab.example.test:22, platform: linux, shell: bash';

  const warmupRecords: WireRecord[] = [
    { type: 'metadata', protocol_version: '1.6', created_at: 1797200000000 },
    {
      type: 'profile.dynamic_snapshot',
      enabled: true,
      revision: 1,
      context: baseCtx,
      content: dynamicPromptContent(baseCtx),
      hash: dynamicPromptSnapshotHash(baseCtx),
      time: 1797200001000,
    },
    {
      type: 'context.append_message',
      time: 1797200001500,
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Warmup user prompt before window boundary' }],
        toolCalls: [],
        origin: { kind: 'user' },
      },
    },
  ];

  const windowRecords: WireRecord[] = [
    {
      type: 'turn.prompt',
      turnId: 1,
      origin: { kind: 'user' },
      time: 1797200010000,
    },
    {
      type: 'context.append_message',
      time: 1797200010100,
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Inspect packages/sub and write output' }],
        toolCalls: [],
        origin: { kind: 'user' },
      },
    },
    {
      type: 'task.started',
      time: 1797200010150,
      info: {
        taskId: 'bg-task-1',
        kind: 'agent',
        status: 'running',
        description: 'background check',
        startedAt: 1797200010150,
      },
    },
    {
      type: 'context.append_message',
      time: 1797200010200,
      message: {
        role: 'user',
        content: [{
          type: 'text',
          text: `<system-reminder>\nHost runtime snapshot rev 1. Full snapshot; all sections replace earlier values.\n\n${dynamicPromptContent(baseCtx)}\n</system-reminder>`,
        }],
        toolCalls: [],
        origin: {
          kind: 'injection',
          variant: 'runtime_snapshot',
          disclosure: {
            revision: 1,
            sectionBytes: { space: 12, workspace: 60, instructions: 80, memory: 140, skills: 20, plugins: 15 },
            memoryReferences: [{ scope: { kind: 'global' }, id: 'm_alpha', observed_revision: 'r1' }],
            memoryCompleteReferences: [{ scope: { kind: 'global' }, id: 'm_alpha', observed_revision: 'r1' }],
            instructions: { mode: 'replace', files: [rootFile] },
          },
        },
      },
    },
    {
      type: 'context.append_message',
      time: 1797200010250,
      message: {
        role: 'user',
        content: [{
          type: 'text',
          text: '<system-reminder>\n<plugin_prompt_section plugin="kiki-uu-remote" section="dynamic-context">\n### UU Remote sessions\nRemote desktop sessions (1): lab (active)\n</plugin_prompt_section>\n</system-reminder>',
        }],
        toolCalls: [],
        origin: {
          kind: 'injection',
          variant: 'plugin_prompt_sections',
          disclosure: {
            'kiki-uu-remote/dynamic-context': {
              body: '### UU Remote sessions\nRemote desktop sessions (1): lab (active)',
              hostTopology: true,
            },
          },
        },
      },
    },
    {
      type: 'context.append_message',
      time: 1797200010300,
      message: {
        role: 'user',
        content: [{
          type: 'text',
          text: `<system-reminder>\n<ssh_hosts_added>\n${sshUnknownLine}\n</ssh_hosts_added>\n</system-reminder>`,
        }],
        toolCalls: [],
        origin: {
          kind: 'injection',
          variant: 'ssh_hosts',
          disclosure: { 'lab-box': `${sshUnknownLine}\n${sshFp}` },
        },
      },
    },
    {
      type: 'context.append_message',
      time: 1797200010320,
      message: {
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>\nStay concise and verify outputs.\n</system-reminder>' }],
        toolCalls: [],
        origin: {
          kind: 'injection',
          variant: 'model_steering',
          disclosure: { bindingKey: 'mock:main:1:abc', sources: ['user'] },
        },
      },
    },
    {
      type: 'context.append_message',
      time: 1797200010340,
      message: {
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>\nHook guidance (user/check-rule):\nVerify invariants.\n</system-reminder>' }],
        toolCalls: [],
        origin: {
          kind: 'injection',
          variant: 'hook_rule/user/check-rule',
          disclosure: { hookId: 'user/check-rule', eventId: 'step/s1' },
        },
      },
    },
    {
      type: 'context.append_message',
      time: 1797200010360,
      message: {
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>\nWebSearch capabilities:\nkeenable.search ready\n\nAgentRun dispatch directory:\nexplore\n</system-reminder>' }],
        toolCalls: [],
        origin: {
          kind: 'injection',
          variant: 'capability_delta',
          disclosure: {
            parts: [
              { variant: 'nb_search_capabilities', content: 'WebSearch capabilities:\nkeenable.search ready', disclosure: { version: 1, search: 'keenable.search ready' } },
              { variant: 'agent_profile_changes', content: 'AgentRun dispatch directory:\nexplore' },
            ],
          },
        },
      },
    },
    {
      type: 'hook.step.prepared',
      logicalStepId: 's1',
      stepId: 's1:a1',
      turnId: 1,
      time: 1797200010400,
    },
    {
      type: 'llm.request',
      kind: 'loop',
      turnStep: 1,
      time: 1797200010500,
    },
    {
      type: 'context.append_loop_event',
      time: 1797200010600,
      event: { type: 'step.begin', uuid: 's1', turnId: '1', step: 1 },
    },
    {
      type: 'context.append_loop_event',
      time: 1797200010700,
      event: {
        type: 'tool.call',
        stepUuid: 's1',
        toolCallId: 'tc-read-sub',
        name: 'Read',
        args: { path: join(subDir, 'index.ts') },
      },
    },
    {
      type: 'context.append_loop_event',
      time: 1797200010800,
      event: {
        type: 'tool.result',
        toolCallId: 'tc-read-sub',
        result: { output: 'export const x = 1;' },
      },
    },
    ...(options.includeUncoveredWrite === true
      ? [
          {
            type: 'context.append_loop_event',
            time: 1797200010850,
            event: {
              type: 'tool.call',
              stepUuid: 's1',
              toolCallId: 'tc-write-sub',
              name: 'Write',
              args: { path: join(subDir, 'out.ts'), content: 'export const y = 2;\n' },
            },
          },
          {
            type: 'context.append_loop_event',
            time: 1797200010880,
            event: {
              type: 'tool.result',
              toolCallId: 'tc-write-sub',
              result: { output: 'RECORDED_WRITE_SUCCESS_MARKER_MUST_NOT_ENTER' },
            },
          },
        ]
      : []),
    {
      type: 'context.append_loop_event',
      time: 1797200010900,
      event: { type: 'step.end', uuid: 's1', turnId: '1', step: 1, finishReason: 'tool_calls' },
    },
    {
      type: 'context.append_message',
      time: 1797200011000,
      message: {
        role: 'user',
        content: [{
          type: 'text',
          text: `<system-reminder>\nApplicable directory instructions (complete current versions; apply within each stated directory scope):\n\n<!-- From: ${subPath} -->\nHost: local; scope: ${subDir}\n${subBody}\n</system-reminder>`,
        }],
        toolCalls: [],
        origin: {
          kind: 'injection',
          variant: 'agents_md',
          disclosure: { mode: 'add', files: [subFile] },
        },
      },
    },
    {
      type: 'profile.dynamic_snapshot',
      enabled: true,
      revision: 2,
      context: updatedCtx,
      content: dynamicPromptContent(updatedCtx),
      hash: dynamicPromptSnapshotHash(updatedCtx),
      time: 1797200011100,
    },
    {
      type: 'context.append_message',
      time: 1797200011200,
      message: {
        role: 'user',
        content: [{
          type: 'text',
          text: `<system-reminder>\nHost runtime snapshot rev 2. Only the sections below replace earlier values; other sections unchanged since revision 1.\n\n## Scoped memory — Saved memory / as-of projection\n${updatedCtx.memory}\n</system-reminder>`,
        }],
        toolCalls: [],
        origin: {
          kind: 'injection',
          variant: 'runtime_snapshot',
          disclosure: {
            revision: 2,
            previousRevision: 1,
            sectionBytes: { memory: 210 },
            memoryReferences: [{ scope: { kind: 'global' }, id: 'm_alpha', observed_revision: 'r1' }],
            memoryCompleteReferences: [],
          },
        },
      },
    },
    {
      type: 'context.append_message',
      time: 1797200011250,
      message: {
        role: 'user',
        content: [{
          type: 'text',
          text: `<system-reminder>\n<ssh_hosts_removed>\nlab-box\n</ssh_hosts_removed>\n<ssh_hosts_added>\n${sshProbedLine}\n</ssh_hosts_added>\n</system-reminder>`,
        }],
        toolCalls: [],
        origin: {
          kind: 'injection',
          variant: 'ssh_hosts',
          disclosure: { 'lab-box': `${sshProbedLine}\n${sshFp}` },
        },
      },
    },
    {
      type: 'hook.step.prepared',
      logicalStepId: 's2',
      stepId: 's2:a1',
      turnId: 1,
      time: 1797200011300,
    },
    {
      type: 'llm.request',
      kind: 'loop',
      turnStep: 2,
      time: 1797200011400,
    },
    {
      type: 'context.append_loop_event',
      time: 1797200011500,
      event: { type: 'step.begin', uuid: 's2', turnId: '1', step: 2 },
    },
    {
      type: 'context.append_loop_event',
      time: 1797200011550,
      event: { type: 'content.part', stepUuid: 's2', part: { type: 'text', text: 'DEPENDENT_POST_WRITE_EVENT_MUST_NOT_ENTER' } },
    },
    {
      type: 'context.append_loop_event',
      time: 1797200011600,
      event: { type: 'step.end', uuid: 's2', turnId: '1', step: 2, finishReason: 'stop' },
    },
    {
      type: 'context.apply_compaction',
      time: 1797200012000,
      summary: 'Compacted earlier conversation.',
      compactedCount: 6,
      tokensBefore: 120000,
      tokensAfter: 18000,
      strategy: 'summarize',
      reasonCodes: ['threshold'],
    },
    {
      type: 'context.append_message',
      time: 1797200012100,
      message: {
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>\nThese background tasks are still running after compaction. Do not start duplicates.\n</system-reminder>' }],
        toolCalls: [],
        origin: { kind: 'injection', variant: 'background_task_status' },
      },
    },
    {
      type: 'context.append_message',
      time: 1797200012200,
      message: {
        role: 'user',
        content: [{
          type: 'text',
          text: `<system-reminder>\nHost runtime snapshot rev 2. Full snapshot; all sections replace earlier values.\n\n${dynamicPromptContent(baseCtx)}\n</system-reminder>`,
        }],
        toolCalls: [],
        origin: {
          kind: 'injection',
          variant: 'runtime_snapshot',
          disclosure: {
            revision: 2,
            sectionBytes: { space: 12, workspace: 60, instructions: 80, memory: 210, skills: 20, plugins: 15 },
            memoryReferences: [{ scope: { kind: 'global' }, id: 'm_alpha', observed_revision: 'r1' }],
            memoryCompleteReferences: [{ scope: { kind: 'global' }, id: 'm_alpha', observed_revision: 'r1' }],
            instructions: { mode: 'replace', files: [rootFile] },
          },
        },
      },
    },
    {
      type: 'context.append_message',
      time: 1797200012250,
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Stop hook triggered continuation' }],
        toolCalls: [],
        origin: { kind: 'system_trigger', name: 'stop_hook' },
      },
    },
    {
      type: 'hook.step.prepared',
      logicalStepId: 's3',
      stepId: 's3:a1',
      turnId: 1,
      time: 1797200012300,
    },
    {
      type: 'llm.request',
      kind: 'loop',
      turnStep: 3,
      time: 1797200012400,
    },
    {
      type: 'turn.ended',
      turnId: 1,
      reason: 'completed',
      time: 1797200012500,
    },
  ];

  return {
    warmupLines: warmupRecords.map((r) => `${JSON.stringify(r)}\n`),
    windowLines: windowRecords.map((r) => `${JSON.stringify(r)}\n`),
  };
}

describe('offline zero-request injection frequency replay harness', () => {
  it('enforces strict read-only storage and excludes left-boundary split lines', async () => {
    const dir = await createTestTempDir();
    try {
      const wirePath = join(dir, 'agents', 'main', 'wire.jsonl');
      await mkdir(dirname(wirePath), { recursive: true });
      const { warmupLines, windowLines } = makeSyntheticWireRecords('/synthetic/ws');
      const warmupBytes = Buffer.byteLength(warmupLines.join(''), 'utf8');
      const windowBytes = Buffer.byteLength(windowLines.join(''), 'utf8');
      await writeFile(wirePath, warmupLines.join('') + windowLines.join(''), 'utf8');

      const guardrails: GuardrailCounters = {
        providerAttempts: 0,
        selectorTransportAttempts: 0,
        toolSideEffects: 0,
        networkAttempts: 0,
        readOnlyViolations: 0,
      };
      const ro = createStrictReadOnlyStorage(dir, guardrails);
      await expect(ro.write('agents/main', 'wire.jsonl', new Uint8Array([1]))).rejects.toThrow('Strict read-only');
      await expect(ro.acquireLock('agents/main', 'wire.jsonl')).rejects.toThrow('Strict read-only');
      expect(guardrails.readOnlyViolations).toBe(2);
      await ro.close();

      const splitGuard: GuardrailCounters = {
        providerAttempts: 0,
        selectorTransportAttempts: 0,
        toolSideEffects: 0,
        networkAttempts: 0,
        readOnlyViolations: 0,
      };
      const splitStart = Math.max(1, warmupBytes - 10);
      const splitRead = await readPinnedWireWindow(
        {
          sessionKey: 'session_split',
          sessionPrefix: 'split',
          group: 'secondary',
          logicalStart: splitStart,
          windowBytes: windowBytes + 10,
          wirePath,
        },
        splitGuard,
      );
      expect(splitRead.integrity.integrityOk).toBe(true);
      expect(splitRead.integrity.windowLines).toBe(windowLines.length);
      expect(splitRead.windowRecords.every((r) => r.byteStart >= splitStart)).toBe(true);
      expect(splitGuard.readOnlyViolations).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('blocks outbound network calls and records networkAttempts deterministically', async () => {
    const guardrails: GuardrailCounters = {
      providerAttempts: 0,
      selectorTransportAttempts: 0,
      toolSideEffects: 0,
      networkAttempts: 0,
      readOnlyViolations: 0,
    };
    await withZeroExternalGuard(guardrails, async () => {
      expect(() => globalThis.fetch('https://example.test')).toThrow('Zero-external replay guardrail');
      expect(() => http.request('http://example.test')).toThrow('Zero-external replay guardrail');
      expect(() => net.connect({ host: '127.0.0.1', port: 1 })).toThrow('Zero-external replay guardrail');
    });
    expect(guardrails.networkAttempts).toBe(3);
  });

  it('replays Track O and real DI Track B deterministically with zero external requests across all domains', async () => {
    const dir = await createTestTempDir();
    try {
      const wirePath = join(dir, 'agents', 'main', 'wire.jsonl');
      await mkdir(dirname(wirePath), { recursive: true });
      const { warmupLines, windowLines } = makeSyntheticWireRecords('/synthetic/ws');
      const warmupBytes = Buffer.byteLength(warmupLines.join(''), 'utf8');
      const windowBytes = Buffer.byteLength(windowLines.join(''), 'utf8');
      await writeFile(wirePath, warmupLines.join('') + windowLines.join(''), 'utf8');

      const spec = {
        sessionKey: 'session_synth001',
        sessionPrefix: 'synth001',
        group: 'primary' as const,
        logicalStart: warmupBytes,
        windowBytes,
        wirePath,
      };

      const run1 = await replaySessionWindow(spec, {
        headCommit: 'synthetic',
        isSyntheticExact: true,
        trackBOptions: {
          steeringConfig: { steering: 'Stay concise and verify outputs.', steeringOnTurn: true, steeringOnInput: true },
        },
      });
      const run2 = await replaySessionWindow(spec, {
        headCommit: 'synthetic',
        isSyntheticExact: true,
        trackBOptions: {
          steeringConfig: { steering: 'Stay concise and verify outputs.', steeringOnTurn: true, steeringOnInput: true },
        },
      });

      expect(run1.integrity.integrityOk).toBe(true);
      expect(run1.guardrails).toEqual({
        providerAttempts: 0,
        selectorTransportAttempts: 0,
        toolSideEffects: 0,
        networkAttempts: 0,
        readOnlyViolations: 0,
      });

      expect(run1.trackO.loopSteps).toBe(3);
      expect(run1.trackO.compactions).toBe(1);
      expect(run1.trackO.totalInjections).toBe(11);
      expect(run1.trackO.byVariant['capability_delta']?.count).toBe(1);
      expect(run1.trackO.capabilityDeltaParts['nb_search_capabilities']?.count).toBe(1);
      expect(run1.trackO.capabilityDeltaParts['agent_profile_changes']?.count).toBe(1);
      expect(run1.trackO.agentsMd.count).toBe(1);
      expect(run1.trackO.memory.runtimeSnapshotFullCount).toBe(2);
      expect(run1.trackO.memory.runtimeSnapshotMemOnlyCount).toBe(1);
      expect(run1.trackO.memory.reusedCompleteUnitEvents).toBe(1);
      expect(run1.trackO.memory.useTagCounts['apply']).toBeGreaterThanOrEqual(2);
      expect(run1.trackO.memory.compactionBoundaries).toHaveLength(1);
      expect(run1.trackO.memory.compactionBoundaries[0]?.nextFullRev).toBe(2);
      expect(run1.trackO.e5.messageCount).toBe(1);
      expect(run1.trackO.e5.bySection['kiki-uu-remote/dynamic-context']?.count).toBe(1);
      expect(run1.trackO.ssh.count).toBe(2);
      expect(run1.trackO.ssh.sameIdReplacementCount).toBe(1);
      expect(run1.trackO.ssh.unknownEnvironmentLines).toBe(1);
      expect(run1.trackO.ssh.probedEnvironmentLines).toBe(1);
      expect(run1.trackO.hooks.count).toBe(1);
      expect(run1.trackO.stopHookTriggerCount).toBe(1);
      expect(run1.trackO.backgroundTasks.count).toBe(1);

      expect(run1.trackB.loopSteps).toBe(3);
      expect(run1.trackB.compactions).toBe(1);
      expect(run1.trackB.memory.runtimeSnapshotFullCount).toBeGreaterThanOrEqual(2);
      expect(run1.trackB.e5.messageCount).toBeGreaterThanOrEqual(1);
      expect(run1.trackB.steering.count).toBeGreaterThanOrEqual(1);
      expect(run1.trackB.backgroundTasks.count).toBe(1);
      expect(run1.trackB.projectedInjectionMessages).not.toBeNull();
      expect(run1.summaryDigest).toBe(run2.summaryDigest);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('R1: stops matched-prefix fork at write veto without folding recorded success or dependent events, runs isolated no-op retry, and independently measures unapprovedWritePassCount', async () => {
    const dir = await createTestTempDir();
    try {
      const wirePath = join(dir, 'agents', 'main', 'wire.jsonl');
      await mkdir(dirname(wirePath), { recursive: true });
      const { warmupLines, windowLines } = makeSyntheticWireRecords('/synthetic/ws', { includeUncoveredWrite: true });
      const warmupBytes = Buffer.byteLength(warmupLines.join(''), 'utf8');
      const windowBytes = Buffer.byteLength(windowLines.join(''), 'utf8');
      await writeFile(wirePath, warmupLines.join('') + windowLines.join(''), 'utf8');

      const spec = {
        sessionKey: 'session_veto001',
        sessionPrefix: 'veto001',
        group: 'primary' as const,
        logicalStart: warmupBytes,
        windowBytes,
        wirePath,
      };

      const vetoRun = await replaySessionWindow(spec, {
        headCommit: 'synthetic',
        includeFinalHistoryMessages: true,
        includeFixedTrajectoryPressure: true,
      });

      expect(vetoRun.divergenceSummary.stoppedAtVeto).toBe(true);
      expect(vetoRun.divergenceSummary.vetoForks).toBe(1);
      expect(vetoRun.divergenceSummary.firstDivergenceStep).toBe(1);
      expect(vetoRun.divergenceSummary.vetoRetryChecked).toBe(1);
      expect(vetoRun.divergenceSummary.vetoRetryPassed).toBe(1);
      expect(vetoRun.trackB.loopSteps).toBe(1);
      expect(vetoRun.trackOCommonPrefix?.loopSteps).toBe(1);
      expect(vetoRun.trackB.agentsMd.vetoCount).toBe(1);
      expect(vetoRun.trackB.agentsMd.vetoRetryPassCount).toBe(1);
      expect(vetoRun.trackB.agentsMd.unapprovedWritePassCount).toBe(0);
      expect(vetoRun.fixedTrajectoryPressure?.metrics.loopSteps).toBe(3);

      const serializedHistory = JSON.stringify(vetoRun.finalHistoryMessages ?? []);
      expect(serializedHistory).not.toContain('RECORDED_WRITE_SUCCESS_MARKER_MUST_NOT_ENTER');
      expect(serializedHistory).not.toContain('DEPENDENT_POST_WRITE_EVENT_MUST_NOT_ENTER');

      const bypassRun = await replaySessionWindow(spec, {
        headCommit: 'synthetic',
        trackBOptions: { suppressWriteVetoForTest: true },
      });
      expect(bypassRun.divergenceSummary.stoppedAtVeto).toBe(false);
      expect(bypassRun.trackB.agentsMd.unapprovedWritePassCount).toBe(1);
      expect(bypassRun.trackB.agentsMd.assessedWriteCount).toBeGreaterThanOrEqual(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('R1-oracle: assesses outside-cwd writes against seeded historical instructions and counts remote SSH writes as unassessed', async () => {
    const dir = await createTestTempDir();
    try {
      const wirePath = join(dir, 'agents', 'main', 'wire.jsonl');
      await mkdir(dirname(wirePath), { recursive: true });
      const warmupCwd = '/synthetic/ws';
      const externalRoot = '/external/other-repo';
      const externalAgents = `${externalRoot}/AGENTS.md`;
      const externalTarget = `${externalRoot}/pkg/out.ts`;
      const records: WireRecord[] = [
        { type: 'metadata', protocol_version: '1.6', created_at: 1797200000000 },
        {
          type: 'profile.dynamic_snapshot',
          time: 1797200001000,
          context: {
            cwd: warmupCwd,
            pathClass: 'posix',
            agentsMd: `<!-- From: ${warmupCwd}/AGENTS.md -->\nHost: local; scope: ${warmupCwd}\nRoot rules.`,
          },
        },
        { type: 'turn.prompt', turnId: 1, origin: { kind: 'user' }, time: 1797200010000 },
        {
          type: 'context.append_message',
          time: 1797200010100,
          message: { role: 'user', content: [{ type: 'text', text: 'edit external' }], toolCalls: [], origin: { kind: 'user' } },
        },
        { type: 'llm.request', kind: 'loop', turnStep: 1, time: 1797200010200 },
        {
          type: 'context.append_loop_event',
          time: 1797200010300,
          event: { type: 'step.begin', uuid: 's1', turnId: '1', step: 1 },
        },
        {
          type: 'context.append_loop_event',
          time: 1797200010350,
          event: {
            type: 'tool.call',
            stepUuid: 's1',
            toolCallId: 'tc-ext-write',
            name: 'Write',
            args: { path: externalTarget, content: 'x' },
          },
        },
        {
          type: 'context.append_loop_event',
          time: 1797200010400,
          event: {
            type: 'tool.result',
            toolCallId: 'tc-ext-write',
            result: { output: 'ok' },
          },
        },
        {
          type: 'context.append_loop_event',
          time: 1797200010450,
          event: {
            type: 'tool.call',
            stepUuid: 's1',
            toolCallId: 'tc-ssh-write',
            name: 'Write',
            args: { path: 'ssh://dev/remote/file.ts', content: 'y' },
          },
        },
        {
          type: 'context.append_loop_event',
          time: 1797200010500,
          event: {
            type: 'tool.result',
            toolCallId: 'tc-ssh-write',
            result: { output: 'ok' },
          },
        },
        {
          type: 'context.append_message',
          time: 1797200010600,
          message: {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `<system-reminder>\n<!-- From: ${externalAgents} -->\nHost: local; scope: ${externalRoot}\nEXTERNAL_RULE: must disclose before write.\n</system-reminder>`,
              },
            ],
            toolCalls: [],
            origin: { kind: 'injection', variant: 'agents_md' },
          },
        },
        { type: 'turn.ended', turnId: 1, reason: 'completed', time: 1797200010700 },
      ];
      const warmupLines = records.slice(0, 2).map((r) => `${JSON.stringify(r)}\n`);
      const windowLines = records.slice(2).map((r) => `${JSON.stringify(r)}\n`);
      const warmupBytes = Buffer.byteLength(warmupLines.join(''), 'utf8');
      const windowBytes = Buffer.byteLength(windowLines.join(''), 'utf8');
      await writeFile(wirePath, warmupLines.join('') + windowLines.join(''), 'utf8');

      const bypass = await replaySessionWindow(
        {
          sessionKey: 'session_extoracle',
          sessionPrefix: 'extoracle',
          group: 'secondary',
          logicalStart: warmupBytes,
          windowBytes,
          wirePath,
        },
        {
          headCommit: 'synthetic',
          trackBOptions: { suppressWriteVetoForTest: true },
        },
      );

      expect(bypass.trackB.agentsMd.assessedWriteCount).toBe(1);
      expect(bypass.trackB.agentsMd.unapprovedWritePassCount).toBe(1);
      expect(bypass.trackB.agentsMd.unassessedWriteCount).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('R2: never marks non-synthetic real windows as exact even when zero events occur on both sides', async () => {
    const dir = await createTestTempDir();
    try {
      const wirePath = join(dir, 'agents', 'main', 'wire.jsonl');
      await mkdir(dirname(wirePath), { recursive: true });
      const minimalRecords: WireRecord[] = [
        { type: 'metadata', protocol_version: '1.6', created_at: 1797200000000 },
        { type: 'turn.prompt', turnId: 1, origin: { kind: 'user' }, time: 1797200010000 },
        {
          type: 'context.append_message',
          time: 1797200010100,
          message: { role: 'user', content: [{ type: 'text', text: 'hello' }], toolCalls: [], origin: { kind: 'user' } },
        },
        { type: 'llm.request', kind: 'loop', turnStep: 1, time: 1797200010200 },
        { type: 'turn.ended', turnId: 1, reason: 'completed', time: 1797200010300 },
      ];
      const raw = minimalRecords.map((r) => `${JSON.stringify(r)}\n`).join('');
      await writeFile(wirePath, raw, 'utf8');

      const res = await replaySessionWindow(
        {
          sessionKey: 'session_realgrade',
          sessionPrefix: 'realgrade',
          group: 'secondary',
          logicalStart: 0,
          windowBytes: Buffer.byteLength(raw, 'utf8'),
          wirePath,
        },
        { headCommit: 'real-check', isSyntheticExact: false },
      );

      expect(res.domainEvidence.every((ev) => ev.evidenceTier === 'projection-only')).toBe(true);
      expect(res.domainEvidence.some((ev) => ev.evidenceTier === 'exact')).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.runIf(process.env['KIKI_REPLAY_SESSIONS_ROOT'] !== undefined)(
    'runs real frozen 5+4 session replay on demand via environment variables',
    async () => {
      const sessionsRoot = process.env['KIKI_REPLAY_SESSIONS_ROOT']!;
      const auditPath = process.env['KIKI_REPLAY_AUDIT_JSON']
        ?? 'C:/Programs/AI/EasyAgent/analyses/2026-12-14-injection-frequency-audit/wire_injection_audit.json';
      const headCommit = process.env['KIKI_REPLAY_HEAD_COMMIT'] ?? 'c7187247ee';
      const selectedRaw = process.env['KIKI_REPLAY_SESSIONS'];
      const sessionPrefixes = selectedRaw !== undefined && selectedRaw.trim().length > 0
        ? selectedRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : [...ALL_SESSIONS];
      const stopBeforeRaw = process.env['KIKI_REPLAY_STOP_BEFORE_ORDINALS_JSON'];
      const stopBeforeOrdinalsBySession = stopBeforeRaw !== undefined && stopBeforeRaw.trim().length > 0
        ? (JSON.parse(stopBeforeRaw) as Record<string, number>)
        : undefined;
      const verifyDeterminismAll = process.env['KIKI_REPLAY_VERIFY_DETERMINISM_ALL'] !== '0';

      const auditData = JSON.parse(await readFile(auditPath, 'utf8')) as Record<string, WireAuditEntryRef>;
      const report = await replayAuditSuite({
        sessionsRoot,
        auditData,
        headCommit,
        sessionPrefixes,
        verifyDeterminismAll,
        includeFixedTrajectoryPressure: true,
        stopBeforeOrdinalsBySession,
      });

      expect(report.sessions.length).toBe(sessionPrefixes.length);
      expect(report.deterministicVerified).toBe(true);
      expect(report.deterministicScope).toBe(verifyDeterminismAll ? 'all' : 'none');
      expect(report.guardrailsTotal).toEqual({
        providerAttempts: 0,
        selectorTransportAttempts: 0,
        toolSideEffects: 0,
        networkAttempts: 0,
        readOnlyViolations: 0,
      });
      for (const session of report.sessions) {
        expect(session.integrity.integrityOk).toBe(true);
        expect(session.trackO.loopSteps).toBeGreaterThan(0);
        expect(session.trackB.loopSteps).toBe((session.trackOCommonPrefix ?? session.trackO).loopSteps);
        expect(session.domainEvidence.some((ev) => ev.evidenceTier === 'exact')).toBe(false);
      }

      const outJson = process.env['KIKI_REPLAY_OUTPUT_JSON'];
      if (outJson !== undefined && outJson.length > 0) {
        await mkdir(dirname(outJson), { recursive: true });
        await writeFile(outJson, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      }
      const outMd = process.env['KIKI_REPLAY_OUTPUT_MD'];
      if (outMd !== undefined && outMd.length > 0) {
        await mkdir(dirname(outMd), { recursive: true });
        await writeFile(outMd, `${formatBaselineMarkdown(report)}\n`, 'utf8');
      }
    },
    600_000,
  );
});
