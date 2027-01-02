import { expect, it, vi } from 'vitest';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { lastMessage } from '../../../tests/faux.ts';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { obj, str } from '@earendil-works/pi-schema';
import type { ReplyKey, RuntimeOptions } from '../src/index.ts';
import { withoutRequestTime } from '../src/request-time.ts';
import { publishProjectFile, webArtifactsExtension } from '../src/web-artifacts.ts';
import { eventually, routineAlarm, runtimeFixture, settled } from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({ maxConcurrentRuns: 2 });
const tool = (name: string, args: Record<string, string | number>) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
const done = (text = 'Done.') => fauxAssistantMessage(text);
const text = (ctx: Parameters<NonNullable<RuntimeOptions['mockResponse']>>[0]) => {
  const user = ctx.messages.findLast(m => m.role === 'user');
  return user ? contentText(withoutRequestTime(user)) : '';
};
function blocker(cleanup?: Promise<void>) {
  const active = new Set<string>();
  const completed = new Set<string>();
  const releases = new Map<string, () => void>();
  const extension = defineExtension({ name: 'test.blocker', tools: [defineTool({
    name: 'hold', description: 'Hold this task until released.', parameters: obj({ key: str() }), replay: 'unsafe',
    async execute({ key }, _api, ctx) {
      active.add(key);
      await new Promise<void>(resolve => {
        releases.set(key, resolve);
        ctx.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
      });
      if (ctx.abortSignal?.aborted) {
        active.delete(key);
        await cleanup;
      } else completed.add(key);
      return { output: [{ type: 'text' as const, text: key + ' finished' }] };
    }
  })] });
  return { extension, active, completed, release: (key: string) => releases.get(key)?.() };
}

it('starts two workspace-free tasks concurrently, keeps the parent responsive, and cancels only an owned task', async () => {
  const cleanup = Promise.withResolvers<void>();
  const hold = blocker(cleanup.promise);
  const childTools: string[][] = [];
  const runtime = await open({ extensions: [hold.extension], mockResponse: ctx => {
    const input = text(ctx);
    if (input === 'parallel') {
      const results = ctx.messages.filter(m => m.role === 'toolResult');
      if (results.length < 2) return tool('delegate', { task: results.length ? 'B' : 'A' });
      return done('Parent continued while both children worked.');
    }
    childTools.push(getCurrentTools(ctx.messages).map(t => t.name));
    return lastMessage(ctx)?.role === 'toolResult' ? done(input + ' answer') : tool('hold', { key: input });
  } });
  const parent = await runtime.create({ thinkingLevel: 'off' });
  expect(await runtime.search('answer')).toEqual([]);
  const pin = await runtime.configureSummary(parent.id, { pinned: true });
  await runtime.submit(parent.id, 'parallel', 'parallel');
  await eventually(() => expect([...hold.active].sort()).toEqual(['A', 'B']));
  const state = await settled(runtime, parent.id);
  expect(state.messages.at(-1)?.text).toContain('Parent continued');
  expect(state.delegations).toHaveLength(2);
  expect(state.delegations?.every(task => task.status === 'running')).toBe(true);
  const [a] = state.delegations!;
  expect((await runtime.get(a.conversationId)).thinkingLevel).toBe('off');
  expect(await runtime.get(a.conversationId)).not.toHaveProperty('pinnedAt');
  await expect(runtime.configureSummary(a.conversationId, { pinned: true })).rejects.toMatchObject({ status: 409 });
  expect(state.pinnedAt).toBe(pin.pinnedAt);
  expect(await runtime.configureSummary(parent.id, { pinned: false })).not.toHaveProperty('pinnedAt');
  expect(childTools.every(names => !names.includes('delegate') && !names.includes('continue_delegate'))).toBe(true);
  expect(childTools.every(names => !names.some(name => /^(?:create_routine|list_routines|update_routine|pause_routine|delete_routine)$/.test(name)))).toBe(true);
  expect(await runtime.list()).toHaveLength(1);
  const branch = await runtime.branch(parent.id, state.messages.at(-1)!.id, crypto.randomUUID());
  expect(branch.delegations).toBeUndefined();
  expect(branch.messages.some(message => message.delegation)).toBe(false);
  await expect(runtime.cancelDelegation(branch.id, a.conversationId, a.assignmentId)).rejects.toMatchObject({ status: 404 });
  try {
    await runtime.cancelDelegation(parent.id, a.conversationId, a.assignmentId);
    expect((await runtime.get(parent.id)).delegations?.[0]).toEqual({ ...a, startedAt: undefined, status: 'stopping' });
  } finally { cleanup.resolve(); }
  await eventually(async () => expect((await runtime.get(parent.id)).delegations?.[0].status).toBe('stopped'));
  expect(hold.completed.has('A')).toBe(false);
  expect((await runtime.get(parent.id)).delegations?.[1].status).toBe('running');
  // The owner stopped the first task. The second one ends after its reply, and the next one does not collect it.
  await runtime.submit(parent.id, 'C', 'next');
  await eventually(() => expect(hold.active.has('C')).toBe(true));
  hold.release('B');
  await eventually(async () => expect((await runtime.get(parent.id)).delegations?.[1].status).toBe('completed'));
  expect(hold.completed.has('B')).toBe(true);
  // The list has it at once, although the chat is at work.
  expect(await runtime.activity()).toMatchObject({ running: [{ id: parent.id }], unread: [{ id: parent.id, replies: [expect.any(String)] }] });
  hold.release('C');
  const { messages } = await settled(runtime, parent.id);
  const notice = messages.find(message => message.role === 'system');
  expect(notice).toMatchObject({ workspaceChange: true, text: 'Delegated task “B” finished.', delegation: { title: 'B', status: 'completed' } });
  expect((await runtime.activity()).unread).toMatchObject([{ id: parent.id, replies: [notice!.id, messages.at(-1)!.id] }]);
  // The live search index must keep the child's answer out of top-level history.
  expect(await runtime.search('answer')).toMatchObject([{ id: parent.id, snippet: 'C answer' }]);
  expect((await runtime.sessionInfo(parent.id)).specialists?.count).toBe(2);
});

