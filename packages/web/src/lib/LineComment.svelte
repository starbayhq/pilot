<script lang="ts">
  let { place, text = $bindable(), disabled, add, close }: {
    place: string; text: string; disabled: boolean; add: () => void; close: () => void;
  } = $props();
  const id = $props.id();
  const touch = matchMedia('(hover: none) and (pointer: coarse)');
  let input: HTMLTextAreaElement;
  $effect(() => { void place; input.focus(); });

  function keys(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    // As in the message box. On a touch screen Enter starts a new line.
    if (event.key === 'Enter' && !event.shiftKey && (!touch.matches || event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (!event.repeat && !disabled && text.trim()) add();
    }
  }
</script>

<form onsubmit={event => { event.preventDefault(); add(); }}>
  <label for={id}>Comment on {place}</label>
  <textarea {id} bind:this={input} bind:value={text} rows="2" maxlength="4000" aria-describedby={id + '-hint'} onkeydown={keys}></textarea>
  <p id={id + '-hint'}>Choose another line number to include the lines up to it.</p>
  <div>
    <button class="primary" disabled={disabled || !text.trim()}>Add to message</button>
    <button type="button" onclick={() => { text = ''; close(); }}>Cancel</button>
  </div>
</form>

<style>
  form { display:grid; gap:.4rem; margin:0; padding:.6rem .75rem .7rem; border-block:1px solid var(--line); background:var(--sidebar);
    font:.8125rem/1.5 var(--pilot-font); color:var(--pilot-foreground); white-space:normal; }
  label { font-weight:600; }
  p { margin:0; font-size:.75rem; color:var(--muted); }
  textarea { box-sizing:border-box; width:100%; padding:.45rem .6rem; border:1px solid var(--control-border); border-radius:var(--radius-sm); resize:vertical;
    font:inherit; color:inherit; background:var(--pilot-background); field-sizing:content; max-height:12rem; }
  textarea:focus-visible { outline:2px solid var(--pilot-accent); outline-offset:1px; }
  div { display:flex; flex-wrap:wrap; gap:.5rem; }
  button { font-size:.8rem; }
  @media (pointer:coarse) { textarea { font-size:1rem; } button { min-height:44px; } }
</style>
