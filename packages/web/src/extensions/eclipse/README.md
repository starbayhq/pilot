# Eclipse for Pilot

Eclipse is the bundled theme and visual experience for the Pilot workspace. It also serves as a worked example of an extension with a browser interface and a server module.

New chats show a terminal-style summary of the model, appearance and enabled features. Open **Enabled features** to refresh the list of server extensions.

![Eclipse’s welcome screen with the Starship Dawn dark palette and the Local echo model.](screenshots/welcome.png)

## Personalize the workspace

Eclipse opens in [Starship Dawn](https://www.arpitjalan.com/posts/starship-dawn-a-dark-theme-for-omarchy/). In **Appearance**, choose **Light** for Starship Day, its daytime partner, or **System** to follow your device. Eclipse remembers your palette for each mode. Expand **Eclipse preferences** to change fonts, text size or browser toolbar color, or turn off **Show Eclipse home panel**. Accent choices apply to Eclipse palettes.

**UI font** applies to navigation, titles and controls. **Chat font** applies to the composer, sent messages, replies and note previews. Both default to **Instrument Sans**, with 16px chat text at the standard browser size. Code, tool names and the note editor use **JetBrains Mono**.

To open **Appearance** from the keyboard, press **Ctrl+K** or **⌘K**, type “appearance” and choose **Open appearance**.

<details>
<summary>View the Appearance picker</summary>

![Appearance with separate UI and chat font selectors set to Instrument Sans, Starship Dawn in dark mode and Starship Day in light mode.](screenshots/appearance.png)

</details>

## Keep Markdown notes

Choose **Show sidebar** next to **Appearance**, then **Notes**, or type `/new-note` to start a note. The first nonempty line becomes the title. Notes autosave. If your session ends before a note is saved, its text returns when you sign in again in the same tab. You can pin a note, preview Markdown, or insert it into the current draft. Click a task in Preview to check it off, or press **Ctrl+Enter** or **⌘Enter** on its line in the editor.

Code blocks wrap by default in **Preview**. Use **Wrap code lines** to switch to horizontal scrolling. The browser remembers this choice. Your note keeps its original line breaks.

Select text in a chat and choose **Quote** to put it above your draft as a Markdown blockquote. You can edit the reply before sending. Attachments in the selection appear as filenames. Files already in your draft stay attached.

Choose **Save note** to keep the selection in your notebook. A selection containing messages links back to the first selected message. Tool output alone links to the chat. The quick switcher searches note titles, and the search field inside Notes also matches body text.

If Pilot is [connected](../../../../../docs/server.md#connect-logbook) to [Logbook](https://logbook.starbayhq.com/), use this notebook for quick notes beside the chat and Logbook for those you want to keep. When you select text, **Save to Logbook** appears beside **Save note** and shows a link to the new entry. **Files** in the sidebar lists the Logbook notes that the chat saved or read, each opening in a new tab, with **Open Logbook** below them. You can also type `/logbook`. The two don’t sync. If the operator has turned off Notes, `/notes` opens Logbook and `/new-note` starts an entry there.

All signed-in browsers and workspaces on the same Pilot instance share one notebook. Eclipse exposes no model tools. Pilot sends note text to the model only if you include it in a message or otherwise supply it as context.

![A Markdown checklist open beside the workspace in Starship Day, with code wrapping enabled in Preview.](screenshots/notes.png)

## Turn Eclipse off

- To disable the browser extension, uncheck **Eclipse** in **Settings → Add-ons** and choose **Reload to apply**. Pilot keeps Starship Dawn for dark mode and Starship Day for light mode, and follows your device unless you have changed **Appearance**. Other browsers can still use the notebook.
- To turn off Notes for the instance, add `"eclipse"` to `extensions.disabled` in the server configuration, restart and reload. For a strict `extensions.enabled` allowlist, omit `"eclipse"` instead. The welcome screen and appearance controls work independently.

Both choices preserve saved notes. The notebook lives at `<storage.data_dir>/extensions/eclipse/notes.sqlite`. Include the extension directory in [backups](../../../../../docs/backup.md). Concurrent edits prompt you to resolve a conflict. Delete offers Undo, and deleted notes are eligible for restoration for 30 days.

## Read the code

Start with [Prompt Starters](../prompt-starters/index.ts) for a short example of a command and a component. Then follow a feature through Eclipse.

| Feature | Entry points |
| --- | --- |
| Register components, commands and search | [index.ts](index.ts) and [UiExtension](../../lib/ui-extensions.ts) |
| Display workspace state and refresh the available host extensions | [Home.svelte](Home.svelte) |
| Contribute themes and settings | [themes](themes), [Appearance.svelte](Appearance.svelte) and [preferences.ts](appearance/preferences.ts) |
| Offer a panel, commands and search only when Notes is available | [index.ts](index.ts), [Notes.svelte](Notes.svelte) and [commands.ts](notes/commands.ts) |
| Quote or save a selection | [Selection.svelte](Selection.svelte) |
| Open Logbook and save to it | [commands.ts](notes/commands.ts) and [server route](../../../../server/src/logbook.ts) |
| Store notes through authenticated HTTP requests | [Browser client](notes/api.js) and [server module](../../../../server/src/extensions/eclipse/notes.mjs) |

The [extension guide](../../../../../docs/customization.md) explains how to publish your own extension. Eclipse also uses Pilot’s internal transcript markup for [selection capture](notes/capture.js) and [workspace styles](appearance/workspace.css). Those selectors can change with Pilot. Prefer the documented slots and region attributes in standalone extensions.

Run `pnpm check` and `pnpm exec vitest run eclipse` from the Pilot root. After `pnpm build`, run `pnpm exec playwright test tests/browser/eclipse*.spec.ts` to exercise the extension on desktop and mobile.

Starship Dawn and Starship Day are Starbay’s own themes. Nine more, such as Nord and Gruvbox, are in the add-on [Palettes](../../../../../addons/palettes). Eclipse’s welcome screen and notebook grew out of [term-llm-hacker](https://github.com/arpitjalan/term-llm-hacker). See the [Eclipse license](LICENSE) and the font licenses for [Instrument Sans](../../lib/fonts/instrument-sans/LICENSE), [JetBrains Mono](../../lib/fonts/jetbrains/LICENSE), [Literata](appearance/fonts/literata/LICENSE), [DM Sans](appearance/fonts/dm-sans/LICENSE) and [Fira Code](appearance/fonts/fira/LICENSE).

The Latin variable WOFF2 files for [Instrument Sans](https://fontsource.org/fonts/instrument-sans), [Literata](https://fontsource.org/fonts/literata) and [DM Sans](https://fontsource.org/fonts/dm-sans) come from the corresponding `@fontsource-variable` packages at version 5.3.1. Pilot bundles the upright and italic `wght` files and serves them locally.
