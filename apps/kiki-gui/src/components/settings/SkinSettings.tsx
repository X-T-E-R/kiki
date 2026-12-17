/**
 * Skin picker and skin-file tools for Settings → Appearance.
 *
 * Everything here applies the moment it is chosen: a skin is reversible in one
 * click and the whole app is its own preview, so there is no draft to save.
 */

import { useMemo, useRef, useState, useSyncExternalStore } from 'react';

import type { SkinFile } from '@kiki/protocol';

import { useHost } from '../../host';
import { useI18n } from '../../i18n';
import {
  BUILTIN_SKINS,
  DEFAULT_SKIN_ID,
  buildSkinExport,
  builtinSkinNameKey,
  findBuiltinSkin,
  declaredVariants,
  getUserSkinsDirectory,
  packSkinOf,
  resolveSkin,
  skinPrefsServerSnapshot,
  skinPrefsSnapshot,
  subscribeSkinPrefs,
  writeSkinPrefs,
} from '../../lib/skins';
import { AppearanceApiError, installSingleSkin } from '../../lib/skins/packsApi';
import { useAppearancePacks, useServerEndpoint } from '../../lib/skins/useAppearancePacks';
import { useUserSkins } from '../../lib/skins/useUserSkins';
import type { ResolvedTheme } from '../../lib/theme';
import { ConfirmDialog } from '../ConfirmDialog';
import { FeedbackLine, Hint, type Feedback } from '../controls';
import { INPUT, SECONDARY_BUTTON } from '../ui';
import { AdvancedDetails } from './fields';

export function useSkinPrefs() {
  return useSyncExternalStore(subscribeSkinPrefs, skinPrefsSnapshot, skinPrefsServerSnapshot);
}

/** Empty user variants preview the default, not the currently selected skin. */
export const PAPER_SWATCH = {
  light: findBuiltinSkin(DEFAULT_SKIN_ID)!.variants.light!.colors!,
  dark: findBuiltinSkin(DEFAULT_SKIN_ID)!.variants.dark!.colors!,
};

/** A swatch rendered from the skin's own tokens, so it cannot lie. */
function SkinSwatch({ skin, theme }: { skin: SkinFile; theme: ResolvedTheme }) {
  const variant = skin.variants[theme] ?? skin.variants[declaredVariants(skin)[0] ?? 'light'];
  // The default skin, and a variant that sets no colors (it shows the base
  // palette), both paint Paper's own cells.
  const colors = skin.id === DEFAULT_SKIN_ID || (variant !== undefined && variant.colors === undefined) ? PAPER_SWATCH[theme] : variant?.colors ?? {};
  const cells = [colors.canvas, colors.paper, colors.panel, colors.accent].map((value) => value ?? 'transparent');
  return (
    <span aria-hidden className="flex h-9 shrink-0 self-center overflow-hidden rounded-[6px] ring-1 ring-hairline">
      {cells.map((color, index) => (
        <span key={index} className="h-full w-5" style={{ backgroundColor: color }} />
      ))}
    </span>
  );
}

