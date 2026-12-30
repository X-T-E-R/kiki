import { createDecorator } from '#/_base/di/instantiation';
import type { Event } from '#/_base/event';

export type PluginUsageOverride = 'inherit' | 'on' | 'off';
export interface PluginUsageSnapshot {
  readonly workspaceId: string;
  readonly sessionId?: string;
  readonly revision: number;
  readonly overrides: Readonly<Record<string, boolean>>;
  readonly applyState: 'applied' | 'pending' | 'failed';
  readonly errors: readonly string[];
}
export interface PluginUsageChange {
  readonly workspaceId: string;
  readonly sessionId?: string;
  readonly pluginId: string;
  readonly revision: number;
  waitUntil(work: Promise<unknown>): void;
}
export type PluginStateReader = (pluginId: string) => { allowed: boolean; globalEnabled: boolean; supersededBy?: string } | undefined;
export interface IPluginUsageService {
  readonly _serviceBrand: undefined;
  enabled(): boolean;
  read(workspaceId: string): Promise<PluginUsageSnapshot>;
  allows(workspaceId: string | undefined, pluginId: string, sessionId?: string): Promise<boolean>;
  registerPluginStateReader(reader: PluginStateReader): import('#/_base/di/lifecycle').IDisposable;
  readSession(workspaceId: string, sessionId: string): Promise<PluginUsageSnapshot>;
  applySession(snapshot: PluginUsageSnapshot, pluginId: string): Promise<PluginUsageSnapshot>;
  setEphemeralSession?(sessionId: string, state: { readonly revision: number; readonly overrides: Readonly<Record<string, boolean>> }): void;
  clearEphemeralSession?(sessionId: string): void;
  promoteEphemeralSession?(sessionId: string): Promise<void>;
  set(input: { workspaceId: string; pluginId: string; override: PluginUsageOverride }): Promise<PluginUsageSnapshot>;
  readonly onDidChange: Event<PluginUsageChange>;
  readonly onDidApply: Event<PluginUsageSnapshot>;
}
export const IPluginUsageService = createDecorator<IPluginUsageService>('pluginUsageService');
