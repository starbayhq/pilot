import { writable } from 'svelte/store';
import type { UiCommand, UiContext, UiSearchResult } from '../../../lib/ui-extensions';
import { logbook, request } from './api.js';

export function notesAvailable(context: UiContext) {
  return context.hostExtensions?.includes('eclipse') ?? false;
}

export function logbookAvailable(context: UiContext) {
  return context.hostExtensions?.includes('mcp.logbook') ?? false;
}

const available = (context: UiContext) => logbookAvailable(context) || notesAvailable(context);
// Keep the request until the view mounts, including the first lazy import.
type Target = { view: 'resume' | 'new' | 'note'; id?: string; record?: object };
export const noteRequest = writable<Target | undefined>();
export function openNote(context: UiContext, target: Target) {
  noteRequest.set(target);
  context.showPanel('eclipse');
}
const run = (path: 'open' | 'new') => (context: UiContext) => {
  if (notesAvailable(context)) openNote(context, { view: path === 'new' ? 'new' : 'resume' });
  else window.open(logbook + path, '_blank', 'noreferrer');
};

// Goes into the message box, so that the owner can change it before sending.
const handoff = `Write a handoff note, so that a new chat can go on with this work without reading this one. Use a clear title and at most 250 words:

- What I want, and what we agreed
- Limits and decisions that still apply
- Where the work is: workspace, branch and files
- What was checked, and how
- What is still open, and the next step

Say what nobody has checked. Leave out passwords, keys and tokens.`;

export const noteCommands: UiCommand[] = [
  { command: '/handoff', label: 'Write a handoff note', available: context => context.canEditDraft && !!context.conversationId,
    run: context => context.setDraft([handoff + (logbookAvailable(context) ? ' Save it as a new note in Logbook and tell me its title. If you cannot save it, write it in your reply.' : ''),
      context.draft].filter(Boolean).join('\n\n')) },
  { command: '/notes', label: 'Open notes', available, run: run('open') },
  { command: '/new-note', label: 'New note', available, run: run('new') },
  { command: '/logbook', label: 'Open Logbook', available: logbookAvailable, run: () => { window.open(logbook + 'open', '_blank', 'noreferrer'); } }
];

export async function searchNotes(query: string, context: UiContext): Promise<UiSearchResult[]> {
  const term = query.trim().toLocaleLowerCase();
  if (!notesAvailable(context) || !term || term.startsWith('/')) return [];
  const { notes }: { notes: { id: string; title: string }[] } =
    await request('?scope=title&q=' + encodeURIComponent(term) + '&limit=12');
  return notes.filter(note => note.title.toLocaleLowerCase().includes(term)).slice(0, 12).map(note => ({
    id: 'note-' + note.id,
    label: note.title || 'Untitled',
    run() { openNote(context, { view: 'note', id: note.id }); }
  }));
}
