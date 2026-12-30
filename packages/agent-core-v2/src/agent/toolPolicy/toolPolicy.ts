import { createDecorator } from '#/_base/di/instantiation';
import type { NativeToolDescriptor } from '#/kosong/protocol/nativeTools';
import type { ToolSource } from '#/tool/toolContract';

import type { ToolActivationPolicy } from './evaluate';

export interface IAgentToolPolicyService {
  readonly _serviceBrand: undefined;

  isToolActive(name: string, source?: ToolSource, computerActions?: readonly string[]): boolean;
  isToolActiveForDisclosure(name: string, source?: ToolSource): boolean;
  /**
   * Runs `evaluate` synchronously with one profile and capability-policy snapshot shared by every
   * activity check inside it. Nothing is retained after it returns; later checks read fresh state.
   */
  withSnapshot<T>(evaluate: () => T): T;
  /** Evaluates a prospective native subagent profile, not the caller's own identity. */
  isToolActiveForProfile(
    profile: ToolActivationPolicy,
    name: string,
    source?: ToolSource,
  ): boolean;
  setSessionDisabledTools(names: readonly string[]): Promise<void>;
  /** Evaluates whether a native server-side tool descriptor is admitted by this agent's policy layers. */
  isNativeToolAllowed?(descriptor: NativeToolDescriptor): boolean;
  /** Evaluates a native tool descriptor across all reachable capability effects, stripping disallowed optional effects when allowed ones remain. */
  admitNativeToolDescriptor(descriptor: NativeToolDescriptor): NativeToolDescriptor | undefined;
  /** Records local tool names suppressed by native tool local-policy rules for the current turn. */
  setNativeSuppressedLocalTools?(names: readonly string[]): void;
  /** Returns true when a local tool is currently suppressed by native tool coexistence policy. */
  isLocalToolSuppressedByNative?(name: string): boolean;
}

export const IAgentToolPolicyService =
  createDecorator<IAgentToolPolicyService>('agentToolPolicyService');

/** Runs `evaluate` inside the policy's shared snapshot; partial test doubles without one run it directly. */
export function withToolPolicySnapshot<T>(policy: IAgentToolPolicyService, evaluate: () => T): T {
  return typeof policy.withSnapshot === 'function' ? policy.withSnapshot(evaluate) : evaluate();
}
