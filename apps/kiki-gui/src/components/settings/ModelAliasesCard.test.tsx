// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ConfigResponse,
  GetModelResponse,
  ModelAliasCatalogItem,
  ModelCatalogItem,
  ModelRoutingScriptEntity,
  ProviderCatalogItem,
} from '@kiki/protocol';
import type { ServerConnection } from '@kiki/session-core/settings';

import { I18nProvider } from '../../i18n';
import { clearToasts, getToasts } from '../../lib/toasts';
import { DefaultModelBar } from './DefaultModelBar';
import { AddModelToAliasPopover, ModelAliasesCard } from './ModelAliasesCard';
import { ModelSwitchCard } from './ModelSwitchCard';
import { ProviderModelsHarness } from './testProviderModels';
import { pickValue } from './testControls';
import { RouterDirtyGuard } from './testDirtyGuard';

const listModels = vi.fn();
const listProviders = vi.fn();
const getConfig = vi.fn();
const patchConfig = vi.fn();
const setDefaultModel = vi.fn();
const getModel = vi.fn();
const updateModel = vi.fn();
const listModelAliases = vi.fn();
const createModelAlias = vi.fn();
const updateModelAlias = vi.fn();
const deleteModelAlias = vi.fn();
const listModelRoutingScripts = vi.fn();
const createModelRoutingScript = vi.fn();
const updateModelRoutingScript = vi.fn();

const CONNECTION: ServerConnection = { url: 'https://server.example.test/', token: 'test-token' };

vi.mock('../../state/connection', () => ({
  useConnection: () => ({
    client: {
      listModels,
      listProviders,
      getConfig,
      patchConfig,
      setDefaultModel,
      getModel,
      updateModel,
      listModelAliases,
      createModelAlias,
      updateModelAlias,
      deleteModelAlias,
      listModelRoutingScripts,
      createModelRoutingScript,
      updateModelRoutingScript,
    },
    config: CONNECTION,
  }),
}));

const PROVIDERS: ProviderCatalogItem[] = [
  {
    id: 'deepseek',
    type: 'openai_responses',
    base_url: 'https://api.deepseek.example.test/v1',
    has_api_key: true,
    status: 'connected',
    models: ['deepseek/v4', 'deepseek/v4-lite'],
  },
  {
    id: 'volc',
    type: 'openai_responses',
    base_url: 'https://ark.volc.example.test/v1',
    has_api_key: true,
    status: 'connected',
    models: ['volc/deepseek-v4'],
  },
];

const MODELS: ModelCatalogItem[] = [
  {
    id: 'deepseek/v4',
    provider_id: 'deepseek',
    remote_id: 'deepseek-v4',
    display_name: 'DeepSeek V4',
    max_context_size: 262144,
    capabilities: ['thinking', 'tool_use'],
    support_efforts: ['low', 'medium', 'high'],
    default_effort: 'high',
  },
  {
    id: 'volc/deepseek-v4',
    provider_id: 'volc',
    remote_id: 'ep-ds-v4',
    display_name: 'Volc DeepSeek V4',
    max_context_size: 131072,
    capabilities: ['thinking', 'tool_use'],
    support_efforts: ['low', 'high'],
    default_effort: 'medium',
  },
  {
    id: 'deepseek/v4-lite',
    provider_id: 'deepseek',
    remote_id: 'deepseek-v4-lite',
    display_name: 'DeepSeek V4 Lite',
    max_context_size: 131072,
    capabilities: ['tool_use'],
    support_efforts: ['low', 'medium'],
    default_effort: 'low',
  },
];

