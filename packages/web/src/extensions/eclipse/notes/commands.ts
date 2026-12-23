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

export const noteCommands: UiCommand[] = [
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
