<script module lang="ts">
  // Shared by all cards, so that a press on one also delays the card that moves into its place.
  let presses = $state(0);
  /** Back and Escape uncover a card without a click. The next tap can still be meant for what covered it. */
  export function delayDecisions() { presses++; }
  // The blocks of Hebrew, Arabic and the other scripts that Unicode writes from right to left.
  const rightToLeft = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;
</script>

<script lang="ts">
  import Icon from './Icon.svelte';
  import { onMount, tick } from 'svelte';
  import { isCitationUrl, visibleArguments, type WorkspaceApprovalRequest } from '@starbayhq/pilot-core/contracts';
  import { api, controlTimeout, getUnauthorizedHandler, Unreachable } from './api';
  import type { AccessMode } from './passkey';
  import { followRequests } from './approval-focus';
  import { getConversationResync, onMissingUpdate } from './watch-conversation';
  import { readArguments, requestedAddon, requestedEdit } from './approval-text';
  import EditReview from './EditReview.svelte';
  import { describeSchedule } from './routine-schedule';
  import { toolLabel } from './tool-summary';
  import { localShellHint } from './workspace-choice';

  let { id, name, approval, offline }: {
    id: string; name: string; approval: WorkspaceApprovalRequest; offline?: boolean;
  } = $props();
  const handleUnauthorized = getUnauthorizedHandler();
  // Each request of a task has its own park. Approving a stale request asks again under the current workspace,
  // with the same task ID and the next park.
  let request = $derived(approval.taskId + '#' + approval.park + (approval.stale ? ':stale' : approval.logbookFolder?.id ?? ''));
  const resync = getConversationResync();
  let confirmed = $state('');
  let remember = $state('');
  let decided = $state('');
  let error = $state('');
  let pending = $derived(decided === request && !error);
  let routine = $derived(approval.routine);
  const noticeId = $props.id();
  let webOff = $derived(offline && routine?.state === 'active' && !routine.condition);
  let source = $derived(routine?.prompt ?? approval.arguments);
  let text = $derived(visibleArguments(source).arguments);
  let edit = $derived(name === 'edit' && requestedEdit(text));
  let forum = $derived(approval.discourse && approval.serverUrl?.endsWith('/mcp') && isCitationUrl(approval.serverUrl)
    ? approval.serverUrl.slice(0, -4) : undefined);
  let addon = $derived(approval.addon && requestedAddon(text));
  let fields = $derived(routine ? [] : readArguments(text).filter(field => !addon || !['name', 'description', 'base'].includes(field.name)));
  let box: HTMLDivElement;
  let more = $state(false);
  let actions: HTMLDivElement;
  // A request takes a decision once it has been on screen for a moment. Otherwise the second click of a
  // double-click, or a held key, would decide a request that has only just appeared.
  let ready = $state(false);

  $effect(() => {
    void request;
    void presses;
    ready = false;
    let timer: number | undefined;
    const observer = new IntersectionObserver(entries => {
      window.clearTimeout(timer);
      ready = false;
      if (entries.at(-1)!.isIntersecting) timer = window.setTimeout(() => ready = true, 700);
    });
    observer.observe(actions);
    return () => { observer.disconnect(); window.clearTimeout(timer); };
  });

  onMount(() => {
    const transcript = actions.closest('.thread')!, flow = actions.closest('.delegation, .transcript-flow')!;
    return () => { if (decided) void tick().then(() => followRequests(transcript, flow)); };
  });

  function measure() {
    more = box.scrollHeight - box.scrollTop - box.clientHeight > 2;
  }
  $effect(() => {
    void text;
    void request;
    box.scrollTop = 0;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  });

  $effect(() => {
    if (confirmed === request) return onMissingUpdate(resync);
  });

  async function decide(allow: boolean) {
    const accepted = ready && !pending;
    presses++;
    if (!accepted) return;
    // The decision names the request this card shows. Core refuses it when the task waits on another request.
    const { taskId, park, logbookFolder } = approval;
    const key = request;
    decided = key;
    error = '';
    try {
      const current = () => actions?.isConnected && key === request;
      async function withPasskey(change: { mcp: true } | { addons: true }) {
        if ((await api<AccessMode>('access', 'GET', undefined, controlTimeout())).mode !== 'passkey') return current();
        const { confirmPasskey, passkeyError } = await import('./passkey');
        return !!await confirmPasskey(change, current).catch(cause => {
          if (!handleUnauthorized(cause) && current()) error = passkeyError(cause);
        }) && current();
      }
      if (allow && approval.addon && !await withPasskey({ addons: true })) return;
      if (allow && remember === key && logbookFolder) {
        if (!await withPasskey({ mcp: true })) return;
        await api('mcp/servers/logbook', 'PATCH', { logbookFolder }, controlTimeout());
        if (!current()) return;
      }
      await api(`conversations/${id}/workspace-approvals/${taskId}`, 'POST', { allow, park }, controlTimeout());
      if (key === request) confirmed = key;
    } catch (cause) {
      if (!handleUnauthorized(cause) && key === request) error = (cause instanceof Error && cause.message) || 'Could not send the decision.';
      // The decision may have arrived. The stream can be on the same dead connection.
      if (cause instanceof Unreachable) resync();
    }
  }
