import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Context } from '@earendil-works/chord/context';
import { defineTool } from '@earendil-works/pi-durable';
import { waitingChat, withWorkspaceToolTime, type BackgroundJobs, type WaitingChat } from '@starbayhq/pilot-core';
import { jsonToolResult } from './extensions.ts';
import { backgroundJobsDefinition, bashBackgroundDefinition, checkBashCommand, stopBackgroundJobDefinition } from './project-tool-definitions.ts';

const worker = fileURLToPath(new URL('../src/local-background-worker.mjs', import.meta.url));
const jobId = /^\d{13}-[0-9a-f]{16}$/;
const statusFile = 'status.json';
const stopFile = 'stop';
const terminal = new Set(['exited', 'stopped', 'timed-out', 'interrupted', 'failed', 'lost']);

type Project = { directory: string; identity: string; scope: string };
type Launch = (request: {
  operation: 'background'; directory: string; identity: string; cwd?: string;
  timeout: number; command: string; job: { worker: string; directory: string; lifetime: number };
}, signal?: AbortSignal) => Promise<{ code: number; stderr: string }>;
type JobStatus = {
  id: string; state: string; updatedAt: number; description?: string; outputTail?: string; outputTruncated?: true;
  exitCode?: number | null; signal?: string | null; error?: string;
};

