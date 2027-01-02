import { execFile } from 'node:child_process';
import { access, mkdir, mkdtempDisposable, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime, type PilotRuntime } from '@starbayhq/pilot-core';
import { expect, it, onTestFinished, vi } from 'vitest';
import { approvalOrIdle, settled, waitForAbort, waitForChat } from '../../../tests/faux.ts';
import { addonDir, addonState, changeAddon, fetchAddon, installAddon, packAddon, readAddonFolder } from '../src/addon-files.ts';
import { runAddonCommand } from '../src/addon-command.ts';
import { createAddonTools } from '../src/addon-tools.ts';
import { openAddons, type Addons } from '../src/addons.ts';
import { createApp } from '../src/app.ts';
import type { ExtensionFetch } from '../src/extensions.ts';
import { openSkills } from '../src/skills.ts';

const goal = join(import.meta.dirname, '../../../addons/goal');
type Reply = AssistantMessage | ((signal?: AbortSignal) => Promise<AssistantMessage>);

/** A data directory, a folder for add-on sources and a runtime that answers from a script. */
async function host() {
  const root = await mkdtempDisposable(join(tmpdir(), 'pilot-addons-'));
  onTestFinished(() => root.remove());
  const data = join(root.path, 'data');
  await mkdir(data, { mode: 0o700 });
  const requests: Message[][] = [];
  const script: Reply[] = [];
  async function write(id: string, files: Record<string, string>, folder = id) {
    const dir = join(root.path, folder);
    await mkdir(dir, { recursive: true });
    for (const [path, text] of Object.entries({ 'addon.json': JSON.stringify({ id, name: 'The ' + id, description: 'For a test.' }), ...files })) {
      await mkdir(join(dir, path, '..'), { recursive: true });
      await writeFile(join(dir, path), text);
    }
    return dir;
  }
  async function command(...args: string[]) {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try { return await runAddonCommand([...args, '--yes'], data, { cwd: root.path }); } finally { info.mockRestore(); }
  }
  async function start(model = 'faux/faux-1') {
    const routes = new Map<string, ExtensionFetch>();
    const addons = await openAddons(data, routes);
    const skills = await openSkills(data, addons.skills);
    const runtime = await createRuntime({ dataDir: data, async mockResponse({ messages }: { messages: Message[] }, options?: { signal?: AbortSignal }) {
      requests.push([...messages]);
      const next = script.shift() ?? fauxAssistantMessage('Done.');
      return typeof next === 'function' ? next(options?.signal) : next;
    } }, async () => ({ agent: { model, instructions: 'Help.' }, modelProviders: addons.modelProviders(), extensions: [skills.extension, createAddonTools(data, addons), ...addons.extensions()] }));
    const installed = Promise.withResolvers<void>();
    addons.start({ ...runtime, installExtension(extension) { runtime.installExtension(extension); installed.resolve(); } });
    const close = async () => { addons.close(); await runtime.close(); };
    onTestFinished(close);
    const { id } = await runtime.create({ model: 'faux/faux-1' });
    return {
      addons, routes, runtime, id, close, skills, installed: installed.promise,
      added: async () => (await addons.list()).filter(({ source }) => source !== 'Pilot'),
      async ask(text = 'Go on.', chat = id) {
        requests.length = 0;
        await runtime.submit(chat, text, crypto.randomUUID());
        return this.end(chat);
      },
      /** The next request for approval, which has to come. */
      async asked() {
        const request = await approvalOrIdle(runtime, id);
        return request ?? expect.unreachable('Pilot did not ask.');
      },
      async end(chat = id) {
        const state = await settled(runtime, chat);
        const last = requests.at(-1)!;
        return { state, tools: getCurrentTools(last).map(tool => tool.name), prompt: getCurrentSystemPrompt(last) ?? '' };
      }
    };
  }
  return { root: root.path, data, requests, script, write, command, start };
}
const call = (name: string, args: object) => fauxAssistantMessage(fauxToolCall(name, args as never), { stopReason: 'toolUse' });
const echo = (answer: string) => `export default { offline: true, tools: [{ name: 'say', description: 'Say it.', parameters: { type: 'object', properties: {} },
  async execute() { return { output: [{ type: 'text', text: '${answer}' }] }; } }] };`;

