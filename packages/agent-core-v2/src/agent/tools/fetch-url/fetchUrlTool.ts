import { canonicalFetchUrl, type FetchDocument, type FetchInput, type FetchRunSyncEnvelope, type PublicError } from '@nb-corp/nb-search';
import { parseNativeFetchInput, nativeFetchParameters } from '#/app/nbSearch/nativeInput';
import { renderNativeEnvelope } from '#/app/nbSearch/nativeOutput';
import { isAbortError } from '#/_base/utils/abort';
import { sliceUtf16 } from '#/_base/text/utf16';
import { IAgentRuntimeService, inspectAgentRuntime, inspectAgentWorkspaceRoots } from '#/agent/runtimeBinding/agentRuntime';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import { RuntimeWorkspaceView } from '#/runtime/runtimeWorkspaceView';
import { resolvePathAccessPath } from '#/tool/path-access';

import { registerAgentToolService } from '#/agent/toolRegistry/toolContribution';
import { INbSearchService } from '#/app/nbSearch/nbSearch';

import { ToolOutputAccumulator } from '#/tool/output-accumulator';
import { literalRulePattern, matchesStringRuleSubject } from '#/tool/rule-match';
import {
  ToolAccesses,
  type ExecutableToolContext,
  type ExecutableToolResult,
  type ToolExecution,
} from '#/tool/toolContract';

import { IFetchURLTool, type FetchURLInput } from './fetch-url';
import '../web-search/nbSearchCapabilitiesService';
import DESCRIPTION from './fetch-url.md?raw';

const STATIC_FETCH_URL_RULES = [
  'Native nb-search runtime; no Skill or CLI prerequisite.',
  'URL selection: explicit pipeline > first matching user rule > enabled built-in rule > configured fetch chain. Only the selected ordered list is tried; a direct-only rule never adds a paid fallback.',
  'Inline/file inputs do not use URL routing. Local/inline content stays subject to donor egress restrictions; file scopes do not bypass Kiki path admission.',
  'Current fetch chains, inputs, pipelines, limits, and URL routing state are delivered in the latest FetchURL capability snapshot in conversation history; availability reflects the last successful probe, not a live provider health check.',
].join(' ');

export class FetchURLTool implements IFetchURLTool {
  declare readonly _serviceBrand: undefined;
  readonly name = 'FetchURL' as const;
  readonly foregroundPolicy = 'bounded_io' as const;
  readonly description: string = `${DESCRIPTION}\n\n${STATIC_FETCH_URL_RULES}`;
  readonly parameters: Record<string, unknown> = nativeFetchParameters();

  constructor(
    @INbSearchService private readonly nbSearch: INbSearchService,
    @IAgentRuntimeService private readonly runtime: IAgentRuntimeService,
    @ISessionWorkspaceContext private readonly workspace: ISessionWorkspaceContext,
  ) {}

