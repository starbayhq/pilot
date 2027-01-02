export function lazyDialog<T>(load: () => Promise<{ default: T }>) {
  let component: T | undefined;
  let pending: Promise<T> | undefined;
  return () => component ?? (pending ??= load().then(module => component = module.default));
}

/** Ask before a dialog closes over unsaved changes. Escape, the backdrop and Close share this rule. */
export function confirmDiscard(dirty: boolean) {
  return !dirty || window.confirm('Discard changes?');
}

/** Chromium closes a dialog on a repeated Escape even if its cancel event is refused. Answer the key instead. */
export function escapeDialog(event: KeyboardEvent & { currentTarget: HTMLDialogElement }, dirty: boolean) {
  if (event.key !== 'Escape' || event.isComposing || !dirty) return;
  event.preventDefault();
  if (confirmDiscard(dirty)) event.currentTarget.close();
}

/**
 * Browsers report a closed dialog in their next frame. On a slow one, the page still took the dialog for open when the owner
 * opened it again, and the late report then closed the new one. Report it at once, and only once.
 */
export function reportClosedDialogs() {
  function report(dialog: HTMLDialogElement) {
    let reported = false;
    dialog.addEventListener('close', function hear(event) {
      if (event.isTrusted) dialog.removeEventListener('close', hear, true);
      if (reported) event.stopImmediatePropagation();
      reported = true;
    }, true);
    const close = () => { if (!reported) dialog.dispatchEvent(new Event('close')); };
    if (document.activeElement !== document.body) return close();
    // The browser is about to return the focus. What hears about the closed dialog can look for it.
    window.addEventListener('focusin', close, { once: true });
    setTimeout(close);
  }
  new MutationObserver(changes => {
    for (const dialog of new Set(changes.map(change => change.target))) if (dialog instanceof HTMLDialogElement && !dialog.open) report(dialog);
  }).observe(document, { subtree: true, attributeFilter: ['open'] });
}
