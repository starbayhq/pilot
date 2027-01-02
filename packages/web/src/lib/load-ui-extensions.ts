import type { UiCommand, UiComponent, UiContext, UiExtension, UiPanel, UiSelectionAction } from './ui-extensions';

/** The places in the page where an add-on can show something. */
export const slots = ['newConversation', 'composerActions', 'sidebar', 'headerActions', 'appearance', 'settings'] as const;
export type UiSlotEntry = { id: string; component: UiComponent };

export class UiRegistry {
  ids: string[] = [];
  commands: UiCommand[] = [];
  selectionActions: UiSelectionAction[] = [];
  search: { id: string; search: NonNullable<UiExtension['search']> }[] = [];
  panel: { id: string; panel: NonNullable<UiExtension['panel']> }[] = [];
  sidebar: UiSlotEntry[] = [];
  headerActions: UiSlotEntry[] = [];
  appearance: UiSlotEntry[] = [];
  settings: UiSlotEntry[] = [];
  newConversation: UiSlotEntry[] = [];
  composerActions: UiSlotEntry[] = [];
  errors: string[] = [];

  panels(context: UiContext) {
    const views: (UiPanel & { id: string })[] = [];
    for (const { id, panel } of this.panel) {
      try {
        const view = panel(context);
        if (!view) continue;
        if (typeof view.title !== 'string' || !view.title.trim() || typeof ('load' in view ? view.load : view.component) !== 'function') throw new Error('Invalid panel.');
        views.push({ ...view, id });
      } catch (error) {
        views.push({ id, title: id, component: () => { throw error; } });
      }
    }
    return views;
  }
}

export type Loader = () => Promise<UiExtension>;
/** These add-ons come with Pilot and use its components, so their page parts are built with it. */
export const builtIn: Readonly<Record<string, Loader>> = {
  eclipse: async () => (await import('../addons/eclipse/index')).default,
  notes: async () => (await import('../addons/notes/index')).default
};

/** One that fails leaves the workspace and the others usable. */
export async function loadUiExtensions(
  reservedCommands: readonly string[],
  modules: Readonly<Record<string, Loader>>
): Promise<UiRegistry> {
  const registry = new UiRegistry();
  const commands = new Set(reservedCommands);
  const ids = Object.keys(modules).sort();
  const imports = await Promise.allSettled(ids.map(async id => modules[id]()));
  for (const [index, result] of imports.entries()) {
    const id = ids[index];
    try {
      if (result.status === 'rejected') throw result.reason;
      const extension = result.value;
      if (extension?.id !== id) throw new Error(`Expected the enabled extension to export ID ${id}.`);
      if (!/^[a-z][a-z0-9._-]*$/.test(id)) throw new Error('Expected a default export with a lowercase extension ID.');
      for (const slot of slots) {
        if (extension[slot] !== undefined && typeof extension[slot] !== 'function') {
          throw new Error(`Expected a Svelte component for ${slot}.`);
        }
      }
      for (const field of ['search', 'panel'] as const) {
        if (extension[field] !== undefined && typeof extension[field] !== 'function') throw new Error(`Expected a function for ${field}.`);
      }
      const entries = extension.commands === undefined ? [] : extension.commands;
      if (!Array.isArray(entries)) throw new Error('Expected an array of commands.');
      const names = new Set<string>();
      for (const entry of entries) {
        if (typeof entry?.command !== 'string' || !/^\/[a-z][a-z0-9_-]*$/.test(entry.command)
            || typeof entry.label !== 'string' || !entry.label.trim() || typeof entry.run !== 'function'
            || (entry.available !== undefined && typeof entry.available !== 'function')) {
          throw new Error('Each command needs a lowercase /name, a label and a run function.');
        }
        if (commands.has(entry.command) || names.has(entry.command)) throw new Error(`Duplicate command ${entry.command}.`);
        names.add(entry.command);
      }
      const selectionActions = extension.selectionActions ?? [];
      if (!Array.isArray(selectionActions) || selectionActions.some(action => typeof action?.label !== 'string' || !action.label.trim() || typeof action.run !== 'function'
          || (action.available !== undefined && typeof action.available !== 'function'))) {
        throw new Error('Each action for selected text needs a label and a run function.');
      }
      // Commit the whole contribution after validation, so a broken extension claims no names.
      for (const name of names) commands.add(name);
      if (extension.panel) registry.panel.push({ id, panel: extension.panel });
      if (extension.search) registry.search.push({ id, search: extension.search });
      registry.commands.push(...entries);
      registry.selectionActions.push(...selectionActions);
      for (const slot of slots) {
        const component = extension[slot];
        if (component) registry[slot].push({ id, component });
      }
      registry.ids.push(id);
    } catch (error) {
      registry.errors.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return registry;
}
