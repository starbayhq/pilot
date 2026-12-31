import { planTool, type ChatMessage, type ConversationSnapshot, type Delegation } from '@starbayhq/pilot-core/contracts';
import { request } from './api';

type Page = Pick<ConversationSnapshot, 'messages' | 'before'>;
type ToolCall = NonNullable<ChatMessage['calls']>[number];
type LiveTool = ConversationSnapshot['liveTools'][number];
export type TaskTarget = { key?: string; child?: Delegation; direct?: boolean };
export const ongoing = ({ status }: Delegation) => status === 'running' || status === 'waiting' || status === 'stopping';
type ToolOutput = { status: string; output: string; startedAt?: number; durationMs?: number; pictures?: { path: string; count: number } };
export type Step = ToolOutput & { key: string; name: string; arguments?: string };
export type Activity =
  | { role: 'tools'; id: string; calls: Step[] }
  | { role: 'search'; id: string; searches: NonNullable<ChatMessage['searches']> };
export type Row =
  | ChatMessage
  | Activity
  | { role: 'gap'; id: 'gap' };

function outsideWindow(messages: ChatMessage[], window: ChatMessage[]) {
  // Both ranges are ordered and pages never split an entry. Only the suffix can overlap.
  if (!messages.length || !window.length) return messages;
  const first = parseInt(window[0].id, 10);
  let end = messages.length;
  while (end && parseInt(messages[end - 1].id, 10) >= first) end--;
  return end === messages.length ? messages : messages.slice(0, end);
}

// An absent cursor means the beginning of the chat.
function earliest(a?: number, b?: number) {
  return (a ?? 0) < (b ?? 0) ? a : b;
}

function hasContent(message: ChatMessage) {
  // Searches have their own row. An otherwise empty tool call needs no speaker heading.
  return message.outputLimited || message.failed || !message.calls?.length || message.text.trim() || message.sources?.length;
}

// A failed attempt or an empty reply says nothing once the next attempt or Pilot's request to finish follows it.
function superseded(message: ChatMessage, next?: ChatMessage | null) {
  return message.role === 'assistant' && !message.outputLimited && !message.text.trim() && !message.calls?.length && !message.searches?.length
    && !message.sources?.length && !!next && (next.role === 'assistant' || next.notice);
}

