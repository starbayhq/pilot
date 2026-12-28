import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime } from '@starbayhq/pilot-core';
import { loadAgent } from '@starbayhq/pilot-core/agent';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../packages/server/src/config.ts';
import { loadMcpExtensions, type MissingServer } from '../packages/server/src/mcp.ts';
import { awaitMcpServers } from '../packages/server/src/mcp-retry.ts';
import { pdf } from '../packages/server/test/pdf-fixture.ts';
import { instructions, modelTool, remoteTool, serveMcp, writeMcpConfig } from './mcp-fixture.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('loads an explicitly configured mcp.* extension module without an MCP config', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const path = join(root.path, 'pilot.toml');
  await writeFile(path, '[extensions]\nenabled = ["mcp.custom"]\n[extensions.modules]\n"mcp.custom" = "./custom.ts"\n');
  await expect(loadConfig(path)).resolves.toMatchObject({
    enabledExtensions: ['mcp.custom'],
    extensionModules: [{ name: 'mcp.custom', file: join(root.path, 'custom.ts') }],
    mcpServers: []
  });
});

it('accepts a selected stdio server and expands only explicit references', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  vi.stubEnv('PILOT_TEST_MCP_TOKEN', 'fixture-token');
  const entry = { command: 'npx', args: ['-y', 'example', '${PILOT_TEST_MCP_TOKEN}'], env: { KEY: '${PILOT_TEST_MCP_TOKEN}' }, cwd: root.path };
  const path = await writeMcpConfig(root.path, { stdio: entry }, ['mcp.stdio']);
  expect((await loadConfig(path)).mcpServers).toMatchObject([{
    name: 'stdio', command: 'npx', args: ['-y', 'example', 'fixture-token'], env: { KEY: 'fixture-token' }, cwd: root.path
  }]);
});

it.each(['2025-11-25', null])('rejects unsupported protocol %s', async protocol => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const path = await writeMcpConfig(root.path, { docs: { url: 'https://docs.example.com/mcp', protocol } });
  await expect(loadConfig(path)).rejects.toThrow(/mcp\.docs.*protocol must be "auto" or "2026-07-28"/);
});

it.each(['MCP-mEtHoD', 'mCp-NaMe', 'McP-PaRaM-Topic', 'mCP-sEsSiOn-iD', 'Mcp-Protocol-Version', 'Content-Length'])(
  'rejects configured %s headers', async header => {
    await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
    const path = await writeMcpConfig(root.path, {
      docs: { url: 'https://docs.example.com/mcp', headers: { [header]: 'override' } }
    });
    await expect(loadConfig(path)).rejects.toThrow(/mcp\.docs.*protocol headers are managed by Pilot/);
  }
);

