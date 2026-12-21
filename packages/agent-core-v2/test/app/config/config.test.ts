import type { ModelCapability } from '#/kosong/contract/capability';
import type { ToolCall } from '#/kosong/contract/message';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { FSWatcher } from 'chokidar';
import { tmpdir } from 'node:os';
import { join } from 'pathe';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IAgentProfileService, type ResolvedAgentProfile } from '#/agent/profile/profile';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { normalizeAgentProfile } from '#/app/agentProfileCatalog/agentProfileCatalog';
import { AGENT_EXECUTOR_INSTANCES_SECTION, type AgentExecutorInstances } from '#/app/agentExecutor/executorInstances';
import {
  Error2,
  ErrorCodes,
  isError2,
  resetUnexpectedErrorHandler,
  setUnexpectedErrorHandler,
  toErrorPayload,
} from '#/errors';
import { WIRE_PROTOCOL_VERSION } from '#/wire/migration/migration';
import { createTestAgent, permissionModeServices, type EventSnapshotEntry, type TestAgentContext } from '../../harness';
import { createEventSnapshotter, DEFAULT_TEST_SYSTEM_PROMPT } from '../../harness/snapshots';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { createDecorator, type ProvideHandle } from '#/_base/di/instantiation';
import { DisposableStore } from '#/_base/di/lifecycle';
import { Service } from '#/_base/di/service';
import { TestInstantiationService } from '#/_base/di/test';
import { Event } from '#/_base/event';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import {
  type ConfigSchema,
  ConfigTarget,
  IConfigRegistry,
  IConfigService,
  type RegisterSectionOptions,
} from '#/app/config/config';
import { ConfigRegistry, ConfigService } from '#/app/config/configService';
import { applyModelGenerationMigration, prepareModelGenerationMigration, previewModelGenerationMigration, restoreModelGenerationMigration } from '#/app/config/modelGenerationMigration';
import { migrateConfigCredentials, migrateCredentialsDirectory, migrateOAuthCustomHeaders, migrateThinkingEffortMaxToHigh } from '#/app/config/migrations';
import { ConfigSectionContribution } from '#/app/config/configSectionContributions';
import { ConfigWriteValidatorContribution } from '#/app/config/configWriteValidation';
import { CRON_SECTION, DEFAULT_CRON_CONFIG, type CronConfig } from '#/app/cron/configSection';
import {
  THREAD_COMMUNICATION_SECTION,
  type ThreadCommunicationConfig,
} from '#/app/threadCommunication/configSection';
import '#/app/skillCatalog/configSection';
import { BUILTIN_PRODUCT_SKILLS_SECTION } from '#/app/skillCatalog/configSection';
import {
  EXTRA_SKILL_DIRS_SECTION,
  MERGE_ALL_AVAILABLE_SKILLS_SECTION,
} from '#/app/skillCatalog/configSection';
import '#/agent/permissionMode/configSection';
import { DEFAULT_PERMISSION_MODE_SECTION } from '#/agent/permissionMode/configSection';
import '#/agent/media/configSection';
import { IMAGE_SECTION, type ImageConfig } from '#/agent/media/configSection';
import '#/agent/tokenCounting/configSection';
import {
  TOKEN_COUNTING_SECTION,
  TOKEN_COUNTING_STRATEGY_ENV,
  type TokenCountingConfig,
} from '#/agent/tokenCounting/configSection';
import '#/agent/loop/configSection';
import {
  DEFAULT_COMPACTION_SOFT_CONTEXT_SIZE,
  LOOP_COMPACTION_SOFT_CONTEXT_SIZE_ENV,
  LOOP_CONTROL_SECTION,
  LOOP_MAX_ATTEMPTS_PER_STEP_ENV,
  LOOP_MAX_STEPS_PER_TURN_ENV,
  type LoopControl,
} from '#/agent/loop/configSection';
import { RETRY_SECTION, type RetryConfig } from '#/agent/stepRetry/configSection';
import {
  DEFAULT_MODEL_SECTION,
  MODELS_SECTION,
  PROVIDERS_SECTION,
  THINKING_SECTION,
} from '#/app/kosongConfig/configSection';
import '#/app/kosongConfig/envOverlay';
import type { IModelService } from '#/kosong/model/model';
import { resolveModelAuthMaterial } from '#/kosong/model/modelAuth';
import type { ProviderConfig } from '#/kosong/provider/provider';
import { type ThinkingConfig } from '#/kosong/model/thinking';
import {
  KEEP_ALIVE_ON_EXIT_ENV,
  MAX_RUNNING_TASKS_ENV,
  resolveAgentTaskConfig,
  resolvePrintBackgroundMode,
  type AgentTaskConfig,
} from '#/agent/task/configSection';
import {
  PRINT_BASH_TASK_TIMEOUT_S_DEFAULT,
  PRINT_MAX_STEPS_PER_TURN_DEFAULT,
  PRINT_SUBAGENT_TIMEOUT_MS_DEFAULT,
  applyPrintModeConfigDefaults,
} from '#/agent/task/printDefaults';
import '#/session/subagent/configSection';
import {
  canonicalizeSubagentBinding,
  DEFAULT_SUBAGENT_PROFILE,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  formatSubagentTimeoutDescription,
  resolveSubagentBinding,
  resolveSubagentTimeoutMs,
  subagentModelSource,
  SUBAGENT_MODEL_UNBOUND_HINT,
  SUBAGENT_SECTION,
  SUBAGENT_TIMEOUT_ENV,
  type SubagentConfig,
} from '#/session/subagent/configSection';
import { NB_SEARCH_SECTION, type NbSearchConfig } from '#/app/nbSearch/configSection';
import '#/app/mcpConfig/configSection';
import {
  MCP_SECTION,
  MCP_STARTUP_TIMEOUT_ENV,
  MCP_TOOL_TIMEOUT_ENV,
  McpSectionSchema,
  type McpSection,
} from '#/app/mcpConfig/configSection';
import { ILogService } from '#/_base/log/log';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { IAtomicTomlDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { TomlAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { stubBootstrap } from '../bootstrap/stubs';
import { stubLog } from '../../_base/log/stubs';
import { stubFlag } from '../flag/stubs';

const TEST_OS_ENV = {
  osKind: 'Linux',
  osArch: 'x86_64',
  osVersion: 'test',
  shellName: 'bash',
  shellPath: '/bin/bash',
} as const;

describe('Agent config', () => {
  let ctx: TestAgentContext;
  let profile: IAgentProfileService;

  beforeEach(() => {
    ctx = createTestAgent();
    profile = ctx.get(IAgentProfileService);
  });

  afterEach(async () => {
    try {
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
    }
  });

  it('exposes system prompt, thinking level, and model capability updates', async () => {
    const initialCapability: ModelCapability = {
      image_in: true,
      video_in: false,
      audio_in: false,
      thinking: false,
      tool_use: true,
      max_context_tokens: 128000,
    };
    ctx.configureRuntimeModel(
      {
        type: 'openai',
        apiKey: 'sk-initial',
        baseUrl: 'https://initial.example/v1',
        model: 'gpt-initial',
      },
      initialCapability,
    );

    await expect(ctx.rpc.getConfig({})).resolves.toMatchObject({
      systemPrompt: DEFAULT_TEST_SYSTEM_PROMPT,
      thinkingLevel: 'off',
      modelCapabilities: initialCapability,
    });

    const nextCapability: ModelCapability = {
      image_in: true,
      video_in: true,
      audio_in: false,
      thinking: true,
      tool_use: true,
      max_context_tokens: 262144,
    };
    ctx.configureRuntimeModel(
      {
        type: 'kimi',
        apiKey: 'sk-next',
        baseUrl: 'https://next.example/v1',
        model: 'kimi-next',
      },
      nextCapability,
    );
    profile.update({
      systemPrompt: 'Changed profile prompt.',
      thinkingLevel: 'high',
    });

    await expect(ctx.rpc.getConfig({})).resolves.toMatchObject({
      systemPrompt: 'Changed profile prompt.',
      thinkingLevel: 'high',
      modelCapabilities: nextCapability,
    });
  });

  it('useProfile emits the rendered system prompt and active tools', async () => {
    const resolvedProfile: ResolvedAgentProfile = normalizeAgentProfile({
      name: 'test-profile',
      systemPrompt: () => 'Profile system prompt.',
      tools: ['Read'],
    });

    profile.useProfile(resolvedProfile, {
      osEnv: TEST_OS_ENV,
      cwd: process.cwd(),
    });

    expect(ctx.newEvents()).toMatchInlineSnapshot(`
      [wire] config.update            { "profileName": "test-profile", "systemPrompt": "Profile system prompt.", "environmentDisclosure": { "cwd": "<cwd>", "date": { "disclosed": false } }, "agentsMdPaths": [], "disallowedTools": [], "time": "<time>" }
      [emit] agent.status.updated     { "time": "<time>", "model": "mock-model", "maxContextTokens": 1000000 }
      [emit] agent.status.updated     { "time": "<time>", "autoCompactTokens": 850000, "autoCompactSource": "legacy", "effectiveMaxContextTokens": 1000000, "reservedContextTokens": 50000, "contextStrategy": "summarize", "contextStrategySource": "default" }
      [wire] tools.set_active_tools   { "names": [ "Read" ], "time": "<time>" }
    `);
  });

  it('useProfile passes additionalDirsInfo to profile system prompts', async () => {
    const resolvedProfile: ResolvedAgentProfile = normalizeAgentProfile({
      name: 'context-profile',
      systemPrompt: (context) =>
        `Prompt with additional dirs: ${context['additionalDirsInfo'] ?? 'none'}`,
      tools: ['Read'],
    });

    profile.useProfile(resolvedProfile, {
      osEnv: TEST_OS_ENV,
      cwd: process.cwd(),
      cwdListing: 'cwd listing',
      agentsMd: 'agents md',
      additionalDirsInfo: '### /extra\nextra-file.txt',
    });

    expect(profile.data().systemPrompt).toBe(
      'Prompt with additional dirs: ### /extra\nextra-file.txt',
    );

    profile.useProfile(resolvedProfile, {
      osEnv: TEST_OS_ENV,
      cwd: process.cwd(),
    });

    expect(profile.data().systemPrompt).toBe('Prompt with additional dirs: none');
  });

  it('restores config and active tools through activated handlers', async () => {
    await ctx.restore([
      {
        type: 'metadata',
        protocol_version: WIRE_PROTOCOL_VERSION,
        created_at: 1,
      },
      {
        type: 'profile.bind',
        cwd: '/restored-cwd',
        modelAlias: 'restored-model',
        profileName: 'restored-profile',
        thinkingEffort: 'off',
        systemPrompt: 'Restored prompt.',
        disallowedTools: [],
      },
      {
        type: 'tools.set_active_tools',
        names: ['Read'],
      },
    ]);

    expect(profile.data()).toMatchObject({
      modelAlias: 'restored-model',
      profileName: 'restored-profile',
      systemPrompt: 'Restored prompt.',
      activeToolNames: ['Read'],
    });
  });

  it('config.update initializes builtin tools', async () => {
    const tools = await ctx.rpc.getTools({});

    expect(toolNames(tools)).toEqual(
      expect.arrayContaining(['Read', 'Write', 'Edit', 'Grep', 'Glob']),
    );
  });

  it('keeps turn-start config for later steps and applies updates to the next turn', async () => {
    await ctx.dispose();
    ctx = createTestAgent(permissionModeServices('manual'));
    profile = ctx.get(IAgentProfileService);
    const lookupCall: ToolCall = {
      type: 'function',
      id: 'call_lookup',
      name: 'Lookup',
      arguments: '{"query":"original"}',
    };
    profile.update({ activeToolNames: ['Lookup'] });
    await ctx.rpc.registerTool({
      name: 'Lookup',
      description: 'Look up a short test value.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    });
    ctx.newEvents();

    ctx.mockNextResponse({ type: 'text', text: 'I will look it up.' }, lookupCall);
    await ctx.rpc.prompt({
      input: [{ type: 'text', text: 'Look up before config changes' }],
    });
    expect(await ctx.untilApproval(true)).toMatchInlineSnapshot(`
      [wire] prompt.accepted                 { "promptId": "<msg-1>", "time": "<time>" }
      [emit] prompt.enqueued                 { "time": "<time>", "schemaVersion": 1, "promptId": "<msg-1>", "userMessageId": "<msg-1>", "createdAt": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Look up before config changes" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>" }, "alreadyMaterialized": false, "appendTiming": "agent_idle", "revision": 0, "queueIndex": 0, "retryStatus": "running" }
      [emit] prompt.submitted                { "time": "<time>", "agentId": "main", "promptId": "<msg-1>", "userMessageId": "<msg-1>", "status": "running", "content": [ { "type": "text", "text": "Look up before config changes" } ], "createdAt": "<time>", "appendTiming": "agent_idle", "revision": 0 }
      [wire] prompt.enqueued                 { "schemaVersion": 1, "promptId": "<msg-1>", "userMessageId": "<msg-1>", "createdAt": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Look up before config changes" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>" }, "alreadyMaterialized": false, "appendTiming": "agent_idle", "revision": 0, "queueIndex": 0, "retryStatus": "running", "time": "<time>" }
      [wire] prompt.launch_committed         { "launchId": "<uuid-1>", "promptId": "<msg-1>", "revision": 0, "committedAt": "<time>", "time": "<time>" }
      [wire] turn.prompt                     { "turnId": 0, "promptId": "<msg-1>", "input": [ { "type": "text", "text": "Look up before config changes" } ], "origin": { "kind": "user" }, "managed": true, "parentReceiptManaged": false, "time": "<time>" }
      [emit] turn.prompt                     { "time": "<time>", "turnId": 0, "promptId": "<msg-1>", "input": [ { "type": "text", "text": "Look up before config changes" } ], "origin": { "kind": "user" }, "managed": true, "parentReceiptManaged": false }
      [emit] turn.started                    { "time": "<time>", "turnId": 0, "origin": { "kind": "user" }, "prompt": "Look up before config changes", "promptId": "<msg-1>" }
      [emit] agent.activity.updated          { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 0, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] prompt.started                  { "time": "<time>", "agentId": "main", "promptId": "<msg-1>" }
      [emit] context.append_message          { "time": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Look up before config changes" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>", "source": { "turnId": 0, "stepId": "<uuid-2>", "step": 1 } }, "delivery": { "deliveryId": "<dlv-1>", "messageId": "<msg-1>", "turnId": 0, "stepId": "<uuid-2>", "step": 1, "deliveredAt": "<time>", "origin": "user" } }
      [emit] context.spliced                 { "time": "<time>", "start": 0, "deleteCount": 0, "messages": [ { "role": "user", "content": [ { "type": "text", "text": "Look up before config changes" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>", "source": { "turnId": 0, "stepId": "<uuid-2>", "step": 1 } } ] }
      [wire] context.append_message          { "message": { "role": "user", "content": [ { "type": "text", "text": "Look up before config changes" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-1>", "source": { "turnId": 0, "stepId": "<uuid-2>", "step": 1 } }, "delivery": { "deliveryId": "<dlv-1>", "messageId": "<msg-1>", "turnId": 0, "stepId": "<uuid-2>", "step": 1, "deliveredAt": "<time>", "origin": "user" }, "time": "<time>" }
      [wire] plugin.session_start            { "content": null, "time": "<time>" }
      [emit] turn.step.started               { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>" }
      [emit] agent.activity.updated          { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] context.append_loop_event       { "time": "<time>", "event": { "type": "step.begin", "uuid": "<uuid-2>", "turnId": "0", "step": 1 } }
      [wire] context.append_loop_event       { "event": { "type": "step.begin", "uuid": "<uuid-2>", "turnId": "0", "step": 1 }, "time": "<time>" }
      [wire] llm.tools_snapshot              { "hash": "3bfeb22e61431247933e79f6ab94e7ca14a127f899bc87e7bbd22594ba9cdb66", "tools": [ { "name": "Lookup", "description": "Look up a short test value.", "parameters": { "type": "object", "properties": { "query": { "type": "string" } }, "required": [ "query" ], "additionalProperties": false } } ], "time": "<time>" }
      [wire] llm.request                     { "kind": "loop", "provider": "openai", "protocol": "openai", "protocol_source": "vendor", "model": "mock-model", "modelAlias": "mock-model", "thinkingEffort": "off", "maxTokens": 1000000, "toolSelect": false, "systemPromptHash": "ec9c34379c88babbc468ef2f3e0e08cd2f422c8c4a910664fb8bb394d703a575", "toolsHash": "3bfeb22e61431247933e79f6ab94e7ca14a127f899bc87e7bbd22594ba9cdb66", "messageCount": 1, "turnStep": "0.1", "anchorApplied": false, "cognitionRevision": 1, "time": "<time>" }
      [emit] assistant.delta                 { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>", "partId": "<uuid-3>", "delta": "I will look it up." }
      [emit] agent.activity.updated          { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "streaming", "stream": "assistant", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] tool.call.delta                 { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>", "toolCallId": "call_lookup", "name": "Lookup", "argumentsPart": "{\\"query\\":\\"original\\"}" }
      [emit] agent.activity.updated          { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "streaming", "stream": "tool_call", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [wire] usage.record                    { "model": "mock-model", "usage": { "inputOther": 9, "output": 17, "inputCacheRead": 0, "inputCacheCreation": 0 }, "usageScope": "turn", "turnId": 0, "agentId": "main", "provider": "test-provider", "modelAlias": "mock-model", "executorId": "native", "usageKnown": true, "time": "<time>" }
      [emit] agent.status.updated            { "time": "<time>", "usage": { "byModel": { "mock-model": { "inputOther": 9, "output": 17, "inputCacheRead": 0, "inputCacheCreation": 0 } }, "total": { "inputOther": 9, "output": 17, "inputCacheRead": 0, "inputCacheCreation": 0 }, "currentTurn": { "inputOther": 9, "output": 17, "inputCacheRead": 0, "inputCacheCreation": 0 } } }
      [wire] token_counting.measured         { "length": 2, "tokens": 26, "time": "<time>" }
      [emit] agent.status.updated            { "time": "<time>", "contextTokens": 26 }
      [emit] context.append_loop_event       { "time": "<time>", "event": { "type": "content.part", "uuid": "<uuid-3>", "turnId": "0", "step": 1, "stepUuid": "<uuid-2>", "part": { "type": "text", "text": "I will look it up." }, "responseInstanceId": "<uuid-4>" } }
      [wire] context.append_loop_event       { "event": { "type": "content.part", "uuid": "<uuid-3>", "turnId": "0", "step": 1, "stepUuid": "<uuid-2>", "part": { "type": "text", "text": "I will look it up." }, "responseInstanceId": "<uuid-4>" }, "time": "<time>" }
      [emit] permission.approval.requested   { "time": "<time>", "id": "<approval-1>", "sessionId": "test-session", "agentId": "main", "turnId": 0, "toolCallId": "call_lookup", "toolName": "Lookup", "action": "Approve Lookup", "display": { "kind": "generic", "summary": "Approve Lookup", "detail": { "query": "original" } }, "toolInput": { "query": "original" } }
      [emit] agent.activity.updated          { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "streaming", "stream": "tool_call", "step": 1, "ending": false, "pendingApprovals": [ { "approvalId": "<approval-1>", "toolCallId": "call_lookup", "since": "<time>" } ], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] requestApproval                 { "id": "<approval-1>", "turnId": 0, "toolCallId": "call_lookup", "toolName": "Lookup", "action": "Approve Lookup", "display": { "kind": "generic", "summary": "Approve Lookup", "detail": { "query": "original" } }, "approvalRule": "Lookup" }
    `);
    expect(ctx.lastLlmInput()).toMatchInlineSnapshot(`
      system: <system-prompt>
      tools: Lookup
      messages:
        user: text "Look up before config changes"
    `);

    ctx.configureRuntimeModel({
      type: 'kimi',
      apiKey: 'test-key',
      baseUrl: 'https://changed.example.test/v1',
      model: 'changed-model',
    });
    profile.update({ systemPrompt: 'Changed system prompt.' });
    await ctx.rpc.setActiveTools({ names: [] });

    const toolCallEvents = ctx.untilToolCall({
      content: 'original-result',
      output: 'original-result',
    });
    ctx.mockNextResponse({ type: 'text', text: 'Still using the original turn config.' });
    const beforeResult = await toolCallEvents as unknown as EventSnapshotEntry[];
    const afterResult = await ctx.untilTurnEnd() as unknown as EventSnapshotEntry[];
    const isWireToolCall = (entry: EventSnapshotEntry) => entry.type === '[wire]' && entry.event === 'context.append_loop_event' &&
      typeof entry.args === 'object' && entry.args !== null &&
      (entry.args as { event?: { type?: string } }).event?.type === 'tool.call';
    expect([...beforeResult, ...afterResult].filter(isWireToolCall)).toEqual([
      expect.objectContaining({ args: expect.objectContaining({ event: expect.objectContaining({ type: 'tool.call', toolCallId: 'call_lookup' }) }) }),
    ]);
    expect(createEventSnapshotter()(afterResult.filter((entry) => !isWireToolCall(entry)))).toMatchInlineSnapshot(`
      [emit] tool.result                 { "time": "<time>", "turnId": 0, "toolCallId": "call_lookup", "output": "original-result" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "tool.result", "parentUuid": "<uuid-5>", "toolCallId": "call_lookup", "result": { "output": "original-result" } } }
      [wire] context.append_loop_event   { "event": { "type": "tool.result", "parentUuid": "<uuid-5>", "toolCallId": "call_lookup", "result": { "output": "original-result" } }, "time": "<time>" }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "step.end", "uuid": "<uuid-2>", "turnId": "0", "step": 1, "finishReason": "tool_use", "usage": { "inputOther": 9, "output": 17, "inputCacheRead": 0, "inputCacheCreation": 0 }, "messageId": "mock-1", "providerFinishReason": "tool_calls", "rawFinishReason": "tool_calls" } }
      [emit] turn.step.completed         { "time": "<time>", "turnId": 0, "step": 1, "stepId": "<uuid-2>", "usage": { "inputOther": 9, "output": 17, "inputCacheRead": 0, "inputCacheCreation": 0 }, "finishReason": "tool_use", "providerFinishReason": "tool_calls", "rawFinishReason": "tool_calls" }
      [wire] context.append_loop_event   { "event": { "type": "step.end", "uuid": "<uuid-2>", "turnId": "0", "step": 1, "finishReason": "tool_use", "usage": { "inputOther": 9, "output": 17, "inputCacheRead": 0, "inputCacheCreation": 0 }, "messageId": "mock-1", "providerFinishReason": "tool_calls", "rawFinishReason": "tool_calls" }, "time": "<time>" }
      [emit] turn.step.started           { "time": "<time>", "turnId": 0, "step": 2, "stepId": "<uuid-6>" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 2, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "step.begin", "uuid": "<uuid-6>", "turnId": "0", "step": 2 } }
      [wire] context.append_loop_event   { "event": { "type": "step.begin", "uuid": "<uuid-6>", "turnId": "0", "step": 2 }, "time": "<time>" }
      [wire] llm.request                 { "kind": "loop", "provider": "openai", "protocol": "openai", "protocol_source": "vendor", "model": "mock-model", "modelAlias": "mock-model", "thinkingEffort": "off", "maxTokens": 1000000, "toolSelect": false, "systemPromptHash": "ec9c34379c88babbc468ef2f3e0e08cd2f422c8c4a910664fb8bb394d703a575", "systemPrompt": "You are a deterministic test agent.", "toolsHash": "3bfeb22e61431247933e79f6ab94e7ca14a127f899bc87e7bbd22594ba9cdb66", "messageCount": 3, "turnStep": "0.2", "anchorApplied": false, "cognitionRevision": 1, "time": "<time>" }
      [emit] assistant.delta             { "time": "<time>", "turnId": 0, "step": 2, "stepId": "<uuid-6>", "partId": "<uuid-7>", "delta": "Still using the original turn config." }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "streaming", "stream": "assistant", "step": 2, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [wire] usage.record                { "model": "mock-model", "usage": { "inputOther": 31, "output": 13, "inputCacheRead": 0, "inputCacheCreation": 0 }, "usageScope": "turn", "turnId": 0, "agentId": "main", "provider": "test-provider", "modelAlias": "mock-model", "executorId": "native", "usageKnown": true, "time": "<time>" }
      [emit] agent.status.updated        { "time": "<time>", "usage": { "byModel": { "mock-model": { "inputOther": 40, "output": 30, "inputCacheRead": 0, "inputCacheCreation": 0 } }, "total": { "inputOther": 40, "output": 30, "inputCacheRead": 0, "inputCacheCreation": 0 }, "currentTurn": { "inputOther": 40, "output": 30, "inputCacheRead": 0, "inputCacheCreation": 0 } } }
      [wire] token_counting.measured     { "length": 4, "tokens": 44, "time": "<time>" }
      [emit] agent.status.updated        { "time": "<time>", "contextTokens": 44 }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "content.part", "uuid": "<uuid-7>", "turnId": "0", "step": 2, "stepUuid": "<uuid-6>", "part": { "type": "text", "text": "Still using the original turn config." }, "responseInstanceId": "<uuid-8>" } }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "step.end", "uuid": "<uuid-6>", "turnId": "0", "step": 2, "finishReason": "end_turn", "usage": { "inputOther": 31, "output": 13, "inputCacheRead": 0, "inputCacheCreation": 0 }, "messageId": "mock-2", "providerFinishReason": "completed", "rawFinishReason": "stop" } }
      [emit] turn.step.completed         { "time": "<time>", "turnId": 0, "step": 2, "stepId": "<uuid-6>", "usage": { "inputOther": 31, "output": 13, "inputCacheRead": 0, "inputCacheCreation": 0 }, "finishReason": "end_turn", "providerFinishReason": "completed", "rawFinishReason": "stop" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 0, "origin": { "kind": "user" }, "phase": "running", "step": 2, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [wire] context.append_loop_event   { "event": { "type": "content.part", "uuid": "<uuid-7>", "turnId": "0", "step": 2, "stepUuid": "<uuid-6>", "part": { "type": "text", "text": "Still using the original turn config." }, "responseInstanceId": "<uuid-8>" }, "time": "<time>" }
      [wire] context.append_loop_event   { "event": { "type": "step.end", "uuid": "<uuid-6>", "turnId": "0", "step": 2, "finishReason": "end_turn", "usage": { "inputOther": 31, "output": 13, "inputCacheRead": 0, "inputCacheCreation": 0 }, "messageId": "mock-2", "providerFinishReason": "completed", "rawFinishReason": "stop" }, "time": "<time>" }
      [wire] turn.ended                  { "turnId": 0, "reason": "completed", "time": "<time>" }
      [emit] turn.ended                  { "time": "<time>", "turnId": 0, "reason": "completed" }
    `);
    expect(ctx.lastLlmInput()).toMatchInlineSnapshot(`
      messages:
        <last>
        assistant: text "I will look it up."  calls call_lookup:Lookup { "query": "original" }
        tool[call_lookup]: text "original-result"
    `);

    ctx.mockNextResponse({ type: 'text', text: 'Now the changed config is active.' });
    await ctx.get(IAgentExecutionService).settled();
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Start a fresh turn' }] });

    expect(await ctx.untilTurnEnd()).toMatchInlineSnapshot(`
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "lastTurn": { "turnId": 0, "reason": "completed", "at": "<time>" }, "background": [] }
      [emit] prompt.completed            { "time": "<time>", "promptId": "<msg-1>", "finishedAt": "<time>", "reason": "completed" }
      [emit] prompt.outcome_committed    { "time": "<time>", "terminal": { "promptId": "<msg-1>", "turnId": 0, "state": "completed", "result": { "type": "completed", "steps": 2, "truncated": false } } }
      [wire] prompt.completed            { "promptId": "<msg-1>", "finishedAt": "<time>", "reason": "completed", "time": "<time>" }
      [wire] prompt.accepted             { "promptId": "<msg-2>", "time": "<time>" }
      [emit] prompt.enqueued             { "time": "<time>", "schemaVersion": 1, "promptId": "<msg-2>", "userMessageId": "<msg-2>", "createdAt": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Start a fresh turn" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-2>" }, "alreadyMaterialized": false, "appendTiming": "agent_idle", "revision": 0, "queueIndex": 0, "retryStatus": "running" }
      [wire] prompt.outcome_committed    { "terminal": { "promptId": "<msg-1>", "turnId": 0, "state": "completed", "result": { "type": "completed", "steps": 2, "truncated": false } }, "time": "<time>" }
      [emit] prompt.submitted            { "time": "<time>", "agentId": "main", "promptId": "<msg-2>", "userMessageId": "<msg-2>", "status": "running", "content": [ { "type": "text", "text": "Start a fresh turn" } ], "createdAt": "<time>", "appendTiming": "agent_idle", "revision": 0 }
      [wire] prompt.enqueued             { "schemaVersion": 1, "promptId": "<msg-2>", "userMessageId": "<msg-2>", "createdAt": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Start a fresh turn" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-2>" }, "alreadyMaterialized": false, "appendTiming": "agent_idle", "revision": 0, "queueIndex": 0, "retryStatus": "running", "time": "<time>" }
      [wire] prompt.launch_committed     { "launchId": "<uuid-9>", "promptId": "<msg-2>", "revision": 0, "committedAt": "<time>", "time": "<time>" }
      [wire] turn.prompt                 { "turnId": 1, "promptId": "<msg-2>", "input": [ { "type": "text", "text": "Start a fresh turn" } ], "origin": { "kind": "user" }, "managed": true, "parentReceiptManaged": false, "time": "<time>" }
      [emit] turn.prompt                 { "time": "<time>", "turnId": 1, "promptId": "<msg-2>", "input": [ { "type": "text", "text": "Start a fresh turn" } ], "origin": { "kind": "user" }, "managed": true, "parentReceiptManaged": false }
      [emit] turn.started                { "time": "<time>", "turnId": 1, "origin": { "kind": "user" }, "prompt": "Start a fresh turn", "promptId": "<msg-2>" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 1, "origin": { "kind": "user" }, "phase": "running", "step": 0, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] prompt.started              { "time": "<time>", "agentId": "main", "promptId": "<msg-2>" }
      [emit] context.append_message      { "time": "<time>", "message": { "role": "user", "content": [ { "type": "text", "text": "Start a fresh turn" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-2>", "source": { "turnId": 1, "stepId": "<uuid-10>", "step": 1 } }, "delivery": { "deliveryId": "<dlv-2>", "messageId": "<msg-2>", "turnId": 1, "stepId": "<uuid-10>", "step": 1, "deliveredAt": "<time>", "origin": "user" } }
      [emit] context.spliced             { "time": "<time>", "start": 4, "deleteCount": 0, "messages": [ { "role": "user", "content": [ { "type": "text", "text": "Start a fresh turn" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-2>", "source": { "turnId": 1, "stepId": "<uuid-10>", "step": 1 } } ] }
      [wire] context.append_message      { "message": { "role": "user", "content": [ { "type": "text", "text": "Start a fresh turn" } ], "toolCalls": [], "origin": { "kind": "user" }, "id": "<msg-2>", "source": { "turnId": 1, "stepId": "<uuid-10>", "step": 1 } }, "delivery": { "deliveryId": "<dlv-2>", "messageId": "<msg-2>", "turnId": 1, "stepId": "<uuid-10>", "step": 1, "deliveredAt": "<time>", "origin": "user" }, "time": "<time>" }
      [emit] turn.step.started           { "time": "<time>", "turnId": 1, "step": 1, "stepId": "<uuid-10>" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 1, "origin": { "kind": "user" }, "phase": "running", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "step.begin", "uuid": "<uuid-10>", "turnId": "1", "step": 1 } }
      [wire] context.append_loop_event   { "event": { "type": "step.begin", "uuid": "<uuid-10>", "turnId": "1", "step": 1 }, "time": "<time>" }
      [wire] llm.tools_snapshot          { "hash": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945", "tools": [], "time": "<time>" }
      [wire] llm.request                 { "kind": "loop", "provider": "openai", "protocol": "openai", "protocol_source": "vendor", "model": "changed-model", "modelAlias": "changed-model", "thinkingEffort": "off", "maxTokens": 1000000, "toolSelect": false, "systemPromptHash": "7617cb8b42659214c397a1d7505fce204b673b078a10de8bcccc697d88dcda56", "toolsHash": "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945", "messageCount": 5, "turnStep": "1.1", "anchorApplied": false, "cognitionRevision": 2, "time": "<time>" }
      [emit] assistant.delta             { "time": "<time>", "turnId": 1, "step": 1, "stepId": "<uuid-10>", "partId": "<uuid-11>", "delta": "Now the changed config is active." }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 1, "origin": { "kind": "user" }, "phase": "streaming", "stream": "assistant", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [wire] usage.record                { "model": "changed-model", "usage": { "inputOther": 50, "output": 12, "inputCacheRead": 0, "inputCacheCreation": 0 }, "usageScope": "turn", "turnId": 1, "agentId": "main", "provider": "test-provider", "modelAlias": "changed-model", "executorId": "native", "usageKnown": true, "time": "<time>" }
      [emit] agent.status.updated        { "time": "<time>", "usage": { "byModel": { "mock-model": { "inputOther": 40, "output": 30, "inputCacheRead": 0, "inputCacheCreation": 0 }, "changed-model": { "inputOther": 50, "output": 12, "inputCacheRead": 0, "inputCacheCreation": 0 } }, "total": { "inputOther": 90, "output": 42, "inputCacheRead": 0, "inputCacheCreation": 0 }, "currentTurn": { "inputOther": 50, "output": 12, "inputCacheRead": 0, "inputCacheCreation": 0 } } }
      [wire] token_counting.measured     { "length": 6, "tokens": 62, "time": "<time>" }
      [emit] agent.status.updated        { "time": "<time>", "contextTokens": 62 }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "content.part", "uuid": "<uuid-11>", "turnId": "1", "step": 1, "stepUuid": "<uuid-10>", "part": { "type": "text", "text": "Now the changed config is active." }, "responseInstanceId": "<uuid-12>" } }
      [emit] context.append_loop_event   { "time": "<time>", "event": { "type": "step.end", "uuid": "<uuid-10>", "turnId": "1", "step": 1, "finishReason": "end_turn", "usage": { "inputOther": 50, "output": 12, "inputCacheRead": 0, "inputCacheCreation": 0 }, "messageId": "mock-3", "providerFinishReason": "completed", "rawFinishReason": "stop" } }
      [emit] turn.step.completed         { "time": "<time>", "turnId": 1, "step": 1, "stepId": "<uuid-10>", "usage": { "inputOther": 50, "output": 12, "inputCacheRead": 0, "inputCacheCreation": 0 }, "finishReason": "end_turn", "providerFinishReason": "completed", "rawFinishReason": "stop" }
      [emit] agent.activity.updated      { "time": "<time>", "lifecycle": "ready", "turn": { "turnId": 1, "origin": { "kind": "user" }, "phase": "running", "step": 1, "ending": false, "pendingApprovals": [], "activeToolCalls": [], "since": "<time>" }, "background": [] }
      [wire] context.append_loop_event   { "event": { "type": "content.part", "uuid": "<uuid-11>", "turnId": "1", "step": 1, "stepUuid": "<uuid-10>", "part": { "type": "text", "text": "Now the changed config is active." }, "responseInstanceId": "<uuid-12>" }, "time": "<time>" }
      [wire] context.append_loop_event   { "event": { "type": "step.end", "uuid": "<uuid-10>", "turnId": "1", "step": 1, "finishReason": "end_turn", "usage": { "inputOther": 50, "output": 12, "inputCacheRead": 0, "inputCacheCreation": 0 }, "messageId": "mock-3", "providerFinishReason": "completed", "rawFinishReason": "stop" }, "time": "<time>" }
      [wire] turn.ended                  { "turnId": 1, "reason": "completed", "time": "<time>" }
      [emit] turn.ended                  { "time": "<time>", "turnId": 1, "reason": "completed" }
    `);
    expect(ctx.lastLlmInput()).toMatchInlineSnapshot(`
      system: "Changed system prompt."
      tools: []
      messages:
        <last>
        assistant: text "Still using the original turn config."
        user: text "Start a fresh turn"
    `);
  });

  it('keeps the turn tool set frozen mid-turn and rebuilds it on the next user turn', async () => {
    await ctx.dispose();
    ctx = createTestAgent(permissionModeServices('manual'));
    profile = ctx.get(IAgentProfileService);
    const lookupCall: ToolCall = {
      type: 'function',
      id: 'call_lookup',
      name: 'Lookup',
      arguments: '{"query":"frozen"}',
    };
    profile.update({ activeToolNames: ['Lookup'] });
    await ctx.rpc.registerTool({
      name: 'Lookup',
      description: 'Look up a short test value.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    });
    ctx.newEvents();

    ctx.mockNextResponse({ type: 'text', text: 'I will look it up.' }, lookupCall);
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Look up before the switch' }] });
    await ctx.untilApproval(true);
    expect(ctx.lastLlmInput().input.tools.map((tool) => tool.name)).toEqual(['Lookup']);

    await ctx.rpc.setActiveTools({ names: [] });
    expect(
      ctx.allEvents.findLast((entry) => entry.event === 'tools.set_active_tools')?.args,
    ).toMatchObject({ names: [] });

    const toolCallEvents = ctx.untilToolCall({ content: 'frozen-result', output: 'frozen-result' });
    ctx.mockNextResponse({ type: 'text', text: 'Still on the frozen tool set.' });
    await toolCallEvents;
    await ctx.untilTurnEnd();
    expect(ctx.lastLlmInput().input.tools.map((tool) => tool.name)).toEqual(['Lookup']);

    ctx.mockNextResponse({ type: 'text', text: 'The new tool set is active.' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Start a fresh turn' }] });
    await ctx.untilTurnEnd();
    expect(ctx.lastLlmInput().input.tools).toEqual([]);
  });
});

describe('ConfigService env overlay (live)', () => {
  it('re-applies env bindings on every get()', async () => {
    const env: Record<string, string> = { KIKI_DISABLE_CRON: '0' };
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    expect(config.get<CronConfig>('cron').disabled).toBe(false);
    env['KIKI_DISABLE_CRON'] = '1';
    expect(config.get<CronConfig>('cron').disabled).toBe(true);
    env['KIKI_DISABLE_CRON'] = '0';
    expect(config.get<CronConfig>('cron').disabled).toBe(false);

    await disposables.dispose();
  });

  it('reuses the effective config across get() calls until an observed env var changes', async () => {
    const env: Record<string, string> = { KIKI_DISABLE_CRON: '0' };
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    const first = config.get<CronConfig>('cron');
    expect(config.get<CronConfig>('cron')).toBe(first);
    expect(config.get<CronConfig>('cron')).toBe(first);

    env['KIKI_DISABLE_CRON'] = '1';
    const changed = config.get<CronConfig>('cron');
    expect(changed).not.toBe(first);
    expect(changed.disabled).toBe(true);
    expect(config.get<CronConfig>('cron')).toBe(changed);

    await config.replace('cron', { disabled: false });
    delete env['KIKI_DISABLE_CRON'];
    expect(config.get<CronConfig>('cron').disabled).toBe(false);

    await disposables.dispose();
  });

  it('applies a scalar section env binding and keeps it out of the file', async () => {
    const env: Record<string, string> = {};
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    expect(config.get(BUILTIN_PRODUCT_SKILLS_SECTION)).toBe(true);

    env['KIKI_BUILTIN_PRODUCT_SKILLS'] = '0';
    expect(config.get(BUILTIN_PRODUCT_SKILLS_SECTION)).toBe(false);

    await config.replace(BUILTIN_PRODUCT_SKILLS_SECTION, true);
    delete env['KIKI_BUILTIN_PRODUCT_SKILLS'];
    expect(config.get(BUILTIN_PRODUCT_SKILLS_SECTION)).toBe(true);

    await disposables.dispose();
  });

  it('keeps the file value when a scalar section env value fails to parse', async () => {
    const env: Record<string, string> = {};
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    await config.replace(BUILTIN_PRODUCT_SKILLS_SECTION, false);

    for (const invalid of ['', '   ', 'maybe']) {
      env['KIKI_BUILTIN_PRODUCT_SKILLS'] = invalid;
      expect(config.get(BUILTIN_PRODUCT_SKILLS_SECTION)).toBe(false);
    }

    env['KIKI_BUILTIN_PRODUCT_SKILLS'] = 'on';
    expect(config.get(BUILTIN_PRODUCT_SKILLS_SECTION)).toBe(true);

    await disposables.dispose();
  });

  it('keeps the Kimi effort force separate from the configured effort', async () => {
    const env: Record<string, string> = { KIKI_MODEL_THINKING_EFFORT: 'max' };
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    await config.set(THINKING_SECTION, { effort: 'low' });

    expect(config.get<ThinkingConfig>(THINKING_SECTION)).toEqual({
      effort: 'low',
      forcedEffort: 'max',
    });

    await disposables.dispose();
  });

  it('strips the Kimi effort force before persisting thinking config', async () => {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg'));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    await config.set(THINKING_SECTION, { effort: 'low', forcedEffort: 'max' });

    expect(config.inspect<ThinkingConfig>(THINKING_SECTION).userValue).toEqual({
      effort: 'low',
    });

    await disposables.dispose();
  });

  it('deletes a scalar section on replace(undefined) — set(undefined) cannot', async () => {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg'));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    await config.replace('defaultModel', 'kimi-code/kimi-k2');
    expect(config.get<string>('defaultModel')).toBe('kimi-code/kimi-k2');

    await config.set('defaultModel', undefined);
    expect(config.get<string>('defaultModel')).toBe('kimi-code/kimi-k2');

    await config.replace('defaultModel', undefined);
    expect(config.get<string>('defaultModel')).toBeUndefined();

    await disposables.dispose();
  });
});

describe('nb_search config section', () => {
  function createConfig(): { config: IConfigService; disposables: DisposableStore } {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg'));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    return { config: ix.get(IConfigService), disposables };
  }

  it('round-trips canonical provider, credential, lane, default, and execution settings', async () => {
    const { config, disposables } = createConfig();
    await config.ready;
    const value = {
      provider_instances: {
        'exa.team': {
          provider_id: 'exa',
          enabled: true,
          credential_slot_id: 'exa.team',
          options: {},
        },
      },
      credential_slots: { 'exa.team': { provider_id: 'exa', env: 'TEAM_EXA_API_KEY' } },
      lanes: {
        'team.search': {
          provider_instance_id: 'exa.team',
          operation_id: 'search',
          latency: 'fast',
          cost: 'cheap',
        },
      },
      defaults: { search_lane: 'team.search' },
      execution: { search_timeout_ms: 15_000, fetch_timeout_ms: 20_000 },
    };

    await config.set(NB_SEARCH_SECTION, value);

    expect(config.get<NbSearchConfig>(NB_SEARCH_SECTION)).toEqual(value);
    expect(config.inspect<NbSearchConfig>(NB_SEARCH_SECTION).userValue).toEqual(value);
    await disposables.dispose();
  });

  it('applies canonical null deletion without persisting secret values', async () => {
    const { config, disposables } = createConfig();
    await config.ready;
    await config.set(NB_SEARCH_SECTION, {
      credential_slots: { team: { provider_id: 'exa', env: 'TEAM_EXA_API_KEY' } },
      defaults: { search_lane: 'exa.search' },
    });
    await config.set(NB_SEARCH_SECTION, { defaults: { search_lane: null } });

    expect(config.get<NbSearchConfig>(NB_SEARCH_SECTION)).toEqual({
      credential_slots: { team: { provider_id: 'exa', env: 'TEAM_EXA_API_KEY' } },
      defaults: {},
    });
    expect(JSON.stringify(config.get(NB_SEARCH_SECTION))).not.toContain('secret-value');
    await disposables.dispose();
  });

  it('rejects credential values in the config domain', async () => {
    const { config, disposables } = createConfig();
    await config.ready;

    await expect(
      config.set(NB_SEARCH_SECTION, {
        credential_slots: { team: { provider_id: 'exa', env: 'TEAM_EXA_API_KEY', value: 'secret-value' } },
      }),
    ).rejects.toThrow('Invalid nb_search configuration');
    await disposables.dispose();
  });

  it('accepts descriptor options and atomically rejects inline secret options', async () => {
    const { config, disposables } = createConfig();
    await config.ready;
    await config.set(NB_SEARCH_SECTION, {
      provider_instances: {
        'openai-compatible.default': { options: { model: 'example-model' } },
      },
    });

    await expect(
      config.set(NB_SEARCH_SECTION, {
        provider_instances: {
          unknown: { provider_id: 'unknown-provider', enabled: true, options: {} },
        },
      }),
    ).rejects.toThrow('Invalid nb_search configuration');
    await expect(
      config.set(NB_SEARCH_SECTION, {
        provider_instances: {
          'openai-compatible.default': { options: { api_key: 'secret-value' } },
        },
      }),
    ).rejects.toThrow('Invalid nb_search configuration');
    expect(config.inspect<NbSearchConfig>(NB_SEARCH_SECTION).userValue).toEqual({
      provider_instances: {
        'openai-compatible.default': { options: { model: 'example-model' } },
      },
    });
    expect(JSON.stringify(config.get(NB_SEARCH_SECTION))).not.toContain('secret-value');
    await disposables.dispose();
  });
});

describe('skill config sections', () => {
  it('registers defaults for extraSkillDirs and mergeAllAvailableSkills', () => {
    const registry = new ConfigRegistry();

    expect(registry.getSection(EXTRA_SKILL_DIRS_SECTION)?.defaultValue).toEqual([]);
    expect(registry.getSection(MERGE_ALL_AVAILABLE_SKILLS_SECTION)?.defaultValue).toBe(true);
  });
});

describe('threadCommunication config section', () => {
  it('is globally disabled until an operator opts in', () => {
    const registry = new ConfigRegistry();

    expect(registry.getSection(THREAD_COMMUNICATION_SECTION)?.defaultValue).toEqual({
      enabled: false,
    });
    expect(
      registry.validate<ThreadCommunicationConfig>(THREAD_COMMUNICATION_SECTION, {}),
    ).toEqual({ enabled: false });
  });
});

describe('defaultPermissionMode config section', () => {
  it('registers the defaultPermissionMode section and not a yolo domain', () => {
    const registry = new ConfigRegistry();

    const section = registry.getSection(DEFAULT_PERMISSION_MODE_SECTION);
    expect(section).toBeDefined();
    expect(registry.validate(DEFAULT_PERMISSION_MODE_SECTION, 'auto')).toBe('auto');
    expect(registry.validate(DEFAULT_PERMISSION_MODE_SECTION, 'yolo')).toBe('yolo');
    expect(() => registry.validate(DEFAULT_PERMISSION_MODE_SECTION, 'bogus')).toThrow();

    expect(registry.getSection('yolo')).toBeUndefined();
  });
});

describe('image config section', () => {
  it('registers the image section with an empty default and a positive-int schema', () => {
    const registry = new ConfigRegistry();

    const section = registry.getSection(IMAGE_SECTION);
    expect(section).toBeDefined();
    expect(section?.defaultValue).toEqual({});

    expect(registry.validate(IMAGE_SECTION, {})).toEqual({});
    expect(
      registry.validate(IMAGE_SECTION, { maxEdgePx: 1500, readByteBudget: 131072 }),
    ).toEqual({ maxEdgePx: 1500, readByteBudget: 131072 });
    expect(registry.validate(IMAGE_SECTION, { maxEdgePx: 1500 })).toEqual({ maxEdgePx: 1500 });
    expect(() => registry.validate(IMAGE_SECTION, { maxEdgePx: 0 })).toThrow();
    expect(() => registry.validate(IMAGE_SECTION, { readByteBudget: 1.5 })).toThrow();
  });

  it('re-applies image env bindings on every get() and ignores invalid env', async () => {
    const env: Record<string, string> = {};
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    expect(config.get<ImageConfig>(IMAGE_SECTION)).toEqual({});

    env['KIKI_IMAGE_MAX_EDGE_PX'] = 'abc';
    env['KIKI_IMAGE_READ_BYTE_BUDGET'] = '-1';
    expect(config.get<ImageConfig>(IMAGE_SECTION)).toEqual({});

    env['KIKI_IMAGE_MAX_EDGE_PX'] = '1500';
    env['KIKI_IMAGE_READ_BYTE_BUDGET'] = '131072';
    expect(config.get<ImageConfig>(IMAGE_SECTION)).toEqual({
      maxEdgePx: 1500,
      readByteBudget: 131072,
    });

    env['KIKI_IMAGE_MAX_EDGE_PX'] = '2500';
    expect(config.get<ImageConfig>(IMAGE_SECTION).maxEdgePx).toBe(2500);

    await disposables.dispose();
  });

  it('restores env-owned fields to the raw value on set() while the env var is set', async () => {
    const env: Record<string, string> = { 'KIKI_IMAGE_MAX_EDGE_PX': '1500' };
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    await storage.write(
      '',
      'config.toml',
      new TextEncoder().encode('[image]\nread_byte_budget = 131072\n'),
    );
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    await config.set(IMAGE_SECTION, { maxEdgePx: 1500, readByteBudget: 262144 });

    expect(config.get<ImageConfig>(IMAGE_SECTION)).toEqual({
      maxEdgePx: 1500,
      readByteBudget: 262144,
    });
    expect(config.inspect<ImageConfig>(IMAGE_SECTION).userValue).toEqual({
      readByteBudget: 262144,
    });

    await disposables.dispose();
  });
});

describe('tokenCounting config section', () => {
  it('registers the tokenCounting section with the mixed strategy as default', () => {
    const registry = new ConfigRegistry();

    const section = registry.getSection(TOKEN_COUNTING_SECTION);
    expect(section).toBeDefined();
    expect(section?.defaultValue).toEqual({ strategy: 'measured+estimated' });

    expect(registry.validate(TOKEN_COUNTING_SECTION, { strategy: 'measured' })).toEqual({
      strategy: 'measured',
    });
    expect(registry.validate(TOKEN_COUNTING_SECTION, { strategy: 'estimated' })).toEqual({
      strategy: 'estimated',
    });
    expect(() => registry.validate(TOKEN_COUNTING_SECTION, { strategy: 'bogus' })).toThrow();
    expect(() => registry.validate(TOKEN_COUNTING_SECTION, {})).toThrow();
  });

  it('re-applies the env override on every get() and ignores invalid values', async () => {
    const env: Record<string, string> = {};
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    expect(config.get<TokenCountingConfig>(TOKEN_COUNTING_SECTION)).toEqual({
      strategy: 'measured+estimated',
    });

    env[TOKEN_COUNTING_STRATEGY_ENV] = 'bogus';
    expect(config.get<TokenCountingConfig>(TOKEN_COUNTING_SECTION)).toEqual({
      strategy: 'measured+estimated',
    });

    env[TOKEN_COUNTING_STRATEGY_ENV] = 'measured';
    expect(config.get<TokenCountingConfig>(TOKEN_COUNTING_SECTION)).toEqual({
      strategy: 'measured',
    });

    env[TOKEN_COUNTING_STRATEGY_ENV] = 'estimated';
    expect(config.get<TokenCountingConfig>(TOKEN_COUNTING_SECTION)).toEqual({
      strategy: 'estimated',
    });

    await disposables.dispose();
  });
});

describe('loopControl config section', () => {
  it('registers the loopControl section with a non-negative-int schema and soft-cap default', () => {
    const registry = new ConfigRegistry();

    const section = registry.getSection(LOOP_CONTROL_SECTION);
    expect(section).toBeDefined();
    expect(registry.defaultValue(LOOP_CONTROL_SECTION)).toEqual({
      compactionSoftContextSize: DEFAULT_COMPACTION_SOFT_CONTEXT_SIZE,
      thinkingOnlyContinuation: true,
      zeroOutputContinuation: false,
      skipUnstartedToolsOnInput: false,
    });

    expect(registry.validate(LOOP_CONTROL_SECTION, {})).toEqual({});
    expect(
      registry.validate(LOOP_CONTROL_SECTION, {
        maxStepsPerTurn: 100,
        maxAttemptsPerStep: 3,
        compactionSoftContextSize: 512_000,
      }),
    ).toEqual({
      maxStepsPerTurn: 100,
      maxAttemptsPerStep: 3,
      compactionSoftContextSize: 512_000,
    });
    expect(() => registry.validate(LOOP_CONTROL_SECTION, { maxStepsPerTurn: -1 })).toThrow();
    expect(() => registry.validate(LOOP_CONTROL_SECTION, { maxAttemptsPerStep: 1.5 })).toThrow();
    expect(registry.validate(LOOP_CONTROL_SECTION, { compactionMaxAttempts: 8 })).toEqual({
      compactionMaxAttempts: 8,
    });
    expect(() => registry.validate(LOOP_CONTROL_SECTION, { compactionMaxAttempts: 0 })).toThrow();
    expect(() =>
      registry.validate(LOOP_CONTROL_SECTION, { compactionSoftContextSize: -1 }),
    ).toThrow();
  });

  it('re-applies loopControl env bindings on every get() and ignores invalid env', async () => {
    const env: Record<string, string> = {};
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION)).toEqual({
      compactionSoftContextSize: DEFAULT_COMPACTION_SOFT_CONTEXT_SIZE,
      thinkingOnlyContinuation: true,
      zeroOutputContinuation: false,
      skipUnstartedToolsOnInput: false,
    });

    env[LOOP_MAX_STEPS_PER_TURN_ENV] = 'abc';
    env[LOOP_MAX_ATTEMPTS_PER_STEP_ENV] = '-1';
    env[LOOP_COMPACTION_SOFT_CONTEXT_SIZE_ENV] = '-1';
    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION)).toEqual({
      compactionSoftContextSize: DEFAULT_COMPACTION_SOFT_CONTEXT_SIZE,
      thinkingOnlyContinuation: true,
      zeroOutputContinuation: false,
      skipUnstartedToolsOnInput: false,
    });

    env[LOOP_MAX_STEPS_PER_TURN_ENV] = '100';
    env[LOOP_MAX_ATTEMPTS_PER_STEP_ENV] = '3';
    env[LOOP_COMPACTION_SOFT_CONTEXT_SIZE_ENV] = '512000';
    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION)).toEqual({
      maxStepsPerTurn: 100,
      maxAttemptsPerStep: 3,
      compactionSoftContextSize: 512_000,
      thinkingOnlyContinuation: true,
      zeroOutputContinuation: false,
      skipUnstartedToolsOnInput: false,
    });

    env[LOOP_MAX_STEPS_PER_TURN_ENV] = '50';
    env[LOOP_COMPACTION_SOFT_CONTEXT_SIZE_ENV] = '0';
    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION)).toMatchObject({
      maxStepsPerTurn: 50,
      compactionSoftContextSize: 0,
    });

    await disposables.dispose();
  });

  it('restores env-owned fields to the raw value on set() while the env var is set', async () => {
    const env: Record<string, string> = {
      [LOOP_MAX_STEPS_PER_TURN_ENV]: '7',
      [LOOP_MAX_ATTEMPTS_PER_STEP_ENV]: '2',
      [LOOP_COMPACTION_SOFT_CONTEXT_SIZE_ENV]: '512000',
    };
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    await storage.write(
      '',
      'config.toml',
      new TextEncoder().encode('[loop_control]\nmax_steps_per_turn = 100\n'),
    );
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    await config.set(LOOP_CONTROL_SECTION, {
      maxStepsPerTurn: 7,
      maxAttemptsPerStep: 2,
      reservedContextSize: 5000,
      compactionSoftContextSize: 512_000,
    });

    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION)).toEqual({
      maxStepsPerTurn: 7,
      maxAttemptsPerStep: 2,
      reservedContextSize: 5000,
      compactionSoftContextSize: 512_000,
    });
    expect(config.inspect<LoopControl>(LOOP_CONTROL_SECTION).userValue).toEqual({
      maxStepsPerTurn: 100,
      reservedContextSize: 5000,
    });
    const onDisk = new TextDecoder().decode(await storage.read('', 'config.toml'));
    expect(onDisk).toContain('max_steps_per_turn = 100');
    expect(onDisk).toContain('reserved_context_size = 5000');
    expect(onDisk).not.toContain('max_attempts_per_step');
    expect(onDisk).not.toContain('compaction_soft_context_size');

    await disposables.dispose();
  });

  it('persists env-bound fields normally when no env var is set', async () => {
    const env: Record<string, string> = {};
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    await config.set(LOOP_CONTROL_SECTION, { maxStepsPerTurn: 50 });

    expect(config.inspect<LoopControl>(LOOP_CONTROL_SECTION).userValue).toEqual({
      maxStepsPerTurn: 50,
    });

    await disposables.dispose();
  });

  it('does not strip a field whose env value fails to parse', async () => {
    const env: Record<string, string> = { [LOOP_MAX_STEPS_PER_TURN_ENV]: 'abc' };
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    await config.set(LOOP_CONTROL_SECTION, { maxStepsPerTurn: 50 });

    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION).maxStepsPerTurn).toBe(50);
    expect(config.inspect<LoopControl>(LOOP_CONTROL_SECTION).userValue).toEqual({
      maxStepsPerTurn: 50,
    });

    await disposables.dispose();
  });

  it('recomputes env bindings from the env-free base when the env value degrades or is unset', async () => {
    const env: Record<string, string> = {};
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    await storage.write(
      '',
      'config.toml',
      new TextEncoder().encode('[loop_control]\nmax_steps_per_turn = 100\n'),
    );
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    env[LOOP_MAX_STEPS_PER_TURN_ENV] = '7';
    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION).maxStepsPerTurn).toBe(7);

    env[LOOP_MAX_STEPS_PER_TURN_ENV] = 'abc';
    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION).maxStepsPerTurn).toBe(100);

    env[LOOP_MAX_STEPS_PER_TURN_ENV] = '9';
    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION).maxStepsPerTurn).toBe(9);

    delete env[LOOP_MAX_STEPS_PER_TURN_ENV];
    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION).maxStepsPerTurn).toBe(100);

    env[LOOP_MAX_STEPS_PER_TURN_ENV] = '7';
    expect(config.getAll()[LOOP_CONTROL_SECTION]).toEqual({ maxStepsPerTurn: 7 });
    delete env[LOOP_MAX_STEPS_PER_TURN_ENV];
    expect(config.getAll()[LOOP_CONTROL_SECTION]).toEqual({ maxStepsPerTurn: 100 });

    await disposables.dispose();
  });

  it('ignores the removed max_steps_per_run key without warning or rewriting the file', async () => {
    const env: Record<string, string> = { [LOOP_MAX_STEPS_PER_TURN_ENV]: '7' };
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    await storage.write(
      '',
      'config.toml',
      new TextEncoder().encode('[loop_control]\nmax_steps_per_run = 100\n'),
    );
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION)).toEqual({ maxStepsPerTurn: 7 });
    expect(config.inspect<LoopControl>(LOOP_CONTROL_SECTION).userValue).toEqual({
      maxStepsPerRun: 100,
    });
    expect(config.diagnostics()).toEqual([]);
    await config.set(LOOP_CONTROL_SECTION, { maxStepsPerTurn: 7 });
    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION).maxStepsPerTurn).toBe(7);
    const onDisk = new TextDecoder().decode(await storage.read('', 'config.toml'));
    expect(onDisk).toContain('max_steps_per_run = 100');

    await disposables.dispose();
  });

  it('preserves unknown on-disk fields across repeated stripped writes', async () => {
    const env: Record<string, string> = { [LOOP_MAX_STEPS_PER_TURN_ENV]: '7' };
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    await storage.write(
      '',
      'config.toml',
      new TextEncoder().encode('[loop_control]\nfuture_field = 1\n'),
    );
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    await config.set(LOOP_CONTROL_SECTION, { maxStepsPerTurn: 7 });
    await config.set(LOOP_CONTROL_SECTION, { maxStepsPerTurn: 7 });

    const onDisk = new TextDecoder().decode(await storage.read('', 'config.toml'));
    expect(onDisk).toContain('future_field = 1');
    expect(onDisk).not.toContain('max_steps_per_turn');
    expect(config.inspect<LoopControl>(LOOP_CONTROL_SECTION).userValue).toEqual({
      futureField: 1,
    });

    await disposables.dispose();
  });

  it('rejects the write when the env-masked on-disk value is invalid', async () => {
    const env: Record<string, string> = { [LOOP_MAX_STEPS_PER_TURN_ENV]: '7' };
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    await storage.write(
      '',
      'config.toml',
      new TextEncoder().encode('[loop_control]\nmax_steps_per_turn = -1\n'),
    );
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    await expect(
      config.set(LOOP_CONTROL_SECTION, { maxStepsPerTurn: 7, reservedContextSize: 5000 }),
    ).rejects.toThrow();

    const onDisk = new TextDecoder().decode(await storage.read('', 'config.toml'));
    expect(onDisk).toContain('max_steps_per_turn = -1');
    expect(onDisk).not.toContain('reserved_context_size');

    await disposables.dispose();
  });
});

