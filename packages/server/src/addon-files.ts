import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, mkdtempDisposable, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { bool, compile, map, obj, oneOf, opt, str, type Static } from '@earendil-works/pi-schema';
import { replacePrivateFile } from './private-file.ts';

const limits = { files: 1000, bytes: 20 * 1024 * 1024 };
const idPattern = '^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$';
const versionPattern = '^[0-9a-f]{16}$';
// Tools of the add-on `mcp` would look like those of an MCP server.
const reserved = ['mcp', 'pilot'];

const manifest = compile(obj({
  id: str({ pattern: idPattern, maxLength: 24 }),
  name: str({ minLength: 1, maxLength: 60 }),
  description: str({ minLength: 1, maxLength: 300 }),
  on: opt(bool()), builtIn: opt(bool())
}, { open: true }));
const saved = compile(map(obj({
  version: str({ pattern: versionPattern }), source: str(), commit: opt(str()), off: opt(bool())
})));

const color = str({ pattern: '^#[0-9A-Fa-f]{6}$' });
const themeSchema = obj({
  name: str({ minLength: 1, maxLength: 40 }), scheme: oneOf(['light', 'dark']),
  colors: obj({
    background: color, text: color, accent: color, red: color, orange: color, yellow: color, green: color, cyan: color, blue: color, magenta: color,
    selection: opt(color), surface: opt(color), sidebar: opt(color)
  })
});
const theme = compile(themeSchema);

/** Colors for the page. It builds the styles itself, so a theme contains no code. */
export type AddonTheme = Static<typeof themeSchema> & { id: string };
export type SavedAddon = { version: string; source: string; commit?: string; off?: boolean };
export type AddonParts = { server: boolean; web: boolean; skills: string[]; themes: string[] };
export type AddonFiles = { id: string; name: string; description: string; version: string; parts: AddonParts; themes: AddonTheme[]; files: Map<string, Buffer>;
  /** Only for one of Pilot’s own: it is on until the owner turns it off. */
  on?: boolean;
  /** Only for one of Pilot’s own: its page part is built into the web client. */
  builtIn?: boolean };
export type FoundAddon = AddonFiles & { source: string; commit?: string };

export const addonRoot = (dataDir: string) => join(dataDir, 'addons');
export const addonState = (dataDir: string) => join(addonRoot(dataDir), 'addons.json');
export const addonDir = (dataDir: string, id: string, version: string) => join(addonRoot(dataDir), id, version);
/** Its name among the extensions, and the folder of its own data. */
export const addonName = (id: string) => 'addon.' + id;

export async function readAddons(dataDir: string): Promise<Record<string, SavedAddon>> {
  const text = await readFile(addonState(dataDir), 'utf8').catch(error => { if (error.code === 'ENOENT') return '{}'; throw error; });
  let state: unknown;
  try { state = JSON.parse(text); } catch { /* Reported below. */ }
  if (!saved.check(state) || Object.keys(state).some(id => !new RegExp(idPattern).test(id) || reserved.includes(id))) {
    throw new Error(`${addonState(dataDir)} is damaged. Correct it, or remove it and add your add-ons again.`);
  }
  return state;
}

async function readFiles(root: string) {
  const files = new Map<string, Buffer>();
  let bytes = 0;
  async function visit(folder: string) {
    for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
      const path = folder + entry.name;
      if (path === '.git' || entry.name === '.DS_Store') continue;
      if (entry.name === 'node_modules') throw new Error('Leave out node_modules. Bundle what the add-on uses into server.mjs and web.js.');
      if (/[\\\x00-\x1f]/.test(path)) throw new Error(`Rename ${JSON.stringify(path)}.`);
      if (entry.isDirectory()) await visit(path + '/');
      else if (!entry.isFile()) throw new Error(`${path} is a link or a special file. An add-on can only have ordinary files.`);
      else {
        const data = await readFile(join(root, path));
        bytes += data.length;
        files.set(path, data);
        if (files.size > limits.files || bytes > limits.bytes) throw new Error(`An add-on can have up to ${limits.files} files and ${limits.bytes / 1024 / 1024} MB.`);
      }
    }
  }
  await visit('');
  return files;
}

function readJson(path: string, data: Buffer): unknown {
  try { return JSON.parse(data.toString()); } catch { throw new Error(path + ' is not valid JSON.'); }
}
const explain = (path: string, problems: readonly { path: string; message: string }[]) =>
  new Error(path + ': ' + problems.map(({ path, message }) => `${path} ${message}`.trim()).join(', '));

