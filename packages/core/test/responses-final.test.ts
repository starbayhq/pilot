import { expect, it } from 'vitest';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { sources } from '../src/api-models.ts';
import { hostedSearchPayload, withHostedSearch } from '../src/hosted-search.ts';
import { readSearchMetadata } from '../src/search-metadata.ts';

const openai = withHostedSearch(openaiProvider());
const astra = openai.getModels().find(m => m.id === 'gpt-6.3-astra')!;
const withKey = withHostedSearch(await sources.get('openai-api')!.load() as typeof openai);
const source = { url: 'https://example.org/limits', title: 'Limits' };
const answer = { type: 'message', id: 'msg_1', role: 'assistant', phase: 'final_answer', status: 'completed',
  content: [{ type: 'output_text', text: 'The limit is 32.', annotations: [{ type: 'url_citation', ...source }] }] };
const workerSource = { url: 'https://example.org/draft' };
const worker = { ...answer, id: 'msg_child', agent: '/worker', content: [{ type: 'output_text', text: 'Draft.',
  annotations: [{ type: 'url_citation', ...workerSource }] }] };
const added = { type: 'response.output_item.added', output_index: 1, item: { ...answer, status: 'in_progress', content: [] } };
const delta = { type: 'response.output_text.delta', output_index: 1, delta: 'The limit is 3' };
const done = { type: 'response.output_item.done', output_index: 1, item: answer };

function reply(events: unknown[], output: unknown[] | undefined, {
  provider = openai, model = astra, keepOpen = false, late = [] as unknown[], incomplete = ''
} = {}) {
  const terminal = incomplete
    ? { type: 'response.incomplete', response: { id: 'resp_1', status: 'incomplete', output,
      incomplete_details: { reason: incomplete }, usage: { total_tokens: 128 } } }
    : { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output } };
  const body = [...events, terminal, ...late].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
  const wire = keepOpen ? new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(body)); }
  }) : body;
  const context = normalizeContext({ messages: [{ role: 'user', content: 'Check the limit.', timestamp: 1 }] });
  return provider.streamSimple(model, context, {
    apiKey: 'offline-test', onPayload: hostedSearchPayload,
    fetch: async () => new Response(wire, { headers: { 'content-type': 'text/event-stream' } })
  }).result();
}

it.each([
  { name: 'only the terminal snapshot', events: [], hidden: [worker, { ...worker, id: 'msg_3', agent: '/root', phase: 'commentary' }] },
  { name: 'only the terminal snapshot for an API key', events: [], provider: withKey, model: withKey.getModels().find(m => m.id === astra.id) },
  { name: 'a truncated done event', events: [{ ...done, item: { ...answer, content: [{ type: 'output_text', text: delta.delta }] } }] },
  { name: 'an already completed message on an open stream', events: [added, delta, done], keepOpen: true }
])('keeps one full cited answer after $name', async ({ events, hidden = [], keepOpen, provider, model }) => {
  const search = { type: 'web_search_call', id: 'ws_1', status: 'completed' };
  const result = await reply(events, [search, ...hidden, answer], { keepOpen, provider, model });
  expect(result.stopReason).toBe('stop');
  expect(result.content).toEqual([{
    type: 'text', text: 'The limit is 32.', textSignature: JSON.stringify({ v: 1, id: answer.id, phase: answer.phase })
  }]);
  expect(readSearchMetadata(result).sources).toEqual([source]);
}, 10_000);

it('keeps the stream when the snapshot has a different answer', async () => {
  const result = await reply([added, delta], [{ ...answer, content: [{ type: 'output_text', text: 'A different answer.' }] }]);
  expect(result.content).toMatchObject([{ type: 'text', text: delta.delta }]);
});