function makeAlias(overrides: Partial<ModelAliasCatalogItem> = {}): ModelAliasCatalogItem {
  return {
    name: 'ds',
    primary_model: 'deepseek/v4',
    revision: 'rev-1',
    strategy: 'off',
    targets: [
      {
        model: 'deepseek/v4',
        provider_id: 'deepseek',
        display_name: 'DeepSeek V4',
        max_context_size: 262144,
        capabilities: ['thinking', 'tool_use'],
        support_efforts: ['low', 'medium', 'high'],
        effective_effort: 'high',
        resolved: true,
      },
      {
        model: 'volc/deepseek-v4',
        provider_id: 'volc',
        display_name: 'Volc DeepSeek V4',
        max_context_size: 131072,
        capabilities: ['thinking', 'tool_use'],
        support_efforts: ['low', 'high'],
        thinking_effort: 'high',
        effective_effort: 'high',
        resolved: true,
      },
    ],
    ...overrides,
  };
}

const SCRIPTS: ModelRoutingScriptEntity[] = [
  {
    id: 'quota-route',
    command: 'node',
    args: ['scripts/route.mjs'],
    timeout_ms: 4000,
    revision: 'srev-1',
  },
];

const CONFIG: ConfigResponse = {
  default_model: 'ds',
  model_switch: {
    default_mode: 'compact',
    confirm: true,
    overflow_mode: 'compact',
    effort_mismatch: 'nearest',
    alias_switch_mode: 'direct',
    alias_confirm: false,
    rules: [],
  },
  providers: {},
};

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

