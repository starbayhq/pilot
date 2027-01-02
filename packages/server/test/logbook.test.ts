import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { changeAddon } from '../src/addon-files.ts';
import { openAddons } from '../src/addons.ts';
import type { ExtensionFetch } from '../src/extensions.ts';
import { loadMcpExtensions } from '../src/mcp.ts';
import type { McpServer } from '../src/mcp-config.ts';
import { mcpConnections } from '../src/mcp-connections.ts';
import { mcpExtension } from '../src/mcp-tools.ts';
import { mkdir, mkdtempDisposable, rmdir, writeFile } from 'node:fs/promises';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime, type GuardedTool } from '@starbayhq/pilot-core';
import { approvalOrIdle, lastMessage, settled, waitForChat } from '../../../tests/faux.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Call = { name: string; arguments: { path?: string; text: string; query: string; paths: string[]; line: number } };
let pool: ReturnType<typeof mcpConnections>;
let server: Server, url: string, written: Call[], calls: Call[];
let failedLookup: string | undefined;
let answer: { isError?: boolean; text: string } | undefined; // to a write. Without one, the connection breaks after it

/** Searches and reads what was written like Logbook, where the first entry is one.md. */
function look({ name, arguments: { query, paths, line } }: Call) {
  const notes = written.map(({ arguments: { path, text } }, i) => ({ path: path ?? ['Logs/one.md', 'Logs/two.md', 'Logs/three.md'][i]!, text }));
  if (name === 'search') {
    const found = notes.filter(note => note.text.includes(query.slice(1, -1)));
    return found.length ? `${found.length} notes.\n` + found.map(note => `\n"${note.path}"  (Thu 2026-12-24 09:30 +01:00, pinned)\n3: From …\n`).join('') : 'No notes found.';
  }
  if (!notes.some(note => paths.includes(note.path))) return `There is no note at ${paths[0]}. Use search to find its path.`;
  return notes.filter(note => paths.includes(note.path)).map(({ path, text }) => {
    const lines = text.trimEnd().split('\n');
    if (line > lines.length) {
      const end = `This note ends at line ${lines.length}.`;
      return paths.length > 1 ? `KXQZPA === "${path}": ${end}\n` : end;
    }
    const version = line === lines.length ? `version ${createHash('sha256').update(text).digest('hex').slice(0, 10)}, ` : '';
    return `KXQZPA === "${path}"  (${version}Thu 2026-12-24 09:30 +01:00, lines ${line} to ${line} of ${lines.length} lines)\n${lines[line - 1]}\n`;
  }).join('');
}

beforeEach(async () => {
  pool = mcpConnections(tmpdir(), () => {}, () => {});
  written = [];
  calls = [];
  failedLookup = undefined;
  answer = { text: 'Saved Logs/2026-12-23-160100.md, version 35af894786.\nhttps://notes.example/note/Logs/2026-12-23-160100.md' };
  server = createServer(async (req, res) => {
    const { id, method, params } = await json(req) as { id?: number; method: string; params: Call };
    if (id === undefined) return res.writeHead(202).end();
    if (method === 'tools/call') calls.push(params);
    const looks = method === 'tools/call' && ['read', 'search'].includes(params.name);
    if (method === 'tools/call' && !looks) {
      if (!answer?.isError) written.push(params);
      if (!answer) return req.socket.destroy();
    }
    const text = looks ? look(params) : '';
    const result = method === 'initialize'
      ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'logbook', version: '1' } }
      : method === 'tools/list' && req.url?.startsWith('/notes') ? { tools: ['write', 'edit', 'trash', 'move', 'restore', 'add', 'folder', 'read'].map(name =>
        ({ name, description: 'A tool', annotations: { readOnlyHint: name === 'read' }, inputSchema: { type: 'object', properties: {
          path: { type: 'string' }, version: { type: 'string' }, paths: { type: 'array', items: { type: 'string' } }
        } } })) }
      : method === 'tools/list' ? { tools: [{ name: req.url === '/read' ? 'read' : 'write', inputSchema: { type: 'object', properties: {} },
        description: req.url === '/large' ? 'x'.repeat(25_000) : 'A tool' }] }
      : looks && params.name === failedLookup ? { isError: true, content: [{ type: 'text', text: 'Access denied.' }] }
      : looks ? { isError: /^(This note ends|There is no note)/.test(text), content: [{ type: 'text', text }] }
      : { ...answer, content: [{ type: 'text', text: answer?.text }] };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await pool.close();
  server.close();
  server.closeAllConnections();
  vi.restoreAllMocks();
});

