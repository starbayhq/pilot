<script lang="ts">
  import { api, getUnauthorizedHandler } from './api';

  const handleUnauthorized = getUnauthorizedHandler();
  let link = $state(''), reachable = $state(false), others = $state(0), busy = $state(false);
  /** Whether phone access is on, where Pilot can change it. */
  let phone = $state<boolean>();
  let code = $state.raw<boolean[][]>();
  let feedback = $state<{ role: 'status' | 'alert'; text: string }>();
  // Whoever turns it off there can't come back.
  const atPhoneAddress = $derived(!!link && new URL(link).host === location.host);

  function failed(cause: unknown, text: string) {
    if (!handleUnauthorized(cause)) feedback = { role: 'alert', text: cause instanceof Error ? cause.message : text };
  }
  async function show() {
    feedback = undefined;
    try {
      const made = await api<{ url: string; reachable: boolean; others: number; phone?: boolean }>('session/link', 'POST');
      const { encode } = await import('uqr');
      code = encode(made.url, { border: 4 }).data;
      ({ url: link, reachable, others, phone } = made);
    } catch (cause) { failed(cause, 'Could not make a link.'); }
  }
  async function usePhone(on: boolean) {
    busy = true;
    feedback = undefined;
    try {
      const problem = await api('phone-access', 'PUT', { on }).then(() => undefined, (cause: unknown) => ({ cause }));
      // Turning it off can fail halfway. Show what is true now.
      await show();
      if (problem) failed(problem.cause, 'Could not change this.');
    } finally { busy = false; }
  }
  async function endOthers() {
    try {
      await api('session/others', 'DELETE');
      // That ended the link on this page too.
      await show();
      feedback ??= { role: 'status', text: 'Only this browser is signed in now.' };
    } catch (cause) { failed(cause, 'Could not sign them out.'); }
  }
  async function copy() {
    try { await navigator.clipboard.writeText(link); feedback = { role: 'status', text: 'Link copied.' }; }
    catch { feedback = { role: 'alert', text: 'Could not copy the link.' }; }
  }
</script>

<button onclick={show}>{link ? 'New link' : 'Sign in another device'}</button>
{#if link || feedback}
  <div class="link">
    {#if link && reachable && code}
      <svg viewBox={`0 0 ${code.length} ${code.length}`} role="img" aria-label="QR code of the link" shape-rendering="crispEdges">
        <path fill="#fff" d={`M0 0h${code.length}v${code.length}H0z`}/>
        <path fill="#000" d={code.flatMap((row, y) => row.map((dark, x) => dark ? `M${x} ${y}h1v1h-1z` : '')).join('')}/>
      </svg>
    {/if}
    <div>
      {#if link}
        <p>{#if reachable}Scan this with the other device, or open the link there. It signs in to <strong>{new URL(link).host}</strong>{:else}Open this link in another browser on this computer. It signs in{/if} once, in the next ten minutes.{phone ? ' The device needs Tailscale too, signed in to the same account.' : ''}</p>
        <div class="buttons">
          <button onclick={copy}>Copy link</button>
          {#if others}<button onclick={endOthers}>Sign out {others === 1 ? 'the other browser' : `${others} other browsers`}</button>{/if}
          {#if phone && !atPhoneAddress}<button onclick={() => usePhone(false)} disabled={busy}>{busy ? 'Turning off…' : 'Turn off phone access'}</button>{/if}
        </div>
      {/if}
      {#if phone === false}
        <p class="phone"><strong>On your phone or another computer</strong><br>Install <a href="https://tailscale.com/download" target="_blank" rel="noopener noreferrer">Tailscale</a> on Pilot’s computer and on the other device, and sign in with the same account on both. It is a private network for your own devices, and Pilot uses the computer’s name there as its address.</p>
        <button onclick={() => usePhone(true)} disabled={busy}>{busy ? 'Turning on…' : 'Turn on phone access'}</button>
      {/if}
      {#if feedback}<p class={{ error: feedback.role === 'alert' }} role={feedback.role}>
        {#each feedback.text.split(/(https:\/\/[^\s`]*[\w/]|`[^`]+`)/) as part, index (index)}
          {#if index % 2 === 0}{part}{:else if part.startsWith('`')}<code>{part.slice(1, -1)}</code>{:else}<a href={part} target="_blank" rel="noopener noreferrer">{part}</a>{/if}
        {/each}
      </p>{/if}
    </div>
  </div>
{/if}

<style>
  button { font-size:.8rem; }
  .link { display:flex; flex:1 1 100%; flex-wrap:wrap; align-items:center; gap:.85rem; }
  .link > div { flex:1 1 12rem; min-width:0; }
  svg { flex:none; width:11rem; max-width:100%; border-radius:var(--radius-sm); }
  .buttons { display:flex; flex-wrap:wrap; gap:.5rem; }
  p { margin:0 0 .5rem; color:var(--muted); font-size:.78rem; line-height:1.45; text-wrap:pretty; }
  button + p, .buttons + p { margin:.5rem 0 0; }
  p.phone { margin:1rem 0 .5rem; }
  strong { overflow-wrap:anywhere; color:var(--text); font-weight:600; }
  code { overflow-wrap:anywhere; font-size:.95em; }
  a { color:var(--accent-text); text-underline-offset:.22em; }
  .error { color:var(--danger); }
</style>
