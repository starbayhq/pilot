import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRuntime } from '@starbayhq/pilot-core';
import { handoverIntro } from '@starbayhq/pilot-core/contracts';
import { defineTool, type Extension } from '@earendil-works/pi-durable';
import { compile, obj } from '@earendil-works/pi-schema';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { approvalOrIdle, lastMessage, settled } from '../../../tests/faux.ts';
import { publicWebExtension } from '../src/public-web.ts';
import { manualClock } from '../../../tests/manual-clock.ts';

const extension: Extension = publicWebExtension;
const request = vi.fn<typeof fetch>();
beforeEach(() => { request.mockReset(); vi.stubGlobal('fetch', request); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function invoke(name: string, args: object, signal?: AbortSignal) {
  const tool = extension.tools!.find(tool => tool.name === name)!;
  type Args = Parameters<typeof tool.execute>;
  const result = await tool.execute(args as Args[0], {} as Args[1], { abortSignal: signal } as Args[2]);
  const part = result.output?.[0];
  if (part?.type !== 'text') throw new Error('Expected a text result.');
  expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(50 * 1024);
  return JSON.parse(part.text);
}

function exaReply(text: string, fields = {}) {
  return { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text, _meta: { searchTime: 172.9 } }], ...fields } };
}

function exaHit(title: string, url: string, excerpt: string, published = 'N/A') {
  return `Title: ${title}\nURL: ${url}\nPublished: ${published}\nAuthor: N/A\n${excerpt}`;
}

const sseHeaders = { 'Content-Type': 'text/event-stream; charset=utf-8' };

it('keeps the public tool bounds and unsafe replay policy', async () => {
  for (const [name, key, limit] of [
    ['search_public_web', 'query', 400], ['read_url', 'url', 4096]
  ] as const) {
    const tool = extension.tools!.find(tool => tool.name === name)!;
    const schema = compile(tool.parameters);
    expect(schema.check({ [key]: 'x'.repeat(limit) })).toBe(true);
    expect(schema.check({ [key]: 'x'.repeat(limit + 1) })).toBe(false);
    expect(tool.replay).toBe('unsafe');
  }
  await expect(invoke('search_public_web', { query: '   ' })).rejects.toThrow('1–400 characters');
  expect(request).not.toHaveBeenCalled();
});

it('asks only for new addresses after MCP, and only carries an approval over to further parts of that page', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-reader-'));
  const url = 'https://docs.example.org/start?message=private';
  const owner = 'https://docs.example.org/start';
  const lookup = defineTool({ name: 'mcp__docs__lookup', description: 'Find a page.', parameters: obj({}),
    async execute() { return { output: [{ type: 'text', text: url }] }; } });
  request.mockImplementation(async () => new Response('Page'.repeat(7000)));
  let call = fauxToolCall('read_url', { url });
  const runtime = await createRuntime({ dataDir: dir.path, extensions: [extension, { name: 'mcp.docs', tools: [lookup] }],
    mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult' ? fauxAssistantMessage('Done.')
      : fauxAssistantMessage([{ type: 'text', text: 'Looking up ' + url }, call], { stopReason: 'toolUse' }) });
  try {
    const { id } = await runtime.create({});
    let step = 0;
    async function run(next: typeof call, prompt = 'Read it.', chat = id) {
      call = next;
      await runtime.submit(chat, prompt, String(++step));
      return approvalOrIdle(runtime, chat);
    }
    expect(await run(call)).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
    expect(await run(fauxToolCall(lookup.name, {}), 'Use [this page](https://DOCS.example.org:443/start#top).')).toBeUndefined();
    expect(await run(fauxToolCall('read_url', { url: owner }))).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(2);
    for (const allow of [false, true]) {
      // Neither an earlier unguarded read nor a denial authorizes even an offset.
      const asked = await run(fauxToolCall('read_url', { url, offset: 1 }));
      expect(asked).toMatchObject({ external: true, arguments: expect.stringContaining(url) });
      expect(asked?.routine).toBeUndefined();
      expect(request).toHaveBeenCalledTimes(2);
      await runtime.approveWorkspace(id, asked!.taskId, allow, asked!.park);
      expect((await settled(runtime, id)).status).toBe('idle');
    }
    expect(await run(fauxToolCall('read_url', { url: url + '#more', offset: 24001 }))).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(4);
    const anchor = (await runtime.get(id)).messages.at(-1)!.id;
    const child = await runtime.branch(id, anchor, crypto.randomUUID());
    expect(await run(fauxToolCall('read_url', { url, offset: 24001 }), 'Continue.', child.id)).toBeDefined();
    expect(await run(fauxToolCall('read_url', { url: url + '2', offset: 24001 }))).toBeDefined();
    await expect(runtime.branch(id, anchor, crypto.randomUUID())).rejects.toThrow(/Wait for the reply/);
    await runtime.stop(id);
    expect(await run(fauxToolCall('read_url', { url }))).toBeDefined();
    expect(request).toHaveBeenCalledTimes(4);
  } finally { await runtime.close(); }
}, 15_000);

