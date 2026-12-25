import { describe, expect, it } from 'vitest';

import {
  emptySessionUsage,
  permissionRuleSchema,
  sessionAgentConfigCreateSchema,
  sessionAgentConfigPartialSchema,
  sessionAgentConfigSchema,
  sessionCreateSchema,
  sessionForkSchema,
  sessionSchema,
  sessionUpdateSchema,
  sessionUsageSchema,
  type Session,
} from '../session';

describe('sessionUsageSchema + emptySessionUsage', () => {
  it('emptySessionUsage is parseable as zero usage', () => {
    const parsed = sessionUsageSchema.parse(emptySessionUsage());
    expect(parsed.input_tokens).toBe(0);
    expect(parsed.context_limit).toBe(0);
    expect(parsed.total_cost_usd).toBe(0);
  });

  it('rejects negative token counts', () => {
    const bad = { ...emptySessionUsage(), input_tokens: -1 };
    expect(sessionUsageSchema.safeParse(bad).success).toBe(false);
  });
});

describe('permissionRuleSchema', () => {
  const sample = {
    id: 'rule_01',
    tool_name: 'Bash',
    matcher: { kind: 'always' as const },
    decision: 'approved' as const,
    created_at: '2026-06-04T10:30:00.000Z',
    created_by: 'user' as const,
  };

  it('parses an always-approve rule', () => {
    expect(permissionRuleSchema.parse(sample).tool_name).toBe('Bash');
  });

  it('rejects decision != approved (first-version invariant)', () => {
    const bad = { ...sample, decision: 'rejected' };
    expect(permissionRuleSchema.safeParse(bad).success).toBe(false);
  });
});

