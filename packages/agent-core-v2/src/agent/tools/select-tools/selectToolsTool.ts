import { toInputJsonSchema } from '#/tool/input-schema';
import type { ToolExecution } from '#/tool/toolContract';
import { registerAgentToolService } from '#/agent/toolRegistry/toolContribution';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { CALL_TOOL_NAME, IAgentToolSelectService, SELECT_TOOLS_TOOL_NAME } from '#/agent/toolSelect/toolSelect';
import { firstDescriptionSentence, toolCountLabel } from '#/agent/toolSelect/dynamicTools';

import {
  ISelectToolsTool,
  SelectToolsInputSchema,
  type SelectToolsInput,
} from './select-tools';

const DESCRIPTION =
  'Load MCP, plugin, or deferred builtin tools before using them: pass exact names from the announcements, ' +
  'a free-text query to search and load the top matches in one step, or a namespace id to browse a collapsed group. ' +
  'Call with no arguments to page the namespace directory. Fold the <tools_added>, <tools_removed>, ' +
  '<tool_namespaces_added>, and <tool_namespaces_removed> announcements in order to find the current names. ' +
  'A loaded tool\'s schema arrives with the next model step. If CallTool is in your tool list, run loaded tools through it ' +
  'with their name and arguments, because they are not added to the tool list; otherwise call them by their own name. ' +
  'Calling an announced tool before loading it does not run it; that error loads the tool and returns its parameter schema. ' +
  'Tools already in your tool list need no loading.';

const QUERY_DEFAULT_LIMIT = 10;
const QUERY_MAX_LIMIT = 30;
const BROWSE_DEFAULT_LIMIT = 30;
const BROWSE_MAX_LIMIT = 100;
const NAMESPACE_HINT_LIMIT = 10;

export class SelectToolsTool implements ISelectToolsTool {
  declare readonly _serviceBrand: undefined;
  readonly name = SELECT_TOOLS_TOOL_NAME;
  readonly foregroundPolicy = 'instant' as const;
  readonly description: string = DESCRIPTION;
  readonly parameters: Record<string, unknown> = toInputJsonSchema(SelectToolsInputSchema);

  constructor(
    @IAgentToolSelectService private readonly toolSelect: IAgentToolSelectService,
    @IAgentToolRegistryService private readonly registry: IAgentToolRegistryService,
  ) {}

  resolveExecution(args: SelectToolsInput): ToolExecution {
    const mode =
      args.names !== undefined ? 'names' :
      args.query !== undefined ? 'query' :
      args.namespace !== undefined ? 'browse' :
      'directory';
    return {
      description: `Loading ${args.names?.join(', ') ?? 'tools'}`,
      approvalRule: this.name,
      execute: async (context) => {
        await this.registry.prepare(context.signal);
        if (!this.toolSelect.enabled()) {
          return {
            output: `${SELECT_TOOLS_TOOL_NAME} is not available for the current model.`,
            isError: true,
          };
        }
        const invalid = this.validateModeCombination(args);
        if (invalid !== undefined) return { output: invalid, isError: true };
        if (mode === 'query') return this.executeQuery(args);
        if (mode === 'browse') return this.executeBrowse(args);
        if (mode === 'directory') return this.executeDirectory(args);
        return this.executeNames(args);
      },
    };
  }

  private validateModeCombination(args: SelectToolsInput): string | undefined {
    if (args.names !== undefined && (args.query !== undefined || args.namespace !== undefined)) {
      return `${SELECT_TOOLS_TOOL_NAME} names cannot be combined with query or namespace: pass exact names only, or search and browse without them.`;
    }
    if (args.query !== undefined && args.query.trim().length === 0) {
      return `${SELECT_TOOLS_TOOL_NAME} query must contain at least one non-whitespace character.`;
    }
    return undefined;
  }

  private executeNames(args: SelectToolsInput): { output: string; isError?: boolean } {
    const { toLoad, alreadyAvailable, unknown } = this.toolSelect.load(args.names ?? []);
    const lines: string[] = [];
    if (toLoad.length > 0) lines.push(this.loadedLine(toLoad));
    if (alreadyAvailable.length > 0) {
      lines.push(`Already available: ${alreadyAvailable.join(', ')}`);
    }
    for (const name of unknown) {
      if (this.registry.resolve(name) === undefined) {
        const suggestions = this.toolSelect.suggestActiveToolNames(name);
        lines.push(
          suggestions.length > 0
            ? `Unknown tool: ${name}. Did you mean ${suggestions.map((candidate) => `"${candidate}"`).join(', ')}? Load the exact name with ${SELECT_TOOLS_TOOL_NAME}.`
            : `Unknown tool: ${name}. Search with ${SELECT_TOOLS_TOOL_NAME}({ query: "keywords" }) or browse the namespace directory with ${SELECT_TOOLS_TOOL_NAME}({}).`,
        );
      } else {
        lines.push(
          `Tool "${name}" is registered but is not loadable under the current tool policy. Check this agent's capability status; enabling a plugin or connection does not override its tool restrictions.`,
        );
      }
    }
    const isError = toLoad.length === 0 && alreadyAvailable.length === 0;
    return isError ? { output: lines.join('\n'), isError } : { output: lines.join('\n') };
  }