it.each([
  ['legacy', undefined, undefined],
  ['stateless (default auto)', undefined, 'fallback'],
  ['stateless (configured auto)', 'auto', 'fallback'],
  ['stateless (explicit only)', '2026-07-28', 'explicit-only']
] as const)('routes enabled %s HTTP MCP tools when another server is unavailable', async (_label, protocol, stateless) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  vi.stubEnv('PILOT_TEST_MCP_TOKEN', 'fixture-token');
  const server = await serveMcp({ authorization: 'Bearer fixture-token', stateless });
  try {
    const path = await writeMcpConfig(root.path, {
      docs: { url: server.url + '/mcp?v=1', protocol, headers: { Authorization: 'Bearer ${PILOT_TEST_MCP_TOKEN}', 'X-Language': 'en' } },
      offline: { url: server.url + '/offline' },
      unselected: { url: server.url + '/unselected' },
      stdio: { command: 'unused-test-mcp-command' }
    }, ['mcp.docs', 'mcp.offline']);
    const config = await loadConfig(path);
    expect(config.mcpServers.map(server => server.name)).toEqual(['docs', 'offline']);
    const runtime = await createRuntime({
      ...config,
      mockResponse: ctx => {
        const tools = getCurrentTools(ctx.messages);
        expect(tools.some(tool => tool.name === 'tool_search')).toBe(false);
        const offered = tools.filter(tool => tool.name.startsWith('mcp__'));
        expect(offered.map(tool => tool.name)).toEqual([modelTool]);
        expect(offered[0].description).toBe('Look up a documentation page.');
        const prompt = getCurrentSystemPrompt(ctx.messages);
        expect(prompt).toContain('mcp.docs describes its tools like this:\n' + instructions);
        expect(prompt).not.toContain('mcp.offline');
        const results = ctx.messages.filter(message => message.role === 'toolResult');
        const topic = ['référence 1', 'missing'][results.length];
        return topic ? fauxAssistantMessage(fauxToolCall(modelTool, { topic }), { stopReason: 'toolUse' })
          : fauxAssistantMessage('Finished.');
      }
    }, async () => ({
      agent: { ...await loadAgent(config.agentInstructions), model: 'faux/faux-1' },
      extensions: await loadMcpExtensions(config.mcpServers)
    }));
    try {
      async function run(prompt: string) {
        const { id } = await runtime.create({});
        await runtime.submit(id, prompt, 'mcp-test');
        for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) {
          if (view.status === 'running') continue;
          expect(view.status, view.error).toBe('idle');
          expect(view.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'Finished.' });
          return view.messages.filter(message => message.role === 'tool');
        }
        throw new Error('MCP chat did not finish.');
      }

      const results = await run('Look up two pages.');
      expect(results.map(({ name, text, failed }) => ({ name, text, failed }))).toEqual([
        { name: modelTool, text: 'Documentation: référence 1', failed: false },
        { name: modelTool, text: 'No matching documentation page.', failed: true }
      ]);
      expect(server.calls).toEqual([
        { name: remoteTool, arguments: { topic: 'référence 1' } },
        { name: remoteTool, arguments: { topic: 'missing' } }
      ]);
      expect(server.requests).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: '/mcp?v=1', method: 'tools/call', authorization: 'Bearer fixture-token', language: 'en' }),
        expect.objectContaining({ path: '/offline', method: 'initialize' })
      ]));
      expect(server.requests.some(request => request.path === '/unselected')).toBe(false);
      const connect = stateless === 'fallback' ? ['initialize', 'server/discover']
        : stateless ? ['server/discover'] : ['initialize', 'notifications/initialized'];
      const list = ['tools/list', 'tools/list'];
      const call = [...connect, ...(stateless ? list : []), 'tools/call'];
      expect(server.requests.filter(request => request.path === '/mcp?v=1').map(request => request.method))
        .toEqual([...connect, ...list, ...call, ...call]);
      expect(server.deletedSessions).toEqual(stateless ? [] : ['fixture-1', 'fixture-2', 'fixture-3']);
    } finally {
      await runtime.close();
    }
  } finally {
    await server.close();
  }
}, 15_000);

it.each([
  ['asks', 'without annotations', {}, undefined],
  ['asks', 'declared as writing', { readOnlyHint: false, destructiveHint: false }, undefined],
  ['asks', 'with a hint of the wrong type', { readOnlyHint: 'true' }, undefined],
  ['does not ask', 'declared read-only', { readOnlyHint: true }, undefined],
  ['does not ask', 'of a server with approval = never', {}, 'never']
])('%s before it calls a tool %s in a chat without a workspace', async (expected, _label, annotations, approval) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const server = await serveMcp({ annotations });
  try {
    const config = await loadConfig(await writeMcpConfig(root.path, { docs: { url: server.url + '/mcp', approval } }));
    const runtime = await createRuntime({ ...config, extensions: await loadMcpExtensions(config.mcpServers),
      mockResponse: ctx => ctx.messages.at(-1)?.role === 'toolResult' ? fauxAssistantMessage('Finished.')
        : fauxAssistantMessage(fauxToolCall(modelTool, { topic: 'guide\u200b' }), { stopReason: 'toolUse' }) });
    try {
      const { id } = await runtime.create({ location: 'none' });
      const next = async () => {
        for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) {
          if (view.status !== 'running' || view.liveTools[0]?.approval) return view;
        }
        throw new Error('The chat ended.');
      };
      await runtime.submit(id, 'Look up the guide.', 'first');
      const asked = (await next()).liveTools[0]?.approval;
      if (expected === 'asks') {
        expect(asked).toEqual({ taskId: expect.any(String), park: 1, external: true,
          arguments: '{\n  "topic": "guide\\u200b"\n}', hiddenCharacters: true });
        expect(server.calls).toEqual([]);
        await runtime.approveWorkspace(id, asked!.taskId, false, asked!.park);
        await vi.waitFor(async () => expect((await runtime.get(id)).status).toBe('idle'));
        expect(server.calls).toEqual([]);
        await runtime.submit(id, 'Look it up after all.', 'second');
        const { taskId, park } = (await next()).liveTools[0].approval!;
        await runtime.approveWorkspace(id, taskId, true, park);
      } else expect(asked).toBeUndefined();
      await vi.waitFor(async () => expect((await runtime.get(id)).status).toBe('idle'));
      expect(server.calls).toEqual([{ name: remoteTool, arguments: { topic: 'guide\u200b' } }]);
    } finally { await runtime.close(); }
  } finally { await server.close(); }
}, 15_000);

