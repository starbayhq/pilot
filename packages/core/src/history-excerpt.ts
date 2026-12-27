import type { Message } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';

/** The start and the end of a long text, with the omission marked. */
export function excerpt(text: string, limit: number) {
  if (text.length <= limit) return text;
  const side = Math.floor((limit - 50) / 2); // Leave room for the omission notice.
  return `${text.slice(0, side)}\n[... ${text.length - 2 * side} characters omitted ...]\n${text.slice(-side)}`.toWellFormed();
}

// What a summary request contains of a message. Pi leaves out images and thinking.
function visibleText(message: Message) {
  if (message.role !== 'assistant') return contentText(message.content);
  return message.content.flatMap(block => block.type === 'text' ? [block.text]
    : block.type === 'toolCall' ? [`${block.name}(${JSON.stringify(block.arguments)})`] : []).join('\n');
}
// Each message also gets a role label.
const size = (message: Message) => visibleText(message).length + 20;

function shorten(message: Message, limit: number): Message {
  const text = visibleText(message);
  return text.length <= limit ? message : { ...message, content: [{ type: 'text', text: excerpt(text, limit) }] } as Message;
}

/**
 * Fit a conversation into `limit` characters. The newest messages keep their full text, older ones an excerpt, and the
 * oldest are left out. The first message always stays: it is the previous summary or the original request.
 */
export function shortenHistory(messages: readonly Message[], limit: number): Message[] {
  const source = messages.filter(message => message.role !== 'system');
  if (source.reduce((sum, message) => sum + size(message), 0) <= limit) return source;
  const first = shorten(source[0], limit / 3);
  let room = limit - size(first);
  let full = room * 3 / 4;
  const kept: Message[] = [];
  let index = source.length - 1;
  for (; index > 0; index--) {
    const message = source[index];
    full -= size(message);
    const part = full >= 0 ? message : shorten(message, message.role === 'user' ? 1000 : 300);
    room -= size(part);
    if (room < 0) break;
    kept.push(part);
  }
  const note: Message[] = index ? [{ role: 'user', timestamp: source[index].timestamp,
    content: `[Pilot left out ${index} earlier ${index === 1 ? 'message' : 'messages'} here to fit the model.]` }] : [];
  return [first, ...note, ...kept.reverse()];
}

const labels = { user: 'User', assistant: 'Assistant', toolResult: 'Tool result', system: 'System' };
/** A conversation as plain text of up to about `limit` characters. */
export function historyText(messages: readonly Message[], limit: number) {
  return shortenHistory(messages, limit).map(message => `${labels[message.role]}: ${visibleText(message)}`).join('\n\n');
}

/** A summary without a model, up to 45,000 characters and about an eighth of `window` tokens. */
export function historyExcerpt(messages: readonly Message[], window = 90_000) {
  return 'Excerpts of the earlier messages. No model summarized them. Read files again and check the current state before you rely on details.\n\n'
    + historyText(messages, Math.min(45_000, window / 2));
}
