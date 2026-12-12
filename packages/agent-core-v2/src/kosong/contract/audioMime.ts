/**
 * Container MIME types the OpenAI Responses `input_audio` block accepts.
 * Byte streams in any other container must be re-muxed or re-encoded before
 * they can be sent natively.
 */
export const RESPONSES_AUDIO_CONTAINER_MIMES: ReadonlySet<string> = new Set([
  'audio/wav',
  'audio/mpeg',
  'audio/mp4',
  'audio/webm',
  'audio/ogg',
]);

/**
 * Raw byte and duration limits enforced by the Responses audio input contract.
 */
export const RESPONSES_AUDIO_MAX_BYTES = 52_428_800;
export const RESPONSES_AUDIO_MAX_DURATION_SECONDS = 1200;

/**
 * Audio MIME aliases normalized to their canonical form before any container
 * whitelist is applied. Keys and values are lowercase, parameter-free types.
 */
export const AUDIO_MIME_NORMALIZE_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/mp3': 'audio/mpeg',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
});

/**
 * Normalizes an audio MIME type: strips parameters, trims, lowercases, and
 * folds known aliases to their canonical form.
 */
export function normalizeAudioMimeType(raw: string): string {
  const base = (raw.split(';', 1)[0] ?? '').trim().toLowerCase();
  return AUDIO_MIME_NORMALIZE_ALIASES[base] ?? base;
}
