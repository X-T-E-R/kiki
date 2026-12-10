export { resolveKikiHome } from './home';
export {
  DeviceCodeExpiredError,
  DeviceCodeTimeoutError,
  OAuthAccessDeniedError,
  OAuthConnectionError,
  OAuthError,
  OAuthUnauthorizedError,
  RetryableRefreshError,
} from './errors';

export type {
  DeviceAuthorization,
  DeviceHeaders,
  OAuthFlowConfig,
  OAuthStorageBackend,
  TokenInfo,
  TokenInfoWire,
} from './types';
export { tokenFromWire, tokenToWire } from './types';

export type { FileLockOptions, TokenStorage } from './storage';
export { FileTokenStorage, withFileLock } from './storage';

export type { DevicePollResult, RefreshOptions } from './oauth';
export { pollDeviceToken, refreshAccessToken, requestDeviceAuthorization } from './oauth';

export type { LoginOptions, OAuthManagerOptions, OAuthRefreshOutcome } from './oauth-manager';
export { OAuthManager, defaultRefreshThreshold, newInstanceId } from './oauth-manager';

export {
  assertKimiHostIdentity,
  createKimiDefaultHeaders,
  createKimiDeviceHeaders,
  createKimiDeviceId,
  createKimiUserAgent,
  KIMI_CODE_CUSTOM_HEADERS_ENV,
  KIMI_CODE_PLATFORM,
  parseKimiCodeCustomHeaders,
  readKimiDeviceId,
  replaceUserAgentProduct,
} from './identity';
export type { KimiHostIdentity, KimiIdentityOptions } from './identity';

export { KIMI_CODE_FLOW_CONFIG } from './constants';

export {
  KIMI_REGION_MARKER_FILENAME,
  KIMI_REGION_PROFILES,
  kimiCdnContentUrl,
  kimiRegionLoginHosts,
  kimiRegionProfile,
  kimiRegionSchema,
  resolveKimiRegion,
} from './region';
export type { KimiRegion, KimiRegionProfile, ResolveKimiRegionOptions } from './region';

export {
  applyManagedApiKeyProviderModels,
  applyManagedKimiCodeLogoutConfig,
  applyManagedKimiCodeConfig,
  clearManagedKimiCodeConfig,
  fetchManagedKimiCodeModels,
  kimiCodeEnvBaseUrl,
  kimiCodeEnvOAuthHost,
  KIMI_CODE_OAUTH_KEY,
  KIMI_CODE_PLATFORM_ID,
  KIMI_CODE_PROVIDER_NAME,
  ManagedKimiCodeModelsAuthError,
  provisionManagedKimiCodeConfig,
  resolveKimiCodeLoginAuth,
  resolveKimiCodeOAuthKey,
  resolveKimiCodeOAuthRef,
  resolveKimiCodeRuntimeAuth,
  toManagedModelAlias,
} from './managed-kimi-code';
export type {
  FetchManagedKimiCodeModelsOptions,
  ManagedKimiCodeApplyResult,
  ManagedKimiCodeCleanupResult,
  ManagedKimiCodeProtocol,
  ManagedKimiEnv,
  ManagedKimiLoginAuth,
  ManagedKimiCodeModelInfo,
  ManagedKimiCodeProvisionResult,
  ManagedKimiConfigAdapter,
  ManagedKimiConfigShape,
  ManagedKimiOAuthRef,
  ManagedKimiOAuthRefInput,
  ManagedKimiRuntimeAuth,
  ProvisionManagedKimiCodeConfigOptions,
} from './managed-kimi-code';

export {
  fetchManagedUserInfo,
  kimiCodeUserInfoUrl,
  managedUserInfoPhoneSchema,
  managedUserInfoResultSchema,
  managedUserInfoSchema,
  parseManagedUserInfoPayload,
} from './managed-userinfo';
export type {
  FetchManagedUserInfoError,
  FetchManagedUserInfoResult,
  ManagedUserInfo,
  ManagedUserInfoPhone,
  ManagedUserInfoResult,
} from './managed-userinfo';

export {
  fetchManagedUsage,
  formatDuration,
  isManagedKimiCode,
  isManagedKimiCodeBaseUrl,
  kimiCodeBaseUrl,
  kimiCodeUsageUrl,
  parseManagedUsagePayload,
} from './managed-usage';
export type {
  FetchManagedUsageError,
  FetchManagedUsageResult,
  ParsedManagedUsage,
  UsageRow,
  UsageWindow,
} from './managed-usage';

export { fetchChatTitle, kimiCodeToolsUrl } from './managed-tools';
export type {
  FetchChatTitleError,
  FetchChatTitleOk,
  FetchChatTitleResult,
} from './managed-tools';

export {
  applyOpenPlatformConfig,
  capabilitiesForModel,
  fetchOpenPlatformModels,
  filterModelsByPrefix,
  getOpenPlatformById,
  isOpenPlatformId,
  OPEN_PLATFORMS,
  OpenPlatformApiError,
  removeOpenPlatformConfig,
} from './open-platform';
export type {
  ApplyOpenPlatformResult,
  OpenPlatformDefinition,
} from './open-platform';

