/**
 * outputLayerStore — manages user view preferences (active preset & view mode per session)
 * and holds the latest server OutputLayerConfiguration.
 *
 * It does NOT fabricate presets or duplicate derived results; derivation caching
 * is solely owned by the backend OutputLayerClient.
 */

import { useCallback, useRef, useSyncExternalStore } from 'react';
import {
  OUTPUT_LAYER_DEFAULT_PRESETS,
  OUTPUT_LAYER_DEFAULT_SETTINGS,
  hasConfiguredModel,
  type OutputLayerConfiguration,
  type OutputLayerPreset,
  type OutputLayerSettings,
  type OutputLayerSessionState,
  type OutputLayerViewMode,
} from './types';
import type { OutputLayerClient } from '../../lib/outputLayerClient';
import { useOptionalConnection } from '../../state/connection';
import { activeSpace, spaceStorage } from '../../lib/spaceStorage';

const STORAGE_SESSION_STATE_KEY = 'kiki.output-layer.sessions.v1';

/**
 * Before this key was space-namespaced, every home wrote the one plain key and
 * told its records apart only inside the value (`<home>:<server>:<session>`,
 * or `remote:<connection>:<server>:<session>` for a remote connection). A
 * subspace created after the change therefore reads an empty namespaced map
 * while its earlier choice still sits under the plain name. Read the plain map
 * once per process; callers decide which records it may use.
 */
function legacySessionMap(): Record<string, unknown> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const saved = localStorage.getItem(STORAGE_SESSION_STATE_KEY);
    if (saved === null) return {};
    const parsed = JSON.parse(saved) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * The records this home can claim by id. A remote connection's id
 * (`remote:<connection>:…`) carries no home, so it is never bulk-copied here;
 * `getSessionState` reads such a record only when the live connection asks for
 * exactly that id.
 */
function legacySessionStates(homeId: string, legacy: Record<string, unknown>): Record<string, OutputLayerSessionState> {
  const prefix = `${homeId}:`;
  return Object.fromEntries(
    Object.entries(legacy)
      .filter(([id, state]) => id.startsWith(prefix) && isSessionState(state)),
  ) as Record<string, OutputLayerSessionState>;
}