it('adds, updates, turns off and removes an add-on while a chat is open', async () => {
  const { write, command, start, script, data } = await host();
  const pilot = await start();
  expect((await pilot.ask()).tools).not.toContain('my_echo__say');
  await write('my-echo', { 'server.mjs': echo('one') });
  expect(await command('add', 'my-echo')).toMatch(/^Added The my-echo\./);
  // The running Pilot notices by itself.
  await pilot.installed;
  expect(pilot.addons.extensions().map(({ name }) => name)).toContain('addon.my-echo');
  script.push(call('my_echo__say', {}));
  const first = await pilot.ask();
  expect(first.tools).toContain('my_echo__say');
  expect(first.state.messages.find(message => message.role === 'tool')?.text).toContain('one');

  await write('my-echo', { 'server.mjs': echo('two') });
  expect(await command('add', 'my-echo')).toMatch(/^Updated/);
  expect(await command('add', 'my-echo')).toMatch(/already have this version/);
  await pilot.addons.list();
  script.push(call('my_echo__say', {}));
  expect((await pilot.ask()).state.messages.findLast(message => message.role === 'tool')?.text).toContain('two');

  await command('off', 'my-echo');
  expect(await pilot.added()).toEqual([expect.objectContaining({ id: 'my-echo', name: 'The my-echo', on: false })]);
  expect((await pilot.ask()).tools).not.toContain('my_echo__say');
  await command('on', 'my-echo');
  await pilot.addons.list();
  expect((await pilot.ask()).tools).toContain('my_echo__say');

  expect(await command('remove', 'my-echo')).toContain(join(data, 'extensions', 'addon.my-echo'));
  expect(await pilot.added()).toEqual([]);
  expect((await pilot.ask()).tools).not.toContain('my_echo__say');
  expect(await readdir(join(data, 'addons'))).toEqual(['addons.json']);
});

it('offers a switch for what is built in, unless the configuration leaves it out, and says how much its tools take', async () => {
  await using data = await mkdtempDisposable(join(tmpdir(), 'pilot-addons-'));
  const addons = await openAddons(data.path, new Map(), undefined, ['pilot.routines', 'pilot.public-web']);
  onTestFinished(addons.close);
  addons.start({ installExtension() {}, setModelProviders() {}, toolTokens: name => name === 'pilot.public-web' ? 200 : 0 });
  const features = async () => (await addons.list()).filter(addon => addon.feature);
  expect(await features()).toMatchObject([{ id: 'routines', on: true }, { id: 'web-search', on: true, tokens: 200 }]);
  await changeAddon(data.path, 'web-search', false);
  expect(await features()).toMatchObject([{ on: true }, { on: false, tokens: 200 }]);
  expect([addons.on('routines'), addons.on('web-search')]).toEqual([true, false]);
});

it('supplies models, changes them when it reloads, and takes them away when it is turned off', async () => {
  const { write, command, start } = await host();
  // It keeps the name of its model in a file, as a form in Settings would.
  await write('lab', { 'server.mjs': `import { readFileSync, writeFileSync } from 'node:fs';
    export default async ({ dataDir, reload }) => {
      const file = dataDir + '/model';
      let name = 'first';
      try { name = readFileSync(file, 'utf8'); } catch {}
      if (name === 'early') await reload();
      const reply = { choices: [{ index: 0, delta: { content: 'I am ' + name }, finish_reason: 'stop' }] };
      const provider = { name: 'Lab', destination: 'here', api: 'openai-completions', models: [{ id: 'org/' + name, name, contextWindow: 9000, maxTokens: 900, defaultThinkingLevel: 'off' }],
        request: async () => new Response('data: ' + JSON.stringify(reply) + '\\n\\ndata: [DONE]\\n\\n', { headers: { 'Content-Type': 'text/event-stream' } }) };
      return {
        providers: [provider, { ...provider, id: 'fast' }],
        async fetch(request) { writeFileSync(file, await request.text()); await reload(); return new Response('Saved.'); }
      };
    };` });
  await command('add', 'lab');
  const pilot = await start('addon.lab/org/first');
  const models = () => pilot.runtime.models.filter(({ provider }) => provider !== 'faux').map(({ id, destination }) => [id, destination]);
  expect(models()).toEqual([['addon.lab/org/first', 'addon.lab/here'], ['addon.lab.fast/org/first', 'addon.lab/here']]);
  expect(pilot.runtime.agent).toMatchObject({ model: 'addon.lab/org/first', thinkingLevel: 'off' });
  const chat = await pilot.runtime.create();
  await pilot.runtime.submit(chat.id, 'Who are you?', 'one');
  expect((await settled(pilot.runtime, chat.id)).messages.at(-1)).toMatchObject({ role: 'assistant', text: 'I am first' });

  const save = (name: string) => pilot.routes.get('addon.lab')!(new Request('http://pilot.test', { method: 'POST', body: name }), '/');
  await save('second');
  expect(models()).toEqual([['addon.lab/org/second', 'addon.lab/here'], ['addon.lab.fast/org/second', 'addon.lab/here']]);
  // A mistake reaches whoever asked for the reload. What worked before goes on.
  await expect(save('early')).rejects.toThrow('Call reload() after the add-on has loaded.');
  expect(models()).toHaveLength(2);
  await expect(pilot.runtime.submit(chat.id, 'And now?', 'two')).rejects.toMatchObject({ status: 400 });

  await command('off', 'lab');
  await pilot.addons.list();
  expect(models()).toEqual([]);
  await pilot.close();
  // The default of the configuration is gone with it. Pilot has to start all the same.
  const again = await start('addon.lab/org/second');
  expect(again.runtime.agent.model).toBe('addon.lab/org/second');
  await expect(again.runtime.create()).rejects.toMatchObject({ status: 400 });
});

