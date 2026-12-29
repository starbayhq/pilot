<script lang="ts">
  import { untrack } from 'svelte';
  import type { UiContext } from '../../lib/ui-extensions';
  import Selection from './Selection.svelte';
  import { readUnsaved, saveNote, saveToLogbook } from './notes/api.js';
  import { logbookAvailable, notesAvailable, openNote } from './notes/commands';

  let { context }: { context: UiContext } = $props();
  const notes = $derived(notesAvailable(context) && !logbookAvailable(context));
  $effect(() => {
    if (notes && readUnsaved()) untrack(() => context.showPanel('eclipse'));
  });
</script>

{#if logbookAvailable(context)}
  <Selection {context} label="Save to Logbook" save={saveToLogbook}/>
{:else if notes}
  <Selection {context} label="Save note" save={saveNote}
    onsaved={(record: object) => openNote(context, { view:'note', record })}/>
{/if}
