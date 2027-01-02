<script lang="ts">
  import { tick } from 'svelte';
  import { isCitationUrl } from '@starbayhq/pilot-core/contracts';
  import type { Addon } from './addon-page';
  import { api, apiPath, getUnauthorizedHandler, request } from './api';
  import { bundledUiExtensions } from './bundled-ui-extensions';
  import { extensionDetails } from './load-ui-extensions';
  import ExtensionSlot from './ExtensionSlot.svelte';
  import { confirmPasskey, passkeyError } from './passkey';
  import type { UiContext } from './ui-extensions';
  import type { createExtensions } from './workspace-extensions.svelte';

  /** What an add-on contains, before it is added. */
  type Found = Pick<Addon, 'id' | 'name' | 'description' | 'source'> & {
    version: string; commit?: string; files: number; parts: { server: boolean; web: boolean; skills: string[]; themes: string[] }; replaces?: string; same?: true;
  };
  let { extensions, context, passkeyMode, busy: replying, unsavedDrafts, reattachFiles, reload }: {
    extensions: ReturnType<typeof createExtensions>; context: UiContext; passkeyMode: boolean; busy: boolean; unsavedDrafts: boolean; reattachFiles: boolean; reload: () => void;
  } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  const canChange = $derived(extensions.host?.includes('pilot.add-ons') ?? true);
  let addons = $state.raw<Addon[]>();
  const isOwn = (addon: Addon) => addon.source === 'Pilot';
  const added = $derived(addons?.filter(addon => !isOwn(addon)));
  const pinned = $derived(extensions.installed.some(id => !(bundledUiExtensions as readonly string[]).includes(id)));
  let found = $state.raw<Found>();
  let address = $state('');
  let busy = $state(true);
  let feedback = $state<{ role: 'status' | 'alert'; text: string }>();
  let section: HTMLElement | undefined;
  let picker = $state<HTMLInputElement>();
  const open = () => !!section?.isConnected;
  const later = 'Chats can use it from their next message.';

  /** One request at a time. The button that started it is gone or disabled after that, so `focus` says where to go on. */
  async function run(work: () => Promise<string | void>, focus?: string) {
    busy = true;
    feedback = undefined;
    try {
      const text = await work();
      if (text) feedback = { role: 'status', text };
    } catch (problem) {
      if (handleUnauthorized(problem)) return;
      feedback = { role: 'alert', text: passkeyError(problem) };
      focus = undefined;
    } finally { busy = false; }
    await tick();
    if (focus && open()) document.querySelector<HTMLElement>(focus)?.focus();
  }
  void run(async () => { addons = await api<Addon[]>('addons'); });

  const look = (from: { source: string } | { update: string } | File) => run(async () => {
    found = undefined;
    const next = await (from instanceof File ? request<Found>('addons/file', { method: 'POST', body: from }) : api<Found>('addons/find', 'POST', from));
    if (next.same) return `You have the current version of ${next.name}.`;
    found = next;
  }, '#addon-found');

  /** Send a change that runs code only after the passkey has confirmed it. */
  async function change(path: string, method: 'POST' | 'PATCH' | 'DELETE', data: object | undefined, runsCode: boolean) {
    if (runsCode && passkeyMode) {
      await confirmPasskey({ addons: true }, open);
      if (!open()) return false;
    }
    addons = await api<Addon[]>(path, method, data);
    void extensions.loadAddons();
    return true;
  }
  const add = ({ id, name, version, replaces }: Found) => run(async () => {
    if (!await change('addons', 'POST', { id, version }, true)) return;
    found = undefined;
    address = '';
    return `${replaces ? 'Updated' : 'Added'} ${name}. ${later}`;
  }, '#addons-title');
  const turn = (addon: Addon, focus = '#addons-title') => run(async () => {
    const { id, name, on } = addon;
    if (await change('addons/' + id, 'PATCH', { on: !on }, !on && !isOwn(addon))) return on ? `Turned ${name} off.` : `Turned ${name} on. ${later}`;
  }, focus);
  async function turnOwn(addon: Addon, input: HTMLInputElement) {
    await turn(addon, '#own-' + addon.id);
    input.checked = addons!.find(({ id }) => id === addon.id)!.on;
  }
  function turnInBrowser(id: string, input: HTMLInputElement) {
    feedback = undefined;
    try { extensions.toggle(id, input.checked); }
    catch {
      input.checked = !extensions.savedDisabled.has(id);
      feedback = { role: 'alert', text: 'Could not save this in this browser.' };
    }
  }
  const remove = ({ id, name }: Addon) => {
    if (window.confirm(`Remove ${name}? What it saved stays on the computer that runs Pilot.`)) {
      void run(async () => { if (await change('addons/' + id, 'DELETE', undefined, false)) return `Removed ${name}.`; }, '#addons-title');
    }
  };
</script>

