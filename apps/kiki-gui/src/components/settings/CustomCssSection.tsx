import { useRef, useState, useSyncExternalStore } from 'react';

import { useHost } from '../../host';
import { useI18n } from '../../i18n';
import {
  addCustomCssSnippet,
  customCssSnapshot,
  enterSafeAppearanceMode,
  isSafeAppearanceMode,
  removeCustomCssSnippet,
  subscribeCustomCss,
  subscribeSafeAppearanceMode,
  updateCustomCssSnippet,
  type CustomCssSnippet,
} from '../../lib/skins';
import { FeedbackLine, Hint, Toggle, type Feedback } from '../controls';
import { Icon } from '../icons';
import { DANGER_GHOST_BUTTON, INPUT, SECONDARY_BUTTON } from '../ui';

const EMPTY_SNIPPETS: readonly CustomCssSnippet[] = [];

const PART_CHIPS = [
  '[data-kiki-part="app-rail"]',
  '[data-kiki-part="sidebar"]',
  '[data-kiki-part="stage"]',
  '[data-kiki-part="header"]',
  '[data-kiki-part="conversation"]',
  '[data-kiki-part="message"]',
  '[data-kiki-part="composer"]',
  '[data-kiki-part="inspector"]',
  '[data-kiki-part="settings"]',
] as const;

