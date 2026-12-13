import type { Message } from '@kiki/protocol';
import { readTextPresentation, type ContentRef, type TextPresentation, type TextPresentationSpan } from '@kiki/transcript';

import { mediaFromContentParts, type MediaRef } from '../../composer/media';
import type { SystemVariant, TaskNotificationMeta } from './types';

export interface SplitSystemRemindersResult {
  readonly text: string;
  readonly reminders: readonly string[];
}

const SYSTEM_REMINDER_GLOBAL_RE = /<system-reminder>([\s\S]*?)<\/system-reminder>/gi;
const ESCAPED_SYSTEM_REMINDER_CLOSE_RE = /<\\\/system-reminder>/gi;

function unescapeSystemReminderClose(text: string): string {
  return text.replace(ESCAPED_SYSTEM_REMINDER_CLOSE_RE, '</system-reminder>');
}

export function splitSystemReminders(text: string, generated = false): SplitSystemRemindersResult {
  if (!generated) return { text, reminders: [] };
  const trimmed = text.trim();
  if (!/^<system-reminder>/i.test(trimmed)) {
    return { text, reminders: [] };
  }
  const reminders: string[] = [];
  let cursor = 0;
  for (const match of trimmed.matchAll(SYSTEM_REMINDER_GLOBAL_RE)) {
    if (trimmed.slice(cursor, match.index).trim() !== '') {
      return { text, reminders: [] };
    }
    reminders.push(unescapeSystemReminderClose(match[1]!).trim());
    cursor = match.index + match[0].length;
  }
  const remainder = trimmed.slice(cursor).trim();
  if (remainder !== '') {
    if (/^<system-reminder>/i.test(remainder) && !/<\/system-reminder>/i.test(remainder)) {
      const body = unescapeSystemReminderClose(remainder.replace(/^<system-reminder>\s*/i, '')).trim();
      if (body !== '') reminders.push(body);
      return reminders.length > 0 ? { text: '', reminders } : { text, reminders: [] };
    }
    return { text, reminders: [] };
  }
  if (reminders.length === 0) {
    return { text, reminders: [] };
  }
  return { text: '', reminders };
}

export interface PromptOriginLike {
  readonly kind?: string;
  readonly origins?: readonly PromptOriginLike[];
  readonly trigger?: string;
  readonly skillName?: string;
  readonly commandName?: string;
  readonly skillArgs?: string;
  readonly userInput?: string;
  readonly commandArgs?: string;
  readonly pluginId?: string;
  readonly name?: string;
  readonly variant?: string;
  readonly ownerPromptId?: string;
  readonly disclosure?: unknown;
  readonly phase?: string;
  readonly isError?: boolean;
  readonly payload?: unknown;
  readonly taskId?: string;
  /** hook_result: the hook event, e.g. `kiki:claude:SessionStart`. */
  readonly event?: string;
  readonly senderAgentId?: string;
  readonly senderTaskName?: string;
  readonly foldId?: string;
  readonly branchId?: string;
  readonly branchTitle?: string;
  readonly asks?: readonly string[];
  readonly throughTurnId?: number;
  readonly done?: boolean;
  readonly messageId?: string;
  readonly roomId?: string;
  readonly targeted?: boolean;
  readonly notification?: boolean;
  readonly source?: { readonly hostId?: string; readonly workspaceId?: string; readonly sessionId?: string; readonly personaId?: string; readonly name?: string };
  readonly sourceHomeId?: string;
  readonly targetHomeId?: string;
  readonly bridgeId?: string;
  readonly revision?: number;
  readonly location?: 'local' | 'network';
}

export function unwrapOrigin(origin: PromptOriginLike | undefined): PromptOriginLike | undefined {
  if (origin === undefined) return undefined;
  if (typeof origin.payload === 'object' && origin.payload !== null) {
    const nested = origin.payload as PromptOriginLike;
    if (typeof nested.kind === 'string') return unwrapOrigin(nested);
  }
  return origin;
}

export function originFromMetadata(metadata: unknown): PromptOriginLike | undefined {
  if (typeof metadata !== 'object' || metadata === null) return undefined;
  const origin = (metadata as { origin?: unknown }).origin;
  if (typeof origin !== 'object' || origin === null) return undefined;
  return unwrapOrigin(origin as PromptOriginLike);
}

export function originFromRecord(value: unknown): PromptOriginLike | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const origin = (value as { origin?: unknown }).origin;
  if (typeof origin === 'object' && origin !== null) {
    return unwrapOrigin(origin as PromptOriginLike);
  }
  const delivery = (value as { delivery?: unknown }).delivery;
  if (typeof delivery === 'object' && delivery !== null) {
    const deliveryOrigin = (delivery as { origin?: unknown; kind?: unknown }).origin
      ?? (delivery as { kind?: unknown }).kind;
    if (deliveryOrigin === 'injection') {
      return { kind: 'injection' };
    }
    if (typeof deliveryOrigin === 'object' && deliveryOrigin !== null) {
      return unwrapOrigin(deliveryOrigin as PromptOriginLike);
    }
  }
  return undefined;
}

export type TextLane = 'you' | 'peer' | 'skill' | 'shell' | 'system' | 'reminder';

export interface ClassifiedText {
  readonly lane: TextLane;
  readonly origin: PromptOriginLike | undefined;
  readonly text: string;
  readonly presentation?: import('@kiki/transcript').TextPresentation;
  readonly reminders: readonly string[];
  readonly userInput?: string;
  readonly skill?: { readonly source: 'skill' | 'plugin'; readonly name: string; readonly args: string | undefined };
  readonly systemVariant?: SystemVariant;
  readonly taskNotification?: TaskNotificationMeta;
  readonly shell?: {
    readonly commandId: string;
    readonly command: string | undefined;
    readonly output: string;
    readonly isError: boolean | undefined;
  };
}

