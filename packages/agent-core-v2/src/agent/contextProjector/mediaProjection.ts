import { createHash } from 'node:crypto';

import type { ContextMessage } from '#/agent/contextMemory/types';
import { TRUNCATED_AUDIO_OMITTED_TEXT, type ContentPart, type Message } from '#/kosong/contract/message';
import { mediaByteLength } from '#/kosong/contract/tokens';

import type { MediaStripSnapshot } from './contextProjector';
import { isHostAutoInjectedMessage } from './projection';

export const MEDIA_DEGRADE_KEEP_RECENT = 2;
export const CURRENT_TURN_HEAVY_MEDIA_BYTE_BUDGET = 16 * 1024 * 1024;

export type HeavyMediaKind = 'audio_url' | 'video_url';

export interface DegradeOlderAudioVideoOptions {
  readonly currentTurnParts?: ReadonlySet<ContentPart>;
  readonly currentTurnByteBudget?: number;
  readonly excludedMediaTypes?: ReadonlySet<HeavyMediaKind>;
}

export interface CurrentTurnMediaSets {
  readonly protectedParts: ReadonlySet<ContentPart>;
  readonly earlierHeavyParts: ReadonlySet<ContentPart>;
}

const MEDIA_DEGRADED_PLACEHOLDERS = {
  image_url:
    '[image omitted: dropped to fit the provider request size limit; re-read the file to view it]',
  audio_url:
    '[audio omitted: dropped to fit the provider request size limit; re-read the file to hear it]',
  video_url:
    '[video omitted: dropped to fit the provider request size limit; re-read the file to view it]',
} as const;

export const MEDIA_STRIPPED_PLACEHOLDERS = {
  image_url:
    '[image omitted for provider compatibility; re-read the file to view it or get conversion guidance]',
  audio_url:
    '[audio omitted for provider compatibility; re-read the file to hear it]',
  video_url:
    '[video omitted for provider compatibility; re-read the file to view it]',
} as const;

type MediaPlaceholderSet = typeof MEDIA_DEGRADED_PLACEHOLDERS | typeof MEDIA_STRIPPED_PLACEHOLDERS;

type DegradableMediaPart = Extract<
  ContentPart,
  { readonly type: keyof MediaPlaceholderSet }
>;

interface MediaContainer {
  readonly url: string;
  readonly id?: string;
}

const NON_TURN_USER_ORIGINS: ReadonlySet<string> = new Set([
  'injection',
  'system_trigger',
  'retry',
  'compaction_summary',
]);

function resolveDefaultCurrentTurnId(messages: readonly ContextMessage[]): number | undefined {
  const tailTurnId = messages.at(-1)?.source?.turnId;
  if (tailTurnId !== undefined) return tailTurnId;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.partial === true) continue;
    return message.source?.turnId;
  }
  return undefined;
}

export function findCurrentTurnStartIndex(
  messages: readonly ContextMessage[],
  currentTurnId = resolveDefaultCurrentTurnId(messages),
): number {
  if (currentTurnId !== undefined) {
    const start = messages.findIndex((message) =>
      message.partial !== true && message.inheritedSeed !== true && message.source?.turnId === currentTurnId);
    if (start >= 0) return start;
  }
  let lastAssistantBoundary: number | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.partial === true) continue;
    if (currentTurnId !== undefined && message.source?.turnId !== undefined) return index + 1;
    if (message.role === 'user' && !isHostAutoInjectedMessage(message) &&
        (message.origin === undefined || !NON_TURN_USER_ORIGINS.has(message.origin.kind))) {
      return index;
    }
    if (message.role === 'assistant') lastAssistantBoundary ??= index + 1;
  }
  return lastAssistantBoundary ?? 0;
}

type MediaContainerKeyCache = Partial<Record<DegradableMediaPart['type'], string>>;

const MEDIA_CONTAINER_KEY_CACHE = new WeakMap<MediaContainer, MediaContainerKeyCache>();

function isDegradableMediaPart(
  part: ContentPart,
): part is DegradableMediaPart {
  return part.type in MEDIA_DEGRADED_PLACEHOLDERS;
}

function mediaContainer(part: DegradableMediaPart): MediaContainer {
  if (part.type === 'image_url') return part.imageUrl;
  if (part.type === 'audio_url') return part.audioUrl;
  return part.videoUrl;
}

