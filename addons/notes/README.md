# Notes

`server.mjs` keeps the notes in SQLite and answers requests from the page.

The page part is in [packages/web/src/addons/notes](../../packages/web/src/addons/notes) and is built with Pilot, because it uses Pilot’s own components. A copy of this folder that you add under the same ID replaces both parts, so it needs its own `web.js`.
