import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/600.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { HostProvider, browserHost } from '../host';
import type { I18nOverrides } from '../i18n';
import { installDocumentVisibilityMotionGuard } from '../lib/motion';
import { initializeSpaceStorage, spaceStorage } from '../lib/spaceStorage';
import { setWebAccessBootstrap } from '../lib/webAccess';
import { NB_HUB_SKIN } from './nbHubSkin';
import {
  parseEmbedMode,
  resolveEmbedTheme,
  type EmbedTheme,
} from './protocol';
import '../index.css';
import '../styles/motion.css';
import './embed.css';

/**
 * One conversation, nothing else: the entry a host console loads in a frame
 * (`embed.html?session=<id>&theme=dark&lang=zh` for the compact nb-hub chat
 * panel, or `embed.html?mode=studio&session=<id>&theme=light&lang=zh` for a
 * full-control studio panel). The host serves this build on its own origin and
 * answers `/api/*` itself, so the page connects same-origin with no token of
 * its own — the host decides who may see which conversation and forwards only
 * what this view needs.
 *
 * The host may post same-origin `kiki-embed:{theme,session,context}` messages
 * after receiving `{ type: 'kiki-embed:ready', sessionId }`.
 */

/**
 * Default chat-embed copy overrides: the host presents this conversation as
 * "the AI" so the composer and empty transcript avoid naming Kiki. Studio mode
 * skips these overrides and preserves Kiki's full native copy.
 */
const EMBED_COPY: I18nOverrides = {
  zh: {
    'composer.placeholder': '对 AI 说，不会发给聊天里的人…',
    'composer.placeholderBusy': 'AI 正在回复，这句会排在后面…',
    'composer.placeholderBusySendsNow': '补充到这一轮，AI 下一步会读到…',
    'composer.agentDefaultName': 'AI',
    'transcript.blank': '这条对话还没有内容。',
    'transcript.interruptedByRestart': 'AI 重启时中断',
    'composer.footerSkills': '',
    'composer.footerShortcuts': '',
    'composer.footerFiles': '',
  },
  en: {
    'composer.placeholder': 'Tell the AI; the people in the chat won’t see it…',
    'composer.placeholderBusy': 'The AI is replying — this waits its turn…',
    'composer.placeholderBusySendsNow': 'Add to this turn — the AI reads it at its next step…',
    'composer.agentDefaultName': 'AI',
    'transcript.blank': 'Nothing in this chat yet.',
    'transcript.interruptedByRestart': 'Interrupted when the AI restarted',
    'composer.footerSkills': '',
    'composer.footerShortcuts': '',
    'composer.footerFiles': '',
  },
};

function prepaint(theme: EmbedTheme): void {
  document.documentElement.dataset['theme'] = theme;
  document.documentElement.style.colorScheme = theme;
}

async function start(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const mode = parseEmbedMode(params.get('mode'));
  const sessionId = params.get('session') ?? '';
  let theme = resolveEmbedTheme(params.get('theme'), mode);
  prepaint(theme);
  const lang = params.get('lang');
  if (lang === 'zh' || lang === 'en') {
    try { spaceStorage.forHome('main').setItem('kiki.locale', lang); } catch { /* the default locale still works */ }
  }
  // The host already authenticated this browser: connect same-origin, cookie only.
  setWebAccessBootstrap({ kind: 'signed-in' });
  await initializeSpaceStorage(browserHost);
  const [{ EmbedApp }, { I18nProvider }, { ConnectionProvider }, skins, appearance, { applyTheme }, settings] = await Promise.all([
    import('./EmbedApp'),
    import('../i18n').then(async (mod) => {
      await mod.ensureInitialLocaleLoaded();
      return mod;
    }),
    import('../state/connection'),
    import('../lib/skins/apply'),
    import('../lib/skins/appearance'),
    import('../lib/theme'),
    import('@kiki/session-core/settings'),
  ]);

  const paint = (next: EmbedTheme): void => {
    theme = next;
    prepaint(next);
    applyTheme(next);
    if (mode === 'chat') {
      skins.applySkinVariables(document.documentElement, skins.variantToCssVariables(skins.variantFor(NB_HUB_SKIN, next)));
      document.documentElement.dataset['skin'] = NB_HUB_SKIN.id;
    } else {
      skins.applySkinVariables(document.documentElement, {});
      delete document.documentElement.dataset['skin'];
    }
  };

  installDocumentVisibilityMotionGuard();
  paint(theme);
  appearance.applyAppearanceAttributes({ motion: 'system', proseFont: 'sans', proseFontSize: 15, chatWidth: 'wide' });
  // The conversation first: the overview rail opens only when asked for.
  if (settings.readLayoutPreferences().railOpen === undefined && settings.readSettings().railOpenByDefault) {
    settings.writeSettings({ railOpenByDefault: false });
  }

  const handleThemeChange = (next: EmbedTheme): void => {
    if (next !== theme) paint(next);
  };

  createRoot(document.querySelector('#root')!).render(
    <StrictMode>
      <HostProvider host={browserHost}>
        <I18nProvider overrides={mode === 'chat' ? EMBED_COPY : undefined}>
          <ConnectionProvider>
            <EmbedApp sessionId={sessionId} mode={mode} onThemeChange={handleThemeChange} />
          </ConnectionProvider>
        </I18nProvider>
      </HostProvider>
    </StrictMode>,
  );
}

await start();
