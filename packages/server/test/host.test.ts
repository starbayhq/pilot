import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime, type GuardedTool, type PilotRuntime } from '@starbayhq/pilot-core';
import { loadAgent } from '@starbayhq/pilot-core/agent';
import { lastMessage, settled } from '../../../tests/faux.ts';
import { withoutRequestTime } from '../../core/src/request-time.ts';
import { loadAccessToken } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { loadExtensionModules } from '../src/extensions.ts';
import { systemDiagnosticsExtension } from '../src/system-diagnostics.ts';
import { openCodemode } from '../src/codemode.ts';
import { publicWebExtension } from '../src/public-web.ts';

const instructionsFile = fileURLToPath(new URL('../../../agents/chat.md', import.meta.url));
let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pilot-host-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('loads TOML relative to its directory and fails on unsafe or unknown settings', async () => {
  const path = join(root, 'settings.toml');
  vi.stubEnv('PILOT_CONFIG', path);
  await expect(loadConfig()).rejects.toThrow(`Pilot could not find ${path}. Check the path in PILOT_CONFIG.`);
  await writeFile(path, '[server]\nport = 4321\n[storage]\ndata_dir = "./store"\n[runtime]\ndeepseek_model = "deepseek-flash"\napi_models = ["openrouter/anthropic/claude-sonnet-4.6"]');
  expect(await loadConfig(path)).toMatchObject({
    host: '127.0.0.1', origin: 'http://127.0.0.1:4321', dataDir: join(root, 'store'), agentInstructions: instructionsFile,
    deepseekModel: 'deepseek-flash', apiModels: ['openrouter/anthropic/claude-sonnet-4.6'], delegationEnabled: true
  });
  await mkdir(join(root, 'agents'));
  await writeFile(join(root, 'agents/chat.md'), 'My own instructions');
  expect((await loadConfig(path)).agentInstructions).toBe(join(root, 'agents/chat.md'));
  for (const source of ['[server]\nhost="0.0.0.0"', '[server]\norigin="http://remote.example"',
    '[server]\norigin="https://user:secret@remote.example"', '[runtime]\nmax_truns=2',
    '[extensions]\nenabled=["pilot.workspace"]', '[extensions]\nenabled=["unknown"]',
    '[extensions.modules]\n"pilot.delegate"="test.mjs"',
    '[extensions.modules]\n"pilot.system-diagnostics"="test.mjs"', '[extensions.modules]\n"pilot.bash"="test.mjs"',
    '[runtime]\napi_models=["missing-provider"]', '[runtime]\napi_models=["google/a","google/a"]',
    '[runtime]\napi_key="secret"', '[profiles]\ndir="agents"']) {
    await writeFile(path, source);
    await expect(loadConfig(path)).rejects.toThrow();
  }
});

it('offers no tools under an empty allowlist', async () => {
  const path = join(root, 'settings.toml');
  await writeFile(path, '[extensions]\nenabled=[]');
  const config = await loadConfig(path);
  const agent = await loadAgent(instructionsFile);
  let offered: string[] | undefined;
  let prompt = '';
  const runtime = await createRuntime({
    ...config, agent, mockResponse: ctx => {
      offered = getCurrentTools(ctx.messages).map(tool => tool.name);
      prompt = getCurrentSystemPrompt(ctx.messages);
      return fauxAssistantMessage('Done.');
    }
  });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Check available tools.', 'tools');
    await settled(runtime, id);
    expect(offered).toEqual([]);
    expect(prompt).not.toMatch(/create_routine|wait_delegate|Bash|read_url|publish_web_artifact|system_overview/);
  } finally { await runtime.close(); }
});

