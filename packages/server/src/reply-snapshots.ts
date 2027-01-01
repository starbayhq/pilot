import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { locks } from 'node:worker_threads';
import type { Context } from '@earendil-works/chord/context';
import { RuntimeError, type ReplyKey, type UndoneFiles } from '@starbayhq/pilot-core';
import type { ProjectChanges } from '@starbayhq/pilot-core/contracts';
import { replacePrivateFile } from './private-file.ts';

type Snapshot = { tree: string; skipped: string; excluded?: string[] };
/** `before` is missing when Pilot could not take the snapshot, and `after` until the reply ends. */
type Saved = { reply: string; scope: string; before?: Snapshot; after?: Snapshot };
type Project = {
  scope(ctx: Context): string;
  /** Takes a snapshot, keeping its new objects in `store`. */
  save(request: { snapshot: true; store: string }, ctx: Context): Promise<{ code: number; stdout: string }>;
  /** Compares two snapshots, or one with the current files. Without a request, checks only for Git. */
  read(request: { store: string; before: Snapshot; after?: Snapshot } | undefined, ctx: Context): Promise<{ code: number; stdout: string }>;
  /** Puts the files back as they were in `before`, except those that are no longer as in `after`. */
  undo(request: { undo: true; store: string; before: Snapshot; after: Snapshot }, ctx: Context): Promise<{ code: number; stdout: string }>;
};

/** Keeps the project as it was before the latest reply of each chat first changed it, and before the first reply that did,
 * in folders of Pilot's own. */
export function replySnapshots(directory: string, project: Project) {
  const lock = randomUUID();
  const inTurn = <T>(chat: string, ctx: Context, operation: () => Promise<T>) =>
    locks.request(lock + ':' + chat, { signal: ctx.abortSignal }, operation);
  const store = (chat: string) => join(directory, chat);
  // Returning to a previous project starts a fresh comparison. Revision zero also reads older saves.
  const scopeFor = (ctx: Context, revision?: number) => project.scope(ctx) + (revision ? ':' + revision : '');
  /** The folder of the first reply, once another reply has one. */
  const first = (chat: string) => chat + '.first';
  const stateFile = (chat: string) => join(store(chat), 'reply.json');
  const load = (chat: string): Promise<Saved | undefined> => readFile(stateFile(chat), 'utf8').then(JSON.parse).catch(() => undefined);
  const write = (chat: string, saved: Saved) => replacePrivateFile(stateFile(chat), JSON.stringify(saved) + '\n');
  async function take(chat: string, ctx: Context): Promise<Snapshot | undefined> {
    const { code, stdout } = await project.save({ snapshot: true, store: store(chat) }, ctx);
    const result = code ? undefined : JSON.parse(stdout);
    return typeof result?.tree === 'string' ? result : undefined;
  }

  const state = (reply: string, after: Snapshot) => reply + ':' + after.tree;

  return {
    begin({ chat, id, revision }: ReplyKey, ctx: Context) {
      return inTurn(chat, ctx, async () => {
        const scope = scopeFor(ctx, revision);
        const saved = await load(chat);
        // An approval for an older assignment can arrive after a newer reply has already edited the project.
        if (saved && Number(saved.reply) > Number(id)) return;
        if (saved?.reply === id && saved.scope === scope) {
          // Resume, or a delegated task that outlives the reply, goes on changing files.
          if (saved.after) await write(chat, { ...saved, after: undefined });
          return;
        }
        try {
          if (saved?.before && saved.scope === scope && (await load(first(chat)))?.scope !== scope) {
            await rm(store(first(chat)), { recursive: true, force: true });
            await rename(store(chat), store(first(chat)));
          } else await rm(store(chat), { recursive: true, force: true });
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
    end({ chat, id, revision }: ReplyKey, ctx: Context) {
      return inTurn(chat, ctx, async () => {
        const saved = await load(chat);
        if (saved?.reply !== id || saved.scope !== scopeFor(ctx, revision) || !saved.before || saved.after) return;
        const after = await take(chat, ctx);
        if (after) await write(chat, { ...saved, after });
      });
    },
    /** Without the ID of a reply, compares the project from before the chat first changed it with the current files. */
    changes({ chat, id, revision }: { chat: string; id?: string; revision?: number }, ctx: Context): Promise<ProjectChanges> {
      return inTurn(chat, ctx, async () => {
        const scope = scopeFor(ctx, revision);
        const earliest = id === undefined ? await load(first(chat)) : undefined;
        const kept = earliest?.scope === scope;
        const saved = kept ? earliest : await load(chat);
        const current = saved?.scope === scope && (id === undefined || saved.reply === id);
        const before = current ? saved.before : undefined;
        const after = id === undefined ? undefined : saved?.after;
        const result = await project.read(before && { store: store(kept ? first(chat) : chat), before, after }, ctx);
        // A file can have changed without a place in the list, such as one with a long diff.
        const { changed, ...changes }: ProjectChanges & { changed?: boolean } = JSON.parse(result.stdout);
        return { ...changes, ...(!before && (id === undefined || current) && { unavailable: true as const }),
          ...(changed && after && { undo: state(saved!.reply, after) }) };
      });
    },
    /** Puts the files of the reply back as they were before it. Returns nothing unless `expected` is what `changes` last
     * gave as `undo`. A `RuntimeError` means that no file changed. */
    undo({ chat, id, revision }: ReplyKey, expected: string, ctx: Context): Promise<UndoneFiles | undefined> {
      return inTurn(chat, ctx, async () => {
        const saved = await load(chat);
        if (!saved?.before || !saved.after || saved.reply !== id || saved.scope !== scopeFor(ctx, revision)
            || state(id, saved.after) !== expected) return;
        const { before, after } = saved;
        const { code, stdout } = await project.undo({ undo: true, store: store(chat), before, after }, ctx);
        const result = code ? undefined : JSON.parse(stdout);
        if (code === 1 || result?.noGit) {
          throw new RuntimeError(503, 'Pilot could not undo the changes, and no file has changed. Check that it can write to the project folder, or try again.');
        }
        if (!result) throw new Error('The undo was interrupted.');
        const { tree, ...files } = result;
        // The view then shows what is left. A later edit of a file that is back is never undone.
        if (tree) await write(chat, { ...saved, after: { ...after, tree } });
        return files;
      });
    }
  };
}
