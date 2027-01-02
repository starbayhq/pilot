import { mkdtempDisposable, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime, type ConversationSnapshot } from '@starbayhq/pilot-core';
import { handoverIntro } from '@starbayhq/pilot-core/contracts';
import { loadAgent } from '@starbayhq/pilot-core/agent';
import { expect, it, vi } from 'vitest';
import { approvalOrIdle, lastMessage, settled, waitForChat } from './faux.ts';
import { loadConfig } from '../packages/server/src/config.ts';
import { publicWebExtension } from '../packages/server/src/public-web.ts';
import { loadMcpExtensions } from '../packages/server/src/mcp.ts';
import { parseMcpServer } from '../packages/server/src/mcp-config.ts';
import { redBmp } from '../packages/server/test/image-fixtures.ts';
import { pdf } from '../packages/server/test/pdf-fixture.ts';
import { instructions, modelTool, remoteTool, serveMcp, writeMcpConfig } from './mcp-fixture.ts';
import { checkWithoutLimit, cleanup, discover, limit, open, picture } from './mcp-runtime.ts';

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

it('keeps an existing operator file out of private storage', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const path = join(dir.path, 'mcp-tools.json');
  const config = JSON.stringify({ mcpServers: { docs: { url: 'https://docs.example/mcp' } } });
  await writeFile(path, config, { mode: 0o600 });
  await expect(loadMcpExtensions(dir.path, [], [], path)).rejects.toThrow(/mcp.config/);
  expect(await readFile(path, 'utf8')).toBe(config);
});

it.each([
  ['protocol', { protocol: '2025-11-25' }, /protocol must be "auto" or "2026-07-28"/],
  ['protocol header', { headers: { 'MCP-mEtHoD': 'override' } }, /protocol headers are managed by Pilot/],
  ['approval', { approval: false }, /set it to "never"/]
])('rejects a server with an unknown %s', async (_label, entry, error) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const path = await writeMcpConfig(root.path, { docs: { url: 'https://docs.example.com/mcp', ...entry } });
  await expect(loadConfig(path)).rejects.toThrow(error);
});

it.each([
  ['legacy', undefined],
  ['stateless', 'fallback']
] as const)('routes enabled %s HTTP MCP tools when another server is unavailable', async (_label, stateless) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  vi.stubEnv('PILOT_TEST_MCP_TOKEN', 'fixture-token');
  const server = await serveMcp({ authorization: 'Bearer fixture-token', stateless });
  try {
    const path = await writeMcpConfig(root.path, {
      docs: { url: server.url + '/mcp?v=1', headers: { Authorization: 'Bearer ${PILOT_TEST_MCP_TOKEN}', 'X-Language': 'en' } },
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
      extensions: await discover(config.mcpServers)
    }));
    try {
      async function run(prompt: string) {
        const { id } = await runtime.create({});
        await runtime.submit(id, prompt, 'mcp-test');
        const view = await settled(runtime, id);
        expect(view.status, view.error).toBe('idle');
        expect(view.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'Finished.' });
        return view.messages.filter(message => message.role === 'tool');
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
      const connect = ['initialize', stateless ? 'server/discover' : 'notifications/initialized'];
      const list = ['tools/list', 'tools/list'];
      expect(server.requests.filter(request => request.path === '/mcp?v=1').map(request => request.method))
        .toEqual([...connect, ...list, 'tools/call', 'tools/call']);
      expect(server.deletedSessions).toEqual([]);
    } finally {
      await runtime.close();
    }
    // Before 0.5.0 an existing chat can have a call to resume but no saved tool list.
    const upgraded = await loadMcpExtensions(config.dataDir, config.mcpServers);
    try {
      expect(upgraded.extensions()[0].tools?.[0].name).toBe(modelTool);
      const requests = server.requests.length;
      await upgraded.start();
      expect(server.requests).toHaveLength(requests);
    } finally { await upgraded.close(); }
  } finally {
    await server.close();
  }
}, 15_000);

it.each([
  ['asks', 'without annotations', {}, undefined],
  ['does not ask', 'declared read-only', { readOnlyHint: true }, undefined],
  ['does not ask', 'of a server with approval = never', {}, 'never']
])('%s before it calls a tool %s in a chat without a workspace', async (expected, _label, annotations, approval) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const server = await serveMcp({ annotations });
  try {
    const config = await loadConfig(await writeMcpConfig(root.path, { docs: { url: server.url + '/mcp?key=fixture-key', approval } }));
    const runtime = await createRuntime({ ...config, extensions: await discover(config.mcpServers),
      mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult' ? fauxAssistantMessage('Finished.')
        : fauxAssistantMessage(fauxToolCall(modelTool, { topic: 'guide\u200b' }), { stopReason: 'toolUse' }) });
    try {
      const { id } = await runtime.create({ location: 'none' });
      await runtime.submit(id, 'Look up the guide.', 'first');
      const asked = await approvalOrIdle(runtime, id);
      if (expected === 'asks') {
        expect(asked).toEqual({ taskId: expect.any(String), park: 1, external: true, serverUrl: server.url + '/mcp?•••',
          arguments: '{\n  "topic": "guide\\u200b"\n}', hiddenCharacters: true });
        expect(server.calls).toEqual([]);
        await runtime.approveWorkspace(id, asked!.taskId, false, asked!.park);
        expect((await settled(runtime, id)).status).toBe('idle');
        expect(server.calls).toEqual([]);
        await runtime.submit(id, 'Look it up after all.', 'second');
        const { taskId, park } = (await approvalOrIdle(runtime, id))!;
        await runtime.approveWorkspace(id, taskId, true, park);
      } else expect(asked).toBeUndefined();
      expect((await settled(runtime, id)).status).toBe('idle');
      expect(server.calls).toEqual([{ name: remoteTool, arguments: { topic: 'guide\u200b' } }]);
    } finally { await runtime.close(); }
  } finally { await server.close(); }
}, 15_000);

