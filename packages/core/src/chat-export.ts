import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { CompactionEntry, ResetEntry, type Conversation } from '@earendil-works/pi-durable';
import { Chat } from './chat.ts';
import { readSearchMetadata } from './search-metadata.ts';
import { approvalDenied, chatMessage, readPages } from './view.ts';

// Keep names on a single line and prevent them from adding markup or changing a link's destination.
const label = (text: string) => text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, ' ').replace(/[\\[\]>`*_~#|&]/g, '\\$&').replaceAll('<', '&lt;');

// Keep fenced code verbatim. Neither an unfinished fence nor a link definition may affect the next speaker.
function prose(text: string) {
  let fence = '', indent = 0;
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map(line => {
    // A fence at the margin opens in every context, so move those in lists there.
    const [, space, run, info] = /^( *)(`{3,}|~{3,})([^`]*)$/.exec(line) ?? [];
    if (fence) {
      if (run?.startsWith(fence) && !info.trim()) { fence = ''; return run; }
      return line.slice(Math.min(indent, line.search(/[^ ]|$/)));
    }
    if (run) { fence = run; indent = space.length; return run + info; }
    return line.replace(/<(?=[a-z!?/])/gi, '&lt;').replace(/!\[/g, '&#33;[').replace(/\](?=[ \t]*:|\((?!https?:\/\/))/gi, '&#93;')
      .replace(/^([ \t>*+\-\d.)]*)#/, '$1\\#').replace(/^( {0,3})(?==+[ \t]*$)/, '$1\\').replace(/^ {0,3}-+[ \t]*$/, '***')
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
      '\n\nTool steps show names and flag failed or denied calls. Arguments and output can contain private data and are omitted.\n';
    if (!maxEntryId) return;
    // Results may arrive out of order or on the next page. Call IDs can repeat in later rounds.
    const calls: { id: string; name: string }[] = [];
    const errors = new Map<string, string>();
    function* toolSteps() {
      for (const { id, name } of calls) yield '\n- Tool · `' + name.slice(0, 80).replace(/[^\w.:-]/g, '-') + '`' + (errors.get(id) ?? '') + '\n';
      calls.length = 0;
      errors.clear();
    }
    const pages = readPages(cursor => chat.entries({ order: 'ascending', maxEntryId }, 4, cursor, context), signal);
    for await (const entries of pages) for (const entry of entries) {
      if (CompactionEntry.is(entry) || ResetEntry.is(entry)) continue;
      for (const [index, message] of (entry.model ?? []).entries()) {
        if (message.role === 'assistant' || message.role === 'user') yield* toolSteps();
        if (message.role === 'assistant') {
          const text = contentText(message.content);
          if (text) yield '\n## Pilot\n\n' + prose(text) + (/^(?:error|aborted|length)$/.test(message.stopReason) ? '\n\n(This reply was cut off.)\n' : '\n');
          for (const { status } of readSearchMetadata(message).searches ?? []) {
            yield '\n- Tool · Web search' + (status === 'failed' ? ' · failed' : '') + '\n';
          }
          for (const part of message.content) if (part.type === 'toolCall') calls.push({ id: part.id, name: part.name });
        } else if (message.role === 'toolResult' && message.isError) {
          errors.set(message.toolCallId, approvalDenied(entry) ? ' · denied' : ' · failed');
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
    yield* toolSteps();
  }
  return { title, markdown: markdown() };
}
