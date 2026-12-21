import { useNavigate } from 'react-router-dom';

import {
  applyWorkbenchSlotPrefs,
  resolvePluginLocalizedText,
  selectConversationDecorationSlots,
  selectEmptyStateHeroSlots,
  selectHeaderAccessorySlots,
  selectMessageFooterSlots,
  selectSidebarWidgetSlots,
  workbenchSlotKey,
} from '@kiki/session-core';

import { useI18n } from '../../i18n';
import { useLayoutPreferences } from '../../lib/layoutHooks';
import { usePluginGuiSlots } from './PluginComposerSlots';

function toneClass(tone: 'neutral' | 'accent' | 'warning' | undefined): string {
  switch (tone) {
    case 'accent':
      return 'border-selected-ink/30 bg-accent-soft text-accent-ink';
    case 'warning':
      return 'border-amber-rule bg-amber-card text-amber-ink';
    default:
      return 'border-hairline bg-panel/80 text-ink-soft';
  }
}

export function EmptyStateHeroSlots({
  onSelectPrompt,
}: {
  readonly onSelectPrompt?: (text: string) => void;
}) {
  const { locale } = useI18n();
  const navigate = useNavigate();
  const layoutPrefs = useLayoutPreferences();
  const { slots } = usePluginGuiSlots({});
  const items = applyWorkbenchSlotPrefs(
    selectEmptyStateHeroSlots(slots),
    layoutPrefs.workbenchSlots,
  );
  if (items.length === 0) return null;

  return (
    <div className="mt-4 flex w-full max-w-[560px] flex-col gap-2" data-kiki-slot="empty-state-hero">
      {items.map((slot) => {
        const key = workbenchSlotKey(slot);
        const title = resolvePluginLocalizedText(slot.title, locale);
        const subtitle = slot.subtitle === undefined ? undefined : resolvePluginLocalizedText(slot.subtitle, locale);
        const insertPrompt = slot.action?.kind === 'insert_prompt' ? slot.action.text : undefined;
        const targetPanelId =
          slot.panelId ?? (slot.action?.kind === 'open_plugin_panel' ? slot.action.panelId : undefined);
        return (
          <div
            key={key}
            data-plugin-slot={key}
            className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-left ${toneClass(slot.tone)}`}
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <p className="text-[13px] font-medium text-ink">{title}</p>
                {slot.badgeText !== undefined ? (
                  <span className="rounded bg-canvas px-1.5 py-0.5 text-[11px] text-ink-soft">{slot.badgeText}</span>
                ) : null}
              </div>
              {subtitle !== undefined ? (
                <p className="mt-0.5 text-[12px] text-ink-soft">{subtitle}</p>
              ) : null}
            </div>
            {insertPrompt !== undefined && onSelectPrompt !== undefined ? (
              <button
                type="button"
                onClick={() => { onSelectPrompt(insertPrompt); }}
                className="rounded-md border border-hairline bg-paper px-2.5 py-1 text-[12px] text-ink hover:bg-canvas"
              >
                {slot.badgeText ?? title}
              </button>
            ) : targetPanelId !== undefined ? (
              <button
                type="button"
                onClick={() => { void navigate(`/plugins/${encodeURIComponent(slot.pluginId)}/panels/${encodeURIComponent(targetPanelId)}`); }}
                className="rounded-md border border-hairline bg-paper px-2.5 py-1 text-[12px] text-ink hover:bg-canvas"
              >
                {slot.badgeText ?? title}
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function HeaderAccessorySlots({
  dock,
  sessionId,
  workspaceId,
}: {
  readonly dock?: 'left' | 'right';
  readonly sessionId?: string;
  readonly workspaceId?: string;
}) {
  const { locale } = useI18n();
  const navigate = useNavigate();
  const layoutPrefs = useLayoutPreferences();
  const { slots } = usePluginGuiSlots({ sessionId, workspaceId });
  const items = applyWorkbenchSlotPrefs(
    selectHeaderAccessorySlots(slots),
    layoutPrefs.workbenchSlots,
    dock,
  );
  if (items.length === 0) return null;

  return (
    <div className="flex shrink-0 items-center gap-1" data-kiki-slot={`header-accessory-${dock ?? 'all'}`}>
      {items.map((slot) => {
        const key = workbenchSlotKey(slot);
        const label = resolvePluginLocalizedText(slot.label, locale);
        const text = slot.badgeText ?? label;
        const targetPanelId =
          slot.panelId ?? (slot.action?.kind === 'open_plugin_panel' ? slot.action.panelId : undefined);
        const cls = `inline-flex h-6 items-center rounded-md border px-2 text-[11.5px] leading-none ${toneClass(slot.tone)}`;
        if (targetPanelId !== undefined) {
          return (
            <button
              key={key}
              type="button"
              data-plugin-slot={key}
              onClick={() => { void navigate(`/plugins/${encodeURIComponent(slot.pluginId)}/panels/${encodeURIComponent(targetPanelId)}`); }}
              className={`${cls} transition-opacity hover:opacity-85`}
            >
              {text}
            </button>
          );
        }
        return (
          <span key={key} data-plugin-slot={key} className={cls}>
            {text}
          </span>
        );
      })}
    </div>
  );
}

export function SidebarWidgetSlots({
  dock,
  sessionId,
  workspaceId,
  enabled = true,
}: {
  readonly dock?: 'top' | 'bottom';
  readonly sessionId?: string;
  readonly workspaceId?: string;
  readonly enabled?: boolean;
}) {
  const { locale } = useI18n();
  const navigate = useNavigate();
  const layoutPrefs = useLayoutPreferences();
  const { slots } = usePluginGuiSlots({ sessionId, workspaceId, enabled });
  if (!enabled) return null;
  const items = applyWorkbenchSlotPrefs(
    selectSidebarWidgetSlots(slots),
    layoutPrefs.workbenchSlots,
    dock,
  );
  if (items.length === 0) return null;

  return (
    <div className="space-y-1.5 px-2.5 py-1.5" data-kiki-slot={`sidebar-widget-${dock ?? 'all'}`}>
      {items.map((slot) => {
        const key = workbenchSlotKey(slot);
        const title = resolvePluginLocalizedText(slot.title, locale);
        const body = slot.body === undefined ? undefined : resolvePluginLocalizedText(slot.body, locale);
        const targetPanelId =
          slot.panelId ?? (slot.action?.kind === 'open_plugin_panel' ? slot.action.panelId : undefined);
        return (
          <div
            key={key}
            data-plugin-slot={key}
            className="rounded-lg border border-hairline bg-panel/75 px-2.5 py-2 text-[12px]"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-medium text-ink">{title}</span>
              {targetPanelId !== undefined ? (
                <button
                  type="button"
                  onClick={() => { void navigate(`/plugins/${encodeURIComponent(slot.pluginId)}/panels/${encodeURIComponent(targetPanelId)}`); }}
                  className="shrink-0 text-[11px] text-accent-ink hover:underline"
                >
                  {slot.badgeText ?? 'Open'}
                </button>
              ) : null}
            </div>
            {body !== undefined ? (
              <p className="mt-0.5 line-clamp-2 text-[11.5px] text-ink-soft">{body}</p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function ConversationDecorationSlots({
  dock,
  sessionId,
  workspaceId,
}: {
  readonly dock: 'top' | 'bottom';
  readonly sessionId?: string;
  readonly workspaceId?: string;
}) {
  const { locale } = useI18n();
  const layoutPrefs = useLayoutPreferences();
  const { slots } = usePluginGuiSlots({ sessionId, workspaceId });
  const items = applyWorkbenchSlotPrefs(
    selectConversationDecorationSlots(slots),
    layoutPrefs.workbenchSlots,
    dock,
  );
  if (items.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5 px-4 py-1" data-kiki-slot={`conversation-decoration-${dock}`}>
      {items.map((slot) => {
        const key = workbenchSlotKey(slot);
        const title = slot.title === undefined ? undefined : resolvePluginLocalizedText(slot.title, locale);
        const text = slot.text === undefined ? (title ?? slot.badgeText ?? slot.id) : resolvePluginLocalizedText(slot.text, locale);
        return (
          <div
            key={key}
            data-plugin-slot={key}
            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] ${toneClass(slot.tone)}`}
          >
            <span>{text}</span>
          </div>
        );
      })}
    </div>
  );
}

