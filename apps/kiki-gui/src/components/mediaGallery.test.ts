import { describe, expect, it } from 'vitest';
import type { Block, MessageBlock, ToolBlock } from '@kiki/session-core/session';
import {
  blockGalleryImages,
  extractMarkdownImageEntries,
  galleryImageId,
  orderedGalleryImages,
  resolveGalleryImages,
  type GalleryImage,
} from './mediaGallery';

function entry(id: string, order: readonly number[], agentId = 'main'): GalleryImage {
  return { id, agentId, order, item: { kind: 'image', url: id } };
}

describe('gallery order', () => {
  it('keeps source order and drops another agent and duplicate ids', () => {
    const images = orderedGalleryImages([
      entry('late', [1, 1, 1]),
      entry('early', [1, 0, 40]),
      entry('other', [0, 1, 0], 'other'),
      entry('late', [0, 1, 0]),
    ], 'main');
    expect(images.map((image) => image.id)).toEqual(['late', 'early']);
  });

  it('preserves separate tool occurrences of the same file but folds registration of the same slot', () => {
    const blocks = [
      { id: 'tool-first', media: [{ kind: 'image', fileId: 'same' }] },
      { id: 'tool-second', media: [{ kind: 'image', fileId: 'same' }] },
    ] as unknown as readonly Block[];
    const source = blockGalleryImages(blocks, 'main');
    const images = orderedGalleryImages([...source, { ...source[1]!, order: [1, 1, 0] }], 'main');
    expect(images.map((image) => image.occurrenceId)).toEqual(['["tool-first",1,0]', '["tool-second",1,0]']);
    expect(images.map((image) => image.id)).toEqual(['main:file:same', 'main:file:same']);
  });

  it('reads attachment index from the block list and skips crops and non-images', () => {
    const blocks = [
      { media: [
        { kind: 'image', fileId: 'a' },
        { kind: 'file', fileId: 'notes' },
        { kind: 'image', fileId: 'crop', detail: { agentId: 'main', attachmentId: 'crop' } },
      ] },
      { media: [{ kind: 'image', url: 'https://example.test/b.png' }] },
    ] as unknown as readonly Block[];
    const images = blockGalleryImages(blocks, 'main');
    expect(images.map((image) => image.id)).toEqual(['main:file:a', 'main:url:https://example.test/b.png']);
    expect(images.map((image) => image.order)).toEqual([[0, 1, 0], [1, 1, 0]]);
    expect(galleryImageId({ kind: 'image' }, 'main')).toBeUndefined();
  });

  it('re-projects stale registered block indices after older-history prepend and mid-list turn expansion', () => {
    const old0 = { id: 'old-0', kind: 'assistant', text: '', streaming: false, createdAt: undefined, media: [{ kind: 'image', fileId: 'img-old-0' }] } as unknown as Block;
    const old1 = { id: 'old-1', kind: 'assistant', text: '', streaming: false, createdAt: undefined, media: [{ kind: 'image', fileId: 'img-old-1' }] } as unknown as Block;
    const stepMid = { id: 'step-mid', kind: 'tool', toolCallId: 'c-mid', name: 'ReadMediaFile', status: 'done', argsText: '', args: {}, display: undefined, description: undefined, output: undefined, isError: undefined, durationMs: undefined, progressText: undefined, media: [{ kind: 'image', fileId: 'img-mid' }] } as unknown as Block;
    const later = { id: 'later', kind: 'assistant', text: '', streaming: false, createdAt: undefined, media: [{ kind: 'image', fileId: 'img-later' }] } as unknown as Block;
    const blocks = [old0, old1, stepMid, later];

    // Simulate stale mount-time registrations from before history prepend & step hydration,
    // plus a removed block and an unowned preview-tab image (blockId: undefined).
    const staleRegistered: GalleryImage[] = [
      {
        id: 'main:file:img-later',
        agentId: 'main',
        order: [0, 1, 0],
        occurrenceId: '["later",1,0]',
        blockId: 'later',
        item: { kind: 'image', fileId: 'img-later' },
      },
      {
        id: 'main:file:img-removed',
        agentId: 'main',
        order: [0, 1, 0],
        occurrenceId: '["removed",1,0]',
        blockId: 'removed',
        item: { kind: 'image', fileId: 'img-removed' },
      },
      {
        id: 'main:path:/work/readme-fig.png',
        agentId: 'main',
        order: [0, 0, 0],
        blockId: undefined,
        item: { kind: 'image', path: '/work/readme-fig.png' },
      },
    ];

    const resolved = resolveGalleryImages({ blocks, registered: staleRegistered, agentId: 'main' });
    expect(resolved.map((img) => img.item.fileId)).toEqual(['img-old-0', 'img-old-1', 'img-mid', 'img-later']);
    expect(resolved.map((img) => img.order[0])).toEqual([0, 1, 2, 3]);
  });

  it('extracts tool output media, media-job artifacts, message visual attachments, and unmounted Markdown images in exact order', () => {
    const dataUrl = 'data:image/png;base64,AAAA';
    const toolOutputBlock: ToolBlock = {
      kind: 'tool',
      id: 'tool-out',
      toolCallId: 'c1',
      name: 'ReadMediaFile',
      status: 'done',
      argsText: '',
      args: {},
      display: undefined,
      description: undefined,
      output: [{ type: 'image_url', imageUrl: { url: dataUrl } }],
      isError: undefined,
      durationMs: undefined,
      progressText: undefined,
    };
    const mediaJobBlock: ToolBlock = {
      kind: 'tool',
      id: 'tool-job',
      toolCallId: 'c2',
      name: 'generate',
      status: 'done',
      argsText: '',
      args: {},
      display: undefined,
      description: undefined,
      output: JSON.stringify({
        type: 'media_generation',
        job: {
          job_id: 'j1',
          state: 'completed',
          artifacts: [
            { id: 'a-z', kind: 'image', role: 'original', complete: true, file_id: 'art-z', name: 'z.png', mime: 'image/png', bytes: 10 },
            { id: 'a-a', kind: 'image', role: 'original', complete: true, file_id: 'art-a', name: 'a.png', mime: 'image/png', bytes: 10 },
          ],
        },
      }),
      isError: undefined,
      durationMs: undefined,
      progressText: undefined,
    };
    const msgBlock: MessageBlock = {
      kind: 'message',
      id: 'msg-1',
      origin: 'send_message',
      status: 'sent',
      text: 'See ![inline](kimi-file://md-z)',
      attachments: [
        { blobId: 'att-z', path: 'z.png', kind: 'image', mimeType: 'image/png' },
        { blobId: 'att-vid', path: 'clip.mp4', kind: 'video', mimeType: 'video/mp4' },
        { blobId: 'att-a', path: 'a.png', kind: 'image', mimeType: 'image/png' },
      ],
      deliveredTo: ['internal'],
    };
    const assistantText = 'Intro:\n![first](kimi-file://asst-z)\n\n```md\n![code-example](kimi-file://ignored)\n```\n\n![second](kimi-file://asst-a)';
    const assistantBlock = {
      kind: 'assistant',
      id: 'asst-1',
      text: assistantText,
      media: [
        { kind: 'image', fileId: 'asst-z' },
        { kind: 'image', fileId: 'asst-extra' },
      ],
      streaming: false,
      createdAt: undefined,
    } as unknown as Block;

    const images = blockGalleryImages([toolOutputBlock, mediaJobBlock, msgBlock, assistantBlock], 'main', { sessionId: 's1' });
    const firstOffset = assistantText.indexOf('![first]');
    const secondOffset = assistantText.indexOf('![second]');
    expect(images.map((img) => ({ id: img.id, order: img.order, occ: img.occurrenceId }))).toEqual([
      { id: `main:url:${dataUrl}`, order: [0, 1, 0], occ: '["tool-out",1,0]' },
      { id: 'main:file:art-z', order: [1, 2, 0], occ: '["tool-job",2,0]' },
      { id: 'main:file:art-a', order: [1, 2, 1], occ: '["tool-job",2,1]' },
      { id: 'main:file:md-z', order: [2, 0, 4], occ: '["msg-1",0,4]' },
      { id: 'main:file:att-z', order: [2, 1, 0], occ: '["msg-1",1,0]' },
      { id: 'main:file:att-a', order: [2, 1, 2], occ: '["msg-1",1,2]' },
      { id: 'main:file:asst-z', order: [3, 0, firstOffset], occ: `["asst-1",0,${firstOffset}]` },
      { id: 'main:file:asst-a', order: [3, 0, secondOffset], occ: `["asst-1",0,${secondOffset}]` },
      { id: 'main:file:asst-extra', order: [3, 1, 1], occ: '["asst-1",1,1]' },
    ]);
  });

  it('scans Markdown images skipping code fences and inline code while preserving verbatim offsets', () => {
    const md = 'Inline `![nope](https://example.test/nope.png)` then ![z](https://example.test/z.png)\n\n![a](https://example.test/a.png)';
    const entries = extractMarkdownImageEntries(md);
    expect(entries.map((e) => ({ url: e.item.url, offset: e.offset }))).toEqual([
      { url: 'https://example.test/z.png', offset: md.indexOf('![z]') },
      { url: 'https://example.test/a.png', offset: md.indexOf('![a]') },
    ]);
  });

  it('skips HTML comments, blockquoted fences, and 4-space/tab indented code blocks without suppressing real block.media', () => {
    const md = [
      '    ![indent-start](kimi-file://real-1)',
      '',
      '<!-- ![comment-inline](kimi-file://real-2) -->',
      '',
      '<!--',
      '![comment-multi](kimi-file://real-3)',
      '<img src="https://example.test/comment-raw.png" alt="c" />',
      '-->',
      '',
      '> ```md',
      '> ![quoted-fence](kimi-file://real-4)',
      '> ```',
      '> ![quoted-real](https://example.test/quoted-real.png)',
      '',
      '> ~~~',
      '> ![quoted-tilde](https://example.test/quoted-tilde.png)',
      '> ~~~',
      '',
      'Paragraph before indented code:',
      '',
      '\t![tab-indent](kimi-file://real-5)',
      '    ![space-indent](https://example.test/space-indent.png)',
      '',
      '![visible-end](https://example.test/visible-end.png)',
    ].join('\n');

    const entries = extractMarkdownImageEntries(md);
    expect(entries.map((e) => ({ url: e.item.url, offset: e.offset }))).toEqual([
      { url: 'https://example.test/quoted-real.png', offset: md.indexOf('![quoted-real]') },
      { url: 'https://example.test/visible-end.png', offset: md.indexOf('![visible-end]') },
    ]);

    const assistantBlock = {
      kind: 'assistant',
      id: 'asst-non-rendered',
      text: md,
      media: [
        { kind: 'image', fileId: 'real-1' },
        { kind: 'image', fileId: 'real-2' },
        { kind: 'image', fileId: 'real-4' },
        { kind: 'image', fileId: 'real-5' },
      ],
      streaming: false,
      createdAt: undefined,
    } as unknown as Block;

    const gallery = blockGalleryImages([assistantBlock], 'main');
    expect(gallery.map((img) => ({ id: img.id, order: img.order }))).toEqual([
      { id: 'main:url:https://example.test/quoted-real.png', order: [0, 0, md.indexOf('![quoted-real]')] },
      { id: 'main:url:https://example.test/visible-end.png', order: [0, 0, md.indexOf('![visible-end]')] },
      { id: 'main:file:real-1', order: [0, 1, 0] },
      { id: 'main:file:real-2', order: [0, 1, 1] },
      { id: 'main:file:real-4', order: [0, 1, 2] },
      { id: 'main:file:real-5', order: [0, 1, 3] },
    ]);
  });

  it('never fabricates original references from tool args or host paths, and preserves an engine-archived blobref original', () => {
    const hashA = '1'.repeat(64);
    const hashB = '2'.repeat(64);
    const hashC = '3'.repeat(64);
    const originalHash = '4'.repeat(64);
    const downsampledBlock: ToolBlock = {
      kind: 'tool',
      id: 'tool-downsampled',
      toolCallId: 'c-down',
      name: 'ReadMediaFile',
      status: 'done',
      argsText: '',
      args: { path: '/work/big.png' },
      display: undefined,
      description: undefined,
      output: [
        { type: 'text', text: '<image path="/work/big.png">' },
        { type: 'image_url', imageUrl: { url: `blobref:image/jpeg;${hashA}` } },
        { type: 'text', text: '</image>' },
      ],
      note: '<system>Read image file. The attached image was downsampled to 2000x1500 pixels (image/jpeg, 180.0 KB).</system>',
      isError: false,
      durationMs: undefined,
      progressText: undefined,
    };
    const sshUriBlock: ToolBlock = {
      kind: 'tool',
      id: 'tool-ssh-uri',
      toolCallId: 'c-ssh-uri',
      name: 'ReadMediaFile',
      status: 'done',
      argsText: '',
      args: { path: 'ssh://gpu/work/plot.png' },
      display: undefined,
      description: undefined,
      output: [
        { type: 'text', text: '<image path="ssh://gpu/work/plot.png">' },
        { type: 'image_url', imageUrl: { url: `blobref:image/jpeg;${hashB}` } },
        { type: 'text', text: '</image>' },
      ],
      note: '<system>host: gpu. The attached image was downsampled to 2000x1500 pixels.</system>',
      isError: false,
      durationMs: undefined,
      progressText: undefined,
    };
    const archivedBlock: ToolBlock = {
      kind: 'tool',
      id: 'tool-archived',
      toolCallId: 'c-archived',
      name: 'ReadMediaFile',
      status: 'done',
      argsText: '',
      args: { path: '/work/big.png' },
      display: undefined,
      description: undefined,
      output: [
        { type: 'text', text: '<image path="/work/big.png">' },
        { type: 'image_url', imageUrl: { url: `blobref:image/jpeg;${hashC}`, originalFileId: `blobref:main:${originalHash}` } },
        { type: 'text', text: '</image>' },
      ],
      note: '<system>The attached image was downsampled to 2000x1500 pixels.</system>',
      isError: false,
      durationMs: undefined,
      progressText: undefined,
    };

    const images = blockGalleryImages([downsampledBlock, sshUriBlock, archivedBlock], 'main');
    expect(images).toHaveLength(3);

    // A downsampled read never earns a host-path original: the gallery shows
    // the immutable compressed snapshot alone rather than re-reading whatever
    // the mutable source path holds today.
    expect(images[0]?.item.fileId).toBe(`blobref:main:${hashA}`);
    expect(images[0]?.item.path).toBeUndefined();
    expect(images[0]?.item.originalFileId).toBeUndefined();
    expect(images[0]?.item).not.toHaveProperty('originalPath');

    // ssh:// URIs without a host argument and SSH runtime reads are equally
    // excluded — no local path is ever minted as their original.
    expect(images[1]?.item.fileId).toBe(`blobref:main:${hashB}`);
    expect(images[1]?.item.originalFileId).toBeUndefined();
    expect(images[1]?.item).not.toHaveProperty('originalPath');

    // The engine-archived immutable original survives projection as a blobref,
    // which the session media route serves content-addressed.
    expect(images[2]?.item.fileId).toBe(`blobref:main:${hashC}`);
    expect(images[2]?.item.originalFileId).toBe(`blobref:main:${originalHash}`);
    expect(images[2]?.item).not.toHaveProperty('originalPath');
  });
});
