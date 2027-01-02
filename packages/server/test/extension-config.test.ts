import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { selectsHostModule } from '../src/config-file.ts';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-extension-config-'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});
async function load(source = '') {
  const path = join(root, 'pilot.toml');
  await writeFile(path, source);
  return loadConfig(path);
}

it('reads an opt-in Telegram routine destination from the host configuration', async () => {
  expect((await load()).routineChannel).toBeUndefined();
  for (const channel of ['@my_channel', '-1001234567890', -1001234567890]) {
    expect((await load('[telegram]\nroutine_channel = ' + JSON.stringify(channel))).routineChannel).toBe(String(channel));
  }
  await expect(load('[telegram]\nroutine_channel = ""')).rejects.toThrow('telegram.routine_channel');
});

it('allows private Telegram messages and routine posts to be enabled independently', async () => {
  expect((await load()).dmUserId).toBeUndefined();
  expect((await load('[telegram]\nroutine_channel = "@my_channel"')).dmUserId).toBeUndefined();
  expect(await load('[telegram]\ndm_user_id = 12345678901')).toMatchObject({ dmUserId: 12345678901, routineChannel: undefined });
  expect(await load('[telegram]\ndm_user_id = 123\nroutine_channel = "@my_channel"')).toMatchObject({ dmUserId: 123, routineChannel: '@my_channel' });
  for (const value of ['0', '-1001234567890', '"@alice"', '1.5']) {
    await expect(load('[telegram]\ndm_user_id = ' + value)).rejects.toThrow('telegram.dm_user_id');
  }
});

const docker = '\n[extensions.project_shell]\nimage="node:22-bookworm"\nvolume="pilot-project"';

const defaults = [
  'pilot.delegate', 'pilot.routines', 'pilot.questions', 'pilot.plan', 'pilot.system-diagnostics', 'pilot.web-artifacts', 'pilot.clock',
  'pilot.web-search', 'pilot.public-web', 'pilot.attachments', 'pilot.skills', 'pilot.add-ons', 'pilot.other-chats', 'pilot.mcp', 'pilot.coding', 'pilot.bash', 'eclipse'
];
const eclipse = { name: 'eclipse', file: resolve(import.meta.dirname, '../src/extensions/eclipse/notes.mjs') };

it('makes the same default extensions available locally and remotely', async () => {
  expect(await load()).toMatchObject({
    enabledExtensions: defaults, extensionModules: [eclipse],
    delegationEnabled: true, routinesEnabled: true, questionsEnabled: true, hostedSearchEnabled: true
  });
  expect((await load('[server]\norigin="https://pilot.example.test"')).enabledExtensions).toEqual(defaults);
  expect(await load('[extensions]\ncoding_root="./project"')).toMatchObject({
    codingRoot: join(root, 'project'), extensionModules: [eclipse], enabledExtensions: defaults
  });
});

it('lets operators exclude or explicitly select bundled Eclipse', async () => {
  expect(await load('[extensions]\ndisabled=["eclipse"]')).toMatchObject({
    enabledExtensions: defaults.filter(name => name !== 'eclipse'), extensionModules: []
  });
  expect(await load('[extensions]\nenabled=["eclipse"]')).toMatchObject({
    enabledExtensions: ['eclipse'], extensionModules: [eclipse]
  });
});

it('needs the source host only for explicitly selected module paths', () => {
  const modules = { ' example.notes ': './notes.mjs', eclipse: './pinned.mjs' };
  expect(selectsHostModule({ modules })).toBe(false);
  expect(selectsHostModule({ modules, disabled: ['example.notes'] })).toBe(false);
  expect(selectsHostModule({ enabled: ['eclipse'] })).toBe(false);
  expect(selectsHostModule({ modules, enabled: ['pilot.clock'] })).toBe(false);
  expect(selectsHostModule({ modules, add: [42] })).toBe(false);
  expect(selectsHostModule({ modules, add: ['example.notes'] })).toBe(true);
  expect(selectsHostModule({ modules, enabled: [' eclipse '] })).toBe(true);
});

