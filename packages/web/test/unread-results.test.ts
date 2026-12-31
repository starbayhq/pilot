import type { ConversationActivity, ConversationSnapshot, ConversationSummary } from '@starbayhq/pilot-core/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadSvelteModule } from './svelte-module.ts';

const { ChatWorkspace } = await loadSvelteModule<typeof import('../src/lib/chat-workspace.svelte.ts')>('/src/lib/chat-workspace.svelte.ts');
let requests: (PromiseWithResolvers<Response> & { chats: unknown })[];
beforeEach(() => {
  requests = [];
  vi.stubGlobal('document', { hidden: false });
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('fetch', (_url: string, { body }: { body: string }) => {
    requests.push({ ...Promise.withResolvers<Response>(), chats: JSON.parse(body).chats });
    return requests.at(-1)!.promise;
  });
});
afterEach(() => vi.unstubAllGlobals());

const sent = (count: number) => vi.waitUntil(() => requests.length === count);
const answer = (index: number, status = 200) => requests[index].resolve(Response.json(status === 200 ? { ok: true } : { error: 'Not now.' }, { status }));

/** `poll` lists a reply in two chats, the first of them at `messageId` and perhaps with failures. It returns whether the page takes them over. */
function open() {
  const workspace = new ChatWorkspace(() => {}, () => false);
  return { workspace, marks: () => [workspace.mark('1'), workspace.mark('2')], poll: (messageId = '7.0', asked = performance.now(), asking: { id: string }[] = [], failures?: string[], before?: typeof workspace.byId) =>
    workspace.updateActivity({ waiting: [], asking, running: [], unread: [{ id: '1', title: 'Trains', replies: [messageId], failures }, { id: '2', title: 'Notes', replies: ['8.0'] }] } as unknown as ConversationActivity, asked, before) };
}

it('hides a result once it was seen, until a server that has heard of it lists it again', async () => {
  const { workspace, marks, poll } = open();
  workspace.remember({ id: '1', title: 'Before a rename elsewhere' } as ConversationSummary);
  poll();
  expect(workspace.byId.get('1')!.title).toBe('Trains');
  const before = workspace.byId;
  workspace.remember({ id: '1', title: 'Renamed since the poll left' } as ConversationSummary);
  poll('7.0', undefined, [], undefined, before);
  expect(workspace.byId.get('1')!.title).toBe('Renamed since the poll left');
  expect(marks()).toEqual(['new', 'new']);
  workspace.seen('1', '6.0', '5');
  workspace.seen('1', '7.0', '5');
  await sent(1);
  poll();
  expect(marks()).toEqual([undefined, 'new']);
  poll('9.0');
  expect(marks()).toEqual(['new', 'new']);
  // What comes into view meanwhile waits for that request. The poll after a lost connection sends both.
  workspace.seen('2', '8.0');
  requests[0].reject(new TypeError('Failed to fetch'));
  await vi.waitUntil(() => { poll(); return requests.length === 2; });
  const both = [{ id: '1', messageId: '6.0', responseId: '5' }, { id: '1', messageId: '7.0', responseId: '5' }];
  expect(requests.map(item => item.chats)).toEqual([both, [...both, { id: '2', messageId: '8.0' }]]);
  expect(marks()).toEqual([undefined, undefined]);
  // A poll from before the server knew is out of date.
  const early = performance.now();
  answer(1);
  await vi.waitUntil(() => !poll('7.0', early));
  expect(marks()).toEqual([undefined, undefined]);
  // A prompt from before that position can fail later.
  poll('5.0');
  expect(marks()).toEqual(['new', 'new']);
  const all = workspace.markAllRead();
  expect(marks()).toEqual([undefined, undefined]);
  // The owner hears about their own request only.
  workspace.seen('2', '9.0');
  await sent(4);
  answer(3, 503);
  answer(2);
  await all;
  expect(workspace.error).toBe('');
  // Having seen a later place says nothing about what is above it.
  poll('5.0');
  expect(marks()).toEqual(['new', 'new']);
});

