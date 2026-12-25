/**
 * native-tools — fixture for visually verifying:
 * 1. Settings › Models & providers NativeToolsEditor (inherited provider baseline,
 *    model-level override, 4-state local_policy, quick templates, slot options & raw JSON);
 * 2. Chat timeline NativeFactsRow collapsed + expanded states (web search sources +
 *    code execution summary + native image generation fact).
 */

import { sessionRecord } from './helpers.mjs';

export const SID_NATIVE_TOOLS = 'session_native_tools_demo';
const WSID = 'wd_fixture_000000000001';

const GENERATED_DIAGRAM_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="320" viewBox="0 0 640 320">
  <rect width="640" height="320" rx="16" fill="#f5f2eb"/>
  <rect x="28" y="34" width="176" height="252" rx="12" fill="#fbf9f4" stroke="#dcd4c5"/>
  <rect x="232" y="34" width="176" height="252" rx="12" fill="#fbf9f4" stroke="#dcd4c5"/>
  <rect x="436" y="34" width="176" height="252" rx="12" fill="#fbf9f4" stroke="#dcd4c5"/>
  <text x="48" y="72" font-family="system-ui, sans-serif" font-size="14" font-weight="600" fill="#2c2924">OpenAI Responses</text>
  <text x="48" y="108" font-family="ui-monospace, monospace" font-size="12" fill="#6b655c">web_search</text>
  <text x="48" y="134" font-family="ui-monospace, monospace" font-size="12" fill="#6b655c">x_search</text>
  <text x="48" y="160" font-family="ui-monospace, monospace" font-size="12" fill="#6b655c">image_generation</text>
  <text x="48" y="186" font-family="ui-monospace, monospace" font-size="12" fill="#6b655c">code_interpreter</text>
  <text x="252" y="72" font-family="system-ui, sans-serif" font-size="14" font-weight="600" fill="#2c2924">Anthropic</text>
  <text x="252" y="108" font-family="ui-monospace, monospace" font-size="12" fill="#6b655c">web_search_20250305</text>
  <text x="252" y="134" font-family="ui-monospace, monospace" font-size="12" fill="#6b655c">web_fetch_20250910</text>
  <text x="252" y="160" font-family="ui-monospace, monospace" font-size="12" fill="#6b655c">code_execution_20250522</text>
  <text x="456" y="72" font-family="system-ui, sans-serif" font-size="14" font-weight="600" fill="#2c2924">Google GenAI</text>
  <text x="456" y="108" font-family="ui-monospace, monospace" font-size="12" fill="#6b655c">googleSearch</text>
  <text x="456" y="134" font-family="ui-monospace, monospace" font-size="12" fill="#6b655c">urlContext</text>
  <text x="456" y="160" font-family="ui-monospace, monospace" font-size="12" fill="#6b655c">codeExecution</text>
