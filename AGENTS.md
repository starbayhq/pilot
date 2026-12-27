# Repository guidelines

Coding agents may create a Git commit only when the user explicitly asks for one.

## Website

The homepage and Pilot’s Handbook are in `website/`. Before you change them, read [website/AGENTS.md](website/AGENTS.md), and run the checks in [website/README.md](website/README.md) from that folder. The site has its own lockfile and stays out of the app’s build and release archives. If you change the install commands in the README, change them on the homepage too.

## Commit messages

Write every commit as `type(scope): summary`.

- **Type:** `feat`, `fix`, `docs`, `test`, `perf`, `refactor` or `chore`, for the main purpose of the change.
- **Scope:** the subject the change is about, in lowercase and usually one word. Common ones here are `web`, `server`, `core`, `telegram`, `mcp`, `eclipse`, `backup`, `deployment` and `website`. Reuse one before adding another. Don’t use file names or issue numbers.
- Leave the scope out only when the change covers the whole repo or no single subject fits.
- **Summary:** start with a lowercase imperative verb, such as `add`, `fix` or `remove`. Be specific and concise. Keep the case of names and acronyms, and don’t end with a period.
- When the reason isn’t obvious, explain it in a body after a blank line.

Examples:

- `feat(telegram): read photos and PDFs`
- `fix(web): keep a note in the chat it was meant for`
- `perf(core): read approval details once for owner alerts`
- `docs(website): explain routines`