it('adds Code Mode to saved chats while enabled and removes it when disabled', async () => {
  const path = join(root, 'settings.toml');
  const { close, extension: codemode } = openCodemode();
  const offered = new Map<string, string[]>();
  const start = async (enabled: boolean) => {
    const names = enabled ? [systemDiagnosticsExtension.name, codemode.name] : [systemDiagnosticsExtension.name];
    await writeFile(path, '[extensions]\nenabled=' + JSON.stringify(names));
    const config = await loadConfig(path);
    expect(config.extensionModules).toEqual([]);
    const agent = await loadAgent(instructionsFile);
    return createRuntime({
      ...config, agent, extensions: enabled ? [systemDiagnosticsExtension, codemode] : [systemDiagnosticsExtension],
      mockResponse: ctx => {
        const message = ctx.messages.findLast(message => message.role === 'user');
        const user = contentText(message ? withoutRequestTime(message) : '');
        const tools = getCurrentTools(ctx.messages).map(tool => tool.name);
        offered.set(user, tools);
        const result = lastMessage(ctx);
        if (result?.role === 'toolResult') return fauxAssistantMessage(contentText(result.content));
        if (user !== 'combine diagnostics' || !tools.includes('codemode')) return fauxAssistantMessage('Done.');
        return fauxAssistantMessage(fauxToolCall('codemode', {
          code: `
            const [a, b] = await Promise.all([tools.system_overview({}), tools.system_overview({})]);
            text([JSON.parse(a).logicalCpus, JSON.parse(b).logicalCpus].join(" + "));
          `
        }), { stopReason: 'toolUse' });
      }
    });
  };
  const submit = async (runtime: PilotRuntime, id: string, prompt: string) => {
    await runtime.submit(id, prompt, prompt);
    return settled(runtime, id);
  };
  let runtime = await start(false);
  try {
    const { id } = await runtime.create({});
    await submit(runtime, id, 'before opt-in');
    const diagnostics = systemDiagnosticsExtension.tools!.map(tool => tool.name);
    expect(offered.get('before opt-in')).toEqual(diagnostics);
    await runtime.close();

    runtime = await start(true);
    const view = await submit(runtime, id, 'combine diagnostics');
    expect(offered.get('combine diagnostics')).toEqual(expect.arrayContaining(['system_overview', 'codemode']));
    expect(view.messages.filter(message => message.role === 'tool')).toEqual([
      expect.objectContaining({ name: 'codemode', failed: false, text: expect.stringMatching(/\d+ \+ \d+/) })
    ]);
    await runtime.close();

    runtime = await start(false);
    await submit(runtime, id, 'after opt-out');
    expect(offered.get('after opt-out')).toEqual(diagnostics);
  } finally {
    try { await runtime.close(); }
    finally { await close(); }
  }
});

it.each([
  { script: 'is endless and asks for more time', error: 'Script timed out', limitMs: 50, code: '// @options: {"timeout_ms": 600000}\nwhile (true) {}' },
  // This script has to reach its call, which can take longer on a busy machine.
  { script: 'makes a call nested too deeply to save', error: 'nested too deeply to save', limitMs: undefined,
    code: 'let nested = []; for (let i = 0; i < 1200; i++) nested = [nested]; await tools.system_overview({ nested });' }
])('ends a Code Mode script that $script', async ({ error, limitMs, code }) => {
  const { close, extension } = openCodemode(limitMs);
  const runtime = await createRuntime({
    dataDir: join(root, 'data'), agent: { instructions: '', model: 'faux/faux-1' }, extensions: [systemDiagnosticsExtension, extension],
    mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult' ? fauxAssistantMessage('Done.')
      : fauxAssistantMessage(fauxToolCall('codemode', { code }), { stopReason: 'toolUse' })
  });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Loop.', 'loop');
    const results = (await settled(runtime, id)).messages.filter(message => message.role === 'tool');
    expect(results).toMatchObject([{ failed: true, text: expect.stringContaining(error) }]);
  } finally {
    try { await runtime.close(); }
    finally { await close(); }
  }
});

