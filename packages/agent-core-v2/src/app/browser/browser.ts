import { createDecorator } from '#/_base/di/instantiation';
import type { MCPToolDefinition, MCPToolResult } from '#/mcpCore/types';
import type { BrowserConnectionInput, BrowserConnectionRecord, BrowserSourceId } from './browserConfig';
import type { BrowserErrorCode } from './errors';
import type { BrowserRequestContext } from './codexBrowser';

export interface BrowserFailure {
  readonly code: BrowserErrorCode;
  readonly reason?: 'feature_disabled' | 'connection_disabled' | 'not_allowed' | 'outcome_unknown';
}

export interface BrowserStatus {
  readonly browser: string;
  readonly state: 'idle' | 'connecting' | 'ready' | 'running' | 'stopping' | 'disconnected' | 'failed' | 'unconfirmed' | 'requires_action' | 'unsupported';
  readonly executionHost: string;
  readonly runtimeSession?: string;
  readonly generation: number;
  readonly checkedAt?: string;
  readonly driverVersion?: string;
  readonly error?: string;
  readonly failure?: BrowserFailure;
  readonly currentCall?: { readonly sessionId: string; readonly agentId: string; readonly tool: string; readonly tab?: string };
  readonly ownership?: 'managed-profile' | 'external-browser';
  readonly profilePath?: string;
}
export interface BrowserProfileEntry {
  readonly profileId: string;
  readonly label?: string;
  readonly isDefault?: boolean;
  readonly active?: boolean;
}
export type BrowserProfilesDiscovery = 'supported' | 'unsupported';
export interface BrowserProfilesResult {
  readonly browser: string;
  readonly executionHost: string;
  readonly profiles: readonly BrowserProfileEntry[];
  readonly configuredProfileId?: string;
  readonly boundProfileId?: string;
  readonly foregroundProfileId?: string;
  readonly discovery: BrowserProfilesDiscovery;
}
export interface BrowserTab {
  readonly tabId: string;
  readonly targetId: string;
  readonly title?: string;
  readonly url?: string;
  readonly active?: boolean;
  readonly label?: string;
  readonly spaceId?: string;
  readonly pageInstance?: string;
  readonly profileId?: string;
}
export interface BrowserCaller { readonly sessionId: string; readonly agentId: string }
export interface BrowserExpectedTarget {
  readonly sshHost?: string;
  readonly serverName?: string;
  readonly profileId?: string | null;
  readonly configuredProfileId?: string | null;
  readonly generation?: number;
  readonly spaceId?: string | null;
  readonly tab?: string | null;
  readonly pageInstance?: string | null;
}
export interface BrowserResolvedEgoTarget {
  readonly browser: string;
  readonly executionHost: string;
  readonly sshHost?: string;
  readonly serverName?: string;
  readonly configuredProfileId?: string;
  readonly effectiveProfileId?: string;
  readonly profileDiscovery: BrowserProfilesDiscovery;
  readonly profiles: readonly BrowserProfileEntry[];
  readonly generation: number;
  readonly boundSpaceId?: string;
  readonly boundSpaceName?: string;
}
export interface BrowserInvocation {
  readonly browser: string;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly tab?: string;
  readonly frame?: string;
  readonly profileId?: string;
  readonly selectedProfileId?: string;
  readonly resolvedProfileId?: string;
  readonly spaceId?: string;
  readonly pageInstance?: string;
  readonly caller: BrowserCaller;
  readonly requestContext?: BrowserRequestContext;
  readonly assertToolAllowed?: () => void;
  readonly generation?: number;
  readonly expectedTarget?: BrowserExpectedTarget;
}
export interface BrowserInvocationResult {
  readonly browser: string;
  readonly generation: number;
  readonly executionHost: string;
  readonly runtimeSession: string;
  readonly tab?: string;
  readonly frame?: string;
  readonly profileId?: string;
  readonly spaceId?: string;
  readonly pageInstance?: string;
  readonly result: MCPToolResult;
}
export interface IBrowserControlService {
  readonly _serviceBrand: undefined;
  list(): Promise<{ readonly connections: readonly (BrowserConnectionRecord & { readonly status: BrowserStatus })[]; readonly defaultBrowser?: string; readonly allowedBrowsers?: readonly string[]; readonly disabledSources?: readonly BrowserSourceId[] }>;
  /** Installed Ego Lite that is not saved yet. Does not launch the CLI or change config. */
  discover(): Promise<readonly (BrowserConnectionRecord & { readonly status: BrowserStatus })[]>;
  /** Check or connect the discovered Ego Lite CLI. Connect saves that one connection and leaves default, allowlist, and other sources unchanged. */
  probeDiscovered(connect: boolean, signal?: AbortSignal): Promise<BrowserStatus>;
  /** Read-only profile discovery for an unsaved discovered Ego Lite CLI. Does not save, connect, or create a Space. */
  probeDiscoveredProfiles?(signal?: AbortSignal): Promise<BrowserProfilesResult>;
  upsert(id: string, input: BrowserConnectionInput): Promise<BrowserConnectionRecord>;
  remove(id: string): Promise<void>;
  status(id: string): Promise<BrowserStatus>;
  check(id: string, signal?: AbortSignal, context?: BrowserRequestContext): Promise<BrowserStatus>;
  connect(id: string, signal?: AbortSignal, context?: BrowserRequestContext): Promise<BrowserStatus>;
  disconnect(id: string, signal?: AbortSignal): Promise<BrowserStatus>;
  /** Read-only browser profile discovery on the connection's real execution host without connecting or creating a Space. */
  profiles?(id: string, signal?: AbortSignal, context?: BrowserRequestContext): Promise<BrowserProfilesResult>;
  /** Read-only resolution of the concrete Ego Lite target (effective profile, generation, and existing space binding) without connecting or creating a Space. */
  resolveEgoTarget?(
    id: string,
    context?: Pick<BrowserRequestContext, 'caller' | 'sessionDir' | 'profileId' | 'selectedProfileId' | 'resolvedProfileId'>,
    signal?: AbortSignal,
    options?: { readonly skipProfileProbe?: boolean },
  ): Promise<BrowserResolvedEgoTarget>;
  catalog(id: string, signal?: AbortSignal): Promise<readonly MCPToolDefinition[]>;
  tabs(id: string, signal?: AbortSignal, context?: BrowserRequestContext): Promise<readonly BrowserTab[]>;
  invoke(input: BrowserInvocation, signal?: AbortSignal): Promise<BrowserInvocationResult>;
  endTurn(caller: BrowserCaller, turnId?: number): Promise<void>;
  releaseAgent?(caller: BrowserCaller, sessionDir?: string): Promise<void>;
}
export const IBrowserControlService = createDecorator<IBrowserControlService>('browserControlService');
