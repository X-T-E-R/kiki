import { sliceUtf16 } from '#/_base/text/utf16';
import type { HostDirEntry, IHostFileSystem } from '#/os/interface/hostFileSystem';
import { basename, dirname, join } from 'pathe';
import { instructionVersion } from '#/agent/agentsMdReminder/instructionCoverage';
import { IAgentRuntimeService, inspectAgentWorkspaceRoots } from '#/agent/runtimeBinding/agentRuntime';
import { RuntimeWorkspaceView, runtimeShellPathBridge } from '#/runtime/runtimeWorkspaceView';
import { acquireToolRuntime, prepareToolRuntime, resolveSshToolTarget, tagSshResult, toolApprovalRule, hostToolParameters } from '#/agent/tools/os/sshToolTarget';
import { isError2, unwrapErrorCause } from '#/_base/errors/errors';
import { OsFsErrors } from '#/os/interface/hostFsErrors';
import { ISessionSkillCatalog } from '#/session/sessionSkillCatalog/skillCatalog';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { kikiDefinitionReadRoots } from '#/app/bootstrap/definitionReadRoots';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import {
  ToolAccesses,
  type ExecutableToolResult,
  type ToolExecution,
} from '#/tool/toolContract';
import { registerAgentToolService } from '#/agent/toolRegistry/toolContribution';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import {
  isSensitiveFile,
  resolveRealPathAccess,
  resolveRealPathAccessPath,
  withDefinitionReadRoots,
  type WorkspaceConfig,
} from '#/tool/path-access';
import { MEDIA_SNIFF_BYTES, detectFileType } from '#/agent/media/file-type';
import { matchesPathRuleSubject } from '#/tool/rule-match';
import { makeCarriageReturnsVisible, splitLinesKeepingTerminator, type LineEndingStyle } from '#/_base/text/line-endings';
import { decodeUtfText, detectTextEncoding, type UtfTextEncoding } from '#/_base/text/encoding';
import { renderPrompt } from '@kiki/agent-profiles/renderPrompt';
import {
  IReadTool,
  MAX_BYTES,
  MAX_LINE_LENGTH,
  MAX_LINES,
  ReadInputSchema,
  TRANSCODE_MAX_BYTES,
  type ReadInput,
} from './read';
import readDescriptionTemplate from './read.md?raw';

const MEDIA_TOOL_NAME = 'ReadMediaFile';
const MAX_SIMILAR_NAMES = 5;

interface LineEndingFlags {
  hasCrLf: boolean;
  hasLf: boolean;
  hasLoneCr: boolean;
}

interface ReadLineEntry {
  readonly lineNo: number;
  readonly rawContent: string;
}

interface RenderedLine {
  readonly line: string;
  readonly wasTruncated: boolean;
}

interface PageFacts {
  readonly fileBytes: number;
  readonly clampedLineOffset?: number;
}

interface FinishReadResultInput extends PageFacts {
  readonly renderedLines: readonly string[];
  readonly truncatedLineNumbers: readonly number[];
  readonly maxLinesReached: boolean;
  readonly maxBytesReached: boolean;
  readonly hasMore: boolean;
  readonly lineEndingStyle: LineEndingStyle;
  readonly startLine: number;
  readonly totalLines?: number;
  readonly minimumTotalLines?: number;
  readonly nextLine?: number;
  readonly requestedLines: number;
  readonly detectedEncoding?: UtfTextEncoding;
}

function directoryEntryLabel(entry: HostDirEntry): string {
  return entry.isDirectory ? `${entry.name}/` : entry.name;
}

function truncateLine(line: string, maxLength: number): string {
  if (line.length <= maxLength) return line;
  const marker = '...';
  const target = Math.max(maxLength, marker.length);
  return sliceUtf16(line, 0, target - marker.length) + marker;
}

function stripTrailingLf(line: string): string {
  return line.endsWith('\n') ? line.slice(0, -1) : line;
}