async function jobIds(directory: string) {
  try { return (await readdir(directory)).filter(name => jobId.test(name)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function readStatus(directory: string): Promise<JobStatus | undefined> {
  try { return JSON.parse(await readFile(join(directory, statusFile), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

function visible(status: JobStatus) {
  if (status.state === 'exited') return { outcome: status.exitCode === 0 && !status.signal ? 'succeeded' : 'failed', ...status };
  // A worker writes every second. Leave room for startup, a busy machine, and suspend/resume.
  return !terminal.has(status.state) && Date.now() - status.updatedAt > 15_000
    ? { ...status, state: 'lost' }
    : status;
}

/** How a job ended, as the rest of a sentence about it. */
function outcome({ state, exitCode, signal }: JobStatus) {
  if (state === 'exited') return signal ? `was ended by ${signal}` : exitCode ? `failed with exit code ${exitCode}` : 'succeeded';
  return state === 'timed-out' ? 'reached its time limit' : state === 'lost' ? 'stopped reporting' : state === 'interrupted' ? 'was interrupted'
    : state === 'stopped' ? 'was stopped' : 'failed';
}

function summary(status: JobStatus) {
  const { outputTail: _outputTail, outputTruncated: _truncated, ...details } = visible(status);
  return details;
}

/** The jobs in `root`, by project. Each job that a chat waits for has a file in `wakes`, so this survives a restart. */
export function localBackgroundJobs(root: string): BackgroundJobs & { tools: ReturnType<typeof createTools> } {
  const wakes = join(root, 'wakes');
  const files = () => jobIds(wakes);
  const waiting = (id: string): Promise<JobChat | undefined> => readFile(join(wakes, id), 'utf8').then(JSON.parse).catch(() => undefined);
  const forget = (id: string) => rm(join(wakes, id), { force: true });
  let again = (_delay?: number) => {};
  return {
    tools: createTools(root, {
      async wait(id, chat) {
        await mkdir(wakes, { recursive: true, mode: 0o700 });
        const pending = join(wakes, id + '.tmp');
        await writeFile(pending, JSON.stringify(chat), { mode: 0o600 });
        await rename(pending, join(wakes, id));
        again();
      },
      async seen(id, chat) { if ((await waiting(id))?.chat === chat) await forget(id); },
      forget
    }),
    async awaited(chat) {
      for (const id of await files()) if ((await waiting(id))?.chat === chat) return true;
      return false;
    },
    watch(wake) {
      let timer: NodeJS.Timeout | undefined, stopped = false, looking = false;
      async function check() {
        timer = undefined;
        if (looking) return again();
        looking = true;
        try {
          for (const id of await files()) {
            const chat = await waiting(id);
            const status = chat && await readStatus(join(root, chat.scope, id));
            const job = status && visible(status);
            if (job && !terminal.has(job.state)) continue;
            if (!chat || !job || await wake({ ...chat, id, description: job.description, outcome: outcome(job) })) await forget(id);
          }
          if ((await files()).length) again();
        } catch (error) {
          if (!stopped) console.warn('Could not check background jobs: ' + (error as Error).message);
          again(60_000);
        } finally { looking = false; }
      }
      again = (delay = 2000) => { if (!stopped) timer ??= setTimeout(check, delay).unref(); };
      again(0);
      return () => {
        stopped = true;
        clearTimeout(timer);
      };
    }
  };
}

type JobChat = WaitingChat & { scope: string };
function createTools(root: string, chats: {
  wait(id: string, chat: JobChat): Promise<void>; seen(id: string, chat: string): Promise<void>; forget(id: string): Promise<void>;
}) {
  return (binding: (ctx: Context) => Project, launch: Launch) => {
    function projectJobs(ctx: Context) { return join(root, binding(ctx).scope); }
    async function find(id: string, ctx: Context) {
      if (!jobId.test(id)) throw new Error('Use an id from background_jobs({}).');
      const directory = join(projectJobs(ctx), id);
      const status = await readStatus(directory);
      if (!status) throw new Error('No such background job in this project. List IDs with background_jobs({}).');
      return { directory, status };
    }

    return [
      defineTool({
        ...bashBackgroundDefinition,
        async execute({ command, description, working_dir, timeout = 3600, wake }, api, ctx) {
          checkBashCommand(command);
          const project = binding(ctx);
          const chat = wake ? await waitingChat(api, ctx) : undefined;
          if (wake && !chat) throw new Error('This chat can’t go on by itself. Start the job without wake, then wait for it with background_jobs.');
          const projectDirectory = join(root, project.scope);
          const now = Date.now();
          const id = `${now}-${randomBytes(8).toString('hex')}`;
          const directory = join(projectDirectory, id);
          const initial = { id, state: 'starting', updatedAt: now, description: description?.slice(0, 160) };
          await mkdir(projectDirectory, { recursive: true, mode: 0o700 });
          await mkdir(directory, { mode: 0o700 });
          const pending = join(directory, 'start.json');
          await writeFile(pending, JSON.stringify(initial), { flag: 'wx', mode: 0o600 });
          await rename(pending, join(directory, statusFile));
          if (chat) await chats.wait(id, { ...chat, scope: project.scope });
          // Keep the record if the launcher is interrupted and it is unclear whether the job started.
          const started = await launch({ operation: 'background', directory: project.directory, identity: project.identity,
            cwd: working_dir, timeout: 8, command, job: { worker, directory, lifetime: timeout } }, ctx.abortSignal);
          if (started.code) {
            await Promise.all([rm(directory, { recursive: true, force: true }), chats.forget(id)]);
            throw new Error(started.stderr.trim() || 'Could not launch the background job.');
          }
          return jsonToolResult({ ...summary(await readStatus(directory) ?? initial), ...(chat && { wake: 'This chat goes on when the job ends.' }) });
        }
      }),
      defineTool({
        ...backgroundJobsDefinition,
        async execute({ id, wait }, api, ctx) {
          if (wait !== undefined && id === undefined) throw new Error('Supply an id with wait. List IDs with background_jobs({}).');
          if (id !== undefined) {
            const status = async () => visible((await find(id, ctx)).status);
            if (wait) await withWorkspaceToolTime(ctx, wait * 1000, async () => {
              const end = performance.now() + wait * 1000;
              while (performance.now() < end && !terminal.has((await status()).state)) await sleep(500, undefined, { signal: ctx.abortSignal });
            });
            const job = await status();
            if (terminal.has(job.state)) await chats.seen(id, String(api.conversationId));
            return jsonToolResult(job);
          }
          const directory = projectJobs(ctx);
          const recent = (await jobIds(directory)).sort().slice(-20).reverse();
          const jobs = await Promise.all(recent.map(name => readStatus(join(directory, name))));
          return jsonToolResult({ jobs: jobs.flatMap(status => status ? [summary(status)] : []) });
        }
      }),
      defineTool({
        ...stopBackgroundJobDefinition,
        async execute({ id }, api, ctx) {
          const { directory, status } = await find(id, ctx);
          if (terminal.has(status.state)) return jsonToolResult(summary(status));
          ctx.abortSignal?.throwIfAborted();
          await chats.seen(id, String(api.conversationId));
          // Only the supervising worker signals its command; stale PIDs cannot target another process.
          await writeFile(join(directory, stopFile), '', { flag: 'wx', mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error;
          });
          // The worker may have finished while the stop request was being recorded.
          const latest = await readStatus(directory);
          if (latest && terminal.has(latest.state)) return jsonToolResult(summary(latest));
          return jsonToolResult({ id, stopRequested: true, final: false, verify: 'background_jobs' });
        }
      })
    ];
  };
}
