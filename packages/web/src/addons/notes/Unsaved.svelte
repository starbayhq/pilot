<script lang="ts">
  import { untrack } from 'svelte';
  import type { UiContext } from '../../lib/ui-extensions';
  import { readUnsaved } from './api.js';
  import { id } from './open';

  let { context }: { context: UiContext } = $props();
  // The list of server extensions comes again after each sign-in. A session that ended can have left a note unsaved.
  $effect(() => {
    if (context.hostExtensions && readUnsaved()) untrack(() => context.showPanel(id));
  });
</script>
