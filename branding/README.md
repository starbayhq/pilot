# Pilot branding

**Starbay** is the parent brand for **Deck**, **Pilot** and **Outpost**. Its tagline is **A home for your starship.**

Use **Starbay Pilot** when introducing the workspace, in metadata, on the sign-in screen and as the app name for passkeys and ChatGPT sign-in. Use **Pilot** elsewhere. Use `pilot` in identifiers, but `starbay-pilot` as the client name sent to model providers and MCP servers. Pilot’s tagline is **Your AI agent. Always on board.**

Use **Eclipse** for Pilot’s bundled theme. Use **Eclipse for Pilot** when introducing the theme on its own.

The logo is a rocket lifting off in front of the rising sun, over water. Starbay’s four logos show one sunrise from different places, and Pilot’s is the view of the launch. They share their colors and the two strokes of light on the water.

## Choose an asset

| Use | Asset |
| --- | --- |
| Top of the README | [Cover](svg/cover.svg), the logo with the name and the tagline. It is Pilot’s social preview as an SVG, with the letters saved as shapes |
| Another page on GitHub | [Source logo](svg/logo.svg) and the [dark-surface logo](../packages/web/public/brand/logo-dark.svg), in a `<picture>` that follows the reader’s color scheme |
| Interface on a light surface | [Light-surface logo](../packages/web/public/brand/logo.svg) |
| Interface on a dark surface | [Dark-surface logo](../packages/web/public/brand/logo-dark.svg) |
| Browser tab, or any size below 20 px | [Small drawing](../packages/web/public/brand/favicon.svg), which follows the color scheme, with [ICO fallback](../packages/web/public/favicon.ico) |
| Apple touch icon | [180 px PNG](../packages/web/public/brand/icon-180.png) |
| Installed app | [192 px PNG](../packages/web/public/brand/icon-192.png) or [512 px PNG](../packages/web/public/brand/icon-512.png) |
| Launcher that crops its own icon shape | [512 px maskable PNG](../packages/web/public/brand/icon-maskable-512.png) |

Keep the artwork's proportions and use a quiet, contrasting background. The small drawing has a simpler rocket with a larger window, and a flame instead of a column of exhaust. Its straight edges fall on whole pixels at 16 px. The PNG icons place the dark-surface logo on an opaque `#1E282B` square, because a launcher’s background can be any color. The maskable icon keeps the artwork to the middle 320 px of its 512 px tile, so nothing is lost when a launcher crops it to a circle; preserve that padding when exporting it.

## Color and type

| Mark color | Light surface | Dark surface |
| --- | --- | --- |
| Rocket, exhaust and ground | `#11181A` | `#FFF1D8` |
| Shaded side of the rocket | `#23665C` | `#80C1B2` |
| Sun and its light on the water | `#E1662D` | `#FFAB73` |
| Edge of the sun | `#D66382` | `#E7A0AF` |

These are artwork colors. The dark set comes from [Starship Dawn](https://www.arpitjalan.com/posts/starship-dawn-a-dark-theme-for-omarchy/). Eclipse supplies the default palettes, [Starship Day](../packages/web/src/extensions/eclipse/themes/light/eclipse-starship-day.css) and [Starship Dawn](../packages/web/src/extensions/eclipse/themes/dark/eclipse-starship-dawn.css). Pilot’s own [base colors](../packages/web/src/lib/appearance.css) are the same two palettes, for a workspace without Eclipse. The [web manifest](../packages/web/public/manifest.webmanifest) uses the dark palette’s background for the installed app’s launch screen. Once the workspace opens, Eclipse matches the browser toolbar to the selected background or accent.

The [appearance defaults](../packages/web/src/lib/appearance.css) use [Instrument Sans](../packages/web/src/lib/fonts/instrument-sans/LICENSE) for interface and chat text and [JetBrains Mono](../packages/web/src/lib/fonts/jetbrains/LICENSE) for code. They also select the logo for each color scheme. The Pilot name beside the mark is live text and follows [Eclipse’s UI font setting](../packages/web/src/extensions/eclipse/README.md#personalize-the-workspace).

## Edit and export

[svg/logo.svg](svg/logo.svg) is the editable master for the regular logo and app icons. [svg/favicon.svg](svg/favicon.svg) is the separate small-size drawing. Edit those sources, then regenerate the deployed assets. The exporter derives the dark logo from the regular master using the color mapping in [generate.mjs](generate.mjs).

The welcome screen in [Eclipse](../packages/web/src/extensions/eclipse/Home.svelte) shows the logo in Braille characters, one layer for the rocket and one for the sun. They are the same drawing at 56 by 72 dots, without the empty column on each side. Make them again when it changes.

Everything in [packages/web/public/brand](../packages/web/public/brand/) and [favicon.ico](../packages/web/public/favicon.ico) is generated. Keep those outputs checked in so the normal application build can use them directly. Edit the sources and export recipe rather than the generated copies.

Run these commands from the repository root with the project's Node.js version. `pnpm brand` is shorthand for `node branding/generate.mjs`.

```sh
node branding/generate.mjs --svg-only --check
node branding/generate.mjs
node branding/generate.mjs --check
```

SVG export uses Node's built-in modules. PNG and ICO export additionally requires the `rsvg-convert` command from librsvg on the design machine. It is not required to build or run Pilot. Pass `--renderer /path/to/rsvg-convert` to select a local installation. `--svg-only` skips all raster outputs and needs no renderer.

`--check` compares the expected output bytes with the files on disk without writing them, and exits unsuccessfully if an output is missing or differs. With `--svg-only`, it checks only the three SVG exports.

To inspect exports outside the checkout, use `--out`. That directory mirrors the web public directory: a `brand/` subdirectory plus `favicon.ico`.

```sh
brand_build=$(mktemp -d)
node branding/generate.mjs --out "$brand_build/first"
node branding/generate.mjs --out "$brand_build/second"
diff -rq "$brand_build/first" "$brand_build/second"
```

The checked-in raster assets use librsvg 2.63.4 and Cairo 1.18.6. Keep the renderer and its native libraries fixed when comparing PNG or ICO bytes. Renderer changes can alter antialiasing and encoding. After an artwork change, inspect both light and dark logos, the favicon at 16 px in a light and a dark browser, and the padded maskable icon before keeping the exports.