it('rejects any other approval setting for an MCP server', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const path = await writeMcpConfig(root.path, { docs: { url: 'https://docs.example.com/mcp', approval: false } });
  await expect(loadConfig(path)).rejects.toThrow(/mcp\.docs.*set it to "never"/);
  await writeFile(join(root.path, 'mcp.json'), JSON.stringify({ mcpServers: { docs: { url: 'https://docs.example.com/mcp', offline: 'yes' } } }));
  await expect(loadConfig(path)).rejects.toThrow(/mcp\.docs.*Set offline to true/);
});

it('discovers a large catalog once per chat, honors explicit direct exposure and keeps a chosen server without web access', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const server = await serveMcp({ description: 'Look up a documentation page.\n' + '界'.repeat(8300) });
  try {
    const url = server.url + '/mcp';
    const config = await loadConfig(await writeMcpConfig(root.path, {
      docs: { url }, wiki: { url, offline: true }, pinned: { url, exposure: 'direct' }
    }, ['mcp.docs', 'mcp.wiki', 'mcp.pinned']));
    const extensions = await loadMcpExtensions(config.mcpServers);
    const customSearch = { name: 'custom', tools: [{ ...extensions[0].tools![0], name: 'tool_search' }] };
    const [direct, helper] = await loadMcpExtensions([config.mcpServers[0]], [customSearch]);
    expect(direct.tools?.[0].deferred).toBeUndefined();
    expect(helper).toBeUndefined();
    const pinned = extensions.find(ext => ext.name === 'mcp.pinned')!.tools![0].name;
    const wikiTool = extensions.find(ext => ext.name === 'mcp.wiki')!.tools![0].name;
    let offline = false;
    const runtime = await createRuntime({ ...config, extensions, mockResponse: ctx => {
      const names = getCurrentTools(ctx.messages).map(tool => tool.name), prompt = getCurrentSystemPrompt(ctx.messages);
      expect(names.includes(pinned)).toBe(!offline);
      expect(names.filter(name => name === 'tool_search')).toHaveLength(1);
      expect(prompt).toContain('The MCP server mcp.wiki has more tools.');
      expect(prompt.includes('mcp.docs')).toBe(!offline);
      if (offline) expect(names).not.toContain(modelTool);
      const last = ctx.messages.at(-1), wanted = offline ? wikiTool : modelTool;
      if (last?.role === 'toolResult' && last.toolName === wanted) return fauxAssistantMessage('Finished.');
      return fauxAssistantMessage(names.includes(wanted) ? fauxToolCall(wanted, { topic: 'guide' })
        : fauxToolCall('tool_search', { query: 'documentation page' }), { stopReason: 'toolUse' });
    } });
    try {
      const { id } = await runtime.create({});
      for (const prompt of ['Look up the guide.', 'Look it up again.']) {
        await runtime.submit(id, prompt, prompt);
        for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) {
          if (view.status === 'running') continue;
          expect(view.status, view.error).toBe('idle');
          expect(view.messages.at(-1)?.text).toBe('Finished.');
          break;
        }
      }
      const results = (await runtime.get(id)).messages.filter(msg => msg.role === 'tool');
      expect(results.map(msg => msg.name)).toEqual(['tool_search', modelTool, modelTool]);
      expect(results.slice(1).map(msg => msg.text)).toEqual(['Documentation: guide', 'Documentation: guide']);
      offline = true;
      const chat = await runtime.create({ offline });
      await runtime.submit(chat.id, 'Look up the guide.', 'offline');
      for await (const view of runtime.watch(chat.id, AbortSignal.timeout(5000))) {
        if (view.status === 'running') continue;
        expect(view.messages.filter(msg => msg.role === 'tool').map(msg => msg.name)).toEqual(['tool_search', wikiTool]);
        expect(view.messages.findLast(msg => msg.name === wikiTool)?.text).toBe('Documentation: guide');
        break;
      }
    } finally { await runtime.close(); }
  } finally { await server.close(); }
});