it('keeps pinned Eclipse modules under explicit operator control', async () => {
  const pin = '\n[extensions.modules]\neclipse="./pinned/notes.mjs"';
  for (const selection of ['add', 'enabled']) {
    const config = await load(`[extensions]\n${selection}=["eclipse"]` + pin);
    expect(config.enabledExtensions.filter(name => name === 'eclipse')).toEqual(['eclipse']);
    expect(config.extensionModules).toEqual([{ name: 'eclipse', file: join(root, 'pinned/notes.mjs') }]);
  }
  const dormant = await load(pin);
  expect(dormant.enabledExtensions).not.toContain('eclipse');
  expect(dormant.extensionModules).toEqual([]);
});

it('enables delegation and workspace access independently', async () => {
  for (const [names, delegationEnabled, filesEnabled] of [
    [[], false, false],
    [['pilot.delegate'], true, false],
    [['pilot.workspace'], false, true],
    [['pilot.workspace', 'pilot.delegate'], true, true]
  ] as const) {
    const config = await load('[extensions]\nenabled=' + JSON.stringify(names) + '\nworkspace_root="./files"');
    expect(config).toMatchObject({
      delegationEnabled, workspaceRoot: filesEnabled ? join(root, 'files') : undefined
    });
  }
});

it('keeps the two opt-in readers and Code Mode reserved even when disabled', async () => {
  for (const name of ['pilot.workspace', 'pilot.project-read', 'codemode']) {
    await expect(load(`[extensions.modules]\n"${name}"="./override.mjs"`)).rejects.toThrow(`Cannot replace built-in extension ${name}.`);
  }
});

it('adds a local module and Code Mode without losing any default capabilities', async () => {
  const config = await load('[extensions]\nadd=[" example.notes ","codemode"]\n[extensions.modules]\n"example.notes"="./notes.mjs"\nunused="./missing.mjs"');
  expect(config.enabledExtensions).toEqual([...defaults, 'example.notes', 'codemode']);
  expect(config).toMatchObject({ hostedSearchEnabled: true, delegationEnabled: true, routinesEnabled: true, questionsEnabled: true });
  expect(config.extensionModules).toEqual([eclipse, { name: 'example.notes', file: join(root, 'notes.mjs') }]);
  expect(console.warn).not.toHaveBeenCalled();
});

it('removes explicitly disabled defaults while retaining the remaining defaults', async () => {
  const disabled = ['pilot.web-search', 'pilot.public-web', 'pilot.delegate', 'pilot.routines', 'pilot.questions'];
  const config = await load('[extensions]\ndisabled=' + JSON.stringify(disabled));
  expect(config.enabledExtensions).toEqual(defaults.filter(name => !disabled.includes(name)));
  expect(config).toMatchObject({ hostedSearchEnabled: false, delegationEnabled: false, routinesEnabled: false, questionsEnabled: false });
  expect(console.warn).not.toHaveBeenCalled();
});

it('uses additions and exclusions together to replace a default tool module', async () => {
  const config = await load('[extensions]\nadd=["example.clock"]\ndisabled=[" pilot.clock "]\n[extensions.modules]\n"example.clock"="./clock.mjs"');
  expect(config.enabledExtensions).not.toContain('pilot.clock');
  expect(config.enabledExtensions).toEqual(expect.arrayContaining(['example.clock', 'pilot.public-web', 'pilot.web-search', 'pilot.delegate']));
  expect(config.extensionModules).toEqual([eclipse, { name: 'example.clock', file: join(root, 'clock.mjs') }]);
});

