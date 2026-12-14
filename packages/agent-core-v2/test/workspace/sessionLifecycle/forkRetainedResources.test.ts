import { describe, expect, it } from 'vitest';

import { collectTargetedForkCopyFilter } from '#/workspace/sessionLifecycle/internal/forkRetainedResources';
import type { WireRecord } from '#/wire/record';

describe('collectTargetedForkCopyFilter', () => {
  it('retains only media, originalFileId, attachments, blobs, originals, host-pinned, and outcomes referenced by retained prefix', () => {
    const hashA = 'a'.repeat(64);
    const hashMimeA = 'b'.repeat(64);
    const hashSub = 'c'.repeat(64);
    const hashTruncated = 'd'.repeat(64);
    const hostKeep = `hp_${'1'.repeat(32)}`;
    const hostDrop = `hp_${'2'.repeat(32)}`;

    const mainRecords: WireRecord[] = [
      { type: 'metadata', created_at: 1 },
      {
        type: 'context.append_message',
        time: 2,
        message: {
          id: 'msg-a',
          role: 'user',
          origin: { kind: 'user' },
          content: [
            {
              type: 'text',
              text: 'Attached image "photo.png": /home/ephemeral/ws/s1/attachments/f_a-photo.png — already visible',
              presentation: {
                spans: [
                  {
                    start: 0,
                    end: 10,
                    kind: 'attachment',
                    attachment: { path: '/home/ephemeral/ws/s1/attachments/f_a-photo.png', name: 'photo.png', mime: 'image/png', size: 10 },
                  },
                ],
              },
            },
            {
              type: 'image_url',
              imageUrl: {
                url: 'kimi-file://f_a_comp',
                originalFileId: 'f_a',
                name: 'photo.png',
              },
            },
            {
              type: 'image_url',
              imageUrl: { url: `blobref:image/png;${hashMimeA}` },
            },
            {
              type: 'video_url',
              videoUrl: { url: `hostref:${hostKeep}` },
            },
            {
              type: 'text',
              text: 'Original saved at /home/ephemeral/ws/s1/media-originals/orig_keep.png',
            },
          ],
          toolCalls: [],
        },
      },
      {
        type: 'tool.result',
        time: 3,
        output: `saved blobref:main:${hashA}`,
      },
      {
        type: 'prompt.enqueued',
        time: 4,
        message: {
          id: 'msg-b-queued',
          role: 'user',
          content: [{ type: 'audio_url', audioUrl: { url: 'kimi-file://f_a-2', id: 'f_a-2' } }],
        },
      },
    ];

    const subRecords: WireRecord[] = [
      { type: 'metadata', created_at: 1 },
      { type: 'tool.result', time: 2, output: `blobref:sub-keep:${hashSub}` },
    ];

    const filter = collectTargetedForkCopyFilter({
      recordsByAgent: new Map([
        ['main', mainRecords],
        ['sub-keep', subRecords],
      ]),
      retainedAgentIds: new Set(['main', 'sub-keep']),
      sourceSessionDir: '/home/ephemeral/ws/s1',
      sourceAgents: {
        main: { type: 'main' },
        'sub-keep': { type: 'sub', outcomeRef: 'agent-outcomes/11111111-1111-1111-1111-111111111111.json' } as never,
        'sub-drop': { type: 'sub', outcomeRef: 'agent-outcomes/22222222-2222-2222-2222-222222222222.json' } as never,
      },
      sourceMediaFileIds: new Set(['f_a', 'f_a_comp', 'f_a-2', 'f_b']),
    });

    expect(filter.shouldEnterDir('agents/main')).toBe(true);
    expect(filter.shouldEnterDir('agents/sub-keep')).toBe(true);
    expect(filter.shouldEnterDir('agents/sub-drop')).toBe(false);
    expect(filter.shouldEnterDir('agents/main/tasks')).toBe(false);
    expect(filter.shouldEnterDir('agents/main/cron')).toBe(false);

    expect(filter.shouldCopyFile('media/f_a.png')).toBe(true);
    expect(filter.shouldCopyFile('media/meta/f_a.json')).toBe(true);
    expect(filter.shouldCopyFile('media/f_a_comp.jpg')).toBe(true);
    expect(filter.shouldCopyFile('media/meta/f_a_comp.json')).toBe(true);
    expect(filter.shouldCopyFile('media/f_a-2.ogg')).toBe(false);
    expect(filter.shouldCopyFile('media/meta/f_a-2.json')).toBe(false);
    expect(filter.shouldCopyFile('media/f_b.ogg')).toBe(false);
    expect(filter.shouldCopyFile('media/meta/f_b.json')).toBe(false);

    expect(filter.shouldCopyFile('attachments/f_a-photo.png')).toBe(true);
    expect(filter.shouldCopyFile('attachments/f_a.wav')).toBe(true);
    expect(filter.shouldCopyFile('attachments/f_a-2-voice.ogg')).toBe(false);
    expect(filter.shouldCopyFile('attachments/f_a-2.wav')).toBe(false);
    expect(filter.shouldCopyFile('attachments/f_b-voice.ogg')).toBe(false);

    expect(filter.shouldCopyFile('media-originals/orig_keep.png')).toBe(true);
    expect(filter.shouldCopyFile('media-originals/orig_drop.png')).toBe(false);

    expect(filter.shouldCopyFile(`host-pinned/${hostKeep}.json`)).toBe(true);
    expect(filter.shouldCopyFile(`host-pinned/${hostDrop}.json`)).toBe(false);

    expect(filter.shouldCopyFile(`agents/main/blobs/${hashA}`)).toBe(true);
    expect(filter.shouldCopyFile(`agents/main/blobs/${hashMimeA}`)).toBe(true);
    expect(filter.shouldCopyFile(`agents/main/blobs/${hashTruncated}`)).toBe(false);
    expect(filter.shouldCopyFile(`agents/sub-keep/blobs/${hashSub}`)).toBe(true);
    expect(filter.shouldCopyFile(`agents/sub-drop/blobs/${hashSub}`)).toBe(false);

    expect(filter.shouldCopyFile('agent-outcomes/11111111-1111-1111-1111-111111111111.json')).toBe(true);
    expect(filter.shouldCopyFile('agent-outcomes/22222222-2222-2222-2222-222222222222.json')).toBe(false);
  });
});