const xai = xaiProvider();
const grok = { provider: xai, model: xai.getModels().find(m => m.id === 'grok-4.7')! };
const grokAnswer = { ...answer, phase: undefined };
const grokAdded = { ...added, output_index: 0, item: { ...added.item, phase: undefined } };
const grokDone = { ...done, output_index: 0, item: grokAnswer };
const grokDelta = { ...delta, output_index: 0, item_id: grokAnswer.id };
it.each([
  { name: 'completed snapshot', output: [grokAnswer] },
  { name: 'streamed item', events: [grokDone], output: [grokAnswer] },
  { name: 'late item', output: [], late: [grokDone] }
])('finishes a Grok answer on an open stream after the $name', async ({ events = [], output, late }) => {
  const result = await reply([{ type: 'response.created', response: { id: 'resp_1' } }, ...events], output, { ...grok, keepOpen: true, late });
  expect(result.stopReason).toBe('stop');
  expect(result.content).toEqual([{
    type: 'text', text: 'The limit is 32.', textSignature: JSON.stringify({ v: 1, id: grokAnswer.id })
  }]);
});

const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', status: 'completed', arguments: '{"page":1}' };
const callDone = { ...done, output_index: 0, item: call };
const second = { ...call, id: 'fc_2', call_id: 'call_2', arguments: '{"page":2}' };
it('delivers a complete late Grok call once with a matching snapshot', async () => {
  const result = await reply([], [call], { ...grok, keepOpen: true, late: [callDone] });
  expect(result.stopReason).toBe('toolUse');
  expect(result.content).toEqual([{ type: 'toolCall', id: 'call_1|fc_1', name: 'read', arguments: { page: 1 } }]);
});

it.each([
  { name: 'closed', events: [grokDone] },
  { name: 'late', events: [], late: [grokDone] }
])('keeps late Grok calls in output order with text $name', async ({ events, late = [] }) => {
  const result = await reply(events, [grokAnswer, call, second], {
    ...grok, keepOpen: true, late: [{ ...done, output_index: 2, item: second }, { ...done, item: call }, ...late]
  });
  expect(result.stopReason).toBe('toolUse');
  expect(result.content).toMatchObject([{ text: answer.content[0].text }, { arguments: { page: 1 } }, { arguments: { page: 2 } }]);
});

it('skips Grok text of a worker at completion', async () => {
  const result = await reply([grokAdded, { ...done, item: call }], [{ ...grokAnswer, agent: '/worker' }, call],
    { ...grok, keepOpen: true });
  expect(result).toMatchObject({ stopReason: 'toolUse', content: [{ text: '' }, { arguments: { page: 1 } }] });
});

const limited = { ...grok, keepOpen: true, incomplete: 'max_output_tokens' };
const cutText = { ...grokAnswer, status: 'incomplete' };
it('skips a Grok snapshot superseded by another ID', async () => {
  const event = { ...grokDone, item: { ...grokAnswer, id: 'other' } };
  const result = await reply([event], [{ ...grokAnswer, content: [{ type: 'output_text', text: 'The limit is 32. Draft.' }] }],
    { ...grok, keepOpen: true });
  expect(result.content).toMatchObject([{ text: answer.content[0].text }]);
});

it('finishes cut-off Grok text on an open stream with a streamed prefix', async () => {
  const result = await reply([grokAdded, grokDelta], [cutText], limited);
  expect(result).toMatchObject({ stopReason: 'length', rawStopReason: 'incomplete.max_output_tokens', usage: { totalTokens: 128 } });
  expect(result.content).toMatchObject([{ type: 'text', text: answer.content[0].text }]);
});

it('recovers only visible Grok text at the limit and keeps the length reason for a phased answer', async () => {
  const result = await reply([], [worker, { ...answer, id: 'progress', phase: 'commentary' },
    { ...answer, status: 'incomplete' }, call], { ...limited, keepOpen: false });
  expect(result).toMatchObject({ stopReason: 'length', content: [{ type: 'text', text: answer.content[0].text }] });
});

it('ends filtered Grok replies on an open stream without recovering blocked text', async () => {
  const result = await reply([grokAdded, grokDelta], [cutText], { ...limited, incomplete: 'content_filter' });
  expect(result).toMatchObject({ stopReason: 'error', rawStopReason: 'incomplete.content_filter', usage: { totalTokens: 128 },
    content: [{ text: delta.delta }] });
});

