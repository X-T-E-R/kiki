import { useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { runMagpie, type MagpieResult } from '@kiki/klient/magpie';
import { useI18n } from '../../i18n';
import { useConnection } from '../../state/connection';
import { SearchableSelect } from '../SearchableSelect';
import { FORM_SELECT_TRIGGER } from './SettingsPrimitives';

export function useMagpieResult(onConnected?: () => void) {
  const { client } = useConnection();
  const { locale } = useI18n();
  const queryClient = useQueryClient();
  const [result, setResult] = useState<MagpieResult>();
  const [busy, setBusy] = useState(false);
  const current = useRef(0);
  useLayoutEffect(() => () => { current.current++; }, []);
  const commit = async (task: Promise<MagpieResult | undefined>) => {
    const attempt = ++current.current;
    setBusy(true);
    try {
      const next = await task;
      if (!next || attempt !== current.current) return;
      setResult(next);
      if (next.state === 'ready') onConnected?.();
    } catch {
      if (attempt !== current.current) return;
      setResult({ ok: false, state: 'failed', message: locale === 'zh' ? '请检查 Kiki 服务和插件连接，再试一次。' : 'Check the Kiki server and plugin connection, then retry.' });
    } finally {
      if (attempt === current.current) setBusy(false);
      for (const key of ['models', 'providers', 'auth', 'config', 'provider-quotas', 'plugin-settings']) {
        void queryClient.invalidateQueries({ queryKey: [key] });
      }
    }
  };
  const choose = locale === 'zh' ? '选择默认模型' : 'Choose a default model';
  const feedback = result?.state === 'choose' ? (
    <SearchableSelect
      ariaLabel={choose} value="" triggerLabel={choose} disabled={busy}
      buttonClassName={FORM_SELECT_TRIGGER}
      options={(result.models ?? []).map(item => ({ value: item.id, label: item.label, hint: item.id }))}
      onChange={model => { void commit(runMagpie(client.klient, { action: 'select', model })); }}
    />
  ) : result && result.state !== 'ready' && result.state !== 'disconnected' ? (
    <p role="status" className="text-[13px] leading-5 text-ink-soft">{result.message}</p>
  ) : null;
  return { result, busy, commit, feedback, reset: () => { setResult(undefined); } };
}
