// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EffortMismatchPolicy, ModelAliasCatalogItem, ModelCatalogItem } from '@kiki/protocol';
import type { ServerConnection } from '@kiki/session-core/settings';
import { translate } from '@kiki/session-core/i18n';
import { SendNowError } from '@kiki/session-core/session';

import { I18nProvider } from '../i18n';
import { ApiError } from '../lib/client';
import { clearToasts, getToasts } from '../lib/toasts';
import { buildAliasModelOptions, buildCatalogModelOptions } from './modelSelectOptions';
import { ModelPicker } from './ModelPicker';
import { ModelChip } from './ComposerMenus';
import { parseAliasRepointConfirmationError } from './model-switch/aliasRepointConfirmation';
import { useModelSwitchFlow, type ModelSwitchFlowClient, type UseModelSwitchFlowInput } from './agent-workspace/useModelSwitchFlow';
import { openOptions } from './settings/testControls';

const updateModelAlias = vi.fn();
const CONNECTION: ServerConnection = { url: 'https://server.example.test/', token: 'test-token' };

vi.mock('../state/connection', () => ({
  useOptionalConnection: () => ({
    client: { updateModelAlias },
    config: CONNECTION,
  }),
  useConnection: () => ({
    client: { updateModelAlias },
    config: CONNECTION,
  }),
}));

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
    switch_mode: 'fresh',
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
];

const ALIAS: ModelAliasCatalogItem = {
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
      effective_effort: 'medium',
      resolved: true,
    },
  ],
};

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

beforeAll(() => {
  (globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;
});

afterAll(() => {
  (globalThis as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = false;
});

async function mount(node: React.ReactNode): Promise<HTMLDivElement> {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <MemoryRouter>
        <QueryClientProvider client={qc}>
          <I18nProvider>{node}</I18nProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  });
  return container;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearToasts();
  localStorage.setItem('kiki.locale', 'en');
  updateModelAlias.mockResolvedValue({ ...ALIAS, primary_model: 'volc/deepseek-v4', revision: 'rev-2' });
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

describe('ModelPicker & Composer alias experience', () => {
  it('places Aliases group at top above concrete provider groups with alias → primary preview', async () => {
    const onChange = vi.fn();
    const container = await mount(
      <ModelPicker models={MODELS} aliases={[ALIAS]} value="ds" onChange={onChange} />,
    );
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
    await act(async () => { trigger.click(); });
    const rows = openOptions(trigger);
    expect(rows[0]!.getAttribute('data-option-value')).toBe('ds');
    expect(rows[0]!.textContent).toContain('ds → DeepSeek V4');
    expect(rows[0]!.textContent).toContain('2 targets');
    expect(rows[1]!.getAttribute('data-option-value')).toBe('deepseek/v4');
  });

  it('shows Follow target (<effort>) first and distinguishes Pin conversation vs Make primary everywhere', async () => {
    const t = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate('en', key, params);
    const modelOptions = [
      ...buildAliasModelOptions([ALIAS], MODELS, t, { currentId: 'ds' }),
      ...buildCatalogModelOptions(MODELS, t),
    ];
    const onChangeModel = vi.fn();
    const onChangeEffort = vi.fn();
    const container = await mount(
      <ModelChip
        modelOptions={modelOptions}
        models={MODELS}
        activeAlias={ALIAS}
        modelBinding={{ kind: 'alias', ref: 'ds' }}
        hasCatalog
        model="ds"
        effectiveModel="ds"
        resolvedModelKey={undefined}
        modelSource="server-default"
        shortLabel="ds → DeepSeek V4"
        efforts={['low', 'medium', 'high']}
        effort="high"
        onChangeModel={onChangeModel}
        onChangeEffort={onChangeEffort}
      />,
    );

    const trigger = container.querySelector<HTMLButtonElement>('button#composer-model-select')!;
    expect(trigger).not.toBeNull();
    expect(trigger.textContent).toContain('ds → DeepSeek V4');
    await act(async () => { trigger.click(); });

    const followBtn = document.querySelector<HTMLButtonElement>('[data-alias-follow-target]')!;
    expect(followBtn).not.toBeNull();
    expect(followBtn.textContent).toContain('Follow target (High)');
    expect(followBtn.getAttribute('aria-checked')).toBe('true');

    // ComposerAliasActions renders clear session-only vs global primary actions
    const actionsBox = document.querySelector('[data-composer-alias-actions="ds"]')!;
    expect(actionsBox).not.toBeNull();
    expect(actionsBox.textContent).toContain('Following alias ds');

    // Pin this conversation calls onChangeModel with the concrete model (never touches global alias)
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-alias-pin-target="volc/deepseek-v4"]')!.click();
    });
    expect(onChangeModel).toHaveBeenCalledWith('volc/deepseek-v4');
    expect(updateModelAlias).not.toHaveBeenCalled();

    // Reopen and click Make primary everywhere -> calls updateModelAlias + pushes undo toast
    await act(async () => { trigger.click(); });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-alias-promote-target="volc/deepseek-v4"]')!.click();
    });
    expect(updateModelAlias).toHaveBeenCalledWith('ds', {
      primary_model: 'volc/deepseek-v4',
      base_revision: 'rev-1',
    });
    expect(getToasts().length).toBe(1);
    expect(getToasts()[0]!.undo).toBeDefined();
  });
});