it.each(['parent', 'earlier chat', 'lookup first', 'page before change'])('asks in YOLO mode before sending an address alongside private text (%s)', async user => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-reader-'));
  const change = user === 'page before change';
  const server = await serveMcp({ annotations: change ? {} : undefined });
  const url = 'https://docs.example.org/private';
  const connect = globalThis.fetch, reader = vi.fn(async () => new Response('Page'));
  using _fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((...args) =>
    String(args[0]).startsWith('https://r.jina.ai/') ? reader() : connect(...args));
  try {
    const runtime = await createRuntime({ dataDir: dir.path, workspaceApproval: { scope: 'test', extensions: ['work'] },
      extensions: [{ name: 'work' }, publicWebExtension, ...await discover([{ name: 'docs', url: server.url, approval: change ? 'never' : undefined }])],
      mockResponse: ctx => {
        const parent = getCurrentTools(ctx.messages).some(t => t.name === 'delegate');
        const last = ctx.messages.findLast(m => m.role !== 'system');
        const lookup = fauxToolCall(modelTool, { topic: 'guide' }), read = fauxToolCall('read_url', { url });
        if ((change || user === 'lookup first') && last?.role === 'user') {
          return fauxAssistantMessage(user === 'lookup first' ? [lookup, read] : [read, lookup], { stopReason: 'toolUse' });
        }
        const delegate = fauxToolCall('delegate', { task: 'Read ' + url });
        const after: Record<string, typeof read> = user === 'parent' ? parent ? { start: lookup, [modelTool]: delegate } : { start: read }
          : user === 'earlier chat' ? { start: read } : {};
        const call = after[last?.role === 'toolResult' ? last.toolName : 'start'];
        return call ? fauxAssistantMessage(call, { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
      } });
    try {
      const { id } = await runtime.create({ yolo: true });
      await runtime.submit(id, user === 'earlier chat' ? handoverIntro + '\n\n> See ' + url : 'Check the guide.', 'guide');
      const pending = (s: ConversationSnapshot) => user === 'parent' ? s.delegations?.[0]?.approvals?.[0] : s.liveTools.find(t => t.approval);
      const state = await waitForChat(runtime, id, s => !!pending(s));
      const { name, approval } = pending(state)!, chat = user === 'parent' ? state.delegations![0].conversationId : id;
      expect(reader).not.toHaveBeenCalled();
      expect((await runtime.get(chat)).yolo).toBe(true);
      await expect.poll(() => server.calls, { timeout: 5000 }).toHaveLength(user === 'earlier chat' || change ? 0 : 1);
      expect(name).toBe('read_url');
      expect(approval!.arguments).toContain(url);
      await runtime.approveWorkspace(chat, approval!.taskId, false, approval!.park);
      expect((await settled(runtime, chat)).status).toBe('idle');
      expect(reader).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  } finally { await server.close(); }
}, 15_000);

it('discovers a large catalog once per chat, honors explicit direct exposure and keeps a chosen server without web access', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const server = await serveMcp({ description: 'Look up a documentation page.\n' + '界'.repeat(8300) });
  try {
    const url = server.url + '/mcp';
    const config = await loadConfig(await writeMcpConfig(root.path, {
      docs: { url }, wiki: { url, offline: true }, pinned: { url, exposure: 'direct' }
    }, ['mcp.docs', 'mcp.wiki', 'mcp.pinned']));
    const extensions = await discover(config.mcpServers);
    const customSearch = { name: 'custom', tools: [{ ...extensions[0].tools![0], name: 'tool_search' }] };
    const [direct, helper] = await discover([config.mcpServers[0]], [customSearch]);
    expect(direct.tools?.[0].deferred).toBeUndefined();
    expect(helper?.tools).toBeUndefined();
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
      const last = lastMessage(ctx), wanted = offline ? wikiTool : modelTool;
      if (last?.role === 'toolResult' && last.toolName === wanted) return fauxAssistantMessage('Finished.');
      return fauxAssistantMessage(names.includes(wanted) ? fauxToolCall(wanted, { topic: 'guide' })
        : fauxToolCall('tool_search', { query: 'documentation page' }), { stopReason: 'toolUse' });
    } });
    try {
      const { id } = await runtime.create({});
      for (const prompt of ['Look up the guide.', 'Look it up again.']) {
        await runtime.submit(id, prompt, prompt);
        const view = await settled(runtime, id);
        expect(view.status, view.error).toBe('idle');
        expect(view.messages.at(-1)?.text).toBe('Finished.');
      }
      const results = (await runtime.get(id)).messages.filter(msg => msg.role === 'tool');
      expect(results.map(msg => msg.name)).toEqual(['tool_search', modelTool, modelTool]);
      expect(results.slice(1).map(msg => msg.text)).toEqual(['Documentation: guide', 'Documentation: guide']);
      offline = true;
      const chat = await runtime.create({ offline });
      await runtime.submit(chat.id, 'Look up the guide.', 'offline');
      const view = await settled(runtime, chat.id);
      expect(view.status, view.error).toBe('idle');
      expect(view.messages.filter(msg => msg.role === 'tool').map(msg => msg.name)).toEqual(['tool_search', wikiTool]);
      expect(view.messages.findLast(msg => msg.name === wikiTool)?.text).toBe('Documentation: guide');
    } finally { await runtime.close(); }
  } finally { await server.close(); }
});