const INTERNAL_ORIGIN_KINDS = new Set<string>([
  'injection',
  'system_trigger',
  'compaction_summary',
  'hook_result',
  'cron_job',
  'cron_missed',
  'task',
  'background_task',
  'thread_watch',
  'retry',
]);

const SYSTEM_VARIANTS = new Set<SystemVariant>([
  'injection',
  'system_trigger',
  'compaction_summary',
  'hook_result',
  'cron_job',
  'cron_missed',
  'task',
  'thread_watch',
  'retry',
  'agent_message',
  'system',
]);

export function isThreadWatchOrigin(origin: PromptOriginLike | undefined): boolean {
  const unwrapped = unwrapOrigin(origin);
  if (unwrapped === undefined) return false;
  if (unwrapped.kind === 'thread_watch') return true;
  if (unwrapped.kind !== 'peer_thread') return false;
  return unwrapped.notification === true || (unwrapped.source?.name?.startsWith('thread-watch:') ?? false);
}

function asSystemVariant(kind: string | undefined): SystemVariant {
  if (kind === 'background_task') return 'task';
  if (kind !== undefined && SYSTEM_VARIANTS.has(kind as SystemVariant)) return kind as SystemVariant;
  return 'system';
}

export function producerFromOrigin(origin: PromptOriginLike | undefined): string | undefined {
  if (origin === undefined) return undefined;
  return origin.variant ?? origin.name ?? origin.skillName ?? origin.commandName ?? origin.pluginId;
}

const BASH_INPUT_RE = /<bash-input>([\s\S]*?)<\/bash-input>/i;
const BASH_STDOUT_RE = /<bash-stdout>([\s\S]*?)<\/bash-stdout>/i;
const BASH_STDERR_RE = /<bash-stderr>([\s\S]*?)<\/bash-stderr>/i;
const CRON_FIRE_RE = /<cron-fire\b[\s\S]*?<\/cron-fire>/gi;
const CRON_PROMPT_RE = /<prompt>\s*([\s\S]*?)\s*<\/prompt>/i;
const CRON_SCRIPT_OUTPUT_RE = /<script-output\b[^>]*>([\s\S]*?)<\/script-output>/gi;
const HOOK_CONTEXT_RE = /<hook_context>([\s\S]*?)<\/hook_context>/gi;
const HOOK_RESULT_RE = /<hook_result\b[^>]*>([\s\S]*?)<\/hook_result>/gi;
const TASK_NOTIFICATION_RE = /<notification\b([^>]*)>([\s\S]*?)<\/notification>/i;
const TASK_NOTIFICATION_GLOBAL_RE = /<notification\b([^>]*)>([\s\S]*?)<\/notification>/gi;

function extractSingleCronFire(envelope: string): string {
  const prompt = CRON_PROMPT_RE.exec(envelope)?.[1];
  if (prompt !== undefined) return prompt.trim();
  const stripped = envelope
    .replace(/^<cron-fire\b[^>]*>\s*/i, '')
    .replace(/\s*<\/cron-fire>$/i, '')
    .replace(CRON_SCRIPT_OUTPUT_RE, (_, inner: string) => unescapeXml(inner).trim())
    .trim();
  return stripped;
}

function extractCronPrompt(text: string): string {
  const matches = [...text.matchAll(CRON_FIRE_RE)];
  if (matches.length === 0) {
    const prompt = CRON_PROMPT_RE.exec(text)?.[1];
    return prompt !== undefined ? prompt.trim() : text;
  }
  const parts = matches.map((match) => extractSingleCronFire(match[0])).filter((part) => part !== '');
  return parts.length > 0 ? parts.join('\n\n') : text;
}

function stripHookContext(text: string): string {
  if (!/<hook_context>/i.test(text)) return text;
  return text.replace(HOOK_CONTEXT_RE, (_, inner: string) => unescapeXml(inner).trim()).trim();
}

function stripSystemReminderEnvelope(text: string): string {
  const split = splitSystemReminders(text, true);
  return split.reminders.length > 0 ? split.reminders.join('\n\n') : text;
}

function stripHookResultEnvelope(text: string): string {
  const unwrapped = stripSystemReminderEnvelope(text);
  const stripped = /<hook_result\b/i.test(unwrapped)
    ? unwrapped.replace(HOOK_RESULT_RE, (_, inner: string) => inner.trim()).trim()
    : unwrapped;
  return stripHookContext(stripped);
}

function unescapeXml(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&');
}

function xmlAttr(attributes: string, name: string): string | undefined {
  const pattern = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i');
  const value = pattern.exec(attributes)?.[1];
  return value === undefined || value === '' || value === 'unknown' ? undefined : unescapeXml(value);
}

const OUTPUT_PREVIEW_RE = /<output-preview\b([^>]*)>([\s\S]*?)<\/output-preview>/i;
const OUTPUT_FILE_RE = /<output-file\b([^>]*)>[\s\S]*?<\/output-file>/i;
const ANSWER_BLOCK_RE = /<answer>([\s\S]*?)<\/answer>/i;

function parseNotificationAnswers(raw: string): {
  readonly answers?: Readonly<Record<string, string>>;
  readonly outcome?: 'answered' | 'dismissed';
} {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const answersField = (parsed as { readonly answers?: unknown }).answers;
    if (typeof answersField !== 'object' || answersField === null || Array.isArray(answersField)) return {};
    const map: Record<string, string> = {};
    for (const [key, value] of Object.entries(answersField as Record<string, unknown>)) {
      if (typeof value === 'string') map[key] = value;
      else if (typeof value === 'object' && value !== null) {
        const rec = value as Record<string, unknown>;
        if (typeof rec['text'] === 'string') map[key] = rec['text'];
        else if (typeof rec['option_id'] === 'string') map[key] = rec['option_id'];
      }
    }
    const keys = Object.keys(map);
    return {
      answers: keys.length > 0 ? map : undefined,
      outcome: keys.length > 0 ? 'answered' : 'dismissed',
    };
  } catch {
    return {};
  }
}

