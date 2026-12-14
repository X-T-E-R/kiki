import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IAgentContextMemoryService, IAgentExecutionService, IAgentLifecycleService, IAgentProfileService, IAgentTaskService, IAuthSummaryService, IModelCatalog,
  ISessionInteractionService, ISessionManager, ISessionSubagentService, ISubagentTool, SubagentTask } from '@kiki/agent-core-v2';
import type { Model } from '@kiki/agent-core-v2/kosong/model/catalog';
import { ISessionContext } from '@kiki/agent-core-v2/session/sessionContext/sessionContext';
import type { SessionMeta } from '@kiki/agent-core-v2/session/sessionMetadata/sessionMetadata';
import { mirrorAgentRun } from '@kiki/agent-core-v2/session/subagent/mirrorAgentRun';
import { prepareAgentReferences } from '@kiki/agent-core-v2/agent/prompt/agentReferences';
import { executeTool } from '../../agent-core-v2/test/tools/fixtures/execute-tool';
import { createKlient } from '@kiki/klient/http';
import { agentRefLink } from '@kiki/protocol';
import { startServer, type RunningServer } from '../src/start';
import { authedFetch } from './helpers/auth';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

const ids = ['codex-app-server', 'claude-acp', 'agy-cli', 'grok-acp'];
function outputText(output: string | readonly unknown[]): string {
  return typeof output === 'string' ? output : JSON.stringify(output) ?? '';
}

