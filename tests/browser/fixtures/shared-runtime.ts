import { mock } from 'node:test';
import { Harness } from '@earendil-works/pi-durable';

// A duplicate, bundled Pi would open its own harness without ever calling this one.
const open = mock.method(Harness, 'open');
export default {
  name: 'probe', fetch: () => Response.json(open.mock.callCount()),
  providers: [{
    id: 'gateway', name: 'Test gateway', api: 'openai-completions',
    models: [{ id: 'team/chat', name: 'Team chat', contextWindow: 64000, maxTokens: 4096,
      reasoning: true, thinkingLevelMap: { xhigh: 'xhigh' }, defaultThinkingLevel: 'xhigh' }],
    async request(init: RequestInit) {
      const { model, reasoning_effort } = JSON.parse(String(init.body));
      const delta = { content: `Test reply from ${model} with ${reasoning_effort} effort.` };
      const chunk = JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'stop' }] });
      return new Response('data: ' + chunk + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    }
  }]
};