export class Transcript {
  snapshot = $state.raw<ConversationSnapshot>();
  #recent = $state.raw<ChatMessage[]>([]);
  #history = $state.raw<Page & { temporary?: boolean }>();
  // A distant message link can open a second range before the continuous live window.
  #excerpt = $state.raw<Page & { next: number }>();
  get tailBefore() { return (this.#history ?? this.snapshot)?.before; }
  get before() { return this.#excerpt ? this.#excerpt.before : this.tailBefore; }
  #tail = $derived(this.#history?.messages.length ? [...this.#history.messages, ...this.#recent] : this.#recent);

  partialKey = $state.raw<symbol>();

  // Saved messages are their own rows. Only a promoted reply needs a key other than its ID.
  #promoted = new WeakMap<ChatMessage, symbol>();
  assistantKey(message: ChatMessage | { id: undefined }) {
    return message.id === undefined ? this.partialKey : this.#promoted.get(message) ?? message.id;
  }

  // A text delta doesn't change a tool or a search. Keep it out of both projections.
  #tools = $derived(this.snapshot?.liveTools);
  approvals = $derived(this.#tools?.flatMap(({ name, approval }) => approval ? [{ name, approval }] : []) ?? []);
  #searches = $derived(this.snapshot?.liveSearches);
  #id = $derived(this.snapshot?.id);
  #last = $derived(this.snapshot?.messages.at(-1)?.id);
  #run = $derived(this.snapshot?.runId ?? this.#last);
  #running = $derived(this.snapshot?.status === 'running');
  // Render a call and its result in the assistant's original order. A page can start
  // with an orphan result, and providers can reuse call IDs in a later round. A system
  // message, such as a routine that could not start, can land in the middle of a round.
  #toolHistory = $derived.by(() => {
    const round = new Map<string, { call: ToolCall; key: string }>();
    const paired = new Map<string, string>();
    const savedSlots = new Set<string>();
    const results = new Map<ToolCall, ToolOutput>();
    const pending: { steps: Step[]; call: ToolCall; key: string }[] = [];
    const result = (message: ChatMessage, status: string): ToolOutput => ({
      status: message.failed ? 'failed' : status, output: message.text, durationMs: message.durationMs,
      ...(message.pictureCount && { pictures: { path: `conversations/${this.#id}/pictures/${message.id}/`, count: message.pictureCount } })
    });
    const rows: Row[] = [];
    // The rows that end a reply or are news of their own, such as a routine that could not start, with the last message that they show.
    const ends = new Map<Row, string>();
    let group: Row | undefined, shownIn: Row | undefined;
    let filesLookup: string | undefined;
    const messages = this.#excerpt ? [...this.#excerpt.messages, null, ...this.#tail] : this.#tail;
    for (let i = 0; i <= messages.length; i++) {
      const message = messages[i], previous = messages[i - 1];
      const ended = message === undefined ? !this.#running : !message || message.role === 'user' || message.role === 'system';
      if (previous && shownIn && (ended || previous.role === 'system')) ends.set(shownIn, previous.id);
      if (message === undefined) break;
      if (!message) {
        // An excerpt can end between a call and its saved result.
        for (const { call } of round.values()) if (!results.has(call)) results.set(call, { status: 'result not loaded', output: '' });
        round.clear(); // Never associate calls and results across a gap.
        rows.push({ role: 'gap', id: 'gap' });
        shownIn = undefined;
        continue;
      }
      if (superseded(message, messages[i + 1])) {
        shownIn = undefined;
        continue;
      }
      // The plan has a place of its own, so a change to it is not a step.
      if (message.role === 'tool' && message.name === planTool) {
        // A system notice between the call and result keeps its own read marker.
        shownIn = message.callId && round.get(message.callId)?.call.name === planTool ? group : undefined;
        continue;
      }
      // Several calls share one row. Each saved result may add a topic or note to Files.
      if (message.role === 'tool' && !message.failed && /__discourse_read_topic$|^mcp__logbook__(write|edit|read)$/.test(message.name ?? '')) {
        filesLookup = message.id;
      }
      if (message.role === 'assistant' || message.role === 'user') {
        round.clear();
        for (const [index, call] of (message.calls ?? []).entries()) {
          if (message.outputLimited) results.set(call, { status: 'not run', output: '' });
          else round.set(call.id, { call, key: message.id + ':' + index });
        }
      } else if (message.callId && !message.artifact) {
        const match = round.get(message.callId), call = match?.call;
        if (call && call.name === message.name && !results.has(call)) {
          results.set(call, result(message, 'completed'));
          paired.set('result:' + message.id, match.key);
          const live = this.#saved.get(message);
          if (live) paired.set(live, match.key);
          shownIn = group;
          // The result updates its call, but a delegated task also has a transcript of its own.
          if (!message.delegation) continue;
        }
      }
      const calls = message.role === 'assistant' && !message.artifact ? message.calls : undefined;
      if (message.searches?.length) rows.push({ role: 'search', id: this.#saved.get(message) ?? 'search:' + message.id, searches: message.searches });
      if (message.role === 'tool' && !message.artifact && !message.delegation) {
        // Svelte stops updating the whole chat, approvals included, when two rows have one key.
        const live = this.#saved.get(message), key = live && !savedSlots.has(live) ? live : 'result:' + message.id;
        if (live) savedSlots.add(live);
        rows.push({ role: 'tools', id: key, calls: [{ key, name: message.name ?? 'Tool', ...result(message, 'result') }] });
      } else if (!calls || hasContent(message)) rows.push(message);
      if (calls?.length) {
        const last = rows.at(-1);
        if (calls.every(call => call.name === planTool)) { shownIn = group = last?.role === 'system' ? undefined : last; continue; }
        if (last?.role === 'tools' && last.id.startsWith('tools:')) group = last;
        else {
          group = { role: 'tools', id: 'tools:' + message.id, calls: [] };
          rows.push(group);
        }
        for (const [index, call] of calls.entries()) {
          if (call.name !== planTool) pending.push({ steps: group.calls, call, key: message.id + ':' + index });
        }
      }
      shownIn = rows.at(-1);
    }
    // Only calls from the last round can still change. Give saved steps plain values.
    for (const { steps, call, key } of pending) {
      const saved = results.get(call);
      steps.push(!saved && round.get(call.id)?.call === call ? this.#pendingStep(call, key)
        : { ...call, key, ...(saved ?? { status: 'outcome unknown', output: '' }) });
    }
    return { rows, round, ends, paired, savedSlots, filesLookup };
  });
  get rows() { return this.#toolHistory.rows; }
  get filesLookup() { return this.#toolHistory.filesLookup; }
  get ends(): ReadonlyMap<unknown, string> { return this.#toolHistory.ends; }

  // Keys belong to this transcript and one position in a saved message. A provider ID is only for pairing within its round.
  stepKey(key: string) {
    return this.#toolHistory.paired.get(key) ?? key;
  }
  #pendingStep(call: ToolCall, key: string): Step {
    const tool = $derived(this.#live.matches.get(call));
    const status = $derived(tool?.approval ? 'waiting for approval' : tool?.status ?? (this.#running ? 'call' : 'outcome unknown'));
    const startedAt = $derived(tool?.startedAt);
    return { ...call, key,
      get startedAt() { return startedAt; },
      get output() { return tool?.output ?? ''; },
      get status() { return status; }
    };
  }

  #saved = new WeakMap<ChatMessage, string>();
  // Pair each live slot once. The summary and both views read several fields of every step.
  #live = $derived.by(() => {
    const rows: Activity[] = [];
    const matches = new Map<ToolCall, LiveTool>();
    if (this.#searches?.length) rows.push({ role: 'search', id: 'search-live:' + this.#last, searches: this.#searches });
    this.#tools?.forEach((tool, index) => {
      const { callId } = tool;
      const call = callId ? this.#toolHistory.round.get(callId)?.call : undefined;
      if (call?.name === tool.name) {
        if (!matches.has(call)) matches.set(call, tool);
        return;
      }
      // Pi keeps finished slots until the round ends, even if a reload starts at their saved results.
      if (tool.status === 'done' || tool.name === planTool || tool.approval) return;
      const key = 'live:' + this.#run + ':' + index;
      if (this.#toolHistory.savedSlots.has(key)) return;
      rows.push({ role: 'tools', id: key, calls: [{ ...tool, key }] });
    });
    return { rows, matches };
  });
  get live() { return this.#live.rows; }

  readingActivity = false;
  apply(next: ConversationSnapshot, retainDisplaced = false) {
    // Persisted messages are immutable. Stream updates usually change only live output.
    const previous = this.snapshot;
    if (next.messages !== previous?.messages || next.before !== previous?.before) this.#recent = this.#mergeWindow(next, retainDisplaced || this.readingActivity);
    const tail = next.messages.at(-1);
    const lastId = previous?.messages.at(-1)?.id;
    // Only promote unpaired live rows into the immediate continuation of this round.
    if (previous && lastId !== tail?.id && (previous.liveSearches?.length || previous.liveTools.length)) {
      const run = previous.runId ?? lastId;
      const end = next.messages.findLastIndex(message => message.id === lastId);
      if (end >= 0 || !lastId) {
        for (const message of next.messages.slice(end + 1)) {
          if (message.role === 'user') break;
          if (message.role === 'assistant') {
            if (message.searches?.length && previous.liveSearches?.length) this.#saved.set(message, 'search-live:' + lastId);
            break;
          }
          if (message.role !== 'tool' || message.artifact) continue;
          const index = previous.liveTools.findIndex(tool => tool.callId === message.callId && tool.name === message.name);
          if (index >= 0) this.#saved.set(message, 'live:' + run + ':' + index);
        }
      }
    }
    if (next.partial) {
      if (!this.partialKey || lastId !== tail?.id || previous?.runId !== next.runId) this.partialKey = Symbol();
    } else if (this.partialKey) {
      // Only the immediate successor can inherit the partial. Moving a live
      // delegation or search across it would lose focus inside that activity.
      if (previous && tail?.role === 'assistant' && tail.text.startsWith(previous.partial)
        && next.messages.at(-2)?.id === lastId && (next.runId === undefined || next.runId === previous.runId)
        && !next.delegations?.length && !next.liveSearches?.length) {
        this.#promoted.set(tail, this.partialKey);
      }
      this.partialKey = undefined;
    }
    this.snapshot = next;
  }

  #mergeWindow(next: ConversationSnapshot, retainDisplaced: boolean) {
    const recent = this.#recent;
    const incoming = next.messages;
    if (!this.snapshot) return incoming;
    if (next.before === this.snapshot.before && recent.length === incoming.length &&
      recent.every((msg, i) => msg.id === incoming[i].id)) return recent;
    const previous = new Map(recent.map(message => [message.id, message]));
    if (!incoming.some(message => previous.has(message.id))) {
      // After a long disconnect the two windows may have a gap. Page from the new cursor.
      this.#excerpt = this.#history = undefined;
      return incoming;
    }
    // An interrupted jump or a pause while reading must not retain every future turn.
    if (!retainDisplaced && this.#history?.temporary && !this.#excerpt) this.#history = undefined;
    if ((this.#history || retainDisplaced) && next.before !== this.snapshot.before) {
      // A wider reconnect can cover the missing range, or part of either loaded page.
      const joined = this.#excerpt && (next.before ?? 0) < this.#excerpt.next ? this.#excerpt : undefined;
      const edge = joined ? joined.before : this.tailBefore;
      if (joined) this.#excerpt = undefined;
      this.#history = { before: earliest(next.before, edge), messages: outsideWindow(joined?.messages ?? this.#tail, incoming),
        temporary: !this.#history || this.#history.temporary };
    }
    return incoming.map(message => previous.get(message.id) ?? message);
  }

  fetchEarlier(id: string, before: number, signal?: AbortSignal) {
    // Keep the range even if the reader resumes following while the request is in flight.
    this.#history ??= { messages: [], before };
    this.#history.temporary = false;
    return request<Page>('conversations/' + id + '/history?before=' + before, { signal });
  }

  /** Prepend once. A retry or a jump elsewhere keeps the pages already read. */
  async readStart(id: string, signal: AbortSignal, keepGoing: () => boolean) {
    const start = this.before;
    if (!start) return;
    let before: number | undefined = start;
    const pages: ChatMessage[][] = [];
    try {
      while (before && keepGoing()) {
        const page = await this.fetchEarlier(id, before, signal);
        if (signal.aborted || !this.#history || (page.before ?? 0) >= before) return;
        pages.push(page.messages);
        before = page.before;
      }
    } finally {
      if (pages.length) this.prepend({ messages: pages.reverse().flat(), before }, start);
    }
  }

  prepend(page: Page, requested: number) {
    const current = this.before;
    if (!this.#history || !current || current > requested || current <= (page.before ?? 0)) return;
    if (this.#excerpt) {
      this.#excerpt = { messages: [...page.messages, ...this.#excerpt.messages], before: page.before, next: this.#excerpt.next };
    } else {
      const messages = [...outsideWindow(page.messages, this.#tail), ...this.#history.messages];
      this.#history = { messages, before: page.before };
    }
  }

  async readExcerpt(id: string, signal: AbortSignal, target?: string, end = false) {
    const excerpt = this.#excerpt;
    const extend = target ? undefined : excerpt;
    const entry = extend?.next ?? Number(target?.split('.')[0]);
    // Stop at the first loaded entry when following a link above the excerpt.
    const above = !extend && entry <= (this.before ?? 0);
    const boundary = () => above ? this.before : this.tailBefore;
    const edge = boundary();
    if (!edge || !Number.isSafeInteger(entry) || entry > edge) return;
    const range = (extend ? 'from=' : 'around=') + entry;
    const page = await request<Page & { next: number | null }>(
      'conversations/' + id + '/history?before=' + edge + '&' + range, { signal });
    // A wider live window can fill some or all of this request while it is in flight.
    const current = boundary();
    if (signal.aborted || !current || current > edge || entry > current || (!above && excerpt !== this.#excerpt)) return;
    if (page.next === undefined) throw new Error('The server did not return the requested range. Reload Pilot.');
    if (target && !end && !page.messages.some(m => m.id === target && (m.artifact || m.delegation || (m.role !== 'tool' && hasContent(m))))) return;

    this.#history ??= { messages: [], before: current };
    const next = page.next && page.next <= current ? page.next : undefined;
    if (above && !next) return this.prepend(page, current);
    if (!above && excerpt && (page.before ?? 0) < excerpt.next) {
      // Forward pages start at excerpt.next and omit before. A newer link can overlap the excerpt.
      page.messages = [...outsideWindow(excerpt.messages, page.messages), ...page.messages];
      page.before = extend ? excerpt.before : earliest(excerpt.before, page.before);
    }
    this.#excerpt = next ? { ...page, next } : undefined;
    if (!next) this.prepend(page, current);
  }
}
