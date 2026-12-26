import { fileURLToPath } from 'node:url';
import type { ChatMessage, ConversationSnapshot } from '@starbayhq/pilot-core/contracts';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, expect, it } from 'vitest';

let server: ViteDevServer;
let Transcript: typeof import('../src/lib/transcript.svelte.ts').Transcript;
beforeAll(async () => {
  server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, plugins: [svelte()],
    logLevel: 'error', appType: 'custom', server: { middlewareMode: true, ws: false, watch: null } });
  ({ Transcript } = await server.ssrLoadModule('/src/lib/transcript.svelte.ts') as typeof import('../src/lib/transcript.svelte.ts'));
});
afterAll(() => server.close());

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

  // A later round can use the same call IDs.
  show([...messages, { id: '6.0', role: 'user', text: 'Go on.' }, { id: '7.0', role: 'tool', callId: 'b', name: 'read', text: 'late' }]);
  expect(transcript.activity(calls[1])).toBeUndefined();
});