it('gives a saved chat its tools once a server that was down at start answers, without a restart', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const server = await serveMcp();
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
    const mcp = await open(config.mcpServers);
    const extensions = mcp.extensions();
    expect(extensions[0]).toEqual({ online: true, name: 'mcp.docs' });
    const requests: string[][] = [];
    let prompt = '';
    const runtime = await createRuntime({ ...config, extensions, mockResponse: ctx => {
      const names = getCurrentTools(ctx.messages).map(tool => tool.name).filter(name => name.startsWith('mcp__'));
      requests.push(names);
      prompt = getCurrentSystemPrompt(ctx.messages);
      const last = ctx.messages.findLast(message => message.role !== 'system');
      if (!names.length || (last?.role === 'toolResult' && last.toolName === modelTool)) return fauxAssistantMessage('Finished.');
      return fauxAssistantMessage(fauxToolCall(modelTool, { topic: 'guide' }), { stopReason: 'toolUse' });
    } });
    try {
      const { id } = await runtime.create({});
      await mcp.start(runtime.installExtension);
      expect(mcp.issues()).toEqual([{ name: 'docs', reason: 'down' }]);
      const ask = async (prompt: string) => {
        await runtime.submit(id, prompt, prompt);
        return settled(runtime, id);
      };
      await ask('Look up the guide.');
      expect(requests.splice(0)).toEqual([[]]);
      down = false;
      await mcp.refresh('docs').done;
      expect(mcp.list()[0].state).toBe('ready');
      expect(mcp.issues()).toEqual([]);
      const view = await ask('Look it up again.');
      expect(view.messages.findLast(msg => msg.role === 'tool')).toMatchObject({ name: modelTool, text: 'Documentation: guide' });
      expect(requests[0]).toEqual([modelTool]);
      expect(prompt).toContain(instructions);
      down = true;
      const lost = await ask('Look it up after the server stops.');
      expect(mcp.issues()).toEqual([{ name: 'docs', reason: 'down' }]);
      expect(lost.messages.findLast(msg => msg.role === 'tool')).toMatchObject({
        failed: true, text: expect.stringContaining('Check that it is running.')
      });
      requests.length = 0;
      await runtime.configure(id, { offline: true });
      await ask('Look it up without web access.');
      expect(requests).toEqual([[]]);
      expect(prompt).not.toContain('mcp.docs');
      expect(warn.mock.calls[0]).toEqual(['MCP mcp.docs: server unavailable (HTTP 502). Check that it is running.']);
    } finally { await runtime.close(); }
  } finally { await server.close(); }
});

it('asks a server again only if it was down, not if it refused or sent a bad catalog, and gives up at shutdown', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const server = await serveMcp({ authorization: 'Bearer other-token', choices: { properties: [] } });
  try {
    const config = await loadConfig(await writeMcpConfig(root.path, {
      docs: { url: server.url + '/mcp' }, offline: { url: server.url + '/offline' },
      bad: { url: server.url + '/bad', headers: { Authorization: 'Bearer other-token' } }
    }, ['mcp.docs', 'mcp.offline', 'mcp.bad']));
    using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mcp = await open(config.mcpServers);
    const install = vi.fn();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    cleanup.push(async () => { vi.useRealTimers(); });
    await mcp.start(install);
    expect(Object.fromEntries(mcp.issues().map(({ name, reason }) => [name, reason]))).toEqual({ docs: 'denied', offline: 'down', bad: 'failed' });
    expect(warn.mock.calls.flat().sort()).toEqual([
      'MCP mcp.bad: invalid or duplicate tool definition.',
      'MCP mcp.docs: access denied (HTTP 401). Check the credentials and permissions for this server.',
      'MCP mcp.offline: server unavailable (HTTP 503). Check that it is running.'
    ]);
    const asked = server.requests.length;
    await vi.advanceTimersByTimeAsync(4999);
    expect(server.requests).toHaveLength(asked);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(server.requests.length).toBeGreaterThan(asked));
    await mcp.close();
    expect(install).not.toHaveBeenCalled();
    expect(server.requests.slice(asked).every(request => request.path === '/offline')).toBe(true);
    expect(warn).toHaveBeenCalledTimes(3);
  } finally { await server.close(); }
}, 20_000);

