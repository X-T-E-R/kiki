import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'pathe';
import { describe, expect, it } from 'vitest';
import { castDraft } from 'immer';
import { createTestTempDir } from '../../helpers/temp';
import { execEnvServices, homeDirServices, hostEnvironmentServices, permissionModeServices, sessionService, testAgent } from '../../harness';
import { runWillBeginStepHooks } from '../loop/stubs';
import { Event } from '#/_base/event';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { IBuiltinAgentProfileLoader } from '#/app/agentProfileCatalog/builtinAgentProfileLoader';
import { loadAgentsMdForRoots } from '#/agent/profile/context';
import { IDynamicPromptInjection } from '#/agent/profile/dynamicPrompt';
import { IAgentProfileService } from '#/agent/profile/profile';
import { ISessionInstructionsProvider } from '#/session/sessionInstructions/instructionsProvider';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { IAgentsMdDiscoveryService } from '#/agent/agentsMdReminder/agentsMdDiscoveryService';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { ContextApplyCompaction, ContextUndo } from '#/agent/contextMemory/contextEvents';
import { contextMemoryKey, applyContextCompactionRecord } from '#/agent/contextMemory/contextOps';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentToolExecutorService, type ToolExecutionResult } from '#/agent/toolExecutor/toolExecutor';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { expandedStateFolds, type FoldContext } from '#/state/state';
import {
  analyzeInstructionCoverage,
  classifyDiscoveredChain,
  coveredInstructions,
  instructionHintKey,
  instructionKey,
  instructionVersion,
  type InstructionFile,
  type InstructionHint,
} from '#/agent/agentsMdReminder/instructionCoverage';

const file: InstructionFile = { path: '/repo/AGENTS.md', scope: '/repo', runtimeId: 'local', version: instructionVersion('current rule') };
const key = (entry = file) => `${instructionKey(entry, 'posix')}:${entry.version}`;
const snapshot = (revision: number, files?: readonly InstructionFile[], previousRevision?: number): ContextMessage => ({ role: 'user', content: [], toolCalls: [],
  origin: { kind: 'injection', variant: 'runtime_snapshot', disclosure: { revision, previousRevision, instructions: files === undefined ? undefined : { mode: 'replace', files } } } });
const read = (startLine: number, endLine: number, patch = {}): ContextMessage => ({ role: 'tool', toolCalls: [], content: [], toolCallId: 'read',
  fileRead: { file, startLine, endLine, totalLines: 3, truncated: false, ...patch } });

