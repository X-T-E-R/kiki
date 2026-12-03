import { afterEach, describe, expect, it, vi } from 'vitest';

import { BoardReadTool, BoardWriteTool } from '#/agent/tools/board/boardTools';
import { BrowserTabsTool } from '#/agent/tools/browser/browserTools';
import { CronTool } from '#/agent/tools/cron/cronTool';
import { GoalTool } from '#/agent/tools/goal/goalTool';
import { HistoryListTool } from '#/agent/tools/history/historyListTool';
import { HistoryReadTool, HistorySearchTool } from '#/agent/tools/history/historyTools';
import { ReadMessageHistoryTool } from '#/agent/tools/message/readMessageHistoryTool';
import { SkillTool } from '#/agent/tools/skill/skillTool';
import { SendMessageToThreadTool } from '#/agent/tools/thread-communication/threadCommunicationTools';
import { MergeTool } from '#/features/btw/tools/mergeTool';
import type { Tool } from '#/kosong/contract/tool';
import { AnthropicChatProvider } from '#/kosong/provider/bases/anthropic/anthropic';
import { projectAnthropicToolInputSchema } from '#/kosong/provider/bases/anthropic/anthropicToolSchema';
import { compileToolArgsValidator, validateToolArgs } from '#/tool/args-validator';

type SchemaRecord = Record<string, unknown>;

const FORBIDDEN_ROOT_KEYS = ['oneOf', 'anyOf', 'allOf', 'not', '$ref'] as const;

function stub<T>(): T {
  return undefined as never;
}

function asRecord(value: unknown): SchemaRecord {
  expect(typeof value).toBe('object');
  expect(value).not.toBeNull();
  expect(Array.isArray(value)).toBe(false);
  return value as SchemaRecord;
}

function assertValidAnthropicRoot(projected: SchemaRecord): SchemaRecord {
  expect(projected['type']).toBe('object');
  for (const key of FORBIDDEN_ROOT_KEYS) {
    expect(projected[key]).toBeUndefined();
  }
  const properties = asRecord(projected['properties']);
  if (projected['required'] !== undefined) {
    expect(Array.isArray(projected['required'])).toBe(true);
    const required = projected['required'] as string[];
    expect(required.length).toBeGreaterThan(0);
    for (const key of required) {
      expect(Object.hasOwn(properties, key)).toBe(true);
    }
  }
  return properties;
}

