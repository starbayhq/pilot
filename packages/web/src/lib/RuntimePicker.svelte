<script lang="ts">
  import { tick } from 'svelte';
  import { dockerShellHint, localShellHint, projectAccess, workspaceLabel } from './workspace-choice';
  import ChatGPTUsage from './ChatGPTUsage.svelte';
  import Icon from './Icon.svelte';
  import ModelList from './ModelList.svelte';
  import { billingLabels, defaultDevelopmentProject, developmentProjectName, interactivePlan } from '@starbayhq/pilot-core/contracts';
  import type { ConversationPatch, ModelInfo, AgentInfo, ThinkingLevel, WorkspaceChoice } from '@starbayhq/pilot-core/contracts';

  type Choice = { id: string; name: string; disabled?: boolean };
  const approvalOptions = [
    { id: 'ask', name: 'Ask before edits and commands' },
    { id: 'yolo', name: 'YOLO in this chat' }
  ];
  const webOptions = [
    { id: 'on', name: 'On' },
    { id: 'off', name: 'Off in this chat' }
  ];
  let {
    agent, models, activeModel, model, thinkingLevel, disabled, chatGPT,
    location, locations, workspaceUnavailable, project, selected, yolo, offline, offlineByDefault, keepWebAccess, change: save, onopen, addModels
  }: {
    agent?: AgentInfo;
    models: ModelInfo[];
    activeModel?: ModelInfo;
    model: string;
    thinkingLevel: ThinkingLevel | null;
    disabled: boolean;
    chatGPT: boolean;
    location?: WorkspaceChoice;
    locations: Choice[];
    workspaceUnavailable: boolean;
    project?: string;
    selected: string;
    yolo?: boolean;
    offline: boolean;
    /** New chats in this workspace and project start without web access. */
    offlineByDefault: boolean;
    keepWebAccess: () => Promise<void>;
    change: (patch: ConversationPatch, onFailure: () => void) => Promise<void>;
    onopen: () => void;
    addModels: () => void;
  } = $props();

  const panelId = $props.id();
  function thinkingLabel(level: ThinkingLevel | null) {
    if (!level) return 'Auto';
    return level === 'xhigh' ? 'Extra high' : level[0].toUpperCase() + level.slice(1);
  }
  let trigger: HTMLButtonElement;
  let panel: HTMLDivElement;
  let visible = $state(false);
  let choosing = $state(false);
  let review = $state<{ chat: string; from: string; to: string }>();
  let target = $derived(review && review.chat === selected && review.from === model
    ? models.find(item => item.id === review?.to) : undefined);
  let cancel = $state<HTMLButtonElement>();
  function account({ provider, providerName }: ModelInfo) {
    switch (provider) {
      case 'faux': return 'Without a model';
      case 'openai': return chatGPT ? 'ChatGPT' : 'OpenAI API';
      case 'anthropic': return 'Claude API';
      case 'google': return 'Gemini API';
      case 'openrouter': return 'OpenRouter';
      case 'fireworks': return 'Fireworks';
      case 'deepseek': return 'DeepSeek API';
      case 'xai': return 'Grok';
      default: return interactivePlan(provider) ?? providerName ?? provider;
    }
  }
  function change(patch: ConversationPatch) {
    return save(patch, () => {
      // The picker can cover the error above the composer.
      if (!panel?.matches(':popover-open')) return;
      panel.hidePopover();
      trigger.focus({ preventScroll: true });
    });
  }
  async function selectModel(id: string) {
    const provider = id.split('/', 1)[0];
    const sameDestination = activeModel?.destination && models.find(item => item.id === id)?.destination === activeModel.destination;
    if (!selected || provider === 'faux' || provider === model.split('/', 1)[0] || sameDestination) {
      await change({ model: id });
      return;
    }
    review = { chat: selected, from: model, to: id };
    await tick();
    cancel?.focus({ preventScroll: true });
  }
  async function leaveList(next?: string) {
    choosing = false;
    if (next && next !== model) await selectModel(next);
    await tick();
    if (!review && panel?.matches(':popover-open')) panel.querySelector<HTMLElement>('[data-field="model"]')?.focus({ preventScroll: true });
  }

  async function finishReview(next?: ModelInfo) {
    review = undefined;
    if (next) await change({ model: next.id });
    await tick();
    if (panel?.matches(':popover-open')) panel.querySelector<HTMLElement>('[data-field="model"]')?.focus({ preventScroll: true });
  }
  let access = $derived(projectAccess(agent, location));
  let canName = $derived(!selected && !!access?.canCreateProjects);
  let hasWorkspace = $derived(!!location && location !== 'none');
  let destination = $derived(location && workspaceLabel(location, project));
  let projectNames = $derived.by(() => {
    if (selected) return project ? [project] : [];
    const projects = access?.projects ?? [];
    return canName ? [defaultDevelopmentProject, ...projects.filter(id => id !== defaultDevelopmentProject)] : projects;
  });
  let modelName = $derived(activeModel?.name ?? (model || '—'));
  // Only the picker groups routes. Both controls select the original, durable model ID.
  const groups = $derived(Map.groupBy(models, item => item.quality?.group ?? item));
  const choices = $derived(Array.from(groups.values(), ([first]) => first.quality ? {
    ...first, id: activeModel?.quality?.group === first.quality.group ? model : first.id, name: first.quality.model
  } : first));
  // The heading already says what a name such as “Fireworks · Nexus Auto” starts with. Local echo is for a start without a model.
  const listed = $derived([...Map.groupBy(choices.map(item => {
    const group = account(item);
    return { id: item.id, group, name: item.name.replace(group + ' · ', '') };
  }).sort((a, b) => Number(a.id.startsWith('faux/')) - Number(b.id.startsWith('faux/'))), item => item.group).values()].flat());
  const qualities = $derived(activeModel?.quality
    ? groups.get(activeModel.quality.group)?.map(item => ({ id: item.id, name: item.quality!.label })) : undefined);
  let levels = $derived(activeModel?.reasoning ? activeModel.thinkingLevels : []);
  let thinkingOptions = $derived([
    { id: '', name: thinkingLabel(null) },
    ...levels.map(id => ({ id, name: thinkingLabel(id) }))
  ]);
  let thinkingName = $derived(thinkingLabel(thinkingLevel));
  let runtimeLabel = $derived(['Runtime settings', modelName,
    destination || (project && 'project ' + project), levels.length > 0 && 'thinking ' + thinkingName, yolo && 'YOLO', offline && 'web access off'].filter(Boolean).join(', '));

  export async function open(field: 'model' | 'thinking' = 'model') {
    if (disabled) return;
    if (!panel.matches(':popover-open')) {
      trigger.focus({ preventScroll:true });
      trigger.click();
      await tick();
    }
    if (field === 'model') { choosing = true; return; }
    const target = panel.querySelector<HTMLElement>(`[data-field="${field}"]:enabled`) ?? panel.querySelector<HTMLElement>('select:enabled, button');
    target?.focus({ preventScroll:true });
  }
