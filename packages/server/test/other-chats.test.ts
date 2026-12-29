import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { defineTool } from '@earendil-works/pi-durable';
import { num, obj } from '@earendil-works/pi-schema';
import { createRuntime, type PilotRuntime } from '@starbayhq/pilot-core';
import { expect, it, vi } from 'vitest';
import { createOtherChats } from '../src/other-chats.ts';
import { publicWebExtension } from '../src/public-web.ts';

it('searches other chats after the user approves, and never finds one without web access', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-other-chats-'));
  const long = 'Thinking it over. '.repeat(400) + 'We take zebra-4821.';
  // More tool rounds than one page of history has.
  const rounds = 14;
  const step = defineTool({ name: 'step', description: 'Take a step.', parameters: obj({ n: num() }), replay: 'safe', execute: async () => ({ output: [{ type: 'text', text: 'Done.' }] }) });
  let result = '';
  const opening: Promise<PilotRuntime> = createRuntime({ dataDir: root.path, mockResponse: ({ messages }: { messages: Message[] }) => {
    const last = messages.findLast(message => message.role !== 'system')!;
    if (last.role === 'toolResult' && last.toolName === 'search_chats') result = contentText(last.content);
    if (last.role === 'user' && contentText(last.content).includes('Open its page')) {
      return fauxAssistantMessage(fauxToolCall('read_url', { url: 'https://docs.example.org/?q=zebra-4821' }), { stopReason: 'toolUse' });
    }
    if (last.role === 'user' && contentText(last.content).includes('Delegate the lookup')) {
      return fauxAssistantMessage(fauxToolCall('delegate', { task: 'Look up zebra-4821' }), { stopReason: 'toolUse' });
    }
    const [, archived, query] = last.role === 'user' && /Look (up|in the archive for) (“[^”]+”|\S+)/.exec(contentText(last.content)) || [];
    if (query) return fauxAssistantMessage(fauxToolCall('search_chats', { query, ...(archived !== 'up' && { archived: true }) }), { stopReason: 'toolUse' });
    const n = messages.filter(message => message.role === 'toolResult' && message.toolName === 'step').length;
    if (n < rounds && messages.some(message => message.role === 'user' && contentText(message.content).includes('We take'))) return fauxAssistantMessage(fauxToolCall('step', { n }), { stopReason: 'toolUse' });
    return fauxAssistantMessage(n ? 'Agreed.' : 'Noted.');
  } }, async () => ({ agent: { model: 'faux/faux-1', instructions: 'Help.' }, extensions: [createOtherChats(() => opening), publicWebExtension, { name: 'steps', tools: [step] }] }));
  const runtime = await opening;
  const ask = async (id: string, text: string, { allow = true, attachments = [] as { name: string; text: string }[] } = {}) => {
    result = '';
    await runtime.submit(id, text, crypto.randomUUID(), { attachments });
    let decided: string | undefined;
    for await (const state of runtime.watch(id, AbortSignal.timeout(10_000))) {
      const child = state.delegations?.[0];
      const waiting = child?.approvals?.[0]?.approval ?? state.liveTools.find(tool => tool.approval)?.approval;
      if (waiting && waiting.taskId !== decided) {
        decided = waiting.taskId;
        await runtime.approveWorkspace(child?.conversationId ?? id, waiting.taskId, allow, waiting.park);
      }
      if (state.status === 'idle' && (!child || child.status === 'completed')) return result;
    }
    throw new Error('Still running.');
  };
  const look = async (id: string, text: string) => JSON.parse(await ask(id, text)) as { note: string; chats: { title: string; messages: { from: string; text: string }[] }[] };
  try {
    const online = await runtime.create({ title: 'Release' });
    await ask(online.id, 'Pick a code.');
    await ask(online.id, '', { attachments: [{ name: 'plan.txt', text: long }] });
    const offline = await runtime.create({ title: 'Private', offline: true });
    await ask(offline.id, 'My zebra-4821 is a secret.');
    const old = await runtime.create({ title: 'Old' });
    await ask(old.id, 'An older zebra-4821.');
    await runtime.configure(old.id, { archived: true });

    const { id } = await runtime.create({});
    expect(await ask(id, 'Look up zebra-4821', { allow: false })).toContain('denied');
    const found = await look(id, 'Look up zebra-4821');
    expect(found.chats).toMatchObject([{ title: 'Release', messages: [{ from: 'assistant', text: 'Noted.' }, { from: 'user', text: expect.stringMatching(/^….+zebra-4821\.$/) }, { from: 'assistant', text: 'Agreed.' }] }]);
    expect((await look(id, 'Look in the archive for zebra-4821')).chats.map(chat => chat.title)).toEqual(['Old']);
    expect((await look(id, 'Look up “take zebra-4821”')).chats).toMatchObject([{ title: 'Release' }]);
    expect((await look(id, 'Look up “zebra-4821 take”')).chats).toEqual([]);
    expect((await look(id, 'Delegate the lookup of zebra-4821')).chats).toEqual(found.chats);
    // The other chat can have it from an MCP server, so it must not leave in an address unseen.
    using reader = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Page'));
    await runtime.submit(id, 'Open its page.', 'page');
    await vi.waitFor(async () => expect((await runtime.get(id)).liveTools[0]?.approval?.arguments).toContain('zebra-4821'), 3000);
    expect(reader).not.toHaveBeenCalled();

    // Its owner can turn web access on later, so a chat without it finds no other one either.
    const quiet = await runtime.create({ offline: true });
    expect((await look(quiet.id, 'Look up zebra-4821')).chats.map(chat => chat.title).sort()).toEqual(['New conversation', 'Release']);

    // Branches repeat what they inherit. Five of them must not hide another chat.
    const second = await runtime.create({ title: 'Second' });
    await ask(second.id, 'Also zebra-4821.');
    const { messages } = await runtime.get(second.id);
    for (let i = 0; i < 5; i++) await runtime.branch(second.id, messages.at(-1)!.id, crypto.randomUUID());
    expect((await look(quiet.id, 'Look up zebra-4821')).chats.map(chat => chat.title)).toContain('Release');
  } finally {
    await runtime.close();
  }
});