function mediaStripKey(part: DegradableMediaPart): string {
  const container = mediaContainer(part);
  let cache = MEDIA_CONTAINER_KEY_CACHE.get(container);
  const cached = cache?.[part.type];
  if (cached !== undefined) return cached;

  const key = createHash('sha256')
    .update(part.type)
    .update('\0')
    .update(container.id ?? '')
    .update('\0')
    .update(container.url)
    .digest('hex');
  if (cache === undefined) {
    cache = {};
    MEDIA_CONTAINER_KEY_CACHE.set(container, cache);
  }
  cache[part.type] = key;
  return key;
}

function findLastAssistantIndexFrom(messages: readonly ContextMessage[], startIndex: number): number {
  for (let index = messages.length - 1; index >= startIndex; index -= 1) {
    const message = messages[index];
    if (message?.role === 'assistant' && message.partial !== true) return index;
  }
  return -1;
}

function isProtectedCurrentTurnMessage(
  messages: readonly ContextMessage[],
  index: number,
  turnStart: number,
  lastAssistant: number,
): boolean {
  if (index < turnStart) return false;
  if (messages[index]?.role !== 'tool') return true;
  return lastAssistant < 0 || index > lastAssistant;
}

function currentTurnMediaBoundary(
  messages: readonly ContextMessage[],
  currentTurnId?: number,
): { readonly boundary: number; readonly lastAssistant: number } {
  const boundary = findCurrentTurnStartIndex(messages, currentTurnId);
  return { boundary, lastAssistant: findLastAssistantIndexFrom(messages, boundary) };
}

export function captureMediaStripSnapshot(
  messages: readonly ContextMessage[],
  currentTurnId?: number,
): MediaStripSnapshot {
  const { boundary, lastAssistant } = currentTurnMediaBoundary(messages, currentTurnId);
  const keys = new Set<string>();
  let partCount = 0;
  for (const [index, message] of messages.entries()) {
    if (message.partial === true) continue;
    if (isProtectedCurrentTurnMessage(messages, index, boundary, lastAssistant)) continue;
    for (const part of message.content) {
      if (!isDegradableMediaPart(part)) continue;
      partCount += 1;
      keys.add(mediaStripKey(part));
    }
  }
  return Object.freeze({ keys, partCount });
}

/**
 * Classifies current-turn media parts in a single pass over the origin-carrying
 * input messages into protected parts (user/assistant plus latest tool batch)
 * and earlier-step tool heavy media parts (audio/video).
 */
export function collectCurrentTurnMediaSets(
  messages: readonly ContextMessage[],
  currentTurnId?: number,
): CurrentTurnMediaSets {
  const { boundary, lastAssistant } = currentTurnMediaBoundary(messages, currentTurnId);
  const protectedParts = new Set<ContentPart>();
  const earlierHeavyParts = new Set<ContentPart>();
  for (const [index, message] of messages.entries()) {
    if (message.partial === true || index < boundary) continue;
    if (isProtectedCurrentTurnMessage(messages, index, boundary, lastAssistant)) {
      for (const part of message.content) {
        if (isDegradableMediaPart(part)) protectedParts.add(part);
      }
    } else if (message.role === 'tool' && index <= lastAssistant) {
      for (const part of message.content) {
        if (isHeavyMediaPart(part)) earlierHeavyParts.add(part);
      }
    }
  }
  return { protectedParts, earlierHeavyParts };
}

/**
 * Reference set of degradable media parts belonging to the current turn, as
 * computed on the origin-carrying input messages. Projected wire messages drop
 * `origin`, so protection must be collected here and matched by part identity —
 * projection pipelines preserve media part object references end to end.
 */
export function collectCurrentTurnMediaParts(
  messages: readonly ContextMessage[],
  currentTurnId?: number,
): ReadonlySet<ContentPart> {
  return collectCurrentTurnMediaSets(messages, currentTurnId).protectedParts;
}

/**
 * Reference set of heavy media parts (audio/video) from earlier tool steps in
 * the current turn, excluding the latest protected tool batch and partial
 * assistant placeholders.
 */
export function collectCurrentTurnEarlierHeavyMediaParts(
  messages: readonly ContextMessage[],
  currentTurnId?: number,
): ReadonlySet<ContentPart> {
  return collectCurrentTurnMediaSets(messages, currentTurnId).earlierHeavyParts;
}