describe('config behavior', () => {
  async function createConfig(env: Record<string, string>, toml?: string) {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    if (toml !== undefined) {
      await storage.write('', 'config.toml', new TextEncoder().encode(toml));
    }
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    return { config, disposables, storage };
  }

  it('round-trips generation defaults and tagged model overrides without touching sibling fields', async () => {
    const source = '[providers."managed:kimi-code"]\ntype = "kimi"\n[providers."managed:kimi-code".defaults]\ntemperature = 0\nmax_completion_tokens = 8192\n[models."short.alias"]\nprovider = "managed:kimi-code"\nmodel = "vendor/model:v1"\nmax_context_size = 200000\n[models."short.alias".parameters]\nmax_completion_tokens = 16384\n[models."short.alias".parameters.top_p]\nkind = "api_default"\n';
    const { config, disposables, storage } = await createConfig({}, source);
    try {
      expect(config.get(PROVIDERS_SECTION)).toMatchObject({ 'managed:kimi-code': { defaults: { temperature: 0, maxCompletionTokens: 8192 } } });
      expect(config.get(MODELS_SECTION)).toMatchObject({ 'short.alias': { parameters: { maxCompletionTokens: 16384, topP: { kind: 'api_default' } } } });
      await config.replace(MODELS_SECTION, { 'short.alias': { provider: 'managed:kimi-code', model: 'vendor/model:v1', maxContextSize: 200000,
        parameters: { maxCompletionTokens: 16384, topP: { kind: 'api_default' }, temperature: 0 } } });
      const persisted = new TextDecoder().decode(await storage.read('', 'config.toml'));
      expect(persisted).toContain('max_completion_tokens = 16384');
      expect(persisted).toContain('kind = "api_default"');
      expect(persisted).toContain('temperature = 0');
      expect(persisted).toContain('model = "vendor/model:v1"');
      expect(persisted).toContain('max_completion_tokens = 8192');
    } finally { await disposables.dispose(); }
  });

  it('parses and writes model service_tier while rejecting unknown tier values', async () => {
    const { config, disposables, storage } = await createConfig({}, '[models."example/fast"]\nmodel = "fast"\nservice_tier = "priority"\n');
    try {
      expect(config.get(MODELS_SECTION)).toMatchObject({ 'example/fast': { serviceTier: 'priority' } });
      await config.set(MODELS_SECTION, { 'example/fast': { model: 'fast', serviceTier: 'default' } });
      expect(new TextDecoder().decode(await storage.read('', 'config.toml'))).toContain('service_tier = "default"');
      await expect(config.set(MODELS_SECTION, { 'example/fast': { serviceTier: 'invalid' } })).rejects.toThrow();
    } finally {
      await disposables.dispose();
    }
  });


});

