import { useState } from 'react';
import { Link } from 'react-router-dom';
import { MAGPIE_ID, MAGPIE_PANEL, runMagpie, type MagpieRequest } from '@kiki/klient/magpie';
import { installedPluginsPath } from '@kiki/session-core/settings';
import { useI18n } from '../../i18n';
import { useServerHandshake } from '../../lib/spaceLocation';
import { useConnection } from '../../state/connection';
import { InstallFlow, type InstallRequest } from '../capabilities/InstallFlow';
import { useInvalidatePlugins } from '../capabilities/usePlugins';
import { useMagpieResult } from '../settings/MagpieResult';
import { PluginSettingsPanel } from '../settings/plugins/PluginSettingsPanel';
import { pluginDefaultOn } from '../settings/plugins/pluginState';
import { KEEP_SECRET, SecretField, type SecretDraft } from '../settings/SecretField';
import { TEXT_BUTTON } from '../settings/SettingsPrimitives';
import { PRIMARY_BUTTON } from '../ui';
import { useConnectionHold } from './useConnectionHold';

export function MagpieLane({ onHold, onConnected }: { onHold?: (held: boolean) => void; onConnected: () => void }) {
  const { client, sshLabel } = useConnection();
  const { locale, t } = useI18n();
  const zh = locale === 'zh';
  const name = useServerHandshake(client).data?.targetLabel ?? sshLabel ?? URL.parse(client.baseUrl || window.location.origin)?.hostname;
  const invalidate = useInvalidatePlugins();
  const { feedback, result, busy, commit, reset } = useMagpieResult(onConnected);
  const [remote, setRemote] = useState(false);
  const [address, setAddress] = useState('');
  const [secret, setSecret] = useState<SecretDraft>(KEEP_SECRET);
  const [install, setInstall] = useState<InstallRequest>();
  const [missing, setMissing] = useState(false);
  const [available, setAvailable] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState(false);
  useConnectionHold(preparing || busy || result?.state === 'choose', onHold);
  const disabled = preparing || busy || !!install;
  const key = secret.mode === 'set' ? secret.value.trim() : '';
  const start = result?.state === 'not-running';
  const connect = async (other: boolean) => {
    setPreparing(true);
    setMissing(false);
    setError(false);
    try {
      const plugin = (await client.listPlugins()).plugins.find(item => item.id === MAGPIE_ID);
      if (!plugin) {
        const entry = (await client.listPluginMarketplace()).entries.find(item => item.id === MAGPIE_ID && item.tier === 'official');
        if (entry) setInstall({ entry, displayName: entry.displayName, icon: entry.icon, source: entry.source, sha256: entry.sha256 });
        else setMissing(true);
        return;
      }
      if (!plugin.enabled) {
        await client.setPluginState(MAGPIE_ID, { enabled: true, defaultEnabled: pluginDefaultOn(plugin) });
        await invalidate();
      }
      setAvailable(true);
      const request: MagpieRequest = other
        ? { action: 'connect', args: { mode: 'remote', baseUrl: address.trim(), key } }
        : { action: start ? 'start' : 'connect', args: { mode: 'local' } };
      setSecret(KEEP_SECRET);
      await commit(runMagpie(client.klient, request));
    } catch {
      setError(true);
    } finally {
      setPreparing(false);
    }
  };
  const primary = start ? (zh ? '启动 Magpie 网关并连接' : 'Start Magpie and connect') : (zh ? '连接本机' : 'Connect locally');
  return (
    <div data-first-run-open-lane="magpie">
      <div className="flex items-center gap-2 pr-3">
        <button type="button" data-first-run-magpie-local disabled={disabled}
          onClick={() => { setRemote(false); void connect(false); }}
          className="min-h-12 min-w-0 flex-1 px-4 py-2.5 text-left hover:bg-ink/[0.03] focus-visible:outline-selected-ink">
          <span className="block text-[14px] font-normal text-ink">{primary}</span>
          <span className="mt-0.5 block text-[12.5px] leading-snug break-all text-ink-soft">
            {zh ? '运行 Kiki 的电脑' : 'Computer running Kiki'}{name && ` · ${name}`}
            {start && (zh ? ' · 随 Kiki 服务停止' : ' · Stops with Kiki')}
          </span>
        </button>
        <button type="button" className={`${TEXT_BUTTON} min-h-11 shrink-0 px-1`} disabled={disabled} aria-expanded={remote}
          onClick={() => { setRemote(!remote); setSecret(KEEP_SECRET); reset(); }}>
          {zh ? '其他地址' : 'Other address'}
        </button>
      </div>
      {remote && (
        <form className="space-y-3 px-4 pb-4" onSubmit={event => { event.preventDefault(); void connect(true); }}>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block min-w-0 space-y-1.5 text-[13px] text-ink">
              <span className="block">{zh ? '网关地址' : 'Gateway URL'}</span>
              <input className="block min-h-9 w-full rounded-md border border-hairline-strong bg-paper px-2.5 py-1.5 outline-selected-ink pointer-coarse:min-h-11" type="url" required
                autoComplete="off" placeholder="https://gateway.example.com" disabled={disabled} value={address}
                onChange={event => { setAddress(event.target.value); setSecret(KEEP_SECRET); }} />
            </label>
            <SecretField label={zh ? '网关密钥' : 'Gateway key'} source="none" sourceText={zh ? '请使用此网关签发的密钥' : 'Use the key issued by this gateway'} draft={secret} disabled={disabled} onChange={setSecret} />
          </div>
          <button type="submit" className={PRIMARY_BUTTON} disabled={disabled || !key || !address.trim()}>{zh ? '连接网关' : 'Connect gateway'}</button>
        </form>
      )}
      {disabled && !install && <p role="status" className="px-4 pb-3 text-[13px] text-ink-soft">{zh ? '正在连接…' : 'Connecting…'}</p>}
      {(missing || error) && <p role="alert" className="px-4 pb-3 text-[13px] text-ink-soft">
        {zh ? '未能加载 Magpie 插件。' : 'Could not load the Magpie plugin. '}
        <Link to={installedPluginsPath()} className={TEXT_BUTTON}>{t('st.channels.qq.openExtensions')}</Link>
      </p>}
      {feedback && <div className="px-4 pb-3">{feedback}</div>}
      {available && result && !['ready', 'choose', 'not-running'].includes(result.state) && (
        <PluginSettingsPanel pluginId={MAGPIE_ID} panelId={MAGPIE_PANEL} label="Magpie" onMagpieCommit={commit} />
      )}
      {install && <InstallFlow request={install} onClose={() => { setInstall(undefined); }} onInstalled={id => {
        setInstall(undefined);
        if (id === MAGPIE_ID) void connect(remote);
        else setError(true);
      }} />}
    </div>
  );
}
