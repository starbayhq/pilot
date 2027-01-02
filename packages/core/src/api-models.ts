import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Api, Model, ProviderHeaders, StreamOptions } from '@earendil-works/pi-ai';
import { isModelType, type Models, type MutableModels, type Provider } from '@earendil-works/pi-ai/models';
import { modelFailureReasons, type CatalogModel, type GoUsage, type ModelBilling, type ModelConnection } from './contracts.ts';
import { CredentialFile } from './credentials.ts';
import { RuntimeError } from './errors.ts';
import { modelFailure } from './model-failure.ts';

// Only the host can specify a secret reference. A browser cannot choose an environment
// variable, a vault item, a command or a server to receive the resolved key.
interface Source { name: string; env: string; suggested: readonly string[]; load: () => Promise<Provider> }
/** OpenAI with a key, under a name of its own: `openai` is the ChatGPT account, which can be connected at the same time. */
async function openaiApi(): Promise<Provider> {
  const id = 'openai-api', provider = (await import('@earendil-works/pi-ai/providers/openai')).openaiProvider();
  const models = provider.getModels().map(model => ({ ...model, provider: id }));
  return { ...provider, id, name: 'OpenAI API', getModels: () => models, getAllModels: () => models };
}
export const sources: ReadonlyMap<string, Source> = new Map<string, Source>([
  ['openrouter', { name: 'OpenRouter', env: 'OPENROUTER_API_KEY', suggested: ['~anthropic/claude-sonnet-latest', '~deepseek/deepseek-flash-latest', '~z-ai/glm-latest'], load: async () => (await import('@earendil-works/pi-ai/providers/openrouter')).openrouterProvider() }],
  // Its own “latest” names lag behind. On 2027-01-02 they served GLM 5.3, and an older DeepSeek V4.1 Flash at twice the price.
  ['fireworks', { name: 'Fireworks', env: 'FIREWORKS_API_KEY', suggested: ['accounts/fireworks/models/glm-5p4', 'accounts/fireworks/models/deepseek-v4p1-flash-1214', 'accounts/fireworks/models/glm-5p3-flash', 'auto'], load: async () => (await import('@earendil-works/pi-ai/providers/fireworks')).fireworksProvider() }],
  ['anthropic', { name: 'Anthropic', env: 'ANTHROPIC_API_KEY', suggested: ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-haiku-5-5'], load: async () => (await import('@earendil-works/pi-ai/providers/anthropic')).anthropicProvider() }],
  ['google', { name: 'Google Gemini', env: 'GEMINI_API_KEY', suggested: ['gemini-pro-latest', 'gemini-flash-latest'], load: async () => (await import('@earendil-works/pi-ai/providers/google')).googleProvider() }],
  ['opencode-go', { name: 'OpenCode Go', env: 'OPENCODE_API_KEY', suggested: ['glm-5.4', 'kimi-k3.1-pro', 'deepseek-v4.1-flash'], load: async () => (await import('@earendil-works/pi-ai/providers/opencode-go')).opencodeGoProvider() }],
  ['deepseek', { name: 'DeepSeek', env: 'DEEPSEEK_API_KEY', suggested: ['deepseek-flash'], load: async () => (await import('@earendil-works/pi-ai/providers/deepseek')).deepseekProvider() }],
  ['openai-api', { name: 'OpenAI API', env: 'OPENAI_API_KEY', suggested: ['gpt-6.2-sol'], load: openaiApi }]
]);

export function reservedProvider(id: string) {
  return sources.has(id) || ['faux', 'openai', 'xai'].includes(id);
}

interface Entry { id: string; models: string[]; apiKey?: string }
interface KeyChoice { apiKey?: string; useHost?: true }
export interface ApiChange extends KeyChoice { models: string[] }
const exec = promisify(execFile);

function validKey(key: unknown): key is string {
  return typeof key === 'string' && /^[!-~]{1,8192}$/.test(key) && !key.includes('sk-ant-oat') && !key.startsWith('op://');
}

function validEntry(entry: Entry) {
  const source = sources.get(entry?.id);
  return source && Array.isArray(entry.models) && entry.models.length <= 100
    && entry.models.every(id => typeof id === 'string' && id.length + entry.id.length < 160 && /^\S+$/.test(id))
    && new Set(entry.models).size === entry.models.length
    && (entry.apiKey === undefined || (entry.models.length > 0 && validKey(entry.apiKey)));
}

function validFile(data: unknown): data is Entry[] {
  return Array.isArray(data) && data.every(validEntry) && new Set(data.map(entry => entry.id)).size === data.length;
}

async function readReference(ref: string, signal: AbortSignal) {
  try {
    const { stdout } = await exec('op', ['read', ref], { signal, timeout: 60_000, maxBuffer: 16_384 });
    const value = stdout.trim();
    if (validKey(value)) return value;
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('pilot/credential_cli_missing');
  }
  throw new Error('pilot/credential_unavailable');
}

function supported(model: Model<Api>): boolean {
  // Deep Research needs the Interactions API. OpenCode restricts free chat models to its own app.
  if (model.provider === 'google') return !model.id.startsWith('deep-research-');
  if (model.provider === 'opencode-go') return !/-(free|contributor)(-|$)/.test(model.id) && model.cost.input > 0 && model.cost.output > 0;
  return true;
}

function select(model: Model<Api> | undefined) {
  if (!model) throw new RuntimeError(400, 'Unknown or unsupported chat model. Check the exact model ID in the installed Pi catalog.');
  // A Go request must use the current tools, even when earlier turns allowed background work.
  if (model.provider === 'opencode-go' && model.compat && 'supportsMidConvoSystemMessages' in model.compat) {
    model = { ...model, compat: { ...model.compat, supportsMidConvoSystemMessages: false } };
  }
  // Some Claude entries otherwise request a different model automatically.
  if (model.compat && 'allowedFallbackModels' in model.compat) {
    return { ...model, compat: { ...model.compat, allowedFallbackModels: undefined } };
  }
  return model;
}

function hostKey(env: string) {
  const key = process.env[env]?.trim();
  const ref = process.env[env + '_REF']?.trim();
  if (key) return { source: 'environment' as const, key };
  if (ref) return { source: '1password' as const, ref };
}

function modelCatalog(provider: Provider) {
  const { id } = provider;
  const catalog = new Map(provider.getModels().filter(supported).map(model => [model.id, model]));
  // Nexus CLI adds Auto separately from Pi's catalog. The routed model determines the price.
  if (id === 'fireworks' && !catalog.has('auto')) catalog.set('auto', {
    provider: id, id: 'auto', name: 'Nexus Auto', api: 'openai-completions', baseUrl: 'https://api.fireworks.ai/inference/v1',
    input: ['text', 'image'], contextWindow: 1_048_575, maxTokens: 131_072,
    reasoning: true, thinkingLevelMap: { off: null, minimal: null },
    compat: { supportsStore: false, supportsStrictMode: true, sendSessionAffinityHeaders: true, supportsLongCacheRetention: false },
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  });
  return catalog;
}

export function modelBilling(provider: string, id: string, cost?: Model<Api>['cost']): ModelBilling | undefined {
  if (provider === 'faux') return;
  if (provider === 'fireworks' && id === 'auto') return 'variable';
  if (!cost?.input && !cost?.output) return 'unknown';
}

function credential(env: string, apiKey: string | undefined, host = hostKey(env)) {
  const key = apiKey ?? host?.key;
  const ref = key ? undefined : host?.ref;
  if (!validKey(key) && !ref) throw new RuntimeError(400, 'Enter an API key or set ' + env + ' on the Pilot host.');
  if (ref && !/^op:\/\/[^\r\n]+\/.+\/.+$/.test(ref)) throw new RuntimeError(400, 'Check ' + env + '_REF on the Pilot host.');
  return { key, ref };
}

async function openRouterModels(models: Model<Api>[], apiKey: string | undefined, signal: AbortSignal) {
  const { personalizeOpenRouterCatalog } = await import('@earendil-works/pi-ai/providers/openrouter');
  const { key, ref } = credential(sources.get('openrouter')!.env, apiKey);
  try {
    const result = await personalizeOpenRouterCatalog(models, {
      credential: { type: 'api_key', key: key ?? await readReference(ref!, signal) }, signal
    });
    // Pi returns the input catalog unchanged when it can't apply the key's permissions.
    if (result === models) throw new RuntimeError(502, 'Could not check account models. Check your OpenRouter key and permissions.');
    const chat = result.filter(model => isModelType(model, 'chat'));
    if (chat.some(m => !Number.isSafeInteger(m.contextWindow) || m.contextWindow <= 0 ||
      !Number.isFinite(m.cost.input) || !Number.isFinite(m.cost.output))) throw new Error();
    return chat;
  } catch (error) {
    if (error instanceof RuntimeError) throw error;
    const { reason } = modelFailure(error instanceof Error ? error.message : '');
    throw new RuntimeError(502, reason === 'credential_cli_missing' || reason === 'credential_unavailable'
      ? modelFailureReasons[reason] : 'Could not load OpenRouter account models. Try again.');
  }
}

const silenceMs = 90_000;
/** These two APIs send an answer, its thinking or a sign of life all the time. One that falls silent never goes on. */
const talks = (model: Model<Api>) => model.api === 'openai-completions' || model.api === 'anthropic-messages';
/** Ends such a request, so that Pilot can send it again. Node would wait for five minutes. */
function watched<T extends StreamOptions>(model: Model<Api>, options?: T) {
  if (!talks(model)) return options;
  const send = options?.fetch ?? fetch;
  return { ...options, fetch: async (...request: Parameters<typeof fetch>) => {
    const response = await send(...request);
    if (!response.ok || !response.body) return response;
    let timer: NodeJS.Timeout | undefined;
    const wait = (controller: TransformStreamDefaultController) => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.error(new Error('The provider timed out.')), silenceMs).unref();
    };
    return new Response(response.body.pipeThrough(new TransformStream({
      start: wait, flush() { clearTimeout(timer); },
      transform(chunk, controller) { wait(controller); controller.enqueue(chunk); }
    })), response);
  } } as T;
}