describe('malformed models config entries', () => {
  async function createConfig(toml: string) {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    await storage.write('', 'config.toml', new TextEncoder().encode(toml));
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', {}));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    return { config, disposables, storage };
  }

  it('warns at load time when a dotted alias parses as a nested table', async () => {
    const { config, disposables } = await createConfig(
      '[models.kimi-k2.7-code]\nmodel = "kimi-k2.7-code"\nmax_context_size = 262144\n',
    );

    expect(config.diagnostics()).toContainEqual({
      domain: 'models',
      severity: 'warning',
      message:
        "[models] entry 'kimi-k2' is missing the 'model' field and cannot be used as a model; " +
        'if the alias contains dots, quote the table name (e.g. [models."kimi-k2.7-code"]).',
    });

    await disposables.dispose();
  });

  it('stays silent for quoted dotted aliases and entries with a wire-facing name', async () => {
    const { config, disposables } = await createConfig(
      '[models."kimi-k2.7-code"]\nmodel = "kimi-k2.7-code"\n\n[models.renamed]\nname = "wire-name"\n',
    );

    expect(config.diagnostics()).toEqual([]);

    await disposables.dispose();
  });

  it('warns without the dotted-alias hint when the entry has no nested table', async () => {
    const { config, disposables } = await createConfig(
      '[models.partial]\nmax_context_size = 262144\n',
    );

    expect(config.diagnostics()).toContainEqual({
      domain: 'models',
      severity: 'warning',
      message:
        "[models] entry 'partial' is missing the 'model' field and cannot be used as a model.",
    });

    await disposables.dispose();
  });

  it('does not mistake schema object fields for a dotted alias', async () => {
    const { config, disposables } = await createConfig(
      '[models.partial]\nrequest_identity = { policy = "default" }\n',
    );

    expect(config.diagnostics()).toContainEqual({
      domain: 'models',
      severity: 'warning',
      message:
        "[models] entry 'partial' is missing the 'model' field and cannot be used as a model.",
    });

    await disposables.dispose();
  });

  it('clears the warning on reload once the entry is fixed', async () => {
    const { config, disposables, storage } = await createConfig(
      '[models.kimi-k2.7-code]\nmodel = "kimi-k2.7-code"\n',
    );
    expect(config.diagnostics()).toHaveLength(1);

    await storage.write(
      '',
      'config.toml',
      new TextEncoder().encode('[models."kimi-k2.7-code"]\nmodel = "kimi-k2.7-code"\n'),
    );
    await config.reload();

    expect(config.diagnostics()).toEqual([]);

    await disposables.dispose();
  });
});

describe('entry-keyed section salvage', () => {
  async function createConfig(toml: string) {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    await storage.write('', 'config.toml', new TextEncoder().encode(toml));
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg-entry-salvage', {}));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    const readText = async (): Promise<string> => {
      const bytes = await storage.read('', 'config.toml');
      if (bytes === undefined) throw new Error('config.toml missing');
      return new TextDecoder().decode(bytes);
    };
    return { config, disposables, storage, readText };
  }

  it('keeps the usable providers entries and names the invalid entry', async () => {
    const { config, disposables } = await createConfig(
      '[providers.acme]\ntype = "openai"\napi_key = "sk-acme"\n\n[providers.bad]\ntype = 123\n',
    );

    expect(config.get<Record<string, unknown>>(PROVIDERS_SECTION)).toEqual({
      acme: { type: 'openai', apiKey: 'sk-acme' },
    });
    expect(config.diagnostics()).toContainEqual({
      domain: PROVIDERS_SECTION,
      severity: 'warning',
      message: expect.stringContaining("Ignored invalid [providers] entry 'bad'"),
    });
    expect(
      config
        .diagnostics()
        .some((d) => d.message.includes("Ignored invalid config section 'providers'")),
    ).toBe(false);
    expect(config.inspect<Record<string, unknown>>(PROVIDERS_SECTION).userValue).toEqual({
      acme: { type: 'openai', apiKey: 'sk-acme' },
      bad: { type: 123 },
    });
    expect(config.inspect<Record<string, unknown>>(PROVIDERS_SECTION).value ?? {}).toEqual({
      acme: { type: 'openai', apiKey: 'sk-acme' },
    });

    await disposables.dispose();
  });

  it('keeps the usable models entries on reload and clears the warning once the entry is fixed', async () => {
    const { config, disposables, storage } = await createConfig(
      '[models."acme/m1"]\nprovider = "acme"\nmodel = "m1"\n\n' +
        '[models.bad]\nmodel = "m1"\nmax_context_size = "big"\n',
    );

    expect(config.get<Record<string, unknown>>(MODELS_SECTION)).toEqual({
      'acme/m1': { provider: 'acme', model: 'm1' },
    });
    expect(config.diagnostics()).toContainEqual({
      domain: MODELS_SECTION,
      severity: 'warning',
      message: expect.stringContaining("Ignored invalid [models] entry 'bad'"),
    });
    expect(config.inspect<Record<string, unknown>>(MODELS_SECTION).userValue).toEqual({
      'acme/m1': { provider: 'acme', model: 'm1' },
      bad: { model: 'm1', maxContextSize: 'big' },
    });

    await storage.write(
      '',
      'config.toml',
      new TextEncoder().encode(
        '[models."acme/m1"]\nprovider = "acme"\nmodel = "m1"\n\n' +
          '[models.bad]\nmodel = "m1"\nmax_context_size = 2000\n',
      ),
    );
    await config.reload();

    expect(config.diagnostics()).toEqual([]);
    expect(config.get<Record<string, unknown>>(MODELS_SECTION)).toEqual({
      'acme/m1': { provider: 'acme', model: 'm1' },
      bad: { model: 'm1', maxContextSize: 2000 },
    });

    await disposables.dispose();
  });

  it('retains each last-good provider and model entry while applying valid sibling updates', async () => {
    const { config, disposables, storage } = await createConfig(
      '[providers.acme]\ntype = "openai"\nbase_url = "https://old.example.test"\n\n' +
        '[models."acme/m1"]\nprovider = "acme"\nmodel = "m1"\nmax_context_size = 1000\n',
    );

    await storage.write(
      '',
      'config.toml',
      new TextEncoder().encode(
        '[providers.acme]\ntype = 123\n\n[providers.next]\ntype = "openai"\n\n' +
          '[models."acme/m1"]\nprovider = "acme"\nmodel = "m1"\nmax_context_size = "bad"\n\n' +
          '[models."acme/m2"]\nprovider = "acme"\nmodel = "m2"\n',
      ),
    );
    await config.reload();

    expect(config.get<Record<string, unknown>>(PROVIDERS_SECTION)).toEqual({
      acme: { type: 'openai', baseUrl: 'https://old.example.test' },
      next: { type: 'openai' },
    });
    expect(config.get<Record<string, unknown>>(MODELS_SECTION)).toEqual({
      'acme/m1': { provider: 'acme', model: 'm1', maxContextSize: 1000 },
      'acme/m2': { provider: 'acme', model: 'm2' },
    });
    expect(config.diagnostics()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          domain: PROVIDERS_SECTION,
          message: expect.stringContaining(
            "Rejected invalid [providers] entry 'acme' and retained its last valid value",
          ),
        }),
        expect.objectContaining({
          domain: MODELS_SECTION,
          message: expect.stringContaining(
            "Rejected invalid [models] entry 'acme/m1' and retained its last valid value",
          ),
        }),
      ]),
    );

    await disposables.dispose();
  });

  it('falls back to the section-level diagnostic when the section value is not a keyed record', async () => {
    const { config, disposables } = await createConfig('providers = "acme"\n');

    expect(config.get(PROVIDERS_SECTION)).toEqual({});
    expect(config.diagnostics()).toContainEqual({
      domain: PROVIDERS_SECTION,
      severity: 'warning',
      message: expect.stringContaining("Ignored invalid config section 'providers'"),
    });

    await disposables.dispose();
  });

  it('still rejects writes that carry an invalid entry', async () => {
    const { config, disposables, storage, readText } = await createConfig(
      '[providers.acme]\ntype = "openai"\napi_key = "sk-acme"\n',
    );

    await expect(config.set(PROVIDERS_SECTION, { bad: { type: 123 } })).rejects.toThrow();
    await expect(config.replace(PROVIDERS_SECTION, { bad: { type: 123 } })).rejects.toThrow();
    await expect(
      config.replaceSections({ [PROVIDERS_SECTION]: { bad: { type: 123 } } }),
    ).rejects.toThrow();

    expect(await readText()).toBe('[providers.acme]\ntype = "openai"\n');
    const bytes = await storage.read('', 'credentials/credentials.toml');
    expect(new TextDecoder().decode(bytes)).toContain('api_key = "sk-acme"');
    expect(config.get<Record<string, unknown>>(PROVIDERS_SECTION)).toEqual({
      acme: { type: 'openai', apiKey: 'sk-acme' },
    });

    await disposables.dispose();
  });

  it('keeps a salvaged-out entry on disk when another section is written', async () => {
    const { config, disposables, readText } = await createConfig(
      '[providers.bad]\ntype = 123\n\n[thinking]\nenabled = true\n',
    );

    await config.set(THINKING_SECTION, { enabled: false });

    expect(await readText()).toContain('type = 123');
    expect(config.get<ThinkingConfig>(THINKING_SECTION)).toEqual({ enabled: false });
    expect(config.get<Record<string, unknown>>(PROVIDERS_SECTION)).toEqual({});

    await disposables.dispose();
  });
});

