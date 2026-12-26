import { expect, it, vi } from 'vitest';
import { defineTool } from '@earendil-works/pi-durable';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { obj } from '@earendil-works/pi-schema';
import { lastMessage } from '../../../tests/faux.ts';
import type { HostExtension, PilotRuntime, RuntimeOptions } from '../src/index.ts';
import { withoutRequestTime } from '../src/request-time.ts';
import { onceIn, runtimeFixture } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({ maxConcurrentRuns: 2 });
const call = (name: string, args: Record<string, string | number> = {}) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
const finished = (runtime: PilotRuntime, id: string) => vi.waitFor(async () => {
  const state = await runtime.get(id);
  expect(state.status).not.toBe('running');
  return state;
});
function tools() {
  const lookup = vi.fn(async () => ({ output: [{ type: 'text' as const, text: 'found' }] }));
  const define = (name: string, execute: () => Promise<object>) => defineTool({ name, description: name, parameters: obj({}), execute });
  const extensions: HostExtension[] = [
    { name: 'test.web', online: true, tools: [define('lookup', lookup)] },
    { name: 'test.local', tools: [define('local', async () => ({}))] }
  ];
  return { lookup, extensions };
}

it('keeps online tools from a chat without web access, its delegated tasks and its routines, whatever the model calls', async () => {
  const { lookup, extensions } = tools();
  const offered = new Map<string, { tools: string[]; prompt: string }>();
  let child = '';
  const mockResponse: NonNullable<RuntimeOptions['mockResponse']> = ctx => {
    const user = ctx.messages.findLast(m => m.role === 'user')!;
    const input = contentText(withoutRequestTime(user)), last = lastMessage(ctx);
    offered.set(input, { tools: getCurrentTools(ctx.messages).map(tool => tool.name), prompt: getCurrentSystemPrompt(ctx.messages) });
    if (last?.role !== 'toolResult') {
      return input === 'delegate' ? call('delegate', { task: 'child' }) : input === 'follow up' ? call('continue_delegate', { id: child, task: 'child again' }) : call('lookup');
    }
    if (last.toolName !== 'delegate' && last.toolName !== 'continue_delegate') return fauxAssistantMessage('Done.');
    child = contentText(last.content).match(/Task (\d+)/)![1];
    return call('wait_delegate', { id: child });
  };
  const runtime = await open({ extensions, mockResponse });
  expect(runtime.agent.web).toBe(true);
  const { id, offline } = await runtime.create({ offline: true });
  expect(offline).toBe(true);
  await runtime.submit(id, 'look', 'look');
  expect((await finished(runtime, id)).messages.find(m => m.name === 'lookup')?.failed).toBe(true);
  await runtime.submit(id, 'delegate', 'delegate');
  await finished(runtime, id);
  const routine = await runtime.routines.create(id, { name: 'Later', prompt: 'scheduled', schedule: onceIn(3600_000) });
  await runtime.routines.run(id, routine.id);
  await vi.waitFor(() => expect(offered.has('scheduled')).toBe(true));
  await finished(runtime, id);
  for (const input of ['look', 'child', 'scheduled']) {
    expect(offered.get(input)!.tools).toContain('local');
    expect(offered.get(input)!.tools).not.toContain('lookup');
    expect(offered.get(input)!.prompt).toContain('The user turned web access off in this chat.');
  }
  expect(lookup).not.toHaveBeenCalled();
  expect(await runtime.get(child)).toMatchObject({ offline: true });

  // A task takes the setting over again with each assignment.
  expect((await runtime.configure(id, { offline: false })).offline).toBeUndefined();
  await runtime.submit(id, 'follow up', 'follow-up');
  await finished(runtime, id);
  expect(lookup).toHaveBeenCalledOnce();
  expect(offered.get('child again')!.prompt).not.toContain('web access off');
  expect((await runtime.get(child)).offline).toBeUndefined();
});

it('changes web access only between replies and delegated tasks, and keeps it across a restart', async () => {
  const { extensions } = tools();
  const release = Promise.withResolvers<void>();
  extensions.push({ name: 'test.wait', tools: [defineTool({ name: 'hold', description: 'Wait.', parameters: obj({}),
    execute: async () => { await release.promise; return {}; } })] });
  const runtime = await open({ extensions, mockResponse: ctx => {
    const input = contentText(withoutRequestTime(ctx.messages.findLast(m => m.role === 'user')!));
    if (lastMessage(ctx)?.role === 'toolResult') return fauxAssistantMessage('Done.');
    return input === 'delegate' ? call('delegate', { task: 'child' }) : call('hold');
  } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'hold', 'hold');
  await expect(runtime.configure(id, { offline: true })).rejects.toMatchObject({ status: 409 });
  await runtime.stop(id);
  await finished(runtime, id);
  await runtime.submit(id, 'delegate', 'delegate');
  await vi.waitFor(async () => expect((await runtime.get(id)).status).toBe('idle'));
  await expect(runtime.configure(id, { offline: true })).rejects.toThrow('Finish or cancel all delegated tasks before changing web access.');
  release.resolve();
  await vi.waitFor(async () => expect((await runtime.get(id)).delegations?.[0].status).toBe('completed'));
  expect((await runtime.configureSummary(id, { offline: true })).offline).toBe(true);
  await runtime.close();
  expect((await (await open({ dataDir: roots.at(-1), extensions })).get(id)).offline).toBe(true);
});
