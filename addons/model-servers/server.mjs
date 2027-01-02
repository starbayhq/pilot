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

/** Each server has copies of its own, so that two servers or two Pilots can share one Ollama. */
const copyOf = (id, copies) => `${id}-pilot-${copies}`, isCopy = id => /-pilot-[0-9a-f]{8}$/.test(id);
/**
 * Ollama’s own API. It says what a model can do, which the shared API leaves out. On most computers it also starts
 * models with 4,096 tokens, and only a copy can have more without a change to Ollama’s own settings.
 */
function ollama(url, key) {
  const root = url.replace(/\/v1$/, '');
  return {
    running: async () => Array.isArray((await json(await ask(root + '/api/ps', key)))?.models),
    async describe(id) {
      const { capabilities = [], parameters = '', model_info: info = {} } = await json(await ask(root + '/api/show', key, { model: id })) ?? {};
      return { chat: capabilities.includes('completion'), tools: capabilities.includes('tools'), images: capabilities.includes('vision'), thinks: capabilities.includes('thinking'),
        own: positive(Number(/^num_ctx\s+(\d+)$/m.exec(parameters)?.[1])), most: positive(info[info['general.architecture'] + '.context_length']) };
    },
    /** Makes the copy or changes its context window. It shares the files of the model. */
    async copy(id, copies, context) {
      const response = await ask(root + '/api/create', key, { model: copyOf(id, copies), from: id, parameters: { num_ctx: context }, stream: false });
      if (!response.ok) throw new Refused(`Ollama could not set the context window of ${id}.`);
    },
    remove: (id, copies) => ask(root + '/api/delete', key, { model: copyOf(id, copies) }, 'DELETE').catch(() => {})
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
    const own = ollama(url, key), described = !models.some(({ context }) => context) && await own.running().catch(() => false)
      && await Promise.all(models.filter(({ id }) => !isCopy(id)).map(async ({ id }) => ({ id, ...await own.describe(id) })));
    // Ollama refuses a request with tools for these, and Pilot always has some.
    const without = (described || []).filter(({ chat, tools }) => chat && !tools).map(({ id }) => id);
    const found = !described ? models : described.filter(({ chat, tools }) => chat && tools)
      .map(({ id, images, thinks, own, most = usual }) => ({ id, images, thinks, context: own ?? Math.min(most, usual) }));
    if (!found.length) throw new Refused(`The server has no models for chats yet${without.length ? ' that can use tools' : ''}. Download or load one there first.`);
    return { url, models: found, ...described && { ollama: true, without } };
  }
  throw new Refused('There is no list of models at this address. The server needs an API like OpenAI’s, with /v1/models.');
}

const provider = ({ id, name, url, key, copies, models }) => ({
  id, name, api: 'openai-completions',
  models: models.map(({ id, context, images, thinks }) => ({
    id, name: id, contextWindow: context, maxTokens: Math.min(16_384, Math.floor(context / 4)), supportsImages: images,
    ...thinks && { reasoning: true, thinkingLevelMap: { off: 'none', minimal: null } },
    compat: { supportsStore: false, maxTokensField: 'max_tokens' }
  })),
  request(init, send) {
    const headers = new Headers(init.headers);
    if (key) headers.set('Authorization', 'Bearer ' + key);
    const body = JSON.parse(init.body);
    if (copies) body.model = copyOf(body.model, copies);
    return send(url + '/chat/completions', { ...init, body: JSON.stringify(body), headers });
  }
});

/** Changes wait for each other, also when the add-on loads again in between. */
let last = Promise.resolve();
const inTurn = change => last = last.then(change, change);

export default async function modelServers({ dataDir, reload }) {
  const file = join(dataDir, 'servers.json');
  const read = async () => JSON.parse(await readFile(file, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return '[]'; }));
  async function write(next) {
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, JSON.stringify(next) + '\n', { mode: 0o600, flag: 'wx', flush: true });
      await rename(temp, file);
    } finally { await rm(temp, { force: true }); }
  }
  /** The page never gets a key back. */
  const shown = list => list.map(({ key, copies, ...server }) => ({ ...server, hasKey: !!key }));
  async function change(servers, next) {
    await write(next);
    try { await reload(); }
    catch (error) {
      await write(servers);
      throw new Refused(error.message);
    }
    return shown(next);
  }
  /** What the form sends. A saved server keeps its address, so that its key can't go to another one. */
  async function details({ id, url, key }) {
    const servers = await read();
    const saved = id === undefined ? undefined : servers.find(server => server.id === id);
    if (id !== undefined && !saved) throw new Refused('This server was removed. Close this form and look again.');
    if (key !== undefined && (typeof key !== 'string' || !/^[!-~]{0,8192}$/.test(key.trim()))) throw new Refused('Check the key. It has characters that no key has.');
    return { servers, saved, url: saved?.url ?? address(url), key: key?.trim() || saved?.key };
  }
  function checked(list) {
    if (!Array.isArray(list) || !list.length) throw new Refused('Choose at least one model.');
    return list.map(({ id, context, images, thinks }) => {
      if (!Number.isSafeInteger(context) || context < leastContext) throw new Refused(`${id} needs a context window of at least ${leastContext.toLocaleString('en')} tokens.`);
      return { id, context, images: images === true, thinks: thinks === true };
    });
  }
  /** Ollama can be off or slow, and a copy takes no space. So nothing waits for this. */
  const tidy = ({ url, key, copies, models }, kept = []) => {
    if (copies) for (const { id } of models) if (!kept.some(model => model.id === id)) void ollama(url, key).remove(id, copies);
  };
  const routes = {
    'GET /servers': async () => shown(await read()),
    'POST /look': async input => { const { url, key } = await details(input); return look(url, key); },
    'PUT /servers'(input, confirm) {
      confirm();
      return inTurn(async () => {
        const { servers, saved, url, key } = await details(input), models = checked(input.models);
        const copies = saved ? saved.copies : input.ollama === true ? randomUUID().slice(0, 8) : undefined;
        const name = saved?.name ?? (String(input.name ?? '').trim().slice(0, 60) || new URL(url).host);
        if (!saved && servers.some(server => server.name === name)) throw new Refused(`You already have a server called ${name}.`);
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 20) || 'server';
        let id = saved?.id ?? slug;
        for (let i = 2; !saved && servers.some(server => server.id === id); i++) id = slug + '-' + i;
        const server = { id, name, url, key, copies, models };
        try {
          if (copies) await Promise.all(models.map(model => ollama(url, key).copy(model.id, copies, model.context)));
          const next = await change(servers, saved ? servers.map(other => other === saved ? server : other) : [...servers, server]);
          if (saved) tidy(saved, models);
          return next;
        } catch (error) {
          tidy(server, saved?.models);
          throw error;
        }
      });
    },
    'DELETE /servers': ({ id }) => inTurn(async () => {
      const servers = await read(), gone = servers.find(server => server.id === id), next = await change(servers, servers.filter(server => server !== gone));
      if (gone) tidy(gone);
      return next;
    })
  };
  const servers = await read();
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
