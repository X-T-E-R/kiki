import type { CodesignDetails, RunCommand } from './macos-signing.mjs';

export interface InstallMacosAppOptions {
  readonly source?: string;
  readonly dest?: string;
  readonly requireTeamId?: string;
  readonly allowAdhoc?: boolean;
  readonly launch?: boolean;
}

export interface InstallMacosAppDeps {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly existsSync?: (path: string) => boolean;
  readonly mkdtempSync?: (prefix: string) => string;
  readonly renameSync?: (oldPath: string, newPath: string) => void;
  readonly rmSync?: (
    path: string,
    options?: { readonly recursive?: boolean; readonly force?: boolean },
  ) => void;
  readonly runCommand?: RunCommand;
  readonly tmpdir?: string;
  readonly pid?: number;
  readonly log?: (message: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly quitRunningDesktopShell?: (args: {
    readonly dest: string;
    readonly bundleId: string;
    readonly runCommand: RunCommand;
    readonly sleep: (ms: number) => Promise<void>;
    readonly log: (message: string) => void;
  }) => Promise<void>;
}

export interface InstallMacosAppResult {
  readonly source: string;
  readonly dest: string;
  readonly purgedPrevApp: string | null;
  readonly codesign: CodesignDetails;
  readonly launched: boolean;
}

export declare function resolveDefaultMacosAppSource(
  desktopRoot?: string,
  options?: {
    readonly arch?: string;
    readonly existsSync?: (path: string) => boolean;
  },
): string;

export declare function resolvePrevAppPath(destPath: string): string;

export declare function parseInstallMacosArgs(
  argv: readonly string[],
): InstallMacosAppOptions;

export declare function installMacosApp(
  options?: InstallMacosAppOptions,
  deps?: InstallMacosAppDeps,
): Promise<InstallMacosAppResult>;
