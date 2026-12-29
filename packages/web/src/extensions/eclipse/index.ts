import type { UiExtension } from '../../lib/ui-extensions';
import Appearance from './Appearance.svelte';
import Home from './Home.svelte';
import HeaderActions from './HeaderActions.svelte';
import { lazyDialog } from '../../lib/lazy-dialog';
import { logbook } from './notes/api.js';
import { logbookAvailable, noteCommands, notesAvailable, searchNotes } from './notes/commands';

const loadNotes = lazyDialog(() => import('./Notes.svelte'));

export default {
  id: 'eclipse',
  usesHostExtensions: true,
  appearance: Appearance,
  newConversation: Home,
  headerActions: HeaderActions,
  panel: context => logbookAvailable(context) ? { title: 'Logbook', href: logbook + 'open' }
    : notesAvailable(context) ? { title: 'Notes', load: loadNotes } : undefined,
  commands: noteCommands,
  search: searchNotes
} satisfies UiExtension;
