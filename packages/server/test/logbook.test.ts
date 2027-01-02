import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { logbookNotes, logbookPath, savedPath } from '../src/logbook.ts';
import { loadMcpExtensions } from '../src/mcp.ts';
import { mcpConnections } from '../src/mcp-connections.ts';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime } from '@starbayhq/pilot-core';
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

function connect() {
  const fetch = logbookNotes({ name: 'logbook', url: url + '/mcp' }, pool.call);
  return async (data: unknown, method = 'POST') => {
    const response = await fetch(new Request('https://pilot.example/', {
      method, ...(method === 'POST' && { body: JSON.stringify(data) })
    }), '/notes');
    return { status: response.status, data: await response.json() };
  };
}

it('saves a passage once as a new entry, with links in both directions', async () => {
  const save = connect();
  const passage = { id: 'one', body: '**Fuel** on Friday.\n', source };
  const saved = { status: 201, data: { url: url + '/note/Logs/2026-12-23-160100.md' } };
  expect(await Promise.all([save(passage), save({ ...passage, id: 'other tab', body: '**Fuel** on Friday.' })])).toEqual([saved, saved]);
  expect(written).toEqual([{ name: 'write', arguments: {
    text: '**Fuel** on Friday.\n\nFrom [Launch \\[v2\\]](https://pilot.example/chats/1#message-2) #pilot\n'
  } }]);
});

it.each(['search', 'read'])('finds what was saved after a lost answer and a failed %s', async tool => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const passage = { id: 'one', body: 'It said "go".\nThen "stop".', source };
  const saved = { status: 201, data: { url: url + '/note/Logs/two.md' } };
  let save = connect();
  await save({ ...passage, id: 'zero', body: 'Another passage of the same message.' });
  answer = undefined;
  expect((await save(passage)).status).toBe(502);
  expect(warn).toHaveBeenCalledOnce();
  expect(written).toHaveLength(2);
  failedLookup = tool;
  expect(await save(passage)).toMatchObject({ status: 502, data: { error: expect.stringContaining('Access denied.') } });
  failedLookup = undefined;
  expect(await save(passage)).toEqual(saved);
  // The same passage, selected again after Pilot has restarted.
  save = connect();
  expect(await save({ ...passage, id: 'two' })).toEqual(saved);
  expect(written).toHaveLength(2);
  answer = { text: 'Saved Logs/three.md, version 35af894786.' };
  expect(await save({ ...passage, id: 'three', body: 'It said "go"' })).toMatchObject({ data: { url: url + '/note/Logs/three.md' } });
  expect(written).toHaveLength(3);
});

it('keeps the link back in one piece', async () => {
  await connect()({ id: 'one', body: 'Text', source: { url: 'https://pilot.example/a) [b](https://other.example/', title: 'Chat' } });
  expect(written[0]!.arguments.text).toBe('Text\n\nFrom [Chat](https://pilot.example/a%29%20[b]%28https://other.example/) #pilot\n');
});

it.each([
  ['```js\nlet a', '```'],
  ['~~~~\n```\n~~~', '~~~~'],
  ['```\na\n```\n\n```\n```js', '```'],
  ['```js\na\n  ````'],
  ['- a list\n\n  ```\n  let a'],
  ['```not a block``` but text']
])('keeps the link and the tag out of code: %j', async (body, end = '') => {
  await connect()({ id: 'one', body, source: { ...source, title: 'Chat' } });
  expect(written[0]!.arguments.text).toBe(`${body}${end && '\n' + end}\n\nFrom [Chat](${source.url}) #pilot\n`);
});

it('takes the title of the chat as text only', async () => {
  await connect()({ id: 'one', body: 'Text', source: { ...source, title: '<!-- `a #todo' } });
  expect(written[0]!.arguments.text).toBe('Text\n\nFrom [\\<!-- \\`a \\#todo](https://pilot.example/chats/1#message-2) #pilot\n');
});

