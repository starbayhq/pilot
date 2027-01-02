<script lang="ts">
  import type { UiSlotEntry } from './load-ui-extensions';
  import type { UiContext } from './ui-extensions';

  let { extensions, context }: {
    extensions: UiSlotEntry[];
    context: UiContext;
  } = $props();
</script>

{#each extensions as extension (extension.id)}
  <svelte:boundary>
    <extension.component {context} />
    {#snippet failed()}
      <p role="status">Could not display the add-on {extension.id.slice('addon.'.length)}.</p>
    {/snippet}
  </svelte:boundary>
{/each}
