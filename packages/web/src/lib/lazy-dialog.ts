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
