import { createServer } from 'node:http';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { IAgentFullCompactionService } from '#/agent/fullCompaction/fullCompaction';
import { IAgentLLMRequesterService } from '#/agent/llmRequester/llmRequester';
import { IAgentProfileService } from '#/agent/profile/profile';
import { hasExplicitRetryVeto, requestDeliveryProvenance } from '#/kosong/contract/errors';
import { IProtocolAdapterRegistry } from '#/kosong/protocol/protocol';
import { ProtocolAdapterRegistry } from '#/kosong/provider/protocolAdapterRegistry';
import { appService, createTestAgent } from '../../harness';

describe('Responses hosted search during compaction', () => {
  const tools = [{ type: 'web_search' }, { type: 'x_search' }];
  const answer = { type: 'response.completed', response: { id: 'resp', status: 'completed', output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Complete summary.', annotations: [] }] },
  ] } };

  async function setup(firstEvents: unknown[]) {
    const bodies: Record<string, unknown>[] = [];
    const server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8').on('data', chunk => { body += chunk; });
      request.on('end', () => {
        bodies.push(JSON.parse(body));
        const events = bodies.length === 1 ? firstEvents : [answer];
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Missing fixture address');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const model = { provider: 'responses', model: 'fixture', maxContextSize: 128_000, requestParams: { tools, seed: 42 } };
    const ctx = createTestAgent(appService(IProtocolAdapterRegistry, new ProtocolAdapterRegistry()), { initialConfig: {
      providers: { responses: { type: 'openai_responses', baseUrl, apiKey: 'YOUR_API_KEY' } },
      models: { fixture: model }, loopControl: { compactionMaxAttempts: 2 },
    } });
    onTestFinished(() => ctx.dispose());
    await ctx.ready;
    ctx.get(IAgentProfileService).update({ modelAlias: 'fixture', activeToolNames: tools.map(tool => tool.type) });
    ctx.appendExchange(1, 'Question', 'Answer', 20);
    const requester = ctx.get(IAgentLLMRequesterService);
    const start = vi.spyOn(requester, 'start');
    const summarize = () => ctx.get(IAgentFullCompactionService).prepareSummary({
      authorizedHistory: ctx.context.get(), compactCount: 2, disposition: 'replace_window',
    }, AbortSignal.timeout(4_000));
    return { bodies, requester, start, summarize };
  }

  it('omits model tools from text-only summaries but retains them on ordinary turns', async () => {
    const { bodies, requester, summarize } = await setup([answer]);
    await requester.request({ source: { type: 'turn', turnId: 2, step: 1 } });
    expect(bodies[0]?.['tools']).toEqual(tools);
    expect(await summarize()).toContain('Complete summary.');
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ seed: 42 });
    expect(bodies[1]).not.toHaveProperty('tools');
  });

  it('omits model tools when toolChoice is none outside compaction', async () => {
    const { bodies, requester } = await setup([answer]);
    await requester.request({ source: { type: 'turn', turnId: 2, step: 1 }, toolChoice: 'none' });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toHaveProperty('tools');
  });

  describe.each([
    { type: 'web_search_call', id: 'ws1', action: { type: 'search', query: 'q' }, status: 'completed' },
    { type: 'custom_tool_call', id: 'xs1', call_id: 'call1', name: 'x_keyword_search', input: '{}', status: 'completed' },
  ])('$type execution', item => {
    it.each(['EOF', 'server_error'])('does not replay a summary after %s', async mode => {
      const events: unknown[] = [{ type: 'response.output_item.done', output_index: 0, item }];
      if (mode === 'server_error') events.push({ type: 'error', code: 'server_error', message: 'transient server error' });
      const { bodies, start, summarize } = await setup(events);
      const failure = await summarize().catch((error: unknown) => error);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).not.toHaveProperty('tools');
      expect(start).toHaveBeenCalledTimes(1);
      expect(requestDeliveryProvenance(failure)).toBe('executed');
      expect(hasExplicitRetryVeto(failure)).toBe(true);
    });
  });

  it.each([
    { phase: 'before output', events: [] },
    { phase: 'after partial text', events: [{ type: 'response.output_text.delta', delta: 'Discard me' }] },
  ])('recovers a summary interrupted by EOF $phase', async ({ events }) => {
    const { bodies, start, summarize } = await setup(events);
    const summary = await summarize();
    expect(start).toHaveBeenCalledTimes(2);
    expect(bodies).toHaveLength(2);
    expect(summary).toContain('Complete summary.');
    expect(summary).not.toContain('Discard me');
  });
});