function mediaPlaceholder(part: DegradableMediaPart, fallback: string): ContentPart {
  const truncated = part.type === 'audio_url' && part.audioUrl.truncated === true;
  return { type: 'text', text: truncated ? TRUNCATED_AUDIO_OMITTED_TEXT : fallback };
}

function withoutNativeReplay(native: Message['native']): Message['native'] {
  return native !== undefined && native.facts.length > 0 ? { facts: native.facts } : undefined;
}

export function stripMediaPartsBySnapshot(
  messages: readonly Message[],
  snapshot: MediaStripSnapshot,
  protectedParts?: ReadonlySet<ContentPart>,
): readonly Message[] {
  const { keys } = snapshot;
  let changed = false;
  const result = messages.map((message) => {
    let messageChanged = false;
    const content = message.content.map((part): ContentPart => {
      if (!isDegradableMediaPart(part) || protectedParts?.has(part) === true || !keys.has(mediaStripKey(part))) return part;
      changed = true;
      messageChanged = true;
      return mediaPlaceholder(part, MEDIA_STRIPPED_PLACEHOLDERS[part.type]);
    });
    return messageChanged ? { ...message, content, responsesNativeOutput: undefined, native: withoutNativeReplay(message.native) } : message;
  });
  return changed ? result : messages;
}

export function omitUnsupportedAudio(messages: readonly Message[]): readonly Message[] {
  let changed = false;
  const result = messages.map((message) => {
    let messageChanged = false;
    const content = message.content.map((part): ContentPart => {
      if (part.type !== 'audio_url') return part;
      changed = true;
      messageChanged = true;
      return mediaPlaceholder(part, MEDIA_STRIPPED_PLACEHOLDERS.audio_url);
    });
    return messageChanged ? { ...message, content, responsesNativeOutput: undefined, native: withoutNativeReplay(message.native) } : message;
  });
  return changed ? result : messages;
}

export function degradeOlderMediaParts(
  messages: readonly Message[],
  keepRecent: number,
  placeholders: MediaPlaceholderSet = MEDIA_DEGRADED_PLACEHOLDERS,
  protectedParts?: ReadonlySet<ContentPart>,
): readonly Message[] {
  const isUnprotectedDegradable = (part: ContentPart): boolean =>
    isDegradableMediaPart(part) && protectedParts?.has(part) !== true;
  const mediaCount = messages.reduce(
    (count, message) => count + message.content.filter(isUnprotectedDegradable).length,
    0,
  );
  let toDegrade = Math.max(0, mediaCount - keepRecent);
  if (toDegrade === 0) return messages;

  return messages.map((message) => {
    if (toDegrade === 0 || !message.content.some(isUnprotectedDegradable)) return message;
    const content = message.content.map((part): ContentPart => {
      if (toDegrade === 0 || !isDegradableMediaPart(part) || protectedParts?.has(part) === true) return part;
      toDegrade -= 1;
      return mediaPlaceholder(part, placeholders[part.type]);
    });
    return { ...message, content, responsesNativeOutput: undefined, native: withoutNativeReplay(message.native) };
  });
}

type HeavyMediaPart = Extract<ContentPart, { readonly type: 'video_url' | 'audio_url' }>;
type StaleHeavyMediaReason = 'older_turn' | 'duplicate' | 'current_turn_budget';

const HEAVY_MEDIA_OPEN_TAG_RE = /^<(video|audio)\s+path="([^"]+)">$/u;

function isHeavyMediaPart(part: ContentPart): part is HeavyMediaPart {
  return part.type === 'video_url' || part.type === 'audio_url';
}

function heavyMediaContainer(part: HeavyMediaPart) {
  return part.type === 'video_url' ? part.videoUrl : part.audioUrl;
}

function heavyMediaHintPath(
  content: readonly ContentPart[],
  index: number,
  part: HeavyMediaPart,
): string | undefined {
  const prev = index > 0 ? content[index - 1] : undefined;
  if (prev?.type === 'text') {
    const match = HEAVY_MEDIA_OPEN_TAG_RE.exec(prev.text.trim());
    if (match !== null) {
      const expectedKind = part.type === 'video_url' ? 'video' : 'audio';
      if (match[1] === expectedKind && match[2] !== undefined && match[2].length > 0) {
        return match[2];
      }
    }
  }
  const name = heavyMediaContainer(part).name;
  if (name !== undefined && name.length > 0) {
    return name;
  }
  return undefined;
}