describe('retry config section', () => {
  async function createConfig(toml: string) {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    await storage.write('', 'config.toml', new TextEncoder().encode(toml));
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', {}));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    const readText = async (): Promise<string> => {
      const bytes = await storage.read('', 'config.toml');
      if (bytes === undefined) throw new Error('config.toml missing');
      return new TextDecoder().decode(bytes);
    };
    return { config, disposables, readText };
  }

  it('loads policy entries written with snake_case keys', async () => {
    const { config, disposables } = await createConfig(
      '[retry]\nmax_attempts = 3\nretry_partial_responses = false\n\n[[retry.policies]]\nmatch = "provider.rate_limit"\n' +
        'models = ["gemini-4-argon"]\nproviders = ["google-native"]\n' +
        'max_attempts = 2\nbackoff = 1500\nretry = false\n',
    );

    expect(config.get<RetryConfig>(RETRY_SECTION)).toEqual({
      maxAttempts: 3,
      retryPartialResponses: false,
      policies: [{
        match: 'provider.rate_limit',
        models: ['gemini-4-argon'],
        providers: ['google-native'],
        maxAttempts: 2,
        backoff: 1500,
        retry: false,
      }],
    });
    expect(config.diagnostics()).toEqual([]);

    await disposables.dispose();
  });

  it.each([
    ['section', '[retry]\nmax_attempt = 3\n'],
    [
      'policy',
      '[[retry.policies]]\nmatch = "APIConnectionError"\nmax_attempt = 2\n',
    ],
  ])('rejects unknown keys in the retry %s loaded from TOML', async (_scope, toml) => {
    const { config, disposables } = await createConfig(toml);

    expect(config.get<RetryConfig>(RETRY_SECTION)).toBeUndefined();
    expect(config.diagnostics()).toContainEqual(
      expect.objectContaining({
        domain: RETRY_SECTION,
        severity: 'warning',
        message: expect.stringContaining("Ignored invalid config section 'retry'"),
      }),
    );

    await disposables.dispose();
  });

  it('defaults a policy without an explicit retry flag to retrying', async () => {
    const { config, disposables } = await createConfig(
      '[[retry.policies]]\nmatch = "APIConnectionError"\n',
    );

    expect(config.get<RetryConfig>(RETRY_SECTION)).toEqual({
      policies: [{ match: 'APIConnectionError', retry: true }],
    });

    await disposables.dispose();
  });

  it('accepts a single [retry.policies] table as one policy', async () => {
    const { config, disposables } = await createConfig(
      '[retry.policies]\nmatch = "APIConnectionError"\nmax_attempts = 2\n',
    );

    expect(config.get<RetryConfig>(RETRY_SECTION)).toEqual({
      policies: [{ match: 'APIConnectionError', maxAttempts: 2, retry: true }],
    });

    await disposables.dispose();
  });

  it('warns at load time about a policy with an invalid match and keeps the other entries', async () => {
    const { config, disposables } = await createConfig(
      '[[retry.policies]]\nmatch = "("\nretry = false\n\n' +
        '[[retry.policies]]\nmatch = "APIConnectionError"\n',
    );

    expect(config.diagnostics()).toContainEqual({
      domain: RETRY_SECTION,
      severity: 'warning',
      message:
        '[retry] policies[0].match "(" is not a valid regular expression; that policy is ignored.',
    });
    expect(config.get<RetryConfig>(RETRY_SECTION)).toEqual({
      policies: [{ match: '(', retry: false }, { match: 'APIConnectionError', retry: true }],
    });

    await disposables.dispose();
  });

  it('writes policy entries back to config.toml in snake_case', async () => {
    const { config, disposables, readText } = await createConfig('[retry]\nmax_attempts = 2\n');

    await config.set(RETRY_SECTION, {
      maxRetryAfterMs: 120_000,
      retryPartialResponses: false,
      policies: [{
        match: 'APIConnectionError',
        models: ['gemini-4-argon'],
        providers: ['google-native'],
        maxAttempts: 3,
        backoff: 200,
        maxRetryAfterMs: 90_000,
      }],
    });

    const onDisk = await readText();
    expect(onDisk).toContain('max_attempts = 2');
    expect(onDisk).toContain('max_retry_after_ms = 120000');
    expect(onDisk).toContain('[[retry.policies]]');
    expect(onDisk).toContain('models = [ "gemini-4-argon" ]');
    expect(onDisk).toContain('providers = [ "google-native" ]');
    expect(onDisk).toContain('max_attempts = 3');
    expect(onDisk).toContain('backoff = 200');
    expect(onDisk).toContain('max_retry_after_ms = 90000');
    expect(onDisk).toContain('retry_partial_responses = false');
    expect(onDisk).not.toContain('maxAttempts');
    expect(onDisk).not.toContain('maxRetryAfterMs');
    const reloaded = await createConfig(onDisk);
    expect(reloaded.config.get<RetryConfig>(RETRY_SECTION)?.retryPartialResponses).toBe(false);
    expect(reloaded.config.get<RetryConfig>(RETRY_SECTION)?.maxRetryAfterMs).toBe(120_000);
    expect(reloaded.config.get<RetryConfig>(RETRY_SECTION)?.policies?.[0]?.maxRetryAfterMs).toBe(90_000);
    await reloaded.disposables.dispose();

    await disposables.dispose();
  });
});

describe('removed config sections and keys', () => {
  async function createConfig(toml: string) {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    await storage.write('', 'config.toml', new TextEncoder().encode(toml));
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', {}));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    return { config, disposables };
  }

  const bindingReplacement =
    'Subagent models come from an explicit dispatch model_alias, the agent profile (or its route or caller lease), ' +
    'or [subagent].default_model when no model is pinned. Effort follows explicit dispatch, profile, and model defaults. Run /kiki-ops fix this configuration warning.';

  it('warns about the removed secondary_model section instead of silently ignoring it', async () => {
    const { config, disposables } = await createConfig(
      '[secondary_model]\ndefault_model = "k3-max"\n',
    );

    expect(config.diagnostics()).toContainEqual({
      domain: 'secondaryModel',
      severity: 'warning',
      message: `[secondary_model] was removed and is no longer read. ${bindingReplacement}`,
    });

    await disposables.dispose();
  });

  it('accepts the default subagent model while warning about removed default_effort', async () => {
    const { config, disposables } = await createConfig(
      '[subagent]\ndefault_model = "k3-max"\ndefault_effort = "high"\n',
    );

    expect(config.get<{ defaultModel?: string }>('subagent')?.defaultModel).toBe('k3-max');
    expect(config.diagnostics().some((diagnostic) => diagnostic.message.includes("'default_model' was removed"))).toBe(false);
    expect(config.diagnostics()).toContainEqual({
      domain: 'subagent',
      severity: 'warning',
      message: `[subagent] 'default_effort' was removed and is no longer read. ${bindingReplacement}`,
    });

    await disposables.dispose();
  });

  it('warns about removed agents keys', async () => {
    const { config, disposables } = await createConfig(
      '[agents]\ndefault_subagent_model = "k3-max"\n',
    );

    expect(config.diagnostics()).toContainEqual({
      domain: 'agents',
      severity: 'warning',
      message: `[agents] 'default_subagent_model' was removed and is no longer read. ${bindingReplacement}`,
    });

    await disposables.dispose();
  });

  it('stays silent when no removed key is present', async () => {
    const { config, disposables } = await createConfig(
      '[subagent]\ntimeout_ms = 60000\n',
    );

    expect(config.diagnostics()).toEqual([]);

    await disposables.dispose();
  });
});

describe('task config section', () => {
  it('re-applies the keepAliveOnExit env binding on every get()', async () => {
    const env: Record<string, string> = {};
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    expect(config.get<AgentTaskConfig>('task')?.keepAliveOnExit).toBeUndefined();

    env[KEEP_ALIVE_ON_EXIT_ENV] = '1';
    expect(config.get<AgentTaskConfig>('task')?.keepAliveOnExit).toBe(true);
    env[KEEP_ALIVE_ON_EXIT_ENV] = '0';
    expect(config.get<AgentTaskConfig>('task')?.keepAliveOnExit).toBe(false);

    env[KEEP_ALIVE_ON_EXIT_ENV] = 'true';
    expect(config.get<AgentTaskConfig>('background')?.keepAliveOnExit).toBe(true);

    await disposables.dispose();
  });

  it('preserves legacy task limits when the env binding creates a task overlay', async () => {
    const env: Record<string, string> = { [KEEP_ALIVE_ON_EXIT_ENV]: 'true' };
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    await storage.write(
      '',
      'config.toml',
      new TextEncoder().encode(
        '[background]\nmax_running_tasks = 3\nkill_grace_period_ms = 25\n',
      ),
    );
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    expect(resolveAgentTaskConfig(config)).toEqual({
      maxRunningTasks: 3,
      killGracePeriodMs: 25,
      keepAliveOnExit: true,
    });

    await disposables.dispose();
  });

  it('re-applies the maxRunningTasks env binding on every get() and ignores invalid env', async () => {
    const env: Record<string, string> = {};
    const { config, disposables } = await createTaskConfig(env);

    expect(config.get<AgentTaskConfig>('task')?.maxRunningTasks).toBeUndefined();

    env[MAX_RUNNING_TASKS_ENV] = 'abc';
    expect(config.get<AgentTaskConfig>('task')?.maxRunningTasks).toBeUndefined();
    env[MAX_RUNNING_TASKS_ENV] = '0';
    expect(config.get<AgentTaskConfig>('task')?.maxRunningTasks).toBeUndefined();

    env[MAX_RUNNING_TASKS_ENV] = '4';
    expect(config.get<AgentTaskConfig>('task')?.maxRunningTasks).toBe(4);
    expect(config.get<AgentTaskConfig>('background')?.maxRunningTasks).toBe(4);

    env[MAX_RUNNING_TASKS_ENV] = '2';
    expect(config.get<AgentTaskConfig>('task')?.maxRunningTasks).toBe(2);

    await disposables.dispose();
  });

  it('lets the maxRunningTasks env binding override the config value', async () => {
    const env: Record<string, string> = { [MAX_RUNNING_TASKS_ENV]: '8' };
    const { config, disposables } = await createTaskConfig(
      env,
      '[background]\nmax_running_tasks = 3\n',
    );

    expect(resolveAgentTaskConfig(config)?.maxRunningTasks).toBe(8);

    await disposables.dispose();
  });

  it('restores env-owned fields to the raw value on set() while the env var is set', async () => {
    const env: Record<string, string> = {
      [KEEP_ALIVE_ON_EXIT_ENV]: 'true',
      [MAX_RUNNING_TASKS_ENV]: '8',
    };
    const { config, disposables } = await createTaskConfig(
      env,
      '[background]\nmax_running_tasks = 3\n',
    );

    await config.set('background', {
      keepAliveOnExit: true,
      maxRunningTasks: 8,
      killGracePeriodMs: 25,
    });

    expect(config.get<AgentTaskConfig>('background')).toEqual({
      keepAliveOnExit: true,
      maxRunningTasks: 8,
      killGracePeriodMs: 25,
    });
    expect(config.inspect<AgentTaskConfig>('background').userValue).toEqual({
      maxRunningTasks: 3,
      killGracePeriodMs: 25,
    });

    await disposables.dispose();
  });

  it('does not strip a field whose env value fails to parse', async () => {
    const env: Record<string, string> = { [KEEP_ALIVE_ON_EXIT_ENV]: 'abc' };
    const { config, disposables } = await createTaskConfig(env);

    await config.set('background', { keepAliveOnExit: true });

    expect(config.get<AgentTaskConfig>('background')?.keepAliveOnExit).toBe(true);
    expect(config.inspect<AgentTaskConfig>('background').userValue).toEqual({
      keepAliveOnExit: true,
    });

    await disposables.dispose();
  });

  async function createTaskConfig(env: Record<string, string>, toml?: string) {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    if (toml !== undefined) {
      await storage.write('', 'config.toml', new TextEncoder().encode(toml));
    }
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    return { config, disposables };
  }

  it('parses print policy fields and merges legacy background with task overrides', async () => {
    const { config, disposables } = await createTaskConfig(
      {},
      '[background]\nprint_background_mode = "steer"\nprint_wait_ceiling_s = 60\n\n' +
        '[task]\nprint_max_turns = 5\n',
    );

    expect(resolveAgentTaskConfig(config)).toEqual({
      printBackgroundMode: 'steer',
      printWaitCeilingS: 60,
      printMaxTurns: 5,
    });

    await disposables.dispose();
  });

  it('drops the task section with a warning when a print policy value is invalid', async () => {
    const { config, disposables } = await createTaskConfig(
      {},
      '[task]\nprint_background_mode = "wait"\n',
    );
    expect(config.get<AgentTaskConfig>('task')?.printBackgroundMode).toBeUndefined();
    expect(
      config
        .diagnostics()
        .some((d) => d.message.includes("Ignored invalid config section 'task'")),
    ).toBe(true);
    await disposables.dispose();
  });

  it('resolvePrintBackgroundMode prefers the explicit mode over keepAliveOnExit', async () => {
    const { config, disposables } = await createTaskConfig(
      {},
      '[task]\nprint_background_mode = "exit"\nkeep_alive_on_exit = true\n',
    );
    expect(resolvePrintBackgroundMode(config)).toBe('exit');
    await disposables.dispose();
  });

  it('resolvePrintBackgroundMode falls back to keepAliveOnExit then steer', async () => {
    const env: Record<string, string> = {};
    const { config, disposables } = await createTaskConfig(env);

    expect(resolvePrintBackgroundMode(config)).toBe('steer');

    env[KEEP_ALIVE_ON_EXIT_ENV] = 'true';
    expect(resolvePrintBackgroundMode(config)).toBe('drain');

    await disposables.dispose();
  });
});

describe('applyPrintModeConfigDefaults', () => {
  async function createConfig(env: Record<string, string>, toml?: string) {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    if (toml !== undefined) {
      await storage.write('', 'config.toml', new TextEncoder().encode(toml));
    }
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    return { config, disposables };
  }

  it('fills unset keys into the memory layer with finite bounded values', async () => {
    const { config, disposables } = await createConfig({});

    await applyPrintModeConfigDefaults(config);

    expect(resolveAgentTaskConfig(config)?.bashTaskTimeoutS).toBe(
      PRINT_BASH_TASK_TIMEOUT_S_DEFAULT,
    );
    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION)?.maxStepsPerTurn).toBe(
      PRINT_MAX_STEPS_PER_TURN_DEFAULT,
    );
    expect(resolveSubagentTimeoutMs(config)).toBe(PRINT_SUBAGENT_TIMEOUT_MS_DEFAULT);
    expect(config.inspect('task').memoryValue).toMatchObject({
      bashTaskTimeoutS: PRINT_BASH_TASK_TIMEOUT_S_DEFAULT,
    });
    expect(config.inspect(LOOP_CONTROL_SECTION).memoryValue).toMatchObject({
      maxStepsPerTurn: PRINT_MAX_STEPS_PER_TURN_DEFAULT,
    });
    expect(config.inspect('subagent').memoryValue).toMatchObject({
      timeoutMs: PRINT_SUBAGENT_TIMEOUT_MS_DEFAULT,
    });
    expect(PRINT_BASH_TASK_TIMEOUT_S_DEFAULT).toBeGreaterThan(0);
    expect(PRINT_MAX_STEPS_PER_TURN_DEFAULT).toBeGreaterThan(0);
    expect(PRINT_SUBAGENT_TIMEOUT_MS_DEFAULT).toBeGreaterThan(0);

    await disposables.dispose();
  });

  it('does not override keys the user set explicitly', async () => {
    const { config, disposables } = await createConfig(
      {},
      '[task]\nbash_task_timeout_s = 30\n\n' +
        '[loop_control]\nmax_steps_per_turn = 7\n\n' +
        '[subagent]\ntimeout_ms = 5000\n',
    );

    await applyPrintModeConfigDefaults(config);

    expect(resolveAgentTaskConfig(config)?.bashTaskTimeoutS).toBe(30);
    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION)?.maxStepsPerTurn).toBe(7);
    expect(resolveSubagentTimeoutMs(config)).toBe(5000);
    expect(config.inspect('task').memoryValue).toBeUndefined();
    expect(config.inspect(LOOP_CONTROL_SECTION).memoryValue).toBeUndefined();
    expect(config.inspect('subagent').memoryValue).toBeUndefined();

    await disposables.dispose();
  });

  it('treats a legacy [background] bash_task_timeout_s as user-set', async () => {
    const { config, disposables } = await createConfig(
      {},
      '[background]\nbash_task_timeout_s = 15\n',
    );

    await applyPrintModeConfigDefaults(config);

    expect(resolveAgentTaskConfig(config)?.bashTaskTimeoutS).toBe(15);

    await disposables.dispose();
  });

  it('keeps sibling user keys of a filled section visible', async () => {
    const { config, disposables } = await createConfig(
      {},
      '[task]\nprint_background_mode = "drain"\n\n[loop_control]\nmax_attempts_per_step = 5\n',
    );

    await applyPrintModeConfigDefaults(config);

    expect(resolvePrintBackgroundMode(config)).toBe('drain');
    expect(resolveAgentTaskConfig(config)?.bashTaskTimeoutS).toBe(
      PRINT_BASH_TASK_TIMEOUT_S_DEFAULT,
    );
    expect(config.get<LoopControl>(LOOP_CONTROL_SECTION)).toMatchObject({
      maxAttemptsPerStep: 5,
      maxStepsPerTurn: PRINT_MAX_STEPS_PER_TURN_DEFAULT,
    });

    await disposables.dispose();
  });

  it('does not override the subagent timeout env override', async () => {
    const env: Record<string, string> = { [SUBAGENT_TIMEOUT_ENV]: '3000' };
    const { config, disposables } = await createConfig(env);

    await applyPrintModeConfigDefaults(config);

    expect(resolveSubagentTimeoutMs(config)).toBe(3000);

    await disposables.dispose();
  });
});

describe('subagent config section', () => {
  async function createConfig(env: Record<string, string>, toml?: string) {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    if (toml !== undefined) {
      await storage.write('', 'config.toml', new TextEncoder().encode(toml));
    }
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    return { config, disposables };
  }

  function modelService(aliases: Record<string, string> = {}): IModelService {
    return {
      resolveId: (id: string) => aliases[id],
    } as unknown as IModelService;
  }

  function configError(run: () => unknown): Error2 {
    return codedError(run, ErrorCodes.CONFIG_INVALID);
  }

  function codedError(run: () => unknown, code: string): Error2 {
    try {
      run();
    } catch (error) {
      expect(isError2(error)).toBe(true);
      expect((error as Error2).code).toBe(code);
      return error as Error2;
    }
    throw new Error(`Expected ${code}`);
  }

  it('defaults to two hours and honours the env override', async () => {
    const env: Record<string, string> = {};
    const { config, disposables } = await createConfig(env);

    expect(resolveSubagentTimeoutMs(config)).toBe(DEFAULT_SUBAGENT_TIMEOUT_MS);

    env[SUBAGENT_TIMEOUT_ENV] = '3000';
    expect(resolveSubagentTimeoutMs(config)).toBe(3000);

    await disposables.dispose();
  });

  it('accepts zero and surrounding whitespace while rejecting empty, negative, and non-integer env values', async () => {
    const env: Record<string, string> = {};
    const { config, disposables } = await createConfig(env);

    env[SUBAGENT_TIMEOUT_ENV] = ' 0 ';
    expect(resolveSubagentTimeoutMs(config)).toBe(0);

    for (const invalid of ['', '   ', 'abc', '-1', '1.5']) {
      env[SUBAGENT_TIMEOUT_ENV] = invalid;
      expect(resolveSubagentTimeoutMs(config)).toBe(DEFAULT_SUBAGENT_TIMEOUT_MS);
    }

    await disposables.dispose();
  });

  it('formats bounded and disabled timeout values for user-facing descriptions', () => {
    expect(formatSubagentTimeoutDescription(DEFAULT_SUBAGENT_TIMEOUT_MS)).toBe('2 hours');
    expect(formatSubagentTimeoutDescription(5 * 60 * 60 * 1000)).toBe('5 hours');
    expect(formatSubagentTimeoutDescription(0)).toBe('unlimited');
  });

  it('reads timeout_ms from config.toml and lets the env var win', async () => {
    const env: Record<string, string> = {};
    const { config, disposables } = await createConfig(env, '[subagent]\ntimeout_ms = 5000\n');
    expect(resolveSubagentTimeoutMs(config)).toBe(5000);

    env[SUBAGENT_TIMEOUT_ENV] = '7000';
    expect(resolveSubagentTimeoutMs(config)).toBe(7000);

    await disposables.dispose();
  });

  it('accepts a disabled timeout_ms from config.toml', async () => {
    const { config, disposables } = await createConfig(
      {},
      '[subagent]\ntimeout_ms = 0\n',
    );

    expect(resolveSubagentTimeoutMs(config)).toBe(0);

    await disposables.dispose();
  });

  it('restores the env-owned timeout to the raw value on set() while the env var is set', async () => {
    const env: Record<string, string> = { [SUBAGENT_TIMEOUT_ENV]: '7000' };
    const { config, disposables } = await createConfig(env, '[subagent]\ntimeout_ms = 5000\n');

    await config.set(SUBAGENT_SECTION, { timeoutMs: 7000 });

    expect(resolveSubagentTimeoutMs(config)).toBe(7000);
    expect(config.inspect<SubagentConfig>(SUBAGENT_SECTION).userValue).toEqual({
      timeoutMs: 5000,
    });

    await disposables.dispose();
  });

  it('clears the raw section when stripping removes the last persisted field', async () => {
    const env: Record<string, string> = { [SUBAGENT_TIMEOUT_ENV]: '7000' };
    const { config, disposables } = await createConfig(env);

    await config.set(SUBAGENT_SECTION, { timeoutMs: 7000 });

    expect(resolveSubagentTimeoutMs(config)).toBe(7000);
    expect(config.inspect<SubagentConfig>(SUBAGENT_SECTION).userValue).toBeUndefined();

    delete env[SUBAGENT_TIMEOUT_ENV];
    expect(config.get<SubagentConfig>(SUBAGENT_SECTION)).toEqual({
      timeoutMs: DEFAULT_SUBAGENT_TIMEOUT_MS,
      maxDirectChildren: 16,
      maxTotalSubagents: 0,
      agentListLimit: 32,
      searchLimit: 32,
      snapshotActiveLimit: 256,
      snapshotSettledLimit: 64,
      defaultProfile: DEFAULT_SUBAGENT_PROFILE,
      allowedTools: [],
    });

    await disposables.dispose();
  });

  it('reads subagent deny_models from config.toml', async () => {
    const { config, disposables } = await createConfig(
      {},
      '[subagent]\ndeny_models = ["provider/blocked"]\n',
    );

    expect(config.get<SubagentConfig>(SUBAGENT_SECTION)).toMatchObject({
      denyModels: ['provider/blocked'],
    });

    await disposables.dispose();
  });

  it('binds the dispatched model_alias ahead of the profile pin', async () => {
    const { config, disposables } = await createConfig({});

    const binding = resolveSubagentBinding(
      config,
      { modelAlias: 'provider/exact' },
      { modelAlias: 'provider/pinned' },
    );

    expect(binding).toEqual({
      model: 'provider/exact',
      thinking: undefined,
    });
    expect(subagentModelSource(binding)).toBe('tool');

    await disposables.dispose();
  });

  it('binds the profile pin when the dispatch names no model', async () => {
    const { config, disposables } = await createConfig({});

    const binding = resolveSubagentBinding(
      config,
      { thinkingEffort: 'low' },
      { modelAlias: 'provider/pinned', thinkingEffort: 'high' },
    );

    expect(binding).toEqual({
      model: 'provider/pinned',
      thinking: 'low',
    });
    expect(subagentModelSource(binding)).toBe('profile');

    await disposables.dispose();
  });

  it('fails closed with MODEL_NOT_CONFIGURED when neither source names a model', async () => {
    const { config, disposables } = await createConfig({});

    const error = codedError(
      () =>
        resolveSubagentBinding(config, {}, {}, undefined, undefined, {
          profileName: 'explore',
        }),
      ErrorCodes.MODEL_NOT_CONFIGURED,
    );

    expect(error.code).toBe(ErrorCodes.MODEL_NOT_CONFIGURED);
    expect(error.message).toContain('No model is bound for agent profile "explore"');
    expect(error.message).toContain(SUBAGENT_MODEL_UNBOUND_HINT);
    expect(error.details?.['profile']).toBe('explore');

    await disposables.dispose();
  });

  it('names the route in the unbound error when the dispatch targeted one', async () => {
    const { config, disposables } = await createConfig({});

    const error = codedError(
      () =>
        resolveSubagentBinding(config, {}, {}, undefined, undefined, {
          profileName: 'explore',
          routeId: 'fast-explore',
        }),
      ErrorCodes.MODEL_NOT_CONFIGURED,
    );

    expect(error.message).toContain('No model is bound for route "fast-explore"');
    expect(error.details?.['route']).toBe('fast-explore');

    await disposables.dispose();
  });

  it('canonicalizes the bound alias through ModelService', async () => {
    const { config, disposables } = await createConfig({});
    const models = modelService({ fast: 'provider/fast' });

    const binding = canonicalizeSubagentBinding(
      resolveSubagentBinding(config, { modelAlias: 'fast' }, {}, models),
      models,
    );

    expect(binding).toEqual({
      model: 'provider/fast',
      thinking: undefined,
    });

    await disposables.dispose();
  });

  it('rejects a dispatched model_alias denied by canonical model identity', async () => {
    const { config, disposables } = await createConfig(
      {},
      '[subagent]\ndeny_models = ["provider/blocked"]\n',
    );
    const error = configError(() =>
      resolveSubagentBinding(
        config,
        { modelAlias: 'blocked' },
        {},
        modelService({ blocked: 'provider/blocked' }),
      ),
    );

    expect(error.message).toContain('provider/blocked');
    expect(error.details?.['deniedModels']).toEqual(['provider/blocked']);
    await disposables.dispose();
  });

  it('rejects a profile model_alias listed in deny_models', async () => {
    const { config, disposables } = await createConfig(
      {},
      '[subagent]\ndeny_models = ["provider/blocked"]\n',
    );
    const error = configError(() =>
      resolveSubagentBinding(config, {}, { modelAlias: 'provider/blocked' }, modelService()),
    );

    expect(error.message).toContain('provider/blocked');
    await disposables.dispose();
  });
});

