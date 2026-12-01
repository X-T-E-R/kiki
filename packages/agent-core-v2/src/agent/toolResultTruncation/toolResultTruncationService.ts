import { randomUUID } from 'node:crypto';
import { ref, type LiveRef } from '#/_base/di/instantiation';
import { IPluginExtensionPortRegistryReader } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistry';
import { sliceUtf16 } from '#/_base/text/utf16';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';
import { isAbortError } from '#/_base/utils/abort';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import {
  DEFAULT_TOOL_RESULT_MAX_CHARS,
  DEFAULT_TOOL_RESULT_MAX_RETAINED_CHARS,
  type ExecutableToolResult,
} from '#/tool/toolContract';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import type { ContentPart } from '#/kosong/contract/message';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { join } from 'pathe';
import {
  IAgentToolResultTruncationService,
  type ToolResultTruncationInput,
} from './toolResultTruncation';

const TOOL_RESULT_PREVIEW_HEAD_CHARS = 6_000;
const TOOL_RESULT_PREVIEW_TAIL_CHARS = 18_000;
const TOOL_RESULT_MAX_LINE_CHARS = 2_000;
const TRUNCATION_MARKER = '[...truncated]';
const PREVIEW_ABORT_GRACE_MS = 2_000;

const encoder = new TextEncoder();

interface ShapedOutput {
  readonly output: ExecutableToolResult['output'];
  readonly textChars: number;
  readonly hasMedia: boolean;
}

function needsLocalOutputHost(input: ToolResultTruncationInput): boolean {
  return input.runtimeId?.startsWith('ssh:') === true ||
    input.activeRuntimeId?.startsWith('ssh:') === true ||
    (input.host !== undefined && input.host !== 'local') ||
    input.path?.startsWith('ssh://') === true ||
    input.cwd?.startsWith('ssh://') === true;
}

export class ToolResultTruncationService implements IAgentToolResultTruncationService {
  declare readonly _serviceBrand: undefined;

  private readonly storageScope: string;

  constructor(
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IAgentScopeContext agent: IAgentScopeContext,
    @IFileSystemStorageService private readonly storage: IFileSystemStorageService,
    @ILogService private readonly log: ILogService,
    @ref(IPluginExtensionPortRegistryReader) private readonly extensions?: LiveRef<IPluginExtensionPortRegistryReader>,
  ) {
    this.storageScope = agent.scope('tool-results');
  }

