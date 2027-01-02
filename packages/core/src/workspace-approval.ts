import { posix } from 'node:path';
import { createContextKey, type Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  LiveDoc, UserEntry, defineSignal, type ConversationId, type EntryId, type Extension, type ToolExecutionApi, type ToolRegistration, type ToolSlot, type Tx
} from '@earendil-works/pi-durable';
import { bool, obj } from '@earendil-works/pi-schema';
import { Chat, delegateParentId } from './chat.ts';
import { autoApproved } from './jobs.ts';
import { readSearchMetadata } from './search-metadata.ts';
import { AttachmentMessage, ResumeMessage, RoutineMessage, readPages } from './view.ts';
import { QuestionAnswer } from './questions.ts';
import { handoverIntro, type RoutineReview } from './contracts.ts';

export const WorkspaceDecision = defineSignal({
  name: 'pilot.workspace-decision', version: 1, schema: obj({ allow: bool() })
});

/** A tool that acts outside the project workspace. It asks the user in every chat, whatever the chat's YOLO grant. */
export type GuardedTool = ToolRegistration & {
  approval?: {
    /** What a decision covers, such as one MCP server. A request made under another scope asks again. */
    scope: string;
    /** Already masked for display. */
    serverUrl?: string;
    /** It adds code to Pilot itself. The owner confirms this with a passkey where Pilot uses them. */
    addon?: true;
    /** What the owner can allow for good while deciding about a call, and how to keep it. */
    remember?(args: string): { label: string; value: string; note?: string; save(): Promise<void> } | undefined;
    /** Web addresses of what the arguments are about, by the name of the argument. */
    pages?(args: string): Record<string, string> | undefined;
    /** Only re-confirm a parked call that came from a different server. */
    onlyOnChange?: boolean;
    /** Return true to ask, a routine to ask with a preview, or undefined to run. Omit to ask for every call. */
    review?(args: never, api: ToolExecutionApi, ctx: Context): Promise<RoutineReview | true | undefined>;
  };
} & Online;
/** Marks what sends the model's words to another service. A chat without web access goes without it. */
type Online = { online?: true };
export type HostExtension = Extension & Online & {
  /** Whether chats get it with their next message. Omit for always. */
  available?(): boolean;
  /** Leaves its tools out of a chat until an attachment needs them. */
  hidden?: true;
};

