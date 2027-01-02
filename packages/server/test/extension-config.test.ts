import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';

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

it('enables nothing beyond a strict allowlist and warns that it replaces defaults', async () => {
  expect(await load('[extensions]\nenabled=["pilot.public-web"]')).toMatchObject({
    enabledExtensions: ['pilot.public-web'], extensionModules: [],
    hostedSearchEnabled: false, delegationEnabled: false, routinesEnabled: false, questionsEnabled: false
  });
  expect(vi.mocked(console.warn).mock.calls.flat().join(' ')).toContain('extensions.enabled');
});

it.each([
  'enabled=["pilot.clock"]\nadd=["codemode"]',
  'add=["pilot.clock"]\ndisabled=["pilot.clock"]',
  'disabled=["pilot.web-seach"]'
])('rejects ambiguous or invalid extension selection: %s', async selection => {
  await expect(load('[extensions]\n' + selection)).rejects.toThrow();
});

it('configures Docker with defaults or an explicit project tool allowlist', async () => {
  const project = { image: 'node:22-bookworm', volume: 'pilot-project' };
  expect(await load(docker)).toMatchObject({ projectShell: project, enabledExtensions: defaults });
  expect(console.warn).not.toHaveBeenCalled();
  expect((await load('[extensions]\nenabled=["pilot.coding","pilot.bash"]' + docker)).projectShell).toEqual(project);
  expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('Ignored extensions.project_shell'));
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
