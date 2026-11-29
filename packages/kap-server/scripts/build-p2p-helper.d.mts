export interface BuildP2pHelperOptions {
  readonly goos?: string;
  readonly goarch?: string;
  readonly outPath?: string;
  readonly force?: boolean;
}

export interface BuildP2pHelperResult {
  readonly path: string;
  readonly skipped: boolean;
}

export function resolveHelperBinaryName(goos?: string): string;
export function buildP2pHelper(options?: BuildP2pHelperOptions): Promise<BuildP2pHelperResult>;
