<script lang="ts">
  import { onDestroy, onMount, tick, type Snippet } from 'svelte';
  import type { ModelConnection } from '@starbayhq/pilot-core/contracts';
  import type { ChatRuntime } from './chat-runtime.svelte';
  import { api, controlTimeout, getUnauthorizedHandler, Unreachable } from './api';
  import { confirmDiscard } from './lazy-dialog';
  import { confirmPasskey, passkeyError } from './passkey';

  let { subscriptions, runtime, passkeyMode, dirty = $bindable(), saving = $bindable() }: {
    subscriptions: Snippet; runtime: ChatRuntime; passkeyMode: boolean; dirty: boolean; saving: boolean;
  } = $props();

  const sources = {
    environment: 'Server environment', saved: 'Saved API key', '1password': '1Password', extension: 'Extension', none: 'No API key'
  };
  const examples: Record<string, string> = {
    openrouter: 'anthropic/claude-sonnet-4.6', fireworks: 'auto', anthropic: 'claude-sonnet-4-6', 'opencode-go': 'kimi-k3',
    google: 'gemini-3.5-flash', deepseek: 'deepseek-flash', openai: 'gpt-4.1-mini'
  };
  const path = 'providers/models';
  const handleUnauthorized = getUnauthorizedHandler();
  const lifetime = new AbortController();
  let heading: HTMLHeadingElement;
  let connections = $state.raw<ModelConnection[]>();
  let selected = $state.raw<ModelConnection>();
  let loading = $state(false);
  let testing = $state.raw<AbortController>();
  let feedback = $state<{ role: 'status' | 'alert'; text: string }>();
  let notice = $state<HTMLParagraphElement>();
  let model = $state('');
  let ids = $state('');
  let keyInput = $state<HTMLInputElement>();
  let keyEntered = $state(false);
  let mode = $state<'saved' | 'host' | 'new'>('new');
  let models = $derived(ids.split('\n').map(id => id.trim()).filter(Boolean));
  let url = $derived(path + '/' + encodeURIComponent(selected?.id ?? ''));
  const current = () => !lifetime.signal.aborted && !!heading?.closest('dialog:modal');
  const keyMode = (item: ModelConnection) => item.source === 'saved' ? 'saved' : item.hostSource ? 'host' : 'new';
  $effect(() => {
    dirty = !!selected && (keyEntered || mode !== keyMode(selected) || ids !== selected.models.join('\n'));
  });
  $effect(() => { if (feedback) notice?.scrollIntoView({ block: 'nearest' }); });

  function report(error: unknown) {
    if (current() && !handleUnauthorized(error)) {
      feedback = { role: 'alert', text: error instanceof Error ? error.message : 'Could not reach Pilot.' };
    }
  }

  function clearKey() {
    if (keyInput) keyInput.value = '';
    keyEntered = false;
  }

  function select(item?: ModelConnection) {
    clearKey();
    selected = item;
    ids = item?.models.join('\n') ?? '';
    model = item?.models[0] ?? '';
    mode = item ? keyMode(item) : 'new';
    feedback = undefined;
    void tick().then(() => heading?.focus());
  }

  async function load() {
    loading = true;
    feedback = undefined;
    try { connections = await api(path, 'GET', undefined, controlTimeout(lifetime.signal)); }
    catch (error) { connections = undefined; select(); report(error); }
    finally { loading = false; }
  }

  onMount(() => { void load(); });
  onDestroy(() => { lifetime.abort(); clearKey(); });

  async function change(action: 'save' | 'disconnect' | 'reset') {
    if (!selected || saving || testing) return;
    const { id, name } = selected;
    if (action === 'disconnect' && !window.confirm('Disconnect ' + name + ' for everyone? Pilot will remove its saved key and disable these models until you reconnect.')) return;
    if (action === 'reset' && !window.confirm('Restore the server settings for ' + name + '? This removes any saved key and model selections from Settings.')) return;
    // The secret lives only in the password field until submission. No draft, storage or returned credential.
    const data = action === 'reset' ? undefined : action === 'disconnect' ? { useHost: true, models: [] } : {
      models, ...(mode === 'new' ? { apiKey: keyInput?.value.trim() } : mode === 'host' ? { useHost: true } : {})
    };
    clearKey();
    saving = true;
    feedback = undefined;
    try {
      if (passkeyMode) {
        const confirmed = await confirmPasskey({ providers: true }, current).catch(error => {
          if (current() && !handleUnauthorized(error)) feedback = { role: 'alert', text: passkeyError(error) };
        });
        if (!confirmed || !current()) return;
      }
      connections = await api<ModelConnection[]>(url, action === 'reset' ? 'DELETE' : 'POST', data, controlTimeout(lifetime.signal));
      select(connections.find(item => item.id === id));
      await runtime.refreshCatalog();
      const messages = { save: 'Provider saved.', reset: 'Server settings restored.', disconnect: 'Provider disconnected.' };
      feedback = { role: 'status', text: messages[action] };
    } catch (error) {
      if (error instanceof Unreachable) {
        await Promise.allSettled([load(), runtime.refreshCatalog()]);
        if (connections) select(connections.find(item => item.id === id));
        feedback = { role: 'alert', text: 'Lost contact with Pilot. Check the settings before trying again.' };
      } else report(error);
    } finally { saving = false; }
  }

  async function test() {
    if (testing || saving || dirty || !model) return;
    const attempt = testing = new AbortController();
    feedback = undefined;
    try {
      await api(url + '/test', 'POST', { model }, AbortSignal.any([attempt.signal, lifetime.signal]));
      feedback = { role: 'status', text: 'Connection verified for ' + model + '.' };
    } catch (error) {
      if (!attempt.signal.aborted) report(error);
    } finally { testing = undefined; }
  }
