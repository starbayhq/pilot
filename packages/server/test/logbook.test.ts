import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { logbookNotes } from '../src/logbook.ts';
import { loadMcpExtensions } from '../src/mcp.ts';
import { mcpConnections } from '../src/mcp-connections.ts';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Call = { name: string; arguments: { text: string; query: string; paths: string[]; line: number } };
let pool: ReturnType<typeof mcpConnections>;
let server: Server, url: string, written: Call[];
let failedLookup: string | undefined;
let answer: { isError?: boolean; text: string } | undefined; // to a write. Without one, the connection breaks after it

/** Searches and reads what was written like Logbook, where the first entry is one.md. */
function look({ name, arguments: { query, paths, line } }: Call) {
  const notes = written.map(({ arguments: { text } }, i) => ({ path: ['Logs/one.md', 'Logs/two.md', 'Logs/three.md'][i]!, text }));
  if (name === 'search') {
    const found = notes.filter(note => note.text.includes(query.slice(1, -1)));
    return found.length ? `${found.length} notes.\n` + found.map(note => `\n"${note.path}"  (Thu 2026-12-24 09:30 +01:00, pinned)\n3: From …\n`).join('') : 'No notes found.';
  }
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
  failedLookup = undefined;
  answer = { text: 'Saved Logs/2026-12-23-160100.md, version 35af894786.\nhttps://notes.example/note/Logs/2026-12-23-160100.md' };
  server = createServer(async (req, res) => {
    const { id, method, params } = await json(req) as { id?: number; method: string; params: Call };
    if (id === undefined) return res.writeHead(202).end();
    const looks = method === 'tools/call' && params.name !== 'write';
    if (method === 'tools/call' && !looks) {
      if (!answer?.isError) written.push(params);
      if (!answer) return req.socket.destroy();
    }
    const text = looks ? look(params) : '';
    const result = method === 'initialize'
      ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'logbook', version: '1' } }
      : method === 'tools/list' ? { tools: [{ name: req.url === '/read' ? 'read' : 'write', inputSchema: { type: 'object', properties: {} },
        description: req.url === '/large' ? 'x'.repeat(25_000) : 'A tool' }] }
      : looks && params.name === failedLookup ? { isError: true, content: [{ type: 'text', text: 'Access denied.' }] }
      : looks ? { isError: text.startsWith('This note ends'), content: [{ type: 'text', text }] }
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
  for (const [path, page] of [['/open', 'https://notes.example/'], ['/new', 'https://notes.example/log/new']]) {
    const response = await fetch(new Request('https://pilot.example/'), path!);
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
