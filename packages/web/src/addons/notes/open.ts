import { writable } from 'svelte/store';
import type { UiContext } from '../../lib/ui-extensions';

export const id = 'addon.notes';
// Keep the request until the view mounts, including the first lazy import.
type Target = { view: 'resume' | 'new' | 'note'; id?: string; record?: object };
export const noteRequest = writable<Target | undefined>();
export function openNote(context: UiContext, target: Target) {
  noteRequest.set(target);
  context.showPanel(id);
}