  async truncateForModel<T extends ExecutableToolResult>(
    input: ToolResultTruncationInput<T>,
  ): Promise<T> {
    const { result } = input;
    if (result.spillExempt === true) return result;
    const useLocalOutputHost = needsLocalOutputHost(input);

    const rawText = persistableToolResultText(result.output);
    if (rawText.length <= DEFAULT_TOOL_RESULT_MAX_CHARS) return result;

    const { spill, ...rest } = result;
    const retainedText =
      rawText.length <= DEFAULT_TOOL_RESULT_MAX_RETAINED_CHARS
        ? rawText
        : sliceUtf16(rawText, 0, DEFAULT_TOOL_RESULT_MAX_RETAINED_CHARS);
    const totalChars = spill?.totalChars ?? rawText.length;
    const suffix = spill?.suffix ?? '';

    const saved =
      spill?.outputPath !== undefined
        ? { outputPath: spill.outputPath, preservedChars: totalChars }
        : await this.saveToolResult(input.toolName, input.toolCallId, retainedText);
    if (saved === undefined) {
      const fallback = renderUnpersistedToolResult(
        input.toolName,
        input.toolCallId,
        retainedText,
        totalChars,
        DEFAULT_TOOL_RESULT_MAX_CHARS,
        suffix,
      );
      return { ...rest, output: mergeSpillPointer(result.output, fallback), truncated: true } as T;
    }

    const customPreview = await this.formatCustomPreview(
      {
        toolName: input.toolName,
        toolCallId: input.toolCallId,
        rawText: retainedText,
        maxChars: DEFAULT_TOOL_RESULT_MAX_CHARS,
        spillPath: saved.outputPath,
      },
      input.signal,
    );
    if (customPreview !== undefined) {
      const preview = sliceUtf16(customPreview, 0, DEFAULT_TOOL_RESULT_MAX_CHARS);
      const pointer = renderAppendedSpillPointer(saved.outputPath, saved.preservedChars, totalChars, suffix,
        Array.isArray(result.output) && result.output.some(part => part.type !== 'text' && part.type !== 'think'),
        useLocalOutputHost);
      return { ...rest, output: mergeSpillPointer(result.output, `${preview}\n${pointer}`), truncated: true } as T;
    }

    let shaped: ShapedOutput;
    try {
      shaped = shapeOutput(result.output, TOOL_RESULT_MAX_LINE_CHARS);
    } catch (error) {
      if (!(error instanceof Error) || isAbortError(error)) throw error;
      this.log.error('tool result shaping failed', {
        toolName: input.toolName,
        toolCallId: input.toolCallId,
        outputChars: rawText.length,
        error,
      });
      const failure = [
        'Tool output formatting failed after execution. Inspect output_path before rerunning the tool.',
        suffix,
      ].filter((line) => line !== '').join('\n');
      const hasMedia = Array.isArray(result.output) && result.output.some(
        (part) => part.type !== 'text' && part.type !== 'think',
      );
      const pointer = renderPersistedToolResult(
        input.toolName,
        input.toolCallId,
        retainedText,
        saved.outputPath,
        saved.preservedChars,
        totalChars,
        DEFAULT_TOOL_RESULT_MAX_CHARS,
        failure,
        hasMedia,
        useLocalOutputHost,
      );
      return { ...rest, output: mergeSpillPointer(result.output, pointer), isError: true, truncated: true } as T;
    }

    if (shaped.textChars <= DEFAULT_TOOL_RESULT_MAX_CHARS) {
      const inlineSuffix = dropInlineSuffixLines(suffix, persistableToolResultText(shaped.output));
      return {
        ...rest,
        output: appendToToolResultOutput(
          shaped.output,
          renderAppendedSpillPointer(
            saved.outputPath,
            saved.preservedChars,
            totalChars,
            inlineSuffix,
            shaped.hasMedia,
            useLocalOutputHost,
          ),
        ),
        truncated: true,
      } as T;
    }
    const pointer = renderPersistedToolResult(
      input.toolName,
      input.toolCallId,
      retainedText,
      saved.outputPath,
      saved.preservedChars,
      totalChars,
      DEFAULT_TOOL_RESULT_MAX_CHARS,
      suffix,
      shaped.hasMedia,
      useLocalOutputHost,
    );
    return {
      ...rest,
      output: mergeSpillPointer(shaped.output, pointer),
      truncated: true,
    } as T;
  }

  async preserveOriginal(input: ToolResultTruncationInput): Promise<string | undefined> {
    return (await this.saveToolResult(input.toolName, input.toolCallId, persistableToolResultText(input.result.output)))?.outputPath;
  }