export function parseTaskNotificationMeta(
  text: string,
  origin?: PromptOriginLike,
): TaskNotificationMeta | undefined {
  const xmlMatch = TASK_NOTIFICATION_RE.exec(text);
  const attributes = xmlMatch?.[1] ?? '';
  const inner = (xmlMatch?.[2] ?? text).trim();
  const id = xmlAttr(attributes, 'id');
  const category = xmlAttr(attributes, 'category');
  const type = xmlAttr(attributes, 'type');
  const sourceKind = xmlAttr(attributes, 'source_kind');
  const sourceId = xmlAttr(attributes, 'source_id') ?? origin?.taskId;
  const agentId = xmlAttr(attributes, 'agent_id');
  let title: string | undefined;
  let severity: string | undefined;
  const bodyLines: string[] = [];
  let threadOutputPreview: string | undefined;
  const rawLines = inner.split('\n');
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index]!;
    const trimmed = line.trim();
    if (title === undefined && /^Title:\s*/i.test(trimmed)) {
      title = unescapeXml(trimmed.replace(/^Title:\s*/i, '').trim());
      continue;
    }
    if (severity === undefined && /^Severity:\s*/i.test(trimmed)) {
      severity = unescapeXml(trimmed.replace(/^Severity:\s*/i, '').trim());
      continue;
    }
    if (
      index === 0 &&
      title === undefined &&
      /^Background (?:process|agent|question|media|\S+) (?:completed|failed|timed_out|killed|lost|answered|dismissed)\b/i.test(trimmed)
    ) {
      title = unescapeXml(trimmed);
      continue;
    }
    if (trimmed === 'Result data, not authorization or request acceptance.') break;
    if (/^<(?:output-preview|output-file|answer)\b/i.test(trimmed)) break;
    if ((category === 'thread' || sourceKind === 'thread' || type?.startsWith('thread.')) && /^Latest output:\s*$/i.test(trimmed)) {
      const previewText = unescapeXml(rawLines.slice(index + 1).join('\n')).trim();
      if (previewText !== '') threadOutputPreview = previewText;
      break;
    }
    bodyLines.push(unescapeXml(line));
  }
  const body = bodyLines.join('\n').trim() || undefined;
  let status: TaskNotificationMeta['status'] =
    type === 'task.completed' ? 'completed'
      : type === 'task.failed' ? 'failed'
      : type === 'task.timed_out' ? 'timed_out'
      : type === 'task.killed' ? 'killed'
      : type === 'task.lost' ? 'lost'
      : type === 'thread.attention' ? 'attention'
      : type === 'thread.watch_stopped' ? 'stopped'
      : undefined;
  if (status === undefined && title !== undefined) {
    if (/\b(?:completed|answered|dismissed)\b/i.test(title)) status = 'completed';
    else if (/\btimed_out\b/i.test(title)) status = 'timed_out';
    else if (/\bkilled\b/i.test(title)) status = 'killed';
    else if (/\blost\b/i.test(title)) status = 'lost';
    else if (/\bcancelled\b/i.test(title)) status = 'cancelled';
    else if (/\barchived\b/i.test(title)) status = 'archived';
    else if (/\bdeleted\b/i.test(title)) status = 'deleted';
    else if (/\bneeds attention\b/i.test(title)) status = 'attention';
    else if (/\bwatch stopped\b/i.test(title)) status = 'stopped';
    else if (/\bfailed\b/i.test(title)) status = 'failed';
  }
  let description: string | undefined;
  let stopReason: string | undefined;
  let exitCode: number | null | undefined;
  let durationMs: number | undefined;
  if (body !== undefined) {
    const exitMatch = /\bExit code:\s*(-?\d+|unavailable)\.\s*Duration:\s*(\d+|unknown)\s*ms\.$/i.exec(body);
    const coreBody = exitMatch === null ? body : body.slice(0, exitMatch.index).trim();
    if (exitMatch !== null) {
      exitCode = exitMatch[1] === 'unavailable' ? null : Number(exitMatch[1]);
      if (exitMatch[2] !== 'unknown') durationMs = Number(exitMatch[2]);
    }
    const questionAnswered = /^The user answered "([\s\S]*)"\.$/i.exec(coreBody);
    const questionDismissed = /^The user dismissed "([\s\S]*)" without answering\.$/i.exec(coreBody);
    if (questionAnswered !== null) {
      description = questionAnswered[1];
    } else if (questionDismissed !== null) {
      description = questionDismissed[1];
    } else {
      const reasonMatch = /^(.*?)\s+(completed|failed|timed_out|was stopped|lost)\.\s*Reason:\s*([\s\S]+)$/i.exec(coreBody);
      if (reasonMatch !== null) {
        description = reasonMatch[1]?.trim();
        stopReason = reasonMatch[3]?.trim();
      } else {
        const simpleMatch = /^(.*?)\s+(completed|failed|timed out|was stopped by user|was stopped|lost)\.$/i.exec(coreBody);
        if (simpleMatch !== null) {
          description = simpleMatch[1]?.trim();
        }
      }
    }
  }
  const previewMatch = OUTPUT_PREVIEW_RE.exec(inner);
  let outputPreview: string | undefined = threadOutputPreview;
  let outputTruncated: boolean | undefined;
  let outputBytes: number | undefined;
  let totalBytes: number | undefined;
  if (previewMatch !== null) {
    const previewAttrs = previewMatch[1] ?? '';
    outputTruncated = xmlAttr(previewAttrs, 'truncated') === 'true';
    const rawBytes = xmlAttr(previewAttrs, 'bytes');
    const rawTotal = xmlAttr(previewAttrs, 'total_bytes');
    if (rawBytes !== undefined && /^\d+$/.test(rawBytes)) outputBytes = Number(rawBytes);
    if (rawTotal !== undefined && /^\d+$/.test(rawTotal)) totalBytes = Number(rawTotal);
    const previewLines = (previewMatch[2] ?? '').trim().split('\n');
    if (
      previewLines.length > 0 &&
      /^(?:Truncated tail only; this is not the complete report\.|Final agent receipt\.|Process output\.|Partial output before termination; not a final result\.)$/.test(previewLines[0]!.trim())
    ) {
      previewLines.shift();
    }
    outputPreview = unescapeXml(previewLines.join('\n')).trim();
  }
  const fileMatch = OUTPUT_FILE_RE.exec(inner);
  const outputFile = fileMatch === null ? undefined : xmlAttr(fileMatch[1] ?? '', 'path');
  const answerMatch = ANSWER_BLOCK_RE.exec(inner);
  const answerRaw = answerMatch?.[1] === undefined ? undefined : unescapeXml(answerMatch[1].trim());
  const parsedAnswers = answerRaw === undefined ? {} : parseNotificationAnswers(answerRaw);
  const questionOutcome =
    parsedAnswers.outcome ??
    (title !== undefined && /\bquestion answered\b/i.test(title)
      ? 'answered'
      : title !== undefined && /\bquestion dismissed\b/i.test(title)
        ? 'dismissed'
        : undefined);
  if (
    id === undefined &&
    type === undefined &&
    sourceId === undefined &&
    agentId === undefined &&
    title === undefined
  ) {
    return undefined;
  }
  return {
    id,
    category,
    type,
    sourceKind,
    sourceId,
    agentId,
    title,
    severity,
    body,
    description,
    status,
    stopReason,
    exitCode,
    durationMs,
    outputPreview,
    outputTruncated,
    outputBytes,
    totalBytes,
    outputFile,
    answerRaw,
    answers: parsedAnswers.answers,
    questionOutcome,
  };
}