function createBuiltinToolParameters() {
  return {
    Skill: new SkillTool(stub(), stub(), stub(), stub(), stub()).parameters,
    HistorySearch: new HistorySearchTool(stub(), stub(), stub(), stub(), stub()).parameters,
    HistoryRead: new HistoryReadTool(stub(), stub(), stub(), stub(), stub()).parameters,
    HistoryList: new HistoryListTool(stub(), stub(), stub(), stub(), stub()).parameters,
    ReadMessageHistory: new ReadMessageHistoryTool(stub(), stub(), stub()).parameters,
    Goal: new GoalTool(stub(), stub(), stub(), stub(), stub()).parameters,
    Cron: new CronTool(stub(), stub(), stub(), stub(), stub()).parameters,
    BrowserTabs: new BrowserTabsTool(stub()).parameters,
    ThreadSend: new SendMessageToThreadTool(
      stub(),
      stub(),
      stub(),
      { agentId: 'main' } as never,
      stub(),
    ).parameters,
    Merge: new MergeTool(stub(), stub()).parameters,
    BoardRead: new BoardReadTool(stub(), stub(), stub(), stub(), stub()).parameters,
    BoardWrite: new BoardWriteTool(stub(), stub(), stub(), stub(), stub(), stub()).parameters,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('projectAnthropicToolInputSchema', () => {
  it('returns clean root object schemas untouched by reference without rewriting nested combinators or root $ref', () => {
    const clean: SchemaRecord = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: {
        path: { type: 'string' },
        payload: {
          anyOf: [{ type: 'string' }, { type: 'number' }],
        },
      },
      required: ['path'],
      additionalProperties: false,
    };
    const before = JSON.stringify(clean);

    const projected = projectAnthropicToolInputSchema(clean);

    expect(projected).toBe(clean);
    expect(JSON.stringify(projected)).toBe(before);

    const cleanWithRef: SchemaRecord = {
      type: 'object',
      $ref: '#/$defs/Root',
      $defs: {
        Root: { type: 'object', properties: { id: { type: 'string' } } },
      },
    };
    const beforeWithRef = JSON.stringify(cleanWithRef);
    const projectedWithRef = projectAnthropicToolInputSchema(cleanWithRef);
    expect(projectedWithRef).toBe(cleanWithRef);
    expect(JSON.stringify(projectedWithRef)).toBe(beforeWithRef);
  });

  it('projects all built-in tools with root combinators cleanly without mutating tool.parameters', () => {
    const builtins = createBuiltinToolParameters();

    const expected: Record<
      keyof typeof builtins,
      {
        readonly rootCombinator: 'oneOf' | 'anyOf' | 'allOf';
        readonly properties: readonly string[];
        readonly required?: readonly string[];
        readonly actionEnum?: readonly string[];
      }
    > = {
      Skill: {
        rootCombinator: 'oneOf',
        properties: ['skill', 'path', 'args'],
      },
      HistorySearch: {
        rootCombinator: 'anyOf',
        properties: [
          'raw',
          'query',
          'mode',
          'scope',
          'session_id',
          'workspace_id',
          'agent_id',
          'include_subagents',
          'include_tool_output',
          'role',
          'after',
          'before',
          'sort',
          'source',
          'cursor',
          'limit',
        ],
      },
      HistoryRead: {
        rootCombinator: 'anyOf',
        properties: [
          'raw',
          'session_id',
          'workspace_id',
          'agent_id',
          'turn',
          'step_id',
          'ref',
          'start_char',
          'max_chars',
          'cursor',
        ],
      },
      HistoryList: {
        rootCombinator: 'allOf',
        properties: [
          'raw',
          'kind',
          'session_id',
          'workspace_id',
          'agent_id',
          'before_turn',
          'after_turn',
          'at',
          'order',
          'limit',
          'cursor',
        ],
      },
      ReadMessageHistory: {
        rootCombinator: 'allOf',
        properties: [
          'channel',
          'topic_id',
          'source',
          'cursor',
          'message_id',
          'text_offset',
          'text_limit',
          'keyword',
          'sender_id',
          'before',
          'limit',
        ],
      },
      Goal: {
        rootCombinator: 'oneOf',
        properties: ['objective', 'completionCriterion', 'replace', 'action', 'status'],
        required: ['action'],
        actionEnum: ['create', 'get', 'update'],
      },
      Cron: {
        rootCombinator: 'oneOf',
        properties: ['cron', 'prompt', 'delivery_mode', 'trigger', 'recurring', 'action', 'id'],
        required: ['action'],
        actionEnum: ['create', 'list', 'delete'],
      },
      BrowserTabs: {
        rootCombinator: 'oneOf',
        properties: ['action', 'browser', 'url', 'label', 'target', 'frame'],
        required: ['action'],
        actionEnum: ['list', 'open', 'window', 'select', 'close', 'frame'],
      },
      ThreadSend: {
        rootCombinator: 'anyOf',
        properties: [
          'raw',
          'thread',
          'content',
          'idempotency_key',
          'notify_on_terminal',
          'room',
          'mentions',
        ],
        required: ['content'],
      },
      Merge: {
        rootCombinator: 'anyOf',
        properties: ['summary', 'context', 'asks', 'done'],
      },
      BoardRead: {
        rootCombinator: 'oneOf',
        properties: [
          'action',
          'workspaceId',
          'configuration',
          'storage',
          'sessionId',
          'status',
          'archived',
          'cursor',
          'limit',
          'id',
          'workspaceIds',
        ],
        required: ['action'],
        actionEnum: ['preview', 'list', 'show', 'overview'],
      },
      BoardWrite: {
        rootCombinator: 'oneOf',
        properties: [
          'action',
          'workspaceId',
          'requestKey',
          'target',
          'title',
          'description',
          'priority',
          'category',
          'sessionIds',
          'executionIds',
          'storage',
          'id',
          'expectedRevision',
          'patch',
        ],
        required: ['action'],
        actionEnum: ['create', 'update'],
      },
    };

    for (const [name, spec] of Object.entries(expected) as Array<
      [keyof typeof builtins, (typeof expected)[keyof typeof builtins]]
    >) {
      const original = builtins[name];
      expect(original[spec.rootCombinator], `${name} original combinator`).toBeDefined();
      const snapshot = structuredClone(original);

      const projected = projectAnthropicToolInputSchema(original) as SchemaRecord;
      const properties = assertValidAnthropicRoot(projected);

      expect(Object.keys(properties).toSorted(), `${name} properties`).toEqual(
        [...spec.properties].toSorted(),
      );
      expect(projected['required'], `${name} required`).toEqual(spec.required);

      if (spec.actionEnum !== undefined) {
        const actionProp = asRecord(properties['action']);
        expect(actionProp['type'], `${name} action.type`).toBe('string');
        expect(actionProp['const'], `${name} action.const`).toBeUndefined();
        expect(actionProp['enum'], `${name} action.enum`).toEqual(spec.actionEnum);
      }

      expect(projected['additionalProperties'], `${name} additionalProperties`).toBe(false);
      expect(original, `${name} unmutated`).toEqual(snapshot);
    }

    const projectedGoal = projectAnthropicToolInputSchema(builtins.Goal) as SchemaRecord;
    const projectedGoalValidator = compileToolArgsValidator(projectedGoal);
    expect(validateToolArgs(projectedGoalValidator, { action: 'get' })).toBeNull();
    expect(validateToolArgs(projectedGoalValidator, { action: 'get', unrelated: 'x' })).not.toBeNull();

    const browserTabsProps = asRecord(
      projectAnthropicToolInputSchema(builtins.BrowserTabs).properties,
    );
    expect(asRecord(browserTabsProps['browser'])['anyOf']).toBeUndefined();
    expect(asRecord(browserTabsProps['target'])['anyOf']).toBeUndefined();

    const threadSendProps = asRecord(
      projectAnthropicToolInputSchema(builtins.ThreadSend).properties,
    );
    const idempotencyProp = asRecord(threadSendProps['idempotency_key']);
    expect(idempotencyProp['type']).toBe('string');
    expect(idempotencyProp['anyOf']).toBeUndefined();
    expect(String(idempotencyProp['description'])).toContain('Retries this same content.');
    expect(String(idempotencyProp['description'])).toContain('Retries this same room message.');
    expect(asRecord(threadSendProps['content'])['anyOf']).toHaveLength(2);
  });

  it('preserves strict local AJV validation on unmutated original parameters after projection', () => {
    const builtins = createBuiltinToolParameters();
    projectAnthropicToolInputSchema(builtins.Skill);
    projectAnthropicToolInputSchema(builtins.Goal);
    projectAnthropicToolInputSchema(builtins.Cron);
    projectAnthropicToolInputSchema(builtins.HistoryList);
    projectAnthropicToolInputSchema(builtins.ReadMessageHistory);
    projectAnthropicToolInputSchema(builtins.ThreadSend);

    const skillValidator = compileToolArgsValidator(builtins.Skill);
    expect(validateToolArgs(skillValidator, { skill: 'demo' })).toBeNull();
    expect(validateToolArgs(skillValidator, {})).not.toBeNull();
    expect(validateToolArgs(skillValidator, { skill: 'demo', path: 'SKILL.md' })).not.toBeNull();

    const goalValidator = compileToolArgsValidator(builtins.Goal);
    expect(validateToolArgs(goalValidator, { action: 'get' })).toBeNull();
    expect(validateToolArgs(goalValidator, { action: 'get', objective: 'bad' })).not.toBeNull();
    expect(validateToolArgs(goalValidator, { action: 'create' })).not.toBeNull();

    const cronValidator = compileToolArgsValidator(builtins.Cron);
    expect(validateToolArgs(cronValidator, { action: 'list' })).toBeNull();
    expect(validateToolArgs(cronValidator, { action: 'list', id: 'bad' })).not.toBeNull();
    expect(validateToolArgs(cronValidator, { action: 'delete' })).not.toBeNull();

    const historyListValidator = compileToolArgsValidator(builtins.HistoryList);
    expect(validateToolArgs(historyListValidator, { cursor: 'opaque' })).toBeNull();
    expect(validateToolArgs(historyListValidator, { cursor: 'opaque', limit: 5 })).not.toBeNull();

    const readMsgValidator = compileToolArgsValidator(builtins.ReadMessageHistory);
    expect(validateToolArgs(readMsgValidator, { message_id: 'm1', text_offset: 0 })).toBeNull();
    expect(validateToolArgs(readMsgValidator, { text_offset: 0 })).not.toBeNull();

    const threadSendValidator = compileToolArgsValidator(builtins.ThreadSend);
    expect(validateToolArgs(threadSendValidator, { room: 'r1', content: 'hello' })).toBeNull();
    expect(
      validateToolArgs(threadSendValidator, {
        room: 'r1',
        thread: { session_id: 's1' },
        content: 'hello',
      }),
    ).not.toBeNull();
  });

  it('resolves local $defs and definitions refs on root branches while preserving nested $refs and guarding cycles', () => {
    const schemaWithDefs: SchemaRecord = {
      $defs: {
        Item: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
        },
        CreateBranch: {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'create', description: 'Action name' },
            item: { $ref: '#/$defs/Item' },
          },
          required: ['action', 'item'],
        },
        DeleteBranch: {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'delete' },
            id: { type: 'string' },
          },
          required: ['action', 'id'],
        },
      },
      oneOf: [{ $ref: '#/$defs/CreateBranch' }, { $ref: '#/$defs/DeleteBranch' }],
    };

    const projected = projectAnthropicToolInputSchema(schemaWithDefs) as SchemaRecord;
    const properties = assertValidAnthropicRoot(projected);

    expect(projected['$defs']).toEqual(schemaWithDefs['$defs']);
    expect(properties['action']).toEqual({
      type: 'string',
      enum: ['create', 'delete'],
      description: 'Action name',
    });
    expect(properties['item']).toEqual({ $ref: '#/$defs/Item' });
    expect(properties['id']).toEqual({ type: 'string' });
    expect(projected['required']).toEqual(['action']);

    const cyclic: SchemaRecord = {
      definitions: {
        Loop: {
          allOf: [
            { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
            { $ref: '#/definitions/Loop' },
          ],
        },
      },
      oneOf: [{ $ref: '#/definitions/Loop' }],
    };
    const cyclicProjected = projectAnthropicToolInputSchema(cyclic) as SchemaRecord;
    const cyclicProps = assertValidAnthropicRoot(cyclicProjected);
    expect(cyclicProps['id']).toEqual({ type: 'string' });
    expect(cyclicProjected['required']).toEqual(['id']);

    const strippedBranchRef: SchemaRecord = {
      oneOf: [
        {
          type: 'object',
          definitions: { Value: { type: 'string', minLength: 1 } },
          properties: {
            action: { type: 'string', const: 'a' },
            val: { $ref: '#/oneOf/0/definitions/Value' },
          },
          required: ['action', 'val'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'b' },
            val: { $ref: '#/oneOf/0/definitions/Value' },
          },
          required: ['action', 'val'],
          additionalProperties: false,
        },
      ],
    };
    const strippedRefProjected = projectAnthropicToolInputSchema(strippedBranchRef) as SchemaRecord;
    const strippedRefProps = assertValidAnthropicRoot(strippedRefProjected);
    expect(strippedRefProps['val']).toEqual({ type: 'string', minLength: 1 });
    const strippedRefValidator = compileToolArgsValidator(strippedRefProjected);
    expect(validateToolArgs(strippedRefValidator, { action: 'a', val: 'ok' })).toBeNull();
    expect(validateToolArgs(strippedRefValidator, { action: 'b', val: 123 })).not.toBeNull();

    const recursiveBranchRef: SchemaRecord = {
      oneOf: [
        {
          type: 'object',
          definitions: {
            Node: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                child: { $ref: '#/oneOf/0/definitions/Node' },
              },
              required: ['label'],
            },
          },
          properties: {
            root: { $ref: '#/oneOf/0/definitions/Node' },
          },
          required: ['root'],
        },
      ],
    };
    const recursiveProjected = projectAnthropicToolInputSchema(recursiveBranchRef) as SchemaRecord;
    assertValidAnthropicRoot(recursiveProjected);
    const recursiveValidator = compileToolArgsValidator(recursiveProjected);
    expect(
      validateToolArgs(recursiveValidator, { root: { label: 'a', child: { label: 'b' } } }),
    ).toBeNull();
    expect(
      validateToolArgs(recursiveValidator, { root: { label: 'a', child: { label: 42 } } }),
    ).not.toBeNull();
    const literalConstRef: SchemaRecord = {
      allOf: [
        {
          definitions: { Value: { type: 'string' } },
          type: 'object',
          properties: {
            marker: { const: { $ref: '#/allOf/0/definitions/Value' } },
          },
          required: ['marker'],
        },
      ],
    };
    const literalProjected = projectAnthropicToolInputSchema(literalConstRef) as SchemaRecord;
    const literalProps = assertValidAnthropicRoot(literalProjected);
    expect(literalProps['marker']).toEqual({
      const: { $ref: '#/allOf/0/definitions/Value' },
    });
    const literalValidator = compileToolArgsValidator(literalProjected);
    expect(
      validateToolArgs(literalValidator, { marker: { $ref: '#/allOf/0/definitions/Value' } }),
    ).toBeNull();
    expect(validateToolArgs(literalValidator, { marker: { type: 'string' } })).not.toBeNull();

    const booleanRefTarget: SchemaRecord = {
      oneOf: [
        {
          type: 'object',
          definitions: { Never: false },
          properties: {
            ok: { type: 'string' },
            forbidden: { $ref: '#/oneOf/0/definitions/Never' },
          },
          required: ['ok'],
        },
      ],
    };
    const booleanRefProjected = projectAnthropicToolInputSchema(booleanRefTarget) as SchemaRecord;
    const booleanRefProps = assertValidAnthropicRoot(booleanRefProjected);
    expect(booleanRefProps['forbidden']).toBe(false);
    const booleanRefValidator = compileToolArgsValidator(booleanRefProjected);
    expect(validateToolArgs(booleanRefValidator, { ok: 'yes' })).toBeNull();
    expect(validateToolArgs(booleanRefValidator, { ok: 'yes', forbidden: 'no' })).not.toBeNull();

    const retainedPatternRef: SchemaRecord = {
      type: 'object',
      patternProperties: {
        '^x-': { $ref: '#/allOf/0/definitions/Tag' },
      },
      allOf: [
        {
          definitions: { Tag: { type: 'string', minLength: 1 } },
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
      ],
    };
    const retainedPatternProjected = projectAnthropicToolInputSchema(
      retainedPatternRef,
    ) as SchemaRecord;
    assertValidAnthropicRoot(retainedPatternProjected);
    const retainedPatternValidator = compileToolArgsValidator(retainedPatternProjected);
    expect(validateToolArgs(retainedPatternValidator, { id: '1', 'x-env': 'prod' })).toBeNull();
    expect(validateToolArgs(retainedPatternValidator, { id: '1', 'x-env': '' })).not.toBeNull();
  });

  it('preserves open and typed additionalProperties when folding union branches', () => {
    const openMapUnion: SchemaRecord = {
      oneOf: [
        { type: 'object', additionalProperties: true },
        {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
      ],
    };
    const openProjected = projectAnthropicToolInputSchema(openMapUnion) as SchemaRecord;
    assertValidAnthropicRoot(openProjected);
    expect(openProjected['additionalProperties']).toBe(true);
    const openValidator = compileToolArgsValidator(openProjected);
    expect(validateToolArgs(openValidator, { dynamicKey: 'any' })).toBeNull();

    const mixedOpenMapUnion: SchemaRecord = {
      oneOf: [
        { type: 'object', additionalProperties: { type: 'string' } },
        { type: 'object' },
      ],
    };
    const mixedOpenProjected = projectAnthropicToolInputSchema(mixedOpenMapUnion) as SchemaRecord;
    assertValidAnthropicRoot(mixedOpenProjected);
    expect(mixedOpenProjected['additionalProperties']).toBe(true);

    const typedMapUnion: SchemaRecord = {
      oneOf: [
        { type: 'object', additionalProperties: { type: 'string' } },
        { type: 'object', additionalProperties: { type: 'number' } },
      ],
    };
    const typedProjected = projectAnthropicToolInputSchema(typedMapUnion) as SchemaRecord;
    assertValidAnthropicRoot(typedProjected);
    expect(typedProjected['additionalProperties']).toEqual({
      anyOf: [{ type: 'string' }, { type: 'number' }],
    });
    const typedValidator = compileToolArgsValidator(typedProjected);
    expect(validateToolArgs(typedValidator, { a: 's', b: 1 })).toBeNull();
    expect(validateToolArgs(typedValidator, { a: true })).not.toBeNull();

    const patternBranchUnion: SchemaRecord = {
      oneOf: [
        {
          type: 'object',
          patternProperties: { '^x-': { type: 'string' } },
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: { id: { type: 'string' } },
          additionalProperties: false,
        },
      ],
    };
    const patternProjected = projectAnthropicToolInputSchema(patternBranchUnion) as SchemaRecord;
    assertValidAnthropicRoot(patternProjected);
    expect(patternProjected['additionalProperties']).toBe(true);
  });

  it('merges root allOf branches, nested combinators, mixed property types, and negation constraints accurately', () => {
    const allOfSchema: SchemaRecord = {
      type: 'object',
      properties: {
        base: { type: 'string', description: 'Base field' },
      },
      required: ['base'],
      allOf: [
        {
          allOf: [
            {
              type: 'object',
              properties: {
                base: { type: 'string', minLength: 1 },
                nested: { type: 'integer' },
              },
              required: ['nested'],
            },
          ],
        },
        { not: { required: ['forbidden'] } },
      ],
    };

    const projectedAllOf = projectAnthropicToolInputSchema(allOfSchema) as SchemaRecord;
    const allOfProps = assertValidAnthropicRoot(projectedAllOf);
    expect(allOfProps['base']).toEqual({
      type: 'string',
      description: 'Base field',
      minLength: 1,
    });
    expect(allOfProps['nested']).toEqual({ type: 'integer' });
    expect(projectedAllOf['required']).toEqual(['base', 'nested']);

    const mixedUnion: SchemaRecord = {
      oneOf: [
        {
          type: 'object',
          properties: {
            mode: { type: 'string', const: 'auto' },
            target: { type: 'string' },
          },
          required: ['mode'],
        },
        {
          type: 'object',
          properties: {
            mode: { type: 'number', const: 1 },
            target: { type: 'number' },
          },
          required: ['mode'],
        },
        {
          type: 'object',
          properties: {
            mode: { type: 'string', const: 'manual' },
            target: { type: 'string' },
          },
          required: ['mode'],
        },
      ],
    };

    const projectedMixed = projectAnthropicToolInputSchema(mixedUnion) as SchemaRecord;
    const mixedProps = assertValidAnthropicRoot(projectedMixed);
    expect(mixedProps['mode']).toEqual({
      anyOf: [
        { type: 'string', enum: ['auto', 'manual'] },
        { type: 'number', const: 1 },
      ],
    });
    expect(mixedProps['target']).toEqual({
      anyOf: [{ type: 'string' }, { type: 'number' }],
    });
    expect(projectedMixed['required']).toEqual(['mode']);

    const negationUnion: SchemaRecord = {
      type: 'object',
      properties: {
        a: { type: 'string' },
        b: { type: 'string' },
      },
      oneOf: [{ not: { required: ['a'] } }, { required: ['a', 'b'] }],
    };
    const projectedNegation = projectAnthropicToolInputSchema(negationUnion) as SchemaRecord;
    assertValidAnthropicRoot(projectedNegation);
    expect(projectedNegation['required']).toBeUndefined();

    const nullableUnion: SchemaRecord = {
      anyOf: [
        {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
        { type: 'null' },
      ],
    };
    const projectedNullable = projectAnthropicToolInputSchema(nullableUnion) as SchemaRecord;
    const nullableProps = assertValidAnthropicRoot(projectedNullable);
    expect(nullableProps['id']).toEqual({ type: 'string' });
    expect(projectedNullable['required']).toEqual(['id']);
  });

  it('sends projected input_schema in AnthropicChatProvider outbound request payload without mutating tools', async () => {
    const encoder = new TextEncoder();
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_schema_test","role":"assistant","content":[],"usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');

    let capturedBody: SchemaRecord | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const rawBody =
          input instanceof Request
            ? await input.text()
            : typeof init?.body === 'string'
              ? init.body
              : '{}';
        capturedBody = JSON.parse(rawBody) as SchemaRecord;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(sse));
              controller.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }),
    );

    const cleanParameters: SchemaRecord = {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    };
    const cronTool = new CronTool(stub(), stub(), stub(), stub(), stub());
    const skillTool = new SkillTool(stub(), stub(), stub(), stub(), stub());
    const cronSnapshot = structuredClone(cronTool.parameters);
    const skillSnapshot = structuredClone(skillTool.parameters);

    const tools: Tool[] = [
      { name: 'Read', description: 'Read file', parameters: cleanParameters },
      { name: cronTool.name, description: cronTool.description, parameters: cronTool.parameters },
      { name: skillTool.name, description: skillTool.description, parameters: skillTool.parameters },
    ];

    const provider = new AnthropicChatProvider({
      model: 'claude-sonnet-4-6',
      apiKey: 'test-key',
      baseUrl: 'https://example.test',
    });
    const stream = await provider.generate(
      'system prompt',
      tools,
      [{ role: 'user', content: [{ type: 'text', text: 'hello' }], toolCalls: [] }],
    );
    for await (const _part of stream) {
      void _part;
    }

    expect(capturedBody).toBeDefined();
    const sentTools = capturedBody!['tools'] as Array<{
      name: string;
      input_schema: SchemaRecord;
    }>;
    expect(sentTools).toHaveLength(3);

    expect(sentTools[0]!.name).toBe('Read');
    expect(sentTools[0]!.input_schema).toEqual(cleanParameters);

    expect(sentTools[1]!.name).toBe('Cron');
    const cronSentProps = assertValidAnthropicRoot(sentTools[1]!.input_schema);
    expect(asRecord(cronSentProps['action'])).toEqual({
      type: 'string',
      enum: ['create', 'list', 'delete'],
    });
    expect(sentTools[1]!.input_schema['required']).toEqual(['action']);
    expect(Object.keys(cronSentProps).toSorted()).toEqual([
      'action',
      'cron',
      'delivery_mode',
      'id',
      'prompt',
      'recurring',
      'trigger',
    ]);

    expect(sentTools[2]!.name).toBe('Skill');
    const skillSentProps = assertValidAnthropicRoot(sentTools[2]!.input_schema);
    expect(Object.keys(skillSentProps).toSorted()).toEqual(['args', 'path', 'skill']);
    expect(sentTools[2]!.input_schema['required']).toBeUndefined();

    expect(cronTool.parameters).toEqual(cronSnapshot);
    expect(skillTool.parameters).toEqual(skillSnapshot);
  });
});