// Immutable entries survive summaries. Index only on a page read, once per entry and registry, in small batches
// because a single entry can include an entire attachment. Conversation IDs are local to a runtime.
type PageHistory = { through: number; private: boolean; project: boolean; written: Set<string>; approved: Set<string>; found: Set<string> };
const links = /(?:^|[\s(\[<`"'])(https:\/\/[^\s<>"`]+)/gi;
/** The addresses in a text. Punctuation at the end can belong to one or to the sentence, so both count. */
function* addresses(text: string, normalize: (url: string) => string | undefined) {
  for (const [, link] of text.matchAll(links)) {
    const shortest = link.search(/[)\]'.,!?:;]{0,4}$/);
    for (let end = link.length; end >= shortest; end--) {
      const address = normalize(link.slice(0, end));
      if (address) yield address;
    }
  }
}
/** `brings` names the tools whose results can hold private text from outside the chat. */
export function pageReview(brings: (tool: string) => boolean, normalize: (url: string) => string | undefined) {
  const cache = new WeakMap<ToolExecutionApi['registry'], Map<ConversationId, PageHistory>>();
  return async ({ url, offset }: { url: string; offset?: number }, api: ToolExecutionApi, ctx: Context) => {
    const source = normalize(url);
    if (!source) return; // The reader rejects it locally.
    const chats = cache.getOrInsertComputed(api.registry, () => new Map());
    const parent = await api.commit(tx => delegateParentId(tx, api.conversationId), ctx);
    const chatId = parent ?? api.conversationId;
    async function history(conversationId: ConversationId) {
      const seen = chats.getOrInsertComputed(conversationId, () => ({ through: 0, private: false, project: false, written: new Set(), approved: new Set(), found: new Set() }));
      if (chats.size > 8) chats.delete(chats.keys().next().value!);
      // Check live slots first so a call that finishes during the scan cannot fall between the two reads.
      const live = (await api.snapshot(LiveDoc, conversationId, ctx))?.tools;
      // A later call in a sequential round has a slot before it has a task ID.
      if (live?.some(slot => !slot.unoffered && brings(slot.name))) seen.private = true;
      if (live?.some(slot => !slot.unoffered && projectTools.has(slot.name))) seen.project = true;
      const minEntryId = (seen.through + 1) as EntryId;
      const pages = readPages(cursor => api.commit(tx => tx.scanEntries({ conversationId, minEntryId, order: 'ascending' }, 8, cursor), ctx), ctx.abortSignal);
      for await (const entries of pages) for (const entry of entries) {
        const message = entry.model?.[0];
        // What a branch inherits grants nothing, and its delegates' own chats stay with the original.
        const inherited = entry.conversationId !== conversationId;
        if (message?.role === 'toolResult') {
          if (brings(message.toolName) || inherited && message.toolName === 'delegate') seen.private = true;
          if (projectTools.has(message.toolName)) seen.project = true;
          // An address that stands in public text can't carry anything private.
          if (publicTools.has(message.toolName)) for (const address of addresses(contentText(message.content), normalize)) seen.found.add(address);
          const details = !inherited && message.details;
          if (message.toolName === 'read_url' && !message.isError && details && typeof details === 'object'
              && 'approvedUrl' in details && typeof details.approvedUrl === 'string') seen.approved.add(details.approvedUrl);
        } else if (message?.role === 'user') {
          const text = AttachmentMessage.is(entry) ? entry.data.text : ResumeMessage.is(entry) ? entry.data?.steers?.join('\n')
            : QuestionAnswer.is(entry) && Array.isArray(message.content) && message.content[1]?.type === 'text' ? message.content[1].text
            : RoutineMessage.is(entry) ? contentText(message.content) : UserEntry.is(entry) ? message.content : undefined;
          if (typeof text === 'string' && text.includes(handoverIntro)) seen.private = true;
          // Quoted lines come from others: a forwarded message, or a passage of a reply.
          const typed = !inherited && conversationId === chatId && typeof text === 'string' ? text : '';
          for (const address of addresses(typed.replace(/^>.*/gm, ''), normalize)) seen.written.add(address);
        } else if (message?.role === 'assistant') {
          for (const { url } of readSearchMetadata(message).sources ?? []) for (const address of addresses(url, normalize)) seen.found.add(address);
        }
        seen.through = entry.id;
      }
      return seen;
    }
    const own = await history(api.conversationId);
    const chat = parent ? await history(parent) : own;
    if (chat.written.has(source) || offset && own.approved.has(source)) return;
    if (own.private || chat.private) return true as const;
    // A task's answer brings what its tools returned into the chat, and from there into other tasks.
    const meta = await api.snapshot(Chat, chatId, ctx);
    for (const { child } of meta?.delegations ?? []) {
      const task = await history(child);
      if (task.project) chat.project = true;
      if (!task.private) continue;
      chat.private = true;
      return true as const;
    }
    // A command that sends project files somewhere asks too, unless the chat may run one without asking.
    const yolo = meta && !meta.routineWorkspace && autoApproved(meta);
    if ((own.project || chat.project) && !yolo && !own.found.has(source) && !chat.found.has(source)) return true as const;
  };
}

/** The state of the file that a write replaces, as it was when the user was asked. */
export const requestedFile = createContextKey<JsonValue>('pilot.requested-file');

/** Tools that only look at a project. They ask for a hidden path, and otherwise run at once. */
export const projectReaders = ['read', 'ls', 'find', 'grep'];
/** Tools that can change project files. */
export const projectWriters = ['edit', 'write', 'bash', 'bash_background'];
/** Every project tool that works on the file or folder in its `path`. */
export const fileTools = [...projectReaders, 'edit', 'write'];
const projectTools = new Set([...projectReaders, ...projectWriters, 'background_jobs']), publicTools = new Set(['read_url', 'search_public_web']);

/** Where coding agents keep the skills of a project, the shared folder first. */
export const skillFolders = ['.agents/skills', '.claude/skills'];

/**
 * Whether a project path has a hidden part, such as .env or .ssh/config. The file tools refuse links, so the name decides.
 * The folders for skills are there for agents to read. What is hidden inside them still counts.
 */
export function hiddenPath(path: string, root = '/') {
  const relative = posix.relative(root, posix.resolve(root, path));
  const skills = skillFolders.find(folder => (relative + '/').startsWith(folder + '/'));
  return relative.slice(skills?.length ?? 0).split('/').some(part => part.startsWith('.') && part !== '..');
}

/** Whether a path leads out of the project. The approval gate and the file tools both ask here, so they always agree. */
export function outsideProject(path: string, root: string) {
  const relative = posix.relative(root, posix.resolve(root, path));
  return relative === '..' || relative.startsWith('../');
}

function validPark(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** What a parked workspace call keeps in its tool details until the user decides. */
export type ApprovalDetails = {
  workspaceScope: string; arguments: string; requestedAt?: number; park: number;
  external?: true; serverUrl?: string; routine?: RoutineReview;
};

export function approvalDetails(details: unknown): ApprovalDetails | undefined {
  if (!details || typeof details !== 'object' || !('workspaceScope' in details) || typeof details.workspaceScope !== 'string' ||
      !('arguments' in details) || typeof details.arguments !== 'string' || !('park' in details) || !validPark(details.park)) return;
  const requestedAt = 'requestedAt' in details && typeof details.requestedAt === 'number' ? details.requestedAt : undefined;
  return {
    workspaceScope: details.workspaceScope, arguments: details.arguments, park: details.park,
    ...(requestedAt !== undefined && { requestedAt }),
    ...('external' in details && details.external === true && { external: true as const }),
    ...('serverUrl' in details && typeof details.serverUrl === 'string' && { serverUrl: details.serverUrl }),
    ...('routine' in details && { routine: details.routine as RoutineReview })
  };
}

/** A task's signal keys are single-use, even when the workspace changes back. */
export const approvalKey = (workspaceScope: string, park: number) => `${workspaceScope}#${park}`;

/** `file`: the state of the file that a write replaces, from when the owner was asked. */
export type ApprovalPark = { workspaceScope: string; parks: number; file?: JsonValue };

/** A decision can wake only the park that asked for it. */
export function approvalPark(checkpoint: unknown, key: string): ApprovalPark | undefined {
  if (!checkpoint || typeof checkpoint !== 'object' || !('workspaceScope' in checkpoint) || typeof checkpoint.workspaceScope !== 'string'
      || !('parks' in checkpoint) || !validPark(checkpoint.parks) || key !== approvalKey(checkpoint.workspaceScope, checkpoint.parks)) return;
  return { workspaceScope: checkpoint.workspaceScope, parks: checkpoint.parks,
    ...('file' in checkpoint && { file: checkpoint.file as JsonValue }) };
}

export function awaitingApproval(tools: readonly ToolSlot[] = []) {
  return tools.some(slot => slot.status === 'sleeping' && approvalDetails(slot.details));
}

/** A child's approval blocks the parent only while the parent is waiting for it. */
export async function waitingForUser(tx: Tx, id: ConversationId, tools: readonly ToolSlot[] = []) {
  if (!tools.length) return false;
  if (awaitingApproval(tools)) return true;
  for (const child of (await tx.doc(Chat, id)).delegations ?? []) {
    if (child.waiters?.some(waiter => tools.some(tool => tool.taskId === waiter && tool.status === 'sleeping'))
        && awaitingApproval((await tx.doc(LiveDoc, child.child)).tools)) return true;
  }
  return false;
}
