<script lang="ts">
  import { api, getUnauthorizedHandler } from './api';

  const handleUnauthorized = getUnauthorizedHandler();
  let link = $state(''), others = $state(0);
  let code = $state.raw<boolean[][]>();
  let feedback = $state<{ role: 'status' | 'alert'; text: string }>();
  // A phone cannot open an address that means the computer itself.
  const local = $derived(!!link && /^(?:localhost|127\.[\d.]+|\[::1\])$/.test(new URL(link).hostname));

  async function show() {
    feedback = undefined;
    try {
      const { url, others: signedIn } = await api<{ url: string; others: number }>('session/link', 'POST');
      const { encode } = await import('uqr');
      code = encode(url, { border: 4 }).data;
      link = url;
      others = signedIn;
    } catch (cause) {
      if (!handleUnauthorized(cause)) feedback = { role: 'alert', text: cause instanceof Error ? cause.message : 'Could not make a link.' };
    }
  }
  async function endOthers() {
    try { await api('session/others', 'DELETE'); others = 0; feedback = { role: 'status', text: 'Only this browser is signed in now.' }; }
    catch (cause) { if (!handleUnauthorized(cause)) feedback = { role: 'alert', text: cause instanceof Error ? cause.message : 'Could not sign them out.' }; }
  }
  async function copy() {
    try { await navigator.clipboard.writeText(link); feedback = { role: 'status', text: 'Link copied.' }; }
    catch { feedback = { role: 'alert', text: 'Could not copy the link.' }; }
  }
</script>

<button onclick={show}>{link ? 'New link' : 'Sign in another device'}</button>
{#if link || feedback}
  <div class="link">
    {#if link && !local && code}
      <svg viewBox={`0 0 ${code.length} ${code.length}`} role="img" aria-label="QR code of the link" shape-rendering="crispEdges">
        <path fill="#fff" d={`M0 0h${code.length}v${code.length}H0z`}/>
        <path fill="#000" d={code.flatMap((row, y) => row.map((dark, x) => dark ? `M${x} ${y}h1v1h-1z` : '')).join('')}/>
      </svg>
    {/if}
    <div>
      {#if link}
        <p>{local ? 'Open this link in another browser on this computer.' : 'Scan this with the other device, or open the link there.'} It signs in once, in the next ten minutes.</p>
        {#if local}<p>Other devices cannot reach this Pilot yet. <a href="https://github.com/starbayhq/pilot#run-it-on-a-server" target="_blank" rel="noopener noreferrer">How to change that</a></p>{/if}
        <div class="buttons">
          <button onclick={copy}>Copy link</button>
          {#if others}<button onclick={endOthers}>Sign out {others === 1 ? 'the other browser' : `${others} other browsers`}</button>{/if}
        </div>
      {/if}
      {#if feedback}<p class={{ error: feedback.role === 'alert' }} role={feedback.role}>{feedback.text}</p>{/if}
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
  .buttons + p { margin:.5rem 0 0; }
  a { color:var(--accent-text); text-underline-offset:.22em; }
  .error { color:var(--danger); }
</style>
