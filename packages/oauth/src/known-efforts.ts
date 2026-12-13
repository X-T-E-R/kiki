/** Thinking-effort values shared by the local Codex cache reader and online catalog parsing; unknown values are filtered out. */
export const KNOWN_EFFORTS: ReadonlySet<string> = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