function staleHeavyMediaPlaceholder(
  content: readonly ContentPart[],
  index: number,
  part: HeavyMediaPart,
  reason: StaleHeavyMediaReason,
): string {
  const kind = part.type === 'video_url' ? 'video' : 'audio';
  const path = heavyMediaHintPath(content, index, part);
  const pathSuffix = path !== undefined ? ` (path: ${path})` : '';
  if (reason === 'duplicate') {
    return `[${kind} omitted: duplicate of another copy already in context${pathSuffix}; refer to the retained copy instead of calling ReadMediaFile again]`;
  }
  if (reason === 'current_turn_budget') {
    return `[${kind} omitted from an earlier step in this turn to stay within the request media size budget${pathSuffix}; avoid repeatedly re-reading multiple large files in a loop]`;
  }
  return `[${kind} omitted from older turn to save bandwidth${pathSuffix}; call ReadMediaFile again if you need to re-inspect it]`;
}

export function degradeOlderAudioVideoParts(
  messages: readonly Message[],
  keepRecent: number = MEDIA_DEGRADE_KEEP_RECENT,
  protectedParts?: ReadonlySet<ContentPart>,
  options?: DegradeOlderAudioVideoOptions,
): readonly Message[] {
  const excludedMediaTypes = options?.excludedMediaTypes;
  if (excludedMediaTypes?.has('audio_url') === true && excludedMediaTypes.has('video_url')) {
    return messages;
  }
  const isEligibleHeavy = (part: ContentPart): part is HeavyMediaPart =>
    isHeavyMediaPart(part) && excludedMediaTypes?.has(part.type) !== true;

  const currentTurnParts = options?.currentTurnParts;
  const currentTurnByteBudget = options?.currentTurnByteBudget ?? CURRENT_TURN_HEAVY_MEDIA_BYTE_BUDGET;
  const retainedUrls = new Set<string>();
  let retainedCurrentTurnBytes = 0;

  if (protectedParts !== undefined && protectedParts.size > 0) {
    for (const message of messages) {
      for (const part of message.content) {
        if (!isEligibleHeavy(part) || !protectedParts.has(part)) continue;
        const container = heavyMediaContainer(part);
        if (container.url.length > 0) retainedUrls.add(container.url);
        const bytes = mediaByteLength(container);
        if (bytes !== undefined) retainedCurrentTurnBytes += bytes;
      }
    }
  }

  let olderKept = 0;
  let result: Message[] | undefined;

  for (let msgIdx = messages.length - 1; msgIdx >= 0; msgIdx -= 1) {
    const message = messages[msgIdx]!;
    let nextContent: ContentPart[] | undefined;
    for (let partIdx = message.content.length - 1; partIdx >= 0; partIdx -= 1) {
      const part = message.content[partIdx]!;
      if (!isEligibleHeavy(part) || protectedParts?.has(part) === true) continue;
      const container = heavyMediaContainer(part);
      const url = container.url;
      const bytes = mediaByteLength(container);

      let reason: StaleHeavyMediaReason | undefined;
      if (url.length > 0 && retainedUrls.has(url)) {
        reason = 'duplicate';
      } else if (currentTurnParts?.has(part) === true) {
        if (bytes !== undefined) {
          if (retainedCurrentTurnBytes + bytes <= currentTurnByteBudget) {
            retainedCurrentTurnBytes += bytes;
            if (url.length > 0) retainedUrls.add(url);
          } else {
            reason = 'current_turn_budget';
          }
        } else if (olderKept < keepRecent) {
          olderKept += 1;
          if (url.length > 0) retainedUrls.add(url);
        } else {
          reason = 'current_turn_budget';
        }
      } else if (olderKept < keepRecent) {
        olderKept += 1;
        if (url.length > 0) retainedUrls.add(url);
      } else {
        reason = 'older_turn';
      }

      if (reason !== undefined) {
        nextContent ??= message.content.slice();
        nextContent[partIdx] = mediaPlaceholder(
          part,
          staleHeavyMediaPlaceholder(message.content, partIdx, part, reason),
        );
      }
    }
    if (nextContent !== undefined) {
      result ??= messages.slice();
      result[msgIdx] = {
        ...message,
        content: nextContent,
        responsesNativeOutput: undefined,
        native: withoutNativeReplay(message.native),
      };
    }
  }
  return result ?? messages;
}
