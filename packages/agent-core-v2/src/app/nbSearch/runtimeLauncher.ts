import * as donor from '@nb-corp/nb-search';

export interface NbSearchWorkerLauncher { launch(jobId: string, jobsRoot: string): Promise<void> }
export type NbSearchWorkerLauncherFactory = (env: NodeJS.ProcessEnv) => NbSearchWorkerLauncher;
let factory: NbSearchWorkerLauncherFactory | undefined;

/** Host startup injection only; not sourced from user search configuration. */
export function configureNbSearchWorkerLauncher(value: NbSearchWorkerLauncherFactory): void { factory = value; }

export function createHostedNbSearchRuntime(options: Parameters<typeof donor.createNbSearchRuntime>[0]) { return donor.createNbSearchRuntime({ ...options, launcher: factory?.(options?.env ?? process.env) }); }
export function createHostedCapturedNbSearchRuntime(
  resolved: donor.ResolvedConfiguration,
  env: NodeJS.ProcessEnv,
  options?: { readonly httpTransport?: donor.HttpTransport },
) {
  return donor.createCapturedNbSearchRuntime(resolved, {
    env,
    launcher: factory?.(env),
    compat: resolved.compat,
    ...(options?.httpTransport === undefined ? {} : { http_transport: options.httpTransport }),
  });
}
