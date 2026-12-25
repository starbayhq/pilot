# For coding agents

This folder is the website of Starbay Pilot: the homepage and Pilot’s Handbook. Work from `website/`. [README.md](README.md) lists the commands. The app lives in [../packages/](../packages/).

- **Writing a chapter?** Read [AUTHORING.md](AUTHORING.md) first and follow it.
- **Facts about Pilot come from `.source/pilot/`.** Run `pnpm source:sync` if it is missing. The code in `../packages/` can be newer than the version the handbook describes. Never read `../data/`, `../config.toml` or another folder where Pilot runs, because its data and configuration are private.
- **Claim only what Pilot does today.** Say what goes to a model provider or a search service. Never write that nothing leaves your machine.
- **Use the tokens in `src/styles/tokens.css`.** No colors, fonts or corner sizes by hand, one accent, thin lines instead of shadows. Nothing moves by itself.
- **Keep the install commands the same** as in [Pilot’s README](../README.md#try-it). A test compares them.
- **Leave the logos alone.** The files in `public/brand/`, the icons and `src/styles/colors.css` are copies from Starbay’s branding files. Don’t redraw, recolor or crop them.
- **Look at your change** with `pnpm shoot`, in light and dark, on a desktop and on a phone.
- **Before you hand it over,** run `pnpm check`, `pnpm build` and `pnpm test`.
- Commit only when the owner asks. Follow [Pilot’s guidelines](../AGENTS.md#commit-messages) and use `website` as the scope, as in `docs(website): explain routines`.
