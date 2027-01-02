import { expect, it } from 'vitest';
import type { Message } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { planExtension } from '../src/plan.ts';
import { eventually, runtimeFixture, settled, storeAgentChange } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({ routinesEnabled: false, extensions: [planExtension] });
type Status = 'pending' | 'in_progress' | 'completed';
const update = (statuses: Status[], explanation?: string) => fauxAssistantMessage(fauxToolCall('update_plan', {
  steps: statuses.map((status, i) => ({ step: 'Step ' + (i + 1), status })), ...(explanation && { explanation })
}), { stopReason: 'toolUse' });

/** Answers each request with the next reply and keeps what the model saw. */
function script(...replies: ReturnType<typeof fauxAssistantMessage>[]) {
  const requests: Message[][] = [];
  return { requests, mockResponse: ({ messages }: { messages: readonly Message[] }) => {
    requests.push([...messages]);
    return replies[requests.length - 1] ?? fauxAssistantMessage('Done.');
  } };
}

it('keeps an unfinished plan for the next reply and across a restart, and drops a finished one with the next message', async () => {
  const { mockResponse } = script(update(['completed', 'in_progress', 'pending'], 'The cause was elsewhere.'), fauxAssistantMessage('Stopping here.'),
    fauxAssistantMessage('Going on.'), update(['completed', 'completed', 'completed']), fauxAssistantMessage('All done.'));
  let runtime = await open({ mockResponse });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Fix it.', 'one');
  const plan = { explanation: 'The cause was elsewhere.', steps: [
    { step: 'Step 1', status: 'completed' }, { step: 'Step 2', status: 'in_progress' }, { step: 'Step 3', status: 'pending' }
  ] };
  expect((await settled(runtime, id)).plan).toEqual(plan);
  await runtime.close();
  runtime = await open({ mockResponse, dataDir: roots[0] });
  expect((await runtime.get(id)).plan).toEqual(plan);
  await runtime.submit(id, 'Go on.', 'two');
  expect((await settled(runtime, id)).plan).toEqual(plan);
  await runtime.submit(id, 'Finish.', 'three');
  expect((await settled(runtime, id)).plan?.steps.every(step => step.status === 'completed')).toBe(true);
  await runtime.submit(id, 'Thanks.', 'four');
  expect((await settled(runtime, id)).plan).toBeUndefined();
});

it('refuses a plan with two current steps, an empty step or too much text, and keeps the last good one', async () => {
  const bad = (steps: { step: string; status: string }[]) => fauxAssistantMessage(fauxToolCall('update_plan', { steps }), { stopReason: 'toolUse' });
  const { mockResponse } = script(update(['in_progress', 'pending']), update(['in_progress', 'in_progress']), bad([{ step: ' ', status: 'pending' }]),
    bad([{ step: 'x'.repeat(201), status: 'pending' }]), bad([{ step: 'Test', status: 'done' }]), bad(Array.from({ length: 13 }, () => ({ step: 'Test', status: 'pending' }))));
  const runtime = await open({ mockResponse });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Fix it.', 'one');
  const { messages, plan } = await settled(runtime, id);
  expect(messages.filter(m => m.role === 'tool').map(m => m.failed)).toEqual([false, true, true, true, true, true]);
  expect(messages.find(m => m.failed)?.text).toContain('Only one step can be in_progress.');
  expect(plan).toEqual({ steps: [{ step: 'Step 1', status: 'in_progress' }, { step: 'Step 2', status: 'pending' }] });
});

it('removes a plan with an empty list', async () => {
  const { mockResponse } = script(update(['pending']), update([]));
  const runtime = await open({ mockResponse });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Fix it.', 'one');
  expect((await settled(runtime, id)).plan).toBeUndefined();
});

it('reminds the model of an unfinished plan once a summary has replaced the call', async () => {
  const { requests, mockResponse } = script(update(['completed', 'in_progress']), fauxAssistantMessage('Half way. '.repeat(50)),
    fauxAssistantMessage('Summary of the work.'), fauxAssistantMessage('Going on.'));
  let runtime = await open({ mockResponse });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Fix it.', 'one');
  await settled(runtime, id);
  const reminder = 'The user still sees the plan';
  expect(JSON.stringify(requests)).not.toContain(reminder);
  await runtime.close();
  await storeAgentChange(roots[0], id, { compaction: { keepRecentTokens: 1, reserveTokens: 128000, backgroundTokens: 0 } });
  runtime = await open({ mockResponse, dataDir: roots[0] });
  await runtime.submit(id, 'Go on.', 'two');
  const { messages } = await settled(runtime, id);
  expect(messages.some(m => m.compaction)).toBe(true);
  expect(requests.at(-1)!.at(-1)).toMatchObject({ role: 'system', content: expect.stringContaining('"step":"Step 2","status":"in_progress"') });
  expect(JSON.stringify(messages)).not.toContain(reminder);
});

it('gives the plan to the chat and not to its delegated tasks', async () => {
  const tools: string[][] = [];
  const runtime = await open({ delegationEnabled: true, mockResponse: ({ messages }) => {
    tools.push(getCurrentTools(messages).map(tool => tool.name));
    return tools.length === 1 ? fauxAssistantMessage(fauxToolCall('delegate', { task: 'Look it up.' }), { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
  } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Fix it.', 'one');
  await settled(runtime, id);
  await eventually(() => expect(tools.filter(names => !names.includes('delegate'))).toHaveLength(1));
  for (const names of tools) expect(names.includes('update_plan')).toBe(names.includes('delegate'));
});
