import type { ModelProtocol } from '@kiki/protocol';

export const routes = {
  openai: '/proxy/v1/chat/completions',
  openai_responses: '/proxy/v1/responses',
  anthropic: '/proxy/v1/messages',
  'google-genai': '/proxy/v1beta/models/team/gemini-2.5-pro:streamGenerateContent?alt=sse',
} as const;

export const models = [
  ['openai', 'team/chat'], ['openai_responses', 'team/gpt-5'],
  ['anthropic', 'team/claude-sonnet-4-5'], ['google-genai', 'team/gemini-2.5-pro'],
].map(([protocol, wireModel]) => ({
  protocol, wireModel, id: `relay/primary/${protocol}`, maxContextSize: 100000, maxOutputSize: 48000,
  capabilities: ['thinking', 'tool_use'], supportEfforts: ['high'], defaultEffort: 'high',
}));

const call = { name: 'lookup', arguments: '{"id":"x"}' };
const input = { id: 'x' };
const usage = { input_tokens: 17, output_tokens: 7, total_tokens: 24, input_tokens_details: { cached_tokens: 3 } };
const reasoning = { id: 'rs_a', type: 'reasoning', summary: [], encrypted_content: 'sealed-a' };
const responseCall = { type: 'function_call', id: 'fc_a', call_id: 'call_a', ...call };

export function frames(protocol: ModelProtocol, second: boolean): string {
  const data = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  const events = (list: { type: string; [key: string]: unknown }[]) => list.map((value) => `event: ${value.type}\n${data(value)}`).join('');
  switch (protocol) {
    case 'openai':
      return data({ id: 'chat-a', choices: [{ index: 0, delta: second ? { content: 'done' } : {
        tool_calls: [{ index: 0, type: 'function', id: 'call_a', function: call }],
      }, finish_reason: second ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 17, completion_tokens: 7, total_tokens: 24, prompt_tokens_details: { cached_tokens: 3 } } }) + 'data: [DONE]\n\n';
    case 'openai_responses':
      return events([
        { type: 'response.output_item.added', output_index: 0, item: reasoning },
        { type: 'response.output_item.done', output_index: 0, item: reasoning },
        ...(second ? [{ type: 'response.output_text.delta', delta: 'done' }] : [
          { type: 'response.output_item.added', output_index: 1, item: { ...responseCall, arguments: '' } },
          { type: 'response.function_call_arguments.delta', item_id: 'fc_a', output_index: 1, delta: call.arguments },
          { type: 'response.output_item.done', output_index: 1, item: responseCall },
        ]),
        { type: 'response.completed', response: { id: 'resp_a', status: 'completed', output: second ? [reasoning, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }] : [reasoning, responseCall], usage } },
      ]);
    case 'anthropic':
      return events([
        { type: 'message_start', message: { id: 'msg_a', type: 'message', role: 'assistant', model: 'team/claude-sonnet-4-5', content: [], usage: { input_tokens: 9, output_tokens: 0, cache_creation_input_tokens: 5, cache_read_input_tokens: 3 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-a' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: second ? { type: 'text', text: '' } : { type: 'tool_use', id: 'call_a', name: 'lookup', input: {} } },
        { type: 'content_block_delta', index: 1, delta: second ? { type: 'text_delta', text: 'done' } : { type: 'input_json_delta', partial_json: call.arguments } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: second ? 'end_turn' : 'tool_use' }, usage: { output_tokens: 7 } },
        { type: 'message_stop' },
      ]);
    case 'google-genai':
      return data({ candidates: [{ index: 0, content: { role: 'model', parts: second ? [{ text: 'done' }] : [{ thoughtSignature: 'sig-g', functionCall: { name: 'lookup', args: input } }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 17, cachedContentTokenCount: 3, candidatesTokenCount: 5, thoughtsTokenCount: 2, totalTokenCount: 24 } });
  }
}

export function failureFrame(protocol: ModelProtocol, key: string): string {
  const message = `Rejected ${key} or ${Buffer.from(key).toString('base64')}`;
  const error = { message, type: 'permission_error', code: 'denied' };
  switch (protocol) {
    case 'openai': return `data: ${JSON.stringify({ error })}\n\n`;
    case 'openai_responses': return `event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { id: 'resp_a', status: 'failed', error } })}\n\n`;
    case 'anthropic': return `event: error\ndata: ${JSON.stringify({ type: 'error', error })}\n\n`;
    case 'google-genai': return `data: ${JSON.stringify({ error: { message, code: 403, status: 'PERMISSION_DENIED' } })}\n\n`;
  }
}
