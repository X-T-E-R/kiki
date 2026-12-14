import { describe, expect, it } from 'vitest';

import { collectTargetedForkCopyFilter } from '#/workspace/sessionLifecycle/internal/forkRetainedResources';
import { sliceMainRecordsAtTurn } from '#/workspace/sessionLifecycle/internal/forkTurnSlice';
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

  it('excludes resources only referenced by undone turns after context.undo replacement while keeping shared and earlier-prefix media', () => {
    const hashShared = '1'.repeat(64);
    const hashPrefix = '2'.repeat(64);
    const hashUndoneB = '3'.repeat(64);

    const wireWithEditUndo: WireRecord[] = [
      { type: 'metadata', protocol_version: '1.6', created_at: 1 },
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'p0',
        origin: { kind: 'user' },
        input: [
          { type: 'text', text: 'earlier prefix turn' },
          { type: 'image_url', imageUrl: { url: 'kimi-file://f_prefix', originalFileId: 'f_prefix_orig' } },
        ],
        time: 2,
      },
      {
        type: 'context.append_message',
        time: 2,
        message: {
          id: 'u0',
          role: 'user',
          origin: { kind: 'user' },
          content: [
            { type: 'text', text: 'earlier prefix turn' },
            { type: 'image_url', imageUrl: { url: 'kimi-file://f_prefix', originalFileId: 'f_prefix_orig' } },
            { type: 'image_url', imageUrl: { url: `blobref:image/png;${hashPrefix}` } },
          ],
          toolCalls: [],
        },
      },
      { type: 'subagent.spawned', subagentId: 'sub-prefix', taskId: 'task-p', time: 3 },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 4 },
      {
        type: 'turn.prompt',
        turnId: 1,
        promptId: 'pA',
        origin: { kind: 'user' },
        input: [
          { type: 'text', text: 'first turn A' },
          { type: 'image_url', imageUrl: { url: 'kimi-file://f_shared', originalFileId: 'f_shared_orig' } },
          { type: 'audio_url', audioUrl: { url: 'kimi-file://f_old_a_only' } },
        ],
        time: 5,
      },
      {
        type: 'context.append_message',
        time: 5,
        message: {
          id: 'uA',
          role: 'user',
          origin: { kind: 'user' },
          content: [
            { type: 'text', text: 'first turn A' },
            { type: 'image_url', imageUrl: { url: 'kimi-file://f_shared', originalFileId: 'f_shared_orig' } },
            { type: 'audio_url', audioUrl: { url: 'kimi-file://f_old_a_only' } },
          ],
          toolCalls: [],
        },
      },
      { type: 'turn.ended', turnId: 1, reason: 'completed', time: 6 },
      {
        type: 'turn.prompt',
        turnId: 2,
        promptId: 'pB',
        origin: { kind: 'user' },
        input: [
          { type: 'text', text: 'EXCLUDED-B /home/ephemeral/ws/s1/attachments/f_only_b-second-only.ogg' },
          { type: 'audio_url', audioUrl: { url: 'kimi-file://f_only_b', id: 'f_only_b' } },
        ],
        time: 7,
      },
      {
        type: 'context.append_message',
        time: 7,
        message: {
          id: 'uB',
          role: 'user',
          origin: { kind: 'user' },
          content: [
            { type: 'text', text: 'EXCLUDED-B /home/ephemeral/ws/s1/attachments/f_only_b-second-only.ogg' },
            { type: 'audio_url', audioUrl: { url: 'kimi-file://f_only_b', id: 'f_only_b' } },
            { type: 'image_url', imageUrl: { url: `blobref:main:${hashUndoneB}` } },
          ],
          toolCalls: [],
        },
      },
      { type: 'subagent.spawned', subagentId: 'sub-undone', taskId: 'task-u', time: 8 },
      { type: 'turn.ended', turnId: 2, reason: 'completed', time: 9 },
      {
        type: 'context.undo',
        count: 2,
        time: 10,
        replacementPrompt: {
          promptId: 'pA2',
          userMessageId: 'uA',
          message: {
            id: 'uA',
            role: 'user',
            origin: { kind: 'user' },
            content: [
              { type: 'text', text: 'revised-first /home/ephemeral/ws/s1/attachments/f_shared-keep.png' },
              { type: 'image_url', imageUrl: { url: 'kimi-file://f_shared', originalFileId: 'f_shared_orig' } },
              { type: 'image_url', imageUrl: { url: `blobref:image/png;${hashShared}` } },
            ],
            toolCalls: [],
          },
        },
      },
    ];

    const beforeEdit = sliceMainRecordsAtTurn(wireWithEditUndo.slice(0, -1), 's1', 1, true, 'uA');
    const afterEdit = sliceMainRecordsAtTurn(wireWithEditUndo, 's1', 1, true, 'uA');
    expect([...(afterEdit.excludedSubagentIds ?? [])]).toEqual(['sub-undone']);

    const retainedAfterEdit = new Set(['main', 'sub-prefix']);
    const filterBefore = collectTargetedForkCopyFilter({
      recordsByAgent: new Map([['main', beforeEdit.records]]),
      retainedAgentIds: new Set(['main', 'sub-prefix']),
      sourceSessionDir: '/home/ephemeral/ws/s1',
      sourceMediaFileIds: new Set(['f_prefix', 'f_prefix_orig', 'f_shared', 'f_shared_orig', 'f_old_a_only', 'f_only_b']),
    });
    const filterAfter = collectTargetedForkCopyFilter({
      recordsByAgent: new Map([['main', afterEdit.records]]),
      retainedAgentIds: retainedAfterEdit,
      sourceSessionDir: '/home/ephemeral/ws/s1',
      sourceMediaFileIds: new Set(['f_prefix', 'f_prefix_orig', 'f_shared', 'f_shared_orig', 'f_old_a_only', 'f_only_b']),
    });

    expect(filterBefore.shouldCopyFile('media/f_old_a_only.ogg')).toBe(true);
    expect(filterBefore.shouldCopyFile('media/f_only_b.ogg')).toBe(false);

    expect(filterAfter.shouldCopyFile('media/f_prefix.png')).toBe(true);
    expect(filterAfter.shouldCopyFile('media/f_prefix_orig.png')).toBe(true);
    expect(filterAfter.shouldCopyFile('media/f_shared.png')).toBe(true);
    expect(filterAfter.shouldCopyFile('media/meta/f_shared.json')).toBe(true);
    expect(filterAfter.shouldCopyFile('media/f_shared_orig.png')).toBe(true);
    expect(filterAfter.shouldCopyFile('attachments/f_shared-keep.png')).toBe(true);
    expect(filterAfter.shouldCopyFile(`agents/main/blobs/${hashPrefix}`)).toBe(true);
    expect(filterAfter.shouldCopyFile(`agents/main/blobs/${hashShared}`)).toBe(true);

    expect(filterAfter.shouldCopyFile('media/f_old_a_only.ogg')).toBe(false);
    expect(filterAfter.shouldCopyFile('media/f_only_b.ogg')).toBe(false);
    expect(filterAfter.shouldCopyFile('media/meta/f_only_b.json')).toBe(false);
    expect(filterAfter.shouldCopyFile('attachments/f_only_b-second-only.ogg')).toBe(false);
    expect(filterAfter.shouldCopyFile(`agents/main/blobs/${hashUndoneB}`)).toBe(false);
    expect(filterAfter.shouldEnterDir('agents/sub-prefix')).toBe(true);
    expect(filterAfter.shouldEnterDir('agents/sub-undone')).toBe(false);
  });
});
