import type { ChatMessage, ConversationSnapshot } from '@starbayhq/pilot-core/contracts';
import { expect, it } from 'vitest';
import { loadSvelteModule } from './svelte-module.ts';

const { Transcript } = await loadSvelteModule<typeof import('../src/lib/transcript.svelte.ts')>('/src/lib/transcript.svelte.ts');

it('keeps a tool round together when a routine fails to start in the middle of it', () => {
  const transcript = new Transcript();
  const messages: ChatMessage[] = [
    { id: '1.0', role: 'user', text: 'Check the host.' },
    { id: '2.0', role: 'assistant', text: '', calls: [{ id: 'a', name: 'bash', arguments: '{}' }, { id: 'b', name: 'read', arguments: '{}' }] },
    { id: '3.0', role: 'tool', callId: 'a', name: 'bash', text: 'up' },
    { id: '4.0', role: 'system', failed: true, text: 'Routine “Morning” could not start.' }
  ];
  const show = (rows: ChatMessage[], liveTools: ConversationSnapshot['liveTools'] = []) =>
    transcript.apply({ id: '1', messages: rows, liveTools } as unknown as ConversationSnapshot);
  const calls = messages[1].calls!;
  show(messages, [{ callId: 'b', name: 'read', status: 'waiting', output: '' }]);
  expect(transcript.activity(calls[1])).toMatchObject({ status: 'waiting' });

  show([...messages, { id: '5.0', role: 'tool', callId: 'b', name: 'read', text: 'contents' }]);
  expect(calls.map(call => transcript.activity(call))).toEqual([{ status: 'completed', output: 'up' }, { status: 'completed', output: 'contents' }]);
  expect(transcript.rows.map(row => row.role)).toEqual(['user', 'tools', 'system']);
  // Whoever sees the group has seen the results in it, and none of them hides the failure.
  expect([...transcript.ends.values()]).toEqual(['5.0', '4.0']);

  // A later round can use the same call IDs.
  show([...messages, { id: '6.0', role: 'assistant', text: '' }, { id: '7.0', role: 'system', notice: true, text: 'Finish.' },
    { id: '8.0', role: 'user', text: 'Go on.' }, { id: '9.0', role: 'tool', callId: 'b', name: 'read', text: 'late' }]);
  expect(transcript.activity(calls[1])).toBeUndefined();
  // Nor does the empty reply, which has no row.
  expect([...transcript.ends.values()]).toEqual(['3.0', '4.0', '7.0', '9.0']);
});

it('gives every saved result its own row when the page starts inside its round', () => {
  const transcript = new Transcript();
  const liveTools = ['a', 'b', 'c'].map(callId => ({ callId, name: 'bash', status: 'running', output: callId }));
  const saved: ChatMessage[] = [];
  for (const { callId, name, output } of liveTools) {
    saved.push({ id: `${saved.length + 3}.0`, role: 'tool', callId, name, text: output });
    const tools = liveTools.map((tool, i) => i < saved.length ? { ...tool, status: 'done', output: '' } : tool);
    transcript.apply({ id: '1', runId: '9', status: 'running', messages: [...saved], liveTools: tools } as unknown as ConversationSnapshot);
    expect(transcript.live).toHaveLength(liveTools.length - saved.length);
  }
  expect(transcript.rows.map(row => row.id)).toEqual(['result:3.0', 'live:9:1', 'live:9:2']);
  // Two rows with one key stop the whole chat from updating.
  const keys = [...transcript.rows, ...transcript.live].map(row => row.id);
  expect(new Set(keys).size).toBe(keys.length);
});
