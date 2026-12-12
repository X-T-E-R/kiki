import { z } from 'zod';

import { createDecorator } from '#/_base/di/instantiation';
import type { AgentTool } from '#/tool/toolContract';

export const CLOCK_TOOL_NAME = 'Clock';
export const CLOCK_MIN_SLEEP_SECONDS = 1;
export const CLOCK_MAX_SLEEP_SECONDS = 3600;

export const ClockInputSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('now').describe('Return the current UTC ISO 8601 timestamp, runtime IANA timezone, and formatted local time.'),
  }).strict(),
  z.object({
    action: z.literal('sleep').describe('Wait for a bounded number of seconds while staying interruptible by user steer, queued input, execution pause, cancellation, or background task notifications.'),
    seconds: z
      .number()
      .int('Clock sleep requires an integer number of seconds.')
      .min(CLOCK_MIN_SLEEP_SECONDS, 'Wait at least 1 second. Use Clock({ action: "now" }) to read the current time.')
      .max(CLOCK_MAX_SLEEP_SECONDS, 'Clock sleep is capped at 3600 seconds. Use Cron for longer waits or recurring schedules.')
      .describe('Integer wait duration in seconds (1 to 3600). Use action="now" to read the clock, and use Cron for waits longer than one hour.'),
  }).strict(),
]);

export type ClockInput = z.infer<typeof ClockInputSchema>;

export type ClockSleepInterruptReason =
  | 'execution_paused'
  | 'steer'
  | 'task_notification'
  | 'user_input';

export interface ClockNowOutput {
  readonly utc: string;
  readonly timezone: string;
  readonly local_time: string;
}

export interface ClockSleepOutput {
  readonly status: 'completed' | 'interrupted';
  readonly reason: 'elapsed' | ClockSleepInterruptReason;
  readonly requested_ms: number;
  readonly elapsed_ms: number;
  readonly current_time: string;
}

export interface IClockTool extends AgentTool<ClockInput> {
  readonly _serviceBrand: undefined;
}

export const IClockTool = createDecorator<IClockTool>('clockTool');
