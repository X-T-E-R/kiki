import { lstat } from 'node:fs/promises';
import { diveArchive, diveDestination, diveRelease, diveTarget, isManagedDive } from '#/app/plugin/divePreset';
import type { IPluginHostService } from '#/app/plugin/pluginHostService';
import type { CapabilityEntry } from '../types';
import type { CapabilityEntryContext } from './context';

export function createKikiComputerEntry(ctx: Pick<CapabilityEntryContext, 'platform' | 'arch' | 'kimiHomeDir' | 'plugins'> & {
  readonly pluginHost: Pick<IPluginHostService, 'installPrerequisite'>;
}): CapabilityEntry {
  const { id, runtime } = diveRelease;
  const target = diveTarget(ctx.platform, ctx.arch);
  const destination = target && diveDestination(ctx.kimiHomeDir, target);
  const current = async () => (await ctx.plugins.listPlugins()).find((plugin) => plugin.id === id);
  const plan = target && destination ? {
    artifact: { version: runtime.version, url: `${runtime.source}/${target.archive}`, sha256: target.sha256,
      metadataUrl: `${runtime.source}/neutral-assets-manifest.json`, maxBytes: target.bytes },
    destination,
    note: 'Install or repair Kiki Dive and enable its plugin. Existing MCP configurations and custom executable paths are preserved.',
  } : undefined;
  const missing = `Install the official ${diveRelease.archive} or set KIKI_DIVE_PREREQUISITE_ASSET_DIR to its release directory.`;
  return {
    id: 'kiki-computer', pluginId: id, displayName: 'Kiki Dive',
    description: 'Computer control and device preview on this Kiki host.',
    supported: target !== undefined,
    plan,
    detect: async () => {
      const plugin = await current();
      const compatibility = ctx.plugins.diveCompatibilityReason;
      if (compatibility) return { canInstall: false, steps: [{ id: 'plugin', state: 'missing', detail: compatibility }] };
      const managed = plugin && isManagedDive(plugin) && plugin.state === 'ok';
      const probe = managed ? await ctx.plugins.refreshDiveRuntime?.() : undefined;
      const enabled = managed && (plugin.globalEnabled || (plugin.defaultEnabled && probe?.repairable));
      const archive = diveArchive();
      const source = managed || (archive && !ctx.plugins.divePresetError && (await lstat(archive).catch(() => undefined))?.isFile());
      const canInstall = Boolean(source && (!plugin || isManagedDive(plugin)) && (!probe?.error || probe.repairable));
      return { canInstall, version: probe?.binary ? runtime.version : undefined, steps: [
        { id: 'plugin', state: enabled ? 'ok' : 'missing',
          detail: plugin ? managed ? enabled ? id : 'Kiki Dive is disabled or another connection is selected' : 'Self-managed or damaged Kiki Dive plugin' : ctx.plugins.divePresetError ?? (source ? undefined : missing) },
        { id: 'runtime', state: probe?.binary ? 'ok' : probe?.error ? 'failed' : 'missing', detail: probe?.binary ?? probe?.error },
        { id: 'desktop-access', state: 'missing', optional: true, detail: 'Open Dive Preview to verify desktop access.' },
      ] };
    },
    install: async (report) => {
      report('plugin');
      let plugin = await current();
      const compatibility = ctx.plugins.diveCompatibilityReason;
      if (compatibility) throw new Error(compatibility);
      if (plugin && !isManagedDive(plugin)) throw new Error('A self-managed Kiki Dive plugin is already installed');
      if (!plugin || plugin.state !== 'ok') {
        if (!ctx.plugins.repairDivePreset || !diveArchive()) throw new Error(missing);
        await ctx.plugins.repairDivePreset();
        plugin = await current();
      }
      if (!plugin || !isManagedDive(plugin) || plugin.state !== 'ok') throw new Error('Kiki Dive plugin verification failed');
      if (!plugin.globalEnabled) await ctx.plugins.setPluginEnabled({ id, enabled: true, defaultEnabled: true });
      const probe = await ctx.plugins.refreshDiveRuntime?.();
      if (!probe?.binary) {
        if (!probe?.repairable) throw new Error(probe?.error ?? 'Kiki Dive is unavailable');
        report('runtime');
        await ctx.pluginHost.installPrerequisite(id, runtime.id, true);
        if (!ctx.plugins.diveReady) throw new Error('Installed Kiki Dive runtime is unavailable');
      }
      if (!(await current())?.globalEnabled) throw new Error('Select the default Kiki Dive connection to activate this plugin');
      return 'Kiki Dive';
    },
  };
}
