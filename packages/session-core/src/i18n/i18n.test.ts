import { describe, expect, it } from 'vitest';

import { en, enDomains } from './en';
import { zh, zhDomains } from './zh';
import { sessionActionErrorText } from '../commands/sessionActions';
import {
  detectLocale,
  errorText,
  LocalizedError,
  translate,
  translatePlural,
  type I18nKey,
} from './locale';
import { ApiError } from '../transport';
import { formatDuration, relativeTime, timeUntil } from '../util/time';

describe('detectLocale', () => {
  it('honors a stored explicit choice over the browser language', () => {
    expect(detectLocale({ stored: 'zh', navigatorLanguage: 'en-US' })).toBe('zh');
    expect(detectLocale({ stored: 'en', navigatorLanguage: 'zh-CN' })).toBe('en');
  });

  it('maps any zh* browser language to Chinese', () => {
    expect(detectLocale({ stored: null, navigatorLanguage: 'zh-CN' })).toBe('zh');
    expect(detectLocale({ stored: null, navigatorLanguage: 'zh-TW' })).toBe('zh');
    expect(detectLocale({ stored: undefined, navigatorLanguage: 'zh' })).toBe('zh');
  });

  it('falls back to English for other or missing browser languages', () => {
    expect(detectLocale({ stored: null, navigatorLanguage: 'fr-FR' })).toBe('en');
    expect(detectLocale({ stored: null, navigatorLanguage: null })).toBe('en');
    expect(detectLocale({})).toBe('en');
  });

  it('ignores a stored value that is not a known locale', () => {
    expect(detectLocale({ stored: 'fr', navigatorLanguage: 'zh-CN' })).toBe('zh');
  });
});

