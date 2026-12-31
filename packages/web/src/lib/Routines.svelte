<script lang="ts">
  import { getAbortSignal, onMount, tick, untrack } from 'svelte';
  import { listedRoutineGroups, requiresInteractiveSession, sameRoutineCondition, sameSchedule, type ModelInfo, type Routine, type RoutineGroup, type RoutineInput } from '@starbayhq/pilot-core/contracts';
  import type { Draft, RoutineAttempt } from './attachments';
  import { entryOf } from './chat-workspace.svelte';
  import { messageDigest, type Drafts } from './drafts';
  import { api, ApiError, controlTimeout, getUnauthorizedHandler, request, Unreachable } from './api';
  import { confirmDiscard, escapeDialog } from './lazy-dialog';
  import Icon from './Icon.svelte';
  import RoutineEditor from './RoutineEditor.svelte';
  import { describeSchedule, formatRoutineTime } from './routine-schedule';
  import RoutineStatus, { guardReportPress, routineRequest } from './RoutineStatus.svelte';

  let { id, title, initialRoutine, responseId, model, activeModel, offline, archived, documentVisible, workspace, draft, drafts, serviceChecks, close, manageChat, openChat }: {
    id: string; title: string; initialRoutine?: string; responseId?: string; model: string; activeModel?: ModelInfo; offline: boolean; archived: boolean; documentVisible: boolean;
    workspace?: { revision: number; name: string }; draft?: Draft; drafts: Drafts; serviceChecks: boolean; close: () => void;
    manageChat: (group: RoutineGroup) => void;
    openChat: (group: RoutineGroup, messageId?: string) => void;
  } = $props();
  let schedulingUnavailable = $derived(!activeModel || requiresInteractiveSession(activeModel.provider));
  const handleUnauthorized = getUnauthorizedHandler();
  let dialog: HTMLDialogElement;
  let heading: HTMLHeadingElement;
  let actionError = $state<HTMLDivElement>();
  let target = untrack(() => initialRoutine);
  // Keep the settings the user reviewed across retries, even if the chat stream reports a switch.
  type Editor = Omit<RoutineAttempt, 'digest'> & {
    initial?: Routine; outdated?: true; draft?: Draft; key?: string; previous?: RoutineAttempt[]; separateFrom?: RoutineAttempt;
  };
  function newRoutine(draft?: Draft): Editor {
    // A blank composer can still hold an unrelated message receipt.
    if (draft?.text && !draft.text.trim()) draft = { ...draft, text: '' };
    const key = 'routine:' + (draft?.text ? '' : 'new:') + id;
    return { id: crypto.randomUUID(), draft, key, previous: drafts.get(key)?.routines, expectedModel: draft?.settings?.model ?? activeModel?.id,
      offline: offline || !!draft?.settings?.offline, workspaceRevision: workspace?.revision };
  }
  let editor = $state.raw<Editor | undefined>(untrack(() => draft ? newRoutine(draft) : undefined));
  let groups = $state.raw<RoutineGroup[]>();
  let serverNow = $state(0);
  let deleting = $state.raw<Routine>();
  let busy = $state(false);
  let starting = $state('');
  let pressedRun: HTMLButtonElement | undefined;
  let dirty = $state(false);
  let error = $state.raw<Error>();
  let occupied = $state.raw<{ item: Routine; attempt?: RoutineAttempt }>();
  let failedAction = $state<string>();
  let failedRow = $derived(error && !editor && groups?.[0]?.routines.find(item => item.id === failedAction));
  let conflict = $derived(error instanceof ApiError ? error.code : undefined);
  let stale = $state('');
  // Each change or Refresh fetches the list again.
  let fetches = $state(0);
  let path = $derived('conversations/' + id + '/routines');
  let runPrefix = $derived('run:' + id + ':');
  // An earlier dialog can still receive a reply after this one has shown the retry.
  const keysOnOpen = untrack(() => [...drafts.keys()].filter(key => key.startsWith(runPrefix)));
  const pendingOnOpen = $derived(keysOnOpen.map(key => drafts.get(key)));
  onMount(() => dialog.showModal());

  $effect(() => {
    if (!editor || !dirty) return;
    const signal = getAbortSignal();
    window.addEventListener('beforeunload', event => event.preventDefault(), { signal });
    // Back and Forward between chats close the editor without unloading the page.
    window.navigation?.addEventListener('navigate', event => {
      if (event.navigationType === 'traverse' && event.destination.sameDocument && event.cancelable && !confirmDiscard(true)) event.preventDefault();
    }, { signal });
  });

  function report(e: unknown, focus = false) {
    if (handleUnauthorized(e)) return;
    error = e instanceof Error ? e : new Error('Could not reach Pilot.');
    // A failed reload changes the error but the editor still holds the old revision.
    if (editor?.initial && e instanceof ApiError && (e.code === 'routine_revision_conflict' || e.status === 404)) {
      editor = { ...editor, outdated: true };
      if (focus) void tick().then(() => actionError?.focus());
    }
  }
  $effect(() => {
    if (editor || !documentVisible) return;
    void fetches;
    void pendingOnOpen;
    const chat = { conversationId: id, title, archived };
    const url = id ? path : 'routines?listed=1';
    const signal = getAbortSignal();
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    async function refresh() {
      try {
        const init = routineRequest(signal);
        const result = chat.conversationId
          ? [{ ...chat, routines: await request<Routine[]>(url, init) }]
          : await request<RoutineGroup[]>(url, init);
        init.signal.throwIfAborted();
        // Per-chat lists and older hosts still include completed one-offs.
        groups = listedRoutineGroups(result);
        serverNow = init.serverNow;
        // Drop a retry only after seeing a new definition or the routine's removal.
        if (id) for (const [key, saved] of drafts) {
          if (key.startsWith(runPrefix) && !groups[0]?.routines.some(item =>
              key === runPrefix + item.id && item.revision === saved.run?.revision)) drafts.delete(key);
        }
        if (deleting && !groups[0]?.routines.some(confirmingDelete)) deleting = undefined;
        stale = ''; failures = 0;
        if (target) {
          await tick();
          if (signal.aborted) return;
          focusRoutine(target);
          target = undefined;
        }
      } catch (e) {
        if (signal.aborted || handleUnauthorized(e)) return;
        stale = e instanceof Error ? e.message : 'Could not reach Pilot.';
        failures++;
      }
      // Only the per-chat list allows edits, so All routines can refresh more slowly.
      // A failed refresh tries again after a growing delay.
      const delay = failures ? Math.min(60_000, 1250 * 2 ** failures)
        : !chat.conversationId ? 30_000
        : groups?.[0]?.routines.some(item => item.lastRun?.status === 'running') ? 1500 : 5000;
      timer = setTimeout(refresh, delay);
    }
    void refresh();
    return () => clearTimeout(timer);
  });
  // A poll or a Run now receipt can move the focused report into Previous runs or out of the list.
  $effect.pre(() => {
    if (!groups || editor) return;
    void pendingOnOpen;
    const focused = dialog.querySelector<HTMLElement>('section :focus, .foot :focus');
    if (!focused) return;
    const row = focused.closest<HTMLElement>('[data-routine]');
    const report = focused.dataset.report;
    const top = focused.offsetTop;
    void tick().then(() => {
      if (!dialog?.open || (document.activeElement !== focused && document.activeElement !== document.body)) return;
      const link = report ? row?.querySelector<HTMLElement>(`[data-report="${report}"]`) : undefined;
      const next = report ? link ?? row?.querySelector('summary') : focused;
      if (!next?.isConnected) focusRoutine(row?.dataset.routine);
      else if (document.activeElement !== next) {
        const history = link?.closest('details');
        if (history) history.open = true;
        next.focus();
      } else if (next.offsetTop !== top) next.scrollIntoView({ block: 'nearest' });
    });
  });
  // Keyboard focus stays in the dialog: on a routine's Edit button, or on New routine once the routine is gone.
  function focusRoutine(routine?: string) {
    (dialog.querySelector<HTMLElement>(`[data-routine="${routine}"] .edit`) ?? dialog.querySelector<HTMLElement>('.foot button') ?? heading).focus();
  }
  function edit(initial?: Routine) {
    editor = initial ? { id: initial.id, initial, offline } : newRoutine();
    error = undefined; deleting = undefined;
  }
  async function cancelEdit() {
    if (editor?.draft) return dialog.close();
    const routine = editor?.initial?.id;
    error = undefined; editor = undefined;
    await tick();
    focusRoutine(routine);
  }
  function confirmingDelete(item: Routine) {
    return deleting?.id === item.id && deleting.revision === item.revision;
  }
  // The confirmation replaces Delete. Focus moves to its Cancel, and back to Delete when it closes.
  async function setDeleteConfirmation(item: Routine, visible: boolean) {
    error = undefined;
    deleting = visible ? item : undefined;
    await tick();
    dialog.querySelector<HTMLElement>(`[data-routine="${item.id}"] .${visible ? 'keep' : 'delete'}`)?.focus();
  }
  // The server's copy shows at once. The refetch that follows drops any older poll still in flight.
  async function mutate(routine: string, action: () => Promise<Routine | undefined>, manual = false) {
    if (busy) return false;
    const trigger = document.activeElement;
    busy = true; error = undefined; occupied = undefined;
    try {
      const result = await action();
      if (result && editor && !editor.initial) routine = result.id;
      const current = groups?.[0]?.routines ?? [];
      // A poll can catch an earlier run in progress or miss the receipt's entire history.
      // Compare prompts so a late receipt can't replace a poll of the same run's answer.
      if (manual && result?.lastRun) {
        const shown = current.find(item => item.id === routine);
        const last = shown?.lastRun, next = result.lastRun;
        const before = last?.promptId ?? last?.messageId, after = next.promptId ?? next.messageId;
        const advances = !last || (before && after ? entryOf(after) > entryOf(before) : next.scheduledAt > last.scheduledAt);
        if (!shown || shown.revision !== result.revision || (shown.nextRunAt ?? 0) > (result.nextRunAt ?? 0) || !advances) {
          fetches++; return true;
        }
      }
      const routines = !result ? current.filter(item => item.id !== routine)
        : current.some(item => item.id === result.id) ? current.map(item => item.id === result.id ? result : item) : [...current, result];
      groups = routines.length ? [{ conversationId: id, title, archived, routines }] : [];
      deleting = undefined; editor = undefined; fetches++;
      return true;
    } catch (e) {
      if (!dialog?.open) return false;
      if (manual && e instanceof Unreachable) { fetches++; return false; }
      failedAction = editor ? undefined : routine;
      report(e);
      if (!editor && conflict === 'routine_revision_conflict') { deleting = undefined; fetches++; }
      return false;
    } finally {
      busy = false;
      // WebKit can still report the disabled button as focused until the next layout.
      await tick();
      if (dialog?.open) {
        if (editor && actionError) actionError.focus();
        else if (!dialog.contains(document.activeElement) && trigger instanceof HTMLElement && dialog.contains(trigger)) trigger.focus();
        if (!dialog.contains(document.activeElement) || document.activeElement?.matches(':disabled')) focusRoutine(routine);
      }
    }
  }
  // A proxy can echo the request, including its ID. Require the saved definition and server state.
  function confirms(result: Routine, id: string, input: RoutineInput) {
    return result?.id === id && Number.isSafeInteger(result.revision) && result.revision > 0 &&
      result.name === input.name.trim() && result.prompt === input.prompt && result.schedule &&
      (result.schedule.kind !== 'once' || typeof result.schedule.localTime === 'string') &&
      sameSchedule(input.schedule, result.schedule) && sameRoutineCondition(input.condition, result.condition) &&
      (result.state === 'active' ? Number.isFinite(result.nextRunAt) : (result.state === 'paused' || result.state === 'finished') && result.nextRunAt === null) &&
      (result.lastRun === null || Number.isFinite(result.lastRun?.scheduledAt) && typeof result.lastRun.status === 'string');
  }
  async function runNow(item: Routine) {
    const key = runPrefix + item.id;
    const previous = drafts.get(key)?.run;
    const retry = previous?.revision === item.revision ? previous : undefined;
    const attempt = { revision: item.revision, offline: offline || !!retry?.offline, requestId: retry?.requestId ?? crypto.randomUUID() };
    if (!retry) starting = item.id;
    drafts.set(key, { text: '', attachments: [], run: attempt });
    try {
      const result = await api<Routine>(path + '/' + item.id + '/run', 'POST', attempt, controlTimeout());
      if (!confirms(result, item.id, item) || result.revision !== item.revision || !result.lastRun) throw new Unreachable();
      if (drafts.get(key)?.run === attempt) drafts.delete(key);
      return result;
    } catch (e) {
      // A temporary refusal on a retry says nothing about the earlier request.
      if (e instanceof ApiError && drafts.get(key)?.run === attempt &&
          ((!retry && [400, 404, 409, 429].includes(e.status)) ||
            (e.status === 409 && (e.code === 'routine_revision_conflict' || e.code === 'submission_conflict')))) drafts.delete(key);
      throw e;
    } finally { starting = ''; }
  }
  async function save(input: RoutineInput & { expectedNextRunAt?: number }) {
    if (!editor) return;
    const current = editor;
    const { id: routine, initial, draft, previous } = current;
    // Web access can have gone off since the editor opened.
    const webOff = current.offline || offline;
    const chat = id;
    const saved = await mutate(routine, async () => {
      if (initial) {
        const result = await api<Routine>(path + '/' + routine, 'PUT', { ...input, revision: initial.revision, offline: webOff }, controlTimeout());
        if (!confirms(result, routine, input) || result.revision !== initial.revision + 1) throw new Unreachable();
        return result;
      }
      // The preview can advance between attempts. Only the source and saved definition identify a retry.
      const digest = await messageDigest([draft?.text, input.name.trim(), input.prompt, input.schedule, input.condition]);
      if (!dialog?.open || !dialog.isConnected || id !== chat || editor !== current) throw new Unreachable(undefined);
      const key = current.key!;
      const prior = drafts.get(key)?.routines ?? [];
      // Preparing a copy bypasses only the conflicting attempt. Cancelling leaves it intact.
      const older = prior.find(item => item.digest === digest && item !== current.separateFrom);
      // A late reply may have cleared the receipt since this editor opened.
      const retry = older ?? previous?.find(item => item.digest === digest);
      const target = retry && retry.id !== routine ? retry : current;
      const options = { id: target.id, expectedModel: target.expectedModel ?? current.expectedModel, offline: target.offline || webOff || offline,
        workspaceRevision: target.workspaceRevision ?? (workspace ? 0 : undefined) };
      const attempt = { digest, ...options };
      editor = { ...current, ...options, previous: undefined, separateFrom: undefined };
      // Keep at most a chat's worth of distinct attempts, without copying any prompt or file.
      const remember = (routines: RoutineAttempt[]) => drafts.set(key, { text: '', attachments: [], routines: routines.slice(0, 50) });
      // A late confirmation consumed the source, but this reopened editor is saving a different schedule.
      if (draft?.text && previous && !retry && !drafts.has(chat)) drafts.set(chat, draft);
      if (!draft?.text || drafts.get(chat) === draft) remember([attempt, ...prior.filter(item => item.digest !== digest)]);
      try {
        const result = await api<Routine>(path, 'POST', { ...input, ...options }, controlTimeout());
        if (!confirms(result, attempt.id, input)) throw new Unreachable();
        const active = drafts.get(key)?.routines;
        if (active?.[0] === attempt && draft?.text && !draft.attachments.length && drafts.get(chat) === draft) drafts.delete(chat);
        else if (active?.includes(attempt)) remember(active.filter(item => item.id !== attempt.id));
        return result;
      } catch (e) {
        const active = drafts.get(key)?.routines;
        // A rejected edit says nothing about an earlier unconfirmed save.
        if (active?.includes(attempt) && e instanceof ApiError && [400, 404, 409, 413, 429].includes(e.status)) {
          remember(active.flatMap(item => item === attempt ? older ?? [] : item));
        }
        if (dialog?.open && e instanceof ApiError && e.status === 409 && e.code === 'routine_id_conflict') {
          const item = await readRoutine(attempt.id);
          if (item?.schedule) occupied = { item, attempt: older };
        }
        throw e;
      }
    });
    if (!saved) return conflict;
  }
  async function readRoutine(routine: string) {
    return (await request<Routine[]>(path, { signal: controlTimeout() })).find(item => item.id === routine);
  }
  // After a conflicting change the editor keeps what was typed until the user reloads the routine as it is now.
  async function reload() {
    const routine = editor?.initial?.id;
    if (busy || !routine) return;
    busy = true;
    try {
      const current = await readRoutine(routine);
      if (!dialog?.open) return;
      error = undefined;
      if (current) editor = { id: routine, initial: current, offline };
      else { editor = undefined; error = new Error('This routine was deleted.'); }
    } catch (e) { if (dialog?.open) report(e); }
    finally { busy = false; }
    await tick();
    if (!dialog?.open) return;
    if (!editor) focusRoutine();
    else if (actionError) actionError.focus();
    else dialog.querySelector<HTMLElement>('form input')?.focus();
  }