beforeAll(() => {
  (globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;
});

afterAll(() => {
  (globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = false;
});

async function mount(node: React.ReactNode, queryClient?: QueryClient): Promise<{ container: HTMLDivElement; queryClient: QueryClient }> {
  const qc = queryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/settings/ai?tab=defaults']}>
        <QueryClientProvider client={qc}>
          <I18nProvider>
            <RouterDirtyGuard>{node}</RouterDirtyGuard>
          </I18nProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return { container, queryClient: qc };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  vi.clearAllMocks();
  clearToasts();
  localStorage.setItem('kiki.locale', 'en');
  const alias = makeAlias();
  listModels.mockResolvedValue({ items: MODELS, aliases: [alias] });
  listProviders.mockResolvedValue({ items: PROVIDERS });
  getConfig.mockResolvedValue(CONFIG);
  patchConfig.mockImplementation(async (patch: Partial<ConfigResponse>) => ({ ...CONFIG, ...patch }));
  setDefaultModel.mockResolvedValue({ default_model: 'deepseek/v4', model: MODELS[0] });
  listModelAliases.mockResolvedValue({ items: [alias] });
  listModelRoutingScripts.mockResolvedValue({ items: SCRIPTS });
  updateModelAlias.mockImplementation(async (name: string, patch: Record<string, unknown>) => ({
    ...alias,
    name,
    revision: 'rev-2',
    ...patch,
  }));
  createModelAlias.mockImplementation(async (body: { name: string; targets: Array<{ model: string }> }) =>
    makeAlias({ name: body.name, primary_model: body.targets[0]?.model ?? 'deepseek/v4' }));
  deleteModelAlias.mockResolvedValue({ name: 'ds', deleted: true });
  createModelRoutingScript.mockImplementation(async (body: { id: string; command: string; args?: string[] }) => ({
    id: body.id,
    command: body.command,
    args: body.args,
    revision: 'srev-2',
  }));
  updateModelRoutingScript.mockImplementation(async (id: string, body: { command?: string; args?: string[] }) => ({
    ...SCRIPTS[0]!,
    id,
    command: body.command ?? SCRIPTS[0]!.command,
    args: body.args ?? SCRIPTS[0]!.args,
    revision: 'srev-2',
  }));
});

afterEach(async () => {
  while (roots.length > 0) {
    await act(async () => { roots.pop()!.unmount(); });
  }
  while (containers.length > 0) {
    containers.pop()!.remove();
  }
  clearToasts();
});

describe('ModelAliasesCard', () => {
  it('renders alias summary, expands details, switches primary with undo toast, and edits strategy/overrides', async () => {
    const { container } = await mount(<ModelAliasesCard />);
    const row = container.querySelector('[data-model-alias-row="ds"]')!;
    expect(row).not.toBeNull();
    expect(row.textContent).toContain('ds');
    expect(row.textContent).toContain('DeepSeek V4');
    expect(row.textContent).toContain('Manual');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-alias-toggle="ds"]')!.click();
    });
    expect(container.querySelector('[data-model-alias-detail="ds"]')).not.toBeNull();
    expect(container.textContent).toContain('Applies to following sessions on their next turn');

    // One-click Make primary on the second target triggers primary_model patch + undo toast
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-alias-make-primary="volc/deepseek-v4"]')!.click();
    });
    expect(updateModelAlias).toHaveBeenCalledWith('ds', {
      primary_model: 'volc/deepseek-v4',
      base_revision: 'rev-1',
    });
    const toasts = getToasts();
    expect(toasts.length).toBe(1);
    expect(toasts[0]!.undo).toBeDefined();

    // Executing undo restores the previous ordered targets using the updated revision
    await act(async () => { await toasts[0]!.undo!.run(); });
    expect(updateModelAlias).toHaveBeenLastCalledWith('ds', {
      targets: [
        { model: 'deepseek/v4' },
        { model: 'volc/deepseek-v4', thinking_effort: 'high' },
      ],
      base_revision: 'rev-2',
    });

    // Switch strategy to script via SettingsSegmented
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-alias-strategy="script"]')!.click();
    });
    expect(updateModelAlias).toHaveBeenCalledWith('ds', expect.objectContaining({
      strategy: 'script',
      script: 'quota-route',
    }));

    // Open Advanced disclosure and change alias switch_mode override
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-advanced="alias-overrides-ds"] > button')!.click();
    });
    const switchModeWrap = container.querySelector('[data-alias-override-switch-mode]')!;
    await pickValue(switchModeWrap, 'data-option-value', 'fresh');
    expect(updateModelAlias).toHaveBeenCalledWith('ds', expect.objectContaining({
      switch_mode: 'fresh',
      base_revision: 'rev-1',
    }));
  });

  it('creates a new alias and deletes an alias via confirmation dialog', async () => {
    const { container } = await mount(<ModelAliasesCard />);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-alias-create-toggle]')!.click();
    });
    const nameInput = container.querySelector<HTMLInputElement>('[data-model-alias-create-name]')!;
    await act(async () => { setInputValue(nameInput, 'fast'); });
    await pickValue(container.querySelector('[data-model-alias-create-target-picker]')!, 'data-option-value', 'deepseek/v4-lite');
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-alias-create-submit]')!.click();
    });
    expect(createModelAlias).toHaveBeenCalledWith(expect.objectContaining({
      name: 'fast',
      targets: [{ model: 'deepseek/v4-lite' }],
      strategy: 'off',
    }));

    // Expand `ds` and delete through ConfirmDialog
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-alias-toggle="ds"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-alias-delete="ds"]')!.click();
    });
    const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button, [role="dialog"] button')]
      .find((btn) => btn.textContent?.includes('Delete alias'));
    expect(confirmBtn).toBeDefined();
    await act(async () => { confirmBtn!.click(); });
    expect(deleteModelAlias).toHaveBeenCalledWith('ds');
  });
});

describe('ModelSwitchCard unified policy controls', () => {
  it('saves overflow_mode, effort_mismatch, alias_switch_mode, and alias_confirm immediately', async () => {
    const { container } = await mount(<ModelSwitchCard />);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-switch-overflow-mode="fresh"]')!.click();
    });
    expect(patchConfig).toHaveBeenCalledWith({
      model_switch: expect.objectContaining({ overflow_mode: 'fresh' }),
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-switch-effort-mismatch="clamp_down"]')!.click();
    });
    expect(patchConfig).toHaveBeenCalledWith({
      model_switch: expect.objectContaining({ effort_mismatch: 'clamp_down' }),
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-switch-alias-mode="compact"]')!.click();
    });
    expect(patchConfig).toHaveBeenCalledWith({
      model_switch: expect.objectContaining({ alias_switch_mode: 'compact' }),
    });

    const aliasConfirmToggle = container.querySelector<HTMLElement>('[data-model-switch-alias-confirm]')!;
    expect(aliasConfirmToggle).not.toBeNull();
    await act(async () => { aliasConfirmToggle.click(); });
    expect(patchConfig).toHaveBeenCalledWith({
      model_switch: expect.objectContaining({ alias_confirm: true }),
    });
  });
});