  private async formatCustomPreview(
    request: {
      readonly toolName: string;
      readonly toolCallId: string;
      readonly rawText: string;
      readonly maxChars: number;
      readonly spillPath: string;
    },
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const extensions = this.extensions?.current;
    if (extensions === undefined) return undefined;
    if (signal === undefined) return extensions.formatToolResultPreview(request);
    const graceController = new AbortController();
    const previewPromise = extensions.formatToolResultPreview({ ...request, signal: graceController.signal });
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let timedOut = false;
    void previewPromise.catch(() => {});
    const graceSentinel = new Promise<undefined>((resolve) => {
      const armTimer = (): void => {
        graceTimer = setTimeout(() => {
          timedOut = true;
          graceController.abort();
          resolve(undefined);
        }, PREVIEW_ABORT_GRACE_MS);
        graceTimer.unref?.();
      };
      if (signal.aborted) {
        armTimer();
      } else {
        onAbort = armTimer;
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    try {
      const result = await Promise.race([previewPromise, graceSentinel]);
      if (timedOut) {
        this.log.warn('Extension tool result preview timed out after abort', {
          toolName: request.toolName,
          toolCallId: request.toolCallId,
          graceMs: PREVIEW_ABORT_GRACE_MS,
        });
      }
      return result;
    } finally {
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
    }
  }

  private async saveToolResult(
    toolName: string,
    toolCallId: string,
    text: string,
  ): Promise<{ readonly outputPath: string; readonly preservedChars: number } | undefined> {
    try {
      const key = `${safeToolResultFileStem(toolName, toolCallId)}-${randomUUID()}.txt`;
      await this.storage.write(this.storageScope, key, encoder.encode(text), { atomic: true });
      return {
        outputPath: join(this.bootstrap.homeDir, this.storageScope, key),
        preservedChars: text.length,
      };
    } catch {
      return undefined;
    }
  }
}

function shapeOutput(
  output: ExecutableToolResult['output'],
  maxLineChars: number,
): ShapedOutput {
  if (typeof output === 'string') {
    const shaped = shapeStringPerLine(output, maxLineChars);
    return { output: shaped.text, textChars: shaped.text.length, hasMedia: false };
  }
  const out: ContentPart[] = [];
  let textChars = 0;
  let hasMedia = false;
  for (const part of output) {
    if (part.type === 'text') {
      const shaped = shapeStringPerLine(part.text, maxLineChars);
      out.push({ type: 'text', text: shaped.text });
      textChars += shaped.text.length;
      continue;
    }
    if (part.type === 'think') {
      textChars += part.think.length + (part.encrypted?.length ?? 0) + (part.redacted?.length ?? 0);
    } else {
      hasMedia = true;
    }
    out.push(part);
  }
  return { output: out, textChars, hasMedia };
}

function shapeStringPerLine(
  text: string,
  maxLineChars: number,
): { readonly text: string; readonly truncated: boolean } {
  let truncated = false;
  const lines = text.match(/[^\r\n]*(?:\r\n|[\n\r])|[^\r\n]+/g) ?? [];
  const out: string[] = [];
  for (const originalLine of lines) {
    let line = originalLine;
    if (line.length > maxLineChars) {
      const lineBreak = /[\r\n]+$/.exec(line)?.[0] ?? '';
      const suffix = TRUNCATION_MARKER + lineBreak;
      const effectiveMaxLength = Math.max(maxLineChars, suffix.length);
      line = sliceUtf16(line, 0, effectiveMaxLength - suffix.length) + suffix;
      truncated = true;
    }
    out.push(line);
  }
  return { text: out.join(''), truncated };
}

function persistableToolResultText(output: ExecutableToolResult['output']): string {
  if (typeof output === 'string') return output;
  let text = '';
  for (const part of output) {
    if (part.type === 'text') text += part.text;
    else if (part.type === 'think') text += part.think;
  }
  return text;
}

function mergeSpillPointer(
  output: ExecutableToolResult['output'],
  pointer: string,
): ExecutableToolResult['output'] {
  if (typeof output === 'string') return pointer;
  const mediaParts = output.filter((part) => part.type !== 'text' && part.type !== 'think');
  if (mediaParts.length === 0) return pointer;
  return [{ type: 'text', text: pointer }, ...mediaParts];
}

function renderAppendedSpillPointer(
  outputPath: string,
  preservedChars: number,
  totalChars: number,
  suffix: string,
  hasMedia: boolean,
  useLocalOutputHost: boolean,
): string {
  const firstLine =
    totalChars > preservedChars
      ? `[Per-line truncation occurred; only the first ${String(preservedChars)} characters (of ${String(totalChars)}) were saved to a file.`
      : hasMedia
        ? '[Per-line truncation occurred; the complete text output was saved to a file (media parts stay attached to this result).'
        : '[Per-line truncation occurred; the complete output was saved to a file.';
  const lines = [
    firstLine,
    `output_path: ${outputPath}`,
    useLocalOutputHost
      ? 'next_step: Use Read with output_path and host="local" to page through; use Grep with host="local" to search.]'
      : 'next_step: Use Read with output_path to page through; use Grep to search.]',
  ];
  if (suffix.length > 0) lines.push('', suffix);
  return lines.join('\n');
}

function appendToToolResultOutput(
  output: ExecutableToolResult['output'],
  note: string,
): ExecutableToolResult['output'] {
  if (typeof output === 'string') {
    return output.endsWith('\n') || output.length === 0 ? `${output}${note}` : `${output}\n${note}`;
  }
  const parts = [...output];
  const last = parts.at(-1);
  if (last !== undefined && last.type === 'text') {
    parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${note}` };
  } else {
    parts.push({ type: 'text', text: note });
  }
  return parts;
}

function renderPersistedToolResult(
  toolName: string,
  toolCallId: string,
  previewText: string,
  outputPath: string,
  preservedChars: number,
  totalChars: number,
  maxChars: number,
  suffix: string,
  hasMedia: boolean,
  useLocalOutputHost: boolean,
): string {
  const partial = preservedChars < totalChars;
  const lines = [
    partial
      ? `Tool output exceeded ${String(maxChars)} characters; the first ${String(preservedChars)} characters (of ${String(totalChars)}) were saved to a file.`
      : hasMedia
        ? `Tool output exceeded ${String(maxChars)} characters; the full text output was saved to a file (media parts stay attached to this result).`
        : `Tool output exceeded ${String(maxChars)} characters; the full output was saved to a file.`,
    `tool_name: ${toolName}`,
    `tool_call_id: ${toolCallId}`,
    partial
      ? `output_size_chars: ${String(totalChars)} (only the first ${String(preservedChars)} characters were preserved)`
      : `output_size_chars: ${String(totalChars)}`,
  ];
  if (preservedChars === previewText.length) {
    lines.push(`output_size_bytes: ${String(Buffer.byteLength(previewText, 'utf8'))}`);
  }
  lines.push(
    `output_path: ${outputPath}`,
    useLocalOutputHost
      ? 'next_step: Use Read with output_path and host="local" to page through; use Grep with host="local" to search.'
      : 'next_step: Use Read with output_path to page through; use Grep to search.',
  );
  appendPreviewLines(lines, previewText);
  if (suffix.length > 0) lines.push('', suffix);
  return lines.join('\n');
}

function renderUnpersistedToolResult(
  toolName: string,
  toolCallId: string,
  previewText: string,
  totalChars: number,
  maxChars: number,
  suffix: string,
): string {
  const lines = [
    `Tool output exceeded ${String(maxChars)} characters and could not be saved to a file; only this preview is available.`,
    `tool_name: ${toolName}`,
    `tool_call_id: ${toolCallId}`,
    `output_size_chars: ${String(totalChars)}`,
  ];
  appendPreviewLines(lines, previewText);
  if (suffix.length > 0) lines.push('', suffix);
  return lines.join('\n');
}

function appendPreviewLines(lines: string[], previewText: string): void {
  const head = sliceUtf16(previewText, 0, TOOL_RESULT_PREVIEW_HEAD_CHARS);
  const tail = sliceUtf16(previewText, Math.max(head.length, previewText.length - TOOL_RESULT_PREVIEW_TAIL_CHARS));
  const tailStart = previewText.length - tail.length;
  lines.push('', `[preview: chars [0, ${String(head.length)})]`, head);
  if (tail !== '') {
    if (tailStart > head.length) {
      lines.push('', `[elided: chars [${String(head.length)}, ${String(tailStart)})]`);
    }
    lines.push('', `[preview: chars [${String(tailStart)}, ${String(previewText.length)})]`, tail);
  }
}

function dropInlineSuffixLines(suffix: string, shapedText: string): string {
  if (suffix.length === 0) return '';
  const lines = suffix.split('\n');
  if (!lines.some((line) => line.length > 0 && shapedText.includes(line))) return suffix;
  return lines
    .filter((line) => line.length > 0 && !shapedText.includes(line))
    .join('\n');
}

function safeToolResultFileStem(toolName: string, toolCallId: string): string {
  const label = `${toolName}-${toolCallId}`
    .replaceAll(/[^a-zA-Z0-9._-]+/g, '_')
    .replaceAll(/^_+|_+$/g, '')
    .slice(0, 80);
  return label || 'tool-result';
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentToolResultTruncationService,
  ToolResultTruncationService,
  ScopeActivation.OnScopeCreated,
  'toolResultTruncation',
);
