export { startServer } from './start';
export type { ServerHostIdentity, ServerStartOptions, ServerTurnSummary, RunningServer } from './start';
export { createInMemoryAuthTokenService } from './services/auth/authTokenService';
export type { IAuthTokenService } from './services/auth/authTokenService';
export { okEnvelope, errEnvelope } from './envelope';
export type { Envelope } from './envelope';
export { startPersonalSyncStore } from './services/personalSync/storeServer';
export type { PersonalSyncStoreOptions, PersonalSyncStoreHandle } from './services/personalSync/storeServer';
export { classify } from './security/bindClassify';
export type { BindClass } from './security/bindClassify';
export { readServerToken, rotateServerToken, serverTokenPath } from './services/auth/persistentToken';
export { readLocalOwnerToken, LOCAL_OWNER_FILE } from './services/auth/localOwner';
export { createServerLogger } from './services/pinoLoggerService';
export type {
  CreateLoggerOptions,
  ServerLogger,
  ServerLogLevel,
} from './services/pinoLoggerService';
export {
  createInstanceRegistry,
  listLiveServerInstances,
  getLiveServerInstance,
  resolveServerInstancesDir,
  DEFAULT_SERVER_DIR,
  DEFAULT_SERVER_INSTANCES_DIR,
  HEARTBEAT_INTERVAL_MS,
} from './instanceRegistry';
export { createKikiMcpServer, kikiMcpConfigFromEnv } from './mcp/server';
export { runKikiMcpStdio } from './mcp/stdioServer';
export type { KikiMcpConfig, KikiMcpServerOptions } from './mcp/server';
export { registerKikiMcpHttp, KIKI_MCP_HTTP_PATH } from './mcp/http';
export type { RegisterKikiMcpHttpOptions, KikiMcpHttpHandle } from './mcp/http';
export { createEnvSeatResolver, createCompositeSeatResolver } from './mcp/seatResolver';
export type { McpSeat, SeatResolver } from './mcp/seatResolver';
export type {
  IInstanceRegistry,
  InstanceRegistration,
  InstanceRegistryOptions,
  ServerInstanceInfo,
} from './instanceRegistry';
export * from './mcp/externalClientTransport';
export * from './runtime/controller';
export * from './runtime/supervisor';
export * from './runtime/releases';
export * from './runtime/runtimeStore';
export { installStdioEpipeGuard, isBenignStdioError, safeWriteStream } from './lib/stdioGuard';
