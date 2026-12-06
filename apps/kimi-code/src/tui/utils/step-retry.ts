import { RETRY_DETAIL_MAX_CHARS } from '../constant/rendering';
import type { StepRetryState } from '../types';
import { sanitizeShellOutput } from './shell-output';

export function formatStepRetryLabel(retry: StepRetryState): string {
  const errorName = sanitizeShellOutput(retry.errorName).replaceAll(/\s+/g, ' ').trim() || 'Error';
  const base = `Retrying (${retry.nextAttempt}/${retry.maxAttempts}) · ${errorName}`;
  if (retry.phase === 'attempt') return base;
  const delaySeconds = Math.max(1, Math.ceil(retry.delayMs / 1000));
  return `${base} · in ${delaySeconds}s`;
}

/** Detail line under the spinner: status code + provider message, single-line, capped. */
export function formatStepRetryDetail(retry: StepRetryState): string {
  const message = sanitizeShellOutput(retry.errorMessage).replaceAll(/\s+/g, ' ').trim();
  const code = retry.statusCode === undefined ? '' : String(retry.statusCode);
  const detail = [code, message].filter((part) => part.length > 0).join(' · ');
  return detail.length > RETRY_DETAIL_MAX_CHARS
    ? `${detail.slice(0, RETRY_DETAIL_MAX_CHARS - 1)}…`
    : detail;
}
