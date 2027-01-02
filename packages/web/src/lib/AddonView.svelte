<script lang="ts">
  import { untrack } from 'svelte';
  import type { AddonContext, AddonMount, AddonMounted } from './addon-page';

  let { mount, context }: { mount: AddonMount; context: AddonContext } = $props();
  let view: AddonMounted | undefined;
  let shown: AddonContext | undefined;
  export function beforeLeave(back: boolean) { return view?.beforeLeave?.(back) ?? true; }
  function attach(element: HTMLElement) {
    untrack(() => {
      shown = context;
      view = mount(element, shown) ?? undefined;
    });
    return () => {
      view?.destroy?.();
      view = undefined;
    };
  }
  $effect(() => {
    const next = context;
    untrack(() => {
      // The add-on drew the first context when it mounted.
      if (next !== shown) view?.update?.(next);
      shown = next;
    });
  });
</script>

<div {@attach attach}></div>

<style>
  /* The add-on's own elements take part in the layout around them, like those of a built-in control. */
  div { display:contents; }
</style>