export function MessageFooterSlots({
  role,
  sessionId,
  workspaceId,
}: {
  readonly role: 'user' | 'assistant';
  readonly sessionId?: string;
  readonly workspaceId?: string;
}) {
  const { locale } = useI18n();
  const navigate = useNavigate();
  const layoutPrefs = useLayoutPreferences();
  const { slots } = usePluginGuiSlots({ sessionId, workspaceId });
  const items = applyWorkbenchSlotPrefs(
    selectMessageFooterSlots(slots, role),
    layoutPrefs.workbenchSlots,
  );
  if (items.length === 0) return null;

  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5" data-kiki-slot="message-footer">
      {items.map((slot) => {
        const key = workbenchSlotKey(slot);
        const label = resolvePluginLocalizedText(slot.label, locale);
        const text = slot.badgeText ?? label;
        const targetPanelId =
          slot.panelId ?? (slot.action?.kind === 'open_plugin_panel' ? slot.action.panelId : undefined);
        if (targetPanelId !== undefined) {
          return (
            <button
              key={key}
              type="button"
              data-plugin-slot={key}
              onClick={() => { void navigate(`/plugins/${encodeURIComponent(slot.pluginId)}/panels/${encodeURIComponent(targetPanelId)}`); }}
              className="rounded border border-hairline bg-paper px-1.5 py-0.5 text-[11px] text-ink-soft hover:text-ink"
            >
              {text}
            </button>
          );
        }
        return (
          <span
            key={key}
            data-plugin-slot={key}
            className="rounded border border-hairline bg-paper/70 px-1.5 py-0.5 text-[11px] text-ink-faint"
          >
            {text}
          </span>
        );
      })}
    </div>
  );
}