it.each([
  ['its tools', undefined],
  ['tool search for a large catalog', 'Look up a documentation page.\n' + '界'.repeat(8300)]
])('gives a saved chat %s once a server that was down at start answers, without a restart', async (_label, description) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const server = await serveMcp({ description });
  const connect = globalThis.fetch;
  let attempts = 0;
  let down = true;
  using _fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
    if (!down) return connect(...args);
    // A server that restarts refuses connections, and its proxy may answer for it.
    if (attempts++ % 2) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    return new Response(null, { status: 502 });
  });
  try {
    const config = await loadConfig(await writeMcpConfig(root.path, { docs: { url: server.url + '/mcp' } }));
    using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const missing: MissingServer[] = [];
    const extensions = await loadMcpExtensions(config.mcpServers, [], missing);
    expect(extensions).toEqual([{ online: true, name: 'mcp.docs' }, { online: true, name: 'tool-search' }]);
    expect(missing).toMatchObject([{ name: 'docs', reason: 'down' }]);
    const requests: string[][] = [];
    let prompt = '';
    const runtime = await createRuntime({ ...config, extensions, mockResponse: ctx => {
      const names = getCurrentTools(ctx.messages).map(tool => tool.name).filter(name => name === 'tool_search' || name.startsWith('mcp__'));
      requests.push(names);
      prompt = getCurrentSystemPrompt(ctx.messages);
      const last = ctx.messages.findLast(message => message.role !== 'system');
      if (!names.length || (last?.role === 'toolResult' && last.toolName === modelTool)) return fauxAssistantMessage('Finished.');
      return fauxAssistantMessage(names.includes(modelTool) ? fauxToolCall(modelTool, { topic: 'guide' })
        : fauxToolCall('tool_search', { query: 'documentation page' }), { stopReason: 'toolUse' });
    } });
    try {
      const { id } = await runtime.create({});
      const ask = async (prompt: string) => {
        await runtime.submit(id, prompt, prompt);
        for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) if (view.status !== 'running') return view;
      };
      await ask('Look up the guide.');
      expect(requests.splice(0)).toEqual([[]]);
      const before = attempts;
      const found = awaitMcpServers(missing, runtime.installExtension, AbortSignal.timeout(5000), 5);
      await vi.waitFor(() => expect(attempts).toBeGreaterThan(before + 3), 5000);
      down = false;
      await found;
      expect(missing[0].reason).toBeUndefined();
      const view = await ask('Look it up again.');
      expect(view?.messages.filter(msg => msg.role === 'tool').at(-1)).toMatchObject({ name: modelTool, text: 'Documentation: guide' });
      expect(requests[0]).toEqual([description ? 'tool_search' : modelTool]);
      expect(prompt).toContain(instructions);
      if (description) expect(prompt).toContain('The MCP server mcp.docs has more tools.');
      down = true;
      const lost = await ask('Look it up after the server stops.');
      expect(missing[0].reason).toBeUndefined();
      expect(lost?.messages.findLast(msg => msg.role === 'tool')).toMatchObject({
        failed: true, text: expect.stringContaining('Check that it is running.')
      });
      requests.length = 0;
      await runtime.configure(id, { offline: true });
      await ask('Look it up without web access.');
      expect(requests).toEqual([[]]);
      expect(prompt).not.toContain('mcp.docs');
      // Attempts that find the server still down log nothing more.
      expect(warn.mock.calls).toEqual([['MCP mcp.docs: server unavailable (HTTP 502). Check that it is running.']]);
    } finally { await runtime.close(); }
  } finally { await server.close(); }
});

