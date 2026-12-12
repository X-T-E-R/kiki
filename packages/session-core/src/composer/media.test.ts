import { describe, expect, it } from 'vitest';

import type { Message } from '@kiki/protocol';

import {
  FILE_LINK_SENTINEL,
  FILE_TEXT_REFERENCE_SENTINEL,
  documentPreviewFormatOf,
  enrichDownsampledToolMedia,
  extOf,
  extractToolOutputMedia,
  findFileReferences,
  formatBytes,
  isAppRouteHref,
  isInlineCodeFileReference,
  isLocalFileLinkTarget,
  isNetworkHostTarget,
  joinPath,
  mediaFromContentParts,
  mediaRefWithAttachmentDetail,
  normalizeNetworkHostHref,
  previewKindOf,
  resolveFileHref,
  resolveFileReference,
  resolveHostPath,
  splitFilePosition,
  toolResultMedia,
  unwrapFileLinkTarget,
  wrapFileLinkTarget,
} from './media';

describe('mediaRefWithAttachmentDetail', () => {
  const placeholder = { kind: 'file' as const, detail: { agentId: 'main', attachmentId: 'turn.att1' } };

  it('re-types an omitted image placeholder from its detail media type', () => {
    expect(mediaRefWithAttachmentDetail(placeholder, { mediaType: 'image/png', name: 'shot.png' }))
      .toEqual({ ...placeholder, kind: 'image', name: 'shot.png', mime: 'image/png' });
    expect(mediaRefWithAttachmentDetail(placeholder, { mediaType: 'video/*' }))
      .toEqual({ ...placeholder, kind: 'video', name: undefined, mime: undefined });
  });

  it('keeps real file attachments and already typed media unchanged', () => {
    expect(mediaRefWithAttachmentDetail(placeholder, { mediaType: 'text/plain' })).toBe(placeholder);
    const image = { kind: 'image' as const, fileId: 'f_a', mime: 'image/png' };
    expect(mediaRefWithAttachmentDetail(image, { mediaType: 'video/mp4' })).toBe(image);
  });
});

