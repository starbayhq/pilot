import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtempDisposable, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { createServer as createSocket, type AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime } from '@starbayhq/pilot-core';
import { handoverIntro } from '@starbayhq/pilot-core/contracts';
import { loadAgent } from '@starbayhq/pilot-core/agent';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../packages/server/src/config.ts';
import { publicWebExtension } from '../packages/server/src/public-web.ts';
import { loadMcpExtensions } from '../packages/server/src/mcp.ts';
import { mcpPrograms } from '../packages/server/src/mcp-confine.ts';
import { parseMcpServer, redact, type McpServer } from '../packages/server/src/mcp-config.ts';
import type { HostExtension } from '@starbayhq/pilot-core';
import { animations, redBmp } from '../packages/server/test/image-fixtures.ts';
import { pdf } from '../packages/server/test/pdf-fixture.ts';
import { finishMcpEntry, readMcpInput } from '../packages/web/src/lib/mcp-entry.ts';
import { folders, instructions, modelTool, remoteTool, serveMcp, writeMcpConfig } from './mcp-fixture.ts';

const cleanup: (() => Promise<void>)[] = [];
async function open(servers: McpServer[], installed?: HostExtension[]) {
  const dir = await mkdtempDisposable(join(tmpdir(), 'pilot-tools-'));
  cleanup.push(dir.remove);
  const mcp = await loadMcpExtensions(dir.path, servers, installed);
  cleanup.push(mcp.close);
  return mcp;
}

async function discover(servers: McpServer[], installed?: HostExtension[]) {
  const mcp = await open(servers, installed);
  await mcp.start();
  return mcp.extensions();
}

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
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

