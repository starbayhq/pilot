import { lazyDialog } from '../../lib/lazy-dialog';
import type { UiExtension } from '../../lib/ui-extensions';
import { request, saveNote } from './api.js';
import { id, openNote } from './open';
import Unsaved from './Unsaved.svelte';

const load = lazyDialog(() => import('./Notes.svelte'));

export default {
  id,
  headerActions: Unsaved,
  panel: () => ({ title: 'Notes', load }),
  commands: [
    { command: '/notes', label: 'Open notes', run: context => openNote(context, { view: 'resume' }) },
    { command: '/new-note', label: 'New note', run: context => openNote(context, { view: 'new' }) }
  ],
  selectionActions: [{ label: 'Save note', async run(passage, context) {
    const { conversationId } = context, record = await saveNote(passage);
    if (context.conversationId === conversationId) openNote(context, { view: 'note', record });
  } }],
  async search(query, context) {
    const term = query.trim().toLocaleLowerCase();
    if (!term || term.startsWith('/')) return [];
    const { notes }: { notes: { id: string; title: string }[] } = await request('?scope=title&q=' + encodeURIComponent(term) + '&limit=12');
    return notes.filter(note => note.title.toLocaleLowerCase().includes(term)).slice(0, 12).map(note => ({
      id: 'note-' + note.id,
      label: note.title || 'Untitled',
      run() { openNote(context, { view: 'note', id: note.id }); }
    }));
  }
} satisfies UiExtension;