const source = { url: 'https://pilot.example/chats/1#message-2', title: ' Launch\n[v2] ' };

/** The request handler of the add-on, with Logbook connected at `address`. */
async function handler(address = url + '/mcp'): Promise<ExtensionFetch> {
  const { default: logbook } = await import(join(import.meta.dirname, '../../../addons/logbook/server.mjs'));
  return (await logbook({ dataDir: '/nowhere', mcpServer: () => ({ url: address, state: 'ready',
    call: (tool: string, args: Record<string, unknown>) => pool.call({ name: 'logbook', url: address }, 'add-on', tool, args) }) })).fetch;
}

/** Pilot's MCP servers, with the add-on turned on. */
async function open(data: string, servers: McpServer[] = []) {
  await changeAddon(data, 'logbook', true);
  const routes = new Map<string, ExtensionFetch>();
  const addons = await openAddons(data, routes);
  const mcp = await loadMcpExtensions(data, servers, [], undefined, true, undefined, addons.mcp);
  addons.start({ installExtension() {}, setModelProviders() {}, toolTokens: () => 0 }, mcp);
  const folders = async (remove?: string) => {
    const query = remove === undefined ? '/status' : '/folders?folder=' + encodeURIComponent(remove);
    return (await (await routes.get('addon.logbook')!(new Request('https://pilot.example' + query, { method: remove === undefined ? 'GET' : 'DELETE' }), query.split('?')[0]!)).json()).folders;
  };
  return { mcp, folders, async close() { addons.close(); await mcp.close(); } };
}

async function connect() {
  const fetch = await handler();
  return async (data: unknown, method = 'POST') => {
    const response = await fetch(new Request('https://pilot.example/', {
      method, ...(method === 'POST' && { body: JSON.stringify(data) })
    }), '/notes');
    return { status: response.status, data: await response.json() };
  };
}

it('saves a passage once as a new entry, with links in both directions', async () => {
  const save = await connect();
  const passage = { id: 'one', body: '**Fuel** on Friday.\n', source };
  const saved = { status: 201, data: { url: url + '/note/Logs/2026-12-23-160100.md' } };
  expect(await Promise.all([save(passage), save({ ...passage, id: 'other tab', body: '**Fuel** on Friday.' })])).toEqual([saved, saved]);
  expect(written).toEqual([{ name: 'write', arguments: {
    text: '**Fuel** on Friday.\n\nFrom [Launch \\[v2\\]](https://pilot.example/chats/1#message-2) #pilot\n'
  } }]);
});

it('finds what was saved after a lost answer and a failed search or read', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const passage = { id: 'one', body: 'It said "go".\nThen "stop".', source };
  const saved = { status: 201, data: { url: url + '/note/Logs/two.md' } };
  let save = await connect();
  await save({ ...passage, id: 'zero', body: 'Another passage of the same message.' });
  answer = undefined;
  expect((await save(passage)).status).toBe(502);
  expect(warn).toHaveBeenCalledOnce();
  expect(written).toHaveLength(2);
  for (failedLookup of ['search', 'read']) {
    expect(await save(passage)).toMatchObject({ status: 502, data: { error: expect.stringContaining('Access denied.') } });
  }
  failedLookup = undefined;
  expect(await save(passage)).toEqual(saved);
  // The same passage, selected again after Pilot has restarted.
  save = await connect();
  expect(await save({ ...passage, id: 'two' })).toEqual(saved);
  expect(written).toHaveLength(2);
  answer = { text: 'Saved Logs/three.md, version 35af894786.' };
  expect(await save({ ...passage, id: 'three', body: 'It said "go"' })).toMatchObject({ data: { url: url + '/note/Logs/three.md' } });
  expect(written).toHaveLength(3);
});

it('keeps the link back in one piece', async () => {
  await (await connect())({ id: 'one', body: 'Text', source: { url: 'https://pilot.example/a) [b](https://other.example/', title: 'Chat' } });
  expect(written[0]!.arguments.text).toBe('Text\n\nFrom [Chat](https://pilot.example/a%29%20[b]%28https://other.example/) #pilot\n');
});

it.each([
  ['```js\nlet a', '```'],
  ['```not a block``` but text']
])('keeps the link and the tag out of code: %j', async (body, end = '') => {
  await (await connect())({ id: 'one', body, source: { ...source, title: 'Chat' } });
  expect(written[0]!.arguments.text).toBe(`${body}${end && '\n' + end}\n\nFrom [Chat](${source.url}) #pilot\n`);
});

