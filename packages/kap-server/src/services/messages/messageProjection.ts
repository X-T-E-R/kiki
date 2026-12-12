import { contextTranscriptMessageId, parseDaemonFileUrl, type ContextMessage } from '@kiki/agent-core-v2';
import { readTextPresentation } from '@kiki/transcript';

import type { Message, MessageContent, MessageRole, ToolUseContent } from '@kiki/protocol';

export { projectPromptContentParts } from '@kiki/transcript-live';

function toProtocolRole(role: ContextMessage['role']): MessageRole {
  return role as MessageRole;
}

function mapContentPart(part: ContextMessage['content'][number]): MessageContent {
  switch (part.type) {
    case 'text':
      return { type: 'text', text: part.text, presentation: readTextPresentation(part.presentation) };
    case 'think': {
      const sig = part.encrypted;
      return sig !== undefined
        ? { type: 'thinking', thinking: part.think, signature: sig }
        : { type: 'thinking', thinking: part.think };
    }
    case 'image_url': {
      const ref = parseDaemonFileUrl(part.imageUrl.url);
      const originalFileId = part.imageUrl.originalFileId;
      return ref !== undefined
        ? {
            type: 'image',
            source: { kind: 'session_media', file_id: ref.fileId },
            name: part.imageUrl.name,
            ...(originalFileId !== undefined && originalFileId !== ref.fileId ? { original_file_id: originalFileId } : {}),
          }
        : {
            type: 'image',
            source: { kind: 'url', url: part.imageUrl.url, id: part.imageUrl.id },
            name: part.imageUrl.name,
            ...(originalFileId !== undefined ? { original_file_id: originalFileId } : {}),
          };
    }
    case 'audio_url': {
      const ref = parseDaemonFileUrl(part.audioUrl.url);
      if (ref !== undefined) return { type: 'audio', source: { kind: 'session_media', file_id: ref.fileId }, name: part.audioUrl.name };
      const data = /^data:([^;]+);base64,([\s\S]*)$/u.exec(part.audioUrl.url);
      return data === null
        ? { type: 'audio', source: { kind: 'url', url: part.audioUrl.url, id: part.audioUrl.id }, name: part.audioUrl.name }
        : { type: 'audio', source: { kind: 'base64', media_type: data[1]!, data: data[2]! }, name: part.audioUrl.name };
    }
    case 'video_url': {
      const ref = parseDaemonFileUrl(part.videoUrl.url);
      return ref !== undefined
        ? { type: 'video', source: { kind: 'session_media', file_id: ref.fileId }, name: part.videoUrl.name }
        : { type: 'video', source: { kind: 'url', url: part.videoUrl.url, id: part.videoUrl.id }, name: part.videoUrl.name };
    }
  }
}

function buildProtocolContent(msg: ContextMessage): MessageContent[] {
  if (msg.role === 'tool') {
    if (msg.toolCallId === undefined) {
      return msg.content.map((p) => mapContentPart(p));
    }
    const hasMediaPart = msg.content.some(
      (p) => p.type === 'image_url' || p.type === 'video_url' || p.type === 'audio_url',
    );
    const output: unknown = hasMediaPart
      ? msg.content
      : msg.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
    const part: MessageContent =
      msg.isError === true
        ? {
            type: 'tool_result',
            tool_call_id: msg.toolCallId,
            output,
            is_error: true,
          }
        : {
            type: 'tool_result',
            tool_call_id: msg.toolCallId,
            output,
          };
    return [part];
  }

  const base = msg.content.map((p) => mapContentPart(p));

  if (msg.role === 'assistant' && msg.toolCalls.length > 0) {
    for (const call of msg.toolCalls) {
      let parsedInput: unknown = call.arguments;
      if (typeof call.arguments === 'string') {
        try {
          parsedInput = JSON.parse(call.arguments);
        } catch {
          parsedInput = call.arguments;
        }
      }
      const part: ToolUseContent = {
        type: 'tool_use',
        tool_call_id: call.id,
        tool_name: call.name,
        input: parsedInput,
      };
      base.push(part);
    }
  }

  return base;
}


export function toProtocolMessage(
  sessionId: string,
  index: number,
  msg: ContextMessage,
  sessionCreatedAtMs: number,
  createdAtMsOverride?: number,
): Message {
  const id = contextTranscriptMessageId(sessionId, index, msg);
  const role = toProtocolRole(msg.role);
  const content = buildProtocolContent(msg);
  const createdAtMs = createdAtMsOverride ?? sessionCreatedAtMs + index;
  const metadata = msg.origin !== undefined ? { origin: msg.origin } : undefined;
  return {
    id,
    session_id: sessionId,
    role,
    content,
    created_at: new Date(createdAtMs).toISOString(),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}
