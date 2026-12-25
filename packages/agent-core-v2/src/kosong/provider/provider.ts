import type { LocalOriginalOAuthSourceRef } from '@kiki/oauth';
import type { DecisionProtocol, NativeToolsConfig } from '@kiki/protocol';

import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { Event, IWaitUntil } from '#/_base/event';
import type { RequestIdentityPolicy } from '#/kosong/requestIdentity/requestIdentityPolicy';
import type { ImagePolicyConfig } from '#/kosong/provider/providerImagePolicy';
import type { GenerationParameters } from '#/kosong/contract/generationParameters';
import {
  DEFAULT_PROVIDER_TRUST_TIER,
  PROVIDER_TRUST_TIERS,
  type ProviderTrustTier,
} from '#/kosong/provider/trustTier';
import type {
  AnthropicMessageThreadsLayer,
  ProviderTransportDefaults,
  RequestCompressionLayer,
  ResponsesWebSocketLayer,
} from '#/kosong/provider/requestCompression';

export { DEFAULT_PROVIDER_TRUST_TIER, PROVIDER_TRUST_TIERS };
export type {
  AnthropicMessageThreadsLayer,
  ProviderTransportDefaults,
  ProviderTrustTier,
  RequestCompressionLayer,
  ResponsesWebSocketLayer,
};

export type ProviderType = string;

export const ENV_MODEL_PROVIDER_KEY = '__kimi_env__';

export interface OAuthRef {
  storage: 'file' | 'keyring';
  key: string;
  oauthHost?: string;
  source?: LocalOriginalOAuthSourceRef;
}

export type ModelSource = 'static' | 'discover' | 'oauth-catalog';

export interface ProviderDecisionCapability {
  model?: string;
  endpoint?: string;
}

export type ProviderDecisionConfig = Partial<Record<DecisionProtocol, ProviderDecisionCapability>>;

export interface ProviderConfig {
  modelSource?: ModelSource;
  enabled?: boolean;
  trustTier?: ProviderTrustTier;

  baseUrl?: string;
  decisionEndpoint?: string;
  decision?: ProviderDecisionConfig;
  customHeaders?: Record<string, string>;
  modelHintHeader?: string;
  defaultModel?: string;
  defaults?: GenerationParameters;
  requestIdentity?: RequestIdentityPolicy;
  requestCompression?: RequestCompressionLayer;
  responsesWebSocket?: ResponsesWebSocketLayer;
  anthropicMessageThreads?: AnthropicMessageThreadsLayer;
  images?: ImagePolicyConfig;
  nativeTools?: NativeToolsConfig;

  type?: ProviderType;
  apiKey?: string;
  apiKeyEnv?: string;
  credentialId?: string;
  oauth?: OAuthRef;
  env?: Record<string, string>;
  source?: Record<string, unknown>;
}

export type ProvidersSection = Record<string, ProviderConfig>;

export interface ProvidersChangedEvent {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

export interface DefaultProviderChangedEvent {
  readonly id: string | undefined;
}

export interface IProviderService {
  readonly _serviceBrand: undefined;

  readonly ready: Promise<void>;
  readonly onDidChangeProviders: Event<ProvidersChangedEvent & IWaitUntil>;
  readonly onDidChangeDefaultProvider: Event<DefaultProviderChangedEvent & IWaitUntil>;
  get(name: string): ProviderConfig | undefined;
  list(): Readonly<Record<string, ProviderConfig>>;
  getDefaultProvider(): string | undefined;
  set(name: string, config: ProviderConfig): Promise<void>;
  delete(name: string): Promise<void>;
  loadAll(providers: ProvidersSection, defaultProvider: string | undefined): void;
  replaceAll(providers: ProvidersSection): Promise<void>;
  setDefaultProvider(id: string | undefined): Promise<void>;
  transportDefaults(): ProviderTransportDefaults;
  setTransportDefaults(defaults: ProviderTransportDefaults): void;
  readonly onDidChangeTransportDefaults: Event<void>;
}

export const IProviderService: ServiceIdentifier<IProviderService> =
  createDecorator<IProviderService>('providerService');