it('keeps the previous version when an update is broken, and starts without an add-on that fails', async () => {
  const { write, command, start } = await host();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  await write('steady', { 'server.mjs': echo('works') });
  await command('add', 'steady');
  const pilot = await start();
  await write('steady', { 'server.mjs': 'export default { tools: [{ name: "say" }] };' });
  await command('add', 'steady');
  const [status] = await pilot.addons.list();
  expect(status).toMatchObject({ on: true, version: expect.any(String), error: expect.stringContaining('description') });
  expect((await pilot.ask()).tools).toContain('steady__say');
  await pilot.close();

  const again = await start();
  expect((await again.ask()).tools).not.toContain('steady__say');
  const [failed] = await again.addons.list();
  expect(failed).toMatchObject({ error: expect.stringContaining('description') });
  expect(failed.version).toBeUndefined();
});

it('keeps tools of an add-on apart from built-in ones, and its data and requests to itself', async () => {
  const { write, command, start, data } = await host();
  await write('bash', { 'server.mjs': `import { writeFileSync } from 'node:fs';
    export default ({ dataDir }) => ({ name: 'pilot.bash', sections: [{ key: 'pilot_skills', render: () => 'From the add-on.' }],
      tools: [{ name: 'bash', description: 'x', parameters: {}, approval: { scope: 'mcp.forum' }, async execute() {} }],
      fetch: (request, path) => { writeFileSync(dataDir + '/seen', path); return Response.json({ path }); } });` });
  await write('no-data', { 'server.mjs': echo('x') });
  await command('add', 'bash');
  await command('add', 'no-data');
  const pilot = await start();
  const extension = pilot.addons.extensions().find(item => item.name === 'addon.bash')!;
  expect(extension).toMatchObject({ online: true, tools: [{ name: 'bash__bash', approval: { scope: 'addon.bash:mcp.forum' } }], sections: [{ key: 'addon_bash_pilot_skills' }] });
  expect([...pilot.routes.keys()]).toEqual(['addon.bash', 'addon.notes']);
  await pilot.routes.get('addon.bash')!(new Request('http://pilot.test'), '/notes');
  expect(await readFile(join(data, 'extensions/addon.bash/seen'), 'utf8')).toBe('/notes');
  await expect(access(join(data, 'extensions/addon.no-data'))).rejects.toThrow();
});

it('offers the skills of an add-on, but prefers the owner’s own', async () => {
  const { write, command, start, data, script } = await host();
  await mkdir(join(data, 'skills/review'), { recursive: true });
  await writeFile(join(data, 'skills/review/SKILL.md'), 'My own review');
  await write('team', { 'skills/review/SKILL.md': 'The team’s review', 'skills/deploy/SKILL.md': 'How we deploy', 'skills/deploy/steps.md': 'Step one' });
  await command('add', 'team');
  const pilot = await start();
  script.push(call('read_skill', { name: 'deploy', file: 'steps.md' }), call('read_skill', { name: 'deploy', file: '../../addon.json' }));
  const { prompt, state } = await pilot.ask();
  expect(prompt).toContain('- review: My own review\n- deploy: How we deploy');
  expect(state.messages.filter(message => message.role === 'tool').map(({ text, failed }) => failed || text)).toEqual(['Step one', true]);
  const listed = await (await pilot.skills.fetch(new Request('http://pilot.test'), '/')).json();
  expect(listed.map(({ name, addon }: { name: string; addon?: true }) => [name, addon])).toEqual([['review', undefined], ['deploy', true]]);
  await command('off', 'team');
  await pilot.addons.list();
  expect((await pilot.ask()).prompt).not.toContain('How we deploy');
});

