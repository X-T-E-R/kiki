import { useEffect, useId, useMemo, useState } from 'react';
import type {
  NativeToolDeclaration,
  NativeToolLocalPolicy,
  NativeToolProtocol,
  NativeToolSlot,
  NativeToolsConfig,
  NativeToolSources,
} from '@kiki/protocol';

import { useI18n } from '../../i18n';
import { ChipSelect } from '../ChipSelect';
import { DisclosureChevron, Icon } from '../icons';
import { INPUT, SECONDARY_BUTTON, SMALL_INPUT } from '../ui';
import { FORM_LABEL, SettingsSelect } from './SettingsPrimitives';
import {
  DEFAULT_REPLAY_SCOPE_HEADERS,
  NATIVE_TOOL_LOCAL_POLICIES,
  NATIVE_TOOL_PROTOCOLS,
  NATIVE_TOOL_REDACTED_SENTINEL,
  NATIVE_TOOL_TEMPLATES,
  areStringRecordsEqual,
  buildSlot,
  defaultCustomDeclaration,
  describeDeclaration,
  formatSlotJson,
  getSlotSource,
  initialNativeProtocol,
  isNativeProtocol,
  isNativeToolRedactedValue,
  isSensitiveNativeToolKey,
  parseDeclarationJson,
  parseRequestConfigJson,
  parseSlotJson,
  readSlotConflictNames,
  readSlotHeaders,
  readSlotInclude,
  readSlotLocalPolicy,
  readSlotParts,
  readSlotRequestConfig,
  resolveSlotDisplayState,
  slotToolCount,
  stripRedactedCredentialsFromSlot,
  updateConfigSlot,
  updateReplayScopeHeaders,
  updateSlotMeta,
  valueContainsRedactedSentinel,
  type SlotSourceBadge,
} from './nativeToolsDraft';

export interface NativeToolsEditorProps {
  readonly scope: 'model' | 'provider';
  readonly entityId: string;
  readonly value: NativeToolsConfig | undefined;
  readonly onChange: (next: NativeToolsConfig | undefined) => void;
  /** Resolved wire protocol for prioritizing its slot tab (e.g. `openai_responses`, `anthropic`, `google-genai`). */
  readonly effectiveProtocol?: string;
  /** Provider-level native tools baseline (model scope only, for inherited preview). */
  readonly providerNativeTools?: NativeToolsConfig;
  /** Server-resolved effective native tools (model scope only, for recipe/override/legacy preview). */
  readonly effectiveNativeTools?: NativeToolsConfig;
  /** Per-slot provenance reported by the server (model scope only). */
  readonly nativeToolSources?: NativeToolSources;
  readonly disabled?: boolean;
  /** Incremented by the parent on explicit Discard so local invalid JSON buffers reset too. */
  readonly resetSeq?: number;
}

interface RawBuffer {
  readonly text: string;
  readonly error: string | null;
}

interface HeaderDraftRow {
  readonly id: string;
  readonly name: string;
  readonly value: string;
  readonly originallyRedacted?: boolean;
}

let headerDraftRowSeq = 0;

function protocolTabLabel(protocol: NativeToolProtocol): string {
  if (protocol === 'openai_responses') return 'OpenAI Responses';
  if (protocol === 'anthropic') return 'Anthropic';
  return 'Google GenAI';
}

function sourceBadgeLabel(badge: SlotSourceBadge, scope: 'model' | 'provider', zh: boolean): string {
  switch (badge) {
    case 'model':
      return zh ? '模型自身' : 'Model';
    case 'provider':
      return scope === 'model'
        ? (zh ? '继承自渠道' : 'Inherited from provider')
        : (zh ? '渠道基线' : 'Provider baseline');
    case 'override':
      return zh ? '覆写' : 'Override';
    case 'recipe':
      return 'Recipe';
    case 'legacy_request_params':
      return zh ? '旧配置迁移' : 'Legacy request_params';
    case 'disabled':
      return zh ? '显式禁用' : 'Explicitly disabled';
    case 'none':
      return zh ? '未配置' : 'Not configured';
  }
}

function sourceBadgeClass(badge: SlotSourceBadge): string {
  switch (badge) {
    case 'model':
      return 'bg-selected-ink/10 text-selected-ink';
    case 'disabled':
      return 'bg-amber-card text-amber-ink';
    case 'provider':
    case 'override':
    case 'recipe':
    case 'legacy_request_params':
      return 'bg-ink/[0.06] text-ink-soft';
    case 'none':
      return 'bg-ink/[0.04] text-ink-faint';
  }
}

function policyLabel(policy: NativeToolLocalPolicy | 'default', zh: boolean): string {
  switch (policy) {
    case 'default':
      return zh ? '默认（共存 coexist）' : 'Default (coexist)';
    case 'coexist':
      return zh ? '共存（coexist）' : 'Coexist (coexist)';
    case 'replace':
      return zh ? '替换冲突本地工具（replace）' : 'Replace conflicts (replace)';
    case 'exclusive_native':
      return zh ? '仅原生工具（exclusive_native）' : 'Native only (exclusive_native)';
    case 'skip_when_client_tools_present':
      return zh ? '有本地工具时跳过（skip_when_client_tools_present）' : 'Skip when local tools exist';
  }
}

function policyHint(policy: NativeToolLocalPolicy | 'default', zh: boolean): string {
  switch (policy) {
    case 'default':
    case 'coexist':
      return zh ? '原生工具与 Kiki 本地工具同时发送' : 'Send native tools alongside Kiki client tools';
    case 'replace':
      return zh ? '按冲突名隐藏对应本地工具，保留其余本地工具' : 'Hide colliding local tools while keeping others';
    case 'exclusive_native':
      return zh ? '仅发送原生工具，本次请求不附带 Kiki 本地工具' : 'Omit all local Kiki client tools on this request';
    case 'skip_when_client_tools_present':
      return zh ? '当前请求已带 Kiki 本地工具时自动跳过原生工具' : 'Skip native tools whenever Kiki client tools are active';
  }
}

function committedHeadersToRows(headers: Readonly<Record<string, string>>): HeaderDraftRow[] {
  return Object.entries(headers).map(([name, value]) => ({
    id: `committed:${name}`,
    name,
    value,
    originallyRedacted: isNativeToolRedactedValue(value),
  }));
}