it('keeps a tool warning with its own reply while read reports are pending', async () => {
  const { workspace } = open();
  const chat = { id: '1', title: 'Trains' } as ConversationSummary;
  workspace.updateActivity({ waiting: [], asking: [], running: [], unread: [
    { ...chat, messageId: '9.0', replies: ['5.0', '7.0', '9.0'], toolErrors: ['7.0'] }
  ] }, performance.now());
  workspace.seen(chat.id, '9.0');
  expect(workspace.unread(chat.id)).toEqual({ replies: 2, first: 5, toolError: true });
  workspace.seen(chat.id, '7.0');
  expect(workspace.unread(chat.id)).toEqual({ replies: 1, first: 5, toolError: false });
  await sent(1);
  expect(requests[0].chats).toEqual(['9.0', '7.0'].map(messageId => ({ id: chat.id, messageId })));
  answer(0);
});

it('keeps a failure until its own message was on screen, and reports each place once', async () => {
  const { workspace, marks, poll } = open();
  const fail = (...failures: string[]) => poll('7.0', performance.now(), [], failures);
  fail('5.0', '6.0');
  workspace.seen('1', '7.0', '8');
  await sent(1);
  expect([marks()[0], workspace.unread('1')]).toEqual(['failed', { replies: 0, first: 5, toolError: false }]);
  workspace.seen('1', '5.0', '8');
  workspace.seen('1', '7.0');
  expect(workspace.unread('1')?.first).toBe(6);
  // The list need not name a failure, for example while its chat is working.
  workspace.seen('1', '3.0');
  // The page may close before the first request is through.
  void workspace.flush();
  answer(0);
  await sent(3);
  const [last, ...others] = ['7.0', '5.0', '3.0'].map(messageId => ({ id: '1', messageId }));
  expect(requests.map(item => item.chats)).toEqual([[last], [last, ...others], others]);
  answer(2);
  // A prompt that ran out of time in the queue has no message, so it can fail at a place that was read.
  await vi.waitUntil(() => fail('5.0', '6.0') && workspace.unread('1')?.first === 5);
  workspace.seen('1', '5.0');
  expect(workspace.unread('1')?.first).toBe(6);
  await sent(4);
  void workspace.markAllRead();
  expect(marks()).toEqual([undefined, undefined]);
  expect(requests[4].chats).toEqual([...['5.0', '6.0', '7.0'].map(messageId => ({ id: '1', messageId })), { id: '2', messageId: '8.0' }]);
  // Hiding the page repeats all of it, in requests that the server accepts.
  for (let place = 1; place <= 300; place++) workspace.seen('3', place + '.0');
  void workspace.flush();
  await sent(7);
  expect(requests[5].chats).toHaveLength(300);
  expect(requests[6].chats).toEqual([...requests[4].chats as unknown[], { id: '1', messageId: '5.0' }]);
});

it.each(['Reconnecting', 'Disconnected'])('keeps a polled approval when the open stream is %s', connection => {
  const { workspace } = open();
  const chat = { id: '1', title: 'Trains' } as ConversationSummary;
  Object.assign(workspace.active, { id: chat.id, connection });
  workspace.active.transcript.snapshot = { ...chat, status: 'running' } as ConversationSnapshot;
  workspace.updateActivity({ waiting: [chat], asking: [], running: [], unread: [] }, performance.now());
  const attention = workspace.attention;
  vi.stubGlobal('location', new URL('https://pilot.example/chats/new'));
  workspace.choose({ id: '', archived: false });
  expect([attention, workspace.mark(chat.id)]).toMatchObject([[chat], 'approval']);
});

it('takes the marks off a chat that was archived, also while an earlier poll is on its way', async () => {
  const { workspace, marks, poll } = open();
  poll('7.0', performance.now(), [{ id: '1' }]);
  expect(marks()).toEqual(['question', 'new']);
  const early = performance.now();
  const saved = workspace.saveConversation('1', { archived: true });
  requests[0].resolve(Response.json({ id: '1', title: 'Trains', model: 'faux/faux-1', thinkingLevel: null, archived: true, createdAt: 1 }));
  expect(await saved).toBe(true);
  expect(poll('7.0', early)).toBe(false);
  expect(marks()).toEqual([undefined, 'new']);
  // The other chat was archived on another device. Its stream reports the change before the next poll.
  const before = performance.now();
  workspace.remember({ ...workspace.byId.get('2')!, archived: true });
  expect(marks()).toEqual([undefined, undefined]);
  expect(poll('7.0', before)).toBe(false);
});

