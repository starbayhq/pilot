<script lang="ts">
  import { onMount } from 'svelte';
  import type { JobInput } from '@starbayhq/pilot-core/contracts';
  import Icon from './Icon.svelte';
  import { costLimits, jobLimits } from './jobs';

  let { job, trusts, priced, disabled, hint, copyOf, copy, update, separate, cancel }: {
    job: JobInput;
    /** The chat’s tools run without asking in any case. */
    trusts: boolean;
    /** Pilot knows what the model costs. */
    priced: boolean;
    disabled: boolean;
    hint?: string;
    /** The project, if this new chat can work in a copy of it. */
    copyOf?: string;
    copy?: true;
    separate: (copy?: true) => void;
    update: (job: JobInput) => void;
    cancel: () => void;
  } = $props();
  const id = $props.id();
  let check: HTMLInputElement;
  onMount(() => { if (!job.check) check.focus({ preventScroll: true }); });
</script>

<fieldset {disabled}>
  <legend>Hand over a job</legend>
  <button type="button" class="dialog-close" aria-label="Send as an ordinary message" title="Send as an ordinary message" onclick={cancel}><Icon name="close"/></button>
  <label>Done when this command succeeds
    <input bind:this={check} required maxlength="1000" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" placeholder="pnpm test"
      aria-describedby={id} value={job.check} oninput={event => update({ ...job, check: event.currentTarget.value })}/>
  </label>
  <label class="limit">Time limit
    <span class="select-wrap"><select value={job.minutes} onchange={event => update({ ...job, minutes: Number(event.currentTarget.value) })}>
      {#each jobLimits as [minutes, label]}<option value={minutes}>{label}</option>{/each}
    </select></span>
  </label>
  {#if priced}
    <label class="limit">Cost limit
      <span class="select-wrap"><select value={job.dollars ?? ''} onchange={event => update({ ...job, dollars: Number(event.currentTarget.value) || undefined })}>
        <option value="">None</option>
        {#each costLimits as dollars}<option value={dollars}>${dollars}</option>{/each}
      </select></span>
    </label>
  {/if}
  {#if !trusts}
    <label class="trust"><input type="checkbox" checked={!!job.trusted} onchange={event => update({ ...job, trusted: event.currentTarget.checked || undefined })}/>
      Edit files and run commands without asking, until the job ends</label>
  {/if}
  {#if copyOf !== undefined}
    <label class="trust"><input type="checkbox" checked={!!copy} onchange={event => separate(event.currentTarget.checked || undefined)}/>
      <span>Work in a separate copy of {copyOf}<small>It starts from the last commit. Your files stay as they are until you move the changes over.</small></span></label>
  {/if}
  <p {id} role={hint ? 'status' : undefined}>{hint ?? 'Pilot keeps working until this command succeeds, and runs it without asking.'}</p>
</fieldset>

<style>
  fieldset { position:relative; display:flex; flex-wrap:wrap; gap:.55rem .65rem; min-width:0; margin:0; padding:.7rem .8rem; border:0; border-bottom:1px solid var(--line); }
  legend { float:inline-start; width:100%; padding:0; font-size:.8125rem; font-weight:600; }
  .dialog-close { position:absolute; inset-block-start:calc(1.3rem - var(--composer-control) / 2); inset-inline-end:.3rem; width:var(--composer-control); height:var(--composer-control); color:var(--muted); }
  label { display:grid; flex:1 1 14rem; gap:.3rem; min-width:0; font-size:.78rem; color:var(--muted); }
  .limit { flex:0 1 8rem; }
  input:not([type=checkbox]),select { box-sizing:border-box; width:100%; min-width:0; min-height:2.25rem; padding:.35rem .6rem; border:1px solid var(--control-border);
    border-radius:var(--radius-sm); color:var(--pilot-foreground); background:var(--pilot-background); font:400 .875rem/1.4 var(--pilot-font); }
  input:not([type=checkbox]) { font-family:var(--pilot-font-mono, monospace); }
  input::placeholder { color:var(--muted); opacity:.8; }
  :is(input,select):focus-visible { outline:2px solid var(--pilot-accent); outline-offset:1px; }
  .trust { display:flex; flex-basis:100%; align-items:center; gap:.5rem; color:var(--pilot-foreground); font-size:.8125rem; }
  small { display:block; color:var(--muted); font-size:.76rem; }
  .trust input { flex:none; margin:0; accent-color:var(--pilot-accent); }
  p { flex-basis:100%; margin:0; color:var(--muted); font-size:.76rem; }
  @media(pointer:coarse) { input:not([type=checkbox]),select { min-height:44px; font-size:1rem; } .trust { min-height:44px; } }
</style>
