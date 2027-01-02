import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { CompactionEntry, ResetEntry, UsageDoc, type Conversation, type ConversationId, type EntryId, type EntryRecord, type Tx, type UsageState } from '@earendil-works/pi-durable';
import { createCacheRebilledEstimate, type BillingLookup, type RecordedModel } from './cache-rebilled.ts';
import { Chat } from './chat.ts';
import type { SessionInfo } from './contracts.ts';
import { readSearchMetadata } from './search-metadata.ts';
import { readPages } from './view.ts';

function addDuration(sum: number | null, ms?: number) {
  return sum !== null && ms !== undefined && Number.isFinite(ms) && ms >= 0 ? sum + ms : null;
}

function countActivity(counts: SessionInfo['messages'], timing: SessionInfo['timing'], entry: EntryRecord) {
  if (CompactionEntry.is(entry) || ResetEntry.is(entry)) return;
  for (const message of entry.model ?? []) {
    counts.total++;
    if (message.role === 'assistant') {
      counts.assistant++;
      counts.toolCalls += readSearchMetadata(message).searches?.length ?? 0;
      timing.modelMs = addDuration(timing.modelMs, message.durationMs);
      for (const block of message.content) if (block.type === 'toolCall') counts.toolCalls++;
    } else if (message.role === 'toolResult') {
      counts.toolResults++;
      timing.toolMs = addDuration(timing.toolMs, message.durationMs);
    } else if (message.role === 'user') {
      counts.user++;
    }
  }
}

function usageTotals(usage: UsageState) {
  const totals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: 0 };
  for (const group of [usage.models, usage.tools]) for (const item of Object.values(group)) {
    totals.input += item.input;
    totals.cacheRead += item.cacheRead;
    totals.cacheWrite += item.cacheWrite;
    totals.output += item.output;
    totals.total += item.totalTokens;
    totals.cost += item.cost.total;
  }
  return totals;
}

/** What a chat and its delegated tasks have cost so far. */
export async function chatCost(tx: Tx, id: ConversationId) {
  const chats = [id, ...((await tx.doc(Chat, id)).delegations ?? []).map(task => task.child)];
  const costs = await Promise.all(chats.map(async chat => usageTotals(await tx.doc(UsageDoc, chat)).cost));
  return costs.reduce((sum, cost) => sum + cost);
}

function usageRow(item: UsageState['models'][string]) {
  return { input: item.input, cached: item.cacheRead, cacheWrite: item.cacheWrite, output: item.output, cost: item.cost.total };
}

function readLedger(conversation: Conversation, billing?: BillingLookup) {
  function unpriced(model: string, item: UsageState['models'][string]) {
    // A provider can report an actual zero charge even when Pi has no rate.
    if (item.cost.total || item.cost.totalFromProvider) return;
    const slash = model.indexOf('/');
    return billing?.(model.slice(0, slash), model.slice(slash + 1));
  }
  // Capture usage and its ledger boundary together. Entries are immutable, so the
  // paged scan can release the commit line while a running conversation advances.
  return conversation.commit(async tx => {
    const maxEntryId = await tx.latestEntryId(conversation.id);
    const inherited = (await tx.conversation(conversation.id))?.parent?.at ?? 0;
    const ledger = await tx.doc(UsageDoc, conversation.id);
    const models = Object.entries(ledger.models).map(([model, item]) => ({ model, ...usageRow(item), billing: unpriced(model, item) }));
    const tools = Object.entries(ledger.tools).map(([tool, item]) => ({ tool, ...usageRow(item) }));
    const specialists: NonNullable<SessionInfo['specialists']> = { count: 0, tokens: 0, cost: 0 };
    for (const { child } of (await tx.doc(Chat, conversation.id)).delegations ?? []) {
      const tasks = await tx.doc(UsageDoc, child);
      const usage = usageTotals(tasks);
      for (const [model, item] of Object.entries(tasks.models)) {
        const kind = unpriced(model, item);
        if (kind) specialists.billing = specialists.billing && specialists.billing !== kind ? 'unknown' : kind;
      }
      specialists.count++;
      specialists.tokens += usage.total;
      specialists.cost += usage.cost;
    }
    return { maxEntryId, inherited, usage: usageTotals(ledger), models, tools, specialists };
  }, context);
}

export function createSessionInfoReader(storage: string, recordedModel: RecordedModel, billing?: BillingLookup) {
  // Keep only the latest chat's counters. Ledgers can change without new entries (e.g. delegated work).
  let latest = 0;
  let last: {
    id: Conversation['id']; through: EntryId; counts: SessionInfo['messages']; timing: SessionInfo['timing'];
    estimate: ReturnType<typeof createCacheRebilledEstimate>;
  } | undefined;
  return async (conversation: Conversation, signal?: AbortSignal): Promise<SessionInfo> => {
    signal?.throwIfAborted();
    const request = ++latest;
    const { maxEntryId, inherited, usage, models, tools, specialists } = await readLedger(conversation, billing);
    signal?.throwIfAborted();
    const prior = last?.id === conversation.id && last.through <= (maxEntryId ?? 0) ? last : undefined;
    const counts = prior ? { ...prior.counts } : { total: 0, user: 0, assistant: 0, toolCalls: 0, toolResults: 0 };
    const timing = prior ? { ...prior.timing } : { modelMs: 0, toolMs: 0 };
    const estimate = prior?.estimate.copy() ?? createCacheRebilledEstimate(recordedModel, billing);
    if (maxEntryId !== undefined && maxEntryId > inherited && maxEntryId !== prior?.through) {
      // Each row can include full-resolution model input for an attachment turn.
      const minEntryId = ((prior?.through ?? inherited) + 1) as EntryId;
      const pages = readPages(cursor => conversation.entries({ order: 'ascending', minEntryId, maxEntryId }, 16, cursor, context), signal);
      for await (const entries of pages) {
        for (const entry of entries) {
          countActivity(counts, timing, entry);
          estimate.add(entry);
        }
      }
      // A slow scan of another chat must not evict a newer result, even a cache hit.
      if (request === latest) {
        last = { id: conversation.id, through: maxEntryId, counts, timing, estimate };
      }
    }
    const uncached = usage.input + usage.cacheWrite;
    const tokens = {
      input: uncached + usage.cacheRead, cached: usage.cacheRead, uncached, output: usage.output, total: usage.total
    };
    return { id: String(conversation.id), storage, messages: { ...counts }, timing: { ...timing }, tokens, cost: usage.cost, models,
      ...(tools.length && { tools }), ...(specialists.count && { specialists }), cacheRebilled: { ...estimate.totals } };
  };
}