export function SkinPicker({ theme, labelledBy }: { theme: ResolvedTheme; labelledBy: string }) {
  const { t } = useI18n();
  const userSkins = useUserSkins({ allDetails: true });
  const stored = useSkinPrefs();
  const packs = useAppearancePacks({ allDetails: true });
  // Built-ins first, then the themes folder, plugin themes, and pack colors.
  // A pack is only listed here for its colors; "Use pack" on the packs card
  // is what also sets its background.
  const options = useMemo(() => [
    ...BUILTIN_SKINS.map((skin) => ({ skin, source: 'builtin' as const })),
    ...userSkins.data.skins.map((skin) => ({ skin, source: 'user' as const })),
    ...packs.data.packs
      .map((entry) => packSkinOf(entry.pack))
      .filter((skin): skin is SkinFile => skin !== null)
      .map((skin) => ({ skin, source: 'pack' as const })),
  ], [userSkins.data.skins, packs.data.packs]);
  const originLabel = (source: 'builtin' | 'user' | 'pack', id: string | undefined) => {
    if (source === 'builtin') return t('st.skin.builtin');
    if (source === 'pack') return t('st.skin.pack');
    const plugin = id === undefined ? undefined : userSkins.data.plugins[id];
    return plugin !== undefined ? t('st.skin.plugin', { plugin: plugin.id }) : t('st.skin.user');
  };

  const activeSkin = resolveSkin(stored.selection);
  const activeVariants = activeSkin === null ? [] : declaredVariants(activeSkin);
  const singleVariantNotice = activeVariants.length === 1 && activeVariants[0] !== theme
    ? t(activeVariants[0] === 'dark' ? 'st.skin.activeDarkOnlyNotice' : 'st.skin.activeLightOnlyNotice')
    : null;

  return (
    <div className="space-y-2">
      {/* A tile is a choice, not a document: swatch and name carry it. */}
      <ul className="grid gap-1 sm:grid-cols-2" aria-labelledby={labelledBy}>
        {options.map(({ skin, source }) => {
          const selected = stored.selection.source === source && stored.selection.id === skin.id;
          const variants = declaredVariants(skin);
          const only = variants.length === 1 ? t(variants[0] === 'dark' ? 'st.skin.darkOnly' : 'st.skin.lightOnly') : null;
          // Built-ins speak the UI language; a user skin shows its author's text.
          const nameKey = source === 'builtin' ? builtinSkinNameKey(skin.id) : undefined;
          return (
            <li key={`${source}:${skin.id}`} className="flex">
              <button
                type="button"
                aria-pressed={selected}
                data-skin-choice={skin.id}
                onClick={() => { writeSkinPrefs({ selection: { source, id: skin.id ?? '' } }); }}
                className={`flex w-full items-center gap-3 rounded-[10px] px-3 py-2.5 text-left transition-colors ${
                  selected
                    ? 'bg-panel shadow-[var(--kiki-sheet-shadow)]'
                    : 'hover:bg-ink/[0.04]'
                }`}
              >
                <SkinSwatch skin={skin} theme={theme} />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-baseline gap-x-1.5">
                    <span className={`text-[13px] text-ink`}>{nameKey !== undefined ? t(nameKey) : skin.name}</span>
                    <span className="text-[12px] text-ink-faint">
                      {originLabel(source, skin.id)}
                      {only !== null ? ` · ${only}` : ''}
                    </span>
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {singleVariantNotice !== null ? <p role="status" className="text-[12px] text-ink-soft">{singleVariantNotice}</p> : null}
      {stored.selection.source !== 'builtin' && activeSkin === null && !userSkins.isLoading && !packs.isLoading ? (
        <p role="status" className="text-[12px] text-amber-ink">{t('st.skin.missing')}</p>
      ) : null}
    </div>
  );
}

/** The themes folder a user skin is read from, plus export of the current look. */
export function SkinFiles() {
  const { t, tp } = useI18n();
  const host = useHost();
  const endpoint = useServerEndpoint();
  const userSkins = useUserSkins({ allDetails: true });
  const stored = useSkinPrefs();
  const [exportName, setExportName] = useState('');
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [importing, setImporting] = useState(false);
  const [pendingReplace, setPendingReplace] = useState<{ skin: unknown; id: string; filename?: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const directory = userSkins.data.directory ?? getUserSkinsDirectory();

  const importSkin = async (rawSkin: unknown, replace: boolean, filename?: string) => {
    setImporting(true);
    setFeedback(null);
    try {
      const result = await installSingleSkin(endpoint, rawSkin, replace, filename);
      userSkins.refetch();
      writeSkinPrefs({ selection: { source: 'user', id: result.skin.id } });
      setFeedback({
        tone: 'success',
        text: t(result.replaced ? 'st.skin.replaced' : 'st.skin.imported', { name: result.skin.name }),
      });
    } catch (error) {
      if (error instanceof AppearanceApiError && error.code === 40919) {
        const id = /"([^"]+)"/.exec(error.message)?.[1] ?? '';
        setPendingReplace({ skin: rawSkin, id, filename });
        return;
      }
      setFeedback({
        tone: 'error',
        text: t('st.skin.importFailed', { reason: error instanceof Error ? error.message : String(error) }),
      });
    } finally {
      setImporting(false);
    }
  };

  const handleFileChange = async (file: File) => {
    try {
      const parsed: unknown = JSON.parse(await file.text());
      await importSkin(parsed, false, file.name);
    } catch (error) {
      setFeedback({
        tone: 'error',
        text: t('st.skin.importFailed', { reason: error instanceof Error ? error.message : String(error) }),
      });
    }
  };

  const exportSkin = async () => {
    const { filename, json } = buildSkinExport(stored, exportName);
    const blob = new Blob([json], { type: 'application/json' });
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
      setFeedback({ tone: 'success', text: t('st.skin.exportDone', { file: filename }) });
    } catch {
      setFeedback({ tone: 'error', text: t('st.skin.exportFailed') });
    }
  };

  return (
    <div className="space-y-5" data-skin-files>
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[13px] font-normal text-ink">{t('st.skin.folder')}</span>
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="sr-only"
              tabIndex={-1}
              aria-hidden
              data-skin-json-file=""
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file !== undefined) void handleFileChange(file);
              }}
            />
            <button
              type="button"
              className={SECONDARY_BUTTON}
              disabled={importing}
              data-skin-json-import=""
              onClick={() => { fileInputRef.current?.click(); }}
            >
              {importing ? t('st.pack.importing') : t('st.skin.importJson')}
            </button>
            <button type="button" className={SECONDARY_BUTTON} onClick={userSkins.refetch}>{t('st.skin.reload')}</button>
          </div>
        </div>
        {userSkins.data.unsupported ? <Hint>{t('st.skin.unsupported')}</Hint> : (
          <>
            {directory !== null ? (
              <p className="break-all font-mono text-[12px] text-ink-soft" data-skin-directory>{directory}</p>
            ) : null}
            <Hint>
              {t('st.skin.folderHint')}
              {host.kind === 'browser' ? ` ${t('st.skin.remoteFolderHint')}` : ''}
            </Hint>
            {userSkins.data.skins.length === 0 ? <Hint>{t('st.skin.empty')}</Hint> : null}
            {userSkins.data.skipped.length > 0 ? (
              <AdvancedDetails summary={tp('st.skin.skipped', userSkins.data.skipped.length)}>
                <ul className="space-y-0.5 font-mono text-[11px] text-ink-faint">
                  {userSkins.data.skipped.map((entry) => <li key={entry.file}>{entry.file}: {entry.reason}</li>)}
                </ul>
              </AdvancedDetails>
            ) : null}
          </>
        )}
      </div>
      <div className="space-y-2">
        <label htmlFor="skin-export-name" className="block text-[13px] font-normal text-ink">{t('st.skin.export')}</label>
        <div className="flex flex-wrap items-center gap-2">
          <input
            id="skin-export-name"
            aria-label={t('st.skin.exportName')}
            placeholder={t('st.skin.exportName')}
            value={exportName}
            onChange={(event) => { setExportName(event.target.value); }}
            className={`${INPUT} max-w-[240px]`}
          />
          <button type="button" className={SECONDARY_BUTTON} onClick={() => void exportSkin()}>{t('st.skin.export')}</button>
        </div>
        <Hint>{t('st.skin.exportHint')}</Hint>
        <FeedbackLine feedback={feedback} />
      </div>
      <ConfirmDialog
        open={pendingReplace !== null}
        title={t('st.skin.exists', { id: pendingReplace?.id ?? '' })}
        confirmLabel={t('st.pack.replaceConfirm')}
        tone="default"
        overlayId="skin-json-replace"
        onConfirm={() => {
          const pending = pendingReplace;
          setPendingReplace(null);
          if (pending !== null) void importSkin(pending.skin, true, pending.filename);
        }}
        onCancel={() => { setPendingReplace(null); }}
      />
    </div>
  );
}
