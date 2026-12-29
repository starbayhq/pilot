import { hash, randomUUID } from 'node:crypto';
import type { CallToolResult } from '@earendil-works/pi-mcp';
import { compile, obj, str } from '@earendil-works/pi-schema';
import { visibleArguments } from '@starbayhq/pilot-core/contracts';
import type { ExtensionFetch } from './extensions.ts';
import type { mcpConnections } from './mcp-connections.ts';
import type { McpServer } from './mcp-config.ts';

const passage = compile(obj({
  id: str({ minLength: 1 }), body: str({ minLength: 1 }), source: obj({ url: str(), title: str() })
}));

class SaveError extends Error {}

export function logbookPath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 4096 && !/[\\\n\t]/.test(path)
    && !visibleArguments(path).hiddenCharacters && path.split('/').every(part => part && !part.startsWith('.') && part === part.trim());
}

const notePage = (path: string) => '/note/' + path.split('/').map(encodeURIComponent).join('/');
export const savedPath = (answer: string) => /^Saved (.+), version \w+\.(?:\n|$)/.exec(answer)?.[1];
const creating = (version: unknown) => version === undefined || version === '';
// Arguments that a later Logbook adds could do more than these.
const known = new Set(['path', 'text', 'version', 'edits', 'append', 'heading']);

/** Keep recent creations with this connection across tool list refreshes. Only the folders survive a restart. */
export function logbookFolders(folders: string[]) {
  const view = { id: randomUUID(), folders };
  const created = new Map<string, string>();
  const allowed = (path: unknown): path is string => logbookPath(path) && view.folders.some(folder => path.startsWith(folder + '/'));
  return {
    view,
    logbookFolder(args: string) {
      const { path, version } = JSON.parse(args);
      if (creating(version) && logbookPath(path) && path.includes('/')) return { id: view.id, folder: path.slice(0, path.lastIndexOf('/')) };
    },
    asks(tool: string, args: Record<string, unknown>, chat: string) {
      const { path, version } = args;
      if (!allowed(path) || Object.keys(args).some(key => !known.has(key))) return true;
      if (!(tool === 'write' && creating(version)) && created.get(path) !== chat) return true;
    },
    /** Logbook also says Saved to a write that repeats the text of an existing note. Look first, so that no chat can claim one. */
    async absent(tool: string, { path, version }: Record<string, unknown>, read: (args: object) => Promise<CallToolResult>) {
      if (tool !== 'write' || !creating(version) || !allowed(path)) return false;
      const { isError, content: [part] } = await read({ paths: [path], lines: 1 });
      return isError === true && part?.type === 'text' && part.text.startsWith(`There is no note at ${path}.`);
    },
    saved(tool: string, path: unknown, chat: string, answer: string, absent?: boolean) {
      if (tool === 'move' || tool === 'trash' || tool === 'restore') created.clear();
      if (!absent || savedPath(answer) !== path) return;
      created.set(path as string, chat);
      if (created.size > 256) created.delete(created.keys().next().value!);
    }
  };
}

/** A passage may stop inside a code block. Without its last line, the link and the tag would be code too. */
function closeCode(body: string) {
  let open = '';
  for (const line of body.split('\n')) {
    const [, indent, marks = '', info] = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,})\s*(\S?)/.exec(line) ?? [];
    if (!marks) continue;
    if (open) { if (!info && marks.startsWith(open)) open = ''; }
    else if (!indent) open = marks; // one that is indented ends with its list
  }
  return open ? body + '\n' + open : body;
}

/** Opens Logbook, and saves passages from chats as new entries there, each with a link back to its chat. */
export function logbookNotes(server: McpServer & { url: string }, callMcpTool: ReturnType<typeof mcpConnections>['call']): ExtensionFetch {
  // Requests for the same passage at the same time make one entry.
  const saves = new Map<string, Promise<string>>();

  async function call(tool: string, args: Record<string, unknown>) {
    const { isError, content } = await callMcpTool(server, 'logbook', tool, args);
    const answer = content.find(part => part.type === 'text')?.text ?? '';
    // A single shorter passage from the same message cannot be a match.
    if (isError && tool === 'read' && /^This note ends at line \d+\.$/.test(answer)) return '';
    if (isError) throw new SaveError((tool === 'write' ? 'Logbook did not save this. '
      : 'Could not check for an existing note. Check that Pilot’s key can search and read Logbook, then try again. ') + answer);
    return answer;
  }

  /** Finds the note that has exactly this text, among those with the same link back. */
  async function find(text: string, link: string) {
    const answer = await call('search', { query: `"${link}"`, limit: 50, lines: 1 });
    // Newer Logbooks quote paths and include the weekday and time zone.
    const path = (name: string): string => name.startsWith('"') && name.endsWith('"') ? JSON.parse(name) : name;
    const hits = /^(.+) {2}\((?:\w{3} )?[\d-]+ [\d:]+(?: [+-][\d:]+)?(?:, pinned)?\)$/gm;
    const paths = Array.from(answer.matchAll(hits), match => path(match[1]!));
    if (!paths.length) return;
    // With the last line of a note, Logbook tells its version, which starts like the hash of its text.
    const notes = await call('read', { paths, line: text.split('\n').length - 1 });
    const version = hash('sha256', text).slice(0, 10);
    const found = notes.matchAll(/^(?:\w+ )?=== (.+) {2}\(version (\w+),/gm).find(match => match[2] === version);
    if (found) return path(found[1]!);
  }

  async function save(body: string, chat: URL, title: string) {
    const label = title.trim().replace(/\s+/g, ' ').replace(/[\\[\]<`#]/g, '\\$&') || 'Conversation';
    const link = `](${chat.href.replaceAll('(', '%28').replaceAll(')', '%29')}) #pilot`;
    const text = `${closeCode(body)}\n\nFrom [${label}${link}\n`;
    // It may be there from a save whose answer was lost.
    let note = await find(text, link);
    if (!note) {
      // Without a path, Logbook makes a new entry in its logs.
      const answer = await call('write', { text });
      note = savedPath(answer);
    }
    return new URL(note ? notePage(note) : '/log', server.url).href;
  }

  return async (request, path) => {
    const reply = (value: object, status: number) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
    // Only the server knows the address. Logbook has its own sign-in.
    // A note of a chat opens by its path, always on the Logbook that Pilot is connected to.
    const note = new URL(request.url).searchParams.get('path');
    const page = path === '/open' ? logbookPath(note) ? notePage(note) : '/' : path === '/new' ? '/log/new' : undefined;
    if (page && request.method === 'GET') return Response.redirect(new URL(page, server.url).href);
    if (path !== '/notes' || request.method !== 'POST') return reply({ error: 'Unknown Logbook endpoint.' }, 404);
    const data: unknown = await request.json().catch(() => null);
    const chat = passage.check(data) && URL.parse(data.source.url);
    if (!chat || !/^https?:$/.test(chat.protocol)) return reply({ error: 'Expected text and the chat it comes from.' }, 400);
    const body = data.body.trimEnd();
    const key = chat.href + '\n' + body;
    try {
      return reply({ url: await saves.getOrInsertComputed(key, () => save(body, chat, data.source.title)) }, 201);
    } catch (error) {
      if (error instanceof SaveError) return reply({ error: error.message }, 502);
      console.warn('Logbook did not confirm the save.');
      return reply({ error: 'Logbook did not confirm the save. Check that it is running and that Pilot’s key may write, then try again.' }, 502);
    } finally {
      saves.delete(key);
    }
  };
}