function updateLineEndingFlags(flags: LineEndingFlags, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.codePointAt(i);
    if (code === 13) {
      if (text.codePointAt(i + 1) === 10) {
        flags.hasCrLf = true;
        i += 1;
      } else {
        flags.hasLoneCr = true;
      }
    } else if (code === 10) {
      flags.hasLf = true;
    }
  }
}

function lineEndingStyleFromFlags(flags: LineEndingFlags): LineEndingStyle {
  if (flags.hasLoneCr || (flags.hasCrLf && flags.hasLf)) return 'mixed';
  if (flags.hasCrLf) return 'crlf';
  return 'lf';
}

function renderLine(entry: ReadLineEntry, lineEndingStyle: LineEndingStyle): RenderedLine {
  const modelContent =
    lineEndingStyle === 'crlf' && entry.rawContent.endsWith('\r')
      ? entry.rawContent.slice(0, -1)
      : entry.rawContent;
  const truncated = truncateLine(modelContent, MAX_LINE_LENGTH);
  const renderedContent =
    lineEndingStyle === 'mixed' ? makeCarriageReturnsVisible(truncated) : truncated;
  return {
    line: `${String(entry.lineNo)}\t${renderedContent}`,
    wasTruncated: truncated !== modelContent,
  };
}

function renderedLineBytes(renderedLine: string, isFirst: boolean): number {
  return (isFirst ? 0 : 1) + Buffer.byteLength(renderedLine, 'utf8');
}

function renderEntries(
  entries: readonly ReadLineEntry[],
  lineEndingStyle: LineEndingStyle,
): {
  renderedLines: string[];
  truncatedLineNumbers: number[];
  maxBytesReached: boolean;
} {
  const renderedLines: string[] = [];
  const truncatedLineNumbers: number[] = [];
  let bytes = 0;
  let maxBytesReached = false;

  for (const entry of entries) {
    const rendered = renderLine(entry, lineEndingStyle);
    const lineBytes = renderedLineBytes(rendered.line, renderedLines.length === 0);
    if (renderedLines.length > 0 && bytes + lineBytes > MAX_BYTES) {
      maxBytesReached = true;
      break;
    }

    if (rendered.wasTruncated) {
      truncatedLineNumbers.push(entry.lineNo);
    }
    renderedLines.push(rendered.line);
    bytes += lineBytes;
    if (bytes >= MAX_BYTES) {
      maxBytesReached = true;
      break;
    }
  }

  return { renderedLines, truncatedLineNumbers, maxBytesReached };
}

function isFileNotFoundError(error: unknown): boolean {
  const unwrapped = unwrapErrorCause(error);
  if (typeof unwrapped !== 'object' || unwrapped === null) return false;
  const code = (unwrapped as { code?: unknown })['code'];
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isTextDecodeError(error: unknown): boolean {
  const unwrapped = unwrapErrorCause(error);
  if (typeof unwrapped !== 'object' || unwrapped === null) return false;
  const code = (unwrapped as { code?: unknown })['code'];
  if (code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return true;
  if (!(unwrapped instanceof Error)) return false;
  return /encoded data was not valid|invalid.*encoding|invalid.*utf-?8/i.test(unwrapped.message);
}

function containsNulByte(text: string): boolean {
  return text.includes('\u0000');
}

function encodingDisplayName(encoding: UtfTextEncoding): string {
  switch (encoding) {
    case 'utf-16le':
      return 'UTF-16 LE';
    case 'utf-16be':
      return 'UTF-16 BE';
    default:
      return 'UTF-8';
  }
}

async function* decodedLines(lines: readonly string[]): AsyncGenerator<string> {
  yield* lines;
}

function notReadableFileOutput(path: string): string {
  return `"${path}" is not readable as UTF-8 text. Only text files can be read.`;
}

function notUtf8DecodableFileOutput(path: string): string {
  return (
    `"${path}" is not valid UTF-8 or UTF-16 text. ` +
    'Only UTF-8 and UTF-16 text files can be read; ' +
    'for other encodings (e.g. GBK), convert the file to UTF-8 first (e.g. with `iconv`).'
  );
}

function stemOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

function editDistanceWithin(a: string, b: string, limit: number): boolean {
  if (Math.abs(a.length - b.length) > limit) return false;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const value = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > limit) return false;
    previous = current;
  }
  return previous[b.length]! <= limit;
}

