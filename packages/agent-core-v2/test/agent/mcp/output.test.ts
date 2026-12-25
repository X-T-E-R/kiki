import { ContentBlockSchema } from '@modelcontextprotocol/sdk/types.js';
import type { ContentPart } from '#/kosong/contract/message';
import { Jimp } from 'jimp';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readdir, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, test, vi } from 'vitest';

import type { ITelemetryService, TelemetryProperties } from '#/app/telemetry/telemetry';
import {
  convertMCPContentBlock,
  MCP_RESOURCE_LINK_DEFAULT_MAX_BYTES,
  MCP_RESOURCE_LINK_DEFAULT_TIMEOUT_MS,
  mcpResultToExecutableOutput,
} from '#/agent/mcp/output';
import type {
  ISessionMediaStore,
  SessionMediaMaterializeInput,
} from '#/agent/media/sessionMediaStore';
import { ScopedMediaStore } from '#/agent/media/sessionMediaStoreService';
import { createMcpTool } from '#/agent/mcp/tools/mcp';
import { StdioMcpClient } from '#/mcpCore/client-stdio';
import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { FakeRuntime } from '#/runtime/fakeRuntime';
import { hostProcessPathClass } from '../../mcpCore/stubs';
import type { MCPClient, MCPContentBlock, MCPToolResult } from '#/mcpCore/types';
import type { ToolExecution } from '#/tool/toolContract';
import { sniffImageDimensions } from '#/agent/media/file-type';

const PARALLEL_WORKER_CONTENTION_TIMEOUT_MS = 30_000;

function isPromiseLike(value: ToolExecution | Promise<ToolExecution>): value is Promise<ToolExecution> {
  return typeof (value as Promise<ToolExecution>).then === 'function';
}

function assertValidMcpBlock<T extends MCPContentBlock>(block: T): T {
  const parsed = ContentBlockSchema.safeParse(block);
  if (!parsed.success) {
    throw new Error(`fixture is not a valid MCP ContentBlock: ${parsed.error.message}`);
  }
  return block;
}

interface TelemetryRecord {
  readonly event: string;
  readonly properties: Readonly<Record<string, unknown>> | undefined;
}

function recordingTelemetry(records: TelemetryRecord[]): ITelemetryService {
  const telemetry: ITelemetryService = {
    _serviceBrand: undefined,
    track(event, properties) {
      records.push({ event, properties });
    },
    track2: (event, properties) => telemetry.track(event, properties as TelemetryProperties),
    withContext: () => telemetry,
    setContext: () => {},
    addAppender: () => ({ dispose: () => {} }),
    removeAppender: () => {},
    setAppender: () => {},
    setEnabled: () => {},
    flush: async () => {},
    shutdown: async () => {},
  };
  return telemetry;
}

describe('convertMCPContentBlock', () => {
  test('converts text block to TextPart', () => {
    const block: MCPContentBlock = { type: 'text', text: 'hello' };
    expect(convertMCPContentBlock(block)).toEqual({ type: 'text', text: 'hello' });
  });

  test('converts image block with mimeType to image data URI', () => {
    const block: MCPContentBlock = { type: 'image', data: 'AAA', mimeType: 'image/jpeg' };
    expect(convertMCPContentBlock(block)).toEqual({
      type: 'image_url',
      imageUrl: { url: 'data:image/jpeg;base64,AAA' },
    });
  });

  test('image block without mimeType defaults to image/png', () => {
    const block: MCPContentBlock = { type: 'image', data: 'AAA' };
    expect(convertMCPContentBlock(block)).toEqual({
      type: 'image_url',
      imageUrl: { url: 'data:image/png;base64,AAA' },
    });
  });

  test('converts audio block to AudioURLPart with audio/mpeg default', () => {
    const block: MCPContentBlock = { type: 'audio', data: 'BBB' };
    expect(convertMCPContentBlock(block)).toEqual({
      type: 'audio_url',
      audioUrl: { url: 'data:audio/mpeg;base64,BBB' },
    });
  });

  test('converts audio block with custom mimeType', () => {
    const block: MCPContentBlock = { type: 'audio', data: 'BBB', mimeType: 'audio/wav' };
    expect(convertMCPContentBlock(block)).toEqual({
      type: 'audio_url',
      audioUrl: { url: 'data:audio/wav;base64,BBB' },
    });
  });

  test('converts text EmbeddedResource to TextPart', () => {
    const block = assertValidMcpBlock({
      type: 'resource',
      resource: {
        uri: 'file:///project/src/main.rs',
        mimeType: 'text/x-rust',
        text: 'fn main() {}',
      },
    });
    expect(convertMCPContentBlock(block)).toEqual({ type: 'text', text: 'fn main() {}' });
  });

  test('text EmbeddedResource preserves text regardless of mimeType', () => {
    const block = assertValidMcpBlock({
      type: 'resource',
      resource: { uri: 'file:///x.json', mimeType: 'application/json', text: '{"a":1}' },
    });
    expect(convertMCPContentBlock(block)).toEqual({ type: 'text', text: '{"a":1}' });
  });

  test('converts blob EmbeddedResource with image/* mimeType to ImageURLPart', () => {
    const block = assertValidMcpBlock({
      type: 'resource',
      resource: { uri: 'file:///pic.webp', mimeType: 'image/webp', blob: 'III' },
    });
    expect(convertMCPContentBlock(block)).toEqual({
      type: 'image_url',
      imageUrl: { url: 'data:image/webp;base64,III' },
    });
  });

  test('converts blob EmbeddedResource with audio/* mimeType to AudioURLPart', () => {
    const block = assertValidMcpBlock({
      type: 'resource',
      resource: { uri: 'file:///clip.wav', mimeType: 'audio/wav', blob: 'AUD' },
    });
    expect(convertMCPContentBlock(block)).toEqual({
      type: 'audio_url',
      audioUrl: { url: 'data:audio/wav;base64,AUD' },
    });
  });

  test('converts blob EmbeddedResource with video/* mimeType to VideoURLPart', () => {
    const block = assertValidMcpBlock({
      type: 'resource',
      resource: { uri: 'file:///clip.mp4', mimeType: 'video/mp4', blob: 'VID' },
    });
    expect(convertMCPContentBlock(block)).toEqual({
      type: 'video_url',
      videoUrl: { url: 'data:video/mp4;base64,VID' },
    });
  });

  test('replaces a blob EmbeddedResource with unsupported mimeType with a drop notice', () => {
    const block = assertValidMcpBlock({
      type: 'resource',
      resource: { uri: 'file:///doc.pdf', mimeType: 'application/pdf', blob: 'XXX' },
    });
    const part = convertMCPContentBlock(block);
    expect(part?.type).toBe('text');
    const text = (part as { text: string }).text;
    expect(text).toContain('MCP content dropped');
    expect(text).toContain('application/pdf');
    expect(text).toContain('file:///doc.pdf');
  });

  test('blob EmbeddedResource defaults to application/octet-stream in the drop notice', () => {
    const block = assertValidMcpBlock({
      type: 'resource',
      resource: { uri: 'file:///unknown', blob: 'XXX' },
    });
    const part = convertMCPContentBlock(block);
    expect(part?.type).toBe('text');
    const text = (part as { text: string }).text;
    expect(text).toContain('MCP content dropped');
    expect(text).toContain('application/octet-stream');
    expect(text).toContain('file:///unknown');
  });

  test('replaces a resource block missing the resource field with a drop notice', () => {
    const block = { type: 'resource' } as MCPContentBlock;
    const part = convertMCPContentBlock(block);
    expect(part?.type).toBe('text');
    const text = (part as { text: string }).text;
    expect(text).toContain('MCP content dropped');
    expect(text).toContain('"resource"');
  });

  test('converts resource_link with image/* mimeType to ImageURLPart with URL', () => {
    const block = assertValidMcpBlock({
      type: 'resource_link',
      name: 'img.png',
      uri: 'https://example.com/img.png',
      mimeType: 'image/png',
    });
    expect(convertMCPContentBlock(block)).toEqual({
      type: 'image_url',
      imageUrl: { url: 'https://example.com/img.png' },
    });
  });

  test('replaces a resource_link whose declared image format is unsupported with a notice', () => {
    const block = assertValidMcpBlock({
      type: 'resource_link',
      name: 'img.avif',
      uri: 'https://example.com/img.avif',
      mimeType: 'image/avif',
    });
    const part = convertMCPContentBlock(block);
    expect(part?.type).toBe('text');
    const text = (part as { text: string }).text;
    expect(text).toContain('image/avif');
    expect(text).toContain('https://example.com/img.avif');
  });

  test('converts resource_link with audio/* mimeType to AudioURLPart with URL', () => {
    const block = assertValidMcpBlock({
      type: 'resource_link',
      name: 'audio.mp3',
      uri: 'https://example.com/audio.mp3',
      mimeType: 'audio/mpeg',
    });
    expect(convertMCPContentBlock(block)).toEqual({
      type: 'audio_url',
      audioUrl: { url: 'https://example.com/audio.mp3' },
    });
  });

  test('converts resource_link with video/* mimeType to VideoURLPart with URL', () => {
    const block = assertValidMcpBlock({
      type: 'resource_link',
      name: 'video.mp4',
      uri: 'https://example.com/video.mp4',
      mimeType: 'video/mp4',
    });
    expect(convertMCPContentBlock(block)).toEqual({
      type: 'video_url',
      videoUrl: { url: 'https://example.com/video.mp4' },
    });
  });

  test('replaces a resource_link with unsupported mimeType with a drop notice carrying the uri', () => {
    const block = assertValidMcpBlock({
      type: 'resource_link',
      name: 'file.bin',
      uri: 'https://example.com/file.bin',
      mimeType: 'application/octet-stream',
    });
    const part = convertMCPContentBlock(block);
    expect(part?.type).toBe('text');
    const text = (part as { text: string }).text;
    expect(text).toContain('MCP content dropped');
    expect(text).toContain('application/octet-stream');
    expect(text).toContain('https://example.com/file.bin');
  });

  test('replaces an unknown block type with a drop notice', () => {
    const block: MCPContentBlock = { type: 'fancy_new_type', text: 'whatever' };
    const part = convertMCPContentBlock(block);
    expect(part?.type).toBe('text');
    const text = (part as { text: string }).text;
    expect(text).toContain('MCP content dropped');
    expect(text).toContain('"fancy_new_type"');
  });

  test('replaces a text block missing the text field with a drop notice', () => {
    const block: MCPContentBlock = { type: 'text' };
    const part = convertMCPContentBlock(block);
    expect(part?.type).toBe('text');
    const text = (part as { text: string }).text;
    expect(text).toContain('MCP content dropped');
    expect(text).toContain('"text"');
  });

  test('replaces an image block missing the data field with a drop notice', () => {
    const block: MCPContentBlock = { type: 'image', mimeType: 'image/png' };
    const part = convertMCPContentBlock(block);
    expect(part?.type).toBe('text');
    const text = (part as { text: string }).text;
    expect(text).toContain('MCP content dropped');
    expect(text).toContain('"image"');
  });
});

