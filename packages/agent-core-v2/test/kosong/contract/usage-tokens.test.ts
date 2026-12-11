import { describe, expect, it, vi } from 'vitest';

import type { Message } from '#/kosong/contract/message';
import {
  estimateTokens,
  estimateTokensForContentPart,
  estimateTokensForMessage,
  estimateTokensForMessages,
  estimateTokensForTools,
  MEDIA_TOKEN_ESTIMATE,
} from '#/kosong/contract/tokens';
import { addUsage, emptyUsage, grandTotal, inputTotal } from '#/kosong/contract/usage';

describe('TokenUsage aggregation', () => {
  it('emptyUsage is all zeros', () => {
    expect(emptyUsage()).toEqual({
      inputOther: 0,
      output: 0,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    });
  });

  it('addUsage sums every counter', () => {
    const a = { inputOther: 1, output: 2, inputCacheRead: 3, inputCacheCreation: 4 };
    const b = { inputOther: 10, output: 20, inputCacheRead: 30, inputCacheCreation: 40 };
    expect(addUsage(a, b)).toEqual({
      inputOther: 11,
      output: 22,
      inputCacheRead: 33,
      inputCacheCreation: 44,
    });
  });

  it('inputTotal sums all input counters, grandTotal adds output', () => {
    const usage = { inputOther: 5, output: 7, inputCacheRead: 11, inputCacheCreation: 13 };
    expect(inputTotal(usage)).toBe(29);
    expect(grandTotal(usage)).toBe(36);
  });
});

describe('estimateTokens', () => {
  it('estimates ASCII at four characters per token', () => {
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
  });

  it('estimates non-ASCII at one token per character', () => {
    expect(estimateTokens('你好')).toBe(2);
    expect(estimateTokens('ab你')).toBe(2);
  });
});

describe('estimateTokensForMessage(s)', () => {
  it('counts role, content, and tool calls', () => {
    const message: Message = {
      role: 'assistant',
      content: [{ type: 'text', text: 'abcd' }],
      toolCalls: [{ type: 'function', id: 'c1', name: 'tool', arguments: '{}' }],
    };
    const expected =
      estimateTokens('assistant') +
      estimateTokens('abcd') +
      estimateTokens('tool') +
      estimateTokens('"{}"');
    expect(estimateTokensForMessage(message)).toBe(expected);
  });

  it('sums messages and memoizes per message object', () => {
    const message: Message = {
      role: 'user',
      content: [{ type: 'text', text: 'hello world' }],
      toolCalls: [],
    };
    const first = estimateTokensForMessage(message);
    message.content.push({ type: 'text', text: 'mutated after the fact' });
    expect(estimateTokensForMessage(message)).toBe(first);
    expect(estimateTokensForMessages([message, message])).toBe(first * 2);
  });

  it('counts media parts with the flat media estimate', () => {
    expect(
      estimateTokensForContentPart({ type: 'image_url', imageUrl: { url: 'data:image/png;base64,AAAA' } }),
    ).toBe(MEDIA_TOKEN_ESTIMATE);
    expect(
      estimateTokensForContentPart({ type: 'video_url', videoUrl: { url: 'data:video/mp4;base64,AAAA' } }),
    ).toBe(MEDIA_TOKEN_ESTIMATE);
    expect(estimateTokensForContentPart({ type: 'think', think: 'abcd' })).toBe(1);
  });

  it('estimates audio and video by duration when the part carries it', () => {
    expect(
      estimateTokensForContentPart({
        type: 'audio_url',
        audioUrl: { url: 'kimi-file://f_audio', durationSeconds: 120 },
      }),
    ).toBe(3840);
    expect(
      estimateTokensForContentPart({
        type: 'video_url',
        videoUrl: { url: 'kimi-file://f_video', durationSeconds: 60 },
      }),
    ).toBe(15480);
  });

  it('estimates audio and video by byte size when no duration is known', () => {
    expect(
      estimateTokensForContentPart({
        type: 'audio_url',
        audioUrl: { url: 'kimi-file://f_audio', size: 1024 * 1024 },
      }),
    ).toBe(8192);
    expect(
      estimateTokensForContentPart({
        type: 'video_url',
        videoUrl: { url: 'kimi-file://f_video', size: 10 * 1024 * 1024 },
      }),
    ).toBe(20480);
    expect(
      estimateTokensForContentPart({
        type: 'audio_url',
        audioUrl: { url: 'kimi-file://f_audio', attachment: { fileId: 'f_audio', mimeType: 'audio/mpeg', size: 512 * 1024 } },
      }),
    ).toBe(4096);
  });

  it('falls back to the flat floor for tiny or unknown-size media', () => {
    expect(
      estimateTokensForContentPart({
        type: 'audio_url',
        audioUrl: { url: 'https://example.com/audio.mp3' },
      }),
    ).toBe(MEDIA_TOKEN_ESTIMATE);
    expect(
      estimateTokensForContentPart({
        type: 'video_url',
        videoUrl: { url: 'kimi-file://f_video', durationSeconds: 3 },
      }),
    ).toBe(MEDIA_TOKEN_ESTIMATE);
  });

  it('prefers duration over byte size when both are present', () => {
    expect(
      estimateTokensForContentPart({
        type: 'video_url',
        videoUrl: { url: 'kimi-file://f_video', durationSeconds: 60, size: 10 * 1024 * 1024 },
      }),
    ).toBe(15480);
  });
});

describe('estimateTokensForTools', () => {
  it('counts name, description, and serialized parameters', () => {
    const tool = { name: 'read', description: 'Read a file', parameters: { type: 'object' } };
    const expected =
      estimateTokens('read') +
      estimateTokens('Read a file') +
      estimateTokens(JSON.stringify({ type: 'object' }));
    expect(estimateTokensForTools([tool])).toBe(expected);
  });

  it('serializes one parameters object once across repeated estimates', () => {
    const parameters = { type: 'object', properties: { path: { type: 'string' } } };
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      const first = estimateTokensForTools([{ name: 'read', description: 'Read', parameters }]);
      const second = estimateTokensForTools([{ name: 'read', description: 'Read', parameters }]);
      expect(second).toBe(first);
      expect(stringify.mock.calls.filter(([value]) => value === parameters)).toHaveLength(1);
    } finally {
      stringify.mockRestore();
    }
  });
});