it('keeps two page decisions separate over a restart and pauses the clock only once', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-reader-'));
  const clock = manualClock();
  const urls = ['https://docs.example.org/one', 'https://docs.example.org/two'];
  const calls = urls.map(url => fauxToolCall('read_url', { url }));
  const open = () => createRuntime({ dataDir: dir.path, extensions: [extension], clock, runTimeoutMs: 10_000,
    mockResponse: () => fauxAssistantMessage(calls, { stopReason: 'toolUse' }) });
  let runtime = await open();
  request.mockImplementation((_url, options) => new Promise((_resolve, reject) =>
    options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason))));
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, handoverIntro + '\n\n> Private', 'private');
    const pending = await vi.waitUntil(async () => {
      const tools = (await runtime.get(id)).liveTools;
      return tools.length === 2 && tools.every(t => t.approval) && tools.map(t => t.approval!);
    }, 5000);
    expect(pending.map(a => JSON.parse(a.arguments).url)).toEqual(urls);
    const [one, two] = pending;
    expect(one.taskId).not.toBe(two.taskId);
    await runtime.close();
    await clock.advance(60_000);
    runtime = await open();
    await runtime.approveWorkspace(id, two.taskId, false, two.park);
    await expect(runtime.approveWorkspace(id, two.taskId, true, two.park)).rejects.toMatchObject({ status: 409 });
    expect(request).not.toHaveBeenCalled();
    await clock.advance(30_000);
    await runtime.approveWorkspace(id, one.taskId, true, one.park);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(request.mock.calls[0][0]).toBe('https://r.jina.ai/' + urls[0]);
    await clock.advance(9999);
    expect((await runtime.get(id)).status).toBe('running');
    await clock.advance(1);
    expect(await runtime.get(id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
  } finally { await runtime.close(); }
});

it('makes one keyless Exa call and bounds results, URLs, titles and excerpts', async () => {
  const url = 'https://docs.example.org/help';
  const title = 'Guide'.repeat(80);
  const item = exaHit(title, url + '#examples', 'Highlights:\n' + 'a'.repeat(10_000));
  request.mockResolvedValue(Response.json(exaReply([
    exaHit('Internal', 'https://db.internal', 'Text: ignored'), ...Array(3).fill(item),
    exaHit('Fifth', url, 'Text: Last excerpt.'), item, item
  ].join('\n\n---\n\n'))));

  const { results } = await invoke('search_public_web', { query: ' API docs ' });

  expect(request).toHaveBeenCalledExactlyOnceWith('https://mcp.exa.ai/mcp', {
    method: 'POST', headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
    redirect: 'error', credentials: 'omit', body: expect.any(String), signal: expect.any(AbortSignal)
  });
  expect(JSON.parse(String(request.mock.calls[0][1]!.body))).toEqual({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'web_search_exa', arguments: { query: 'API docs', numResults: 5 } }
  });
  expect(results).toEqual([
    ...Array(3).fill({ url, title: title.slice(0, 256), excerpt: 'a'.repeat(1500), truncated: true }),
    { title: 'Fifth', url, excerpt: 'Last excerpt.' }
  ]);
});

it('reads a chunked Exa event and keeps metadata-like highlight lines in the excerpt', async () => {
  const excerpt = 'Métodos de archivos\nTitle: Page text\nURL: https://wrong.example.org/\nPublished: 2022-01-01\n\n---\n\nTitle: Also page text';
  const published = '2026-06-01T23:45:00.000Z';
  const reply = exaReply('Note: Search details\n\n' + [
    exaHit('File system', 'https://nodejs.org/api/fs.html', 'Highlights:\n' + excerpt),
    exaHit('Path', 'https://nodejs.org/api/path.html', 'Text: Path API reference', published)
  ].join('\n\n---\n\n'));
  const frame = ': keepalive\r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0","id":2,"result":{}}\r\n\r\n'
    + 'event: message\r\ndata: ' + JSON.stringify(reply, null, 2).replaceAll('\n', '\r\ndata: ') + '\r\n\r\n';
  const bytes = new TextEncoder().encode(frame);
  const cancel = vi.fn();
  request.mockResolvedValue(new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i++) controller.enqueue(bytes.subarray(i, i + 1));
    },
    cancel
  }), { headers: sseHeaders }));

  await expect(invoke('search_public_web', { query: 'test' })).resolves.toEqual({
    results: [
      { url: 'https://nodejs.org/api/fs.html', title: 'File system', excerpt },
      { url: 'https://nodejs.org/api/path.html', title: 'Path', published, excerpt: 'Path API reference' }
    ]
  });
  expect(cancel).toHaveBeenCalledTimes(1);
});

it('sends a fragment-free URL to Jina Reader in a single keyless GET and bounds Markdown', async () => {
  const url = 'https://docs.example.org/start?lang=en&topic=api%23v2';
  const markdown = 'Title: Guide\n\nURL Source: https://docs.example.org/start\n\nMarkdown Content:\n# Guide\n\n';
  request.mockResolvedValue(new Response(markdown + 'p'.repeat(26_000)));
  await expect(invoke('read_url', { url: url + '#getting-started' })).resolves.toEqual({
    url, content: markdown + 'p'.repeat(24_000 - markdown.length), nextOffset: 24_000
  });
  expect(request).toHaveBeenCalledExactlyOnceWith('https://r.jina.ai/' + url, {
    method: 'GET', headers: { Accept: 'text/plain', 'X-Assert-Status-Code': '200' },
    credentials: 'omit', redirect: 'error', signal: expect.any(AbortSignal)
  });
});

