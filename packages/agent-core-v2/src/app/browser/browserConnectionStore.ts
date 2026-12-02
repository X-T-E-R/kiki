import { createDecorator } from '#/_base/di/instantiation';
import { Disposable } from '#/_base/di/lifecycle';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { Emitter, type Event } from '#/_base/event';
import { ConfigTarget, IConfigService } from '#/app/config/config';
import { LifecycleScope } from '#/app/scopes';

import { BrowserError } from './errors';
import {
  BROWSER_CONFIG_SECTION, BrowserConfigSchema, BrowserConnectionInputSchema, BrowserIdSchema, BrowserSourceIdSchema,
  browserConnectionRecord, type BrowserConfig, type BrowserConnectionInput, type BrowserConnectionRecord,
  type BrowserResolvedConnection, type BrowserSourceId, type BrowserStoredConnection,
} from './browserConfig';

export interface IBrowserConnectionStore {
  readonly _serviceBrand: undefined;
  readonly onDidChange?: Event<void>;
  list(): Promise<{ readonly connections: readonly BrowserConnectionRecord[]; readonly defaultBrowser?: string; readonly allowedBrowsers?: readonly string[]; readonly disabledSources?: readonly BrowserSourceId[]; readonly webbridgePresetRoute?: boolean }>;
  resolve(id: string): Promise<BrowserResolvedConnection>;
  upsert(id: string, input: BrowserConnectionInput): Promise<BrowserConnectionRecord>;
  remove(id: string): Promise<void>;
  setDefault(browser?: string): Promise<void>;
  /** `undefined` clears a saved allow set. An array, including empty, is explicit. */
  setAllowed(browsers: readonly string[] | undefined): Promise<void>;
  setDisabledSources?(sources: readonly BrowserSourceId[] | undefined): Promise<void>;
  revealEndpoint(id: string): Promise<string | undefined>;
}
export const IBrowserConnectionStore = createDecorator<IBrowserConnectionStore>('browserConnectionStore');

export class BrowserConnectionStore extends Disposable implements IBrowserConnectionStore {
  declare readonly _serviceBrand: undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly _onDidChange = this._register(new Emitter<void>());
  readonly onDidChange: Event<void> = this._onDidChange.event;

  constructor(@IConfigService private readonly config: IConfigService) {
    super();
    if (config.onDidSectionChange !== undefined) {
      this._register(config.onDidSectionChange((event) => {
        if (event.domain === BROWSER_CONFIG_SECTION) this._onDidChange.fire();
      }));
    }
  }

  async list(): Promise<{ readonly connections: readonly BrowserConnectionRecord[]; readonly defaultBrowser?: string; readonly allowedBrowsers?: readonly string[]; readonly disabledSources?: readonly BrowserSourceId[]; readonly webbridgePresetRoute?: boolean }> {
    const current = await this.read();
    return { connections: Object.entries(current.connections).map(([id, entry]) => browserConnectionRecord({ ...entry, id }))
      .toSorted((a, b) => a.id.localeCompare(b.id)), defaultBrowser: current.defaultBrowser,
      ...(current.allowedBrowsers !== undefined ? { allowedBrowsers: current.allowedBrowsers } : {}),
      ...(current.disabledSources !== undefined ? { disabledSources: current.disabledSources } : {}),
      ...(current.webbridgePresetRoute !== undefined ? { webbridgePresetRoute: current.webbridgePresetRoute } : {}) };
  }

  async resolve(id: string): Promise<BrowserResolvedConnection> {
    if (!BrowserIdSchema.safeParse(id).success) throw new BrowserError('browser.invalid', 'Invalid browser connection id');
    const connections = (await this.read()).connections;
    const entry = Object.hasOwn(connections, id) ? connections[id] : undefined;
    if (entry === undefined) throw new BrowserError('browser.not_found', id === 'kimi-webbridge'
      ? 'Browser connection "kimi-webbridge" is not registered in Kiki. Save [browser_control.connections.kimi-webbridge] with type = "kimi-webbridge", name = "Kimi WebBridge", and enabled = true in config.toml, then check this connection again.'
      : id === 'webbridge-command'
        ? 'Browser connection "webbridge-command" is not registered in Kiki. Save [browser_control.connections.webbridge-command] with type = "webbridge-command", name = "Kimi WebBridge", and enabled = true in config.toml, then check this connection again.'
        : `Unknown browser connection "${id}"`);
    return { ...entry, id };
  }

