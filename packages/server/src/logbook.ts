import { createHash } from 'node:crypto';
import { compile, obj, str } from '@earendil-works/pi-schema';
import type { ExtensionFetch } from './extensions.ts';
import type { mcpConnections } from './mcp-connections.ts';
import type { McpServer } from './mcp-config.ts';

const passage = compile(obj({
  id: str({ minLength: 1 }), body: str({ minLength: 1 }), source: obj({ url: str(), title: str() })
}));

class SaveError extends Error {}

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
    const version = createHash('sha256').update(text).digest('hex').slice(0, 10);
    const found = Array.from(notes.matchAll(/^(?:\w+ )?=== (.+) {2}\(version (\w+),/gm)).find(match => match[2] === version);
    if (found) return path(found[1]!);
  }

  async function save(body: string, chat: URL, title: string) {
    const label = title.trim().replace(/\s+/g, ' ').replace(/[\\[\]<`#]/g, '\\$&') || 'Conversation';
    const link = `](${chat.href.replaceAll('(', '%28').replaceAll(')', '%29')}) #pilot`;
    const text = `${closeCode(body.trimEnd())}\n\nFrom [${label}${link}\n`;
    // It may be there from a save whose answer was lost.
    let note = await find(text, link);
    if (!note) {
      // Without a path, Logbook makes a new entry in its logs.
      const answer = await call('write', { text });
      note = /^Saved (.+), version \w+\.(?:\n|$)/.exec(answer)?.[1];
    }
    return new URL(note ? '/note/' + note.split('/').map(encodeURIComponent).join('/') : '/log', server.url).href;
  }

  return async (request, path) => {
    const reply = (value: object, status: number) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
    // Only the server knows the address. Logbook has its own sign-in.
    const page = path === '/open' ? '/' : path === '/new' ? '/log/new' : undefined;
    if (page && request.method === 'GET') return Response.redirect(new URL(page, server.url).href);
    if (path !== '/notes' || request.method !== 'POST') return reply({ error: 'Unknown Logbook endpoint.' }, 404);
    const data: unknown = await request.json().catch(() => null);
    const chat = passage.check(data) && URL.parse(data.source.url);
    if (!chat || !/^https?:$/.test(chat.protocol)) return reply({ error: 'Expected text and the chat it comes from.' }, 400);
    const key = chat.href + '\n' + data.body.trimEnd();
    try {
      return reply({ url: await saves.getOrInsertComputed(key, () => save(data.body, chat, data.source.title)) }, 201);
    } catch (error) {
      if (error instanceof SaveError) return reply({ error: error.message }, 502);
      console.warn('Logbook did not confirm the save.');
      return reply({ error: 'Logbook did not confirm the save. Check that it is running and that Pilot’s key may write, then try again.' }, 502);
    } finally {
      saves.delete(key);
    }
  };
}
