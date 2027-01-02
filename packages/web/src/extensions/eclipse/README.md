# Eclipse for Pilot

Eclipse is the bundled theme and visual experience for the Pilot workspace. It also serves as a worked example of an extension with several components.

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

## Turn Eclipse off

Uncheck **Eclipse** in **Settings → Add-ons** and choose **Reload to apply**. Pilot keeps Starship Dawn for dark mode and Starship Day for light mode, and follows your device unless you have changed **Appearance**. Other browsers keep Eclipse. [Notes](../../../../../docs/using-pilot.md#notes) and [Palettes](../../../../../addons/palettes) are add-ons of their own.

## Read the code

Start with [Prompt Starters](../prompt-starters/index.ts) for a short example of a command and a component. Then follow a feature through Eclipse.

| Feature | Entry points |
| --- | --- |
| Register the components | [index.ts](index.ts) and [UiExtension](../../lib/ui-extensions.ts) |
| Display workspace state and refresh the available host extensions | [Home.svelte](Home.svelte) |
| Contribute themes and settings | [themes](themes), [Appearance.svelte](Appearance.svelte) and [preferences.ts](appearance/preferences.ts) |

The [extension guide](../../../../../docs/customization.md) explains how to publish your own extension. For a panel, commands, search and stored data, read [Notes](../../addons/notes/index.ts) and [its server part](../../../../../addons/notes/server.mjs). Eclipse also uses Pilot’s internal markup for [workspace styles](appearance/workspace.css). Those selectors can change with Pilot. Prefer the documented slots and region attributes in standalone extensions.

Run `pnpm check` and `pnpm exec vitest run eclipse` from the Pilot root. After `pnpm build`, run `pnpm exec playwright test tests/browser/eclipse*.spec.ts` to exercise the extension on desktop and mobile.

Starship Dawn and Starship Day are Starbay’s own themes. Nine more, such as Nord and Gruvbox, are in the add-on [Palettes](../../../../../addons/palettes). Eclipse’s welcome screen grew out of [term-llm-hacker](https://github.com/arpitjalan/term-llm-hacker). See the [Eclipse license](LICENSE) and the font licenses for [Instrument Sans](../../lib/fonts/instrument-sans/LICENSE), [JetBrains Mono](../../lib/fonts/jetbrains/LICENSE), [Literata](appearance/fonts/literata/LICENSE), [DM Sans](appearance/fonts/dm-sans/LICENSE) and [Fira Code](appearance/fonts/fira/LICENSE).

The Latin variable WOFF2 files for [Instrument Sans](https://fontsource.org/fonts/instrument-sans), [Literata](https://fontsource.org/fonts/literata) and [DM Sans](https://fontsource.org/fonts/dm-sans) come from the corresponding `@fontsource-variable` packages at version 5.3.1. Pilot bundles the upright and italic `wght` files and serves them locally.