it.each([
  { enabled: [], hostedSearchEnabled: false },
  { enabled: ['pilot.system-diagnostics'], hostedSearchEnabled: false },
  { enabled: ['pilot.public-web'], hostedSearchEnabled: false },
  { enabled: ['pilot.web-search'], hostedSearchEnabled: true }
])('preserves the strict allowlist $enabled and warns that it replaces defaults', async ({ enabled, hostedSearchEnabled }) => {
  const config = await load('[extensions]\nenabled=' + JSON.stringify(enabled));
  expect(config).toMatchObject({
    enabledExtensions: enabled, extensionModules: [], hostedSearchEnabled, delegationEnabled: false, routinesEnabled: false, questionsEnabled: false
  });
  const warning = vi.mocked(console.warn).mock.calls.flat().join(' ');
  expect(warning).toContain('extensions.enabled');
  expect(warning).toContain('defaults');
  expect(warning).toContain('extensions.add');
  expect(warning).toContain('extensions.disabled');
});

it.each([
  'enabled=[]\nadd=[]',
  'enabled=[]\ndisabled=[]',
  'enabled=["pilot.clock"]\nadd=["codemode"]',
  'enabled=["pilot.clock"]\ndisabled=["pilot.clock"]',
  'add=["codemode"," codemode "]',
  'disabled=["pilot.clock"," pilot.clock "]',
  'add=["pilot.clock"]\ndisabled=["pilot.clock"]',
  'add=["unknown"]',
  'disabled=["pilot.web-seach"]'
])('rejects ambiguous or invalid extension selection: %s', async selection => {
  await expect(load('[extensions]\n' + selection)).rejects.toThrow();
});

it('requires a root for host reads', async () => {
  await expect(load('[extensions]\nenabled=["pilot.project-read"]')).rejects.toThrow('extensions.coding_root');
});

it('configures Docker with defaults or an explicit project tool allowlist', async () => {
  const project = { image: 'node:22-bookworm', volume: 'pilot-project' };
  expect(await load(docker)).toMatchObject({ projectShell: project, enabledExtensions: defaults });
  expect(console.warn).not.toHaveBeenCalled();
  expect((await load('[extensions]\nenabled=["pilot.coding","pilot.bash"]' + docker)).projectShell).toEqual(project);
  expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('Ignored extensions.project_shell'));
});

it.each([
  'disabled=["pilot.coding","pilot.bash"]',
  'enabled=["pilot.delegate","pilot.project-read"]\ncoding_root="./project"'
])('does not configure Docker when its tools are unavailable: %s', async selection => {
  const config = await load('[extensions]\n' + selection + docker);
  expect(config.projectShell).toBeUndefined();
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Ignored extensions.project_shell'));
});

it('adds selected MCP servers without dropping default web tools or enabling other servers', async () => {
  await writeFile(join(root, 'mcp.json'), JSON.stringify({ mcpServers: {
    docs: { url: 'https://docs.example.com/mcp' },
    off: { enabled: false, command: 'unsupported-and-must-not-load' },
    unselected: { command: 'unsupported-and-must-not-load' }
  } }));
  const config = await load('[mcp]\nconfig="mcp.json"\n[extensions]\nadd=["mcp.docs","mcp.off"]');
  expect(config.mcpServers).toEqual([{ name: 'docs', url: 'https://docs.example.com/mcp' }]);
  expect(config.enabledExtensions).toEqual(expect.arrayContaining(['mcp.docs', 'pilot.web-search', 'pilot.public-web', 'pilot.delegate']));
  expect(config.enabledExtensions).not.toContain('mcp.off');
  expect(config.enabledExtensions).not.toContain('mcp.unselected');
  expect(config.extensionModules).toEqual([eclipse]);
});

it('does not read an MCP config or load a module merely because its name is disabled', async () => {
  const config = await load('[mcp]\nconfig="missing.json"\n[extensions]\ndisabled=["mcp.private","example.private"]\n[extensions.modules]\n"example.private"="./missing.mjs"');
  expect(config.mcpServers).toEqual([]);
  expect(config.extensionModules).toEqual([eclipse]);
  expect(config).toMatchObject({ hostedSearchEnabled: true, delegationEnabled: true });
});
