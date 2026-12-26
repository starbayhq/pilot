import {
  defineDoc, defineExtension, defineTask, type ConversationId, type EntryId, type EntryRecord, type Tx
} from '@earendil-works/pi-durable';
import { Chat } from './chat.ts';
import type { DeliveryTarget } from './message-delivery.ts';
import { openQuestions } from './questions.ts';
import { firstUnseen, markAsked, markNews, resetNews, resultNews, type Ended } from './unread.ts';

/**
 * `ended` tells how a prompt went that the owner has not looked at since. Otherwise the chat waits: with `tool` for an
 * approval, and without it for an answer. `entry` is the first result there that the owner has not seen. Arguments and
 * replies stay out because they can hold secrets.
 */
export type OwnerAlert = { conversationId: string; title: string; ended?: Ended; entry?: number; tool?: string; workspace?: string };
export type OwnerNotifier = DeliveryTarget<OwnerAlert>;
/** A call that waits for a decision since `since`, in the chat that shows it. */
export type WaitingApproval = { chat: ConversationId; key: string; since: number; tool: string; workspace?: string };

const alertDelayMs = 60_000;
const checkMs = 15_000;
const longestPauseMs = 3_600_000;
// How far back an account hears when it connects: what ended during the setup, or while its token did not work.
const newAccountMs = 3_600_000;
const sameAccountMs = 24 * 3_600_000;

/**
 * Whom Pilot wrote to last, and the open requests and questions it has told them about. A result keeps that itself.
 * `noting` is set once Pilot notes when results end.
 */
const OwnerAlerts = defineDoc<{ destination?: string; told: string[]; noting?: true }>({
  kind: 'pilot.owner-alerts', scope: 'session', version: 1, initial: () => ({ told: [] }), checkpointWhen: () => true
});
const questionKey = ({ id }: EntryRecord) => 'question:' + id;
const askedAt = ({ model }: EntryRecord) => model?.[0]?.timestamp ?? 0;
// Earlier versions saved a task for each request. Without a definition, those that remain would stay in the store.
const Retired = defineTask<object, { phase: 'send' }, null>({
  name: 'pilot.waiting-alert', version: 1, initial: () => ({ phase: 'send' }),
  phases: { send: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), ctx) },
  abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx)
});

type Due = { key: string; chat: ConversationId; alert: OwnerAlert; question?: EntryId; result?: { ended: Ended; upTo: EntryId } };

/**
 * Write to an owner who is away what waits for them or has ended, once it is a minute old. Each check reads that from the
 * chats themselves, so nothing gets lost while Pilot restarts, the service is down or nobody is connected. After a crash
 * or a lost answer from the service, the same message can go out twice.
 */