describe('translate', () => {
  it('returns the template for the requested locale', () => {
    expect(translate('en', 'sidebar.newSession')).toBe('New session');
    expect(translate('zh', 'sidebar.newSession')).toBe('新会话');
    expect(translate('en', 'diagnostics.unconfigured')).toBe('No recommendations');
    expect(translate('zh', 'diagnostics.unconfigured')).toBe('未配置推荐');
    expect(translate('en', 'st.nbSearch.provider.zhihu')).toBe('Zhihu Open Platform');
    expect(translate('zh', 'st.nbSearch.provider.zhihu')).toBe('知乎开放平台');
    expect(translate('en', 'st.nbSearch.lane.zhihu.search')).toBe('Search');
    expect(translate('zh', 'st.nbSearch.lane.zhihu.search')).toBe('搜索');
    expect(translate('en', 'st.nbSearch.lane.zhihu.global')).toBe('Global search');
    expect(translate('zh', 'st.nbSearch.lane.zhihu.global')).toBe('全局搜索');
    expect(translate('en', 'st.nbSearch.lane.zhihu.synthesis')).toBe('Synthesis');
    expect(translate('zh', 'st.nbSearch.lane.zhihu.synthesis')).toBe('综合');
    expect(translate('en', 'st.im.coalesce.window')).toBe('Combine rapid messages');
    expect(translate('zh', 'st.im.coalesce.window')).toBe('消息合并');
    expect(translate('en', 'st.im.coalesce.binding')).toBe('Combine rapid messages');
    expect(translate('zh', 'st.im.coalesce.binding')).toBe('消息合并');
    expect(translate('en', 'st.im.coalesce.globalHint')).toContain('text and attachments');
    expect(translate('zh', 'st.im.coalesce.globalHint')).toContain('文字和附件');
    expect(translate('en', 'st.im.coalesce.2s')).toBe('2s');
    expect(translate('zh', 'st.im.coalesce.2s')).toBe('2 秒');
    expect(translate('en', 'st.im.coalesce.followDefault')).toBe('Follow default');
    expect(translate('zh', 'st.im.coalesce.followDefault')).toBe('跟随默认');
    expect(translate('en', 'st.im.asr.mode')).toBe('Voice transcription');
    expect(translate('zh', 'st.im.asr.mode')).toBe('语音转文字');
    expect(translate('en', 'st.im.asr.mode.auto')).toBe('Auto');
    expect(translate('zh', 'st.im.asr.mode.wavOnly')).toBe('仅 WAV 路径');
    expect(translate('en', 'st.im.asr.connectionSetting', { setting: 'model_path' })).toBe('Connection setting: model_path');
    expect(translate('zh', 'st.im.asr.connectionSetting', { setting: 'model_path' })).toBe('连接设置：model_path');
    expect(translate('en', 'usage.export.kind.vibe')).toBe('vibefriends.com');
    expect(translate('zh', 'usage.export.kind.vibe')).toBe('vibefriends.com');
    expect(translate('en', 'usage.export.vibe.caveat')).toContain('kiki');
    expect(translate('en', 'usage.export.vibe.caveat')).not.toContain('Kimi Code');
    expect(translate('zh', 'usage.export.vibe.caveat')).toContain('kiki');
    expect(translate('zh', 'usage.export.vibe.caveat')).not.toContain('Kimi Code');
  });

  it('defines timeout notification keys in both locales without relying on fallback', () => {
    const keys = [
      'common.requestTimedOut',
      'toast.timeout.elapsed',
      'toast.timeout.phase',
      'toast.timeout.phase.body',
      'toast.timeout.phase.headers',
      'toast.timeout.request',
      'toast.timeout.requestId',
    ] as const;
    for (const key of keys) {
      expect(en[key]).toBeTruthy();
      expect(zh[key]).toBeTruthy();
    }
  });

  it('interpolates {params} and leaves unknown placeholders intact', () => {
    expect(translate('en', 'sidebar.noMatches', { query: 'persimmon' })).toBe(
      'No matches for “persimmon”.',
    );
    expect(translate('zh', 'sidebar.noMatches', { query: '柿子' })).toBe('没有匹配“柿子”的结果。');
    expect(translate('en', 'sidebar.noMatches', {})).toBe('No matches for “{query}”.');
  });

  it('keeps search status factual and puts history coverage in a concise icon label', () => {
    expect(translate('en', 'sidebar.indexBuilding', { indexed: 3, total: 10 })).toBe('Indexing sessions (3/10)…');
    expect(translate('zh', 'sidebar.indexBuilding', { indexed: 3, total: 10 })).toBe('正在建立索引（3/10）…');
    expect(translate('en', 'sidebar.indexIncomplete')).toBe('Search limit reached.');
    expect(translate('zh', 'sidebar.indexIncomplete')).toBe('已达到搜索上限。');
    expect(translate('en', 'transcript.historyPartial')).toBe('Earlier history unverified');
    expect(translate('zh', 'transcript.historyPartial')).toBe('早期记录未核对');
  });

  it('falls back to English when a locale misses a key, then to the key itself', () => {
    const missing = 'sidebar.newSession' as I18nKey;
    const dictionaries = zh as Partial<Record<I18nKey, string>>;
    const original = dictionaries[missing];
    delete dictionaries[missing];
    try {
      expect(translate('zh', missing)).toBe('New session');
    } finally {
      dictionaries[missing] = original;
    }
    expect(translate('en', 'no.such.key' as I18nKey)).toBe('no.such.key');
  });
});

describe('translatePlural', () => {
  it('picks one/other forms in English and the shared form in Chinese', () => {
    expect(translatePlural('en', 'sv.queueBar', 1)).toBe('1 queued');
    expect(translatePlural('en', 'sv.queueBar', 3)).toBe('3 queued');
    expect(translatePlural('zh', 'sv.queueBar', 1)).toBe('1 条排队');
    expect(translatePlural('zh', 'sv.queueBar', 3)).toBe('3 条排队');
    expect(translatePlural('en', 'sv.queueBar', 1)).not.toContain('current turn');
    expect(translatePlural('zh', 'sv.queueBar', 1)).not.toContain('当前轮次');
    expect(translatePlural('en', 'st.plugins.contrib.skills', 1)).toBe('1 skill');
    expect(translatePlural('en', 'st.plugins.contrib.skills', 2)).toBe('2 skills');
    expect(translatePlural('en', 'st.plugins.contrib.mcp', 1)).toBe('1 MCP server');
    expect(translatePlural('en', 'st.plugins.contrib.commands', 2)).toBe('2 commands');
    expect(translatePlural('zh', 'st.plugins.contrib.skills', 1)).toBe('1 个技能');
    expect(translatePlural('zh', 'st.plugins.contrib.skills', 2)).toBe('2 个技能');
  });
});