</svg>`;
const GENERATED_DIAGRAM_DATA_URL = `data:image/svg+xml;base64,${Buffer.from(GENERATED_DIAGRAM_SVG, 'utf8').toString('base64')}`;

export default {
  config: {
    default_provider: 'openai-main',
    default_model: 'openai-main/gpt-5',
    default_permission_mode: 'manual',
    providers: {
      'openai-main': {
        type: 'openai_responses',
        base_url: 'https://api.openai.com/v1',
        has_api_key: true,
        native_tools: {
          openai_responses: [{ type: 'web_search' }],
        },
      },
      'anthropic-main': {
        type: 'anthropic',
        base_url: 'https://api.anthropic.com',
        has_api_key: true,
      },
    },
    loop_control: { autoCompact: '85%' },
  },
  providers: [
    {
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
    },
    {
      id: 'anthropic-main',
      type: 'anthropic',
      base_url: 'https://api.anthropic.com',
      default_model: 'anthropic-main/claude-sonnet-4',
      has_api_key: true,
      status: 'connected',
      models: ['anthropic-main/claude-sonnet-4'],
    },
  ],
  models: [
    {
      provider: 'openai-main',
      model: 'openai-main/gpt-5',
      display_name: 'GPT-5',
      max_context_size: 400_000,
      capabilities: ['thinking', 'image_in', 'tool_use'],
      support_efforts: ['low', 'medium', 'high'],
      default_effort: 'high',
      effective_protocol: 'openai_responses',
      protocol_source: 'provider',
      endpoint_source: 'provider',
      auth_source: 'provider',
    },
    {
      provider: 'anthropic-main',
      model: 'anthropic-main/claude-sonnet-4',
      display_name: 'Claude Sonnet 4',
      max_context_size: 200_000,
      capabilities: ['thinking', 'image_in', 'tool_use'],
      support_efforts: ['low', 'medium', 'high'],
      default_effort: 'high',
      effective_protocol: 'anthropic',
      protocol_source: 'provider',
      endpoint_source: 'provider',
      auth_source: 'provider',
      native_tools: {
        anthropic: {
          local_policy: 'replace',
          conflict_names: ['WebSearch'],
          headers: { 'anthropic-beta': 'code-execution-2025-05-22' },
          tools: [
            { type: 'web_search_20250305', name: 'web_search' },
            { type: 'code_execution_20250522', name: 'code_execution' },
          ],
        },
      },
    },
  ],
  workspaces: [{ id: WSID, name: 'kiki', path: '/workspace/kiki' }],
  sessions: [
    sessionRecord(SID_NATIVE_TOOLS, {
      title: '原生服务端工具与来源展示核验',
      workspace_id: WSID,
      model: 'openai-main/gpt-5',
    }),
  ],
  snapshots: {
    [SID_NATIVE_TOOLS]: {
      has_more: false,
      messages: [
        {
          id: 'u-native-1',
          role: 'user',
          created_at: '2026-12-25T10:00:00.000Z',
          content: [
            {
              type: 'text',
              text: '帮我查一下 OpenAI Responses 与 Gemini 原生服务端工具的声明格式，并顺手用 Python 算下三协议合并后的字段统计。',
            },
          ],
        },
        {
          id: 'a-native-1',
          role: 'assistant',
          created_at: '2026-12-25T10:00:04.000Z',
          content: [
            {
              type: 'text',
              text: '已通过上游搜索核对协议文档并执行校验脚本：\n\n1. **OpenAI Responses**：支持 `{ "type": "web_search" }`、`{ "type": "x_search" }`、`{ "type": "image_generation" }` 与 `{ "type": "code_interpreter", "container": { "type": "auto" } }`。\n2. **Anthropic Messages**：支持按版本后缀声明 `web_search_20250305`、`web_fetch_20250910` 与 `code_execution_20250522`，并在需要时附带 `anthropic-beta` 请求头。\n3. **Google GenAI**：支持 `{ "googleSearch": {} }`、`{ "urlContext": {} }` 与 `{ "codeExecution": {} }`，保留任意上游键名不做静态白名单截断。',
            },
          ],
          nativeFacts: [
            {
              id: 'nf-ws-1',
              protocol: 'openai_responses',
              category: 'web',
              toolName: 'web_search',
              status: 'completed',
              query: 'OpenAI Responses built-in tools web_search code_interpreter',
              queries: [
                'OpenAI Responses built-in tools web_search code_interpreter',
                'Google GenAI googleSearch urlContext codeExecution',
              ],
              sources: [
                {
                  title: 'Built-in Tools — OpenAI Responses API Reference',
                  url: 'https://platform.openai.com/docs/guides/tools',
                  snippet: 'Enable server-side web_search, image_generation, and code_interpreter tools directly inside Responses requests with optional include fields.',
                },
                {
                  title: 'Grounding with Google Search & URL Context — Gemini API',
                  url: 'https://ai.google.dev/gemini-api/docs/google-search',
                  snippet: 'Attach googleSearch, urlContext, and codeExecution objects to the tools array without altering existing function declarations.',
                },
                {
                  title: 'Web Search & Code Execution Tools — Anthropic Docs',
                  url: 'https://docs.anthropic.com/en/docs/agents-and-tools/tool-use/web-search-tool',
                  snippet: 'Configure versioned server-side tools such as web_search_20250305 and code_execution_20250522 alongside beta headers.',
                },
              ],
            },
            {
              id: 'nf-ci-1',
              protocol: 'openai_responses',
              category: 'code',
              toolName: 'code_interpreter',
              status: 'completed',
              codeExecution: {
                language: 'python',
                code: "slots = {'openai_responses': 4, 'anthropic': 3, 'google-genai': 3}\nprint('total_templates =', sum(slots.values()))",
                stdout: 'total_templates = 10\n',
                outcome: 'OK',
              },
            },
          ],
          serverToolUsage: {
            webSearchCalls: 1,
            codeExecutionCalls: 1,
          },
        },
        {
          id: 'u-native-2',
          role: 'user',
          created_at: '2026-12-25T10:01:00.000Z',
          content: [{ type: 'text', text: '再展示一条仅使用上游图片生成工具的极简反馈。' }],
        },
        {
          id: 'a-native-2',
          role: 'assistant',
          created_at: '2026-12-25T10:01:05.000Z',
          content: [
            { type: 'text', text: '已使用原生生图工具完成渲染，图片直接归并进当前消息画廊。' },
            { type: 'image_url', imageUrl: { url: GENERATED_DIAGRAM_DATA_URL } },
          ],
          nativeFacts: [
            {
              id: 'nf-img-1',
              protocol: 'openai_responses',
              category: 'media',
              toolName: 'image_generation',
              status: 'completed',
              fileIds: ['att-native-diagram-01'],
              summary: 'Generated layered protocol diagram (1024x1024, PNG)',
            },
          ],
          serverToolUsage: {
            imageGenerationCalls: 1,
          },
        },
      ],
    },
  },
  agentPanel: {
    context: 'live',
    owner: { profile: 'agent', agent_id: 'main' },
    available: true,
    profile: {
      name: 'agent',
      description: 'General-purpose built-in agent.',
      source: 'builtin',
      model: 'openai-main/gpt-5',
      thinking_effort: 'high',
      profile_source: 'registered',
      subagent_policy: 'advisory',
    },
    targets: [],
  },
};
