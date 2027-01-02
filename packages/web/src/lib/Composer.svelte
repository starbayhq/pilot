<script lang="ts">
  import { getAbortSignal, tick, type Snippet } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { formatMessageText, resumeLabel, workspaceKey, type QuestionReply } from '@starbayhq/pilot-core/contracts';
  import { lengthWarning } from './drafts';
  import type { ChatWorkspace } from './chat-workspace.svelte';
  import { api, ApiError, controlTimeout, Unreachable } from './api';
  import { onMissingUpdate } from './watch-conversation';
  import { addAttachment, readAttachment } from './attachments';
  import { slashCommands, slashPrefix, type Action } from './commands';
  import { fileFinder } from './mentions';
  import { describeJob, newJob, rememberJob } from './jobs';
  import { findSecret } from './secrets';
  import { describeChatStatus, describePlan, describeRunError, describeStoppedResponse } from './status-text';
  import { workspaceLabel } from './workspace-choice';
  import ChatGPTUsage from './ChatGPTUsage.svelte';
  import ComposerInput from './ComposerInput.svelte';
  import ContextMeter from './ContextMeter.svelte';
  import Icon from './Icon.svelte';
  import JobSetup from './JobSetup.svelte';
  import MessageActions from './MessageActions.svelte';
  import RuntimePicker from './RuntimePicker.svelte';
  import TelegramOffer from './TelegramOffer.svelte';

  let { workspace, actions, scrollToLatest, openPlan, openChanges, openPanel, openProvider, openTelegram, mcpEnabled, workspacePicker, children }: {
    workspace: ChatWorkspace;
    actions: Action[];
    scrollToLatest: () => void;
    openPlan: () => void;
    /** Shows what the last reply changed. Unset without a project. */
    openChanges?: () => void;
    openPanel: (name: 'session' | 'workspace-settings' | 'mcp') => void;
    openProvider: () => void;
    openTelegram: () => void;
    mcpEnabled: boolean;
    workspacePicker: Snippet;
    children: Snippet;
  } = $props();

  let composer = $state<HTMLTextAreaElement>();
  let editing = $state(false);
  // Collapsing moves the transcript. Finish the press that took focus first, or its click misses the button under it.
  let pressing = false;
  let collapse: (() => void) | undefined;
  function leave({ currentTarget: dock, relatedTarget }: FocusEvent & { currentTarget: HTMLElement }) {
    if (relatedTarget instanceof Node && dock.contains(relatedTarget)) return;
    collapse = () => setTimeout(() => { if (!dock.contains(document.activeElement)) editing = false; });
    if (!pressing) release();
  }
  function release() {
    pressing = false;
    collapse?.();
    collapse = undefined;
  }
  const touch = matchMedia('(hover: none) and (pointer: coarse)');
  let runtimePicker: ReturnType<typeof RuntimePicker>;
  const removingSteers = new SvelteSet<string>();
  let { active, runtime, pending, question, busy, composingDisabled, controlsDisabled, report, change } = $derived(workspace);
  let error = $derived(workspace.error || active.controlError?.());
  let { id: selected, current, running, archived: chatArchived, connection, delegations, loadingFiles } = $derived(active);
  let { draft, agent, models: catalog, model, thinkingLevel, activeModel, provider, location: workspaceChoice,
    locations, project, yolo, offline, offlineByDefault, unavailableReason, invalidProject, draftOutdated } = $derived(runtime);
  let usingChatGPTPlan = $derived(provider.connected && activeModel?.provider === 'openai');
  let steering = $derived(current?.steering);
  let undelivered = $derived(current?.undelivered);
  const plan = $derived(current?.plan && describePlan(current.plan, running));
  let lastReply = $derived(current?.messages.findLast(m => m.role === 'assistant'));
  let answerDisabled = $derived(controlsDisabled || !activeModel || loadingFiles || runtime.unconfirmed);
  let commands = $derived(slashCommands(actions, executeCommand));
  let schedule = $derived(actions.find(item => item.command === '/schedule' && item.available));
  let attachments = $derived(draft.attachments);
  const projectKey = $derived(workspaceChoice && workspaceChoice !== 'none' && !unavailableReason ? workspaceKey(workspaceChoice, project) : undefined);
  const findFiles = $derived(projectKey === undefined ? undefined : fileFinder(workspaceChoice!, project));
  const jobHint = $derived(running ? 'You can start the job once this response finishes.'
    : projectKey === undefined ? 'Choose a project first. A job needs one to run its command.' : undefined);
  let hasBinary = $derived(attachments.some(file => file.kind === 'upload'));
  let needsVision = $derived(!activeModel?.supportsImages && attachments.some(file =>
    file.kind === 'upload' && file.mimeType.startsWith('image/')));
  let fileLength = $derived(formatMessageText('', attachments).length);
  let prompt = $derived(draft.text.trim());
  // The prompt and the first file are separated by a blank line when both are present.
  let messageLength = $derived(prompt.length + fileLength + (prompt && fileLength ? 2 : 0));
  let tooLong = $derived(lengthWarning(messageLength));
  let responseStatus = $derived(current?.status === 'stopped' ? describeStoppedResponse(delegations) :
    current?.status === 'idle' && current.resumableRunId && lastReply?.text && !lastReply.outputLimited && !current.job?.overBudget
      ? describeRunError('turn limit') :
    current?.status === 'failed' && !current.error ? 'Response failed' : '');
  // A run that reached its time limit failed with an error. A run the user stopped has none.
  let runError = $derived(current?.error ? describeRunError(current.error, current.failureReason) : '');
  let missingFiles = $derived(attachments.some(file => file.kind === 'missing'));
  let canSend = $derived(!!activeModel && !draftOutdated && !composingDisabled && (!running || (!!steering && !attachments.length)) && !chatArchived
    && !loadingFiles && !needsVision && !missingFiles && !invalidProject && (!!selected || !unavailableReason)
    && (messageLength > 0 || hasBinary) && !tooLong && (!draft.job || (!jobHint && !!draft.job.check.trim())));

  export function focus() {
    composer?.focus({ preventScroll: true });
  }

  /** Turns the draft into a job, which ends once the owner’s command succeeds. */
  export function handOver() {
    if (!draft.job) runtime.updateDraft({ ...draft, ...newJob(projectKey ?? '', runtime.canCopy) });
    if (draft.job?.check) focus();
  }

  export function openRuntime(field: 'model' | 'thinking') {
    runtimePicker?.open(field);
  }

  let dropping = $state(false);
  // Take files dropped anywhere in the chat. The browser would open them in place of Pilot.
  function acceptFiles(dock: HTMLElement) {
    const chat = dock.parentElement!, signal = getAbortSignal();
    const on = (type: 'dragover' | 'dragleave' | 'drop', handle: (event: DragEvent) => void) =>
      chat.addEventListener(type, event => { if (event.dataTransfer?.types.includes('Files')) handle(event); }, { signal });
    on('dragover', event => {
      event.preventDefault();
      dropping = !filesDisabled;
      if (filesDisabled) event.dataTransfer!.dropEffect = 'none';
    });
    on('dragleave', event => { if (!(event.relatedTarget instanceof Node && chat.contains(event.relatedTarget))) dropping = false; });
    on('drop', event => {
      event.preventDefault();
      dropping = false;
      void attachFiles(Array.from(event.dataTransfer!.files));
    });
  }

  let filesDisabled = $derived(loadingFiles || busy || chatArchived);
  async function attachFiles(files: File[]) {
    if (!files.length || filesDisabled) return;
    const owner = active;
    owner.loadingFiles = true;
    workspace.error = '';
    const staged = [...attachments];
    try {
      for (const file of files) {
        const added = await readAttachment(file);
        if (owner !== active) return;
        addAttachment(staged, added, draft.text);
      }
      runtime.updateDraft({ ...draft, attachments: staged });
    } catch (e) {
      if (owner !== active) return;
      report(e);
      if (files.length > 1) workspace.error += ' None of these files were attached.';
    } finally { owner.loadingFiles = false; }
  }

  function executeCommand(action: Action) {
    if (action.available === false) { workspace.error = action.command + ' is unavailable here.'; return; }
    runtime.clearCommand(action.command);
    workspace.error = '';
    return action.run();
  }

  // A response or upload can finish after navigation. Never steal focus from another chat or dialog.
  async function restoreFocus(owner: typeof active | undefined, trigger: Element | null) {
    await tick();
    if (owner === active && (document.activeElement === document.body || document.activeElement === trigger)) focus();
  }
  async function send(followUp?: true) {
    if (loadingFiles || busy) return;
    const action = !attachments.length && actions.find(item => item.command === prompt);
    if (action && !followUp) return executeCommand(action);
    if (!canSend) return;
    const check = runtime.queueCheck;
    if (check) {
      await check.ready;
      if (check !== runtime.queueCheck || !canSend) return;
      if (check.matches && !window.confirm('A resumed reply may already include this message. Send a new copy?')) return;
    }
    const secret = findSecret(formatMessageText(prompt, attachments)) ?? attachments.flatMap(item => item.kind === 'upload' && item.secret || [])[0];
    if (secret && !window.confirm(`Send this key?\n\nYour message seems to contain a key or password: ${secret} The model’s provider would get it, and it would stay in this chat. ` +
      'To connect a model, save its key in Settings → Providers instead.')) return;
    if (draft.job && projectKey !== undefined) rememberJob(projectKey, draft.job, draft.copy);
    const trigger = document.activeElement, origin = active;
    void tick().then(() => { if (origin === active) scrollToLatest(); });
    const owner = await workspace.send(followUp);
    await restoreFocus(owner, trigger);
    // On touch screens the composer can collapse and expand again before a resize is observed.
    if (owner === active && owner.follow) scrollToLatest();
  }

  async function runControl(request: () => Promise<unknown>, outstanding: () => boolean) {
    const owner = active, trigger = document.activeElement;
    workspace.error = '';
    owner.controlError = undefined;
    try {
      await request();
      if (owner === active) onMissingUpdate(owner.watch?.resync, outstanding);
    } catch (e) {
      // The stream can confirm the change before or after the HTTP request fails.
      if (owner !== active) return;
      if (e instanceof Unreachable) {
        if (outstanding()) owner.controlError = () => outstanding() ? e.message : '';
        owner.watch?.resync();
      } else if (e instanceof ApiError || outstanding()) report(e);
    } finally {
      if (!touch.matches || editing) await restoreFocus(owner, trigger);
    }
  }
  // Touch browsers can retarget a click to the next reply's button after the pressed one is removed.
  let pressed: HTMLButtonElement | null = null;
  function actionButton(event: MouseEvent) {
    return (event.target as Element).closest('button');
  }
  let pressedCancel: (() => void) | undefined;
  let lastCancel: { x: number; y: number; at: number } | undefined;
  function startPress(event: PointerEvent) {
    pressed = actionButton(event);
    pressedCancel = pressed?.hasAttribute('data-cancel-upload') ? pending?.uploading?.cancel : undefined;
  }
  function guardPress(event: MouseEvent) {
    const button = actionButton(event);
    const { x, y, timeStamp: at } = event;
    // Remove can appear under Cancel, or the context ring under Stop, between taps.
    const repeat = lastCancel && at - lastCancel.at < 350 && Math.hypot(x - lastCancel.x, y - lastCancel.y) < 16;
    if (event.detail && (repeat || (pressed && pressed !== button))) {
      event.preventDefault();
      event.stopPropagation();
      // Back can swap chats between touch-down and release. Only cancel the original upload.
      if (!repeat && button?.hasAttribute('data-cancel-upload')) pressedCancel?.();
    }
    if (event.detail && (pressedCancel || pressed?.matches('.stop'))) lastCancel = { x, y, at };
    pressed = null;
    pressedCancel = undefined;
  }
  export function stop() {
    if (!running) return;
    const { runId: run, responseId } = current ?? {};
    return runControl(() => api('conversations/' + selected + '/stop' + (run ? '?runId=' + encodeURIComponent(run) : ''), 'POST', {}, controlTimeout()),
      () => running && current?.responseId === responseId);
  }
  /** Ends a job that waits for its provider. No run is there to stop. */
  function endJob() {
    return runControl(() => api('conversations/' + selected + '/stop', 'POST', {}, controlTimeout()), () => !!current?.job?.retryAt);
  }
  async function resume() {
    const runId = current?.resumableRunId;
    if (!runId || !activeModel || controlsDisabled || chatArchived) return;
    const owner = active;
    owner.busy = true;
    await runControl(async () => {
      try { await api('conversations/' + selected + '/resume', 'POST', { runId, expectedModel: model, offline }, controlTimeout()); }
      finally { owner.busy = false; }
      await tick();
      if (owner === active) scrollToLatest();
    }, () => current?.resumableRunId === runId);
  }
  function answer(answers: QuestionReply['answers']) {
    if (answerDisabled) return;
    scrollToLatest();
    // Keep focus out of Message. A repeated Enter must never send a separate draft.
    void workspace.answer(answers);
  }

  async function removeSteer(submission: string) {
    removingSteers.add(submission);
    await runControl(() => api(`conversations/${selected}/steering/${submission}`, 'DELETE', undefined, controlTimeout()),
      () => !![...steering?.queued ?? [], ...undelivered ?? []].some(item => item.id === submission));
    removingSteers.delete(submission);
  }
