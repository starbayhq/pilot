<script lang="ts">
  import type { ConversationSnapshot } from '@starbayhq/pilot-core/contracts';

  let { window: usage, lastFailure, openStats }: {
    window: ConversationSnapshot['contextWindow']; lastFailure?: ConversationSnapshot['lastCompactionFailure']; openStats: () => void;
  } = $props();
  const id = $props.id();
  const count = new Intl.NumberFormat();
  const short = new Intl.NumberFormat(undefined, {notation:'compact', maximumFractionDigits:1});
  const percent = new Intl.NumberFormat(undefined, {style:'percent', maximumFractionDigits:0});
  let fraction = $derived(usage.limit ? usage.used / usage.limit : null);
  let label = $derived(fraction === null ? short.format(usage.used) + ' tokens'
    : fraction > 0 && fraction < 0.01 ? '<1%' : percent.format(fraction));
  let hint = $derived(count.format(usage.used) + (usage.limit ? ' of ' + count.format(usage.limit) : '') + ' tokens in context · ' + usage.source);
</script>

<div class="meter">
  <button class="trigger" type="button" onclick={openStats} aria-haspopup="dialog"
    aria-label={'Context window, ' + label + (lastFailure ? ', last compaction failed' : '')} aria-describedby={id + '-hint'}>
    <i class={{ failed: !!lastFailure }} aria-hidden="true" style:--fill={Math.min(1, fraction ?? 0) * 100 + '%'}></i><span class="context-label">{label}</span>
  </button>
  <span class="hint" role="tooltip" id={id + '-hint'}>{hint}</span>
</div>

<style>
  .meter { position:relative; }
  .trigger { display:flex; align-items:center; gap:.4rem; height:var(--composer-control); padding:0 .5rem; background:transparent; border-color:transparent; color:var(--muted); white-space:nowrap; font:600 .75rem var(--pilot-font); }
  .trigger:focus-visible { border-color:var(--control-border); color:var(--accent-text); }
  .trigger i { position:relative; width:1rem; height:1rem; }
  .trigger i::before { content:''; position:absolute; inset:0; border-radius:50%; background:conic-gradient(var(--pilot-accent) var(--fill), var(--control-border) 0); mask:radial-gradient(closest-side,transparent 57%,black 62%); }
  .hint { position:absolute; z-index:1; bottom:calc(100% + .4rem); right:0; padding:.4rem .65rem; width:max-content; max-width:min(17rem,60vw); color:var(--pilot-foreground); border:1px solid var(--control-border); background:var(--surface); font-size:.72rem; pointer-events:none; visibility:hidden; }
  .trigger:focus-visible + .hint { visibility:visible; }
  @media (hover:hover) { .trigger:hover + .hint { visibility:visible; } }
  .failed::after { content:'!'; position:absolute; inset:0; color:var(--danger); line-height:1rem; font-style:normal; }
  @container (max-width:22rem) {
    .trigger { min-width:44px; padding-inline:0; justify-content:center; }
  }
</style>
