// @vitest-environment jsdom

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NATIVE_TOOL_REDACTED_SENTINEL,
  patchModelRequestSchema,
  patchProviderRequestSchema,
  type GetModelResponse,
  type ModelCatalogItem,
  type NativeToolsConfig,
  type ProviderCatalogItem,
} from '@kiki/protocol';

import { I18nProvider } from '../../i18n';
import { ProviderEditor } from '../ProviderFields';
import { NativeToolsEditor } from './NativeToolsEditor';
import { updateConfigSlot, updateReplayScopeHeaders } from './nativeToolsDraft';
import { ProviderModelsHarness } from './testProviderModels';
import { pickValue } from './testControls';

const listDiscoveredModels = vi.fn();
const listModels = vi.fn();
const getConfig = vi.fn();
const listProviders = vi.fn();
const getProviderEntity = vi.fn();
const getCatalogProvider = vi.fn();
const listProviderHealth = vi.fn();
const getModel = vi.fn();
const updateModel = vi.fn();
const updateProvider = vi.fn();
const deleteModel = vi.fn();
const deleteProviderEntity = vi.fn();
const listRecipes = vi.fn();

vi.mock('../../state/connection', () => ({
  useConnection: () => ({
    client: {
      listDiscoveredModels,
      listModels,
      getConfig,
      listProviders,
      getProviderEntity,
      getCatalogProvider,
      listProviderHealth,
      getModel,
      updateModel,
      updateProvider,
      deleteModel,
      deleteProviderEntity,
      listRecipes,
    },
    config: { url: 'https://server.example.test/', token: 'test-token' },
  }),
}));

const containers: HTMLDivElement[] = [];
const roots: Root[] = [];

beforeAll(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  for (const container of containers.splice(0)) container.remove();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

function setNativeTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  descriptor?.set?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flushUi(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('NativeToolsEditor direct interactions', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('kiki.locale', 'zh');
  });

  it('supports templates across all 3 protocols, 4 local_policy states, custom headers, and arbitrary unknown upstream tools', async () => {
    const snapshots: Array<NativeToolsConfig | undefined> = [];

    function Harness() {
      const [config, setConfig] = useState<NativeToolsConfig | undefined>(undefined);
      return (
        <NativeToolsEditor
          scope="model"
          entityId="openai/gpt-5"
          value={config}
          onChange={(next) => {
            snapshots.push(next);
            setConfig(next);
          }}
          effectiveProtocol="openai_responses"
          providerNativeTools={{
            openai_responses: [{ type: 'web_search' }],
          }}
          effectiveNativeTools={{
            openai_responses: [{ type: 'web_search' }],
          }}
          nativeToolSources={{
            openai_responses: 'provider',
            anthropic: 'none',
            'google-genai': 'none',
          }}
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <Harness />
        </I18nProvider>,
      );
    });

    // Starts inheriting from provider with preview visible.
    expect(container.querySelector('[data-native-tools-source="provider"]')?.textContent).toContain('继承自渠道');
    expect(container.querySelector('[data-native-tools-inherited-preview="openai_responses"]')?.textContent).toContain('web_search');

    // Clicking a template forks inherited slot and appends code_interpreter.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-template="code_interpreter"]')?.click();
    });
    expect(container.querySelector('[data-native-tools-source="model"]')?.textContent).toContain('模型自身');
    expect(snapshots.at(-1)?.openai_responses).toEqual([
      { type: 'web_search' },
      { type: 'code_interpreter', container: { type: 'auto' } },
    ]);

    // Toggle first item off -> sets enabled: false cleanly.
    const toggle = container.querySelector<HTMLInputElement>('[data-native-tools-item-toggle="0"]');
    expect(toggle?.checked).toBe(true);
    await act(async () => {
      toggle!.click();
    });
    expect(snapshots.at(-1)?.openai_responses).toEqual([
      { type: 'web_search', enabled: false },
      { type: 'code_interpreter', container: { type: 'auto' } },
    ]);

    // Change local_policy across the 4-state picker.
    await pickValue(container, '[data-native-tools-local-policy]', 'replace');
    expect(snapshots.at(-1)?.openai_responses).toEqual({
      local_policy: 'replace',
      tools: [
        { type: 'web_search', enabled: false },
        { type: 'code_interpreter', container: { type: 'auto' } },
      ],
    });

    // Switch to Anthropic tab, add template, open advanced options, add custom header, and accept unknown upstream JSON.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-tab="anthropic"]')?.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-template="code_execution_20250522"]')?.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-slot-advanced-toggle="anthropic"]')?.click();
    });
    const rawJson = container.querySelector<HTMLTextAreaElement>('[data-native-tools-raw-json="anthropic"]');
    expect(rawJson).not.toBeNull();
    const unknownSlot = {
      headers: { 'anthropic-beta': 'code-execution-2025-05-22' },
      local_policy: 'exclusive_native',
      tools: [
        { type: 'future_upstream_tool_2029', custom_flag: true, nested: { tier: 'fast' } },
      ],
    };
    await act(async () => {
      setNativeTextareaValue(rawJson!, JSON.stringify(unknownSlot, null, 2));
    });
    expect(snapshots.at(-1)?.anthropic).toEqual(unknownSlot);
    expect(container.querySelector('[data-native-tools-items="anthropic"]')?.textContent).toContain('future_upstream_tool_2029');

    // Switch to Google GenAI tab and insert googleSearch template.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-tab="google-genai"]')?.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-template="googleSearch"]')?.click();
    });
    expect(snapshots.at(-1)?.['google-genai']).toEqual([{ googleSearch: {} }]);
  });
});