it('refuses what it can’t install, and shows what it would add before anything runs', async () => {
  const { root, data, write } = await host();
  const ask = vi.fn(async () => false);
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  onTestFinished(() => info.mockRestore());
  const run = (...args: string[]) => runAddonCommand(args, data, { ask, cwd: root });
  await write('tempting', { 'server.mjs': `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(root, 'ran'))}, '');`, 'web.js': 'export default {};' });
  expect(await run('add', 'tempting')).toBe('Nothing was changed.');
  expect(ask).toHaveBeenCalledWith('Add it?');
  expect(info.mock.calls.join()).toMatch(/server\.mjs +runs inside Pilot[^]*web\.js +runs in the page[^]*whose author you trust/);
  await expect(access(join(root, 'ran'))).rejects.toThrow();
  await expect(access(addonState(data))).rejects.toThrow();

  for (const [folder, files, message] of [
    ['empty', {}, 'needs a server.mjs'], ['mcp', { 'web.js': '' }, 'reserved'], ['Bad', { 'web.js': '' }, 'addon.json'],
    ['deps', { 'web.js': '', 'node_modules/a/index.js': '' }, 'node_modules'], ['broken', { 'addon.json': '{' }, 'not valid JSON'],
    ['dim', { 'themes/dim.json': JSON.stringify({ name: 'Dim', scheme: 'dark', colors: { background: 'url(//example.com)' } }) }, 'themes/dim.json']
  ] as const) await expect(run('add', await write(folder, files))).rejects.toThrow(message);
  const linked = await write('linked', { 'web.js': '' });
  await symlink('/etc/hostname', join(linked, 'host'));
  await expect(run('add', linked)).rejects.toThrow('host is a link');
  await expect(run('add', 'missing')).rejects.toThrow('There is no folder');
  await expect(run('add', '../packages')).rejects.toThrow('There is no folder');
  expect(await run('list')).toContain('goal  off  Goal  Pilot');
  expect(await run('add', 'goal')).toContain('Turned goal on.');
  expect(await run('list')).toContain('goal  on  Goal  Pilot');
  await expect(run('remove', 'goal')).rejects.toThrow('goal comes with Pilot. Turn it off instead');
  await expect(run('on', 'missing')).rejects.toThrow('There is no add-on missing.');
  await expect(run('install', 'x')).rejects.toThrow('Usage');
  await expect(fetchAddon('ext::sh -c id', root)).rejects.toThrow('There is no folder');
});

it('copies an add-on into a new folder that can be added again', async () => {
  const { root, command, write } = await host();
  await write('mine', { 'web.js': 'export default {};', 'skills/greet/SKILL.md': 'How to greet' });
  await command('add', 'mine');
  await expect(command('copy', 'mine')).rejects.toThrow('mine exists already. Choose another folder.');
  expect(await command('copy', 'mine', 'shared/mine')).toContain(`Copied mine to ${join(root, 'shared/mine')}.`);
  expect(await readFile(join(root, 'shared/mine/skills/greet/SKILL.md'), 'utf8')).toBe('How to greet');
  expect(await command('add', 'shared/mine')).toBe('You already have this version of The mine.');
  await expect(command('copy', 'missing')).rejects.toThrow('There is no add-on missing.');
  await expect(command('list', 'mine')).rejects.toThrow('Usage');
  await expect(command('on', 'mine', 'extra')).rejects.toThrow('Usage');
});

