import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { locks } from 'node:worker_threads';
import type { Context } from '@earendil-works/chord/context';
import type { ReplyKey } from '@starbayhq/pilot-core';
import type { ProjectChanges } from '@starbayhq/pilot-core/contracts';
import { replacePrivateFile } from './private-file.ts';

type Snapshot = { tree: string; skipped: string };
/** `before` is missing when Pilot could not take the snapshot, and `after` until the reply ends. */
type Saved = { reply: string; scope: string; before?: Snapshot; after?: Snapshot };
type Project = {
  scope(ctx: Context): string;
  /** Takes a snapshot, keeping its new objects in `store`. */
  save(request: { snapshot: true; store: string }, ctx: Context): Promise<{ code: number; stdout: string }>;
  /** Compares two snapshots, or one with the current files. Without a request, checks only for Git. */
  read(request: { store: string; before: Snapshot; after?: Snapshot } | undefined, ctx: Context): Promise<{ code: number; stdout: string }>;
};

/** Keeps the project as it was before the latest reply of each chat first changed it, and before the first reply that did,
 * in folders of Pilot's own. */
export function replySnapshots(directory: string, project: Project) {
  const lock = randomUUID();
  const inTurn = <T>(chat: string, ctx: Context, operation: () => Promise<T>) =>
    locks.request(lock + ':' + chat, { signal: ctx.abortSignal }, operation);
  const store = (chat: string) => join(directory, chat);
  /** The folder of the first reply, once another reply has one. */
  const first = (chat: string) => chat + '.first';
  const stateFile = (chat: string) => join(store(chat), 'reply.json');
  const load = (chat: string): Promise<Saved | undefined> => readFile(stateFile(chat), 'utf8').then(JSON.parse, () => undefined);
  const write = (chat: string, saved: Saved) => replacePrivateFile(stateFile(chat), JSON.stringify(saved) + '\n');
  async function take(chat: string, ctx: Context): Promise<Snapshot | undefined> {
    const { code, stdout } = await project.save({ snapshot: true, store: store(chat) }, ctx);
    const result = code ? undefined : JSON.parse(stdout);
    return typeof result?.tree === 'string' ? result : undefined;
  }

  return {
    begin({ chat, id }: ReplyKey, ctx: Context) {
      return inTurn(chat, ctx, async () => {
        const scope = project.scope(ctx);
        const saved = await load(chat);
        if (saved?.reply === id && saved.scope === scope) {
          // Resume, or a delegated task that outlives the reply, goes on changing files.
          if (saved.after) await write(chat, { ...saved, after: undefined });
          return;
        }
        try {
          if (saved?.before && saved.scope === scope && (await load(first(chat)))?.scope !== scope) {
            await rm(store(first(chat)), { recursive: true, force: true });
            await rename(store(chat), store(first(chat)));
          }
          await rm(store(chat), { recursive: true, force: true });
          await mkdir(store(chat), { recursive: true, mode: 0o700 });
          // Written first, so that a crash cannot lead to a snapshot from the middle of the reply.
          await write(chat, { reply: id, scope });
          const before = await take(chat, ctx);
          if (before) await write(chat, { reply: id, scope, before });
        } catch (error) {
          // The tool never ran, so a resumed reply can still take its snapshot.
          if (ctx.abortSignal?.aborted) await rm(store(chat), { recursive: true, force: true });
          console.warn('Pilot could not save the project before a reply: ' + (error as Error).message);
        }
      });
    },
    end({ chat, id }: ReplyKey, ctx: Context) {
      return inTurn(chat, ctx, async () => {
        const saved = await load(chat);
        if (saved?.reply !== id || saved.scope !== project.scope(ctx) || !saved.before || saved.after) return;
        const after = await take(chat, ctx);
        if (after) await write(chat, { ...saved, after });
      });
    },
    /** Without the ID of a reply, compares the project from before the chat first changed it with the current files. */
    changes({ chat, id }: { chat: string; id?: string }, ctx: Context): Promise<ProjectChanges> {
      return inTurn(chat, ctx, async () => {
        const saved = await load(chat);
        if (id === undefined) {
          const scope = project.scope(ctx);
          const earliest = await load(first(chat)), kept = earliest?.scope === scope;
          const before = kept ? earliest.before : saved?.scope === scope ? saved.before : undefined;
          const result = JSON.parse((await project.read(before && { store: store(kept ? first(chat) : chat), before }, ctx)).stdout);
          return { ...result, ...(!before && { unavailable: true }) };
        }
        const current = saved?.reply === id && saved.scope === project.scope(ctx) ? saved : undefined;
        const { before, after } = current ?? {};
        const result = JSON.parse((await project.read(before && { store: store(chat), before, after }, ctx)).stdout);
        return { ...result, ...(current && !before && { unavailable: true }) };
      });
    }
  };
}