it('rejects an unexpected HTML response from Jina without quoting it', async () => {
  request.mockResolvedValue(new Response('sensitive proxy error', { headers: { 'Content-Type': 'text/html' } }));
  await expect(invoke('read_url', { url: 'https://docs.example.org/' }))
    .rejects.toThrow(/^Jina Reader could not extract this public page\.$/);
});

it.each(['http://docs.example.org', 'https://a:b@docs.example.org', 'https://db.internal', 'https://0x7f000001', 'https://[::1]/'])('rejects non-public or credentialed URL %s before the request', async url => {
  await expect(invoke('read_url', { url })).rejects.toThrow('public HTTPS URL');
  expect(request).not.toHaveBeenCalled();
});

it('propagates cancellation and rejects already-aborted lookups', async () => {
  const controller = new AbortController();
  request.mockImplementation((_url, options) => new Promise((_resolve, reject) => {
    options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason));
  }));
  const pending = invoke('search_public_web', { query: 'test' }, controller.signal);
  controller.abort(new Error('stopped by owner'));
  await expect(pending).rejects.toThrow('stopped by owner');
  await expect(invoke('read_url', { url: 'https://example.org' }, controller.signal)).rejects.toThrow('stopped by owner');
  expect(request).toHaveBeenCalledTimes(1);
});

it('cancels oversized chunked responses', async () => {
  const cancel = vi.fn();
  request.mockResolvedValue(new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(640 * 1024)); }, cancel
  })));
  await expect(invoke('read_url', { url: 'https://docs.example.org' })).rejects.toThrow('1 MiB');
  expect(cancel).toHaveBeenCalled();
});

it('reports HTTP and Exa tool rate limits without echoing upstream details', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  const rateLimited = exaReply('sensitive rate limit details', { isError: true, _meta: { 'ai.exa/rateLimited': true } });
  request.mockResolvedValueOnce(new Response('sensitive API error', { status: 429, headers: { 'retry-after': '900000' } }))
    .mockResolvedValueOnce(new Response(`event: message\ndata: ${JSON.stringify(rateLimited)}\n\n`, { headers: sseHeaders }))
    .mockResolvedValueOnce(new Response('sensitive Reader error', { status: 429 }));
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa rate limit reached \(HTTP 429\)\. Try again later\.$/);
  await expect(invoke('search_public_web', { query: 'again' })).rejects.toThrow(/rate limit/);
  expect(request).toHaveBeenCalledTimes(1);
  now.mockReturnValue(3_601_000); // No service can block itself for days.
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa rate limit reached\. Try again later\.$/);
  await expect(invoke('search_public_web', { query: 'again' })).rejects.toThrow(/rate limit/);
  await expect(invoke('read_url', { url: 'https://docs.example.org' })).rejects.toThrow(/^Jina Reader rate limit reached \(HTTP 429\)\. Try again later\.$/);
  await expect(invoke('read_url', { url: 'https://docs.example.org/again' })).rejects.toThrow(/rate limit/);
  expect(request).toHaveBeenCalledTimes(3);
});

it('reports malformed responses and RPC, tool, and transport errors safely', async () => {
  request.mockResolvedValueOnce(new Response('<html>sensitive API error</html>'))
    .mockResolvedValueOnce(Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'sensitive RPC error' } }))
    .mockResolvedValueOnce(Response.json(exaReply('sensitive tool error', { isError: true })))
    .mockResolvedValueOnce(Response.json(exaReply('unrecognized search output')))
    .mockResolvedValueOnce(new Response('sensitive proxy error', { status: 403 }))
    .mockResolvedValueOnce(new Response('sensitive search error', { status: 422 }))
    .mockResolvedValueOnce(new Response('sensitive Reader error', { status: 422 }))
    .mockRejectedValueOnce(new Error('sensitive transport detail'))
    .mockResolvedValueOnce(new Response(' \n '));
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa returned an invalid JSON response\.$/);
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa could not complete the search\.$/);
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa could not complete the search\.$/);
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa returned an invalid search result\.$/);
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa returned HTTP 403\.$/);
  await expect(invoke('search_public_web', { query: 'test' })).rejects.toThrow(/^Exa returned HTTP 422\.$/);
  await expect(invoke('read_url', { url: 'https://docs.example.org/', offset: 24_000 }))
    .rejects.toThrow(/^Jina Reader returned HTTP 422\. The page may be missing or blocked\.$/);
  await expect(invoke('read_url', { url: 'https://docs.example.org' })).rejects.toThrow(/^Could not reach Jina Reader\.$/);
  await expect(invoke('read_url', { url: 'https://docs.example.org' })).rejects.toThrow(/^Jina Reader could not extract this public page\.$/);
});