describe('useModelSwitchFlow zero-cost alias adoption & source-model switch_mode', () => {
  function makeMockFlowDeps() {
    const switchAgentModel = vi.fn().mockResolvedValue({
      operationId: 'op-1',
      sessionId: 'sess-1',
      agentId: 'main',
      fromModel: 'deepseek/v4',
      toModel: 'ds',
      mode: 'direct',
      state: 'completed',
      binding: { model: 'ds' },
    });
    const client: ModelSwitchFlowClient = {
      switchAgentModel,
      updateAgentModelSwitch: vi.fn(),
      cancelAgentModelSwitch: vi.fn(),
      recoverAgentModelSwitch: vi.fn(),
      getConfig: vi.fn(),
      patchConfig: vi.fn(),
    };
    const switches: UseModelSwitchFlowInput['switches'] = {
      switches: [],
      active: undefined,
      setting: undefined,
      dependency: undefined,
      loading: false,
      error: undefined,
      refresh: vi.fn(),
    };
    return { client, switches, switchAgentModel };
  }

  it('adopts alias directly with mode=direct and no modal when already on the alias primary concrete model', async () => {
    const { client, switches, switchAgentModel } = makeMockFlowDeps();
    let flow!: ReturnType<typeof useModelSwitchFlow>;

    function Harness() {
      flow = useModelSwitchFlow({
        client,
        sessionId: 'sess-1',
        agentId: 'main',
        catalogItems: MODELS,
        catalogAliases: [ALIAS],
        currentModel: 'deepseek/v4',
        currentModelBinding: { kind: 'concrete', ref: 'deepseek/v4' },
        carriedThinking: 'high',
        switches,
        rawConfigModelSwitch: {
          default_mode: 'compact',
          confirm: true,
          overflow_mode: 'compact',
          effort_mismatch: 'nearest',
          alias_switch_mode: 'direct',
          alias_confirm: false,
          rules: [],
        },
      });
      return null;
    }

    await mount(<Harness />);
    await act(async () => {
      await flow.open('ds');
    });

    expect(flow.dialog).toBeUndefined();
    expect(switchAgentModel).toHaveBeenCalledWith(
      'sess-1',
      'main',
      expect.objectContaining({
        model: 'ds',
        mode: 'direct',
      }),
    );
  });

  it('honors source model switch_mode override in the manual switch confirmation dialog', async () => {
    const { client, switches, switchAgentModel } = makeMockFlowDeps();
    let flow!: ReturnType<typeof useModelSwitchFlow>;

    function Harness() {
      flow = useModelSwitchFlow({
        client,
        sessionId: 'sess-1',
        agentId: 'main',
        catalogItems: MODELS,
        catalogAliases: [ALIAS],
        currentModel: 'deepseek/v4',
        currentModelBinding: { kind: 'concrete', ref: 'deepseek/v4' },
        carriedThinking: 'high',
        switches,
        rawConfigModelSwitch: {
          default_mode: 'compact',
          confirm: true,
          overflow_mode: 'compact',
          effort_mismatch: 'nearest',
          alias_switch_mode: 'direct',
          alias_confirm: false,
          rules: [],
        },
      });
      return null;
    }

    await mount(<Harness />);
    await act(async () => {
      await flow.open('volc/deepseek-v4');
    });

    expect(flow.dialog).toBeDefined();
    expect(flow.dialog!.initialMode).toBe('fresh');
    expect(switchAgentModel).not.toHaveBeenCalled();
  });

  it.each<{ policy: EffortMismatchPolicy; expected: string }>([
    { policy: 'nearest', expected: 'high' },
    { policy: 'clamp_down', expected: 'high' },
    { policy: 'target_default', expected: 'low' },
  ])('maps carried xhigh into [low, high] (default low) as $expected under effort_mismatch=$policy', async ({ policy, expected }) => {
    const { client, switches } = makeMockFlowDeps();
    const targetWithLowDefault: ModelCatalogItem = {
      ...MODELS[1]!,
      support_efforts: ['low', 'high'],
      default_effort: 'low',
    };
    let flow!: ReturnType<typeof useModelSwitchFlow>;

    function Harness() {
      flow = useModelSwitchFlow({
        client,
        sessionId: 'sess-1',
        agentId: 'main',
        catalogItems: [MODELS[0]!, targetWithLowDefault],
        catalogAliases: [ALIAS],
        currentModel: 'deepseek/v4',
        currentModelBinding: { kind: 'concrete', ref: 'deepseek/v4' },
        carriedThinking: 'xhigh',
        switches,
        rawConfigModelSwitch: {
          default_mode: 'compact',
          confirm: true,
          overflow_mode: 'compact',
          effort_mismatch: policy,
          alias_switch_mode: 'direct',
          alias_confirm: false,
          rules: [],
        },
      });
      return null;
    }

    await mount(<Harness />);
    await act(async () => {
      await flow.open('volc/deepseek-v4');
    });

    expect(flow.dialog).toBeDefined();
    expect(flow.dialogEffort?.effort).toBe(expected);
    expect(flow.dialogEffort?.adjustedFrom).toBe('xhigh');
  });

  it('parses model_switch_confirmation_required and completes confirmed alias repoint cleanly', async () => {
    const apiErr = new ApiError({
      code: 40001,
      msg: 'Alias repoint requires confirmation',
      data: null,
      details: {
        reason: 'model_switch_confirmation_required',
        alias: 'ds',
        fromModel: 'deepseek/v4',
        toModel: 'volc/deepseek-v4',
        mode: 'compact',
        overflowMode: 'fresh',
        effortMismatch: 'clamp_down',
      },
    });
    const parsedDirect = parseAliasRepointConfirmationError(apiErr);
    expect(parsedDirect).toEqual({
      alias: 'ds',
      fromModel: 'deepseek/v4',
      toModel: 'volc/deepseek-v4',
      mode: 'compact',
      overflowMode: 'fresh',
      effortMismatch: 'clamp_down',
    });
    expect(parseAliasRepointConfirmationError(new SendNowError('submit', apiErr))).toEqual(parsedDirect);

    const { client, switches, switchAgentModel } = makeMockFlowDeps();
    const patchConfig = vi.mocked(client.patchConfig);
    patchConfig.mockResolvedValue({ default_model: 'ds', providers: {} });
    const retryPrompt = vi.fn().mockResolvedValue(undefined);
    let flow!: ReturnType<typeof useModelSwitchFlow>;

    function Harness() {
      flow = useModelSwitchFlow({
        client,
        sessionId: 'sess-1',
        agentId: 'main',
        catalogItems: MODELS,
        catalogAliases: [ALIAS],
        currentModel: 'deepseek/v4',
        currentModelBinding: { kind: 'alias', ref: 'ds', effort_source: 'target' },
        carriedThinking: 'high',
        switches,
        rawConfigModelSwitch: {
          default_mode: 'compact',
          confirm: true,
          overflow_mode: 'fresh',
          effort_mismatch: 'clamp_down',
          alias_switch_mode: 'compact',
          alias_confirm: true,
          rules: [],
        },
      });
      return null;
    }

    await mount(<Harness />);
    await act(async () => {
      flow.setDialog({
        fromModel: parsedDirect!.fromModel!,
        toModel: parsedDirect!.alias,
        toModelLabel: `${parsedDirect!.alias} → Volc DeepSeek V4`,
        initialMode: parsedDirect!.mode,
        effortMismatch: parsedDirect!.effortMismatch,
        aliasRepoint: {
          alias: parsedDirect!.alias,
          resolvedToModel: parsedDirect!.toModel,
          proposedMode: parsedDirect!.mode,
          retryPrompt,
        },
      });
    });

    // Follow-target alias keeps automatic effort (undefined) without adjustment
    expect(flow.dialogEffort?.effort).toBeUndefined();
    expect(flow.dialogEffort?.adjustedFrom).toBeUndefined();

    // Confirming with proposed mode + remember saves alias_confirm:false and retries prompt with confirmAliasRepoint:true
    await act(async () => {
      await flow.submit({
        fromModel: 'deepseek/v4',
        toModel: 'ds',
        mode: 'compact',
        remember: true,
        aliasRepoint: flow.dialog!.aliasRepoint,
      });
    });

    expect(flow.dialog).toBeUndefined();
    expect(switchAgentModel).not.toHaveBeenCalled();
    expect(patchConfig).toHaveBeenCalledWith({
      model_switch: {
        alias_confirm: false,
        alias_switch_mode: 'compact',
      },
    });
    expect(retryPrompt).toHaveBeenCalledWith({ confirmAliasRepoint: true });
  });
});