</script>

<section aria-labelledby="providers-title">
  <div class="heading">
    <h3 id="providers-title" tabindex="-1" bind:this={heading}>{selected?.name ?? 'Model providers'}</h3>
    {#if selected}
      <button type="button" disabled={!!testing} onclick={() => { if (confirmDiscard(dirty)) select(); }}>Back to providers</button>
    {/if}
  </div>
  {#if selected}
    <p>All signed-in users share this connection and can spend its balance.</p>
    {#if selected.problem}<p class="error">{selected.problem}</p>{/if}
    {#if selected.mayRequireApproval}
      <p>Access may require approval. Scheduled runs can fail if you’re away.</p>
    {/if}
    {#if selected.editable}
      <form autocomplete="off" onsubmit={event => { event.preventDefault(); void change('save'); }}>
        <fieldset disabled={!!testing} oninput={() => feedback = undefined}>
          {#if selected.source === 'saved' || selected.hostSource}
            <label>Credential
              <span class="select-wrap"><select bind:value={mode} onchange={clearKey}>
                {#if selected.source === 'saved'}<option value="saved">Keep saved API key</option>{/if}
                {#if selected.hostSource}<option value="host">{sources[selected.hostSource]}</option>{/if}
                <option value="new">Enter a new API key</option>
              </select></span>
            </label>
          {/if}
          {#if mode === 'new'}
            <label>API key
              <input type="password" bind:this={keyInput} autocomplete="off" required spellcheck="false" maxlength="8192"
                oninput={event => keyEntered = !!event.currentTarget.value.trim()} aria-describedby="key-hint"/>
            </label>
            <p id="key-hint">Pilot saves the key on the server. You can replace or remove it here.</p>
          {:else if mode === 'host' && selected.source === 'saved'}
            <p>Saving removes the saved API key and uses the server credential.</p>
          {/if}
          <label>{selected.single ? 'Model ID' : 'Model IDs'}
            <textarea required bind:value={ids} rows={selected.single ? 1 : 3} autocomplete="off" spellcheck="false"
              autocapitalize="off" placeholder={examples[selected.id]} aria-describedby="model-hint"></textarea>
          </label>
          <p id="model-hint">{selected.single ? 'Use the exact ID.' : 'Enter one exact ID per line.'} Pilot adds the <code>{selected.id}/</code> prefix.</p>
          <div class="actions">
            <button class="primary" disabled={!dirty || !models.length || (mode === 'new' && !keyEntered)}>Save changes</button>
            {#if selected.overridden}<button type="button" onclick={() => change('reset')}>Restore server settings</button>{/if}
            {#if selected.models.length || selected.source === 'saved'}
              <button type="button" class="error" onclick={() => change('disconnect')}>Disconnect</button>
            {/if}
          </div>
        </fieldset>
      </form>
    {:else}
      <p>Managed by a server extension{#if selected.source !== 'extension'} · {sources[selected.source]}{/if}</p>
    {/if}
    {#if selected.models.length && selected.source !== 'none' && !selected.problem}
      <div class="test">
        {#if selected.models.length > 1}
          <label>Test model<span class="select-wrap">
            <select bind:value={model} disabled={dirty || !!testing} onchange={() => feedback = undefined}>
              {#each selected.models as id}<option value={id}>{id}</option>{/each}
            </select>
          </span></label>
        {:else}<strong>{model}</strong>{/if}
        <p id="test-hint">{dirty ? 'Save changes before testing.' : 'Pilot sends a short test prompt without chat history. The provider may charge for it.'}</p>
        {#if testing}
          <button type="button" onclick={() => testing?.abort()}>Cancel test</button>
        {:else}
          <button type="button" disabled={dirty} aria-describedby="test-hint" onclick={test}>Test connection</button>
        {/if}
      </div>
    {/if}
  {:else}
    <p>All signed-in users share these connections. Choose a model in Runtime after setup.</p>
    {#if connections}
      <ul>
        {#each connections as item (item.id)}
          {const count = $derived(item.models.length)}
          {const action = $derived(!item.editable ? 'Details' : count || item.overridden ? 'Manage' : 'Set up')}
          <li>
            <div>
              <strong>{item.name}</strong>
              <span class={{ error: !!item.problem }}>
                {#if item.problem}Needs attention
                {:else if count}{sources[item.source]} · {count} {count === 1 ? 'model' : 'models'}
                {:else if item.overridden}Disconnected
                {:else}{item.source === 'none' ? 'Not configured' : sources[item.source]}{/if}
              </span>
            </div>
            <button type="button" aria-label={action + ' ' + item.name} onclick={() => select(item)}>{action}</button>
          </li>
        {/each}
      </ul>
    {:else if loading}<p role="status">Loading providers…</p>
    {:else}<button type="button" onclick={load}>Retry</button>{/if}
    {@render subscriptions()}
  {/if}
  {#if feedback}<p bind:this={notice} class={{ error: feedback.role === 'alert' }} role={feedback.role}>{feedback.text}</p>
  {:else if testing || saving}<p role="status">{testing ? 'Testing connection…' : 'Updating provider…'}</p>{/if}
</section>

<style>
  section { overflow-wrap:anywhere; }
  .heading,li,.actions { display:flex; justify-content:space-between; gap:.65rem; align-items:center; }
  h3 { margin:0; font-size:.95rem; font-weight:600; }
  p,li span { display:block; margin-top:.3rem; font-size:.78rem; color:var(--muted); line-height:1.45; }
  ul { list-style:none; margin:.8rem 0 0; padding:0; }
  li,.test { border-top:1px solid var(--line); padding:.7rem 0; }
  li span { margin-top:.1rem; }
  strong { font-size:.85rem; font-weight:600; }
  button { flex:none; font-size:.8rem; }
  .actions { flex-wrap:wrap; justify-content:start; gap:.45rem; }
  fieldset { display:grid; gap:.7rem; min-width:0; margin:.9rem 0; padding:0; border:0; }
  fieldset p { margin-top:-.45rem; }
  label { display:grid; min-width:0; gap:.35rem; font-size:.8rem; font-weight:600; }
  input,textarea,select { width:100%; min-width:0; padding:.5rem .6rem; font:400 .875rem/1.45 var(--pilot-font);
    color:var(--pilot-foreground); background:var(--pilot-background); border:1px solid var(--control-border); border-radius:var(--radius-sm); }
  textarea { resize:vertical; }
  .test { margin-top:.85rem; }
  .test button { margin-top:.55rem; }
  .error { color:var(--danger); }
  @media (pointer:coarse) { input,textarea,select { font-size:1rem; } button { min-height:44px; } }
</style>