it('tells about a task that ends while its parent is being stopped', async () => {
  const cleanup = Promise.withResolvers<void>();
  const hold = blocker(cleanup.promise);
  const runtime = await open({ extensions: [hold.extension], mockResponse: ctx => {
    if (text(ctx) === 'task') return lastMessage(ctx)?.role === 'toolResult' ? done() : tool('hold', { key: 'task' });
    return lastMessage(ctx)?.role === 'toolResult' ? tool('hold', { key: 'parent' }) : tool('delegate', { task: 'task' });
  } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'start', 'start');
  await eventually(() => expect(hold.active.size).toBe(2));
  const stopped = runtime.stop(id);
  try {
    await eventually(() => expect(hold.active.has('parent')).toBe(false));
    hold.release('task');
    await eventually(async () => expect((await runtime.get(id)).delegations?.[0].status).toBe('completed'));
    expect((await runtime.get(id)).status).toBe('running');
  } finally { cleanup.resolve(); }
  await stopped;
  const { messages } = await settled(runtime, id);
  expect((await runtime.activity()).unread).toMatchObject([{ id, replies: [messages.findLast(message => message.text === 'Delegated task “task” finished.')?.id] }]);
});

it('bounds active children, releases parent run slots while waiting, and returns child results', async () => {
  const hold = blocker();
  let child = '';
  const runtime = await open({ maxConcurrentRuns: 1, extensions: [hold.extension], mockResponse: ctx => {
    const input = text(ctx), last = lastMessage(ctx);
    if (input === 'start') {
      if (last?.role === 'toolResult') {
        if (last.toolName === 'delegate' && !child) {
          child = contentText(last.content).match(/Task (\d+)/)![1];
          return tool('delegate', { task: 'second' });
        }
        if (last.toolName === 'delegate') { expect(last.isError).toBe(true); return tool('wait_delegate', { id: child }); }
        return done(contentText(last.content));
      }
      return tool('delegate', { task: 'first' });
    }
    if (input === 'first') return last?.role === 'toolResult' ? done('Child result') : tool('hold', { key: input });
    return done('Other chat can run.');
  } });
  const parent = await runtime.create();
  await runtime.submit(parent.id, 'start', 'start');
  await eventually(async () => expect((await runtime.get(parent.id)).liveTools.some(t => t.name === 'wait_delegate' && t.status === 'sleeping')).toBe(true));
  expect((await runtime.get(parent.id)).delegations).toHaveLength(1);
  const other = await runtime.create();
  await runtime.submit(other.id, 'hello', 'hello');
  expect((await settled(runtime, other.id)).messages.at(-1)?.text).toBe('Other chat can run.');
  hold.release('first');
  expect((await settled(runtime, parent.id)).messages.at(-1)?.text).toContain('Child result');
});

it('collects child artifacts and keeps their access within the owning conversation tree', async () => {
  let id = '';
  const runtime = await open({ extensions: [webArtifactsExtension], mockResponse: ctx => {
    const input = text(ctx), last = lastMessage(ctx);
    if (input === 'parent') {
      if (last?.role !== 'toolResult') return tool('delegate', { task: 'publish' });
      if (last.toolName === 'delegate') { id = contentText(last.content).match(/Task (\d+)/)![1]; return tool('wait_delegate', { id }); }
      return done(contentText(last.content));
    }
    return last?.role === 'toolResult' ? done('Created the artifact.') : tool('publish_web_artifact', { title: 'Child artifact', html: '<p>Child</p>' });
  } });
  const parent = await runtime.create();
  await runtime.submit(parent.id, 'parent', 'parent');
  const result = await settled(runtime, parent.id);
  const artifact = result.delegations?.[0].artifacts?.[0];
  expect(artifact).toMatchObject({ title: 'Child artifact', conversationId: id });
  expect(result.messages.find(m => m.name === 'wait_delegate')?.delegation?.artifacts).toEqual([artifact]);
  // Pi keeps the beginning of a long result.
  expect(result.messages.at(-1)?.text).toMatch(new RegExp(`Published artifacts: ${artifact!.id} \\(Child artifact\\)\nCreated the artifact.$`));
  expect(await runtime.webArtifact(parent.id, artifact!.id)).toEqual({ title: 'Child artifact', html: '<p>Child</p>' });
  const other = await runtime.create();
  expect(await runtime.hasFiles(parent.id, AbortSignal.timeout(5000))).toBe(true);
  expect(await runtime.hasFiles(other.id, AbortSignal.timeout(5000))).toBe(false);
  await expect(runtime.webArtifact(other.id, artifact!.id)).rejects.toMatchObject({ status: 404 });
});

it('keeps child artifacts in publication order across a restart, approval and cancelled follow-up', async () => {
  const files = defineExtension({ name: 'test.files', tools: [defineTool({
    name: 'save_file', description: 'Publish a file.', parameters: obj({}), replay: 'safe',
    execute: (_args, api, ctx) => publishProjectFile(api, ctx, 'note.txt', async () => Buffer.from('test'))
  })] });
  let child = '', original = '';
  const options: Partial<RuntimeOptions> = {
    extensions: [webArtifactsExtension, files], workspaceApproval: { scope: 'test', extensions: [files.name] },
    mockResponse(ctx) {
      const input = text(ctx), last = lastMessage(ctx);
      if (input === 'start' || input === 'follow') {
        if (last?.role !== 'toolResult') return input === 'start' ? tool('delegate', { task: 'publish' })
          : tool('continue_delegate', { id: child, task: 'revise' });
        if (last.toolName === 'wait_delegate') return done();
        return tool('wait_delegate', { id: contentText(last.content).match(/Task (\d+)/)![1] });
      }
      if (last?.role !== 'toolResult') return tool('publish_web_artifact', { title: input, html: '<p>Demo</p>', ...(original && { revises: original }) });
      return last.toolName === 'publish_web_artifact' ? tool('save_file', {}) : done();
    }
  };
  let runtime = await open(options);
  const parent = await runtime.create();
  const waiting = () => eventually(async () => {
    const task = (await runtime.get(parent.id)).delegations?.[0];
    expect(task?.status).toBe('waiting');
    expect(task?.artifacts).toBeUndefined();
    return task!;
  });
  await runtime.submit(parent.id, 'start', 'start');
  const parked = await waiting();
  child = parked.conversationId;
  const approval = parked.approvals![0].approval;
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  await runtime.approveWorkspace(child, approval.taskId, true, approval.park);
  const first = (await settled(runtime, parent.id)).delegations![0].artifacts!;
  expect(first).toMatchObject([{ title: 'publish', conversationId: child }, { title: 'note.txt', kind: 'file', conversationId: child }]);
  original = first[0].id;
  await runtime.submit(parent.id, 'follow', 'follow');
  await runtime.cancelDelegation(parent.id, child, (await waiting()).assignmentId);
  const result = await settled(runtime, parent.id);
  const refs = result.delegations![0].artifacts;
  expect(refs).toMatchObject([...first, { title: 'revise', revises: original, conversationId: child }]);
  expect(result.messages.findLast(m => m.name === 'wait_delegate')?.delegation).toMatchObject({ status: 'stopped', artifacts: refs });
});

it('reports a scheduled parent waiting on a child approval, without granting the child extra authority', async () => {
  using alarm = routineAlarm();
  let calls = 0;
  const extension = defineExtension({ name: 'test.workspace', tools: [defineTool({
    name: 'write', description: 'Write a workspace file.', parameters: obj({}), replay: 'unsafe',
    execute: async () => { calls++; return {}; }
  })] });
  const runtime = await open({ extensions: [extension], workspaceApproval: { scope: 'same', extensions: [extension.name] }, mockResponse: ctx => {
    const last = lastMessage(ctx);
    if (text(ctx) === 'scheduled') {
      if (last?.role !== 'toolResult') return tool('delegate', { task: 'write' });
      if (last.toolName === 'delegate') return tool('wait_delegate', { id: contentText(last.content).match(/Task (\d+)/)![1] });
      return done();
    }
    return last?.role === 'toolResult' ? done() : tool('write', {});
  } });
  const parent = await runtime.create();
  await runtime.routines.create(parent.id, { name: 'Test', prompt: 'scheduled', schedule: alarm.schedule });
  await alarm.fire();
  await vi.waitFor(async () => expect((await runtime.routines.list(parent.id))[0].lastRun?.status).toBe('waiting'), { timeout: 5000 });
  const child = (await runtime.get(parent.id)).delegations![0];
  expect(child.status).toBe('waiting');
  expect(calls).toBe(0);
  const approval = child.approvals![0].approval;
  await runtime.approveWorkspace(child.conversationId, approval.taskId, false, approval.park);
  await eventually(async () => expect((await runtime.routines.list(parent.id))[0].lastRun?.status).toBe('completed'));
  expect(calls).toBe(0);
});

it('omits delegation when disabled and rejects a forced unavailable call', async () => {
  const runtime = await open({ delegationEnabled: false, mockResponse: ctx => {
    expect(getCurrentTools(ctx.messages).map(t => t.name)).not.toContain('delegate');
    return lastMessage(ctx)?.role === 'toolResult' ? done() : tool('delegate', { task: 'unavailable' });
  } });
  const chat = await runtime.create();
  await runtime.submit(chat.id, 'Try to delegate.', 'one');
  const result = await settled(runtime, chat.id);
  expect(result.messages.find(m => m.name === 'delegate')?.failed).toBe(true);
  expect(result.delegations).toBeUndefined();
});

it('refreshes child instructions and enabled tools on a follow-up after restart while preserving its conversation', async () => {
  const capability = (name: string) => defineExtension({ name: 'test.' + name, tools: [defineTool({
    name, description: name, parameters: obj({}), execute: async () => ({})
  })] });
  let child = '';
  const offered: string[][] = [];
  const childPrompts: string[] = [];
  const followUp = 'second child turn'.padEnd(158, '.') + '👩🏽‍💻';
  const mockResponse: NonNullable<RuntimeOptions['mockResponse']> = ctx => {
    const input = text(ctx), last = lastMessage(ctx);
    if (input === 'start' || input === 'follow') {
      if (last?.role !== 'toolResult') return input === 'start' ? tool('delegate', { task: 'first child turn' })
        : tool('continue_delegate', { id: child, task: followUp });
      if (last.toolName === 'delegate' || last.toolName === 'continue_delegate') {
        child = contentText(last.content).match(/Task (\d+)/)![1];
        return tool('wait_delegate', { id: child });
      }
      return done();
    }
    offered.push(getCurrentTools(ctx.messages).map(t => t.name));
    childPrompts.push(getCurrentSystemPrompt(ctx.messages));
    return done(input);
  };
  let runtime = await open({ agent: { instructions: 'First instructions.' }, extensions: [capability('old_tool')], mockResponse });
  const parent = await runtime.create({ thinkingLevel: 'off' });
  await runtime.submit(parent.id, 'start', 'start', { timezone: 'Asia/Kolkata' });
  await settled(runtime, parent.id);
  const original = child;
  await runtime.close();
  runtime = await open({ dataDir: roots[0], agent: { instructions: 'New instructions.' },
    routinesEnabled: false, extensions: [capability('new_tool'), capability('update_routine')], mockResponse });
  await runtime.submit(parent.id, 'follow', 'follow', { timezone: 'Europe/London' });
  const result = await settled(runtime, parent.id);
  expect(child).toBe(original);
  expect(result.messages.findLast(m => m.name === 'wait_delegate')?.text).toContain(followUp);
  expect(result.delegations?.[0].title).toBe(followUp.slice(0, 158));
  expect(offered).toEqual([['old_tool'], ['new_tool', 'update_routine']]);
  expect(childPrompts[0]).toContain('First instructions.');
  expect(childPrompts[1]).toContain('New instructions.');
  for (const prompt of childPrompts) expect(prompt).not.toMatch(/create_routine|wait_delegate|Delegate only/);
  expect(childPrompts[0]).toContain('browser timezone is Asia/Kolkata');
  expect(childPrompts[1]).toContain('browser timezone is Europe/London');
  expect(childPrompts[1]).not.toContain('browser timezone is Asia/Kolkata');
  const state = await runtime.get(child);
  expect(state.thinkingLevel).toBe('off');
  expect(state.messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['first child turn', followUp]);
});

const cutOff = fauxAssistantMessage([{ type: 'text', text: 'New finding' }, fauxToolCall('skipped', { secret: 'private value' })], { stopReason: 'length' });
it.each([
  ['cut-off', cutOff, 'Response cut short at the model’s output limit. Pilot skipped the tool calls in this message.\nNew finding'],
  ['silent', fauxAssistantMessage(''), 'The response finished without an answer.'],
  ['turn-limited', tool('delegate', { task: 'nested' }), 'The task reached its turn limit. Check completed actions before retrying.'],
  ['refused', fauxAssistantMessage('', { stopReason: 'error', errorMessage: '402: private-provider-diagnostic' }), 'The provider’s usage limit was reached.']
])('reports a %s follow-up to both worker tools without returning the previous answer', async (kind, reply, detail) => {
  let child = '';
  const reports: string[] = [];
  const runtime = await open({ workerMaxTurns: 2, mockResponse: ctx => {
    const input = text(ctx), last = lastMessage(ctx);
    if (input === 'first') return done('Earlier answer');
    if (input === 'second' || input.includes('Automatic notice')) return reply;
    if (last?.role !== 'toolResult') return child ? tool('continue_delegate', { id: child, task: 'second' })
      : tool('delegate', { task: 'first' });
    if (last.toolName === 'delegate' || last.toolName === 'continue_delegate') {
      child = contentText(last.content).match(/Task (\d+)/)![1];
      return tool('wait_delegate', { id: child });
    }
    reports.push(contentText(last.content));
    return last.toolName === 'wait_delegate' && input === 'follow' ? tool('delegation_status', { id: child }) : done();
  } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'start', 'start');
  await settled(runtime, id);
  await runtime.submit(id, 'follow', 'follow');
  const parent = await settled(runtime, id);
  expect(reports).toEqual([`Task ${child} completed.\nEarlier answer`,
    ...Array(2).fill(`Task ${child} failed.\n${detail}`)]);
  expect(parent.delegations?.[0].status).toBe('failed');
  expect(parent.messages.findLast(m => m.name === 'wait_delegate')?.delegation?.status).toBe('failed');
  expect((await runtime.get(child)).messages.some(m => m.role === 'tool')).toBe(kind === 'turn-limited');
});

it('counts delegated work, steering and Resume as one reply, and a follow-up as the next', async () => {
  const log: string[] = [];
  const record = (event: string) => async ({ chat, id }: ReplyKey) => { log.push([event, chat, id].join(' ')); };
  const releases: (() => void)[] = [];
  const extension = defineExtension({ name: 'test.workspace', tools: [defineTool({
    name: 'write', description: 'Write a workspace file.', parameters: obj({}), replay: 'unsafe',
    async execute(_args, _api, ctx) {
      log.push('write');
      if (!ctx.abortSignal?.aborted) await new Promise<void>(resolve => {
        releases.push(resolve);
        ctx.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return {};
    }
  })] });
  const runtime = await open({ extensions: [extension], workspaceApproval: { scope: 'same', extensions: [extension.name],
    replies: { begin: record('begin'), end: record('end'), changes: async () => ({ files: [], omitted: false }), undo: async () => undefined } }, mockResponse: ctx => {
    const last = lastMessage(ctx);
    if (text(ctx) === 'delegate') {
      if (last?.role !== 'toolResult') return tool('delegate', { task: 'write' });
      if (last.toolName === 'delegate') return tool('wait_delegate', { id: contentText(last.content).match(/Task (\d+)/)![1] });
    }
    return last?.role === 'toolResult' ? done() : tool('write', {});
  } });
  const { id } = await runtime.create({ yolo: true });
  const writes = (count: number) => vi.waitFor(() => expect(releases).toHaveLength(count), { timeout: 5000 });
  const events = async (count: number) => {
    await eventually(() => expect(log.filter(line => line.startsWith('end'))).toHaveLength(count));
    return log.splice(0);
  };

  const first = await runtime.submit(id, 'delegate', 'one');
  await writes(1);
  releases[0]();
  await settled(runtime, id);
  expect(await events(1)).toEqual([`begin ${id} ${first.id}`, 'write', `end ${id} ${first.id}`]);

  const second = await runtime.submit(id, 'write', 'two');
  await writes(2);
  await runtime.submit(id, 'also this', 'three', { steerId: second.id });
  const third = await runtime.submit(id, 'then this', 'four', { steerId: second.id, followUp: true });
  releases[1]();
  await writes(3);
  releases[2]();
  await writes(4);
  await runtime.stop(id);
  const { resumableRunId } = await settled(runtime, id);
  const write = (reply: string) => [`begin ${id} ${reply}`, 'write'];
  expect(await events(1)).toEqual([...write(second.id), ...write(second.id), ...write(third.id), `end ${id} ${third.id}`]);
  await runtime.resume(id, resumableRunId!);
  await writes(5);
  releases[4]();
  await settled(runtime, id);
  expect(await events(1)).toEqual([...write(third.id), `end ${id} ${third.id}`]);
});