function similarityRank(candidate: string, target: string): number | undefined {
  const name = candidate.toLowerCase();
  const wanted = target.toLowerCase();
  if (name === wanted) return 0;
  const stem = stemOf(name);
  const wantedStem = stemOf(wanted);
  if (stem === wantedStem) return 1;
  if (editDistanceWithin(name, wanted, Math.max(1, Math.floor(wanted.length / 4)))) return 2;
  if (wantedStem.length >= 3 && stem.length >= 3 && (stem.includes(wantedStem) || wantedStem.includes(stem))) return 3;
  return undefined;
}

function similarNames(entries: readonly HostDirEntry[], target: string, directory: string): string[] {
  return entries
    .filter((entry) => !isSensitiveFile(join(directory, entry.name)))
    .map((entry) => ({ entry, rank: similarityRank(entry.name, target) }))
    .filter((item): item is { entry: HostDirEntry; rank: number } => item.rank !== undefined)
    .toSorted((a, b) => a.rank - b.rank || (a.entry.name < b.entry.name ? -1 : a.entry.name > b.entry.name ? 1 : 0))
    .slice(0, MAX_SIMILAR_NAMES)
    .map(({ entry }) => directoryEntryLabel(entry));
}

const READ_DESCRIPTION = renderPrompt(readDescriptionTemplate, {
  MAX_LINES,
  MAX_BYTES_KB: MAX_BYTES / 1024,
  MAX_LINE_LENGTH,
});

export class ReadTool implements IReadTool {
  declare readonly _serviceBrand: undefined;
  readonly name = 'Read' as const;
  readonly foregroundPolicy = 'bounded_io' as const;
  readonly description = READ_DESCRIPTION;
  get parameters(): Record<string, unknown> {
    return hostToolParameters(ReadInputSchema, this.runtime.nativeSshEnabled?.() === true);
  }
  constructor(
    @IAgentRuntimeService private readonly runtime: IAgentRuntimeService,
    @ISessionWorkspaceContext private readonly workspaceCtx: ISessionWorkspaceContext,
    @ISessionSkillCatalog private readonly skillCatalog: ISessionSkillCatalog,
    @IAgentToolPolicyService private readonly toolPolicy: IAgentToolPolicyService,
    @IAgentToolRegistryService private readonly toolRegistry: IAgentToolRegistryService,
    @IBootstrapService private readonly bootstrap?: IBootstrapService,
    @ISessionContext private readonly session?: ISessionContext,
  ) {}

  private workspaceConfig(view: RuntimeWorkspaceView): WorkspaceConfig {
    return { workspaceDir: view.workDir, additionalDirs: view.additionalDirs };
  }

