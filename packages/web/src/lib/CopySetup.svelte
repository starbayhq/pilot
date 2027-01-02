<script lang="ts">
  import type { ProjectFolder } from '@starbayhq/pilot-core/contracts';

  let { folder, save }: { folder: ProjectFolder; save: (command: string) => void } = $props();
  const id = $props.id();
  let command = $derived(folder.setup ?? '');
</script>

<details>
  <summary aria-label={'Set up new copies of ' + folder.name}>{#if folder.setup}New copies run <code>{folder.setup}</code>{:else}Set up new copies…{/if}</summary>
  <label for={id}>Command for new separate copies of {folder.name}</label>
  <textarea {id} rows="2" maxlength="2000" spellcheck="false" autocapitalize="off" aria-describedby={id + '-help'} placeholder={'cp "$PILOT_ORIGINAL/.env" . && pnpm install'} bind:value={command}></textarea>
  <p id={id + '-help'}>A copy lacks the files that Git ignores. This command runs in each new one, in the background, and <code>PILOT_ORIGINAL</code> is the folder of the original.</p>
  <button type="button" disabled={command.trim() === (folder.setup ?? '')} onclick={() => save(command)}>Save command</button>
</details>

<style>
  details { flex-basis:100%; min-width:0; margin:0; color:var(--muted); }
  summary { cursor:pointer; color:var(--accent-text); }
  label { display:block; margin:.4rem 0 .25rem; }
  textarea { box-sizing:border-box; width:100%; padding:.4rem .6rem; border:1px solid var(--control-border); border-radius:var(--radius-sm); resize:vertical;
    color:var(--pilot-foreground); background:var(--pilot-background); font:400 .8125rem/1.5 var(--pilot-font-mono, monospace); }
  textarea:focus-visible { outline:2px solid var(--pilot-accent); outline-offset:1px; }
  p { margin:.2rem 0 .4rem; }
  button { font-size:.8rem; }
  @media (pointer:coarse) { summary { min-height:44px; align-content:center; } textarea { font-size:1rem; } }
</style>