describe('mcp config section', () => {
  async function createConfig(env: Record<string, string>, toml?: string) {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    if (toml !== undefined) {
      await storage.write('', 'config.toml', new TextEncoder().encode(toml));
    }
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    return { config, disposables };
  }

  it('is unset by default and honours the env override', async () => {
    const env: Record<string, string> = {};
    const { config, disposables } = await createConfig(env);

    expect(config.get<McpSection | undefined>(MCP_SECTION)?.startupTimeoutMs).toBeUndefined();

    expect(MCP_STARTUP_TIMEOUT_ENV).toBe('KIKI_MCP_STARTUP_TIMEOUT_MS');
    expect(MCP_TOOL_TIMEOUT_ENV).toBe('KIKI_MCP_TOOL_TIMEOUT_MS');
    env[MCP_STARTUP_TIMEOUT_ENV] = '12000';
    env[MCP_TOOL_TIMEOUT_ENV] = '12000';
    expect(config.get<McpSection | undefined>(MCP_SECTION)?.startupTimeoutMs).toBe(12000);
    expect(config.get<McpSection | undefined>(MCP_SECTION)?.toolTimeoutMs).toBe(12000);
    env[MCP_STARTUP_TIMEOUT_ENV] = 'abc';
    expect(config.get<McpSection | undefined>(MCP_SECTION)?.startupTimeoutMs).toBeUndefined();

    env[MCP_STARTUP_TIMEOUT_ENV] = '60000';
    expect(config.get<McpSection | undefined>(MCP_SECTION)?.startupTimeoutMs).toBe(60000);

    await disposables.dispose();
  });

  it('accepts the Node.js timer upper boundary', () => {
    expect(
      McpSectionSchema.safeParse({
        startupTimeoutMs: 2_147_483_647,
        toolTimeoutMs: 2_147_483_647,
      }).success,
    ).toBe(true);
  });

  it('rejects config timeouts above the Node.js timer limit', () => {
    expect(
      McpSectionSchema.safeParse({
        startupTimeoutMs: 2_147_483_648,
        toolTimeoutMs: 2_147_483_648,
      }).success,
    ).toBe(false);
  });

  it('falls back to config when env timeouts exceed the Node.js timer limit', async () => {
    const env: Record<string, string> = {
      [MCP_STARTUP_TIMEOUT_ENV]: '2147483648',
      [MCP_TOOL_TIMEOUT_ENV]: '2147483648',
    };
    const { config, disposables } = await createConfig(
      env,
      '[mcp]\nstartup_timeout_ms = 5000\ntool_timeout_ms = 60000\n',
    );
    try {
      expect(config.get<McpSection | undefined>(MCP_SECTION)).toEqual({
        startupTimeoutMs: 5000,
        toolTimeoutMs: 60000,
      });
    } finally {
      await disposables.dispose();
    }
  });

  it('reads startup_timeout_ms from config.toml and lets the env var win', async () => {
    const env: Record<string, string> = {};
    const { config, disposables } = await createConfig(env, '[mcp]\nstartup_timeout_ms = 5000\n');
    expect(config.get<McpSection | undefined>(MCP_SECTION)?.startupTimeoutMs).toBe(5000);

    env[MCP_STARTUP_TIMEOUT_ENV] = '7000';
    expect(config.get<McpSection | undefined>(MCP_SECTION)?.startupTimeoutMs).toBe(7000);

    await disposables.dispose();
  });

  it('reads tool_timeout_ms from config.toml and lets the env var win', async () => {
    const env: Record<string, string> = {};
    const { config, disposables } = await createConfig(env, '[mcp]\ntool_timeout_ms = 60000\n');
    expect(config.get<McpSection | undefined>(MCP_SECTION)?.toolTimeoutMs).toBe(60000);

    env[MCP_TOOL_TIMEOUT_ENV] = 'abc';
    expect(config.get<McpSection | undefined>(MCP_SECTION)?.toolTimeoutMs).toBe(60000);

    env[MCP_TOOL_TIMEOUT_ENV] = '90000';
    expect(config.get<McpSection | undefined>(MCP_SECTION)?.toolTimeoutMs).toBe(90000);

    await disposables.dispose();
  });

  it('restores the env-owned timeout to the raw value on set() while the env var is set', async () => {
    const env: Record<string, string> = { [MCP_STARTUP_TIMEOUT_ENV]: '7000' };
    const { config, disposables } = await createConfig(env, '[mcp]\nstartup_timeout_ms = 5000\n');

    await config.set(MCP_SECTION, { startupTimeoutMs: 7000 });

    expect(config.get<McpSection | undefined>(MCP_SECTION)?.startupTimeoutMs).toBe(7000);
    expect(config.inspect<McpSection>(MCP_SECTION).userValue).toEqual({
      startupTimeoutMs: 5000,
    });

    await disposables.dispose();
  });
});

describe('get() freshness for overlay-written domains', () => {
  it('recomputes overlay values on every get()', async () => {
    const env: Record<string, string> = {};
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, new InMemoryStorageService());
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    ix.get(IConfigRegistry).registerEffectiveOverlay({
      apply(effective, getEnv) {
        if (getEnv('SMOKE_OVERLAY_FLAG') !== '1') return [];
        effective['overlayDomain'] = { flag: true };
        return ['overlayDomain'];
      },
    });

    expect(config.get('overlayDomain')).toBeUndefined();
    env['SMOKE_OVERLAY_FLAG'] = '1';
    expect(config.get('overlayDomain')).toEqual({ flag: true });
    delete env['SMOKE_OVERLAY_FLAG'];
    expect(config.get('overlayDomain')).toBeUndefined();

    await disposables.dispose();
  });
});

describe('nested env bindings', () => {
  it('does not mutate the env-free base when applying nested bindings', async () => {
    const env: Record<string, string> = {};
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    await storage.write(
      '',
      'config.toml',
      new TextEncoder().encode('[nested_demo.inner]\nvalue = "file"\n'),
    );
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;

    const nestedSchema = { parse: (value: unknown) => value as { inner?: { value?: string } } };
    ix.get(IConfigRegistry).registerSection('nestedDemo', nestedSchema, {
      env: { inner: { value: 'SMOKE_NESTED_ENV' } },
    });

    env['SMOKE_NESTED_ENV'] = 'env-value';
    expect(config.get<{ inner?: { value?: string } }>('nestedDemo')).toEqual({
      inner: { value: 'env-value' },
    });

    delete env['SMOKE_NESTED_ENV'];
    expect(config.get<{ inner?: { value?: string } }>('nestedDemo')).toEqual({
      inner: { value: 'file' },
    });

    await disposables.dispose();
  });
});

describe('config section collection fold (D12)', () => {
  const RUNTIME_SECTION = 'runtimeFoldDemo';
  const RUNTIME_NOTE_ENV = 'RUNTIME_FOLD_DEMO_NOTE';

  interface RuntimeFoldDemo {
    enabled: boolean;
    note?: string;
  }

  const RuntimeFoldDemoSchema: ConfigSchema<RuntimeFoldDemo> = {
    parse(value: unknown): RuntimeFoldDemo {
      const demo = value as RuntimeFoldDemo;
      if (typeof demo?.enabled !== 'boolean') {
        throw new TypeError('runtimeFoldDemo.enabled must be a boolean');
      }
      return demo;
    },
  };

  interface IRuntimeSectionContributor {
    readonly marker: string;
  }
  const IRuntimeSectionContributor = createDecorator<IRuntimeSectionContributor>(
    'test-runtime-section-contributor',
  );

  class RuntimeSectionContributor extends Service implements IRuntimeSectionContributor {
    readonly marker = 'runtime-section-contributor';
    constructor(contribution: ConfigSectionContribution) {
      super();
      this.provide(ConfigSectionContribution, contribution);
    }
  }

  interface IRuntimeWriteValidatorContributor {
    readonly marker: string;
  }
  const IRuntimeWriteValidatorContributor = createDecorator<IRuntimeWriteValidatorContributor>(
    'test-runtime-write-validator-contributor',
  );

  class RuntimeWriteValidatorContributor extends Service implements IRuntimeWriteValidatorContributor {
    readonly marker = 'runtime-write-validator-contributor';
    constructor(domain: string) {
      super();
      this.provide(ConfigWriteValidatorContribution, {
        domain,
        validate: (value) => {
          if ((value as RuntimeFoldDemo).note === 'rejected') throw new Error('write rejected');
        },
      });
    }
  }

  function sectionContribution<T>(
    domain: string,
    schema: ConfigSchema<T>,
    options: RegisterSectionOptions<T> = {},
  ): ConfigSectionContribution {
    return {
      domain,
      schema: schema as ConfigSchema<unknown>,
      options: options as RegisterSectionOptions<unknown>,
    };
  }

  function provideContribution(
    ix: TestInstantiationService,
    contribution: ConfigSectionContribution,
  ): ProvideHandle {
    const handle = ix.provide(
      IRuntimeSectionContributor,
      new SyncDescriptor(RuntimeSectionContributor, [contribution] as never),
    );
    ix.invokeFunction((accessor) => accessor.get(IRuntimeSectionContributor));
    return handle;
  }

  function setupFold(env: Record<string, string>) {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    return { disposables, ix, storage };
  }

  it('activates a runtime-provided section: defaults, env bindings and validation apply', async () => {
    const env: Record<string, string> = {};
    const { disposables, ix } = setupFold(env);
    const registry = ix.get(IConfigRegistry);
    const config = ix.get(IConfigService);
    await config.ready;
    expect(registry.getSection(RUNTIME_SECTION)).toBeUndefined();

    provideContribution(
      ix,
      sectionContribution(RUNTIME_SECTION, RuntimeFoldDemoSchema, {
        defaultValue: { enabled: true },
        env: { note: RUNTIME_NOTE_ENV },
      }),
    );

    expect(registry.getSection(RUNTIME_SECTION)).toBeDefined();
    expect(config.get<RuntimeFoldDemo>(RUNTIME_SECTION)).toEqual({ enabled: true });
    env[RUNTIME_NOTE_ENV] = 'from-env';
    expect(config.get<RuntimeFoldDemo>(RUNTIME_SECTION)).toEqual({
      enabled: true,
      note: 'from-env',
    });
    delete env[RUNTIME_NOTE_ENV];
    expect(config.get<RuntimeFoldDemo>(RUNTIME_SECTION)).toEqual({ enabled: true });

    await config.set(RUNTIME_SECTION, { enabled: false }, ConfigTarget.Memory);
    expect(config.get<RuntimeFoldDemo>(RUNTIME_SECTION)).toEqual({ enabled: false });
    await expect(
      config.set(RUNTIME_SECTION, { enabled: 'nope' }, ConfigTarget.Memory),
    ).rejects.toThrow('enabled');

    await disposables.dispose();
  });

  it('runs contributed semantic validators before every persisted write path', async () => {
    const { disposables, ix, storage } = setupFold({});
    const config = ix.get(IConfigService);
    await config.ready;
    provideContribution(ix, sectionContribution(RUNTIME_SECTION, RuntimeFoldDemoSchema));
    ix.provide(
      IRuntimeWriteValidatorContributor,
      new SyncDescriptor(RuntimeWriteValidatorContributor, [RUNTIME_SECTION] as never),
    );
    ix.invokeFunction((accessor) => accessor.get(IRuntimeWriteValidatorContributor));

    await config.replace(RUNTIME_SECTION, { enabled: true, note: 'accepted' });
    const before = await storage.read('', 'config.toml');
    const invalid = { enabled: true, note: 'rejected' };
    await expect(config.set(RUNTIME_SECTION, { note: 'rejected' })).rejects.toThrow('write rejected');
    await expect(config.replace(RUNTIME_SECTION, invalid)).rejects.toThrow('write rejected');
    await expect(config.replaceSections({ [RUNTIME_SECTION]: invalid })).rejects.toThrow('write rejected');
    expect(await storage.read('', 'config.toml')).toEqual(before);
    expect(config.inspect<RuntimeFoldDemo>(RUNTIME_SECTION).userValue).toEqual({
      enabled: true,
      note: 'accepted',
    });

    await disposables.dispose();
  });

  it('withdraws the section when the provider dies; TOML values survive, builtins untouched', async () => {
    const env: Record<string, string> = {};
    const { disposables, ix, storage } = setupFold(env);
    const config = ix.get(IConfigService);
    await config.ready;
    const registry = ix.get(IConfigRegistry);
    const builtinSection = registry.getSection(DEFAULT_PERMISSION_MODE_SECTION);

    const handle = provideContribution(
      ix,
      sectionContribution(RUNTIME_SECTION, RuntimeFoldDemoSchema, {
        defaultValue: { enabled: true },
      }),
    );
    await config.set(RUNTIME_SECTION, { enabled: false, note: 'kept' }, ConfigTarget.User);
    expect(config.get<RuntimeFoldDemo>(RUNTIME_SECTION)).toEqual({
      enabled: false,
      note: 'kept',
    });

    await handle.dispose();
    await ix.cascade.whenIdle();

    expect(registry.getSection(RUNTIME_SECTION)).toBeUndefined();
    const persisted = await storage.read('', 'config.toml');
    expect(new TextDecoder().decode(persisted)).toContain('runtime_fold_demo');
    expect(config.get<RuntimeFoldDemo>(RUNTIME_SECTION)).toEqual({
      enabled: false,
      note: 'kept',
    });
    expect(registry.getSection(DEFAULT_PERMISSION_MODE_SECTION)).toBe(builtinSection);
    expect(registry.validate(DEFAULT_PERMISSION_MODE_SECTION, 'auto')).toBe('auto');

    await disposables.dispose();
  });

  it('logs — never throws — a record colliding with a builtin section, and the builtin survives', async () => {
    const env: Record<string, string> = {};
    const { disposables, ix } = setupFold(env);
    const config = ix.get(IConfigService);
    await config.ready;
    const registry = ix.get(IConfigRegistry);
    const builtinSection = registry.getSection(DEFAULT_PERMISSION_MODE_SECTION);

    const logged: unknown[] = [];
    setUnexpectedErrorHandler((err) => logged.push(err));
    try {
      const handle = provideContribution(
        ix,
        sectionContribution(DEFAULT_PERMISSION_MODE_SECTION, { parse: () => 'rogue' }),
      );
      expect(logged).toHaveLength(1);
      expect(String(logged[0])).toContain('already registered');
      expect(registry.getSection(DEFAULT_PERMISSION_MODE_SECTION)).toBe(builtinSection);
      expect(registry.validate(DEFAULT_PERMISSION_MODE_SECTION, 'auto')).toBe('auto');

      await handle.dispose();
      await ix.cascade.whenIdle();

      expect(registry.getSection(DEFAULT_PERMISSION_MODE_SECTION)).toBe(builtinSection);
    } finally {
      resetUnexpectedErrorHandler();
      await disposables.dispose();
    }
  });
});

function toolNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (item === null || typeof item !== 'object') return null;
      const record = item as Record<string, unknown>;
      return typeof record['name'] === 'string' ? record['name'] : null;
    })
    .filter((name): name is string => name !== null);
}

describe('ConfigService thinking effort max migration', () => {
  let homeDir: string;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'kimi-v2-cfg-migrate-'));
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  async function createMigratingConfig(toml: string) {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    await storage.write('', 'config.toml', new TextEncoder().encode(toml));
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap(homeDir));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    return { config, disposables };
  }

  function readMarkers(): Record<string, string> {
    return JSON.parse(readFileSync(join(homeDir, 'migrations-effort.json'), 'utf-8')) as Record<
      string,
      string
    >;
  }

  it('rewrites a persisted max to high on first load and records the marker', async () => {
    const { config, disposables } = await createMigratingConfig(
      '[thinking]\nenabled = true\neffort = "max"\n',
    );

    expect(config.get<ThinkingConfig>(THINKING_SECTION)).toEqual({
      enabled: true,
      effort: 'high',
    });
    expect(readMarkers()['thinking-effort-max-to-high']).toBeDefined();

    await disposables.dispose();
  });

  it('rewrites the first thinking table when a BOM immediately precedes its header', async () => {
    const storage = new InMemoryStorageService();
    const ix = new TestInstantiationService();
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    try {
      const store = ix.get(IAtomicTomlDocumentStore);
      const original = '\uFEFF[thinking]\neffort = "max"\n';
      await storage.write('', 'fixture.toml', new TextEncoder().encode(original));
      await migrateThinkingEffortMaxToHigh(store, 'fixture.toml', homeDir);
      expect(await store.getText('', 'fixture.toml')).toBe('\uFEFF[thinking]\neffort = "high"\n');
      expect(readMarkers()['thinking-effort-max-to-high']).toBeDefined();
    } finally { await ix.dispose(); }
  });

  it('honors a hand-set max once the marker exists', async () => {
    writeFileSync(
      join(homeDir, 'migrations-effort.json'),
      JSON.stringify({ 'thinking-effort-max-to-high': new Date().toISOString() }),
    );
    const { config, disposables } = await createMigratingConfig('[thinking]\neffort = "max"\n');

    expect(config.get<ThinkingConfig>(THINKING_SECTION)).toEqual({ effort: 'max' });

    await disposables.dispose();
  });

  it('records the marker even when nothing needs migrating', async () => {
    const { config, disposables } = await createMigratingConfig('[thinking]\neffort = "low"\n');

    expect(config.get<ThinkingConfig>(THINKING_SECTION)).toEqual({ effort: 'low' });
    expect(readMarkers()['thinking-effort-max-to-high']).toBeDefined();

    await disposables.dispose();
  });

  it('does not replace another writer during the old thinking migration or mark it complete', async () => {
    const storage = new InMemoryStorageService();
    const first = new TestInstantiationService();
    const second = new TestInstantiationService();
    for (const ix of [first, second]) {
      ix.stub(IFileSystemStorageService, storage);
      ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    }
    const store = first.get(IAtomicTomlDocumentStore);
    const other = second.get(IAtomicTomlDocumentStore);
    const initial = '[thinking]\neffort = "max"\n';
    const changed = `${initial}\n[other]\nvalue = 3\n`;
    try {
      await store.setText('', 'fixture.toml', initial);
      let injected = false;
      const setText = store.setText.bind(store);
      vi.spyOn(store, 'setText').mockImplementation(async (scope, key, next) => {
        if (key === 'fixture.toml' && !injected) { injected = true; await other.setText(scope, key, changed); }
        return setText(scope, key, next);
      });
      const compare = store.compareAndSetText.bind(store);
      vi.spyOn(store, 'compareAndSetText').mockImplementation(async (scope, key, before, next) => {
        if (key === 'fixture.toml' && !injected) { injected = true; await other.setText(scope, key, changed); }
        return compare(scope, key, before, next);
      });
      await migrateThinkingEffortMaxToHigh(store, 'fixture.toml', homeDir);
      expect(injected).toBe(true);
      expect(await other.getText('', 'fixture.toml')).toBe(changed);
      expect(() => readMarkers()).toThrow();
    } finally { await first.dispose(); await second.dispose(); }
  });
});

describe('OAuth custom header migration', () => {
  let homeDir: string;
  const CONFIG = [
    'default_model = "x"',
    '',
    '[providers."managed:openai-codex"]',
    'type = "openai_responses"',
    'base_url = "https://chatgpt.com/backend-api/codex"',
    '',
    '[providers."managed:openai-codex".oauth]',
    'storage = "file"',
    'key = "oauth/openai-codex"',
    '',
    '[providers."managed:openai-codex".custom_headers]',
    'originator = "kiki"',
    'OpenAI-Beta = "responses=experimental"',
    'chatgpt-account-id = "acct-example"',
    '',
    '[providers."managed:grok-build"]',
    'type = "openai"',
    '',
    '[providers."managed:grok-build".oauth]',
    'key = "oauth/grok-build"',
    '',
    '[providers."managed:grok-build".custom_headers]',
    'x-grok-client-identifier = "kiki"',
    'x-grok-client-version = "1.0.45"',
    'X-XAI-Token-Auth = "xai-grok-cli"',
    '',
    '[providers.personal]',
    'type = "openai"',
    '',
    '[providers.personal.custom_headers]',
    'originator = "keep-me"',
    '',
  ].join('\n');

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'kimi-v2-oauth-headers-migrate-'));
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  it('removes request identity headers from device OAuth providers only', async () => {
    const storage = new InMemoryStorageService();
    await storage.write('', 'config.toml', new TextEncoder().encode(CONFIG));
    const ix = new TestInstantiationService();
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    try {
      const store = ix.get(IAtomicTomlDocumentStore);
      await migrateOAuthCustomHeaders(store, 'config.toml', homeDir);
      const text = await store.getText('', 'config.toml');
      expect(text).toContain('[providers."managed:openai-codex".custom_headers]\nOpenAI-Beta = "responses=experimental"\nchatgpt-account-id = "acct-example"');
      expect(text).not.toContain('originator = "kiki"');
      expect(text).toContain('[providers."managed:grok-build".custom_headers]\nX-XAI-Token-Auth = "xai-grok-cli"');
      expect(text).not.toContain('x-grok-client-identifier');
      expect(text).not.toContain('x-grok-client-version');
      expect(text).toContain('[providers.personal.custom_headers]\noriginator = "keep-me"');
      expect(JSON.parse(readFileSync(join(homeDir, 'migrations-effort.json'), 'utf-8'))['oauth-custom-headers-request-identity']).toBeDefined();
    } finally { await ix.dispose(); }
  });

  it('does not rewrite another writer during the OAuth header migration or mark it complete', async () => {
    const storage = new InMemoryStorageService();
    const first = new TestInstantiationService();
    const second = new TestInstantiationService();
    for (const ix of [first, second]) {
      ix.stub(IFileSystemStorageService, storage);
      ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    }
    const store = first.get(IAtomicTomlDocumentStore);
    const other = second.get(IAtomicTomlDocumentStore);
    const initial = '[providers."managed:openai-codex"]\noauth = { key = "oauth/openai-codex" }\ncustom_headers = { originator = "kiki" }\n';
    const changed = `${initial}\n[other]\nvalue = 3\n`;
    try {
      await store.setText('', 'fixture.toml', initial);
      let injected = false;
      const compare = store.compareAndSetText.bind(store);
      vi.spyOn(store, 'compareAndSetText').mockImplementation(async (scope, key, before, next) => {
        if (key === 'fixture.toml' && !injected) { injected = true; await other.setText(scope, key, changed); }
        return compare(scope, key, before, next);
      });
      await migrateOAuthCustomHeaders(store, 'fixture.toml', homeDir);
      expect(injected).toBe(true);
      expect(await other.getText('', 'fixture.toml')).toBe(changed);
      expect(() => readFileSync(join(homeDir, 'migrations-effort.json'), 'utf-8')).toThrow();
    } finally { await first.dispose(); await second.dispose(); }
  });
});

