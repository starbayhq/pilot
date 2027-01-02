import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness, MemoryStorage, UsageDoc } from '@earendil-works/pi-durable';
import { createSessionInfoReader } from '../src/session-info.ts';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { expect, it, vi } from 'vitest';
import { createCacheRebilledEstimate } from '../src/cache-rebilled.ts';

const model = { ...fauxProvider().provider.getModels()[0], cost: { input: 2, output: 0, cacheRead: 0.5, cacheWrite: 4 } };

function response(input: number, cacheRead = 0, cacheWrite = 0, model = 'first') {
  const message: AssistantMessage = {
    role: 'assistant', api: 'openai-responses', model, provider: 'openai', timestamp: 0, content: [], stopReason: 'stop',
    usage: {
      input, cacheRead, cacheWrite, output: 0, totalTokens: input + cacheRead + cacheWrite,
      cost: { input: input * 2e-6, cacheRead: cacheRead * 1e-6, cacheWrite: cacheWrite * 4e-6, output: 0,
        total: input * 2e-6 + cacheRead * 1e-6 + cacheWrite * 4e-6 }
    }
  };
  return { kind: 'pi.assistant', model: [message] };
}

it('estimates the extra cost of repeated prompt tokens at the recorded input, write and read rates', () => {
  const catalog = vi.fn(() => model);
  const tracker = createCacheRebilledEstimate(catalog);
  tracker.add(response(6000));
  tracker.add(response(1000, 2000, 1000));
  expect(tracker.totals).toMatchObject({ misses: 1, tokens: 2000 });
  expect(tracker.totals.cost).toBeCloseTo(0.004, 9);
  expect(catalog).not.toHaveBeenCalled();

  // An empty failed response preserves the last usable baseline. A model switch counts as a miss.
  tracker.add(response(0));
  tracker.add(response(5000, 0, 0, 'switched'));
  expect(catalog).toHaveBeenCalledWith('openai', 'switched');
  expect(tracker.totals).toMatchObject({ misses: 2, tokens: 6000 });
  expect(tracker.totals.cost).toBeCloseTo(0.01, 9);
});

it('clears the previous request and cache activity after a summary', () => {
  const tracker = createCacheRebilledEstimate(() => model);
  tracker.add(response(0, 4096));
  tracker.add(response(1024, 3072));
  tracker.add({ kind: 'pi.compaction' });
  tracker.add(response(4096));
  tracker.add(response(4096));
  expect(tracker.totals).toEqual({ misses: 0, tokens: 0, cost: 0 });
});

it('refreshes spend independently and resumes the cache estimate at the next entry', async () => {
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
  try {
    const conv = await harness.createConversation({ ownership: { kind: 'ownerless' } }, context);
    const read = createSessionInfoReader('', () => model, (provider, id) =>
      provider === 'team' && id === 'lab/chat' ? 'company' : 'variable');
    const scan = vi.spyOn(conv, 'entries');
    const first = await conv.commit(tx => tx.appendEntry(conv.id, response(0, 4096)), context);
    expect((await read(conv)).messages.total).toBe(1);
    scan.mockClear();
    // A summary attempt can change the ledger without producing a transcript entry.
    const unpriced = response(100).model[0].usage;
    unpriced.cost = response(0).model[0].usage.cost;
    await conv.commit(async tx => {
      const { models } = await tx.doc(UsageDoc, conv.id);
      models['openai/first'] = response(3000).model[0].usage;
      models['team/lab/chat'] = unpriced;
      models['router/auto'] = { ...unpriced, cost: { ...unpriced.cost, totalFromProvider: true } };
    }, context);
    const info = await read(conv);
    expect(info.tokens.total).toBe(3200);
    expect(info.cost).toBeCloseTo(.006, 9);
    expect(info.models.map(row => row.billing)).toEqual([undefined, 'company', undefined]);
    expect(scan).not.toHaveBeenCalled();
    await conv.commit(tx => tx.appendEntry(conv.id, response(5000)), context);
    expect(await read(conv)).toMatchObject({ messages: { total: 2 }, cacheRebilled: { misses: 1, tokens: 4096 } });
    expect(scan.mock.calls[0][0].minEntryId).toBe(first.id + 1);
  } finally { await harness.close(context); }
});
