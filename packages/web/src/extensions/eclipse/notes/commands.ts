import type { UiCommand, UiContext, UiSearchResult } from '../../../lib/ui-extensions';
import { logbook, request } from './api.js';

export function notesAvailable(context: UiContext) {
  return context.hostExtensions?.includes('eclipse') ?? false;
}

export function logbookAvailable(context: UiContext) {
  return context.hostExtensions?.includes('mcp.logbook') ?? false;
}

const available = (context: UiContext) => logbookAvailable(context) || notesAvailable(context);
const run = (inLogbook: string, event: string) => (context: UiContext) => {
  if (logbookAvailable(context)) window.open(logbook + inLogbook, '_blank', 'noreferrer');
  else window.dispatchEvent(new Event(event));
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
  { command: '/notes', label: 'Open notes', available, run: run('open', 'eclipse:notes') },
  { command: '/new-note', label: 'New note', available, run: run('new', 'eclipse:new-note') }
];

export async function searchNotes(query: string, context: UiContext): Promise<UiSearchResult[]> {
  const term = query.trim().toLocaleLowerCase();
  if (logbookAvailable(context) || !notesAvailable(context) || !term || term.startsWith('/')) return [];
  const { notes }: { notes: { id: string; title: string }[] } =
    await request('?scope=title&q=' + encodeURIComponent(term) + '&limit=12');
  return notes.filter(note => note.title.toLocaleLowerCase().includes(term)).slice(0, 12).map(note => ({
    id: 'note-' + note.id,
    label: note.title || 'Untitled',
    run() { window.dispatchEvent(new CustomEvent('eclipse:note', { detail: note.id })); }
  }));
}