describe('ConfigService replaceSections', () => {
  const SEED_TOML = [
    'default_model = "acme/m1"',
    '',
    '[providers.acme]',
    'type = "openai"',
    'api_key = "sk-acme"',
    '',
    '[models."acme/m1"]',
    'provider = "acme"',
    'model = "m1"',
    'max_context_size = 1000',
    '',
    '[thinking]',
    'enabled = true',
    '',
  ].join('\n');

  async function createSectionsConfig(toml = SEED_TOML) {
    const disposables = new DisposableStore();
    const homeDir = mkdtempSync(join(tmpdir(), 'kiki-cfg-replace-sections-'));
    const bootstrap = stubBootstrap(homeDir);
    disposables.add({ dispose: () => rmSync(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) });
    const ix = disposables.add(new TestInstantiationService());
    const storage = new InMemoryStorageService();
    await storage.write('', 'config.toml', new TextEncoder().encode(toml));
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, bootstrap);
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    const store = ix.get(IAtomicTomlDocumentStore);
    return { config, disposables, store, storage };
  }

  it('applies every domain in one transition and writes each changed file once, clearing undefined domains', async () => {
    const { config, disposables, store } = await createSectionsConfig();
    const casSpy = vi.spyOn(store, 'compareAndSetText');

    await config.replaceSections({
      [PROVIDERS_SECTION]: { acme: { type: 'openai', apiKey: 'sk-acme-2' } },
      [MODELS_SECTION]: { 'acme/m2': { provider: 'acme', model: 'm2', maxContextSize: 2000 } },
      [DEFAULT_MODEL_SECTION]: undefined,
      [THINKING_SECTION]: undefined,
    });

    expect(casSpy.mock.calls.map((call) => call[1]).toSorted()).toEqual(['config.toml', 'credentials/credentials.toml']);
    expect(config.get<Record<string, unknown>>(PROVIDERS_SECTION)).toEqual({
      acme: { type: 'openai', apiKey: 'sk-acme-2' },
    });
    expect(config.get<Record<string, unknown>>(MODELS_SECTION)).toEqual({
      'acme/m2': { provider: 'acme', model: 'm2', maxContextSize: 2000 },
    });
    expect(config.get(DEFAULT_MODEL_SECTION)).toBeUndefined();
    expect(config.get(THINKING_SECTION)).toEqual({});
    expect(config.inspect(DEFAULT_MODEL_SECTION).userValue).toBeUndefined();
    expect(config.inspect(THINKING_SECTION).userValue).toEqual({});

    await disposables.dispose();
  });

  it('treats null as clear — the wire encoding JSON transports use for undefined', async () => {
    const { config, disposables, store } = await createSectionsConfig();
    const casSpy = vi.spyOn(store, 'compareAndSetText');

    await config.replaceSections({
      [DEFAULT_MODEL_SECTION]: null,
      [PROVIDERS_SECTION]: { acme: { type: 'openai', apiKey: 'sk-acme-2' } },
    });

    expect(casSpy.mock.calls.map((call) => call[1]).toSorted()).toEqual(['config.toml', 'credentials/credentials.toml']);
    expect(config.get(DEFAULT_MODEL_SECTION)).toBeUndefined();
    expect(config.inspect(DEFAULT_MODEL_SECTION).userValue).toBeUndefined();
    expect(config.get<Record<string, unknown>>(PROVIDERS_SECTION)).toEqual({
      acme: { type: 'openai', apiKey: 'sk-acme-2' },
    });

    await config.replace(DEFAULT_MODEL_SECTION, 'acme/m1');
    await config.replace(DEFAULT_MODEL_SECTION, null);
    expect(config.inspect(DEFAULT_MODEL_SECTION).userValue).toBeUndefined();

    await disposables.dispose();
  });

  it('rolls back the credential write when the config CAS rejects a concurrent change', async () => {
    const { config, disposables, store } = await createSectionsConfig();
    try {
      const credentialBefore = await store.getText('', 'credentials/credentials.toml');
      const configBefore = await store.getText('', 'config.toml');
      const compare = store.compareAndSetText.bind(store);
      vi.spyOn(store, 'compareAndSetText').mockImplementation(async (scope, key, expected, next) =>
        key === 'config.toml' ? false : compare(scope, key, expected, next));
      await expect(config.replaceSections({ [PROVIDERS_SECTION]: { acme: { type: 'openai', apiKey: 'sk-next', baseUrl: 'https://example.test/v1' } } }))
        .rejects.toThrow('Configuration changed while writing');
      expect(await store.getText('', 'credentials/credentials.toml')).toBe(credentialBefore);
      expect(await store.getText('', 'config.toml')).toBe(configBefore);
      expect(config.inspect(PROVIDERS_SECTION).userValue).toMatchObject({ acme: { apiKey: 'sk-acme' } });
    } finally { await disposables.dispose(); }
  });

  it('does not use a rejected new key with a concurrently changed provider endpoint after restart', async () => {
    const { config, disposables, store, storage } = await createSectionsConfig();
    const other = disposables.add(new TestInstantiationService());
    other.stub(IFileSystemStorageService, storage);
    other.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    const secondStore = other.get(IAtomicTomlDocumentStore);
    try {
      const before = await secondStore.getText('', 'config.toml');
      const credentialBefore = await secondStore.getText('', 'credentials/credentials.toml');
      const external = before!.replace('type = "openai"', 'type = "openai"\nbase_url = "https://other.example.test/v1"');
      const compare = store.compareAndSetText.bind(store);
      let interleaved = false;
      vi.spyOn(store, 'compareAndSetText').mockImplementation(async (scope, key, expected, next) => {
        if (key === 'config.toml' && !interleaved) {
          interleaved = true;
          await secondStore.setText(scope, key, external);
          return false;
        }
        return compare(scope, key, expected, next);
      });
      await expect(config.replaceSections({ [PROVIDERS_SECTION]: { acme: { type: 'openai', apiKey: 'sk-next', baseUrl: 'https://new.example.test/v1' } } }))
        .rejects.toThrow('Configuration changed while writing');
      expect(interleaved).toBe(true);
      expect(await secondStore.getText('', 'config.toml')).toBe(external);
      expect(await secondStore.getText('', 'credentials/credentials.toml')).toBe(credentialBefore);
      const restarted = disposables.add(new TestInstantiationService());
      restarted.stub(ILogService, stubLog());
      restarted.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg-replace-sections'));
      restarted.stub(IFileSystemStorageService, storage);
      restarted.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
      restarted.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
      restarted.set(IConfigService, new SyncDescriptor(ConfigService));
      const loaded = restarted.get(IConfigService);
      await loaded.ready;
      expect(loaded.get<Record<string, { apiKey?: string; baseUrl?: string }>>(PROVIDERS_SECTION)['acme']).toMatchObject({
        apiKey: 'sk-acme', baseUrl: 'https://other.example.test/v1',
      });
      expect(loaded.get<Record<string, { apiKey?: string }>>(PROVIDERS_SECTION)['acme']?.apiKey).not.toBe('sk-next');
    } finally { await disposables.dispose(); }
  });

  it('fails closed on restart when credential rollback loses a race with a third writer', async () => {
    const { config, disposables, store, storage } = await createSectionsConfig();
    const other = disposables.add(new TestInstantiationService());
    other.stub(IFileSystemStorageService, storage);
    other.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    const secondStore = other.get(IAtomicTomlDocumentStore);
    try {
      const original = await secondStore.getText('', 'config.toml');
      const external = original!.replace('type = "openai"', 'type = "openai"\nbase_url = "https://other.example.test/v1"');
      const compare = store.compareAndSetText.bind(store);
      let replacedConfig = false;
      let replacedCredentials = false;
      vi.spyOn(store, 'compareAndSetText').mockImplementation(async (scope, key, expected, next) => {
        if (key === 'config.toml' && !replacedConfig) {
          replacedConfig = true;
          await secondStore.setText(scope, key, external);
          return false;
        }
        if (key === 'credentials/credentials.toml' && next !== undefined && next.includes('sk-acme') && !replacedCredentials) {
          replacedCredentials = true;
          await secondStore.setText(scope, key, '[providers.acme]\napi_key = "sk-third"\n');
        }
        return compare(scope, key, expected, next);
      });
      await expect(config.replaceSections({ [PROVIDERS_SECTION]: { acme: { type: 'openai', apiKey: 'sk-next', baseUrl: 'https://new.example.test/v1' } } }))
        .rejects.toThrow('rollback could not be completed');
      expect(replacedConfig && replacedCredentials).toBe(true);
      expect(await secondStore.getText('', 'config.toml')).toBe(external);
      expect(await secondStore.getText('', 'credentials/credentials.toml')).toContain('sk-third');
      const restarted = disposables.add(new TestInstantiationService());
      restarted.stub(ILogService, stubLog());
      restarted.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg-replace-sections'));
      restarted.stub(IFileSystemStorageService, storage);
      restarted.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
      restarted.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
      restarted.set(IConfigService, new SyncDescriptor(ConfigService));
      const loaded = restarted.get(IConfigService);
      await loaded.ready;
      const provider = loaded.get<Record<string, { apiKey?: string; baseUrl?: string; type?: string }>>(PROVIDERS_SECTION)['acme']!;
      expect(provider).toMatchObject({ apiKey: 'sk-third', baseUrl: 'https://other.example.test/v1' });
      expect(resolveModelAuthMaterial({ modelId: 'acme/m1', model: { provider: 'acme', model: 'm1' }, provider, providerName: 'acme' }))
        .toMatchObject({ apiKey: 'sk-third' });
    } finally { await disposables.dispose(); }
  });

  it('uses an existing provider key across models and endpoint edits without confirmation', async () => {
    const { config, disposables, store } = await createSectionsConfig(
      SEED_TOML.replace('api_key = "sk-acme"', 'api_key = "sk-acme"\nbase_url = "https://api.openai.com/v1"'),
    );
    try {
      await config.replace(MODELS_SECTION, {
        'acme/m1': { provider: 'acme', model: 'm1', maxContextSize: 1000 },
        'acme/m2': { provider: 'acme', model: 'm2', maxContextSize: 1000 },
      });
      for (const modelId of ['acme/m1', 'acme/m2']) {
        const provider = config.get<Record<string, ProviderConfig>>(PROVIDERS_SECTION)['acme']!;
        expect(resolveModelAuthMaterial({ modelId, model: { provider: 'acme', model: modelId }, provider, providerName: 'acme' }))
          .toMatchObject({ apiKey: 'sk-acme' });
      }
      await config.replace(PROVIDERS_SECTION, { acme: { type: 'openai', apiKey: 'sk-acme', baseUrl: 'https://other.example.test/v1' } });
      const changed = config.get<Record<string, ProviderConfig>>(PROVIDERS_SECTION)['acme']!;
      expect(changed).toMatchObject({ apiKey: 'sk-acme', baseUrl: 'https://other.example.test/v1' });
      expect(resolveModelAuthMaterial({ modelId: 'acme/m2', model: { provider: 'acme', model: 'm2' }, provider: changed, providerName: 'acme' }))
        .toMatchObject({ apiKey: 'sk-acme' });
      expect(await store.getText('', 'credentials/credentials.toml')).toContain('sk-acme');
    } finally { await disposables.dispose(); }
  });

  it('publishes a rotated provider key on hot reload without disabling model requests', async () => {
    const { config, disposables, store } = await createSectionsConfig();
    try {
      const published: ProviderConfig[] = [];
      const listener = config.onDidSectionChange((event) => {
        if (event.domain === PROVIDERS_SECTION) published.push((event.value as Record<string, ProviderConfig>)['acme']!);
      });
      try {
        const before = await store.getText('', 'credentials/credentials.toml');
        await store.setText('', 'credentials/credentials.toml', before!.replace('sk-acme', 'sk-rotated'));
        await config.reload();
        const provider = published.at(-1)!;
        expect(provider.apiKey).toBe('sk-rotated');
        expect(config.get<Record<string, ProviderConfig>>(PROVIDERS_SECTION)['acme']).toEqual(provider);
        expect(config.getAll()[PROVIDERS_SECTION]).toMatchObject({ acme: provider });
        const auth = resolveModelAuthMaterial({ modelId: 'acme/m1', model: { provider: 'acme', model: 'm1' }, provider, providerName: 'acme' });
        expect(auth).toMatchObject({ apiKey: 'sk-rotated' });
      } finally { listener.dispose(); }
    } finally { await disposables.dispose(); }
  });

  it('keeps a stored provider env-bag API key available without endpoint confirmation', async () => {
    const { config, disposables, store } = await createSectionsConfig();
    try {
      await config.replaceSections({ [PROVIDERS_SECTION]: { acme: {
        type: 'openai', env: { OPENAI_API_KEY: 'sk-in-env' }, baseUrl: 'https://api.openai.com/v1',
      } } });
      const provider = config.get<Record<string, ProviderConfig>>(PROVIDERS_SECTION)['acme']!;
      expect(resolveModelAuthMaterial({ modelId: 'acme/m1', model: { provider: 'acme', model: 'm1' }, provider, providerName: 'acme' }))
        .toMatchObject({ apiKey: 'sk-in-env' });
      expect(await store.getText('', 'config.toml')).not.toContain('sk-in-env');
      expect(await store.getText('', 'credentials/credentials.toml')).toContain('sk-in-env');
    } finally { await disposables.dispose(); }
  });

  it('restores both files when the config write reports failure after publishing bytes', async () => {
    const { config, disposables, store, storage } = await createSectionsConfig();
    try {
      const credentialBefore = await store.getText('', 'credentials/credentials.toml');
      const configBefore = await store.getText('', 'config.toml');
      const originalWrite = storage.write.bind(storage);
      let fail = true;
      storage.write = async (scope, key, bytes, options) => {
        await originalWrite(scope, key, bytes, options);
        if (key === 'config.toml' && fail) {
          fail = false;
          throw new Error('injected after publish');
        }
      };
      await expect(config.replaceSections({ [PROVIDERS_SECTION]: { acme: {
        type: 'openai', apiKey: 'sk-next', baseUrl: 'https://example.test/v1',
      } } })).rejects.toThrow('injected after publish');
      expect(await store.getText('', 'credentials/credentials.toml')).toBe(credentialBefore);
      expect(await store.getText('', 'config.toml')).toBe(configBefore);
      expect(config.inspect(PROVIDERS_SECTION).userValue).toMatchObject({ acme: { apiKey: 'sk-acme' } });
    } finally { await disposables.dispose(); }
  });

  it('rebases credential edits from the exact CAS bytes when a second store updates a secret between reads', async () => {
    const { config, disposables, store, storage } = await createSectionsConfig();
    const other = disposables.add(new TestInstantiationService());
    other.stub(IFileSystemStorageService, storage);
    other.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    const secondStore = other.get(IAtomicTomlDocumentStore);
    try {
      await config.reload();
      const original = await store.getText('', 'credentials/credentials.toml');
      expect(original).toContain('sk-acme');
      const external = original!.replace('sk-acme', 'sk-external');
      const readText = store.getText.bind(store);
      let interleaved = false;
      vi.spyOn(store, 'getText').mockImplementation(async (scope, key) => {
        if (key === 'credentials/credentials.toml' && !interleaved) {
          interleaved = true;
          await secondStore.setText(scope, key, external);
        }
        return readText(scope, key);
      });
      await config.set(PROVIDERS_SECTION, { other: { type: 'openai', apiKey: 'sk-other' } });
      expect(interleaved).toBe(true);
      const current = await secondStore.getText('', 'credentials/credentials.toml');
      expect(current).toContain('sk-external');
      expect(current).toContain('sk-other');
      expect(current).not.toContain('sk-acme');
      expect(config.get<Record<string, { apiKey: string }>>(PROVIDERS_SECTION)['acme']?.apiKey).toBe('sk-external');
    } finally { await disposables.dispose(); }
  });

  it('fires change events only after all domains have taken effect', async () => {
    const { config, disposables } = await createSectionsConfig();
    const domains: string[] = [];
    let snapshotDuringFirstEvent:
      | { providers: unknown; models: unknown; defaultModel: unknown; thinking: unknown }
      | undefined;
    config.onDidSectionChange((e) => {
      domains.push(e.domain);
      snapshotDuringFirstEvent ??= {
        providers: config.get<Record<string, unknown>>(PROVIDERS_SECTION),
        models: config.get(MODELS_SECTION),
        defaultModel: config.get(DEFAULT_MODEL_SECTION),
        thinking: config.get(THINKING_SECTION),
      };
    });

    await config.replaceSections({
      [PROVIDERS_SECTION]: { acme: { type: 'openai', apiKey: 'sk-acme-2' } },
      [MODELS_SECTION]: { 'acme/m2': { provider: 'acme', model: 'm2', maxContextSize: 2000 } },
      [DEFAULT_MODEL_SECTION]: undefined,
      [THINKING_SECTION]: undefined,
    });

    expect(snapshotDuringFirstEvent).toEqual({
      providers: { acme: { type: 'openai', apiKey: 'sk-acme-2' } },
      models: { 'acme/m2': { provider: 'acme', model: 'm2', maxContextSize: 2000 } },
      defaultModel: undefined,
      thinking: {},
    });
    expect([...domains].toSorted()).toEqual(
      [PROVIDERS_SECTION, MODELS_SECTION, DEFAULT_MODEL_SECTION, THINKING_SECTION].toSorted(),
    );

    await disposables.dispose();
  });

  it('supports the memory target without touching the persisted user layer', async () => {
    const { config, disposables, store } = await createSectionsConfig();
    const setSpy = vi.spyOn(store, 'set');

    await config.replaceSections(
      { [THINKING_SECTION]: { enabled: false, effort: 'low' } },
      ConfigTarget.Memory,
    );

    expect(setSpy).not.toHaveBeenCalled();
    expect(config.get<ThinkingConfig>(THINKING_SECTION)).toEqual({
      enabled: false,
      effort: 'low',
    });
    expect(config.inspect<ThinkingConfig>(THINKING_SECTION).userValue).toEqual({ enabled: true });

    await disposables.dispose();
  });

  it('leaves the user layer untouched when a later domain fails validation', async () => {
    const { config, disposables, store } = await createSectionsConfig();
    const setSpy = vi.spyOn(store, 'set');

    await expect(
      config.replaceSections({
        [PROVIDERS_SECTION]: { acme: { type: 'openai', apiKey: 'sk-acme-2' } },
        [THINKING_SECTION]: { enabled: 'yes' },
      }),
    ).rejects.toThrow();

    expect(setSpy).not.toHaveBeenCalled();
    expect(config.inspect<Record<string, unknown>>(PROVIDERS_SECTION).userValue).toEqual({
      acme: { type: 'openai', apiKey: 'sk-acme' },
    });
    expect(config.get<Record<string, unknown>>(PROVIDERS_SECTION)).toEqual({
      acme: { type: 'openai', apiKey: 'sk-acme' },
    });
    expect(config.inspect<ThinkingConfig>(THINKING_SECTION).userValue).toEqual({ enabled: true });

    await disposables.dispose();
  });
});