export function createOwnerAlerts(notifier: OwnerNotifier | undefined, { clock, commit, approvals }: {
  clock: { now(): number; setTimer(callback: () => unknown, delayMs: number): () => void };
  commit: <T>(change: (tx: Tx) => Promise<T>) => Promise<T>;
  approvals: (tx: Tx) => Promise<WaitingApproval[]>;
}) {
  const closing = new AbortController();
  /** What the service refused or did not confirm, until its next try. */
  const failed = new Map<string, { tries: number; until: number }>();
  const outage = { tries: 0, until: 0 };
  let checking: Promise<void> | undefined;
  let cancelTimer: (() => void) | undefined;
  const pause = (tries: number) => clock.now() + Math.min(checkMs * 2 ** tries, longestPauseMs);

  /** Tell this account what waits for approval, and which questions and results have come lately. */
  async function connect(tx: Tx, destination: string) {
    failed.clear();
    Object.assign(outage, { tries: 0, until: 0 });
    const state = await tx.doc(OwnerAlerts);
    const back = state.destination === destination;
    const known = clock.now() - (back ? sameAccountMs : newAccountMs);
    const questions = await openQuestions(tx);
    const old = [...questions.values()].filter(entry => askedAt(entry) <= known).map(questionKey);
    Object.assign(state, { destination, told: [...new Set([...back ? state.told : [], ...old])] });
    await resultNews(tx, clock.now(), questions);
    await resetNews(tx, known, back);
  }
  async function next(tx: Tx): Promise<Due | undefined> {
    const state = await tx.doc(OwnerAlerts);
    const now = clock.now();
    const ready = (key: string) => (failed.get(key)?.until ?? 0) <= now;
    const questions = await openQuestions(tx);
    // Also while nothing can be sent, because it notes when each result ended.
    const results = await resultNews(tx, now, questions);
    const waiting: (WaitingApproval | Omit<WaitingApproval, 'tool'> & { question: EntryId })[] = [...questions].map(([chat, entry]) =>
      ({ chat, key: questionKey(entry), since: askedAt(entry), question: entry.id }));
    for (const call of await approvals(tx)) if (!(await tx.doc(Chat, call.chat)).archived) waiting.push(call);
    const open = state.told.filter(key => waiting.some(item => item.key === key));
    if (open.length < state.told.length) state.told = open;
    const titled = async (chat: ConversationId) => ({ conversationId: String(chat), title: (await tx.doc(Chat, chat)).title, entry: await firstUnseen(tx, chat) });
    for (const { chat, key, since, ...call } of waiting) {
      if (since + alertDelayMs > now || open.includes(key) || !ready(key)) continue;
      return 'question' in call ? { key, chat, alert: await titled(chat), question: call.question } : { key, chat, alert: { ...await titled(chat), ...call } };
    }
    for (const { id: chat, since, prompts, ...result } of results) {
      const key = result.ended + ':' + chat;
      if (since + alertDelayMs > now || !ready(key)) continue;
      if (result.ended === 'finished') {
        // The end of the work that a reply handed out is its news. A task that ended before the others has no prompt.
        const tasks = (await tx.doc(Chat, chat)).delegations?.filter(task => task.status === 'running' && task.askedBy) ?? [];
        const asked = await Promise.all(tasks.map(async task => (await tx.submission(task.askedBy!))?.entry));
        if (asked.length && prompts.every(prompt => !prompt || asked.some(entry => entry === prompt))) continue;
      }
      return { key, chat, alert: { ...await titled(chat), ended: result.ended }, result };
    }
  }
  async function check() {
    while (!closing.signal.aborted) {
      const destination = notifier?.destination;
      const due = await commit(next);
      if (!due || !destination || outage.until > clock.now()) return;
      // The account can change while the store answers. Nothing may come between this and `send`.
      if (closing.signal.aborted || notifier.destination !== destination) continue;
      const { key, chat, alert, question, result } = due;
      let refusal: Awaited<ReturnType<OwnerNotifier['send']>>;
      try { refusal = await notifier.send(alert, closing.signal); }
      catch (error) {
        if (closing.signal.aborted) return;
        const tries = (failed.get(key)?.tries ?? 0) + 1;
        failed.set(key, { tries, until: pause(tries) });
        if (tries === 1) console.warn(JSON.stringify({ event: 'owner_alert_failed', code: (error as { code?: unknown } | undefined)?.code }));
        continue; // The others may still get through.
      }
      if (refusal) {
        outage.until = Math.max(pause(++outage.tries), clock.now() + refusal.retryAfterMs);
        return;
      }
      outage.tries = 0;
      failed.delete(key);
      if (closing.signal.aborted) return;
      await commit(async tx => {
        const state = await tx.doc(OwnerAlerts);
        if (state.destination !== destination) return;
        if (result) return markNews(tx, chat, result);
        state.told = [...state.told, key];
        if (question) await markAsked(tx, chat, question);
      });
    }
  }
  function run() {
    checking = check().catch(() => { /* Store errors end the harness. */ }).finally(() => {
      if (!closing.signal.aborted) cancelTimer = clock.setTimer(run, checkMs);
    });
  }
  return {
    extension: defineExtension({ name: 'pilot.waiting-alerts', tasks: [Retired] }),
    connect,
    /** Call it before saved work goes on. An account from the configuration can be another one than last time. */
    async start() {
      if (!notifier) return;
      await commit(async tx => {
        const state = await tx.doc(OwnerAlerts);
        // Nobody knows how old the results of an earlier version are.
        if (!state.noting) await resetNews(tx, Infinity, true);
        state.noting = true;
        if (notifier.destination && state.destination !== notifier.destination) await connect(tx, notifier.destination);
      });
      cancelTimer = clock.setTimer(run, checkMs);
    },
    async close() {
      closing.abort();
      cancelTimer?.();
      await checking;
    }
  };
}