  async resolveExecution(args: ReadInput): Promise<ToolExecution> {
    const target = resolveSshToolTarget(args.host, args.path);
    args = { ...args, path: target.path ?? args.path };
    const inspected = await prepareToolRuntime(this.runtime, target.host);
    const generation = inspected.identity.generation;
    const view = new RuntimeWorkspaceView(inspected, inspectAgentWorkspaceRoots(this.runtime, this.workspaceCtx));
    const env = { _serviceBrand: undefined, ...inspected.environment, ready: Promise.resolve() };
    const roots = inspected.identity.runtimeId.startsWith('ssh:') ? [] : this.skillCatalog.catalog.getSkillRoots();
    const workspace = withDefinitionReadRoots({
      ...this.workspaceConfig(view),
      sessionAttachmentsReadRoot: inspected.identity.runtimeId === 'local' && this.session !== undefined
        ? join(this.session.sessionDir, 'attachments')
        : undefined,
    }, roots, env.homeDir,
    inspected.identity.runtimeId === 'local' ? kikiDefinitionReadRoots(this.bootstrap) : []);
    const pathOptions = { env, workspace, operation: 'read' as const, shellPathBridge: runtimeShellPathBridge(inspected) };
    const preparation = acquireToolRuntime(this.runtime, target.host, ['fs']);
    let path: string;
    let implicitExternal: boolean;
    let insideWorkspace: boolean;
    try {
      if (preparation.runtime.identity.generation !== generation) {
        return { isError: true, output: 'Runtime changed before execution. Retry the tool call.' };
      }
      const admitted = await resolveRealPathAccess(args.path, pathOptions, preparation.runtime.fs!);
      path = admitted.path;
      insideWorkspace = !admitted.outsideWorkspace;
      implicitExternal = admitted.implicitExternal === true ||
        (inspected.identity.runtimeId.startsWith('ssh:') && admitted.outsideWorkspace);
    } finally {
      preparation.dispose();
    }
    return {
      accesses: ToolAccesses.readFile(path, implicitExternal),
      description: `Reading ${args.path}`,
      display: { kind: 'file_io', operation: 'read', path },
      approvalRule: toolApprovalRule(this.name, path, inspected, target.host),
      matchesRule: (ruleArgs) =>
        matchesPathRuleSubject(ruleArgs, path, {
          cwd: workspace.workspaceDir,
          pathClass: env.pathClass,
          homeDir: env.homeDir,
        }),
      execute: async ({ signal }) => {
        const lease = target.host === undefined
          ? this.runtime.acquire(['fs']) : acquireToolRuntime(this.runtime, target.host, ['fs']);
        try {
          if (lease.runtime.identity.generation !== generation) {
            return { isError: true, output: 'Runtime changed before execution. Retry the tool call.' };
          }
          try {
            const currentPath = await resolveRealPathAccessPath(args.path, pathOptions, lease.runtime.fs!);
            if ((env.pathClass === 'win32' ? currentPath.toLowerCase() : currentPath) !==
              (env.pathClass === 'win32' ? path.toLowerCase() : path)) {
              return { isError: true, output: `File target changed after path admission: admitted "${path}", actual "${currentPath}". Use the actual absolute path or resolve a changed link first.` };
            }
          } catch (error) {
            return { isError: true, output: error instanceof Error ? error.message : String(error) };
          }
          const result = tagSshResult(await this.execution(lease.runtime.fs!, args, path, inspected.identity.runtimeId, insideWorkspace, signal), inspected);
          return result.isError === true ? result : { ...result, spillExempt: true as const };
        } finally {
          lease.dispose();
        }
      },
    };
  }