describe('ConfigService persistence guards', () => {
  class SilentStorage extends InMemoryStorageService {
    override watch(): Event<void> {
      return Event.None as Event<void>;
    }
  }

  async function createGuardedConfig(toml: string, env: NodeJS.ProcessEnv = {}) {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const storage = new SilentStorage();
    await storage.write('', 'config.toml', new TextEncoder().encode(toml));
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, stubBootstrap('/tmp/kimi-cfg-guards', env));
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    return { config, disposables, storage, ix };
  }

  async function overwrite(storage: InMemoryStorageService, toml: string): Promise<void> {
    await storage.write('', 'config.toml', new TextEncoder().encode(toml));
  }

  async function stored(storage: InMemoryStorageService): Promise<string> {
    const bytes = await storage.read('', 'config.toml');
    return new TextDecoder().decode(bytes);
  }

  async function expectPersistBlocked(promise: Promise<unknown>): Promise<void> {
    const error = await promise.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isError2(error)).toBe(true);
    expect((error as Error2).code).toBe(ErrorCodes.CONFIG_PERSIST_BLOCKED);
  }

  it('resolves partial cron defaults beneath live env overrides without persisting either', async () => {
    const toml = '[cron]\nmanual_tick = true\ndebug = true\n';
    const env: NodeJS.ProcessEnv = {};
    const { config, disposables, storage } = await createGuardedConfig(toml, env);
    try {
      const expected = { ...DEFAULT_CRON_CONFIG, manualTick: true, debug: true };
      expect(config.get(CRON_SECTION)).toEqual(expected);
      env['KIKI_CRON_DEBUG'] = '0';
      env['KIKI_CRON_NO_JITTER'] = '1';
      env['KIKI_CRON_NO_STALE'] = '0';
      env['KIKI_DISABLE_CRON'] = '1';
      env['KIKI_CRON_MANUAL_TICK'] = '0';
      expect(config.get(CRON_SECTION)).toEqual({
        debug: false, noJitter: true, noStale: false, disabled: true, manualTick: false,
      });
      for (const key of Object.keys(env)) delete env[key];
      expect(config.get(CRON_SECTION)).toEqual(expected);
      expect(config.inspect(CRON_SECTION).userValue).toEqual({ manualTick: true, debug: true });
      await config.reload();
      expect(config.get(CRON_SECTION)).toEqual(expected);
      expect(await stored(storage)).toBe(toml);
    } finally {
      await disposables.dispose();
    }
  });

  it('rejects malformed cron values and retains the last valid config on reload', async () => {
    const { config, disposables, storage, ix } = await createGuardedConfig('[cron]\nmanual_tick = true\n');
    try {
      const registry = ix.get(IConfigRegistry);
      for (const invalid of [null, [], true, { manualTick: 'true' }, { debug: 1 }, { noJitter: null }, { noStale: 'false' }, { disabled: 0 }, { clock: 1 }, { pollIntervalMs: -1 }, { pollIntervalMs: 0.5 }]) {
        expect(() => registry.validate(CRON_SECTION, invalid)).toThrow();
      }
      expect(registry.validate(CRON_SECTION, { pollIntervalMs: null })).toEqual({ ...DEFAULT_CRON_CONFIG, pollIntervalMs: null });
      await overwrite(storage, '[cron]\nmanual_tick = "invalid"\n');
      await config.reload();
      expect(config.get(CRON_SECTION)).toEqual({ ...DEFAULT_CRON_CONFIG, manualTick: true });
      expect(config.diagnostics()).toEqual(expect.arrayContaining([expect.objectContaining({ domain: CRON_SECTION, severity: 'warning' })]));
      expect(await stored(storage)).toBe('[cron]\nmanual_tick = "invalid"\n');
    } finally {
      await disposables.dispose();
    }
  });

  it('reconciles missed watch events, retries a half-written file and stops on disposal', async () => {
    vi.useFakeTimers();
    const { config, disposables, storage, ix } = await createGuardedConfig('[thinking]\nenabled = true\n');
    const read = vi.spyOn(ix.get(IAtomicTomlDocumentStore), 'getText');
    try {
      await overwrite(storage, '[thinking]\nenabled = ');
      await vi.advanceTimersByTimeAsync(10_600);
      expect(config.get<ThinkingConfig>(THINKING_SECTION).enabled).toBe(true);
      expect(config.diagnostics().some((diagnostic) => diagnostic.severity === 'error')).toBe(false);
      await overwrite(storage, '[thinking]\nenabled = false\n');
      await vi.advanceTimersByTimeAsync(600);
      expect(config.get<ThinkingConfig>(THINKING_SECTION).enabled).toBe(false);
      await disposables.dispose();
      const reads = read.mock.calls.length;
      await overwrite(storage, '[thinking]\nenabled = true\n');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(read).toHaveBeenCalledTimes(reads);
    } finally {
      await disposables.dispose();
      vi.useRealTimers();
    }
  });

  it('keeps the last disk writer and logs when an external edit races with a settings CAS', async () => {
    const { config, disposables, storage, ix } = await createGuardedConfig('[thinking]\nenabled = true\n');
    const store = ix.get(IAtomicTomlDocumentStore);
    const compare = store.compareAndSetText.bind(store);
    const warn = vi.spyOn(ix.get(ILogService), 'warn');
    const external = '[thinking]\nenabled = false\neffort = "high"\n';
    vi.spyOn(store, 'compareAndSetText').mockImplementation(async (scope, key, expected, next) => {
      if (key === 'config.toml') await overwrite(storage, external);
      return compare(scope, key, expected, next);
    });
    try {
      await expect(config.set(THINKING_SECTION, { effort: 'low' })).rejects.toMatchObject({
        code: ErrorCodes.CONFIG_INVALID, details: { reason: 'write_conflict' },
      });
      expect(await stored(storage)).toBe(external);
      expect(config.get<ThinkingConfig>(THINKING_SECTION)).toEqual({ enabled: false, effort: 'high' });
      expect(warn).toHaveBeenCalledWith('config write conflicted with an external edit; using latest disk values', { domains: [THINKING_SECTION] });
    } finally { await disposables.dispose(); }
  });

  it('refuses to persist when the initial load fails and keeps the file untouched', async () => {
    const broken = '[providers\nbroken';
    const { config, disposables, storage } = await createGuardedConfig(broken);

    expect(config.diagnostics().some((d) => d.severity === 'error')).toBe(true);
    expect(config.get(PROVIDERS_SECTION)).toEqual({});
    expect(config.get<CronConfig>(CRON_SECTION)).toEqual(DEFAULT_CRON_CONFIG);

    await expectPersistBlocked(config.set(THINKING_SECTION, { enabled: true }));
    await expectPersistBlocked(config.replace(THINKING_SECTION, { enabled: true }));
    await expectPersistBlocked(config.replaceSections({ [THINKING_SECTION]: { enabled: true } }));

    expect(await stored(storage)).toBe(broken);

    await config.set(THINKING_SECTION, { enabled: true }, ConfigTarget.Memory);
    expect(config.get<ThinkingConfig>(THINKING_SECTION)).toEqual({ enabled: true });

    await disposables.dispose();
  });

  it('keeps last-known-good values when a reload hits a broken file, and recovers after the file is fixed', async () => {
    const { config, disposables, storage } = await createGuardedConfig(
      '[providers.acme]\ntype = "openai"\napi_key = "sk-acme"\n',
    );
    expect(config.get<Record<string, unknown>>(PROVIDERS_SECTION)).toEqual({
      acme: { type: 'openai', apiKey: 'sk-acme' },
    });

    await overwrite(storage, '= broken =');
    await config.reload();

    expect(config.get<Record<string, unknown>>(PROVIDERS_SECTION)).toEqual({
      acme: { type: 'openai', apiKey: 'sk-acme' },
    });
    await expectPersistBlocked(config.set(THINKING_SECTION, { enabled: true }));
    expect(await stored(storage)).toBe('= broken =');

    await storage.delete('', 'credentials/credentials.toml');
    await overwrite(storage, '[providers.beta]\ntype = "openai"\napi_key = "sk-beta"\n');
    await config.reload();

    expect(config.get<Record<string, unknown>>(PROVIDERS_SECTION)).toEqual({
      beta: { type: 'openai', apiKey: 'sk-beta' },
    });
    await config.set(THINKING_SECTION, { enabled: true });
    expect(config.get<ThinkingConfig>(THINKING_SECTION)).toEqual({ enabled: true });

    await disposables.dispose();
  });

  it('merges external edits observed at persist time instead of clobbering them', async () => {
    const { config, disposables, storage } = await createGuardedConfig(
      'default_model = "acme/m1"\n\n[providers.acme]\ntype = "openai"\napi_key = "sk-acme"\n',
    );

    await overwrite(
      storage,
      'default_model = "acme/m1"\n\n[providers.acme]\ntype = "openai"\n\n[providers.beta]\ntype = "openai"\n',
    );
    await storage.write('', 'credentials/credentials.toml', new TextEncoder().encode(
      '[providers.acme]\napi_key = "sk-acme-2"\n\n[providers.beta]\napi_key = "sk-beta"\n',
    ));

    const changed: string[] = [];
    config.onDidSectionChange((e) => changed.push(e.domain));
    await config.set(THINKING_SECTION, { enabled: true });

    const doc = await stored(storage);
    expect(doc).not.toContain('sk-acme-2');
    expect(doc).toContain('[providers.beta]');
    expect(doc).toContain('[thinking]');
    const secrets = new TextDecoder().decode(await storage.read('', 'credentials/credentials.toml'));
    expect(secrets).toContain('sk-acme-2');
    expect(secrets).toContain('sk-beta');
    expect(config.get<Record<string, unknown>>(PROVIDERS_SECTION)).toEqual({
      acme: { type: 'openai', apiKey: 'sk-acme-2' },
      beta: { type: 'openai', apiKey: 'sk-beta' },
    });
    expect(config.get<ThinkingConfig>(THINKING_SECTION)).toEqual({ enabled: true });
    expect(changed).toContain(PROVIDERS_SECTION);
    expect(changed).toContain(THINKING_SECTION);

    await disposables.dispose();
  });

  it('honors external deletion of both config and credentials instead of resurrecting the in-memory copy', async () => {
    const { config, disposables, storage } = await createGuardedConfig(
      '[providers.acme]\ntype = "openai"\napi_key = "sk-acme"\n',
    );

    await storage.delete('', 'config.toml');
    await storage.delete('', 'credentials/credentials.toml');
    await config.set(THINKING_SECTION, { enabled: true });

    const doc = await stored(storage);
    expect(doc).toContain('[thinking]');
    expect(doc).not.toContain('[providers.acme]');
    expect(config.inspect(PROVIDERS_SECTION).userValue).toBeUndefined();

    await disposables.dispose();
  });

  it('rebases a set() merge onto external edits of the same section', async () => {
    const { config, disposables, storage } = await createGuardedConfig(
      '[providers.acme]\ntype = "openai"\napi_key = "sk-acme"\n',
    );

    await overwrite(
      storage,
      '[providers.acme]\ntype = "openai"\napi_key = "sk-acme"\n\n[providers.beta]\ntype = "openai"\napi_key = "sk-beta"\n',
    );
    await config.set(PROVIDERS_SECTION, { gamma: { type: 'openai', apiKey: 'sk-gamma' } });

    const doc = await stored(storage);
    expect(doc).toContain('[providers.beta]');
    expect(doc).toContain('[providers.gamma]');
    expect(config.get<Record<string, unknown>>(PROVIDERS_SECTION)).toEqual({
      acme: { type: 'openai', apiKey: 'sk-acme' },
      beta: { type: 'openai', apiKey: 'sk-beta' },
      gamma: { type: 'openai', apiKey: 'sk-gamma' },
    });

    await disposables.dispose();
  });

  it('restores env-masked values from the freshly re-read file instead of the stale snapshot', async () => {
    const { config, disposables, storage } = await createGuardedConfig(
      'default_model = "acme/m1"\n\n[providers.acme]\ntype = "openai"\napi_key = "sk-acme"\n\n[models."acme/m1"]\nprovider = "acme"\nmodel = "m1"\n',
      { KIKI_MODEL_NAME: 'env-model' },
    );
    expect(config.get(DEFAULT_MODEL_SECTION)).toBe('__kimi_env_model__');

    await overwrite(
      storage,
      'default_model = "acme/m2"\n\n[providers.acme]\ntype = "openai"\napi_key = "sk-acme"\n\n[models."acme/m2"]\nprovider = "acme"\nmodel = "m2"\n',
    );
    await config.replace(DEFAULT_MODEL_SECTION, config.get(DEFAULT_MODEL_SECTION));

    const doc = await stored(storage);
    expect(doc).toContain('default_model = "acme/m2"');
    expect(doc).not.toContain('default_model = "acme/m1"');

    await disposables.dispose();
  });

  it('keeps the in-memory snapshots untouched when a write fails validation', async () => {
    const { config, disposables, storage } = await createGuardedConfig(
      '[thinking]\nenabled = true\n',
    );

    await overwrite(storage, '[thinking]\nenabled = false\n');
    await expect(config.set(THINKING_SECTION, { enabled: 'yes' })).rejects.toThrow();

    expect(config.inspect(THINKING_SECTION).userValue).toEqual({ enabled: true });
    expect(await stored(storage)).toBe('[thinking]\nenabled = false\n');

    await disposables.dispose();
  });
});

describe('credential directory migration', () => {
  const oldKey = 'credentials.toml';
  const newKey = 'credentials/credentials.toml';
  const text = '# preserve formatting\r\n[providers.acme]\r\napi_key = "secret"\r\n';

  function stores() {
    const storage = new InMemoryStorageService();
    const first = new TestInstantiationService();
    const second = new TestInstantiationService();
    for (const ix of [first, second]) {
      ix.stub(IFileSystemStorageService, storage);
      ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    }
    return { first, second, store: first.get(IAtomicTomlDocumentStore), other: second.get(IAtomicTomlDocumentStore) };
  }

  it('moves bytes exactly and resumes when the destination was already published', async () => {
    const { first, second, store, other } = stores();
    try {
      await store.setText('', oldKey, text);
      await other.setText('', newKey, text);
      await migrateCredentialsDirectory(store);
      expect(await other.getText('', oldKey)).toBeUndefined();
      expect(await other.getText('', newKey)).toBe(text);
      await migrateCredentialsDirectory(store);
      expect(await other.getText('', newKey)).toBe(text);
    } finally { await first.dispose(); await second.dispose(); }
  });

  it('rejects divergent destinations without changing either file', async () => {
    const { first, second, store, other } = stores();
    try {
      await store.setText('', oldKey, text);
      await other.setText('', newKey, '[providers.acme]\napi_key = "other"\n');
      await expect(migrateCredentialsDirectory(store)).rejects.toThrow('differ');
      expect(await other.getText('', oldKey)).toBe(text);
      expect(await other.getText('', newKey)).toContain('"other"');
    } finally { await first.dispose(); await second.dispose(); }
  });

  it('preserves a concurrent edit of the old file for manual recovery', async () => {
    const { first, second, store, other } = stores();
    try {
      await store.setText('', oldKey, text);
      const compare = store.compareAndSetText.bind(store);
      vi.spyOn(store, 'compareAndSetText').mockImplementation(async (scope, key, before, next) => {
        if (key === oldKey) await other.setText('', oldKey, 'updated');
        return compare(scope, key, before, next);
      });
      await expect(migrateCredentialsDirectory(store)).rejects.toThrow('changed during migration');
      expect(await other.getText('', oldKey)).toBe('updated');
      expect(await other.getText('', newKey)).toBe(text);
    } finally { await first.dispose(); await second.dispose(); }
  });
});

describe('legacy credential migration failure recovery', () => {
  const legacy = '[providers.acme]\ntype = "openai"\napi_key = "sk-legacy"\n';

  async function fixture() {
    const storage = new InMemoryStorageService();
    const first = new TestInstantiationService();
    const second = new TestInstantiationService();
    for (const ix of [first, second]) {
      ix.stub(IFileSystemStorageService, storage);
      ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    }
    const store = first.get(IAtomicTomlDocumentStore);
    await store.setText('', 'fixture.toml', legacy);
    return { storage, first, second, store, other: second.get(IAtomicTomlDocumentStore) };
  }

  it('moves a legacy key once and keeps a byte-exact recovery backup', async () => {
    const { first, second, store, other } = await fixture();
    try {
      await migrateConfigCredentials(store, 'fixture.toml', stubLog());
      expect(await other.getText('', 'credentials/credentials.toml')).toContain('sk-legacy');
      expect(await other.getText('', 'fixture.toml')).not.toContain('sk-legacy');
      const backups = await other.list('', 'fixture.toml.bak-');
      expect(backups).toHaveLength(1);
      expect(await other.getText('', backups[0]!)).toBe(legacy);
      await migrateConfigCredentials(store, 'fixture.toml', stubLog());
      expect(await other.list('', 'fixture.toml.bak-')).toEqual(backups);
    } finally { await first.dispose(); await second.dispose(); }
  });

  it('resumes a crash between the two file writes without replacing the already moved secret', async () => {
    const { first, second, store, other } = await fixture();
    try {
      const moved = '[providers.acme]\napi_key = "sk-legacy"\n';
      await other.setText('', 'credentials/credentials.toml', moved);
      await migrateConfigCredentials(store, 'fixture.toml', stubLog());
      expect(await other.getText('', 'credentials/credentials.toml')).toBe(moved);
      expect(await other.getText('', 'fixture.toml')).not.toContain('sk-legacy');
    } finally { await first.dispose(); await second.dispose(); }
  });

  it('does not leave moved secrets after a concurrent config change rejects the second CAS', async () => {
    const { first, second, store, other } = await fixture();
    try {
      const external = `${legacy}\n[thinking]\neffort = "high"\n`;
      const compare = store.compareAndSetText.bind(store);
      vi.spyOn(store, 'compareAndSetText').mockImplementation(async (scope, key, expected, next) => {
        if (key === 'fixture.toml') {
          await other.setText(scope, key, external);
          return false;
        }
        return compare(scope, key, expected, next);
      });
      await expect(migrateConfigCredentials(store, 'fixture.toml', stubLog())).rejects.toThrow('Configuration changed');
      expect(await other.getText('', 'fixture.toml')).toBe(external);
      expect(await other.getText('', 'credentials/credentials.toml')).toBeUndefined();
      const backups = await other.list('', 'fixture.toml.bak-');
      expect(backups).toHaveLength(1);
      expect(await other.getText('', backups[0]!)).toBe(legacy);
    } finally { await first.dispose(); await second.dispose(); }
  });

  it('preserves a concurrently rotated inline key and migrates it on the next attempt', async () => {
    const { first, second, store, other } = await fixture();
    try {
      const rotated = legacy.replace('sk-legacy', 'sk-rotated');
      const compare = store.compareAndSetText.bind(store);
      let interleaved = false;
      vi.spyOn(store, 'compareAndSetText').mockImplementation(async (scope, key, expected, next) => {
        if (key === 'fixture.toml' && !interleaved) {
          interleaved = true;
          await other.setText(scope, key, rotated);
          return false;
        }
        return compare(scope, key, expected, next);
      });
      await expect(migrateConfigCredentials(store, 'fixture.toml', stubLog())).rejects.toThrow('Configuration changed');
      expect(interleaved).toBe(true);
      expect(await other.getText('', 'fixture.toml')).toBe(rotated);
      expect(await other.getText('', 'credentials/credentials.toml')).toBeUndefined();
      await migrateConfigCredentials(store, 'fixture.toml', stubLog());
      expect(await other.getText('', 'credentials/credentials.toml')).toContain('sk-rotated');
      expect(await other.getText('', 'credentials/credentials.toml')).not.toContain('sk-legacy');
      expect(await other.getText('', 'fixture.toml')).not.toContain('sk-rotated');
    } finally { await first.dispose(); await second.dispose(); }
  });

  it('refuses to overwrite a concurrent credentials update during rollback or on the next migration', async () => {
    const { first, second, store, other } = await fixture();
    try {
      const rotated = legacy.replace('sk-legacy', 'sk-rotated');
      const externalCredentials = '[providers.acme]\napi_key = "sk-external"\n';
      const compare = store.compareAndSetText.bind(store);
      let interleavedConfig = false;
      let interleavedRollback = false;
      vi.spyOn(store, 'compareAndSetText').mockImplementation(async (scope, key, expected, next) => {
        if (key === 'fixture.toml' && !interleavedConfig) {
          interleavedConfig = true;
          await other.setText(scope, key, rotated);
          return false;
        }
        if (key === 'credentials/credentials.toml' && next === undefined && !interleavedRollback) {
          interleavedRollback = true;
          await other.setText(scope, key, externalCredentials);
        }
        return compare(scope, key, expected, next);
      });
      await expect(migrateConfigCredentials(store, 'fixture.toml', stubLog())).rejects.toThrow('rollback could not complete');
      expect(interleavedRollback).toBe(true);
      expect(await other.getText('', 'fixture.toml')).toBe(rotated);
      expect(await other.getText('', 'credentials/credentials.toml')).toBe(externalCredentials);
      const backups = await other.list('', 'fixture.toml.bak-');
      await expect(migrateConfigCredentials(store, 'fixture.toml', stubLog())).rejects.toThrow('conflicting');
      expect(await other.list('', 'fixture.toml.bak-')).toEqual(backups);
      expect(await other.getText('', 'fixture.toml')).toBe(rotated);
      expect(await other.getText('', 'credentials/credentials.toml')).toBe(externalCredentials);
    } finally { await first.dispose(); await second.dispose(); }
  });

  it('merges credentials at distinct secret paths without treating them as conflicts', async () => {
    const { first, second, store, other } = await fixture();
    try {
      await other.setText('', 'credentials/credentials.toml', '[providers.other]\napi_key = "sk-other"\n');
      await migrateConfigCredentials(store, 'fixture.toml', stubLog());
      const migrated = await other.getText('', 'credentials/credentials.toml');
      expect(migrated).toContain('sk-other');
      expect(migrated).toContain('sk-legacy');
      expect(await other.getText('', 'fixture.toml')).not.toContain('sk-legacy');
    } finally { await first.dispose(); await second.dispose(); }
  });

  it('retains migrated credentials when another writer removes the legacy inline key before config CAS', async () => {
    const { first, second, store, other } = await fixture();
    try {
      const external = '[providers.acme]\ntype = "openai"\n[thinking]\neffort = "high"\n';
      const compare = store.compareAndSetText.bind(store);
      vi.spyOn(store, 'compareAndSetText').mockImplementation(async (scope, key, expected, next) => {
        if (key === 'fixture.toml') {
          await other.setText(scope, key, external);
          return false;
        }
        return compare(scope, key, expected, next);
      });
      await expect(migrateConfigCredentials(store, 'fixture.toml', stubLog())).rejects.toThrow('credentials retained');
      expect(await other.getText('', 'fixture.toml')).toBe(external);
      expect(await other.getText('', 'credentials/credentials.toml')).toContain('sk-legacy');
    } finally { await first.dispose(); await second.dispose(); }
  });

  it('refuses to replace credentials changed by another store after the migration snapshot', async () => {
    const { first, second, store, other } = await fixture();
    try {
      const external = '[providers.acme]\napi_key = "sk-external"\n';
      const compare = store.compareAndSetText.bind(store);
      let interleaved = false;
      vi.spyOn(store, 'compareAndSetText').mockImplementation(async (scope, key, expected, next) => {
        if (key === 'credentials/credentials.toml' && !interleaved) {
          interleaved = true;
          await other.setText(scope, key, external);
        }
        return compare(scope, key, expected, next);
      });
      await expect(migrateConfigCredentials(store, 'fixture.toml', stubLog())).rejects.toThrow('Configuration changed');
      expect(interleaved).toBe(true);
      expect(await other.getText('', 'fixture.toml')).toBe(legacy);
      expect(await other.getText('', 'credentials/credentials.toml')).toBe(external);
    } finally { await first.dispose(); await second.dispose(); }
  });

  it('rolls back both files when the config write fails after publishing the migrated bytes', async () => {
    const { first, second, store, other, storage } = await fixture();
    try {
      const write = storage.write.bind(storage);
      let fail = true;
      storage.write = async (scope, key, bytes, options) => {
        await write(scope, key, bytes, options);
        if (key === 'fixture.toml' && fail) {
          fail = false;
          throw new Error('config failed after publish');
        }
      };
      await expect(migrateConfigCredentials(store, 'fixture.toml', stubLog())).rejects.toThrow('config failed after publish');
      expect(await other.getText('', 'fixture.toml')).toBe(legacy);
      expect(await other.getText('', 'credentials/credentials.toml')).toBeUndefined();
    } finally { await first.dispose(); await second.dispose(); }
  });

  it('does not change config if writing credentials fails after publishing', async () => {
    const { first, second, store, other, storage } = await fixture();
    try {
      const write = storage.write.bind(storage);
      let fail = true;
      storage.write = async (scope, key, bytes, options) => {
        await write(scope, key, bytes, options);
        if (key === 'credentials/credentials.toml' && fail) {
          fail = false;
          throw new Error('credentials failed after publish');
        }
      };
      await expect(migrateConfigCredentials(store, 'fixture.toml', stubLog())).rejects.toThrow('credentials failed after publish');
      expect(await other.getText('', 'fixture.toml')).toBe(legacy);
      expect(await other.getText('', 'credentials/credentials.toml')).toBeUndefined();
    } finally { await first.dispose(); await second.dispose(); }
  });
});

describe('explicit model generation migration', () => {
  const text = [
    '# Preserve unrelated material exactly',
    '[providers."managed:kimi-code"]',
    'type = "kimi"',
    '',
    '[models."short.alias"]',
    'provider = "managed:kimi-code"',
    'model = "vendor/model:v1"',
    'max_context_size = 200000',
    'max_completion_tokens = 8192',
    'unknown_extension = "keep"',
    '',
    '[models."short.alias".request_params]',
    'temperature = 0',
    'top_p = 0.8',
    'enabled = false',
    '',
    '[models."short.alias".overrides]',
    'max_output_size = 32768',
    '',
  ].join('\n');

  function fixture() {
    const storage = new InMemoryStorageService();
    const ix = new TestInstantiationService();
    ix.stub(IFileSystemStorageService, storage);
    ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    return { storage, ix, store: ix.get(IAtomicTomlDocumentStore) };
  }

  it('keeps a UTF-8 BOM byte-for-byte in migration backup, config write and restore', async () => {
    const { ix, storage, store } = fixture();
    try {
      const original = `\uFEFF${text}`;
      const raw = new TextEncoder().encode(original);
      await storage.write('', 'fixture.toml', raw);
      const prepared = await previewModelGenerationMigration(store, 'fixture.toml');
      const { backupKey } = await applyModelGenerationMigration(store, 'fixture.toml', prepared);
      expect(await storage.read('', backupKey!)).toEqual(raw);
      expect((await storage.read('', 'fixture.toml'))?.slice(0, 3)).toEqual(new Uint8Array([0xEF, 0xBB, 0xBF]));
      await restoreModelGenerationMigration(store, 'fixture.toml', prepared, backupKey!);
      expect(await storage.read('', 'fixture.toml')).toEqual(raw);
    } finally { await ix.dispose(); }
  });

  it('migrates a BOM immediately followed by the first models table without moving its byte offsets', async () => {
    const { ix, storage, store } = fixture();
    try {
      const original = '\uFEFF[models."short.alias"]\nprovider = "acme"\nrequest_params = { temperature = 0.3 }\n';
      await storage.write('', 'fixture.toml', new TextEncoder().encode(original));
      const prepared = await previewModelGenerationMigration(store, 'fixture.toml');
      expect(prepared.preview.changes).toEqual([{ modelId: 'short.alias', fields: ['temperature'] }]);
      expect(prepared.nextText.startsWith('\uFEFF[models."short.alias"]\n')).toBe(true);
      expect(prepared.nextText).toContain('temperature = 0.3');
      const { backupKey } = await applyModelGenerationMigration(store, 'fixture.toml', prepared);
      expect(await store.getText('', backupKey!)).toBe(original);
      await restoreModelGenerationMigration(store, 'fixture.toml', prepared, backupKey!);
      expect(await storage.read('', 'fixture.toml')).toEqual(new TextEncoder().encode(original));
    } finally { await ix.dispose(); }
  });

  it('keeps the first BOM-prefixed scalar byte offset while migrating a later models table', async () => {
    const { ix, store } = fixture();
    try {
      const original = '\uFEFFtitle = "keep"\n[models."short.alias"]\nprovider = "acme"\nrequest_params = { temperature = 0.3 }\n';
      await store.setText('', 'fixture.toml', original);
      const prepared = await previewModelGenerationMigration(store, 'fixture.toml');
      expect(prepared.preview.changes).toEqual([{ modelId: 'short.alias', fields: ['temperature'] }]);
      expect(prepared.nextText.startsWith('\uFEFFtitle = "keep"\n')).toBe(true);
    } finally { await ix.dispose(); }
  });

  it('previews without writing, adds only unambiguous copies and restores from a byte-exact backup', async () => {
    const { ix, store } = fixture();
    try {
      await store.setText('', 'fixture.toml', text);
      const prepared = await previewModelGenerationMigration(store, 'fixture.toml');
      expect(prepared.preview.changes).toEqual([{ modelId: 'short.alias', fields: ['temperature', 'top_p', 'max_completion_tokens'] }]);
      expect(prepared.preview.needsConfirmation).toContainEqual(expect.objectContaining({ modelId: 'short.alias', reason: expect.stringContaining('max_output_size') }));
      expect(await store.getText('', 'fixture.toml')).toBe(text);
      const applied = await applyModelGenerationMigration(store, 'fixture.toml', prepared);
      expect(applied.backupKey).toBeDefined();
      expect(await store.getText('', applied.backupKey!)).toBe(text);
      expect(await store.getText('', 'fixture.toml')).toContain('unknown_extension = "keep"');
      expect(await store.getText('', 'fixture.toml')).toContain('enabled = false');
      expect(await store.getText('', 'fixture.toml')).toContain('max_completion_tokens = 8192');
      await restoreModelGenerationMigration(store, 'fixture.toml', prepared, applied.backupKey!);
      expect(await store.getText('', 'fixture.toml')).toBe(text);
    } finally { await ix.dispose(); }
  });

  it('detects stale previews and refuses recovery after another writer changes the target', async () => {
    const { ix, store } = fixture();
    try {
      await store.setText('', 'fixture.toml', text);
      const prepared = await previewModelGenerationMigration(store, 'fixture.toml');
      await store.setText('', 'fixture.toml', `${text}\n[unrelated]\nvalue = 1\n`);
      await expect(applyModelGenerationMigration(store, 'fixture.toml', prepared)).rejects.toThrow('changed after preview');
      await store.setText('', 'fixture.toml', text);
      const { backupKey } = await applyModelGenerationMigration(store, 'fixture.toml', prepared);
      await store.setText('', 'fixture.toml', `${prepared.nextText}\n[unrelated]\nvalue = 2\n`);
      await expect(restoreModelGenerationMigration(store, 'fixture.toml', prepared, backupKey!)).rejects.toThrow('refusing to overwrite');
    } finally { await ix.dispose(); }
  });

  it('removes the sensitive orphan backup when config CAS definitively refuses publication', async () => {
    const { ix, store, storage } = fixture();
    try {
      await store.setText('', 'fixture.toml', text);
      const prepared = await previewModelGenerationMigration(store, 'fixture.toml');
      const external = `${text}\n[other]\nvalue = 3\n`;
      const other = new TestInstantiationService();
      other.stub(IFileSystemStorageService, storage);
      other.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
      const secondStore = other.get(IAtomicTomlDocumentStore);
      const compare = store.compareAndSetText.bind(store);
      vi.spyOn(store, 'compareAndSetText').mockImplementation(async (scope, key, expected, next) => {
        if (key === 'fixture.toml') await secondStore.setText(scope, key, external);
        return compare(scope, key, expected, next);
      });
      try {
        await expect(applyModelGenerationMigration(store, 'fixture.toml', prepared)).rejects.toThrow('changed during migration');
        expect(await secondStore.getText('', 'fixture.toml')).toBe(external);
        expect(await secondStore.list('', 'fixture.toml.generation-backup-')).toEqual([]);
      } finally { await other.dispose(); }
    } finally { await ix.dispose(); }
  });

  it('does not roll back another writer that published identical migrated bytes before our rejected CAS', async () => {
    const { ix, store, storage } = fixture();
    const other = new TestInstantiationService();
    other.stub(IFileSystemStorageService, storage);
    other.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
    try {
      await store.setText('', 'fixture.toml', text);
      const prepared = await previewModelGenerationMigration(store, 'fixture.toml');
      const second = other.get(IAtomicTomlDocumentStore);
      const compare = store.compareAndSetText.bind(store);
      let interleaved = false;
      vi.spyOn(store, 'compareAndSetText').mockImplementation(async (scope, key, expected, next) => {
        if (key === 'fixture.toml' && !interleaved) {
          interleaved = true;
          await second.compareAndSetText(scope, key, expected, next);
        }
        return compare(scope, key, expected, next);
      });
      await expect(applyModelGenerationMigration(store, 'fixture.toml', prepared)).rejects.toThrow('changed during migration');
      expect(interleaved).toBe(true);
      expect(await second.getText('', 'fixture.toml')).toBe(prepared.nextText);
      expect(await second.list('', 'fixture.toml.generation-backup-')).toEqual([]);
    } finally { await ix.dispose(); await other.dispose(); }
  });

  it('keeps config and backup intact for inspection after an ambiguous post-publish error', async () => {
    const { ix, store, storage } = fixture();
    try {
      await store.setText('', 'fixture.toml', text);
      const prepared = await previewModelGenerationMigration(store, 'fixture.toml');
      const originalWrite = storage.write.bind(storage);
      let fail = true;
      storage.write = async (scope, key, bytes, options) => {
        await originalWrite(scope, key, bytes, options);
        if (key === 'fixture.toml' && fail) {
          fail = false;
          throw new Error('injected after publish');
        }
      };
      await expect(applyModelGenerationMigration(store, 'fixture.toml', prepared)).rejects.toThrow('outcome is uncertain');
      expect(await store.getText('', 'fixture.toml')).toBe(prepared.nextText);
      const backups = await store.list('', 'fixture.toml.generation-backup-');
      expect(backups).toHaveLength(1);
      expect(await store.getText('', backups[0]!)).toBe(text);
    } finally { await ix.dispose(); }
  });

  it('accepts a config without a models table as a read-only no-op preview', () => {
    const plain = '[thinking]\nenabled = false\n';
    const prepared = prepareModelGenerationMigration(plain);
    expect(prepared.preview.changes).toEqual([]);
    expect(prepared.nextText).toBe(plain);
  });

  it('does not silently coerce conflicts, uncertain limits or malformed model entries', () => {
    const source = `${text}\n[models."other"]\nmodel = "x"\nmax_completion_tokens = 16384\n[models."other".parameters]\nmax_completion_tokens = 4096\n`;
    const prepared = prepareModelGenerationMigration(source);
    expect(prepared.preview.needsConfirmation).toContainEqual(expect.objectContaining({ modelId: 'other', reason: expect.stringContaining('differs') }));
    expect(prepared.nextText).toContain('max_completion_tokens = 4096');
    expect(() => prepareModelGenerationMigration('[models."broken"\n')).toThrow();
  });
});