it('asks a server again only if it was down, not if it refused or sent a bad catalog, and gives up at shutdown', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const server = await serveMcp({ authorization: 'Bearer other-token' });
  try {
    const config = await loadConfig(await writeMcpConfig(root.path, {
      docs: { url: server.url + '/mcp' }, offline: { url: server.url + '/offline' }
    }, ['mcp.docs', 'mcp.offline']));
    using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const missing: MissingServer[] = [];
    await loadMcpExtensions(config.mcpServers, [], missing);
    expect(Object.fromEntries(missing.map(({ name, reason }) => [name, reason]))).toEqual({ docs: 'denied', offline: 'down' });
    expect(warn.mock.calls.flat().sort()).toEqual([
      'MCP mcp.docs: access denied (HTTP 401). Check the credentials and permissions for this server.',
      'MCP mcp.offline: server unavailable (HTTP 503). Check that it is running.'
    ]);
    const stop = new AbortController();
    const install = vi.fn();
    const waiting = awaitMcpServers(missing, install, stop.signal, 5);
    const asked = server.requests.length;
    await vi.waitFor(() => expect(server.requests.length).toBeGreaterThan(asked + 2), 5000);
    stop.abort();
    await waiting;
    expect(install).not.toHaveBeenCalled();
    expect(server.requests.slice(asked).every(request => request.path === '/offline')).toBe(true);
    expect(warn).toHaveBeenCalledTimes(2);
  } finally { await server.close(); }
});

it('suggests auto instead of retrying a server that cannot speak the selected protocol', async () => {
  const server = await serveMcp();
  try {
    using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const missing: MissingServer[] = [];
    await loadMcpExtensions([
      { name: 'legacy', url: server.url + '/legacy', protocol: '2026-07-28' },
      { name: 'unknown', url: server.url + '/mcp', protocol: '2026-07-28' }
    ], [], missing);
    expect(missing.map(server => server.reason)).toEqual(['failed', 'failed']);
    expect(warn.mock.calls.flat()).toEqual([expect.stringContaining('auto'), expect.stringContaining('auto')]);
  } finally { await server.close(); }
});

it('retries discovery but never replays a tool call when the server expires a session', async () => {
  const server = await serveMcp();
  try {
    const missing: MissingServer[] = [];
    const [, calls] = await loadMcpExtensions([
      { name: 'list', url: server.url + '/expire/tools/list' },
      { name: 'call', url: server.url + '/expire/tools/call' }
    ], [], missing);
    expect(missing).toMatchObject([{ name: 'list', reason: 'down' }]);
    await expect(calls.tools![0].execute({ topic: 'guide' }, {} as never, {} as never)).rejects.toThrow('the session expired (HTTP 404)');
    expect(server.requests.filter(request => request.method === 'tools/call')).toHaveLength(1);
  } finally { await server.close(); }
});

const pdfBlock = (name: string, data: Buffer) =>
  ({ type: 'resource', resource: { uri: 'notes:///' + name, mimeType: 'application/pdf', blob: data.toString('base64') } });
const page = (text: string) => `BT /F1 10 Tf 10 40 Td (${text}) Tj ET`;

