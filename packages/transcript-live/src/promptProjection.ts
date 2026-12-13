import { daemonFileRefFromPart, type ContentPart } from '@kiki/agent-core-v2';
import type { MessageContent } from '@kiki/protocol';
import { readTextPresentation, sessionMediaIdFromBlobUrl } from '@kiki/transcript';

/**
 * Prompt content (engine kosong parts) → the v1 wire `messageContentSchema`
 * shape. Shared by every prompt-queue surface — the REST prompt list, the
 * `prompt.steered` session event, and the transcript prompt entity — so a
 * self-contained daemon-ref media part projects back to
 * `{ kind: 'session_media', file_id }`: neither the transient App upload nor
 * the internal `kimi-file://` URL becomes the stored read-model contract.
 */
export function projectPromptContentParts(content: readonly ContentPart[]): MessageContent[] {
  const parts: MessageContent[] = [];
  for (const part of content) {
    const media = part.type === 'image_url' ? { kind: 'image' as const, ref: part.imageUrl }
      : part.type === 'video_url' ? { kind: 'video' as const, ref: part.videoUrl } : undefined;
    const blobId = media === undefined ? undefined : sessionMediaIdFromBlobUrl(media.ref.url);
    if (media !== undefined && blobId !== undefined) {
      const originalFileId = part.type === 'image_url' ? part.imageUrl.originalFileId : undefined;
      parts.push({
        type: media.kind,
        source: { kind: 'session_media', file_id: blobId },
        name: media.ref.name,
        ...(originalFileId !== undefined && originalFileId !== blobId ? { original_file_id: originalFileId } : {}),
      });
      continue;
    }
    const daemonRef = daemonFileRefFromPart(part);
    if (daemonRef !== undefined) {
      const originalFileId = part.type === 'image_url' ? part.imageUrl.originalFileId : undefined;
      parts.push({
        type: daemonRef.kind,
        source: { kind: 'session_media', file_id: daemonRef.ref.fileId },
        name:
          part.type === 'image_url'
            ? part.imageUrl.name
            : part.type === 'video_url'
              ? part.videoUrl.name
              : part.type === 'audio_url' ? part.audioUrl.name : undefined,
        ...(originalFileId !== undefined && originalFileId !== daemonRef.ref.fileId
          ? { original_file_id: originalFileId }
          : {}),
      });
      continue;
    }
    if (part.type === 'audio_url') {
      const blobId = sessionMediaIdFromBlobUrl(part.audioUrl.url);
      if (blobId !== undefined) {
        parts.push({ type: 'audio', source: { kind: 'session_media', file_id: blobId }, name: part.audioUrl.name });
        continue;
      }
      const match = /^data:([^;]+);base64,(.*)$/.exec(part.audioUrl.url);
      parts.push(match === null
        ? { type: 'audio', source: { kind: 'url', url: part.audioUrl.url, id: part.audioUrl.id }, name: part.audioUrl.name }
        : { type: 'audio', source: { kind: 'base64', media_type: match[1]!, data: match[2]! }, name: part.audioUrl.name });
      continue;
    }
    if (part.type === 'text') parts.push({ type: 'text', text: part.text, presentation: readTextPresentation(part.presentation) });
    else if (part.type === 'image_url') {
      const match = /^data:([^;]+);base64,(.*)$/.exec(part.imageUrl.url);
      const originalFileId = part.imageUrl.originalFileId;
      const originalExtra = originalFileId !== undefined ? { original_file_id: originalFileId } : {};
      parts.push(match === null
        ? { type: 'image', source: { kind: 'url', url: part.imageUrl.url, id: part.imageUrl.id }, name: part.imageUrl.name, ...originalExtra }
        : { type: 'image', source: { kind: 'base64', media_type: match[1]!, data: match[2]! }, name: part.imageUrl.name, ...originalExtra });
    } else if (part.type === 'video_url') {
      const match = /^data:([^;]+);base64,(.*)$/.exec(part.videoUrl.url);
      parts.push(match === null
        ? { type: 'video', source: { kind: 'url', url: part.videoUrl.url, id: part.videoUrl.id }, name: part.videoUrl.name }
        : { type: 'video', source: { kind: 'base64', media_type: match[1]!, data: match[2]! }, name: part.videoUrl.name });
    }
  }
  return parts;
}
