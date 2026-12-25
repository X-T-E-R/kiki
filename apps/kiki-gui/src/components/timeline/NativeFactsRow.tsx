import { memo, useMemo, useState } from 'react';
import type {
  NativeFact,
  NativeFactCategory,
  NativeFactStatus,
  NativeServerToolUsage,
  NativeSourceCitation,
  NativeToolProtocol,
} from '@kiki/transcript';

import { useI18n } from '../../i18n';
import { Icon, Spinner, type IconName } from '../icons';
import { ActivityRow, type ActivityTone } from './ActivityRow';

const EMPTY_FACTS: readonly NativeFact[] = [];

export interface NativeFactsRowProps {
  readonly facts?: readonly NativeFact[];
  readonly usage?: NativeServerToolUsage;
  readonly streaming?: boolean;
  readonly nested?: boolean;
}

export function safeExternalHref(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function sourceHostname(raw: string | undefined): string | undefined {
  const safe = safeExternalHref(raw);
  if (safe === undefined) return undefined;
  try {
    return new URL(safe).hostname.replace(/^www\./i, '');
  } catch {
    return undefined;
  }
}

function protocolBadgeLabel(protocol: NativeToolProtocol): string {
  if (protocol === 'openai_responses') return 'Responses';
  if (protocol === 'anthropic') return 'Anthropic';
  return 'Gemini';
}

function categoryIcon(category: NativeFactCategory): IconName {
  switch (category) {
    case 'web':
      return 'web';
    case 'code':
      return 'code';
    case 'media':
      return 'skill';
    case 'files':
      return 'file';
    case 'mcp':
      return 'plugin';
    case 'custom':
      return 'tool';
  }
}

function factQueries(fact: NativeFact): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed === undefined || trimmed === '' || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  push(fact.query);
  for (const query of fact.queries ?? []) push(query);
  return out;
}

function countUniqueSources(facts: readonly NativeFact[]): number {
  const seen = new Set<string>();
  let anonymous = 0;
  for (const fact of facts) {
    for (const source of fact.sources ?? []) {
      const key = source.url?.trim() || source.title?.trim();
      if (key !== undefined && key !== '') seen.add(key);
      else anonymous += 1;
    }
  }
  return seen.size + anonymous;
}

function totalUsageCalls(usage: NativeServerToolUsage | undefined): number {
  if (usage === undefined) return 0;
  return (usage.webSearchCalls ?? 0)
    + (usage.webFetchCalls ?? 0)
    + (usage.imageGenerationCalls ?? 0)
    + (usage.codeExecutionCalls ?? 0)
    + (usage.fileSearchCalls ?? 0)
    + (usage.mcpCalls ?? 0)
    + (usage.otherCalls ?? 0);
}

interface SummaryPresentation {
  readonly glyph: IconName;
  readonly label: string;
  readonly detail?: string;
  readonly tone: ActivityTone;
  readonly running: boolean;
}