describe('dictionary parity', () => {
  // zh is Partial (batch translation); only present entries must be non-empty.
  it('present zh translations are non-empty strings', () => {
    for (const [key, value] of Object.entries(zh)) {
      expect(value, `non-string zh translation for ${key}`).toBeTypeOf('string');
      expect(value!.trim(), `empty zh translation for ${key}`).not.toBe('');
    }
  });

  it('zh has no keys that en lacks', () => {
    for (const key of Object.keys(zh)) {
      expect(Object.hasOwn(en, key), `unexpected zh key ${key}`).toBe(true);
    }
  });

  it('both locales declare the same {placeholders} per key', () => {
    const placeholders = (text: string) =>
      [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      const translated = (zh as Partial<Record<I18nKey, string>>)[key];
      if (translated === undefined) continue;
      expect(placeholders(translated), `placeholder mismatch for ${key}`).toEqual(
        placeholders(en[key]),
      );
    }
  });

  it('keeps domain modules symmetric, duplicate-free, and lexicographically sorted', () => {
    const enDomainNames = Object.keys(enDomains).toSorted();
    const zhDomainNames = Object.keys(zhDomains).toSorted();
    expect(zhDomainNames).toEqual(enDomainNames);

    const seenEn = new Set<string>();
    const seenZh = new Set<string>();
    for (const domainName of enDomainNames as (keyof typeof enDomains)[]) {
      const enKeys = Object.keys(enDomains[domainName]);
      const zhKeys = Object.keys(zhDomains[domainName]);

      expect(zhKeys, `key set mismatch in domain "${domainName}"`).toEqual(enKeys);

      for (let i = 1; i < enKeys.length; i++) {
        expect(enKeys[i - 1]! < enKeys[i]!, `unsorted en key in "${domainName}": ${enKeys[i - 1]} >= ${enKeys[i]}`).toBe(true);
      }
      for (let i = 1; i < zhKeys.length; i++) {
        expect(zhKeys[i - 1]! < zhKeys[i]!, `unsorted zh key in "${domainName}": ${zhKeys[i - 1]} >= ${zhKeys[i]}`).toBe(true);
      }

      for (const key of enKeys) {
        expect(seenEn.has(key), `duplicate en key "${key}" in domain "${domainName}"`).toBe(false);
        seenEn.add(key);
      }
      for (const key of zhKeys) {
        expect(seenZh.has(key), `duplicate zh key "${key}" in domain "${domainName}"`).toBe(false);
        seenZh.add(key);
      }
    }

    expect(seenEn.size).toBe(Object.keys(en).length);
    expect(seenZh.size).toBe(Object.keys(zh).length);
  });
});

