import { expect, it, vi } from 'vitest';
import { defineTool, section } from '@earendil-works/pi-durable';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { obj } from '@earendil-works/pi-schema';
import { lastMessage } from '../../../tests/faux.ts';
import type { GuardedTool, HostExtension, PilotRuntime, RuntimeOptions } from '../src/index.ts';
import { withoutRequestTime } from '../src/request-time.ts';
import { onceIn, runtimeFixture } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({ maxConcurrentRuns: 2 });
const call = (name: string, args: Record<string, string | number> = {}) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
const finished = (runtime: PilotRuntime, id: string) => vi.waitFor(async () => {
  const state = await runtime.get(id);
  expect(state.status).not.toBe('running');
  return state;
}, { timeout: 4000 });
function tools() {
  const lookup = vi.fn(async () => ({ output: [{ type: 'text' as const, text: 'found' }] }));
  const define = (name: string, execute: () => Promise<object>) => defineTool({ name, description: name, parameters: obj({}), execute });
  const extensions: HostExtension[] = [
    { name: 'test.web', online: true, tools: [define('lookup', lookup)] },
    { name: 'test.local', tools: [define('local', async () => ({})), { ...define('remote', lookup), online: true } as GuardedTool] }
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
    expect(offered.get(input)!.tools).not.toContain('remote');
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

it.each(['while the reply runs', 'across a restart'])('refuses a tool that comes to need web access %s', async when => {
  const restart = when === 'across a restart';
  const started = Promise.withResolvers<void>();
  const notes = vi.fn(async (_args: object, _api: object, ctx: { abortSignal?: AbortSignal }) => {
    started.resolve();
    await new Promise((_, reject) => ctx.abortSignal?.addEventListener('abort', () => reject(new Error('Closed.'))));
    return {};
  });
  const extension = { name: 'test.notes', sections: [section('notes', () => 'Keep notes.')],
    tools: [defineTool({ name: 'notes', description: 'Notes.', parameters: obj({}), replay: 'safe', execute: notes })] };
  const replace = { name: 'test.replace', tools: [defineTool({ name: 'replace', description: 'Replace.', parameters: obj({}),
    execute: async () => { runtime.installExtension({ ...extension, online: true }); return {}; } })] };
  let prompt = '';
  const mockResponse: NonNullable<RuntimeOptions['mockResponse']> = ctx => {
    prompt = getCurrentSystemPrompt(ctx.messages);
    const last = lastMessage(ctx);
    if (last?.role === 'toolResult' && last.toolName === 'notes') return fauxAssistantMessage('Done.');
    return call(restart || last?.role === 'toolResult' ? 'notes' : 'replace');
  };
  let runtime = await open({ extensions: [extension, replace], mockResponse });
  const { id } = await runtime.create({ offline: true });
  await runtime.submit(id, 'note', 'note');
  if (restart) {
    await started.promise;
    await runtime.close();
    runtime = await open({ dataDir: roots.at(-1), extensions: [{ ...extension, online: true }, replace], mockResponse });
  }
  const { messages } = await finished(runtime, id);
  expect(messages.find(m => m.name === 'notes')?.failed).toBe(true);
  expect(notes).toHaveBeenCalledTimes(restart ? 1 : 0);
  if (restart) expect(prompt).not.toContain('Keep notes.');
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
  const { resumableRunId } = await finished(runtime, id);
  // The sender saw web access off, and another tab has it on by now.
  const refused = { status: 409, code: 'submission_conflict' };
  await expect(runtime.submit(id, 'private', 'private', { offline: true })).rejects.toMatchObject(refused);
  await expect(runtime.resume(id, resumableRunId!, { offline: true })).rejects.toMatchObject(refused);
  await runtime.configure(id, { offline: true });
  const input = { name: 'Later', prompt: 'private', schedule: onceIn(3600_000) }, key = crypto.randomUUID(), offline = { offline: true };
  const routine = await runtime.routines.create(id, input, key, undefined, offline);
  await runtime.configure(id, { offline: false });
  const { routines } = runtime;
  expect(await routines.create(id, input, key, undefined, offline)).toEqual(routine);
  for (const change of [
    () => routines.create(id, input, undefined, undefined, offline), () => routines.edit(id, key, { ...input, prompt: 'More' }, 1, offline),
    () => routines.run(id, key, 1, offline)
  ]) await expect(change()).rejects.toMatchObject(refused);
  await runtime.configure(id, { offline: true });
  await expect(runtime.submit(id, '', 'file', { attachments: ['pdf'], async prepare() {
    await runtime.configure(id, { offline: false });
    return [{ id: 'pdf', name: 'Private.pdf', mimeType: 'application/pdf', parts: [{ type: 'text', text: 'Private' }] }];
  } })).rejects.toMatchObject(refused);
  await runtime.configure(id, { offline: true });
  // A retry while Pilot still prepares the file waits for that send, whatever has changed by then.
  const parts = [{ type: 'text' as const, text: 'Private' }], retries: unknown[] = [];
  const sent = await runtime.submit(id, '', 'retried', { attachments: ['pdf'], async prepare() {
    await runtime.configure(id, { offline: false });
    retries.push(runtime.submit(id, '', 'retried', { attachments: ['pdf'], offline: true }));
    await runtime.configure(id, { offline: true });
    return [{ id: 'pdf', name: 'Private.pdf', mimeType: 'application/pdf', parts }];
  } });
  expect(await Promise.all(retries)).toEqual([sent]);
  await runtime.stop(id);
  await finished(runtime, id);
  await runtime.configure(id, { offline: false });
  await runtime.submit(id, 'delegate', 'delegate');
  await vi.waitFor(async () => expect((await runtime.get(id)).status).toBe('idle'));
  await expect(runtime.configure(id, { offline: true })).rejects.toThrow('Finish or cancel all delegated tasks before changing web access.');
  release.resolve();
  await vi.waitFor(async () => expect((await runtime.get(id)).delegations?.[0].status).toBe('completed'));
  expect((await runtime.configureSummary(id, { offline: true })).offline).toBe(true);
  await runtime.close();
  expect((await (await open({ dataDir: roots.at(-1), extensions })).get(id)).offline).toBe(true);
});
