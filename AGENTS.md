# Repository guidelines

Coding agents may create a Git commit only when the user explicitly asks for one.

## Website

The homepage and Pilot’s Handbook are in `website/`. Before you change them, read [website/AGENTS.md](website/AGENTS.md), and run the checks in [website/README.md](website/README.md) from that folder. The site has its own lockfile and stays out of the app’s build and release archives. If you change the install commands in the README, change them on the homepage too.

## Commit messages

Use `type: summary` for regular commits and `type(website): summary` for changes under `website/`. Only website changes take a scope. Use a lowercase type, a colon and one space. Start the summary with a lowercase imperative verb. Keep it short and specific, preserve names like Starbay Pilot and README, and omit the final period.

Choose the type that best describes the main change. Use `feat` for features, `fix` for bug fixes, `docs` for documentation, `test` for tests, `perf` for performance, `refactor` for restructuring and `chore` for maintenance. If the reason needs explaining, leave a blank line and add a short body.

- `feat: read photos and PDFs from Telegram`
- `fix: prevent duplicate replies to a Telegram album`
- `docs(website): explain routines`
