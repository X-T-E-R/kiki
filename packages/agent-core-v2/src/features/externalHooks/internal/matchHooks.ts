import { toErrorMessage } from '#/_base/errors/errorMessage';
import { camelToSnake } from '#/app/config/toml';
import type { IHostProcessService } from '#/os/interface/hostProcess';

import { runHook } from './runHook';
import {
  compileHookMatcher,
  isEffectiveHookBlock,
  isExplicitHookBlock,
  type HookBlockDecision,
  type HookDef,
  type HookMatcherValue,
  type HookResult,
} from './types';

import type { ExternalHooksRunnerTriggerArgs } from '../app/externalHooksRunner';

export { isEffectiveHookBlock, isExplicitHookBlock };

const DEFAULT_HOOK_TIMEOUT_SECONDS = 30;

export interface HookRunCallbacks {
  readonly onTriggered?: (event: string, target: string, count: number) => void;
  readonly onResolved?: (
    event: string,
    target: string,
    action: string,
    reason: string | undefined,
    durationMs: number,
  ) => void;
}

export interface IndexedHookDef {
  readonly hook: HookDef;
  readonly matcher?: RegExp;
}

export interface IndexedHookFailure {
  readonly hook: HookDef;
  readonly message: string;
}

export function indexHooks(
  hooks: readonly HookDef[],
  onInvalid?: (failure: IndexedHookFailure) => void,
): Map<string, IndexedHookDef[]> {
  const byEvent = new Map<string, IndexedHookDef[]>();
  for (const hook of hooks) {
    let matcher: RegExp | undefined;
    if (hook.matcher !== undefined && hook.matcher.length > 0) {
      try {
        matcher = compileHookMatcher(hook.matcher);
      } catch (error) {
        if (onInvalid === undefined) throw error;
        onInvalid({ hook, message: toErrorMessage(error) });
        continue;
      }
    }
    const entries = byEvent.get(hook.event) ?? [];
    entries.push({ hook, matcher });
    byEvent.set(hook.event, entries);
  }
  return byEvent;
}

export function filterMatchedIndexedHooks(
  entries: readonly IndexedHookDef[] | undefined,
  matcherValue: HookMatcherValue | undefined,
): IndexedHookDef[] {
  if (entries === undefined || entries.length === 0) return [];
  const value = matcherValueText(matcherValue);
  return entries.filter((indexed) => indexed.matcher === undefined || indexed.matcher.test(value));
}

export interface MatchedHooksExecutionOptions {
  readonly nodeCompileCacheDir?: string;
}

export async function runMatchedHooks(
  hostProcess: IHostProcessService,
  byEvent: ReadonlyMap<string, readonly IndexedHookDef[]>,
  event: string,
  args: ExternalHooksRunnerTriggerArgs,
  callbacks: HookRunCallbacks = {},
  executionOptions?: MatchedHooksExecutionOptions,
): Promise<HookResult[]> {
  const matcherValue = matcherValueText(args.matcherValue);
  const preMatched = filterMatchedIndexedHooks(byEvent.get(event), matcherValue);
  return runPreMatchedHooks(hostProcess, preMatched, event, args, callbacks, executionOptions, matcherValue);
}

/** Runs already-matched indexed hooks without re-running matcher regexes or rebuilding an event map. */
export async function runPreMatchedHooks(
  hostProcess: IHostProcessService,
  entries: readonly IndexedHookDef[],
  event: string,
  args: ExternalHooksRunnerTriggerArgs,
  callbacks: HookRunCallbacks = {},
  executionOptions?: MatchedHooksExecutionOptions,
  precomputedMatcherValue?: string,
): Promise<HookResult[]> {
  if (entries.length === 0) return [];
  const matcherValue = precomputedMatcherValue ?? matcherValueText(args.matcherValue);
  const matched: HookDef[] = [];
  const seen = new Map<string, number>();
  for (const { hook } of entries) {
    const key = (hook.cwd ?? '') + '\0' + hook.command;
    const existingIndex = seen.get(key);
    if (existingIndex !== undefined) {
      if (hook.failClosed === true && matched[existingIndex]!.failClosed !== true) {
        matched[existingIndex] = { ...matched[existingIndex]!, failClosed: true };
      }
      continue;
    }
    seen.set(key, matched.length);
    matched.push(hook);
  }
  if (matched.length === 0) return [];

  const directories = args.getDirectories?.();
  const cwd = directories?.cwd ?? args.cwd ?? '';
  const processCwd = directories?.processCwd ?? cwd;

  try {
    callbacks.onTriggered?.(event, matcherValue, matched.length);
  } catch {}

  const inputData = toHookInputData({
    hookEventName: event,
    sessionId: args.sessionId ?? '',
    cwd,
    ...args.inputData,
  });

  const startedAt = Date.now();
  const results = await Promise.all(
    matched.map((hook) =>
      runHook(hostProcess, hook.command, inputData, {
        timeout: hook.timeout ?? DEFAULT_HOOK_TIMEOUT_SECONDS,
        cwd: hook.cwd ?? (processCwd === '' ? undefined : processCwd),
        env: hook.env,
        signal: args.signal,
        failClosed: hook.failClosed,
        pluginId: hook.pluginId,
        nodeCompileCacheDir: executionOptions?.nodeCompileCacheDir,
      }),
    ),
  );

  const decision = blockDecision(event, results);
  try {
    callbacks.onResolved?.(
      event,
      matcherValue,
      decision === undefined ? 'allow' : decision.block ? 'block' : 'allow',
      decision?.reason,
      Date.now() - startedAt,
    );
  } catch {}

  return results;
}

export function blockDecision(
  event: string,
  results: readonly HookResult[],
): HookBlockDecision | undefined {
  const block = results.find(isEffectiveHookBlock);
  if (block === undefined) return undefined;
  const reason = block.reason?.trim();
  return {
    block: true,
    reason: reason === undefined || reason.length === 0 ? `Blocked by ${event} hook` : reason,
  };
}

function matcherValueText(value: HookMatcherValue | undefined): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  return value
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join(' ');
}

function toHookInputData(input: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    result[camelToSnake(key)] = value;
  }
  return result;
}