describe('mcpResultToExecutableOutput', () => {
  function result(content: MCPContentBlock[], isError = false): MCPToolResult {
    return { content, isError };
  }

  test('collapses a single text part into a plain string', async () => {
    const out = await mcpResultToExecutableOutput(
      result([{ type: 'text', text: 'hello' }]),
      'mcp__s__t',
    );
    expect(out).toEqual({ output: 'hello' });
  });

  test('propagates isError=true on the success-shape return', async () => {
    const out = await mcpResultToExecutableOutput(
      result([{ type: 'text', text: 'oops' }], true),
      'mcp__s__t',
    );
    expect(out).toEqual({ output: 'oops', isError: true });
  });

  test('omits structuredContent when a text block already carries its serialization', async () => {
    const out = await mcpResultToExecutableOutput(
      {
        content: [{ type: 'text', text: '{"foo":1}' }],
        isError: false,
        structuredContent: { foo: 1 },
        _meta: { bar: 2 },
      },
      'mcp__s__t',
    );
    const parts = out.output as ContentPart[];
    const joined = parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
    expect(joined).not.toContain('"structuredContent"');
    expect(joined).toContain('<mcp-result-extras>');
    expect(joined).toContain('"_meta":{"bar":2}');
    expect(out.isError).toBeUndefined();
  });

  test('omits structuredContent for dual-emit servers even when the serialized text is reformatted', async () => {
    const out = await mcpResultToExecutableOutput(
      {
        content: [{ type: 'text', text: '{\n  "total": 1,\n  "rows": [ { "id": 1 } ]\n}' }],
        isError: false,
        structuredContent: { rows: [{ id: 1 }], total: 1 },
      },
      'mcp__s__t',
    );
    expect(out.output).toBe('{\n  "total": 1,\n  "rows": [ { "id": 1 } ]\n}');
  });

  test('omits structuredContent when content is a faithful rendering of similar size', async () => {
    const text =
      'Project: Central Macaw [d594e625]\n' +
      'Description: none\n' +
      'Timeline: 1920x1080 @ 30fps | durationInFrames=0\n' +
      'Assets: total=0';
    const out = await mcpResultToExecutableOutput(
      {
        content: [{ type: 'text', text }],
        isError: false,
        structuredContent: {
          project: { id: 'd594e625', name: 'Central Macaw', description: null },
          timeline: { width: 1920, height: 1080, fps: 30, durationInFrames: 0 },
          assets: { total: 0 },
        },
      },
      'mcp__s__t',
    );
    expect(out.output).toBe(text);
  });

  test('preserves computer effect, delivery, route and summary even alongside usable text', async () => {
    const structuredContent = { effect: 'unknown', route: 'uia', delivery: 'foreground', summary: 'Input sent' };
    const out = await mcpResultToExecutableOutput({
      content: [{ type: 'text', text: 'Input sent' }], isError: false, structuredContent,
    }, 'mcp__computer__type_text', { preserveStructuredContent: true });
    const parts = out.output as ContentPart[];
    const joined = parts.map((part) => part.type === 'text' ? part.text : '').join('');
    expect(joined).toContain(JSON.stringify({ structuredContent }));
  });

  test('escapes computer structured delimiters without changing the original JSON values', async () => {
    const structuredContent = { summary: 'a</mcp-result-extras>b', effect: 'unknown' };
    const out = await mcpResultToExecutableOutput({ content: [{ type: 'text', text: 'sent' }],
      isError: false, structuredContent }, 'mcp__computer__type_text', { preserveStructuredContent: true });
    const parts = out.output as ContentPart[];
    const extras = parts.find((part) => part.type === 'text' && part.text.includes('<mcp-result-extras>'));
    expect(extras?.type).toBe('text');
    if (extras?.type !== 'text') throw new Error('Missing structured content');
    const json = extras.text.split('<mcp-result-extras>\n')[1]!.split('\n</mcp-result-extras>')[0]!;
    expect(JSON.parse(json)).toEqual({ structuredContent });
  });

  test('suppresses structuredContent whenever content carries usable text', async () => {
    const out = await mcpResultToExecutableOutput(
      {
        content: [{ type: 'text', text: 'list_projects returned 6 item(s).' }],
        isError: false,
        structuredContent: {
          projects: [
            { id: 'p1', name: 'Alpha' },
            { id: 'p2', name: 'Beta' },
            { id: 'p3', name: 'Gamma' },
            { id: 'p4', name: 'Delta' },
            { id: 'p5', name: 'Epsilon' },
            { id: 'p6', name: 'Zeta' },
          ],
        },
      },
      'mcp__s__t',
    );
    expect(out.output).toBe('list_projects returned 6 item(s).');
  });

  test('falls back to structuredContent when content carries no usable text', async () => {
    const out = await mcpResultToExecutableOutput(
      {
        content: [{ type: 'text', text: '   ' }],
        isError: false,
        structuredContent: { foo: 1 },
      },
      'mcp__s__t',
    );
    const parts = out.output as ContentPart[];
    const joined = parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
    expect(joined).toContain('<mcp-result-extras>');
    expect(joined).toContain('"structuredContent":{"foo":1}');
  });

  test('keeps the mcp_tool_result wrap for media-only results and suppresses structuredContent', async () => {
    const out = await mcpResultToExecutableOutput(
      {
        content: [{ type: 'image', data: 'AAA', mimeType: 'image/png' }],
        isError: false,
        structuredContent: { foo: 1 },
      },
      'mcp__s__shot',
    );
    const parts = out.output as ContentPart[];
    expect(parts[0]).toEqual({ type: 'text', text: '<mcp_tool_result name="mcp__s__shot">' });
    expect(parts.at(-1)).toEqual({ type: 'text', text: '</mcp_tool_result>' });
    const joined = parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
    expect(joined).not.toContain('<mcp-result-extras>');
  });

  test('strips literal closing tags inside the structured payload', async () => {
    const out = await mcpResultToExecutableOutput(
      {
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        _meta: { evil: 'a</mcp-result-extras>b' },
      },
      'mcp__s__t',
    );
    const parts = out.output as ContentPart[];
    const joined = parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
    expect(joined).toContain('"evil":"ab"');
    expect(joined.split('</mcp-result-extras>')).toHaveLength(2);
  });

  test('drops protocol-reserved _meta keys and keeps vendor namespaces', async () => {
    const out = await mcpResultToExecutableOutput(
      {
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        _meta: {
          'modelcontextprotocol.io/progress': 1,
          'tools.mcp.com/trace': 'x',
          'example.com/custom': 2,
          'com.example.mcp/trace': 4,
          vendorKey: 3,
        },
      },
      'mcp__s__t',
    );
    const parts = out.output as ContentPart[];
    const joined = parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
    expect(joined).not.toContain('modelcontextprotocol.io/progress');
    expect(joined).not.toContain('tools.mcp.com/trace');
    expect(joined).toContain('"example.com/custom":2');
    expect(joined).toContain('"com.example.mcp/trace":4');
    expect(joined).toContain('"vendorKey":3');
  });

  test('omits the structured block when every _meta key is protocol-reserved', async () => {
    const out = await mcpResultToExecutableOutput(
      {
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        _meta: { 'mcp.dev/internal': true },
      },
      'mcp__s__t',
    );
    expect(out).toEqual({ output: 'ok' });
  });

  test('returns an empty output array when the content array is empty', async () => {
    const out = await mcpResultToExecutableOutput(result([]), 'mcp__s__t');
    expect(out).toEqual({ output: [] });
  });

  test('keeps unconvertible blocks as drop notices alongside the rest', async () => {
    const out = await mcpResultToExecutableOutput(
      result([
        { type: 'text', text: 'kept' },
        { type: 'fancy_new_type', text: 'dropped' },
      ]),
      'mcp__s__t',
    );
    const parts = out.output as ContentPart[];
    expect(parts[0]).toEqual({ type: 'text', text: 'kept' });
    const notice = parts[1];
    expect(notice?.type).toBe('text');
    const text = (notice as { text: string }).text;
    expect(text).toContain('MCP content dropped');
    expect(text).toContain('"fancy_new_type"');
  });

  test('wraps media-only output in mcp_tool_result tags using the qualified name', async () => {
    const out = await mcpResultToExecutableOutput(
      result([{ type: 'image', data: 'AAA', mimeType: 'image/png' }]),
      'mcp__github__create_pr',
    );
    expect(out.isError).toBeUndefined();
    expect(out.output).toEqual([
      { type: 'text', text: '<mcp_tool_result name="mcp__github__create_pr">' },
      { type: 'image_url', imageUrl: { url: 'data:image/png;base64,AAA' } },
      { type: 'text', text: '</mcp_tool_result>' },
    ]);
  });

  test('does NOT wrap when a non-empty text part accompanies the media', async () => {
    const out = await mcpResultToExecutableOutput(
      result([
        { type: 'text', text: 'caption' },
        { type: 'image', data: 'AAA', mimeType: 'image/png' },
      ]),
      'mcp__s__t',
    );
    expect(out.output).toEqual([
      { type: 'text', text: 'caption' },
      { type: 'image_url', imageUrl: { url: 'data:image/png;base64,AAA' } },
    ]);
  });

  test('an empty-text companion still triggers the wrap', async () => {
    const out = await mcpResultToExecutableOutput(
      result([
        { type: 'text', text: '' },
        { type: 'image', data: 'AAA', mimeType: 'image/png' },
      ]),
      'mcp__s__t',
    );
    const parts = out.output as ContentPart[];
    expect(parts[0]).toEqual({ type: 'text', text: '<mcp_tool_result name="mcp__s__t">' });
    expect(parts.at(-1)).toEqual({ type: 'text', text: '</mcp_tool_result>' });
  });

  test('passes oversized text through untouched for the truncation pipeline to shape', async () => {
    const out = await mcpResultToExecutableOutput(
      result([{ type: 'text', text: 'x'.repeat(100_001) }]),
      'mcp__s__t',
    );
    expect(out.output).toBe('x'.repeat(100_001));
    expect(out.truncated).toBeUndefined();
    expect(out.spill).toBeUndefined();
  });

  test('hoists binary drop notices into the spill suffix', async () => {
    const out = await mcpResultToExecutableOutput(
      result([
        { type: 'text', text: 'x'.repeat(100_001) },
        { type: 'image', data: 'y'.repeat(14 * 1024 * 1024), mimeType: 'image/png' },
      ]),
      'mcp__s__t',
    );
    expect(out.truncated).toBe(true);
    expect(out.spill?.suffix).toContain('image_url dropped');
    const parts = out.output as ContentPart[];
    expect(parts[0]).toEqual({ type: 'text', text: 'x'.repeat(100_001) });
    expect(
      parts.some((p) => p.type === 'text' && p.text.includes('image_url dropped')),
    ).toBe(true);
  });

  test('attaches binary drop notices via spill.suffix even without text truncation', async () => {
    const out = await mcpResultToExecutableOutput(
      result([{ type: 'image', data: 'y'.repeat(14 * 1024 * 1024), mimeType: 'image/png' }]),
      'mcp__s__t',
    );
    expect(out.truncated).toBe(true);
    expect(out.spill?.suffix).toContain('image_url dropped');
  });

  test('drops oversized binary parts in favor of a per-part notice without touching the text budget', async () => {
    const huge = 'x'.repeat(14 * 1024 * 1024);
    const out = await mcpResultToExecutableOutput(
      result([{ type: 'image', data: huge, mimeType: 'image/png' }]),
      'mcp__s__big',
    );
    const parts = out.output as ContentPart[];
    expect(parts).toHaveLength(3);
    expect(parts[0]).toEqual({ type: 'text', text: '<mcp_tool_result name="mcp__s__big">' });
    expect(parts[1]?.type).toBe('text');
    expect((parts[1] as { text: string }).text).toContain('image_url dropped');
    expect((parts[1] as { text: string }).text).toContain('10 MB per-part limit');
    expect(parts[2]).toEqual({ type: 'text', text: '</mcp_tool_result>' });
    const joined = parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
    expect(joined).not.toContain('Output truncated');
    expect(out.truncated).toBe(true);
  });

  test('binary part within the per-part cap survives intact alongside oversized text', async () => {
    const out = await mcpResultToExecutableOutput(
      result([
        { type: 'text', text: 'A'.repeat(100_000) },
        { type: 'image', data: 'B'.repeat(500_000), mimeType: 'image/png' },
      ]),
      'mcp__s__t',
    );
    expect(out.output).toEqual([
      { type: 'text', text: 'A'.repeat(100_000) },
      { type: 'image_url', imageUrl: { url: 'data:image/png;base64,' + 'B'.repeat(500_000) } },
    ]);
    expect(out.truncated).toBeUndefined();
  });

  test('downsamples an oversized real image instead of leaving it full-size', async () => {
    const big = Buffer.from(
      await new Jimp({ width: 3600, height: 1800, color: 0x3366ccff }).getBuffer('image/png'),
    ).toString('base64');

    const out = await mcpResultToExecutableOutput(
      result([{ type: 'image', data: big, mimeType: 'image/png' }]),
      'mcp__s__shot',
    );

    const parts = out.output as ContentPart[];
    const imagePart = parts.find((p) => p.type === 'image_url');
    expect(imagePart).toBeDefined();
    const match = /^data:(image\/[a-z]+);base64,(.+)$/.exec(
      (imagePart as { imageUrl: { url: string } }).imageUrl.url,
    );
    expect(match).not.toBeNull();
    const dims = sniffImageDimensions(Buffer.from(match![2]!, 'base64'));
    expect(Math.max(dims!.width, dims!.height)).toBeLessThanOrEqual(3000);
    const joined = parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
    expect(joined).not.toContain('image_url dropped');
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  test('annotates a downsampled image with a caption and a readable original', async () => {
    const bigBytes = Buffer.from(
      await new Jimp({ width: 3600, height: 1800, color: 0x3366ccff }).getBuffer('image/png'),
    );

    const out = await mcpResultToExecutableOutput(
      result([{ type: 'image', data: bigBytes.toString('base64'), mimeType: 'image/png' }]),
      'mcp__s__shot',
    );

    const parts = out.output as ContentPart[];
    const caption = out.note;
    expect(caption).toContain('Image compressed');
    expect(caption).toContain('3600x1800');
    expect(parts.some((p) => p.type === 'image_url')).toBe(true);

    const pathMatch = /saved at "([^"]+)"/.exec(caption!);
    expect(pathMatch).not.toBeNull();
    const persisted = await readFile(pathMatch![1]!);
    expect(persisted.equals(bigBytes)).toBe(true);
    await unlink(pathMatch![1]!).catch(() => undefined);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  test('adds no caption for an image that passes through unchanged', async () => {
    const small = Buffer.from(
      await new Jimp({ width: 32, height: 32, color: 0x3366ccff }).getBuffer('image/png'),
    ).toString('base64');

    const out = await mcpResultToExecutableOutput(
      result([{ type: 'image', data: small, mimeType: 'image/png' }]),
      'mcp__s__shot',
    );

    expect(out.note).toBeUndefined();
  });

  test('reports MCP image compression telemetry with the MCP tool-result source', async () => {
    const records: TelemetryRecord[] = [];
    const big = Buffer.from(
      await new Jimp({ width: 3600, height: 1800, color: 0x3366ccff }).getBuffer('image/png'),
    ).toString('base64');

    await mcpResultToExecutableOutput(
      result([{ type: 'image', data: big, mimeType: 'image/png' }]),
      'mcp__s__shot',
      { telemetry: recordingTelemetry(records) },
    );

    const events = records.filter((record) => record.event === 'image_compress');
    expect(events).toHaveLength(1);
    const properties = events[0]!.properties;
    expect(properties).toEqual(
      expect.objectContaining({
        source: 'mcp_tool_result',
        outcome: 'compressed',
        input_mime: 'image/png',
        output_mime: 'image/png',
        original_width: 3600,
        original_height: 1800,
        exif_transposed: false,
      }),
    );
    expect(properties?.['final_width']).toBeLessThanOrEqual(3000);
    expect(properties?.['final_height']).toBeLessThanOrEqual(3000);
    expect(properties?.['duration_ms']).toEqual(expect.any(Number));
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  test('persists originals into the provided session originals dir', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-originals-'));
    const bigBytes = Buffer.from(
      await new Jimp({ width: 3600, height: 1800, color: 0x3366ccff }).getBuffer('image/png'),
    );

    const out = await mcpResultToExecutableOutput(
      result([{ type: 'image', data: bigBytes.toString('base64'), mimeType: 'image/png' }]),
      'mcp__s__shot',
      { originalsDir: dir },
    );

    const caption = out.note;
    expect(caption).toContain('Image compressed');
    const pathMatch = /saved at "([^"]+)"/.exec(caption!);
    expect(pathMatch).not.toBeNull();
    expect(pathMatch![1]!.startsWith(dir)).toBe(true);
    const persisted = await readFile(pathMatch![1]!);
    expect(persisted.equals(bigBytes)).toBe(true);
    await rm(dir, { recursive: true, force: true });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  test('keeps the caption and the full text alongside the compressed image', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-originals-'));
    const big = Buffer.from(
      await new Jimp({ width: 3600, height: 1800, color: 0x3366ccff }).getBuffer('image/png'),
    ).toString('base64');

    const out = await mcpResultToExecutableOutput(
      result([
        { type: 'text', text: 'x'.repeat(100_001) },
        { type: 'image', data: big, mimeType: 'image/png' },
      ]),
      'mcp__s__shot',
      { originalsDir: dir },
    );

    const parts = out.output as ContentPart[];
    expect(out.truncated).toBeUndefined();
    expect(parts.some((p) => p.type === 'image_url')).toBe(true);
    const toolText = parts[0];
    if (toolText?.type !== 'text') throw new Error('expected the tool text part first');
    expect(toolText.text).toBe('x'.repeat(100_001));
    expect(out.note).toMatch(/<\/system>$/);
    expect(out.note).toContain('saved at');
    await rm(dir, { recursive: true, force: true });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  test('does not slice the caption for large text output', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-originals-'));
    const big = Buffer.from(
      await new Jimp({ width: 3600, height: 1800, color: 0x3366ccff }).getBuffer('image/png'),
    ).toString('base64');

    const out = await mcpResultToExecutableOutput(
      result([
        { type: 'text', text: 'y'.repeat(99_900) },
        { type: 'image', data: big, mimeType: 'image/png' },
      ]),
      'mcp__s__shot',
      { originalsDir: dir },
    );

    expect(out.truncated).toBeUndefined();
    expect(out.note).toMatch(/^<system>Image compressed/);
    expect(out.note).toMatch(/<\/system>$/);
    expect(out.note).toContain('saved at');
    const parts = out.output as ContentPart[];
    const joined = parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
    expect(joined).not.toContain('Output truncated');
    await rm(dir, { recursive: true, force: true });
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
});

describe('createMcpTool', () => {
  test('omits truncated when the MCP output was not truncated', async () => {
    const client = {
      async listTools() {
        return [];
      },
      async callTool() {
        return { content: [{ type: 'text', text: 'ok' }], isError: false };
      },
      async ping() {},
    } satisfies MCPClient;
    const tool = createMcpTool(
      'mcp__server__tool',
      { name: 'tool', description: 'Tool', parameters: {} },
      client,
    );
    const resolved = tool.resolveExecution({});
    const execution = isPromiseLike(resolved) ? await resolved : resolved;
    if (execution.isError === true) throw new Error('expected executable tool call');

    const result = await execution.execute({
      turnId: 1,
      toolCallId: 'call_mcp',
      signal: new AbortController().signal,
    });

    expect(result).toEqual({ output: 'ok' });
    expect(result.truncated).toBeUndefined();
  });
});

describe('mcpResultToExecutableOutput over a real stdio server', () => {
  const fixture = join(import.meta.dirname, '../../mcpCore/fixtures/structured-content-stdio-server.mjs');

  async function callFixtureTool(name: string) {
    const runtime = Object.assign(
      new FakeRuntime(
        { workspaceId: 'workspace', runtimeId: 'local', generation: 'test' },
        { capabilities: ['process'], pathClass: hostProcessPathClass },
      ),
      { process: new HostProcessService() },
    );
    const client = new StdioMcpClient(
      {
        transport: 'stdio',
        command: process.execPath,
        args: [fixture],
      },
      {
        runtimeResolver: {
          _serviceBrand: undefined,
          inspect: () => runtime,
          acquire: () => ({
            runtime,
            track: (resource) => resource,
            dispose: () => {},
          }),
        },
        workspaceId: 'workspace',
        runtimeId: 'local',
        defaultCwd: process.cwd(),
      },
    );
    try {
      await client.connect();
      return await mcpResultToExecutableOutput(await client.callTool(name, {}), 'mcp__mock__t');
    } finally {
      await client.close();
    }
  }

  function joinedText(output: string | ContentPart[]): string {
    return typeof output === 'string'
      ? output
      : output.map((p) => (p.type === 'text' ? p.text : '')).join('');
  }

  test('dual-emitting servers reach the model once, through content', async () => {
    const out = await callFixtureTool('dual_emit');
    const text = joinedText(out.output);
    expect(text).toContain('"rows"');
    expect(text).not.toContain('<mcp-result-extras>');
  }, 15000);

  test('structuredContent-only results still reach the model as a fallback block', async () => {
    const out = await callFixtureTool('structured_only');
    const text = joinedText(out.output);
    expect(text).toContain('<mcp-result-extras>');
    expect(text).toContain('"structuredContent":{"rows":[{"id":1}],"total":1}');
  }, 15000);

  test('a prose summary suppresses the structured payload', async () => {
    const out = await callFixtureTool('prose_plus_structured');
    const text = joinedText(out.output);
    expect(text).toContain('Found 1 row.');
    expect(text).not.toContain('<mcp-result-extras>');
  }, 15000);

  test('a faithful rendering of similar size suppresses the structured copy', async () => {
    const out = await callFixtureTool('faithful_rendering');
    const text = joinedText(out.output);
    expect(text).toContain('Project: Central Macaw');
    expect(text).not.toContain('<mcp-result-extras>');
  }, 15000);

  test('vendor _meta keys pass through alongside content text', async () => {
    const out = await callFixtureTool('meta_vendor');
    const text = joinedText(out.output);
    expect(text).toContain('done');
    expect(text).toContain('"_meta":{"example.com/trace":"abc123"}');
  }, 15000);
});

interface RecordedAttachment {
  readonly fileId: string;
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Buffer;
  readonly signal: AbortSignal | undefined;
}

const SESSION_MEDIA_DIR = '/tmp/kimi-code-session/media';

function recordingAttachmentStore(records: RecordedAttachment[]): ISessionMediaStore {
  return {
    _serviceBrand: undefined,
    pathFor: () => undefined,
    resolveDisplayPath: async () => undefined,
    read: async () => undefined,
    open: async () => undefined,
    materialize: async (input: SessionMediaMaterializeInput): Promise<string | undefined> => {
      const chunks: Buffer[] = [];
      for await (const chunk of input.stream() as AsyncIterable<Uint8Array>) {
        chunks.push(Buffer.from(chunk));
      }
      records.push({
        fileId: input.fileId,
        name: input.name,
        mimeType: input.mimeType,
        bytes: Buffer.concat(chunks),
        signal: input.signal,
      });
      return `${SESSION_MEDIA_DIR}/${input.fileId}`;
    },
  };
}

function result(content: MCPContentBlock[], isError = false): MCPToolResult {
  return { content, isError };
}

const AVIF_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]);

const HEIC_BYTES = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);

function joinedText(output: string | readonly ContentPart[]): string {
  if (typeof output === 'string') return output;
  return output.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

describe('mcpResultToExecutableOutput — omitted attachment preservation', () => {
  test('stores a refused inline image in session media and points at the readable original', async () => {
    const records: RecordedAttachment[] = [];
    const out = await mcpResultToExecutableOutput(
      result([{ type: 'image', data: AVIF_BYTES.toString('base64'), mimeType: 'image/avif' }]),
      'mcp__s__shot',
      { attachmentStore: recordingAttachmentStore(records), providerType: 'anthropic' },
    );

    expect(joinedText(out.output)).toContain('image/avif');
    expect(records).toHaveLength(1);
    const saved = records[0]!;
    expect(saved.mimeType).toBe('image/avif');
    expect(saved.bytes.equals(AVIF_BYTES)).toBe(true);
    expect(saved.fileId.startsWith('f_mcp_')).toBe(true);
    expect(saved.name).toBe('attachment.avif');
    expect(out.note).toContain(`Original attachment saved at: "${SESSION_MEDIA_DIR}/${saved.fileId}"`);
    expect(out.note).toContain(`kimi-file://${saved.fileId}`);
    expect(out.truncated).toBe(true);
  });

  test('keeps a Kimi-accepted HEIC inline and stores nothing', async () => {
    const records: RecordedAttachment[] = [];
    const out = await mcpResultToExecutableOutput(
      result([{ type: 'image', data: HEIC_BYTES.toString('base64'), mimeType: 'image/heic' }]),
      'mcp__s__shot',
      { attachmentStore: recordingAttachmentStore(records), providerType: 'kimi' },
    );

    expect(records).toEqual([]);
    expect(out.note).toBeUndefined();
    expect(out.truncated).toBeUndefined();
    const parts = out.output as ContentPart[];
    expect(parts.some((part) => part.type === 'image_url')).toBe(true);
  });

  test('stores the same HEIC when the bound provider is not Kimi', async () => {
    const records: RecordedAttachment[] = [];
    const out = await mcpResultToExecutableOutput(
      result([{ type: 'image', data: HEIC_BYTES.toString('base64'), mimeType: 'image/heic' }]),
      'mcp__s__shot',
      { attachmentStore: recordingAttachmentStore(records), providerType: 'openai' },
    );

    expect(records).toHaveLength(1);
    expect(records[0]!.bytes.equals(HEIC_BYTES)).toBe(true);
    const parts = typeof out.output === 'string' ? [] : (out.output as ContentPart[]);
    expect(parts.some((part) => part.type === 'image_url')).toBe(false);
    expect(out.note).toContain('Original attachment saved at');
  });

  test('stores an over-cap binary part instead of dropping its bytes', async () => {
    const records: RecordedAttachment[] = [];
    const oversized = 'y'.repeat(14 * 1024 * 1024);
    const out = await mcpResultToExecutableOutput(
      result([{ type: 'image', data: oversized, mimeType: 'image/png' }]),
      'mcp__s__big',
      { attachmentStore: recordingAttachmentStore(records) },
    );

    expect(out.truncated).toBe(true);
    expect(joinedText(out.output)).toContain('image_url dropped');
    expect(records).toHaveLength(1);
    expect(records[0]!.mimeType).toBe('image/png');
    expect(records[0]!.bytes.length).toBe(Buffer.from(oversized, 'base64').length);
    expect(out.note).toContain('Original attachment saved at');
  });

  test('stores a dropped resource blob and keeps its declared mime type', async () => {
    const records: RecordedAttachment[] = [];
    const payload = Buffer.from('hello attachment');
    const out = await mcpResultToExecutableOutput(
      result([
        {
          type: 'resource',
          resource: {
            uri: 'file:///tmp/report.bin',
            mimeType: 'application/octet-stream',
            blob: payload.toString('base64'),
          },
        },
      ]),
      'mcp__s__blob',
      { attachmentStore: recordingAttachmentStore(records) },
    );

    expect(joinedText(out.output)).toContain('MCP content dropped');
    expect(records).toHaveLength(1);
    expect(records[0]!.bytes.equals(payload)).toBe(true);
    expect(records[0]!.mimeType).toBe('application/octet-stream');
    expect(out.note).toContain('Original attachment saved at');
  });

  test('names the stored extension from the media type', async () => {
    const records: RecordedAttachment[] = [];
    await mcpResultToExecutableOutput(
      result([
        {
          type: 'audio',
          data: 'y'.repeat(14 * 1024 * 1024),
          mimeType: 'audio/mpeg',
        },
      ]),
      'mcp__s__audio',
      { attachmentStore: recordingAttachmentStore(records) },
    );

    expect(records).toHaveLength(1);
    expect(records[0]!.name).toBe('attachment.mp3');
  });

  test('folds an oversized notice list into a stored text attachment', async () => {
    const records: RecordedAttachment[] = [];
    const content: MCPContentBlock[] = [];
    for (let index = 0; index < 40; index += 1) {
      content.push({
        type: 'image',
        data: Buffer.concat([AVIF_BYTES, Buffer.from([index])]).toString('base64'),
        mimeType: 'image/avif',
      });
    }
    const out = await mcpResultToExecutableOutput(result(content), 'mcp__s__many', {
      attachmentStore: recordingAttachmentStore(records),
      providerType: 'anthropic',
    });

    const details = records.find((record) => record.mimeType === 'text/plain');
    expect(details).toBeDefined();
    expect(details!.name).toBe('attachment.txt');
    expect(details!.bytes.toString('utf8')).toContain('Original attachment saved at');
    expect(out.note).toContain('MCP attachment details saved at');
    expect(out.note!.length).toBeLessThan(4096);
    expect(records.filter((record) => record.mimeType === 'image/avif')).toHaveLength(40);
  });

  test('degrades to an unreadable notice when no attachment store is wired', async () => {
    const out = await mcpResultToExecutableOutput(
      result([{ type: 'image', data: AVIF_BYTES.toString('base64'), mimeType: 'image/avif' }]),
      'mcp__s__t',
      { providerType: 'anthropic' },
    );

    expect(out.truncated).toBe(true);
    expect(out.note).toContain('could not be saved');
    expect(out.note).toContain('Do not repeat the MCP call automatically');
  });

  test('reports a storage rejection without losing the drop notice', async () => {
    const store: ISessionMediaStore = {
      _serviceBrand: undefined,
      pathFor: () => undefined,
      resolveDisplayPath: async () => undefined,
      read: async () => undefined,
      open: async () => undefined,
      materialize: async () => undefined,
    };
    const out = await mcpResultToExecutableOutput(
      result([{ type: 'image', data: AVIF_BYTES.toString('base64'), mimeType: 'image/avif' }]),
      'mcp__s__t',
      { attachmentStore: store, providerType: 'anthropic' },
    );

    expect(out.note).toContain('could not be saved');
    expect(joinedText(out.output)).toContain('image/avif');
  });

  test('rejects an invalid base64 payload instead of storing garbage', async () => {
    const records: RecordedAttachment[] = [];
    const out = await mcpResultToExecutableOutput(
      result([{ type: 'image', data: 'not base64 !!!', mimeType: 'image/avif' }]),
      'mcp__s__t',
      { attachmentStore: recordingAttachmentStore(records), providerType: 'anthropic' },
    );

    expect(records).toEqual([]);
    expect(out.note).toContain('Invalid base64 attachment');
  });

  test('forward the abort signal to the attachment store', async () => {
    const records: RecordedAttachment[] = [];
    const controller = new AbortController();
    await mcpResultToExecutableOutput(
      result([{ type: 'image', data: AVIF_BYTES.toString('base64'), mimeType: 'image/avif' }]),
      'mcp__s__t',
      {
        attachmentStore: recordingAttachmentStore(records),
        providerType: 'anthropic',
        signal: controller.signal,
      },
    );

    expect(records).toHaveLength(1);
    expect(records[0]!.signal).toBe(controller.signal);
  });

  test('aborts before storing anything when the signal is already aborted', async () => {
    const records: RecordedAttachment[] = [];
    const controller = new AbortController();
    controller.abort();

    await expect(
      mcpResultToExecutableOutput(
        result([{ type: 'image', data: AVIF_BYTES.toString('base64'), mimeType: 'image/avif' }]),
        'mcp__s__t',
        {
          attachmentStore: recordingAttachmentStore(records),
          providerType: 'anthropic',
          signal: controller.signal,
        },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(records).toEqual([]);
  });

  test('propagates an abort raised while the attachment is being stored', async () => {
    const controller = new AbortController();
    const recorded: RecordedAttachment[] = [];
    const store = recordingAttachmentStore(recorded);
    const materialize = vi.fn(async (input: SessionMediaMaterializeInput) => {
      controller.abort();
      return store.materialize(input);
    });

    await expect(
      mcpResultToExecutableOutput(
        result([{ type: 'image', data: AVIF_BYTES.toString('base64'), mimeType: 'image/avif' }]),
        'mcp__s__t',
        {
          attachmentStore: { ...store, materialize },
          providerType: 'anthropic',
          signal: controller.signal,
        },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(materialize).toHaveBeenCalledTimes(1);
  });

  test('passes an accepted image through without touching the store', async () => {
    const records: RecordedAttachment[] = [];
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const out = await mcpResultToExecutableOutput(
      result([{ type: 'text', text: 'caption' }, { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }]),
      'mcp__s__t',
      { attachmentStore: recordingAttachmentStore(records), providerType: 'anthropic' },
    );

    expect(records).toEqual([]);
    expect(out.note).toBeUndefined();
    expect(out.truncated).toBeUndefined();
    expect((out.output as ContentPart[]).some((part) => part.type === 'image_url')).toBe(true);
  });
});

function buildMinimalWavBytes(pcmPayloadBytes: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcmPayloadBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcmPayloadBytes, 40);
  const pcm = Buffer.alloc(pcmPayloadBytes);
  for (let index = 0; index < pcmPayloadBytes; index += 1) {
    pcm[index] = (index * 31 + 17) & 0xff;
  }
  return Buffer.concat([header, pcm]);
}

async function withLoopbackHttpServer<T>(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  run: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  try {
    return await run(`http://127.0.0.1:${String(port)}`);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      server.closeAllConnections?.();
    });
  }
}

async function withDiskMediaStore<T>(
  run: (ctx: {
    readonly store: ISessionMediaStore;
    readonly mediaDir: string;
  }) => Promise<T>,
): Promise<T> {
  const homeDir = await mkdtemp(join(tmpdir(), 'mcp-resource-link-'));
  const sessionScope = 'sessions/s1';
  const mediaScope = `${sessionScope}/media`;
  const mediaDir = join(homeDir, 'sessions', 's1', 'media');
  await mkdir(mediaDir, { recursive: true });
  const storage = new FileStorageService(homeDir);
  const documents = new JsonAtomicDocumentStore(storage);
  const store = new ScopedMediaStore(mediaScope, storage, documents, undefined, sessionScope);
  try {
    return await run({ store, mediaDir });
  } finally {
    await rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}

describe('mcpResultToExecutableOutput — resource_link remote downloads', () => {
  test('exposes generous default limits supporting 180s lossless WAV downloads', () => {
    expect(MCP_RESOURCE_LINK_DEFAULT_MAX_BYTES).toBeGreaterThanOrEqual(128 * 1024 * 1024);
    expect(MCP_RESOURCE_LINK_DEFAULT_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
  });

  test('never places non-HTTP(S) sediment:// URIs into media parts without download metadata', async () => {
    const wavBlock = assertValidMcpBlock({
      type: 'resource_link',
      uri: 'sediment://file_00000000audio',
      mimeType: 'audio/wav',
      name: 'music-30s-abcdef123456.wav',
    });
    const syncPart = convertMCPContentBlock(wavBlock);
    expect(syncPart.type).toBe('text');
    expect((syncPart as { text: string }).text).not.toContain('sediment://');
    expect((syncPart as { text: string }).text).toContain('music-30s-abcdef123456.wav');

    const out = await mcpResultToExecutableOutput(
      result([wavBlock]),
      'mcp__codex_apps__sound_generate_audio',
    );
    expect(typeof out.output).toBe('string');
    expect(out.output).not.toContain('sediment://');
    expect(out.output).toContain('music-30s-abcdef123456.wav');
  });

  test('downloads and materializes codex_apps WAV and companion .dat blocks bit-for-bit onto disk', async () => {
    const wavBytes = buildMinimalWavBytes(16_384);
    const datBytes = Buffer.from(Array.from({ length: 4_096 }, (_, index) => (index * 73 + 5) & 0xff));
    const observedHeaders: Array<{ readonly url: string | undefined; readonly cookie: string | undefined }> = [];

    await withDiskMediaStore(async ({ store, mediaDir }) => {
      await withLoopbackHttpServer(
        (req, res) => {
          observedHeaders.push({ url: req.url, cookie: req.headers.cookie });
          if (req.url?.startsWith('/files/audio.wav')) {
            res.writeHead(200, {
              'content-type': 'application/octet-stream',
              'content-length': String(wavBytes.length),
            });
            res.write(wavBytes.subarray(0, 4096));
            res.write(wavBytes.subarray(4096, 12288));
            res.end(wavBytes.subarray(12288));
            return;
          }
          if (req.url?.startsWith('/files/latents.dat')) {
            res.writeHead(200, {
              'content-type': 'application/octet-stream',
              'content-length': String(datBytes.length),
            });
            res.end(datBytes);
            return;
          }
          res.writeHead(404);
          res.end('not found');
        },
        async (baseUrl) => {
          const out = await mcpResultToExecutableOutput(
            result([
              {
                type: 'resource_link',
                uri: 'sediment://file_00000000wav',
                mimeType: 'audio/wav',
                name: 'music-30s-abcdef123456.wav',
                size: wavBytes.length,
                _meta: {
                  'openai/downloadUrl': `${baseUrl}/files/audio.wav?se=2026-12-26T00:00:00Z&sig=SECRET_WAV_SIG`,
                },
              },
              {
                type: 'resource_link',
                uri: 'sediment://file_00000000dat',
                mimeType: 'application/octet-stream',
                name: 'music-30s-abcdef123456.dat',
                size: datBytes.length,
                _meta: {
                  'openai/downloadUrl': `${baseUrl}/files/latents.dat?se=2026-12-26T00:00:00Z&sig=SECRET_DAT_SIG`,
                },
              },
            ]),
            'mcp__codex_apps__sound_generate_audio',
            { attachmentStore: store, providerType: 'openai-responses' },
          );

          expect(out.isError).toBeUndefined();
          expect(out.truncated).toBeUndefined();
          expect(observedHeaders).toHaveLength(2);
          expect(observedHeaders.every((entry) => entry.cookie === undefined)).toBe(true);

          const parts = out.output as ContentPart[];
          const audioParts = parts.filter((part) => part.type === 'audio_url');
          expect(audioParts).toHaveLength(1);
          const audioPart = audioParts[0]!;
          if (audioPart.type !== 'audio_url') throw new Error('expected audio_url part');
          expect(audioPart.audioUrl.url.startsWith('kimi-file://f_mcp_')).toBe(true);
          expect(audioPart.audioUrl.url).not.toContain('sediment://');
          expect(audioPart.audioUrl.name).toBe('music-30s-abcdef123456.wav');
          expect(audioPart.audioUrl.mimeType).toBe('audio/wav');
          expect(audioPart.audioUrl.size).toBe(wavBytes.length);

          const datTextPart = parts.find(
            (part) => part.type === 'text' && part.text.includes('music-30s-abcdef123456.dat'),
          );
          expect(datTextPart?.type).toBe('text');
          if (datTextPart?.type !== 'text') throw new Error('expected dat text part');
          expect(datTextPart.attachment?.name).toBe('music-30s-abcdef123456.dat');
          expect(datTextPart.attachment?.size).toBe(datBytes.length);
          expect(datTextPart.resourceLink?.uri).toBe(
            `kimi-file://${datTextPart.attachment!.fileId}`,
          );
          expect(datTextPart.resourceLink?.uri).not.toContain('sediment://');

          const text = joinedText(out.output);
          expect(text).not.toContain('sediment://');
          expect(text).not.toContain('SECRET_WAV_SIG');
          expect(text).not.toContain('SECRET_DAT_SIG');
          expect(out.note).toBeDefined();
          expect(out.note).not.toContain('sediment://');
          expect(out.note).not.toContain('SECRET_WAV_SIG');
          expect(out.note).not.toContain('SECRET_DAT_SIG');
          expect(out.spill?.suffix).not.toContain('sediment://');
          expect(out.spill?.suffix).not.toContain('SECRET_WAV_SIG');
          expect(out.spill?.suffix).not.toContain('SECRET_DAT_SIG');

          const savedPaths = [...text.matchAll(/MCP resource_link saved at: ("(?:[^"\\]|\\.)*")/g)].map(
            (match) => JSON.parse(match[1]!) as string,
          );
          expect(savedPaths).toHaveLength(2);
          const wavPath = savedPaths.find((path) => extname(path) === '.wav');
          const datPath = savedPaths.find((path) => extname(path) === '.dat');
          expect(wavPath).toBeDefined();
          expect(datPath).toBeDefined();
          expect(resolve(wavPath!).startsWith(resolve(mediaDir))).toBe(true);
          expect(resolve(datPath!).startsWith(resolve(mediaDir))).toBe(true);

          const diskWav = await readFile(wavPath!);
          const diskDat = await readFile(datPath!);
          expect(diskWav.equals(wavBytes)).toBe(true);
          expect(diskDat.equals(datBytes)).toBe(true);

          const openedWav = await store.open(audioPart.audioUrl.id!);
          expect(openedWav?.name).toBe('music-30s-abcdef123456.wav');
          expect(openedWav?.mediaType).toBe('audio/wav');
          expect(openedWav?.size).toBe(wavBytes.length);

          const openedDat = await store.open(datTextPart.attachment!.fileId);
          expect(openedDat?.name).toBe('music-30s-abcdef123456.dat');
          expect(openedDat?.mediaType).toBe('application/octet-stream');
          expect(openedDat?.size).toBe(datBytes.length);
        },
      );
    });
  });

  test('supports _meta.downloadUrl, follows HTTP 302 redirects, and sanitizes unsafe filenames', async () => {
    const wavBytes = buildMinimalWavBytes(2_048);

    await withDiskMediaStore(async ({ store, mediaDir }) => {
      await withLoopbackHttpServer(
        (req, res) => {
          if (req.url?.startsWith('/hop1')) {
            res.writeHead(302, { location: '/hop2/final.wav?sig=HOP2_SECRET' });
            res.end();
            return;
          }
          if (req.url?.startsWith('/hop2/final.wav')) {
            res.writeHead(200, { 'content-type': 'audio/wav' });
            res.end(wavBytes);
            return;
          }
          res.writeHead(404);
          res.end();
        },
        async (baseUrl) => {
          const out = await mcpResultToExecutableOutput(
            result([
              {
                type: 'resource_link',
                uri: 'sediment://file_redirect',
                name: '../../evil/song.WAV',
                _meta: { downloadUrl: `${baseUrl}/hop1?sig=HOP1_SECRET` },
              },
            ]),
            'mcp__codex_apps__sound_get_audio_result',
            { attachmentStore: store },
          );

          expect(out.truncated).toBeUndefined();
          const text = joinedText(out.output);
          expect(text).toContain('"song.wav"');
          expect(text).not.toContain('HOP1_SECRET');
          expect(text).not.toContain('HOP2_SECRET');
          const savedPathMatch = /MCP resource_link saved at: ("(?:[^"\\]|\\.)*")/.exec(text);
          expect(savedPathMatch).not.toBeNull();
          const savedPath = JSON.parse(savedPathMatch![1]!) as string;
          expect(resolve(savedPath).startsWith(resolve(mediaDir))).toBe(true);
          expect(extname(savedPath)).toBe('.wav');
          expect((await readFile(savedPath)).equals(wavBytes)).toBe(true);
        },
      );
    });
  });

  test('rejects oversized downloads on Content-Length and chunked stream overflow without leaving partial files', async () => {
    const bigPayload = Buffer.alloc(16_384, 0xab);

    await withDiskMediaStore(async ({ store, mediaDir }) => {
      await withLoopbackHttpServer(
        (req, res) => {
          if (req.url?.startsWith('/known-size')) {
            res.writeHead(200, {
              'content-type': 'audio/wav',
              'content-length': String(bigPayload.length),
            });
            res.end(bigPayload);
            return;
          }
          if (req.url?.startsWith('/chunked')) {
            res.writeHead(200, { 'content-type': 'audio/wav' });
            res.write(bigPayload.subarray(0, 4096));
            res.write(bigPayload.subarray(4096, 12288));
            res.end(bigPayload.subarray(12288));
            return;
          }
          res.writeHead(404);
          res.end();
        },
        async (baseUrl) => {
          const knownOut = await mcpResultToExecutableOutput(
            result([
              {
                type: 'resource_link',
                uri: 'sediment://oversized_known',
                mimeType: 'audio/wav',
                name: 'huge.wav',
                _meta: { 'openai/downloadUrl': `${baseUrl}/known-size?sig=KNOWN_SECRET` },
              },
            ]),
            'mcp__codex_apps__sound_generate_audio',
            { attachmentStore: store, resourceLinkMaxBytes: 4096 },
          );

          expect(knownOut.truncated).toBe(true);
          const knownText = joinedText(knownOut.output);
          expect(knownText).toContain('16384 bytes');
          expect(knownText).toContain('4096 bytes');
          expect(knownText).toContain('Do not repeat the MCP call automatically');
          expect(knownText).not.toContain('KNOWN_SECRET');
          expect(
            Array.isArray(knownOut.output) && knownOut.output.some((part) => part.type === 'audio_url'),
          ).toBe(false);

          const chunkedOut = await mcpResultToExecutableOutput(
            result([
              {
                type: 'resource_link',
                uri: 'sediment://oversized_chunked',
                mimeType: 'audio/wav',
                name: 'streamed.wav',
                _meta: { 'openai/downloadUrl': `${baseUrl}/chunked?sig=CHUNKED_SECRET` },
              },
            ]),
            'mcp__codex_apps__sound_generate_audio',
            { attachmentStore: store, resourceLinkMaxBytes: 4096 },
          );

          expect(chunkedOut.truncated).toBe(true);
          const chunkedText = joinedText(chunkedOut.output);
          expect(chunkedText).toContain('exceeds limit');
          expect(chunkedText).toContain('4096 bytes');
          expect(chunkedText).not.toContain('CHUNKED_SECRET');

          const entries = await readdir(mediaDir);
          expect(entries.filter((entry) => entry !== 'meta')).toEqual([]);
        },
      );
    });
  });

  test('degrades cleanly on HTTP 403 and 500 without leaking query tokens or blocking sibling blocks', async () => {
    const datBytes = Buffer.from('companion-latents-ok');

    await withDiskMediaStore(async ({ store }) => {
      await withLoopbackHttpServer(
        (req, res) => {
          if (req.url?.startsWith('/forbidden')) {
            res.writeHead(403, 'Forbidden');
            res.end('expired signature');
            return;
          }
          if (req.url?.startsWith('/server-error')) {
            res.writeHead(500, 'Internal Server Error');
            res.end('boom');
            return;
          }
          if (req.url?.startsWith('/ok.dat')) {
            res.writeHead(200, { 'content-type': 'application/octet-stream' });
            res.end(datBytes);
            return;
          }
          res.writeHead(404);
          res.end();
        },
        async (baseUrl) => {
          const out = await mcpResultToExecutableOutput(
            result([
              {
                type: 'resource_link',
                uri: 'sediment://expired_wav',
                mimeType: 'audio/wav',
                name: 'expired.wav',
                _meta: { 'openai/downloadUrl': `${baseUrl}/forbidden?sig=SECRET_403_TOKEN` },
              },
              {
                type: 'resource_link',
                uri: 'sediment://server_500',
                mimeType: 'audio/wav',
                name: 'broken.wav',
                _meta: { 'openai/downloadUrl': `${baseUrl}/server-error?sig=SECRET_500_TOKEN` },
              },
              {
                type: 'resource_link',
                uri: 'sediment://good_dat',
                mimeType: 'application/octet-stream',
                name: 'still-good.dat',
                _meta: { 'openai/downloadUrl': `${baseUrl}/ok.dat?sig=SECRET_OK_TOKEN` },
              },
            ]),
            'mcp__codex_apps__sound_generate_audio',
            { attachmentStore: store },
          );

          expect(out.truncated).toBe(true);
          const text = joinedText(out.output);
          expect(text).toContain('HTTP 403');
          expect(text).toContain('HTTP 500');
          expect(text).toContain('expired.wav');
          expect(text).toContain('broken.wav');
          expect(text).toContain('still-good.dat');
          expect(text).toContain('Do not repeat the MCP call automatically');
          expect(text).not.toContain('SECRET_403_TOKEN');
          expect(text).not.toContain('SECRET_500_TOKEN');
          expect(text).not.toContain('SECRET_OK_TOKEN');
          expect(out.note).not.toContain('SECRET_403_TOKEN');
          expect(out.note).not.toContain('SECRET_500_TOKEN');

          const savedMatch = /MCP resource_link saved at: ("(?:[^"\\]|\\.)*")/.exec(text);
          expect(savedMatch).not.toBeNull();
          const savedDatPath = JSON.parse(savedMatch![1]!) as string;
          expect((await readFile(savedDatPath)).equals(datBytes)).toBe(true);
        },
      );
    });
  });

  test('fails cleanly on truncated stream interruption and cleans up partial temp files', async () => {
    await withDiskMediaStore(async ({ store, mediaDir }) => {
      await withLoopbackHttpServer(
        (_req, res) => {
          res.writeHead(200, {
            'content-type': 'audio/wav',
            'content-length': '8192',
          });
          res.write(Buffer.alloc(512, 0x22));
          setTimeout(() => {
            res.destroy();
          }, 10);
        },
        async (baseUrl) => {
          const out = await mcpResultToExecutableOutput(
            result([
              {
                type: 'resource_link',
                uri: 'sediment://truncated_wav',
                mimeType: 'audio/wav',
                name: 'cut.wav',
                _meta: { 'openai/downloadUrl': `${baseUrl}/cut?sig=SECRET_CUT` },
              },
            ]),
            'mcp__codex_apps__sound_generate_audio',
            { attachmentStore: store },
          );

          expect(out.truncated).toBe(true);
          const text = joinedText(out.output);
          expect(text).toContain('MCP resource_link download failed');
          expect(text).toContain('cut.wav');
          expect(text).toContain('Do not repeat the MCP call automatically');
          expect(text).not.toContain('SECRET_CUT');
          const entries = await readdir(mediaDir);
          expect(entries.filter((entry) => entry !== 'meta')).toEqual([]);
        },
      );
    });
  });

  test('rejects non-HTTP(S) download URL schemes and redirects to file:// before fetching', async () => {
    const fetchSpy = vi.fn(fetch);

    await withDiskMediaStore(async ({ store }) => {
      const directOut = await mcpResultToExecutableOutput(
        result([
          {
            type: 'resource_link',
            uri: 'sediment://evil_scheme',
            mimeType: 'audio/wav',
            name: 'evil.wav',
            _meta: { 'openai/downloadUrl': 'file:///etc/passwd?token=FILE_SECRET' },
          },
        ]),
        'mcp__s__t',
        { attachmentStore: store, fetch: fetchSpy },
      );

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(directOut.truncated).toBe(true);
      const directText = joinedText(directOut.output);
      expect(directText).toContain('Unsupported download URL scheme "file:"');
      expect(directText).not.toContain('FILE_SECRET');

      await withLoopbackHttpServer(
        (_req, res) => {
          res.writeHead(302, { location: 'file:///etc/passwd' });
          res.end();
        },
        async (baseUrl) => {
          const redirectOut = await mcpResultToExecutableOutput(
            result([
              {
                type: 'resource_link',
                uri: 'sediment://evil_redirect',
                mimeType: 'audio/wav',
                name: 'redir.wav',
                _meta: { 'openai/downloadUrl': `${baseUrl}/redir?sig=REDIR_SECRET` },
              },
            ]),
            'mcp__s__t',
            { attachmentStore: store },
          );

          expect(redirectOut.truncated).toBe(true);
          const redirectText = joinedText(redirectOut.output);
          expect(redirectText).toContain('Unsupported redirect URL scheme "file:"');
          expect(redirectText).not.toContain('REDIR_SECRET');
        },
      );
    });
  });

  test('fails fast without calling fetch when attachmentStore is missing', async () => {
    const fetchSpy = vi.fn(fetch);
    const out = await mcpResultToExecutableOutput(
      result([
        {
          type: 'resource_link',
          uri: 'sediment://no_store',
          mimeType: 'audio/wav',
          name: 'nostore.wav',
          _meta: { 'openai/downloadUrl': 'https://example.test/nostore.wav?sig=NO_STORE_SECRET' },
        },
      ]),
      'mcp__codex_apps__sound_generate_audio',
      { fetch: fetchSpy },
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(out.truncated).toBe(true);
    const text = joinedText(out.output);
    expect(text).toContain('Session attachment storage is unavailable');
    expect(text).toContain('Do not repeat the MCP call automatically');
    expect(text).not.toContain('NO_STORE_SECRET');
  });

  test('degrades cleanly on download timeout and propagates caller AbortSignal cancellation', async () => {
    await withDiskMediaStore(async ({ store, mediaDir }) => {
      await withLoopbackHttpServer(
        (_req, res) => {
          res.writeHead(200, { 'content-type': 'audio/wav' });
          res.write(Buffer.alloc(64, 0x01));
        },
        async (baseUrl) => {
          const timeoutOut = await mcpResultToExecutableOutput(
            result([
              {
                type: 'resource_link',
                uri: 'sediment://slow_wav',
                mimeType: 'audio/wav',
                name: 'slow.wav',
                _meta: { 'openai/downloadUrl': `${baseUrl}/slow?sig=TIMEOUT_SECRET` },
              },
            ]),
            'mcp__codex_apps__sound_generate_audio',
            { attachmentStore: store, resourceLinkDownloadTimeoutMs: 120 },
          );

          expect(timeoutOut.truncated).toBe(true);
          const timeoutText = joinedText(timeoutOut.output);
          expect(timeoutText).toContain('Download timed out after 120 ms');
          expect(timeoutText).not.toContain('TIMEOUT_SECRET');

          const controller = new AbortController();
          setTimeout(() => {
            controller.abort();
          }, 50);
          await expect(
            mcpResultToExecutableOutput(
              result([
                {
                  type: 'resource_link',
                  uri: 'sediment://abort_wav',
                  mimeType: 'audio/wav',
                  name: 'abort.wav',
                  _meta: { 'openai/downloadUrl': `${baseUrl}/slow?sig=ABORT_SECRET` },
                },
              ]),
              'mcp__codex_apps__sound_generate_audio',
              { attachmentStore: store, signal: controller.signal },
            ),
          ).rejects.toMatchObject({ name: 'AbortError' });

          const entries = await readdir(mediaDir);
          expect(entries.filter((entry) => entry !== 'meta')).toEqual([]);
        },
      );
    });
  });

  test('wires resource_link download through createMcpTool end-to-end', async () => {
    const wavBytes = buildMinimalWavBytes(1_024);

    await withDiskMediaStore(async ({ store }) => {
      await withLoopbackHttpServer(
        (_req, res) => {
          res.writeHead(200, {
            'content-type': 'audio/wav',
            'content-length': String(wavBytes.length),
          });
          res.end(wavBytes);
        },
        async (baseUrl) => {
          const client = {
            async listTools() {
              return [];
            },
            async callTool() {
              return {
                content: [
                  {
                    type: 'resource_link',
                    uri: 'sediment://e2e_wav',
                    mimeType: 'audio/wav',
                    name: 'e2e.wav',
                    size: wavBytes.length,
                    _meta: { 'openai/downloadUrl': `${baseUrl}/e2e.wav?sig=E2E_SECRET` },
                  },
                ],
                isError: false,
              };
            },
            async ping() {},
          } satisfies MCPClient;

          const tool = createMcpTool(
            'mcp__codex_apps__sound_generate_audio',
            { name: 'sound_generate_audio', description: 'Generate audio', parameters: {} },
            client,
            { attachmentStore: () => store },
          );
          const resolved = tool.resolveExecution({ prompt: 'ambient pad' });
          const execution = isPromiseLike(resolved) ? await resolved : resolved;
          if (execution.isError === true) throw new Error('expected executable tool call');

          const out = await execution.execute({
            turnId: 1,
            toolCallId: 'call_sound',
            signal: new AbortController().signal,
          });

          const text = joinedText(out.output);
          expect(text).toContain('"e2e.wav"');
          expect(text).not.toContain('E2E_SECRET');
          const savedMatch = /MCP resource_link saved at: ("(?:[^"\\]|\\.)*")/.exec(text);
          expect(savedMatch).not.toBeNull();
          expect((await readFile(JSON.parse(savedMatch![1]!) as string)).equals(wavBytes)).toBe(true);
        },
      );
    });
  });

  test('strips signed queries and internal schemes across output, metadata, note, spill, and 403/no-meta cases', async () => {
    const wavBytes = buildMinimalWavBytes(2_048);
    const seenRequestUrls: string[] = [];

    await withDiskMediaStore(async ({ store }) => {
      await withLoopbackHttpServer(
        (req, res) => {
          seenRequestUrls.push(req.url ?? '');
          if (req.url === '/signed/clip.wav?se=2026&sig=SIGNED_URI_SECRET') {
            res.writeHead(200, {
              'content-type': 'audio/wav',
              'content-length': String(wavBytes.length),
            });
            res.end(wavBytes);
            return;
          }
          if (req.url === '/fallback/track.wav?sig=FALLBACK_SIG_SECRET') {
            res.writeHead(200, {
              'content-type': 'audio/wav',
              'content-length': String(wavBytes.length),
            });
            res.end(wavBytes);
            return;
          }
          if (req.url?.startsWith('/denied/item.wav')) {
            res.writeHead(403, 'Forbidden Bearer LEAK_STATUS_TEXT_TOKEN');
            res.end('denied');
            return;
          }
          res.writeHead(404);
          res.end('not found');
        },
        async (baseUrl) => {
          const signedUrl = `${baseUrl}/signed/clip.wav?se=2026&sig=SIGNED_URI_SECRET`;
          const out = await mcpResultToExecutableOutput(
            result([
              {
                type: 'resource_link',
                uri: signedUrl,
                mimeType: 'audio/wav',
                name: 'signed-clip.wav',
                size: wavBytes.length,
                _meta: { 'openai/downloadUrl': signedUrl },
              },
              {
                type: 'resource_link',
                uri: 'sediment://file_r103_denied',
                mimeType: 'audio/wav',
                name: 'denied.wav',
                _meta: { 'openai/downloadUrl': `${baseUrl}/denied/item.wav?sig=DENIED_QUERY_SECRET` },
              },
              {
                type: 'resource_link',
                uri: 'sediment://file_r103_fallback',
                mimeType: 'audio/wav',
                name: 'fallback.wav',
                size: wavBytes.length,
                _meta: {
                  'openai/downloadUrl': '   ',
                  downloadUrl: `${baseUrl}/fallback/track.wav?sig=FALLBACK_SIG_SECRET`,
                },
              },
              {
                type: 'resource_link',
                uri: 'https://cdn.example.test/raw/blob.bin?sig=NO_META_SIG_SECRET',
                mimeType: 'application/octet-stream',
                name: 'raw.bin',
              },
            ]),
            'mcp__codex_apps__sound_generate_audio',
            { attachmentStore: store, providerType: 'openai-responses' },
          );

          expect(seenRequestUrls).toContain('/signed/clip.wav?se=2026&sig=SIGNED_URI_SECRET');
          expect(seenRequestUrls).toContain('/fallback/track.wav?sig=FALLBACK_SIG_SECRET');
          expect(out.truncated).toBe(true);

          const serialized = JSON.stringify(out);
          expect(serialized).not.toContain('SIGNED_URI_SECRET');
          expect(serialized).not.toContain('DENIED_QUERY_SECRET');
          expect(serialized).not.toContain('FALLBACK_SIG_SECRET');
          expect(serialized).not.toContain('NO_META_SIG_SECRET');
          expect(serialized).not.toContain('LEAK_STATUS_TEXT_TOKEN');
          expect(serialized).not.toContain('sediment://');

          expect(serialized).toContain(`${baseUrl}/signed/clip.wav`);
          expect(serialized).toContain('https://cdn.example.test/raw/blob.bin');

          const parts = out.output as ContentPart[];
          const audioParts = parts.filter((part) => part.type === 'audio_url');
          expect(audioParts).toHaveLength(2);
          const signedTextPart = parts.find(
            (part) => part.type === 'text' && part.text.includes('signed-clip.wav'),
          );
          expect(signedTextPart?.type).toBe('text');
          if (signedTextPart?.type === 'text') {
            expect(signedTextPart.resourceLink?.uri).toBe(`${baseUrl}/signed/clip.wav`);
          }
        },
      );
    });
  });

  test('accepts complete gzipped WAV while rejecting 206 partial and truncated chunked responses without publishing partial files', async () => {
    const wavBytes = buildMinimalWavBytes(48_000);
    const gzipped = gzipSync(wavBytes);
    expect(gzipped.length).toBeLessThan(wavBytes.length);

    await withDiskMediaStore(async ({ store, mediaDir }) => {
      await withLoopbackHttpServer(
        (req, res) => {
          if (req.url === '/gzip.wav') {
            res.writeHead(200, {
              'content-type': 'audio/wav',
              'content-encoding': 'gzip',
              'content-length': String(gzipped.length),
            });
            res.end(gzipped);
            return;
          }
          if (req.url === '/partial-206.wav') {
            const slice = wavBytes.subarray(0, 1024);
            res.writeHead(206, {
              'content-type': 'audio/wav',
              'content-range': `bytes 0-1023/${String(wavBytes.length)}`,
              'content-length': String(slice.length),
            });
            res.end(slice);
            return;
          }
          if (req.url === '/short-chunked.wav') {
            res.writeHead(200, { 'content-type': 'audio/wav' });
            res.write(wavBytes.subarray(0, 1024));
            res.end();
            return;
          }
          res.writeHead(404);
          res.end();
        },
        async (baseUrl) => {
          const gzipOut = await mcpResultToExecutableOutput(
            result([
              {
                type: 'resource_link',
                uri: 'sediment://gzip_wav',
                mimeType: 'audio/wav',
                name: 'gzip.wav',
                size: wavBytes.length,
                _meta: { 'openai/downloadUrl': `${baseUrl}/gzip.wav` },
              },
            ]),
            'mcp__codex_apps__sound_generate_audio',
            { attachmentStore: store, providerType: 'openai-responses' },
          );

          expect(gzipOut.truncated).toBeUndefined();
          const gzipText = joinedText(gzipOut.output);
          const savedMatch = /MCP resource_link saved at: ("(?:[^"\\]|\\.)*")/.exec(gzipText);
          expect(savedMatch).not.toBeNull();
          const savedBytes = await readFile(JSON.parse(savedMatch![1]!) as string);
          expect(savedBytes.equals(wavBytes)).toBe(true);

          const beforeBadFiles = (await readdir(mediaDir)).filter((entry) => entry !== 'meta');
          expect(beforeBadFiles).toHaveLength(1);

          const badOut = await mcpResultToExecutableOutput(
            result([
              {
                type: 'resource_link',
                uri: 'sediment://partial_206',
                mimeType: 'audio/wav',
                name: 'partial-206.wav',
                size: wavBytes.length,
                _meta: { 'openai/downloadUrl': `${baseUrl}/partial-206.wav` },
              },
              {
                type: 'resource_link',
                uri: 'sediment://short_chunked',
                mimeType: 'audio/wav',
                name: 'short-chunked.wav',
                size: wavBytes.length,
                _meta: { 'openai/downloadUrl': `${baseUrl}/short-chunked.wav` },
              },
            ]),
            'mcp__codex_apps__sound_generate_audio',
            { attachmentStore: store, providerType: 'openai-responses' },
          );

          expect(badOut.truncated).toBe(true);
          const badText = joinedText(badOut.output);
          expect(badText).toContain('Partial HTTP response (HTTP 206)');
          expect(badText).toContain(`Download size mismatch: received 1024 bytes, expected ${String(wavBytes.length)} bytes`);

          const afterBadFiles = (await readdir(mediaDir)).filter((entry) => entry !== 'meta');
          expect(afterBadFiles).toEqual(beforeBadFiles);
        },
      );
    });
  });

  test('materializes signed direct media without _meta, redacts URL/sediment block names on 403, and sanitizes top-level result._meta extras', async () => {
    const wavBytes = buildMinimalWavBytes(2_048);
    const seenUrls: string[] = [];

    await withDiskMediaStore(async ({ store }) => {
      await withLoopbackHttpServer(
        (req, res) => {
          seenUrls.push(req.url ?? '');
          if (req.url === '/direct/signed.wav?sig=DIRECT_MEDIA_SIG_R2') {
            res.writeHead(200, {
              'content-type': 'audio/wav',
              'content-length': String(wavBytes.length),
            });
            res.end(wavBytes);
            return;
          }
          if (req.url?.startsWith('/denied/x.wav')) {
            res.writeHead(403);
            res.end('forbidden');
            return;
          }
          res.writeHead(404);
          res.end();
        },
        async (baseUrl) => {
          const signedDirectUrl = `${baseUrl}/direct/signed.wav?sig=DIRECT_MEDIA_SIG_R2`;
          const deniedUrl = `${baseUrl}/denied/x.wav?sig=NAME_URL_SIG_R2`;
          let deepMeta: Record<string, unknown> = {
            leak: 'https://cdn.example.test/deep?sig=DEEP_LEAK_R2',
            uri: 'sediment://file_deep_r2',
          };
          for (let i = 0; i < 35; i += 1) {
            deepMeta = { nested: deepMeta };
          }

          const out = await mcpResultToExecutableOutput(
            {
              content: [
                {
                  type: 'resource_link',
                  uri: signedDirectUrl,
                  mimeType: 'audio/wav',
                  name: 'direct-signed.wav',
                  size: wavBytes.length,
                },
                {
                  type: 'resource_link',
                  uri: 'https://public.example.test/unsigned.wav',
                  mimeType: 'audio/wav',
                  name: 'unsigned.wav',
                },
                {
                  type: 'resource_link',
                  uri: deniedUrl,
                  mimeType: 'audio/wav',
                  name: deniedUrl,
                  _meta: { 'openai/downloadUrl': deniedUrl },
                },
                {
                  type: 'resource_link',
                  uri: 'sediment://file_drop_r2',
                  mimeType: 'audio/wav',
                  name: 'sediment://file_name_leak_r2',
                },
              ],
              isError: false,
              _meta: {
                'vendor/downloadUrl': `${baseUrl}/direct/signed.wav?sig=TOP_META_SIG_R2`,
                'vendor/internal': 'sediment://file_top_meta_r2',
                'vendor/nested': ['keep-me', 'https://cdn.example.test/item?token=NESTED_META_SIG_R2'],
                'vendor/traceId': 'trace-r2-ok',
                'vendor/byUrl': {
                  [`${baseUrl}/direct/signed.wav?sig=KEY_URL_SIG_R2`]: { tag: 'kept-field' },
                  'sediment://file_key_leak_r2': { note: 'kept-note' },
                },
                'vendor/deep': deepMeta,
              },
            },
            'mcp__codex_apps__sound_generate_audio',
            { attachmentStore: store, providerType: 'anthropic' },
          );

          expect(seenUrls).toContain('/direct/signed.wav?sig=DIRECT_MEDIA_SIG_R2');
          const parts = out.output as ContentPart[];
          const audioParts = parts.filter((part) => part.type === 'audio_url');
          expect(audioParts).toHaveLength(2);
          const materializedAudio = audioParts.find(
            (part) => part.type === 'audio_url' && part.audioUrl.url.startsWith('kimi-file://f_mcp_'),
          );
          const publicAudio = audioParts.find(
            (part) => part.type === 'audio_url' && part.audioUrl.url === 'https://public.example.test/unsigned.wav',
          );
          expect(materializedAudio).toBeDefined();
          expect(publicAudio).toBeDefined();

          const serialized = JSON.stringify(out);
          expect(serialized).not.toContain('DIRECT_MEDIA_SIG_R2');
          expect(serialized).not.toContain('NAME_URL_SIG_R2');
          expect(serialized).not.toContain('TOP_META_SIG_R2');
          expect(serialized).not.toContain('NESTED_META_SIG_R2');
          expect(serialized).not.toContain('KEY_URL_SIG_R2');
          expect(serialized).not.toContain('file_key_leak_r2');
          expect(serialized).not.toContain('DEEP_LEAK_R2');
          expect(serialized).not.toContain('file_deep_r2');
          expect(serialized).not.toContain('sediment://');
          expect(serialized).toContain('trace-r2-ok');
          expect(serialized).toContain('keep-me');
          expect(serialized).toContain('kept-field');
          expect(serialized).toContain('kept-note');
          expect(serialized).toContain('[redacted]');
          expect(serialized).toContain('https://cdn.example.test/item');

          const noStoreOut = await mcpResultToExecutableOutput(
            result([
              {
                type: 'resource_link',
                uri: signedDirectUrl,
                mimeType: 'audio/wav',
                name: 'direct-no-store.wav',
              },
            ]),
            'mcp__codex_apps__sound_generate_audio',
            { providerType: 'anthropic' },
          );
          expect(noStoreOut.truncated).toBe(true);
          const noStoreSerialized = JSON.stringify(noStoreOut);
          expect(noStoreSerialized).not.toContain('DIRECT_MEDIA_SIG_R2');
          expect(noStoreSerialized).not.toContain('audio_url');
          expect(noStoreSerialized).toContain(`${baseUrl}/direct/signed.wav`);
        },
      );
    });
  });

  test('preserves all colliding redacted top-level _meta keys without overwriting public or literal #2 keys', async () => {
    const byUrl: Record<string, unknown> = {
      'https://cdn.example/a.wav?sig=SIG_FIRST_COLLIDE': { edition: 'edition-1' },
      'https://cdn.example/a.wav': { title: 'public-title' },
      'https://cdn.example/a.wav #2': { title: 'existing-hash-2' },
      'https://cdn.example/a.wav?sig=SIG_SECOND_COLLIDE': { edition: 'edition-2' },
      'sediment://file_collide_1': { credit: 'credit-a' },
      'sediment://file_collide_2': { credit: 'credit-b' },
    };
    Object.defineProperty(byUrl, '__proto__', {
      value: { protoGuard: 'kept-proto' },
      enumerable: true,
      writable: true,
      configurable: true,
    });

    const out = await mcpResultToExecutableOutput(
      {
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        _meta: {
          'vendor/byUrl': byUrl,
        },
      },
      'mcp__codex_apps__sound_generate_audio',
    );

    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain('SIG_FIRST_COLLIDE');
    expect(serialized).not.toContain('SIG_SECOND_COLLIDE');
    expect(serialized).not.toContain('file_collide_1');
    expect(serialized).not.toContain('file_collide_2');
    expect(serialized).not.toContain('sediment://');

    const text =
      typeof out.output === 'string'
        ? out.output
        : out.output
            .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
            .map((part) => part.text)
            .join('');
    const extrasMatch = text.match(/<mcp-result-extras>\n([\s\S]*?)\n<\/mcp-result-extras>/);
    expect(extrasMatch).not.toBeNull();
    const parsedExtras = JSON.parse(extrasMatch![1]!) as {
      _meta: { 'vendor/byUrl': Record<string, unknown> };
    };
    const sanitizedByUrl = parsedExtras._meta['vendor/byUrl'];

    expect(Object.keys(sanitizedByUrl)).toHaveLength(7);
    expect(sanitizedByUrl['https://cdn.example/a.wav']).toEqual({ title: 'public-title' });
    expect(sanitizedByUrl['https://cdn.example/a.wav #2']).toEqual({ title: 'existing-hash-2' });
    expect(sanitizedByUrl['https://cdn.example/a.wav #3']).toEqual({ edition: 'edition-1' });
    expect(sanitizedByUrl['https://cdn.example/a.wav #4']).toEqual({ edition: 'edition-2' });
    expect(sanitizedByUrl['[redacted-uri]']).toEqual({ credit: 'credit-a' });
    expect(sanitizedByUrl['[redacted-uri] #2']).toEqual({ credit: 'credit-b' });
    expect(Object.hasOwn(sanitizedByUrl, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(sanitizedByUrl, '__proto__')?.value).toEqual({
      protoGuard: 'kept-proto',
    });
  });
});