it('says why nothing was saved and lets the same passage try again', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const save = connect();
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
  const mcp = await loadMcpExtensions(dir.path, [{ name: 'logbook', url: url + '/notes' }]);
  await mcp.start();
  const folder = 'Pilot/Daily News', path = folder + '/Hacker News/2026-12-29 — Top 25.md';
  const note = { path, text: 'News' }, correction = { path, version: '35af894786', edits: [{ find: 'News', replace: 'Top news' }] };
  const logbookFolder = { id: mcp.list()[0].newNotes!.id, folder };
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
      expect(request!.logbookFolder?.folder).toBe(offered);
      expect(calls).toHaveLength(before);
      await runtime.approveWorkspace(chat, request!.taskId, false, request!.park);
      expect((await settled(runtime, chat, signal)).status).toBe('idle');
    }
    const pending = await run('write', note);
    expect(pending?.logbookFolder).toEqual({ ...logbookFolder, folder: folder + '/Hacker News' });
    await mcp.change('logbook', { logbookFolder });
    expect((await runtime.get(id)).liveTools[0].approval?.park).toBe(1);
    answer = { text: 'Saved ' + path + ', version 35af894786.\nhttps://example.org/note/' };
    await runtime.approveWorkspace(id, pending!.taskId, true, pending!.park);
    expect((await settled(runtime, id, signal)).status).toBe('idle');
    await run('read', { paths: [path, 'Daily/Plan.md', 'bad\npath', 'half\ud83d', '../up.md'], line: 1 });
    const paths = { logbookPath, savedPath };
    const files = () => runtime.files(id, undefined, signal, false, paths);
    // Enabling or disabling Logbook changes whether the same history has anything to list.
    expect(await runtime.hasFiles(id, signal)).toBe(false);
    expect(await runtime.hasFiles(id, signal, paths)).toBe(true);
    expect(await runtime.hasFiles(id, signal)).toBe(false);
    expect((await files()).notes).toEqual([
      { path: 'Daily/Plan.md', saved: false, timestamp: expect.any(Number) }, { path, saved: true, timestamp: expect.any(Number) }
    ]);
    expect(await run('edit', correction)).toBeUndefined();
    expect(await run('write', { ...note, version: '35af894786' })).toBeUndefined();
    expect(calls.map(call => call.name)).toEqual(['read', 'write', 'read', 'edit', 'write']);
    const second = { path: folder + '/second.md', text: 'Next', version: '' };
    answer = { text: 'Saved ' + second.path + ', version 35af894786.' };
    expect(await run('write', second)).toBeUndefined();
    expect(await run('edit', { path: second.path, heading: 'Top', append: 'More' })).toBeUndefined();
    expect(calls.slice(-2)).toMatchObject([{ name: 'write', arguments: second }, { name: 'edit', arguments: { path: second.path } }]);
    await asks('edit', correction, undefined, (await runtime.create({})).id);
    await asks('edit', { ...correction, path: path.slice(0, -3) });
    await asks('edit', { ...correction, path: folder + '/existing.md' });
    await asks('write', { ...note, path: folder + '/existing.md', version: '35af894786' });
    await asks('write', { ...note, path: folder + '/new.md', to: 'Private/n.md' }, folder);
    for (const version of [false, 0]) await asks('write', { ...note, path: folder + '/new.md', version });
    for (const other of ['Other', folder + ' 2', 'pilot/Daily News']) await asks('write', { ...note, path: other + '/n.md' }, other);
    for (const bad of ['..', '.', '.hidden', '', 'a\\b', 'a\nb', 'tab\t', '\u200b', '\u2066', '\u2800', 'x\u00a0y']) {
      await asks('write', { ...note, path: folder + '/' + bad + '/n.md' });
    }
    await asks('write', { text: 'Log entry' });
    await asks('write', { ...note, path: 'top.md' });
    await asks('write', { ...note, path: 'Other/n.md', text: 'hidden\u200b' });
    for (const name of ['trash', 'move', 'restore', 'add', 'folder']) await asks(name, { path });
    for (const [index, reply] of [{ text: 'Saved Other/n.md, version 35af894786.' }, { isError: true, text: 'Saved Failed.md, version 35af894786.' }].entries()) {
      answer = reply;
      const path = folder + '/' + index + '.md';
      expect(await run('write', { ...note, path })).toBeUndefined();
      await asks('edit', { ...correction, path });
    }
    expect((await files()).notes?.map(note => note.path)).toEqual(['Other/n.md', second.path, path, 'Daily/Plan.md']);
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
    await mcp.change('logbook', { logbookFolder: { ...logbookFolder, remove: true } });
    await asks('edit', correction);
    await mcp.change('logbook', { logbookFolder });
    delegate = true;
    await runtime.submit(id, 'Ask a specialist to correct this note.', 'specialist');
    const view = await waitForChat(runtime, id, s => !!s.delegations?.some(d => d.approvals?.length), signal);
    const task = view.delegations!.find(d => d.approvals?.length)!;
    const [decision] = task.approvals!;
    expect(decision.name).toBe('mcp__logbook__edit');
    await runtime.approveWorkspace(task.conversationId, decision.approval.taskId, false, decision.approval.park);
  } finally { await runtime.close(); await mcp.close(); }
}, 60_000);