it('takes the title of the chat as text only', async () => {
  await (await connect())({ id: 'one', body: 'Text', source: { ...source, title: '<!-- `a #todo' } });
  expect(written[0]!.arguments.text).toBe('Text\n\nFrom [\\<!-- \\`a \\#todo](https://pilot.example/chats/1#message-2) #pilot\n');
});

it('says why nothing was saved and lets the same passage try again', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const save = await connect();
  answer = { isError: true, text: 'The server\'s disk is full.' };
  expect(await save({ id: 'one', body: 'Text', source })).toEqual({
    status: 502, data: { error: 'Logbook did not save this. The server\'s disk is full.' }
  });
  expect(warn).not.toHaveBeenCalled();
  answer = { text: 'Saved in a way that Pilot does not know.' };
  expect(await save({ id: 'one', body: 'Text', source })).toEqual({ status: 201, data: { url: url + '/log' } });
  server.close();
  server.closeAllConnections();
  expect(await save({ id: 'two', body: 'Text', source })).toMatchObject({ status: 502, data: { error: expect.stringContaining('did not confirm') } });
});

it('lets a routine create notes and correct only its own in the folders the owner chose', async ({ signal }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-logbook-'));
  const { mcp, folders, close } = await open(dir.path, [{ name: 'logbook', url: url + '/notes' }]);
  await mcp.start();
  const folder = 'Pilot/Daily News', path = folder + '/2026-12-29 — Top 25.md';
  const note = { path, text: 'News' }, correction = { path, version: '35af894786', edits: [{ find: 'News', replace: 'Top news' }] };
  type Args = Parameters<typeof fauxToolCall>[1];
  let tool = 'write', args: Args = note, delegate = false;
  const runtime = await createRuntime({ dataDir: dir.path, extensions: [...mcp.extensions(), { name: 'work' }],
    workspaceApproval: { scope: 'test', extensions: ['work'] },
    mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult' ? fauxAssistantMessage('Done.')
      : delegate && getCurrentTools(ctx.messages).some(t => t.name === 'delegate')
      ? fauxAssistantMessage(fauxToolCall('delegate', { task: 'Correct my note' }), { stopReason: 'toolUse' })
      : fauxAssistantMessage(fauxToolCall('mcp__logbook__' + tool, args), { stopReason: 'toolUse' }) });
  try {
    const { id } = await runtime.create({ yolo: true });
    // 29 February: only the test may start this routine.
    const routine = await runtime.routines.create(id, { name: 'News', prompt: 'Update', schedule: { kind: 'cron', expression: '0 8 29 2 *', timezone: 'UTC' } });
    let count = 0;
    async function run(name: string, input: Args, chat = id) {
      tool = name;
      args = input;
      if (chat === id) await runtime.routines.run(id, routine.id);
      else await runtime.submit(chat, 'Update', 'run-' + count++);
      return approvalOrIdle(runtime, chat, signal);
    }
    async function asks(name: string, input: Args, offered?: string, chat = id) {
      const before = calls.length, request = await run(name, input, chat);
      expect(request, JSON.stringify(input)).toBeDefined();
      expect(request!.remember?.value).toBe(offered);
      expect(calls).toHaveLength(before);
      await runtime.approveWorkspace(chat, request!.taskId, false, request!.park);
      expect((await settled(runtime, chat, signal)).status).toBe('idle');
    }
    const pending = await run('write', note);
    expect(pending?.remember?.value).toBe(folder);
    const decide = (remember: boolean, confirm?: () => void) => runtime.approveWorkspace(id, pending!.taskId, true, pending!.park, { remember, confirm });
    await expect(decide(true, () => { throw new Error('No passkey'); })).rejects.toThrow('No passkey');
    // A choice that could not be saved allows nothing.
    const saved = join(dir.path, 'extensions', 'addon.logbook', 'folders.json');
    await mkdir(saved);
    await expect(decide(true)).rejects.toThrow();
    expect(await folders()).toEqual([]);
    await rmdir(saved);
    answer = { text: 'Saved ' + path + ', version 35af894786.\nhttps://example.org/note/' };
    const confirmed: unknown[] = [];
    await decide(true, (...change: unknown[]) => { confirmed.push(...change); });
    expect(confirmed).toEqual(['mcp']);
    expect((await settled(runtime, id, signal)).status).toBe('idle');
    expect(await folders()).toEqual([folder]);
    const write = (await runtime.get(id)).messages.find(message => message.name === 'mcp__logbook__write')!;
    // It would count the wait for the decision.
    expect([write.links, write.durationMs]).toEqual([true, undefined]);
    await run('read', { paths: [path, 'Ideas.md', 'Daily/Plan.md', 'bad\npath', 'half\ud83d', '../up.md'], line: 1 });
    const links = async () => (await runtime.files(id, undefined, signal)).links;
    expect(await runtime.hasFiles(id, signal)).toBe(true);
    const link = { heading: 'Notes in Logbook', timestamp: expect.any(Number) };
    expect(await links()).toEqual([
      { ...link, title: 'Ideas', url: url + '/note/Ideas.md' },
      { ...link, title: 'Plan', folder: 'Daily', url: url + '/note/Daily/Plan.md' },
      { ...link, title: '2026-12-29 — Top 25', folder, url: url + '/note/Pilot/Daily%20News/2026-12-29%20%E2%80%94%20Top%2025.md', saved: true }
    ]);
    expect(await run('edit', correction)).toBeUndefined();
    expect(await run('write', { ...note, version: '35af894786' })).toBeUndefined();
    expect(calls.map(call => call.name)).toEqual(['read', 'write', 'read', 'edit', 'write']);
    const second = { path: folder + '/Hacker News/second.md', text: 'Next', version: '' };
    answer = { text: 'Saved ' + second.path + ', version 35af894786.' };
    expect(await run('write', second)).toBeUndefined();
    expect(await run('edit', { path: second.path, heading: 'Top', append: 'More' })).toBeUndefined();
    expect(calls.slice(-2)).toMatchObject([{ name: 'write', arguments: second }, { name: 'edit', arguments: { path: second.path } }]);
    await asks('edit', correction, undefined, (await runtime.create({})).id);
    await asks('edit', { ...correction, path: path.slice(0, -3) });
    await asks('edit', { ...correction, path: folder + '/existing.md' });
    await asks('write', { ...note, path: folder + '/existing.md', version: '35af894786' });
    await asks('write', { ...note, path: folder + '/new.md', to: 'Private/n.md' }, folder);
    for (const other of ['Other', folder + ' 2']) await asks('write', { ...note, path: other + '/n.md' }, other);
    for (const bad of ['..', '.hidden', 'a\\b', '\u200b', '\u2800']) {
      await asks('write', { ...note, path: folder + '/' + bad + '/n.md' });
    }
    await asks('write', { ...note, path: 'Other/n.md', text: 'hidden\u200b' });
    for (const name of ['trash', 'move']) await asks(name, { path });
    for (const [index, reply] of [{ text: 'Saved Other/n.md, version 35af894786.' }, { isError: true, text: 'Saved Failed.md, version 35af894786.' }].entries()) {
      answer = reply;
      const path = folder + '/' + index + '.md';
      expect(await run('write', { ...note, path })).toBeUndefined();
      await asks('edit', { ...correction, path });
    }
    expect((await links())?.map(link => link.title)).toEqual(['n', 'second', '2026-12-29 — Top 25', 'Ideas', 'Plan']);
    // Repeating the text of the owner's note, or a failed look, must not make it a note of this chat.
    for (const lookup of [undefined, 'read']) {
      const owned = { path: `${folder}/owned by ${lookup}.md`, text: 'Mine' };
      written.push({ name: 'write', arguments: owned as Call['arguments'] });
      failedLookup = lookup;
      answer = { text: 'Saved ' + owned.path + ', version 35af894786.' };
      expect(await run('write', owned)).toBeUndefined();
      await asks('edit', { ...correction, path: owned.path });
    }
    failedLookup = undefined;
    delegate = true;
    await runtime.submit(id, 'Ask a specialist to correct this note.', 'specialist');
    const view = await waitForChat(runtime, id, s => !!s.delegations?.some(d => d.approvals?.length), signal);
    const task = view.delegations!.find(d => d.approvals?.length)!;
    const [decision] = task.approvals!;
    expect(decision.name).toBe('mcp__logbook__edit');
    await runtime.approveWorkspace(task.conversationId, decision.approval.taskId, false, decision.approval.park);
    await settled(runtime, id, signal);
    delegate = false;
    expect(await folders(folder)).toEqual([]);
    await asks('edit', correction);
  } finally { await runtime.close(); await close(); }
}, 60_000);