/** Check the files of an add-on without running anything in them. */
export function checkAddon(unsorted: ReadonlyMap<string, Buffer>): AddonFiles {
  const files = new Map([...unsorted].sort(([a], [b]) => a < b ? -1 : 1));
  const source = files.get('addon.json');
  if (!source) throw new Error('This folder has no addon.json.');
  const info = readJson('addon.json', source);
  if (!manifest.check(info)) throw explain('addon.json', manifest.errors(info));
  if (reserved.includes(info.id)) throw new Error(`The ID ${info.id} is reserved. Choose another in addon.json.`);
  const themes = [...files].flatMap(([path, data]) => {
    const name = /^themes\/(.+)\.json$/.exec(path)?.[1];
    if (!name) return [];
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error(`Rename ${path}. Use lowercase letters, digits and single hyphens.`);
    const found = readJson(path, data);
    if (!theme.check(found)) throw explain(path, theme.errors(found));
    return [{ ...found, id: `${info.id}.${name}` }];
  });
  const parts = {
    server: files.has('server.mjs'), web: files.has('web.js'),
    skills: [...files.keys()].flatMap(path => /^skills\/([^/]+)\/SKILL\.md$/.exec(path)?.[1] ?? []),
    themes: themes.map(theme => theme.name)
  };
  if (!parts.server && !parts.web && !parts.skills.length && !themes.length && !info.builtIn) throw new Error('An add-on needs a server.mjs, a web.js, a skills/<name>/SKILL.md or a themes/<name>.json.');
  const hash = createHash('sha256');
  for (const [path, data] of files) hash.update(JSON.stringify([path, data.length]) + '\n').update(data);
  return { id: info.id, name: info.name, description: info.description, version: hash.digest('hex').slice(0, 16), parts, themes, files, on: info.on, builtIn: info.builtIn };
}

export const readAddonFolder = async (root: string) => checkAddon(await readFiles(root));

/** One that comes with Pilot and goes by its ID. */
async function readOwnAddon(id: string): Promise<FoundAddon | undefined> {
  const folder = join(ownRoot, id);
  if (new RegExp(idPattern).test(id) && await isFolder(folder)) return { ...await readAddonFolder(folder), source: ownSource };
}
export const ownSource = 'Pilot';

export type CurrentAddon = SavedAddon & { dir: string };
/**
 * The owner’s add-ons and Pilot’s own, each with the folder it runs from. Pilot’s own run from Pilot’s folder, so they
 * change with Pilot. One that the owner added with the same ID takes the place of Pilot’s.
 */
export async function currentAddons(dataDir: string): Promise<Record<string, CurrentAddon>> {
  const saved = await readAddons(dataDir);
  const own = (await Promise.all((await readdir(ownRoot)).map(readOwnAddon))).filter(addon => !!addon);
  const added = Object.entries(saved).filter(([id, { source }]) => source !== ownSource || !own.some(addon => addon.id === id));
  return Object.fromEntries([
    ...added.map(([id, addon]) => [id, { ...addon, dir: addonDir(dataDir, id, addon.version) }] as const),
    ...own.flatMap(({ id, version, on }) => added.some(([name]) => name === id) ? [] : [[id, {
      version, source: ownSource, dir: join(ownRoot, id), ...!(saved[id] ? !saved[id].off : on) && { off: true }
    }] as const])
  ]);
}

const ownRoot = fileURLToPath(new URL('../../../addons', import.meta.url));

const isFolder = async (path: string) => (await lstat(path).catch(() => undefined))?.isDirectory();
/** Anything that Git reads as an address, and not as a folder on this machine. */
const isAddress = (source: string) => /^(?:https?|ssh|git|file):\/\//i.test(source) || /^[\w.-]+@[\w.-]+:/.test(source);

