import { bool, obj, opt, str } from '@earendil-works/pi-schema';
import { RuntimeError } from '@starbayhq/pilot-core';
import type { Context, Hono } from 'hono';
import { addonDir, changeAddon, fetchAddon, installAddon, packAddon, readAddonFolder, readAddons, readOwnAddon, readOwnAddons, unpackAddon, type FoundAddon } from './addon-files.ts';
import type { Addons } from './addons.ts';
import { body, boundedText, compileRequest } from './request.ts';

const look = compileRequest(obj({ source: opt(boundedText(1, 2048, true)), update: opt(str()) }));
const choice = compileRequest(obj({ id: str(), version: str() }));
const turn = compileRequest(obj({ on: bool() }));

/** Add-on errors are written for the owner. Those of the system are not. */
function explain(error: unknown): never {
  if (error instanceof Error && Object.getPrototypeOf(error) === Error.prototype && !('code' in error)) throw new RuntimeError(400, error.message);
  throw error;
}

/** Settings adds an add-on in two steps, so that the owner sees what it contains before anything runs. */
export function mountAddons(api: Hono, addons: Addons, dataDir: string, session: (c: Context) => AbortSignal, confirm?: (c: Context, purpose: 'addons') => void) {
  let found: FoundAddon | undefined;
  async function list() {
    const added = await addons.list();
    const more = (await readOwnAddons()).filter(({ id }) => !added.some(addon => addon.id === id));
    return [...added, ...more.map(({ id, name, description, source }) => ({ id, name, description, source, on: false, available: true as const }))];
  }
  async function find({ source, update }: { source?: string; update?: string }, signal: AbortSignal) {
    const current = update === undefined ? undefined : (await readAddons(dataDir))[update];
    if (current) return current.source === 'Pilot' ? await readOwnAddon(update!) : fetchAddon(current.source, '/', signal);
    if (source === undefined) return;
    const own = await readOwnAddon(source);
    if (own) return own;
    // A folder or an SSH address uses what only the owner of this machine has. The command takes those.
    if (!/^https:\/\//i.test(source)) throw new Error('Enter the web address of a Git repository, starting with https://.');
    return fetchAddon(source, '/', signal);
  }

  api.get('/addons', async c => c.json(await list()));
  /** Keep it for the question, and say what it contains. */
  async function show(c: Context, addon: FoundAddon) {
    found = addon;
    const { id, name, description, version, source, commit, parts, files } = addon;
    const current = (await readAddons(dataDir))[id];
    return c.json({ id, name, description, version, source, commit, parts, files: files.size,
      ...current && { replaces: current.source, ...current.version === version && !current.off && { same: true } } });
  }
  api.post('/addons/find', async c => {
    const request = await body(c, look);
    const addon = await find({ ...request, source: request.source?.trim() }, AbortSignal.any([session(c), c.req.raw.signal])).catch(explain);
    if (!addon) throw new RuntimeError(404, 'There is no such add-on.');
    return show(c, addon);
  });
  api.post('/addons/file', async c => show(c, await unpackAddon(Buffer.from(await c.req.arrayBuffer())).catch(explain)));
  api.get('/addons/:id/file', async c => {
    const id = c.req.param('id'), addon = (await readAddons(dataDir))[id];
    if (!addon) throw new RuntimeError(404, 'There is no such add-on.');
    const file = await packAddon(await readAddonFolder(addonDir(dataDir, id, addon.version)).catch(explain));
    return c.body(file, 200, { 'Content-Type': 'application/gzip', 'Content-Length': String(file.length), 'Content-Disposition': `attachment; filename="${id}.tar.gz"` });
  });
  api.post('/addons', async c => {
    const { id, version } = await body(c, choice);
    // Another tab can have looked at something else. Add only what this one showed.
    if (found?.id !== id || found.version !== version) throw new RuntimeError(409, 'Look at this add-on again before you add it.');
    confirm?.(c, 'addons');
    await installAddon(dataDir, found);
    return c.json(await list(), 201);
  });
  api.patch('/addons/:id', async c => {
    const { on } = await body(c, turn);
    if (on) confirm?.(c, 'addons');
    await changeAddon(dataDir, c.req.param('id'), on).catch(explain);
    return c.json(await list());
  });
  api.delete('/addons/:id', async c => {
    await changeAddon(dataDir, c.req.param('id'), undefined).catch(explain);
    return c.json(await list());
  });
}
