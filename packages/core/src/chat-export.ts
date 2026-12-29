import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { CompactionEntry, ResetEntry, type Conversation } from '@earendil-works/pi-durable';
import { Chat } from './chat.ts';
import { readSearchMetadata } from './search-metadata.ts';
import { chatMessage, readPages } from './view.ts';

// Keep names on a single line and prevent them from adding markup or changing a link's destination.
const label = (text: string) => text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, ' ').replace(/[\\[\]>`*_~#|&]/g, '\\$&').replaceAll('<', '&lt;');

// Keep fenced code verbatim. Neither an unfinished fence nor a link definition may affect the next speaker.
function prose(text: string) {
  let fence = '';
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map(line => {
    if (fence) {
      if (/^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1].startsWith(fence)) fence = '';
      return line;
    }
    const open = /^(`{3,}|~{3,})(?:[ \t]*[\w.+#-]+)?[ \t]*$/.exec(line);
    if (open) { fence = open[1]; return line; }
    return line.replace(/<(?=[a-z!?/])/gi, '&lt;').replace(/\](?=[ \t]*[(:])/g, '&#93;').replace(/^( {0,3})#/, '$1\\#')
      .replace(/`{3,}|~{3,}/g, run => ('\\' + run[0]).repeat(run.length));
  });
  if (fence) lines.push(fence);
  return lines.join('\n');
}

export async function chatExport(chat: Conversation, base: string, signal: AbortSignal) {
  const { title, createdAt, maxEntryId } = await chat.commit(async tx => {
    const { title, createdAt } = await tx.doc(Chat, chat.id);
    return { title, createdAt, maxEntryId: await tx.latestEntryId(chat.id) };
  }, context);
  async function* markdown() {
    yield '# ' + label(title) + '\n\n' + new Date(createdAt).toISOString().slice(0, 10) +
      '\n\nTool steps show names only. Arguments and output can contain private data and are omitted.\n';
    if (!maxEntryId) return;
    const pages = readPages(cursor => chat.entries({ order: 'ascending', maxEntryId }, 4, cursor, context), signal);
    for await (const entries of pages) for (const entry of entries) {
      if (CompactionEntry.is(entry) || ResetEntry.is(entry)) continue;
      for (const [index, message] of (entry.model ?? []).entries()) {
        if (message.role === 'assistant') {
          const text = contentText(message.content);
          if (text) yield '\n## Pilot\n\n' + prose(text) + '\n';
          for (const _ of readSearchMetadata(message).searches ?? []) yield '\n- Tool · Web search\n';
          for (const part of message.content) if (part.type === 'toolCall') yield '\n- Tool · `' + part.name.slice(0, 80).replace(/[^\w.:-]/g, '-') + '`\n';
        } else if (message.role === 'user') {
          const row = chatMessage(entry, message, index);
          if (row.role !== 'user') continue;
          yield '\n## ' + (row.routineName ? 'Routine · ' + label(row.routineName) : 'You') + '\n\n' + prose(row.text) + '\n';
          for (const file of row.attachments ?? []) {
            const path = 'id' in file ? '/api/v1/uploads/' + encodeURIComponent(file.id) : '/chats/' + chat.id + '#message-' + row.id;
            yield '\n- [' + label(file.name) + '](' + base + path + ')\n';
          }
        }
      }
    }
  }
  return { title, markdown: markdown() };
}