describe('sessionSchema', () => {
  const fullSession: Session = {
    id: '01HXYZABCDEFGHJKMNPQRSTVWX',
    workspace_id: 'wd_kimi_0123456789ab',
    title: 'Test session',
    created_at: '2026-06-04T10:30:00.000Z',
    updated_at: '2026-06-04T10:35:00.000Z',
    busy: true,
    main_turn_active: true,
    pending_interaction: 'approval',
    execution_phase: 'paused',
    archived: false,
    metadata: { cwd: '/tmp/test' },
    agent_config: { model: 'moonshot-v1-128k' },
    usage: emptySessionUsage(),
    permission_rules: [],
    message_count: 0,
    last_seq: 0,
  };

  it('round-trips a full Session', () => {
    expect(sessionSchema.parse(fullSession)).toEqual(fullSession);
  });

  it('accepts an independent metadata timestamp and remains compatible with older servers', () => {
    const wire = { ...fullSession, own_updated_at: fullSession.created_at };
    expect(sessionSchema.parse(wire).own_updated_at).toBe(fullSession.created_at);
    expect(sessionSchema.parse(fullSession).own_updated_at).toBeUndefined();
    expect(sessionSchema.safeParse({ ...wire, own_updated_at: 'not-a-date' }).success).toBe(false);
  });

  it('accepts arbitrary metadata extensions via catchall', () => {
    const withExtras = {
      ...fullSession,
      metadata: { cwd: '/tmp/test', custom_flag: 'on', nested: { a: 1 } },
    };
    expect(sessionSchema.parse(withExtras).metadata['cwd']).toBe('/tmp/test');
  });

  it('rejects when metadata.cwd is missing', () => {
    const bad = { ...fullSession, metadata: {} };
    expect(sessionSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects when workspace_id is missing', () => {
    const { workspace_id: _drop, ...bad } = fullSession;
    expect(sessionSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects malformed workspace_id (not wd_ shape)', () => {
    const bad = { ...fullSession, workspace_id: 'workspace_123' };
    expect(sessionSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects malformed created_at (no timezone)', () => {
    const bad = { ...fullSession, created_at: '2026-06-04T10:30:00' };
    expect(sessionSchema.safeParse(bad).success).toBe(false);
  });

  it('normalizes timestamp offsets to UTC Z', () => {
    const offsetForm = { ...fullSession, created_at: '2026-06-04T18:30:00+08:00' };
    const parsed = sessionSchema.parse(offsetForm);
    expect(parsed.created_at).toBe('2026-06-04T10:30:00.000Z');
  });

  it('accepts a session without the optional archived flag', () => {
    const { archived: _drop, ...withoutArchived } = fullSession;
    const parsed = sessionSchema.parse(withoutArchived);
    expect(parsed.archived).toBeUndefined();
  });

  it('accepts the optional last_prompt field', () => {
    const withPrompt = { ...fullSession, last_prompt: 'hello world' };
    expect(sessionSchema.parse(withPrompt).last_prompt).toBe('hello world');

    const parsed = sessionSchema.parse(fullSession);
    expect(parsed.last_prompt).toBeUndefined();
  });

  it('accepts the optional private flag', () => {
    expect(sessionSchema.parse({ ...fullSession, private: true }).private).toBe(true);
    expect(sessionSchema.parse(fullSession).private).toBeUndefined();
  });
});

describe('sessionCreateSchema', () => {
  it('parses a minimal create with metadata.cwd only', () => {
    expect(
      sessionCreateSchema.parse({
        metadata: { cwd: '/tmp/test' },
      }),
    ).toEqual({ metadata: { cwd: '/tmp/test' } });
  });

  it('parses a create with workspace_id only', () => {
    expect(
      sessionCreateSchema.parse({
        workspace_id: 'wd_kimi_0123456789ab',
      }),
    ).toEqual({ workspace_id: 'wd_kimi_0123456789ab' });
  });

  it('accepts a UUID creation_id without accepting a caller-owned session id', () => {
    const creationId = '5d4f1b95-5ad5-4b7f-9a14-28ad2f8d1c42';
    expect(sessionCreateSchema.parse({ creation_id: creationId })).toEqual({ creation_id: creationId });
    expect(sessionCreateSchema.parse({ creation_id: creationId.toUpperCase() }).creation_id).toBe(creationId);
    expect(sessionCreateSchema.safeParse({ creation_id: 'session_existing' }).success).toBe(false);
  });

  it('rejects a non-UUID creation_id', () => {
    expect(sessionCreateSchema.safeParse({ creation_id: 'not-a-uuid' }).success).toBe(false);
  });

  it('parses a create with BOTH workspace_id and metadata.cwd (route layer enforces agreement)', () => {
    const parsed = sessionCreateSchema.parse({
      workspace_id: 'wd_kimi_0123456789ab',
      metadata: { cwd: '/tmp/test' },
    });
    expect(parsed.workspace_id).toBe('wd_kimi_0123456789ab');
    expect(parsed.metadata?.cwd).toBe('/tmp/test');
  });

  it('parses a full create with title + agent_config', () => {
    const parsed = sessionCreateSchema.parse({
      title: 'My session',
      metadata: { cwd: '/tmp/test' },
      agent_config: { model: 'moonshot-v1-128k', profile: 'reviewer' },
    });
    expect(parsed.title).toBe('My session');
    expect(parsed.agent_config).toEqual({
      model: 'moonshot-v1-128k',
      profile: 'reviewer',
    });
  });

  it('accepts the optional private flag', () => {
    expect(sessionCreateSchema.parse({ private: true }).private).toBe(true);
  });

  it('accepts an entirely empty body (route layer rejects when neither workspace_id nor metadata.cwd is present)', () => {
    expect(sessionCreateSchema.safeParse({}).success).toBe(true);
  });

  it('rejects malformed workspace_id', () => {
    expect(
      sessionCreateSchema.safeParse({ workspace_id: 'not-a-wd-key' }).success,
    ).toBe(false);
  });

  it('rejects metadata without cwd or a valid external client binding', () => {
    expect(sessionCreateSchema.safeParse({ metadata: {} }).success).toBe(false);
    expect(sessionCreateSchema.safeParse({ metadata: { externalClient: { driver: 'external', connectionId: '' } } }).success).toBe(false);
    expect(sessionCreateSchema.safeParse({ metadata: { externalClient: { driver: 'unknown', connectionId: 'connection-example' } } }).success).toBe(false);
  });

  it('accepts an external client binding while the server resolves an automatic workspace', () => {
    const metadata = { externalClient: { driver: 'external', connectionId: 'connection-example' } };
    expect(sessionCreateSchema.parse({ metadata }).metadata).toEqual(metadata);
    expect(sessionSchema.shape.metadata.safeParse(metadata).success).toBe(false);
  });
});

describe('agent_config read and write shapes', () => {
  const WRITE_ONLY = ['thinking', 'goal_objective', 'goal_control'];
  const NEVER_APPLIED = ['system_prompt', 'tools', 'mcp_servers'];

  it('echoes only the fields the server projects', () => {
    expect(Object.keys(sessionAgentConfigSchema.shape).toSorted()).toEqual([
      'execution',
      'model',
      'model_binding',
      'permission_mode',
      'persona',
      'plan_gate',
      'plan_mode',
      'profile',
    ]);
  });

  it.each(WRITE_ONLY)('keeps the write-only control %s out of the read shape', (key) => {
    expect(sessionAgentConfigSchema.shape).not.toHaveProperty(key);
  });

  it.each(NEVER_APPLIED)('no longer accepts %s on either write path', (key) => {
    expect(sessionAgentConfigPartialSchema.safeParse({ [key]: 'x' }).success).toBe(false);
    expect(sessionAgentConfigCreateSchema.safeParse({ [key]: 'x' }).success).toBe(false);
  });

  it('accepts both plan gates on read, create and update while rejecting unknown gates', () => {
    for (const schema of [sessionAgentConfigSchema, sessionAgentConfigCreateSchema, sessionAgentConfigPartialSchema]) {
      for (const plan_gate of ['free', 'gated']) {
        expect(schema.parse({ model: 'example-model', plan_gate })).toEqual({ model: 'example-model', plan_gate });
      }
      expect(schema.safeParse({ model: 'example-model', plan_gate: 'unknown' }).success).toBe(false);
    }
  });

  it('accepts the goal controls on update but not on create', () => {
    for (const control of ['pause', 'resume', 'complete', 'cancel'] as const) {
      expect(sessionAgentConfigPartialSchema.safeParse({ goal_control: control }).success).toBe(true);
      expect(sessionAgentConfigCreateSchema.safeParse({ goal_control: control }).success).toBe(false);
    }
  });
});

describe('sessionUpdateSchema', () => {
  it('parses a title-only update', () => {
    expect(sessionUpdateSchema.parse({ title: 'Renamed' })).toEqual({ title: 'Renamed' });
  });

  it('parses a permission_rules full-replacement (including empty array = clear)', () => {
    expect(sessionUpdateSchema.parse({ permission_rules: [] })).toEqual({
      permission_rules: [],
    });
  });

  it('parses a partial agent_config patch', () => {
    expect(
      sessionUpdateSchema.parse({ agent_config: { model: 'moonshot-v1-256k' } }),
    ).toEqual({ agent_config: { model: 'moonshot-v1-256k' } });
  });

  it('parses a runtime-controls patch (thinking + permission_mode + plan_mode)', () => {
    const parsed = sessionUpdateSchema.parse({
      agent_config: {
        thinking: 'high',
        permission_mode: 'yolo',
        plan_mode: true,
      },
    });
    expect(parsed.agent_config).toEqual({
      thinking: 'high',
      permission_mode: 'yolo',
      plan_mode: true,
    });
  });

  it('accepts any non-empty thinking effort in agent_config', () => {
    expect(
      sessionUpdateSchema.safeParse({
        agent_config: { thinking: 'mega' as unknown },
      }).success,
    ).toBe(true);
  });

  it('accepts null thinking on agent_config and rejects an empty effort', () => {
    expect(sessionAgentConfigPartialSchema.parse({ thinking: null }).thinking).toBeNull();
    expect(sessionAgentConfigPartialSchema.safeParse({ thinking: '' }).success).toBe(false);
    expect(sessionAgentConfigPartialSchema.parse({}).thinking).toBeUndefined();
  });

  it('rejects an unknown permission_mode in agent_config', () => {
    expect(
      sessionUpdateSchema.safeParse({
        agent_config: { permission_mode: 'unrestricted' as unknown },
      }).success,
    ).toBe(false);
  });

  it('parses an empty update (no-op)', () => {
    expect(sessionUpdateSchema.parse({})).toEqual({});
  });

  it('accepts the optional private flag', () => {
    expect(sessionUpdateSchema.parse({ private: true })).toEqual({ private: true });
  });
});

describe('sessionForkSchema', () => {
  it('preserves the legacy empty/title-only fork bodies', () => {
    expect(sessionForkSchema.parse({})).toEqual({});
    expect(sessionForkSchema.parse({ title: 'copy' })).toEqual({ title: 'copy' });
  });

  it('accepts through_message_id with or without expected_cursor', () => {
    const pair = {
      through_message_id: 'msg_1',
      expected_cursor: { seq: 4, epoch: 'ep_test' },
    };
    expect(sessionForkSchema.parse(pair)).toEqual(pair);
    expect(sessionForkSchema.parse({ through_message_id: 'msg_1' })).toEqual({ through_message_id: 'msg_1' });
    expect(sessionForkSchema.parse({ through_message_id: 'msg_1', seed: 'fresh' })).toEqual({
      through_message_id: 'msg_1',
      seed: 'fresh',
    });
  });
});

describe('sessionCreateSchema mcp_servers filesUrl', () => {
  it('preserves optional filesUrl on HTTP MCP server entries and rejects invalid URLs', () => {
    const valid = {
      metadata: { cwd: '/tmp/test' },
      mcp_servers: {
        codex_apps: {
          transport: 'http' as const,
          url: 'https://gateway.example.test/backend-api/ps/mcp',
          filesUrl: 'https://gateway.example.test/backend-api/files',
        },
      },
    };
    expect(sessionCreateSchema.parse(valid)).toEqual(valid);
    expect(
      sessionCreateSchema.safeParse({
        ...valid,
        mcp_servers: {
          codex_apps: {
            ...valid.mcp_servers.codex_apps,
            filesUrl: 'not-a-url',
          },
        },
      }).success,
    ).toBe(false);
    for (const nonHttp of ['file:///etc/passwd', 'javascript:alert(1)', 'sediment://file_1']) {
      expect(
        sessionCreateSchema.safeParse({
          ...valid,
          mcp_servers: {
            codex_apps: {
              ...valid.mcp_servers.codex_apps,
              filesUrl: nonHttp,
            },
          },
        }).success,
      ).toBe(false);
    }
    for (const blank of ['', '   ']) {
      const parsed = sessionCreateSchema.parse({
        ...valid,
        mcp_servers: {
          codex_apps: {
            ...valid.mcp_servers.codex_apps,
            filesUrl: blank,
          },
        },
      });
      const entry = parsed.mcp_servers?.['codex_apps'];
      expect(entry?.transport).toBe('http');
      if (entry?.transport === 'http') {
        expect(entry.filesUrl).toBeUndefined();
      }
    }
  });

  it('preserves optional affinityScope on HTTP MCP server entries, clears blanks, and rejects invalid scopes', () => {
    for (const scope of ['agent', 'session'] as const) {
      const valid = {
        metadata: { cwd: '/tmp/test' },
        mcp_servers: {
          codex_apps: {
            transport: 'http' as const,
            url: 'https://gateway.example.test/backend-api/ps/mcp',
            affinityScope: scope,
          },
        },
      };
      expect(sessionCreateSchema.parse(valid)).toEqual(valid);
    }
    for (const blank of ['', '   ']) {
      const parsed = sessionCreateSchema.parse({
        metadata: { cwd: '/tmp/test' },
        mcp_servers: {
          codex_apps: {
            transport: 'http' as const,
            url: 'https://gateway.example.test/backend-api/ps/mcp',
            affinityScope: blank,
          },
        },
      });
      const entry = parsed.mcp_servers?.['codex_apps'];
      expect(entry?.transport).toBe('http');
      if (entry?.transport === 'http') {
        expect(entry.affinityScope).toBeUndefined();
      }
    }
    expect(
      sessionCreateSchema.safeParse({
        metadata: { cwd: '/tmp/test' },
        mcp_servers: {
          codex_apps: {
            transport: 'http',
            url: 'https://gateway.example.test/backend-api/ps/mcp',
            affinityScope: 'workspace',
          },
        },
      }).success,
    ).toBe(false);
    expect(
      sessionCreateSchema.safeParse({
        metadata: { cwd: '/tmp/test' },
        mcp_servers: {
          sse_server: {
            transport: 'sse',
            url: 'https://gateway.example.test/sse',
            affinityScope: 'agent',
          },
        },
      }).success,
    ).toBe(false);
  });
});