it.each([
  ['its text and pages, when the model sees images', true, [pdfBlock('a.pdf', pdf(page('Hello Pilot')))], [
    { type: 'text', text: '2 files' },
    { type: 'text', text: '[PDF notes:///a.pdf: Page text and images]' },
    { type: 'text', text: 'Page 1\nHello Pilot' },
    { type: 'image', mimeType: 'image/png', data: expect.any(String) }
  ]],
  ['the first of two', false, [pdfBlock('a.pdf', pdf(page('One'))), pdfBlock('b.pdf', pdf(page('Two')))], [
    { type: 'text', text: '2 files' },
    { type: 'text', text: '[PDF notes:///a.pdf: Page text only]' },
    { type: 'text', text: 'Page 1\nOne' },
    { type: 'text', text: '[PDF notes:///b.pdf was not read: only one fits in an answer. Read it in a call of its own.]' }
  ]],
  ['why one cannot be read', false, [pdfBlock('a.pdf', pdf(...Array<string>(13).fill(page('Long'))))], [
    { type: 'text', text: '2 files' },
    { type: 'text', text: '[PDF notes:///a.pdf was not read: PDFs can have up to 12 pages. Try fewer pages.]' }
  ]],
  // 5 MiB is the most that Logbook puts in one answer. A comment after the end keeps the PDF valid.
  ['one of 5 MiB', false, [pdfBlock('a.pdf', Buffer.concat([pdf(page('Large')), Buffer.alloc(5 * 1024 * 1024 - 2048, '%')]))], [
    { type: 'text', text: '2 files' },
    { type: 'text', text: '[PDF notes:///a.pdf: Page text only]' },
    { type: 'text', text: 'Page 1\nLarge' }
  ]]
])('gives the model %s from a PDF in an MCP result', async (_label, vision, files, expected) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const server = await serveMcp({ content: [{ type: 'text', text: '2 files' }, ...files] });
  try {
    const config = await loadConfig(await writeMcpConfig(root.path, { docs: { url: server.url + '/mcp' } }));
    const [extension] = await loadMcpExtensions(config.mcpServers);
    const api = {
      agent: async () => ({ model: { provider: 'faux', modelId: 'faux-1' } }),
      models: { getModel: () => ({ input: vision ? ['text', 'image'] : ['text'] }) }
    };
    const { output } = await extension.tools![0].execute({ topic: 'files' }, api as never, {} as never);
    expect(output).toEqual(expected);
  } finally {
    await server.close();
  }
}, 15_000);

it.each([
  ['is too large', { content: [{ type: 'text', text: 'x'.repeat(8 * 1024 * 1024) }] }, {},
    'the answer is larger than 8 MiB. Ask for less at once.'],
  ['gets lost after a possible change', { responseDelay: (method: string) => method === 'tools/call' ? 1500 : 0, annotations: {} }, { timeout: 1 },
    'request timed out. The action may already have happened. Check before you try again.'],
  ['refuses the arguments of a tool that may have changed', { callError: -32602 }, {},
    'the server rejected the arguments. If the server has changed its tools, Pilot needs a restart to see them.'],
  ['requires input from the client', { stateless: 'fallback' as const, callError: -32021 }, {},
    'the server needs a client feature that Pilot does not have, such as sampling, roots or elicitation.'],
  ['reports an internal failure', { callError: -32603 }, {},
    'the server reported an error. Check its logs for details.']
])('says what to do when an MCP answer %s', async (_label, fixture, settings, message) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const server = await serveMcp(fixture);
  try {
    const config = await loadConfig(await writeMcpConfig(root.path, { docs: { url: server.url + '/mcp', ...settings } }));
    const [extension] = await loadMcpExtensions(config.mcpServers);
    await expect(extension.tools![0].execute({ topic: 'x' }, {} as never, {} as never)).rejects.toHaveProperty('message', 'MCP mcp.docs: ' + message);
  } finally {
    await server.close();
  }
});