</script>

{#snippet steer(id: string, text: string, label: 'Queued' | 'After this reply' | 'Not delivered' | 'Not delivered earlier')}
  {const textId = $derived('steer-' + id)}
  {const queued = $derived(label === 'Queued' || label === 'After this reply')}
  {const removeLabel = $derived(queued ? 'Remove queued message' : 'Remove undelivered message')}
  <div class="connection-status">
    <span id={textId} title={text} dir="auto">{label} · {text}</span>
    <MessageActions {text} queuedId={queued ? textId : undefined}/>
    <button type="button" aria-label={removeLabel} title={removeLabel} aria-describedby={textId}
      disabled={removingSteers.has(id)} onclick={() => removeSteer(id)}><Icon name="close" /></button>
  </div>
{/snippet}

<svelte:window onpointerdowncapture={() => pressing = true} onpointerupcapture={release} onpointercancelcapture={release}/>
<!-- Keep the layout stable when focus moves from the input to another control in the dock. -->
<footer class="dock" {@attach acceptFiles}
  onfocusin={event => { if (event.target === composer) editing = true; }}
  onfocusout={leave}>
{#if dropping}<p class="drop-hint">Drop files to attach them</p>{/if}
<div class="dock-inner">
  <div class="mcp-issues" aria-live="polite">
    {#each workspace.mcpIssues ?? [] as { name, reason, signIn } (name + ':' + reason)}
      <p class="connection-status">{name[0].toUpperCase() + name.slice(1)}
        {#if signIn}needs you to sign in again.
        {:else if reason === 'down'}is unavailable. Pilot keeps trying to reconnect.
        {:else if reason === 'denied'}refused access. Check its key.
        {:else}tools are unavailable.{/if}
        {#if mcpEnabled}<button type="button" onclick={() => openPanel('mcp')}>Open MCP servers</button>{/if}</p>
    {/each}
  </div>
  <div class={{ 'resume-status': current?.resumableRunId && !chatArchived }}>
    {#if selected}
      <p class={['connection-status', { 'visually-hidden': connection === 'Connected' && !responseStatus }]} role="status">
        {connection === 'Connected' ? responseStatus || describeChatStatus(current)
          : connection === 'Disconnected' ? connection : connection + '…'}
      </p>
    {/if}
    {#if error || question?.error || runError}
      <p role="alert" class="error">
        {error || question?.error || runError}
        {#if !error && usingChatGPTPlan && current?.failureReason === 'quota'}<ChatGPTUsage/>{/if}
      </p>
    {/if}
    {#if current?.resumableRunId && !chatArchived}
      <button type="button" class="primary" disabled={controlsDisabled || !activeModel} onclick={resume}>{resumeLabel(current.unanswered)}</button>
    {/if}
  </div>
  {#if running}<TelegramOffer {runtime} connect={openTelegram}/>{/if}
  {#if workspace.deliveryNotice}
    <p role="status" class="connection-status">{workspace.deliveryNotice}</p>
  {/if}
  {#if runtime.unsaved}<p role="status">This browser could not save your draft for reload.</p>{/if}
  {#if tooLong}<p role="alert" class="error" id="message-limit">{tooLong}{fileLength ? ' Shorten the message or remove a file.' : ''}</p>{/if}
  {#if !chatArchived && !busy && model && !activeModel}
    <p role="status" class="error">{model} is unavailable.
      <button type="button" disabled={controlsDisabled} onclick={() => openRuntime('model')}>Choose a model</button>
    </p>
  {:else if !chatArchived && !busy && draftOutdated === 'model' && activeModel}
    <p role="status">Confirm the model for this draft.
      <button type="button" disabled={composingDisabled}
        onclick={() => runtime.updateDraft({ ...draft, settings: { ...draft.settings, model, thinkingLevel } })}>Use {activeModel.name}</button>
    </p>
  {:else if !chatArchived && !busy && draftOutdated === 'web'}
    <p role="status">Web access is on in this chat again.
      <button type="button" disabled={composingDisabled} onclick={() => runtime.updateDraft({ ...draft, settings: undefined })}>Use web access</button>
    </p>
  {:else if needsVision}
    <p role="status" class="error">Choose an image-capable model or remove the image to send.</p>
  {/if}
  {#if unavailableReason && workspaceChoice}
    <p class="error" role="status">{workspaceLabel(workspaceChoice, project)} is {unavailableReason}.
      {#if selected}Restore the project or its access in Settings, or switch workspaces beside the chat title.{:else if locations.length}Choose an available location in Runtime.{/if}
      <button type="button" onclick={() => openPanel('workspace-settings')}>{selected ? 'Open' : 'Review'} workspace settings</button>
    </p>
  {/if}
  {#if invalidProject}<p role="status" class="error">Choose a valid project name in runtime settings.</p>{/if}
  {#if steering?.queued.length}
    <div class="steering-queue" role="status">
      {#each steering.queued as { id, text, followUp } (id)}{@render steer(id, text, followUp ? 'After this reply' : 'Queued')}{/each}
    </div>
    <p class="connection-status" id="stop-queue">Stopping discards queued messages.</p>
  {/if}
  {#if undelivered?.length}
    <div class="steering-queue" role="status">
      {#each undelivered as { id, text, earlier } (id)}{@render steer(id, text, earlier ? 'Not delivered earlier' : 'Not delivered')}{/each}
    </div>
    {#if current?.resumableRunId && !chatArchived && undelivered.some(item => !item.earlier)}
      <p class="connection-status">{resumeLabel(current.unanswered)} includes undelivered messages{undelivered.some(item => item.earlier) ? ', but not earlier ones' : ''}.</p>
    {/if}
  {/if}
  {#if steering && attachments.length}<p role="status" class="connection-status">Files can be sent once this response finishes.</p>{/if}
  {#if current?.job && !chatArchived}
    <div class="job-line" role="status">
      <span><Icon name={current.job.result === 'passed' ? 'check' : 'flag'}/>{describeJob(current.job, running, !!question)}</span><code title={current.job.check}>{current.job.check}</code>
      {#if current.job.retryAt}<button type="button" disabled={controlsDisabled} onclick={endJob}>Stop trying</button>{/if}
      {#if !running && openChanges}<button type="button" onclick={openChanges}>Review changes</button>{/if}
    </div>
  {/if}
  {#if plan}
    <button class="plan-line" title="Show the plan" aria-haspopup="dialog" aria-controls="side-panel" onclick={openPlan}>
      <Icon name="steps"/><span>{plan.place}</span>{#if plan.step}<bdi>{plan.step}</bdi>{/if}
    </button>
  {/if}
  <div data-pilot-region="composer" class="composer">
    {#if question}
      {#key question}
        {#await import('./QuestionPanel.svelte') then { default: QuestionPanel }}
          <QuestionPanel form={question} disabled={answerDisabled} {answer}/>
        {:catch}
          <div class="plain">{question.text}</div>
          <p role="alert" class="error">Couldn’t load the form. Reply in the message box or reload.</p>
        {/await}
      {/key}
    {/if}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions (Only stops stray taps. Keyboard clicks pass.) -->
    <form class={['message-form', { collapsed: selected && !editing && !chatArchived && !attachments.length && !draft.job && !loadingFiles && !busy }]}
      onsubmit={event => { event.preventDefault(); void send(); }} onpointerdowncapture={startPress} onclickcapture={guardPress}>
      {#if draft.job && !pending?.preview}
        <JobSetup job={draft.job} trusts={!!yolo} priced={!activeModel?.billing} disabled={busy} hint={jobHint} copyOf={runtime.canCopy ? project : undefined} copy={draft.copy}
          separate={copy => runtime.updateDraft({ ...draft, copy })}
          update={job => runtime.updateDraft({ ...draft, job })} cancel={() => { runtime.updateDraft({ ...draft, job: undefined }); focus(); }}/>
      {/if}
      <ComposerInput bind:element={composer} invalid={!!tooLong} draft={pending?.preview ? { text: '', attachments: [] } : draft}
        update={next => {
          // The error may be about the file that this removes.
          if (next.attachments.length < attachments.length) workspace.error = '';
          runtime.updateDraft(next);
        }} {loadingFiles} uploading={pending?.uploading} steering={!!steering}
        supportsImages={!!activeModel?.supportsImages} onfiles={attachFiles} {commands} {findFiles} {send} {busy} archived={chatArchived}>
        <RuntimePicker bind:this={runtimePicker} {agent} models={catalog} {activeModel} {model} {thinkingLevel} disabled={controlsDisabled}
          onopen={() => void runtime.refreshCatalog().catch(report)}
          location={workspaceChoice === 'none' && !runtime.managed ? undefined : workspaceChoice} {locations} workspaceUnavailable={!!unavailableReason}
          {project} {selected} {yolo} {offline} {offlineByDefault} keepWebAccess={workspace.keepWebAccess} {change} chatGPT={provider.connected}/>
        {#if !selected}{@render workspacePicker()}{/if}
        <div class="extension-actions">{@render children()}</div>
        <div class="send-controls">
          {#if current?.contextWindow}
            <ContextMeter window={current.contextWindow} lastFailure={current.lastCompactionFailure} openStats={() => openPanel('session')}/>
          {/if}
          {#if running}
            {#key current?.responseId}
              <button class="send stop" type="button" aria-label="Stop response"
                aria-describedby={steering?.queued.length ? 'stop-queue' : undefined} onclick={stop}>
                <Icon name="stop" /> <span>Stop<span class="stop-detail">{' response'}</span></span>
              </button>
            {/key}
          {/if}
          {#if prompt && projectKey !== undefined && !draft.job && !running && !busy && !loadingFiles && !slashPrefix.test(prompt)}
            <button class="send schedule" type="button" title="Hand over as a job" aria-label="Hand over as a job" onclick={handOver}><Icon name="flag"/></button>
          {/if}
          {#if schedule && !draft.job && prompt && !running && !busy && !loadingFiles && !slashPrefix.test(prompt)}
            <button class="send schedule" type="button" title={schedule.label} aria-label={schedule.label}
              aria-haspopup="dialog" onclick={schedule.run}><Icon name="calendar"/></button>
          {/if}
          {#key current?.responseId}
            {#if steering}
              {#if prompt && !attachments.length}
                <button class="send schedule" type="button" title="Send after this reply (Alt+Enter)" aria-label="Send after this reply"
                  aria-keyshortcuts="Alt+Enter" disabled={!canSend} onclick={() => send(true)}><Icon name="followUp"/></button>
              {/if}
              <button class="primary send steer" title="Queue for the next step" disabled={!canSend}>Steer</button>
            {:else if draft.job}<button class="primary send steer" disabled={!canSend}>Start job</button>
            {:else}<button class="primary send" aria-label="Send" title="Send" disabled={!canSend}><Icon name="send" /></button>{/if}
          {/key}
        </div>
      </ComposerInput>
    </form>
  </div>
  {#if !selected && model === 'faux/faux-1'}
    <p class="echo-hint">Local echo repeats your message for testing.
      {#if provider.enabled && !provider.connected}<button type="button" onclick={openProvider}>Connect ChatGPT</button>{/if}
    </p>
  {/if}
</div></footer>