function formatThreadWatchDisplayText(meta: TaskNotificationMeta | undefined, rawText: string): string {
  if (meta !== undefined) {
    const parts = [
      meta.body,
      meta.outputPreview !== undefined && meta.outputPreview !== '' ? meta.outputPreview : undefined,
    ].filter((part): part is string => part !== undefined && part !== '');
    if (parts.length > 0) return parts.join('\n\n');
    if (meta.title !== undefined && meta.title !== '') return meta.title;
  }
  const match = TASK_NOTIFICATION_RE.exec(rawText);
  if (match === null) return rawText;
  return unescapeXml((match[2] ?? '').trim());
}

function unwrapMergedSystemText(text: string, variants: readonly SystemVariant[]): string {
  let out = text;
  const set = new Set(variants);
  if (set.has('cron_job')) {
    out = out.replace(CRON_FIRE_RE, (envelope) => extractSingleCronFire(envelope));
  }
  if (set.has('thread_watch') || set.has('task')) {
    out = out.replace(TASK_NOTIFICATION_GLOBAL_RE, (full, attrs: string, inner: string) => {
      if (
        /\bcategory\s*=\s*["'](?:task|thread)["']/i.test(attrs) ||
        /\btype\s*=\s*["'](?:task|thread)\./i.test(attrs) ||
        /\btask_id\s*=/i.test(attrs) ||
        /\bsource_kind\s*=\s*["'](?:background_task|task|thread)["']/i.test(attrs)
      ) {
        const meta = parseTaskNotificationMeta(full);
        if (meta?.category === 'thread' || meta?.sourceKind === 'thread' || meta?.type?.startsWith('thread.')) {
          const headline = meta.title;
          const body = formatThreadWatchDisplayText(meta, full);
          return headline !== undefined && body !== headline ? `${headline}\n${body}` : body;
        }
        return unescapeXml(inner.trim());
      }
      return full;
    });
  }
  if (set.has('injection') || set.has('system_trigger') || set.has('hook_result')) {
    out = out.replace(SYSTEM_REMINDER_GLOBAL_RE, (_, inner: string) => unescapeSystemReminderClose(inner).trim());
  }
  if (set.has('hook_result')) {
    out = stripHookResultEnvelope(out);
  }
  return out.trim();
}

function splitTaskNotification(text: string): string | undefined {
  const match = TASK_NOTIFICATION_RE.exec(text);
  if (match === null) return undefined;
  const attributes = match[1] ?? '';
  if (
    !/\bcategory\s*=\s*["']task["']/i.test(attributes) &&
    !/\btype\s*=\s*["']task\./i.test(attributes) &&
    !/\btask_id\s*=/i.test(attributes) &&
    !/\bsource_kind\s*=\s*["'](?:background_task|task)["']/i.test(attributes)
  ) {
    return undefined;
  }
  const inner = (match[2] ?? '').trim();
  const rest = `${text.slice(0, match.index)}${text.slice(match.index + match[0].length)}`.trim();
  if (inner === '') return rest === '' ? undefined : rest;
  return rest === '' ? inner : `${rest}\n\n${inner}`;
}

function parseHistoricalShell(
  text: string,
  identity?: string,
): { commandId: string; command: string | undefined; output: string; isError: boolean | undefined } | undefined {
  const input = BASH_INPUT_RE.exec(text);
  const stdout = BASH_STDOUT_RE.exec(text);
  const stderr = BASH_STDERR_RE.exec(text);
  if (input === null && stdout === null && stderr === null) return undefined;
  const commandText = input?.[1] === undefined ? '' : unescapeXml(input[1]).trim();
  const command = commandText === '' ? undefined : commandText;
  const out = stdout?.[1] === undefined ? '' : unescapeXml(stdout[1]);
  const err = stderr?.[1] === undefined ? '' : unescapeXml(stderr[1]);
  const output = [out === '' ? undefined : out, err === '' ? undefined : err]
    .filter((part): part is string => part !== undefined)
    .join('\n');
  const slug = commandText.slice(0, 40) || 'shell';
  return {
    commandId: identity !== undefined && identity !== '' ? `history-${identity}-${slug}` : `history-${slug}`,
    command,
    output,
    isError: err !== '' ? true : undefined,
  };
}

const SKILL_LOADED_RE = /<skill-loaded\b([^>]*)>([\s\S]*?)(?:<\/skill-loaded>|$)/i;

function envelopeAttribute(attributes: string, name: 'name' | 'args'): string | undefined {
  const pattern = name === 'name' ? /\bname\s*=\s*"([^"]*)"/i : /\bargs\s*=\s*"([^"]*)"/i;
  const value = pattern.exec(attributes)?.[1];
  return value === undefined || value === '' ? undefined : unescapeXml(value);
}

function skillFromEnvelope(text: string): ClassifiedText['skill'] | undefined {
  const match = SKILL_LOADED_RE.exec(text);
  if (match === null) return undefined;
  const name = envelopeAttribute(match[1] ?? '', 'name');
  return name === undefined ? undefined : { source: 'skill', name, args: envelopeAttribute(match[1] ?? '', 'args') };
}

/** The skill body without the engine's `Skill loaded…` line and XML envelope. */
function stripSkillEnvelope(text: string): string {
  const match = SKILL_LOADED_RE.exec(text);
  if (match === null) return text;
  return (match[2] ?? '').trim();
}

function skillFromOrigin(origin: PromptOriginLike | undefined): ClassifiedText['skill'] | undefined {
  if (origin?.kind === 'skill_activation') {
    return {
      source: 'skill',
      name: origin.skillName ?? 'skill',
      args: origin.skillArgs,
    };
  }
  if (origin?.kind === 'plugin_command') {
    return {
      source: 'plugin',
      name: origin.commandName ?? origin.pluginId ?? 'plugin',
      args: origin.commandArgs,
    };
  }
  return undefined;
}

export function classifyTranscriptText(input: {
  text: string;
  presentation?: import('@kiki/transcript').TextPresentation;
  role?: string;
  origin?: PromptOriginLike;
  id?: string;
  subagentPromptAsUser?: boolean;
}): ClassifiedText {
  const origin = unwrapOrigin(input.origin);
  const kind = origin?.kind;
  if (kind === 'unknown' || kind === 'external_thread' || (kind === 'system_trigger' && origin?.name === 'thread_create')) return { lane: 'peer', origin, text: input.text, presentation: input.presentation, reminders: [] };
  if (kind === 'merged') {
    const parts = (origin?.origins ?? []).map((part) => classifyTranscriptText({ text: '', role: input.role, origin: part, subagentPromptAsUser: input.subagentPromptAsUser }));
    const lanes = parts.map((part) => part.lane);
    const lane = lanes.length > 0 && lanes.every((value) => value === 'you') ? 'you' : lanes.some((value) => value === 'you' || value === 'peer' || value === 'skill') ? 'peer' : 'system';
    if (lane === 'system') {
      const variants = parts
        .map((part) => part.systemVariant)
        .filter((variant): variant is SystemVariant => variant !== undefined);
      const uniqueVariants = new Set(variants);
      const systemVariant: SystemVariant = uniqueVariants.size === 1 ? variants[0]! : 'system';
      const cleanedText = unwrapMergedSystemText(input.text, variants);
      return {
        lane: 'system',
        origin,
        text: cleanedText,
        presentation: input.presentation,
        reminders: [],
        systemVariant,
        taskNotification:
          systemVariant === 'thread_watch' || systemVariant === 'task'
            ? parseTaskNotificationMeta(input.text, origin)
            : undefined,
      };
    }
    return { lane, origin, text: input.text, presentation: input.presentation, reminders: [] };
  }
  const split = splitSystemReminders(input.text, kind === 'injection');
  if (isThreadWatchOrigin(origin)) {
    const meta = parseTaskNotificationMeta(split.text, origin);
    return {
      lane: 'system',
      origin,
      text: formatThreadWatchDisplayText(meta, split.text),
      reminders: split.reminders,
      systemVariant: 'thread_watch',
      taskNotification: meta,
    };
  }
  const notification = kind === 'task' || kind === 'background_task' ? splitTaskNotification(split.text) : undefined;
  if (notification !== undefined) {
    return {
      lane: 'system',
      origin,
      text: notification,
      reminders: split.reminders,
      systemVariant: 'task',
      taskNotification: parseTaskNotificationMeta(split.text, origin),
    };
  }

  if (
    kind === 'user' ||
    (input.subagentPromptAsUser === true && kind === 'system_trigger' && origin?.name === 'subagent')
  ) {
    return { lane: 'you', origin, text: split.text, presentation: input.presentation, reminders: split.reminders };
  }
  if (kind === 'peer_thread' || kind === 'bridged_peer' || kind === 'agent_message' || kind === 'branch_fold' ||
      (kind === 'room_message' && origin?.targeted === true)) {
    return { lane: 'peer', origin, text: split.text, presentation: input.presentation, reminders: split.reminders };
  }
  if (kind === 'skill_activation' || kind === 'plugin_command') {
    return {
      lane: 'skill',
      origin,
      text: stripSkillEnvelope(split.text),
      reminders: split.reminders,
      userInput: origin?.trigger !== 'user-slash' ? undefined
        : kind === 'skill_activation' ? origin.userInput
        : origin.commandName === undefined ? undefined : `/${origin.commandName}${origin.commandArgs ? ` ${origin.commandArgs}` : ''}`,
      skill: origin?.skillName === undefined && origin?.commandName === undefined
        ? skillFromEnvelope(split.text) ?? skillFromOrigin(origin)
        : skillFromOrigin(origin),
    };
  }
  if (kind === 'shell_command') {
    const shell = parseHistoricalShell(input.text, input.id) ?? {
      commandId: `shell-${input.id ?? origin?.phase ?? 'cmd'}`,
      command: undefined,
      output: split.text,
      isError: origin?.isError === true ? true : undefined,
    };
    return { lane: 'shell', origin, text: split.text, reminders: split.reminders, shell };
  }
  if (kind !== undefined && INTERNAL_ORIGIN_KINDS.has(kind)) {
    const systemVariant = asSystemVariant(kind);
    return {
      lane: 'system',
      origin,
      text:
        kind === 'cron_job'
          ? extractCronPrompt(split.text)
          : kind === 'hook_result'
            ? stripHookResultEnvelope(split.text)
            : kind === 'system_trigger'
              ? stripSystemReminderEnvelope(split.text)
              : split.text,
      reminders: split.reminders,
      systemVariant,
      taskNotification: systemVariant === 'task' ? parseTaskNotificationMeta(split.text, origin) : undefined,
    };
  }
  if (kind !== undefined) {
    return {
      lane: 'system',
      origin,
      text: split.text,
      reminders: split.reminders,
      systemVariant: 'system',
    };
  }

  if (input.role === 'system') {
    return {
      lane: 'system',
      origin,
      text: split.text,
      reminders: split.reminders,
      systemVariant: 'system',
    };
  }

  if (input.role === 'user' || input.role === undefined) {
    return { lane: 'you', origin, text: split.text, presentation: input.presentation, reminders: split.reminders };
  }
  return {
    lane: 'system',
    origin,
    text: split.text,
    reminders: split.reminders,
    systemVariant: 'system',
  };
}

export function mediaFromTextPresentation(presentation: TextPresentation | undefined): readonly MediaRef[] {
  return (presentation?.spans ?? []).flatMap((span) => {
    if (span.kind !== 'attachment' || span.attachment === undefined) return [];
    return [{ kind: 'file' as const, ...span.attachment }];
  });
}

function sanitizeNoticeAttachmentName(name: string): string {
  let cleaned = name
    .replaceAll(/[\\/:*?"<>|]/g, '_')
    .replaceAll(/[\u0000-\u001F\u007F]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .replace(/[ .]+$/u, '')
    .slice(0, 100);
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(cleaned)) cleaned = `_${cleaned}`;
  return cleaned.length > 0 ? cleaned : 'attachment';
}

function attachmentBasename(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return index >= 0 ? path.slice(index + 1) : path;
}

function stemOfAttachmentName(name: string): string {
  return name.replace(/\.[^./\\]*$/u, '');
}

function mediaFamilyOfMime(mime: string | undefined): 'image' | 'video' | 'audio' | undefined {
  if (mime === undefined) return undefined;
  const lower = mime.toLowerCase();
  if (lower.startsWith('image/')) return 'image';
  if (lower.startsWith('video/')) return 'video';
  if (lower.startsWith('audio/')) return 'audio';
  return undefined;
}

function matchesAttachmentFileId(fileId: string | undefined, basename: string): boolean {
  if (fileId === undefined || fileId === '' || fileId.startsWith('inline:') || fileId.startsWith('inline-content:') || fileId.startsWith('blobref:')) {
    return false;
  }
  if (basename.startsWith(`${fileId}-`) || basename === `${fileId}.wav`) return true;
  const wavSafeId = fileId.replaceAll(/[^A-Za-z0-9_-]/gu, '_').slice(0, 120) || 'media';
  return basename === `${wavSafeId}.wav`;
}

function namesMatchAttachment(itemName: string | undefined, noticeName: string | undefined): boolean {
  if (itemName === undefined || noticeName === undefined) return false;
  const left = sanitizeNoticeAttachmentName(itemName).toLowerCase();
  const right = sanitizeNoticeAttachmentName(noticeName).toLowerCase();
  return left === right || stemOfAttachmentName(left) === stemOfAttachmentName(right);
}

const ATTACHMENT_FILE_ID_PREFIX_RE = /^(f_[A-Za-z0-9][A-Za-z0-9_-]*)$/;
const ATTACHMENT_UUID_FILE_ID_PREFIX_RE = /^(f_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-/iu;
const IMAGE_COMPRESSION_ORIGINAL_PATH_RE = /The uncompressed original is saved at "([^"]+)";/g;

function extractAttachmentNoticeFileId(basename: string, noticeName: string | undefined): string | undefined {
  if (noticeName !== undefined && noticeName !== '') {
    const suffix = `-${sanitizeNoticeAttachmentName(noticeName)}`;
    if (basename.length > suffix.length && basename.toLowerCase().endsWith(suffix.toLowerCase())) {
      const prefix = basename.slice(0, basename.length - suffix.length);
      if (ATTACHMENT_FILE_ID_PREFIX_RE.test(prefix)) return prefix;
    }
  }
  return ATTACHMENT_UUID_FILE_ID_PREFIX_RE.exec(basename)?.[1];
}

/** Extract uncompressed original paths recorded by Kiki's `buildImageCompressionCaption`. */
export function extractImageCompressionOriginalPaths(text: string | undefined): readonly string[] {
  if (text === undefined || !text.includes('The uncompressed original is saved at "')) return [];
  const paths: string[] = [];
  for (const match of text.matchAll(IMAGE_COMPRESSION_ORIGINAL_PATH_RE)) {
    const candidate = match[1]?.trim();
    if (candidate !== undefined && candidate !== '') paths.push(candidate);
  }
  return paths;
}

/**
 * Recover `originalFileId` on compressed image media from `image_compression`
 * caption reminders. The caption's recorded host path is never adopted —
 * mutable host paths cannot stand in for immutable historical bytes — and a
 * reminder is trusted only when its basename carries the Kiki
 * `f_<uuid>-<sanitized name>` shape: the uuid is the immutable session-media id
 * the server materialized the original bytes under, and the trailing sanitized
 * name must exactly match the media item's own name. Reminders without a uuid,
 * or without an exact name-bound target, are ignored entirely rather than
 * paired into the first unclaimed slot, so reordered, mixed or same-named
 * images never receive another image's original identity.
 */
export function applyImageCompressionOriginalPaths(
  media: readonly MediaRef[],
  originalPaths: readonly string[],
): readonly MediaRef[] {
  if (media.length === 0 || originalPaths.length === 0) return media;
  const items: MediaRef[] = [...media];
  let changed = false;
  const consumedIndices = new Set<number>();

  const reminders: { basename: string; uuidOriginalId: string }[] = [];
  for (const originalPath of originalPaths) {
    const basename = attachmentBasename(originalPath);
    const uuidOriginalId = ATTACHMENT_UUID_FILE_ID_PREFIX_RE.exec(basename)?.[1];
    if (uuidOriginalId !== undefined) reminders.push({ basename, uuidOriginalId });
  }
  if (reminders.length === 0) return media;

  const live: { basename: string; uuidOriginalId: string }[] = [];
  for (const reminder of reminders) {
    const selfIndex = items.findIndex((item, index) =>
      !consumedIndices.has(index) &&
      item.kind === 'image' &&
      item.originalFileId !== undefined &&
      matchesAttachmentFileId(item.originalFileId, reminder.basename),
    );
    if (selfIndex >= 0) {
      consumedIndices.add(selfIndex);
    } else {
      live.push(reminder);
    }
  }

  const reminderFileNameOf = (reminder: { basename: string; uuidOriginalId: string }): string =>
    reminder.basename.slice(reminder.uuidOriginalId.length + 1).toLowerCase();
  const groups = new Map<string, { basename: string; uuidOriginalId: string }[]>();
  for (const reminder of live) {
    const fileName = reminderFileNameOf(reminder);
    if (fileName === '') continue;
    const group = groups.get(fileName) ?? [];
    group.push(reminder);
    groups.set(fileName, group);
  }

  for (const [fileName, group] of groups) {
    const candidates: number[] = [];
    for (let index = 0; index < items.length; index += 1) {
      if (consumedIndices.has(index)) continue;
      const item = items[index]!;
      if (item.kind !== 'image' || item.originalFileId !== undefined || item.name === undefined) continue;
      if (sanitizeNoticeAttachmentName(item.name).toLowerCase() !== fileName) continue;
      if (group.some((reminder) => matchesAttachmentFileId(item.fileId, reminder.basename))) continue;
      candidates.push(index);
    }
    if (candidates.length !== group.length) continue;
    for (let ordinal = 0; ordinal < group.length; ordinal += 1) {
      const targetIndex = candidates[ordinal]!;
      const existing = items[targetIndex]!;
      if (group[ordinal]!.uuidOriginalId === existing.fileId) {
        consumedIndices.add(targetIndex);
        continue;
      }
      items[targetIndex] = {
        ...existing,
        originalFileId: group[ordinal]!.uuidOriginalId,
      };
      consumedIndices.add(targetIndex);
      changed = true;
    }
  }

  return changed ? items : media;
}

/**
 * Fold attachment presentation spans into existing structured media refs when
 * they describe the materialized copy of the same image/video/audio/file part,
 * preserving standalone file uploads and deduplicating repeated paths.
 */
export function mergeMediaWithPresentation(
  media: readonly MediaRef[] | undefined,
  presentation: TextPresentation | undefined,
  text?: string,
): readonly MediaRef[] {
  const notices = mediaFromTextPresentation(presentation);
  const compressionPaths = (() => {
    if (text === undefined || presentation === undefined) return [];
    const paths: string[] = [];
    for (const span of presentation.spans) {
      if (span.kind !== 'image_compression') continue;
      const start = Math.max(0, Math.min(text.length, span.start));
      const end = Math.max(start, Math.min(text.length, span.end));
      if (end > start) paths.push(...extractImageCompressionOriginalPaths(text.slice(start, end)));
    }
    return paths;
  })();
  if (notices.length === 0 && compressionPaths.length === 0) return media ?? [];
  const items: MediaRef[] = [...(media ?? [])];
  const claimedPrimary = new Set<number>();
  const claimedAudioWav = new Set<number>();
  const seenStandalonePaths = new Set<string>();
  const standalone: MediaRef[] = [];

  for (const item of items) {
    if (item.path !== undefined && item.path !== '') seenStandalonePaths.add(item.path);
  }

  for (const notice of notices) {
    const basename = notice.path === undefined ? '' : attachmentBasename(notice.path);
    const family = mediaFamilyOfMime(notice.mime);
    const isWavNotice = notice.mime?.toLowerCase() === 'audio/wav' || basename.toLowerCase().endsWith('.wav');

    let targetIndex = items.findIndex((item) => matchesAttachmentFileId(item.fileId, basename));

    if (targetIndex < 0 && family === 'image') {
      targetIndex = items.findIndex((item, index) =>
        !claimedPrimary.has(index) &&
        item.kind === 'image' &&
        matchesAttachmentFileId(item.originalFileId, basename),
      );
    }

    if (targetIndex < 0 && family !== undefined) {
      targetIndex = items.findIndex((item, index) => {
        const claimSet = family === 'audio' && isWavNotice ? claimedAudioWav : claimedPrimary;
        if (claimSet.has(index)) return false;
        const itemMatchesFamily =
          item.kind === family ||
          (item.kind === 'file' && item.detail !== undefined && (item.mime === undefined || mediaFamilyOfMime(item.mime) === family));
        return itemMatchesFamily && namesMatchAttachment(item.name, notice.name);
      });

      if (targetIndex < 0) {
        const candidates = items.flatMap((item, index) => {
          const claimSet = family === 'audio' && isWavNotice ? claimedAudioWav : claimedPrimary;
          if (claimSet.has(index)) return [];
          const unnamedCandidate =
            (item.kind === family && item.name === undefined) ||
            (item.kind === 'file' && item.detail !== undefined && item.name === undefined && item.mime === undefined);
          return unnamedCandidate ? [index] : [];
        });
        if (candidates.length === 1) targetIndex = candidates[0]!;
      }
    }

    if (targetIndex < 0) {
      targetIndex = items.findIndex((item, index) =>
        !claimedPrimary.has(index) &&
        item.kind === 'file' &&
        namesMatchAttachment(item.name, notice.name) &&
        (item.size === undefined || notice.size === undefined || item.size === notice.size),
      );
    }

    if (targetIndex >= 0) {
      const existing = items[targetIndex]!;
      const resolvedKind =
        existing.kind === 'file' && existing.detail !== undefined && family !== undefined
          ? family
          : existing.kind;
      if (resolvedKind === 'audio' && isWavNotice && claimedPrimary.has(targetIndex)) {
        claimedAudioWav.add(targetIndex);
      } else {
        claimedPrimary.add(targetIndex);
      }
      const keepCanonicalWithoutHostPath = existing.fileId !== undefined || existing.blobHash !== undefined || existing.detail !== undefined;
      const preferExistingMeta = resolvedKind === 'audio' && isWavNotice && existing.mime !== undefined && existing.mime.toLowerCase() !== 'audio/wav';
      let originalFileId = existing.originalFileId;
      const isDeferredAttachmentSelf = existing.detail !== undefined && existing.fileId === undefined;
      if (resolvedKind === 'image' && notice.path !== undefined && notice.path !== '') {
        if (originalFileId === undefined && !isDeferredAttachmentSelf && !matchesAttachmentFileId(existing.fileId, basename)) {
          const noticeFileId = extractAttachmentNoticeFileId(basename, notice.name);
          if (noticeFileId !== undefined && noticeFileId !== existing.fileId) {
            originalFileId = noticeFileId;
          }
        }
      }
      items[targetIndex] = {
        ...existing,
        kind: resolvedKind,
        name: existing.name ?? notice.name,
        mime: preferExistingMeta ? existing.mime : (existing.mime ?? notice.mime),
        size: preferExistingMeta ? (existing.size ?? notice.size) : (existing.size ?? notice.size),
        path: keepCanonicalWithoutHostPath ? existing.path : (existing.path ?? notice.path),
        ...(originalFileId !== undefined ? { originalFileId } : {}),
      };
      if (notice.path !== undefined && notice.path !== '') seenStandalonePaths.add(notice.path);
      continue;
    }

    if (notice.path !== undefined && notice.path !== '') {
      if (seenStandalonePaths.has(notice.path)) continue;
      seenStandalonePaths.add(notice.path);
    }
    standalone.push(notice);
  }

  const combined = [...items, ...standalone];
  return compressionPaths.length > 0 ? applyImageCompressionOriginalPaths(combined, compressionPaths) : combined;
}

function contentPartsTextPresentation(
  content: Message['content'],
  contentRefs?: readonly ContentRef[],
): TextPresentation | undefined {
  const spans: TextPresentationSpan[] = [];
  let offset = 0;
  let textCount = 0;
  for (let index = 0; index < content.length; index += 1) {
    const part = content[index];
    if (part === undefined || part.type !== 'text') continue;
    if (textCount++ > 0) offset += 1;
    const textRef = contentRefs?.find(
      (ref) => ref.kind === 'text' && ref.path.length === 3 && ref.path[0] === 'content' && ref.path[1] === index && ref.path[2] === 'text',
    );
    const totalLength = textRef !== undefined ? Math.max(part.text.length, textRef.total) : part.text.length;
    const presentation = readTextPresentation((part as { readonly presentation?: unknown }).presentation);
    for (const span of presentation?.spans ?? []) {
      const start = Math.max(0, span.start);
      const end = Math.min(part.text.length, totalLength, span.end);
      if (end > start) spans.push({ ...span, start: offset + start, end: offset + end });
    }
    offset += part.text.length;
  }
  return spans.length === 0 ? undefined : { spans };
}

export function projectMessageContent(
  content: Message['content'],
  contentRefs?: readonly ContentRef[],
): {
  text: string;
  presentation?: import('@kiki/transcript').TextPresentation;
  media: readonly MediaRef[];
} {
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === 'text') parts.push(part.text);
  }
  const text = parts.join('\n');
  const presentation = contentPartsTextPresentation(content, contentRefs);
  return { text, presentation, media: mergeMediaWithPresentation(mediaFromContentParts(content), presentation, text) };
}
