import type { ContentPart } from '#/kosong/contract/message';

export const HOOK_EVENT_TYPES = [
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'PermissionResult',
  'UserPromptSubmit',
  'UserPromptQueued',
  'TurnStarted',
  'Stop',
  'StopFailure',
  'Interrupt',
  'SessionStart',
  'SessionEnd',
  'SessionHeartbeat',
  'SubagentStart',
  'SubagentStop',
  'TaskStarted',
  'PreCompact',
  'PostCompact',
  'Notification',
] as const;

export type HookEventType = (typeof HOOK_EVENT_TYPES)[number];

export interface HookDef {
  readonly pluginId?: string;
  readonly event: HookEventType;
  readonly matcher?: string;
  readonly command: string;
  readonly timeout?: number;
  readonly failClosed?: boolean;
  readonly cwd?: string;
  readonly env?: Record<string, string>;
}

export type HookFailureRecovery =
  | { readonly action: 'continue' | 'auto'; readonly userMessage: string }
  | { readonly action: 'retry' };

export interface HookResult {
  readonly action: 'allow' | 'block';
  readonly recovery?: HookFailureRecovery;
  readonly message?: string;
  readonly reason?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly structuredOutput?: boolean;
  readonly failClosed?: boolean;
  readonly cleanupError?: string;
  readonly hookId?: string;
  readonly pluginId?: string;
  readonly durationMs?: number;
}

export interface HookBlockDecision {
  readonly block: true;
  readonly reason: string;
}

export type HookMatcherValue = string | readonly ContentPart[];

export function compileHookMatcher(value: string): RegExp {
  return new RegExp(value);
}

export function isExplicitHookBlock(result: HookResult): boolean {
  if (result.action !== 'block') return false;
  if (result.timedOut === true) return false;
  return result.exitCode === 2 || (result.exitCode === 0 && result.structuredOutput === true);
}

export function isEffectiveHookBlock(result: HookResult): boolean {
  if (result.action !== 'block') return false;
  return isExplicitHookBlock(result) || result.failClosed === true;
}
