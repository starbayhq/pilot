# Eclipse for Pilot

Eclipse is an add-on that comes with Pilot. It brings the welcome screen and lets you choose fonts, an accent, the text size and the color of the browser toolbar.

New chats show a terminal-style summary of the model, appearance and enabled features. Open **Enabled features** to refresh the list of server extensions.

![Eclipse’s welcome screen with the Starship Dawn dark palette and the Local echo model.](screenshots/welcome.png)

## Personalize the workspace

In **Appearance**, expand **Eclipse preferences** to change fonts, the accent, the text size or the browser toolbar color, or turn off **Show Eclipse home panel**. This browser remembers your choices. The accents come from the theme you use.

**UI font** applies to navigation, titles and controls. **Chat font** applies to the composer, sent messages, replies and note previews. Both default to **Instrument Sans**, with 16px chat text at the standard browser size. Code, tool names and the note editor use **JetBrains Mono**.

To open **Appearance** from the keyboard, press **Ctrl+K** or **⌘K**, type “appearance” and choose **Open appearance**.

<details>
<summary>View the Appearance picker</summary>

![Appearance with separate UI and chat font selectors set to Instrument Sans, Starship Dawn in dark mode and Starship Day in light mode.](screenshots/appearance.png)

</details>

## Turn Eclipse off

Uncheck **Eclipse** in **Settings → Add-ons**. This applies to all your browsers. The colors and your choice of theme stay, because they belong to Pilot and to [Palettes](../../../../../addons/palettes).

## Read the code

Eclipse uses Pilot’s own Svelte components and its internal markup, so its page part is compiled with Pilot. Its entry in the list of add-ons is [addon.json](../../../../../addons/eclipse/addon.json).

| Feature | Entry points |
| --- | --- |
| Register the components | [index.ts](index.ts) and [UiExtension](../../lib/ui-extensions.ts) |
| Show the state of the workspace and refresh the list of features | [Home.svelte](Home.svelte) |
| Settings | [Appearance.svelte](Appearance.svelte) and [preferences.ts](appearance/preferences.ts) |
| Styles | [typography.css](appearance/typography.css) and [workspace.css](appearance/workspace.css) |

To make an add-on of your own, start with [the guide](../../../../../docs/add-ons.md#make-one) and [Prompt starters](../../../../../addons/prompt-starters/web.js), which needs no build.

Run `pnpm check` and `pnpm exec vitest run eclipse` from the Pilot root. After `pnpm build`, run `pnpm exec playwright test tests/browser/eclipse*.spec.ts` to try it on desktop and mobile.

Eclipse’s welcome screen grew out of [term-llm-hacker](https://github.com/arpitjalan/term-llm-hacker). See the [Eclipse license](LICENSE) and the font licenses for [Instrument Sans](../../lib/fonts/instrument-sans/LICENSE), [JetBrains Mono](../../lib/fonts/jetbrains/LICENSE), [Literata](appearance/fonts/literata/LICENSE), [DM Sans](appearance/fonts/dm-sans/LICENSE) and [Fira Code](appearance/fonts/fira/LICENSE).

The Latin variable WOFF2 files for [Instrument Sans](https://fontsource.org/fonts/instrument-sans), [Literata](https://fontsource.org/fonts/literata) and [DM Sans](https://fontsource.org/fonts/dm-sans) come from the corresponding `@fontsource-variable` packages at version 5.3.1. Pilot bundles the upright and italic `wght` files and serves them locally.
