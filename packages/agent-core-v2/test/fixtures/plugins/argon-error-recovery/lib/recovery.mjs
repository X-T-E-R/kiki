export const ARGON_MODEL_ALIAS = 'axon-message/gemini-4-argon';

const TARGET_MODEL_ALIASES = new Set([
  'axon-message/gemini-4-carbon',
  ARGON_MODEL_ALIAS,
  'axon-message/gemini-4-neon',
  'axon-message/gemini-4-hydrogen',
  'gemini-4-carbon',
  'gemini-4-argon',
  'gemini-4-neon',
  'gemini-4-hydrogen',
]);
const MISSING_TERMINAL_MESSAGE_RE = /^(?:Anthropic error:\s*)?antigravity_missing_terminal\s*:/;
const nativeProviderErrorCodes = new Set([
  'antigravity_missing_terminal',
  'antigravity_empty_response',
  'gateway_stream_terminal_error',
]);

function isDisallowedUpstreamFailure(event) {
  const details = event.error_details;
  const status = details?.statusCode ?? details?.upstreamStatus;
  if (typeof status === 'number' && status >= 400 && status < 500) return true;
  if (event.upstream_error_code !== null && event.upstream_error_code !== undefined && event.upstream_error_code !== 'gateway_stream_terminal_error') {
    return true;
  }
  return false;
}

export function recoveryFor(event) {
  if (event.hook_event_name !== 'StopFailure' || event.recoverable !== true || event.recovery_attempts !== 0) return undefined;
  const missingTerminal = event.upstream_error_code === 'antigravity_missing_terminal' || (
    (event.upstream_error_code === null || event.upstream_error_code === undefined) &&
    event.error_code === 'provider.api_error' &&
    typeof event.error_message === 'string' &&
    MISSING_TERMINAL_MESSAGE_RE.test(event.error_message)
  );
  const exhaustedConnectionDrop =
    !isDisallowedUpstreamFailure(event) &&
    event.error_details?.retry_exhausted === true &&
    (
      event.error_code === 'provider.connection_error' ||
      event.error_code === 'provider.timeout' ||
      (event.error_code === 'provider.api_error' && event.error_details?.request_delivery === 'ambiguous')
    );
  const malformedResponse = event.upstream_error_code === 'antigravity_malformed_response';
  const argonFailure = TARGET_MODEL_ALIASES.has(event.model_alias) && (
    event.upstream_error_code === 'gateway_stream_terminal_error' ||
    exhaustedConnectionDrop
  );
  if (!missingTerminal && !malformedResponse && !argonFailure) return undefined;
  const recovery = malformedResponse || event.has_partial_output === true
    ? { action: 'continue', userMessage: '继续' }
    : { action: 'retry' };
  return { hookSpecificOutput: { recovery } };
}

export function nativeRecoveryFor(snapshot) {
  const { recoveryStreakCount, maxRecoveryBudget } = snapshot;
  if (snapshot.modelAlias !== ARGON_MODEL_ALIAS || snapshot.protocol !== 'anthropic' ||
      snapshot.errorCode !== 'provider.api_error' || !Number.isSafeInteger(recoveryStreakCount) ||
      !Number.isSafeInteger(maxRecoveryBudget) || recoveryStreakCount < 0 || maxRecoveryBudget < 1 ||
      recoveryStreakCount >= maxRecoveryBudget) return { action: 'pass' };

  const retryableHttpFailure = snapshot.statusCode === 400 || snapshot.statusCode === 500;
  const knownProviderFailure = nativeProviderErrorCodes.has(snapshot.providerErrorCode);
  if (!retryableHttpFailure && !knownProviderFailure) return { action: 'pass' };
  return { action: 'enqueue_recovery_continuation', reminderText: '继续', variant: 'argon_error_recovery' };
}
