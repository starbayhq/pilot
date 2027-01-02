import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness, MemoryStorage, type ConversationId } from '@earendil-works/pi-durable';
import { expect, it, vi } from 'vitest';
import { Chat } from '../src/chat.ts';
import { createTranscriptIndex } from '../src/transcript-search.ts';

it('links low-ranked messages when many results match by title', async () => {
  const titleCount = 50;
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
  const index = createTranscriptIndex(harness);
  try {
    const ids: ConversationId[] = [];
    const best = 'Look for the lighthouse.';
    const entry = await harness.commit(async tx => {
      async function add(title: string) {
        const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
        ids.push(id);
        (await tx.doc(Chat, id)).title = title;
        return id;
      }
      const notes = await tx.appendEntry(await add('Lighthouse notes'), {
        kind: 'test.group', model: [
          { role: 'system', content: 'Lighthouse', timestamp: 0 },
          { role: 'user', content: best, timestamp: 1 },
          { role: 'user', content: 'A longer message mentioning the lighthouse much later.', timestamp: 2 }
        ]
      });
      await tx.appendEntry(await add('Lighthouse walk'), {
        kind: 'test.note', model: [{ role: 'user', content: 'Lighthouse trail.', timestamp: 1 }]
      });
      for (let i = 2; i < titleCount; i++) await add('Lighthouse plans');
      // All 50 body-only matches outrank the visible messages in the title hits.
      for (let i = 0; i < 50; i++) {
        const id = await add('Trip');
        await tx.appendEntry(id, { kind: 'test.note', model: [{ role: 'user', content: 'Lighthouse', timestamp: 1 }] });
      }
      return notes;
    }, context);
    for (const query of ['"the lighthouse"', '“THE LIGHTHOUSE”']) {
      expect([...await index.search(query)]).toEqual([[ids[0], { snippet: best, messageId: entry.id + '.1' }]]);
    }
    expect([...await index.search('“Lighthouse walk”')]).toEqual([[ids[1], null]]);
    expect((await index.search('"walk lighthouse"')).size).toBe(0);
    expect((await index.search('"lighthouse OR trail"')).size).toBe(0);
    expect((await index.search('"lighthouse trail"')).get(ids[1])?.snippet).toBe('Lighthouse trail.');
    const results = await index.search('lighthouse');
    expect(results.get(ids[0])).toEqual({ snippet: best, messageId: entry.id + '.1' });
    expect(results.get(ids[1])?.snippet).toBe('Lighthouse trail.');
    expect(results.get(ids[2])).toBeNull();
    const titles = ids.slice(0, titleCount).reverse();
    const bodies = ids.slice(titleCount).reverse();
    expect([...results.keys()]).toEqual([...titles, ...bodies].slice(0, 50));
  } finally {
    index.close();
    await harness.close(context);
  }
});

it('refreshes only changed chats and keeps title order and anchors identical to a fresh index', async () => {
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
  const index = createTranscriptIndex(harness);
  const fresh = createTranscriptIndex(harness);
  try {
    const [older, newer] = await harness.commit(async tx => {
      const first = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      const second = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      (await tx.doc(Chat, first.id)).title = 'Plans';
      (await tx.doc(Chat, second.id)).title = 'Beacon';
      return [first.id, second.id];
    }, context);
    await index.search('beacon');
    await harness.commit(async tx => {
      (await tx.doc(Chat, older)).title = 'Beacon walk';
      await tx.appendEntry(older, { kind: 'test.note', model: [{ role: 'user', content: 'Beacon trail.', timestamp: 1 }] });
    }, context);
    using snapshots = vi.spyOn(harness, 'snapshot');
    const results = await index.search('beacon');
    expect(snapshots).toHaveBeenCalledExactlyOnceWith(Chat, older, context);
    expect([...results]).toEqual([...await fresh.search('beacon')]);

    const newest = await harness.commit(async tx => {
      const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      (await tx.doc(Chat, id)).title = 'Beacon';
      return id;
    }, context);
    snapshots.mockClear();
    expect([...(await index.search('beacon')).keys()]).toEqual([newest, newer, older]);
    expect(snapshots).toHaveBeenCalledExactlyOnceWith(Chat, newest, context);

    // Publish to both chats while the search is checking just the older one.
    await harness.commit(async tx => { (await tx.doc(Chat, older)).title = 'Trail'; }, context);
    const release = Promise.withResolvers<void>();
    const writing = harness.commit(async tx => {
      for (const id of [older, newer]) {
        await tx.appendEntry(id, { kind: 'test.note', model: [{ role: 'user', content: 'Compass', timestamp: 2 }] });
      }
      await release.promise;
    }, context);
    const overlapping = index.search('compass');
    setImmediate(release.resolve);
    await writing;
    expect([...(await overlapping).keys()]).toEqual([newer, older]);
  } finally {
    index.close();
    fresh.close();
    await harness.close(context);
  }
});