</script>

<!-- The second click of a double-click elsewhere can land here once a panel has closed or the chat has moved. -->
<svelte:document onclickcapture={({ target }) => { if (!(target as Element).closest('[data-approval]')) presses++; }}/>
<section aria-label="Workspace approval" data-approval>
  <strong>
    {#if routine}{name === 'update_routine' ? 'Save this changed routine' : name === 'pause_routine' ? 'Resume this routine' : 'Schedule this routine'}?
    {:else if addon}{addon.change ? 'Change' : 'Add'} the add-on {addon.name}?
    {:else if approval.external}Approve {toolLabel(name)}?
    {:else}Approve {name} in {approval.workspaceName ?? 'this workspace'}?{/if}
  </strong>
  {#if routine}
    <p>{routine.name}<br>{describeSchedule(routine.schedule)}</p>
    <p class="note">
      {#if routine.workspaceName}Workspace · {routine.workspaceName}.{/if}
      {#if routine.state === 'finished'}This one-off has finished. Saving this prompt won’t schedule another run.
      {:else if webOff}<span id={noticeId}>Scheduled prompt · <strong>Web off in this chat</strong></span>
      {:else}
        {routine.state === 'paused' ? 'This routine stays paused. If you resume it, Pilot' : 'Pilot'}
        {#if routine.condition}checks the {routine.condition.scope ?? 'system'} service {routine.condition.name} on that schedule and sends this prompt when it starts or stops:
        {:else}sends this prompt on that schedule:{/if}
      {/if}
    </p>
  {:else if addon}
    <p>{addon.description}</p>
    <p class="note">
      {#if addon.code}This code becomes part of Pilot. It can read your chats, keys and files and act as you, and nothing limits it. Approve only what you have read or would trust.
      {:else if addon.skills}It contains instructions for the model and no code of its own.
      {:else}It contains colors and no code.{/if}
      {#if addon.change}Files that aren’t shown here stay as they are.{/if}
      YOLO does not cover it.
    </p>
  {:else if approval.external && name === 'read_url'}
    <p class="note">This sends the address to Jina Reader, which opens the page. This chat has used an MCP server or searched your other chats, so check that the address contains no private text.</p>
  {:else if approval.external}
    {#if approval.serverUrl}<p><code class="exact">{approval.serverUrl}</code></p>{/if}
    <p class="note">
      {#if name === 'service_logs'}This reads logs on the computer that runs Pilot. They can contain secrets, and the model provider receives what it returns.
      {:else if name === 'search_chats'}This looks for any of these words in your other chats. The model provider of this chat receives messages from up to five of them.
      {:else}This tool works outside the project and may change data there.{/if}
      YOLO does not cover it.
    </p>
  {/if}
  {#if approval.outsideProject}<p class="note">This path is outside the project.</p>{/if}
  {#if approval.location === 'local' && (name === 'bash' || name === 'bash_background')}
    <p class="note">{localShellHint}</p>
  {/if}
  {#if approval.hiddenCharacters || text !== source || fields.some(field => field.hidden)}
    <p class="warning">This request contains hidden or direction-changing characters, shown as \u escapes. Review it carefully before approving.</p>
  {/if}
  {#if routine && rightToLeft.test(text)}
    <p class="note">This prompt has right-to-left text. Names, numbers and symbols beside it can appear in another order than Pilot sends them.</p>
  {/if}
  {#if approval.stale}
    <p class="note">{approval.external ? 'The tool has changed since this request, or is unavailable. Deny ends it. Approve can run the call at once, make Pilot ask again, or fail.'
      : 'The workspace has changed since this request, or is unavailable. Deny ends it. Approve runs nothing yet: Pilot asks again if it can, and otherwise the call fails.'}</p>
  {/if}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (The request must be keyboard-scrollable.) -->
  <div class="request" bind:this={box} tabindex="0" onscroll={measure}>
    {#if edit}
      <EditReview {edit} pending/>
    {:else}
      {#each fields as { name, block, code, text }}
        {#if addon && code && !text}<h3 class="exact">{name} · deleted</h3>
        {:else if block}
          <h3 class="exact">{name}</h3>
          <pre class="exact">{#if code}{#each text.split('\n') as line}<span class="exact">{line + '\n'}</span>{/each}{:else}{text}{/if}</pre>
        {:else}
          {const kind = $derived(forum && /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text)) && /^(topic|category|post)_id$/.exec(name)?.[1])}
          <code class="exact">{name}: {text}{#if kind}<a href={forum + '/' + kind[0] + '/' + text} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">Open {kind} <Icon name="external"/></a>{/if}</code>
        {/if}
      {:else}<pre class={{ exact: !routine }} dir={routine ? 'auto' : undefined}>{text}</pre>{/each}
    {/if}
  </div>
  {#if more}<p class="note"><span aria-hidden="true">↓ </span>More below. Scroll to review the whole request.</p>{/if}
  {#if decided === request && error}<p class="error" role="alert">{error}</p>{/if}
  {#if fields.length}
    <details>
      <summary class="activity-heading"><span class="caret"><Icon name="chevron"/></span>Original request</summary>
      <pre class="exact">{text}</pre>
    </details>
  {/if}
  {#if approval.logbookFolder && !approval.stale && !approval.hiddenCharacters}
    <label><input type="checkbox" checked={remember === request} disabled={pending} onchange={e => remember = e.currentTarget.checked ? request : ''}/>
      <span>Don’t ask again for new notes in this folder, or to correct them in the same chat.
        <code class="exact">{approval.logbookFolder.folder}</code></span>
    </label>
    <p class="note">Subfolders count too, and so do notes from this chat that you edited since. A web page Pilot reads could get it to add an unwanted note there. Pilot still asks before it changes other notes, or moves or deletes any.</p>
  {/if}
  <!-- The buttons keep focus, and see an early press, while they are unavailable. -->
  <div class="decisions" bind:this={actions}>
    <button type="button" aria-disabled={!ready || pending} aria-describedby={webOff ? noticeId : undefined} onclick={() => decide(true)}>Approve</button>
    <button type="button" aria-disabled={!ready || pending} onclick={() => decide(false)}>Deny</button>
  </div>
</section>

<style>
  section { display:grid; gap:.6rem; min-width:0; padding:.75rem; border:1px solid var(--line); border-inline-start:3px solid var(--pilot-accent); border-radius:var(--radius); }
  .request { display:grid; grid-template-columns:minmax(0,1fr); gap:.45rem; overflow-wrap:anywhere; max-height:min(26rem,50dvh); overflow:auto; font-size:.8rem; }
  pre { margin:0; }
  h3, pre, code { white-space:break-spaces; overflow-wrap:anywhere; }
  .request a { display:inline-flex; align-items:center; gap:.2rem; margin-left:.7rem; color:var(--accent-text); font-family:var(--pilot-font); }
  .request pre { overflow:visible; padding:.7rem; line-height:1.6; counter-reset:line; }
  details pre { max-height:15rem; overflow:auto; }
  /* Numbers tell a new line, which can run a command of its own, from a long one that wraps. */
  .request span:not(:only-child) { display:block; padding-inline-start:4ch; counter-increment:line; }
  .request span:not(:only-child)::before { content:counter(line); display:inline-block; width:3ch; margin-inline:-4ch 1ch; text-align:end; color:var(--accent-text); }
  h3 { margin:0; color:var(--muted); font-size:inherit; }
  .warning { padding:.5rem .65rem; border:1px solid var(--danger); border-inline-start-width:4px; color:var(--danger); font-size:.86rem; font-weight:650; }
  .note { color:var(--muted); font-size:.8rem; }
  .error { margin:0; }
  p { overflow-wrap:anywhere; }
  label { display:flex; gap:.55rem; align-items:flex-start; font-size:.84rem; cursor:pointer; }
  label input { flex:none; width:1rem; height:1rem; margin:.1rem 0; accent-color:var(--pilot-accent); }
  label code { display:block; margin-top:.2rem; }
  .decisions { display:flex; flex-wrap:wrap; gap:.5rem; }
  .decisions button { min-height:var(--activity-height,auto); }
</style>