</script>

{#snippet field(label: string, value: string, options: Choice[], update: (id: string) => Promise<void>, locked = false, descriptionId?: string)}
  <label>
    <span>{label}</span>
    <span class="select-wrap">
      <select {value} data-field={label.toLowerCase()} aria-describedby={descriptionId} disabled={disabled || locked || !options.length || (options.length === 1 && options[0].id === value)}
        onchange={async (event) => {
          const select = event.currentTarget;
          const next = select.value, focused = document.activeElement === select;
          // Saving an existing chat disables the select and can drop keyboard focus.
          select.value = value;
          await update(next);
          if (focused && document.activeElement === document.body) select.focus();
        }}>
        {#if !options.some(option => option.id === value)}
          <option {value} disabled>{value || '—'}</option>
        {/if}
        {#each options as item (item.id)}
          <option value={item.id} disabled={item.disabled}>{item.name}</option>
        {/each}
      </select>
    </span>
  </label>
{/snippet}

<button bind:this={trigger} class="runtime-chip" type="button" {disabled} popovertarget={panelId}
  aria-haspopup="dialog" aria-label={runtimeLabel} title={runtimeLabel}>
  {#if !yolo}<span class="runtime-icon"><Icon name="settings"/></span>{/if}
  <span class="model">{modelName}</span>
  {#if !agent?.locations && (destination || project)}
    <span class={{ secondary: hasWorkspace }} aria-hidden="true">·</span>
    <span class={['detail', { destination }]} title={destination || project}>{destination || project}</span>
  {/if}
  {#if yolo}<span class="yolo">YOLO</span>{/if}
  {#if offline}<span class="offline">Web off</span>{/if}
  {#if levels.length}
    <span class="effort">{thinkingName}<span>{' effort'}</span></span>
  {/if}
  <svg class="chevron" width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="m3 4.5 3 3 3-3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>
</button>
<div bind:this={panel} id={panelId} popover="auto" class="runtime-panel" role="dialog" aria-label="Runtime settings" aria-describedby={panelId + '-hint'}
  onbeforetoggle={event => {
    if (event.newState !== 'open') return;
    review = undefined;
    choosing = false;
    visible = true;
    onopen();
  }} ontoggle={event => {
    // Focus returns to the button only while the closing panel still holds it.
    visible = event.newState === 'open';
  }}>
  {#if visible && target}
    <div class="review">
      <h2>Switch to {target.name}?</h2>
      <p id={panelId + '-hint'}>
        {interactivePlan(target.provider) ? 'Future replies' : 'Future replies and scheduled prompts'} can send earlier messages, files and tool results to {account(target)}.
        {#if target.mayRequireApproval}Scheduled prompts may need your approval on the host.{/if}
        {#if target.provider === 'opencode-go'}{@render goNotice()}{/if}
      </p>
      <div>
        <button type="button" bind:this={cancel} onclick={() => finishReview()}>Cancel</button>
        <button type="button" class="primary" {disabled} onclick={() => finishReview(target)}>Switch to {account(target)}</button>
      </div>
    </div>
  {:else if visible && choosing}
    <ModelList items={listed} current={model} choose={id => void leaveList(id)} back={() => void leaveList()} add={() => { panel.hidePopover(); addModels(); }}/>
  {:else if visible}
    {@render controls()}
  {/if}
</div>

{#snippet goNotice()}
  Turn off <strong>Use balance</strong> in OpenCode to avoid <a href="https://opencode.ai/docs/console/go/#usage-limits" target="_blank" rel="noreferrer">overage charges</a>.
{/snippet}

{#snippet controls()}
  <div class="panel-heading">
    <div>
      <h2>Runtime</h2>
      <p id={panelId + '-hint'}>Changes apply to the next reply.</p>
    </div>
    <button type="button" aria-label="Close runtime settings" popovertarget={panelId} popovertargetaction="hide"><Icon name="close" /></button>
  </div>
  {#if locations.length && location}
    {@render field('Location', location, locations, id => change({ location: id as WorkspaceChoice }), false, location === 'docker' ? panelId + '-docker' : undefined)}
  {/if}
  {#if location === 'docker'}
    <p class="project-hint" id={panelId + '-docker'}>{dockerShellHint}</p>
  {/if}
  {#if canName}
    <label>
      <span>Project</span>
      <!-- No form has this ID, so the field has no owner and Enter cannot send the composer's draft. -->
      <input form="runtime-project-form" list={panelId + '-projects'} value={project ?? ''} placeholder={defaultDevelopmentProject} maxlength="64" spellcheck="false"
        {disabled} aria-describedby={panelId + '-project-hint'} aria-invalid={!!project && !developmentProjectName.test(project)}
        onfocus={event => event.currentTarget.select()} oninput={event => change({ project: event.currentTarget.value })}>
    </label>
    <datalist id={panelId + '-projects'}>{#each projectNames as name}<option>{name}</option>{/each}</datalist>
    <p class="project-hint" id={panelId + '-project-hint'}>
      {#if project && !developmentProjectName.test(project)}
        Use A–Z, a–z, 0–9, spaces, hyphens or underscores. Start with a letter or digit and end without a space.
      {:else}
        Clear the field to see all projects, or type a new name to create one on your first message.
      {/if}
    </p>
  {:else if projectNames.length}
    {@render field('Project', project ?? '', projectNames.map(id => ({ id, name: id })), project => change({ project }))}
  {/if}
  <div class="model-field">
    <span>Model</span>
    <button type="button" data-field="model" aria-label={'Model, ' + modelName} {disabled} onclick={() => choosing = true}>
      <span>{modelName}</span><Icon name="chevron"/>
    </button>
  </div>
  {#if qualities}
    {@render field('Quality', model, qualities, selectModel)}
  {/if}
  {#if levels.length}
    {@render field('Thinking', thinkingLevel ?? '', thinkingOptions, id => change({ thinkingLevel: levels.find(level => level === id) ?? null }))}
  {/if}
  {#if location ? hasWorkspace && agent?.locations : agent?.workspace}
    {@render field('Workspace approvals', yolo ? 'yolo' : 'ask', approvalOptions, id => change({ yolo: id === 'yolo' }),
      workspaceUnavailable, location === 'local' ? panelId + '-local' : undefined)}
    {#if location === 'local'}
      <p class="project-hint" id={panelId + '-local'}>YOLO skips approval for edits, commands, and reads of hidden files or files outside the project. {localShellHint}</p>
    {/if}
  {/if}
  {#if agent?.web || offline}
    {@render field('Web access', offline ? 'off' : 'on', webOptions, id => change({ offline: id === 'off' }), false, panelId + '-web')}
    <p class="project-hint" id={panelId + '-web'}>
      {#if !offline}
        Web search, page reading and connected tools can send text from this chat to other services.
      {:else}
        No web search, page reading or connected tools here or in delegated tasks, except tools that your configuration keeps on. The model’s provider still gets the chat and may search the web itself. A messenger such as Telegram, if connected, still gets alerts and routine results.
        {#if hasWorkspace && location !== 'docker'}
          Shell commands can use the network{yolo ? ', and YOLO runs them without asking.' : ' once you approve them.'}
        {/if}
      {/if}
      {#if location && offline !== offlineByDefault}
        <button type="button" class="keep" {disabled} onclick={keepWebAccess}>
          {offline ? 'Turn off' : 'Turn on'} for new chats {hasWorkspace ? 'in ' + destination : 'without a workspace'}
        </button>
      {/if}
    </p>
  {/if}
  {#if activeModel?.provider === 'openai' && chatGPT}
    <p class="plan-usage">Using ChatGPT plan · <ChatGPTUsage/></p>
  {:else if activeModel?.provider === 'xai'}
    <p class="plan-usage">Grok subscription</p>
  {:else if activeModel?.provider === 'opencode-go'}
    <div class="plan-usage">
      {#await import('./OpenCodeUsage.svelte') then { default: OpenCodeUsage }}
        <OpenCodeUsage/>
      {:catch}
        <p>Reload Pilot to check usage.</p>
      {/await}
      {@render goNotice()}
    </div>
  {:else if activeModel && activeModel.provider !== 'faux'}
    <p class="plan-usage">
      {account(activeModel)}{activeModel.billing ? ' · ' + billingLabels[activeModel.billing] : ' billing'}
      {#if activeModel.mayRequireApproval}<br/>Requests may need your approval on the host.{/if}
    </p>
  {/if}
{/snippet}

<style>
  .runtime-panel a { color:var(--accent-text); }
  .plan-usage { margin-top:.8rem; padding-top:.65rem; border-top:1px solid var(--line); font-size:.72rem; color:var(--muted); }
  .runtime-chip {
    anchor-name:--pilot-runtime; display:inline-flex; align-items:center; gap:7px; min-width:0;
    max-width:100%; height:var(--composer-control); padding:0 .4rem; background:transparent; border:0;
    font:500 .8rem/1.2 var(--pilot-font); color:var(--muted);
  }
  .runtime-chip svg { flex:none; }
  .runtime-icon { display:none; }
  .runtime-chip:hover:enabled { color:var(--pilot-foreground); }
  .runtime-chip:has(+ .runtime-panel:popover-open) {
    background:var(--tint); color:var(--accent-text);
  }
  .runtime-chip:has(+ .runtime-panel:popover-open) .chevron { transform:rotate(180deg); }
  .model,.detail { max-width:24ch; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .destination { max-width:38ch; }
  .model { color:var(--pilot-foreground); font-weight:600; }
  .effort { white-space:nowrap; font-weight:400; }
  .effort::before { content:'·'; margin-inline-end:7px; }
  .yolo, .offline { flex:none; padding:1px 5px; border:1px solid; border-radius:var(--radius-sm); font-size:.7rem; }
  .yolo { color:var(--danger); font-weight:700; letter-spacing:.04em; }
  .keep {
    display:block; min-height:var(--composer-control); padding:0; border:0; background:none; color:var(--accent-text);
    font:inherit; text-align:left; text-decoration:underline; overflow-wrap:anywhere;
  }
  .runtime-panel {
    border-radius:var(--radius); width:min(22.5rem, calc(100vw - 2rem)); max-height:70dvh; padding:14px;
    border:2px solid var(--pilot-foreground); color:var(--pilot-foreground); background:var(--pilot-background);
    font:500 .8rem/1.5 var(--pilot-font);
  }
  @supports (bottom:anchor(top)) {
    .runtime-panel {
      position-anchor:--pilot-runtime; position-try-fallbacks:flip-inline; inset:auto; margin:0;
      left:anchor(left); bottom:calc(anchor(--pilot-composer top) + 8px);
      top:8px; align-self:safe end;
    }
  }
  .panel-heading { display:flex; justify-content:space-between; align-items:flex-start; gap:12px; margin-bottom:13px; }
  .review { display:grid; gap:.6rem; overflow-wrap:anywhere; }
  .review p { color:var(--muted); }
  .review > div { display:flex; justify-content:flex-end; flex-wrap:wrap; gap:.5rem; margin-top:.25rem; }
  .review button { min-height:var(--composer-control); }
  .review h2, .panel-heading h2 { font-size:.8125rem; line-height:1.5; font-weight:700; }
  .panel-heading p { margin-top:2px; font-size:.72rem; line-height:1.45; color:var(--muted); }
  .panel-heading button {
    flex:none; display:grid; place-items:center; width:var(--composer-control); height:var(--composer-control); padding:0;
    border:1px solid var(--control-border); background:var(--surface); color:var(--muted);
  }
  .runtime-panel label, .model-field { display:grid; gap:3px; }
  .runtime-panel :is(label, .model-field) + :is(label, .model-field) { margin-top:9px; }
  .runtime-panel label > span:first-child, .model-field > span { font-size:.7rem; font-weight:650; color:var(--muted); }
  .model-field button { display:flex; align-items:center; gap:.5rem; text-align:left; }
  .model-field button span { flex:1; overflow-wrap:anywhere; }
  .model-field :global(svg) { width:.8rem; height:.8rem; color:var(--muted); }
  .runtime-panel select, .runtime-panel label input, .model-field button {
    width:100%; min-height:max(34px,var(--composer-control)); padding:6px 11px;
    font:400 .78rem/1.4 var(--pilot-font); color:var(--pilot-foreground); cursor:pointer;
    background:color-mix(in srgb,var(--pilot-foreground) 4%,var(--pilot-background));
    border:1px solid var(--control-border); border-radius:var(--radius-sm);
  }
  .runtime-panel label input { cursor:text; }
  .project-hint { margin:3px 0 9px; color:var(--muted); font-size:.72rem; }
  .runtime-panel select:hover:enabled, .model-field button:hover:enabled { border-color:var(--muted); }
  .runtime-panel select:disabled, .model-field button:disabled { color:var(--muted); cursor:default; }
  @container (max-width:42rem) { .runtime-chip:has(.yolo):has(.offline) .effort { display:none; } }
  @container (max-width:40rem) { .effort span { display:none; } }
  @container (max-width:32rem) { .effort, .secondary { display:none; } }
  @media (pointer:coarse), (max-width:760px) {
    .runtime-panel select, .runtime-panel label input, .model-field button { font-size:1rem; }
  }
  @media (max-width:760px) {
    .runtime-chip { gap:5px; padding-inline:5px; }
    .runtime-panel {
      inset:auto .5rem max(.5rem, env(safe-area-inset-bottom)); width:auto; margin:0; max-height:calc(100dvh - 1.5rem);
    }
  }
</style>
