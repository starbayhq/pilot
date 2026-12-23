import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import type { Extension } from '@earendil-works/pi-durable';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { logbookNotes, tagNewNotes } from '../src/logbook.ts';

let server: Server, url: string, written: { name: string; arguments: { text: string } }[];
let answer: { isError?: boolean; text: string };

beforeEach(async () => {
  written = [];
  answer = { text: 'Saved Logs/2026-12-23-160100.md, version 35af894786.' };
  server = createServer(async (req, res) => {
    const { id, method, params } = await json(req) as { id?: number; method: string; params: (typeof written)[number] };
    if (id === undefined) return res.writeHead(202).end();
    if (method === 'tools/call') written.push(params);
    const result = method === 'initialize'
      ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'logbook', version: '1' } }
      : { isError: answer.isError, content: [{ type: 'text', text: answer.text }] };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => {
  server.close();
  server.closeAllConnections();
  vi.restoreAllMocks();
});

const source = { url: 'https://pilot.example/chats/1#message-2', title: ' Launch\n[v2] ' };

function connect() {
  const fetch = logbookNotes({ name: 'logbook', url: url + '/mcp' });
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
  expect(await Promise.all([save(passage), save(passage)])).toEqual([saved, saved]);
  expect(await save(passage)).toEqual(saved);
  expect(written).toEqual([{ name: 'write', arguments: {
    text: '**Fuel** on Friday.\n\nFrom [Launch \\[v2\\]](https://pilot.example/chats/1#message-2) #pilot\n'
  } }]);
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
  expect(await save({ id: 'two', body: 'Text', source })).toMatchObject({ status: 502, data: { error: expect.stringContaining('Check that it is running') } });
});

it('asks for the tag only if the agent can write', () => {
  const tool = (name: string) => ({ name: 'mcp__logbook__' + name, description: '', parameters: {}, execute: vi.fn() });
  const [writes, reads, other] = [{ name: 'mcp.logbook', tools: [tool('write')] }, { name: 'mcp.logbook', tools: [tool('read')] }, { name: 'mcp.docs', tools: [tool('write')] }] as Extension[];
  expect(tagNewNotes(writes!).sections).toHaveLength(1);
  expect([tagNewNotes(reads!), tagNewNotes(other!)]).toEqual([reads, other]);
});

it('leads to Logbook and to a new entry there', async () => {
  const fetch = logbookNotes({ name: 'logbook', url: 'https://notes.example/mcp' });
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