describe('space config layers', () => {
  async function fixture(baseText: string, homeText: string, env: Record<string, string> = {}, credentials: 'shared' | 'isolated' = 'shared', preset?: string, baseStorage: IFileSystemStorageService = new InMemoryStorageService()) {
    const disposables = new DisposableStore();
    const ix = disposables.add(new TestInstantiationService());
    const homeStorage = new InMemoryStorageService();
    const homeStore = new TomlAtomicDocumentStore(homeStorage);
    const baseStore = new TomlAtomicDocumentStore(baseStorage);
    await homeStore.setText('', 'config.toml', homeText);
    await baseStore.setText('', 'config.toml', baseText);
    ix.stub(ILogService, stubLog());
    ix.stub(IBootstrapService, {
      ...stubBootstrap('/tmp/kiki-space-test', env),
      baseHomeDir: '/tmp/kiki-base-test',
      credentialsHomeDir: credentials === 'shared' ? '/tmp/kiki-base-test' : '/tmp/kiki-space-test',
      spaceId: 'h-test',
      space: { id: 'h-test', name: 'Test', preset, baseHomeDir: '/tmp/kiki-base-test', inherit: { config: true, credentials, agents: true, instructions: true, skills: true, mcp: true, appearance: true, plugins: false, genericRoots: true } },
      baseConfigDocumentStore: baseStore,
    });
    ix.stub(IFileSystemStorageService, homeStorage);
    ix.stub(IAtomicTomlDocumentStore, homeStore);
    ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
    ix.set(IConfigService, new SyncDescriptor(ConfigService));
    const config = ix.get(IConfigService);
    await config.ready;
    return { config, disposables, homeStore, baseStore };
  }

  it('keeps bundled preset defaults read-only below base and home and restores them after local removal', async () => {
    const f = await fixture('[space_ui]\ndefault_skin = "linen"\n', '[space_ui]\nlanding_page = "/bots"\n', {}, 'shared', 'kiki');
    try {
      expect(f.config.get('spaceUi')).toEqual({ defaultSkin: 'linen', landingPage: '/bots', plugins: [] });
      expect(f.config.origins('spaceUi')).toMatchObject({ defaultSkin: 'base', landingPage: 'home', plugins: 'preset' });
      await f.config.removeOverride('spaceUi', ['landingPage']);
      expect(f.config.get('spaceUi')).toMatchObject({ landingPage: '/new' });
      expect(f.config.origins('spaceUi')['landingPage']).toBe('preset');
      await f.config.set('spaceUi', { landingPage: '/bots' });
      expect(f.config.get('spaceUi')).toMatchObject({ defaultSkin: 'linen', landingPage: '/bots' });
      expect(await f.homeStore.getText('', 'config.toml')).not.toContain('default_skin');
      expect(await f.homeStore.getText('', 'config.toml')).not.toContain('plugins');
      await f.baseStore.setText('', 'config.toml', '');
      await f.config.reload();
      expect(f.config.get('spaceUi')).toMatchObject({ defaultSkin: 'paper', landingPage: '/bots' });
      expect(f.config.origins('spaceUi')['defaultSkin']).toBe('preset');
    } finally { await f.disposables.dispose(); }
  });

  it('loads unknown preset spaces safely with a diagnostic and baseline defaults', async () => {
    const f = await fixture('', '[raw]\nlocal = true\n', {}, 'shared', 'future');
    try {
      expect(f.config.get('spaceUi')).toMatchObject({ defaultSkin: 'paper', landingPage: '/new' });
      expect(f.config.get('raw')).toEqual({ local: true });
      expect(f.config.diagnostics().some((item) => item.message.includes('Unknown space preset future'))).toBe(true);
    } finally { await f.disposables.dispose(); }
  });

  it('merges scalar, table and named entries; replaces ordered arrays and keeps disabled entries', async () => {
    const f = await fixture('default_model = "base"\n[raw]\nhooks = ["base", "old"]\n[raw.flags]\na = 1\nb = 2\n[raw.items.alpha]\nenabled = true\nlabel = "base"\n[raw.items.beta]\nenabled = true\n', 'default_model = "home"\n[raw]\nhooks = ["home"]\n[raw.flags]\nb = 3\n[raw.items.alpha]\nenabled = false\n');
    try {
      expect(f.config.get('defaultModel')).toBe('home');
      expect(f.config.get('raw')).toMatchObject({ flags: { a: 1, b: 3 }, items: { alpha: { enabled: false, label: 'base' }, beta: { enabled: true } }, hooks: ['home'] });
      expect(f.config.origins('raw')).toMatchObject({ 'flags.a': 'base', 'flags.b': 'home', 'items.alpha.enabled': 'home', 'items.alpha.label': 'base', hooks: 'home' });
      expect(f.config.origins('defaultModel')).toEqual({ '': 'home' });
      expect(await f.homeStore.getText('', 'config.toml')).not.toContain('label = "base"');
    } finally { await f.disposables.dispose(); }
  });

  it('masks inherited named providers and models with enabled=false without modifying base', async () => {
    const f = await fixture('[providers.acme]\ntype = "openai"\n[models."acme/fast"]\nprovider = "acme"\nmodel = "fast"\n', '[providers.acme]\nenabled = false\n[models."acme/fast"]\nenabled = false\n');
    try {
      expect(f.config.get('providers')).toEqual({});
      expect(f.config.get('models')).toEqual({});
      expect(f.config.inspect('providers').userValue).toMatchObject({ acme: { enabled: false } });
      await f.config.removeOverride('providers', ['acme']);
      await f.config.removeOverride('models', ['acme/fast']);
      expect(f.config.get<Record<string, unknown>>('providers')).toHaveProperty('acme');
      expect(f.config.get<Record<string, unknown>>('models')).toHaveProperty('acme/fast');
      expect(await f.baseStore.getText('', 'config.toml')).toContain('type = "openai"');
    } finally { await f.disposables.dispose(); }
  });

  it('merges named providers and model aliases without requiring complete home records', async () => {
    const f = await fixture('[providers.acme]\ntype = "openai"\nbase_url = "https://example.com/v1"\n[models."acme/fast"]\nprovider = "acme"\nmodel = "fast"\n', '[providers.acme]\napi_key = "sk-home"\n[models."acme/fast"]\nmax_context_size = 2048\n');
    try {
      expect(f.config.get<Record<string, unknown>>('providers')).toMatchObject({ acme: { type: 'openai', baseUrl: 'https://example.com/v1', apiKey: 'sk-home' } });
      expect(f.config.get<Record<string, unknown>>('models')).toMatchObject({ 'acme/fast': { provider: 'acme', model: 'fast', maxContextSize: 2048 } });
      expect(f.config.origins('providers')).toMatchObject({ 'acme.type': 'base', 'acme.apiKey': 'home' });
      await f.config.set('providers', { acme: { defaultModel: 'fast' } });
      expect(f.config.get<Record<string, unknown>>('providers')).toMatchObject({ acme: { type: 'openai', defaultModel: 'fast' } });
      expect(await f.baseStore.getText('', 'config.toml')).toContain('base_url = "https://example.com/v1"');
      expect(await f.homeStore.getText('', 'config.toml')).not.toContain('base_url');
    } finally { await f.disposables.dispose(); }
  });

  it('inherits shared credentials and restores a credential override without changing base', async () => {
    const f = await fixture('[providers.acme]\ntype = "openai"\n', '');
    try {
      await f.baseStore.setText('', 'credentials/credentials.toml', '[providers.acme]\napi_key = "sk-base"\n');
      await f.homeStore.setText('', 'credentials/credentials.toml', '[providers.acme]\napi_key = "sk-local"\n');
      await f.config.reload();
      expect(f.config.get<Record<string, ProviderConfig>>('providers')['acme']?.apiKey).toBe('sk-local');
      expect(f.config.origins('providers')['acme.apiKey']).toBe('home');
      await f.config.removeOverride('providers', ['acme', 'apiKey']);
      expect(f.config.get<Record<string, ProviderConfig>>('providers')['acme']?.apiKey).toBe('sk-base');
      expect(f.config.origins('providers')['acme.apiKey']).toBe('base');
      expect(await f.baseStore.getText('', 'credentials/credentials.toml')).toContain('sk-base');
    } finally { await f.disposables.dispose(); }
  });

  it('keeps shared instance proxy authentication bound to its layer address across saves and reloads', async () => {
    const section = AGENT_EXECUTOR_INSTANCES_SECTION;
    const id = 'instance-work';
    const auth = { username: 'fixture-base-user', password: 'fixture-base-password' };
    const url = 'socks5h://127.0.0.1:1080';
    const other = 'socks5h://127.0.0.1:1081';
    const instance = { source_executor: 'agy-cli', label: 'Work', configuration: { kind: 'inherit' } };
    const credentialsKey = 'credentials/credentials.toml';
    const proxyTable = `[agent_executor_instances.${id}.proxy]\n`;
    const baseCredentials = `${proxyTable}[agent_executor_instances.${id}.proxy.authorization]\nusername = "${auth.username}"\npassword = "${auth.password}"\n`;
    const baseStorage = new InMemoryStorageService();
    await new TomlAtomicDocumentStore(baseStorage).setText('', credentialsKey, baseCredentials);
    const f = await fixture(
      `[agent_executor_instances.${id}]\nsource_executor = "agy-cli"\nlabel = "Work"\nconfiguration = { kind = "inherit" }\nproxy = { kind = "url", url = "${url}" }\n`,
      `${proxyTable}url = "${other}"\n`, {}, 'shared', undefined, baseStorage,
    );
    const proxy = () => f.config.get<AgentExecutorInstances>(section)[id]?.proxy;
    const save = (address: string, authorization?: typeof auth | null) => f.config.set(section, {
      [id]: { ...instance, proxy: { kind: 'url', url: address, authorization } },
    });
    try {
      expect(proxy()).toEqual({ kind: 'url', url: other });
      await f.config.reload();
      expect(proxy()).toEqual({ kind: 'url', url: other });
      await f.homeStore.setText('', 'config.toml', `${proxyTable}url = "${url}"\n`);
      await f.config.reload();
      expect(proxy()).toEqual({ kind: 'url', url, authorization: auth });
      await save(url);
      expect(proxy()).toEqual({ kind: 'url', url, authorization: auth });
      expect(await f.homeStore.getText('', credentialsKey) ?? '').not.toContain(auth.password);
      await save(url, null);
      expect(proxy()).toEqual({ kind: 'url', url });
      await f.config.reload();
      expect(proxy()).toEqual({ kind: 'url', url });
      await save(url);
      await f.config.reload();
      expect(proxy()).toEqual({ kind: 'url', url });
      const localAuth = { username: 'fixture-local-user', password: 'fixture-local-password' };
      await save(other, localAuth);
      await f.config.reload();
      expect(proxy()).toEqual({ kind: 'url', url: other, authorization: localAuth });
      await save(url);
      await f.config.reload();
      expect(proxy()).toEqual({ kind: 'url', url });
      expect(await f.baseStore.getText('', credentialsKey)).toBe(baseCredentials);
    } finally { await f.disposables.dispose(); }
  });

  it('strips base inline and migrated secrets when the child isolates credentials', async () => {
    const f = await fixture('[providers.acme]\ntype = "openai"\napi_key = "sk-inline-base"\nbase_url = "https://example.test/v1"\n', '', {}, 'isolated');
    try {
      await f.baseStore.setText('', 'credentials/credentials.toml', '[providers.acme]\napi_key = "sk-migrated-base"\n');
      await f.config.reload();
      const provider = f.config.get<Record<string, ProviderConfig>>('providers')['acme'];
      expect(provider).toMatchObject({ type: 'openai', baseUrl: 'https://example.test/v1' });
      expect(provider?.apiKey).toBeUndefined();
      await f.homeStore.setText('', 'credentials/credentials.toml', '[providers.acme]\napi_key = "sk-home"\n');
      await f.config.reload();
      expect(f.config.get<Record<string, ProviderConfig>>('providers')['acme']?.apiKey).toBe('sk-home');
      expect(await f.baseStore.getText('', 'config.toml')).toContain('sk-inline-base');
    } finally { await f.disposables.dispose(); }
  });

  it('unions only opted-in path sets and replaces other arrays', async () => {
    const f = await fixture('extra_skill_dirs = ["/base", "/same"]\n[raw]\nhooks = ["base"]\n', 'extra_skill_dirs = ["/same", "/home"]\n[raw]\nhooks = ["home"]\n');
    try {
      expect(f.config.get('extraSkillDirs')).toEqual(['/base', '/same', '/home']);
      expect(f.config.get<Record<string, unknown>>('raw')['hooks']).toEqual(['home']);
    } finally { await f.disposables.dispose(); }
  });

  it('writes home-only partial tables and restores inheritance by removing one key', async () => {
    const f = await fixture('[raw.flags]\na = 1\nb = 2\n', '[raw.flags]\nb = 3\n');
    try {
      await f.config.removeOverride('raw', ['flags', 'b']);
      expect(f.config.get('raw')).toMatchObject({ flags: { a: 1, b: 2 } });
      expect(f.config.origins('raw')['flags.b']).toBe('base');
      expect(await f.homeStore.getText('', 'config.toml')).not.toContain('b = 3');
      await f.config.set('raw', { flags: { b: 4 } });
      expect(f.config.get('raw')).toMatchObject({ flags: { a: 1, b: 4 } });
      expect(await f.baseStore.getText('', 'config.toml')).toContain('b = 2');
      expect(await f.homeStore.getText('', 'config.toml')).toContain('b = 4');
    } finally { await f.disposables.dispose(); }
  });

  it('reuses unchanged origin maps and recomputes them after env or layer changes', async () => {
    const env: Record<string, string> = {};
    const f = await fixture('[raw.flags]\na = 1\nb = 2\n', 'builtin_product_skills = false\n[raw.flags]\nb = 3\n', env);
    try {
      const first = f.config.origins('raw');
      expect(f.config.origins('raw')).toBe(first);
      expect(f.config.origins(BUILTIN_PRODUCT_SKILLS_SECTION)).toEqual({ '': 'home' });
      env['KIKI_BUILTIN_PRODUCT_SKILLS'] = 'on';
      expect(f.config.origins(BUILTIN_PRODUCT_SKILLS_SECTION)).toEqual({ '': 'env' });
      delete env['KIKI_BUILTIN_PRODUCT_SKILLS'];
      expect(f.config.origins(BUILTIN_PRODUCT_SKILLS_SECTION)).toEqual({ '': 'home' });
      await f.config.removeOverride('raw', ['flags', 'b']);
      expect(f.config.origins('raw')).not.toBe(first);
      expect(f.config.origins('raw')['flags.b']).toBe('base');
    } finally { await f.disposables.dispose(); }
  });

  it('gives environment precedence and tracks changing env origins', async () => {
    const env: Record<string, string> = {};
    const f = await fixture('builtin_product_skills = true\n', 'builtin_product_skills = false\n', env);
    try {
      expect(f.config.origins(BUILTIN_PRODUCT_SKILLS_SECTION)).toEqual({ '': 'home' });
      env['KIKI_BUILTIN_PRODUCT_SKILLS'] = 'on';
      expect(f.config.get(BUILTIN_PRODUCT_SKILLS_SECTION)).toBe(true);
      expect(f.config.origins(BUILTIN_PRODUCT_SKILLS_SECTION)).toEqual({ '': 'env' });
    } finally { await f.disposables.dispose(); }
  });

  it('keeps config ready independent of watcher startup and reloads the base after the watcher becomes ready', async () => {
    const root = mkdtempSync(join(tmpdir(), 'config-delayed-watch-'));
    const watchers: FSWatcher[] = [];
    const add = vi.spyOn(FSWatcher.prototype, 'add').mockImplementation(function (this: FSWatcher) {
      watchers.push(this);
      return this;
    });
    vi.useFakeTimers();
    let f: Awaited<ReturnType<typeof fixture>> | undefined;
    try {
      f = await fixture('default_model = "base-first"\n', '', {}, 'shared', undefined, new FileStorageService(root));
      expect(watchers).toHaveLength(3);
      expect(f.config.get(DEFAULT_MODEL_SECTION)).toBe('base-first');
      expect(f.config.origins(DEFAULT_MODEL_SECTION)).toEqual({ '': 'base' });
      const { config, disposables } = f;
      const changes = Event.filter(config.onDidChangeConfiguration, (event) => event.domain === DEFAULT_MODEL_SECTION);
      const changed = vi.fn();
      disposables.add(changes(changed));
      const reloaded = new Promise<void>((resolve) => {
        disposables.add(Event.once(Event.filter(changes, (event) => event.source === 'reload'))(() => { resolve(); }));
      });
      writeFileSync(join(root, 'config.toml'), 'default_model = "base-second"\n');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.config.get(DEFAULT_MODEL_SECTION)).toBe('base-first');
      expect(changed).not.toHaveBeenCalled();
      vi.useRealTimers();
      for (const watcher of watchers) watcher.emit('ready');
      await reloaded;
      expect(f.config.get(DEFAULT_MODEL_SECTION)).toBe('base-second');
      expect(f.config.origins(DEFAULT_MODEL_SECTION)).toEqual({ '': 'base' });
      expect(changed).toHaveBeenCalledOnce();
      await f.config.replace(DEFAULT_MODEL_SECTION, 'home-model');
      expect(f.config.origins(DEFAULT_MODEL_SECTION)).toEqual({ '': 'home' });
      expect(await f.homeStore.getText('', 'config.toml')).toContain('home-model');
      expect(readFileSync(join(root, 'config.toml'), 'utf8')).toBe('default_model = "base-second"\n');
    } finally {
      await f?.disposables.dispose();
      vi.useRealTimers();
      add.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('retains the previous base on parse failure without blocking home writes, then reloads external changes', async () => {
    const f = await fixture('default_model = "first"\n', '');
    try {
      await f.baseStore.setText('', 'config.toml', '[broken\n');
      await f.config.reload();
      expect(f.config.get('defaultModel')).toBe('first');
      expect(f.config.diagnostics().some((item) => item.message.includes('Base configuration unavailable'))).toBe(true);
      await f.config.replace('defaultModel', 'local');
      await f.config.removeOverride('defaultModel', []);
      await f.baseStore.setText('', 'config.toml', 'default_model = "second"\n');
      await expect.poll(() => f.config.get('defaultModel')).toBe('second');
      expect(f.config.diagnostics().some((item) => item.message.includes('Base configuration unavailable'))).toBe(false);
    } finally { await f.disposables.dispose(); }
  });

  it('serializes rapid writes with watcher reloads so acknowledged values remain current', async () => {
    const f = await fixture('default_model = "base"\n', '');
    try {
      await Promise.all(Array.from({ length: 12 }, (_, i) => f.config.replace('defaultModel', `local-${i}`)));
      expect(f.config.get('defaultModel')).toBe('local-11');
      await f.config.reload();
      expect(f.config.get('defaultModel')).toBe('local-11');
      expect(await f.homeStore.getText('', 'config.toml')).toContain('local-11');
    } finally { await f.disposables.dispose(); }
  });

  it('loads portable [notifications] tables when machine-scoped credential_values or sibling sub-tables are omitted', async () => {
    const f = await fixture(
      '[notifications.global]\nenabled = true\nsuppress_viewing_session = false\n',
      '',
    );
    try {
      expect(f.config.diagnostics()).toEqual([]);
      expect(f.config.get('notifications')).toEqual({
        global: {
          enabled: true,
          suppress_viewing_session: false,
          min_work_ms: 0,
          work_stable_ms: 3_000,
          question_delay_ms: 10_000,
        },
        provider_instances: {},
        channels: {},
        credential_slots: {},
        credential_values: {},
      });
    } finally { await f.disposables.dispose(); }
  });
});