{#snippet from(source: string)}
  {#if isCitationUrl(source)}<a href={source} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">{source}</a>
  {:else}{source === 'Chat' ? 'Made in a chat' : source === 'File' ? 'From a file' : source}{/if}
{/snippet}
{#snippet settings({ id, on }: Addon)}
  {const own = $derived(extensions.registry.settings.filter(entry => entry.id === 'addon.' + id))}
  {#if on && own.length}<div class="own-settings"><ExtensionSlot extensions={own} {context}/></div>{/if}
{/snippet}
{#snippet question(addon: Found)}
  {const { server, web, skills, themes } = $derived(addon.parts)}
  <div class="found">
    <h4 id="addon-found" tabindex="-1">{addon.replaces ? 'Update' : 'Add'} {addon.name}?</h4>
    <p>{addon.description}</p>
    <p>{@render from(addon.source)}{#if addon.commit} · commit <code>{addon.commit.slice(0, 8)}</code>{/if} · {addon.files} files</p>
    {#if addon.replaces && addon.replaces !== addon.source}<p>It replaces the one from {@render from(addon.replaces)}.</p>{/if}
    <ul>
      {#if server}<li><code>server.mjs</code> runs inside Pilot and can use everything that Pilot can.</li>{/if}
      {#if web}<li><code>web.js</code> runs in this page and can act as you.</li>{/if}
      {#if skills.length}<li>{skills.length === 1 ? 'Skill' : 'Skills'}: {skills.join(', ')}</li>{/if}
      {#if themes.length}<li>{themes.length === 1 ? 'Theme' : 'Themes'}: {themes.join(', ')}</li>{/if}
    </ul>
    <p>{server || web ? 'Nothing limits what an add-on can do. Only add code that you have read or whose author you trust.'
      : skills.length ? 'It contains instructions for the model and no code of its own.' : 'It contains colors and no code.'}</p>
    <div class="actions">
      <button type="button" class="primary" onclick={() => add(addon)}>{addon.replaces ? 'Update' : 'Add'}</button>
      <button type="button" onclick={() => { found = undefined; }}>Cancel</button>
    </div>
  </div>
{/snippet}

<section aria-labelledby="addons-title" aria-busy={busy} bind:this={section}>
  <h3 id="addons-title" tabindex="-1">Added by you</h3>
  <p>An add-on can bring tools for the model, commands, buttons, a side panel and themes.{#if canChange}{' '}To have Pilot make one, enter <code>/add-on</code> in a chat and say what it should do.{/if}</p>
  <fieldset disabled={busy}>
    {#if added?.length}
      <ul>
        {#each added as addon (addon.id)}
          {const { id, name, description, source, on, version, error } = $derived(addon)}
          <li class="addon">
            <div>
              <strong>{name}</strong>{#if !on}<em>Off</em>{/if}
              {#if found?.id !== id}
                <p>{description}</p>
                <p class="source">{@render from(source)}</p>
              {/if}
              {#if error}<p class="error">{version ? 'The new version could not load, so the previous one still runs.' : 'This add-on could not load.'} {error}</p>{/if}
            </div>
            {#if canChange && found?.id !== id}
              <div class="actions">
                <button type="button" aria-label={`Turn ${on ? 'off' : 'on'} ${name}`} onclick={() => turn(addon)}>Turn {on ? 'off' : 'on'}</button>
                {#if source !== 'Chat' && source !== 'File'}<button type="button" aria-label={'Update ' + name} onclick={() => look({ update: id })}>Update</button>{/if}
                <a href={apiPath(`addons/${id}/file`)} download aria-label={'Download ' + name}>Download</a>
                <button type="button" class="remove" aria-label={'Remove ' + name} onclick={() => remove(addon)}>Remove</button>
              </div>
            {/if}
            {#if found?.id === id}{@render question(found)}{:else}{@render settings(addon)}{/if}
          </li>
        {/each}
      </ul>
    {/if}
    {#if found && !added?.some(addon => addon.id === found!.id)}{@render question(found)}{/if}
    {#if addons && canChange}
      <form onsubmit={event => { event.preventDefault(); void look({ source: address }); }}>
        <label for="addon-address">Add from a Git address</label>
        <div class="actions">
          <input id="addon-address" bind:value={address} required inputmode="url" placeholder="https://github.com/…" autocapitalize="off" autocomplete="off" spellcheck="false">
          <button>Look at it</button>
        </div>
      </form>
      <button type="button" class="from-file" onclick={() => picker!.click()}>Add from a file</button>
      <input type="file" hidden accept=".gz,application/gzip" bind:this={picker} onchange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = ''; // The same file can be chosen again.
        if (file) void look(file);
      }}>
    {/if}
  </fieldset>
  {#if busy && !addons}<p role="status">Loading add-ons…</p>{/if}
  {#if feedback}<p class={{ error: feedback.role === 'alert' }} role={feedback.role}>{feedback.text}</p>{/if}
</section>

{#snippet option(id: string, name: string, description: string, on: boolean, turn: (input: HTMLInputElement) => void, error?: string, locked = false)}
  <label class="option">
    <input {id} type="checkbox" checked={on} disabled={busy || locked} aria-labelledby={id + '-name'} aria-describedby={id + '-description'} onchange={event => turn(event.currentTarget)}>
    <span>
      <strong id={id + '-name'}>{name}</strong>
      <span id={id + '-description'}>{description}</span>
      {#if error}<span class="error">It could not load. {error}</span>{/if}
    </span>
  </label>
{/snippet}
<section aria-labelledby="included-title">
  <h3 id="included-title">Included with Pilot</h3>
  {#each addons?.filter(isOwn) as addon (addon.id)}
    {@render option('own-' + addon.id, addon.name, addon.description, addon.on, input => turnOwn(addon, input), addon.error, !canChange)}
    {@render settings(addon)}
  {/each}
  <p>The next ones are for this browser only. Some need a reload.</p>
  {#if pinned}<p><strong>Only enable extensions you trust.</strong> They can read your chats, send messages and change settings.</p>{/if}
  {#each extensions.installed as id (id)}
    {const { name, description } = $derived(extensionDetails(id))}
    {@render option('extension-' + id, name, description, !extensions.savedDisabled.has(id), input => turnInBrowser(id, input))}
  {/each}
  {#if extensions.needsReload}
    {#if unsavedDrafts}<p>This browser could not save all your drafts for reload.</p>{/if}
    {#if reattachFiles}<p>Reattach local files after reloading.</p>{/if}
    <button type="button" class="reload" disabled={replying} onclick={reload}>Reload to apply</button>
  {/if}
  {#if extensions.registry.errors.length}
    <details><summary>Errors in this page ({extensions.registry.errors.length})</summary>
      <ul>{#each extensions.registry.errors as message}<li>{message}</li>{/each}</ul>
    </details>
  {/if}
</section>

<style>
  section { margin-bottom:1.4rem; }
  fieldset { min-width:0; margin:0; padding:0; border:0; }
  h3 { margin:0; font-size:.95rem; font-weight:600; }
  h4 { margin:0; font-size:.88rem; font-weight:600; }
  ul { margin:.6rem 0; padding:0; list-style:none; }
  .addon { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:.5rem .85rem; padding:.6rem 0; border-top:1px solid var(--line); }
  .addon > div:first-child { flex:1 1 14rem; min-width:0; }
  strong { font-size:.88rem; font-weight:600; }
  em { margin-left:.5rem; color:var(--muted); font-size:.78rem; font-style:normal; }
  p, .found li { margin:.2rem 0 0; color:var(--muted); font-size:.78rem; line-height:1.45; overflow-wrap:anywhere; text-wrap:pretty; }
  a { color:var(--accent-text); text-underline-offset:.22em; }
  .source { font-size:.72rem; }
  .actions > a { align-self:center; padding:.5rem .4rem; font-size:.8rem; }
  .from-file { margin-top:.5rem; }
  .error { color:var(--danger); }
  .found { flex:1 1 100%; min-width:0; padding:.75rem .85rem; border:1px solid var(--control-border); border-radius:var(--radius); background:var(--surface); }
  .found ul { margin:.5rem 0; }
  form { margin-top:.9rem; }
  /* An add-on brings plain elements. They get the look of the other forms in Settings. */
  .own-settings { flex:1 1 100%; min-width:0; margin:.5rem 0 1rem; padding-left:.85rem; border-left:2px solid var(--line); }
  .own-settings :global {
    form { display:grid; justify-items:start; gap:.35rem; }
    label { display:grid; width:100%; margin-top:.4rem; gap:.3rem; }
    input:not([type=checkbox],[type=radio]) { box-sizing:border-box; width:100%; padding:.5rem .65rem; border-color:var(--control-border); background:var(--pilot-background); font:400 .875rem/1.45 var(--pilot-font); }
    p, li { margin:.2rem 0 0; color:var(--muted); font-size:.78rem; line-height:1.45; overflow-wrap:anywhere; }
    a { color:var(--accent-text); text-underline-offset:.22em; }
    button { margin-top:.5rem; font-size:.8rem; }
    .error { color:var(--danger); }
  }
  label { font-size:.8rem; font-weight:600; }
  .actions { display:flex; flex-wrap:wrap; gap:.4rem; }
  .found .actions { margin-top:.7rem; }
  form .actions { flex-wrap:nowrap; margin-top:.35rem; }
  input { flex:1; min-width:0; padding:.5rem .65rem; border-color:var(--control-border); background:var(--pilot-background); font:400 .875rem/1.45 var(--pilot-font); }
  button { flex:none; font-size:.8rem; }
  .option { display:flex; align-items:center; gap:.8rem; margin-top:.5rem; padding:.45rem .85rem; border:1px solid color-mix(in srgb,var(--pilot-foreground) 24%,transparent);
    border-radius:var(--radius); font-weight:400; cursor:pointer; overflow-wrap:anywhere; }
  .option:hover { border-color:var(--control-border); background:var(--tint); }
  .option input { flex:none; width:1rem; height:1rem; margin:0; padding:0; accent-color:var(--pilot-accent); }
  .option span span { display:block; margin-top:.15rem; color:var(--muted); font-size:.78rem; line-height:1.45; text-wrap:pretty; }
  .option .error { color:var(--danger); }
  .reload { margin-top:.6rem; }
  .remove { color:var(--danger); }
  @media (pointer:coarse) { input { font-size:1rem; } }
</style>