  private async execution(
    fs: IHostFileSystem,
    args: ReadInput,
    safePath: string,
    runtimeId: string,
    insideWorkspace: boolean,
    signal: AbortSignal,
  ): Promise<ExecutableToolResult> {
    try {
      signal.throwIfAborted();
      let stat: Awaited<ReturnType<IHostFileSystem['stat']>>;
      try {
        stat = await fs.stat(safePath);
      } catch (error) {
        if (isFileNotFoundError(error)) {
          return { isError: true, output: await this.missingFileOutput(fs, args.path, safePath, insideWorkspace) };
        }
        throw error;
      }
      if (stat.isDirectory) {
        return await this.listDirectory(fs, args.path, safePath);
      }
      if (!stat.isFile) {
        return { isError: true, output: `"${args.path}" is neither a regular file nor a directory, so Read cannot open it.` };
      }

      const small = stat.size <= (64 << 10) ? await fs.readBytes(safePath, (64 << 10) + 1) : undefined;
      const header = small?.subarray(0, MEDIA_SNIFF_BYTES) ?? await fs.readBytes(safePath, MEDIA_SNIFF_BYTES);
      const fileType = detectFileType(safePath, header);
      if (fileType.kind === 'image' || fileType.kind === 'video' || fileType.kind === 'audio') {
        const verb = fileType.kind === 'audio' ? 'listen to' : 'view';
        const article = fileType.kind === 'video' ? 'a' : 'an';
        const next = this.mediaToolAvailable() ? ` Use ${MEDIA_TOOL_NAME} to ${verb} it.` : '';
        return {
          isError: true,
          output: `"${args.path}" is ${article} ${fileType.kind} file, and Read only returns text.${next}`,
        };
      }

      const detection = detectTextEncoding(header);
      const requestedOffset = args.line_offset ?? 1;
      const clampedLineOffset = requestedOffset < -MAX_LINES ? requestedOffset : undefined;
      const lineOffset = requestedOffset === 0 ? 1 : Math.max(requestedOffset, -MAX_LINES);
      const requestedLines = args.n_lines ?? MAX_LINES;
      const effectiveLimit = Math.min(requestedLines, MAX_LINES);
      let lines: AsyncIterable<string>;
      let sourceStartLine = 1;
      let detectedEncoding: UtfTextEncoding | undefined;
      let instructionContent: string | undefined;
      if (basename(safePath).toLowerCase() === 'agents.md' && !detection.seemsBinary) {
        instructionContent = small !== undefined && small.length <= (64 << 10) ? decodeUtfText(small, detection.encoding)
          : detection.encoding === 'utf-8' ? await fs.readText(safePath, { errors: 'strict' })
            : decodeUtfText(await fs.readBytes(safePath), detection.encoding);
        lines = decodedLines(splitLinesKeepingTerminator(instructionContent));
        detectedEncoding = detection.encoding === 'utf-8' ? undefined : detection.encoding;
      } else if (!detection.seemsBinary && detection.encoding !== 'utf-8') {
        if (stat.size > TRANSCODE_MAX_BYTES) {
          return {
            isError: true,
            output:
              `"${args.path}" is ${encodingDisplayName(detection.encoding)} text but too large to transcode ` +
              `(${String(stat.size)} bytes > ${String(TRANSCODE_MAX_BYTES)}). ` +
              'Convert it to UTF-8 first (e.g. with `iconv`).',
          };
        }
        const decoded = decodeUtfText(small !== undefined && small.length <= (64 << 10) ? small : await fs.readBytes(safePath), detection.encoding);
        detectedEncoding = detection.encoding;
        lines = decodedLines(splitLinesKeepingTerminator(decoded));
      } else if (fileType.kind === 'unknown') {
        return {
          isError: true,
          output: notReadableFileOutput(args.path),
        };
      } else {
        if (small !== undefined && small.length <= (64 << 10)) {
          lines = decodedLines(splitLinesKeepingTerminator(decodeUtfText(small, 'utf-8')));
        } else if (lineOffset > 0 && fs.readLineRange !== undefined) {
          lines = fs.readLineRange(safePath, {
            startLine: lineOffset,
            maxLines: effectiveLimit + 1,
            fileSize: stat.size,
            errors: 'strict',
            signal,
          });
          sourceStartLine = lineOffset;
        } else if (lineOffset < 0 && fs.readTailRange !== undefined) {
          const range = await fs.readTailRange(safePath, { tailLines: Math.abs(lineOffset), fileSize: stat.size, errors: 'strict', signal });
          lines = range.lines;
          sourceStartLine = range.startLine;
        } else {
          lines = fs.readLines(safePath, { errors: 'strict', signal });
        }
      }

      const page: PageFacts = { fileBytes: stat.size, clampedLineOffset };
      const result = lineOffset < 0
        ? await this.readTail(args.path, lines, lineOffset, effectiveLimit, requestedLines, page, detectedEncoding, sourceStartLine)
        : await this.readForward(args.path, lines, lineOffset, effectiveLimit, requestedLines, sourceStartLine, page, detectedEncoding);
      if (instructionContent === undefined || result.readRange === undefined) return result;
      return { ...result, fileRead: { ...result.readRange, file: { path: safePath, runtimeId,
        version: instructionVersion(instructionContent), scope: basename(dirname(safePath)).toLowerCase() === '.kiki' ? dirname(dirname(safePath)) : dirname(safePath) } } };
    } catch (error) {
      if (isError2(error) && error.code === OsFsErrors.codes.OS_FS_BINARY_FILE) {
        return { isError: true, output: notReadableFileOutput(args.path) };
      }
      if (isTextDecodeError(error)) {
        return { isError: true, output: notUtf8DecodableFileOutput(args.path) };
      }
      return {
        isError: true,
        output: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private mediaToolAvailable(): boolean {
    return this.toolRegistry.resolve(MEDIA_TOOL_NAME) !== undefined &&
      this.toolPolicy.isToolActive(MEDIA_TOOL_NAME, 'builtin');
  }

  private async listDirectory(fs: IHostFileSystem, displayPath: string, safePath: string): Promise<ExecutableToolResult> {
    const entries = await fs.readdir(safePath);
    const labels = entries
      .filter((entry) => !isSensitiveFile(join(safePath, entry.name)))
      .map(directoryEntryLabel)
      .toSorted();
    const filtered = entries.length - labels.length;
    if (labels.length === 0) {
      return {
        output: filtered === 0
          ? `"${displayPath}" is an empty directory.`
          : `"${displayPath}" is a directory that contains only ${String(filtered)} sensitive file(s), which are not listed.`,
      };
    }
    const shown: string[] = [];
    let bytes = 0;
    for (const label of labels) {
      const lineBytes = Buffer.byteLength(label, 'utf8') + (shown.length === 0 ? 0 : 1);
      if (shown.length >= MAX_LINES || bytes + lineBytes > MAX_BYTES) break;
      shown.push(label);
      bytes += lineBytes;
    }
    const parts = [
      `"${displayPath}" is a directory; its ${String(labels.length)} entries are listed instead of file content, and names ending in / are subdirectories.`,
    ];
    if (shown.length < labels.length) {
      parts.push(`Only the first ${String(shown.length)} are shown; use Glob with a pattern to find the others.`);
    }
    if (filtered > 0) parts.push(`${String(filtered)} sensitive file(s) are not listed.`);
    parts.push('Read a file by its path, or use Glob to search below this level.');
    return { output: shown.join('\n'), note: `<system>${parts.join(' ')}</system>` };
  }

  private async missingFileOutput(
    fs: IHostFileSystem,
    displayPath: string,
    safePath: string,
    insideWorkspace: boolean,
  ): Promise<string> {
    const missing = `"${displayPath}" does not exist.`;
    if (!insideWorkspace) return missing;
    const directory = dirname(safePath);
    const shownDirectory = dirname(displayPath);
    let entries: readonly HostDirEntry[];
    try {
      entries = await fs.readdir(directory);
    } catch (error) {
      return isFileNotFoundError(error)
        ? `${missing} Its directory "${shownDirectory}" does not exist either.`
        : missing;
    }
    const names = similarNames(entries, basename(safePath), directory);
    if (names.length === 0) {
      return `${missing} No entry in "${shownDirectory}" has a similar name; use Glob with a name pattern to search for it.`;
    }
    const suggestions = names.map((name) => shownDirectory === '.' ? name : join(shownDirectory, name));
    return `${missing} Similar names in the same directory: ${suggestions.join(', ')}.`;
  }

  private async readForward(
    displayPath: string,
    lines: AsyncIterable<string>,
    lineOffset: number,
    effectiveLimit: number,
    requestedLines: number,
    sourceStartLine: number,
    page: PageFacts,
    detectedEncoding?: UtfTextEncoding,
  ): Promise<ExecutableToolResult> {
    const selectedEntries: ReadLineEntry[] = [];
    const flags: LineEndingFlags = { hasCrLf: false, hasLf: false, hasLoneCr: false };
    let currentLineNo = sourceStartLine - 1;
    let hasMoreSource = false;

    for await (const rawLine of lines) {
      if (containsNulByte(rawLine)) {
        return { isError: true, output: notReadableFileOutput(displayPath) };
      }
      currentLineNo += 1;
      updateLineEndingFlags(flags, rawLine);
      if (currentLineNo < lineOffset) continue;
      if (selectedEntries.length >= effectiveLimit) {
        hasMoreSource = true;
        break;
      }
      selectedEntries.push({
        lineNo: currentLineNo,
        rawContent: stripTrailingLf(rawLine),
      });
    }

    const lineEndingStyle = lineEndingStyleFromFlags(flags);
    const rendered = renderEntries(selectedEntries, lineEndingStyle);
    const hasMoreRendered = rendered.renderedLines.length < selectedEntries.length;
    const hasMore = hasMoreSource || hasMoreRendered;
    const lastRendered = selectedEntries[rendered.renderedLines.length - 1];
    const sourceReachedEof = !hasMoreSource;
    const totalLines =
      sourceReachedEof && (sourceStartLine === 1 || selectedEntries.length > 0)
        ? currentLineNo
        : undefined;
    const minimumTotalLines = hasMoreSource ? currentLineNo : undefined;

    return this.finishReadResult({
      renderedLines: rendered.renderedLines,
      truncatedLineNumbers: rendered.truncatedLineNumbers,
      maxLinesReached: hasMoreSource && effectiveLimit >= MAX_LINES,
      maxBytesReached: rendered.maxBytesReached,
      hasMore,
      lineEndingStyle,
      startLine: selectedEntries.length > 0 ? lineOffset : 0,
      totalLines,
      minimumTotalLines,
      nextLine: hasMore && lastRendered !== undefined ? lastRendered.lineNo + 1 : undefined,
      requestedLines,
      detectedEncoding,
      ...page,
    });
  }

  private async readTail(
    displayPath: string,
    lines: AsyncIterable<string>,
    lineOffset: number,
    effectiveLimit: number,
    requestedLines: number,
    page: PageFacts,
    detectedEncoding?: UtfTextEncoding,
    sourceStartLine = 1,
  ): Promise<ExecutableToolResult> {
    const tailCount = Math.abs(lineOffset);
    const entries: ReadLineEntry[] = [];
    let head = 0;
    const flags: LineEndingFlags = { hasCrLf: false, hasLf: false, hasLoneCr: false };
    let currentLineNo = sourceStartLine - 1;

    for await (const rawLine of lines) {
      if (containsNulByte(rawLine)) {
        return { isError: true, output: notReadableFileOutput(displayPath) };
      }
      currentLineNo += 1;
      updateLineEndingFlags(flags, rawLine);
      const entry = { lineNo: currentLineNo, rawContent: stripTrailingLf(rawLine) };
      if (entries.length < tailCount) entries.push(entry);
      else { entries[head] = entry; head = (head + 1) % tailCount; }
    }

    return this.finishTailEntries({
      entries: head === 0 ? entries : [...entries.slice(head), ...entries.slice(0, head)],
      lineEndingFlags: flags,
      effectiveLimit,
      totalLines: currentLineNo,
      requestedLines,
      detectedEncoding,
      page,
    });
  }

  private finishTailEntries(input: {
    entries: readonly ReadLineEntry[];
    lineEndingFlags: LineEndingFlags;
    effectiveLimit: number;
    totalLines: number;
    requestedLines: number;
    detectedEncoding?: UtfTextEncoding;
    page: PageFacts;
  }): ExecutableToolResult {
    const lineEndingStyle = lineEndingStyleFromFlags(input.lineEndingFlags);
    let renderedCandidates = input.entries.slice(0, input.effectiveLimit).map((entry) => {
      return { entry, rendered: renderLine(entry, lineEndingStyle) };
    });

    let totalBytes = 0;
    for (const [index, candidate] of renderedCandidates.entries()) {
      totalBytes += renderedLineBytes(candidate.rendered.line, index === 0);
    }

    let maxBytesReached = false;
    if (totalBytes > MAX_BYTES) {
      maxBytesReached = true;
      const kept: typeof renderedCandidates = [];
      let bytes = 0;
      for (let i = renderedCandidates.length - 1; i >= 0; i -= 1) {
        const candidate = renderedCandidates[i];
        if (candidate === undefined) continue;
        const lineBytes = renderedLineBytes(candidate.rendered.line, kept.length === 0);
        if (bytes + lineBytes > MAX_BYTES) break;
        kept.unshift(candidate);
        bytes += lineBytes;
      }
      renderedCandidates = kept;
    }

    const renderedLines: string[] = [];
    const truncatedLineNumbers: number[] = [];
    for (const candidate of renderedCandidates) {
      renderedLines.push(candidate.rendered.line);
      if (candidate.rendered.wasTruncated) {
        truncatedLineNumbers.push(candidate.entry.lineNo);
      }
    }

    return this.finishReadResult({
      renderedLines,
      truncatedLineNumbers,
      maxLinesReached: false,
      maxBytesReached,
      hasMore: false,
      lineEndingStyle,
      startLine: renderedCandidates[0]?.entry.lineNo ?? 0,
      totalLines: input.totalLines,
      requestedLines: input.requestedLines,
      detectedEncoding: input.detectedEncoding,
      ...input.page,
    });
  }

  private finishReadResult(input: FinishReadResultInput): ExecutableToolResult {
    return {
      output: input.renderedLines.join('\n'),
      note: `<system>${this.finishMessage(input)}</system>`,
      readRange: { startLine: input.startLine, endLine: input.startLine + input.renderedLines.length - 1,
        totalLines: input.totalLines, truncated: input.truncatedLineNumbers.length > 0 || input.maxBytesReached },
    };
  }

  private finishMessage(input: FinishReadResultInput): string {
    const lineCount = input.renderedLines.length;
    const lineWord = lineCount === 1 ? 'line' : 'lines';
    const parts =
      lineCount > 0
        ? [`${String(lineCount)} ${lineWord} read starting at line ${String(input.startLine)}.`]
        : ['No lines read.'];

    if (input.totalLines !== undefined) {
      parts.push(`Total lines in file: ${String(input.totalLines)}.`);
    } else if (input.minimumTotalLines !== undefined) {
      parts.push(`Total lines in file: at least ${String(input.minimumTotalLines)}.`);
    }
    parts.push(`File size: ${String(input.fileBytes)} bytes.`);
    if (input.clampedLineOffset !== undefined) {
      parts.push(
        `line_offset ${String(input.clampedLineOffset)} is below -${String(MAX_LINES)} and was read as -${String(MAX_LINES)}; use a positive line_offset to read earlier lines.`,
      );
    }
    if (input.maxLinesReached) {
      parts.push(`Max ${String(MAX_LINES)} lines reached.`);
    } else if (input.maxBytesReached) {
      parts.push(`Max ${String(MAX_BYTES)} bytes reached.`);
    }
    if (input.hasMore && input.nextLine !== undefined) {
      parts.push(`More lines are available. Continue with line_offset=${String(input.nextLine)}.`);
    } else if (!input.maxBytesReached && lineCount < input.requestedLines) {
      parts.push('End of file.');
    }
    if (input.truncatedLineNumbers.length > 0) {
      parts.push(
        `Lines [${input.truncatedLineNumbers.join(', ')}] were truncated to ${String(MAX_LINE_LENGTH)} characters; use Bash (e.g. cut or sed) to read the elided content of those lines.`,
      );
    }
    if (input.lineEndingStyle === 'mixed') {
      parts.push(
        'Mixed or lone carriage-return line endings are shown as \\r. Use exact \\r\\n or \\r escapes in Edit.old_string for those lines.',
      );
    }
    if (input.detectedEncoding !== undefined) {
      parts.push(
        `Detected file encoding: ${encodingDisplayName(input.detectedEncoding)}; content transcoded to UTF-8 for display. Edit and Write expect UTF-8 — convert the file's encoding first (e.g. \`iconv\` via Bash).`,
      );
    }
    return parts.join(' ');
  }
}

registerAgentToolService(IReadTool, ReadTool, {
  name: 'Read',
  domain: 'os/backends',
  requiredRuntimeCapabilities: ['fs'],
});