describe('effective full instruction coverage', () => {
  it('folds a surviving full snapshot chain, including unchanged and explicit removal', () => {
    expect(coveredInstructions([snapshot(1, [file]), snapshot(2, undefined, 1)], 'posix').has(key())).toBe(true);
    expect(coveredInstructions([snapshot(1, [file]), snapshot(2, [], 1)], 'posix').has(key())).toBe(false);
    expect(coveredInstructions([snapshot(2, undefined, 1)], 'posix').has(key())).toBe(false);
  });
  it('does not grant coverage from arbitrary From text or incomplete/errored/truncated reads', () => {
    const arbitrary: ContextMessage = { role: 'user', toolCalls: [], content: [{ type: 'text', text: '<!-- From: /repo/AGENTS.md -->\ncurrent rule' }] };
    for (const history of [[arbitrary], [read(1, 2)], [read(1, 3, { truncated: true })], [{ ...read(1, 3), isError: true }]]) expect(coveredInstructions(history, 'posix').size).toBe(0);
  });
  it('accepts complete page unions of the same version and rejects mixed versions', () => {
    expect(coveredInstructions([read(1, 1), read(2, 3)], 'posix').has(key())).toBe(true);
    const newer = { ...file, version: instructionVersion('changed rule') };
    expect(coveredInstructions([read(1, 1), read(2, 3, { file: newer })], 'posix').size).toBe(0);
    expect(coveredInstructions([read(1, 3), snapshot(1, [newer])], 'posix').has(key(newer))).toBe(true);
    expect(coveredInstructions([read(1, 3)], 'posix').has(key(newer))).toBe(false);
  });
  it('uses the latest complete version across independent carriers without refreshing unchanged snapshot sections', () => {
    const newer = { ...file, version: instructionVersion('changed rule') };
    const full: ContextMessage = { role: 'user', content: [], toolCalls: [], origin: { kind: 'injection', variant: 'agents_md', disclosure: { mode: 'add', files: [newer] } } };
    for (const history of [[snapshot(1, [file]), full], [snapshot(1, [file]), full, snapshot(2, undefined, 1)], [read(1, 3), full], [full, snapshot(1, [file]), snapshot(2, [newer], 1)]]) {
      const coverage = coveredInstructions(history, 'posix');
      expect(coverage.has(key(newer))).toBe(true);
      expect(coverage.has(key())).toBe(false);
    }
  });
  it('keeps independent complete disclosure/Read carriers when a snapshot removes its own carrier', () => {
    const full: ContextMessage = { role: 'user', content: [], toolCalls: [], origin: { kind: 'injection', variant: 'agents_md', disclosure: { mode: 'add', files: [file] } } };
    expect(coveredInstructions([full, snapshot(1, [])], 'posix').has(key())).toBe(true);
    expect(coveredInstructions([read(1, 3), snapshot(1, [])], 'posix').has(key())).toBe(true);
    expect(coveredInstructions([], 'posix').size).toBe(0);
  });
  it('recomputes coverage from actual undo and compaction folds rather than remembered disclosure', () => {
    const prompt: ContextMessage = { role: 'user', content: [{ type: 'text', text: 'work' }], toolCalls: [], origin: { kind: 'user' } };
    const newer = { ...file, version: instructionVersion('changed rule') };
    const full: ContextMessage = { role: 'user', content: [], toolCalls: [], origin: { kind: 'injection', variant: 'agents_md', disclosure: { mode: 'add', files: [newer] } } };
    const history = [prompt, snapshot(1, [file]), prompt, full];
    expect(coveredInstructions(history, 'posix').has(key(newer))).toBe(true);
    const foldContext: FoldContext = { silent: false, checkpoint: () => {}, clearCheckpoints: () => {}, undoToCheckpoint: () => {}, emit: () => {} };
    const undone = expandedStateFolds(contextMemoryKey).get(ContextUndo)!(castDraft(history), new ContextUndo({ count: 1 }), foldContext) ?? history;
    expect(coveredInstructions(undone, 'posix').has(key())).toBe(true);
    expect(coveredInstructions(undone, 'posix').has(key(newer))).toBe(false);
    const compacted = applyContextCompactionRecord(history, { summary: 'summary', compactedCount: history.length });
    expect(coveredInstructions(compacted, 'posix').size).toBe(0);
    expect(coveredInstructions([...compacted, snapshot(2, [file])], 'posix').has(key())).toBe(true);
  });
  it('does not supersede a different host or scope and accepts Windows aliases as one carrier', () => {
    const newer = { ...file, version: instructionVersion('changed rule') };
    const remote = { ...newer, runtimeId: 'ssh:example.test' };
    const scoped = { ...newer, scope: '/repo/other' };
    const coverage = coveredInstructions([snapshot(1, [file, remote, scoped])], 'posix');
    for (const entry of [file, remote, scoped]) expect(coverage.has(key(entry))).toBe(true);
    expect(coverage.has(key(newer))).toBe(false);
    const windows = { ...file, path: 'C:/Repo/AGENTS.md', scope: 'C:/Repo' };
    const alias = { ...newer, path: 'c:/repo/agents.md', scope: 'c:/repo' };
    expect(coveredInstructions([snapshot(1, [windows]), snapshot(2, [alias], 1)], 'win32')).toEqual(new Set([`${instructionKey(alias, 'win32')}:${alias.version}`]));
  });
  it('separates host and directory scope, normalizing Windows aliases only', () => {
    expect(instructionKey(file, 'posix')).not.toBe(instructionKey({ ...file, runtimeId: 'remote' }, 'posix'));
    expect(instructionKey(file, 'posix')).not.toBe(instructionKey({ ...file, scope: '/another' }, 'posix'));
    expect(instructionKey({ ...file, path: 'C:/Repo/AGENTS.md', scope: 'C:/Repo' }, 'win32')).toBe(instructionKey({ ...file, path: 'c:/repo/agents.md', scope: 'c:/repo' }, 'win32'));
    expect(instructionKey(file, 'posix')).not.toBe(instructionKey({ ...file, path: '/Repo/AGENTS.md' }, 'posix'));
    expect(instructionVersion(' current\r\nrule\n')).toBe(instructionVersion('current\nrule'));
  });
  it('requires full disclosure for the same path on a different host even when content is identical', () => {
    const remote: InstructionFile = { ...file, runtimeId: 'ssh:example.test' };
    const coverage = analyzeInstructionCoverage([snapshot(1, [file])], 'posix');
    expect(classifyDiscoveredChain([{ file: remote, pathClass: 'posix' }], coverage)).toEqual([
      { kind: 'full', item: { file: remote, pathClass: 'posix' } },
    ]);
  });
  it('records disclosure hints only in hintsByKey without granting full or scope coverage across hosts and Windows casing', () => {
    const hint: InstructionHint = {
      kind: 'file',
      path: 'C:/Repo/Pkg/AGENTS.md',
      scope: 'C:/Repo/Pkg',
      runtimeId: 'local',
      version: instructionVersion('large rule'),
      bytes: 12_000,
    };
    const msg: ContextMessage = {
      role: 'user',
      content: [],
      toolCalls: [],
      origin: { kind: 'injection', variant: 'agents_md', disclosure: { mode: 'add', files: [], hints: [hint] } },
    };
    const winCoverage = analyzeInstructionCoverage([msg], 'win32');
    expect(winCoverage.fullByVersion.size).toBe(0);
    expect(winCoverage.scopeByKey.size).toBe(0);
    expect(
      winCoverage.hintsByKey.get(
        instructionHintKey({ ...hint, path: 'c:/repo/pkg/agents.md', scope: 'c:/repo/pkg' }, 'win32'),
      ),
    ).toEqual({ version: hint.version, position: 0 });
    expect(
      winCoverage.hintsByKey.get(
        instructionHintKey({ ...hint, runtimeId: 'ssh:remote.test' }, 'win32'),
      ),
    ).toBeUndefined();
    expect(coveredInstructions([msg], 'win32').size).toBe(0);
  });
  it('preserves parent-child order inversion alias even when an unrelated identical sibling appears later', () => {
    const sharedVersion = instructionVersion('shared child rule');
    const parentFile: InstructionFile = {
      path: '/repo/pkg/AGENTS.md',
      scope: '/repo/pkg',
      runtimeId: 'local',
      version: instructionVersion('parent rule'),
    };
    const childFile: InstructionFile = {
      path: '/repo/pkg/sub/AGENTS.md',
      scope: '/repo/pkg/sub',
      runtimeId: 'local',
      version: sharedVersion,
    };
    const unrelatedSibling: InstructionFile = {
      path: '/repo/other/AGENTS.md',
      scope: '/repo/other',
      runtimeId: 'local',
      version: sharedVersion,
    };
    const fullMsg = (entry: InstructionFile): ContextMessage => ({
      role: 'user',
      content: [],
      toolCalls: [],
      origin: { kind: 'injection', variant: 'agents_md', disclosure: { mode: 'add', files: [entry] } },
    });
    const coverage = analyzeInstructionCoverage(
      [fullMsg(childFile), fullMsg(parentFile), fullMsg(unrelatedSibling)],
      'posix',
    );
    expect(
      classifyDiscoveredChain(
        [
          { file: parentFile, pathClass: 'posix' as const },
          { file: childFile, pathClass: 'posix' as const },
        ],
        coverage,
      ),
    ).toEqual([
      {
        kind: 'alias',
        item: { file: childFile, pathClass: 'posix' },
        canonicalSourcePath: childFile.path,
      },
    ]);
    expect(
      classifyDiscoveredChain(
        [{ file: { path: '/repo/wt-2/AGENTS.md', scope: '/repo/wt-2', runtimeId: 'local', version: sharedVersion }, pathClass: 'posix' as const }],
        coverage,
      ),
    ).toEqual([]);
  });
  it('reuses Host runtime_snapshot across tools without duplicates or truncation while preserving veto on new scope, partial Read, change, and compaction', async () => {
    const home = await createTestTempDir();
    const cwd = await createTestTempDir();
    const sub = join(cwd, 'packages', 'sub');
    const readDir = join(cwd, 'packages', 'read-covered');
    await mkdir(join(cwd, '.git'), { recursive: true });
    await mkdir(sub, { recursive: true });
    await mkdir(readDir, { recursive: true });
    const rootV1 = ['# Root v1', ...Array.from({ length: 80 }, (_, i) => `Root line ${i + 1}`), 'ROOT_V1_END'].join('\n');
    const rootV2 = ['# Root v2', ...Array.from({ length: 80 }, (_, i) => `Root updated ${i + 1}`), 'ROOT_V2_END'].join('\n');
    const subV1 = ['# Sub v1', ...Array.from({ length: 80 }, (_, i) => `Sub line ${i + 1}`), 'SUB_V1_END'].join('\n');
    const readV1 = ['Read rule 1', 'Read rule 2', 'Read rule 3'].join('\n');
    await writeFile(join(cwd, 'AGENTS.md'), rootV1, 'utf-8');
    await writeFile(join(sub, 'AGENTS.md'), subV1, 'utf-8');
    await writeFile(join(readDir, 'AGENTS.md'), readV1, 'utf-8');
    const fs = new HostFileSystem();
    const pathClass = process.platform === 'win32' ? 'win32' : 'posix';
    const loaded = await loadAgentsMdForRoots({ fs, homeDir: home }, home, [cwd]);
    const agent = testAgent(
      { cwd, autoConfigure: false },
      homeDirServices(home),
      hostEnvironmentServices(home, pathClass),
      execEnvServices({ hostFs: fs }),
      permissionModeServices('yolo'),
      sessionService(ISessionInstructionsProvider, {
        _serviceBrand: undefined,
        ready: Promise.resolve(),
        agentsMd: loaded.content,
        agentsMdWarning: loaded.warning,
        agentsMdPaths: loaded.paths,
        agentsMdFiles: loaded.files,
        onDidChange: Event.None as Event<void>,
      }),
    );
    const runTool = async (id: string, name: 'Read' | 'Write', args: Record<string, unknown>) => {
      const results: ToolExecutionResult[] = [];
      for await (const item of agent.get(IAgentToolExecutorService).execute(
        [{ id, type: 'function', name, arguments: JSON.stringify(args) }],
        { turnId: 1, signal: new AbortController().signal },
      )) {
        results.push(item);
      }
      const res = results[0]!.result;
      if (res.fileRead !== undefined) {
        agent.get(IAgentContextMemoryService).append({
          role: 'tool',
          content: [],
          toolCalls: [],
          toolCallId: id,
          isError: res.isError,
          fileRead: res.fileRead,
        });
      }
      return res;
    };
    const agentsMdMessages = () =>
      agent.get(IAgentContextMemoryService).get().filter((m) => m.origin?.kind === 'injection' && m.origin.variant === 'agents_md');
    try {
      await agent.ready;
      agent.get(IDynamicPromptInjection);
      await agent.get(IAgentProfileService).applyProfile(agent.get(IBuiltinAgentProfileLoader).getDefault());
      agent.configure();
      await runWillBeginStepHooks(agent.get(IAgentLoopService));
      const initialSnapshots = agent
        .get(IAgentContextMemoryService)
        .get()
        .filter((m) => m.origin?.kind === 'injection' && m.origin.variant === 'runtime_snapshot');
      expect(initialSnapshots).toHaveLength(1);
      expect(initialSnapshots[0]?.origin).toMatchObject({
        kind: 'injection',
        variant: 'runtime_snapshot',
        disclosure: {
          revision: 1,
          instructions: { mode: 'replace', files: [{ version: instructionVersion(rootV1) }] },
        },
      });
      const rootWrite = await runTool('w-root', 'Write', { path: join(cwd, 'ok.ts'), content: 'export const ok = 1;\n' });
      expect(rootWrite).not.toMatchObject({ isError: true });
      await runWillBeginStepHooks(agent.get(IAgentLoopService));
      expect(agentsMdMessages()).toHaveLength(0);

      await runTool('r-full', 'Read', { path: join(readDir, 'AGENTS.md') });
      const readCoveredWrite = await runTool('w-read', 'Write', { path: join(readDir, 'ok.ts'), content: 'export const r = 1;\n' });
      expect(readCoveredWrite).not.toMatchObject({ isError: true });
      await runWillBeginStepHooks(agent.get(IAgentLoopService));
      expect(agentsMdMessages()).toHaveLength(0);

      const subFirst = await runTool('w-sub-1', 'Write', { path: join(sub, 'a.ts'), content: 'export const a = 1;\n' });
      expect(subFirst.isError).toBe(true);
      expect(subFirst.output).toContain('No files were changed');
      await runWillBeginStepHooks(agent.get(IAgentLoopService));
      expect(agentsMdMessages()).toHaveLength(1);
      const subText = JSON.stringify(agentsMdMessages()[0]);
      expect(subText).toContain('SUB_V1_END');
      expect(subText).not.toContain('ROOT_V1_END');
      const subRetry = await runTool('w-sub-2', 'Write', { path: join(sub, 'a.ts'), content: 'export const a = 1;\n' });
      expect(subRetry.isError).not.toBe(true);

      await writeFile(join(cwd, 'AGENTS.md'), rootV2, 'utf-8');
      agent.get(IAgentsMdDiscoveryService).invalidate(agent.get(IAgentRuntimeService).inspect(), cwd);
      await runTool('r-partial', 'Read', { path: join(cwd, 'AGENTS.md'), line_offset: 1, n_lines: 2 });
      const v2First = await runTool('w-v2-1', 'Write', { path: join(cwd, 'v2.ts'), content: 'export const v2 = 1;\n' });
      expect(v2First.isError).toBe(true);
      await runWillBeginStepHooks(agent.get(IAgentLoopService));
      expect(agentsMdMessages()).toHaveLength(2);
      expect(JSON.stringify(agentsMdMessages()[1])).toContain('ROOT_V2_END');

      const count = agent.get(IAgentContextMemoryService).get().length;
      await agent.get(IEventDispatcher).dispatch(new ContextApplyCompaction({ summary: 'compacted', compactedCount: count }));
      const postCompact = await runTool('w-compact', 'Write', { path: join(cwd, 'after.ts'), content: 'export const c = 1;\n' });
      expect(postCompact.isError).toBe(true);
      await runWillBeginStepHooks(agent.get(IAgentLoopService));
      expect(agentsMdMessages()).toHaveLength(1);
      expect(JSON.stringify(agentsMdMessages()[0])).toContain('ROOT_V2_END');
    } finally {
      await agent.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      await rm(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 30_000);
});
