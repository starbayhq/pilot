import { graphemeSlice, messageLimit, type ModelInfo, type ThinkingLevel } from '@starbayhq/pilot-core/contracts';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import type { Draft, DraftAttachment } from './attachments';

/** Every saved draft of this workspace, including an extension's, starts with this key. Signing out removes them all. */
export const draftPrefix = 'pilot.draft:v2:' + import.meta.env.BASE_URL + ':';

// Keep the full edit intact. The cap applies to the final message (including text files).
export function lengthWarning(length: number) {
  const excess = length - messageLimit;
  if (excess > 0) return excess.toLocaleString() + (excess === 1 ? ' character' : ' characters') +
    ' over the ' + messageLimit.toLocaleString() + '-character limit.';
}

export function draftTitle(text: string) {
  return graphemeSlice(text.trim(), 0, 72).split(/\r?\n/, 1)[0];
}

/** The title a new chat starts with, until the model finds a better one. */
export function firstTitle({ text, attachments }: Draft) {
  return draftTitle(text.trim() || attachments[0].name) || 'New conversation';
}

// Keep file contents out of tab storage. An acknowledged upload already has an immutable server reference.
function savedFile(file: DraftAttachment): DraftAttachment {
  if (file.kind === 'upload' && typeof file.uploadId === 'string' && file.uploadId &&
    typeof file.mimeType === 'string' && Number.isFinite(file.size)) {
    const { name, mimeType, size, uploadId, secret } = file;
    return { kind: 'upload', name, mimeType, size, uploadId, ...(typeof secret === 'string' && { secret }) };
  }
  return { kind: 'missing', name: file.name };
}

function forgetSavedDraft(id: string) {
  try { sessionStorage.removeItem(draftPrefix + id); } catch { /* Storage may be disabled. */ }
}

function hasMessage(draft: Draft) {
  return !!draft.text || !!draft.attachments.length || !!draft.job || !!draft.checkQueue || (!!draft.attempt && !draft.attempt.rejected);
}

export function keepModel(draft: Draft) {
  return draft.modelChosen !== false || hasMessage(draft);
}

export function draftThinkingLevel(models: ModelInfo[], model: string, level?: ThinkingLevel | null) {
  // A saved null is an explicit choice of Auto. An unset preference follows the model.
  if (level === null) return null;
  const entry = models.find(item => item.id === model);
  // Keep the level until the catalog can tell us whether the model supports it.
  if (!entry) return level ?? null;
  return level && entry.thinkingLevels?.includes(level) ? level : entry.defaultThinkingLevel ?? null;
}

export function keepWorkspace(draft: Draft) {
  return draft.workspaceChosen !== false || draft.settings?.yolo !== undefined || draft.settings?.offline !== undefined || hasMessage(draft);
}

export class Drafts extends SvelteMap<string, Draft> {
  readonly unsaved = new SvelteSet<string>();

  override set(id: string, draft: Draft) {
    // Undo can restore the whole message. Keep its retry details without storing cleared text in the title.
    if (draft.creation?.title && draft.attempt && draft.text !== this.get(id)?.text) {
      draft = { ...draft, creation: { ...draft.creation, title: '' } };
    }
    if (!hasMessage(draft) && !draft.run && !draft.routines?.length) {
      // Undo can bring back a scheduled draft. Its receipt lives under a separate key.
      if (id || !draft.settings || (!keepModel(draft) && !keepWorkspace(draft))) { this.#forget(id); return this; }
      const { settings, workspaceChosen, modelChosen, copy } = draft;
      draft = { text: '', attachments: [], settings, workspaceChosen, modelChosen, copy };
    }
    super.set(id, draft);
    const key = draftPrefix + id;
    try {
      sessionStorage.setItem(key, JSON.stringify({ ...draft, attachments: draft.attachments.map(savedFile) }));
      this.unsaved.delete(id);
    } catch {
      // If the longer list won't fit, keep previously saved attempts that still need confirmation.
      if (draft.routines) {
        try {
          const saved = sessionStorage.getItem(key);
          const previous: Draft = JSON.parse(saved!);
          const routines = draft.routines.filter(item => previous?.routines?.some(old => old.id === item.id && old.digest === item.digest));
          if (routines.length) {
            const smaller = JSON.stringify({ ...draft, routines });
            if (smaller !== saved) sessionStorage.setItem(key, smaller);
            return this;
          }
        } catch { /* No usable saved attempts. */ }
      }
      // A reload must never restore an earlier version as the current draft.
      forgetSavedDraft(id);
      // Pending routine receipts have no unsent text to warn about on reload.
      if (!draft.run && !draft.routines) this.unsaved.add(id);
    }
    return this;
  }

  override delete(id: string) {
    // Sending or explicitly discarding the draft ends its scheduling retries too.
    if (this.has('routine:' + id)) this.#forget('routine:' + id);
    return this.#forget(id);
  }

  #forget(id: string) {
    forgetSavedDraft(id);
    this.unsaved.delete(id);
    return super.delete(id);
  }

  restore() {
    try {
      for (const key of Object.keys(sessionStorage)) {
        if (!key.startsWith(draftPrefix) || this.has(key.slice(draftPrefix.length))) continue;
        try {
          const draft: Draft = JSON.parse(sessionStorage.getItem(key)!);
          if (key.startsWith(draftPrefix + 'routine:') && (!Array.isArray(draft?.routines) || !draft.routines.every(item =>
            typeof item?.id === 'string' && typeof item.digest === 'string' && typeof item.offline === 'boolean'))) continue;
          if (typeof draft?.text === 'string' && Array.isArray(draft.attachments) &&
            draft.attachments.every(file => typeof file?.name === 'string')) {
            super.set(key.slice(draftPrefix.length), { ...draft, attachments: draft.attachments.map(savedFile) });
          }
        } catch { /* A damaged draft does not prevent restoring the others. */ }
      }
    } catch { /* In-memory drafts still work. */ }
  }

  override clear() {
    super.clear();
    this.unsaved.clear();
    try {
      for (const key of Object.keys(sessionStorage)) if (key.startsWith(draftPrefix)) sessionStorage.removeItem(key);
    } catch { /* Storage may be disabled. */ }
  }
}

// Compare retries without saving a second copy of the message or the contents of text attachments.
export async function messageDigest(message: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(message));
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
}