describe('LocalizedError / errorText', () => {
  it('carries an English message while rendering per-locale via the issue', () => {
    const error = new LocalizedError({ key: 'val.flagBool', params: { name: 'search_worker' } });
    expect(error.message).toBe('Experimental flag "search_worker" must be true or false.');
    expect(errorText('zh', error)).toBe('实验开关“search_worker”必须为 true 或 false。');
    expect(errorText('en', error)).toBe(error.message);
  });

  it('keeps dictionary-looking field parameters literal in both locales', () => {
    const field = 'st.resourceLimits.imageMaxEdge';
    expect(translate('en', 'val.runtimePositive', { field })).toBe(
      `${field} must be a positive whole number within the supported range.`,
    );
    expect(translate('zh', 'val.runtimePositive', { field })).toBe(`${field} 必须是支持范围内的正整数。`);
    const error = new LocalizedError({ key: 'val.runtimePositive', params: { field } });
    expect(errorText('en', error)).toContain(field);
    expect(errorText('zh', error)).toContain(field);
  });

  it('renders explicitly marked validation labels in both locales', () => {
    const error = new LocalizedError({
      key: 'val.runtimePositive',
      labelKeys: { field: 'st.resourceLimits.imageMaxEdge' },
    });
    expect(error.message).toBe('Image maximum edge (px) must be a positive whole number within the supported range.');
    expect(errorText('zh', error)).toBe('图片最长边（像素） 必须是支持范围内的正整数。');
  });

  it('passes plain errors and unknown values through', () => {
    expect(errorText('zh', new Error('boom'))).toBe('boom');
    expect(errorText('zh', 'string failure')).toBe('string failure');
  });

  it('maps known server codes to localized copy, keeping unknown codes raw', () => {
    const workspaceGone = { code: 40410, message: 'workspace not found: wd_fixture_000000000001 (code 40410)' };
    expect(errorText('zh', workspaceGone)).toBe('工作区已经不存在了');
    expect(errorText('en', workspaceGone)).toBe('That workspace no longer exists');
    const identitySeed = { code: 40426, message: 'no request identity seed (code 40426)' };
    expect(errorText('zh', identitySeed)).toBe('找不到请求身份；请在「模型与提供商 › 身份」中重新设置');
    const sessionGone = { code: 40401, message: 'session.not_found (code 40401)' };
    expect(errorText('zh', sessionGone)).toBe('会话已经不存在了');
    const unmapped = { code: 40917, message: 'goal objective is empty (code 40917)' };
    expect(errorText('zh', unmapped)).toBe('goal objective is empty (code 40917)');
    expect(errorText('zh', new Error('something else (code 42901)'))).toBe('请求太频繁了，请稍后再试');
  });

  it('localizes disabled provider controls and the recoverable provider error', () => {
    expect(translate('en', 'st.connections.enabledLabel')).toBe('Connection enabled');
    expect(translate('zh', 'st.connections.enabledLabel')).toBe('启用此连接');
    expect(translate('en', 'st.connections.disabled')).toBe('Disabled');
    expect(translate('zh', 'st.connections.disabled')).toBe('已停用');
    expect(translate('en', 'st.connections.disabledHint')).toBe(
      'New requests are blocked. Account, models and credentials are kept; enable this connection to use it again.',
    );
    expect(translate('zh', 'st.connections.disabledHint')).toBe('不再发送新请求；账号、模型和凭据均保留，重新启用即可继续使用。');
    const disabled = { code: 40950, message: 'provider.disabled (code 40950)' };
    expect(errorText('en', disabled)).toBe(
      'New requests are blocked. Account, models and credentials are kept; enable this connection to use it again.',
    );
    expect(errorText('zh', disabled)).toBe('不再发送新请求；账号、模型和凭据均保留，重新启用即可继续使用。');
    expect(translate('en', 'composer.modelProviderDisabled')).toBe('Connection disabled');
    expect(translate('zh', 'composer.modelProviderDisabled')).toBe('连接已停用');
  });

  it('keeps validation refusal messages for ApiError objects and legacy suffixes', () => {
    const refusals = [
      { code: 40001, message: 'Choose a profile Markdown (.md) file' },
      { code: 40002, message: 'Malformed request: profile data is missing' },
    ] as const;
    for (const locale of ['en', 'zh'] as const) {
      for (const refusal of refusals) {
        const error = new ApiError({ code: refusal.code, msg: refusal.message, data: null });
        expect(errorText(locale, error)).toBe(error.message);
        const legacy = `${refusal.message} (code${refusal.code})`;
        expect(errorText(locale, legacy)).toBe(legacy);
      }
    }
  });

  it('keeps session action copy localized and unknown refusal text raw', () => {
    const undoUnavailable = new ApiError({ code: 40911, msg: 'undo unavailable', data: null });
    expect(sessionActionErrorText('en', undoUnavailable)).toBe(translate('en', 'error.nothingToUndo'));
    expect(sessionActionErrorText('zh', undoUnavailable)).toBe(translate('zh', 'error.nothingToUndo'));
    for (const [code, reason, key] of [
      [40911, 'compaction_boundary', 'error.undoCompactionBoundary'],
      [40901, 'pending_interaction', 'error.sessionBusyInteraction'],
      [40936, 'not_latest_final_assistant', 'error.messageNotLatestAssistant'],
    ] as const) {
      const error = new ApiError({ code, msg: 'Action refused', data: null, details: { reason } });
      expect(sessionActionErrorText('en', error)).toBe(translate('en', key));
      expect(sessionActionErrorText('zh', error)).toBe(translate('zh', key));
    }
    const refusal = new ApiError({ code: 40001, msg: 'Archive refused: drafts remain', data: null });
    expect(sessionActionErrorText('en', refusal)).toBe(refusal.message);
  });

  it('never prints a zod issue array as JSON', () => {
    const drift = { name: 'ZodError', issues: [{ code: 'invalid_type', path: ['advisor_status'], message: 'Invalid input' }] };
    expect(errorText('zh', drift)).toBe(translate('zh', 'err.memoryAdvisorData'));
    expect(errorText('en', drift)).toBe(translate('en', 'err.memoryAdvisorData'));
    const generic = { name: 'ZodError', issues: [{ code: 'invalid_type', path: ['models'], message: 'Invalid input' }] };
    expect(errorText('zh', generic)).toBe(translate('zh', 'err.serverData'));
    // The same drift stringified by an upstream producer is still caught.
    const stringified = '[ { "expected": "object", "code": "invalid_type", "path": [ "advisor_status" ], "message": "Invalid input" } ]';
    expect(errorText('zh', stringified)).toBe(translate('zh', 'err.memoryAdvisorData'));
  });
});

