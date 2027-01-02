<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import { billingLabels, type CatalogModel, type ModelConnection } from '@starbayhq/pilot-core/contracts';
  import type { ChatRuntime } from './chat-runtime.svelte';
  import { api, controlTimeout, getUnauthorizedHandler, Unreachable } from './api';
  import { confirmDiscard } from './lazy-dialog';
  import { confirmPasskey, passkeyError } from './passkey';

  let { subscriptions, runtime, openAddons, passkeyMode, dirty = $bindable(), saving = $bindable() }: {
    subscriptions: { name: string; connected: boolean; open: () => void; action: string }[];
    runtime: ChatRuntime; openAddons: () => void; passkeyMode: boolean; dirty: boolean; saving: boolean;
  } = $props();

  const sources = {
    environment: 'Server environment', saved: 'Saved API key', '1password': '1Password', addon: 'Add-on',
    none: 'No API key'
  };
  const path = 'providers/models';
  const handleUnauthorized = getUnauthorizedHandler();
  const lifetime = new AbortController();
  let heading: HTMLHeadingElement;
  let connections = $state.raw<ModelConnection[]>();
  const rows = $derived([...subscriptions, ...(connections ?? [])].sort((a, b) => {
    if ('open' in a && a.name === 'ChatGPT') return -1;
    if ('open' in b && b.name === 'ChatGPT') return 1;
    return a.name.localeCompare(b.name);
  }));
  let selected = $state.raw<ModelConnection>();
  let loading = $state(false);
  let testing = $state.raw<AbortController>();
  let feedback = $state<{ role: 'status' | 'alert'; text: string }>();
  let notice = $state<HTMLParagraphElement>();
  let model = $state('');
  let models = $state.raw<string[]>([]);
  /** The ticked models come first, and stay in place when their tick changes. */
  let first = $state.raw<string[]>([]);
  let keyInput = $state<HTMLInputElement>();
  let keyEntered = $state(false);
  let mode = $state<'saved' | 'host' | 'new'>('new');
  let url = $derived(path + '/' + encodeURIComponent(selected?.id ?? ''));
  let lookup = $state.raw<AbortController>();
  let catalog = $state.raw<{ items: CatalogModel[]; account: boolean }>();
  let ofAccount = false;
  let query = $state('');
  let limit = $state(25);
  const matches = $derived.by((): (CatalogModel | { id: string; name: string; price?: undefined })[] => {
    if (!catalog) return [];
    const { items } = catalog, terms = query.trim().toLowerCase().split(/\s+/);
    // Pi can drop a model from its list, and its tick has to go.
    const ticked = first.map(id => items.find(item => item.id === id) ?? { id, name: id });
    return [...ticked, ...items.filter(item => !first.includes(item.id))]
      .filter(({ name, id }) => terms.every(term => (name + ' ' + id).toLowerCase().includes(term)));
  });
  const current = () => !lifetime.signal.aborted && !!heading?.closest('dialog:modal');
  const starting = ({ models, suggested = [], source }: ModelConnection) => models.length || source === 'addon' ? models : [...suggested];
  const keyMode = (item: ModelConnection) => item.source === 'saved' ? 'saved' : item.hostSource ? 'host' : 'new';
  $effect(() => {
    dirty = !!selected && (keyEntered || mode !== keyMode(selected) || models.join('\n') !== starting(selected).join('\n'));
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
  /** The models of an account belong to the key that found them. */
  function keyChanged() { if (ofAccount) void browse(); }

  function select(item?: ModelConnection) {
    clearKey();
    lookup?.abort();
    lookup = catalog = undefined;
    query = '';
    selected = item;
    first = models = item ? starting(item) : [];
    model = item?.models[0] ?? '';
    mode = item ? keyMode(item) : 'new';
    feedback = undefined;
    void tick().then(() => heading?.focus());
    if (item?.editable) void browse();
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

  // Keep a newly entered key in the password field until an explicit lookup or save.
  const credential = () => mode === 'new' ? { apiKey: keyInput?.value.trim() } : mode === 'host' ? { useHost: true } : {};

  async function browse(account = false) {
    lookup?.abort();
    ofAccount = account;
    const attempt = lookup = new AbortController();
    const signal = AbortSignal.any([attempt.signal, lifetime.signal]);
    feedback = undefined;
    try {
      const items = await api<CatalogModel[]>(url + '/catalog', account ? 'POST' : 'GET',
        account ? credential() : undefined, account ? signal : controlTimeout(signal));
      if (signal.aborted) return;
      catalog = { items, account };
      limit = 25;
    } catch (error) {
      if (!signal.aborted) report(error);
    } finally { if (lookup === attempt) lookup = undefined; }
  }

  function toggle(id: string) {
    models = models.includes(id) ? models.filter(value => value !== id) : selected?.single ? [id] : [...models, id];
  }

  async function change(action: 'save' | 'disconnect' | 'reset') {
    if (!selected || saving || testing) return;
    const { id, name } = selected;
    if (action === 'disconnect' && !window.confirm('Disconnect ' + name + '? Pilot will remove its saved key and disable these models until you reconnect.')) return;
    if (action === 'reset' && !window.confirm('Restore the server settings for ' + name + '? This removes any saved key and model selections from Settings.')) return;
    const newKey = action === 'save' && keyEntered;
    const data = action === 'reset' ? undefined : action === 'disconnect' ? { useHost: true, models: [] } : { models, ...credential() };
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
      // A wrong key would otherwise only show in the next chat.
      if (newKey) void test('Saved. ');
    } catch (error) {
      if (error instanceof Unreachable) {
        await Promise.allSettled([load(), runtime.refreshCatalog()]);
        if (connections) select(connections.find(item => item.id === id));
        feedback = { role: 'alert', text: 'Lost contact with Pilot. Check the settings before trying again.' };
      } else report(error);
    } finally { saving = false; }
  }

  async function test(before = '') {
    if (testing || !model) return;
    const attempt = testing = new AbortController();
    feedback = undefined;
    try {
      await api(url + '/test', 'POST', { model }, AbortSignal.any([attempt.signal, lifetime.signal]));
      feedback = { role: 'status', text: before + model + ' answers.' };
    } catch (error) {
      if (!attempt.signal.aborted) report(before && error instanceof Error ? new Error(`Saved, but ${model} doesn’t answer. ${error.message}`, { cause: error }) : error);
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
    <p>Chats and routines with these models spend the balance of your account there.</p>
    {#if selected.problem}<p class="error">{selected.problem}</p>{/if}
    {#if selected.mayRequireApproval}
      <p>Access may require approval. Scheduled runs can fail if you’re away.</p>
    {/if}
    {#if selected.editable}
      <form autocomplete="off" onsubmit={event => { event.preventDefault(); void change('save'); }}>
        <fieldset disabled={!!testing} oninput={() => feedback = undefined}>
          {#if selected.source === 'saved' || selected.hostSource}
            <label>Credential
              <span class="select-wrap"><select bind:value={mode} onchange={() => { clearKey(); keyChanged(); }}>
                {#if selected.source === 'saved'}<option value="saved">Keep saved API key</option>{/if}
                {#if selected.hostSource}<option value="host">{sources[selected.hostSource]}</option>{/if}
                <option value="new">Enter a new API key</option>
              </select></span>
            </label>
          {/if}
          {#if mode === 'new'}
            <label>API key
              <input type="password" bind:this={keyInput} autocomplete="off" required spellcheck="false" maxlength="8192"
                oninput={event => {
                  keyEntered = !!event.currentTarget.value.trim();
                  keyChanged();
                }} aria-describedby="key-hint"/>
            </label>
            <p id="key-hint">Pilot saves the key on the server. You can replace or remove it here.</p>
          {:else if mode === 'host' && selected.source === 'saved'}
            <p>Saving removes the saved API key and uses the server credential.</p>
          {/if}
          {#if lookup}<p role="status">Loading models…</p>{/if}
          {#if catalog}
            <div class="catalog" role="group" aria-labelledby="models-title">
              <strong id="models-title">{selected.single ? 'Model' : 'Models'}</strong>
              <input type="search" aria-label="Search models" placeholder="Search models"
                bind:value={query} oninput={() => limit = 25} onkeydown={e => { if (e.key === 'Enter') e.preventDefault(); }}/>
              <p role="status">{selected.single ? '' : models.length + ' chosen · '}{matches.length} {matches.length === 1 ? 'model' : 'models'}{catalog.account ? ' for your account' : ''}</p>
              <div class="results">
                {#each matches.slice(0, limit) as item (item.id)}
                  {const checked = $derived(models.includes(item.id))}
                  <label>
                    <input type={selected.single ? 'radio' : 'checkbox'} name="model" {checked}
                      disabled={!checked && models.length >= 100} onchange={() => toggle(item.id)}/>
                    <span>
                      <strong>{item.name}</strong>
                      <code>{item.id}</code>
                      {#if item.price}
                        {item.contextWindow.toLocaleString()} context{item.reasoning ? ' · Reasoning' : ''}{item.supportsImages ? ' · Images' : ''}
                        {#if typeof item.price === 'string'}
                          <span>{billingLabels[item.price]}</span>
                        {:else}
                          <span>${item.price.input} in · ${item.price.output} out per 1M tokens</span>
                        {/if}
                      {:else}Not in the list any more{/if}
                    </span>
                  </label>
                {/each}
                {#if limit < matches.length}<button type="button" onclick={() => limit += 25}>Show more</button>{/if}
              </div>
            </div>
            {#if selected.id === 'openrouter'}
              <div class="actions"><button type="button" disabled={!!lookup || (mode === 'new' && !keyEntered)}
                onclick={() => browse(!catalog?.account)}>{catalog.account ? 'Show all models' : 'Show only what my account can use'}</button></div>
            {/if}
          {:else if !lookup}<button type="button" onclick={() => browse()}>Show models</button>{/if}
          <div class="actions">
            <button class="primary" disabled={!models.length || (mode === 'new' ? !keyEntered : !dirty && !!selected.models.length)}>Save</button>
            {#if selected.overridden}<button type="button" onclick={() => change('reset')}>Restore server settings</button>{/if}
            {#if selected.models.length || selected.source === 'saved'}
              <button type="button" class="error" onclick={() => change('disconnect')}>Disconnect</button>
            {/if}
          </div>
        </fieldset>
      </form>
    {:else}
      <p>Comes from an add-on{#if selected.source === '1password'} · {sources[selected.source]}{/if}</p>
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
          <button type="button" disabled={dirty || !!lookup} aria-describedby="test-hint" onclick={() => test()}>Test connection</button>
        {/if}
      </div>
    {/if}
  {:else}
    <p>After you set one up, choose its models under the message box.</p>
    <ul>
      {#each rows as item (item)}
        {#if 'open' in item}
          <li>
            <div><strong>{item.name}</strong><span>{item.connected ? 'Connected' : 'Not connected'}</span></div>
            <button aria-haspopup="dialog" onclick={item.open}>{item.action}</button>
          </li>
        {:else}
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
        {/if}
      {/each}
      <li>
        <div><strong>Your own model server</strong><span>Ollama, LM Studio or a gateway, with the add-on Model servers</span></div>
        <button type="button" onclick={openAddons}>Open add-ons</button>
      </li>
    </ul>
    {#if loading}<p role="status">Loading providers…</p>
    {:else if !connections}<button type="button" onclick={load}>Retry</button>{/if}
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
  input,select { width:100%; min-width:0; padding:.5rem .6rem; font:400 .875rem/1.45 var(--pilot-font);
    color:var(--pilot-foreground); background:var(--pilot-background); border:1px solid var(--control-border); border-radius:var(--radius-sm); }
  .catalog { min-width:0; }
  .catalog p { margin:.35rem 0; }
  .results { max-height:16rem; overflow-y:auto; }
  .results label { display:flex; align-items:start; gap:.6rem; cursor:pointer; padding:.6rem .35rem; border-top:1px solid var(--line);
    font-weight:400; line-height:1.45; color:var(--muted); }
  .results label:hover,.results label:focus-within { background:var(--tint); }
  .results input { flex:none; width:1rem; height:1rem; margin:.1rem 0 0; accent-color:var(--pilot-accent); }
  .results strong { color:var(--pilot-foreground); }
  .results code,.results span { display:block; }
  .test { margin-top:.85rem; }
  .test button { margin-top:.55rem; }
  .error { color:var(--danger); }
  @media (pointer:coarse) { input,select { font-size:1rem; } button { min-height:44px; } }
</style>