describe('DefaultModelBar alias support & AddModelToAliasPopover', () => {
  it('renders alias → primary, selects alias via setDefaultModel + patchConfig, and links to Model aliases', async () => {
    const { container } = await mount(<DefaultModelBar />);
    expect(container.querySelector('[data-default-model-name]')?.textContent).toContain('ds → DeepSeek V4');
    const shortcut = container.querySelector<HTMLAnchorElement>('[data-default-model-aliases-link]');
    expect(shortcut?.getAttribute('href')).toBe('/settings/ai?tab=defaults#st-card-model-aliases');

    // Switch default to a concrete model first, then select alias `ds`
    getConfig.mockResolvedValue({ ...CONFIG, default_model: 'deepseek/v4' });
    await pickValue(container.querySelector('#st-default-model')!, 'data-option-value', 'ds');
    expect(setDefaultModel).toHaveBeenCalledWith('ds');
    expect(patchConfig).toHaveBeenCalledWith(expect.objectContaining({ default_model: 'ds' }));
  });

  it('adds a concrete model to an existing alias from AddModelToAliasPopover', async () => {
    const { container } = await mount(
      <AddModelToAliasPopover modelId="deepseek/v4-lite" modelLabel="DeepSeek V4 Lite" />,
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-add-to-alias-trigger="deepseek/v4-lite"]')!.click();
    });
    const toggleBtn = document.querySelector<HTMLButtonElement>('[data-add-to-alias-option="ds"]')!;
    expect(toggleBtn).not.toBeNull();
    await act(async () => { toggleBtn.click(); });
    expect(updateModelAlias).toHaveBeenCalledWith('ds', {
      targets: [
        { model: 'deepseek/v4' },
        { model: 'volc/deepseek-v4', thinking_effort: 'high' },
        { model: 'deepseek/v4-lite' },
      ],
      base_revision: 'rev-1',
    });
  });
});

describe('Per-model switch_mode in ModelCatalogRowEditor', () => {
  it('reads and patches switch_mode on a concrete model row', async () => {
    const entity: GetModelResponse = {
      id: 'deepseek/v4',
      provider_id: 'deepseek',
      provider_source: 'provider_id',
      remote_id: 'deepseek-v4',
      display_name: 'DeepSeek V4',
      max_context_size: 262144,
      capabilities: ['thinking', 'tool_use'],
      support_efforts: ['low', 'medium', 'high'],
      default_effort: 'high',
      switch_mode: 'compact',
      effective_parameters: {},
      parameter_sources: {},
      issues: [],
      revision: 'mrev-1',
    };
    getModel.mockResolvedValue(entity);
    updateModel.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...entity,
      ...patch,
      revision: 'mrev-2',
    }));

    const { container } = await mount(<ProviderModelsHarness />);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-row="deepseek/v4"] button[aria-expanded]')!.click();
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    const field = container.querySelector('[data-model-switch-mode-select="compact"]')!;
    expect(field).not.toBeNull();
    await pickValue(field, 'data-option-value', 'fresh');
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-model-editor-actions] > button')!.click();
    });
    expect(updateModel).toHaveBeenCalledWith(
      'deepseek/v4',
      expect.objectContaining({ switch_mode: 'fresh', base_revision: 'mrev-1' }),
    );
  });
});
