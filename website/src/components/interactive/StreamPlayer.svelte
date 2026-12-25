<script module lang="ts">
  export interface StreamFrame {
    /** Milliseconds on the playback timeline, in nondecreasing order. */
    at: number;
    kind: 'snapshot' | 'delta' | 'ping' | 'drop' | 'reconnect' | 'resync';
    /** Plain text recording or abbreviated payload. Drop is a local marker. */
    wire: string;
    /** The complete screen projection after this frame, including on reconnect. */
    view: {
      status: string;
      messages: { role: 'user' | 'assistant' | 'tool'; text: string }[];
      partial?: string;
      tools?: { name: string; status: string }[];
    };
  }

  export interface StreamPlayerProps {
    id: string;
    title: string;
    /** The first frame is visible at rest. Restart returns to that frame and pauses. */
    frames: StreamFrame[];
  }
</script>

<script lang="ts">
  import Frame from './shared/Frame.svelte';
  import Button from './shared/Button.svelte';
  import Icon from './shared/Icon.svelte';

  let { id, title, frames }: StreamPlayerProps = $props();
  const instance = $props.id();
  let index = $state(0);
  let playing = $state(false);
  let speed = $state(1);
  let timeline: HTMLOListElement | undefined = $state();
  const frame = $derived(frames[index]);
  const canStep = $derived(index < frames.length - 1);
  const speeds = [0.5, 1, 2];
  const eventName = (kind: StreamFrame['kind']) => kind === 'reconnect' ? 'snapshot · reconnected' : kind;

  function advance() {
    if (index < frames.length - 1) index += 1;
    if (index >= frames.length - 1) playing = false;
  }

  function restart() { playing = false; index = 0; }
  function step() { playing = false; advance(); }

  $effect(() => {
    if (!playing || !canStep) return;
    const delay = Math.max(0, frames[index + 1].at - frames[index].at) / speed;
    const timer = setTimeout(advance, delay);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    if (!timeline || index < 0) return;
    timeline.scrollTop = timeline.scrollHeight;
  });
</script>

