import type { ConversationActivity } from '@starbayhq/pilot-core/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadSvelteModule } from './svelte-module.ts';

const { ChatWorkspace } = await loadSvelteModule<typeof import('../src/lib/chat-workspace.svelte.ts')>('/src/lib/chat-workspace.svelte.ts');
const read = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('document', { hidden: false });
  vi.stubGlobal('fetch', read.mockReset());
});
afterEach(() => vi.unstubAllGlobals());

/** `poll` answers whether the list marks the first of two chats, whose result the server knows as `messageId`. */
const marked = (workspace: InstanceType<typeof ChatWorkspace>) => workspace.mark('1') === 'new';
function open() {
  const workspace = new ChatWorkspace(() => {}, () => false);
  return { workspace, poll: (messageId = '7.0', asked = performance.now()) => {
    workspace.updateActivity({ waiting: [], asking: [], running: [], unread: [{ id: '1', title: 'Trains', messageId }, { id: '2', title: 'Notes', messageId: '8.0' }] } as unknown as ConversationActivity, asked);
    return marked(workspace);
  } };
}

it('hides a result once it was seen, until a server that has heard of it lists it again', async () => {
  const { workspace, poll } = open();
  expect(poll()).toBe(true);
  const early = performance.now();
  read.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(Response.json({ ok: true }));
  workspace.seen('1', '7.0', '5');
  expect(marked(workspace)).toBe(false);
  expect(poll('9.0')).toBe(true);
  // The next poll sends the report again.
  await vi.waitUntil(() => { expect(poll()).toBe(false); return read.mock.calls.length === 2; });
  expect(read.mock.calls[1][1]).toEqual(read.mock.calls[0][1]);
  await vi.waitUntil(() => poll());
  workspace.seen('2', '8.0');
  expect(marked(workspace)).toBe(true);
  expect(poll('7.0', early)).toBe(false);
});

it('keeps Mark all read from before a new sign-in out of the new session', async () => {
  const { workspace, poll } = open();
  const requests: PromiseWithResolvers<Response>[] = [];
  read.mockImplementation(() => { requests.push(Promise.withResolvers()); return requests.at(-1)!.promise; });
  poll();
  const old = workspace.markAllRead();
  workspace.clear();
  expect(poll()).toBe(true);
  void workspace.markAllRead();
  requests[0].resolve(Response.json({ error: 'Sign in again.' }, { status: 401 }));
  await old;
  expect(workspace.error).toBe('');
  expect(poll()).toBe(false);
});
