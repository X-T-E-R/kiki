import { z } from 'zod';

function loopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d+){3}$/.test(hostname);
}

const gatewayUrl = z.string().refine((value) => {
  if (!URL.canParse(value) || /[?#\\\s]/.test(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && (url.protocol === 'https:' || (url.protocol === 'http:' && loopback(url.hostname)));
}, 'Expected HTTPS or a loopback HTTP gateway without credentials, query or fragment');

function validAuthTarget(value: { auth: string; baseUrl: string }): boolean {
  return value.auth === 'key' || (URL.canParse(value.baseUrl) && loopback(new URL(value.baseUrl).hostname));
}

const revision = z.string().trim().min(1);
const credential = z.string().regex(/^[!-~]+$/);
const bindingSchema = z.discriminatedUnion('auth', [
  z.object({ baseUrl: gatewayUrl, revision, auth: z.literal('key'), key: credential }).strict(),
  z.object({ baseUrl: gatewayUrl, revision, auth: z.literal('attribution'), key: credential }).strict(),
  z.object({ baseUrl: gatewayUrl, revision, auth: z.literal('anonymous') }).strict(),
]).refine(validAuthTarget, 'Anonymous and attribution modes require loopback');

export type PluginLlmBinding = Readonly<z.infer<typeof bindingSchema>>;

/** Store the entire return value in one secret setting. Input is the user-entered URL. */
export function encodeLlmBinding(input: PluginLlmBinding): string {
  const parsed = bindingSchema.safeParse(input);
  if (!parsed.success) throw new Error('Invalid gateway binding');
  const url = new URL(parsed.data.baseUrl);
  const baseUrl = url.href.replace(/\/+$/, '').replace(/\/v1$/, '').replace(/\/+$/, '');
  return JSON.stringify({ ...parsed.data, baseUrl });
}

/** Decoding never strips a second version segment from a reverse proxy prefix. */
export function decodeLlmBinding(value: unknown): PluginLlmBinding {
  if (typeof value !== 'string') throw new Error('Missing gateway binding');
  let raw: unknown;
  try { raw = JSON.parse(value); } catch { throw new Error('Invalid gateway binding'); }
  const parsed = bindingSchema.safeParse(raw);
  if (!parsed.success || parsed.data.baseUrl.endsWith('/') || new URL(parsed.data.baseUrl).href.replace(/\/$/, '') !== parsed.data.baseUrl) {
    throw new Error('Invalid gateway binding');
  }
  return parsed.data;
}

export function inspectLlmBinding(value: unknown) {
  if (value === undefined || value === null) return { configured: false } as const;
  const { baseUrl, auth } = decodeLlmBinding(value);
  return { configured: true, baseUrl, auth } as const;
}

/** A reference to the credential in bindingSetting, never the credential itself. */
export const pluginLlmTargetSchema = z.object({
  baseUrl: gatewayUrl,
  revision,
  auth: z.enum(['key', 'attribution', 'anonymous']),
  sessionHeader: z.string().regex(/^x-(?!kiki-)[a-z0-9-]+-session$/i).optional(),
}).strict().refine(validAuthTarget, 'Anonymous and attribution modes require loopback');
export type PluginLlmTarget = Readonly<z.infer<typeof pluginLlmTargetSchema>>;