function buildSummary(
  facts: readonly NativeFact[],
  usage: NativeServerToolUsage | undefined,
  streaming: boolean,
  zh: boolean,
): SummaryPresentation {
  const hasFailed = facts.some((fact) => fact.status === 'failed');
  const hasIncomplete = facts.some((fact) => fact.status === 'incomplete');
  const hasInProgress = facts.some((fact) => fact.status === 'in_progress');
  const tone: ActivityTone = hasFailed ? 'danger' : hasIncomplete ? 'warn' : 'plain';
  const running = hasInProgress && streaming;

  const webFacts = facts.filter((fact) => fact.category === 'web');
  const mediaFacts = facts.filter((fact) => fact.category === 'media');
  const codeFacts = facts.filter((fact) => fact.category === 'code');
  const fileFacts = facts.filter((fact) => fact.category === 'files');
  const mcpFacts = facts.filter((fact) => fact.category === 'mcp');
  const customFacts = facts.filter((fact) => fact.category === 'custom');

  const webCalls = Math.max(webFacts.length, (usage?.webSearchCalls ?? 0) + (usage?.webFetchCalls ?? 0));
  const mediaCalls = Math.max(mediaFacts.length, usage?.imageGenerationCalls ?? 0);
  const codeCalls = Math.max(codeFacts.length, usage?.codeExecutionCalls ?? 0);
  const fileCalls = Math.max(fileFacts.length, usage?.fileSearchCalls ?? 0);
  const mcpCalls = Math.max(mcpFacts.length, usage?.mcpCalls ?? 0);
  const customCalls = Math.max(customFacts.length, usage?.otherCalls ?? 0);

  const sourceCount = countUniqueSources(facts);
  const activeKinds = [
    webCalls > 0 ? 'web' : null,
    mediaCalls > 0 ? 'media' : null,
    codeCalls > 0 ? 'code' : null,
    fileCalls > 0 ? 'files' : null,
    mcpCalls > 0 ? 'mcp' : null,
    customCalls > 0 ? 'custom' : null,
  ].filter((kind): kind is NativeFactCategory => kind !== null);

  const glyph: IconName = activeKinds.length > 0 ? categoryIcon(activeKinds[0]!) : 'tool';

  if (activeKinds.length === 1) {
    const kind = activeKinds[0]!;
    if (kind === 'web') {
      const firstQuery = webFacts.flatMap(factQueries)[0];
      const detailParts: string[] = [];
      if (sourceCount > 0) {
        detailParts.push(zh ? `${sourceCount} 条来源` : `${sourceCount} ${sourceCount === 1 ? 'source' : 'sources'}`);
      } else if (webCalls > 1) {
        detailParts.push(zh ? `${webCalls} 次` : `${webCalls} calls`);
      }
      if (firstQuery !== undefined) detailParts.push(firstQuery);
      return {
        glyph,
        label: zh ? '上游搜索' : 'Server search',
        detail: detailParts.length > 0 ? detailParts.join(' · ') : undefined,
        tone,
        running,
      };
    }
    if (kind === 'media') {
      const imageCount = Math.max(
        mediaFacts.reduce((sum, fact) => sum + (fact.fileIds?.length ?? 0), 0),
        mediaCalls,
      );
      return {
        glyph,
        label: zh ? '上游生图' : 'Server image',
        detail: imageCount > 0
          ? (zh ? `${imageCount} 张` : `${imageCount} ${imageCount === 1 ? 'image' : 'images'}`)
          : undefined,
        tone,
        running,
      };
    }
    if (kind === 'code') {
      const language = codeFacts.find((fact) => fact.codeExecution?.language)?.codeExecution?.language;
      const detailParts: string[] = [];
      if (language !== undefined) detailParts.push(language);
      if (codeCalls > 1) detailParts.push(zh ? `${codeCalls} 次` : `${codeCalls} runs`);
      return {
        glyph,
        label: zh ? '上游代码执行' : 'Server code execution',
        detail: detailParts.length > 0 ? detailParts.join(' · ') : undefined,
        tone,
        running,
      };
    }
    if (kind === 'files') {
      return {
        glyph,
        label: zh ? '上游文件检索' : 'Server file search',
        detail: fileCalls > 1 ? (zh ? `${fileCalls} 次` : `${fileCalls} calls`) : undefined,
        tone,
        running,
      };
    }
    if (kind === 'mcp') {
      return {
        glyph,
        label: zh ? '上游 MCP 工具' : 'Server MCP',
        detail: mcpCalls > 1 ? (zh ? `${mcpCalls} 次` : `${mcpCalls} calls`) : undefined,
        tone,
        running,
      };
    }
    return {
      glyph,
      label: customFacts[0]?.toolName ?? (zh ? '上游工具' : 'Server tool'),
      detail: customCalls > 1 ? (zh ? `${customCalls} 次` : `${customCalls} calls`) : undefined,
      tone,
      running,
    };
  }

  const segments: string[] = [];
  if (webCalls > 0) {
    segments.push(
      sourceCount > 0
        ? (zh ? `上游搜索 ${sourceCount} 条来源` : `Search (${sourceCount} ${sourceCount === 1 ? 'source' : 'sources'})`)
        : (zh ? `上游搜索 ${webCalls} 次` : `Search (${webCalls})`),
    );
  }
  if (mediaCalls > 0) {
    segments.push(zh ? `上游生图 ${mediaCalls} 张` : `Image (${mediaCalls})`);
  }
  if (codeCalls > 0) {
    segments.push(zh ? (codeCalls > 1 ? `上游代码执行 ${codeCalls} 次` : '上游代码执行') : (codeCalls > 1 ? `Code (${codeCalls})` : 'Code execution'));
  }
  if (fileCalls > 0) {
    segments.push(zh ? `文件检索 ${fileCalls} 次` : `File search (${fileCalls})`);
  }
  if (mcpCalls > 0) {
    segments.push(zh ? `MCP ${mcpCalls} 次` : `MCP (${mcpCalls})`);
  }
  if (customCalls > 0) {
    segments.push(zh ? `其他 ${customCalls} 次` : `Other (${customCalls})`);
  }

  return {
    glyph,
    label: zh ? '服务端工具' : 'Server tools',
    detail: segments.length > 0 ? segments.join(' · ') : undefined,
    tone,
    running,
  };
}

function statusBadge(status: NativeFactStatus, zh: boolean): { text: string; className: string } | null {
  if (status === 'completed') return null;
  if (status === 'in_progress') {
    return {
      text: zh ? '执行中' : 'Running',
      className: 'bg-ink/[0.06] text-ink-soft',
    };
  }
  if (status === 'failed') {
    return {
      text: zh ? '失败' : 'Failed',
      className: 'bg-danger/10 text-danger',
    };
  }
  return {
    text: zh ? '未完成' : 'Incomplete',
    className: 'bg-amber-card text-amber-ink',
  };
}