describe('native engine backend vertical fixtures', () => {
  let server: RunningServer | undefined;
  let home: string | undefined;
  afterEach(async () => {
    await server?.close();
    if (home !== undefined) await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  it.each(ids)('runs %s reference → AgentRun → native approval → result → same child continuation', { timeout: 60_000 }, async executor => {
    home = await mkdtemp(join(tmpdir(), 'kiki-native-fixture-'));
    const codex = executor === 'codex-app-server';
    const protocolFixture = new URL(codex ? '../../codex-client/test/fixtures/fake-app-server.mjs'
      : '../../acp-client/test/fixtures/stdio-fake-agent.mjs', import.meta.url);
    const script = join(home, 'protocol-fixture.mjs');
    await writeFile(script, `if (process.argv.includes('--version')) { console.log('protocol-fixture 1.0.0'); } else { process.argv[2] = ${JSON.stringify(codex ? 'approval' : 'full-flow')}; await import(${JSON.stringify(protocolFixture.href)}); }`);
    await writeFile(join(home, 'config.toml'), [
      '[search]', 'enabled = false', '[providers.stub]', 'type = "openai"', 'base_url = "http://127.0.0.1:9"',
      '[models.stub]', 'provider = "stub"', 'model = "stub"', 'max_context_size = 1000',
      `[agent_executors."${executor}"]`, `protocol = "${codex ? 'codex-app-server' : 'acp-v1'}"`,
      `args = ["${codex ? 'approval' : 'full-flow'}"]`,
      `sources = [{ id = "protocol-fixture", kind = "node-script", path = ${JSON.stringify(script)} }]`,
    ].join('\n'));
    await mkdir(join(home, 'agents'), { recursive: true });
    await writeFile(join(home, 'agents', 'fixture-main.md'), ['---', 'name: fixture-main', 'description: Fixture coordinator',
      'main: true', 'model_alias: stub', 'tools: [AgentRun, TaskList, TaskOutput, TaskStop]',
      `allowed_subagents: ["engine:${executor}"]`, '---', 'Coordinate the fixture.'].join('\n'));
    server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: home, logLevel: 'silent' });
    const base = `http://127.0.0.1:${server.port}`;
    const klient = createKlient({ endpoint: base, token: server.localOwnerToken });
    try {
      const created = await (await authedFetch(server, base, '/api/sessions', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ metadata: { cwd: home }, agent_config: { profile: 'fixture-main' } }) })).json();
      expect(created.code, created.msg).toBe(0);
      const sessionId = created.data.id as string;
      const session = server.core.accessor.get(ISessionManager).get(sessionId)!;
      session.accessor.get(ISessionInteractionService).acquireConsumer('native-fixture');
      const lifecycle = session.accessor.get(IAgentLifecycleService);
      const main = lifecycle.get('main')!;
      const profile = `engine:${executor}`;
      const candidates = await klient.rest!.agents.referenceCandidates({ session_id: sessionId, agent_id: 'main' });
      expect(candidates.items).toEqual([expect.objectContaining({ profile, available: true, configuration: 'native' })]);
      const memory = main.accessor.get(IAgentContextMemoryService);
      const message = prepareAgentReferences({ id: 'fixture-message', role: 'user', content: [{ type: 'text', text: `Review with ${agentRefLink(profile)}` }],
        toolCalls: [], origin: { kind: 'user' } }, 'fixture-message', main.accessor);
      memory.appendObservable(message);
      expect(lifecycle.list()).toHaveLength(1);
      const ref = message.origin!.kind === 'user' ? message.origin!.agentRefs![0]! : undefined;
      expect(ref).toMatchObject({ profile, executor, engine_label: candidates.items[0]!.engine_label });
      const tasks = main.accessor.get(IAgentTaskService);
      await tasks.suppressAllTerminalNotifications();
      const tool = main.accessor.get(ISubagentTool);
      let outcome: unknown;
      const run = (resume?: string) => executeTool(tool, { turnId: 1, toolCallId: resume === undefined ? 'fixture-run' : 'fixture-resume',
        signal: new AbortController().signal, args: { prompt: 'Review this fixture without changing files.', description: 'Fixture native review',
          profile: resume === undefined ? profile : undefined, resume, name: resume === undefined ? 'native_fixture' : undefined,
          source_ref: ref!.refId, background: false } }).then(result => { outcome = result; return result; });
      const approve = async () => {
        await vi.waitFor(async () => expect((await klient.session(sessionId).approvals.list()).length,
          JSON.stringify({ outcome, tasks: tasks.list(false) })).toBe(1), { timeout: 15_000 });
        const approval = (await klient.session(sessionId).approvals.list())[0]!;
        await klient.session(sessionId).approvals.decide(approval.id!, { decision: 'approved', selectedOptionId: codex ? 'accept' : 'allow-once' });
      };
      const first = run();
      await approve();
      const result = await first;
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(JSON.stringify(result.output)).toContain(codex ? 'approved' : 'hello from fake');
      const child = lifecycle.list().find(agent => agent.id !== 'main')!;
      expect(child.accessor.get(IAgentProfileService).data()).toMatchObject({ executorId: executor,
        execution: { selection: { executor }, effective: { inject_kiki_mcp: undefined, allow_kiki_subagents: false } } });
      const taskId = /task_id: (\S+)/.exec(outputText(result.output))![1]!;
      const task = await tasks.getTaskSnapshot(taskId);
      expect(task).toMatchObject({ status: 'completed', agentId: child.id, sourceRef: { refId: ref!.refId, messageId: 'fixture-message', profile, executor } });
      expect(tasks.list(false)).toEqual([]);
      const continuation = run(child.id);
      await approve();
      const continued = await continuation;
      expect(continued.isError, JSON.stringify(continued)).not.toBe(true);
      const continuedTaskId = /task_id: (\S+)/.exec(outputText(continued.output))![1]!;
      expect(continuedTaskId).not.toBe(taskId);
      expect(await tasks.getTaskSnapshot(continuedTaskId)).toMatchObject({ status: 'completed', agentId: child.id,
        sourceRef: { refId: ref!.refId, messageId: 'fixture-message', profile, executor } });
      expect(lifecycle.list()).toHaveLength(2);
      expect(tasks.list(false)).toEqual([]);
      const direct = klient.session(sessionId).agent(child.id).prompt({ input: [{ type: 'text', text: 'Finish the direct follow-up.' }] }, { waitFor: 'terminal' });
      await approve();
      expect((await direct).state).toBe('completed');
      await vi.waitFor(() => expect(tasks.list(false)).toEqual([expect.objectContaining({ status: 'completed', agentId: child.id, detached: true })]));
    } finally { await klient.close(); }
  });

  it.each(['claude-acp', 'codex-app-server'] as const)(
    'classifies direct HTTP :abort { agent_id } on %s subagent as killed/user and notifies parent with strict non-auto-resume guidance',
    { timeout: 60_000 },
    async (executor) => {
      home = await mkdtemp(join(tmpdir(), 'kiki-external-abort-'));
      const codex = executor === 'codex-app-server';
      const protocolFixture = new URL(
        codex
          ? '../../codex-client/test/fixtures/fake-app-server.mjs'
          : '../../acp-client/test/fixtures/stdio-fake-agent.mjs',
        import.meta.url,
      );
      const script = join(home, 'abort-protocol-fixture.mjs');
      if (codex) {
        const source = await readFile(fileURLToPath(protocolFixture), 'utf8');
        const marker = "send({ id: message.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });";
        expect(source).toContain(marker);
        const patched = source.replace(marker, `${marker}\n    if (mode === 'wait-interrupt') return;`);
        const patchedPath = join(home, 'fake-app-server-wait-interrupt.mjs');
        await writeFile(patchedPath, patched);
        await writeFile(
          script,
          `if (process.argv.includes('--version')) { console.log('protocol-fixture 1.0.0'); } else { process.argv[2] = 'wait-interrupt'; await import(${JSON.stringify(new URL(`file:///${patchedPath.replaceAll('\\', '/')}`).href)}); }`,
        );
      } else {
        await writeFile(
          script,
          `if (process.argv.includes('--version')) { console.log('protocol-fixture 1.0.0'); } else { process.argv[2] = 'hang-prompt'; await import(${JSON.stringify(protocolFixture.href)}); }`,
        );
      }
      await writeFile(join(home, 'config.toml'), [
        'default_model = "stub"',
        '[search]', 'enabled = false',
        '[cron]', 'manualTick = true',
        '[providers.stub]', 'type = "openai"', 'base_url = "http://127.0.0.1:9"', 'api_key = "YOUR_API_KEY"',
        '[models.stub]', 'provider = "stub"', 'model = "stub"', 'max_context_size = 4000',
        `[agent_executors."${executor}"]`, `protocol = "${codex ? 'codex-app-server' : 'acp-v1'}"`,
        `args = ["${codex ? 'wait-interrupt' : 'hang-prompt'}"]`,
        `sources = [{ id = "protocol-fixture", kind = "node-script", path = ${JSON.stringify(script)} }]`,
      ].join('\n'));
      await mkdir(join(home, 'agents'), { recursive: true });
      await writeFile(join(home, 'agents', 'fixture-main.md'), [
        '---',
        'name: fixture-main',
        'description: Fixture coordinator',
        'main: true',
        'model_alias: stub',
        'tools: [AgentRun, TaskList, TaskOutput, TaskStop]',
        `allowed_subagents: ["engine:${executor}"]`,
        '---',
        'Coordinate the fixture.',
      ].join('\n'));

      const model = {
        id: 'stub', name: 'stub', aliases: [], protocol: 'openai', headers: {},
        capabilities: { image_in: false, video_in: false, audio_in: false, thinking: true, tool_use: true, max_context_tokens: 100000 },
        maxContextSize: 100000, supportEfforts: ['high'], defaultEffort: 'high', alwaysThinking: false,
        providerName: 'stub', imagePolicy: { acceptedTypes: new Set(['image/png']), convertUnsupported: 'off' },
        authProvider: { getAuth: async () => ({ apiKey: 'fixture' }) },
      } as Model;
      const unavailable = (): never => { throw new Error('Unused fixture model operation'); };
      const catalog: IModelCatalog = {
        _serviceBrand: undefined,
        get: () => model,
        getRequester: () => ({
          model,
          request: async function* () {
            yield {
              type: 'finish' as const,
              message: {
                role: 'assistant' as const,
                content: [{ type: 'text' as const, text: 'main acknowledged external abort' }],
                toolCalls: [],
              },
              providerFinishReason: 'completed' as const,
            };
          },
        }),
        getConnectionRequester: unavailable,
        getConnectionEndpoint: unavailable,
        inspect: unavailable,
        ping: unavailable,
        findByName: () => [],
        listModels: async () => [],
        listProviders: async () => [],
        getProvider: unavailable,
        setDefaultModel: unavailable,
      };

      server = await startServer({
        hostIdentity: TEST_HOST_IDENTITY,
        host: '127.0.0.1',
        port: 0,
        homeDir: home,
        logLevel: 'silent',
        seeds: [
          [IModelCatalog, catalog],
          [IAuthSummaryService, { _serviceBrand: undefined, summarize: async () => [], ensureReady: async () => {} }],
        ],
      });
      const base = `http://127.0.0.1:${server.port}`;
      const created = await (await authedFetch(server, base, '/api/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ metadata: { cwd: home }, agent_config: { profile: 'fixture-main' } }),
      })).json() as { code: number; msg?: string; data: { id: string } };
      expect(created.code, created.msg).toBe(0);
      const sessionId = created.data.id;
      const session = server.core.accessor.get(ISessionManager).get(sessionId)!;
      const sessionDir = session.accessor.get(ISessionContext).sessionDir;
      const lifecycle = session.accessor.get(IAgentLifecycleService);
      const main = lifecycle.get('main')!;
      const childId = `child-fixture-${codex ? 'codex' : 'acp'}`;
      const child = await lifecycle.create({
        agentId: childId,
        delegator: { kind: 'agent', agentId: 'main' },
        binding: { profile: `engine:${executor}` },
      });
      const mainTasks = main.accessor.get(IAgentTaskService);
      const taskId = mainTasks.allocateTaskId!('agent');
      const controller = new AbortController();
      const rawRun = await session.accessor.get(ISessionSubagentService).run(
        child.id,
        { kind: 'prompt', prompt: 'Wait until interrupted by HTTP abort.' },
        { signal: controller.signal },
      );
      const completion = mirrorAgentRun(main, rawRun, {
        signal: controller.signal,
        profileName: `engine:${executor}`,
        resolveTaskId: () => taskId,
      });
      mainTasks.registerTask(
        new SubagentTask(
          {
            agentId: child.id,
            profileName: `engine:${executor}`,
            completion: completion.then((result) => ({
              result: result.summary,
              usage: result.usage,
              continued: result.continued,
            })),
          },
          `directly aborted ${executor} child`,
          controller,
        ),
        { taskId, detached: true },
      );

      await rawRun.turn.ready;
      const childExecution = child.accessor.get(IAgentExecutionService);
      await vi.waitFor(() => {
        expect(childExecution.status().state).toBe('running');
      }, { timeout: 15_000 });

      const abortRes = await (await authedFetch(server, base, `/api/sessions/${sessionId}:abort`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent_id: child.id }),
      })).json() as { code: number; data: { aborted: boolean } };
      expect(abortRes).toMatchObject({ code: 0, data: { aborted: true } });

      await vi.waitFor(() => {
        expect(mainTasks.getTask(taskId)?.status).toBe('killed');
      }, { timeout: 15_000 });
      expect(mainTasks.getTask(taskId)).toMatchObject({
        status: 'killed',
        stopReason: 'Aborted by the user',
        stopSource: 'user',
      });

      const mainMemory = main.accessor.get(IAgentContextMemoryService);
      let notificationText = '';
      await vi.waitFor(() => {
        const texts = mainMemory.get()
          .flatMap((message) => message.content)
          .filter((part): part is { readonly type: 'text'; readonly text: string } => part.type === 'text')
          .map((part) => part.text);
        notificationText = texts.find((text) => text.includes(taskId)) ?? '';
        expect(notificationText.length).toBeGreaterThan(0);
      }, { timeout: 15_000 });
      expect(notificationText).toContain('type="task.killed"');
      expect(notificationText).toContain('was stopped by user.');
      expect(notificationText).toContain(
        'The execution was stopped. Do not resume automatically; first confirm that continuation is still authorized.',
      );
      expect(notificationText).not.toContain('AgentRun({ resume:');
      expect(notificationText).not.toContain('not stopped by user');

      await childExecution.settled();

      const persistedTask = JSON.parse(
        await readFile(join(sessionDir, 'agents', 'main', 'tasks', `${taskId}.json`), 'utf8'),
      ) as { readonly status: string; readonly stopReason?: string; readonly stopSource?: string };
      expect(persistedTask).toMatchObject({
        status: 'killed',
        stopReason: 'Aborted by the user',
        stopSource: 'user',
      });

      const persistedSessionMeta = JSON.parse(
        await readFile(join(sessionDir, 'state.json'), 'utf8'),
      ) as SessionMeta;
      expect(persistedSessionMeta.agents?.[child.id]).toMatchObject({
        status: 'cancelled',
        error: 'terminated',
        cancelSource: 'user',
      });
      await childExecution.shutdown();
    },
  );
});