function keyedProvider(provider: Provider, entry: Entry, host: ReturnType<typeof hostKey>) {
  const { id } = entry, { env } = sources.get(id)!;
  const catalog = modelCatalog(provider);
  const selected = entry.models.map(model => select(catalog.get(model)));
  const { key, ref } = credential(env, entry.apiKey, host);
  const headers: ProviderHeaders | undefined = ['openrouter', 'fireworks', 'opencode-go', 'deepseek'].includes(id)
    ? { 'OpenAI-Organization': null, 'OpenAI-Project': null } : undefined;
  // The SDKs read these overrides at request time, even with an explicit key and endpoint.
  const apis = new Set(selected.map(model => model.api.startsWith('openai-') ? 'openai' : model.api));
  function checkRouting() {
    if (apis.has('anthropic-messages') && process.env.ANTHROPIC_CUSTOM_HEADERS?.trim()) {
      throw new RuntimeError(400, 'Unset ANTHROPIC_CUSTOM_HEADERS on the Pilot host to use ' + id + '.');
    }
    if (apis.has('openai') && process.env.OPENAI_CUSTOM_HEADERS?.trim()) {
      throw new RuntimeError(400, 'Unset OPENAI_CUSTOM_HEADERS on the Pilot host to use ' + id + '.');
    }
    if (apis.has('google-generative-ai') &&
      (process.env.GOOGLE_GENAI_USE_ENTERPRISE ?? process.env.GOOGLE_GENAI_USE_VERTEXAI)?.trim().toLowerCase() === 'true') {
      throw new RuntimeError(400, 'Disable Google Enterprise and Vertex AI routing to use ' + id + '.');
    }
  }
  checkRouting();
  const source = entry.apiKey ? 'Pilot' : ref ? '1Password' : env;
  return {
    ...provider, auth: { apiKey: {
      name: env,
      async check() { return { source, type: 'api_key' }; },
      async resolve({ signal }) {
        checkRouting();
        return { source, auth: { apiKey: key ?? await readReference(ref!, signal), headers } };
      }
    } },
    stream: (model, context, options) => provider.stream(model, context, watched(model, options)),
    streamSimple: (model, context, options) => provider.streamSimple(model, context, watched(model, options)),
    getModels: () => selected, getAllModels: () => selected, refreshModels: undefined
  } satisfies Provider;
}

