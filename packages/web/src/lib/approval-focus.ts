/** Move focus to the first open request in a transcript. */
export function focusRequest(transcript: Element) {
  const card = transcript.querySelector<HTMLElement>('section[aria-label="Workspace approval"]');
  if (!card) return;
  card.tabIndex = -1;
  card.focus({ preventScroll: true });
  return card;
}

/**
 * A decision removes the card that held focus. Move on to the next request, or wait for it on the row of the
 * newest tool call. Message takes no focus here, because a held Enter key would send its draft.
 */
export function followRequests(transcript: Element, flow: Element) {
  let target: HTMLElement | undefined;
  const observer = new MutationObserver(settle);
  function settle() {
    // Focus elsewhere means that the owner has moved on. Focus on the page itself means that a row was replaced.
    const active = document.activeElement;
    if (!transcript.isConnected || (target?.isConnected ? active !== target : active !== document.body)) return observer.disconnect();
    const next = focusRequest(transcript);
    if (next) target = next;
    else if (!target?.isConnected) {
      target = [...flow.querySelectorAll<HTMLElement>(':scope > .activity > .activity-line, :scope > .delegation-head > button:first-child')].at(-1);
      target?.focus({ preventScroll: true });
    }
  }
  observer.observe(transcript, { childList: true, subtree: true });
  settle();
}