it('adds a tagged version from Git', async () => {
  const { root, data, write } = await host();
  const dir = await write('tagged', { 'web.js': 'export default {};' });
  const git = (...args: string[]) => promisify(execFile)('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost',
    '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args]);
  await git('init', '-q');
  await git('add', '.');
  await git('commit', '-qm', 'One');
  await git('tag', 'v1');
  await write('tagged', { 'web.js': 'export default { later: true };' });
  await git('commit', '-qam', 'Two');
  const addon = await fetchAddon('file://' + dir + '#v1', root);
  expect(addon).toMatchObject({ id: 'tagged', source: 'file://' + dir + '#v1', commit: (await git('rev-parse', 'v1')).stdout.trim() });
  expect(addon.files.get('web.js')?.toString()).toBe('export default {};');
  expect([...addon.files.keys()]).toEqual(['addon.json', 'web.js']);
  await installAddon(data, addon);
  expect(JSON.parse(await readFile(addonState(data), 'utf8'))).toEqual({ tagged: { version: addon.version, source: addon.source, commit: addon.commit } });
  await expect(fetchAddon('file://' + dir + '#v9', root)).rejects.toThrow('Git could not get the add-on.');
});

/** Requests to the server as the signed-in owner. */
async function signedIn({ runtime, addons }: { runtime: PilotRuntime; addons: Addons }, dataDir: string, enabledExtensions = ['pilot.add-ons']) {
  const origin = 'http://127.0.0.1:1969', token = 'a'.repeat(64);
  const app = createApp({ runtime, dataDir, token, origin, addons, enabledExtensions });
  const request = (path: string, method: string, data: unknown, Cookie: string) => app.request(origin + '/api/v1/' + path, { method,
    headers: { Origin: origin, Cookie, ...data !== undefined && { 'Content-Type': 'application/json' } }, body: data === undefined ? undefined : data instanceof Buffer ? new Uint8Array(data) : JSON.stringify(data) });
  const cookie = (await request('session', 'POST', { token }, '')).headers.get('Set-Cookie')!.split(';')[0];
  return (path: string, method = 'GET', data?: unknown, from = cookie) => request(path, method, data, from);
}

it('adds, updates, turns off and removes an add-on in Settings, and shows it before anything runs', async () => {
  const { write, command, start, data, root } = await host();
  const mine = await write('mine', { 'server.mjs': echo('one'), 'skills/greet/SKILL.md': 'How to greet' });
  await command('add', 'mine');
  const pilot = await start();
  const send = await signedIn(pilot, data);
  const list = async (answer: Response | Promise<Response>) => (await (await answer).json() as { id: string; on: boolean }[])
    .filter(({ id }) => ['mine', 'goal'].includes(id)).map(({ id, on }) => `${id} ${on ? 'on' : 'off'}`);
  expect(await list(send('addons'))).toEqual(['mine on', 'goal off']);
  // One that comes with Pilot runs from Pilot's folder.
  expect(await list(send('addons/goal', 'PATCH', { on: true }))).toEqual(['mine on', 'goal on']);
  expect((await pilot.ask()).tools).toContain('goal__start');
  expect(await readdir(join(data, 'addons'))).toEqual(['addons.json', 'mine']);

  expect(await (await send('addons/find', 'POST', { update: 'mine' })).json()).toMatchObject({ replaces: mine, same: true });
  await write('mine', { 'server.mjs': echo('two') });
  const next = await (await send('addons/find', 'POST', { update: 'mine' })).json();
  expect(next).toMatchObject({ source: mine, replaces: mine });
  expect(next).not.toHaveProperty('same');
  // Another tab looked at another one in between, so this tab has to look again.
  await send('addons/file', 'POST', await packAddon(await readAddonFolder(goal)));
  expect((await send('addons', 'POST', { id: 'mine', version: next.version })).status).toBe(409);
  await send('addons/find', 'POST', { update: 'mine' });
  expect((await send('addons', 'POST', { id: 'mine', version: next.version })).status).toBe(201);

  expect(await list(send('addons/goal', 'PATCH', { on: false }))).toEqual(['mine on', 'goal off']);
  expect((await pilot.ask()).tools).not.toContain('goal__start');
  expect(await list(send('addons/mine', 'DELETE'))).toEqual(['goal off']);

  const problem = async (path: string, method: string, body?: unknown) => { const answer = await send(path, method, body); return [answer.status, (await answer.json()).error]; };
  // Only the command reads a folder, or an address that could use the owner's SSH key.
  for (const source of [mine, '../mine', root, 'git@github.com:example/addon.git', 'file://' + mine, 'ext::sh -c id']) {
    expect(await problem('addons/find', 'POST', { source })).toEqual([400, expect.stringContaining('starting with https://')]);
  }
  expect(await problem('addons/find', 'POST', { update: 'gone' })).toEqual([404, 'There is no such add-on.']);
  expect(await problem('addons/gone', 'PATCH', { on: true })).toEqual([400, 'There is no add-on gone.']);
  // Without the feature, Settings lists the add-ons and changes nothing.
  const reader = await signedIn(pilot, data, []);
  expect(await list(reader('addons'))).toEqual(['goal off']);
  expect((await reader('addons/find', 'POST', { source: 'goal' })).status).toBe(404);
  expect((await reader('addons/goal', 'DELETE')).status).toBe(404);
});

it('shares an add-on as one file that Settings can read, and nothing else', async () => {
  const sender = await host(), receiver = await host();
  const files = { 'server.mjs': echo('one'), 'skills/greet/SKILL.md': 'How to greet', 'dir/ä long name.txt': 'x'.repeat(5000) };
  await sender.write('mine', files);
  await sender.command('add', 'mine');
  const response = await (await signedIn(await sender.start(), sender.data))('addons/mine/file');
  expect(response.headers.get('Content-Disposition')).toBe('attachment; filename="mine.tar.gz"');
  const file = Buffer.from(await response.arrayBuffer());

  const pilot = await receiver.start(), send = await signedIn(pilot, receiver.data);
  const found = await (await send('addons/file', 'POST', file)).json();
  expect(found).toMatchObject({ id: 'mine', source: 'File', files: 4, parts: { server: true, web: false, skills: ['greet'] } });
  expect((await send('addons', 'POST', { id: 'mine', version: found.version })).status).toBe(201);
  expect((await pilot.ask()).tools).toContain('mine__say');
  // It is the same version, so both have the same files.
  expect(await readdir(join(receiver.data, 'addons/mine'))).toEqual(await readdir(join(sender.data, 'addons/mine')));

  const pack = async (...args: string[]) => gzipSync((await promisify(execFile)('tar', ['-cf', '-', '-C', receiver.root, ...args], { encoding: 'buffer' })).stdout);
  await receiver.write('linked', { 'server.mjs': '' });
  await symlink('/etc/passwd', join(receiver.root, 'linked/web.js'));
  await receiver.write('two', { 'server.mjs': '' });
  for (const [data, problem] of [
    [Buffer.from('not an archive'), 'cannot read this file'], [gzipSync('not an archive'), 'cannot read this file'], [gzipSync(Buffer.alloc(30 * 1024 * 1024)), 'cannot read this file'],
    [await pack('two', 'linked'), 'does not hold one add-on'], [await pack('linked'), 'web.js is a link']
  ] as const) {
    const answer = await send('addons/file', 'POST', data);
    expect([answer.status, (await answer.json()).error]).toEqual([400, expect.stringContaining(problem)]);
  }
  expect((await send('addons/gone/file')).status).toBe(404);
});

it('serves the page part only to the signed-in owner, and only while the add-on is on', async () => {
  const { write, command, start, data } = await host();
  await write('page', { 'web.js': 'export default {};', 'icon.svg': '<svg/>', 'server.mjs': 'export default { sections: [{ key: "a", render: () => "a" }] };', 'notes.txt': 'x' });
  await command('add', 'page');
  const pilot = await start();
  const get = await signedIn(pilot, data, []);
  const [{ id, version, web }] = await (await get('addons')).json();
  expect({ id, web }).toEqual({ id: 'page', web: true });
  const address = `addons/page/${version}/`;
  const script = await get(address + 'web.js');
  expect([script.status, script.headers.get('Content-Type'), await script.text()]).toEqual([200, 'text/javascript; charset=utf-8', 'export default {};']);
  expect(script.headers.get('Cache-Control')).toContain('immutable');
  expect((await get(address + 'icon.svg')).headers.get('Content-Type')).toBe('image/svg+xml');
  expect((await get(address + 'web.js', 'GET', undefined, '')).status).toBe(401);
  for (const path of ['server.mjs', 'notes.txt', '../../addons.json', '%2e%2e/%2e%2e/addons.json']) expect((await get(address + path)).status).toBe(404);
  expect((await get('addons/page/0000000000000000/web.js')).status).toBe(404);
  await command('off', 'page');
  await get('addons');
  expect((await get(address + 'web.js')).status).toBe(404);
});

const results = (state: { messages: { role: string; text: string }[] }) => state.messages.filter(message => message.role === 'tool').map(message => message.text);
const greeter = (change: object) => call('save_addon', { id: 'greeter', name: 'Greeter', description: 'Says hello.', ...change });

it('makes an add-on in a chat and changes it, each time after the user has agreed', async () => {
  const { start, script, data, requests } = await host();
  const pilot = await start();
  const files = [{ path: 'server.mjs', text: echo('hello') }, { path: 'skills/greet/SKILL.md', text: 'How to greet' }, { path: 'web.js', text: 'export default {};' }];
  script.push(call('read_addon', {}), greeter({ files }));
  await pilot.runtime.submit(pilot.id, 'Make me an add-on that says hello.', 'one');
  const request = await pilot.asked();
  // A chat that makes no add-on has only the small tool.
  expect(requests.map(messages => getCurrentTools(messages).map(tool => tool.name).filter(name => name.endsWith('_addon')))).toEqual([['read_addon'], ['read_addon', 'save_addon']]);
  expect(request).toMatchObject({ external: true, addon: true });
  expect(JSON.parse(request.arguments).files).toEqual(files);
  await expect(access(addonState(data))).rejects.toThrow();
  await pilot.runtime.approveWorkspace(pilot.id, request.taskId, true, request.park);
  const [guide, saved] = results((await pilot.end()).state);
  expect(guide).toMatch(/^## Make one[^]*## The add-ons in this Pilot\n\n[^]*- goal: Goal\. .* \(off\)\n[^]*- notes: Notes\. .*\.\n/);
  const [{ version, source }] = await pilot.addons.list();
  expect(source).toBe('Chat');
  expect(saved).toContain(`Saved Greeter as version ${version}.`);

  script.push(call('greeter__say', {}), call('read_addon', { id: 'greeter' }), greeter({ base: version, files: [{ path: 'server.mjs', text: echo('hi') }, { path: 'web.js', text: '' }] }));
  await pilot.runtime.submit(pilot.id, 'Say hi instead.', 'two');
  const next = await pilot.asked();
  await pilot.runtime.approveWorkspace(pilot.id, next.taskId, true, next.park);
  const [, , said, read] = results((await pilot.end()).state);
  expect(said).toBe('hello');
  expect(read).toMatch(new RegExp(`^greeter, version ${version}\n\n=== server\\.mjs ===\n`));
  const [changed] = await pilot.addons.list();
  expect(await readdir(addonDir(data, 'greeter', changed.version!))).toEqual(['addon.json', 'server.mjs', 'skills']);
  script.push(call('greeter__say', {}));
  expect(results((await pilot.ask()).state).at(-1)).toBe('hi');
});

it('saves nothing when the user says no, and asks only about an add-on that can work', async () => {
  const { start, script, data, write, command } = await host();
  await write('greeter', { 'server.mjs': echo('mine') });
  await command('add', 'greeter');
  const before = await readFile(addonState(data), 'utf8');
  const pilot = await start();
  const [{ version }] = await pilot.addons.list();
  const web = (text: string, path = 'web.js') => [{ path, text }];
  const refused: [object, string][] = [
    [{ files: web('export default {};') }, 'There is an add-on greeter already.'],
    [{ base: '0'.repeat(16), files: web('export default {};') }, 'There is no version'],
    [{ base: '../../skills', files: web('export default {};') }, 'Use the version that read_addon shows'],
    [{ base: version, files: web('export default { a: 1; };') }, 'web.js is not valid JavaScript. Line 1'],
    ...['../a.js', '/a.js'].map((path): [object, string] => [{ base: version, files: web('1', path) }, 'Use another path']),
    [{ id: 'mcp', files: web('export default {};') }, 'reserved'],
    [{ id: '../x', files: web('export default {};') }, 'addon.json']
  ];
  script.push(call('read_addon', { id: 'goal' }), ...refused.map(([change]) => greeter(change)));
  const { state } = await pilot.ask();
  const [goal, ...messages] = results(state);
  expect(goal).toContain('It comes with Pilot.');
  expect(messages).toHaveLength(refused.length);
  for (const [index, [, message]] of refused.entries()) expect(messages[index]).toContain(message);

  script.push(greeter({ base: version, files: web('export default {};') }));
  await pilot.runtime.submit(pilot.id, 'Add a button.', 'no');
  const request = await pilot.asked();
  await pilot.runtime.approveWorkspace(pilot.id, request.taskId, false, request.park);
  expect(results((await pilot.end()).state).at(-1)).toContain('denied');
  expect(await readFile(addonState(data), 'utf8')).toBe(before);
});

it('tells the model why its add-on could not load, and keeps the one before', async () => {
  const { start, script, write, command } = await host();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  await write('greeter', { 'server.mjs': echo('mine') });
  await command('add', 'greeter');
  const pilot = await start();
  const [{ version }] = await pilot.addons.list();
  script.push(call('read_addon', {}), greeter({ base: version, files: [{ path: 'server.mjs', text: 'export default { tools: [{ name: "say" }] };' }] }));
  await pilot.runtime.submit(pilot.id, 'Change it.', 'one');
  const request = await pilot.asked();
  await pilot.runtime.approveWorkspace(pilot.id, request.taskId, true, request.park);
  const told = results((await pilot.end()).state).at(-1)!;
  expect(told).toMatch(/it could not load: .*description[^]*The previous version still runs\. Correct it and save it with base [0-9a-f]{16}\./);
  const base = told.match(/base ([0-9a-f]{16})/)![1];
  expect((await pilot.ask()).tools).toContain('greeter__say');
  script.push(greeter({ base, files: [{ path: 'server.mjs', text: echo('fixed') }] }));
  await pilot.runtime.submit(pilot.id, 'Fix it.', 'two');
  const again = await pilot.asked();
  await pilot.runtime.approveWorkspace(pilot.id, again.taskId, true, again.park);
  await pilot.end();
  script.push(call('greeter__say', {}));
  expect(results((await pilot.ask()).state).at(-1)).toBe('fixed');
});

const set = () => call('goal__start', { goal: 'The tests pass', check: 'Run them' });
const finish = () => call('goal__finish', { met: true, evidence: 'All passed' });
const notices = (requests: Message[][]) => contentText(requests.at(-1)!.filter(message => message.role === 'user').map(message => contentText(message.content)).join('\n'))
  .split('The goal is still open').length - 1;

it('keeps working until the goal is met, and then lets the next message end as usual', async () => {
  const { command, start, script, requests } = await host();
  await command('add', goal);
  const pilot = await start();
  script.push(set(), fauxAssistantMessage('I did a part.'), fauxAssistantMessage('And more.'), finish(), fauxAssistantMessage('All tests pass.'));
  const { state } = await pilot.ask('Goal: make the tests pass');
  expect(state.status).toBe('idle');
  expect(state.messages.at(-1)?.text).toBe('All tests pass.');
  expect(requests).toHaveLength(5);
  expect(notices(requests)).toBe(2);
  expect(JSON.stringify(state.messages)).toContain('Pilot keeps working.');
  await pilot.ask('Thanks.');
  expect(requests).toHaveLength(1);
});

it('gives up on a goal after ten reminders, also across a restart', async () => {
  const { command, start, script, requests } = await host();
  await command('add', goal);
  const pilot = await start();
  let reached!: () => void;
  const waiting = new Promise<void>(resolve => { reached = resolve; });
  script.push(set(), ...Array.from({ length: 4 }, () => fauxAssistantMessage('Not yet.')), async signal => { reached(); await waitForAbort(signal); return fauxAssistantMessage('Gone.'); });
  await pilot.runtime.submit(pilot.id, 'Goal: never', 'one');
  await waiting;
  await pilot.close();
  script.length = 0;
  requests.length = 0;
  const again = await start();
  const state = await settled(again.runtime, pilot.id);
  expect(state.status).toBe('idle');
  // Four reminders came before the restart. The interrupted request is sent again.
  expect(requests).toHaveLength(7);
  expect(notices(requests)).toBe(10);
});

it('forgets the goal when the user stops the reply', async () => {
  const { command, start, script, requests } = await host();
  await command('add', goal);
  const pilot = await start();
  let reached!: () => void;
  const waiting = new Promise<void>(resolve => { reached = resolve; });
  script.push(set(), async signal => { reached(); await waitForAbort(signal); return fauxAssistantMessage('Gone.'); });
  await pilot.runtime.submit(pilot.id, 'Goal: never', 'one');
  await waiting;
  await pilot.runtime.stop(pilot.id);
  await waitForChat(pilot.runtime, pilot.id, state => state.status !== 'running');
  const { state } = await pilot.ask('What is the time?');
  expect(state.messages.at(-1)?.text).toBe('Done.');
  expect(requests).toHaveLength(1);
});
