import { bool, obj, opt, str } from '@earendil-works/pi-schema';
import { RuntimeError } from '@starbayhq/pilot-core';
import type { Context, Hono } from 'hono';
import { changeAddon, currentAddons, fetchAddon, installAddon, ownSource, packAddon, readAddonFolder, unpackAddon, type FoundAddon } from './addon-files.ts';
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
  async function find({ source, update }: { source?: string; update?: string }, signal: AbortSignal) {
    const current = update === undefined ? undefined : (await currentAddons(dataDir))[update];
    if (current && current.source !== ownSource) return fetchAddon(current.source, '/', signal);
    if (source === undefined) return;
    // A folder or an SSH address uses what only the owner of this machine has. The command takes those.
    if (!/^https:\/\//i.test(source)) throw new Error('Enter the web address of a Git repository, starting with https://.');
    return fetchAddon(source, '/', signal);
  }

  api.get('/addons', async c => c.json(await addons.list()));
  /** Keep it for the question, and say what it contains. */
  async function show(c: Context, addon: FoundAddon) {
    found = addon;
    const { id, name, description, version, source, commit, parts, files } = addon;
    const current = (await currentAddons(dataDir))[id];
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
    const id = c.req.param('id'), addon = (await currentAddons(dataDir))[id];
    if (!addon) throw new RuntimeError(404, 'There is no such add-on.');
    const file = await packAddon(await readAddonFolder(addon.dir).catch(explain));
    return c.body(file, 200, { 'Content-Type': 'application/gzip', 'Content-Length': String(file.length), 'Content-Disposition': `attachment; filename="${id}.tar.gz"` });
  });
  api.post('/addons', async c => {
    const { id, version } = await body(c, choice);
    // Another tab can have looked at something else. Add only what this one showed.
    if (found?.id !== id || found.version !== version) throw new RuntimeError(409, 'Look at this add-on again before you add it.');
    confirm?.(c, 'addons');
    await installAddon(dataDir, found);
    return c.json(await addons.list(), 201);
  });
  api.patch('/addons/:id', async c => {
    const { on } = await body(c, turn), id = c.req.param('id');
    // The code of one that comes with Pilot is as trusted as Pilot itself.
    if (on && (await currentAddons(dataDir))[id]?.source !== ownSource) confirm?.(c, 'addons');
    await changeAddon(dataDir, id, on).catch(explain);
    return c.json(await addons.list());
  });
  api.delete('/addons/:id', async c => {
    await changeAddon(dataDir, c.req.param('id'), undefined).catch(explain);
    return c.json(await addons.list());
  });
}
