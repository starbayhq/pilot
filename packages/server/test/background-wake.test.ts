import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRuntime, type ConversationSnapshot, type PilotRuntime } from '@starbayhq/pilot-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadWorkspaceLocations } from '../src/workspace-locations.ts';
import { workspaceTools } from './fixtures/workspace.ts';

vi.mock('node:timers/promises', async original => (await import('./fixtures/quick-polls.ts')).quickPolls(await original()));

const localTest = it.skipIf(!['linux', 'darwin'].includes(process.platform) || process.getuid?.() === 0);
const { open: openWorkspace, until, settled, start, run } = workspaceTools();
let dataDir: string, runtime: PilotRuntime;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'pilot-wake-'));
  // Pilot looks every two seconds whether a job has ended that a chat waits for.
  const { setTimeout } = globalThis;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms?: number) => setTimeout(callback, ms === 2000 ? 10 : ms)) as typeof setTimeout);
});
afterEach(async () => {
  vi.restoreAllMocks();
  try { await runtime?.close(); }
  finally { await rm(dataDir, { recursive: true, force: true, maxRetries: 5 }); }
});
async function open() {
  runtime = await openWorkspace(dataDir);
  if (!runtime.workspaceSettings!.enabled.length) await runtime.setWorkspaceSettings({ revision: 0, enabled: ['local'], defaultLocation: 'local' });
}
/** A command that ends once the test says so. */
const command = (then = 'true') => `while [ ! -e go ]; do sleep 0.01; done; ${then}`;
const finish = () => writeFile(join(dataDir, 'projects/pilot-scratch/go'), '');
const launch = async (chat: string, then?: string) =>
  JSON.parse(await run(chat, 'bash_background', { command: command(then), description: 'Build', wake: true })) as { id: string; wake: string };
const notices = (state: ConversationSnapshot) => state.messages.filter(message => message.text.startsWith('Background job')).map(message => message.text);
const waiting = () => readdir(join(dataDir, 'workspace-jobs/wakes'));

localTest('goes on once when a background job ends, also after a restart', async () => {
  await open();
  const { id: chat } = await runtime.create({ yolo: true });
  expect((await launch(chat, 'exit 3')).wake).toBe('This chat goes on when the job ends.');
  const { id: silent } = JSON.parse(await run(chat, 'bash_background', { command: 'true' }));
  await run(chat, 'background_jobs', { id: silent, wait: 5 });
  await runtime.close();
  await open();
  await finish();
  await until(chat, state => notices(state).length > 0 && state.status !== 'running');
  await expect.poll(waiting, { timeout: 5000 }).toEqual([]);
  const state = await settled(chat);
  expect(notices(state)).toEqual(['Background job “Build” failed with exit code 3.']);
  expect(state.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'Finished.' });
  await runtime.close();
  await open();
  expect(notices(await settled(chat))).toHaveLength(1);
});

localTest('leaves a chat alone that has seen the result, or that the owner stopped or archived', async () => {
  await open();
  const [reads, stopped, archived, free] = await Promise.all(Array.from({ length: 4 }, async () => (await runtime.create({ yolo: true })).id));
  const { id } = await launch(reads);
  for (const chat of [stopped, archived, free]) await launch(chat);
  await start(stopped, 'bash', { command: 'exec sleep 30' });
  await until(stopped, state => state.liveTools.some(tool => tool.name === 'bash'));
  await runtime.stop(stopped);
  await settled(stopped);
  await runtime.configure(archived, { archived: true });
  await start(reads, 'background_jobs', { id, wait: 20 });
  await until(reads, state => state.liveTools.some(tool => tool.name === 'background_jobs'));
  await finish();
  await until(free, state => notices(state).length > 0 && state.status !== 'running');
  await expect.poll(waiting, { timeout: 5000 }).toEqual([]);
  for (const chat of [reads, stopped, archived]) expect(notices(await settled(chat))).toEqual([]);
});

localTest('goes on with a job that waited for a background command', async () => {
  const check = 'test -e built';
  const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
  const replies = [call('bash_background', { command: command('touch built'), wake: true }), fauxAssistantMessage('The build runs.'), call('bash', { command: check }), fauxAssistantMessage('Built.')];
  runtime = await createRuntime({ dataDir, mockResponse: () => replies.shift() ?? fauxAssistantMessage('Nothing more to do.') },
    () => loadWorkspaceLocations({ dataDir, enabledExtensions: ['pilot.bash'] }));
  await runtime.setWorkspaceSettings({ revision: 0, enabled: ['local'], defaultLocation: 'local' });
  const { id } = await runtime.create();
  const state = async (result: string) => {
    for await (const state of runtime.watch(id, AbortSignal.timeout(20_000))) if (state.status !== 'running' && state.job?.result === result) return state;
  };
  await runtime.submit(id, 'Build it.', 'one', { job: { check, minutes: 60, trusted: true } });
  expect((await state('waiting'))!.messages.at(-1)).toMatchObject({ text: 'The build runs.' });
  await finish();
  const done = (await state('passed'))!;
  expect(done.messages.at(-1)).toMatchObject({ text: 'Built.' });
  expect(done.messages.filter(message => message.role === 'system').map(message => message.text)).toEqual([expect.stringMatching(/^Background job succeeded\.$/)]);
});
