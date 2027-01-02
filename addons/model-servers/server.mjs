import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Pilot's own tools and instructions take about 3,200 tokens of each request.
const leastContext = 8192, usual = 32_768;
class Refused extends Error {}

function address(text) {
  const url = typeof text === 'string' && URL.parse(text.trim());
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) throw new Refused('Enter an address like http://127.0.0.1:11434.');
  return url.origin + url.pathname.replace(/(?:\/chat\/completions|\/models)?\/*$/, '');
}

async function ask(url, key, body, method = body ? 'POST' : 'GET') {
  try {
    return await fetch(url, { method, body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { Accept: 'application/json', ...body && { 'Content-Type': 'application/json' }, ...key && { Authorization: 'Bearer ' + key } } });
  } catch { throw new Refused('Pilot cannot reach this address. Check that the server is running. On another computer, it also has to accept requests from others.'); }
}
const json = async response => response.ok ? response.json().catch(() => undefined) : void await response.body?.cancel();
const positive = (...values) => values.find(value => Number.isSafeInteger(value) && value > 0);

const copyOf = id => id + '-pilot';
/**
 * Ollama’s own API, if this is Ollama. It says what a model can do, which the shared API leaves out. On most
 * computers it also starts models with 4,096 tokens, and only a copy can have more without a change to Ollama’s own settings.
 */
async function ollama(url, key) {
  const root = url.replace(/\/v1$/, '');
  if (!Array.isArray((await ask(root + '/api/ps', key).then(json, () => undefined))?.models)) return;
  return {
    async describe(id) {
      const { capabilities = [], parameters = '', model_info: info = {} } = await json(await ask(root + '/api/show', key, { model: id })) ?? {};
      return { chat: capabilities.includes('completion'), tools: capabilities.includes('tools'), images: capabilities.includes('vision'), thinks: capabilities.includes('thinking'),
        own: positive(Number(/^num_ctx\s+(\d+)$/m.exec(parameters)?.[1])), most: positive(info[info['general.architecture'] + '.context_length']) };
    },
    /** The copy shares the files of the model. */
    async copy(id, context) {
      const response = await ask(root + '/api/create', key, { model: copyOf(id), from: id, parameters: { num_ctx: context }, stream: false });
      if (!response.ok) throw new Refused(`Ollama could not set the context window of ${id}.`);
    },
    remove: id => ask(root + '/api/delete', key, { model: id }, 'DELETE').catch(() => {})
  };
}

/** The models of a server, with what it says about them. */
async function look(text, key) {
  const base = address(text);
  // People copy the address of the program, and the API is often below /v1.
  for (const url of /\/v\d+$/.test(base) ? [base] : [base + '/v1', base]) {
    const response = await ask(url + '/models', key);
    if (response.status === 401 || response.status === 403) throw new Refused(key ? 'The server does not accept this key.' : 'The server asks for a key.');
    const list = (await json(response))?.data;
    if (!Array.isArray(list)) continue;
    const models = list.filter(({ id }) => typeof id === 'string' && /^[^\s\x00-\x1f\x7f]{1,120}$/.test(id)).map(({ id, context_length, context_window, max_model_len, meta, architecture }) => ({
      id, context: positive(meta?.n_ctx, context_length, context_window, max_model_len), images: !!architecture?.input_modalities?.includes?.('image'), thinks: false
    }));
    const own = models.some(({ context }) => context) ? undefined : await ollama(url, key);
    const described = own && await Promise.all(models.filter(({ id }) => !models.some(other => copyOf(other.id) === id)).map(async ({ id }) => ({ id, ...await own.describe(id) })));
    // Ollama refuses a request with tools for these, and Pilot always has some.
    const without = described?.filter(({ chat, tools }) => chat && !tools).map(({ id }) => id) ?? [];
    const found = described?.filter(({ chat, tools }) => chat && tools).map(({ id, images, thinks, own, most = usual }) => ({ id, images, thinks, context: own ?? Math.min(most, usual) })) ?? models;
    if (!found.length) throw new Refused(`The server has no models for chats yet${without.length ? ' that can use tools' : ''}. Download or load one there first.`);
    return { url, models: found, ...own && { ollama: true, without } };
  }
  throw new Refused('There is no list of models at this address. The server needs an API like OpenAI’s, with /v1/models.');
}

const provider = ({ id, name, url, key, models }) => ({
  id, name, api: 'openai-completions',
  models: models.map(({ id, from, context, images, thinks }) => ({
    id, name: from ?? id, contextWindow: context, maxTokens: Math.min(16_384, Math.floor(context / 4)), supportsImages: images,
    ...thinks && { reasoning: true, thinkingLevelMap: { off: 'none', minimal: null } },
    compat: { supportsStore: false, maxTokensField: 'max_tokens' }
  })),
  request(init, send) {
    const headers = new Headers(init.headers);
    if (key) headers.set('Authorization', 'Bearer ' + key);
    return send(url + '/chat/completions', { ...init, headers });
  }
});

export default async function modelServers({ dataDir, reload }) {
  const file = join(dataDir, 'servers.json');
  const servers = JSON.parse(await readFile(file, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return '[]'; }));
  async function write(next) {
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, JSON.stringify(next) + '\n', { mode: 0o600, flag: 'wx', flush: true });
      await rename(temp, file);
    } finally { await rm(temp, { force: true }); }
  }
  /** The page never gets a key back. */
  const shown = list => list.map(({ key, ...server }) => ({ ...server, hasKey: !!key }));
  async function change(next) {
    await write(next);
    try { await reload(); }
    catch (error) {
      await write(servers);
      throw new Refused(error.message);
    }
    return shown(next);
  }
  /** What the form sends. A saved server keeps its address, so that its key can't go to another one. */
  function details({ id, url, key }) {
    const saved = id === undefined ? undefined : servers.find(server => server.id === id);
    if (id !== undefined && !saved) throw new Refused('This server was removed. Close this form and look again.');
    if (key !== undefined && (typeof key !== 'string' || !/^[!-~]{0,8192}$/.test(key.trim()))) throw new Refused('Check the key. It has characters that no key has.');
    return { saved, url: saved?.url ?? address(url), key: key?.trim() || saved?.key };
  }
  function checked(list) {
    if (!Array.isArray(list) || !list.length) throw new Refused('Choose at least one model.');
    return list.map(({ id, context, images, thinks }) => {
      if (!Number.isSafeInteger(context) || context < leastContext) throw new Refused(`${id} needs a context window of at least ${leastContext.toLocaleString('en')} tokens.`);
      return { id, context, images: images === true, thinks: thinks === true };
    });
  }
  async function prepare(url, key, models) {
    const own = await ollama(url, key);
    return !own ? models : Promise.all(models.map(async model => {
      if ((await own.describe(model.id)).own === model.context) return model;
      await own.copy(model.id, model.context);
      return { ...model, id: copyOf(model.id), from: model.id };
    }));
  }
  /** Removes the copies that nothing uses any more. Ollama can be off, and a copy takes no space. */
  async function tidy({ url, key, models }, kept = []) {
    const unused = models.filter(({ id, from }) => from && !kept.some(model => model.id === id));
    if (unused.length) await ollama(url, key).then(own => Promise.all(unused.map(({ id }) => own?.remove(id))), () => {});
  }
  const routes = {
    'GET /servers': () => shown(servers),
    'POST /look': async input => { const { url, key } = details(input); return look(url, key); },
    async 'PUT /servers'(input, confirm) {
      confirm();
      const { saved, url, key } = details(input), chosen = checked(input.models);
      if (saved) {
        const models = await prepare(url, key, chosen), next = await change(servers.map(server => server === saved ? { ...saved, key, models } : server));
        await tidy(saved, models);
        return next;
      }
      const name = String(input.name ?? '').trim().slice(0, 60) || new URL(url).host;
      if (servers.some(server => server.name === name)) throw new Refused(`You already have a server called ${name}.`);
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 20) || 'server';
      let id = slug;
      for (let i = 2; servers.some(server => server.id === id); i++) id = slug + '-' + i;
      return change([...servers, { id, name, url, key, models: await prepare(url, key, chosen) }]);
    },
    async 'DELETE /servers'({ id }) {
      const next = await change(servers.filter(server => server.id !== id)), gone = servers.find(server => server.id === id);
      if (gone) await tidy(gone);
      return next;
    }
  };
  return {
    ...servers.length && { providers: servers.map(provider) },
    async fetch(request, path, { confirm }) {
      const route = routes[request.method + ' ' + path];
      if (!route) return new Response(null, { status: 404 });
      try { return Response.json(await route(request.method === 'GET' ? {} : await request.json(), confirm)); }
      catch (error) {
        if (error instanceof Refused) return Response.json({ error: error.message }, { status: 400 });
        throw error;
      }
    }
  };
}