/** Empty overrides keep a provider disconnected even when the host has a key. */
export class ApiConnections extends CredentialFile<Entry[]> {
  private readonly host = new Map<string, readonly string[]>();
  private readonly registry: MutableModels;
  private readonly lifetime: AbortSignal;
  private readonly extend: (provider: Provider) => Provider;
  readonly info = new Map<string, ModelConnection>();

  /** `extend` adds what Pilot itself brings to a provider, such as web search. */
  constructor(dataDir: string, registry: MutableModels, lifetime: AbortSignal, extend = (provider: Provider) => provider) {
    super(dataDir, 'Providers', validFile);
    this.registry = registry;
    this.lifetime = lifetime;
    this.extend = extend;
  }

  private chosenKey(id: string, { apiKey, useHost }: KeyChoice) {
    if (apiKey !== undefined) {
      if (useHost || !validKey(apiKey.trim())) throw new RuntimeError(400, 'Check the API key.');
      return apiKey.trim();
    }
    if (useHost) return;
    const saved = this.saved?.find(entry => entry.id === id)?.apiKey;
    if (!saved) throw new RuntimeError(409, 'This saved key is no longer available. Reopen Providers to choose a credential.');
    return saved;
  }

  // Browsing uses the original provider, never the registry restricted to enabled models.
  async catalog(id: string, account?: KeyChoice, signal = this.lifetime): Promise<CatalogModel[]> {
    if (!this.host.has(id) || (account && id !== 'openrouter')) throw new RuntimeError(404, 'Unknown or extension-managed model provider.');
    const provider = await sources.get(id)!.load();
    const local = [...modelCatalog(provider).values()];
    const models = account ? await openRouterModels(local, this.chosenKey(id, account), AbortSignal.any([signal, this.lifetime])) : local;
    return models.map(({ id, name, contextWindow, reasoning, input, cost }) => ({
      id, name, contextWindow, reasoning, supportsImages: input.includes('image'),
      price: modelBilling(provider.id, id, cost) ?? { input: cost.input, output: cost.output }
    }));
  }

