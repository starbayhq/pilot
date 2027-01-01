import type { Model, ThinkingBudgets } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { createProvider, getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { OpenAICompletionsCompatSchema } from '@earendil-works/pi-ai/providers/compat-schema';
import { ModelCostSchema, ModelThinkingLevelSchema, ThinkingLevelMapSchema } from '@earendil-works/pi-ai/providers/model-schema';
import { arr, bool, compile, int, lit, obj, oneOf, opt, str, unknown } from '@earendil-works/pi-schema';
import { connectionFailure, type ThinkingLevel } from '@starbayhq/pilot-core/contracts';

const name = str({ pattern: '\\S', maxLength: 160 });
const slug = str({ pattern: '^[a-z][a-z0-9._-]*$', maxLength: 158 });
const tokens = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const definition = compile(obj({
  id: slug, name, destination: opt(slug), credential: opt(oneOf(['1password', 'extension'] as const)),
  quality: opt(name), billing: opt(oneOf(['company', 'variable'] as const)), mayRequireApproval: opt(bool()),
  api: lit('openai-completions'),
  request: unknown(),
  thinkingBudgets: opt(obj({ minimal: opt(tokens), low: opt(tokens), medium: opt(tokens), high: opt(tokens) })),
  models: arr(obj({
    id: str({ pattern: '^[^\\s\\x00-\\x1f\\x7f]+$', maxLength: 158 }), name,
    contextWindow: tokens, maxTokens: tokens, supportsImages: opt(bool()), cost: opt(ModelCostSchema),
    reasoning: opt(bool()), thinkingLevelMap: opt(ThinkingLevelMapSchema),
    defaultThinkingLevel: opt(ModelThinkingLevelSchema), compat: opt(OpenAICompletionsCompatSchema)
  }), { minItems: 1 })
}));

// Pi owns the wire protocol. Only the module knows the real destination and credentials.
// Rebuild the request instead of forwarding ambient OpenAI SDK headers to another provider.
type CompletionRequest = (init: RequestInit, send: typeof fetch) => Promise<Response>;

const endpoint = compile(obj({
  id: slug, name, base_url: str({ pattern: '^https?://[^\\s?#]+$' }),
  api_key_env: opt(str({ pattern: '^[A-Za-z_][A-Za-z0-9_]*$' })), models: arr(unknown())
}));

// Keep the destination and its credential inside the host. modelProvider validates the chat models.
export function configuredProvider(input: unknown) {
  if (!endpoint.check(input)) {
    throw new Error(endpoint.errors(input).map(({ path, message }) => `runtime.providers${path} ${message}`).join(', '));
  }
  const { base_url, api_key_env, ...catalog } = input;
  const url = URL.parse(base_url);
  if (!url || url.username || url.password || (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('runtime.providers requires an HTTPS or local HTTP base_url without credentials, query or fragment.');
  }
  url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions';
  const request: CompletionRequest = async (init, send) => {
    const headers = new Headers(init.headers);
    if (api_key_env) {
      const key = process.env[api_key_env]?.trim();
      if (!key) return new Response(null, { status: 401, headers: { 'X-Pilot-Failure': 'credential_unavailable' } });
      headers.set('Authorization', 'Bearer ' + key);
    }
    return send(url.href, { ...init, headers });
  };
  const credential = api_key_env ? 'environment' as const : 'server' as const;
  return { ...modelProvider({ ...catalog, api: 'openai-completions', request }), credential };
}

function completions(request: CompletionRequest, thinkingBudgets?: ThinkingBudgets) {
  const api = openAICompletionsApi();
  // Pi's per-attempt fetch records Retry-After for the durable retry policy.
  const transport = (send = globalThis.fetch): typeof fetch => async (_, init) => {
    if (init?.method !== 'POST' || typeof init.body !== 'string') throw new Error('Expected a chat completion request.');
    let response: Response;
    try {
      response = await request({
        method: 'POST', body: init.body, signal: init.signal, redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }
      }, send);
    } catch {
      // Pi includes the original exception in the saved diagnostic for a failed fetch.
      init.signal?.throwIfAborted();
      throw new Error('Connection error.');
    }
    if (response.ok) return response;
    // A gateway can echo credentials or prompts in errors that Pi persists across retries.
    await response.body?.cancel().catch(() => {});
    const retry = response.headers.get('retry-after');
    // Only a synthetic response from the host module may supply a local diagnostic.
    const failure = !response.url && connectionFailure(response.status, response.headers.get('X-Pilot-Failure'));
    return new Response(failure ? 'pilot/' + failure : null, {
      status: response.status, headers: retry ? { 'Retry-After': retry } : undefined
    });
  };
  const options = (send?: typeof fetch) => ({ fetch: transport(send), thinkingBudgets });
  return {
    stream(model, context, opts) { return api.stream(model, context, { ...opts, ...options(opts?.fetch) }); },
    streamSimple(model, context, opts) { return api.streamSimple(model, context, { ...opts, ...options(opts?.fetch) }); }
  } satisfies typeof api;
}

export function modelProvider(input: unknown) {
  if (!definition.check(input)) {
    throw new Error(definition.errors(input).map(({ path, message }) => `provider${path} ${message}`).join(', '));
  }
  const { id, name, request, destination, quality, billing, credential, mayRequireApproval } = input;
  if (quality && !destination) throw new Error(`Provider ${id} needs a destination to group quality classes.`);
  if (typeof request !== 'function') throw new Error(`Expected request for provider ${id} to be a function.`);
  const ids = new Set<string>();
  const defaults = new Map<string, ThinkingLevel>();
  const models = input.models.map(({ defaultThinkingLevel, supportsImages, ...entry }): Model<'openai-completions'> => {
    const key = id + '/' + entry.id;
    if (key.length > 160 || ids.has(entry.id)) throw new Error(`Duplicate or oversized model ID: ${key}`);
    ids.add(entry.id);
    if (entry.maxTokens > entry.contextWindow) throw new Error(`maxTokens exceeds the context window for ${key}.`);
    const model: Model<'openai-completions'> = {
      ...entry, api: input.api, provider: id, baseUrl: 'https://provider.invalid/v1',
      reasoning: entry.reasoning ?? false, input: supportsImages ? ['text', 'image'] : ['text'],
      cost: entry.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    };
    const levels = getSupportedThinkingLevels(model);
    if (!levels.length || (defaultThinkingLevel && !levels.includes(defaultThinkingLevel))) {
      throw new Error(`Invalid thinking levels for ${key}.`);
    }
    if (defaultThinkingLevel) defaults.set(entry.id, defaultThinkingLevel);
    return model;
  });
  const provider = createProvider({
    id, name, models, api: completions((init, send) => request(init, send), input.thinkingBudgets),
    // The SDK requires a key even when the transport supplies authorization itself.
    auth: { apiKey: { name, resolve: async () => ({ auth: { apiKey: 'unused' } }) } }
  });
  return { provider, defaults, destination, quality, billing, credential, mayRequireApproval };
}
