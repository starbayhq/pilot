import type { UserMessage } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';

/** Routine prompts from older versions are plain strings with no occurrence information. */
export function routineTime({ content }: UserMessage) {
  const first = Array.isArray(content) && content.length === 1 && content[0];
  return first && first.type === 'text' && 'routineTime' in first && typeof first.routineTime === 'string' ? ' ' + first.routineTime : '';
}

function requestTimeContext(timestamp: number) {
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) return;
  const time = new Date(timestamp);
  if (!Number.isFinite(time.getTime())) return;
  return `<pilot_request_time>${time.toISOString()} (fixed UTC timestamp)</pilot_request_time>`;
}

/** Request-only context: old messages retain their original, cache-stable time. */
export function withRequestTime(message: UserMessage): UserMessage {
  const context = requestTimeContext(message.timestamp);
  if (!context) return message;
  const occurrence = routineTime(message);
  const content = typeof message.content === 'string' || occurrence
    ? [{ type: 'text' as const, text: contentText(message.content) }] : message.content;
  return { ...message, content: [{ type: 'text', text: context + occurrence }, ...content] };
}

/** Local echo displays the user's text rather than request-only context. */
export function withoutRequestTime(message: UserMessage): UserMessage['content'] {
  const content = message.content;
  const first = Array.isArray(content) && content[0];
  const context = requestTimeContext(message.timestamp);
  return context && first && first.type === 'text' && first.text.startsWith(context)
    ? content.slice(1) : content;
}
