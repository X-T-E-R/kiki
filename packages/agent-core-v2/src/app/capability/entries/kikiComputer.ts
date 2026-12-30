import path from 'node:path';
import { stat } from 'node:fs/promises';
import { diveDestination, diveRelease, diveTarget, isManagedDive, verifyDiveBundle } from '#/app/plugin/divePreset';
import type { IPluginHostService } from '#/app/plugin/pluginHostService';
import type { IPluginSettingsService } from '#/app/plugin/pluginSettingsService';
import type { CapabilityEntry } from '../types';
import type { CapabilityEntryContext } from './context';

export function createKikiComputerEntry(ctx: Pick<CapabilityEntryContext, 'platform' | 'arch' | 'kimiHomeDir' | 'userHomeDir' | 'plugins'> & {
  readonly pluginHost: Pick<IPluginHostService, 'installPrerequisite'>;
  readonly pluginSettings: Pick<IPluginSettingsService, 'forExecution'>;
}): CapabilityEntry {
  const { id, runtime } = diveRelease;
  const target = diveTarget(ctx.platform, ctx.arch);
  const destination = target && diveDestination(ctx.kimiHomeDir, target);
  const current = async () => (await ctx.plugins.listPlugins()).find((plugin) => plugin.id === id);

  async function resolveBinary(): Promise<string | undefined> {
    if (!target || !destination) return undefined;
    const settings = await ctx.pluginSettings.forExecution(id);
    const explicit = String(settings['cliBinaryPath'] || process.env['KIKI_DIVE_CLI_BIN'] || process.env['RUSTCUA_CLI_BIN'] || '').trim();
    const bundled = process.env['KIKI_DIVE_BUNDLED_RUNTIME_DIR'];
    const managed = String(settings['managedCliBinaryPath'] || destination);
    const independent = path.join(ctx.userHomeDir, '.kikidive', 'bin', target.binary);
    if (!explicit) {
      if (bundled && await verifyDiveBundle(path.join(bundled, target.binary))) return path.join(bundled, target.binary);
      if (await verifyDiveBundle(managed)) return managed;
    }
    const file = explicit || independent;
    const entry = await stat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (entry?.isFile() && entry.size > 0) return file;
    if (explicit) throw new Error(`Configured Kiki Dive executable not found: ${explicit}`);
    return undefined;
  }

  return {
    id: 'kiki-computer', pluginId: id, displayName: 'Kiki Dive',
    description: 'Computer control and device preview on this Kiki host.',
    supported: target !== undefined,
    plan: target && destination ? {
      artifact: { version: runtime.version, url: `${runtime.source}/${target.archive}`, sha256: target.sha256,
        metadataUrl: `${runtime.source}/neutral-assets-manifest.json`, maxBytes: target.bytes },
      destination,
      note: 'Install or repair Kiki Dive and enable its plugin. Existing MCP configurations and custom executable paths are preserved.',
    } : undefined,
    detect: async () => {
      const plugin = await current();
      const managed = plugin && isManagedDive(plugin) && plugin.state === 'ok';
      const binary = managed ? await resolveBinary() : undefined;
      return { version: binary ? runtime.version : undefined, steps: [
        { id: 'plugin', state: managed && plugin.globalEnabled ? 'ok' : 'missing',
          detail: plugin ? managed ? plugin.globalEnabled ? id : 'Kiki Dive is disabled or another connection is selected' : 'Self-managed or damaged Kiki Dive plugin' : ctx.plugins.divePresetError },
        { id: 'runtime', state: binary ? 'ok' : 'missing', detail: binary },
        { id: 'desktop-access', state: 'missing', optional: true, detail: 'Open Dive Preview to verify desktop access.' },
      ] };
    },
    install: async (report) => {
      report('plugin');
      let plugin = await current();
      if (plugin && !isManagedDive(plugin)) throw new Error('A self-managed Kiki Dive plugin is already installed');
      if (!plugin || plugin.state !== 'ok') {
        if (!ctx.plugins.repairDivePreset) throw new Error('Kiki Dive preset is unavailable');
        await ctx.plugins.repairDivePreset();
        plugin = await current();
      }
      if (!plugin || !isManagedDive(plugin) || plugin.state !== 'ok') throw new Error('Kiki Dive plugin verification failed');
      if (!await resolveBinary()) {
        report('runtime');
        await ctx.pluginHost.installPrerequisite(id, runtime.id, true);
        if (!await resolveBinary()) throw new Error('Installed Kiki Dive runtime is unavailable');
      }
      if (!plugin.globalEnabled) await ctx.plugins.setPluginEnabled({ id, enabled: true, defaultEnabled: true });
      if (!(await current())?.globalEnabled) throw new Error('Select the default Kiki Dive connection to activate this plugin');
      return 'Kiki Dive';
    },
  };
}
