import { z } from 'zod';

const StringRecordSchema = z.record(z.string(), z.string());

export const MAX_MCP_TIMEOUT_MS = 2_147_483_647;
export const McpTimeoutMsSchema = z.number().int().min(1).max(MAX_MCP_TIMEOUT_MS);

const McpServerCommonFields = {
  enabled: z.boolean().optional(),
  startupTimeoutMs: McpTimeoutMsSchema.optional(),
  toolTimeoutMs: McpTimeoutMsSchema.optional(),
  enabledTools: z.array(z.string()).optional(),
  disabledTools: z.array(z.string()).optional(),
} as const;

export const McpServerStdioConfigSchema = z.object({
  transport: z.literal('stdio'),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: StringRecordSchema.optional(),
  cwd: z.string().optional(),
  executor: z.enum(['local', 'kaos']).optional(),
  runtime_id: z.string().min(1).optional(),
  ...McpServerCommonFields,
});

export type McpServerStdioConfig = z.infer<typeof McpServerStdioConfigSchema>;

export const McpServerHttpConfigSchema = z.object({
  transport: z.literal('http'),
  url: z.string().url(),
  headers: StringRecordSchema.optional(),
  auth: z.literal('oauth').optional(),
  bearerTokenEnvVar: z.string().min(1).optional(),
  ...McpServerCommonFields,
});

export type McpServerHttpConfig = z.infer<typeof McpServerHttpConfigSchema>;

export const McpServerSseConfigSchema = z.object({
  transport: z.literal('sse'),
  url: z.string().url(),
  headers: StringRecordSchema.optional(),
  auth: z.literal('oauth').optional(),
  bearerTokenEnvVar: z.string().min(1).optional(),
  ...McpServerCommonFields,
});

export type McpServerSseConfig = z.infer<typeof McpServerSseConfigSchema>;
export type McpRemoteServerConfig = McpServerHttpConfig | McpServerSseConfig;

const McpServerConfigDiscriminatedSchema = z.discriminatedUnion('transport', [
  McpServerStdioConfigSchema,
  McpServerHttpConfigSchema,
  McpServerSseConfigSchema,
]);

const MCP_TYPE_TRANSPORT_MAP: Readonly<Record<string, 'stdio' | 'http' | 'sse'>> = {
  stdio: 'stdio',
  http: 'http',
  'streamable-http': 'http',
  streamablehttp: 'http',
  streamable_http: 'http',
  sse: 'sse',
};

/**
 * Normalizes cross-harness MCP entry spellings before validation: a string
 * `type` is lowercased and mapped onto `transport` (unknown values pass
 * through verbatim so the union rejects them explicitly instead of guessing),
 * and a boolean `disabled` fills a missing `enabled`. Existing `transport`
 * always wins over `type`; unknown harness keys are left in place and stripped
 * by the object schemas rather than rejected.
 */
export function normalizeMcpServerEntry(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  let out = obj;
  if (!('transport' in out) && typeof out['type'] === 'string') {
    const mapped = MCP_TYPE_TRANSPORT_MAP[out['type'].toLowerCase()];
    out = { ...out, transport: mapped ?? out['type'] };
  }
  if (!('transport' in out) && typeof out['command'] === 'string') {
    out = { ...out, transport: 'stdio' };
  } else if (!('transport' in out) && typeof out['url'] === 'string') {
    out = { ...out, transport: 'http' };
  }
  if (out['enabled'] === undefined && typeof out['disabled'] === 'boolean') {
    out = { ...out, enabled: !out['disabled'] };
  }
  return out;
}

export const McpServerConfigSchema = z.preprocess(
  (raw) => normalizeMcpServerEntry(raw),
  McpServerConfigDiscriminatedSchema,
);

export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export function describeMcpSchemaError(error: z.ZodError): string {
  return error.issues.map(({ path, code }) => `${path.join('.') || 'server'}: ${code}`).join('; ');
}