it.each([
  { name: 'missing parallel call', events: [callDone], output: [call, second] },
  { name: 'incomplete JSON', output: [], late: [{ ...callDone, item: { ...call, arguments: '{"page":' } }] },
  { name: 'conflicting snapshot', output: [{ ...call, arguments: second.arguments }], late: [callDone] }
])('reports an ambiguous Grok call as interrupted ($name)', async ({ events = [], output, late }) => {
  const result = await reply(events, output, { ...grok, late });
  expect(result.stopReason).toBe('error');
  expect(result.errorMessage).toMatch(/stream ended before/i);
});

it('ignores a snapshot from a different response', async () => {
  const search = { type: 'web_search_call', id: 'ws_other', status: 'completed' };
  const result = await reply([{ type: 'response.created', response: { id: 'resp_other' } }], [search, answer]);
  expect(result.content).toEqual([]);
  expect(readSearchMetadata(result)).toEqual({});
});

const opened = { ...added, output_index: 0, item: { ...worker, status: 'in_progress', content: [] } };

it('keeps citations for streamed worker text that Pi displays', async () => {
  const result = await reply([opened, { ...done, output_index: 0, item: worker }], [worker, answer]);
  expect(result.content).toMatchObject([{ text: 'Draft.' }, { text: answer.content[0].text }]);
  expect(readSearchMetadata(result).sources).toEqual([workerSource, source]);
});

it('drops provisional citations when an empty worker item replaces the streamed text', async () => {
  const marked = { type: 'response.content_part.done', output_index: 0, part: worker.content[0] };
  const empty = { ...done, output_index: 0, item: { ...worker, content: [] } };
  const result = await reply([opened, { ...delta, output_index: 0 }, marked, empty], [worker, answer]);
  expect(result.content).toMatchObject([{ text: '' }, { text: answer.content[0].text }]);
  expect(readSearchMetadata(result).sources).toEqual([source]);
});

it('retracts only hidden references when the snapshot first identifies the worker', async () => {
  const cite = (item_id: string, link: { url: string; title?: string }) => ({
    type: 'response.output_text.annotation.added', item_id, annotation: { type: 'url_citation', ...link }
  });
  const other = { url: 'https://example.org/other' };
  const result = await reply([
    cite(worker.id, source), cite(answer.id, other), cite(answer.id, source), cite(worker.id, { ...source, title: 'Draft' })
  ], [worker, { ...answer, content: [{ type: 'output_text', text: answer.content[0].text }] }]);
  expect(readSearchMetadata(result).sources).toEqual([other, source]);
});

it('ignores terminal-only commentary, child messages, incomplete replies and tool calls', async () => {
  const result = await reply([], [
    { ...answer, phase: 'commentary' }, { ...answer, agent: '/worker' }, { ...answer, status: 'incomplete' },
    { type: 'function_call', name: 'unexpected', id: 'fc_1', call_id: 'call_1', arguments: '{}' }
  ]);
  expect(result.stopReason).toBe('stop');
  expect(result.content).toEqual([]);
});

it('keeps an earlier missing answer before a later streamed answer', async () => {
  const later = { ...answer, id: 'msg_2', content: [{ type: 'output_text', text: 'That is all.' }] };
  const result = await reply([{ ...done, item: later }], [answer, later]);
  expect(result.content).toMatchObject([{ text: answer.content[0].text }, { text: 'That is all.' }]);
});

it('waits for late output items and finishes as soon as the last one closes', async () => {
  const item = { type: 'reasoning', id: 'rs_1', summary: [] };
  const opened = { type: 'response.output_item.added', output_index: 0, item };
  const closed = { type: 'response.output_item.done', output_index: 0, item };
  // Only the late message supplies the suffix and citation. The connection stays open.
  const result = await reply([opened, added, delta], [], { keepOpen: true, late: [closed, done] });
  expect(result.stopReason).toBe('stop');
  expect(result.content).toMatchObject([{ type: 'thinking' }, { type: 'text', text: answer.content[0].text }]);
  expect(readSearchMetadata(result).sources).toEqual([source]);
});

it('rejects an unfinished tool call even when a final answer follows', async () => {
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '' };
  const result = await reply([{ type: 'response.output_item.added', output_index: 0, item: call }], [call, answer]);
  expect(result.stopReason).toBe('error');
});
