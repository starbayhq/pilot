import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Api, Model, ProviderHeaders } from '@earendil-works/pi-ai';
import type { Models, MutableModels, Provider } from '@earendil-works/pi-ai/models';
import type { GoUsage, ModelConnection } from './contracts.ts';
import { CredentialFile } from './credentials.ts';
import { RuntimeError } from './errors.ts';

// Only the host can specify a secret reference. A browser cannot choose an environment
// variable, a vault item, a command or a server to receive the resolved key.
interface Source { name: string; env: string; load?: () => Promise<Provider> }
const sources = new Map<string, Source>([
  ['openrouter', { name: 'OpenRouter', env: 'OPENROUTER_API_KEY', load: async () => (await import('@earendil-works/pi-ai/providers/openrouter')).openrouterProvider() }],
  ['fireworks', { name: 'Fireworks', env: 'FIREWORKS_API_KEY', load: async () => (await import('@earendil-works/pi-ai/providers/fireworks')).fireworksProvider() }],
  ['anthropic', { name: 'Anthropic', env: 'ANTHROPIC_API_KEY', load: async () => (await import('@earendil-works/pi-ai/providers/anthropic')).anthropicProvider() }],
  ['google', { name: 'Google Gemini', env: 'GEMINI_API_KEY', load: async () => (await import('@earendil-works/pi-ai/providers/google')).googleProvider() }],
  ['opencode-go', { name: 'OpenCode Go', env: 'OPENCODE_API_KEY', load: async () => (await import('@earendil-works/pi-ai/providers/opencode-go')).opencodeGoProvider() }],
  ['deepseek', { name: 'DeepSeek', env: 'DEEPSEEK_API_KEY' }],
  ['openai', { name: 'OpenAI API', env: 'OPENAI_API_KEY' }]
]);

export function reservedProvider(id: string) {
  return sources.has(id) || id === 'faux' || id === 'xai';
}

interface Entry { id: string; models: string[]; apiKey?: string }
export interface ApiChange { models: string[]; apiKey?: string; useHost?: true }
const exec = promisify(execFile);

function validKey(key: unknown): key is string {
  return typeof key === 'string' && /^[!-~]{1,8192}$/.test(key) && !key.includes('sk-ant-oat') && !key.startsWith('op://');
}

function validEntry(entry: Entry) {
  const source = sources.get(entry?.id);
  return source && Array.isArray(entry.models) && entry.models.length <= (source.load ? 100 : 1)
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

function select(model: Model<Api> | undefined) {
  // Deep Research needs the Interactions API. OpenCode restricts free chat models to its own app.
  if (!model || (model.provider === 'google' && model.id.startsWith('deep-research-')) ||
    (model.provider === 'opencode-go' && (/-(free|contributor)(-|$)/.test(model.id) || !model.cost.input || !model.cost.output))) {
    throw new RuntimeError(400, 'Unknown or unsupported chat model. Check the exact model ID in the installed Pi catalog.');
  }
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

function keyedProvider(provider: Provider, entry: Entry, host: ReturnType<typeof hostKey>) {
  const { id } = entry, { env } = sources.get(id)!;
  const catalog = new Map(provider.getModels().map(model => [model.id, model]));
  // Nexus CLI adds Auto separately from Pi's catalog. The routed model determines the price.
  if (id === 'fireworks' && !catalog.has('auto')) catalog.set('auto', {
    provider: id, id: 'auto', name: 'Nexus Auto', api: 'openai-completions', baseUrl: 'https://api.fireworks.ai/inference/v1',
    input: ['text', 'image'], contextWindow: 1_048_575, maxTokens: 131_072,
    reasoning: true, thinkingLevelMap: { off: null, minimal: null },
    compat: { supportsStore: false, supportsStrictMode: true, sendSessionAffinityHeaders: true, supportsLongCacheRetention: false },
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  });
  const selected = entry.models.map(model => select(catalog.get(model)));
  const key = entry.apiKey ?? host?.key;
  const ref = key ? undefined : host?.ref;
  if (!validKey(key) && !ref) throw new RuntimeError(400, 'Enter an API key or set ' + env + ' on the Pilot host.');
  if (ref && !/^op:\/\/[^\r\n]+\/.+\/.+$/.test(ref)) throw new RuntimeError(400, 'Check ' + env + '_REF on the Pilot host.');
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
    getModels: () => selected, getAllModels: () => selected, refreshModels: undefined
  } satisfies Provider;
}

/** Empty overrides keep a provider disconnected even when the host has a key. */
export class ApiConnections extends CredentialFile<Entry[]> {
  private readonly host = new Map<string, { models: string[]; provider?: Provider }>();
  private readonly registry: MutableModels;
  private readonly lifetime: AbortSignal;
  readonly info = new Map<string, ModelConnection>();

  constructor(dataDir: string, registry: MutableModels, lifetime: AbortSignal) {
    super(dataDir, 'Providers', validFile);
    this.registry = registry;
    this.lifetime = lifetime;
  }

  // Validate before replacing the file. Startup and reset can surface a bad host
  // setting in the UI without disabling unrelated providers.
  private install(id: string, provider?: Provider, change?: ApiChange | 'reset') {
    const { name, env, load } = sources.get(id)!;
    const host = hostKey(env);
    const current = this.saved?.find(entry => entry.id === id);
    if (change && change !== 'reset' && !change.useHost && !change.apiKey && !current?.apiKey) {
      throw new RuntimeError(409, 'This saved key is no longer available. Reopen Providers to choose a credential.');
    }
    const override = !change ? current : change === 'reset' ? undefined : {
      id, models: change.models, apiKey: change.useHost ? undefined : change.apiKey?.trim() ?? current?.apiKey
    };
    const entry = override ?? { id, models: this.host.get(id)!.models };
    let selected: Provider | undefined, problem: string | undefined;
    if (provider && entry.models.length) {
      try { selected = keyedProvider(provider, entry, host); }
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
    this.info.set(id, { id, name, models: [...entry.models], editable: true, single: !load,
      overridden: !!override, source, hostSource, problem, mayRequireApproval: source === '1password' });
  }

  // OpenAI and DeepSeek have their own host settings and hosted search adapters.
  builtin(provider: Provider, model?: string) {
    this.host.set(provider.id, { provider, models: model ? [model] : [] });
    this.install(provider.id, provider);
  }

  async load(ids: readonly string[]) {
    const groups = Map.groupBy(ids, key => key.split('/', 1)[0]);
    for (const id of groups.keys()) {
      if (!sources.get(id)?.load) throw new Error('Unsupported provider in runtime.api_models: ' + id);
    }
    for (const [id, source] of sources) if (source.load && !groups.has(id)) groups.set(id, []);
    for (const [id, keys] of groups) {
      const models = keys.map(key => key.slice(id.length + 1));
      this.host.set(id, { models });
      const active = this.saved?.find(entry => entry.id === id)?.models ?? models;
      this.install(id, active.length ? await sources.get(id)!.load!() : undefined);
    }
  }

  change(id: string, change?: ApiChange) {
    return this.enqueue(async () => {
      const host = this.host.get(id);
      if (!host) throw new RuntimeError(404, 'Unknown or extension-managed model provider.');
      if (change && (!validEntry({ id, models: change.models, apiKey: change.apiKey?.trim() }) ||
          (change.apiKey !== undefined && change.useHost) || (!change.models.length && !change.useHost))) {
        throw new RuntimeError(400, 'Check the model list and API key. Use one unique model ID per line.');
      }
      const active = change?.models ?? host.models;
      const provider = host.provider ?? (active.length ? await sources.get(id)!.load!() : undefined);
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
