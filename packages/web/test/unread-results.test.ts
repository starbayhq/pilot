import type { ConversationActivity } from '@starbayhq/pilot-core/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadSvelteModule } from './svelte-module.ts';

const { ChatWorkspace } = await loadSvelteModule<typeof import('../src/lib/chat-workspace.svelte.ts')>('/src/lib/chat-workspace.svelte.ts');
const read = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('document', { hidden: false });
  vi.stubGlobal('window', globalThis);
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
  workspace.seen('1', '6.0', '5');
  workspace.seen('1', '7.0', '5');
  await vi.waitUntil(() => !marked(workspace));
  expect(poll('9.0')).toBe(true);
  // The next poll sends the report again.
  await vi.waitUntil(() => { expect(poll()).toBe(false); return read.mock.calls.length === 2; });
  expect(read.mock.calls[1][1]).toEqual(read.mock.calls[0][1]);
  await vi.waitUntil(() => poll());
  workspace.seen('2', '8.0');
  expect(marked(workspace)).toBe(true);
  expect(poll('7.0', early)).toBe(false);

  // A prompt from before that position can fail later. A poll that is still on its way does not bring it back either.
  expect(poll('5.0')).toBe(true);
  const late = performance.now();
  read.mockImplementation(async () => Response.json({ ok: true }));
  await workspace.markAllRead();
  expect(poll('5.0', late)).toBe(false);
  expect(poll('5.0')).toBe(true);
  read.mockImplementation(async () => Response.json({ id: '1', title: 'Trains', model: 'faux/faux-1', thinkingLevel: null, archived: true, createdAt: 1 }));
  await workspace.saveConversation('1', { archived: true });
  expect(marked(workspace)).toBe(false);
});

it('reports a result again that the server refused to take as read', async () => {
  const { workspace } = open();
  read.mockImplementation(async () => Response.json({ error: 'Sign in again.' }, { status: 401 }));
  workspace.seen('1', '7.0');
  await vi.waitUntil(() => { workspace.seen('1', '7.0'); return read.mock.calls.length === 2; });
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