function rowsToHeaders(rows: readonly HeaderDraftRow[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const key = row.name.trim();
    if (key.length === 0) continue;
    out[key] = row.originallyRedacted === true && row.value === ''
      ? NATIVE_TOOL_REDACTED_SENTINEL
      : row.value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function NativeToolsEditor({
  scope,
  entityId,
  value,
  onChange,
  effectiveProtocol,
  providerNativeTools,
  effectiveNativeTools,
  nativeToolSources,
  disabled = false,
  resetSeq = 0,
}: NativeToolsEditorProps) {
  const { locale } = useI18n();
  const zh = locale.startsWith('zh');
  const idPrefix = useId();
  const activeWireProtocol = isNativeProtocol(effectiveProtocol) ? effectiveProtocol : undefined;

  const [selectedProtocol, setSelectedProtocol] = useState<NativeToolProtocol>(() =>
    initialNativeProtocol(effectiveProtocol),
  );
  const [expandedItems, setExpandedItems] = useState<Readonly<Record<string, boolean>>>({});
  const [itemBuffers, setItemBuffers] = useState<Readonly<Record<string, RawBuffer>>>({});
  const [rawBuffers, setRawBuffers] = useState<Partial<Record<NativeToolProtocol, RawBuffer>>>({});
  const [requestConfigBuffers, setRequestConfigBuffers] = useState<Partial<Record<NativeToolProtocol, RawBuffer>>>({});
  const [slotAdvancedOpen, setSlotAdvancedOpen] = useState<Partial<Record<NativeToolProtocol, boolean>>>({});
  const [replayHeadersOpen, setReplayHeadersOpen] = useState(false);
  const [headerDraftRows, setHeaderDraftRows] = useState<Partial<Record<NativeToolProtocol, HeaderDraftRow[]>>>({});
  const [redactedForkNotices, setRedactedForkNotices] = useState<Partial<Record<NativeToolProtocol, readonly string[]>>>({});

  // Reset local buffers when switching to another model/provider or on explicit Discard.
  useEffect(() => {
    setExpandedItems({});
    setItemBuffers({});
    setRawBuffers({});
    setRequestConfigBuffers({});
    setHeaderDraftRows({});
    setRedactedForkNotices({});
  }, [entityId, resetSeq]);

  useEffect(() => {
    setSelectedProtocol(initialNativeProtocol(effectiveProtocol));
  }, [entityId, effectiveProtocol]);

  const ownSlot = value?.[selectedProtocol];
  const providerSlot = scope === 'model' ? providerNativeTools?.[selectedProtocol] : undefined;
  const effectiveSlot = scope === 'model' ? effectiveNativeTools?.[selectedProtocol] : undefined;
  const serverSource = scope === 'model' ? getSlotSource(nativeToolSources, selectedProtocol) : undefined;

  const displayState = useMemo(
    () =>
      resolveSlotDisplayState({
        scope,
        protocol: selectedProtocol,
        ownSlot,
        providerSlot,
        effectiveSlot,
        serverSource,
      }),
    [scope, selectedProtocol, ownSlot, providerSlot, effectiveSlot, serverSource],
  );

  const parts = useMemo(() => readSlotParts(ownSlot), [ownSlot]);
  const inheritedParts = useMemo(
    () => (displayState.inheritedPreview === undefined ? null : readSlotParts(displayState.inheritedPreview)),
    [displayState.inheritedPreview],
  );

  const clearRawBuffer = (protocol: NativeToolProtocol) => {
    setRawBuffers((prev) => {
      if (!(protocol in prev)) return prev;
      const next = { ...prev };
      delete next[protocol];
      return next;
    });
  };

  const clearProtocolLocalBuffers = (protocol: NativeToolProtocol) => {
    clearRawBuffer(protocol);
    setRequestConfigBuffers((prev) => {
      if (!(protocol in prev)) return prev;
      const next = { ...prev };
      delete next[protocol];
      return next;
    });
    setHeaderDraftRows((prev) => {
      if (!(protocol in prev)) return prev;
      const next = { ...prev };
      delete next[protocol];
      return next;
    });
    setItemBuffers((prev) => {
      const prefix = `${protocol}:`;
      const keys = Object.keys(prev);
      if (!keys.some((key) => key.startsWith(prefix))) return prev;
      const next = { ...prev };
      for (const key of keys) {
        if (key.startsWith(prefix)) delete next[key];
      }
      return next;
    });
  };

  const recordStrippedRedactedNotice = (protocol: NativeToolProtocol, strippedKeys: readonly string[]) => {
    if (strippedKeys.length === 0) return;
    setRedactedForkNotices((prev) => ({ ...prev, [protocol]: strippedKeys }));
  };

  const commitSlot = (protocol: NativeToolProtocol, nextSlot: NativeToolSlot | undefined) => {
    clearProtocolLocalBuffers(protocol);
    if (nextSlot === undefined) {
      setRedactedForkNotices((prev) => {
        if (!(protocol in prev)) return prev;
        const next = { ...prev };
        delete next[protocol];
        return next;
      });
    }
    onChange(updateConfigSlot(value, protocol, nextSlot));
  };

  const resolveSlotBaseForMutation = (): {
    readonly baseSlot: NativeToolSlot | undefined;
    readonly strippedKeys: readonly string[];
  } => {
    if (ownSlot !== undefined) {
      return { baseSlot: parts.explicitlyDisabled ? [] : ownSlot, strippedKeys: [] };
    }
    if (scope === 'model' && displayState.inheritedPreview !== undefined) {
      const previewParts = readSlotParts(displayState.inheritedPreview);
      if (!previewParts.explicitlyDisabled) {
        const stripped = stripRedactedCredentialsFromSlot(displayState.inheritedPreview);
        return { baseSlot: stripped.slot, strippedKeys: stripped.strippedKeys };
      }
    }
    return { baseSlot: undefined, strippedKeys: [] };
  };

  const appendDeclaration = (decl: NativeToolDeclaration, expandNew = false) => {
    const { baseSlot, strippedKeys } = resolveSlotBaseForMutation();
    const baseParts = readSlotParts(baseSlot);
    const nextTools = [...baseParts.tools, structuredClone(decl)];
    const nextIndex = nextTools.length - 1;
    recordStrippedRedactedNotice(selectedProtocol, strippedKeys);
    commitSlot(selectedProtocol, buildSlot(nextTools, baseParts.meta));
    if (expandNew) {
      setExpandedItems((prev) => ({ ...prev, [`${selectedProtocol}:${nextIndex}`]: true }));
    }
  };

  const updateToolAt = (index: number, nextDecl: NativeToolDeclaration) => {
    const nextTools = parts.tools.map((item, idx) => (idx === index ? nextDecl : item));
    const itemKey = `${selectedProtocol}:${index}`;
    clearRawBuffer(selectedProtocol);
    setItemBuffers((prev) => {
      if (!(itemKey in prev)) return prev;
      const next = { ...prev };
      delete next[itemKey];
      return next;
    });
    onChange(updateConfigSlot(value, selectedProtocol, buildSlot(nextTools, parts.meta)));
  };

  const removeToolAt = (index: number) => {
    const nextTools = parts.tools.filter((_, idx) => idx !== index);
    setExpandedItems((prev) => {
      const prefix = `${selectedProtocol}:`;
      const next: Record<string, boolean> = {};
      for (const [key, open] of Object.entries(prev)) {
        if (!key.startsWith(prefix)) next[key] = open;
      }
      return next;
    });
    if (nextTools.length === 0 && Object.keys(parts.meta).length === 0) {
      commitSlot(selectedProtocol, undefined);
    } else {
      commitSlot(selectedProtocol, buildSlot(nextTools, parts.meta));
    }
  };

  const activePolicy = readSlotLocalPolicy(parts.meta);
  const activeConflictNames = readSlotConflictNames(parts.meta);
  const activeInclude = readSlotInclude(parts.meta);
  const activeHeaders = readSlotHeaders(parts.meta);
  const activeRequestConfig = readSlotRequestConfig(parts.meta);

  const committedHeaderRows = useMemo(() => committedHeadersToRows(activeHeaders), [activeHeaders]);
  const visibleHeaderRows = headerDraftRows[selectedProtocol] ?? committedHeaderRows;
  const redactedForkNotice = redactedForkNotices[selectedProtocol];
  const inheritedContainsRedacted = useMemo(
    () => displayState.inheritedPreview !== undefined && valueContainsRedactedSentinel(displayState.inheritedPreview),
    [displayState.inheritedPreview],
  );
  const rawBuffer = rawBuffers[selectedProtocol];
  const rawText = rawBuffer !== undefined ? rawBuffer.text : formatSlotJson(ownSlot);
  const rawError = rawBuffer?.error ?? null;

  const requestConfigBuffer = requestConfigBuffers[selectedProtocol];
  const requestConfigText =
    requestConfigBuffer !== undefined
      ? requestConfigBuffer.text
      : activeRequestConfig === undefined
        ? ''
        : JSON.stringify(activeRequestConfig, null, 2);
  const requestConfigError = requestConfigBuffer?.error ?? null;

  const isAdvancedOpen =
    slotAdvancedOpen[selectedProtocol] === true
    || rawError !== null
    || requestConfigError !== null;

  const policyChoices = useMemo(
    () => [
      { value: 'default' as const, label: policyLabel('default', zh), hint: policyHint('default', zh) },
      ...NATIVE_TOOL_LOCAL_POLICIES.map((policy) => ({
        value: policy,
        label: policyLabel(policy, zh),
        hint: policyHint(policy, zh),
      })),
    ],
    [zh],
  );

  const replayScopeHeaders = value?.replay_scope_headers ?? [];

  const handleHeaderRowsChange = (nextRows: HeaderDraftRow[]) => {
    const nextRecord = rowsToHeaders(nextRows);
    const committedRecord = Object.keys(activeHeaders).length > 0 ? activeHeaders : undefined;
    if (areStringRecordsEqual(nextRecord, committedRecord)) {
      setHeaderDraftRows((prev) => ({ ...prev, [selectedProtocol]: nextRows }));
      return;
    }
    const { baseSlot, strippedKeys } = resolveSlotBaseForMutation();
    const baseHeaders = ownSlot === undefined ? readSlotHeaders(readSlotParts(baseSlot).meta) : {};
    const inheritedHeaderRows = ownSlot === undefined && Object.keys(baseHeaders).length > 0
      ? committedHeadersToRows(baseHeaders).filter((row) => !nextRows.some((draft) => draft.name.trim() === row.name))
      : [];
    setHeaderDraftRows((prev) => ({
      ...prev,
      [selectedProtocol]: [...inheritedHeaderRows, ...nextRows],
    }));
    const mergedHeaders =
      ownSlot === undefined && Object.keys(baseHeaders).length > 0
        ? { ...baseHeaders, ...nextRecord }
        : nextRecord;
    const finalHeaders = mergedHeaders !== undefined && Object.keys(mergedHeaders).length > 0
      ? mergedHeaders
      : undefined;
    const nextSlot = updateSlotMeta(baseSlot, (meta) => {
      if (finalHeaders === undefined) delete meta.headers;
      else meta.headers = finalHeaders;
      return meta;
    });
    recordStrippedRedactedNotice(selectedProtocol, strippedKeys);
    clearRawBuffer(selectedProtocol);
    onChange(updateConfigSlot(value, selectedProtocol, nextSlot));
  };

  const handleRawJsonChange = (nextText: string) => {
    const parsed = parseSlotJson(nextText);
    if (!parsed.ok) {
      setRawBuffers((prev) => ({
        ...prev,
        [selectedProtocol]: {
          text: nextText,
          error: parsed.kind === 'syntax'
            ? (zh ? `JSON 语法错误：${parsed.detail}` : `JSON syntax error: ${parsed.detail}`)
            : (zh ? `格式不符合协议槽位：${parsed.detail}` : `Invalid slot schema: ${parsed.detail}`),
        },
      }));
      return;
    }
    setRawBuffers((prev) => ({
      ...prev,
      [selectedProtocol]: { text: nextText, error: null },
    }));
    setHeaderDraftRows((prev) => {
      if (!(selectedProtocol in prev)) return prev;
      const next = { ...prev };
      delete next[selectedProtocol];
      return next;
    });
    setRequestConfigBuffers((prev) => {
      if (!(selectedProtocol in prev)) return prev;
      const next = { ...prev };
      delete next[selectedProtocol];
      return next;
    });
    onChange(updateConfigSlot(value, selectedProtocol, parsed.slot));
  };

  const handleRequestConfigChange = (nextText: string) => {
    const parsed = parseRequestConfigJson(nextText);
    if (!parsed.ok) {
      setRequestConfigBuffers((prev) => ({
        ...prev,
        [selectedProtocol]: {
          text: nextText,
          error: parsed.kind === 'syntax'
            ? (zh ? `JSON 语法错误：${parsed.detail}` : `JSON syntax error: ${parsed.detail}`)
            : (zh ? 'request_config 必须是 JSON 对象。' : 'request_config must be a JSON object.'),
        },
      }));
      return;
    }
    setRequestConfigBuffers((prev) => ({
      ...prev,
      [selectedProtocol]: { text: nextText, error: null },
    }));
    if (parsed.value === undefined && activeRequestConfig === undefined) {
      return;
    }
    clearRawBuffer(selectedProtocol);
    const { baseSlot, strippedKeys } = resolveSlotBaseForMutation();
    const nextSlot = updateSlotMeta(baseSlot, (meta) => {
      delete meta.requestConfig;
      if (parsed.value === undefined) delete meta.request_config;
      else meta.request_config = parsed.value;
      return meta;
    });
    recordStrippedRedactedNotice(selectedProtocol, strippedKeys);
    onChange(updateConfigSlot(value, selectedProtocol, nextSlot));
  };

  const handleItemJsonChange = (index: number, nextText: string) => {
    const key = `${selectedProtocol}:${index}`;
    const parsed = parseDeclarationJson(nextText);
    if (!parsed.ok) {
      setItemBuffers((prev) => ({
        ...prev,
        [key]: {
          text: nextText,
          error: parsed.kind === 'syntax'
            ? (zh ? `JSON 语法错误：${parsed.detail}` : `JSON syntax error: ${parsed.detail}`)
            : (zh ? `工具声明无效：${parsed.detail}` : `Invalid tool declaration: ${parsed.detail}`),
        },
      }));
      return;
    }
    setItemBuffers((prev) => ({
      ...prev,
      [key]: { text: nextText, error: null },
    }));
    setRawBuffers((prev) => {
      if (!(selectedProtocol in prev)) return prev;
      const next = { ...prev };
      delete next[selectedProtocol];
      return next;
    });
    const nextTools = parts.tools.map((item, idx) => (idx === index ? parsed.declaration : item));
    onChange(updateConfigSlot(value, selectedProtocol, buildSlot(nextTools, parts.meta)));
  };

  return (
    <fieldset
      disabled={disabled}
      className="min-w-0 space-y-3.5 disabled:opacity-60"
      data-native-tools-editor={entityId}
      data-native-tools-scope={scope}
    >
      {/* Protocol slot switcher: active protocol highlighted, all three always reachable. */}
      <div
        role="group"
        aria-label={zh ? '原生工具协议槽位' : 'Native tool protocol slots'}
        className="flex flex-wrap items-center gap-1 border-b border-hairline pb-1.5"
      >
        {NATIVE_TOOL_PROTOCOLS.map((protocol) => {
          const selected = protocol === selectedProtocol;
          const slotState = resolveSlotDisplayState({
            scope,
            protocol,
            ownSlot: value?.[protocol],
            providerSlot: scope === 'model' ? providerNativeTools?.[protocol] : undefined,
            effectiveSlot: scope === 'model' ? effectiveNativeTools?.[protocol] : undefined,
            serverSource: scope === 'model' ? getSlotSource(nativeToolSources, protocol) : undefined,
          });
          const ownCount = slotToolCount(value?.[protocol]);
          const count = value?.[protocol] !== undefined ? ownCount : slotState.inheritedCount;
          const hasInvalidDraft =
            (rawBuffers[protocol]?.error ?? null) !== null
            || (requestConfigBuffers[protocol]?.error ?? null) !== null
            || Object.entries(itemBuffers).some(([k, buf]) => k.startsWith(`${protocol}:`) && buf.error !== null);

          return (
            <button
              key={protocol}
              type="button"
              aria-pressed={selected}
              data-native-tools-tab={protocol}
              data-native-tools-tab-active={activeWireProtocol === protocol ? 'true' : undefined}
              onClick={() => { setSelectedProtocol(protocol); }}
              className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[12px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-selected-ink/40 ${
                selected
                  ? 'bg-ink/[0.08] text-ink'
                  : 'text-ink-soft hover:bg-ink/[0.04] hover:text-ink'
              }`}
            >
              <span>{protocolTabLabel(protocol)}</span>
              {activeWireProtocol === protocol ? (
                <span className="rounded bg-selected-ink/10 px-1 py-px text-[10px] text-selected-ink">
                  {zh ? '当前' : 'Active'}
                </span>
              ) : null}
              {hasInvalidDraft ? (
                <span
                  aria-label={zh ? 'JSON 有未修复错误' : 'Unresolved JSON error'}
                  className="h-1.5 w-1.5 rounded-full bg-danger"
                />
              ) : slotState.badge === 'disabled' ? (
                <span className="text-[10.5px] text-amber-ink">×</span>
              ) : count > 0 ? (
                <span className="font-mono text-[10.5px] tabular-nums text-ink-faint">{count}</span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* Slot provenance & quick layer actions */}
      <div
        data-native-tools-status-bar={selectedProtocol}
        className="flex flex-wrap items-center justify-between gap-2"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span
            data-native-tools-source={displayState.badge}
            className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-normal ${sourceBadgeClass(displayState.badge)}`}
          >
            {sourceBadgeLabel(displayState.badge, scope, zh)}
          </span>
          {displayState.shadowedBy !== undefined ? (
            <span className="text-[11.5px] text-amber-ink">
              {displayState.shadowedBy === 'recipe'
                ? (zh ? '当前由 Recipe 槽位生效' : 'Currently shadowed by recipe')
                : (zh ? '当前由覆写槽位生效' : 'Currently shadowed by override')}
            </span>
          ) : null}
          {activeWireProtocol !== undefined && activeWireProtocol !== selectedProtocol ? (
            <span className="text-[11.5px] text-ink-faint">
              {zh
                ? `仅当模型走 ${protocolTabLabel(selectedProtocol)} 协议时发送`
                : `Sent only when using ${protocolTabLabel(selectedProtocol)}`}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {!parts.explicitlyDisabled ? (
            <button
              type="button"
              data-native-tools-disable={selectedProtocol}
              onClick={() => { commitSlot(selectedProtocol, []); }}
              className="rounded-md px-2 py-1 text-[11.5px] text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40"
            >
              {zh ? '禁用此槽' : 'Disable slot'}
            </button>
          ) : null}
          {ownSlot !== undefined ? (
            <button
              type="button"
              data-native-tools-inherit={scope === 'model' ? selectedProtocol : undefined}
              data-native-tools-clear={scope === 'provider' ? selectedProtocol : undefined}
              onClick={() => { commitSlot(selectedProtocol, undefined); }}
              className="rounded-md px-2 py-1 text-[11.5px] text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40"
            >
              {scope === 'model'
                ? (zh ? '恢复继承' : 'Restore inherit')
                : (zh ? '清空此槽' : 'Clear slot')}
            </button>
          ) : null}
        </div>
      </div>

      {/* Inherited preview when model slot is unset but lower/higher layer supplies tools */}
      {scope === 'model' && ownSlot === undefined && inheritedParts !== null && !inheritedParts.explicitlyDisabled && inheritedParts.tools.length > 0 ? (
        <div
          data-native-tools-inherited-preview={selectedProtocol}
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline/80 bg-panel/50 px-3 py-2"
        >
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {(() => {
                const seen = new Map<string, number>();
                return inheritedParts.tools.map((decl) => {
                  const desc = describeDeclaration(decl);
                  const count = (seen.get(desc.title) ?? 0) + 1;
                  seen.set(desc.title, count);
                  return (
                    <span
                      key={`${desc.title}#${count}`}
                      className={`inline-flex items-center rounded bg-paper px-1.5 py-0.5 font-mono text-[11.5px] text-ink-soft ${desc.enabled ? '' : 'line-through opacity-60'}`}
                    >
                      {desc.title}
                    </span>
                  );
                });
              })()}
              {readSlotLocalPolicy(inheritedParts.meta) !== undefined ? (
                <span className="text-[11px] text-ink-faint">
                  · {readSlotLocalPolicy(inheritedParts.meta)}
                </span>
              ) : null}
            </div>
            {inheritedContainsRedacted ? (
              <p className="text-[11px] text-ink-faint" data-native-tools-inherited-redacted={selectedProtocol}>
                {zh
                  ? '含渠道已脱敏凭据：派生到模型时会自动剥离占位符，需在模型层单独填写或保持继承。'
                  : 'Contains redacted provider credentials: customizing strips placeholders so you can enter model-specific credentials or keep inheriting.'}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            data-native-tools-fork={selectedProtocol}
            onClick={() => {
              if (displayState.inheritedPreview !== undefined) {
                const { slot, strippedKeys } = stripRedactedCredentialsFromSlot(displayState.inheritedPreview);
                recordStrippedRedactedNotice(selectedProtocol, strippedKeys);
                commitSlot(selectedProtocol, slot);
              }
            }}
            className={`${SECONDARY_BUTTON} shrink-0 py-1 text-[11.5px]`}
          >
            {zh ? '基于此项自定义' : 'Customize for model'}
          </button>
        </div>
      ) : null}

      {scope === 'model' && ownSlot === undefined && inheritedParts !== null && inheritedParts.explicitlyDisabled ? (
        <p className="text-[12px] text-ink-faint" data-native-tools-inherited-disabled={selectedProtocol}>
          {zh
            ? '继承自渠道（渠道已显式禁用此协议槽）。点击上方模板可为此模型单独启用。'
            : 'Inherited from provider (explicitly disabled on provider). Click a template above to enable for this model.'}
        </p>
      ) : null}

      {redactedForkNotice !== undefined && redactedForkNotice.length > 0 ? (
        <div
          data-native-tools-redacted-fork-notice={selectedProtocol}
          className="rounded-lg border border-amber-rule/40 bg-amber-card/45 px-3 py-2 text-[11.5px] leading-5 text-amber-ink"
        >
          {zh
            ? `已从渠道基线剥离已脱敏凭据（${redactedForkNotice.join('、')}），未写入占位符。如需在模型层覆盖，请重新填写对应密钥，或点击「恢复继承」沿用渠道凭据。`
            : `Stripped redacted provider credentials (${redactedForkNotice.join(', ')}) when customizing for this model. Re-enter model credentials below or restore inherit to keep using the provider credentials.`}
        </div>
      ) : null}

      {/* Quick-insert templates (transparent protocol objects, never a whitelist) */}
      <div className="space-y-1.5" data-native-tools-templates={selectedProtocol}>
        <span className="block text-[11.5px] text-ink-faint">
          {zh ? '快速填入标准模板（填入后可自由编辑任意字段）' : 'Quick-insert standard templates (freely editable JSON)'}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {NATIVE_TOOL_TEMPLATES[selectedProtocol].map((template) => (
            <button
              key={template.key}
              type="button"
              data-native-tools-template={template.key}
              onClick={() => { appendDeclaration(template.declaration); }}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-hairline bg-paper px-2 font-mono text-[11.5px] text-ink-soft transition-colors hover:border-hairline-strong hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40"
            >
              <Icon name="plus" size={12} className="text-ink-faint" />
              <span>{template.label}</span>
            </button>
          ))}
          <button
            type="button"
            data-native-tools-add-custom={selectedProtocol}
            onClick={() => { appendDeclaration(defaultCustomDeclaration(selectedProtocol), true); }}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-dashed border-hairline-strong bg-transparent px-2 text-[11.5px] text-ink-soft transition-colors hover:border-ink-faint hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40"
          >
            <Icon name="code" size={12} className="text-ink-faint" />
            <span>{zh ? '自定义工具 JSON' : 'Custom tool JSON'}</span>
          </button>
        </div>
      </div>

      {/* Explicit disabled banner or editable tool items */}
      {parts.explicitlyDisabled ? (
        <div
          data-native-tools-disabled-notice={selectedProtocol}
          className="rounded-lg border border-amber-rule/40 bg-amber-card/50 px-3 py-2 text-[12px] text-amber-ink"
        >
          {scope === 'model'
            ? (zh
              ? '此模型已显式关闭该协议的原生工具（保存为 []），不会继承渠道设置。点击上方模板可重新启用，或点击「恢复继承」。'
              : 'Native tools are explicitly disabled for this model slot ([]), overriding any provider baseline. Click a template above to add tools or restore inherit.')
            : (zh
              ? '此渠道已显式禁用该协议的原生工具（保存为 []）。点击上方模板可重新添加，或点击「清空此槽」。'
              : 'Native tools are explicitly disabled for this provider slot ([]). Click a template above to add tools or clear slot.')}
        </div>
      ) : parts.tools.length > 0 ? (
        <ul className="divide-y divide-hairline rounded-lg border border-hairline bg-paper" data-native-tools-items={selectedProtocol}>
          {parts.tools.map((decl, index) => {
            const desc = describeDeclaration(decl);
            const itemKey = `${selectedProtocol}:${index}`;
            const isExpanded = expandedItems[itemKey] === true;
            const buffer = itemBuffers[itemKey];
            const itemJsonText = buffer !== undefined ? buffer.text : JSON.stringify(decl, null, 2);
            const itemError = buffer?.error ?? null;

            return (
              <li key={itemKey} data-native-tools-item={index} className="px-3 py-2">
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={desc.enabled}
                    aria-label={zh ? `启用 ${desc.title}` : `Enable ${desc.title}`}
                    data-native-tools-item-toggle={index}
                    onChange={(event) => {
                      const nextDecl: NativeToolDeclaration = structuredClone(decl);
                      if (event.target.checked) delete nextDecl.enabled;
                      else nextDecl.enabled = false;
                      updateToolAt(index, nextDecl);
                    }}
                    className="h-3.5 w-3.5 shrink-0 accent-selected-ink"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-1.5">
                      <span className={`truncate font-mono text-[12px] ${desc.enabled ? 'text-ink' : 'text-ink-faint line-through'}`}>
                        {desc.title}
                      </span>
                      {desc.detail !== undefined ? (
                        <span className="truncate text-[11px] text-ink-faint">{desc.detail}</span>
                      ) : null}
                      {!desc.enabled ? (
                        <span className="text-[10.5px] text-ink-faint">{zh ? '已停用' : 'Disabled'}</span>
                      ) : null}
                      {itemError !== null ? (
                        <span className="text-[10.5px] text-danger">{zh ? 'JSON 待修复' : 'JSON error'}</span>
                      ) : null}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-native-tools-item-edit={index}
                    aria-expanded={isExpanded}
                    onClick={() => {
                      setExpandedItems((prev) => ({ ...prev, [itemKey]: !isExpanded }));
                    }}
                    className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11.5px] text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink"
                  >
                    <span>{zh ? '编辑' : 'Edit'}</span>
                    <DisclosureChevron open={isExpanded} size={12} />
                  </button>
                  <button
                    type="button"
                    data-native-tools-item-remove={index}
                    aria-label={zh ? `删除 ${desc.title}` : `Remove ${desc.title}`}
                    onClick={() => { removeToolAt(index); }}
                    className="inline-flex h-6 w-6 items-center justify-center rounded text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-danger"
                  >
                    <Icon name="close" size={12} />
                  </button>
                </div>
                {isExpanded ? (
                  <div className="mt-2 space-y-1.5">
                    {valueContainsRedactedSentinel(decl) ? (
                      <p data-native-tools-item-redacted={index} className="text-[11px] leading-4 text-ink-soft">
                        {zh
                          ? `包含已脱敏凭据（${NATIVE_TOOL_REDACTED_SENTINEL}）：修改其他字段时保持占位符不变即可保留原密钥。`
                          : `Contains redacted credentials (${NATIVE_TOOL_REDACTED_SENTINEL}): keep placeholders unchanged while editing sibling fields to retain stored secrets.`}
                      </p>
                    ) : null}
                    <textarea
                      rows={4}
                      spellCheck={false}
                      data-native-tools-item-json={index}
                      aria-label={zh ? `${desc.title} 声明 JSON` : `${desc.title} declaration JSON`}
                      aria-invalid={itemError !== null}
                      value={itemJsonText}
                      onChange={(event) => { handleItemJsonChange(index, event.target.value); }}
                      onBlur={() => {
                        if (buffer !== undefined && buffer.error === null) {
                          setItemBuffers((prev) => {
                            const next = { ...prev };
                            delete next[itemKey];
                            return next;
                          });
                        }
                      }}
                      className={`${INPUT} h-auto py-1.5 font-mono text-[11.5px] leading-5 ${itemError !== null ? 'border-danger' : ''}`}
                    />
                    {itemError !== null ? (
                      <p role="alert" data-native-tools-item-error={index} className="text-[11.5px] leading-4 text-danger">
                        {itemError}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : ownSlot === undefined && displayState.badge === 'none' ? (
        <p className="text-[12px] text-ink-faint" data-native-tools-empty={selectedProtocol}>
          {scope === 'model'
            ? (zh ? '此协议槽未配置原生工具。可点上方模板快速添加，或在下方展开原始 JSON 自由填写。' : 'No native tools configured for this protocol slot. Insert a template above or open raw JSON below.')
            : (zh ? '尚未设置渠道基线。配置后，本渠道下未单独覆盖的模型会自动继承。' : 'No provider baseline set. Models on this provider inherit any slots configured here unless overridden.')}
        </p>
      ) : null}

      {/* Slot-level local_policy selector */}
      {ownSlot !== undefined && !parts.explicitlyDisabled ? (
        <div className="grid gap-2 sm:grid-cols-[10rem_minmax(0,1fr)] sm:items-center">
          <label htmlFor={`${idPrefix}-policy-${selectedProtocol}`} className={FORM_LABEL}>
            {zh ? '本地工具策略' : 'Local tool policy'}
          </label>
          <SettingsSelect<NativeToolLocalPolicy | 'default'>
            id={`${idPrefix}-policy-${selectedProtocol}`}
            variant="form"
            ariaLabel={zh ? '本地工具冲突策略 (local_policy)' : 'Local tool policy (local_policy)'}
            dataAttr="data-native-tools-local-policy"
            value={activePolicy ?? 'default'}
            disabled={disabled}
            choices={policyChoices}
            onChange={(next) => {
              const nextSlot = updateSlotMeta(ownSlot, (meta) => {
                delete meta.localPolicy;
                if (next === 'default') delete meta.local_policy;
                else meta.local_policy = next;
                return meta;
              });
              commitSlot(selectedProtocol, nextSlot);
            }}
          />
        </div>
      ) : null}

      {/* Slot advanced options (headers, include, conflict_names, request_config) & bidirectional raw JSON */}
      <div className="border-t border-hairline/70 pt-2">
        <button
          type="button"
          data-native-tools-slot-advanced-toggle={selectedProtocol}
          aria-expanded={isAdvancedOpen}
          onClick={() => {
            setSlotAdvancedOpen((prev) => ({ ...prev, [selectedProtocol]: !isAdvancedOpen }));
          }}
          className="inline-flex items-center gap-1.5 py-0.5 text-[12px] text-ink-soft transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40"
        >
          <DisclosureChevron open={isAdvancedOpen} size={12} />
          <span>{zh ? '槽位高级参数与原始 JSON' : 'Slot options & raw JSON'}</span>
          {rawError !== null || requestConfigError !== null ? (
            <span className="rounded bg-danger/10 px-1.5 py-px text-[10.5px] text-danger">
              {zh ? '待修复' : 'Error'}
            </span>
          ) : null}
        </button>

        {isAdvancedOpen ? (
          <div className="mt-3 space-y-3.5 pl-1" data-native-tools-slot-advanced={selectedProtocol}>
            {!parts.explicitlyDisabled ? (
              <>
                <div className="space-y-1">
                  <span className="block text-[12px] text-ink-soft">
                    {zh ? '冲突本地工具名（conflict_names）' : 'Conflict local tool names (conflict_names)'}
                  </span>
                  <ChipSelect
                    values={[...activeConflictNames]}
                    knownOptions={['WebSearch', 'FetchURL', 'Bash']}
                    onChange={(nextNames) => {
                      if (ownSlot === undefined && nextNames.length === 0) return;
                      const { baseSlot, strippedKeys } = resolveSlotBaseForMutation();
                      const baseNames = ownSlot === undefined ? readSlotConflictNames(readSlotParts(baseSlot).meta) : [];
                      const merged = ownSlot === undefined ? [...new Set([...baseNames, ...nextNames])] : nextNames;
                      const nextSlot = updateSlotMeta(baseSlot, (meta) => {
                        delete meta.conflictNames;
                        if (merged.length === 0) delete meta.conflict_names;
                        else meta.conflict_names = merged;
                        return meta;
                      });
                      recordStrippedRedactedNotice(selectedProtocol, strippedKeys);
                      commitSlot(selectedProtocol, nextSlot);
                    }}
                    ariaLabel={zh ? '冲突本地工具名' : 'Conflicting local tool names'}
                    addPlaceholder={zh ? '输入工具名按回车，如 WebSearch' : 'Type name and press Enter'}
                    removeLabel={(item) => (zh ? `移除 ${item}` : `Remove ${item}`)}
                  />
                </div>

                <div className="space-y-1">
                  <span className="block text-[12px] text-ink-soft">
                    {zh ? '响应展开字段（include）' : 'Response include fields (include)'}
                  </span>
                  <ChipSelect
                    values={[...activeInclude]}
                    knownOptions={
                      selectedProtocol === 'openai_responses'
                        ? ['web_search_call.action.sources', 'code_interpreter_call.outputs']
                        : []
                    }
                    onChange={(nextInclude) => {
                      if (ownSlot === undefined && nextInclude.length === 0) return;
                      const { baseSlot, strippedKeys } = resolveSlotBaseForMutation();
                      const baseInclude = ownSlot === undefined ? readSlotInclude(readSlotParts(baseSlot).meta) : [];
                      const merged = ownSlot === undefined ? [...new Set([...baseInclude, ...nextInclude])] : nextInclude;
                      const nextSlot = updateSlotMeta(baseSlot, (meta) => {
                        if (merged.length === 0) delete meta.include;
                        else meta.include = merged;
                        return meta;
                      });
                      recordStrippedRedactedNotice(selectedProtocol, strippedKeys);
                      commitSlot(selectedProtocol, nextSlot);
                    }}
                    ariaLabel={zh ? '响应 include 字段' : 'Response include fields'}
                    addPlaceholder={zh ? '如 web_search_call.action.sources' : 'e.g. web_search_call.action.sources'}
                    removeLabel={(item) => (zh ? `移除 ${item}` : `Remove ${item}`)}
                  />
                </div>

                {/* Custom request headers (e.g. anthropic-beta) */}
                <div className="space-y-1.5" data-native-tools-headers={selectedProtocol}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12px] text-ink-soft">
                      {zh ? '附带请求头（headers）' : 'Extra headers (headers)'}
                    </span>
                    <button
                      type="button"
                      data-native-tools-add-header={selectedProtocol}
                      onClick={() => {
                        setHeaderDraftRows((prev) => ({
                          ...prev,
                          [selectedProtocol]: [
                            ...(prev[selectedProtocol] ?? committedHeaderRows),
                            {
                              id: `draft:${++headerDraftRowSeq}`,
                              name: selectedProtocol === 'anthropic' && visibleHeaderRows.length === 0 ? 'anthropic-beta' : '',
                              value: '',
                            },
                          ],
                        }));
                      }}
                      className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11.5px] text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink"
                    >
                      <Icon name="plus" size={12} />
                      <span>{zh ? '添加请求头' : 'Add header'}</span>
                    </button>
                  </div>
                  {visibleHeaderRows.length > 0 ? (
                    <div className="space-y-1.5">
                      {visibleHeaderRows.map((row, rowIndex) => {
                        const rowRedacted =
                          (row.originallyRedacted === true && (row.value === '' || isNativeToolRedactedValue(row.value)))
                          || isNativeToolRedactedValue(row.value);
                        const sensitiveName = isSensitiveNativeToolKey(row.name);
                        return (
                          <div key={row.id} className="space-y-1">
                            <div className="grid gap-1.5 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_auto]">
                              <input
                                type="text"
                                spellCheck={false}
                                value={row.name}
                                aria-label={zh ? `请求头名称 ${rowIndex + 1}` : `Header name ${rowIndex + 1}`}
                                placeholder="anthropic-beta"
                                onChange={(event) => {
                                  handleHeaderRowsChange(
                                    visibleHeaderRows.map((entry) =>
                                      entry.id === row.id
                                        ? { ...entry, name: event.target.value, originallyRedacted: false }
                                        : entry,
                                    ),
                                  );
                                }}
                                className={`${SMALL_INPUT} font-mono`}
                              />
                              <input
                                type="text"
                                spellCheck={false}
                                value={row.value}
                                aria-label={zh ? `请求头值 ${rowIndex + 1}` : `Header value ${rowIndex + 1}`}
                                placeholder={
                                  rowRedacted
                                    ? (zh ? `${NATIVE_TOOL_REDACTED_SENTINEL}（留空或保持不变则保留原密钥）` : `${NATIVE_TOOL_REDACTED_SENTINEL} (keep or leave blank to retain)`)
                                    : sensitiveName
                                      ? (zh ? '输入密钥值' : 'Enter credential value')
                                      : 'code-execution-2025-05-22'
                                }
                                onChange={(event) => {
                                  handleHeaderRowsChange(
                                    visibleHeaderRows.map((entry) =>
                                      entry.id === row.id ? { ...entry, value: event.target.value } : entry,
                                    ),
                                  );
                                }}
                                className={`${SMALL_INPUT} font-mono`}
                              />
                              <button
                                type="button"
                                aria-label={zh ? `移除请求头 ${row.name || rowIndex + 1}` : `Remove header ${row.name || rowIndex + 1}`}
                                onClick={() => {
                                  handleHeaderRowsChange(visibleHeaderRows.filter((entry) => entry.id !== row.id));
                                }}
                                className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-hairline bg-paper text-ink-faint transition-colors hover:text-danger"
                              >
                                <Icon name="close" size={12} />
                              </button>
                            </div>
                            {rowRedacted ? (
                              <p data-native-tools-header-redacted={row.name} className="text-[11px] leading-4 text-ink-faint">
                                {zh
                                  ? '已脱敏保存，留空或保持不变则保留原密钥；点击右侧 × 可删除该请求头。'
                                  : 'Saved redacted — leave blank or keep unchanged to retain the stored secret; click × to remove.'}
                              </p>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </div>

                {/* request_config JSON */}
                <label className="block space-y-1">
                  <span className="block text-[12px] text-ink-soft">
                    {zh ? '上游请求配置（request_config JSON）' : 'Upstream request config (request_config JSON)'}
                  </span>
                  <textarea
                    rows={3}
                    spellCheck={false}
                    data-native-tools-request-config={selectedProtocol}
                    aria-invalid={requestConfigError !== null}
                    placeholder={selectedProtocol === 'google-genai' ? '{"responseModalities": ["TEXT", "IMAGE"]}' : '{}'}
                    value={requestConfigText}
                    onChange={(event) => { handleRequestConfigChange(event.target.value); }}
                    onBlur={() => {
                      if (requestConfigBuffer !== undefined && requestConfigBuffer.error === null) {
                        setRequestConfigBuffers((prev) => {
                          const next = { ...prev };
                          delete next[selectedProtocol];
                          return next;
                        });
                      }
                    }}
                    className={`${INPUT} h-auto py-1.5 font-mono text-[11.5px] leading-5 ${requestConfigError !== null ? 'border-danger' : ''}`}
                  />
                  {requestConfigError !== null ? (
                    <p role="alert" data-native-tools-request-config-error={selectedProtocol} className="text-[11.5px] leading-4 text-danger">
                      {requestConfigError}
                    </p>
                  ) : null}
                </label>
              </>
            ) : null}

            {/* Bidirectional Raw Slot JSON editor with strict local error isolation */}
            <label className="block space-y-1">
              <span className="block text-[12px] text-ink-soft">
                {zh ? `原始槽位 JSON（${selectedProtocol}）` : `Raw slot JSON (${selectedProtocol})`}
              </span>
              <textarea
                rows={6}
                spellCheck={false}
                data-native-tools-raw-json={selectedProtocol}
                aria-invalid={rawError !== null}
                placeholder={
                  selectedProtocol === 'google-genai'
                    ? '[{"googleSearch": {}}]'
                    : selectedProtocol === 'anthropic'
                      ? '[{"type": "web_search_20250305", "name": "web_search"}]'
                      : '[{"type": "web_search"}]'
                }
                value={rawText}
                onChange={(event) => { handleRawJsonChange(event.target.value); }}
                onBlur={() => {
                  if (rawBuffer !== undefined && rawBuffer.error === null) {
                    setRawBuffers((prev) => {
                      const next = { ...prev };
                      delete next[selectedProtocol];
                      return next;
                    });
                  }
                }}
                className={`${INPUT} h-auto py-1.5 font-mono text-[11.5px] leading-5 ${rawError !== null ? 'border-danger' : ''}`}
              />
              {rawError !== null ? (
                <p role="alert" data-native-tools-slot-error={selectedProtocol} className="text-[11.5px] leading-4 text-danger">
                  {rawError}
                </p>
              ) : null}
            </label>
          </div>
        ) : null}
      </div>

      {/* Shared replay_scope_headers */}
      <div className="border-t border-hairline/70 pt-2" data-native-tools-replay-headers>
        <button
          type="button"
          data-native-tools-replay-headers-toggle
          aria-expanded={replayHeadersOpen}
          onClick={() => { setReplayHeadersOpen((open) => !open); }}
          className="inline-flex items-center gap-1.5 py-0.5 text-[12px] text-ink-soft transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40"
        >
          <DisclosureChevron open={replayHeadersOpen} size={12} />
          <span>
            {zh
              ? `回放隔离请求头（replay_scope_headers${replayScopeHeaders.length > 0 ? ` · ${replayScopeHeaders.length}` : ''}）`
              : `Replay scope headers (${replayScopeHeaders.length > 0 ? replayScopeHeaders.length : 'default'})`}
          </span>
        </button>
        {replayHeadersOpen ? (
          <div className="pt-2 pl-1">
            <ChipSelect
              values={[...replayScopeHeaders]}
              knownOptions={[...DEFAULT_REPLAY_SCOPE_HEADERS]}
              onChange={(nextHeaders) => { onChange(updateReplayScopeHeaders(value, nextHeaders)); }}
              ariaLabel={zh ? '回放隔离请求头' : 'Replay scope headers'}
              addPlaceholder={DEFAULT_REPLAY_SCOPE_HEADERS[0]}
              removeLabel={(item) => (zh ? `移除 ${item}` : `Remove ${item}`)}
            />
          </div>
        ) : null}
      </div>
    </fieldset>
  );
}