function SourceList({ sources, zh }: { readonly sources: readonly NativeSourceCitation[]; readonly zh: boolean }) {
  const seen = new Map<string, number>();
  return (
    <ul className="space-y-1.5" data-native-fact-sources>
      {sources.map((source) => {
        const href = safeExternalHref(source.url);
        const host = sourceHostname(source.url);
        const baseKey = source.url?.trim() || source.title?.trim() || source.snippet?.trim() || 'source';
        const occurrence = (seen.get(baseKey) ?? 0) + 1;
        seen.set(baseKey, occurrence);
        const title = source.title?.trim() || host || source.url?.trim() || (zh ? `来源 ${occurrence}` : `Source ${occurrence}`);
        const snippet = source.snippet?.trim();
        return (
          <li key={`${baseKey}#${occurrence}`} className="min-w-0 space-y-0.5">
            <div className="flex min-w-0 items-baseline gap-1.5">
              {href !== undefined ? (
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-native-source-link
                  className="inline-flex min-w-0 max-w-full items-baseline gap-1 text-[12.5px] leading-snug text-ink transition-colors hover:text-accent hover:underline"
                >
                  <span className="truncate">{title}</span>
                  <Icon name="arrowUpRight" size={12} className="shrink-0 self-center text-ink-faint" />
                </a>
              ) : (
                <span className="truncate text-[12.5px] leading-snug text-ink">{title}</span>
              )}
              {host !== undefined && host !== title ? (
                <span className="shrink-0 font-mono text-[11px] text-ink-faint">{host}</span>
              ) : null}
            </div>
            {snippet !== undefined && snippet !== '' ? (
              <p className="line-clamp-2 text-[12px] leading-snug text-ink-soft">{snippet}</p>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function UsageFallbackList({ usage, zh }: { readonly usage: NativeServerToolUsage; readonly zh: boolean }) {
  const rows: { label: string; count: number }[] = [];
  if ((usage.webSearchCalls ?? 0) > 0) rows.push({ label: zh ? '上游网页搜索' : 'Server web search', count: usage.webSearchCalls! });
  if ((usage.webFetchCalls ?? 0) > 0) rows.push({ label: zh ? '上游网页抓取' : 'Server web fetch', count: usage.webFetchCalls! });
  if ((usage.imageGenerationCalls ?? 0) > 0) rows.push({ label: zh ? '上游图片生成' : 'Server image generation', count: usage.imageGenerationCalls! });
  if ((usage.codeExecutionCalls ?? 0) > 0) rows.push({ label: zh ? '上游代码执行' : 'Server code execution', count: usage.codeExecutionCalls! });
  if ((usage.fileSearchCalls ?? 0) > 0) rows.push({ label: zh ? '上游文件检索' : 'Server file search', count: usage.fileSearchCalls! });
  if ((usage.mcpCalls ?? 0) > 0) rows.push({ label: zh ? '上游 MCP 调用' : 'Server MCP calls', count: usage.mcpCalls! });
  if ((usage.otherCalls ?? 0) > 0) rows.push({ label: zh ? '其他服务端工具' : 'Other server tools', count: usage.otherCalls! });

  return (
    <ul className="space-y-1 text-[12px] text-ink-soft" data-native-usage-summary>
      {rows.map((row) => (
        <li key={row.label} className="flex items-center justify-between gap-3">
          <span>{row.label}</span>
          <span className="font-mono tabular-nums text-ink-faint">
            {zh ? `${row.count} 次` : `${row.count}×`}
          </span>
        </li>
      ))}
    </ul>
  );
}

export const NativeFactsRow = memo(function NativeFactsRow({
  facts,
  usage,
  streaming = false,
  nested = false,
}: NativeFactsRowProps) {
  const { locale } = useI18n();
  const zh = locale.startsWith('zh');
  const [open, setOpen] = useState(false);

  const validFacts = facts ?? EMPTY_FACTS;
  const hasContent = validFacts.length > 0 || totalUsageCalls(usage) > 0;

  const summary = useMemo(
    () => (hasContent ? buildSummary(validFacts, usage, streaming, zh) : null),
    [hasContent, validFacts, usage, streaming, zh],
  );

  if (!hasContent || summary === null) return null;

  return (
    <div className="mt-1.5" data-native-facts-row data-expanded={open ? 'true' : 'false'}>
      <ActivityRow
        nested={nested}
        tone={summary.tone}
        glyph={<Icon name={summary.glyph} />}
        label={summary.label}
        detail={summary.detail}
        status={summary.running ? <Spinner label={zh ? '执行中' : 'Running'} /> : undefined}
        expanded={open}
        onToggle={() => { setOpen((prev) => !prev); }}
        buttonAttrs={{ 'data-native-facts-toggle': '' }}
      >
        {open ? (
          <div
            data-native-facts-body
            className="ml-[9px] space-y-3 border-l border-hairline pl-3 text-[12.5px] leading-relaxed"
          >
            {validFacts.length > 0 ? (
              validFacts.map((fact, index) => {
                const queries = factQueries(fact);
                const badge = statusBadge(fact.status, zh);
                const ce = fact.codeExecution;
                const ceFailed =
                  ce !== undefined
                  && ((ce.stderr !== undefined && ce.stderr.trim() !== '')
                    || (ce.outcome !== undefined && /fail|error|timeout/i.test(ce.outcome)));
                return (
                  <div key={fact.id ?? `${fact.toolName}-${index}`} data-native-fact-item={fact.toolName} className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Icon name={categoryIcon(fact.category)} size={12} className="text-ink-faint" />
                      <span className="font-mono text-[12px] text-ink">{fact.toolName}</span>
                      <span className="rounded bg-ink/[0.04] px-1.5 py-px text-[10.5px] text-ink-faint">
                        {protocolBadgeLabel(fact.protocol)}
                      </span>
                      {badge !== null ? (
                        <span className={`rounded px-1.5 py-px text-[10.5px] ${badge.className}`}>
                          {badge.text}
                        </span>
                      ) : null}
                    </div>

                    {queries.length > 0 ? (
                      <div className="flex flex-wrap items-baseline gap-1.5 text-[12px]" data-native-fact-queries>
                        <span className="text-ink-faint">{zh ? '查询' : 'Query'}</span>
                        {queries.map((query) => (
                          <span
                            key={query}
                            className="rounded bg-ink/[0.04] px-1.5 py-0.5 text-[11.5px] text-ink-soft"
                          >
                            {query}
                          </span>
                        ))}
                      </div>
                    ) : null}

                    {fact.sources !== undefined && fact.sources.length > 0 ? (
                      <SourceList sources={fact.sources} zh={zh} />
                    ) : null}

                    {ce !== undefined ? (
                      <div className="space-y-1.5" data-native-fact-code>
                        {(ce.language !== undefined || ce.outcome !== undefined) ? (
                          <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                            {ce.language !== undefined ? (
                              <span className="font-mono text-ink-soft">{ce.language}</span>
                            ) : null}
                            {ce.outcome !== undefined ? (
                              <span className={`font-mono ${ceFailed ? 'text-danger' : 'text-ink-faint'}`}>
                                {ce.outcome}
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                        {ce.code !== undefined && ce.code.trim() !== '' ? (
                          <div className="space-y-0.5">
                            <span className="block text-[11px] text-ink-faint">{zh ? '代码' : 'Code'}</span>
                            <pre className="max-h-40 overflow-auto rounded-md bg-ink/[0.035] px-2.5 py-1.5 font-mono text-[11.5px] leading-relaxed text-ink">
                              {ce.code}
                            </pre>
                          </div>
                        ) : null}
                        {ce.stdout !== undefined && ce.stdout.trim() !== '' ? (
                          <div className="space-y-0.5">
                            <span className="block text-[11px] text-ink-faint">{zh ? '输出' : 'Output'}</span>
                            <pre className="max-h-40 overflow-auto rounded-md bg-ink/[0.035] px-2.5 py-1.5 font-mono text-[11.5px] leading-relaxed text-ink-soft">
                              {ce.stdout}
                            </pre>
                          </div>
                        ) : null}
                        {ce.stderr !== undefined && ce.stderr.trim() !== '' ? (
                          <div className="space-y-0.5">
                            <span className="block text-[11px] text-danger">{zh ? '错误输出' : 'Stderr'}</span>
                            <pre className="max-h-40 overflow-auto rounded-md bg-danger/[0.06] px-2.5 py-1.5 font-mono text-[11.5px] leading-relaxed text-danger">
                              {ce.stderr}
                            </pre>
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    {fact.summary !== undefined && fact.summary.trim() !== '' ? (
                      <p className="text-[12px] leading-snug text-ink-soft">{fact.summary}</p>
                    ) : null}

                    {fact.fileIds !== undefined && fact.fileIds.length > 0 && fact.category !== 'media' ? (
                      <p className="font-mono text-[11px] text-ink-faint">
                        {zh ? '文件：' : 'Files: '}{fact.fileIds.join(', ')}
                      </p>
                    ) : null}
                  </div>
                );
              })
            ) : usage !== undefined ? (
              <UsageFallbackList usage={usage} zh={zh} />
            ) : null}
          </div>
        ) : null}
      </ActivityRow>
    </div>
  );
});