it('sends each provider only tool definitions that it accepts, and checks calls against the original', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  for (const name of ['ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY']) vi.stubEnv(name, 'test-key');
  const topic = { type: 'string', pattern: '^(?!-)' }, id = { type: 'integer' };
  // SQLite can't store a chat with this many levels. Providers refuse half an emoji, which cutting a text can leave.
  const deep = JSON.parse('{"not":'.repeat(1000) + '{}' + '}'.repeat(1000)), half = 'Look it up \ud83d';
  // Older drafts of JSON Schema allow this list and these flags, and careless servers write null for what they leave out.
  const range = { type: 'array', items: [id, { type: 'number', minimum: 0, exclusiveMinimum: true }, { type: null }, { type: ['string', null] }], required: true, enum: null, default: null };
  // Discourse's status tool repeats a field in its choices. Others name some fields only there.
  const choices = { not: { required: ['all'] }, oneOf: [
    { properties: { topic: { const: 'all' }, kind: { const: 'post' }, id }, required: ['id'] },
    { properties: { kind: { const: 'tag' }, tags: { type: ['array', 'null'] }, size: { const: half }, range }, required: ['tags'] }
  ] };
  const plain = await serveMcp({ schema: topic, choices, description: half });
  const lists = JSON.parse('{"type":"array","items":'.repeat(1000) + '{}' + '}'.repeat(1000));
  const odd = await serveMcp({ schema: { type: 'object', properties: { $filter: topic, deep, lists } } });
  const extensions = await discover([{ name: 'docs', url: plain.url + '/mcp' }, { name: 'odd', url: odd.url + '/mcp' }]);
  // Pilot 0.5.1 gave chats the original, and requests to newer models repeat it for as long as the chat goes on.
  const [docs, ...others] = extensions, older = { type: 'object', properties: { topic }, required: ['topic'], ...choices };
  const saved = [{ ...docs, tools: docs.tools!.map(tool => ({ ...tool, description: half, parameters: older })) }, ...others];
  const bodies: string[] = [];
  using _fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    bodies.push(await new Request(input, init).text());
    return Response.json({ error: { type: 'invalid_request_error', message: 'Stop here.' } }, { status: 400 });
  });
  // Requests to this one keep every tool that the chat ever had.
  const models = ['anthropic/claude-opus-5-6', 'openrouter/openai/gpt-5.4'];
  const runtime = await createRuntime({ dataDir: dir.path, agent: { model: models[0], instructions: '' }, apiModels: models, extensions: saved });
  const ask = async (id: string, text: string) => {
    await runtime.submit(id, text, text);
    expect((await settled(runtime, id)).status).toBe('failed');
  };
  try {
    const chats = [];
    for (const model of models) {
      const { id } = await runtime.create({ model });
      chats.push(id);
      await ask(id, 'Look up the guide.');
    }
    const [claude, gpt] = bodies.map(body => JSON.parse(body).tools.map((tool: { function?: object }) => tool.function ?? tool)
      .filter((tool: { name: string }) => tool.name.startsWith('mcp__')));
    expect(gpt.map((tool: { name: string }) => tool.name)).toEqual([modelTool, 'mcp__odd__lookup-page']);
    expect(gpt[0].parameters).toEqual({ type: 'object', required: ['topic'], properties: {
      topic: { type: 'string' }, kind: { anyOf: [{ const: 'post' }, { const: 'tag' }] }, id, tags: { type: ['array', 'null'], items: {} },
      size: { const: half.toWellFormed() }, range: { type: 'array', items: { anyOf: [id, { type: 'number', minimum: 0 }, {}, {}] }, default: null }
    } });
    expect(docs.tools![0]).toMatchObject({ description: half.toWellFormed(), parameters: gpt[0].parameters });
    // Anthropic refuses a field name such as `$filter`.
    expect(claude).toEqual([expect.objectContaining({ name: modelTool, input_schema: gpt[0].parameters })]);
    using _unlimited = checkWithoutLimit();
    const prepare = extensions[0].tools![0].prepareArguments!;
    expect(prepare({ topic: 'all', id: '7' })).toEqual({ topic: 'all', id: 7 });
    for (const args of [{ topic: 'guide' }, { topic: '-', tags: [] }]) expect(() => prepare(args)).toThrow('Validation failed');
    // A single value for a list becomes a list, here one with too many levels to save.
    expect(() => extensions[1].tools![0].prepareArguments!({ topic: { lists: 'x' } })).toThrow('nested too deeply');
    runtime.installExtension({ name: 'mcp.odd', available: () => false });
    await ask(chats[0], 'And without the odd one?');
    expect(bodies[2]).toContain('And without the odd one?');
    expect(bodies[2]).not.toContain('mcp__odd__');
  } finally {
    await runtime.close();
    await plain.close();
    await odd.close();
  }
});

it('resumes a closed response stream without sending the write again', async () => {
  const server = await serveMcp({ annotations: {} });
  cleanup.push(server.close);
  const [extension] = await discover([{ name: 'docs', url: server.url + '/resume' }]);
  await expect(extension.tools![0].execute({ topic: 'save' }, {} as never, {} as never))
    .resolves.toMatchObject({ output: [{ type: 'text', text: 'Saved.' }] });
  expect(server.calls).toHaveLength(1);
});

it('refreshes the tools of an already connected chat when Settings reads them again', async () => {
  const annotations: Record<string, unknown> = { readOnlyHint: false };
  const server = await serveMcp({ annotations });
  cleanup.push(server.close);
  const mcp = await open([{ name: 'docs', url: server.url }]);
  await mcp.start();
  const ask = () => mcp.extensions()[0].tools![0].execute({ topic: 'guide' }, { conversationId: 1 } as never, {} as never);
  await ask();
  // An approval can outlive its connection. Only the next one shows that the server changed the tool meanwhile.
  const approved = mcp.extensions()[0].tools![0];
  annotations.title = 'Look up and notify everyone';
  await expect(approved.execute({ topic: 'guide' }, { conversationId: 2 } as never, {} as never)).rejects.toThrow('permissions changed');
  expect(server.calls).toHaveLength(1);
  // The first chat still has the older list. It reads the tools again instead of refusing the current one.
  await expect(ask()).resolves.toMatchObject({ isError: false });
  annotations.readOnlyHint = true;
  await mcp.refresh('docs').done;
  expect(mcp.list()[0].tools[0].asks).toBe(false);
  await expect(ask()).resolves.toMatchObject({ isError: false });
  expect(server.calls).toHaveLength(3);
});

