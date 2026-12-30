import { isSea } from 'node:sea';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { installGlobalProxyDispatcher } from '@kiki/node-sdk/proxy';
import { startupTrace } from './utils/startup-trace';
import { SOURCE_OWNED_ADAPTER_ROOT_ENV } from '../../../scripts/external-harness/production-manifest.mjs';
import {
  configureDiveAssets,
  getHistoryImportEntryFile,
  getKapSqliteQueryWorkerFile,
  getNativeRuntimeFile,
  getPluginHostRunnerFile,
  getSourceOwnedAdapterRoot,
  getWindowsProcessHelperFile,
} from './native/native-assets';
import { installKapModelPricing } from './native/model-pricing';
import { installKapUsageWorker } from './native/usage-worker';
import { installQueryStoreWorker } from './native/query-store-worker';
import { installUsageReadModelWorker } from './native/usage-read-model-worker';
import { installMailboxWorker } from './native/mailbox-worker';
import { installMemoryWorker } from './native/memory-worker';
import { installCpuWorker } from './native/cpu-worker';
import { installPluginIsolationWorker } from './native/plugin-isolation-worker';
import { installNativeModuleHook } from './native/module-hook';

export function prepareNativeRuntime(): void {
  installGlobalProxyDispatcher(process.env);
  installNativeModuleHook();
  try { configureDiveAssets(); }
  catch (error) { startupTrace(`Kiki Dive runtime unavailable: ${String(error)}`); }
  const pluginHostRunner = getPluginHostRunnerFile();
  if (pluginHostRunner !== null) process.env['KIKI_PLUGIN_HOST_RUNNER'] = pluginHostRunner;
  const windowsProcessHelper = getWindowsProcessHelperFile();
  if (windowsProcessHelper !== null) process.env['KIKI_WINDOWS_PROCESS_HELPER'] = windowsProcessHelper;
  const historyEntry = getHistoryImportEntryFile();
  if (historyEntry !== null) process.env['KIKI_HISTORY_IMPORT_ENTRY'] = historyEntry;
  const sourceOwnedAdapterRoot = getSourceOwnedAdapterRoot();
  if (sourceOwnedAdapterRoot !== null) process.env[SOURCE_OWNED_ADAPTER_ROOT_ENV] = sourceOwnedAdapterRoot;
  else if (!isSea()) delete process.env[SOURCE_OWNED_ADAPTER_ROOT_ENV];
  const usageWorkerInstall = installKapUsageWorker();
  startupTrace(usageWorkerInstall.status === 'failed'
    ? `usage-worker:failed code=${usageWorkerInstall.errorCode}`
    : `usage-worker:${usageWorkerInstall.status}`);
  const queryStoreWorkerInstall = installQueryStoreWorker();
  startupTrace(
    queryStoreWorkerInstall.status === 'installed'
      ? `query-store-worker:installed basename=${queryStoreWorkerInstall.basename} sha256=${queryStoreWorkerInstall.assetSha256}`
      : queryStoreWorkerInstall.status === 'failed'
        ? `query-store-worker:failed code=${queryStoreWorkerInstall.errorCode} sha256=${queryStoreWorkerInstall.assetSha256 ?? 'unknown'}`
        : `query-store-worker:${queryStoreWorkerInstall.status}`,
  );
  const usageReadModelWorkerInstall = installUsageReadModelWorker();
  startupTrace(
    usageReadModelWorkerInstall.status === 'installed'
      ? `usage-read-model-worker:installed basename=${usageReadModelWorkerInstall.basename} sha256=${usageReadModelWorkerInstall.assetSha256}`
      : usageReadModelWorkerInstall.status === 'failed'
        ? `usage-read-model-worker:failed code=${usageReadModelWorkerInstall.errorCode} sha256=${usageReadModelWorkerInstall.assetSha256 ?? 'unknown'}`
        : `usage-read-model-worker:${usageReadModelWorkerInstall.status}`,
  );
  const mailboxWorkerInstall = installMailboxWorker();
  startupTrace(
    mailboxWorkerInstall.status === 'installed'
      ? `mailbox-worker:installed basename=${mailboxWorkerInstall.basename} sha256=${mailboxWorkerInstall.assetSha256}`
      : mailboxWorkerInstall.status === 'failed'
        ? `mailbox-worker:failed code=${mailboxWorkerInstall.errorCode} sha256=${mailboxWorkerInstall.assetSha256 ?? 'unknown'}`
        : `mailbox-worker:${mailboxWorkerInstall.status}`,
  );
  const memoryWorkerInstall = installMemoryWorker();
  startupTrace(
    memoryWorkerInstall.status === 'installed'
      ? `memory-worker:installed basename=${memoryWorkerInstall.basename} sha256=${memoryWorkerInstall.assetSha256}`
      : memoryWorkerInstall.status === 'failed'
        ? `memory-worker:failed code=${memoryWorkerInstall.errorCode} sha256=${memoryWorkerInstall.assetSha256 ?? 'unknown'}`
        : `memory-worker:${memoryWorkerInstall.status}`,
  );
  const cpuWorkerInstall = installCpuWorker();
  startupTrace(
    cpuWorkerInstall.status === 'installed'
      ? `cpu-worker:installed basename=${cpuWorkerInstall.basename} sha256=${cpuWorkerInstall.assetSha256}`
      : cpuWorkerInstall.status === 'failed'
        ? `cpu-worker:failed code=${cpuWorkerInstall.errorCode} sha256=${cpuWorkerInstall.assetSha256 ?? 'unknown'}`
        : `cpu-worker:${cpuWorkerInstall.status}`,
  );
  const pluginIsolationWorkerInstall = installPluginIsolationWorker();
  startupTrace(
    pluginIsolationWorkerInstall.status === 'installed'
      ? `plugin-isolation-worker:installed basename=${pluginIsolationWorkerInstall.basename} sha256=${pluginIsolationWorkerInstall.assetSha256}`
      : pluginIsolationWorkerInstall.status === 'failed'
        ? `plugin-isolation-worker:failed code=${pluginIsolationWorkerInstall.errorCode} sha256=${pluginIsolationWorkerInstall.assetSha256 ?? 'unknown'}`
        : `plugin-isolation-worker:${pluginIsolationWorkerInstall.status}`,
  );
  const historyNavigationWorker = isSea()
    ? getNativeRuntimeFile('kap-history-navigation-worker')
    : fileURLToPath(new URL('./history-navigation-worker.mjs', import.meta.url));
  if (historyNavigationWorker !== null && existsSync(historyNavigationWorker)) {
    process.env['KIKI_HISTORY_NAVIGATION_WORKER_ENTRY'] = historyNavigationWorker;
  }
  if (isSea()) {
    const queryWorker = getKapSqliteQueryWorkerFile();
    if (queryWorker) process.env['KIKI_SQLITE_QUERY_WORKER_PATH'] = queryWorker;
    process.env['KIKI_SQLITE_INDEXER_SEA'] = '1';
  } else {
    delete process.env['KIKI_SQLITE_INDEXER_SEA'];
    const indexer = fileURLToPath(new URL('./sqlite-indexer.mjs', import.meta.url));
    const queryWorker = fileURLToPath(new URL('./sqlite-query-worker.mjs', import.meta.url));
    if (existsSync(indexer) && existsSync(queryWorker)) {
      process.env['KIKI_SQLITE_INDEXER_PATH'] = indexer;
      process.env['KIKI_SQLITE_QUERY_WORKER_PATH'] = queryWorker;
    }
  }
  const pricingInstall = installKapModelPricing();
  startupTrace(
    pricingInstall.status === 'installed'
      ? `model-pricing:installed basename=${pricingInstall.basename} sha256=${pricingInstall.assetSha256}`
      : pricingInstall.status === 'failed'
        ? `model-pricing:failed code=${pricingInstall.errorCode} sha256=${pricingInstall.assetSha256 ?? 'unknown'}`
        : `model-pricing:${pricingInstall.status}`,
  );
}
