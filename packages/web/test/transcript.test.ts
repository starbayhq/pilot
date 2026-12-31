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
  show(messages, [{ callId: 'b', name: 'read', status: 'waiting', output: '' }]);
  expect(transcript.rows[1]).toMatchObject({ calls: [{ output: 'up' }, { status: 'waiting' }] });

  show([...messages, { id: '5.0', role: 'tool', callId: 'b', name: 'read', text: 'contents' }]);
  expect(transcript.rows[1]).toMatchObject({ calls: [{ status: 'completed', output: 'up' }, { status: 'completed', output: 'contents' }] });
  expect(transcript.rows.map(row => row.role)).toEqual(['user', 'tools', 'system']);
  // Whoever sees the group has seen the results in it, and none of them hides the failure.
  expect([...transcript.ends.values()]).toEqual(['5.0', '4.0']);

  // A later round can use the same call IDs.
  show([...messages, { id: '6.0', role: 'assistant', text: '' }, { id: '7.0', role: 'system', notice: true, text: 'Finish.' },
    { id: '8.0', role: 'user', text: 'Go on.' }, { id: '9.0', role: 'tool', callId: 'b', name: 'read', text: 'late' }]);
  expect(transcript.rows[1]).toMatchObject({ calls: [{ output: 'up' }, { status: 'outcome unknown', output: '' }] });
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

it('keeps live output and approvals with their original calls when the slots change order', () => {
  const transcript = new Transcript();
  const calls = ['read', 'bash'].map((name, i) => ({ name, id: String(i), arguments: '{}' }));
  const messages = [{ id: '1.0', role: 'assistant', text: '', calls }];
  const show = (liveTools: ConversationSnapshot['liveTools']) =>
    transcript.apply({ id: '1', status: 'running', messages, liveTools } as ConversationSnapshot);
  const read = { name: 'read', callId: '0', status: 'running', output: 'Contents' };
  const run = { name: 'bash', callId: '1', status: 'running', output: 'Started' };
  show([{ ...run, approval: { taskId: '7', park: 1, arguments: '{}' } }, read]);
  expect(transcript.rows[0]).toMatchObject({ calls: [{ output: 'Contents' }, { status: 'waiting for approval' }] });
  expect(transcript.live).toEqual([]);
  show([read, run, { ...run, name: 'ls', output: 'Unpaired' }]);
  expect(transcript.rows[0]).toMatchObject({ calls: [{ output: 'Contents' }, { status: 'running', output: 'Started' }] });
  expect(transcript.live).toMatchObject([{ calls: [{ name: 'ls', output: 'Unpaired' }] }]);
});

it('leaves changes of the plan out of the steps', () => {
  const transcript = new Transcript();
  const plan = (id: string) => ({ id, name: 'update_plan', arguments: '{}' }), bash = (id: string) => ({ id, name: 'bash', arguments: '{}' });
  const saved = (id: string, callId: string, name: string): ChatMessage => ({ id, role: 'tool', callId, name, text: 'ok' });
  transcript.apply({ id: '1', status: 'running', runId: '9', messages: [
    saved('1.0', 'z', 'update_plan'),
    { id: '2.0', role: 'assistant', text: 'I’ll look.', calls: [plan('a')] }, saved('3.0', 'a', 'update_plan'),
    { id: '4.0', role: 'assistant', text: '', calls: [bash('b'), plan('c'), bash('d')] },
    saved('5.0', 'b', 'bash'), saved('6.0', 'c', 'update_plan'), saved('7.0', 'd', 'bash')
  ], liveTools: [{ callId: 'e', name: 'update_plan', status: 'running', output: '' }] } as unknown as ConversationSnapshot);
  expect(transcript.rows.map(row => row.role)).toEqual(['assistant', 'tools']);
  expect(transcript.rows[1]).toMatchObject({ calls: [{ key: '4.0:0', status: 'completed' }, { key: '4.0:2', status: 'completed' }] });
  expect(transcript.live).toEqual([]);
  // A reply that ends with a change to the plan counts as read once its text has been on screen.
  const ended = new Transcript();
  ended.apply({ id: '1', status: 'idle', liveTools: [], messages: [
    { id: '1.0', role: 'assistant', text: '', calls: [bash('a')] }, saved('2.0', 'a', 'bash'),
    { id: '3.0', role: 'assistant', text: 'Done.', calls: [plan('b')] },
    { id: '4.0', role: 'system', text: 'Routine failed.', failed: true }, saved('5.0', 'b', 'update_plan')
  ] } as unknown as ConversationSnapshot);
  expect([...ended.ends].map(([row, id]) => [(row as { id: string }).id, id])).toEqual([['3.0', '5.0'], ['4.0', '4.0']]);
});