{#snippet view(state: StreamFrame, interactive: boolean)}
  <p class="status" data-connection={state.kind}>
    <span aria-hidden="true"></span>{state.kind === 'drop' ? 'Reconnecting…' : state.view.status}
  </p>
  <ol class="messages" aria-label="Messages">
    {#each state.view.messages as message}
      <li data-role={message.role}><strong>{message.role}</strong><p>{message.text}</p></li>
    {/each}
    {#if state.view.partial}
      <li data-role="assistant"><strong>Assistant · partial</strong><p>{state.view.partial}{#if interactive}<span class="caret" aria-hidden="true"></span>{/if}</p></li>
    {/if}
  </ol>
  {#if state.view.tools?.length}
    <ul class="tools" aria-label="Tools">
      {#each state.view.tools as tool}<li><code>{tool.name}</code> · {tool.status}</li>{/each}
    </ul>
  {/if}
{/snippet}

{#snippet reading()}
  <table>
    <thead><tr><th scope="col">Time</th><th scope="col">On the wire</th><th scope="col">On screen</th></tr></thead>
    <tbody>
      {#each frames as item}
        <tr>
          <td>{item.at} ms</td>
          <th scope="row">{eventName(item.kind)}<pre>{item.wire}</pre></th>
          <td>{@render view(item, false)}</td>
        </tr>
      {/each}
    </tbody>
  </table>
{/snippet}

<Frame {id} {title} {reading}>
  <div class="transport" aria-label="Playback" role="group">
    <Button variant="primary" disabled={!canStep} onclick={() => playing = !playing}>
      <Icon name={playing ? 'pause' : 'play'} />{playing ? 'Pause' : 'Play'}
    </Button>
    <Button disabled={!canStep} onclick={step}>Step <Icon name="right" /></Button>
    <Button onclick={restart}><Icon name="restart" /> Restart</Button>
    <label for={`${instance}-speed`}>Speed
      <select id={`${instance}-speed`} bind:value={speed}>
        {#each speeds as rate}<option value={rate}>{rate}×</option>{/each}
      </select>
    </label>
    <span class="count" aria-live="polite">{frames.length ? index + 1 : 0} of {frames.length}</span>
  </div>
  {#if frame}
    <div class="panes">
      <section class="wire" aria-label="On the wire">
        <h3>On the wire</h3>
        <!-- svelte-ignore a11y_no_noninteractive_tabindex (The scrollable history needs a keyboard entry point.) -->
        <ol bind:this={timeline} tabindex="0">
          {#each frames.slice(0, index + 1) as item, number}
            <li aria-current={number === index ? 'step' : undefined}>
              <div><strong>{eventName(item.kind)}</strong><time>{item.at} ms</time></div>
              <pre>{item.wire}</pre>
            </li>
          {/each}
        </ol>
      </section>
      <section class="screen" aria-label="On screen">
        <h3>On screen</h3>
        <div class="chat" aria-live="polite" aria-atomic="true">{@render view(frame, true)}</div>
      </section>
    </div>
  {/if}
</Frame>

<style>
  .transport { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; margin-block-end: 1rem; }
  .transport label { font: 550 var(--text-label)/1.3 var(--interface); }
  select {
    min-block-size: var(--control);
    margin-inline-start: 0.25rem;
    padding: 0.25rem 0.5rem;
    border: 1px solid var(--starbay-border);
    border-radius: var(--corner-small);
    color: var(--starbay-text);
    background: var(--starbay-background);
    font: inherit;
  }
  .count { margin-inline-start: auto; color: var(--starbay-secondary); font: 550 var(--text-detail)/1.3 var(--interface); }
  .panes { display: grid; gap: 0.75rem; }
  @container (width >= 34rem) { .panes { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); } }
  .wire, .screen { min-inline-size: 0; border: 1px solid var(--starbay-border); border-radius: var(--corner); background: var(--starbay-background); }
  h3 {
    margin: 0;
    padding: 0.5rem 0.75rem;
    border-block-end: 1px solid var(--starbay-border);
    font: 650 var(--text-detail)/1.4 var(--interface);
  }
  ol, ul { list-style: none; margin: 0; padding: 0; }
  .wire { background: var(--starbay-surface); }
  .wire ol { max-block-size: 15rem; overflow: auto; scrollbar-width: thin; }
  .wire li { padding: 0.5rem 0.75rem; border-inline-start: 2px solid transparent; color: var(--starbay-secondary); }
  .wire li + li { border-block-start: 1px solid var(--starbay-border); }
  .wire li[aria-current] { border-inline-start-color: var(--starbay-accent); background: var(--tint); color: var(--starbay-text); }
  .wire li > div { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0.5rem; font: 550 var(--text-detail)/1.4 var(--code); }
  time { color: var(--starbay-secondary); }
  pre { margin: 0.25rem 0 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: var(--text-detail); }
  .wire pre { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; line-clamp: 3; overflow: hidden; }
  .chat { padding: 0.75rem; }
  .status, .tools li {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.25rem 0.5rem;
    border: 1px solid var(--starbay-border);
    border-radius: var(--corner-small);
    color: var(--starbay-text);
    background: var(--starbay-background);
    font: 600 var(--text-detail)/1.3 var(--interface);
  }
  .status { margin: 0 0 0.5rem; color: var(--starbay-accent); }
  .status span { inline-size: 0.25rem; block-size: 0.25rem; border-radius: 50%; background: currentColor; }
  .status[data-connection='drop'], .status[data-connection='resync'] { color: var(--starbay-gold); }
  .messages { display: grid; gap: 0.5rem; }
  .messages li { padding: 0.5rem 0.75rem; border-radius: var(--corner-small); background: var(--starbay-background); border: 1px solid var(--starbay-border); }
  .messages li[data-role='user'] { background: var(--tint); margin-inline-start: 1rem; }
  .messages li[data-role='assistant'] { margin-inline-end: 1rem; }
  .messages strong { font: 650 var(--text-detail)/1.3 var(--interface); text-transform: capitalize; }
  .messages p { margin: 0.25rem 0 0; white-space: pre-wrap; }
  .tools { display: flex; flex-wrap: wrap; gap: 0.25rem; margin-block-start: 0.5rem; }
  .caret { display: inline-block; block-size: 1em; inline-size: 2px; background: var(--starbay-accent); margin-inline-start: 0.25rem; vertical-align: text-bottom; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  thead th:first-child { width: 17%; }
  th, td { text-align: start; vertical-align: top; padding: 0.5rem; border-block-end: 1px solid var(--starbay-border); }
  th { font: 650 var(--text-label)/1.3 var(--interface); }
  @container (width < 32rem) { .wire ol { block-size: 8rem; } }
</style>
