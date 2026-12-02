import type {
  CapabilityEnvelope,
  FetchRunSyncEnvelope,
  OperationContext,
  SearchRunSyncEnvelope,
} from '@nb-corp/nb-search';

import type {
  NbSearchConfigSourceStatus,
  NbSearchConfigWarning,
  NbSearchConfigurationView,
  NbSearchKeyUsageView,
  NbSearchProbeRequest,
  NbSearchProbeResult,
  NbSearchProviderMetadata,
} from '@kiki/protocol';

import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';

import type { NbSearchConfig } from './configSection';
import type { ManagedCredentialView } from './sourceStore';

export type NbSearchCapabilities = Omit<CapabilityEnvelope, 'providers'> & {
  providers: CapabilityEnvelope['providers'] & {
    metadata?: readonly NbSearchProviderMetadata[];
  };
  config_source?: NbSearchConfigSourceStatus;
  configuration?: NbSearchConfigurationView;
  inherited_configuration?: NbSearchConfigurationView;
  warnings?: readonly NbSearchConfigWarning[];
};

export interface NbSearchReadiness {
  readonly configured: boolean;
  readonly available: boolean;
  readonly selection?: string;
  readonly issues: readonly string[];
}

export interface NbSearchTestStatus {
  readonly revision: string;
  readonly search: NbSearchReadiness;
  readonly fetch: NbSearchReadiness;
}

export interface FetchFileIdentity { readonly dev: string; readonly ino: string }

export interface INbSearchService {
  captureFetchFileIdentity(path: string): Promise<FetchFileIdentity>;
  readonly _serviceBrand: undefined;

  search(query: string, context?: OperationContext, lane?: string): Promise<SearchRunSyncEnvelope>;
  search(input: import('@nb-corp/nb-search').SearchInput, context?: OperationContext): Promise<import('@nb-corp/nb-search').SearchEnvelope>;
  fetch(url: string, context?: OperationContext): Promise<FetchRunSyncEnvelope>;
  fetch(input: import('@nb-corp/nb-search').FetchInput, context?: OperationContext, admittedFile?: string, identity?: FetchFileIdentity): Promise<import('@nb-corp/nb-search').FetchEnvelope>;
  resolveFetchFile(input: import('@nb-corp/nb-search').FetchRunInput): Promise<string | undefined>;
  prepareToolDescriptions(): Promise<void>;
  toolDescription(tool: 'WebSearch' | 'FetchURL'): string;
  capabilities(context?: OperationContext): Promise<NbSearchCapabilities>;
  test(context?: OperationContext): Promise<NbSearchTestStatus>;
  probe(input: NbSearchProbeRequest, context?: OperationContext): Promise<NbSearchProbeResult>;
  quotaSources(): Promise<readonly { id: string; provider_id: string; enabled: boolean; revision: string; base_url?: string; balance_supported?: boolean }[]>;
  keyUsage(instanceId: string, refresh: boolean): Promise<NbSearchKeyUsageView>;
  validateConfiguration(config: NbSearchConfig, reuseLocalConfig: boolean): Promise<void>;
  readManagedCredential(instanceId: string, reveal: boolean): Promise<ManagedCredentialView>;
  writeManagedCredential(instanceId: string, value: string | null, expectedVersion: string, expectedBinding: string): Promise<ManagedCredentialView>;
}

export const INbSearchService: ServiceIdentifier<INbSearchService> =
  createDecorator<INbSearchService>('nbSearchService');