describe('mediaFromContentParts', () => {
  it('rebuilds a data: URL for inline base64 images', () => {
    const content: Message['content'] = [
      { type: 'text', text: 'look' },
      { type: 'image', source: { kind: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
    ];
    expect(mediaFromContentParts(content)).toEqual([
      { kind: 'image', url: 'data:image/png;base64,aGVsbG8=', mime: 'image/png' },
    ]);
  });

  it('preserves real image filenames across inline and managed protocol sources', () => {
    expect(mediaFromContentParts([
      { type: 'image', name: 'answer.png', source: { kind: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
      { type: 'image', name: 'saved.jpg', source: { kind: 'session_media', file_id: 'file-example' } },
    ])).toEqual([
      { kind: 'image', name: 'answer.png', url: 'data:image/png;base64,aGVsbG8=', mime: 'image/png' },
      { kind: 'image', name: 'saved.jpg', fileId: 'file-example' },
    ]);
  });

  it('passes url sources through (snapshot projects user images as data: URLs)', () => {
    const content: Message['content'] = [
      { type: 'image', source: { kind: 'url', url: 'data:image/jpeg;base64,/9j/' } },
      { type: 'video', source: { kind: 'url', url: 'https://example.test/clip.mp4' } },
    ];
    expect(mediaFromContentParts(content)).toEqual([
      { kind: 'image', url: 'data:image/jpeg;base64,/9j/', mime: 'image/jpeg' },
      { kind: 'video', url: 'https://example.test/clip.mp4', mime: undefined },
    ]);
  });

  it('decodes persisted image and audio references instead of passing private URLs to img', () => {
    const hash = 'a'.repeat(64);
    const content: Message['content'] = [
      { type: 'image', source: { kind: 'url', url: `blobref:image/png;${hash}` } },
      { type: 'image', source: { kind: 'url', url: 'kimi-file://upload_1' } },
      { type: 'audio', source: { kind: 'url', url: `blobref:audio/wav;${hash}` } },
    ];
    expect(mediaFromContentParts(content)).toEqual([
      { kind: 'image', name: undefined, size: undefined, mime: 'image/png', blobHash: hash },
      { kind: 'image', fileId: 'upload_1' },
      { kind: 'audio', name: undefined, size: undefined, mime: 'audio/wav', blobHash: hash },
    ]);
  });

  it('keeps upload and session-owned sources as non-renderable refs', () => {
    const content: Message['content'] = [
      { type: 'image', source: { kind: 'file', file_id: 'upl_1' } },
      { type: 'video', source: { kind: 'session_media', file_id: 'media_1' } },
    ];
    expect(mediaFromContentParts(content)).toEqual([
      { kind: 'image', fileId: 'upl_1' },
      { kind: 'video', fileId: 'media_1' },
    ]);
  });

  it('keeps file parts as chip metadata', () => {
    const content: Message['content'] = [
      { type: 'file', file_id: 'upl_2', name: 'report.pdf', media_type: 'application/pdf', size: 2048 },
    ];
    expect(mediaFromContentParts(content)).toEqual([
      { kind: 'file', fileId: 'upl_2', name: 'report.pdf', mime: 'application/pdf', size: 2048 },
    ]);
  });

  it('returns an empty list for text-only content', () => {
    expect(mediaFromContentParts([{ type: 'text', text: 'hi' }])).toEqual([]);
  });
});

describe('extractToolOutputMedia', () => {
  it('uses saved ACP image, audio and resource originals without inline payloads', () => {
    expect(extractToolOutputMedia([
      { type: 'image_url', imageUrl: { url: 'kimi-file://image', attachment: { fileId: 'image', mimeType: 'image/png', size: 3, name: 'answer.png' } } },
      { type: 'audio_url', audioUrl: { url: 'kimi-file://audio', attachment: { fileId: 'audio', mimeType: 'audio/wav', size: 2, name: 'answer.wav' } } },
      { type: 'text', text: 'embedded body', attachment: { fileId: 'resource', mimeType: 'application/octet-stream', size: 3, name: 'resource.bin' } },
    ])).toEqual({ text: 'embedded body', media: [
      { kind: 'image', fileId: 'image', mime: 'image/png', size: 3, name: 'answer.png' },
      { kind: 'audio', fileId: 'audio', mime: 'audio/wav', size: 2, name: 'answer.wav' },
      { kind: 'file', fileId: 'resource', mime: 'application/octet-stream', size: 3, name: 'resource.bin' },
    ] });
  });
  it('hydrates inline, saved and source-based audio alongside images and videos', () => {
    const hash = 'a'.repeat(64);
    expect(extractToolOutputMedia([
      { type: 'text', text: '<audio path="E:/audio/voice.wav">' },
      { type: 'audio_url', audioUrl: { url: `blobref:audio/wav;${hash}` } },
      { type: 'text', text: '</audio>' },
      { type: 'text', text: '<audio path="E:/audio/inline.wav">' },
      { type: 'audio_url', audioUrl: { url: 'data:audio/wav;base64,UklGRg==' } },
      { type: 'text', text: '</audio>' },
      { type: 'audio', source: { kind: 'base64', media_type: 'audio/ogg', data: 'AAAA' } },
      { type: 'audio', source: { kind: 'session_media', file_id: 'saved-audio' } },
      { type: 'image_url', imageUrl: { url: 'data:image/png;base64,AAAA' } },
      { type: 'video', source: { kind: 'url', url: 'https://example.test/video.mp4' } },
    ])?.media).toMatchObject([
      { kind: 'audio', path: 'E:/audio/voice.wav', blobHash: hash, mime: 'audio/wav' },
      { kind: 'audio', path: 'E:/audio/inline.wav', url: 'data:audio/wav;base64,UklGRg==', mime: 'audio/wav' },
      { kind: 'audio', url: 'data:audio/ogg;base64,AAAA' },
      { kind: 'audio', fileId: 'saved-audio' },
      { kind: 'image', url: 'data:image/png;base64,AAAA' },
      { kind: 'video', url: 'https://example.test/video.mp4' },
    ]);
    expect(mediaRefWithAttachmentDetail({ kind: 'file', detail: { agentId: 'main', attachmentId: 'audio' } }, { mediaType: 'audio/wav' })).toMatchObject({ kind: 'audio', mime: 'audio/wav' });
  });

  it('extracts engine image_url parts and their <image path> wrapper', () => {
    const output = [
      { type: 'text', text: '<image path="/work/shots/home.png">' },
      { type: 'image_url', imageUrl: { url: 'data:image/png;base64,AAA' } },
      { type: 'text', text: '</image>' },
    ];
    expect(extractToolOutputMedia(output)).toEqual({
      text: '',
      media: [
        {
          kind: 'image',
          url: 'data:image/png;base64,AAA',
          path: '/work/shots/home.png',
          mime: 'image/png',
        },
      ],
    });
  });

  it('keeps surrounding prose text alongside the media', () => {
    const output = [
      { type: 'text', text: 'Here is the render.' },
      { type: 'image_url', image_url: { url: 'data:image/webp;base64,BBB' } },
    ];
    const extracted = extractToolOutputMedia(output);
    expect(extracted?.text).toBe('Here is the render.');
    expect(extracted?.media).toEqual([
      { kind: 'image', url: 'data:image/webp;base64,BBB', path: undefined, mime: 'image/webp' },
    ]);
  });

  it('preserves the exact persisted media hash alongside the original display path', () => {
    const output = [
      { type: 'text', text: '<image path="C:\\work\\shots\\home.png">' },
      { type: 'image_url', imageUrl: { url: `blobref:image/png;${'a'.repeat(64)}` } },
      { type: 'text', text: '</image>' },
    ];
    expect(extractToolOutputMedia(output)).toEqual({
      text: '',
      media: [{ kind: 'image', url: undefined, path: 'C:\\work\\shots\\home.png', mime: 'image/png', blobHash: 'a'.repeat(64) }],
    });
  });

  it('associates video paths without leaking wrapper tags and keeps playable videos unchanged', () => {
    expect(extractToolOutputMedia([
      { type: 'text', text: '<video path="/work/clip.mp4">' },
      { type: 'video_url', videoUrl: { url: 'ms://uploaded-id' } },
      { type: 'text', text: '</video>' },
      { type: 'text', text: '<video path="/work/inline.mp4">' },
      { type: 'video_url', video_url: { url: 'data:video/mp4;base64,AAA' } },
      { type: 'text', text: '</video>' },
    ])).toEqual({
      text: '',
      media: [
        { kind: 'video', url: undefined, path: '/work/clip.mp4', mime: undefined },
        { kind: 'video', url: 'data:video/mp4;base64,AAA', path: '/work/inline.mp4', mime: 'video/mp4' },
      ],
    });
  });

  it('does not attach an image path to unrelated media or pass a private URL to the browser', () => {
    expect(extractToolOutputMedia([
      { type: 'text', text: '<image path="/work/one.png">' },
      { type: 'video_url', videoUrl: { url: 'ms://video-id' } },
      { type: 'text', text: '</image>' },
      { type: 'image_url', imageUrl: { url: `blobref:image/png;${'b'.repeat(64)}` } },
    ])).toEqual({
      text: '',
      media: [
        { kind: 'video', url: undefined, path: undefined, mime: undefined },
        { kind: 'image', url: undefined, path: undefined, mime: 'image/png', blobHash: 'b'.repeat(64) },
      ],
    });
  });

  it('preserves video blob bytes and never substitutes the host path for malformed blob references', () => {
    expect(extractToolOutputMedia([
      { type: 'text', text: '<video path="/work/crop.mp4">' },
      { type: 'video_url', videoUrl: { url: `blobref:video/mp4;${'c'.repeat(64)}` } },
      { type: 'text', text: '</video>' },
      { type: 'text', text: '<image path="/work/original.png">' },
      { type: 'image_url', imageUrl: { url: 'blobref:image/png;not-a-hash' } },
    ])).toEqual({
      text: '',
      media: [
        { kind: 'video', url: undefined, path: '/work/crop.mp4', mime: 'video/mp4', blobHash: 'c'.repeat(64) },
        { kind: 'image', url: undefined, path: undefined, name: '/work/original.png', mime: undefined },
      ],
    });
  });

  it('resolves a daemon file url to the session media id instead of a dead image src', () => {
    expect(extractToolOutputMedia([
      { type: 'text', text: 'Here is the render.' },
      { type: 'image_url', imageUrl: { url: 'kimi-file://f_acp_2f1a?path=%2Fabs%2Fmedia%2Ff_acp_2f1a.png', id: 'f_acp_2f1a', mimeType: 'image/png' } },
    ])).toEqual({
      text: 'Here is the render.',
      media: [{ kind: 'image', url: undefined, path: undefined, fileId: 'f_acp_2f1a' }],
    });
  });

  it('returns undefined for plain strings, objects, and text-only arrays', () => {
    expect(extractToolOutputMedia('plain')).toBeUndefined();
    expect(extractToolOutputMedia({ kind: 'text', text: 'x' })).toBeUndefined();
    expect(extractToolOutputMedia([{ type: 'text', text: 'only text' }])).toBeUndefined();
    expect(extractToolOutputMedia([{ a: 1 }, { b: 2 }])).toBeUndefined();
  });
});

describe('toolResultMedia', () => {
  const hash = 'a'.repeat(64);
  const canonical = { kind: 'image' as const, fileId: `blobref:agent-a:${hash}`, blobHash: hash, mime: 'image/png', name: 'saved.png' };
  const part = { kind: 'image' as const, blobHash: hash, mime: 'image/png', path: '/fixtures/saved.png' };

  it('folds the canonical agent-scoped blob and raw MIME blob into one saved original', () => {
    expect(toolResultMedia([canonical], [part], 'agent-a')).toEqual([{ ...canonical, path: part.path }]);
    expect(toolResultMedia([{ ...canonical, blobHash: undefined }], [part], 'agent-a')).toEqual([{ ...canonical, path: part.path }]);
  });

  it('keeps identical hashes from different agents separate and matches only the producing agent', () => {
    const other = { ...canonical, fileId: `blobref:agent-b:${hash}` };
    expect(toolResultMedia([other, canonical], [part], 'agent-a')).toEqual([other, { ...canonical, path: part.path }]);
    expect(toolResultMedia([other], [part], 'agent-a')).toHaveLength(2);
  });

  it('keeps different crops and video frames at one host path distinct', () => {
    const otherHash = 'b'.repeat(64);
    const frames = [part, { ...part, blobHash: otherHash }];
    expect(toolResultMedia([canonical, { ...canonical, fileId: `blobref:agent-a:${otherHash}`, blobHash: otherHash }], frames, 'agent-a'))
      .toEqual([{ ...canonical, path: part.path }, { ...canonical, fileId: `blobref:agent-a:${otherHash}`, blobHash: otherHash, path: part.path }]);
    expect(toolResultMedia(undefined, frames, 'agent-a')).toHaveLength(2);
    expect(toolResultMedia([{ ...canonical, kind: 'video' }], [part], 'agent-a')).toHaveLength(2);
  });

  it('folds live URLs and managed file ids while retaining genuinely different images', () => {
    const first = { kind: 'image' as const, url: 'data:image/png;base64,AAA', path: part.path };
    const second = { ...first, url: 'data:image/png;base64,BBB' };
    expect(toolResultMedia([first], [first, second], 'agent-a')).toEqual([first, second]);
    expect(toolResultMedia([{ kind: 'image', fileId: 'saved-file', name: 'saved.png' }], [{ kind: 'image', fileId: 'saved-file' }], 'agent-a'))
      .toEqual([{ kind: 'image', fileId: 'saved-file', name: 'saved.png' }]);
  });

  it('pairs one frame’s attachment refs with its output parts by ordinal when their source forms differ', () => {
    const references = [
      { kind: 'image' as const, fileId: 'saved-one', name: 'first.png' },
      { kind: 'image' as const, detail: { agentId: 'agent-a', attachmentId: 'frame.att2' }, name: 'second.png' },
    ];
    const parts = [
      { kind: 'image' as const, url: 'data:image/png;base64,AAA', path: '/fixture/first.png' },
      { kind: 'image' as const, blobHash: 'b'.repeat(64), path: '/fixture/second.png' },
    ];
    expect(toolResultMedia(references, parts, 'agent-a')).toHaveLength(4);
    expect(toolResultMedia(references, parts, 'agent-a', true)).toEqual([
      { ...references[0], url: parts[0]!.url, path: parts[0]!.path },
      { ...references[1], detail: undefined, blobHash: parts[1]!.blobHash, path: parts[1]!.path },
    ]);
    expect(toolResultMedia(references, [parts[0]!], 'agent-a', true)).toHaveLength(3);
    expect(toolResultMedia(references, [parts[0]!, { ...parts[1]!, kind: 'video' }], 'agent-a', true)).toHaveLength(4);
    const otherHash = 'b'.repeat(64);
    expect(toolResultMedia([{ ...canonical, blobHash: hash }], [{ ...part, blobHash: otherHash }], 'agent-a', true)).toHaveLength(2);
    expect(toolResultMedia([{ ...canonical, fileId: `blobref:agent-b:${hash}` }], [part], 'agent-a', true)).toHaveLength(2);
    expect(toolResultMedia([{ kind: 'image', url: 'data:image/png;base64,AAA' }], [{ kind: 'image', url: 'data:image/png;base64,BBB' }], 'agent-a', true)).toHaveLength(2);
    expect(toolResultMedia([{ kind: 'image', detail: { agentId: 'agent-b', attachmentId: 'frame.att1' } }], [parts[0]!], 'agent-a', true)).toHaveLength(2);
  });

  it('pairs an omitted attachment placeholder (kind: file, detail) with its tool output media part and clears detail once loadable', () => {
    const omitted = { kind: 'file' as const, detail: { agentId: 'main', attachmentId: 'f1.att1' } };
    const imagePart = { kind: 'image' as const, path: 'C:/TODO/.tmp/mobile_390x844.png', mime: 'image/png', blobHash: hash };
    expect(toolResultMedia([omitted], [imagePart], 'main', true)).toEqual([
      { kind: 'image', path: imagePart.path, mime: 'image/png', blobHash: hash, detail: undefined },
    ]);
  });

  it('pairs bounded attachment and frame-content handles only for the same agent and image revision', () => {
    const attachmentId = `inline:agent-a:YXR0MQ:${hash}`;
    const contentId = `inline-content:agent-a:eyJzb3VyY2UifQ:${hash}`;
    const reference = { kind: 'image' as const, fileId: attachmentId, name: 'original.png' };
    const output = { kind: 'image' as const, fileId: contentId };
    expect(toolResultMedia([reference], [output], 'agent-a', true)).toEqual([reference]);
    expect(toolResultMedia([reference], [{ ...output, fileId: contentId.replace(hash, 'b'.repeat(64)) }], 'agent-a', true)).toHaveLength(2);
    expect(toolResultMedia([reference], [{ ...output, fileId: contentId.replace('agent-a:', 'agent-b:') }], 'agent-a', true)).toHaveLength(2);
    expect(toolResultMedia([reference], [output], 'agent-b', true)).toHaveLength(2);
    expect(toolResultMedia([reference], [output], 'agent-a')).toHaveLength(2);
  });

  it('pairs only the verified visible prefix of a bounded frame and keeps the later image slot', () => {
    const first = { kind: 'image' as const, fileId: `inline:agent-a:YXR0MQ:${hash}`, name: 'a.png' };
    const second = { kind: 'image' as const, fileId: `inline:agent-a:YXR0Mg:${'b'.repeat(64)}`, name: 'b.png' };
    const visible = { kind: 'image' as const, fileId: `inline-content:agent-a:eyJzb3VyY2UifQ:${hash}` };
    expect(toolResultMedia([first, second], [visible], 'agent-a', true, true)).toEqual([first, second]);
    expect(toolResultMedia([first, second], [visible], 'agent-a', true)).toHaveLength(3);
    expect(toolResultMedia([first, second], [{ ...visible, fileId: visible.fileId.replace(hash, 'b'.repeat(64)) }], 'agent-a', true, true)).toHaveLength(3);
    expect(toolResultMedia([first, second], [{ ...visible, fileId: visible.fileId.replace('agent-a:', 'agent-b:') }], 'agent-a', true, true)).toHaveLength(3);
    const file = { kind: 'file' as const, fileId: 'file-notes' };
    expect(toolResultMedia([file, first, second], [file, visible], 'agent-a', true, true)).toEqual([file, first, second]);
  });

  it('pairs detail-only attachment placeholders in boundedPrefix with visible loadable parts', () => {
    const firstDetail = { kind: 'image' as const, detail: { agentId: 'agent-a', attachmentId: 'att1' }, name: 'a.png' };
    const omittedDetail = { kind: 'file' as const, detail: { agentId: 'agent-a', attachmentId: 'att2' } };
    const tailDetail = { kind: 'image' as const, detail: { agentId: 'agent-a', attachmentId: 'att3' }, name: 'c.png' };
    const visibleOne = { kind: 'image' as const, fileId: `inline-content:agent-a:eyJzb3VyY2UifQ:${hash}` };
    const visibleTwo = { kind: 'image' as const, fileId: `inline-content:agent-a:eyJzb3VyY2UyIn0:${'b'.repeat(64)}` };
    expect(toolResultMedia([firstDetail, omittedDetail, tailDetail], [visibleOne, visibleTwo], 'agent-a', true, true)).toEqual([
      { kind: 'image', fileId: visibleOne.fileId, name: 'a.png', detail: undefined },
      { kind: 'image', fileId: visibleTwo.fileId, detail: undefined },
      tailDetail,
    ]);
    expect(
      toolResultMedia(
        [{ kind: 'image', detail: { agentId: 'agent-b', attachmentId: 'att1' } }, tailDetail],
        [visibleOne],
        'agent-a',
        true,
        true,
      ),
    ).toHaveLength(3);
  });

  it('does not guess identity from paths, names or unscoped attachment ids', () => {
    const pathOnly = { kind: 'image' as const, path: part.path, name: 'saved.png' };
    expect(toolResultMedia([pathOnly], [pathOnly], 'agent-a')).toHaveLength(2);
    expect(toolResultMedia([{ kind: 'image', name: 'same.png' }], [{ kind: 'image', name: 'same.png' }], 'agent-a')).toHaveLength(2);
    expect(toolResultMedia([{ kind: 'image', detail: { agentId: 'agent-a', attachmentId: 'att1' } }], [{ kind: 'image', detail: { agentId: 'agent-b', attachmentId: 'att1' } }], 'agent-a')).toHaveLength(2);
  });

  it('preserves originalFileId and originalPath across toolResultMedia and mediaFromContentParts', () => {
    expect(
      mediaFromContentParts([
        {
          type: 'image',
          source: { kind: 'session_media', file_id: 'f_compressed' },
          name: 'big.png',
          original_file_id: 'f_original',
        },
      ]),
    ).toEqual([
      { kind: 'image', fileId: 'f_compressed', name: 'big.png', originalFileId: 'f_original' },
    ]);

    expect(
      toolResultMedia(
        [{ ...canonical, originalFileId: 'f_orig' }],
        [{ ...part, originalPath: '/fixtures/orig.png' }],
        'agent-a',
        true,
      ),
    ).toEqual([
      { ...canonical, path: part.path, originalFileId: 'f_orig', originalPath: '/fixtures/orig.png' },
    ]);
  });
});

describe('enrichDownsampledToolMedia', () => {
  const hash = 'c'.repeat(64);
  const blobItem = {
    kind: 'image' as const,
    fileId: `blobref:main:${hash}`,
    blobHash: hash,
    mime: 'image/jpeg',
    path: '/workspace/hi-res.png',
  };

  it('attaches originalPath for full-image downsampled local ReadMediaFile results', () => {
    const note = '<system>Read image file. Original dimensions: 4000x3000 pixels. The attached image was downsampled to 2000x1500 pixels (image/jpeg, 180.0 KB) to fit model limits.</system>';
    expect(enrichDownsampledToolMedia([blobItem], { args: { path: '/workspace/hi-res.png' }, note })).toEqual([
      { ...blobItem, originalPath: '/workspace/hi-res.png' },
    ]);
  });

  it('never attaches originalPath for region crops, SSH remote reads, or untouched reads', () => {
    const downsampleNote = '<system>The attached image was downsampled to 2000x1500 pixels.</system>';
    const cropNote = '<system>Showing region (x=10, y=20, width=100, height=100) of the original image (4000x3000 pixels).</system>';
    const untouchedNote = '<system>Read image file. Mime type: image/png. Size: 1200 bytes. Dimensions: 100x100 pixels.</system>';

    expect(
      enrichDownsampledToolMedia([blobItem], {
        args: { path: '/workspace/hi-res.png', region: { x: 10, y: 20, width: 100, height: 100 } },
        note: downsampleNote,
      }),
    ).toBeDefined();
    expect(
      enrichDownsampledToolMedia([blobItem], {
        args: { path: '/workspace/hi-res.png', region: { x: 10, y: 20, width: 100, height: 100 } },
        note: downsampleNote,
      })[0]?.originalPath,
    ).toBeUndefined();
    expect(
      enrichDownsampledToolMedia([blobItem], {
        args: { path: '/workspace/hi-res.png' },
        note: `${downsampleNote} ${cropNote}`,
      })[0]?.originalPath,
    ).toBeUndefined();
    expect(
      enrichDownsampledToolMedia([blobItem], {
        args: { path: '/remote/hi-res.png', host: 'gpu-box' },
        note: downsampleNote,
      })[0]?.originalPath,
    ).toBeUndefined();
    expect(
      enrichDownsampledToolMedia([blobItem], {
        args: { path: '/workspace/hi-res.png' },
        note: untouchedNote,
      })[0]?.originalPath,
    ).toBeUndefined();
  });
});

describe('file reference positions', () => {
  it.each([
    ['taskService.ts:1063', '/work/taskService.ts', 1063, undefined],
    ['src/taskService.ts:1063:7', '/work/src/taskService.ts', 1063, 7],
    ['C:\\work\\taskService.ts:1063:7', 'C:\\work\\taskService.ts', 1063, 7],
    ['/C:/work/taskService.ts:1063', 'C:/work/taskService.ts', 1063, undefined],
    ['file:///C:/work/%E4%B8%AD%20a.ts:12:3', 'C:/work/中 a.ts', 12, 3],
    ['file:///work/app.ts#L12C3', '/work/app.ts', 12, 3],
    ['src/中 a.ts:2', '/work/src/中 a.ts', 2, undefined],
    ['src/a%20b.ts:2', '/work/src/a b.ts', 2, undefined],
  ])('separates %s', (href, path, line, column) => {
    expect(resolveFileReference(href, '/work')).toEqual({ path, line, column });
    expect(resolveFileHref(href, '/work')).toBe(path);
    if (!href.startsWith('/') || href.startsWith('/C:')) expect(wrapFileLinkTarget(href)).toBeDefined();
  });

  it('normalizes only explicit Windows drive roots and preserves filename punctuation', () => {
    for (const path of ['/C:/work/中 dir', '/C:\\work\\dir']) {
      expect(resolveFileHref(path, undefined)).toBe(path.slice(1));
    }
    for (const path of ['/var/a:b.ts', '/work/a.ts:notes', '/C:relative']) {
      expect(resolveFileReference(path, undefined)).toEqual({ path });
    }
    expect(resolveFileReference('/work/a.ts:0', undefined)).toEqual({ path: '/work/a.ts', invalidTarget: true });
    expect(resolveFileReference('file:///work/a.ts%3A12', undefined)).toEqual({ path: '/work/a.ts:12' });
    expect(resolveFileReference('/work/a.ts%2312', undefined)).toEqual({ path: '/work/a.ts#12' });
  });

  it.each(['https://example.test/a.ts:12', '//example.test/a.ts:12', 'mailto:a@example.test', 'ms://file/a.ts:12', '/s/session/file.ts:12', '/settings/general', '/settings?tab=general', '/usage#today', '#L12'])('does not capture %s', (href) => {
    expect(resolveFileReference(href, '/work')).toBeUndefined();
  });
});

describe('extended file reference targets', () => {
  it('keeps line ranges and Markdown headings separate from the path', () => {
    expect(resolveFileReference('src/app.ts#L309-L320', '/work')).toEqual({
      path: '/work/src/app.ts', line: 309, column: undefined, endLine: 320,
    });
    expect(resolveFileReference('docs/说明.md#%E8%AF%BB%E5%8F%96', '/work')).toEqual({
      path: '/work/docs/说明.md', heading: '读取',
    });
    expect(resolveFileReference('file:///C:/work/docs/readme.md#%E4%B8%AD%E6%96%87', undefined)).toEqual({
      path: 'C:/work/docs/readme.md', heading: '中文',
    });
  });

  it('decodes literal path escapes only after splitting a citation suffix', () => {
    expect(resolveFileReference('docs/foo%23bar%3Abaz.ts:12', '/work')).toEqual({
      path: '/work/docs/foo#bar:baz.ts', line: 12, column: undefined,
    });
    expect(resolveFileReference('foo#bar.txt', '/work')).toEqual({ path: '/work/foo#bar.txt' });
    expect(resolveFileReference('foo:bar.txt', '/work')).toEqual({ path: '/work/foo:bar.txt' });
  });

  it('degrades malformed positions to a path-only target with an invalid marker', () => {
    expect(resolveFileReference('src/app.ts:0', '/work')).toEqual({ path: '/work/src/app.ts', invalidTarget: true });
    expect(resolveFileReference('src/app.ts#L0', '/work')).toEqual({ path: '/work/src/app.ts', invalidTarget: true });
    expect(resolveFileReference('src/app.ts#L320-L309', '/work')).toEqual({ path: '/work/src/app.ts', invalidTarget: true });
    expect(resolveFileReference('src/app.ts#section', '/work')).toEqual({ path: '/work/src/app.ts#section' });
  });
});

describe('findFileReferences', () => {
  it('finds Windows and workspace-relative files while preserving source offsets', () => {
    const text = 'See src/app.ts:12:3, C:\\work\\lib\\file.ts#L4, docs/说明.md。 `inline.ts:9` /settings/app.ts https://example.test/app.ts --file=ignored.ts';
    const references = findFileReferences(text);
    expect(references.map(({ target }) => target)).toEqual([
      'src/app.ts:12:3',
      'C:\\work\\lib\\file.ts#L4',
      'docs/说明.md',
    ]);
    for (const reference of references) expect(text.slice(reference.start, reference.end)).toBe(reference.target);
  });

  it('does not split hash filenames or linkify command and app tokens', () => {
    expect(findFileReferences('foo#bar.txt foo:bar.txt --path=ignored.ts /new/session app://route.ts')).toEqual([
      { start: 0, end: 11, target: 'foo#bar.txt' },
      { start: 12, end: 23, target: 'foo:bar.txt' },
    ]);
  });
});

describe('resolveFileHref', () => {
  it('decodes file:// URLs across platforms', () => {
    expect(resolveFileHref('file:///C:/work/a%20b.png', undefined)).toBe('C:/work/a b.png');
    expect(resolveFileHref('file:///home/u/x.ts', undefined)).toBe('/home/u/x.ts');
  });

  it('accepts absolute host paths without a cwd', () => {
    expect(resolveFileHref('/home/u/x.ts', undefined)).toBe('/home/u/x.ts');
    expect(resolveFileHref('C:\\work\\x.ts', undefined)).toBe('C:\\work\\x.ts');
    expect(resolveFileHref('D:/work/x.ts', '/elsewhere')).toBe('D:/work/x.ts');
  });

  it('leaves external URLs, app routes, and anchors alone', () => {
    expect(resolveFileHref('https://example.test/x.png', '/w')).toBeUndefined();
    expect(resolveFileHref('ms://file/upl_1', '/w')).toBeUndefined();
    expect(resolveFileHref('/usage', '/w')).toBeUndefined();
    expect(resolveFileHref('/s/sess_1', '/w')).toBeUndefined();
    expect(resolveFileHref('/new', '/w')).toBeUndefined();
    expect(resolveFileHref('#section', '/w')).toBeUndefined();
  });

  it('anchors relative file references at the session cwd', () => {
    expect(resolveFileHref('src/app.ts', '/work/app')).toBe('/work/app/src/app.ts');
    expect(resolveFileHref('./out/shot.png', 'C:/work')).toBe('C:/work/out/shot.png');
    expect(resolveFileHref('../shared/util.py', '/work/app')).toBe('/work/shared/util.py');
  });

  it('refuses relative references without a cwd or without a file shape', () => {
    expect(resolveFileHref('src/app.ts', undefined)).toBeUndefined();
    expect(resolveFileHref('README', '/work')).toBeUndefined();
  });
});

describe('joinPath', () => {
  it('resolves . and .. segments on both path styles', () => {
    expect(joinPath('/work/app', './src/../lib/x.ts')).toBe('/work/app/lib/x.ts');
    expect(joinPath('C:/work', 'a/b/../c.png')).toBe('C:/work/a/c.png');
    expect(joinPath('/work/', 'x.ts')).toBe('/work/x.ts');
  });

  it('preserves a UNC share root when resolving Markdown assets', () => {
    expect(joinPath('\\\\server\\share\\docs', './assets/a.png')).toBe('//server/share/docs/assets/a.png');
    expect(resolveFileHref('./assets/a.png', '\\\\server\\share\\docs')).toBe('//server/share/docs/assets/a.png');
    expect(joinPath('//server/share/docs', '../../../private.png')).toBe('//server/share/private.png');
  });
});

describe('resolveHostPath', () => {
  it('normalizes rooted Windows drive paths and resolves relative paths against cwd without decoding literal characters', () => {
    expect(resolveHostPath('/C:/work/a%20b.ts')).toBe('C:/work/a%20b.ts');
    expect(resolveHostPath('/work/a.ts:12', '/other')).toBe('/work/a.ts:12');
    expect(resolveHostPath('src/中 a.ts', '/C:/work')).toBe('C:/work/src/中 a.ts');
    expect(resolveHostPath('./nested/../说明 1.md', 'C:\\work\\')).toBe('C:/work/说明 1.md');
    expect(resolveHostPath('src/app.ts', undefined)).toBe('src/app.ts');
  });
});

describe('isAppRouteHref', () => {
  it('matches the known app routes only', () => {
    expect(isAppRouteHref('/')).toBe(true);
    expect(isAppRouteHref('/settings/general')).toBe(true);
    expect(isAppRouteHref('/work/file.ts')).toBe(false);
  });
});

describe('previewKindOf / extOf', () => {
  it('routes by extension', () => {
    expect(previewKindOf('/x/shot.PNG')).toBe('image');
    expect(previewKindOf('/x/notes.md')).toBe('markdown');
    expect(previewKindOf('C:/x/app.tsx')).toBe('text');
    expect(previewKindOf('/x/notebook.ipynb')).toBe('text');
    expect(previewKindOf('/x/Makefile')).toBe('text');
    expect(previewKindOf('/x/archive.zip')).toBe('binary');
    expect(previewKindOf('/x/no-extension')).toBe('text');
    expect(previewKindOf('/x/clip.mp4')).toBe('video');
    expect(previewKindOf('/x/clip.WEBM')).toBe('video');
    expect(previewKindOf('C:/x/take.mov')).toBe('video');
    for (const extension of ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'opus']) {
      expect(previewKindOf(`/x/sound.${extension}`)).toBe('audio');
    }
    expect(previewKindOf('/x/sound.OPUS')).toBe('audio');
    expect(previewKindOf('/x/guide.PDF')).toBe('pdf');
    expect(previewKindOf('/x/report.docx')).toBe('office');
    expect(previewKindOf('/x/table.xlsx')).toBe('office');
    expect(previewKindOf('/x/slides.pptx')).toBe('office');
  });

  it('classifies only the rendered document formats as document previews', () => {
    expect(documentPreviewFormatOf('/x/guide.PDF')).toBe('pdf');
    expect(documentPreviewFormatOf('/x/report.docx')).toBe('docx');
    expect(documentPreviewFormatOf('/x/table.xlsx')).toBe('xlsx');
    expect(documentPreviewFormatOf('/x/slides.pptx')).toBe('pptx');
    expect(documentPreviewFormatOf('/x/legacy.doc')).toBeUndefined();
    expect(documentPreviewFormatOf('/x/notes.csv')).toBeUndefined();
  });

  it('extracts the basename extension case-insensitively', () => {
    expect(extOf('C:\\a\\b.Ts')).toBe('ts');
    expect(extOf('/a/.gitignore')).toBe('gitignore');
    expect(extOf('/a/noext')).toBe('');
  });
});

describe('formatBytes', () => {
  it('scales units', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');
  });
});

describe('file link sentinel (markdown sanitize bypass)', () => {
  it('wraps local-file targets and unwraps them verbatim', () => {
    for (const url of [
      './config/app.toml',
      'src/app.ts',
      '../shared/util.py',
      'C:/work/x.ts',
      'file:///C:/work/y.png',
    ]) {
      const wrapped = wrapFileLinkTarget(url);
      expect(wrapped?.startsWith(FILE_LINK_SENTINEL)).toBe(true);
      expect(unwrapFileLinkTarget(wrapped!)).toBe(url);
    }
  });

  it('leaves external URLs, posix absolutes, and anchors alone', () => {
    for (const url of ['https://example.test/x', '/home/u/x.ts', '#section', 'mailto:a@example.test']) {
      expect(wrapFileLinkTarget(url)).toBeUndefined();
    }
    expect(unwrapFileLinkTarget('/usage')).toBeUndefined();
  });

  it('unwraps resolve through resolveFileHref with the session cwd', () => {
    const wrapped = wrapFileLinkTarget('./config/app.toml')!;
    expect(resolveFileHref(unwrapFileLinkTarget(wrapped)!, '/work/app')).toBe('/work/app/config/app.toml');
  });
});


it('keeps literal citation paths distinct from URL-encoded Markdown hrefs', () => {
  const path = 'C:/example/a%3A%23%20.md';
  const wrapped = wrapFileLinkTarget(`${path}:309`, true)!;
  expect(unwrapFileLinkTarget(wrapped)).toBe(`${path}:309`);
  expect(resolveFileReference(unwrapFileLinkTarget(wrapped)!, undefined, true)).toEqual({ path, line: 309, column: undefined });
  expect(resolveFileReference('file:///C:/example/a%253A%2523%2520.md:309', undefined)).toEqual({ path, line: 309, column: undefined });
});


it('keeps registered app routes and prose version numbers out of file navigation', () => {
  for (const route of ['/r/example', '/rooms/example', '/board/example.md', '/cron', '/memory', '/activity', '/personas/example']) {
    expect(isAppRouteHref(route)).toBe(true);
    expect(resolveFileReference(route, '/work')).toBeUndefined();
  }
  expect(findFileReferences('Version 0.3.3 and 1.2 are available.')).toEqual([]);
});

it('clamps relative traversal at Windows drive and UNC roots', () => {
  expect(joinPath('E:/kiki-wt', '..', '..')).toBe('E:/');
  expect(joinPath('E:/kiki-wt', '../../../shot.png')).toBe('E:/shot.png');
  expect(joinPath('E:\\kiki-wt', '..\\..')).toBe('E:/');
  expect(resolveHostPath('../../shot.png', '/E:/kiki-wt')).toBe('E:/shot.png');
  expect(joinPath('//server/share/folder', '../../..')).toBe('//server/share');
  expect(joinPath('/work', '../..')).toBe('/');
  expect(joinPath('work', '../..')).toBe('..');
});

it('treats ~/ and ~\\ paths as home-rooted host paths without joining onto cwd', () => {
  expect(resolveHostPath('~/.kiki/config.toml', 'C:/work/repo')).toBe('~/.kiki/config.toml');
  expect(resolveHostPath('~\\.kiki\\AGENTS.md', 'C:/work/repo')).toBe('~\\.kiki\\AGENTS.md');
  expect(resolveFileReference('~/.kiki/config.toml:42', 'C:/work/repo')).toEqual({
    path: '~/.kiki/config.toml',
    line: 42,
    column: undefined,
  });
  expect(resolveFileReference('~/.kiki/AGENTS.md:10:3', undefined)).toEqual({
    path: '~/.kiki/AGENTS.md',
    line: 10,
    column: 3,
  });
  expect(wrapFileLinkTarget('~/.kiki/config.toml:42')).toBeDefined();
  expect(wrapFileLinkTarget('~\\.kiki\\config.toml')).toBeDefined();
  expect(findFileReferences('See ~/.kiki/config.toml:42 for details.')).toEqual([
    { start: 4, end: 26, target: '~/.kiki/config.toml:42' },
  ]);
});

describe('URLs, domains, localhost/IPv4, URI schemes, and multi-space routes vs real workspace paths', () => {
  it.each([
    'https://havetml.com/f/8q59yeWATg',
    '见https://github.com/X-T-E-R/kiki/blob/main/README.md',
    'wss://kiki.zjuam.art/api/kiki/relay',
    'ws://127.0.0.1:8080/ws',
    'vscode://file/C:/work/src/App.tsx:42',
    'cursor://file/C:/work/src/App.tsx',
    'ssh://user@example.com/repo',
    'kiki-relay://node-1/session',
    'tg://resolve?domain=kiki',
    'weixin://dl/chat',
    'tel:+1-555-0100',
    'havetml.com/f/8q59yeWATg',
    'github.com/X-T-E-R/kiki/blob/main/README.md',
    'app.devin.ai',
    'kiki.zjuam.art',
    'kiki.zjuam.art/api/kiki/relay',
    'nav.zjuam.art',
    'my.vercel.app',
    'web.dev/learn',
    'linux.do/t/topic/123',
    'arxiv.org/pdf/2401.12345.pdf',
    'www.example.com',
    'example.com/guide.md',
    'bun.sh/docs',
    '127.0.0.1:8080',
    '127.0.0.1:8080/index.html',
    'localhost:5173',
    'localhost:5173/src/main.tsx',
    '/p/conn-1/s/session_abc',
    '/h/home-1/s/session_abc',
    '/spaces',
  ])('never misclassifies %s as a local workspace file', (target) => {
    expect(isLocalFileLinkTarget(target)).toBe(false);
    expect(wrapFileLinkTarget(target)).toBeUndefined();
    expect(resolveFileReference(target, 'C:/work')).toBeUndefined();
    expect(findFileReferences(`请查看 ${target} 以及（${target}）`)).toEqual([]);
  });

  it('rejects CJK-prefixed URLs and domains in prose scanning', () => {
    const text = '见https://github.com/X-T-E-R/kiki/blob/main/README.md，以及见nav.zjuam.art和访问127.0.0.1:8080，代码见 apps/kiki-gui/src/App.tsx:42';
    expect(findFileReferences(text).map((ref) => ref.target)).toEqual(['apps/kiki-gui/src/App.tsx:42']);
  });

  it.each([
    ['vite.config.ts', 'C:/work/vite.config.ts', undefined, undefined],
    ['vite.config.ts:42', 'C:/work/vite.config.ts', 42, undefined],
    ['src/App.tsx:42', 'C:/work/src/App.tsx', 42, undefined],
    ['packages/core/index.ts#L10-L20', 'C:/work/packages/core/index.ts', 10, 20],
    ['README.md', 'C:/work/README.md', undefined, undefined],
    ['build.sh', 'C:/work/build.sh', undefined, undefined],
    ['meson.build', 'C:/work/meson.build', undefined, undefined],
    ['config.local', 'C:/work/config.local', undefined, undefined],
    ['env.example', 'C:/work/env.example', undefined, undefined],
    ['app.pro', 'C:/work/app.pro', undefined, undefined],
    ['installer.run', 'C:/work/installer.run', undefined, undefined],
    ['README.info', 'C:/work/README.info', undefined, undefined],
    ['Kiki.app', 'C:/work/Kiki.app', undefined, undefined],
    ['Kiki.app/Contents/MacOS/Kiki', 'C:/work/Kiki.app/Contents/MacOS/Kiki', undefined, undefined],
    ['./havetml.com', 'C:/work/havetml.com', undefined, undefined],
    ['./foo.md#heading', 'C:/work/foo.md', undefined, undefined],
    ['assets/logo.ai', 'C:/work/assets/logo.ai', undefined, undefined],
    ['C:/work/test.ai', 'C:/work/test.ai', undefined, undefined],
  ])('still resolves real workspace file %s', (target, expectedPath, line, endLine) => {
    expect(isNetworkHostTarget(target)).toBe(false);
    expect(isLocalFileLinkTarget(target)).toBe(true);
    const resolved = resolveFileReference(target, 'C:/work');
    expect(resolved?.path).toBe(expectedPath);
    expect(resolved?.line).toBe(line);
    expect(resolved?.endLine).toBe(endLine);
  });

  it('recognizes /p, /h, and /spaces as in-app routes and normalizes bare network hosts', () => {
    expect(isAppRouteHref('/p/conn-1/s/session_1')).toBe(true);
    expect(isAppRouteHref('/h/home-1/usage')).toBe(true);
    expect(isAppRouteHref('/spaces')).toBe(true);
    expect(normalizeNetworkHostHref('localhost:5173/src/main.tsx')).toBe('http://localhost:5173/src/main.tsx');
    expect(normalizeNetworkHostHref('127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(normalizeNetworkHostHref('nav.zjuam.art')).toBe('https://nav.zjuam.art');
    expect(normalizeNetworkHostHref('www.example.com/docs')).toBe('https://www.example.com/docs');
    expect(normalizeNetworkHostHref('linux.do/t/123')).toBe('https://linux.do/t/123');
    for (const codeIdent of [
      'session.id', 'console.info', 'button.click', 'task.run', 'vite.build',
      'router.link', 'rect.top', 'api.docs', 'room.chat', 'agent.bot',
    ]) {
      expect(isNetworkHostTarget(codeIdent), codeIdent).toBe(false);
    }
  });

  it('does not throw URIError when wrapping file targets containing lone UTF-16 surrogates', () => {
    for (const bad of [
      'report\uD83D.md',
      'notes/plan-\uD83D.md',
      'out/\uDE00x.png',
      'docs/\uD800a.md',
      'a\uDC00.png',
    ]) {
      const wrapped = wrapFileLinkTarget(bad);
      expect(wrapped).toBeDefined();
      expect(wrapped?.startsWith(FILE_LINK_SENTINEL)).toBe(true);
      expect(unwrapFileLinkTarget(wrapped!)).toBe(bad.toWellFormed());
    }
  });

  it('does not turn prose framework names, abbreviations, method calls, timestamps, or IPv6 URLs into local file references', () => {
    const prose = [
      'Built with Node.js, Next.js, Vue.js, Three.js, and Foo.js.',
      'Use e.g. this or i.e. that, etc.',
      'Call console.log(), foo.py(), foo.bar(), or a.b.c.d at 12:30:45.txt.',
      'Check http://[::1]:8080/test.md and [::1]:8080/test.md and main.py:１２.',
    ].join(' ');
    expect(findFileReferences(prose)).toEqual([]);

    expect(findFileReferences('请看 README.md。然后查看《CHANGELOG.md》和（src/app.ts）以及 src/Foo.js 与 Node.js:42').map((r) => r.target)).toEqual([
      'README.md',
      'CHANGELOG.md',
      'src/app.ts',
      'src/Foo.js',
      'Node.js:42',
    ]);
  });
});

describe('extended line citations, directory paths, POSIX paths, file:// URIs, and inline code paths', () => {
  it.each([
    ['packages/kap-server/src/routes/fs.ts:880-900', '/work/packages/kap-server/src/routes/fs.ts', 880, undefined, 900],
    ['packages/kap-server/src/routes/fs.ts:880–900', '/work/packages/kap-server/src/routes/fs.ts', 880, undefined, 900],
    ['packages/kap-server/src/routes/fs.ts:L880-L900', '/work/packages/kap-server/src/routes/fs.ts', 880, undefined, 900],
    ['packages/kap-server/src/routes/fs.ts:L880–L900', '/work/packages/kap-server/src/routes/fs.ts', 880, undefined, 900],
    ['packages/kap-server/src/routes/fs.ts:L42', '/work/packages/kap-server/src/routes/fs.ts', 42, undefined, undefined],
    ['packages/kap-server/src/routes/fs.ts:L42C5', '/work/packages/kap-server/src/routes/fs.ts', 42, 5, undefined],
    ['packages/kap-server/src/routes/fs.ts:311,864', '/work/packages/kap-server/src/routes/fs.ts', 311, undefined, undefined],
    ['C:/Programs/AI/fs.ts:880-900', 'C:/Programs/AI/fs.ts', 880, undefined, 900],
    ['src/app.ts#L10–L20', '/work/src/app.ts', 10, undefined, 20],
  ])('parses extended citation %s', (href, path, line, column, endLine) => {
    const resolved = resolveFileReference(href, '/work', true);
    expect(resolved?.path).toBe(path);
    expect(resolved?.line).toBe(line);
    expect(resolved?.column).toBe(column);
    expect(resolved?.endLine).toBe(endLine);
    expect(splitFilePosition(href).path).not.toContain(':880');
  });

  it('recognizes folder links (Windows, home, relative, POSIX, file://) and marks trailing-slash directories', () => {
    expect(resolveFileReference('E:/nb-collector-vault', '/work', true)).toEqual({ path: 'E:/nb-collector-vault' });
    expect(resolveFileReference('C:/Programs/AI/EasyAgent/systems/kiki/', '/work', true)).toEqual({
      path: 'C:/Programs/AI/EasyAgent/systems/kiki/',
      isDirectory: true,
    });
    expect(resolveFileReference('~/.agents/skills/example-skill', '/work', true)).toEqual({
      path: '~/.agents/skills/example-skill',
    });
    expect(resolveFileReference('~/.kiki/recipes/', '/work', true)).toEqual({
      path: '~/.kiki/recipes/',
      isDirectory: true,
    });
    expect(resolveFileReference('packages/kap-server/src/routes/', '/work', true)).toEqual({
      path: '/work/packages/kap-server/src/routes',
      isDirectory: true,
    });
    expect(resolveFileReference('./apps/kiki-gui/', '/work')).toEqual({
      path: '/work/apps/kiki-gui',
      isDirectory: true,
    });
    expect(resolveFileReference('file:///C:/Projects/demo/kiki/', undefined, true)).toEqual({
      path: 'C:/Projects/demo/kiki/',
      isDirectory: true,
    });
    expect(resolveFileReference('file:///api/', undefined, false)).toEqual({
      path: '/api/',
      isDirectory: true,
    });
    expect(resolveFileReference('file:///', undefined, false)).toEqual({
      path: '/',
      isDirectory: true,
    });
    expect(resolveFileReference('a/My%20Docs/', '/work', false)).toEqual({
      path: '/work/a/My Docs',
      isDirectory: true,
    });
    expect(resolveFileReference('/Users/example/.kiki/config.toml', undefined, true)).toEqual({
      path: '/Users/example/.kiki/config.toml',
    });
    expect(resolveFileReference('/Users/example/projects/demo/', undefined, true)).toEqual({
      path: '/Users/example/projects/demo/',
      isDirectory: true,
    });
    expect(resolveFileReference('/etc/nginx/site.yaml', undefined, true)).toEqual({
      path: '/etc/nginx/site.yaml',
    });
    expect(resolveFileReference('file:///tmp/a.md?view=1', undefined)).toEqual({
      path: '/tmp/a.md',
    });
    expect(resolveFileReference('file:///tmp/a.ts#section', undefined)).toEqual({
      path: '/tmp/a.ts',
    });
    expect(resolveFileReference('file:///tmp/a.md#section', undefined)).toEqual({
      path: '/tmp/a.md',
      heading: 'section',
    });
  });

  it('scans folders, POSIX paths, file:/// URIs, and line ranges in prose without false positives', () => {
    const prose = [
      '目录见 E:/demo-vault 和 C:/Projects/demo/kiki/ 以及 ~/.kiki/recipes/，',
      '相对目录 packages/kap-server/src/routes/ 和 ./apps/kiki-gui/，',
      '范围 packages/kap-server/src/routes/fs.ts:880-900 和 fs.ts:311,864，',
      'POSIX /Users/example/.kiki/config.toml 与 /Users/example/repo/ 与 /etc/nginx/site.yaml，',
      'URI file:///C:/Projects/demo/kiki/，',
      '日期 2026/12/01 和比例 3/5 和路由 /api/fs:browse /v1/sessions /healthz /s/abc /settings/models /help 以及命令 /usr/bin/env node 与 ~/bin/tool subcommand 都不应误标。',
    ].join(' ');
    expect(findFileReferences(prose).map((r) => r.target)).toEqual([
      'E:/demo-vault',
      'C:/Projects/demo/kiki/',
      '~/.kiki/recipes/',
      'packages/kap-server/src/routes/',
      './apps/kiki-gui/',
      'packages/kap-server/src/routes/fs.ts:880-900',
      'fs.ts:311,864',
      '/Users/example/.kiki/config.toml',
      '/Users/example/repo/',
      '/etc/nginx/site.yaml',
      'file:///C:/Projects/demo/kiki/',
    ]);
  });

  it('classifies inline-code paths including spaced roots, well-known extensionless files, and POSIX paths while rejecting commands and routes', () => {
    const accepted = [
      'E:/demo-vault',
      'C:/Program Files/Git',
      'C:/Users/demo/My Folder/',
      '~/.agents/skills/example-skill',
      '~/.kiki/recipes/',
      '~/My Folder/',
      'packages/kap-server/src/routes/',
      './src',
      '../docs',
      './.vscode',
      'docs/',
      'packages/kap-server/src/routes/fs.ts:880-900',
      'packages/kap-server/src/routes/fs.ts:L880-L900',
      'packages/kap-server/src/routes/fs.ts:880–900',
      'packages/kap-server/src/routes/fs.ts:311,864',
      '/Users/example/.kiki/config.toml',
      '/Users/example/My Docs/report.pdf:10-20',
      '/Users/example/projects/demo/',
      '/Users/example/My Project/',
      '/etc/nginx/site.yaml',
      'file:///C:/Projects/demo/kiki/',
      'Makefile',
      'Dockerfile',
      'LICENSE',
      'README',
      '.gitignore',
      '.editorconfig',
      'src/Makefile',
    ];
    for (const token of accepted) {
      expect(isInlineCodeFileReference(token), token).toBe(true);
      const wrapped = wrapFileLinkTarget(token, true);
      expect(wrapped?.startsWith(FILE_TEXT_REFERENCE_SENTINEL), token).toBe(true);
      expect(resolveFileReference(unwrapFileLinkTarget(wrapped!)!, '/work', true), token).toBeDefined();
    }

    const rejected = [
      'cat src/example.ts',
      './script.sh argument',
      '/usr/bin/env node',
      '~/bin/tool subcommand',
      'npm run test',
      'git status --short',
      'foo && bar',
      'FOO=bar',
      '/api/fs:browse',
      '/v1/sessions',
      '/v2/sessions',
      '/healthz',
      '/settings/models',
      '/s/sess_1',
      '/usage',
      '/rooms/alpha',
      '/help',
      '2026/12/01/',
      '3/5',
      'console.log',
      'process.env',
      'React.js',
      'app.example.test',
      'localhost:5173',
      'https://example.test/a.ts',
    ];
    for (const token of rejected) {
      expect(isInlineCodeFileReference(token), token).toBe(false);
    }
  });
});
