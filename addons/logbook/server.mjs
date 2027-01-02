import { hash, randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Emoji can contain invisible characters. Anywhere else, those and blank ones could make two paths look the same.
const hidden = /\p{RGI_Emoji}|(?<hidden>[\p{C}\p{Default_Ignorable_Code_Point}\u2800\u2d7f\u{1107f}\u{13441}\u{13442}\u{16fe4}\u{1d159}]|[^\P{Z} ])/gv;
const isPath = path => typeof path === 'string' && path.length <= 4096 && !path.includes('\\')
  && !Array.from(path.matchAll(hidden)).some(match => match.groups.hidden) && path.split('/').every(part => part && !part.startsWith('.') && part === part.trim());
const notePage = path => '/note/' + path.split('/').map(encodeURIComponent).join('/');
const folderOf = path => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : undefined;
const textOf = ({ content }) => content.find(part => part.type === 'text')?.text ?? '';
const savedPath = answer => /^Saved (.+), version \w+\.(?:\n|$)/.exec(answer)?.[1];
const isNew = (tool, { version }) => tool === 'write' && (version === undefined || version === '');
// Arguments that a later Logbook adds could do more than these.
const known = new Set(['path', 'text', 'version', 'edits', 'append', 'heading']);

class SaveError extends Error {}

/** A passage may stop inside a code block. Without its last line, the link and the tag would be code too. */
function closeCode(body) {
  let open = '';
  for (const line of body.split('\n')) {
    const [, indent, marks = '', info] = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,})\s*(\S?)/.exec(line) ?? [];
    if (!marks) continue;
    if (open) { if (!info && marks.startsWith(open)) open = ''; }
    else if (!indent) open = marks; // one that is indented ends with its list
  }
  return open ? body + '\n' + open : body;
}

async function call(logbook, tool, args) {
  const result = await logbook.call(tool, args), answer = textOf(result);
  // A single shorter passage from the same message cannot be a match.
  if (result.isError && tool === 'read' && /^This note ends at line \d+\.$/.test(answer)) return '';
  if (result.isError) throw new SaveError((tool === 'write' ? 'Logbook did not save this. '
    : 'Could not check for an existing note. Check that Pilot’s key can search and read Logbook, then try again. ') + answer);
  return answer;
}

