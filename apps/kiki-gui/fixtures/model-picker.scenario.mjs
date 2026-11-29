import hero from './hero-shell.scenario.mjs';

const providers = ['XTD', 'UM-CC', 'CheapRouter-example-long-common-prefix-Gemini', 'CheapRouter-example-long-common-prefix-Claude'];
const models = providers.flatMap((provider_id, group) => Array.from({ length: 24 }, (_, index) => ({
  id: `${provider_id}/model-${index}`, provider_id, remote_id: `model-${index}`,
  display_name: `${group === 2 ? 'Gemini example' : group === 3 ? 'Claude example' : 'Example model'} ${index + 1}`,
  max_context_size: group >= 2 ? 1000000 : 128000,
  capabilities: ['thinking', 'tool_use', 'image_in'], support_efforts: ['low', 'medium', 'high', 'max'], default_effort: 'high',
})));

export default {
  ...hero,
  config: { default_model: models[0].id, default_permission_mode: 'manual', thinking: { effort: 'high' }, providers: {} },
  models,
  providers: providers.map((id) => ({ id, type: 'openai', base_url: 'https://api.example.test/v1', has_api_key: true, status: 'connected', models: models.filter((model) => model.provider_id === id).map((model) => model.id) })),
};
