<script lang="ts">
  import { onMount, tick } from 'svelte';
  import Icon from './Icon.svelte';

  type Item = { id: string; name: string; group: string };
  let { items, current, choose, back, add }: {
    /** Those of one group follow each other. */
    items: Item[];
    current: string;
    choose: (id: string) => void;
    back: () => void;
    /** Opens the settings where more models come from. */
    add: () => void;
  } = $props();

  const id = $props.id();
  let input: HTMLInputElement;
  let list: HTMLDivElement;
  let query = $state('');
  let highlighted = $state<string>();
  // “gpt6 luna” finds GPT-6-Luna.
  const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, '');
  let words = $derived(plain(query).split(/\s+/).filter(Boolean));
  let found = $derived(items.filter(item => {
    const text = plain([item.group, item.name, item.id].join(' '));
    return words.every(word => text.includes(word));
  }));
  let active = $derived(found.find(item => item.id === (highlighted ?? current)) ?? found[0]);
  let groups = $derived(Map.groupBy(found, item => item.group));
  const optionId = (item: Item) => id + '-' + encodeURIComponent(item.id);

  onMount(() => {
    const option = list.querySelector<HTMLElement>('[aria-selected="true"]');
    if (option) list.scrollTop = option.offsetTop - (list.clientHeight - option.offsetHeight) / 2;
    // On a phone, the keyboard would cover the list before anyone wants to search.
    (matchMedia('(pointer:coarse)').matches ? option : input)?.focus({ preventScroll: true });
  });

  function keys(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault(); // Back to the settings, which another Escape closes.
      back();
    } else if (event.key === 'Enter' && (event.target === input || (event.target as Element).role === 'option')) {
      event.preventDefault();
      if (active && !event.repeat) choose(active.id);
    } else if (found.length && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      const next = found[(found.indexOf(active) + (event.key === 'ArrowUp' ? -1 : 1) + found.length) % found.length];
      highlighted = next.id;
      void tick().then(() => document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' }));
    }
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="chooser" onkeydown={keys}>
  <div class="search">
    <button type="button" class="back" aria-label="Back to runtime settings" onclick={back}><Icon name="chevron"/></button>
    <input bind:this={input} type="text" role="combobox" aria-label="Search models" aria-expanded="true" aria-autocomplete="list" aria-controls={id}
      aria-activedescendant={active && optionId(active)} placeholder="Search models…" autocomplete="off" autocapitalize="off" spellcheck="false"
      value={query} oninput={event => { query = event.currentTarget.value; highlighted = query ? '' : undefined; list.scrollTop = 0; }}/>
  </div>
  <div bind:this={list} {id} class="list" role="listbox" aria-label="Models">
    {#each groups as [group, entries] (group)}
      <div role="group" aria-label={group}>
        <p aria-hidden="true">{group}</p>
        {#each entries as item (item.id)}
          <button type="button" role="option" id={optionId(item)} class={{ active: item === active }} tabindex="-1" aria-selected={item.id === current}
            onpointermove={() => highlighted = item.id} onclick={() => choose(item.id)}>
            <span>{item.name}</span>{#if item.id === current}<Icon name="check"/>{/if}
          </button>
        {/each}
      </div>
    {/each}
  </div>
  {#if !found.length}<p class="empty" role="status">No model matches.</p>{/if}
  <button type="button" class="add" onclick={add}><Icon name="plus"/>Add models</button>
</div>

<style>
  .search { display:flex; align-items:center; gap:.25rem; padding-bottom:.5rem; border-bottom:1px solid var(--line); }
  .search:has(input:focus-visible) { border-color:var(--pilot-accent); }
  .back { display:grid; place-items:center; flex:none; width:var(--composer-control); height:var(--composer-control); padding:0; border:0; background:none; color:var(--muted); }
  .back :global(svg) { transform:rotate(180deg); }
  .search input { flex:1; min-width:0; min-height:0; padding:.2rem 0; border:0; outline:0; background:none; font:400 .84rem/1.4 var(--pilot-font); }
  .search input::placeholder { color:var(--muted); }
  .list { position:relative; max-height:min(21rem,42dvh); margin-inline:-.4rem; padding-inline:.4rem; overflow:auto; overscroll-behavior:contain; }
  .list p { padding:.7rem .55rem .25rem; color:var(--muted); font-size:.7rem; font-weight:650; }
  .list button, .add {
    display:flex; align-items:center; gap:.6rem; width:100%; min-height:2.1rem; padding:.3rem .55rem; border:0; background:none;
    color:var(--pilot-foreground); font:400 .8rem/1.4 var(--pilot-font); text-align:left;
  }
  .list button:hover { background:none; }
  .list button.active { background:var(--tint); box-shadow:inset 2px 0 var(--pilot-accent); }
  .list span { flex:1; overflow-wrap:anywhere; }
  .list :global(svg) { flex:none; color:var(--accent-text); }
  .empty { padding:1rem .55rem; color:var(--muted); }
  .add { margin-top:.5rem; border-top:1px solid var(--line); color:var(--muted); }
  .add:hover { color:var(--pilot-foreground); }
  @media (pointer:coarse), (max-width:760px) {
    .search input { font-size:1rem; align-self:stretch; }
    .list button, .add { min-height:44px; }
  }
  @media (max-width:760px) { .list { max-height:calc(100dvh - 14rem); } }
</style>
