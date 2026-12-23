<script lang="ts">
  import Icon from '../../lib/Icon.svelte';
  import type { UiContext } from '../../lib/ui-extensions';
  import Notes from './Notes.svelte';
  import Selection from './Selection.svelte';
  import { logbook, saveToLogbook } from './notes/api.js';
  import { logbookAvailable, notesAvailable } from './notes/commands';

  let { context }: { context: UiContext } = $props();
</script>

<!-- Mount the panel and its selection listeners only when the host serves notes. Logbook takes their place. -->
{#if logbookAvailable(context)}
  <a href={logbook + 'open'} target="_blank" rel="noreferrer" aria-label="Open Logbook" title="Open Logbook"><Icon name="notebook"/></a>
  <Selection {context} label="Save to Logbook" save={saveToLogbook}/>
{:else if notesAvailable(context)}
  <Notes {context}/>
{/if}

<style>
  a { display:grid; place-items:center; flex:none; width:var(--eclipse-control,30px); height:var(--eclipse-control,30px); color:var(--muted); }
  @media (pointer:coarse), (max-width:760px) {
    a { width:44px; height:44px; }
  }
</style>