  // Validate before replacing the file. Startup and reset can surface a bad host
  // setting in the UI without disabling unrelated providers.
  private install(id: string, provider?: Provider, change?: ApiChange | 'reset') {
    const { name, env, suggested } = sources.get(id)!;
    const host = hostKey(env);
    const current = this.saved?.find(entry => entry.id === id);
    const override = !change ? current : change === 'reset' ? undefined : {
      id, models: change.models, apiKey: this.chosenKey(id, change)
    };
    const entry = override ?? { id, models: [...this.host.get(id)!] };
    let selected: Provider | undefined, problem: string | undefined;
    if (provider && entry.models.length) {
      try { selected = this.extend(keyedProvider(provider, entry, host)); }
      catch (error) {
        if (!(error instanceof RuntimeError) || (change && override)) throw error;
        problem = error.message;
      }
    }
    if (change) {
      const next = (this.saved ?? []).filter(item => item.id !== id);
      if (override) next.push(override);
      if (next.length) this.replace(next);
      else this.remove();
    }
    if (selected) this.registry.setProvider(selected);
    else this.registry.deleteProvider(id);
    const hostSource = host?.source;
    const source = entry.apiKey ? 'saved' : hostSource ?? 'none';
    this.info.set(id, { id, name, models: [...entry.models], editable: true,
      overridden: !!override, source, hostSource, problem, suggested, mayRequireApproval: source === '1password' });
  }

  async load(ids: readonly string[]) {
    const groups = Map.groupBy(ids, key => key.split('/', 1)[0]);
    for (const id of groups.keys()) {
      if (!sources.has(id)) throw new Error('Unsupported provider in runtime.api_models: ' + id);
    }
    for (const id of sources.keys()) if (!groups.has(id)) groups.set(id, []);
    for (const [id, keys] of groups) {
      const models = keys.map(key => key.slice(id.length + 1));
      this.host.set(id, models);
      const active = this.saved?.find(entry => entry.id === id)?.models ?? models;
      this.install(id, active.length ? await sources.get(id)!.load() : undefined);
    }
  }

  change(id: string, change?: ApiChange) {
    return this.enqueue(async () => {
      const host = this.host.get(id);
      if (!host) throw new RuntimeError(404, 'Unknown or extension-managed model provider.');
      if (change && (!validEntry({ id, models: change.models }) || (!change.models.length && !change.useHost))) {
        throw new RuntimeError(400, 'Check the model list and API key. Use one unique model ID per line.');
      }
      const active = change?.models ?? host;
      const provider = active.length ? await sources.get(id)!.load() : undefined;
      this.lifetime.throwIfAborted();
      this.install(id, provider, change ?? 'reset');
    });
  }
}

export async function readGoUsage(models: Models, userAgent: string, signal: AbortSignal): Promise<GoUsage> {
  try {
    const key = (await models.getAuth('opencode-go', { signal }))?.auth.apiKey;
    if (!key) throw new RuntimeError(404, 'OpenCode Go is not configured.');
    const response = await fetch('https://opencode.ai/inference/go/v1/usage', {
      headers: { Authorization: 'Bearer ' + key, 'User-Agent': userAgent }, redirect: 'error', signal
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw new RuntimeError(503, 'Check the OpenCode API key on the server.');
      if (response.status === 403) throw new RuntimeError(503, 'This key has no access to an OpenCode Go plan.');
      throw new Error();
    }
    const { usage } = await response.json();
    function meter(name: keyof GoUsage) {
      const { percent, status, resetsAt } = usage[name];
      if (!Number.isInteger(percent) || percent < 0 || percent > 100 || typeof resetsAt !== 'string'
        || (status !== 'ok' && status !== 'rate-limited')) throw new Error();
      return { percent, limited: status === 'rate-limited', resetsAt: Temporal.Instant.from(resetsAt).epochMilliseconds };
    }
    return { rolling: meter('rolling'), weekly: meter('weekly'), monthly: meter('monthly') };
  } catch (error) {
    if (error instanceof RuntimeError) throw error;
    throw new RuntimeError(503, 'Could not check OpenCode Go usage. Try again.');
  }
}