it('scopes folders to the Logbook address, keeps them across key changes and ignores a damaged file', async ({ signal }) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-logbook-'));
  const entry = { url: url + '/notes' };
  const first = await loadMcpExtensions(dir.path, []);
  const added = await first.change('logbook', { entry }, true);
  const logbookFolder = { id: added!.newNotes!.id, folder: 'Daily' };
  for (const folder of ['', '/', '/a', 'a/', 'a//b', 'a/../b', '.a', 'a\\b', 'a\rb', 'a\ud800', 'a\u202eb']) {
    await expect(first.change('logbook', { logbookFolder: { ...logbookFolder, folder } })).rejects.toMatchObject({ status: 400 });
  }
  await first.change('logbook', { logbookFolder });
  await first.close();
  const restarted = await loadMcpExtensions(dir.path, []);
  expect(restarted.list()[0].newNotes?.folders).toEqual(['Daily']);
  await restarted.change('logbook', { entry: { ...entry, headers: { Authorization: 'different' } } });
  expect(restarted.list()[0].newNotes?.folders).toEqual(['Daily']);
  await restarted.change('logbook', { entry: { url: url + '/notes2' } });
  expect(restarted.list()[0].newNotes?.folders).toEqual([]);
  await expect(restarted.change('logbook', { logbookFolder })).rejects.toMatchObject({ status: 409 });
  // Tools that arrive while the runtime opens, before start(), would not reach it.
  await vi.waitFor(() => expect(restarted.list()[0].state).toBe('ready'), 5000);
  const runtime = await createRuntime({ dataDir: dir.path, extensions: restarted.extensions(),
    mockResponse: () => fauxAssistantMessage(fauxToolCall('mcp__logbook__write', { path: 'Daily/news.md', text: 'News' }), { stopReason: 'toolUse' }) });
  try {
    await restarted.start(runtime.installExtension);
    const { id } = await runtime.create({});
    await runtime.submit(id, 'Save it.', 'save');
    const pending = await approvalOrIdle(runtime, id, signal);
    expect(pending?.logbookFolder?.folder).toBe('Daily');
    // Even though this folder is allowed on the original server, the other server's decision cannot authorize it.
    await restarted.change('logbook', { entry });
    await vi.waitFor(() => expect(restarted.list()[0].state).toBe('ready'), 5000);
    const stale = (await runtime.get(id)).liveTools[0].approval!;
    expect(stale.stale).toBe(true);
    expect(stale.logbookFolder).toBeUndefined();
    await runtime.approveWorkspace(id, stale.taskId, true, stale.park);
    await waitForChat(runtime, id, s => s.liveTools[0]?.approval?.park === 2, signal);
    expect(calls).toEqual([]);
  } finally { await runtime.close(); await restarted.close(); }
  await writeFile(join(dir.path, 'logbook-folders.json'), '{');
  const repaired = await loadMcpExtensions(dir.path, []);
  expect(repaired.list()[0].newNotes?.folders).toEqual([]);
  await repaired.close();
});

it('asks for the tag only if the agent can write to Logbook', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-logbook-'));
  const mcp = await loadMcpExtensions(dir.path, [{ name: 'logbook', url }, { name: 'docs', url }]);
  await mcp.start();
  const [writes, other] = mcp.extensions();
  await mcp.close();
  const read = await loadMcpExtensions(dir.path, [{ name: 'logbook', url: url + '/read' }]);
  await read.start();
  const [reads] = read.extensions();
  await read.close();
  expect(writes!.sections?.map(s => s.key)).toEqual(['logbook_tag']);
  expect(other!.sections).toEqual([]);
  expect(reads!.sections).toEqual([]);
});

it('adds the tag after tool discovery when Logbook recovers with a large catalog', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-logbook-'));
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 502 }));
  const mcp = await loadMcpExtensions(dir.path, [{ name: 'logbook', url: url + '/large' }]);
  await mcp.start();
  expect(mcp.issues()).toEqual([{ name: 'logbook', reason: 'down' }]);
  await mcp.start();
  const found = mcp.extensions();
  await mcp.close();
  expect(found?.find(ext => ext.name === 'mcp.logbook')?.sections?.map(s => s.key)).toEqual(['mcp_discovery_logbook', 'logbook_tag']);
});

it('leads to Logbook and to a new entry there', async () => {
  const fetch = logbookNotes({ name: 'logbook', url: 'https://notes.example/mcp' }, pool.call);
  for (const [path, page, query = ''] of [['/open', 'https://notes.example/'], ['/new', 'https://notes.example/log/new'],
    ['/open', 'https://notes.example/note/Daily/a%3F%20b%23.md', '?path=Daily/a%3F%20b%23.md'],
    ['/open', 'https://notes.example/', '?path=//evil.example/x'], ['/open', 'https://notes.example/', '?path=../x']]) {
    const response = await fetch(new Request('https://pilot.example/' + query), path!);
    expect([response.status, response.headers.get('location')]).toEqual([302, page]);
    expect((await fetch(new Request('https://pilot.example/', { method: 'POST' }), path!)).status).toBe(404);
  }
});

it('refuses anything but a passage from a web page', async () => {
  const save = connect();
  for (const data of [null, {}, { id: 'a', body: '', source }, { id: 'a', body: 'Text', source: { ...source, url: 'javascript:alert(1)' } }]) {
    expect((await save(data)).status).toBe(400);
  }
  expect((await save(undefined, 'GET')).status).toBe(404);
  expect(written).toEqual([]);
});