  private executeQuery(args: SelectToolsInput): { output: string; isError?: boolean } {
    const query = args.query ?? '';
    const limit = Math.min(args.limit ?? QUERY_DEFAULT_LIMIT, QUERY_MAX_LIMIT);
    const offset = Math.max(0, args.offset ?? 0);
    const matches = this.toolSelect.searchLoadableTools(query, args.namespace);
    const page = matches.slice(offset, offset + limit);
    if (page.length === 0) {
      return {
        output:
          `No tools matched "${query}"${args.namespace === undefined ? '' : ` in ${args.namespace}`}. ` +
          `Active namespaces: ${this.namespaceHints()}. ` +
          `Browse one with ${SELECT_TOOLS_TOOL_NAME}({ namespace: "id" }) or try simpler English keywords.`,
        isError: true,
      };
    }
    const loadResult = this.toolSelect.load(page.map((match) => match.name));
    const lines: string[] = [];
    const scope = args.namespace === undefined ? 'all namespaces' : args.namespace;
    lines.push(`Search results for "${query}" (${scope}, ${matches.length} hit${matches.length === 1 ? '' : 's'}):`);
    for (const match of page) {
      lines.push(`${match.name} — ${firstDescriptionSentence(match.description)}`);
    }
    if (loadResult.toLoad.length > 0) lines.push(this.loadedLine(loadResult.toLoad));
    if (loadResult.alreadyAvailable.length > 0) {
      lines.push(`Already available: ${loadResult.alreadyAvailable.join(', ')}`);
    }
    return { output: lines.join('\n') };
  }

  private executeBrowse(args: SelectToolsInput): { output: string; isError?: boolean } {
    const namespace = args.namespace ?? '';
    const limit = Math.min(args.limit ?? BROWSE_DEFAULT_LIMIT, BROWSE_MAX_LIMIT);
    const offset = Math.max(0, args.offset ?? 0);
    const browse = this.toolSelect.browseToolNamespace(namespace, offset, limit);
    if (browse === undefined) {
      return {
        output:
          `Unknown namespace: ${namespace}. Active namespaces: ${this.namespaceHints()}. ` +
          `Page the full namespace directory with ${SELECT_TOOLS_TOOL_NAME}({}).`,
        isError: true,
      };
    }
    if (browse.rows.length === 0) {
      return {
        output: `Namespace ${namespace} has ${browse.total} tools but nothing at offset ${offset}. Use a smaller offset.`,
        isError: true,
      };
    }
    const end = offset + browse.rows.length;
    const lines: string[] = [`Namespace ${namespace} — ${browse.total} tools (showing ${offset + 1}..${end}):`];
    for (const row of browse.rows) {
      lines.push(`${row.name} — ${firstDescriptionSentence(row.description)}`);
    }
    const remaining = browse.total - end;
    if (remaining > 0) {
      lines.push(`+${remaining} more — ${SELECT_TOOLS_TOOL_NAME}({ namespace: "${namespace}", offset: ${end} })`);
    }
    lines.push(`Load exact names with ${SELECT_TOOLS_TOOL_NAME}({ names: [...] }) before calling them.`);
    return { output: lines.join('\n') };
  }

  private executeDirectory(args: SelectToolsInput): { output: string; isError?: boolean } {
    const limit = Math.min(args.limit ?? BROWSE_DEFAULT_LIMIT, BROWSE_MAX_LIMIT);
    const offset = Math.max(0, args.offset ?? 0);
    const namespaces = this.toolSelect.listToolNamespaces();
    if (namespaces.length === 0) {
      return { output: 'No loadable tools are active right now.', isError: true };
    }
    const page = namespaces.slice(offset, offset + limit);
    if (page.length === 0) {
      return {
        output: `The namespace directory has ${namespaces.length} entries but nothing at offset ${offset}. Use a smaller offset.`,
        isError: true,
      };
    }
    const end = offset + page.length;
    const lines: string[] = [`Tool namespaces (showing ${offset + 1}..${end} of ${namespaces.length}):`];
    for (const entry of page) {
      const label = entry.displayLabel === undefined ? '' : ` — ${entry.displayLabel}`;
      lines.push(`${entry.namespace} (${toolCountLabel(entry.toolCount)})${label}`);
    }
    const remaining = namespaces.length - end;
    if (remaining > 0) {
      lines.push(`+${remaining} more — ${SELECT_TOOLS_TOOL_NAME}({ offset: ${end} })`);
    }
    lines.push(`Browse one with ${SELECT_TOOLS_TOOL_NAME}({ namespace: "id" }) or search with ${SELECT_TOOLS_TOOL_NAME}({ query: "keywords" }).`);
    return { output: lines.join('\n') };
  }

  private loadedLine(names: readonly string[]): string {
    const how = this.toolSelect.usesCallTool()
      ? `run each through ${CALL_TOOL_NAME} as {"name": "<tool>", "arguments": {...}}`
      : 'call each by its name';
    return `Loaded: ${names.join(', ')}. Their schemas arrive with your next step; then ${how}.`;
  }

  private namespaceHints(): string {
    const summaries = this.toolSelect.listToolNamespaces();
    if (summaries.length === 0) return 'none';
    return summaries
      .slice(0, NAMESPACE_HINT_LIMIT)
      .map((entry) => `${entry.namespace} (${toolCountLabel(entry.toolCount)})`)
      .join(', ');
  }
}

registerAgentToolService(ISelectToolsTool, SelectToolsTool, { name: SELECT_TOOLS_TOOL_NAME, domain: 'toolSelect' });
