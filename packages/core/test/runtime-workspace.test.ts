import { expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { AgentDoc, Harness, defineExtension, defineTool, section, type ConversationId, type TaskId } from '@earendil-works/pi-durable';
import { lastMessage, waitForAbort } from '../../../tests/faux.ts';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { parseToolCallArguments } from '@earendil-works/pi-ai/utils/json-parse';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { obj, str } from '@earendil-works/pi-schema';
import type { GuardedTool, RuntimeOptions, WorkspaceLocations } from '../src/index.ts';
import { Chat } from '../src/chat.ts';
import { manualClock } from '../../../tests/manual-clock.ts';
import { webArtifactsExtension } from '../src/web-artifacts.ts';
import {
  approval, betweenRuns, decide, follow, inputText, morningRoutine, onceIn, routineAlarm, runScript, running, runtimeFixture,
  settled, switchingFixture, until, workspaceTool
} from './runtime-fixture.ts';

const { open, roots } = runtimeFixture({ delegationEnabled: false });

it('offers delegation and gated project actions only to direct model calls', async () => {
  const { extension, agent, workspaceApproval } = workspaceTool();
  const inspect = defineExtension({ name: 'test.inspect', tools: [defineTool({
    name: 'inspect_tools', description: 'List the tools a script can call.', parameters: obj({}),
    async execute(_args, api, ctx) {
      const agent = await api.agent(ctx);
      return { output: [{ type: 'text', text: JSON.stringify(agent.callable.map(tool => tool.name)) }] };
    }
  })] });
  const runtime = await open({
    extensions: [extension, inspect], workspaceApproval, delegationEnabled: true,
    agent: { ...agent },
    mockResponse: ctx => {
      if (lastMessage(ctx)?.role === 'toolResult') return fauxAssistantMessage('Done.');
      expect(getCurrentTools(ctx.messages).map(tool => tool.name)).toEqual(expect.arrayContaining(['bash', 'delegate']));
      return fauxAssistantMessage(fauxToolCall('inspect_tools', {}), { stopReason: 'toolUse' });
    }
  });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Inspect tools.', 'inspect');
  const output = (await settled(runtime, id)).messages.find(msg => msg.role === 'tool')?.text ?? '';
  expect(JSON.parse(output)).toContain('inspect_tools');
  expect(JSON.parse(output)).not.toContain('bash');
  expect(JSON.parse(output)).not.toContain('delegate');
});

it('requires a decision per workspace command and skips it only for the authorized chat and scope', async () => {
  let calls = 0;
  const extension = defineExtension({ name: 'test.workspace', tools: [defineTool({
    name: 'bash', description: 'Run a command in the test workspace.', parameters: obj({}),
    replay: 'unsafe',
    async execute() { calls++; return {}; }
  })] });
  const options: Partial<RuntimeOptions> = {
    extensions: [extension],
    agent: { model: 'faux/faux-1', instructions: '' },
    workspaceApproval: { scope: 'workspace-a', extensions: [extension.name] },
    mockResponse: ctx => lastMessage(ctx)?.role === 'toolResult' ? fauxAssistantMessage('Done.')
      : fauxAssistantMessage(fauxToolCall('bash', {}), { stopReason: 'toolUse' })
  };
  let runtime = await open(options);
  const { id } = await runtime.create();
  const other = (await runtime.create({ yolo: true })).id;
  await runtime.submit(id, 'Run a command.', 'ask');
  const request = await approval(runtime, id);
  expect(request.park).toBe(1);
  expect(calls).toBe(0);
  await expect(runtime.approveWorkspace(other, request.taskId, true, request.park)).rejects
    .toMatchObject({ status: 409, message: 'This workspace action is no longer awaiting approval.' });
  // Only the park shown on the approval card can be decided.
  for (const park of [0, 2]) {
    await expect(runtime.approveWorkspace(id, request.taskId, true, park)).rejects
      .toMatchObject({ status: 409, message: 'This workspace request changed. Review the current request.' });
  }
  await expect(runtime.configure(id, { yolo: true })).rejects.toMatchObject({ status: 409 });
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  expect(await approval(runtime, id)).toEqual(request);
  expect(calls).toBe(0);
  const approve = () => runtime.approveWorkspace(id, request.taskId, true, request.park);
  const attempts = await Promise.allSettled([approve(), approve()]);
  expect(attempts.filter(result => result.status === 'rejected')).toMatchObject([{ reason: { status: 409 } }]);
  expect((await settled(runtime, id)).status).toBe('idle');
  expect(calls).toBe(1);

  await runtime.submit(id, 'Run another command.', 'deny');
  await decide(runtime, id, false);
  expect((await settled(runtime, id)).messages.findLast(msg => msg.role === 'tool')).toMatchObject({ failed: true });
  expect(calls).toBe(1);

  await runtime.submit(other, 'Run a command.', 'yolo');
  await settled(runtime, other);
  expect(calls).toBe(2);
  expect((await runtime.get(other)).yolo).toBe(true);
  await runtime.close();

  const reopened = await open({ ...options, dataDir: roots[0], workspaceApproval: { ...options.workspaceApproval!, scope: 'workspace-b' } });
  expect((await reopened.get(other)).yolo).toBeUndefined();
  await reopened.submit(other, 'Run in the replacement workspace.', 'new-scope');
  await decide(reopened, other, false);
  await settled(reopened, other);
  expect(calls).toBe(2);
}, 15_000);

it.each(['user', 'extension'])('keeps the shared deadline when a tool ends the turn ahead of a queued %s input', async source => {
  const clock = manualClock();
  let next: string | undefined;
  const extension = defineExtension({ name: 'test.end', tools: [defineTool({
    name: 'finish', description: 'End the turn.', parameters: obj({}), replay: 'unsafe',
    async execute(_args, api, ctx) {
      if (source === 'extension') {
        const conv = await api.conversation(api.conversationId, ctx);
        next = String((await conv!.submit({ type: 'input', content: 'Write', whenBusy: 'followUp' }, ctx)).id);
      }
      return { control: { terminate: true } };
    }
  })] });
  const runtime = await open({
    extensions: [extension], workspaceApproval: { scope: 'a', extensions: [extension.name] }, clock, runTimeoutMs: 60_000,
    mockResponse: ctx => inputText(ctx.messages.findLast(msg => msg.role === 'user')) === 'Finish'
      ? fauxAssistantMessage(fauxToolCall('finish', {}), { stopReason: 'toolUse' })
      : fauxAssistantMessage('Writing. '.repeat(2000))
  });
  const { id } = await runtime.create();
  const first = await runtime.submit(id, 'Finish', 'one');
  const request = await approval(runtime, id);
  if (source === 'user') next = (await runtime.submit(id, 'Write', 'two', { steerId: first.id })).id;
  await clock.advance(120_000);
  await runtime.approveWorkspace(id, request.taskId, true, request.park);
  await until(runtime, id, 'new run', s => next && s.steering?.inputId === next ? s.partial || undefined : undefined);
  await clock.advance(120_000);
  expect(await runtime.get(id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
});

it('times out a Pi follow-up even when a prompt section blocks before generation', async () => {
  const clock = manualClock();
  const blocked = Promise.withResolvers<void>();
  let queued = false;
  const extension = defineExtension({ name: 'test.next', tools: [defineTool({
    name: 'next', description: 'Request a follow-up.', parameters: obj({}), replay: 'unsafe',
    async execute(_args, api, ctx) {
      const conv = await api.conversation(api.conversationId, ctx);
      await conv!.submit({ type: 'input', content: 'Continue', whenBusy: 'steer' }, ctx);
      queued = true;
      return { control: { terminate: true } };
    }
  })], sections: [section('slow', async (_input, ctx) => {
    if (!queued) return;
    blocked.resolve();
    await waitForAbort(ctx.abortSignal);
  })] });
  const runtime = await open({ extensions: [extension], clock, runTimeoutMs: 60_000,
    mockResponse: () => fauxAssistantMessage(fauxToolCall('next', {}), { stopReason: 'toolUse' }) });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Start', 'first');
  await blocked.promise;
  await clock.advance(120_000);
  expect(await runtime.get(id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
});

it('pauses the run deadline while a workspace action waits for the user, also across a restart', async () => {
  const { extension, agent, calls, workspaceApproval } = workspaceTool();
  const clock = manualClock();
  const options: Partial<RuntimeOptions> = {
    extensions: [extension], agent: agent, workspaceApproval, clock, runTimeoutMs: 60_000, mockResponse: runScript
  };
  let runtime = await open(options);
  const { id } = await runtime.create();
  const status = async () => (await runtime.get(id)).status;
  // The deadline passes while the call waits, and its check leaves the call waiting.
  await runtime.submit(id, 'quick', 'quick');
  const quick = await approval(runtime, id);
  await clock.advance(120_000);
  expect(await runtime.get(id)).toMatchObject({ status: 'running', liveTools: [{ approval: { taskId: quick.taskId } }] });
  await runtime.approveWorkspace(id, quick.taskId, true, quick.park);
  expect((await settled(runtime, id)).status).toBe('idle');
  // After the decision, the run has the time it had left when it asked, and then the deadline stops it.
  await runtime.submit(id, 'slow', 'slow');
  const slow = await approval(runtime, id);
  await clock.advance(30_000);
  await runtime.approveWorkspace(id, slow.taskId, true, slow.park);
  const approved = await running(runtime, id);
  expect(approved.startedAt).toBeUndefined(); // It would count the wait.
  await clock.advance(59_000);
  expect(await status()).toBe('running');
  await clock.advance(1_000);
  expect(await runtime.get(id)).toMatchObject({ status: 'failed', error: 'time limit reached' });
  // The time Pilot was down counts as waiting.
  await runtime.submit(id, 'restart', 'restart');
  const parked = await approval(runtime, id);
  const previousRun = (await runtime.get(id)).runId!;
  await runtime.close();
  await clock.advance(120_000);
  runtime = await open({ ...options, dataDir: roots[0] });
  expect(await runtime.get(id)).toMatchObject({ status: 'running', liveTools: [{ approval: { taskId: parked.taskId } }] });
  await runtime.approveWorkspace(id, parked.taskId, true, parked.park);
  expect((await settled(runtime, id)).status).toBe('idle');
  // Stop ends a call that waits for the user.
  await runtime.submit(id, 'stop', 'stop');
  const stopped = await approval(runtime, id);
  const currentRun = (await runtime.get(id)).runId!;
  expect(currentRun).toBeTruthy();
  expect(currentRun).not.toBe(previousRun);
  await runtime.stop(id, previousRun);
  expect(await runtime.get(id)).toMatchObject({ status: 'running', runId: currentRun, liveTools: [{ approval: stopped }] });
  await runtime.stop(id, currentRun);
  expect(await status()).toBe('stopped');
  await expect(runtime.approveWorkspace(id, stopped.taskId, true, stopped.park)).rejects.toMatchObject({ status: 409 });
  expect(calls).toEqual(['quick', 'slow', 'restart']);
}, 15_000);

it('leaves a run that waits for a workspace decision out of the concurrent run limit', async () => {
  const { extension, agent, calls, workspaceApproval } = workspaceTool();
  const runtime = await open({
    maxConcurrentRuns: 1, clock: manualClock(), extensions: [extension], agent: agent, workspaceApproval, mockResponse: runScript
  });
  const waiting = (await runtime.create()).id;
  // The YOLO chat's command runs until it is stopped, so that chat holds the only run slot.
  const busy = (await runtime.create({ yolo: true })).id;
  const third = (await runtime.create()).id;
  await runtime.submit(waiting, 'pwd', 'pwd');
  const request = await approval(runtime, waiting);
  await runtime.submit(busy, 'slow', 'slow');
  await running(runtime, busy);
  await expect(runtime.submit(third, 'hello', 'hello')).rejects.toMatchObject({ status: 429 });
  await runtime.stop(busy);
  await runtime.approveWorkspace(waiting, request.taskId, true, request.park);
  expect((await settled(runtime, waiting)).status).toBe('idle');
  expect(calls).toEqual(['slow', 'pwd']);
}, 15_000);

it('shows hidden and direction-changing characters as escapes and keeps reviewed arguments out of the result', async () => {
  const { extension, agent, details, workspaceApproval } = workspaceTool();
  const runtime = await open({ extensions: [extension], agent: agent, workspaceApproval, mockResponse: runScript });
  const { id } = await runtime.create();
  const hidden = [0x202e, 0x2066, 0x2069, 0x200b, 0xa0, 0x2028, 0x3000, 0xfeff, 0x85, 0x7f];
  const command = `npm test ${String.fromCharCode(...hidden)}# cleanup`;
  await runtime.submit(id, command, 'hidden');
  const request = await approval(runtime, id);
  expect(request.hiddenCharacters).toBe(true);
  expect(JSON.parse(request.arguments)).toEqual({ command });
  expect(request.arguments).toMatch(/^[\x20-\x7e\n]*$/);
  for (const code of hidden) expect(request.arguments).toContain('\\' + 'u' + code.toString(16).padStart(4, '0'));
  await runtime.approveWorkspace(id, request.taskId, false, request.park);
  await settled(runtime, id);
  await runtime.submit(id, 'git status', 'plain');
  const plain = await approval(runtime, id);
  expect(plain).toEqual({ taskId: plain.taskId, park: 1, arguments: JSON.stringify({ command: 'git status' }, null, 2) });
  await runtime.approveWorkspace(id, plain.taskId, true, plain.park);
  await settled(runtime, id);
  expect(details).toEqual([{}, {}]);
}, 15_000);

it('updates an idle chat stream when its SSH binding disappears and releases the binding subscription', async () => {
  const { extension, agent, workspaceApproval } = workspaceTool();
  const observers = new Set<() => void>();
  const binding = { ...workspaceApproval, projects: [{ id: 'app', directory: '/app', scope: 'ssh-app' }] };
  let online = true;
  const locations: WorkspaceLocations = {
    settings: () => ({ revision: 1, enabled: ['ssh'], defaultLocation: 'ssh', locations: [{ id: 'ssh' }] }),
    binding: id => id === 'ssh' && online ? binding : undefined,
    save: async () => { throw new Error('Unexpected settings write.'); },
    subscribe(notify) { observers.add(notify); return () => { observers.delete(notify); }; }
  };
  const options = { extensions: [extension], agent: agent, workspaceApproval: { ...workspaceApproval, locations } };
  const runtime = await open(options);
  const { id } = await runtime.create({ location: 'ssh', project: 'app' });
  const stream = follow(runtime, id);
  try {
    const first = await stream.until('original binding', state => state);
    expect(first.workspaceUnavailable).toBeUndefined();
    online = false;
    for (const notify of observers) notify();
    expect(await stream.until('connection loss', state => state.workspaceUnavailable && state))
      .toMatchObject({ status: 'idle', location: 'ssh', project: 'app', messages: [] });
    online = true;
    for (const notify of observers) notify();
    expect(await stream.until('connection recovery', state => state.workspaceUnavailable ? undefined : state)).toMatchObject({ location: 'ssh', project: 'app' });
  } finally { await stream.close(); }
  await runtime.close();
  expect(observers.size).toBe(0);
  locations.settings = () => { throw new Error('Startup settings failure.'); };
  await expect(open(options)).rejects.toThrow('Startup settings failure');
  expect(observers.size).toBe(0);
});

it.each(['live', 'restart'])('cancels a pending approval and queued input on workspace disable (%s)', async mode => {
  using opening = vi.spyOn(Harness, 'open');
  const { extension, agent, calls, workspaceApproval } = workspaceTool();
  let configured = true;
  const locations: WorkspaceLocations = {
    settings: () => ({ revision: 1, enabled: configured ? ['docker'] : [], defaultLocation: configured ? 'docker' : null,
      locations: configured ? [{ id: 'docker' }] : [{ id: 'local' }, { id: 'ssh' }] }),
    binding: id => configured && id === 'docker' ? workspaceApproval : undefined,
    save: async () => { configured = false; return locations.settings(); }
  };
  const options = { extensions: [extension], agent, mockResponse: runScript, workspaceApproval: { ...workspaceApproval, locations } };
  let runtime = await open(options);
  const { id } = await runtime.create({ location: 'docker' });
  const { id: steerId } = await runtime.submit(id, 'pwd', 'before-restart');
  const pending = await approval(runtime, id);
  await runtime.submit(id, 'Then ls.', 'steer', { steerId });
  const harness: Harness = await opening.mock.results[0].value;
  const chat = (await harness.conversation(Number(id) as ConversationId, BACKGROUND_CONTEXT))!;
  await chat.submit({ type: 'input', content: 'Discard', whenBusy: 'followUp' }, BACKGROUND_CONTEXT);
  if (mode === 'restart') {
    await runtime.close();
    // The operator removed the Docker stanza after disabling it but before Pilot cancelled the parked call.
    configured = false;
    runtime = await open({ ...options, dataDir: roots[0] });
  } else {
    // Background compaction can place a queued input as soon as the task ends.
    const task = Number((await runtime.get(id)).runId) as TaskId;
    const write = harness.waitForTask(task, BACKGROUND_CONTEXT)
      .then(() => chat.submit({ type: 'write', entry: { kind: 'test.summary', model: [] } }, BACKGROUND_CONTEXT));
    await Promise.all([write, runtime.setWorkspaceSettings({ revision: 1, enabled: [], defaultLocation: null })]);
  }
  expect((await runtime.activity()).waiting).toEqual([]);
  await expect(runtime.approveWorkspace(id, pending.taskId, true, pending.park)).rejects.toMatchObject({ status: 409 });
  const result = await settled(runtime, id);
  expect(result.messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['pwd']);
  expect(result).toMatchObject({ location: 'docker', workspaceUnavailable: true, status: 'stopped', undelivered: [{ text: 'Then ls.', earlier: true }] });
  expect(calls).toEqual([]);
});

it('keeps a stale workspace approval decidable and asks again before it runs under a new workspace', async () => {
  const { extension, agent, calls, workspaceApproval } = workspaceTool();
  const options: Partial<RuntimeOptions> = { extensions: [extension], agent: agent, workspaceApproval, clock: manualClock(), mockResponse: runScript };
  let runtime = await open(options);
  const ids: string[] = [];
  for (const name of ['denied', 'approved', 'ungranted', 'offline']) {
    const { id } = await runtime.create();
    await runtime.submit(id, 'pwd', name);
    await approval(runtime, id);
    ids.push(id);
  }
  const [denied, approved, ungranted, offline] = ids;
  await runtime.close();
  const moved = { ...options, dataDir: roots[0], workspaceApproval: { ...workspaceApproval, scope: 'b' } };
  runtime = await open(moved);
  const old = await approval(runtime, denied);
  expect(old).toMatchObject({ stale: true, arguments: JSON.stringify({ command: 'pwd' }, null, 2) });
  await runtime.approveWorkspace(denied, old.taskId, false, old.park);
  const tool = async (id: string) => (await settled(runtime, id)).messages.findLast(message => message.role === 'tool');
  expect(await tool(denied)).toMatchObject({ failed: true, text: expect.stringContaining('denied') });
  const stale = await approval(runtime, approved);
  await runtime.approveWorkspace(approved, stale.taskId, true, stale.park);
  const fresh = await approval(runtime, approved, request => !request.stale);
  expect([fresh.taskId, fresh.park]).toEqual([stale.taskId, stale.park + 1]);
  await expect(runtime.approveWorkspace(approved, stale.taskId, true, stale.park)).rejects
    .toMatchObject({ status: 409, message: 'This workspace request changed. Review the current request.' });
  expect(calls).toEqual([]);
  await runtime.approveWorkspace(approved, fresh.taskId, true, fresh.park);
  expect((await settled(runtime, approved)).status).toBe('idle');
  expect(calls).toEqual(['pwd']);
  await runtime.close();
  // A host that disabled the tool fails the call when it is approved.
  runtime = await open({ ...moved, extensions: [], agent: agent });
  const lost = await approval(runtime, ungranted);
  expect(lost.stale).toBe(true);
  await runtime.approveWorkspace(ungranted, lost.taskId, true, lost.park);
  expect(await tool(ungranted)).toMatchObject({ failed: true });
  await runtime.close();
  // Without an isolated project, the call can still be decided.
  runtime = await open({ dataDir: roots[0], agent: { ...agent }, clock: options.clock, mockResponse: runScript });
  const orphan = await approval(runtime, offline);
  expect(orphan.stale).toBe(true);
  await runtime.approveWorkspace(offline, orphan.taskId, false, orphan.park);
  expect(await tool(offline)).toMatchObject({ failed: true });
  expect(calls).toEqual(['pwd']);
}, 15_000);

it('asks again on a key of its own when the workspace changes back to one it already asked under', async () => {
  const { extension, agent, calls, workspaceApproval } = workspaceTool();
  const options: Partial<RuntimeOptions> = { extensions: [extension], agent: agent, workspaceApproval, clock: manualClock(), mockResponse: runScript };
  let runtime = await open(options);
  const approved = (await runtime.create()).id;
  const denied = (await runtime.create()).id;
  for (const id of [approved, denied]) {
    await runtime.submit(id, 'pwd', id);
    await approval(runtime, id);
  }
  // Workspace a, then b, then a again: each stale approval makes the call ask under the current workspace.
  for (const scope of ['b', 'a']) {
    await runtime.close();
    runtime = await open({ ...options, dataDir: roots[0], workspaceApproval: { ...workspaceApproval, scope } });
    for (const id of [approved, denied]) {
      const stale = await approval(runtime, id);
      expect(stale.stale).toBe(true);
      await runtime.approveWorkspace(id, stale.taskId, true, stale.park);
      expect((await approval(runtime, id, request => !request.stale)).taskId).toBe(stale.taskId);
    }
  }
  expect(calls).toEqual([]);
  await decide(runtime, approved, true);
  expect((await settled(runtime, approved)).status).toBe('idle');
  await decide(runtime, denied, false);
  expect((await settled(runtime, denied)).messages.findLast(message => message.role === 'tool'))
    .toMatchObject({ failed: true, text: expect.stringContaining('denied') });
  expect(calls).toEqual(['pwd']);
}, 15_000);

it.each(['schema', 'JSON'])('keeps a rejected publish document out of %s diagnostics and history', async reason => {
  const marker = 'REJECTED_DOCUMENT_MARKER';
  const details = reason === 'schema' ? 'revises' : 'JSON';
  const request = JSON.stringify({ title: 'Bad', html: `<p>${marker}</p>`, revises: 'v1' });
  const parsed = parseToolCallArguments(reason === 'schema' ? request : request.slice(0, -1));
  let seen = '';
  const runtime = await open({
    extensions: [webArtifactsExtension],
    agent: { model: 'faux/faux-1', instructions: '' },
    mockResponse: ctx => {
      const result = lastMessage(ctx);
      if (result?.role !== 'toolResult') {
        return fauxAssistantMessage({ ...fauxToolCall('publish_web_artifact', {}), ...parsed }, { stopReason: 'toolUse' });
      }
      seen = contentText(result.content);
      return fauxAssistantMessage('Done.');
    }
  });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Publish it.', 'bad');
  const state = await settled(runtime, id);
  expect(seen).toContain(details);
  expect(seen).not.toContain(marker);
  expect(state.messages.find(message => message.name === 'publish_web_artifact')).toMatchObject({ failed: true, text: expect.stringContaining(details) });
  expect(JSON.stringify(state)).not.toContain(marker);
  expect(JSON.stringify(await runtime.history(id, Number.MAX_SAFE_INTEGER))).not.toContain(marker);
});

it('runs a workspace read or search without approval and accepts YOLO only with an available workspace', async () => {
  const { extension, agent, calls, workspaceApproval } = workspaceTool();
  const runtime = await open({ extensions: [extension], agent: agent, workspaceApproval, mockResponse: runScript });
  const { id } = await runtime.create();
  await runtime.submit(id, 'read notes.txt', 'read');
  expect((await settled(runtime, id)).messages.find(message => message.name === 'read')).toMatchObject({ failed: false, text: 'contents' });
  await runtime.submit(id, 'grep', 'grep');
  await settled(runtime, id);
  expect(calls).toEqual(['read notes.txt', 'grep undefined']);
  const noWorkspace = await open();
  await expect(noWorkspace.create({ yolo: true })).rejects.toMatchObject({ status: 400 });
  expect((await runtime.configure(id, { yolo: true })).yolo).toBe(true);
}, 15_000);

it('asks before a workspace read or search opens a hidden path unless YOLO covers the workspace', async () => {
  const { extension, agent, calls, workspaceApproval } = workspaceTool();
  const runtime = await open({ extensions: [extension], agent, workspaceApproval, mockResponse: runScript });
  const { id } = await runtime.create();
  await runtime.submit(id, 'read .env', 'denied');
  const request = await approval(runtime, id);
  expect(JSON.parse(request.arguments)).toEqual({ path: '.env' });
  expect(request.external).toBeUndefined();
  await decide(runtime, id, false);
  expect((await settled(runtime, id)).messages.findLast(message => message.role === 'tool'))
    .toMatchObject({ failed: true, text: expect.stringContaining('denied') });
  for (const call of ['read config/.secrets/key.pem', 'read /srv/project/.git/config', 'grep src/../.ssh/id_ed25519']) {
    await runtime.submit(id, call, call);
    await decide(runtime, id, true);
    await settled(runtime, id);
    expect(calls.splice(0)).toEqual([call]);
  }
  await runtime.configure(id, { yolo: true });
  await runtime.submit(id, 'read .env', 'yolo');
  await settled(runtime, id);
  expect(calls).toEqual(['read .env']);
}, 15_000);

it('ignores hidden directories above the project when it decides whether a read needs approval', async () => {
  const { extension, agent, calls } = workspaceTool();
  const directory = '/home/user/.worktrees/project';
  const binding = { scope: 'local', projects: [{ id: 'app', directory, scope: 'app-scope' }] };
  const { locations } = switchingFixture().options.workspaceApproval;
  const runtime = await open({ extensions: [extension], agent, mockResponse: runScript,
    workspaceApproval: { ...binding, extensions: [extension.name], locations: { ...locations, binding: () => binding } } });
  const { id } = await runtime.create({ location: 'local', project: 'app', yolo: false });
  for (const path of ['notes.txt', directory + '/notes.txt']) {
    await runtime.submit(id, 'read ' + path, path);
    await settled(runtime, id);
  }
  expect(calls).toHaveLength(2);
  await runtime.submit(id, `read ${directory}/.env`, 'hidden');
  await decide(runtime, id, false);
  await settled(runtime, id);
  expect(calls).toHaveLength(2);
}, 15_000);

it('asks before a read leaves a project on this machine, and lets YOLO cover it', async () => {
  const { extension, agent, calls } = workspaceTool();
  const directory = '/home/user/app';
  const binding = { scope: 'local', projects: [{ id: 'app', directory, scope: 'app-scope' }] };
  const { locations } = switchingFixture().options.workspaceApproval;
  const runtime = await open({ extensions: [extension], agent, mockResponse: runScript,
    workspaceApproval: { ...binding, extensions: [extension.name], locations: { ...locations, binding: () => binding } } });
  const { id } = await runtime.create({ location: 'local', project: 'app', yolo: false });
  // A sibling folder that only starts with the project's name is outside too.
  for (const path of ['/home/user/other/notes.txt', '../app-2/notes.txt', '..']) {
    await runtime.submit(id, 'read ' + path, path);
    expect(await approval(runtime, id)).toMatchObject({ outsideProject: true, workspaceName: expect.stringContaining('app') });
    await decide(runtime, id, false);
    await settled(runtime, id);
  }
  expect(calls).toEqual([]);
  await runtime.submit(id, 'read .env', 'hidden');
  expect((await approval(runtime, id)).outsideProject).toBeUndefined();
  await decide(runtime, id, false);
  await settled(runtime, id);
  await runtime.configure(id, { yolo: true });
  await runtime.submit(id, 'read /home/user/other/notes.txt', 'yolo');
  await settled(runtime, id);
  expect(calls).toEqual(['read /home/user/other/notes.txt']);

  // No file tool on an SSH machine can follow such a path, so there is nothing to approve.
  const ssh = await runtime.create({ location: 'ssh', project: 'app', yolo: false });
  await runtime.submit(ssh.id, 'read ../notes.txt', 'ssh');
  await settled(runtime, ssh.id);
  expect(calls).toHaveLength(2);
}, 15_000);

/** A tool that acts outside the project, as an MCP server's tools do. */
function externalTool(scope = 'server-a') {
  const { extension, agent, workspaceApproval } = workspaceTool();
  const sent: string[] = [];
  const tool: GuardedTool = {
    ...defineTool({ name: 'send', description: 'Send a message.', parameters: obj({ text: str() }), replay: 'unsafe',
      async execute({ text }) { sent.push(text); return {}; } }),
    approval: { scope }
  };
  const options: Partial<RuntimeOptions> = {
    extensions: [extension, { name: 'mcp.test', tools: [tool] }], agent, workspaceApproval,
    mockResponse: ctx => {
      if (lastMessage(ctx)?.role === 'toolResult') return fauxAssistantMessage('Done.');
      const text = inputText(ctx.messages.findLast(message => message.role === 'user'));
      const delegates = getCurrentTools(ctx.messages).some(({ name }) => name === 'delegate');
      return fauxAssistantMessage(delegates ? fauxToolCall('delegate', { task: text }) : fauxToolCall('send', { text }), { stopReason: 'toolUse' });
    }
  };
  return { options, sent };
}

it('asks before every external action, also with YOLO, in a worker and in a scheduled run', async () => {
  const start = Date.parse('2027-01-01T00:00Z');
  using now = vi.spyOn(Date, 'now').mockReturnValue(start);
  const { options, sent } = externalTool();
  let runtime = await open(options);
  const { id } = await runtime.create({ yolo: true });
  await runtime.submit(id, 'direct', 'direct');
  expect(await approval(runtime, id)).toMatchObject({ external: true });
  await decide(runtime, id, false);
  expect((await settled(runtime, id)).messages.findLast(message => message.role === 'tool'))
    .toMatchObject({ failed: true, text: expect.stringContaining('The user denied this action.') });
  await runtime.routines.create(id, { name: 'Due', prompt: 'scheduled', schedule: onceIn(60_000) });
  await runtime.close();
  now.mockReturnValue(start + 60_000);
  runtime = await open({ ...options, dataDir: roots[0] });
  await approval(runtime, id);
  expect((await runtime.routines.list(id))[0].lastRun).toMatchObject({ status: 'waiting' });
  expect(sent).toEqual([]);
  await decide(runtime, id, true);
  await settled(runtime, id);
  expect(sent).toEqual(['scheduled']);
  const [routine] = await runtime.routines.list(id);
  await runtime.routines.run(id, routine.id);
  await decide(runtime, id, false);
  await settled(runtime, id);
  expect((await runtime.routines.list(id))[0].lastRun).not.toHaveProperty('toolError');
  await runtime.close();

  runtime = await open({ ...options, dataDir: roots[0], delegationEnabled: true });
  await runtime.submit(id, 'delegated', 'delegated');
  const worker = await until(runtime, id, 'worker approval', state => state.delegations?.find(item => item.approvals?.length));
  const [{ approval: request }] = worker.approvals!;
  expect(request).toMatchObject({ external: true, arguments: JSON.stringify({ text: 'delegated' }, null, 2) });
  expect(sent).toEqual(['scheduled']);
  await runtime.approveWorkspace(worker.conversationId, request.taskId, true, request.park);
  await settled(runtime, worker.conversationId);
  expect(sent).toEqual(['scheduled', 'delegated']);
}, 20_000);

it('asks again when an external request waited while its server changed', async () => {
  const { options } = externalTool();
  let runtime = await open(options);
  const { id } = await runtime.create();
  await runtime.submit(id, 'moved', 'moved');
  await approval(runtime, id);
  await runtime.close();
  const moved = externalTool('server-b');
  runtime = await open({ ...moved.options, dataDir: roots[0] });
  const stale = await approval(runtime, id);
  expect(stale).toMatchObject({ external: true, stale: true });
  await runtime.approveWorkspace(id, stale.taskId, true, stale.park);
  const fresh = await approval(runtime, id, request => !request.stale);
  expect(moved.sent).toEqual([]);
  await runtime.approveWorkspace(id, fresh.taskId, true, fresh.park);
  await settled(runtime, id);
  expect(moved.sent).toEqual(['moved']);
}, 15_000);

it('pins the project to its directory identity and refuses stale tools after a restart', async () => {
  const { extension, calls } = workspaceTool();
  const options = {
    agent: { instructions: 'Develop.' }, delegationEnabled: true,
    extensions: [extension], mockResponse: runScript,
    workspaceApproval: { scope: 'development', extensions: [extension.name], projects: [
      { id: 'first', directory: '/src/first', scope: 'first-v1' }, { id: 'second', directory: '/src/second', scope: 'second-v1' }
    ] }
  };
  let runtime = await open(options);
  expect(runtime.agent.projects).toEqual(['first', 'second']);
  expect((await runtime.create()).project).toBe('first');
  const chat = await runtime.create({ project: 'second', yolo: true });
  await expect(runtime.configure(chat.id, { project: 'first' })).rejects.toMatchObject({ status: 409 });
  await expect(runtime.create({ project: 'third' })).rejects.toMatchObject({ status: 400 });
  await runtime.submit(chat.id, 'before', 'before');
  expect((await settled(runtime, chat.id)).yolo).toBe(true);
  expect(calls).toEqual(['before']);
  await runtime.close();
  options.workspaceApproval.projects[1].scope = 'replacement';
  runtime = await open({ ...options, dataDir: roots[0] });
  expect((await runtime.get(chat.id)).yolo).toBeUndefined();
  await runtime.submit(chat.id, 'after', 'after');
  expect((await settled(runtime, chat.id)).messages.findLast(m => m.role === 'tool')?.text).toContain('no current workspace binding');
  expect(calls).toEqual(['before']);
});

it('opens a user-named project on first use and replays a creation receipt without provisioning it again', async () => {
  const { extension } = workspaceTool();
  const projects = [{ id: 'source', directory: '/src', scope: 'legacy' }];
  const openProject = vi.fn(async (id: string) => { projects.push({ id, directory: '/projects/' + id, scope: id }); });
  const runtime = await open({
    agent: { instructions: '' },
    extensions: [extension], workspaceApproval: { scope: 'dev', extensions: [extension.name], projects, openProject }
  });
  expect(runtime.agent).toMatchObject({ canCreateProjects: true, projects: ['source'] });

  for (const project of ['', '../other', '/home/dev', 'folder/child', 'a'.repeat(65)]) {
    await expect(runtime.create({ project })).rejects.toMatchObject({ status: 400 });
  }
  await expect(runtime.create({ project: 'other', model: 'invalid' })).rejects.toMatchObject({ status: 400 });
  expect(openProject).not.toHaveBeenCalled();
  expect((await runtime.create()).project).toBe('pilot-scratch');
  const id = crypto.randomUUID();
  const input = { project: 'Discourse Dev' };
  const chat = await runtime.create(input, id);
  expect(chat.project).toBe(input.project);
  expect((await runtime.create(input)).project).toBe(input.project);
  expect(runtime.agent.projects).toContain(input.project);
  projects.pop(); // Simulate a later configuration in which the project is unavailable.
  expect((await runtime.create(input, id)).id).toBe(chat.id);
  await expect(runtime.create({ project: 'different' }, id)).rejects.toMatchObject({ status: 409 });
  expect(openProject.mock.calls).toEqual([['pilot-scratch'], ['Discourse Dev']]);
  const creating = Promise.withResolvers<void>(), continueCreation = Promise.withResolvers<void>();
  openProject.mockImplementationOnce(async name => {
    creating.resolve();
    await continueCreation.promise;
    projects.push({ id: name, directory: '/projects/' + name, scope: name });
  });
  const simultaneous = crypto.randomUUID();
  const first = runtime.create({ project: 'First' }, simultaneous);
  await creating.promise;
  try {
    await expect(runtime.create({ project: 'Second' }, simultaneous)).rejects.toMatchObject({ status: 409 });
  } finally { continueCreation.resolve(); }
  expect((await first).project).toBe('First');
  expect(openProject).not.toHaveBeenCalledWith('Second');
});

it('shows an idle parent the child approval required after revoking YOLO', async () => {
  const { extension, workspaceApproval, calls } = workspaceTool();
  const release = Promise.withResolvers<void>();
  const runtime = await open({
    extensions: [extension], workspaceApproval, delegationEnabled: true,
    mockResponse: async ctx => {
      if (lastMessage(ctx)?.role === 'toolResult') return fauxAssistantMessage('Done.');
      const parent = getCurrentTools(ctx.messages).some(tool => tool.name === 'delegate');
      if (!parent) await release.promise;
      return fauxAssistantMessage(parent ? fauxToolCall('delegate', { task: 'Check' }) : fauxToolCall('bash', { command: 'pwd' }), { stopReason: 'toolUse' });
    }
  });
  const { id } = await runtime.create({ yolo: true });
  const stream = follow(runtime, id);
  try {
    await runtime.submit(id, 'Delegate', 'launch');
    const child = await stream.until('idle parent', s => s.status === 'idle' ? s.delegations?.[0] : undefined);
    expect((await runtime.get(child.conversationId)).yolo).toBe(true);
    await runtime.configure(id, { yolo: false });
    release.resolve();
    const request = await stream.until('child approval', s => s.delegations?.[0]?.approvals?.[0]?.approval);
    await runtime.approveWorkspace(child.conversationId, request.taskId, false, request.park);
    const result = await stream.until('finished child', s => s.delegations?.[0]?.status === 'completed' ? s.delegations[0] : undefined);
    expect(result.approvals).toBeUndefined();
    expect(calls).toEqual([]);
  } finally { release.resolve(); await stream.close(); }
});

it('lists a chat as active while it or its specialist runs and reads no other chat', async () => {
  using opening = vi.spyOn(Harness, 'open');
  const { extension, workspaceApproval } = workspaceTool();
  const release = Promise.withResolvers<void>();
  const clock = manualClock();
  const runtime = await open({
    clock, extensions: [extension], workspaceApproval, delegationEnabled: true,
    mockResponse: async (ctx, options) => {
      if (lastMessage(ctx)?.role === 'toolResult') return fauxAssistantMessage('Done.');
      const task = inputText(ctx.messages.findLast(message => message.role === 'user'));
      if (task === 'Delegate') return fauxAssistantMessage(fauxToolCall('delegate', { task: 'Check' }), { stopReason: 'toolUse' });
      if (task === 'Private') await waitForAbort(options?.signal);
      await release.promise;
      return task === 'Check' ? fauxAssistantMessage(fauxToolCall('bash', { command: 'pwd' }), { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
    }
  });
  const harness: Harness = await opening.mock.results[0].value;
  const idle = await runtime.create({ title: 'Idle' });
  const parent = await runtime.create({ title: 'Parent' });
  const plain = await runtime.create({ title: 'Plain', location: 'none' });
  const ids = async () => {
    const { waiting, asking, running } = await runtime.activity();
    return { waiting: waiting.map(row => row.title), asking: asking.map(row => row.title), running: running.map(row => row.title).sort() };
  };
  const stream = follow(runtime, parent.id);
  try {
    expect(await ids()).toEqual({ waiting: [], asking: [], running: [] });
    await runtime.submit(parent.id, 'Delegate', 'launch');
    // The parent's own reply has ended. Its specialist still runs.
    await stream.until('idle parent', s => s.status === 'idle' && s.delegations?.[0]?.status === 'running' || undefined);
    await runtime.submit(plain.id, 'Wait', 'plain');
    const child = (await runtime.get(parent.id)).delegations![0];
    for (const id of [parent.id, child.conversationId, plain.id]) {
      const chat = Number(id) as ConversationId;
      expect((await harness.snapshot(AgentDoc, chat, BACKGROUND_CONTEXT))?.maxTurns).toBe(id === plain.id ? 50 : 200);
      expect((await harness.snapshot(Chat, chat, BACKGROUND_CONTEXT))?.deadline).toBe(clock.now() + (id === plain.id ? 1_200_000 : 2_400_000));
    }
    // A private Pi conversation belongs to no chat and gains no chat document.
    const other = await harness.createConversation({
      ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } }
    }, BACKGROUND_CONTEXT);
    await other.submit({ type: 'input', content: 'Private' }, BACKGROUND_CONTEXT);
    using snapshots = vi.spyOn(harness, 'snapshot');
    expect(await ids()).toEqual({ waiting: [], asking: [], running: ['Parent', 'Plain'] });
    expect(snapshots.mock.calls.some(call => call[1] === Number(idle.id))).toBe(false);
    expect(await harness.snapshot(Chat, other.id, BACKGROUND_CONTEXT)).toBeUndefined();
    release.resolve();
    const { assignmentId, conversationId } = await stream.until('child approval', s => s.delegations?.[0]?.approvals ? s.delegations[0] : undefined);
    await settled(runtime, plain.id);
    snapshots.mockClear();
    expect(await ids()).toEqual({ waiting: ['Parent'], asking: [], running: ['Parent'] });
    expect(snapshots.mock.calls.filter(([doc, id]) => Object.is(doc, Chat) && id === Number(parent.id))).toHaveLength(1);
    // An earlier version could mark the child without waking its supervisor.
    await harness.commit(async tx => { (await tx.doc(Chat, Number(parent.id) as ConversationId)).delegations![0].stopping = true; }, BACKGROUND_CONTEXT);
    await runtime.cancelDelegation(parent.id, conversationId, assignmentId);
    await stream.until('stopped child', s => s.delegations?.[0]?.status === 'stopped' || undefined);
    expect(await ids()).toEqual({ waiting: [], asking: [], running: [] });
    await other.abort(BACKGROUND_CONTEXT);
  } finally { release.resolve(); await stream.close(); }
});

it('keeps a worker and its approvals across short waits and restarts, then continues its transcript', async () => {
  const { extension, calls } = workspaceTool();
  const clock = manualClock();
  let handle = '';
  const options: Partial<RuntimeOptions> = {
    maxConcurrentRuns: 1, clock, workerTimeoutMs: 60_000,
    agent: { instructions: 'Develop.' }, delegationEnabled: true,
    extensions: [extension], workspaceApproval: { scope: 'development', extensions: [extension.name],
      projects: [{ id: 'source', directory: '/src', scope: 'source-1' }] },
    mockResponse: ctx => {
      const text = inputText(ctx.messages.findLast(m => m.role === 'user'));
      const last = lastMessage(ctx);
      const call = (name: string, args: Record<string, string | number>) =>
        fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
      if (last?.role === 'toolResult') {
        const result = contentText(last.content);
        if (last.toolName === 'delegate' && text === 'launch' && !last.isError) {
          handle = result.match(/Task (\d+)/)![1];
          return call('wait_delegate', { id: handle, seconds: 1 });
        }
        return fauxAssistantMessage(result || 'Done.');
      }
      if (text === 'launch') return call('delegate', { task: 'compile' });
      if (text === 'another') return call('delegate', { task: 'separate' });
      if (text === 'separate') return fauxAssistantMessage('Done.');
      if (text === 'collect') return call('wait_delegate', { id: handle, seconds: 60 });
      if (text === 'follow up') return call('continue_delegate', { id: handle, task: 'health check' });
      if (text === 'expire worker') return call('continue_delegate', { id: handle, task: 'slow' });
      if (text === 'inspect') return call('delegation_status', { id: handle });
      if (text === 'cancel worker') return call('cancel_delegate', { id: handle });
      return call('bash', { command: text });
    }
  };
  let runtime = await open(options);
  const stranger = await runtime.create();
  await runtime.submit(stranger.id, 'another', 'another');
  await until(runtime, stranger.id, 'unrelated task', s => s.status === 'idle' && s.delegations?.[0].status === 'completed' ? true : undefined);
  const parent = await runtime.create();
  await runtime.submit(parent.id, 'launch', 'launch');
  const timedWait = await settled(runtime, parent.id);
  expect(timedWait.messages.at(-1)?.text).toContain('waiting for approval');
  const worker = await runtime.get(handle);
  expect(worker.project).toBe('source');
  expect(timedWait.delegations?.[0]?.approvals).toStrictEqual([{ name: 'bash', approval: worker.liveTools[0].approval }]);
  await runtime.submit(stranger.id, 'inspect', 'inspect');
  expect((await settled(runtime, stranger.id)).messages.at(-1)?.text).toContain('from this chat');
  await runtime.close();

  runtime = await open({ ...options, dataDir: roots[0] });
  await runtime.submit(parent.id, 'collect', 'collect');
  await until(runtime, parent.id, 'waiting parent', s => s.liveTools.find(t => t.name === 'wait_delegate' && t.status === 'sleeping'));
  // Both the worker and its waiting parent are parked for human input.
  await runtime.submit(stranger.id, 'inspect', 'while-parent-waits');
  await settled(runtime, stranger.id);
  await decide(runtime, handle, true);
  const done = await settled(runtime, parent.id);
  expect(done.delegations?.[0]?.status).toBe('completed');
  expect(done.messages.at(-1)?.text).toContain('completed');
  // The reply that waited has the result, so the chat needs no line about it.
  expect(done.messages.filter(m => m.role === 'system')).toEqual([]);
  expect(calls).toEqual(['compile']);

  await runtime.configure(parent.id, { yolo: true });
  await runtime.submit(parent.id, 'follow up', 'continue');
  const next = await settled(runtime, parent.id);
  expect(next.delegations?.[0]?.conversationId).toBe(handle);
  expect((await runtime.get(handle)).yolo).toBe(true);
  await until(runtime, parent.id, 'worker completion', s => s.delegations?.[0]?.status === 'completed' ? true : undefined);
  expect(calls).toEqual(['compile', 'health check']);
  expect((await runtime.get(handle)).messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['compile', 'health check']);

  await runtime.configure(parent.id, { yolo: false });
  await runtime.submit(parent.id, 'follow up', 'another-assignment');
  await settled(runtime, parent.id);
  await approval(runtime, handle);
  expect((await runtime.get(handle)).yolo).toBeUndefined();
  await runtime.submit(parent.id, 'collect', 'last-wait');
  const run = await until(runtime, parent.id, 'waiting parent', s =>
    s.liveTools.some(t => t.name === 'wait_delegate' && t.status === 'sleeping') ? s.runId : undefined);
  await runtime.stop(parent.id, run);
  expect((await settled(runtime, parent.id)).delegations?.[0]?.status).toBe('waiting');
  await runtime.submit(parent.id, 'cancel worker', 'stop');
  await until(runtime, parent.id, 'worker stopped', s => s.delegations?.[0]?.status === 'stopped' ? true : undefined);
  expect((await runtime.get(handle)).liveTools).toEqual([]);
  expect(calls).toEqual(['compile', 'health check']);

  await settled(runtime, parent.id);
  await runtime.submit(parent.id, 'expire worker', 'expire');
  await settled(runtime, parent.id);
  await decide(runtime, handle, true);
  await running(runtime, handle);
  await clock.advance(60_000);
  await until(runtime, parent.id, 'worker failed', s => s.delegations?.[0]?.status === 'failed' ? s.delegations?.[0] : undefined);
  await runtime.submit(parent.id, 'inspect', 'after-timeout');
  expect((await settled(runtime, parent.id)).messages.at(-1)?.text).toContain('failed.\ntime limit reached');
}, 15_000);

it('refuses to move an unfinished standalone creation to a new default location', async () => {
  const { options, local } = switchingFixture();
  const { extensions } = options.workspaceApproval;
  vi.spyOn(local, 'openProject').mockRejectedValueOnce(new Error('Offline'));
  let runtime = await open({ ...options, workspaceApproval: { ...local, extensions } });
  const key = crypto.randomUUID();
  await expect(runtime.create({}, key)).rejects.toThrow('Offline');
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  await expect(runtime.create({}, key)).rejects.toMatchObject({ status: 409 });
});

it('updates only the active workspace and timezone sections across turns', async () => {
  const { options, local } = switchingFixture();
  Object.assign(local, { toolNames: ['read'] });
  const instructions = 'Write in plain English.';
  const prompts: string[] = [];
  const runtime = await open({ ...options, agent: { instructions }, mockResponse: ctx => {
    const { messages } = ctx;
    prompts.push(getCurrentSystemPrompt(messages));
    expect(messages.filter(m => m.role === 'system' && m.sections?.instructions?.includes(instructions))).toHaveLength(1);
    return fauxAssistantMessage('OK');
  } });
  const { id } = await runtime.create();
  await runtime.submit(id, 'Explain the tools.', 'one', { timezone: 'Asia/Kolkata' });
  await settled(runtime, id);
  await runtime.configure(id, { location: 'local', project: 'Garden', workspaceRevision: 0 });
  await runtime.submit(id, 'What changed?', 'two', { timezone: 'Europe/London' });
  await settled(runtime, id);
  expect(prompts[0]).toContain('Bash runs offline in /workspace');
  expect(prompts[1]).toContain('This machine · Garden');
  expect(prompts[1]).toContain('Europe/London');
  expect(prompts[1]).not.toMatch(/Docker|Bash|each command|Asia\/Kolkata/);
});

it('switches an idle conversation without transferring YOLO, project access or stale settings', async () => {
  const { options, calls } = switchingFixture();
  let runtime = await open(options);
  const original = await runtime.create({});
  const { id } = original;
  expect(original.yolo).toBe(true);
  await runtime.submit(id, 'first', 'first');
  const before = await settled(runtime, id);
  await expect(runtime.configure(id, { location: 'ssh' })).rejects.toMatchObject({ status: 409 });
  await expect(runtime.configure(id, { location: 'local', project: '../outside' })).rejects.toMatchObject({ status: 400 });
  await expect(runtime.configure(id, { location: 'local', yolo: true })).rejects.toMatchObject({ status: 400 });
  await expect(runtime.configureSummary(id, { location: 'local', pinned: false })).rejects.toMatchObject({ status: 400 });
  const after = await runtime.configure(id, { location: 'local', project: 'Example', workspaceRevision: 0 });
  expect(after).toMatchObject({ id, location: 'local', project: 'Example', model: before.model, thinkingLevel: before.thinkingLevel, workspaceRevision: 1 });
  expect(after.yolo).toBeUndefined();
  expect(after.messages.slice(0, -1)).toEqual(before.messages);
  expect(after.messages.at(-1)).toMatchObject({ role: 'system', text: 'Workspace changed from Docker to This machine · Example.' });
  await expect(runtime.configure(id, { location: 'none', workspaceRevision: 0 })).rejects.toMatchObject({ status: 409 });
  await expect(runtime.configure(id, { yolo: true, workspaceRevision: 0 })).rejects.toMatchObject({ status: 409 });
  await expect(runtime.submit(id, 'stale', 'stale', { workspaceRevision: 0 })).rejects.toMatchObject({ status: 409 });
  await runtime.submit(id, 'second', 'second');
  const request = await approval(runtime, id);
  expect(request.workspaceName).toBe('This machine · Example');
  await expect(runtime.configure(id, { location: 'none' })).rejects.toMatchObject({ status: 409 });
  await runtime.approveWorkspace(id, request.taskId, true, request.park);
  await settled(runtime, id);
  const off = await runtime.configure(id, { location: 'none' });
  expect(off.project).toBeUndefined();
  await runtime.submit(id, 'third', 'third');
  await settled(runtime, id);
  expect(calls).toEqual(['first', 'second']);
  await runtime.close();
  runtime = await open({ ...options, dataDir: roots[0] });
  expect(await runtime.get(id)).toMatchObject({ location: 'none', workspaceRevision: 2 });
  expect((await runtime.get(id)).messages.filter(m => m.role === 'system')).toHaveLength(2);
  expect(await runtime.create({})).toMatchObject({ location: 'docker', yolo: true });
  const back = await runtime.configure(id, { location: 'docker' });
  expect(back.yolo).toBeUndefined();
  expect(back.workspaceUnavailable).toBeUndefined();
  await runtime.submit(id, 'fourth', 'fourth');
  await decide(runtime, id, false);
  await settled(runtime, id);
  expect(calls).toEqual(['first', 'second']);
});

it('rejects stale routine creation but replays a committed request in its original workspace', async () => {
  using _clock = betweenRuns();
  const runtime = await open(switchingFixture().options);
  const { id } = await runtime.create({ location: 'none' });
  const key = crypto.randomUUID();
  await runtime.configure(id, { location: 'local', project: 'Reports' });
  await expect(runtime.routines.create(id, morningRoutine, key, 0)).rejects.toMatchObject({ status: 409 });
  expect(await runtime.routines.list(id)).toEqual([]);

  const saved = await runtime.routines.create(id, morningRoutine, key, 1);
  expect(saved.workspaceName).toBe('This machine · Reports');
  await runtime.configure(id, { location: 'none' });
  expect(await runtime.routines.create(id, morningRoutine, key, 1)).toEqual(saved);
  expect(await runtime.routines.list(id)).toEqual([saved]);
});

it.each([undefined, 'none'] as const)('keeps a routine with location %s out of a workspace selected after restart', async location => {
  const { options, calls } = switchingFixture();
  let runtime = await open();
  const { id } = await runtime.create({ location });
  const saved = await runtime.routines.create(id, { ...morningRoutine, schedule: onceIn(3600_000) });
  await runtime.close();

  using alarm = routineAlarm();
  runtime = await open({ ...options, dataDir: roots[0] });
  await runtime.configure(id, { location: 'docker' });
  await runtime.configure(id, { yolo: true });
  await runtime.routines.edit(id, saved.id, { ...morningRoutine, schedule: alarm.schedule });
  await alarm.fire();
  const lastRun = location === 'none' ? { status: 'completed' }
    : { status: 'failed', reason: 'The original routine workspace is unavailable.' };
  await vi.waitFor(async () => expect(await runtime.routines.list(id)).toMatchObject([{ lastRun }]), { timeout: 5000 });
  expect(calls).toEqual([]);
});

it('keeps a scheduled run in its original project and restores the interactive workspace afterwards', async () => {
  using alarm = routineAlarm();
  const { options, calls } = switchingFixture();
  const runtime = await open(options);
  const { id } = await runtime.create({ location: 'local', project: 'Reports' });
  await runtime.routines.create(id, { name: 'Report', prompt: 'report', schedule: alarm.schedule });
  await runtime.configure(id, { location: 'docker' });
  await runtime.configure(id, { location: 'none' });
  expect(await runtime.routines.list(id)).toMatchObject([{ workspaceName: 'This machine · Reports' }]);
  expect(JSON.stringify(await runtime.routines.list(id))).not.toContain('local-Reports');
  await alarm.fire();
  const request = await approval(runtime, id);
  expect(request).toMatchObject({ location: 'local', workspaceName: 'This machine · Reports' });
  expect(request.stale).toBeUndefined();
  await runtime.approveWorkspace(id, request.taskId, true, request.park);
  const finished = await settled(runtime, id);
  expect(finished.location).toBe('none');
  expect(finished.messages.find(message => message.routineName === 'Report')?.workspaceName).toBe('This machine · Reports');
  await runtime.submit(id, 'manual', 'manual');
  await settled(runtime, id);
  expect(calls).toEqual(['report']);
});

it('rejects a competing workspace switch while a project is being opened', async () => {
  const { options, local } = switchingFixture();
  const runtime = await open(options);
  const { id } = await runtime.create({});
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const openProject = local.openProject;
  local.openProject = async name => { started.resolve(); await release.promise; await openProject(name); };
  const pending = runtime.configure(id, { location: 'local' });
  await started.promise;
  try { await runtime.configure(id, { location: 'none' }); }
  finally { release.resolve(); }
  await expect(pending).rejects.toMatchObject({ status: 409 });
  expect(await runtime.get(id)).toMatchObject({ location: 'none', workspaceRevision: 1 });
});

it('keeps a routine’s child in its own workspace and blocks switching or continuing it under another grant', async () => {
  using _clock = betweenRuns();
  const { options, calls } = switchingFixture();
  let childId = '';
  const runtime = await open({ ...options, delegationEnabled: true, mockResponse: (ctx, ...rest) => {
    if (lastMessage(ctx)?.role === 'toolResult' || inputText(lastMessage(ctx)) === 'manual') return fauxAssistantMessage('Done.');
    if (!getCurrentTools(ctx.messages).some(tool => tool.name === 'delegate')) return runScript(ctx, ...rest);
    const call = childId ? fauxToolCall('continue_delegate', { id: childId, task: 'again' }) : fauxToolCall('delegate', { task: 'first' });
    return fauxAssistantMessage(call, { stopReason: 'toolUse' });
  } });
  const { id } = await runtime.create({ yolo: false });
  const routine = await runtime.routines.create(id, morningRoutine);
  await runtime.configure(id, { location: 'local', project: 'Reports' });
  await runtime.routines.run(id, routine.id);
  const child = await until(runtime, id, 'waiting child', state => state.status === 'idle'
    ? state.delegations?.find(item => item.status === 'waiting') : undefined);
  childId = child.conversationId;
  await expect(runtime.configure(id, { location: 'docker' })).rejects.toMatchObject({ status: 409 });
  await expect(runtime.configure(childId, { location: 'local' })).rejects.toMatchObject({ status: 409 });
  await runtime.submit(id, 'manual', 'manual');
  await settled(runtime, id);
  const { locations } = options.workspaceApproval;
  locations.save = async input => ({ ...locations.settings(), ...input });
  await runtime.setWorkspaceSettings({ revision: 1, enabled: ['docker'], defaultLocation: 'docker' });
  expect((await runtime.activity()).waiting).toMatchObject([{ id }]);
  await decide(runtime, childId, false);
  await until(runtime, id, 'completed child', state => state.delegations?.find(item => item.status === 'completed'));
  await runtime.configure(id, { location: 'none' });
  await runtime.submit(id, 'continue', 'continue');
  const result = await settled(runtime, id);
  expect(result.messages.findLast(m => m.role === 'tool')).toMatchObject({ name: 'continue_delegate', failed: true });
  expect(calls).toEqual([]);
});

it('invalidates interrupted work on a switch and refuses switches in the archive', async () => {
  const { options, calls } = switchingFixture();
  const runtime = await open(options);
  const { id } = await runtime.create({ yolo: false });
  await runtime.submit(id, 'stop me', 'before-switch');
  const previous = await approval(runtime, id);
  await runtime.stop(id);
  const stopped = await settled(runtime, id);
  expect(stopped.resumableRunId).toBeDefined();
  await runtime.configure(id, { archived: true });
  await expect(runtime.configure(id, { location: 'local' })).rejects.toMatchObject({ status: 409 });
  await runtime.configure(id, { archived: false });
  const switched = await runtime.configure(id, { location: 'local' });
  expect(switched.resumableRunId).toBeUndefined();
  await expect(runtime.resume(id, stopped.resumableRunId!)).rejects.toMatchObject({ status: 409 });
  await expect(runtime.approveWorkspace(id, previous.taskId, true, previous.park)).rejects.toMatchObject({ status: 409 });
  expect(calls).toEqual([]);
});

it('fails a routine if the original project was replaced instead of running it in the new workspace', async () => {
  using alarm = routineAlarm();
  const { options, local, calls } = switchingFixture();
  const runtime = await open(options);
  const { id } = await runtime.create({ location: 'local', project: 'Reports' });
  await runtime.routines.create(id, { name: 'Report', prompt: 'report', schedule: alarm.schedule });
  await runtime.configure(id, { location: 'docker' });
  await runtime.configure(id, { yolo: true });
  local.projects[0].scope = 'replacement';
  await alarm.fire();
  await vi.waitFor(async () => expect(await runtime.routines.list(id)).toMatchObject([{
    lastRun: { status: 'failed', reason: 'The original routine workspace is unavailable.' }
  }]), { timeout: 5000 });
  expect(calls).toEqual([]);
  expect((await runtime.get(id)).messages).toMatchObject([{ workspaceChange: true }, { failed: true }]);
});
