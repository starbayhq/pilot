import type { UiCommand } from './ui-extensions';

// Goes into the message box, so that the owner can change it before sending.
const handoff = `Write a handoff note, so that a new chat can go on with this work without reading this one. Use a clear title and at most 250 words:

- What I want, and what we agreed
- Limits and decisions that still apply
- Where the work is: workspace, branch and files
- What was checked, and how
- What is still open, and the next step

Say what nobody has checked. Leave out passwords, keys and tokens.`;

/** An add-on can take this name. */
export const defaultCommands: readonly UiCommand[] = [
  { command: '/handoff', label: 'Write a handoff note', available: context => context.canEditDraft && !!context.conversationId,
    run: context => context.setDraft([handoff, context.draft].filter(Boolean).join('\n\n')) }
];
