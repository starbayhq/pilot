const starters = [
  ['Explain a concept', 'Help me understand this concept with a concrete example: '],
  ['Research recent news', 'Research the latest news on this topic, check the dates, and link to the sources: '],
  ['Compare options', 'Help me weigh the trade-offs between these options: '],
  ['Polish a draft', 'Polish this draft for clarity while keeping my voice: '],
  ['Plan a project', 'Break this project into steps and help me choose where to start: '],
  ['Debug a problem', 'Help me debug this issue. Here is what I expected and what happened: '],
  ['Review a patch', 'Review this patch and highlight the most consequential issues: ']
];

/** Puts the prompt before the draft, in place of another one that is there. */
function insert(context, prompt) {
  const previous = starters.find(([, other]) => context.draft.startsWith(other))?.[1] ?? '';
  context.setDraft(prompt + context.draft.slice(previous.length));
}

const styles = new CSSStyleSheet();
styles.replaceSync(`
  .starters-button { anchor-name:--pilot-starters; display:inline-flex; align-items:center; justify-content:center; gap:.35rem;
    height:var(--composer-control); padding:0 .5rem; color:var(--muted); background:transparent; border:0; font-size:.8rem; }
  .starters-button:has(+ :popover-open) { color:var(--pilot-foreground); background:var(--tint); }
  .starters-button svg { width:16px; height:16px; fill:none; stroke:currentColor; stroke-width:1.6; stroke-linecap:round; stroke-linejoin:round; }
  .starters-menu { padding:.25rem; min-width:11rem; max-height:min(32rem,70dvh); overflow:auto; border:1px solid var(--control-border);
    border-radius:var(--radius); color:var(--pilot-foreground); background:var(--pilot-background); }
  @supports (bottom:anchor(top)) {
    .starters-menu { position-anchor:--pilot-starters; inset:auto; bottom:calc(anchor(top) + .4rem); right:anchor(right);
      position-try-fallbacks:flip-inline,flip-block; margin:0; }
  }
  .starters-menu button { display:block; width:100%; padding:.55rem .65rem; border:0; background:transparent; font-size:.85rem; text-align:start; }
  @container (max-width:27rem) {
    .starters-button { width:var(--composer-control); padding:0; }
    .starters-button span { display:none; }
  }
  @media (pointer:coarse) { .starters-menu button { min-height:44px; } }
`);

function composerActions(element, context) {
  const button = document.createElement('button'), menu = document.createElement('div');
  Object.assign(button, { type: 'button', className: 'starters-button', title: 'Conversation starters', ariaLabel: 'Conversation starters', popoverTargetElement: menu });
  button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 17c0-3-3.5-3.5-3.5-8a6.5 6.5 0 1 1 13 0c0 4.5-3.5 5-3.5 8z M9.5 20h5m-4 2h3"/></svg><span>Starters</span>';
  Object.assign(menu, { className: 'starters-menu', popover: 'auto', role: 'group', ariaLabel: 'Conversation starters' });
  for (const [label, prompt] of starters) {
    const choice = menu.appendChild(document.createElement('button'));
    Object.assign(choice, { type: 'button', textContent: label, onclick() { menu.hidePopover(); insert(context, prompt); } });
  }
  document.adoptedStyleSheets.push(styles);
  function update(next) {
    context = next;
    button.disabled = !context.canEditDraft;
    if (context.conversationId) element.replaceChildren();
    else if (!button.isConnected) element.append(button, menu);
  }
  update(context);
  return { update, destroy() { document.adoptedStyleSheets = document.adoptedStyleSheets.filter(sheet => sheet !== styles); } };
}

export default {
  composerActions,
  commands: [{
    command: '/starter',
    label: 'Insert a prompt starter',
    available: context => context.canEditDraft && !context.conversationId,
    run: context => insert(context, starters[0][1])
  }]
};