</script>

<dialog class="workspace-dialog routines" closedby="any" bind:this={dialog} aria-labelledby="routines-title" {@attach guardReportPress}
  onkeydown={event => escapeDialog(event, !!editor && dirty)}
  oncancel={event => { if (!confirmDiscard(!!editor && dirty)) event.preventDefault(); }}
  onclose={event => { if (event.currentTarget.isConnected && !event.currentTarget.open) close(); }}>
  <div class="heading"><span class="heading-icon"><Icon name="calendar"/></span><div class="heading-text">
    <h2 id="routines-title" tabindex="-1" bind:this={heading}>{!editor ? (id ? 'Routines' : 'All routines') : editor.initial ? 'Edit routine' : editor.draft ? 'Schedule message' : 'New routine'}</h2>
    {#if id}<p class="chat-title" dir="auto" title={title}>{title}</p>{/if}
  </div>
    <button class="dialog-close" aria-label="Close routines" onclick={() => { if (confirmDiscard(!!editor && dirty)) { dialog.close(); close(); } }}><Icon name="close"/></button>
  </div>
  {#snippet feedback()}
    {#if id && activeModel?.mayRequireApproval}
      <p class="approval" role="status">{activeModel.name} may ask you to approve access. Scheduled runs can fail if you’re away.</p>
    {/if}
    {#if error && !failedRow}<div class={['error', { editing: !!editor }]} role="alert" tabindex="-1" bind:this={actionError}>
      {#if occupied && editor}
        Already saved with different details. {occupied.item.name} · {describeSchedule(occupied.item.schedule)}{occupied.item.state === 'active' ? '' : ' (' + occupied.item.state + ')'}.
        <button type="button" disabled={busy} onclick={() => {
          editor = { ...editor!, id: crypto.randomUUID(), separateFrom: occupied!.attempt };
          error = undefined;
          dialog.querySelector<HTMLElement>('form input')?.focus();
        }}>Prepare a separate copy</button>
      {:else}{error.message}{/if}
      {#if editor?.outdated}
        <button type="button" disabled={busy} onclick={reload}>Reload routine</button>
      {:else if conflict === 'submission_conflict' && editor?.offline && !offline}
        <button type="button" disabled={busy} onclick={() => {
          editor = { ...editor!, offline: false };
          error = undefined;
        }}>Use web access</button>
      {:else if conflict === 'submission_conflict' && editor && !editor.initial && activeModel && !schedulingUnavailable && editor.expectedModel !== activeModel.id}
        <button type="button" disabled={busy} onclick={() => {
          editor = { ...editor!, expectedModel: activeModel!.id };
          error = undefined;
        }}>Use {activeModel.name}</button>
      {:else if conflict === 'workspace_revision_conflict' && editor && workspace && editor.workspaceRevision !== workspace.revision}
        <button type="button" disabled={busy} onclick={() => {
          editor = { ...editor!, workspaceRevision: workspace!.revision };
          error = undefined;
        }}>Use {workspace.name}</button>
      {/if}
    </div>{/if}
  {/snippet}
  {#if stale && !editor}<div class="error" role="alert">{stale}
    <button onclick={() => { stale = ''; fetches++; }}>Refresh</button>
  </div>{/if}
  {#if editor}
    <!-- A reloaded routine starts a new editor, which compares its input with the routine as it is now. -->
    {#key editor.initial}
      <RoutineEditor conversationId={id} {responseId} {report} outdated={!!editor.outdated} initial={editor.initial} draft={editor.draft}
        {serviceChecks} {offline} {documentVisible} {feedback} {busy} bind:dirty {save} cancel={cancelEdit}/>
    {/key}
  {:else}
    {@render feedback()}
    {#if !groups && !stale}<p role="status">Loading routines…</p>
    {:else if groups?.length}
      {#each groups as group (group.conversationId)}
        <section class="routine-group">
          {#if !id}
            <button class="group-title" title={group.title} aria-label={'Manage routines in ' + group.title + (group.archived ? ' (archived)' : '')}
              onclick={() => manageChat(group)}>
              <Icon name="chats"/><span dir="auto">{group.title}</span>{#if group.archived}<small>Archived</small>{/if}<Icon name="chevron"/>
            </button>
          {/if}
          <ul>
            {#each group.routines as item (item.id)}
              {const labelId = $derived('routine-' + group.conversationId + '-' + item.id)}
              <li data-routine={item.id}>
                <div class="routine-title"><h3 id={labelId} dir="auto">{item.name}</h3>
                  {#if item.state === 'paused'}
                    <span class="state">Paused</span>
                  {:else if item.state === 'finished' && item.lastRun?.status !== 'running' && item.lastRun?.status !== 'waiting'}
                    <span class="state">Finished</span>
                  {/if}
                </div>
                <p class="schedule">{describeSchedule(item.schedule)}</p>
                {#if item.workspaceName}<p class="status">Workspace · {item.workspaceName}</p>{/if}
                {#if item.condition}
                  <p class="status">Watching {item.condition.name} · {item.condition.scope === 'user' ? 'User service' : 'System service'}</p>
                  {#if item.lastCheck}
                    <p class="status">Last check · {formatRoutineTime(item.lastCheck.checkedAt, item.schedule.timezone, item.utcOffsets?.[item.lastCheck.checkedAt])} ·
                      {item.lastCheck.status === 'active' ? 'Active' : item.lastCheck.status === 'inactive' ? 'Inactive' : 'Status unavailable'}</p>
                  {/if}
                {/if}
                <RoutineStatus {item} {serverNow} {labelId} history open={message => openChat(group, message)}/>
                {#if id}
                  {const retry = $derived(starting !== item.id && drafts.get(runPrefix + item.id)?.run?.revision === item.revision)}
                  {#if error && failedRow === item}<p class="error" role="alert">{error.message}</p>
                  {:else if retry}<p class="error" role="alert">Run now wasn’t confirmed. Retrying won’t send it twice.</p>{/if}
                  <div class="actions">
                    {#if confirmingDelete(item)}
                      <span id={labelId + '-confirm'}>Delete this routine?</span>
                      <button class="keep" disabled={busy} aria-describedby={labelId + '-confirm'} onclick={() => setDeleteConfirmation(item, false)}>Cancel</button>
                      <button disabled={busy} aria-describedby={labelId + '-confirm'}
                        onclick={() => mutate(item.id, () => api(path + '/' + item.id + '?revision=' + item.revision, 'DELETE', undefined, controlTimeout()).then(() => undefined))}>Confirm delete</button>
                    {:else}
                      <button class="edit" disabled={busy} aria-describedby={labelId} onclick={() => edit(item)}>Edit</button>
                      <!-- Releasing a held retry after confirmation must never start a fresh run. -->
                      {#key retry}
                        <button disabled={busy || archived || (schedulingUnavailable && !retry) || item.lastRun?.status === 'running' || item.lastRun?.status === 'waiting'}
                          aria-describedby={labelId} onpointerdown={event => pressedRun = event.currentTarget}
                          onclick={event => {
                            // Touch can retarget the click to the replacement button.
                            if (!event.detail || pressedRun === event.currentTarget) void mutate(item.id, () => runNow(item), true);
                          }}>{retry ? 'Retry run' : 'Run now'}</button>
                      {/key}
                      {#if item.state !== 'finished'}
                        <button disabled={busy || ((archived || schedulingUnavailable) && item.state === 'paused')} aria-describedby={labelId}
                          onclick={() => mutate(item.id, () => api<Routine>(path + '/' + item.id, 'PATCH', {
                            paused: item.state === 'active', revision: item.revision, offline: offline && item.state !== 'active'
                          }, controlTimeout()))}>
                          {item.state === 'active' ? 'Pause' : 'Resume'}
                        </button>
                      {/if}
                      <button class="delete" disabled={busy} aria-describedby={labelId} onclick={() => setDeleteConfirmation(item, true)}>Delete</button>
                    {/if}
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
        </section>
      {/each}
    {:else if groups}
      <p class="empty">{id ? 'No routines in this chat.'
        : 'No routines yet. Open a chat or send a message to start one. Then type /routines or choose Routines from the chat’s options.'}</p>
    {/if}
    {#if id}<div class="foot">
      {#if archived}<p>Restore this chat to schedule a prompt.</p>
      {:else if !activeModel && model.startsWith('xai/')}<p>Reconnect Grok in Settings or choose another model in Runtime.</p>
      {:else if schedulingUnavailable}<p>Choose another model in Runtime to schedule prompts or resume a routine.</p>
      {:else}<button class="primary" disabled={busy} onclick={() => edit()}><Icon name="plus"/> New routine</button>{/if}
    </div>{/if}
  {/if}
</dialog>

<style>
  .routines { width:min(34rem,calc(100% - 2rem)); padding:1.25rem; border:1px solid var(--control-border);
    scroll-padding-block:.5rem; background:var(--pilot-background); box-shadow:0 16px 60px #0003; }
  .heading { display:flex; align-items:center; gap:.75rem; padding-bottom:1rem; margin-bottom:1rem; border-bottom:1px solid var(--line); }
  .heading-icon { display:grid; place-items:center; flex:none; width:2.35rem; height:2.35rem; border-radius:var(--radius);
    background:var(--tint); color:var(--accent-text); }
  .heading-icon :global(svg) { width:1.15rem; height:1.15rem; }
  .heading-text { flex:1; min-width:0; }
  h2,h3,p { margin:0; } h2 { font-size:1.12rem; line-height:1.3; letter-spacing:-.025em; }
  h3 { font-size:.9rem; overflow-wrap:anywhere; }
  .chat-title,.schedule,.status,.empty,.foot p { color:var(--muted); font-size:.8rem; }
  .chat-title { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; margin-top:.12rem; }
  .schedule,.status { margin-top:.3rem; overflow-wrap:anywhere; }
  .approval { font-size:.82rem; line-height:1.45; overflow-wrap:anywhere; }
  .dialog-close { color:var(--muted); }
  .dialog-close:hover,.group-title:hover { color:var(--accent-text); background:var(--tint); }
  .group-title { display:flex; align-items:center; gap:.45rem; width:100%; padding:.5rem .6rem; border:0;
    background:var(--sidebar); text-align:start; font-size:.8rem; font-weight:600; }
  .group-title span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; }
  .group-title :global(svg) { flex:none; }
  .routine-group + .routine-group { margin-top:.8rem; }
  ul { list-style:none; margin:0; padding:0; }
  li { padding:.8rem .3rem; } li + li { border-top:1px solid var(--line); }
  .routine-title { display:flex; align-items:baseline; justify-content:space-between; gap:.75rem; }
  .state,.group-title small { color:var(--muted); font-size:.72rem; }
  .actions,.foot { display:flex; align-items:center; flex-wrap:wrap; gap:.4rem; }
  .actions { margin-top:.6rem; font-size:.78rem; }
  .actions button { font-size:inherit; }
  .foot { margin-top:1rem; justify-content:flex-end; }
  .foot button { display:flex; align-items:center; gap:.4rem; }
  .error { margin:.6rem 0; }
  .error.editing { margin:0; scroll-margin-block-end:5rem; overflow-wrap:anywhere; }
  @media (max-width:760px) { .routines { width:100%; padding:1.25rem 1rem max(1rem,var(--dialog-bottom)); } }
</style>