describe('localized time', () => {
  // Offsets are evaluated at call time; the countdown assertions pad by half
  // a second so floor() never lands one unit short.
  const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

  it('renders relative phrasing per locale', () => {
    expect(relativeTime(iso(-5_000), 'en')).toBe('just now');
    expect(relativeTime(iso(-5_000), 'zh')).toBe('刚刚');
    expect(relativeTime(iso(-45_000), 'en')).toBe('45s ago');
    expect(relativeTime(iso(-45_000), 'zh')).toBe('45 秒前');
    expect(relativeTime(iso(-3_600_000 * 5), 'zh')).toBe('5 小时前');
    expect(relativeTime(iso(-3_600_000 * 24 * 3), 'zh')).toBe('3 天前');
  });

  it('renders countdown phrasing per locale', () => {
    expect(timeUntil(iso(30_500), 'en')).toBe('30s left');
    expect(timeUntil(iso(30_500), 'zh')).toBe('剩余 30 秒');
    expect(timeUntil(iso(-1_000), 'en')).toBe('expired');
    expect(timeUntil(iso(-1_000), 'zh')).toBe('已过期');
  });

  it('renders durations per locale', () => {
    expect(formatDuration(850, 'en')).toBe('850ms');
    expect(formatDuration(850, 'zh')).toBe('850毫秒');
    expect(formatDuration(65_000, 'en')).toBe('1m 5s');
    expect(formatDuration(65_000, 'zh')).toBe('1分5秒');
    expect(formatDuration(2_500, 'zh')).toBe('2.5秒');
    expect(formatDuration(81_090_000, 'zh')).toBe('22 小时 31 分');
    expect(formatDuration(81_090_000, 'en')).toBe('22h 31m');
    expect(formatDuration(93_600_000, 'zh')).toBe('1 天 2 小时');
    expect(formatDuration(3_599_000, 'zh')).toBe('59分59秒');
    expect(translate('en', 'time.durationDaysOnly', { d: 2 })).toBe('2d');
    expect(translate('zh', 'time.durationDaysOnly', { d: 2 })).toBe('2 天');
  });

  it('defaults to English when no locale is given', () => {
    expect(relativeTime(iso(-5_000))).toBe('just now');
    expect(formatDuration(850)).toBe('850ms');
  });
});