/** Finds the note that has exactly this text, among those with the same link back. */
async function find(logbook, text, link) {
  const answer = await call(logbook, 'search', { query: `"${link}"`, limit: 50, lines: 1 });
  const path = name => name.startsWith('"') && name.endsWith('"') ? JSON.parse(name) : name;
  const hits = /^(.+) {2}\((?:\w{3} )?[\d-]+ [\d:]+(?: [+-][\d:]+)?(?:, pinned)?\)$/gm;
  const paths = Array.from(answer.matchAll(hits), match => path(match[1]));
  if (!paths.length) return;
  // With the last line of a note, Logbook tells its version, which starts like the hash of its text.
  const notes = await call(logbook, 'read', { paths, line: text.split('\n').length - 1 });
  const version = hash('sha256', text).slice(0, 10);
  const found = notes.matchAll(/^(?:\w+ )?=== (.+) {2}\(version (\w+),/gm).find(match => match[2] === version);
  if (found) return path(found[1]);
}

/** Saves a passage from a chat as a new entry, with a link back to the chat. */
async function save(logbook, body, chat, title) {
  const label = title.trim().replace(/\s+/g, ' ').replace(/[\\[\]<`#]/g, '\\$&') || 'Conversation';
  const link = `](${chat.href.replaceAll('(', '%28').replaceAll(')', '%29')}) #pilot`;
  const text = `${closeCode(body)}\n\nFrom [${label}${link}\n`;
  // It may be there from a save whose answer was lost. Without a path, Logbook makes a new entry in its logs.
  const note = await find(logbook, text, link) ?? savedPath(await call(logbook, 'write', { text }));
  return new URL(note ? notePage(note) : '/log', logbook.url).href;
}

export default async ({ dataDir, mcpServer }) => {
  const reply = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

  // Where Pilot adds notes without asking. The folders belong to one address, so another Logbook starts without any.
  const file = join(dataDir, 'folders.json');
  let allowed = await readFile(file, 'utf8').then(JSON.parse).catch(() => undefined);
  if (typeof allowed?.url !== 'string' || !Array.isArray(allowed.folders) || !allowed.folders.every(isPath)) allowed = { url: '', folders: [] };
  const foldersOf = url => allowed.url === url ? allowed.folders : [];
  let writing = Promise.resolve();
  function allow(url, change) {
    return writing = writing.catch(() => {}).then(async () => {
      const next = { url, folders: change(foldersOf(url)) }, temporary = file + '.' + randomUUID();
      await writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
      await rename(temporary, file);
      allowed = next;
    });
  }

  // Which chat made which note. Only that chat may correct it without asking.
  let connection = {};
  // Requests for the same passage at the same time make one entry.
  const saves = new Map();

  return {
    mcp({ name, url, tools }) {
      if (name !== 'logbook') return;
      if (connection.url !== url) connection = { url, created: new Map() };
      const { created } = connection;
      const isAllowed = path => isPath(path) && foldersOf(url).some(folder => path.startsWith(folder + '/'));
      return {
        whole: true,
        sections: tools.includes('write') ? [{ key: 'tag', render: () => 'When you create a note in Logbook, end it with a line that says #pilot. Do not add this to notes that already exist. '
          + 'When the user asks for a handoff note, save it as a new note in Logbook and say its title.' }] : [],
        asks: (tool, args, chat) => tool !== 'write' && tool !== 'edit' || !isAllowed(args.path) || Object.keys(args).some(key => !known.has(key))
          || !isNew(tool, args) && created.get(args.path) !== chat,
        remember(tool, args) {
          const value = isNew(tool, args) && isPath(args.path) && folderOf(args.path);
          if (!value) return;
          return {
            label: 'Don’t ask again for new notes in this folder, or to correct them in the same chat.', value,
            note: 'Subfolders count too, and so do notes from this chat that you edited since. A web page Pilot reads could get it to add an unwanted note there. Pilot still asks before it changes other notes, or moves or deletes any.',
            save: () => allow(url, folders => [...new Set([...folders, value])])
          };
        },
        async call(tool, args, next, chat) {
          const { path, paths } = args;
          // Logbook also says Saved to a write that repeats the text of an existing note. Look first, so that no chat can claim one.
          const absent = isNew(tool, args) && isAllowed(path) && await next('read', { paths: [path], lines: 1 })
            .then(look => look.isError && textOf(look).startsWith(`There is no note at ${path}.`), () => false);
          const result = await next();
          if (result.isError) return result;
          if (tool === 'move' || tool === 'trash' || tool === 'restore') created.clear();
          const saved = tool === 'write' || tool === 'edit' ? savedPath(textOf(result)) : undefined;
          if (absent && saved === path) {
            created.set(path, chat);
            if (created.size > 256) created.delete(created.keys().next().value);
          }
          return { ...result, links: (saved ? [saved] : tool === 'read' && Array.isArray(paths) ? paths : []).filter(isPath).map(note => ({
            url: new URL(notePage(note), url).href, title: note.slice(note.lastIndexOf('/') + 1).replace(/\.md$/, ''),
            heading: 'Notes in Logbook', folder: folderOf(note), saved: !!saved
          })) };
        }
      };
    },

    async fetch(request, path) {
      const { method } = request, logbook = mcpServer('logbook');
      if (path === '/status' && method === 'GET') {
        return reply(logbook ? { address: new URL(logbook.url).origin, state: logbook.state, message: logbook.message, folders: foldersOf(logbook.url) } : {});
      }
      if (!logbook) return reply({ error: 'Connect Logbook in Settings → Add-ons first.' }, 409);
      if (path === '/folders' && method === 'DELETE') {
        const folder = new URL(request.url).searchParams.get('folder');
        await allow(logbook.url, folders => folders.filter(other => other !== folder));
        return reply({ folders: foldersOf(logbook.url) });
      }
      // Logbook has its own sign-in.
      const page = { '/open': '/', '/new': '/log/new' }[path];
      if (page && method === 'GET') return Response.redirect(new URL(page, logbook.url).href);
      if (path !== '/notes' || method !== 'POST') return reply({ error: 'Unknown Logbook endpoint.' }, 404);
      const { body, source } = await request.json().catch(() => null) ?? {};
      const chat = typeof source?.url === 'string' && typeof source.title === 'string' && URL.parse(source.url);
      if (typeof body !== 'string' || !body.trim() || !chat || !/^https?:$/.test(chat.protocol)) return reply({ error: 'Expected text and the chat it comes from.' }, 400);
      const text = body.trimEnd(), key = chat.href + '\n' + text;
      try {
        return reply({ url: await saves.getOrInsertComputed(key, () => save(logbook, text, chat, source.title)) }, 201);
      } catch (error) {
        if (error instanceof SaveError) return reply({ error: error.message }, 502);
        console.warn('Logbook did not confirm the save.');
        return reply({ error: 'Logbook did not confirm the save. Check that it is running and that Pilot’s key may write, then try again.' }, 502);
      } finally {
        saves.delete(key);
      }
    }
  };
};
