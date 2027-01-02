import type { ConversationSummary } from '@starbayhq/pilot-core/contracts';
import { markLabels, type ChatWorkspace } from './chat-workspace.svelte';

const key = 'pilot.notifications';
// A phone suspends a page in the background, so a messenger has to reach its owner.
const supported = 'Notification' in window && window.isSecureContext && !matchMedia('(pointer: coarse)').matches;

/** Whether this browser shows a notification when a chat needs the owner. `undefined`: it can’t. */
export const notifications = $state<{ state?: 'on' | 'off' | 'blocked' }>({});
function update() {
  let wanted = false;
  try { wanted = localStorage.getItem(key) !== null; } catch { /* It stays off without storage. */ }
  notifications.state = !supported ? undefined : Notification.permission === 'denied' ? 'blocked' : wanted && Notification.permission === 'granted' ? 'on' : 'off';
}
update();

export async function toggleNotifications() {
  const on = notifications.state !== 'on';
  // Browsers ask only in answer to a click.
  if (on && await Notification.requestPermission() === 'granted') localStorage.setItem(key, '1');
  else localStorage.removeItem(key);
  update();
}

/** Tell the owner about chats while they look at something else. Needs a component to live in. */
export function watchNotifications(workspace: ChatWorkspace, open: (row: ConversationSummary) => void) {
  const shown = new Map<string, Notification>();
  let known = new Map<string, string>(), answering = '';
  /** The owner is back. */
  function clear() {
    for (const notice of shown.values()) notice.close();
    shown.clear();
  }
  function show(row: ConversationSummary, body: string) {
    shown.get(row.id)?.close();
    // Tabs of the same Pilot share the tag, so that one of them wins.
    const notice = new Notification(row.title, { body, tag: 'pilot-' + row.id, icon: import.meta.env.BASE_URL + 'brand/icon-192.png' });
    notice.onclick = () => { window.focus(); clear(); open(row); };
    shown.set(row.id, notice);
  }
  $effect(() => {
    const needs = new Map(workspace.attention.map(row => [row, `${workspace.mark(row.id)} ${workspace.unread(row.id)?.replies ?? ''}`]));
    const { id, running, current } = workspace.active;
    const row = workspace.byId.get(id), away = notifications.state === 'on' && !document.hasFocus();
    if (away) {
      for (const [row, reason] of needs) if (known.get(row.id) !== reason) show(row, markLabels[workspace.mark(row.id) as keyof typeof markLabels]);
      // A page in another window counts as read, although nobody can be looking at it.
      const ended = answering === id && !running && (current?.status === 'idle' || current?.status === 'failed');
      if (ended && row && !needs.has(row)) show(row, markLabels[current.status === 'failed' ? 'failed' : 'new']);
    }
    for (const id of known.keys()) if (![...needs.keys()].some(row => row.id === id)) { shown.get(id)?.close(); shown.delete(id); }
    known = new Map([...needs].map(([row, reason]) => [row.id, reason]));
    answering = running ? id : '';
  });
  return clear;
}