it('reports a result again that the server refused to take as read', async () => {
  const { workspace } = open();
  workspace.seen('1', '7.0');
  await sent(1);
  answer(0, 401);
  await vi.waitUntil(() => { workspace.seen('1', '7.0'); return requests.length === 2; });
});

it('keeps Mark all read from before a new sign-in out of the new session', async () => {
  const { workspace, marks, poll } = open();
  poll();
  const old = workspace.markAllRead();
  workspace.clear();
  poll();
  expect(marks()).toEqual(['new', 'new']);
  void workspace.markAllRead();
  answer(0, 401);
  await old;
  expect(workspace.error).toBe('');
  expect(marks()).toEqual([undefined, undefined]);
});

it('merges list changes without replacing unchanged chats or a newer local rename', async () => {
  const { workspace } = open();
  const chat = (id: number) => ({ id: String(id), title: 'Chat ' + id, createdAt: id, archived: false, model: 'faux/faux-1', thinkingLevel: null });
  const unchanged = chat(2);
  workspace.rows = [chat(4), unchanged, chat(1)];
  const response = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', () => response.promise);
  const refresh = workspace.refreshRows(new AbortController().signal);
  workspace.remember({ ...chat(4), title: 'New title' });
  response.resolve(Response.json([chat(5), chat(4), chat(3), chat(2), { ...chat(1), archived: true }]));
  await refresh;
  expect(workspace.rows.map(row => row.title)).toEqual(['Chat 5', 'New title', 'Chat 3', 'Chat 2', 'Chat 1']);
  expect(workspace.byId.get('2')).toBe(unchanged);
  expect(workspace.byId.get('1')?.archived).toBe(true);
});

it('ignores an older chat list that arrives after signing in again at the same boundary', async () => {
  const { workspace } = open();
  const response = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', () => response.promise);
  const older = { opening: 'recent', before: '2' };
  workspace.older = older;
  const loading = workspace.refreshRows(new AbortController().signal);
  workspace.clear();
  workspace.older = { ...older };
  response.resolve(Response.json([{ id: '1', title: 'Previous session' }]));
  await loading;
  expect(workspace.rows).toEqual([]);
  expect(workspace.older).toEqual(older);
});

it('keeps each change to a chat when answers cross', async () => {
  const answers: ((chats: object) => void)[] = [];
  vi.stubGlobal('fetch', () => new Promise(resolve => { answers.push(value => resolve(Response.json(value))); }));
  const { workspace } = open();
  const chat = { id: '1', title: 'Trains', archived: false, model: 'faux/faux-1', thinkingLevel: null, createdAt: 1 };
  workspace.rows = [chat];
  // Another device has pinned the chat, and the list arrives before the answer to what the owner does here.
  const refresh = workspace.refreshRows(new AbortController().signal), archive = workspace.saveConversation('1', { archived: true });
  answers[0]([{ ...chat, pinnedAt: 2 }]);
  await refresh;
  answers[1]({ ...chat, archived: true });
  await archive;
  expect(workspace.rows).toMatchObject([{ archived: true, pinnedAt: 2 }]);
  // The first of two answers arrives last.
  const restore = workspace.saveConversation('1', { archived: false }), rename = workspace.saveConversation('1', { title: 'Boats' });
  answers[3]({ ...chat, title: 'Boats', pinnedAt: 2 });
  await rename;
  answers[2]({ ...chat, pinnedAt: 2 });
  await restore;
  expect(workspace.rows).toMatchObject([{ title: 'Boats', archived: false, pinnedAt: 2 }]);
});

it('keeps web access on for the retry of a rejected first message', async () => {
  const { workspace } = open();
  const { runtime } = workspace;
  runtime.changeDraft({ model: 'faux/faux-1' });
  runtime.changeDraft({ offline: true });
  runtime.updateDraft({ text: 'Look this up', attachments: [] });
  const send = workspace.send();
  await sent(1);
  answer(0, 429);
  await send;
  runtime.changeDraft({ offline: false });
  expect(runtime.creationSettings.offline).toBe(false);
});
