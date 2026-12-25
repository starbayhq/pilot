# Repository guidelines

Coding agents may create a Git commit only when the user explicitly asks for one.

## Website

The homepage and Pilot’s Handbook are in `website/`. Before you change them, read [website/AGENTS.md](website/AGENTS.md), and run the checks in [website/README.md](website/README.md) from that folder. The site has its own lockfile and stays out of the app’s build and release archives. If you change the install commands in the README, change them on the homepage too.

## Commit messages

Start each commit message with a lowercase type and an optional scope in parentheses. Follow it with a colon, a space, and a short imperative subject, as in `feat(web): add chat history` or `docs: clarify setup`.