export function CustomCssSection() {
  const { t } = useI18n();
  const host = useHost();
  const snippets = useSyncExternalStore(
    subscribeCustomCss,
    customCssSnapshot,
    () => EMPTY_SNIPPETS,
  );
  const safeMode = useSyncExternalStore(
    subscribeSafeAppearanceMode,
    isSafeAppearanceMode,
    () => false,
  );
  const [selectedId, setSelectedId] = useState<string | null>(() => snippets[0]?.id ?? null);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const activeSnippet = snippets.find((item) => item.id === selectedId) ?? snippets[0] ?? null;

  const createSnippet = () => {
    const created = addCustomCssSnippet({
      name: t('st.customCss.newName', { count: snippets.length + 1 }),
      css: ':root {\n  /* --color-accent: #2563eb; */\n}\n',
      enabled: true,
    });
    setSelectedId(created.id);
    setFeedback(null);
  };

  const handleImportFile = async (file: File) => {
    try {
      const css = await file.text();
      const baseName = file.name.replace(/\.css$/i, '') || 'Imported CSS';
      const created = addCustomCssSnippet({ name: baseName, css, enabled: true });
      setSelectedId(created.id);
      setFeedback({ tone: 'success', text: t('st.customCss.imported', { name: created.name }) });
    } catch (error) {
      setFeedback({
        tone: 'error',
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleExportSnippet = async (snippet: CustomCssSnippet) => {
    const slug = snippet.name.toLowerCase().replaceAll(/[^a-z0-9_-]+/g, '-').replaceAll(/^-+|-+$/g, '') || 'custom';
    const filename = `${slug}.css`;
    const blob = new Blob([snippet.css], { type: 'text/css; charset=utf-8' });
    try {
      const saved = await host.saveBlob?.(blob, filename);
      if (saved === false) return;
      if (host.saveBlob === undefined) {
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        anchor.click();
        URL.revokeObjectURL(url);
      }
      setFeedback({ tone: 'success', text: t('st.customCss.exported', { file: filename }) });
    } catch (error) {
      setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  };

  const appendSelector = (selector: string) => {
    if (activeSnippet === null) {
      const created = addCustomCssSnippet({
        name: t('st.customCss.newName', { count: snippets.length + 1 }),
        css: `${selector} {\n  \n}\n`,
        enabled: true,
      });
      setSelectedId(created.id);
      return;
    }
    const prefix = activeSnippet.css.endsWith('\n') || activeSnippet.css.length === 0 ? '' : '\n';
    updateCustomCssSnippet(activeSnippet.id, {
      css: `${activeSnippet.css}${prefix}${selector} {\n  \n}\n`,
    });
  };

  return (
    <div className="space-y-4" data-custom-css-section="">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Hint>{t('st.customCss.hint')}</Hint>
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            accept=".css,text/css"
            className="sr-only"
            tabIndex={-1}
            aria-hidden
            data-custom-css-file=""
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file !== undefined) void handleImportFile(file);
            }}
          />
          <button
            type="button"
            className={`${SECONDARY_BUTTON} inline-flex items-center gap-1.5 whitespace-nowrap`}
            data-custom-css-add=""
            onClick={createSnippet}
          >
            <Icon name="plus" size={14} />
            {t('st.customCss.add')}
          </button>
          <button
            type="button"
            className={SECONDARY_BUTTON}
            data-custom-css-import=""
            onClick={() => { fileInputRef.current?.click(); }}
          >
            {t('st.customCss.import')}
          </button>
          {!safeMode ? (
            <button
              type="button"
              className={SECONDARY_BUTTON}
              data-custom-css-safe-mode=""
              onClick={() => { enterSafeAppearanceMode(); }}
            >
              {t('st.safeMode.enter')}
            </button>
          ) : null}
        </div>
      </div>

      <FeedbackLine feedback={feedback} />

      {snippets.length === 0 ? (
        <p className="text-[13px] text-ink-soft" data-custom-css-empty="">
          {t('st.customCss.empty')}
        </p>
      ) : (
        <div className="grid gap-3 md:grid-cols-[minmax(0,13rem)_minmax(0,1fr)]">
          <ul className="space-y-1" data-custom-css-list="">
            {snippets.map((snippet) => {
              const selected = activeSnippet?.id === snippet.id;
              return (
                <li
                  key={snippet.id}
                  data-custom-css-item={snippet.id}
                  className={`flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 ${
                    selected ? 'bg-panel ring-1 ring-hairline' : 'hover:bg-ink/[0.03]'
                  }`}
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 truncate text-left text-[13px] text-ink"
                    onClick={() => { setSelectedId(snippet.id); }}
                  >
                    {snippet.name}
                  </button>
                  <Toggle
                    label={snippet.name}
                    layout="bare"
                    dataAttr={`data-custom-css-toggle-${snippet.id}`}
                    checked={snippet.enabled}
                    onChange={(enabled) => { updateCustomCssSnippet(snippet.id, { enabled }); }}
                  />
                </li>
              );
            })}
          </ul>

          {activeSnippet !== null ? (
            <div className="space-y-2.5 rounded-lg border border-hairline bg-paper p-3" data-custom-css-editor="">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  aria-label={t('st.customCss.nameLabel')}
                  value={activeSnippet.name}
                  data-custom-css-name=""
                  onChange={(event) => {
                    updateCustomCssSnippet(activeSnippet.id, { name: event.target.value });
                  }}
                  className={`${INPUT} max-w-[240px] flex-1`}
                />
                <button
                  type="button"
                  className={SECONDARY_BUTTON}
                  data-custom-css-export=""
                  onClick={() => void handleExportSnippet(activeSnippet)}
                >
                  {t('st.customCss.export')}
                </button>
                <button
                  type="button"
                  className={DANGER_GHOST_BUTTON}
                  data-custom-css-delete=""
                  onClick={() => {
                    removeCustomCssSnippet(activeSnippet.id);
                    setSelectedId(null);
                  }}
                >
                  {t('st.customCss.delete')}
                </button>
              </div>
              <textarea
                rows={8}
                spellCheck={false}
                aria-label={t('st.customCss.codeLabel')}
                value={activeSnippet.css}
                data-custom-css-textarea=""
                onChange={(event) => {
                  updateCustomCssSnippet(activeSnippet.id, { css: event.target.value });
                }}
                placeholder=":root { --color-accent: #2563eb; }"
                className="w-full rounded-md border border-hairline bg-canvas p-2.5 font-mono text-[12.5px] leading-5 text-ink focus:border-selected-ink focus:outline-none"
              />
              <div className="space-y-1">
                <span className="text-[11.5px] text-ink-faint">{t('st.customCss.selectorsHint')}</span>
                <div className="flex flex-wrap gap-1">
                  {PART_CHIPS.map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      onClick={() => { appendSelector(chip); }}
                      className="rounded border border-hairline bg-canvas px-1.5 py-0.5 font-mono text-[11px] text-ink-soft hover:border-hairline-strong hover:text-ink"
                    >
                      {chip}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      )}

      <p className="text-[12px] text-ink-faint">{t('st.safeMode.shortcutHint')}</p>
    </div>
  );
}