  async resolveExecution(args: FetchURLInput): Promise<ToolExecution> {
    try {
      const parsed = parseNativeFetchInput(args);
      const input = parsed.action === 'run' && parsed.source.kind === 'url'
        ? { ...parsed, source: { ...parsed.source, url: canonicalFetchUrl(parsed.source.url).href } } : parsed;
      const file = input.action === 'run' && input.source.kind === 'file' ? await this.nbSearch.resolveFetchFile(input) : undefined;
      const inspected = file === undefined ? undefined : inspectAgentRuntime(this.runtime);
      const guard = (path: string): string => {
        if (inspected === undefined || inspected.workspace.supportsExternalPaths !== true || inspected.fs === undefined) throw new Error('Scoped donor file inputs require a host-path filesystem runtime.');
        const view = new RuntimeWorkspaceView(inspected, inspectAgentWorkspaceRoots(this.runtime, this.workspace));
        const workspace = { workspaceDir: view.workDir, additionalDirs: view.additionalDirs };
        return view.resolve(resolvePathAccessPath(path, { env: inspected.environment, workspace, operation: 'read' }), view.workDir, true);
      };
      const path = file === undefined ? undefined : guard(file);
      if (path !== undefined && guard(await inspected!.fs!.realpath(path)) !== path) throw new Error('Scoped fetch file changed or is a symbolic link. Use its admitted canonical path.');
      const identity = path === undefined ? undefined : await this.nbSearch.captureFetchFileIdentity(path);
      const subject = input.action !== 'run' ? `${input.action} ${input.job_id}` : input.source.kind === 'url' ? input.source.url : path ?? input.source.kind;
      return {
        accesses: path === undefined ? ToolAccesses.none() : ToolAccesses.readFile(path),
        foregroundTimeoutMs:
          'timeout_ms' in input && input.timeout_ms !== undefined
            ? input.timeout_ms + 5_000
            : undefined,
        description: `Fetch: ${sliceUtf16(subject, 0, 100)}`,
        display: path === undefined ? { kind: 'url_fetch', url: subject } : { kind: 'file_io', operation: 'read', path },
        approvalRule: literalRulePattern(this.name, subject),
        matchesRule: (ruleArgs) => matchesStringRuleSubject(ruleArgs, subject),
        execute: async (ctx) => {
          if (path !== undefined && input.action === 'run') {
            const lease = this.runtime.acquire(['fs']);
            try {
              if (lease.runtime.identity.generation !== inspected!.identity.generation || await this.nbSearch.resolveFetchFile(input) !== path || guard(await lease.runtime.fs!.realpath(path)) !== path) return { isError: true, output: 'Scoped fetch file or runtime changed after admission. Retry the tool call.' };
              return await this.execution(input, ctx, path, identity);
            } finally { lease.dispose(); }
          }
          return this.execution(input, ctx);
        },
      };
    } catch (error) {
      return { isError: true, output: `Fetch input rejected: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  private async execution(
    args: FetchInput,
    { toolCallId, signal, steerSignal, skipUnstartedToolsOnInput }: ExecutableToolContext,
    admittedFile?: string,
    identity?: import('#/app/nbSearch/nbSearch').FetchFileIdentity,
  ): Promise<ExecutableToolResult> {
    const isSyncRun = 'action' in args
      ? args.action === 'run' && args.execution !== 'async'
      : args.execution !== 'async';
    const steer = isSyncRun && skipUnstartedToolsOnInput === true ? steerSignal : undefined;
    if (!signal.aborted && steer?.aborted === true) {
      return {
        isError: false,
        output: 'New input arrived before this fetch started; it was not started. Read the new input before deciding whether to run it.',
      };
    }
    const requestSignal = steer === undefined ? signal : AbortSignal.any([signal, steer]);
    try {
      const result = admittedFile === undefined
        ? await this.nbSearch.fetch(args, { requestId: toolCallId, signal: requestSignal })
        : await this.nbSearch.fetch(args, { requestId: toolCallId, signal: requestSignal }, admittedFile, identity);
      signal.throwIfAborted();
      const compact = 'source' in args && args.source.kind === 'url';
      return compact && result.action === 'run' && result.execution === 'sync' ? renderFetchResult(result) : renderNativeEnvelope(result);
    } catch (error) {
      signal.throwIfAborted();
      if (steer?.aborted === true && (error === steer.reason || isAbortError(error))) {
        return {
          isError: false,
          output: 'New input ended this fetch early. Read the new input before deciding whether to retry it.',
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        output: `Fetch failed: ${message}`,
      };
    }
  }
}

function renderFetchResult(envelope: FetchRunSyncEnvelope): ExecutableToolResult {
  const content = envelope.documents.map(renderDocument).filter((value) => value.length > 0).join('\n\n---\n\n');
  const hints = [...new Set([...envelope.documents.flatMap((document) => document.warnings), ...envelope.hints]
    .map((hint) => `${hint.code}: ${hint.message}${hint.data === undefined ? '' : ` ${JSON.stringify(hint.data)}`}`))];
  const guidance = hints.length === 0 ? '' : `Fetch warnings and hints:\n${hints.join('\n')}`;
  const route = envelope.routing;
  const routing = route === undefined ? '' : `Fetch route: ${route.origin}${route.rule_id === undefined ? '' : ` (${route.rule_id})`}${route.package_id === undefined ? '' : ` [${route.package_id}@${route.package_version}]`}; ${route.pipelines.join(' -> ')}.`;
  const attempts = envelope.lane_outcomes.length === 0 ? '' : `Actual attempts: ${envelope.lane_outcomes.map((outcome) => `${outcome.lane}: ${outcome.state}${outcome.error === undefined ? '' : ` (${outcome.error.code})`}${outcome.attempts === undefined ? '' : `, ${outcome.attempts.length} provider attempt(s)`}`).join('; ')}.`;
  const output = [routing, attempts, content, guidance].filter(Boolean).join('\n\n');
  if (envelope.status === 'succeeded' && content.length > 0) {
    return { isError: false, output };
  }
  const detail = classifyFetchFailure(envelope.error ?? envelope.lane_outcomes.findLast((outcome) => outcome.error !== undefined)?.error, envelope.status);
  if (output.length === 0) {
    return { isError: true, output: detail };
  }
  const builder = new ToolOutputAccumulator();
  builder.write(output);
  return builder.error(detail);
}

function renderDocument(document: FetchDocument): string {
  if (document.content.length === 0) return '';
  const note = document.truncated
    ? 'The returned content is truncated and incomplete.'
    : document.warnings.length > 0
      ? 'The returned content has fetch warnings; completeness is not guaranteed.'
      : document.content_type === 'application/json' || document.content_type.endsWith('+json')
        ? 'The returned content is a readable projection of the JSON response.'
        : isExtracted(document)
          ? 'The returned content is the main text extracted from the page.'
          : 'The returned content is the full response body, returned verbatim.';
  const citeReminder =
    'If you use it in your answer, cite this page as a markdown link, e.g. [title](url).';
  return `${note} ${citeReminder}\n\n${document.content}`;
}

function isExtracted(document: FetchDocument): boolean {
  return (
    document.source_lane === 'jina.reader' ||
    document.content_type === 'text/html' ||
    document.content_type === 'application/xhtml+xml'
  );
}

function classifyFetchFailure(error: PublicError | undefined, status: string): string {
  if (error?.code === 'CANCELLED' || status === 'cancelled') {
    return `Fetch cancelled: ${error?.message ?? 'The fetch was cancelled.'}`;
  }
  if (error?.code === 'DEADLINE_EXCEEDED' || status === 'timed_out') {
    return `Fetch timed out: ${error?.message ?? 'The fetch deadline was exceeded.'}`;
  }
  if (error?.code === 'FETCH_DEFAULT_NOT_CONFIGURED') {
    return `Fetch unavailable: ${error.message}`;
  }
  if (status === 'empty') {
    return 'The response body is empty. Status: empty.';
  }
  if (status === 'partial') {
    return 'The URL was fetched partially; the returned content is incomplete.';
  }
  return `Failed to fetch URL${error === undefined ? '' : ` (${error.code})`}: ${error?.message ?? `status ${status}`}`;
}

registerAgentToolService(IFetchURLTool, FetchURLTool, { name: 'FetchURL', domain: 'nbSearch' });
