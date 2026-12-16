import type { Page } from 'playwright';

export interface TimelineLongestViolation {
  readonly frames: number;
  readonly [key: string]: unknown;
}

export interface TimelineDrainReport {
  readonly installed: boolean;
  readonly frames: number;
  readonly windowFrames: number;
  readonly rowPairSamples: number;
  readonly tailPairSamples: number;
  readonly composerPairSamples: number;
  readonly observedHeightChanges: number;
  readonly counts: Readonly<Record<string, number>>;
  readonly samples: readonly Readonly<Record<string, unknown>>[];
  readonly longest: Readonly<Record<string, TimelineLongestViolation | undefined>>;
  readonly firstOffendingFrame: Readonly<Record<string, unknown>> | null;
}

export interface TimelineAtRestResult {
  readonly installed: boolean;
  readonly violations: readonly Readonly<Record<string, unknown>>[];
}

export interface TimelineIntegrityOptions {
  readonly frames?: number;
  readonly timeoutMs?: number;
  readonly targetAgentId?: string | null;
  readonly requireNonEmpty?: boolean;
  readonly minVisibleRows?: number;
  readonly expectedMarkers?: readonly (string | RegExp)[];
}

export interface TimelineIntegrityFailure {
  readonly at: string;
  readonly kind: string;
  readonly [key: string]: unknown;
}

export interface TimelineIntegritySummary {
  readonly installed: boolean;
  readonly frames: number;
  readonly windowFrames: number;
  readonly rowPairSamples: number;
  readonly tailPairSamples: number;
  readonly composerPairSamples: number;
  readonly observedHeightChanges: number;
  readonly firstOffendingFrame: Readonly<Record<string, unknown>> | null;
  readonly content: Readonly<Record<string, unknown>> | null;
  readonly totals: Readonly<Record<string, unknown>>;
  readonly failures: readonly TimelineIntegrityFailure[];
}

export declare const TIMELINE_MAX_TRANSIENT_FRAMES: number;

export declare function installTimelineMonitor(page: Page): Promise<void>;

export declare function labelTimeline(page: Page, label: string): Promise<void>;

export declare function drainTimeline(page: Page): Promise<TimelineDrainReport>;

export declare function timelineAtRest(
  page: Page,
  options?: { readonly frames?: number; readonly timeoutMs?: number },
): Promise<TimelineAtRestResult>;

export declare function collectTimelineIntegrity(
  page: Page,
  options?: TimelineIntegrityOptions,
): Promise<TimelineIntegritySummary>;

export declare function assertTimelineIntegrity(
  page: Page,
  context: string,
  options?: TimelineIntegrityOptions,
): Promise<{
  readonly frames: number;
  readonly totals: Readonly<Record<string, unknown>>;
  readonly content: Readonly<Record<string, unknown>> | null;
}>;

export declare function summarizeTimeline(report: TimelineDrainReport): Readonly<Record<string, unknown>>;