function isSessionState(value: unknown): value is OutputLayerSessionState {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface SavePresetOptions {
  settings?: OutputLayerSettings;
  client?: OutputLayerClient | null;
  sessionId?: string;
  contextKey?: string;
}

export interface OutputLayerStoreSnapshot {
  configuration: OutputLayerConfiguration | null;
  configurations: Record<string, OutputLayerConfiguration | null>;
  sessions: Record<string, OutputLayerSessionState>;
}

const DEFAULT_SESSION_STATE: OutputLayerSessionState = {
  activePresetId: null,
  viewMode: 'processed',
};

const FALLBACK_OUTPUT_LAYER_CONFIGURATION: OutputLayerConfiguration = {
  enabled: false,
  presets: [],
  settings: { ...OUTPUT_LAYER_DEFAULT_SETTINGS },
};

class OutputLayerStore {
  private activeClient: OutputLayerClient | null = null;
  private configuration: OutputLayerConfiguration | null = null;
  private configurations: Record<string, OutputLayerConfiguration | null> = {};
  private readonly legacySessions = activeSpace() === null ? {} : legacySessionMap();
  private sessions: Record<string, OutputLayerSessionState> = this.loadSessionStates();
  private listeners = new Set<() => void>();
  private snapshot: OutputLayerStoreSnapshot = {
    configuration: null,
    configurations: {},
    sessions: this.sessions,
  };

  private loadSessionStates(): Record<string, OutputLayerSessionState> {
    if (typeof localStorage === 'undefined') return {};
    let stored: Record<string, OutputLayerSessionState> = {};
    try {
      const saved = spaceStorage.getItem(STORAGE_SESSION_STATE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as unknown;
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          stored = Object.fromEntries(
            Object.entries(parsed as Record<string, unknown>).filter(([, value]) => isSessionState(value)),
          ) as Record<string, OutputLayerSessionState>;
        }
      }
    } catch {
      // Fallback to empty
    }
    const space = activeSpace();
    // The main space reads the legacy key itself, so there is nothing to migrate.
    if (space === null) return stored;
    // A value already stored for this space wins over the shared migration copy.
    return { ...legacySessionStates(space.homeId, this.legacySessions), ...stored };
  }

  private saveSessionStates() {
    if (typeof localStorage === 'undefined') return;
    try {
      spaceStorage.setItem(STORAGE_SESSION_STATE_KEY, JSON.stringify(this.sessions));
    } catch {
      // Ignore
    }
  }

  private notify() {
    this.snapshot = {
      configuration: this.configuration,
      configurations: { ...this.configurations },
      sessions: this.sessions,
    };
    this.listeners.forEach((listener) => listener());
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public getSnapshot = (): OutputLayerStoreSnapshot => {
    return this.snapshot;
  };

  public getActiveClient(): OutputLayerClient | null {
    return this.activeClient;
  }

  public setActiveClient(client: OutputLayerClient | null): void {
    this.activeClient = client;
  }

  // Configuration management via backend client
  public setConfiguration(config: OutputLayerConfiguration | null, contextKey?: string) {
    const previous = contextKey ? (this.configurations[contextKey] ?? null) : this.configuration;
    if (previous === config || (previous !== null && config !== null && JSON.stringify(previous) === JSON.stringify(config))) {
      return;
    }
    if (contextKey) {
      this.configurations[contextKey] = config;
    } else {
      this.configuration = config;
    }
    this.notify();
  }

  public getConfiguration(contextKey?: string): OutputLayerConfiguration | null {
    if (contextKey) {
      return this.configurations[contextKey] ?? null;
    }
    return this.configuration;
  }

  public async fetchConfiguration(
    client: OutputLayerClient,
    options?: { sessionId?: string; contextKey?: string },
  ): Promise<OutputLayerConfiguration> {
    try {
      const config = await client.configuration(options?.sessionId ? { sessionId: options.sessionId } : undefined);
      const prevScoped = options?.contextKey ? (this.configurations[options.contextKey] ?? null) : null;
      const prevGlobal = this.configuration;
      let changed = false;
      if (options?.contextKey) {
        if (prevScoped === null || JSON.stringify(prevScoped) !== JSON.stringify(config)) {
          this.configurations[options.contextKey] = config;
          changed = true;
        }
      }
      if (!options?.contextKey || !options?.sessionId) {
        if (prevGlobal === null || JSON.stringify(prevGlobal) !== JSON.stringify(config)) {
          this.configuration = config;
          changed = true;
        }
      }
      if (changed) this.notify();
      return config;
    } catch (err) {
      const prevScoped = options?.contextKey ? (this.configurations[options.contextKey] ?? null) : null;
      const prevGlobal = this.configuration;
      let changed = false;
      if (options?.contextKey && prevScoped !== FALLBACK_OUTPUT_LAYER_CONFIGURATION) {
        this.configurations[options.contextKey] = FALLBACK_OUTPUT_LAYER_CONFIGURATION;
        changed = true;
      }
      if ((!options?.contextKey || !options?.sessionId) && prevGlobal !== FALLBACK_OUTPUT_LAYER_CONFIGURATION) {
        this.configuration = FALLBACK_OUTPUT_LAYER_CONFIGURATION;
        changed = true;
      }
      if (changed) this.notify();
      throw err;
    }
  }

  public async saveConfiguration(
    client: OutputLayerClient,
    input: Pick<OutputLayerConfiguration, 'presets' | 'settings'>,
    options?: { sessionId?: string; contextKey?: string },
  ): Promise<OutputLayerConfiguration> {
    const updated = await client.configure(input);
    const effective = options?.sessionId
      ? await client.configuration({ sessionId: options.sessionId })
      : updated;
    if (options?.contextKey) {
      this.configurations[options.contextKey] = effective;
    }
    if (!options?.contextKey || !options?.sessionId) {
      this.configuration = effective;
    }
    this.notify();
    return effective;
  }

  // Session Preferences
  public getSessionState(sessionId?: string): OutputLayerSessionState {
    const id = sessionId ?? '__global__';
    const stored = this.sessions[id];
    if (stored !== undefined) return stored;
    // A remote connection's id carries no home, so the boot merge cannot claim
    // it. Read the exact id the live connection asks for, and only that one:
    // no other context's record is copied into this space.
    if (id.startsWith('remote:')) {
      const legacy = this.legacySessions[id];
      if (isSessionState(legacy)) return legacy;
    }
    return DEFAULT_SESSION_STATE;
  }

  public setActivePreset(sessionId: string | undefined, presetId: string | null) {
    const id = sessionId ?? '__global__';
    const current = this.getSessionState(id);
    const nextViewMode = presetId !== null ? 'processed' : current.viewMode;
    if (current.activePresetId === presetId && current.viewMode === nextViewMode && this.sessions[id] !== undefined) {
      return;
    }
    this.sessions = {
      ...this.sessions,
      [id]: {
        ...current,
        activePresetId: presetId,
        viewMode: nextViewMode,
      },
    };
    this.saveSessionStates();
    this.notify();
  }

  public setViewMode(sessionId: string | undefined, viewMode: OutputLayerViewMode) {
    const id = sessionId ?? '__global__';
    const current = this.getSessionState(id);
    if (current.viewMode === viewMode && this.sessions[id] !== undefined) {
      return;
    }
    this.sessions = {
      ...this.sessions,
      [id]: {
        ...current,
        viewMode,
      },
    };
    this.saveSessionStates();
    this.notify();
  }

  public getPresets(contextKey?: string): readonly OutputLayerPreset[] {
    if (contextKey && this.configurations[contextKey] !== undefined) {
      return this.configurations[contextKey]?.presets ?? [];
    }
    return this.configuration?.presets ?? OUTPUT_LAYER_DEFAULT_PRESETS;
  }

  public getPreset(presetId: string, contextKey?: string): OutputLayerPreset | undefined {
    return this.getPresets(contextKey).find((p) => p.id === presetId);
  }

  public async savePreset(
    preset: OutputLayerPreset,
    optionsOrSettings?: SavePresetOptions | OutputLayerSettings | OutputLayerClient | null,
    clientArg?: OutputLayerClient | null,
  ): Promise<OutputLayerConfiguration> {
    let activeClient: OutputLayerClient | null = null;
    let explicitSettings: OutputLayerSettings | undefined;
    let sessionId: string | undefined;
    let contextKey: string | undefined;

    if (optionsOrSettings && typeof (optionsOrSettings as OutputLayerClient).configuration === 'function') {
      activeClient = optionsOrSettings as OutputLayerClient;
    } else if (
      optionsOrSettings &&
      typeof optionsOrSettings === 'object' &&
      ('settings' in optionsOrSettings || 'client' in optionsOrSettings || 'sessionId' in optionsOrSettings || 'contextKey' in optionsOrSettings)
    ) {
      const opts = optionsOrSettings as SavePresetOptions;
      explicitSettings = opts.settings;
      sessionId = opts.sessionId;
      contextKey = opts.contextKey;
      if (opts.client !== undefined) {
        activeClient = opts.client;
      } else if (clientArg !== undefined) {
        activeClient = clientArg;
      } else {
        activeClient = this.activeClient;
      }
    } else {
      if (optionsOrSettings) {
        explicitSettings = optionsOrSettings as OutputLayerSettings;
      }
      if (clientArg !== undefined) {
        activeClient = clientArg;
      } else {
        activeClient = this.activeClient;
      }
    }

    if (!activeClient) {
      throw new Error('Output layer client not connected');
    }

    const currentPresets = [...this.getPresets(contextKey)];
    const index = currentPresets.findIndex((p) => p.id === preset.id);
    const nextPresets = index >= 0
      ? currentPresets.map((p, i) => (i === index ? preset : p))
      : [...currentPresets, preset];
    const currentConfig = contextKey ? this.configurations[contextKey] : this.configuration;
    const settings = explicitSettings ?? currentConfig?.settings ?? this.configuration?.settings ?? OUTPUT_LAYER_DEFAULT_SETTINGS;

    return this.saveConfiguration(
      activeClient,
      { presets: nextPresets, settings },
      { sessionId, contextKey },
    );
  }

  public async deletePreset(
    presetId: string,
    optionsOrClient?: { client?: OutputLayerClient | null; sessionId?: string; contextKey?: string } | OutputLayerClient | null,
    clientArg?: OutputLayerClient | null,
  ): Promise<OutputLayerConfiguration> {
    let activeClient: OutputLayerClient | null = null;
    let sessionId: string | undefined;
    let contextKey: string | undefined;

    if (optionsOrClient && typeof (optionsOrClient as OutputLayerClient).configuration === 'function') {
      activeClient = optionsOrClient as OutputLayerClient;
    } else if (
      optionsOrClient &&
      typeof optionsOrClient === 'object' &&
      ('client' in optionsOrClient || 'sessionId' in optionsOrClient || 'contextKey' in optionsOrClient)
    ) {
      const opts = optionsOrClient as { client?: OutputLayerClient | null; sessionId?: string; contextKey?: string };
      sessionId = opts.sessionId;
      contextKey = opts.contextKey;
      if (opts.client !== undefined) {
        activeClient = opts.client;
      } else if (clientArg !== undefined) {
        activeClient = clientArg;
      } else {
        activeClient = this.activeClient;
      }
    } else {
      if (clientArg !== undefined) {
        activeClient = clientArg;
      } else if (optionsOrClient !== undefined) {
        activeClient = optionsOrClient as OutputLayerClient | null;
      } else {
        activeClient = this.activeClient;
      }
    }

    if (!activeClient) {
      throw new Error('Output layer client not connected');
    }

    const currentPresets = [...this.getPresets(contextKey)];
    const nextPresets = currentPresets.filter((p) => p.id !== presetId);
    const currentConfig = contextKey ? this.configurations[contextKey] : this.configuration;
    const settings = currentConfig?.settings ?? this.configuration?.settings ?? OUTPUT_LAYER_DEFAULT_SETTINGS;

    return this.saveConfiguration(
      activeClient,
      { presets: nextPresets, settings },
      { sessionId, contextKey },
    );
  }

  public getActivePreset(sessionId?: string, contextKey?: string): OutputLayerPreset | undefined {
    const state = this.getSessionState(sessionId);
    if (!state.activePresetId) return undefined;
    return this.getPreset(state.activePresetId, contextKey);
  }
}

export const outputLayerStore = new OutputLayerStore();

/**
 * Hook to consume Output Layer state and configuration for a given session.
 */
export function useOutputLayer(sessionId?: string) {
  const connection = useOptionalConnection();
  const scopeKey = connection?.spaceKey ?? connection?.scopeId ?? 'local';
  const serverId = connection?.meta?.server_id ?? '';
  const contextKey = `${scopeKey}:${serverId}:${sessionId ?? '__all__'}`;

  const sessionKey = connection ? contextKey : sessionId;
  const hasConnection = connection !== null;
  const sliceRef = useRef<{
    readonly configuration: OutputLayerConfiguration | null;
    readonly sessionState: OutputLayerSessionState;
  } | null>(null);
  const getSlice = useCallback(() => {
    const snapshot = outputLayerStore.getSnapshot();
    const configuration = hasConnection
      ? snapshot.configurations[contextKey] ?? null
      : snapshot.configurations[contextKey] ?? snapshot.configuration;
    const sessionState = outputLayerStore.getSessionState(sessionKey);
    const previous = sliceRef.current;
    if (
      previous !== null &&
      previous.configuration === configuration &&
      previous.sessionState.activePresetId === sessionState.activePresetId &&
      previous.sessionState.viewMode === sessionState.viewMode
    ) {
      return previous;
    }
    const next = { configuration, sessionState };
    sliceRef.current = next;
    return next;
  }, [contextKey, hasConnection, sessionKey]);
  const { configuration, sessionState } = useSyncExternalStore(outputLayerStore.subscribe, getSlice, getSlice);
  const isPluginEnabled = configuration?.enabled ?? false;
  const presets = configuration?.presets ?? OUTPUT_LAYER_DEFAULT_PRESETS;
  const settings = configuration?.settings ?? OUTPUT_LAYER_DEFAULT_SETTINGS;

  const activePreset = sessionState.activePresetId
    ? presets.find((p) => p.id === sessionState.activePresetId)
    : undefined;

  const isModelConfigured = hasConfiguredModel(activePreset);
  const isOutputLayerActive = Boolean(isPluginEnabled && activePreset !== undefined);
  const isProcessingEnabled = Boolean(isOutputLayerActive && isModelConfigured);

  return {
    contextKey,
    configuration,
    isPluginEnabled,
    presets,
    settings,
    activePresetId: sessionState.activePresetId,
    activePreset,
    isModelConfigured,
    isOutputLayerActive,
    viewMode: sessionState.viewMode,
    isProcessingEnabled,
    setActivePreset: (presetId: string | null) =>
      outputLayerStore.setActivePreset(sessionKey, presetId),
    setViewMode: (viewMode: OutputLayerViewMode) =>
      outputLayerStore.setViewMode(sessionKey, viewMode),
    savePreset: (
      preset: OutputLayerPreset,
      settingsOrOptions?: OutputLayerSettings | SavePresetOptions | OutputLayerClient | null,
      client?: OutputLayerClient | null,
    ) => {
      if (settingsOrOptions && typeof (settingsOrOptions as OutputLayerClient).configuration === 'function') {
        return outputLayerStore.savePreset(preset, {
          client: settingsOrOptions as OutputLayerClient,
          sessionId,
          contextKey,
        });
      }
      if (
        settingsOrOptions &&
        typeof settingsOrOptions === 'object' &&
        ('settings' in settingsOrOptions || 'client' in settingsOrOptions || 'sessionId' in settingsOrOptions || 'contextKey' in settingsOrOptions)
      ) {
        return outputLayerStore.savePreset(preset, {
          sessionId,
          contextKey,
          ...(settingsOrOptions as SavePresetOptions),
        });
      }
      return outputLayerStore.savePreset(preset, {
        settings: settingsOrOptions as OutputLayerSettings | undefined,
        client,
        sessionId,
        contextKey,
      });
    },
    saveConfiguration: (
      client: OutputLayerClient,
      input: Pick<OutputLayerConfiguration, 'presets' | 'settings'>,
      options?: { sessionId?: string; contextKey?: string },
    ) => outputLayerStore.saveConfiguration(client, input, { sessionId, contextKey, ...options }),
    deletePreset: (
      presetId: string,
      optionsOrClient?: { client?: OutputLayerClient | null; sessionId?: string; contextKey?: string } | OutputLayerClient | null,
      client?: OutputLayerClient | null,
    ) => {
      if (optionsOrClient && typeof (optionsOrClient as OutputLayerClient).configuration === 'function') {
        return outputLayerStore.deletePreset(presetId, {
          client: optionsOrClient as OutputLayerClient,
          sessionId,
          contextKey,
        });
      }
      if (
        optionsOrClient &&
        typeof optionsOrClient === 'object' &&
        ('client' in optionsOrClient || 'sessionId' in optionsOrClient || 'contextKey' in optionsOrClient)
      ) {
        return outputLayerStore.deletePreset(presetId, {
          sessionId,
          contextKey,
          ...optionsOrClient,
        });
      }
      return outputLayerStore.deletePreset(presetId, {
        client: (optionsOrClient as OutputLayerClient | null | undefined) ?? client,
        sessionId,
        contextKey,
      });
    },
  };
}