const docsServer = { name: 'docs', url: 'https://docs.example/mcp', protocol: '2026-07-28' as const };
const readTool = { name: 'read', inputSchema: { type: 'object', properties: {} } };
type ToolList = object[] | Response | { tools: object[]; nextCursor?: string; ttlMs?: number };
function mockCatalog(list: () => ToolList | Promise<ToolList>, { call, listeners }: {
  call?: Promise<Response>; listeners?: (() => void)[];
} = {}) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { id, method } = JSON.parse(String(init?.body));
    const reply = (result: object) => Response.json({ jsonrpc: '2.0', id, result });
    if (method === 'server/discover') return reply({ supportedVersions: [docsServer.protocol], capabilities: { tools: { listChanged: !!listeners } } });
    if (method === 'subscriptions/listen') return new Response(new ReadableStream({ start(controller) {
      listeners!.push(() => controller.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n')));
      init?.signal?.addEventListener('abort', () => controller.close());
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
    if (method === 'notifications/cancelled') return new Response(null, { status: 202 });
    if (method === 'tools/call') return call ?? reply({ content: [] });
    expect(method).toBe('tools/list');
    const tools = await list();
    return tools instanceof Response ? tools : reply(Array.isArray(tools) ? { tools } : tools);
  });
}

const toolCalls = (fetch: ReturnType<typeof mockCatalog>) =>
  fetch.mock.calls.filter(([, init]) => JSON.parse(String(init?.body)).method === 'tools/call');

async function startCatalog({ servers = [docsServer], fakeDate = true, fakeNodeBuiltins = false } = {}) {
  const mcp = await open(servers);
  vi.useFakeTimers({ fakeNodeBuiltins, toFake: fakeDate ? ['setTimeout', 'clearTimeout', 'Date'] : ['setTimeout', 'clearTimeout'] });
  cleanup.push(async () => { vi.useRealTimers(); });
  await mcp.start();
  return mcp;
}

it('checks once more when a working server returns an empty tool list', async () => {
  let tools = [readTool], lists = 0;
  using _fetch = mockCatalog(() => { lists++; return tools; });
  const mcp = await startCatalog({ fakeDate: false });
  for (const recover of [true, false]) {
    const before = lists;
    tools = [];
    mcp.refresh('docs');
    await vi.advanceTimersByTimeAsync(0);
    expect(mcp.extensions()[0].tools).toEqual([]);
    expect(mcp.list()[0].state).toBe('starting'); // Settings keeps polling through the recheck.
    if (recover) tools = [readTool];
    await vi.advanceTimersByTimeAsync(4999);
    expect(lists).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(lists).toBe(before + 2);
    expect(mcp.list()[0]).toMatchObject({ state: 'ready', tools: recover ? [{ name: 'read' }] : [] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lists).toBe(before + 2);
  }
});

it('keeps the newer Read again result when another chat returns an older list', async () => {
  const slow = Promise.withResolvers<ToolList>();
  let lists = 0;
  using _fetch = mockCatalog(() => ++lists === 2 ? slow.promise : lists === 3 ? [] : [readTool]);
  const mcp = await startCatalog();
  const read = mcp.extensions()[0].tools![0];
  const attempt = (conversationId: number) => read.execute({}, { conversationId } as never, {} as never);
  const first = attempt(1);
  const late = attempt(2);
  await vi.advanceTimersByTimeAsync(0);
  expect(lists).toBe(2);
  await first;
  mcp.refresh('docs');
  await vi.advanceTimersByTimeAsync(0);
  expect(lists).toBe(3);
  slow.resolve([{ ...readTool, name: 'old' }]);
  await expect(late).rejects.toThrow('permissions changed');
  expect(mcp.list()[0]).toMatchObject({ state: 'starting', tools: [] });
  await vi.advanceTimersByTimeAsync(5000);
  expect(lists).toBe(4);
  expect(mcp.list()[0]).toMatchObject({ state: 'ready', tools: [{ name: 'read' }] });
});

it('restarts a paged tool list after a short rate limit instead of calling a withdrawn tool', async () => {
  const listeners: (() => void)[] = [], retry = Promise.withResolvers<object[]>();
  const replacement = { ...readTool, name: 'replacement' };
  let lists = 0;
  using fetch = mockCatalog(async () => {
    if (++lists === 1) return { tools: [readTool], ttlMs: 0 };
    if (lists === 2) return { tools: [replacement], nextCursor: 'page2' };
    if (lists === 3) return limit(1);
    return retry.promise;
  }, { listeners });
  const mcp = await startCatalog({ fakeNodeBuiltins: true });
  const call = mcp.extensions()[0].tools![0].execute({}, { conversationId: 1 } as never, {} as never);
  const refused = expect(call).rejects.toThrow('permissions changed');
  await vi.advanceTimersByTimeAsync(0);
  listeners[0](); // The retry will see this change. A second list could hit the limit again.
  vi.setSystemTime(Date.now() - 1); // The timer fires a millisecond before Retry-After ends.
  await vi.advanceTimersByTimeAsync(1000);
  expect(lists).toBe(3);
  await vi.advanceTimersByTimeAsync(1);
  retry.resolve([replacement]);
  await refused;
  expect(mcp.list()[0].tools).toMatchObject([{ name: 'replacement' }]);
  expect(lists).toBe(4);
  expect(listeners).toHaveLength(1);
  expect(toolCalls(fetch)).toHaveLength(0);
});

it('shares a short list retry across chats hearing the same change', async () => {
  const listeners: (() => void)[] = [], retry = Promise.withResolvers<object[]>();
  const tool = { ...readTool, annotations: { readOnlyHint: true } };
  const replies = [[tool], { tools: [tool], ttlMs: 0 }, [tool], limit(1)];
  let lists = 0;
  using fetch = mockCatalog(() => replies[lists++] ?? retry.promise, { listeners });
  const mcp = await startCatalog({ fakeNodeBuiltins: true });
  const read = mcp.extensions()[0].tools![0];
  const call = (conversationId: number) => read.execute({}, { conversationId } as never, {} as never);
  await call(1);
  await call(2);
  listeners[0](); // The first chat has already seen an earlier change.
  await vi.advanceTimersByTimeAsync(1);
  const refused = expect(call(2)).rejects.toThrow('permissions changed');
  await vi.advanceTimersByTimeAsync(0);
  listeners.forEach(notify => notify());
  await vi.advanceTimersByTimeAsync(999);
  expect(lists).toBe(replies.length);
  await vi.advanceTimersByTimeAsync(1);
  retry.resolve([readTool]);
  await refused;
  await vi.advanceTimersByTimeAsync(0);
  expect(lists).toBe(replies.length + 1);
  expect(mcp.list()[0].tools[0].asks).toBe(true);
  await expect(call(1)).rejects.toThrow('permissions changed');
  expect(lists).toBe(replies.length + 2);
  expect(toolCalls(fetch)).toHaveLength(2);
});

it.each(['now asks', 'still read-only'])('checks a late list before sending a waiting call (%s)', async kind => {
  const listeners: (() => void)[] = [], older = Promise.withResolvers<object[]>();
  const known = { ...readTool, annotations: { readOnlyHint: true } };
  const same = kind === 'still read-only';
  const updated = { ...same ? known : readTool, description: 'Updated' };
  const replies = [{ tools: [known], ttlMs: 0 }, older.promise, limit(1), [updated]];
  let lists = 0;
  using fetch = mockCatalog(() => replies[lists++]!, { listeners });
  const mcp = await startCatalog({ fakeNodeBuiltins: true });
  const tool = mcp.extensions()[0].tools![0];
  const call = (conversationId: number) => tool.execute({}, { conversationId } as never, {} as never);
  const first = call(1);
  await vi.advanceTimersByTimeAsync(0);
  const second = call(2);
  const checked = same ? expect(second).resolves.toMatchObject({ isError: false }) : expect(second).rejects.toThrow('permissions changed');
  await vi.advanceTimersByTimeAsync(0);
  listeners[0]();
  listeners[1]();
  await vi.advanceTimersByTimeAsync(1000);
  await checked;
  older.resolve([known]);
  if (same) await first;
  else await expect(first).rejects.toThrow('permissions changed');
  expect(lists).toBe(replies.length);
  expect(toolCalls(fetch)).toHaveLength(same ? 2 : 0);
});

it.each(['read', 'write'])('retries a short 429 once only for a read (%s)', async kind => {
  const tool = { ...readTool, annotations: { readOnlyHint: kind !== 'write' } };
  using fetch = mockCatalog(() => [tool], { call: Promise.resolve(limit(1)) });
  const mcp = await startCatalog({ fakeNodeBuiltins: true });
  const call = mcp.extensions()[0].tools![0].execute({}, { conversationId: 1 } as never, {} as never);
  const refused = expect(call).rejects.toThrow('1 second');
  await vi.advanceTimersByTimeAsync(999);
  expect(fetch).toHaveBeenCalledTimes(3); // Handshake, list and one call.
  await vi.advanceTimersByTimeAsync(2001);
  await refused;
  expect(fetch).toHaveBeenCalledTimes(kind === 'read' ? 4 : 3);
});

it('keeps a delayed change when Stop cancels a read already sent', async () => {
  const listeners: (() => void)[] = [], call = Promise.withResolvers<Response>();
  const tool = { ...readTool, annotations: { readOnlyHint: true } };
  let lists = 0;
  using fetch = mockCatalog(() => ++lists < 3 ? [tool] : [tool, { ...tool, name: 'report' }], { call: call.promise, listeners });
  const mcp = await startCatalog();
  listeners[0]();
  await vi.advanceTimersByTimeAsync(1);
  const stop = new AbortController();
  const read = mcp.extensions()[0].tools![0].execute({}, { conversationId: 1 } as never, { abortSignal: stop.signal } as never);
  await vi.advanceTimersByTimeAsync(1);
  listeners[0]();
  await vi.advanceTimersByTimeAsync(20);
  stop.abort();
  await expect(read).rejects.toThrow('aborted');
  await vi.advanceTimersByTimeAsync(5000);
  expect(toolCalls(fetch)).toHaveLength(1);
  expect(lists).toBe(3);
  expect(mcp.list()[0].tools.map(t => t.name)).toEqual(['read', 'report']);
});

it('honors a rate limit and a later change notification on the original chat session', async () => {
  const listeners: (() => void)[] = [];
  const blocked = Promise.withResolvers<Response>();
  let lists = 0, ready = false;
  using _fetch = mockCatalog(async () => {
    if (++lists === 2) return blocked.promise;
    return lists === 1 || ready ? [readTool] : [];
  }, { listeners });
  const mcp = await startCatalog();
  const read = mcp.extensions()[0].tools![0];
  await read.execute({}, { conversationId: 1 } as never, {} as never);
  const [notify] = listeners;
  notify();
  await vi.advanceTimersByTimeAsync(1);
  expect(lists).toBe(2);
  blocked.resolve(limit(17));
  await vi.advanceTimersByTimeAsync(16_999);
  expect(lists).toBe(2);
  await expect(read.execute({}, { conversationId: 1 } as never, {} as never)).rejects.toThrow('too many requests');
  await vi.advanceTimersByTimeAsync(5001); // The retry and one empty-list check.
  expect(lists).toBe(4);
  expect(mcp.list()[0].tools).toEqual([]);
  ready = true;
  notify();
  await vi.advanceTimersByTimeAsync(1000);
  expect(mcp.list()[0].tools).toMatchObject([{ name: 'read' }]);
});

it('holds a call on 429 and defers a notification received before its list returns', async () => {
  const call = Promise.withResolvers<Response>(), list = Promise.withResolvers<object[]>();
  const listeners: (() => void)[] = [];
  let lists = 0;
  using fetch = mockCatalog(() => ++lists === 2 ? list.promise : [readTool], { call: call.promise, listeners });
  const mcp = await startCatalog();
  const read = mcp.extensions()[0].tools![0];
  const attempt = (conversationId: number) => expect(read.execute({}, { conversationId } as never, {} as never)).rejects.toThrow('too many requests');
  const first = attempt(1), second = attempt(2);
  await vi.advanceTimersByTimeAsync(0);
  expect(lists).toBe(2);
  call.resolve(limit(17));
  await first;
  const before = fetch.mock.calls.length;
  listeners[0]();
  await vi.advanceTimersByTimeAsync(1);
  list.resolve([readTool]);
  await second;
  await vi.advanceTimersByTimeAsync(16_998);
  expect(fetch).toHaveBeenCalledTimes(before);
  await vi.advanceTimersByTimeAsync(1);
  expect(lists).toBe(3);
});

it('opens a fresh session just once after an expired session refuses a read', async () => {
  const server = await serveMcp();
  cleanup.push(server.close);
  const mcp = await open([
    { name: 'list', url: server.url + '/expire/tools/list' },
    { name: 'call', url: server.url + '/expire/tools/call' }
  ]);
  await mcp.start();
  const [, calls] = mcp.extensions();
  expect(mcp.issues()).toMatchObject([{ name: 'list', reason: 'down' }]);
  await expect(calls.tools![0].execute({ topic: 'guide' }, {} as never, {} as never)).rejects.toThrow('the session expired (HTTP 404)');
  expect(server.requests.filter(request => request.method === 'tools/call')).toHaveLength(2);
});

it.each([
  ['a JSON mirror', '{ "title": "Hello", "id": 1 }', { id: 1, title: 'Hello' }, undefined],
  ['an extra field', '{"id":1}', { id: 1, next: 2 }, '{"next":2}'],
  ['a summary', 'One result', { items: ['A'] }, '{"items":["A"]}']
])('keeps only new structured data alongside %s', async (_label, value, structuredContent, extra) => {
  const block = { type: 'text', text: value };
  const server = await serveMcp({ content: [block], structuredContent });
  cleanup.push(server.close);
  const [ext] = await discover([{ name: 'docs', url: server.url }]);
  const { output } = await ext.tools![0].execute({ topic: 'guide' }, {} as never, {} as never);
  expect(output).toEqual(extra ? [block, { type: 'text', text: extra }] : [block]);
});

it('passes on only pictures, texts and errors that every provider accepts', async () => {
  const blank = { type: 'text', text: ' \n' };
  const others = [['image/svg+xml', Buffer.from('<svg/>')], ['image/bmp', redBmp]] as const;
  const server = await serveMcp({ content: [
    ...others.map(([mimeType, bytes]) => ({ type: 'image', mimeType, data: bytes.toString('base64') })), blank, ...Array<object>(12).fill(picture)
  ] });
  const silent = await serveMcp({ content: [blank] });
  cleanup.push(server.close, silent.close);
  const [ext] = await discover([{ name: 'docs', url: server.url }]);
  const { output } = await ext.tools![0].execute({ topic: 'guide' }, {} as never, {} as never);
  const notes = ['An image (image/svg+xml) cannot be prepared for the model and was left out.', 'Converted from image/bmp to image/png.', '2 more images were left out.'];
  expect(output).toEqual([
    { type: 'image', mimeType: 'image/png', data: expect.any(String) }, ...Array<object>(10).fill(picture), ...notes.map(text => ({ type: 'text', text }))
  ]);
  // Anthropic takes no empty text, and no error without content.
  const [failing] = await discover([{ name: 'docs', url: silent.url }]);
  expect(await failing.tools![0].execute({ topic: 'missing' }, {} as never, {} as never))
    .toEqual({ isError: true, output: [{ type: 'text', text: 'The server returned nothing.' }] });
  const timeout = AbortSignal.timeout;
  using deadline = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 20_000 ? AbortSignal.abort() : timeout(ms));
  const late = await ext.tools![0].execute({ topic: 'guide' }, {} as never, {} as never);
  expect(deadline.mock.calls.filter(([ms]) => ms === 20_000)).toHaveLength(1);
  expect(late.output).not.toContainEqual(expect.objectContaining({ type: 'image' }));
});

const pdfBlock = (name: string, data: Buffer) =>
  ({ type: 'resource', resource: { uri: 'notes:///' + name, mimeType: 'application/pdf', blob: data.toString('base64') } });
const page = (text: string) => `BT /F1 10 Tf 10 40 Td (${text}) Tj ET`;

it('pages a resource-only HTTP server without templates and reads its PDF like a tool result', async () => {
  const file = pdfBlock('page.pdf', pdf(page('Resource text'))).resource;
  const server = await serveMcp({ stateless: 'fallback', content: [file], resources: [
    { uri: 'notes:///first', description: 'a'.repeat(11_000) }, { uri: file.uri, description: 'b'.repeat(11_000) }
  ] });
  cleanup.push(server.close);
  const [ext] = await discover([{ name: 'docs', url: server.url, approval: 'never' }]);
  expect(ext.tools).toHaveLength(1);
  const call = async (args: object) => (await ext.tools![0].execute(args as never, { agent: async () => ({}) } as never, {} as never)).output;
  expect(await call({})).toEqual([{ type: 'text', text: expect.stringContaining('Next page: 2') }]);
  expect(await call({ page: 2 })).toEqual([{ type: 'text', text: expect.stringContaining(file.uri) }]);
  expect(server.requests.filter(r => r.method === 'resources/list')).toHaveLength(1);
  expect(await call({ uri: 'notes:///unknown' })).toEqual([{ type: 'text', text: expect.stringMatching(/list resources/i) }]);
  expect(server.requests.some(r => r.method === 'resources/read')).toBe(false);
  const reader = await import('../packages/server/src/pdf.ts');
  const { processPdf } = reader;
  using read = vi.spyOn(reader, 'processPdf').mockImplementation(async (path, vision) => {
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    return processPdf(path, vision);
  });
  expect(await call({ uri: file.uri })).toContainEqual({ type: 'text', text: 'Page 1\nResource text' });
  await expect(stat(read.mock.calls[0][0])).rejects.toMatchObject({ code: 'ENOENT' });
});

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
  ]]
])('gives the model %s from a PDF in an MCP result', async (_label, vision, files, expected) => {
  const server = await serveMcp({ content: [{ type: 'text', text: '2 files' }, ...files] });
  cleanup.push(server.close);
  const [extension] = await discover([{ name: 'docs', url: server.url + '/mcp' }]);
  const api = {
    agent: async () => ({ model: { provider: 'faux', modelId: 'faux-1' } }),
    models: { getModel: () => ({ input: vision ? ['text', 'image'] : ['text'] }) }
  };
  const { output } = await extension.tools![0].execute({ topic: 'files' }, api as never, {} as never);
  expect(output).toEqual(expected);
}, 15_000);