it('keeps the whole text of a PDF and of an answer from Logbook', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  // Close to the limits: 48 KiB of other text, and 32,768 characters over twelve pages.
  const line = 'x'.repeat(50);
  const long = Array.from({ length: 53 }, () => `(${line}) Tj 0 -1 Td`).join(' ');
  const pages = Array.from({ length: 12 }, () => `BT /F1 1 Tf 1 90 Td ${long} (end) Tj ET`);
  const server = await serveMcp({ content: [{ type: 'text', text: 'y'.repeat(48 * 1024) }, pdfBlock('long.pdf', pdf(...pages))] });
  try {
    const config = await loadConfig(await writeMcpConfig(root.path, { logbook: { url: server.url + '/mcp' } }, ['mcp.logbook']));
    const extensions = await loadMcpExtensions(config.mcpServers);
    let seen = '';
    const runtime = await createRuntime({ ...config, mockResponse: ctx => {
      const last = ctx.messages.at(-1);
      if (last?.role !== 'toolResult') return fauxAssistantMessage(fauxToolCall(extensions[0].tools![0].name, { topic: 'long' }), { stopReason: 'toolUse' });
      seen = last.content.map(part => part.type === 'text' ? part.text : '[image]').join('\n');
      return fauxAssistantMessage('Finished.');
    } }, async () => ({
      agent: { ...await loadAgent(config.agentInstructions), model: 'faux/faux-1' },
      extensions
    }));
    try {
      const { id } = await runtime.create({});
      await runtime.submit(id, 'Read the PDF.', 'mcp-long-pdf');
      await expect.poll(async () => (await runtime.get(id)).status, { timeout: 12_000 }).toBe('idle');
      expect(seen).not.toContain('truncated');
      expect(seen.split(line)).toHaveLength(12 * 53 + 1);
      expect(seen.match(/\[image\]/g)).toHaveLength(12);
      expect(seen).toContain('Page 12\n');
    } finally {
      await runtime.close();
    }
  } finally {
    await server.close();
  }
}, 20_000);

it.each([['legacy', undefined], ['stateless', 'explicit-only']] as const)('cancels an in-flight %s MCP tool call', async (_label, stateless) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const server = await serveMcp({ holdFirstCall: true, stateless });
  try {
    const path = await writeMcpConfig(root.path, {
      docs: { url: server.url + '/mcp', protocol: stateless ? '2026-07-28' : undefined }
    });
    const config = await loadConfig(path);
    const runtime = await createRuntime({
      ...config,
      mockResponse: () => fauxAssistantMessage(fauxToolCall(modelTool, { topic: 'hold' }), { stopReason: 'toolUse' })
    }, async () => ({
      agent: { ...await loadAgent(config.agentInstructions), model: 'faux/faux-1' },
      extensions: await loadMcpExtensions(config.mcpServers)
    }));
    try {
      const { id } = await runtime.create({});
      await runtime.submit(id, 'Look up a page.', 'stop-mcp');
      const calls = () => server.requests.filter(request => request.method === 'tools/call');
      await expect.poll(calls, { timeout: 5000 }).toHaveLength(1);
      const requestId = calls()[0].id;
      expect(requestId).toBeDefined();

      await runtime.stop(id);
      await vi.waitFor(async () => {
        expect((await runtime.get(id)).status).toBe('stopped');
        expect(server.closedCallIds).toEqual([requestId]);
        expect(server.cancelledRequestIds).toEqual(stateless ? [] : [requestId]);
        expect(server.deletedSessions).toEqual(stateless ? [] : ['fixture-1', 'fixture-2']);
      }, { timeout: 5000 });
      expect(calls()).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  } finally {
    await server.close();
  }
}, 15_000);

it('shares the stateless timeout across connection setup and tool execution', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  let slow = false;
  const server = await serveMcp({
    stateless: 'explicit-only',
    responseDelay: method => slow && (method === 'server/discover' || method === 'tools/call') ? 650 : 0
  });
  try {
    const path = await writeMcpConfig(root.path, {
      docs: { url: server.url + '/mcp', protocol: '2026-07-28', timeout: 1 }
    });
    const config = await loadConfig(path);
    const extensions = await loadMcpExtensions(config.mcpServers);
    slow = true;
    const runtime = await createRuntime({
      ...config,
      mockResponse: ctx => ctx.messages.some(message => message.role === 'toolResult')
        ? fauxAssistantMessage('Finished.')
        : fauxAssistantMessage(fauxToolCall(modelTool, { topic: 'slow' }), { stopReason: 'toolUse' })
    }, async () => ({ agent: { ...await loadAgent(config.agentInstructions), model: 'faux/faux-1' }, extensions }));
    try {
      const { id } = await runtime.create({});
      await runtime.submit(id, 'Look up a page.', 'mcp-deadline');
      await expect.poll(async () => (await runtime.get(id)).messages.find(message => message.role === 'tool'), { timeout: 5000 })
        .toMatchObject({ name: modelTool, failed: true, text: expect.stringContaining('request timed out') });
      expect(server.requests.filter(request => request.method === 'tools/call')).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  } finally {
    await server.close();
  }
}, 10_000);
