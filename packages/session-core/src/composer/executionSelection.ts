import { executionSelectionSchema } from '@kiki/protocol/execution';
import type { ExecutionBinding, ExecutionOverrides, ExecutionSelection, NamedAgentProfile } from '@kiki/protocol';

export type ExecutionContextGroup = NonNullable<ExecutionOverrides['kiki_context']>[number];
export const NATIVE_EXECUTOR = 'native';

export function profileExecutor(profile: Pick<NamedAgentProfile, 'executor'>): string {
  const executor = profile.executor;
  return executor === undefined || executor === '' ? NATIVE_EXECUTOR : executor;
}

export function isNativeExecutor(executor: string | undefined): boolean {
  return executor === undefined || executor === '' || executor === NATIVE_EXECUTOR;
}

export interface ExecutionChoice {
  readonly executor: string;
  readonly profile: string | undefined;
  readonly profile_file?: string;
  readonly external_connection_id?: string;
  readonly external_connection_name?: string;
  readonly overrides: ExecutionOverrides | undefined;
}

export const NATIVE_CHOICE: ExecutionChoice = { executor: NATIVE_EXECUTOR, profile: undefined, profile_file: undefined, overrides: undefined };

export function executionChoice(selection: ExecutionSelection | undefined): ExecutionChoice {
  if (selection === undefined) return NATIVE_CHOICE;
  return { executor: selection.executor, profile: selection.profile, profile_file: selection.profile_file, overrides: selection.overrides };
}

export function profileFileLabel(path: string): string {
  const normalized = path.replaceAll('\\', '/').replace(/\/+$/, '');
  const name = normalized.slice(normalized.lastIndexOf('/') + 1);
  return name === '' ? path : name;
}

export function parseExecutionChoice(value: unknown): ExecutionChoice | undefined {
  if (typeof value === 'object' && value !== null && 'external_connection_id' in value) {
    const rec = value as Record<string, unknown>;
    if (typeof rec['external_connection_id'] === 'string') {
      return {
        executor: typeof rec['executor'] === 'string' ? rec['executor'] : 'external-client',
        profile: undefined,
        external_connection_id: rec['external_connection_id'],
        external_connection_name: typeof rec['external_connection_name'] === 'string' ? rec['external_connection_name'] : undefined,
        overrides: undefined,
      };
    }
  }
  const parsed = executionSelectionSchema.safeParse(value);
  return parsed.success ? executionChoice(parsed.data) : undefined;
}

export function readExecutionChoice(value: unknown): ExecutionChoice | undefined {
  return parseExecutionChoice(value);
}

export function executionSelectionOf(choice: ExecutionChoice): ExecutionSelection {
  return { executor: choice.executor, profile: choice.profile, profile_file: choice.profile_file, overrides: choice.overrides };
}

export function namesLegacyControl(choice: ExecutionChoice | undefined, control: 'model' | 'thinking' | 'permission_mode'): boolean {
  const overrides = choice?.overrides;
  return overrides !== undefined && Object.hasOwn(overrides, control);
}

/**
 * Native with a registered profile does not serialize `execution`. The model
 * picker still parks the chosen model and effort on `overrides`, and those
 * keys must not swallow the legacy fields — nothing else carries them.
 * A named permission stays withheld. Every published selection keeps ownership.
 */
function unpublishedNativeProfile(choice: ExecutionChoice | undefined): boolean {
  return choice !== undefined
    && choice.external_connection_id === undefined
    && isNativeExecutor(choice.executor)
    && choice.profile !== undefined;
}

export function sendsLegacyControl(choice: ExecutionChoice | undefined, control: 'model' | 'thinking' | 'permission_mode', touched: boolean): boolean {
  const parkedOnUnpublishedProfile = unpublishedNativeProfile(choice) && control !== 'permission_mode';
  if (namesLegacyControl(choice, control) && !parkedOnUnpublishedProfile) return false;
  if (touched) return true;
  return choice === undefined || isNativeExecutor(choice.executor) || choice.profile !== undefined;
}