it('asks unless an add-on clearly says no', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const catalog = { tools: [{ name: 'add', inputSchema: { type: 'object' as const, properties: {} } }] };
  const review = async (asks: () => unknown) => (mcpExtension({ name: 'notes', url }, '', catalog, false, pool.call, { asks: asks as () => boolean })
    .tools![0] as GuardedTool).approval!.review!({} as never, { conversationId: 1 } as never, {} as never);
  for (const no of [() => false, async () => false]) expect(await review(no)).toBeUndefined();
  for (const unclear of [() => undefined, () => 0, () => { throw new Error('Broken'); }, async () => { throw new Error('Broken'); }]) expect(await review(unclear)).toBe(true);
});

it('keeps folders for one Logbook address, also with another key, and ignores a damaged file', async ({ signal }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-logbook-'));
  const entry = { url: url + '/notes' }, saved = join(dir.path, 'extensions', 'addon.logbook', 'folders.json');
  await mkdir(join(saved, '..'), { recursive: true });
  await writeFile(saved, JSON.stringify({ url: entry.url, folders: ['Daily'] }));
  const { mcp, folders, close } = await open(dir.path);
  const ready = () => vi.waitFor(() => expect(mcp.list()[0].state).toBe('ready'), 5000);
  await mcp.change('logbook', { entry }, true);
  expect(await folders()).toEqual(['Daily']);
  await mcp.change('logbook', { entry: { ...entry, headers: { Authorization: 'different' } } });
  expect(await folders()).toEqual(['Daily']);
  await mcp.change('logbook', { entry: { url: url + '/notes2' } });
  expect(await folders()).toEqual([]);
  // Tools that arrive while the runtime opens, before start(), would not reach it.
  await ready();
  const runtime = await createRuntime({ dataDir: dir.path, extensions: mcp.extensions(),
    mockResponse: () => fauxAssistantMessage(fauxToolCall('mcp__logbook__write', { path: 'Daily/news.md', text: 'News' }), { stopReason: 'toolUse' }) });
  try {
    await mcp.start(runtime.installExtension);
    const { id } = await runtime.create({});
    await runtime.submit(id, 'Save it.', 'save');
    const pending = await approvalOrIdle(runtime, id, signal);
    expect(pending?.remember?.value).toBe('Daily');
    // This folder is allowed on the original server, but a decision about the other one must not let it write there.
    await mcp.change('logbook', { entry });
    await ready();
    const stale = (await runtime.get(id)).liveTools[0].approval!;
    expect(stale).toMatchObject({ stale: true });
    expect(stale.remember).toBeUndefined();
    await expect(runtime.approveWorkspace(id, stale.taskId, true, stale.park, { remember: true })).rejects.toMatchObject({ status: 409 });
    await runtime.approveWorkspace(id, stale.taskId, true, stale.park);
    await waitForChat(runtime, id, s => s.liveTools[0]?.approval?.park === 2, signal);
    expect(calls).toEqual([]);
  } finally { await runtime.close(); await close(); }
  await writeFile(saved, '{');
  const repaired = await open(dir.path);
  expect(await repaired.folders()).toEqual([]);
  await repaired.close();
});