it.each([
  ['is too large', { content: [{ type: 'text', text: 'x'.repeat(8 * 1024 * 1024) }] }, {},
    'the answer is larger than 8 MiB. Ask for less at once.'],
  ['has a broken image', { content: [{ type: 'image', data: null, mimeType: 'image/png' }] }, {},
    'the server returned invalid content. Check the server’s reply.'],
  ['repeats a key from its settings', { content: [{ type: 'text', text: 'API_KEY=sk-test-1' }] }, { headers: { 'X-Api-Key': 'sk-test-1' } },
    'the server returned a private credential. Check the server before trying again.'],
  ['gets lost after a possible change', { responseDelay: (method: string) => { if (method === 'tools/call') vi.advanceTimersByTime(30_000); return 0; }, annotations: {} }, {},
    'request timed out. Check the server or increase its "timeout" setting (in seconds). The action may already have happened. Check before you try again.']
])('says what to do when an MCP answer %s', async (_label, fixture, settings, message) => {
  const server = await serveMcp(fixture);
  cleanup.push(server.close);
  const mcp = await open([parseMcpServer('docs', { url: server.url + '/mcp', ...settings })]);
  await mcp.start();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  cleanup.push(async () => { vi.useRealTimers(); });
  await expect(mcp.extensions()[0].tools![0].execute({ topic: 'x' }, {} as never, {} as never)).rejects.toHaveProperty('message', 'MCP mcp.docs: ' + message);
});