function scheduleOnlyOverrides(value: ExecutionOverrides | undefined): boolean {
  if (value === undefined) return true;
  const rest: ExecutionOverrides = { ...value };
  delete rest.executor_instance;
  delete rest.executor_launch;
  return isEmptyOverrides(rest);
}

export function isBareExternalChoice(choice: ExecutionChoice | undefined): boolean {
  return choice !== undefined && !isNativeExecutor(choice.executor) && choice.profile === undefined
    && choice.profile_file === undefined && choice.external_connection_id === undefined && scheduleOnlyOverrides(choice.overrides);
}

export function sameExecutionChoice(left: ExecutionChoice | undefined, right: ExecutionChoice | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.executor === right.executor && left.profile === right.profile && left.profile_file === right.profile_file
    && left.external_connection_id === right.external_connection_id && sameOverrides(left.overrides, right.overrides);
}

function overridesExceptThinking(value: ExecutionOverrides | undefined): ExecutionOverrides | undefined {
  if (value === undefined || !Object.hasOwn(value, 'thinking')) return value;
  const rest: ExecutionOverrides = { ...value };
  delete rest.thinking;
  return rest;
}

/**
 * An effort capsule is not an engine switch. True only when executor, profile,
 * profile file, connection, and every override except thinking stay the same.
 * Equal choices and a missing current choice are not a change.
 */
export function isEffortOnlyExecutionChange(next: ExecutionChoice, current: ExecutionChoice | undefined): boolean {
  if (current === undefined) return false;
  if (next.executor !== current.executor || next.profile !== current.profile
    || next.profile_file !== current.profile_file
    || next.external_connection_id !== current.external_connection_id) return false;
  if (sameExecutionChoice(next, current)) return false;
  return sameOverrides(overridesExceptThinking(next.overrides), overridesExceptThinking(current.overrides));
}

function sameOverrides(left: ExecutionOverrides | undefined, right: ExecutionOverrides | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return isEmptyOverrides(left) && isEmptyOverrides(right);
  if (isEmptyOverrides(left) || isEmptyOverrides(right)) return isEmptyOverrides(left) && isEmptyOverrides(right);
  return left.model === right.model && left.thinking === right.thinking && left.permission_mode === right.permission_mode
    && left.allow_kiki_subagents === right.allow_kiki_subagents && sameContext(left.kiki_context, right.kiki_context)
    && sameJson(left.executor_instance, right.executor_instance) && sameJson(left.executor_launch, right.executor_launch);
}

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left === null || right === null) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

function isEmptyOverrides(value: ExecutionOverrides | undefined): boolean {
  return value === undefined || Object.values(value).every((entry) => entry === undefined);
}

function sameContext(left: readonly ExecutionContextGroup[] | null | undefined, right: readonly ExecutionContextGroup[] | null | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left === null || right === null) return false;
  return left.length === right.length && left.every((group, index) => group === right[index]);
}

export function boundExecutionChoice(binding: ExecutionBinding | undefined, fallbackProfile?: string): ExecutionChoice {
  if (binding !== undefined) return executionChoice(binding.selection);
  if (fallbackProfile !== undefined && fallbackProfile !== '') return { executor: NATIVE_EXECUTOR, profile: fallbackProfile, profile_file: undefined, overrides: undefined };
  return NATIVE_CHOICE;
}

export function profilesForExecutor(profiles: readonly NamedAgentProfile[], executor: string, pickable: (profile: NamedAgentProfile) => boolean): NamedAgentProfile[] {
  return profiles.filter((profile) => pickable(profile) && profileExecutor(profile) === executor);
}

export function profileMatchesExecutor(profile: NamedAgentProfile | undefined, executor: string): boolean {
  return profile === undefined || profileExecutor(profile) === executor;
}

export type ExecutionValueSource = ExecutionBinding['sources'][string];

export function executionSource(binding: ExecutionBinding | undefined, field: keyof ExecutionBinding['effective']): ExecutionValueSource | undefined {
  return binding?.sources[field];
}

export function overrideFor<K extends keyof ExecutionOverrides>(field: K, value: ExecutionOverrides[K] | undefined): Pick<ExecutionOverrides, K> | Record<string, never> {
  return value === undefined ? {} : { [field]: value } as Pick<ExecutionOverrides, K>;
}