/** Hold the files of a source in memory. Keeps access tokens in an address out of what Pilot saves. */
export async function fetchAddon(source: string, cwd: string, signal?: AbortSignal): Promise<FoundAddon> {
  if (!isAddress(source)) {
    const folder = resolve(cwd, source);
    if (await isFolder(folder)) return { ...await readAddonFolder(folder), source: folder };
    const own = await readOwnAddon(source);
    if (!own) throw new Error(`There is no folder at ${folder}.`);
    return own;
  }
  const [address, ref] = source.split(/#(.*)/s, 2);
  await using temp = await mkdtempDisposable(join(tmpdir(), 'pilot-addon-'));
  const git = async (...args: string[]) => (await promisify(execFile)('git', args, {
    signal, timeout: 120_000,
    // Transports such as ext:: run a command from the address.
    env: { ...process.env, GIT_ALLOW_PROTOCOL: 'https:http:ssh:git:file', GIT_TERMINAL_PROMPT: '0' }
  })).stdout.trim();
  const checkout = join(temp.path, 'addon');
  try {
    await git('clone', '--quiet', '--depth', '1', ...ref ? ['--branch', ref] : [], '--', address, checkout);
  } catch (error) {
    const { code, stderr = '' } = error as { code?: unknown; stderr?: string };
    signal?.throwIfAborted();
    throw new Error(code === 'ENOENT' ? 'Install Git to add an add-on from an address.' : `Git could not get the add-on. ${stderr.trim()}`);
  }
  const shown = /^\w+:\/\//.test(address) ? Object.assign(new URL(address), { username: '', password: '', search: '' }).href : address;
  return { ...await readAddonFolder(checkout), source: shown + (ref ? '#' + ref : ''), commit: await git('-C', checkout, 'rev-parse', 'HEAD') };
}

/** Write the files into a folder that is there already. */
export async function writeAddon(folder: string, files: AddonFiles['files'], mode?: { folder: number; file: number }) {
  for (const [path, data] of files) {
    await mkdir(dirname(join(folder, path)), { mode: mode?.folder, recursive: true });
    await writeFile(join(folder, path), data, { mode: mode?.file, flag: 'wx' });
  }
}

/** Both systems that Pilot runs on have tar. It never writes outside the folder. */
async function tar(args: string[], input?: Buffer) {
  const child = spawn('tar', args, { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, COPYFILE_DISABLE: '1' } });
  child.stdin.on('error', () => {}); // It can end before it has read everything.
  child.stdin.end(input);
  const [output, [status]] = await Promise.all([buffer(child.stdout), once(child, 'close')]);
  if (status !== 0) throw new Error('tar failed with status ' + status);
  return output;
}

/** One file to share an add-on with. It holds the same folder as a Git repository would. */
export async function packAddon({ id, files }: AddonFiles) {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'pilot-addon-'));
  await mkdir(join(temp.path, id));
  await writeAddon(join(temp.path, id), files);
  return gzipSync(await tar(['-cf', '-', '-C', temp.path, id]));
}
export async function unpackAddon(data: Buffer): Promise<FoundAddon> {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'pilot-addon-'));
  // A small file can unpack to one that fills the disk.
  try { await tar(['-xf', '-', '-C', temp.path], gunzipSync(data, { maxOutputLength: limits.bytes + limits.files * 2048 })); }
  catch { throw new Error('Pilot cannot read this file. Choose one that Pilot made with Download.'); }
  const [folder = '', ...more] = (await readdir(temp.path)).filter(name => !name.startsWith('.'));
  if (more.length || !await isFolder(join(temp.path, folder))) throw new Error('This file does not hold one add-on.');
  return { ...await readAddonFolder(join(temp.path, folder)), source: 'File' };
}

// A chat and Settings can change add-ons at the same moment, and each change writes the whole list.
let line: Promise<unknown> = Promise.resolve();
function inTurn<T>(change: () => Promise<T>) {
  const result = line.then(change);
  line = result.catch(() => {});
  return result;
}

async function saveAddons(dataDir: string, state: Record<string, SavedAddon>) {
  await mkdir(addonRoot(dataDir), { mode: 0o700, recursive: true });
  await replacePrivateFile(addonState(dataDir), JSON.stringify(state, null, 2) + '\n');
}

/** Save the files as a new version, then make it the active one. A crash in between leaves the previous one active. */
export const installAddon = (dataDir: string, addon: FoundAddon) => inTurn(async () => {
  const { id, version, source, commit, files } = addon;
  const state = await readAddons(dataDir);
  const folder = join(addonRoot(dataDir), id), target = addonDir(dataDir, id, version);
  await mkdir(folder, { mode: 0o700, recursive: true });
  const staging = await mkdtemp(join(folder, '.new-'));
  try {
    await writeAddon(staging, files, { folder: 0o700, file: 0o600 });
    // The name is a hash of the contents, so a folder that is there already has the same files.
    await rename(staging, target).catch(error => { if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; });
  } finally { await rm(staging, { recursive: true, force: true }); }
  const before = state[id]?.version;
  await saveAddons(dataDir, { ...state, [id]: { version, source, ...commit && { commit } } });
  // A running Pilot can still be reading the version before this one.
  for (const name of await readdir(folder)) if (name !== version && name !== before) await rm(join(folder, name), { recursive: true, force: true });
});

/** Turn an add-on on or off, or remove it with undefined. */
export const changeAddon = (dataDir: string, id: string, on: boolean | undefined) => inTurn(async () => {
  const { [id]: addon } = await currentAddons(dataDir);
  if (!addon) throw new Error(`There is no add-on ${id}.`);
  const { off, dir, ...rest } = addon, { [id]: _, ...others } = await readAddons(dataDir);
  // One that comes with Pilot is still there without its files in the data directory.
  if (addon.source === ownSource) on ??= false;
  await saveAddons(dataDir, on === undefined ? others : { ...others, [id]: { ...rest, ...!on && { off: true } } });
  if (on === undefined) await rm(join(addonRoot(dataDir), id), { recursive: true, force: true });
});