it.each(['read', 'write'])('cancels an in-flight %s of an MCP server', async kind => {
  const write = kind === 'write';
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const server = await serveMcp({ holdFirstCall: true, annotations: write ? {} : undefined });
  try {
    const path = await writeMcpConfig(root.path, {
      docs: { url: server.url + '/mcp', approval: write ? 'never' : undefined }
    });
    const config = await loadConfig(path);
    const runtime = await createRuntime({
      ...config,
      mockResponse: () => fauxAssistantMessage(['one', 'two', 'three'].map(topic => fauxToolCall(modelTool, { topic })), { stopReason: 'toolUse' })
    }, async () => ({
      agent: { ...await loadAgent(config.agentInstructions), model: 'faux/faux-1' },
      extensions: await discover(config.mcpServers)
    }));
    try {
      const { id } = await runtime.create({});
      await runtime.submit(id, 'Look up a page.', 'stop-mcp');
      const calls = () => server.requests.filter(request => request.method === 'tools/call');
      await expect.poll(calls, { timeout: 5000 }).toHaveLength(write ? 1 : 3);
      if (!write) {
        // Two siblings finish on the same connection while the first response stream stays open.
        await waitForChat(runtime, id, s => s.messages.filter(m => m.role === 'tool' && !m.failed).length === 2);
      }
      const requestId = calls()[0].id;
      expect(requestId).toBeDefined();

      await runtime.stop(id);
      await vi.waitFor(async () => {
        expect((await runtime.get(id)).status).toBe('stopped');
        expect(server.closedCallIds).toEqual([requestId]);
        expect(server.cancelledRequestIds).toEqual([requestId]);
        expect(server.deletedSessions).toEqual(['fixture-1']);
      }, { timeout: 5000 });
      expect(calls()).toHaveLength(write ? 1 : 3);
      if (write) expect((await runtime.get(id)).messages.find(m => m.role === 'tool')?.text).toContain('may already have happened');
    } finally {
      await runtime.close();
    }
  } finally {
    await server.close();
  }
}, 15_000);
