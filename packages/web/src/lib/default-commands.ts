import { api, apiPath } from './api';
import type { UiCommand, UiContext, UiSelectionAction } from './ui-extensions';

const logbook = 'extensions/mcp.logbook/';
const hasLogbook = (context: UiContext) => context.hostExtensions?.includes('mcp.logbook') ?? false;
const openLogbook = (page: 'open' | 'new') => () => { window.open(apiPath(logbook + page), '_blank', 'noreferrer'); };

// Goes into the message box, so that the owner can change it before sending.
const handoff = `Write a handoff note, so that a new chat can go on with this work without reading this one. Use a clear title and at most 250 words:

- What I want, and what we agreed
- Limits and decisions that still apply
- Where the work is: workspace, branch and files
- What was checked, and how
- What is still open, and the next step

Say what nobody has checked. Leave out passwords, keys and tokens.`;

/** An add-on can take any of these names. With Notes on, `/notes` and `/new-note` are about its own notes. */
export const defaultCommands: readonly UiCommand[] = [
  { command: '/handoff', label: 'Write a handoff note', available: context => context.canEditDraft && !!context.conversationId,
    run: context => context.setDraft([handoff + (hasLogbook(context) ? ' Save it as a new note in Logbook and tell me its title. If you cannot save it, write it in your reply.' : ''),
      context.draft].filter(Boolean).join('\n\n')) },
  { command: '/logbook', label: 'Open Logbook', available: hasLogbook, run: openLogbook('open') },
  { command: '/notes', label: 'Open notes', available: hasLogbook, run: openLogbook('open') },
  { command: '/new-note', label: 'New note', available: hasLogbook, run: openLogbook('new') }
];

export const defaultSelectionActions: readonly UiSelectionAction[] = [
  { label: 'Save to Logbook', available: hasLogbook,
    run: async passage => ({ ...await api<{ url: string }>(logbook + 'notes', 'POST', passage), label: 'Saved. Open in Logbook' }) }
];