describe('ModelEditor & ProviderEditor sparse PATCH and local validation isolation', () => {
  const PROVIDER: ProviderCatalogItem = {
    id: 'openai-main',
    type: 'openai_responses',
    base_url: 'https://api.openai.com/v1',
    default_model: 'openai-main/gpt-5',
    has_api_key: true,
    status: 'connected',
    models: ['openai-main/gpt-5'],
    native_tools: {
      openai_responses: [{ type: 'web_search' }],
    },
  };

  const MODEL_ITEM: ModelCatalogItem = {
    id: 'openai-main/gpt-5',
    provider_id: 'openai-main',
    remote_id: 'gpt-5',
    display_name: 'GPT-5',
    max_context_size: 200000,
    capabilities: ['chat'],
    support_efforts: ['high'],
    effective_protocol: 'openai_responses',
    native_tools: {
      openai_responses: [{ type: 'web_search' }],
      anthropic: [{ type: 'web_search_20250305', name: 'web_search' }],
    },
    native_tool_sources: {
      openai_responses: 'model',
      anthropic: 'model',
      'google-genai': 'none',
    },
  };

  let storedEntity: GetModelResponse;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('kiki.locale', 'en');
    storedEntity = {
      id: 'openai-main/gpt-5',
      provider_id: 'openai-main',
      provider_source: 'provider',
      remote_id: 'gpt-5',
      display_name: 'GPT-5',
      max_context_size: 200000,
      capabilities: ['chat'],
      support_efforts: ['high'],
      effective_protocol: 'openai_responses',
      effective_parameters: {},
      parameter_sources: {},
      native_tools: {
        openai_responses: [{ type: 'web_search' }],
        anthropic: [{ type: 'web_search_20250305', name: 'web_search' }],
      },
      provider_native_tools: {
        openai_responses: [{ type: 'web_search' }],
      },
      effective_native_tools: {
        openai_responses: [{ type: 'web_search' }],
        anthropic: [{ type: 'web_search_20250305', name: 'web_search' }],
      },
      native_tool_sources: {
        openai_responses: 'model',
        anthropic: 'model',
        'google-genai': 'none',
      },
      revision: 'rev-1',
      issues: [],
    };
    listDiscoveredModels.mockReset().mockResolvedValue({ items: [] });
    listModels.mockReset().mockResolvedValue({ items: [MODEL_ITEM] });
    listProviders.mockReset().mockResolvedValue({ items: [PROVIDER] });
    getProviderEntity.mockReset().mockResolvedValue({ ...PROVIDER, revision: 'rev-p1', custom_header_keys: [], env_keys: [] });
    getCatalogProvider.mockReset().mockResolvedValue({ id: 'openai-main', models: [] });
    listProviderHealth.mockReset().mockResolvedValue({ items: [] });
    getConfig.mockReset().mockResolvedValue({ default_model: 'openai-main/gpt-5', default_provider: 'openai-main' });
    listRecipes.mockReset().mockResolvedValue([]);
    getModel.mockReset().mockImplementation(async () => structuredClone(storedEntity));
    updateModel.mockReset().mockImplementation(async (_id: string, body: Record<string, unknown>) => {
      const parsed = patchModelRequestSchema.parse(body);
      const nextNative = parsed.native_tools === undefined
        ? storedEntity.native_tools
        : parsed.native_tools === null
          ? undefined
          : {
              ...storedEntity.native_tools,
              ...(parsed.native_tools.openai_responses === null
                ? { openai_responses: undefined }
                : parsed.native_tools.openai_responses !== undefined
                  ? { openai_responses: parsed.native_tools.openai_responses }
                  : {}),
              ...(parsed.native_tools.anthropic === null
                ? { anthropic: undefined }
                : parsed.native_tools.anthropic !== undefined
                  ? { anthropic: parsed.native_tools.anthropic }
                  : {}),
              ...(parsed.native_tools['google-genai'] === null
                ? { 'google-genai': undefined }
                : parsed.native_tools['google-genai'] !== undefined
                  ? { 'google-genai': parsed.native_tools['google-genai'] }
                  : {}),
            };
      if (nextNative !== undefined) {
        for (const key of Object.keys(nextNative) as Array<keyof NativeToolsConfig>) {
          if (nextNative[key] === undefined) delete nextNative[key];
        }
      }
      storedEntity = {
        ...storedEntity,
        ...(typeof parsed.display_name === 'string' ? { display_name: parsed.display_name } : {}),
        native_tools: nextNative !== undefined && Object.keys(nextNative).length > 0 ? nextNative : undefined,
        native_tool_sources: {
          openai_responses: nextNative?.openai_responses !== undefined ? 'model' : 'provider',
          anthropic: nextNative?.anthropic !== undefined ? 'model' : 'none',
          'google-genai': nextNative?.['google-genai'] !== undefined ? 'model' : 'none',
        },
        revision: `rev-${Number(storedEntity.revision.replace('rev-', '')) + 1}`,
      };
      return structuredClone(storedEntity);
    });
    updateProvider.mockReset().mockImplementation(async (_id: string, body: Record<string, unknown>) => {
      patchProviderRequestSchema.parse(body);
      return { ...PROVIDER, revision: 'rev-p2' };
    });
  });

  async function openModelEditor(): Promise<HTMLDivElement> {
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider>
            <MemoryRouter initialEntries={['/settings/ai?tab=providers']}>
              <ProviderModelsHarness />
            </MemoryRouter>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushUi();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-row="openai-main/gpt-5"] button[aria-expanded]')?.click();
    });
    await flushUi();
    return container;
  }

  it('sends sparse PATCH [] on disable and null on restore inherit without touching untouched sibling slots', async () => {
    const container = await openModelEditor();

    // 1. Disable openai_responses slot -> sparse PATCH sends { native_tools: { openai_responses: [] } }.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-disable="openai_responses"]')?.click();
    });
    expect(container.querySelector('[data-native-tools-source="disabled"]')).not.toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-editor-actions] > button')?.click();
    });
    await flushUi();

    expect(updateModel).toHaveBeenCalledTimes(1);
    const firstBody = updateModel.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(firstBody['native_tools']).toEqual({ openai_responses: [] });

    // 2. Restore inherit on openai_responses -> sparse PATCH sends { native_tools: { openai_responses: null } }.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-inherit="openai_responses"]')?.click();
    });
    expect(container.querySelector('[data-native-tools-source="provider"]')).not.toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-editor-actions] > button')?.click();
    });
    await flushUi();

    expect(updateModel).toHaveBeenCalledTimes(2);
    const secondBody = updateModel.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(secondBody['native_tools']).toEqual({ openai_responses: null });
    expect(storedEntity.native_tools?.anthropic).toEqual([{ type: 'web_search_20250305', name: 'web_search' }]);
  });

  it('isolates invalid JSON to its slot without clobbering user text or blocking unrelated saves', async () => {
    const container = await openModelEditor();

    // Open raw JSON for openai_responses and type invalid JSON.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-slot-advanced-toggle="openai_responses"]')?.click();
    });
    const rawTextarea = container.querySelector<HTMLTextAreaElement>('[data-native-tools-raw-json="openai_responses"]');
    expect(rawTextarea).not.toBeNull();

    const broken = '{ "tools": [broken';
    await act(async () => {
      setNativeTextareaValue(rawTextarea!, broken);
    });

    // Inline error appears and user's typed text is preserved verbatim.
    expect(container.querySelector('[data-native-tools-slot-error="openai_responses"]')).not.toBeNull();
    expect(rawTextarea!.value).toBe(broken);

    // Edit an unrelated field (Display name) and save -> MUST NOT be blocked by the broken native tool slot!
    const displayNameInput = container.querySelector<HTMLInputElement>('input[placeholder="gpt-5"]');
    expect(displayNameInput).not.toBeNull();
    await act(async () => {
      setNativeInputValue(displayNameInput!, 'GPT-5 Renamed');
    });

    const saveBtn = container.querySelector<HTMLButtonElement>('[data-model-editor-actions] > button');
    expect(saveBtn?.disabled).toBe(false);
    await act(async () => {
      saveBtn!.click();
    });
    await flushUi();

    expect(updateModel).toHaveBeenCalledTimes(1);
    const savedPatch = updateModel.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(savedPatch['display_name']).toBe('GPT-5 Renamed');
    expect('native_tools' in savedPatch).toBe(false);

    // After unrelated save finishes, broken raw text & inline error stay preserved (never overwritten with default).
    const textareaAfter = container.querySelector<HTMLTextAreaElement>('[data-native-tools-raw-json="openai_responses"]');
    expect(textareaAfter?.value).toBe(broken);
    expect(container.querySelector('[data-native-tools-slot-error="openai_responses"]')).not.toBeNull();
  });

  it('saves provider-level baseline native_tools via sparse ProviderEditor PATCH', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider>
            <MemoryRouter>
              <ProviderEditor
                provider={PROVIDER}
                models={[MODEL_ITEM]}
                defaultOpen
                onSaved={async () => {}}
              />
            </MemoryRouter>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushUi();

    // Switch to Google GenAI tab inside provider native tools baseline and add googleSearch.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-scope="provider"] [data-native-tools-tab="google-genai"]')?.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-scope="provider"] [data-native-tools-template="googleSearch"]')?.click();
    });

    const saveBtn = container.querySelector<HTMLButtonElement>('[data-provider-save="openai-main"]');
    expect(saveBtn).not.toBeNull();
    expect(saveBtn?.disabled).toBe(false);

    await act(async () => {
      saveBtn!.click();
    });
    await flushUi();

    expect(updateProvider).toHaveBeenCalledTimes(1);
    const providerBody = updateProvider.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(providerBody['native_tools']).toEqual({ 'google-genai': [{ googleSearch: {} }] });
  });
});