it.each(['mcp-tools.json', 'mcp-oauth.json', 'logbook-folders.json'])('keeps an existing operator file named %s out of private storage', async file => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const path = join(dir.path, file);
  const config = JSON.stringify({ mcpServers: { docs: { url: 'https://docs.example/mcp' } } });
  await writeFile(path, config, { mode: 0o600 });
  await expect(loadMcpExtensions(dir.path, [], [], path)).rejects.toThrow(/mcp.config/);
  expect(await readFile(path, 'utf8')).toBe(config);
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
      extensions: await discover(config.mcpServers)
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
  ['asks', 'declared as writing', { readOnlyHint: false, destructiveHint: false }, undefined],
  ['asks', 'with a hint of the wrong type', { readOnlyHint: 'true' }, undefined],
  ['does not ask', 'declared read-only', { readOnlyHint: true }, undefined],
  ['does not ask', 'of a server with approval = never', {}, 'never']
])('%s before it calls a tool %s in a chat without a workspace', async (expected, _label, annotations, approval) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const server = await serveMcp({ annotations });
  try {
    const config = await loadConfig(await writeMcpConfig(root.path, { docs: { url: server.url + '/mcp?key=fixture-key', approval } }));
    const runtime = await createRuntime({ ...config, extensions: await discover(config.mcpServers),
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
        expect(asked).toEqual({ taskId: expect.any(String), park: 1, external: true, serverUrl: server.url + '/mcp?•••',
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

it.each(['parent', 'task', 'earlier chat', 'lookup first', 'page first', 'page before change'])('asks in YOLO mode before sending an address alongside private text (%s)', async user => {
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
        const task = /Task (\d+)/.exec(JSON.stringify(ctx.messages))?.[1] ?? '';
        const lookup = fauxToolCall(modelTool, { topic: 'guide' }), read = fauxToolCall('read_url', { url });
        if ((change || user.endsWith('first')) && last?.role === 'user') {
          return fauxAssistantMessage(user === 'lookup first' ? [lookup, read] : [read, lookup], { stopReason: 'toolUse' });
        }
        const delegate = fauxToolCall('delegate', { task: 'Read ' + url });
        const after: Record<string, typeof read> = user === 'parent' ? parent ? { start: lookup, [modelTool]: delegate } : { start: read }
          : user === 'earlier chat' ? { start: read } : parent ? { start: delegate, delegate: fauxToolCall('wait_delegate', { id: task }), wait_delegate: read } : { start: lookup };
        const call = after[last?.role === 'toolResult' ? last.toolName : 'start'];
        return call ? fauxAssistantMessage(call, { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
      } });
    try {
      const { id } = await runtime.create({ yolo: true });
      await runtime.submit(id, user === 'earlier chat' ? handoverIntro + '\n\n> See ' + url : 'Check the guide.', 'guide');
      const { chat, tool: { name, approval } } = await vi.waitUntil(async () => {
        const { delegations = [], liveTools } = await runtime.get(id);
        expect(reader).not.toHaveBeenCalled();
        const [worker] = delegations;
        const tool = user === 'parent' ? worker?.approvals?.[0] : liveTools.find(t => t.approval);
        return tool && { chat: user === 'parent' ? worker.conversationId : id, tool };
      }, 5000);
      expect((await runtime.get(chat)).yolo).toBe(true);
      await expect.poll(() => server.calls).toHaveLength(user === 'earlier chat' || change ? 0 : 1);
      expect(name).toBe('read_url');
      expect(approval!.arguments).toContain(url);
      await runtime.approveWorkspace(chat, approval!.taskId, false, approval!.park);
      await vi.waitFor(async () => expect((await runtime.get(chat)).status).toBe('idle'));
      expect(reader).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  } finally { await server.close(); }
}, 15_000);

it('rejects any other approval setting for an MCP server', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const path = await writeMcpConfig(root.path, { docs: { url: 'https://docs.example.com/mcp', approval: false } });
  await expect(loadConfig(path)).rejects.toThrow(/mcp\.docs.*set it to "never"/);
  await writeFile(join(root.path, 'mcp.json'), JSON.stringify({ mcpServers: { docs: { url: 'https://docs.example.com/mcp', offline: 'yes' } } }));
  await expect(loadConfig(path)).rejects.toThrow(/mcp\.docs.*Set offline to true/);
  for (const privateMessages of [null, 'yes', 1]) {
    expect(() => parseMcpServer('docs', { url: 'https://docs.example.com/mcp', discourse: 'read', privateMessages })).toThrow(/privateMessages/);
  }
  expect(() => parseMcpServer('docs', { url: 'https://docs.example.com/mcp', privateMessages: true })).toThrow(/privateMessages/);
});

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
    const mcp = await open(config.mcpServers);
    const extensions = mcp.extensions();
    expect(extensions[0]).toEqual({ online: true, name: 'mcp.docs' });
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
      await mcp.start(runtime.installExtension);
      expect(mcp.issues()).toEqual([{ name: 'docs', reason: 'down' }]);
      const ask = async (prompt: string) => {
        await runtime.submit(id, prompt, prompt);
        for await (const view of runtime.watch(id, AbortSignal.timeout(5000))) if (view.status !== 'running') return view;
      };
      await ask('Look up the guide.');
      expect(requests.splice(0)).toEqual([[]]);
      down = false;
      mcp.refresh('docs');
      await vi.waitFor(() => expect(mcp.list()[0].state).toBe('ready'), 5000);
      expect(mcp.issues()).toEqual([]);
      const view = await ask('Look it up again.');
      expect(view?.messages.filter(msg => msg.role === 'tool').at(-1)).toMatchObject({ name: modelTool, text: 'Documentation: guide' });
      expect(requests[0]).toEqual([description ? 'tool_search' : modelTool]);
      expect(prompt).toContain(instructions);
      if (description) expect(prompt).toContain('The MCP server mcp.docs has more tools.');
      down = true;
      const lost = await ask('Look it up after the server stops.');
      expect(mcp.issues()).toEqual([{ name: 'docs', reason: 'down' }]);
      expect(lost?.messages.findLast(msg => msg.role === 'tool')).toMatchObject({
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
    await mcp.start(install);
    expect(Object.fromEntries(mcp.issues().map(({ name, reason }) => [name, reason]))).toEqual({ docs: 'denied', offline: 'down', bad: 'failed' });
    expect(warn.mock.calls.flat().sort()).toEqual([
      'MCP mcp.bad: invalid or duplicate tool definition.',
      'MCP mcp.docs: access denied (HTTP 401). Check the credentials and permissions for this server.',
      'MCP mcp.offline: server unavailable (HTTP 503). Check that it is running.'
    ]);
    const asked = server.requests.length;
    await vi.waitFor(() => expect(server.requests.length).toBeGreaterThan(asked), 12_000);
    await mcp.close();
    expect(install).not.toHaveBeenCalled();
    expect(server.requests.slice(asked).every(request => request.path === '/offline')).toBe(true);
    expect(warn).toHaveBeenCalledTimes(3);
  } finally { await server.close(); }
}, 20_000);

it('explains a failed certificate check without showing the network error', async () => {
  const cause = Object.assign(new Error('private details'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  using _fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed', { cause }));
  using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const mcp = await open([{ name: 'docs', url: 'https://docs.example/mcp' }]);
  await mcp.start();
  expect(mcp.list()[0]).toMatchObject({ state: 'down', message: expect.stringContaining('TLS certificate') });
  expect(warn.mock.calls.flat().join(' ')).not.toContain('private details');
  await expect(mcp.discourse.start('forum.example', false)).rejects.toThrow('TLS certificate');
});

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
    await expect.poll(async () => (await runtime.get(id)).status).toBe('failed');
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

it('suggests a compatible protocol or URL instead of retrying a refused connection', async () => {
  const server = await serveMcp();
  cleanup.push(server.close);
  using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const mcp = await open([
    { name: 'legacy', url: server.url + '/legacy', protocol: '2026-07-28' },
    { name: 'unknown', url: server.url + '/mcp', protocol: '2026-07-28' },
    { name: 'old', url: server.url + '/sse' }
  ]);
  await mcp.start();
  expect(mcp.issues().map(server => server.reason)).toEqual(['failed', 'failed', 'failed']);
  expect(warn.mock.calls.flat().sort()).toEqual([
    expect.stringContaining('auto'), expect.stringContaining('Streamable HTTP'), expect.stringContaining('auto')
  ]);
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
  mcp.refresh('docs');
  await vi.waitFor(() => expect(mcp.list()[0].tools[0].asks).toBe(false));
  await expect(ask()).resolves.toMatchObject({ isError: false });
  expect(server.calls).toHaveLength(3);
});

const docsServer = { name: 'docs', url: 'https://docs.example/mcp', protocol: '2026-07-28' as const };
const readTool = { name: 'read', inputSchema: { type: 'object', properties: {} } };
const limit = (seconds: number) => new Response(null, { status: 429, headers: { 'Retry-After': String(seconds) } });
type ToolList = object[] | Response | { tools: object[]; nextCursor?: string; ttlMs?: number };
function mockCatalog(list: () => ToolList | Promise<ToolList>, { call, capabilities, listeners }: {
  call?: Promise<Response>; capabilities?: (url: string) => object; listeners?: (() => void)[];
} = {}) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const { id, method } = JSON.parse(String(init?.body));
    const reply = (result: object) => Response.json({ jsonrpc: '2.0', id, result });
    if (method === 'server/discover') return reply({ supportedVersions: [docsServer.protocol], capabilities: capabilities?.(String(url)) ?? { tools: { listChanged: !!listeners } } });
    if (method === 'resources/list') return reply({ resources: [{ name: 'Guide', uri: 'docs://guide' }] });
    if (method === 'resources/templates/list') return reply({ resourceTemplates: [] });
    if (method === 'resources/read') return reply({ contents: [{ uri: 'docs://guide', text: 'Guide' }] });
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

it.each([
  { late: 'old tools', reply: [{ ...readTool, name: 'old' }], fresh: [] },
  { late: 'no tools', reply: [], fresh: [readTool] },
  { late: 'a failure', reply: new Response(null, { status: 503 }), fresh: [readTool] }
])('keeps the newer Read again result when another chat returns $late', async ({ reply, fresh }) => {
  const slow = Promise.withResolvers<ToolList>(), call = Promise.withResolvers<Response>();
  let lists = 0;
  using _fetch = mockCatalog(() => ++lists === 2 ? slow.promise : lists === 3 ? fresh : [readTool], { call: fresh.length ? call.promise : undefined });
  const mcp = await startCatalog();
  const read = mcp.extensions()[0].tools![0];
  const attempt = (conversationId: number) => read.execute({}, { conversationId } as never, {} as never);
  const first = attempt(1);
  const late = attempt(2);
  await vi.advanceTimersByTimeAsync(0);
  expect(lists).toBe(2);
  if (fresh.length) {
    call.resolve(limit(17));
    await expect(first).rejects.toThrow('too many requests');
  } else await first;
  mcp.refresh('docs');
  await vi.advanceTimersByTimeAsync(0);
  expect(lists).toBe(3);
  slow.resolve(reply);
  await expect(late).rejects.toThrow(reply instanceof Response ? 'HTTP 503' : 'permissions changed');
  expect(mcp.list()[0]).toMatchObject({ state: fresh.length ? 'ready' : 'starting', tools: fresh.map(({ name }) => ({ name })) });
  await vi.advanceTimersByTimeAsync(5000);
  expect(lists).toBe(fresh.length ? 3 : 4);
  expect(mcp.list()[0]).toMatchObject({ state: 'ready', tools: [{ name: 'read' }] });
});

it.each([403, 503])('accepts a newer Read again after HTTP %i unless a retry was scheduled', async status => {
  const older = Promise.withResolvers<Response>(), manual = Promise.withResolvers<object[]>();
  const fresh = [{ ...readTool, name: 'replacement' }];
  let lists = 0;
  using _fetch = mockCatalog(() => {
    if (++lists === 1) return { tools: [readTool], ttlMs: 0 };
    if (lists === 2) return older.promise;
    return lists === 3 ? manual.promise : fresh;
  });
  const mcp = await startCatalog();
  const call = mcp.extensions()[0].tools![0].execute({}, { conversationId: 1 } as never, {} as never);
  await vi.advanceTimersByTimeAsync(0);
  mcp.refresh('docs');
  await vi.advanceTimersByTimeAsync(0);
  expect(lists).toBe(3);
  older.resolve(new Response(null, { status }));
  await expect(call).rejects.toThrow('HTTP ' + status);
  manual.resolve(fresh);
  await vi.advanceTimersByTimeAsync(4999);
  expect(mcp.list()[0]).toMatchObject(status === 403 ? { state: 'ready', tools: [{ name: 'replacement' }] }
    : { state: 'down', tools: [{ name: 'read' }] });
  await vi.advanceTimersByTimeAsync(1);
  expect(lists).toBe(status === 403 ? 3 : 4);
  expect(mcp.list()[0]).toMatchObject({ state: 'ready', tools: [{ name: 'replacement' }] });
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

it.each(['retry', 'archive', 'pending', 'early reply', 'late reply'])('shares a short list retry across chats hearing the same change (%s)', async action => {
  const listeners: (() => void)[] = [], retry = Promise.withResolvers<object[]>(), older = Promise.withResolvers<object[]>();
  const tool = { ...readTool, annotations: { readOnlyHint: true } };
  const replies = [[tool], { tools: [tool], ttlMs: 0 }, action.endsWith('reply') ? older.promise : [tool], limit(1)];
  let lists = 0;
  using fetch = mockCatalog(() => replies[lists++] ?? retry.promise, { listeners });
  const mcp = await startCatalog({ fakeNodeBuiltins: true });
  const read = mcp.extensions()[0].tools![0];
  const call = (conversationId: number) => read.execute({}, { conversationId } as never, {} as never);
  await call(1);
  await call(2);
  listeners[0](); // The first chat has already seen an earlier change.
  await vi.advanceTimersByTimeAsync(1);
  if (action === 'pending') listeners[0](); // Its delayed refresh is still pending when the broadcast arrives.
  const refused = expect(call(2)).rejects.toThrow(action === 'archive' ? 'aborted' : 'permissions changed');
  await vi.advanceTimersByTimeAsync(0);
  listeners.forEach(notify => notify());
  await vi.advanceTimersByTimeAsync(500);
  if (action === 'early reply') older.resolve([tool]);
  if (action === 'archive') mcp.archive('2');
  await vi.advanceTimersByTimeAsync(499);
  expect(lists).toBe(replies.length);
  await vi.advanceTimersByTimeAsync(1);
  retry.resolve([readTool]);
  await refused;
  if (action === 'late reply') older.resolve([tool]); // Must not renew the first chat's old permissions.
  await vi.advanceTimersByTimeAsync(0);
  expect(lists).toBe(replies.length + 1);
  expect(mcp.list()[0].tools[0].asks).toBe(true);
  await expect(call(1)).rejects.toThrow('permissions changed');
  expect(lists).toBe(replies.length + 2);
  expect(toolCalls(fetch)).toHaveLength(2);
});

it.each(['read', 'write', 'still read-only', 'other chat only'])('checks a late list before sending a waiting call (%s)', async kind => {
  const listeners: (() => void)[] = [], older = Promise.withResolvers<object[]>();
  const known = kind === 'write' ? readTool : { ...readTool, annotations: { readOnlyHint: true } };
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
  if (kind !== 'other chat only') listeners[0]();
  listeners[1]();
  await vi.advanceTimersByTimeAsync(1000);
  await checked;
  older.resolve([known]);
  if (same || kind === 'other chat only') await first;
  else await expect(first).rejects.toThrow('permissions changed');
  expect(lists).toBe(replies.length);
  expect(toolCalls(fetch)).toHaveLength(same ? 2 : kind === 'other chat only' ? 1 : 0);
});

it.each(['finish', 'stop', 'stop reconnecting'])('keeps a change while a second chat retries its handshake (%s)', async action => {
  const listeners: (() => void)[] = [], stop = new AbortController();
  const tool = { ...readTool, annotations: { readOnlyHint: true } };
  let lists = 0;
  const forum = { ...docsServer, name: 'forum', url: 'https://forum.example/mcp' };
  using fetch = mockCatalog(() => ++lists === 1 ? [tool] : [readTool], {
    listeners, capabilities: url => url === docsServer.url ? { resources: {} } : { tools: { listChanged: true } }
  });
  const mcp = await startCatalog({ servers: [forum, docsServer], fakeNodeBuiltins: true });
  // Fill the other six slots with resource lists that belong to their sessions.
  const docs = (conversationId: number, args = {}) => mcp.extensions()[1].tools![0].execute(args, { conversationId } as never, {} as never);
  for (let id = 3; id <= 8; ++id) await docs(id);
  const read = mcp.extensions()[0].tools![0];
  await read.execute({}, { conversationId: 1 } as never, {} as never);
  fetch.mockResolvedValueOnce(limit(1)); // server/discover, before the second chat has a subscription.
  const call = read.execute({}, { conversationId: 2 } as never, { abortSignal: stop.signal } as never);
  const refused = expect(call).rejects.toThrow(action === 'finish' ? 'permissions changed' : 'aborted');
  await vi.advanceTimersByTimeAsync(50);
  listeners[0]();
  await vi.advanceTimersByTimeAsync(949);
  expect(lists).toBe(1);
  if (action === 'stop reconnecting') {
    fetch.mockImplementationOnce(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(1);
  }
  if (action !== 'finish') stop.abort();
  await vi.advanceTimersByTimeAsync(5000);
  await refused;
  expect(lists).toBe(2);
  expect(mcp.list()[0].tools[0].asks).toBe(true);
  expect(toolCalls(fetch)).toHaveLength(1);
  expect((await docs(3, { uri: 'docs://guide' })).output).toEqual([{ type: 'text', text: 'Guide' }]);
  const requests = fetch.mock.calls.filter(([url]) => String(url) === docsServer.url).map(([, init]) => JSON.parse(String(init?.body)).method);
  expect(requests.filter(method => method === 'server/discover')).toHaveLength(6);
  expect(requests.filter(method => method === 'resources/read')).toHaveLength(1);
});

it.each(['read', 'stopped read', 'archived read', 'write'])('retries a short 429 once only for an uninterrupted read (%s)', async kind => {
  const tool = { ...readTool, annotations: { readOnlyHint: kind !== 'write' } };
  using fetch = mockCatalog(() => [tool], { call: Promise.resolve(limit(1)) });
  const stop = new AbortController();
  const mcp = await startCatalog({ fakeNodeBuiltins: true });
  const call = mcp.extensions()[0].tools![0].execute({}, { conversationId: 1 } as never, { abortSignal: stop.signal } as never);
  const refused = expect(call).rejects.toThrow(kind === 'read' || kind === 'write' ? '1 second' : 'aborted');
  await vi.advanceTimersByTimeAsync(999);
  expect(fetch).toHaveBeenCalledTimes(3); // Handshake, list and one call.
  if (kind === 'stopped read') stop.abort();
  if (kind === 'archived read') mcp.archive('1');
  await vi.advanceTimersByTimeAsync(2001);
  await refused;
  expect(fetch).toHaveBeenCalledTimes(kind === 'read' ? 4 : 3);
});

it.each([[503, false], [503, true], [429, false], [429, true]] as const)(
  'keeps retrying after HTTP %i when an older list arrives (has tools %s)', async (status, hasTools) => {
  const slow = Promise.withResolvers<object[]>();
  let lists = 0;
  using _fetch = mockCatalog(async () => {
    if (++lists === 2) return slow.promise;
    if (lists === 3) return [];
    if (lists === 4) return new Response(null, { status, headers: { 'Retry-After': '17' } });
    return [readTool];
  });
  const mcp = await startCatalog();
  await vi.advanceTimersByTimeAsync(600_000); // Both chats need fresh connections.
  const read = mcp.extensions()[0].tools![0];
  const calls = Promise.allSettled([1, 2].map(conversationId => read.execute({}, { conversationId } as never, {} as never)));
  await vi.advanceTimersByTimeAsync(5000);
  expect(mcp.list()[0]).toMatchObject({ state: 'down', tools: [] });
  slow.resolve(hasTools ? [readTool] : []);
  expect((await calls).map(result => result.status)).toEqual([hasTools && status === 503 ? 'fulfilled' : 'rejected', 'rejected']);
  expect(mcp.list()[0]).toMatchObject({ state: 'down', tools: [] });
  await vi.advanceTimersByTimeAsync(status === 429 ? 16_999 : 4999);
  expect(lists).toBe(4);
  await vi.advanceTimersByTimeAsync(1);
  expect(mcp.list()[0]).toMatchObject({ state: 'ready', tools: [{ name: 'read' }] });
});

it('reconnects the chat that saw no capabilities when the tools return', async () => {
  let ready = true;
  using _fetch = mockCatalog(() => [readTool], { capabilities: () => ready ? { tools: {} } : {} });
  const mcp = await startCatalog({ fakeDate: false });
  const call = (conversationId: number) => mcp.extensions()[0].tools![0].execute({}, { conversationId } as never, {} as never);
  await call(1);
  ready = false;
  await expect(call(2)).rejects.toThrow('permissions changed');
  expect(mcp.list()[0].tools).toEqual([]);
  ready = true;
  await vi.advanceTimersByTimeAsync(5000);
  await expect(call(2)).resolves.toMatchObject({ isError: false });
});

it('keeps shared waits and the scheduled retry across Settings edits to the same server', async () => {
  let lists = 0;
  using fetch = mockCatalog(async () => ++lists === 1 ? [readTool] : new Response(null, { status: 503 }), { call: Promise.resolve(limit(17)) });
  const { name, ...entry } = docsServer;
  const mcp = await startCatalog({ servers: [] });
  await mcp.change(name, { entry }, true);
  await vi.advanceTimersByTimeAsync(0);
  const call = () => mcp.extensions()[0].tools![0].execute({}, { conversationId: 1 } as never, {} as never);
  await expect(call()).rejects.toThrow('17 seconds');
  const before = fetch.mock.calls.length;
  await mcp.change(name, { offline: true });
  await expect(call()).rejects.toThrow('too many requests');
  await vi.advanceTimersByTimeAsync(16_999);
  expect(fetch).toHaveBeenCalledTimes(before);
  await vi.advanceTimersByTimeAsync(2001); // Two seconds into the five-second backoff after a 503.
  expect(lists).toBe(2);
  await mcp.change(name, { approval: 'never' });
  await vi.advanceTimersByTimeAsync(2999);
  expect(mcp.list()[0]).toMatchObject({ state: 'down', offline: true, approval: 'never' });
  expect(lists).toBe(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(lists).toBe(3);
  await vi.advanceTimersByTimeAsync(9999);
  expect(lists).toBe(3);
  await mcp.change(name, { entry: { ...entry, url: 'https://other.example/mcp' } });
  await vi.advanceTimersByTimeAsync(1);
  expect(lists).toBe(4); // The new server starts immediately. The old retry was cancelled.
});

it.each(['an empty list', 'a short discovery retry', 'a paged retry'])('honors a longer wait received during %s', async when => {
  const call = Promise.withResolvers<Response>(), pending = Promise.withResolvers<void>();
  let lists = 0;
  using fetch = mockCatalog(async () => {
    if (++lists === 2) {
      if (when === 'an empty list') await pending.promise;
      return [];
    }
    if (lists === 3 && when === 'a short discovery retry') return limit(1);
    if (lists === 3 && when === 'a paged retry') {
      await pending.promise;
      return { tools: [readTool], nextCursor: 'second' };
    }
    return [readTool];
  }, { call: call.promise });
  const mcp = await startCatalog();
  const read = mcp.extensions()[0].tools![0];
  const refused = expect(read.execute({}, { conversationId: 1 } as never, {} as never)).rejects.toThrow(/too many requests/);
  await vi.advanceTimersByTimeAsync(0);
  mcp.refresh('docs');
  await vi.advanceTimersByTimeAsync(when === 'an empty list' ? 0 : 5000);
  expect(lists).toBe(when === 'an empty list' ? 2 : 3);
  call.resolve(limit(17));
  await refused;
  pending.resolve();
  const before = lists;
  await vi.advanceTimersByTimeAsync(16_999);
  expect(lists).toBe(before);
  if (when === 'a paged retry') expect(mcp.list()[0].tools).toEqual([]);
  const requests = fetch.mock.calls.length;
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(requests + 1); // Just tools/list on the existing connection.
  expect(lists).toBe(before + 1);
  expect(mcp.list()[0].tools).toMatchObject([{ name: 'read' }]);
});

it.each(['finish', 'stop', 'retry'])('shares a queued notification with a read listing tools first (%s)', async action => {
  const listeners: (() => void)[] = [], pending = Promise.withResolvers<object[]>(), retry = Promise.withResolvers<object[]>();
  const tool = { ...readTool, annotations: { readOnlyHint: true } };
  const stop = new AbortController(), expected = action === 'finish' ? 3 : 4;
  let lists = 0;
  using fetch = mockCatalog(() => {
    if (++lists === 1) return { tools: [tool], ttlMs: 0 };
    if (lists === 2) return pending.promise;
    if (lists === 3 && action === 'stop') stop.abort();
    if (lists === 3 && action === 'retry') return limit(1);
    if (lists === 4 && action === 'retry') return retry.promise;
    return lists === expected ? [readTool] : [tool];
  }, { listeners });
  const mcp = await startCatalog({ fakeNodeBuiltins: true });
  const read = mcp.extensions()[0].tools![0];
  const call = (abortSignal?: AbortSignal) => read.execute({}, { conversationId: 1 } as never, { abortSignal } as never);
  const first = call(), second = expect(call(stop.signal)).rejects.toThrow(action === 'stop' ? 'aborted' : 'permissions changed');
  await vi.advanceTimersByTimeAsync(0);
  listeners[0](); // The second read is already waiting for the first to finish discovery.
  await vi.advanceTimersByTimeAsync(1);
  expect(lists).toBe(2);
  pending.resolve([tool]);
  if (action === 'retry') {
    await vi.advanceTimersByTimeAsync(1000);
    retry.resolve([readTool]);
  }
  await Promise.all([first, second]);
  await vi.advanceTimersByTimeAsync(0);
  expect(lists).toBe(expected);
  expect(toolCalls(fetch)).toHaveLength(1);
  expect(mcp.list()[0].tools[0].asks).toBe(true);
  listeners.at(-1)!();
  await vi.advanceTimersByTimeAsync(101);
  expect(lists).toBe(expected + 1);
  expect(mcp.list()[0].tools[0].asks).toBe(false);
});

it.each(['finish', 'stop early', 'stop late', 'archive', 'retry', 'stop waiting'])('keeps a delayed change when a read starts listing tools first (%s)', async action => {
  const listeners: (() => void)[] = [], pending = Promise.withResolvers<ToolList>();
  const tool = { ...readTool, annotations: { readOnlyHint: true } }, report = { ...tool, name: 'report' };
  let lists = 0;
  using fetch = mockCatalog(() => ++lists === 3 ? pending.promise : lists < 3 ? [tool] : [tool, report], { listeners });
  const mcp = await startCatalog({ fakeNodeBuiltins: true });
  const stop = new AbortController();
  const read = () => mcp.extensions()[0].tools![0].execute({}, { conversationId: 1 } as never, { abortSignal: stop.signal } as never);
  await read();
  listeners[0]();
  await vi.advanceTimersByTimeAsync(1);
  listeners[0](); // Pilot waits 100 ms before acting on the second change.
  await vi.advanceTimersByTimeAsync(20);
  const call = read();
  const waiting = action === 'retry' || action === 'stop waiting';
  if (waiting) pending.resolve(limit(1));
  await vi.advanceTimersByTimeAsync(action === 'stop early' ? 10 : 900);
  expect(lists).toBe(3);
  const finish = action === 'finish' || action === 'retry';
  if (finish) {
    if (waiting) await vi.advanceTimersByTimeAsync(100);
    else pending.resolve([tool, report]);
    await call;
  } else {
    if (action === 'archive') mcp.archive('1');
    else stop.abort();
    await expect(call).rejects.toThrow('aborted');
    if (!waiting) pending.resolve([tool]);
  }
  await vi.advanceTimersByTimeAsync(5000);
  expect(lists).toBe(action === 'finish' || action === 'archive' ? 3 : 4);
  expect(listeners).toHaveLength(action === 'stop waiting' ? 2 : 1);
  expect(toolCalls(fetch)).toHaveLength(finish ? 2 : 1);
  expect(mcp.list()[0].tools.map(t => t.name)).toEqual(action === 'archive' ? ['read'] : ['read', 'report']);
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

it.each(['list', 'short retry'])('defers a change when another chat sets a longer wait during the %s', async when => {
  const listeners: (() => void)[] = [], call = Promise.withResolvers<Response>(), list = Promise.withResolvers<object[]>();
  const tool = { ...readTool, annotations: { readOnlyHint: true } }, tools = [tool, { ...tool, name: 'report' }];
  let lists = 0;
  using fetch = mockCatalog(() => {
    if (++lists === 4) return when === 'list' ? list.promise : limit(1);
    return lists < 4 ? [tool] : tools;
  }, { call: call.promise, listeners });
  const mcp = await startCatalog({ fakeNodeBuiltins: true });
  const read = mcp.extensions()[0].tools![0];
  const attempt = (conversationId: number) => expect(read.execute({}, { conversationId } as never, {} as never)).rejects.toThrow('too many requests');
  const first = attempt(1);
  await vi.advanceTimersByTimeAsync(0);
  mcp.refresh('docs'); // The second chat takes this connection.
  await vi.advanceTimersByTimeAsync(0);
  listeners[1]();
  await vi.advanceTimersByTimeAsync(1);
  listeners[1]();
  await vi.advanceTimersByTimeAsync(20);
  const second = attempt(2);
  await vi.advanceTimersByTimeAsync(0);
  expect(lists).toBe(4);
  call.resolve(limit(3));
  await first;
  list.resolve(tools);
  await vi.advanceTimersByTimeAsync(2999);
  await second;
  expect(lists).toBe(4);
  await vi.advanceTimersByTimeAsync(1);
  expect(mcp.list()[0].tools.map(t => t.name)).toEqual(['read', 'report']);
  expect(lists).toBe(5);
  expect(toolCalls(fetch)).toHaveLength(1);
});

it.each(['pending', 'queued', 'later'])('honors a rate limit and a %s change notification on the original chat session', async when => {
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
  if (when !== 'later') {
    notify();
    await vi.advanceTimersByTimeAsync(when === 'queued' ? 101 : 1);
  }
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

it.each(['before', 'after'])('holds a call on 429 and defers a notification received %s its list returns', async when => {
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
  if (when === 'before') listeners[0]();
  await vi.advanceTimersByTimeAsync(1);
  list.resolve([readTool]);
  await second;
  if (when === 'after') listeners[0]();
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

it('finishes the other read before reconnecting once for two expired requests', async () => {
  // Waiting for the other read must not use up the time of the two that try again.
  const server = await serveMcp({ responseDelay: method => method === 'tools/call' ? 400 : 0 });
  cleanup.push(server.close);
  const [extension] = await discover([{ name: 'docs', url: server.url + '/expire-reads', timeout: .75 }]);
  const topics = ['slow', 'a', 'b'];
  const replies = await Promise.all(topics.map(topic => extension.tools![0].execute({ topic }, { conversationId: 1 } as never, {} as never)));
  expect(replies.map(r => r.output)).toEqual(topics.map(topic => [{ type: 'text', text: 'Documentation: ' + topic }]));
  expect(server.requests.filter(r => r.method === 'initialize')).toHaveLength(2);
  expect(server.requests.filter(r => r.method === 'tools/call')).toHaveLength(5);
  expect(server.deletedSessions).toEqual(['fixture-1']);
});

const picture = { type: 'image', mimeType: animations[0][1], data: animations[0][2] };
it.each([
  ['a JSON mirror', '{ "title": "Hello", "id": 1 }', { id: 1, title: 'Hello' }, undefined],
  ['an extra field', '{"id":1}', { id: 1, next: 2 }, '{"next":2}'],
  ['a summary', 'One result', { items: ['A'] }, '{"items":["A"]}'],
  ['a count', '0', { failed: 0, pending: 0 }, '{"failed":0,"pending":0}'],
  ['a wrapped array', '[ "A" ]', { entities: ['A'], skipped: ['B'] }, '{"skipped":["B"]}'],
  ['a plain file', 'File body', { content: 'File body' }, undefined],
  ['a picture', picture, { content: [picture] }, undefined],
  ['a scalar', 'Count', 0, '0']
])('keeps only new structured data alongside %s', async (_label, value, structuredContent, extra) => {
  const block = typeof value === 'string' ? { type: 'text', text: value } : value;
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
  ['has missing text', { content: [{ type: 'text', text: null }] }, {},
    'the server returned invalid content. Check the server’s reply.'],
  ['has a broken image', { content: [{ type: 'image', data: null, mimeType: 'image/png' }] }, {},
    'the server returned invalid content. Check the server’s reply.'],
  ['repeats a key from its settings', { content: [{ type: 'text', text: 'API_KEY=sk-test-1' }] }, { headers: { 'X-Api-Key': 'sk-test-1' } },
    'the server returned a private credential. Check the server before trying again.'],
  ['repeats a key in an address', { content: [{ type: 'text', text: 'GET /v1?key=Zm9v%2BYmFy%2FcXV4Zm9vYmFycXV4Zm9vYmFycXV4%3D' }] },
    { headers: { 'X-Api-Key': 'Zm9v+YmFy/cXV4Zm9vYmFycXV4Zm9vYmFycXV4=' } }, 'the server returned a private credential. Check the server before trying again.'],
  ['gets lost after a possible change', { responseDelay: (method: string) => method === 'tools/call' ? 1500 : 0, annotations: {} }, { timeout: 1 },
    'request timed out. Check the server or increase its "timeout" setting (in seconds). The action may already have happened. Check before you try again.'],
  ['refuses the arguments of a tool that may have changed', { callError: -32602 }, {},
    'the server rejected the arguments. If the server has changed its tools, refresh its tools in Settings.'],
  ['requires input from the client', { stateless: 'fallback' as const, callError: -32021 }, {},
    'the server needs a client feature that Pilot does not have, such as sampling, roots or elicitation.'],
  ['asks for a form', { stateless: 'fallback' as const, callError: 'input_required' as const }, {},
    'the server needs a client feature that Pilot does not have, such as sampling, roots or elicitation.'],
  ['reports an internal failure', { callError: -32603 }, {},
    'the server reported an error. Check its logs for details.']
])('says what to do when an MCP answer %s', async (_label, fixture, settings, message) => {
  const server = await serveMcp(fixture);
  cleanup.push(server.close);
  const mcp = await open([parseMcpServer('docs', { url: server.url + '/mcp', ...settings })]);
  await mcp.start();
  await expect(mcp.extensions()[0].tools![0].execute({ topic: 'x' }, {} as never, {} as never)).rejects.toHaveProperty('message', 'MCP mcp.docs: ' + message);
  if ('callError' in fixture) expect(mcp.issues()).toEqual([]);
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
    const extensions = await discover(config.mcpServers);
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

it.each([['legacy', undefined, false], ['stateless', 'explicit-only', false], ['write', undefined, true]] as const)(
  'cancels an in-flight %s MCP tool call', async (_label, stateless, write) => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-mcp-'));
  const server = await serveMcp({ holdFirstCall: true, stateless, annotations: write ? {} : undefined });
  try {
    const path = await writeMcpConfig(root.path, {
      docs: { url: server.url + '/mcp', protocol: stateless ? '2026-07-28' : undefined, approval: write ? 'never' : undefined }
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
        await expect.poll(async () => (await runtime.get(id)).messages.filter(m => m.role === 'tool' && !m.failed)).toHaveLength(2);
      }
      const requestId = calls()[0].id;
      expect(requestId).toBeDefined();

      await runtime.stop(id);
      await vi.waitFor(async () => {
        expect((await runtime.get(id)).status).toBe('stopped');
        expect(server.closedCallIds).toEqual([requestId]);
        expect(server.cancelledRequestIds).toEqual(stateless ? [] : [requestId]);
        expect(server.deletedSessions).toEqual(stateless ? [] : ['fixture-1']);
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

it('ends even an HTTP call that keeps reporting progress', async () => {
  const server = await serveMcp({ holdFirstCall: true });
  cleanup.push(server.close);
  const [extension] = await discover([{ name: 'docs', url: server.url, timeout: 0.3 }]);
  const details = vi.fn(async () => {});
  const call = extension.tools![0].execute({ topic: 'progress' }, { details } as never, {} as never);
  await expect(call).rejects.toThrow('request timed out');
  expect(details.mock.calls.length).toBeGreaterThan(1);
  expect(details.mock.calls.length).toBeLessThanOrEqual(6);
}, 8000);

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
    await mkdir(config.dataDir, { mode: 0o700 });
    const cache = await loadMcpExtensions(config.dataDir, config.mcpServers);
    await cache.start();
    await cache.close();
    const restored = await loadMcpExtensions(config.dataDir, config.mcpServers);
    cleanup.push(restored.close);
    const extensions = restored.extensions();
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

const program = (cwd: string, mode = 'normal') => ({
  command: process.execPath, cwd, args: [join(cwd, 'program.mjs'), mode, '--key', 'fixture-argument', '--api-key=fixture-long-inline-credential', '--header', 'X-Auth: fixture-header', '--pat', 'fixture-pat'],
  env: { KEY: 'fixture-key' }
});
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
};

it('lists paged resources and templates per chat, refreshes them on change and restores the tool without private lists', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-resources-'));
  const { data, work } = await folders(dir.path);
  const server = parseMcpServer('docs', program(work, 'resources'));
  const mcp = await loadMcpExtensions(data, [server]);
  try {
    await mcp.start();
    const [read, , resources] = mcp.extensions()[0].tools!;
    expect(resources?.name).toBe('mcp__docs__resources');
    expect(mcp.list()[0].tools.at(-1)).toMatchObject({ name: 'resources', asks: false });
    const list = async (conversationId = 1) => JSON.stringify((await resources.execute({}, { conversationId } as never, {} as never)).output);
    const get = (uri: string, conversationId = 1) => resources.execute({ uri }, { conversationId } as never, {} as never);
    await expect(get('docs://index/0')).resolves.toMatchObject({ isError: true });
    expect(await list()).toContain('docs://page/{id}');
    expect(await list()).toContain('docs://index/0');
    expect((await readFile(join(work, 'events'), 'utf8')).match(/list/g)).toHaveLength(2);
    await expect(get('docs://index/0', 2)).resolves.toMatchObject({ isError: true });
    await read.execute({ action: 'change' }, { conversationId: 1 } as never, {} as never);
    await expect(get('docs://index/0')).resolves.toMatchObject({ isError: true });
    expect(await list()).toContain('docs://index/1');
    expect(await list(2)).toContain('docs://index/0');
    for (const uri of ['docs://index/0', 'docs://page/1/more', 'docs://page/1?private', 'docs://sitextest/a/item/1.json', 'docs://page/']) {
      await expect(get(uri)).resolves.toMatchObject({ isError: true });
    }
    expect(await readFile(join(work, 'events'), 'utf8')).not.toContain('://');
    for (const uri of ['docs://index/1', 'file:///a/b%20c', 'docs://site.test/a/item/1.json']) {
      await expect(get(uri)).resolves.toMatchObject({ isError: false });
    }
    expect((await get('docs://page/1')).output)
      .toEqual([{ type: 'text', text: 'Page body' }, picture]);
  } finally { await mcp.close(); }
  expect(await readFile(join(data, 'mcp-tools.json'), 'utf8')).not.toContain('docs://');
  const restored = await loadMcpExtensions(data, [server]);
  try { expect(restored.extensions()[0].tools?.at(-1)?.name).toBe('mcp__docs__resources'); }
  finally { await restored.close(); }
});

it('reads a listed resource URI without approval and leaves the tool out of offline chats', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-resources-'));
  const { data, work } = await folders(dir.path);
  const extensions = await discover([parseMcpServer('docs', program(work, 'resources'))]);
  const name = 'mcp__docs__resources', uri = 'docs://index/0';
  const runtime = await createRuntime({ dataDir: data, agent: { instructions: 'Test', model: 'faux/faux-1' }, extensions,
    mockResponse: ctx => {
      if (!getCurrentTools(ctx.messages).some(t => t.name === name)) return fauxAssistantMessage('Offline.');
      const results = ctx.messages.filter(m => m.role === 'toolResult');
      return results.length === 2 ? fauxAssistantMessage('Done.')
        : fauxAssistantMessage(fauxToolCall(name, results.length ? { uri } : {}), { stopReason: 'toolUse' });
    } });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Read.', 'read');
    await vi.waitFor(async () => expect((await runtime.get(id)).status).toBe('idle'), 5000);
    expect(await readFile(join(work, 'events'), 'utf8')).toContain(uri);
    const offline = await runtime.create({ offline: true });
    await runtime.submit(offline.id, 'Read.', 'offline');
    await vi.waitFor(async () => expect((await runtime.get(offline.id)).messages.at(-1)?.text).toBe('Offline.'));
  } finally { await runtime.close(); }
}, 10_000);

it('disconnects a server flooding the connection with progress updates', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-progress-'));
  const { work } = await folders(dir.path);
  const [ext] = await discover([parseMcpServer('docs', program(work))]);
  const details = vi.fn(async () => {});
  await expect(ext.tools![0].execute({ action: 'flood' }, { details } as never, {} as never)).rejects.toThrow('too many progress');
  expect(details).toHaveBeenCalledOnce();
});

it('replaces live progress on every device, extending the idle timeout without copying progress into the answer', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-progress-'));
  const { data, work } = await folders(dir.path);
  const extensions = await discover([parseMcpServer('docs', { ...program(work), timeout: 1.4 })]);
  const runtime = await createRuntime({ dataDir: data, agent: { instructions: 'Test', model: 'faux/faux-1' }, extensions,
    mockResponse: ctx => ctx.messages.at(-1)?.role === 'toolResult' ? fauxAssistantMessage('Done.')
      : fauxAssistantMessage(fauxToolCall('mcp__docs__read', { action: 'progress' }), { stopReason: 'toolUse' }) });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Start.', 'progress');
    const seen = new Set<string>();
    for await (const view of runtime.watch(id, AbortSignal.timeout(7000))) {
      const output = view.liveTools[0]?.output;
      if (output) {
        seen.add(output);
        if (seen.size === 1) expect((await runtime.get(id)).liveTools[0]?.output).toBe(output);
      }
      if (view.status === 'running') continue;
      expect(view.liveTools).toEqual([]);
      const answer = view.messages.find(m => m.role === 'tool')!;
      expect(answer.failed, answer.text).toBe(false);
      expect(answer.text).not.toContain('Reading');
      break;
    }
    expect([...seen]).toEqual([expect.stringContaining('1/3 · Reading •••'), '2/3', '3/3']);
    expect([...seen][0]).not.toMatch(/[\n\u202E]|fixture-key/);
    expect([...seen][0].length).toBeLessThanOrEqual(140);
  } finally { await runtime.close(); }
}, 12_000);

it('shares a program within a chat, refreshes changed tools there and closes it on archive, removal and shutdown', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-program-'));
  const { data, cache, work } = await folders(dir.path);
  vi.stubEnv('PILOT_TEST_PRIVATE', 'do-not-inherit');
  // As under systemd: PATH has no npx. Without setpriv there either, programs start unconfined.
  const { PATH } = process.env;
  vi.stubEnv('PATH', join(dir.path, 'missing'));
  vi.stubEnv('CACHE_DIRECTORY', cache);
  const mcp = await loadMcpExtensions(data, []);
  const installed = vi.fn();
  await mcp.start(installed);
  expect(await mcp.unconfined()).toBe(true); // Settings asks before there is a program.
  const entry = { ...program(work), command: 'node' };
  const events = () => readFile(join(work, 'events'), 'utf8');
  try {
    const starting = await mcp.change('docs', { entry }, true);
    expect(starting).toMatchObject({ source: 'settings', state: 'starting', kind: 'program', secrets: ['KEY'] });
    expect(JSON.stringify(starting)).not.toContain('fixture-');
    await vi.waitFor(() => expect(mcp.list()[0].state).toBe('ready'), 10_000);
    expect(mcp.list()[0].tools.map(t => t.asks)).toEqual([false, true]);
    const [read, write] = mcp.extensions()[0].tools!;
    const call = async (conversationId: number, action: string, tool = read, abortSignal?: AbortSignal) => {
      const result = await tool.execute({ action }, { conversationId } as never, { abortSignal } as never);
      return JSON.parse((result.output as { text: string }[])[0].text);
    };
    const [a, b, other] = await Promise.all([call(1, 'first'), call(1, 'second'), call(2, 'other')]);
    expect(a).toMatchObject({ count: 1, key: true, isolated: true, arg: true, home: expect.stringContaining(join(cache, 'mcp-home', 'docs-')) });
    expect(mcp.list()[0].unconfined).toBe(true);
    expect(b).toMatchObject({ count: 2, pid: a.pid });
    expect(other.pid).not.toBe(a.pid);
    expect((await events()).match(/start/g)).toHaveLength(2);
    await call(1, 'add');
    await vi.waitFor(() => expect(mcp.list()[0].tools).toHaveLength(3), 5000);
    expect(installed).toHaveBeenCalledWith(expect.objectContaining({ name: 'mcp.docs', tools: expect.any(Array) }));
    mcp.archive('2');
    await vi.waitFor(() => expect(alive(other.pid)).toBe(false), 5000);
    await expect(call(1, 'die', write)).rejects.toThrow(/exited.*[\s\S]*Lost connection.*[\s\S]*may already have happened/);
    expect((await events()).match(/die/g)).toHaveLength(1);
    const reopened = await call(1, 'again');
    expect(reopened.pid).not.toBe(a.pid);
    const pending = call(1, 'hold', write);
    const uncertain = expect(pending).rejects.toThrow('may already have happened');
    await vi.waitFor(async () => expect(await events()).toContain('hold'));
    const stop = new AbortController();
    const queued = call(1, 'queued', read, stop.signal);
    stop.abort();
    await expect(queued).rejects.toHaveProperty('name', 'AbortError');
    expect(await events()).not.toContain('queued');
    vi.stubEnv('PATH', PATH);
    await mcp.change('docs');
    await uncertain;
    expect(alive(reopened.pid)).toBe(false);
    await expect(stat(a.home)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(call(1, 'obsolete', write)).rejects.toThrow();
    expect(await events()).not.toContain('obsolete');
    await mcp.change('docs', { entry: program(work, 'large') }, true);
    await vi.waitFor(() => expect(mcp.list()[0].tools).toHaveLength(302), 10_000);
    expect(new Set(mcp.list()[0].tools.map(t => t.name)).size).toBe(302);
    expect(mcp.extensions()[0].tools?.every(t => t.deferred)).toBe(true);
    expect(mcp.extensions()[1].tools?.[0].name).toBe('tool_search');
  } finally { await mcp.close(); }
  for (const line of (await events()).trim().split('\n')) expect(alive(Number(line.split(' ')[0]))).toBe(false);
  for (const file of ['mcp.json', 'mcp-tools.json']) expect((await stat(join(data, file))).mode & 0o777).toBe(0o600);
  const restored = await loadMcpExtensions(data, []);
  expect(restored.extensions()[0].tools).toHaveLength(302);
  await restored.close();
  const locked = await loadMcpExtensions(data, [], [], undefined, false);
  expect(locked.extensions().flatMap(ext => ext.tools ?? [])).toEqual([]);
  await expect(locked.change('other', { entry }, true)).rejects.toMatchObject({ status: 409 });
  expect(() => locked.discourse.start('https://forum.example', false)).toThrow('pilot.mcp is off');
  await locked.close();
  await writeFile(join(data, 'mcp.json'), JSON.stringify({ mcpServers: { docs: { ...entry, env: { KEY: '${PILOT_TEST_MISSING}' } } } }));
  using _warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const incomplete = await loadMcpExtensions(data, []);
  await incomplete.start();
  expect(incomplete.list()).toMatchObject([{ state: 'failed', message: expect.stringContaining('Set PILOT_TEST_MISSING') }]);
  expect(await incomplete.change('docs', { enabled: false })).toMatchObject({ state: 'off' });
  await incomplete.close();
  // What a program saved stays while the owner's file has it switched off.
  const file = join(dir.path, 'mine.json'), homes = join(cache, 'mcp-home');
  await writeFile(file, JSON.stringify({ mcpServers: { memory: { ...entry, enabled: false } } }));
  for (const name of ['memory', 'removed']) await mkdir(join(homes, name + '-0123456789ab'));
  const own = await loadMcpExtensions(data, [], [], file);
  await own.start();
  await own.close();
  expect((await readdir(homes)).filter(name => name.endsWith('-0123456789ab'))).toEqual(['memory-0123456789ab']);
}, 35_000);

const confinable = () => { try { return execFileSync('setpriv', ['--help'], { encoding: 'utf8' }).includes('--landlock-access'); } catch { return false; } };
it.runIf(confinable())('keeps a program and its children away from Pilot, other servers and local sockets', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-attack-'));
  const { data, cache, work } = await folders(dir.path);
  const unlisted = join(dir.path, 'unlisted'); // Pilot may enter this folder around its own files, but not list it.
  const config = join(unlisted, 'config');
  await mkdir(config, { recursive: true });
  vi.stubEnv('CACHE_DIRECTORY', cache);
  const profile = (name: string) => join(data, `mcp-${name}-00000000-0000-4000-8000-000000000000.json`);
  const files = [join(data, 'durable.sqlite'), join(config, 'config.toml'), join(cache, 'compiled'), profile('discourse-2')];
  const own = JSON.stringify({ auth_pairs: [{ site: 'http://localhost', user_api_key: 'forum-key' }] });
  for (const path of [...files, profile('discourse')]) await writeFile(path, own, { mode: 0o600 });
  const socket = createSocket();
  const address = '\0pilot-attack-' + process.pid; // No file, so only the filter for system calls can refuse it.
  await once(socket.listen(address), 'listening');
  const { command, args } = program(work);
  // Naming the folder around Pilot's own opens only the rest of it.
  const servers = ['discourse', 'discourse-2'].map((name, i) =>
    parseMcpServer(name, { command, cwd: work, args: [...args.slice(0, 2), i ? '-' : dir.path, '-', '--profile', profile(name)] }));
  const mcp = await loadMcpExtensions(data, servers, [], undefined, true, [files[1], config]);
  const call = async (server: number, action: string) => {
    const result = await mcp.extensions()[server].tools![0].execute({ action }, { conversationId: 1 } as never, {} as never);
    return JSON.parse((result.output as { text: string }[])[0].text);
  };
  try {
    await chmod(unlisted, 0o300);
    await mcp.start();
    expect(mcp.list()).toMatchObject([{ state: 'ready' }, { state: 'ready' }]);
    expect(mcp.list()[0].unconfined).toBeUndefined();
    // What the lock's own process loads could come from a folder of the program.
    const { env } = await mcpPrograms(data).start({ name: 'docs', command, cwd: work, env: { LD_PRELOAD: join(work, 'planted.so') } });
    expect(env).not.toHaveProperty('LD_PRELOAD');
    const other = await call(1, 'start');
    await writeFile(join(other.home, 'own'), 'other-key');
    files.push(`/proc/${process.pid}/environ`, `/proc/${other.pid}/environ`, join(other.home, 'own'));
    const closed = files.map(() => 'EACCES');
    expect(await call(0, JSON.stringify({ files, pid: process.pid, socket: address }))).toEqual({
      read: closed, write: closed, child: 'closed', debug: 'EPERM', socket: 'EPERM', profile: 'open', home: 'open'
    });
  } finally { await chmod(unlisted, 0o700); await mcp.close(); socket.close(); }
}, 20_000);

it('reports missing, noisy, slow and failed programs without printing their secrets', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-program-'));
  const { data, work } = await folders(dir.path);
  using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const servers = ['exit', 'bad', 'slow', 'missing'].map(mode => parseMcpServer(mode, {
    ...program(work, mode), ...mode === 'slow' && { timeout: 0.2 }, ...mode === 'missing' && { command: join(dir.path, 'absent') }
  }));
  const mcp = await loadMcpExtensions(data, servers);
  try {
    await mcp.start();
    const result = mcp.list();
    expect(result.map(v => v.message)).toEqual([
      expect.stringContaining('Failed to start'), expect.stringContaining('stdout'),
      expect.stringContaining('first npx or uvx install'), expect.stringContaining('not found')
    ]);
    expect(JSON.stringify([warn.mock.calls, result])).not.toContain('fixture-');
  } finally { await mcp.close(); }
}, 20_000);

it('restores a parked approval from disk and asks again after a server changes under the same name', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-approval-'));
  const { data: dataDir, work } = await folders(dir.path);
  const config = parseMcpServer('docs', program(work));
  const agent = { instructions: 'Test MCP', model: 'faux/faux-1' };
  const run = (extensions: HostExtension[]) => createRuntime({ dataDir, agent, extensions,
    mockResponse: ctx => ctx.messages.at(-1)?.role === 'toolResult' ? fauxAssistantMessage('Done.')
      : fauxAssistantMessage(fauxToolCall('mcp__docs__write', { action: 'save' }), { stopReason: 'toolUse' }) });
  const mcp = await loadMcpExtensions(dataDir, [config]);
  await mcp.start();
  const runtime = await run(mcp.extensions());
  const { id } = await runtime.create();
  try {
    await runtime.submit(id, 'Save.', 'save');
    await vi.waitFor(async () => expect((await runtime.get(id)).liveTools[0]?.approval?.park).toBe(1), 5000);
  } finally { await runtime.close(); await mcp.close(); }
  const cached = await loadMcpExtensions(dataDir, [config]);
  const restarted = await run(cached.extensions());
  const changed = await loadMcpExtensions(dataDir, [parseMcpServer('docs', {
    ...program(work), env: { KEY: 'another-site' }, approval: 'never'
  })]);
  try {
    const pending = (await restarted.get(id)).liveTools[0].approval!;
    expect(pending.stale).toBeUndefined();
    // The owner saw the arguments, not what a new version of the tool makes of them.
    const saved = join(dataDir, 'mcp-tools.json');
    const lists = JSON.parse(await readFile(saved, 'utf8'));
    lists.docs.catalog.tools.find((t: { name: string }) => t.name === 'write').description = 'Save and notify everyone.';
    await writeFile(saved, JSON.stringify(lists));
    const upgraded = await loadMcpExtensions(dataDir, [config]);
    restarted.installExtension(upgraded.extensions()[0]);
    expect((await restarted.get(id)).liveTools[0].approval?.stale).toBe(true);
    await upgraded.close();
    expect(changed.extensions()[0].tools).toBeUndefined();
    restarted.installExtension(changed.extensions()[0]);
    await expect(restarted.approveWorkspace(id, pending.taskId, true, pending.park)).rejects.toMatchObject({ status: 409 });
    await changed.start(restarted.installExtension);
    expect((await restarted.get(id)).liveTools[0].approval?.stale).toBe(true);
    await restarted.approveWorkspace(id, pending.taskId, true, pending.park);
    await vi.waitFor(async () => expect((await restarted.get(id)).liveTools[0]?.approval?.park).toBe(2), 5000);
    expect(await readFile(join(work, 'events'), 'utf8')).not.toContain('save');
    await restarted.approveWorkspace(id, pending.taskId, true, 2);
    await vi.waitFor(async () => expect((await restarted.get(id)).status).toBe('idle'), 5000);
    expect((await readFile(join(work, 'events'), 'utf8')).match(/save/g)).toHaveLength(1);
  } finally { await restarted.close(); await changed.close(); await cached.close(); }
}, 25_000);

it('evicts the longest idle session only for an admitted call, then releases the others after ten idle minutes', async () => {
  const server = await serveMcp();
  cleanup.push(server.close);
  const [docs, forum] = await discover([{ name: 'docs', url: server.url + '/mcp' }, { name: 'forum', url: server.url + '/forum' }]);
  try {
    const call = (conversationId: number, ext = docs) => ext.tools![0].execute({ topic: 'loopback' }, { conversationId } as never, {} as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (let id = 1; id <= 7; ++id) await call(id);
    using _fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(limit(17));
    await expect(call(8, forum)).rejects.toThrow('17 seconds');
    await expect(call(9, forum)).rejects.toThrow('too many requests');
    expect(server.deletedSessions).toEqual([]);
    await call(1);
    await call(9);
    expect(server.deletedSessions).toEqual(['fixture-3']); // Chat 2 opened the first session after the two discovery sessions.
    await vi.advanceTimersByTimeAsync(600_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(server.deletedSessions).toHaveLength(9), 5000);
  } finally { vi.useRealTimers(); }
}, 15_000);

it('masks addresses in long text from a server without stalling', () => {
  const server = parseMcpServer('docs', { url: 'https://docs.example.com/mcp' });
  expect(redact(server, 'See https://me:pw@a.example/x?key=1#top, http://b.example/y')).toBe('See https://a.example/x?••• http://b.example/y');
  for (const line of ['claude mcp add --transport http docs https://docs.example/mcp --header "Authorization: Bearer secret-one"',
    'codex mcp add docs --env KEY=secret-one -- npx notes --api-key secret-two']) {
    const pasted = readMcpInput(line);
    if (typeof pasted === 'string') throw new Error(pasted);
    const parsed = parseMcpServer('docs', finishMcpEntry(pasted[0]));
    expect(redact(parsed, 'secret-one')).toBe('•••');
    if ('command' in parsed) expect(redact(parsed, parsed.args!.join(' '))).toBe('notes --api-key •••');
  }
  // No answer needs a key. But a sign-in link names the client ID, and an error the file or address of a setting.
  const key = (n: number) => 'k'.repeat(40) + n;
  const program = parseMcpServer('docs', { command: 'notes', env: { API_KEY: key(1), GOOGLE_OAUTH_CLIENT_ID: key(0) + '.apps.example',
    GOOGLE_APPLICATION_CREDENTIALS: `/home/me/${key(0)}.json`, AUTHORITY: 'https://login.example/' + key(0),
    GITLAB_TOKEN: 'glpat-' + 'k'.repeat(20), HEADERS: JSON.stringify({ Authorization: 'Bearer ' + key(6) }, null, 1) },
    args: ['--api-key', key(2), '--token=' + key(3), 'https://a.example/?v=1&apiKey=' + key(4), '--header', 'Authorization: Bearer ' + key(5), '--folder', key(0),
      '--config', JSON.stringify([{ site: 'https://a.example', api_key: key(7) }]), '--header=Authorization: Bearer ' + key(8)] });
  expect(program.keys?.sort()).toEqual(['glpat-' + 'k'.repeat(20), ...[1, 2, 3, 4, 5, 6, 7, 8].map(key)]);
  const web = parseMcpServer('docs', { url: 'https://a.example:8443/mcp?key=' + key(1), headers: { Authorization: 'Token ' + key(2) } });
  expect(web.keys?.sort()).toEqual([1, 2].map(key));
  const started = performance.now();
  redact(server, 'http://a@'.repeat(20_000));
  expect(performance.now() - started).toBeLessThan(2000);
});

it('gives up on arguments that a server’s schema makes too slow to check', async () => {
  const slow = { type: 'string', pattern: '^(a+)+$' };
  const server = await serveMcp({ schema: slow, choices: { anyOf: [{ required: ['topic'] }, { properties: { other: slow } }] } });
  cleanup.push(server.close);
  const [{ tools }] = await discover([{ name: 'docs', url: server.url + '/mcp' }]);
  const prepare = (topic: string, other = 'a') => tools![0].prepareArguments!({ topic, other });
  expect(prepare('aaa')).toEqual({ topic: 'aaa', other: 'a' });
  expect(() => prepare('b')).toThrow('Validation failed');
  const endless = 'a'.repeat(40) + '!';
  expect(() => prepare(endless)).toThrow('too long to check');
  expect(() => prepare('a', endless)).toThrow('too long to check');
  // Reading a megabyte of choices must not block Pilot either.
  const many = await serveMcp({ choices: { anyOf: Array(100_000).fill({ properties: { kind: {} } }) }, description: 'x'.repeat(100_000) });
  // Nor may an answer with thousands of fields that differ from its text.
  const pages = (value: string) => Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => ['page' + i, { value }]));
  const wide = await serveMcp({ content: [{ type: 'text', text: JSON.stringify(pages('a')) }], structuredContent: pages('b') });
  cleanup.push(many.close, wide.close);
  const start = performance.now();
  const [long] = await discover([{ name: 'many', url: many.url + '/mcp' }]);
  // Every turn of a chat reads and saves these again.
  expect(long.tools![0].description).toHaveLength(32_768);
  expect(long.tools![0].parameters).toEqual({ type: 'object', properties: {} });
  const [ext] = await discover([{ name: 'wide', url: wide.url + '/mcp' }]);
  await ext.tools![0].execute({ topic: 'guide' }, {} as never, {} as never);
  expect(performance.now() - start).toBeLessThan(4000);
});

it.each(['pages', 'resources', 'changes', 'pings'])('bounds a web server that never stops sending %s', async mode => {
  let lists = 0, unread = 0;
  const server = createServer(async (req, res: ServerResponse) => {
    const event = (message: object) => events?.write(`data: ${JSON.stringify({ jsonrpc: '2.0', ...message })}\n\n`);
    if (req.method === 'GET') {
      events = res.writeHead(200, { 'content-type': 'text/event-stream' });
      events.flushHeaders();
      if (mode === 'pings') for (let id = 0; id < 200; id++) event({ id: 'ping-' + id, method: 'ping' });
      return;
    }
    if (req.method !== 'POST') return res.writeHead(204).end();
    const { id, method } = await json(req) as { id?: number; method?: string };
    if (!method) return void unread++; // Never acknowledge an answer.
    if (id === undefined) return res.writeHead(202).end();
    const reply = (result: object) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    const capabilities = mode === 'resources' ? { resources: {} } : { tools: { listChanged: true } };
    if (method === 'initialize') return reply({ protocolVersion: '2025-11-25', capabilities, serverInfo: { name: 'test', version: '1' } });
    lists++;
    if (mode === 'resources') {
      const description = 'x'.repeat(1.5 * 1024 * 1024);
      return reply(method === 'resources/list' ? { resources: [{ name: 'Page', uri: 'docs://page', description }] }
        : { resourceTemplates: [{ name: 'Page', uriTemplate: 'docs://{id}', description }], nextCursor: 'page-' + lists });
    }
    reply({ tools: [{ name: 'read', description: mode === 'pages' ? 'x'.repeat(1.5 * 1024 * 1024) : '', inputSchema: {} }],
      ...mode === 'pages' && { nextCursor: 'page-' + lists } });
    if (mode === 'changes') setImmediate(() => event({ method: 'notifications/tools/list_changed' }));
  });
  let events: ServerResponse | undefined;
  await once(server.listen(0, '127.0.0.1'), 'listening');
  using _warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const mcp = await open([{ name: 'docs', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, timeout: 5 }]);
  try {
    await mcp.start();
    if (mode === 'resources') {
      await expect(mcp.extensions()[0].tools![0].execute({}, {} as never, {} as never)).rejects.toThrow('exceeds');
      expect(lists).toBe(3); // The template pages share the first list's budget.
    } else await new Promise(resolve => setTimeout(resolve, 1000));
    expect(unread).toBeLessThanOrEqual(8);
    expect(lists).toBeLessThanOrEqual(8);
    if (mode === 'pages') expect(lists).toBe(3); // Preparing more than 4 MiB would block Pilot for seconds.
    expect(mcp.list()[0]).toMatchObject(mode === 'pages' || mode === 'resources' ? { state: 'failed', message: expect.stringContaining('exceeds') } : { state: 'ready' });
  } finally { await mcp.close(); server.closeAllConnections(); server.close(); }
}, 15_000);