it('asks for the tag only if the agent can write to Logbook', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-logbook-'));
  const extensions = async (servers: McpServer[]) => {
    const { mcp, close } = await open(dir.path, servers);
    await mcp.start();
    await close();
    return mcp.extensions();
  };
  const [writes, other] = await extensions([{ name: 'logbook', url }, { name: 'docs', url }]);
  const [reads] = await extensions([{ name: 'logbook', url: url + '/read' }]);
  expect(writes!.sections?.map(s => s.key)).toEqual(['mcp_logbook_tag']);
  expect(other!.sections).toEqual([]);
  expect(reads!.sections).toEqual([]);
});

it('leads to Logbook and to a new entry there', async () => {
  const fetch = await handler('https://notes.example/mcp');
  for (const [path, page] of [['/open', 'https://notes.example/'], ['/new', 'https://notes.example/log/new']] as const) {
    const response = await fetch(new Request('https://pilot.example/'), path);
    expect([response.status, response.headers.get('location')]).toEqual([302, page]);
  }
});

it('refuses anything but a passage from a web page', async () => {
  const save = await connect();
  for (const data of [null, {}, { id: 'a', body: '', source }, { id: 'a', body: 'Text', source: { ...source, url: 'javascript:alert(1)' } }]) {
    expect((await save(data)).status).toBe(400);
  }
  expect((await save(undefined, 'GET')).status).toBe(404);
  expect(written).toEqual([]);
});