describe('NativeToolsEditor R1 regressions (G1-G4)', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('kiki.locale', 'zh');
  });

  it('G1: adding an empty header row or typing {} in request_config on an inherited slot never flips to [] or unmounts controls', async () => {
    const onChange = vi.fn<(next: NativeToolsConfig | undefined) => void>();

    function Harness() {
      const [config, setConfig] = useState<NativeToolsConfig | undefined>(undefined);
      return (
        <NativeToolsEditor
          scope="model"
          entityId="openai/gpt-5"
          value={config}
          onChange={(next) => {
            onChange(next);
            setConfig(next);
          }}
          effectiveProtocol="openai_responses"
          providerNativeTools={{ openai_responses: [{ type: 'web_search' }] }}
          effectiveNativeTools={{ openai_responses: [{ type: 'web_search' }] }}
          nativeToolSources={{ openai_responses: 'provider' }}
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <Harness />
        </I18nProvider>,
      );
    });

    // Open slot advanced options on inherited slot.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-slot-advanced-toggle="openai_responses"]')?.click();
    });

    // Click "+ 添加请求头": adds a local draft row, MUST NOT call onChange or flip slot to [].
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-add-header="openai_responses"]')?.click();
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(container.querySelector('[data-native-tools-source="provider"]')).not.toBeNull();
    expect(container.querySelector('[data-native-tools-disabled-notice="openai_responses"]')).toBeNull();
    const headerNameInput = container.querySelector<HTMLInputElement>('input[aria-label="请求头名称 1"]');
    expect(headerNameInput).not.toBeNull();

    // Typing "{}" in request_config: MUST NOT call onChange, flip to [], or unmount textarea.
    const reqConfigTextarea = container.querySelector<HTMLTextAreaElement>('[data-native-tools-request-config="openai_responses"]');
    expect(reqConfigTextarea).not.toBeNull();
    await act(async () => {
      setNativeTextareaValue(reqConfigTextarea!, '{}');
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(container.querySelector('[data-native-tools-source="provider"]')).not.toBeNull();
    expect(container.querySelector('[data-native-tools-request-config="openai_responses"]')).not.toBeNull();

    // Now type a real header name + value on the inherited slot -> MUST preserve inherited web_search tool!
    await act(async () => {
      setNativeInputValue(headerNameInput!, 'x-custom-flag');
    });
    const headerValueInput = container.querySelector<HTMLInputElement>('input[aria-label="请求头值 1"]');
    await act(async () => {
      setNativeInputValue(headerValueInput!, 'enabled');
    });
    const lastCall = onChange.mock.calls.at(-1)?.[0];
    expect(lastCall?.openai_responses).toEqual({
      headers: { 'x-custom-flag': 'enabled' },
      tools: [{ type: 'web_search' }],
    });
  });

  it('G1: clearing the last metadata on a zero-tool non-disabled slot returns undefined instead of []', async () => {
    const snapshots: Array<NativeToolsConfig | undefined> = [];

    function Harness() {
      const [config, setConfig] = useState<NativeToolsConfig | undefined>({
        openai_responses: {
          tools: [],
          headers: { 'x-trace': '1' },
        },
      });
      return (
        <NativeToolsEditor
          scope="model"
          entityId="openai/gpt-5"
          value={config}
          onChange={(next) => {
            snapshots.push(next);
            setConfig(next);
          }}
          effectiveProtocol="openai_responses"
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <Harness />
        </I18nProvider>,
      );
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-slot-advanced-toggle="openai_responses"]')?.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="移除请求头 x-trace"]')?.click();
    });

    expect(snapshots.at(-1)).toBeUndefined();
    expect(container.querySelector('[data-native-tools-disabled-notice="openai_responses"]')).toBeNull();
    expect(container.querySelector('[data-native-tools-source="none"]')).not.toBeNull();
  });

  it('G2: preserves top-level max_pause_turns and summary_limits when clearing the last slot or replay_scope_headers', async () => {
    const initial: NativeToolsConfig = {
      openai_responses: [{ type: 'web_search' }],
      replay_scope_headers: ['x-cpr-replay-scope'],
      max_pause_turns: 8,
      summary_limits: { max_sources: 30, max_stdout_chars: 2048 },
    };

    const afterSlotCleared = updateConfigSlot(initial, 'openai_responses', undefined);
    expect(afterSlotCleared).toEqual({
      replay_scope_headers: ['x-cpr-replay-scope'],
      max_pause_turns: 8,
      summary_limits: { max_sources: 30, max_stdout_chars: 2048 },
    });

    const afterReplayCleared = updateReplayScopeHeaders(afterSlotCleared, []);
    expect(afterReplayCleared).toEqual({
      max_pause_turns: 8,
      summary_limits: { max_sources: 30, max_stdout_chars: 2048 },
    });

    // Also verify via live Restore Inherit click in NativeToolsEditor.
    const snapshots: Array<NativeToolsConfig | undefined> = [];
    function Harness() {
      const [config, setConfig] = useState<NativeToolsConfig | undefined>({
        openai_responses: [{ type: 'web_search' }],
        max_pause_turns: 6,
        summary_limits: { max_sources: 12 },
      });
      return (
        <NativeToolsEditor
          scope="model"
          entityId="openai/gpt-5"
          value={config}
          onChange={(next) => {
            snapshots.push(next);
            setConfig(next);
          }}
          effectiveProtocol="openai_responses"
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <Harness />
        </I18nProvider>,
      );
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-inherit="openai_responses"]')?.click();
    });
    expect(snapshots.at(-1)).toEqual({
      max_pause_turns: 6,
      summary_limits: { max_sources: 12 },
    });
  });

  it('G3: strips redacted credential sentinels when forking provider baseline to model and preserves untouched sentinels + stable DOM input nodes on same-slot edits', async () => {
    const forkSnapshots: Array<NativeToolsConfig | undefined> = [];

    function ForkHarness() {
      const [config, setConfig] = useState<NativeToolsConfig | undefined>(undefined);
      const providerSlot = {
        headers: {
          Authorization: NATIVE_TOOL_REDACTED_SENTINEL,
          'anthropic-beta': 'code-execution-2025-05-22',
        },
        tools: [
          {
            type: 'mcp',
            server_label: 'docs',
            authorization: NATIVE_TOOL_REDACTED_SENTINEL,
            headers: { 'x-api-key': NATIVE_TOOL_REDACTED_SENTINEL },
          },
        ],
      };
      return (
        <NativeToolsEditor
          scope="model"
          entityId="openai/gpt-5"
          value={config}
          onChange={(next) => {
            forkSnapshots.push(next);
            setConfig(next);
          }}
          effectiveProtocol="openai_responses"
          providerNativeTools={{ openai_responses: providerSlot }}
          effectiveNativeTools={{ openai_responses: providerSlot }}
          nativeToolSources={{ openai_responses: 'provider' }}
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <ForkHarness />
        </I18nProvider>,
      );
    });

    // Preview warns that inherited provider slot contains redacted credentials.
    expect(container.querySelector('[data-native-tools-inherited-redacted="openai_responses"]')).not.toBeNull();

    // Click "基于此项自定义": strips all '••••••••' sentinels and never writes literal placeholder into model slot.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-fork="openai_responses"]')?.click();
    });
    const forked = forkSnapshots.at(-1);
    expect(JSON.stringify(forked)).not.toContain(NATIVE_TOOL_REDACTED_SENTINEL);
    expect(forked?.openai_responses).toEqual({
      headers: { 'anthropic-beta': 'code-execution-2025-05-22' },
      tools: [{ type: 'mcp', server_label: 'docs' }],
    });
    const notice = container.querySelector('[data-native-tools-redacted-fork-notice="openai_responses"]');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain('Authorization');
    expect(notice?.textContent).toContain('authorization');

    // Same-slot editing: stable header input identity across parent re-render + retaining redacted sentinel when left blank or editing sibling headers.
    const sameSlotSnapshots: Array<NativeToolsConfig | undefined> = [];
    let forceRerender: (() => void) | undefined;

    function SameSlotHarness() {
      const [, setTick] = useState(0);
      forceRerender = () => { setTick((n) => n + 1); };
      const [config, setConfig] = useState<NativeToolsConfig | undefined>({
        openai_responses: {
          headers: { Authorization: NATIVE_TOOL_REDACTED_SENTINEL },
          tools: [{ type: 'web_search' }],
        },
      });
      return (
        <NativeToolsEditor
          scope="provider"
          entityId="openai-main"
          value={config}
          onChange={(next) => {
            sameSlotSnapshots.push(next);
            setConfig(next);
          }}
          effectiveProtocol="openai_responses"
        />
      );
    }

    const sameContainer = document.createElement('div');
    document.body.append(sameContainer);
    containers.push(sameContainer);
    const sameRoot = createRoot(sameContainer);
    roots.push(sameRoot);
    await act(async () => {
      sameRoot.render(
        <I18nProvider>
          <SameSlotHarness />
        </I18nProvider>,
      );
    });

    await act(async () => {
      sameContainer.querySelector<HTMLButtonElement>('[data-native-tools-slot-advanced-toggle="openai_responses"]')?.click();
    });
    expect(sameContainer.querySelector('[data-native-tools-header-redacted="Authorization"]')).not.toBeNull();
    const authInputBefore = sameContainer.querySelector<HTMLInputElement>('input[aria-label="请求头值 1"]');
    expect(authInputBefore).not.toBeNull();

    // Parent re-render must NOT recreate or unmount the committed header <input> (no render-phase ++seq key churn).
    await act(async () => {
      forceRerender?.();
    });
    const authInputAfter = sameContainer.querySelector<HTMLInputElement>('input[aria-label="请求头值 1"]');
    expect(authInputAfter).toBe(authInputBefore);

    // Clearing a redacted header value to blank retains NATIVE_TOOL_REDACTED_SENTINEL instead of overwriting with "".
    await act(async () => {
      setNativeInputValue(authInputAfter!, '');
    });
    // Add a sibling header -> Authorization still retains sentinel.
    await act(async () => {
      sameContainer.querySelector<HTMLButtonElement>('[data-native-tools-add-header="openai_responses"]')?.click();
    });
    const siblingName = sameContainer.querySelector<HTMLInputElement>('input[aria-label="请求头名称 2"]');
    const siblingVal = sameContainer.querySelector<HTMLInputElement>('input[aria-label="请求头值 2"]');
    await act(async () => {
      setNativeInputValue(siblingName!, 'x-org');
    });
    await act(async () => {
      setNativeInputValue(siblingVal!, 'acme');
    });
    expect(sameSlotSnapshots.at(-1)?.openai_responses).toEqual({
      headers: {
        Authorization: NATIVE_TOOL_REDACTED_SENTINEL,
        'x-org': 'acme',
      },
      tools: [{ type: 'web_search' }],
    });
  });

  it('G4: toggling a sibling tool checkbox preserves invalid JSON buffers on other tools and request_config', async () => {
    function Harness() {
      const [config, setConfig] = useState<NativeToolsConfig | undefined>({
        openai_responses: [
          { type: 'web_search' },
          { type: 'code_interpreter', container: { type: 'auto' } },
        ],
      });
      return (
        <NativeToolsEditor
          scope="model"
          entityId="openai/gpt-5"
          value={config}
          onChange={setConfig}
          effectiveProtocol="openai_responses"
        />
      );
    }

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <Harness />
        </I18nProvider>,
      );
    });

    // Open tool 0 JSON editor and type unfinished invalid JSON.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-item-edit="0"]')?.click();
    });
    const item0Textarea = container.querySelector<HTMLTextAreaElement>('[data-native-tools-item-json="0"]');
    const brokenItemJson = '{"type": "web_search", "extra": ';
    await act(async () => {
      setNativeTextareaValue(item0Textarea!, brokenItemJson);
    });
    expect(container.querySelector('[data-native-tools-item-error="0"]')).not.toBeNull();

    // Open slot advanced and type invalid JSON in request_config.
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-tools-slot-advanced-toggle="openai_responses"]')?.click();
    });
    const reqConfigTextarea = container.querySelector<HTMLTextAreaElement>('[data-native-tools-request-config="openai_responses"]');
    const brokenReqConfig = '{"temperature": ';
    await act(async () => {
      setNativeTextareaValue(reqConfigTextarea!, brokenReqConfig);
    });
    expect(container.querySelector('[data-native-tools-request-config-error="openai_responses"]')).not.toBeNull();

    // Toggle sibling tool 1 checkbox -> MUST NOT wipe tool 0 or request_config invalid JSON buffers!
    const tool1Toggle = container.querySelector<HTMLInputElement>('[data-native-tools-item-toggle="1"]');
    expect(tool1Toggle?.checked).toBe(true);
    await act(async () => {
      tool1Toggle!.click();
    });

    expect(container.querySelector<HTMLInputElement>('[data-native-tools-item-toggle="1"]')?.checked).toBe(false);
    expect(container.querySelector<HTMLTextAreaElement>('[data-native-tools-item-json="0"]')?.value).toBe(brokenItemJson);
    expect(container.querySelector('[data-native-tools-item-error="0"]')).not.toBeNull();
    expect(container.querySelector<HTMLTextAreaElement>('[data-native-tools-request-config="openai_responses"]')?.value).toBe(brokenReqConfig);
    expect(container.querySelector('[data-native-tools-request-config-error="openai_responses"]')).not.toBeNull();
  });
});