export {
  applyCustomRegistryEntries,
  applyCustomRegistryProvider,
  capabilitiesFromCustomEntry,
  CustomRegistryApiError,
  CUSTOM_REGISTRY_DEFAULT_CAPABILITIES,
  CUSTOM_REGISTRY_DEFAULT_MAX_CONTEXT,
  fetchCustomRegistry,
  removeCustomRegistryProvider,
} from './custom-registry';
export type {
  CustomRegistryModelEntry,
  CustomRegistryProviderEntry,
  CustomRegistryProviderType,
  CustomRegistrySource,
  FetchCustomRegistryOptions,
} from './custom-registry';

export { KimiOAuthToolkit, resolveKimiTokenStorageName } from './toolkit';
export type {
  AuthManagedUserInfoResult,
  AuthManagedUsageResult,
  AuthProviderStatus,
  AuthStatus,
  BearerTokenProvider,
  KimiOAuthLoginOptions,
  KimiOAuthLoginResult,
  KimiOAuthLogoutResult,
  KimiOAuthTokenRef,
  KimiOAuthToolkitOptions,
} from './toolkit';

export { resolveConfiguredProviderApiKey } from './provider-api-key';
export type { ProviderApiKeyConfig, ResolvedProviderApiKey } from './provider-api-key';
export { CODEX_MODELS_CACHE_MAX_BYTES, readCodexModelsCache } from './codex-models-cache';
export type { CodexModelsCache } from './codex-models-cache';
export { planManagedModelRefresh, refreshProviderModels } from './refreshProviderModels';
export { probeProviderModels } from './probeProviderModels';
export type { DraftProviderProbe, DraftProviderProbeResult } from './probeProviderModels';
export type {
  DiscoveredModel,
  DiscoveredProviderModels,
  ProviderChange,
  RefreshProviderHost,
  RefreshProviderOptions,
  RefreshProviderScope,
  RefreshResult,
} from './refreshProviderModels';

export {
  assertProviderCredential,
  assertProviderHeaders,
  isSensitiveProviderName,
  sanitizeProviderError,
  sanitizeProviderHeaders,
  sanitizeProviderUrl,
  validateProviderCredential,
  validateProviderHeader,
} from './provider-error';
export type {
  ProviderCredentialCheck,
  ProviderErrorSanitizeOptions,
  ProviderHeaderInput,
} from './provider-error';

export type { OAuthTokenTransactionOptions } from './oauth-token-transaction';
export { OAuthTokenTransaction } from './oauth-token-transaction';

export { createGrokBuildMethod, GROK_BUILD_METHOD, parseGrokBuildModels } from './grok-build';

export type {
  OAuthConnectionState,
  OAuthDeviceMethod,
  OAuthMethodDescriptor,
  OAuthMethodId,
  OAuthMethodModel,
  OAuthMethodProtocol,
} from './oauth-method-types';
export { decodeJwtPayload } from './oauth-method-types';
export {
  createOAuthDeviceMethod,
  isDeviceOAuthMethod,
  KIMI_CODE_METHOD,
  OAUTH_METHODS,
  OAuthDeviceMethods,
  oauthMethodById,
  oauthMethodFor,
} from './oauth-device-methods';
export type { OAuthDeviceMethodsOptions } from './oauth-device-methods';
export {
  createGitHubCopilotMethod,
  GITHUB_COPILOT_HEADERS,
  GITHUB_COPILOT_METHOD,
  githubCopilotBaseUrlFromToken,
  parseGitHubCopilotModels,
} from './github-copilot';
export {
  createOpenAICodexMethod,
  OPENAI_CODEX_METHOD,
  OPENAI_CODEX_MODELS,
  openaiCodexAccountId,
} from './openai-codex';
export {
  applyOAuthMethodConfig,
  clearOAuthMethodConfig,
  oauthMethodModelAlias,
} from './oauth-method-config';
export type {
  ApplyOAuthMethodConfigOptions,
  ApplyOAuthMethodConfigResult,
  ClearOAuthMethodConfigResult,
} from './oauth-method-config';

export { LocalOriginalOAuthError, LocalOriginalOAuthService } from './local-original';
export type { LocalOriginalOAuthOptions } from './local-original';
export { LocalOriginalOAuthBackendSchema, LocalOriginalOAuthProviderSchema, LocalOriginalOAuthSourceRefSchema } from './local-original-types';
export type { LocalOriginalOAuthBackend, LocalOriginalOAuthProbe, LocalOriginalOAuthProvider, LocalOriginalOAuthSourceRef, LocalOriginalOAuthState, OriginalOAuthKeyring, OriginalOAuthNative } from './local-original-types';

export { KimiOriginalOAuthService } from './kimi-original';
export type { KimiOriginalOAuthOptions } from './kimi-original';
export {
  registerKeyringBackend,
  unregisterKeyringBackend,
  getRegisteredKeyringBackend,
  inspectTokenStorage,
  resolveTokenStorage,
  resolveCredentialsStoreMode,
  probeKeyringBackend,
  probeKeyringBackendAsync,
  keyringServiceForCredentialsDir,
  OAuthStorageUnavailableError,
  KeyringTokenStorage,
} from './keyring-storage';
export type {
  AsyncKeyringEntry,
  KeyringApi,
  KeyringEntry,
  KeyringOperation,
  KeyringStorageObserver,
  RegisteredKeyringBackend,
  ResolveTokenStorageDeps,
  ResolveCredentialsStoreModeDeps,
  CredentialsStoreMode,
} from './keyring-storage';
