export interface CommandResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: Error | null;
}

export type RunCommand = (
  command: string,
  args: readonly string[],
  options?: { readonly timeoutMs?: number },
) => CommandResult;

export interface DeveloperIdIdentity {
  readonly hash: string;
  readonly name: string;
  readonly teamId: string | null;
}

export interface DeveloperIdProbeResult {
  readonly identities: readonly DeveloperIdIdentity[];
  readonly error: string | null;
}

export interface PackageDirSigningPlan {
  readonly cscAutoDiscovery: string | undefined;
  readonly macConfig: { readonly identity: null } | undefined;
  readonly mode:
    | 'disabled'
    | 'adhoc-explicit'
    | 'env-credentials'
    | 'keychain-developer-id'
    | 'adhoc-fallback';
  readonly discoveredIdentity: DeveloperIdIdentity | null;
  readonly summary: string;
}

export interface CodesignDetails {
  readonly identifier: string | null;
  readonly signature: string | null;
  readonly rawTeamIdentifier: string | null;
  readonly teamId: string | null;
  readonly authorities: readonly string[];
  readonly isAdhoc: boolean;
}

export declare function defaultRunCommand(
  command: string,
  args: readonly string[],
  options?: { readonly timeoutMs?: number },
): CommandResult;

export declare function parseDeveloperIdIdentities(
  securityOutput: string,
): DeveloperIdIdentity[];

export declare function probeDeveloperIdIdentities(options?: {
  readonly runCommand?: RunCommand;
  readonly timeoutMs?: number;
}): DeveloperIdProbeResult;

export declare function resolvePackageDirSigningConfig(options?: {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly adhocSign?: boolean;
  readonly probeIdentities?: () => DeveloperIdProbeResult;
}): PackageDirSigningPlan;

export declare function parseCodesignDetails(output: string): CodesignDetails;

export declare function formatCodesignSummary(details: CodesignDetails): string;

export declare function inspectCodesign(
  appPath: string,
  options?: { readonly runCommand?: RunCommand; readonly timeoutMs?: number },
): CodesignDetails;

export declare function verifyAndInspectCodesign(
  appPath: string,
  options?: {
    readonly runCommand?: RunCommand;
    readonly verifyTimeoutMs?: number;
    readonly inspectTimeoutMs?: number;
  },
): CodesignDetails;
