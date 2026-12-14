export {
  ErrorCodes,
  isKimiErrorCode,
  KIMI_ERROR_INFO,
  type KimiErrorCode,
  type KimiErrorInfo,
} from './errors/codes';
export {
  isKimiError,
  KimiError,
  type KimiErrorOptions,
} from './errors/classes';
export {
  effectiveModelAlias,
  resolveModelAlias,
  type EffectiveModelAlias,
  type EffectiveModelAliasLike,
  type ResolvedModelAlias,
} from './config/model';
export {
  ensureKikiHome,
  resolveConfigPath,
  resolveKikiHome,
} from './config/path';
export {
  credentialsPathFor,
  mergeConfigCredentials,
} from './config/credentials';
export {
  normalizeWorkDir,
  sameWorkDir,
} from './work-dir';
export {
  buildDaemonFileUrl,
  buildMediaPathTag,
  isDaemonFileUrl,
} from '@kiki/agent-core-v2/agent/media/mediaRef';
export {
  buildImageCompressionCaption,
  extractImageCompressionCaptions,
  formatByteSize,
  type ImageCompressionCaptionExtraction,
  type ImageCompressionCaptionInput,
  type ImageVariantDescription,
} from '@kiki/agent-core-v2/agent/media/image-caption';
export {
  sessionMediaOriginalsDir,
} from '@kiki/agent-core-v2/agent/media/image-originals';
export {
  assertMailboxStartupReady,
  assertMailboxStartupReadySync,
} from '@kiki/agent-core-v2/persistence/backends/sqliteMailbox/startupReadiness';
