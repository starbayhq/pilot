import type { UiContext } from '../../lib/ui-extensions';

type Starter = [label: string, prompt: string];

export const starters: Starter[] = [
  ['Explain a concept', 'Help me understand this concept with a concrete example: '],
  ['Research recent news', 'Research the latest news on this topic, check the dates, and link to the sources: '],
  ['Compare options', 'Help me weigh the trade-offs between these options: '],
  ['Polish a draft', 'Polish this draft for clarity while keeping my voice: '],
  ['Plan a project', 'Break this project into steps and help me choose where to start: '],
  ['Debug a problem', 'Help me debug this issue. Here is what I expected and what happened: '],
  ['Review a patch', 'Review this patch and highlight the most consequential issues: ']
];

const prefixes = starters.map(([, prompt]) => prompt);

export function insertStarter(context: UiContext, prompt: string) {
  const previous = prefixes.find(prefix => context.draft.startsWith(prefix));
  context.setDraft(prompt + context.draft.slice(previous?.length ?? 0));
}