  async upsert(id: string, input: BrowserConnectionInput): Promise<BrowserConnectionRecord> {
    if (!BrowserIdSchema.safeParse(id).success) throw new BrowserError('browser.invalid', 'Invalid browser connection id');
    const parsed = BrowserConnectionInputSchema.safeParse(input);
    if (!parsed.success) throw new BrowserError('browser.invalid', 'Invalid browser connection configuration', { cause: parsed.error });
    await this.change((current) => {
      const value = parsed.data;
      let entry: BrowserStoredConnection;
      if (value.type !== 'agent-browser-cdp') entry = value;
      else {
        const previous = current.connections[id];
        const endpointSecret = value.endpoint.action === 'set' ? value.endpoint.value
          : previous?.type === 'agent-browser-cdp' ? previous.endpointSecret : undefined;
        if (endpointSecret === undefined) throw new BrowserError('browser.invalid', 'A CDP endpoint is required for a new connection');
        entry = { type: value.type, name: value.name, enabled: value.enabled, driverPath: value.driverPath, endpointSecret };
      }
      return { ...current, connections: { ...current.connections, [id]: entry } };
    });
    return browserConnectionRecord(await this.resolve(id));
  }

  async remove(id: string): Promise<void> {
    await this.resolve(id);
    await this.change((current) => {
      const { connections: previousConnections, defaultBrowser, allowedBrowsers, ...rest } = current;
      const connections = { ...previousConnections };
      delete connections[id];
      return { ...rest, connections, defaultBrowser: defaultBrowser === id ? undefined : defaultBrowser,
        ...(allowedBrowsers !== undefined ? { allowedBrowsers: allowedBrowsers.filter((browser) => browser !== id) } : {}) };
    });
  }

  async setAllowed(browsers: readonly string[] | undefined): Promise<void> {
    await this.change((current) => {
      if (browsers === undefined) {
        const { allowedBrowsers: _omit, ...rest } = current;
        return rest;
      }
      const unique = [...new Set(browsers)];
      for (const browser of unique) {
        if (!BrowserIdSchema.safeParse(browser).success) throw new BrowserError('browser.invalid', 'Invalid browser connection id');
        if (!Object.hasOwn(current.connections, browser)) throw new BrowserError('browser.not_found', `Unknown browser connection "${browser}"`);
      }
      return { ...current, allowedBrowsers: unique };
    });
  }

  async setDisabledSources(sources: readonly BrowserSourceId[] | undefined): Promise<void> {
    await this.change((current) => {
      if (sources === undefined || sources.length === 0) {
        const { disabledSources: _omit, ...rest } = current;
        return rest;
      }
      const unique = [...new Set(sources)];
      for (const source of unique) {
        if (!BrowserSourceIdSchema.safeParse(source).success) throw new BrowserError('browser.invalid', 'Invalid browser source id');
      }
      return { ...current, disabledSources: unique };
    });
  }

  async setDefault(browser?: string): Promise<void> {
    await this.change((current) => {
      if (browser !== undefined) {
        if (!BrowserIdSchema.safeParse(browser).success) throw new BrowserError('browser.invalid', 'Invalid browser connection id');
        const connection = Object.hasOwn(current.connections, browser) ? current.connections[browser] : undefined;
        if (connection === undefined) throw new BrowserError('browser.not_found', `Unknown browser connection "${browser}"`);
        if (!connection.enabled) throw new BrowserError('browser.disabled', `Browser connection "${browser}" is disabled`);
      }
      return { ...current, defaultBrowser: browser };
    });
  }

  async revealEndpoint(id: string): Promise<string | undefined> {
    const connection = await this.resolve(id);
    return connection.type === 'agent-browser-cdp' ? connection.endpointSecret : undefined;
  }

  private async read(): Promise<BrowserConfig> {
    await this.config.ready;
    return BrowserConfigSchema.parse(this.config.get(BROWSER_CONFIG_SECTION));
  }

  private change(update: (current: BrowserConfig) => BrowserConfig): Promise<void> {
    const result = this.tail.then(async () => {
      const previous = await this.read();
      const stored = this.config.inspect(BROWSER_CONFIG_SECTION).userValue;
      const expected = stored === undefined ? undefined : JSON.parse(JSON.stringify(stored));
      const next = JSON.parse(JSON.stringify(update(previous)));
      await this.config.replaceSections({ [BROWSER_CONFIG_SECTION]: next }, ConfigTarget.User, { [BROWSER_CONFIG_SECTION]: expected });
      this._onDidChange.fire();
    });
    this.tail = result.catch(() => undefined);
    return result;
  }
}

registerScopedService(LifecycleScope.App, IBrowserConnectionStore, BrowserConnectionStore, ScopeActivation.OnDemand, 'browser');