it('keeps Code Mode from opening a hidden file or calling a guarded tool without approval', async () => {
  const { close, extension: codemode } = openCodemode();
  const ran: string[] = [];
  const text = (value: string) => ({ output: [{ type: 'text' as const, text: value }] });
  const parameters = { type: 'object', properties: { path: { type: 'string' } } };
  const files = { name: 'test.workspace', tools: [{ name: 'read', description: 'Read a project file.', parameters, replay: 'safe' as const,
    async execute({ path }: { path: string }) { ran.push(path); return text('contents of ' + path); } }] };
  const send: GuardedTool = { name: 'send', description: 'Send a message.', parameters, replay: 'unsafe', callers: ['model', 'tools'],
    approval: { scope: 'mail' }, async execute() { ran.push('send'); return text('Sent.'); } };
  const runtime = await createRuntime({
    dataDir: join(root, 'data'), agent: { instructions: '', model: 'faux/faux-1' },
    extensions: [files, { name: 'mcp.mail', tools: [send] }, codemode],
    workspaceApproval: { scope: 'project', extensions: [files.name] },
    mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult' ? fauxAssistantMessage('Done.') : fauxAssistantMessage(fauxToolCall('codemode', { code: `
      text(await tools.read({ path: 'notes.txt' }));
      try { text(await tools.read({ path: '.env' })); } catch (error) { text('Refused: ' + error.message); }
      try { text(await tools.send({})); } catch (error) { text('Refused send.'); }
    ` }), { stopReason: 'toolUse' })
  });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Read the files.', 'script');
    const [result] = (await settled(runtime, id)).messages.filter(message => message.role === 'tool');
    expect(result.text).toContain('contents of notes.txt');
    expect(result.text).toContain('Call read directly instead of from a script.');
    expect(result.text).toContain('Refused send.');
    expect(ran).toEqual(['notes.txt']);
  } finally {
    try { await runtime.close(); }
    finally { await close(); }
  }
});

function modelResponse(id: string, ...output: { type: string }[]) {
  const events = [
    ...output.flatMap((item, output_index) => [
      { type: 'response.output_item.added', output_index, item: item.type === 'message' ? { ...item, content: [] } : item },
      { type: 'response.output_item.done', output_index, item }
    ]),
    { type: 'response.completed', response: { id, status: 'completed', output } }
  ];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
    { headers: { 'Content-Type': 'text/event-stream' } });
}

it('switches between native search and Exa per request, rejects stale Exa calls and offers neither without web access', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'sk-offline-test');
  const queries: string[] = [];
  const offers: string[][] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url) === 'https://mcp.exa.ai/mcp') {
      queries.push(body.params.arguments.query);
      return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [
        { type: 'text', text: 'No search results found. Please try a different query.' }
      ] } });
    }
    expect(String(url)).toBe('https://api.openai.com/v1/responses');
    const n = offers.push((body.tools ?? []).map((tool: { name?: string; type: string }) => tool.name ?? tool.type));
    // Replay a function seen on an earlier turn even after the host stops advertising it.
    const item = n % 2
      ? { type: 'function_call', id: 'fc_' + n, call_id: 'call_' + n, name: 'search_public_web',
          arguments: JSON.stringify({ query: 'query ' + n }) }
      : { type: 'message', id: 'msg_' + n, role: 'assistant', content: [{ type: 'output_text', text: 'Done.', annotations: [] }] };
    return modelResponse('resp_' + n, item);
  });
  const runtime = await createRuntime({
    dataDir: root, openaiModel: 'chat-latest', hostedSearchEnabled: true, extensions: [publicWebExtension],
    delegationEnabled: false, routinesEnabled: false
  });
  try {
    const { id } = await runtime.create();
    for (const thinkingLevel of ['minimal', 'high', 'minimal'] as const) {
      await runtime.configure(id, { thinkingLevel });
      await runtime.submit(id, 'Search again.', 'search-' + offers.length);
      expect((await settled(runtime, id)).status).toBe('idle');
    }
    const fallback = ['search_public_web', 'read_url'];
    const native = ['web_search', 'read_url'];
    expect(offers).toEqual([fallback, fallback, native, native, fallback, fallback]);
    expect(queries).toEqual(['query 1', 'query 5']);
    const calls = (await runtime.get(id)).messages.filter(message => message.role === 'tool');
    expect(calls.map(call => call.failed)).toEqual([false, true, false]);
    expect(calls[1].text).toContain('built-in web search');

    for (const thinkingLevel of ['minimal', 'high'] as const) {
      await runtime.configure(id, { thinkingLevel, offline: true });
      await runtime.submit(id, 'Search again.', 'offline-' + thinkingLevel);
      expect((await settled(runtime, id)).messages.findLast(message => message.role === 'tool')?.failed).toBe(true);
    }
    expect(offers.slice(6)).toEqual([[], [], [], []]);
    expect(queries).toHaveLength(2);
  } finally { await runtime.close(); }
});

it('loads an enabled local module relative to the config and executes its tool through the agent', async () => {
  const path = join(root, 'settings.toml');
  await writeFile(path, '[extensions]\nenabled=["example.clock"]\n[extensions.modules]\n"example.clock"="./clock.mjs"\nunused="./missing.mjs"');
  await cp(new URL('../../../examples/tools/clock.mjs', import.meta.url), join(root, 'clock.mjs'));
  const config = await loadConfig(path);
  const extensions = await loadExtensionModules(config.extensionModules, config.dataDir);
  expect(extensions.map(ext => ext.name)).toEqual(['example.clock']);
  const agent = { model: 'faux/faux-1', instructions: '' };
  const runtime = await createRuntime({ ...config, agent, extensions, mockResponse: ctx =>
    ctx.messages.some(m => m.role === 'toolResult') ? fauxAssistantMessage('Finished.')
      : fauxAssistantMessage(fauxToolCall('current_time', {}), { stopReason: 'toolUse' }) });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Get the time.', 'clock-request');
    const view = await settled(runtime, id);
    expect(view.messages.find(m => m.role === 'tool')).toMatchObject({ name: 'current_time', text: expect.stringMatching(/^\d{4}-/) });
  } finally { await runtime.close(); }
});

it('reports the offending module when its export is invalid', async () => {
  const file = join(root, 'broken.mjs');
  await writeFile(file, 'export default {name:"example.broken", tools: [{}]}');
  await expect(loadExtensionModules([{ name: 'example.broken', file }], root)).rejects.toThrow(/example\.broken.*broken\.mjs/);
  const clock = new URL('../../../examples/tools/clock.mjs', import.meta.url);
  const other = join(root, 'clock.mjs');
  await cp(clock, other);
  await expect(loadExtensionModules([{ name: 'other', file: other }], root)).rejects.toThrow(/Expected the exported name to be other/);
});

it('gives a module that exports a function a private directory under the data directory', async () => {
  const file = join(root, 'notes.mjs');
  await writeFile(file, `export default async ({ dataDir }) => ({ name: 'example.notes', tools: [{
    name: 'where', description: dataDir, parameters: { type: 'object' }, async execute() { return { output: [] }; } }] });`);
  const data = join(root, 'data');
  const [notes] = await loadExtensionModules([{ name: 'example.notes', file }], data);
  const dir = join(data, 'extensions', 'example.notes');
  expect(notes?.tools?.[0]?.description).toBe(dir);
  expect((await stat(dir)).mode & 0o777).toBe(0o700);
  for (const name of ['..', 'a/b']) {
    await expect(loadExtensionModules([{ name, file }], data)).rejects.toThrow(/without slashes or dot segments/);
  }
});

it('creates a private token, reuses it, and rejects broad file permissions', async () => {
  const token = await loadAccessToken(root);
  const path = join(root, 'access-token');
  expect(token).toHaveLength(43);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(await loadAccessToken(root)).toBe(token);
  await chmod(path, 0o644);
  await expect(loadAccessToken(root)).rejects.toThrow(/permissions/);
});

it('opens an independent quiesced copy and preserves receipts, settings and history', async () => {
  const dataDir = join(root, 'data');
  const original = await createRuntime({ dataDir });
  const { id } = await original.create({ title: 'Backup check' });
  let receipt;
  try {
    receipt = await original.submit(id, 'example', 'backup-request');
    await settled(original, id);
    await loadAccessToken(dataDir);
  } finally { await original.close(); }
  const restore = join(root, 'restore');
  await cp(dataDir, restore, { recursive: true });
  const restored = await createRuntime({ dataDir: restore });
  try {
    const view = await restored.get(id);
    expect(view.title).toBe('Backup check');
    expect(view.messages.map(msg => msg.text)).toEqual(['example', 'Local echo: example']);
    expect(await restored.submit(id, 'example', 'backup-request')).toEqual(receipt);
    expect(await loadAccessToken(restore)).toBe((await readFile(join(dataDir, 'access-token'), 'utf8')).trim());
  } finally { await restored.close(); }

  await writeFile(join(restore, 'durable.sqlite'), Buffer.alloc(4096, 1));
  await expect(createRuntime({ dataDir: restore })).rejects.toThrow(/durable\.sqlite \(file is not a database\)/);
});

it('acquires the store lease before running module setup and releases it after failed setup', async () => {
  const dataDir = join(root, 'data');
  const setup = vi.fn(async () => { throw new Error('Module setup failed.'); });
  const owner = await createRuntime({ dataDir });
  try {
    await expect(createRuntime({ dataDir }, setup)).rejects.toThrow('Another Pilot process');
    expect(setup).not.toHaveBeenCalled();
  } finally { await owner.close(); }
  await expect(createRuntime({ dataDir }, setup)).rejects.toThrow('Module setup failed.');
  const reopened = await createRuntime({ dataDir });
  await reopened.close();
});

it.skipIf(process.platform === 'win32')('requires private permissions before opening an existing data directory', async () => {
  await chmod(root, 0o755);
  await expect(createRuntime({ dataDir: root })).rejects.toThrow('0700');
});
