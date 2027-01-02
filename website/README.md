<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/brand/logo-dark.svg">
    <img src="public/brand/logo.svg" width="64" alt="">
  </picture><br>
  Starbay Pilot’s website
</h1>

<p align="center">
  <a href="https://pilot.starbayhq.com/">Open the site</a> &nbsp; ✦ &nbsp;
  <a href="#run-locally">Run locally</a> &nbsp; ✦ &nbsp;
  <a href="AUTHORING.md">Write a chapter</a> &nbsp; ✦ &nbsp;
  <a href="#read-the-handbook-from-a-terminal">Docs for agents</a> &nbsp; ✦ &nbsp;
  <a href="../README.md#try-it">Try Pilot</a>
</p>

This folder builds the homepage and **Pilot’s Handbook** for `pilot.starbayhq.com`.
[Astro](https://astro.build) generates the static pages, [Svelte](https://svelte.dev) powers the interactive figures, and [Pagefind](https://pagefind.app) runs search in your browser. The site sets no cookies. The live site uses [Cloudflare Web Analytics](https://developers.cloudflare.com/web-analytics/) to count visits and measure page speed.

## Run locally

You need Node.js 22.23.4 or newer and pnpm 12.30.1. Run these commands from `website/`. The site has its own lockfile and builds independently of the [app](../packages/).

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm dev
```

Open the [homepage](http://localhost:4321/) or [Pilot’s Handbook](http://localhost:4321/handbook/). Run `pnpm build` again to refresh search and the Markdown editions.

| Command | What it does |
| --- | --- |
| `pnpm build` | Checks the quotes, builds the site and Markdown files into `dist/` and makes the search index |
| `pnpm preview` | Serves the built site |
| `pnpm check` | Checks types, links, quotes, terms and wording |
| `pnpm test` | Tests the built site in a browser. Run `pnpm exec playwright install chromium` once before |
| `pnpm shoot /` | Takes pictures of a page in light and dark, on a desktop and on a phone |
| `pnpm draw` | Regenerates the launch scene, handbook illustrations and closing scene in `src/assets/art/` |
| `pnpm pictures` | Retakes the homepage pictures, the sidebar and the Discourse settings. Use `pnpm pictures mcp/files mcp/tasks` for just those tabs, or `pnpm pictures mcp/connect mcp/ready` for the settings. See [scripts/pictures.mjs](scripts/pictures.mjs) for setup |
| `pnpm source:sync` | Copies the version of Pilot that the handbook describes from this repository into `.source/`. Run `pnpm install --frozen-lockfile` in the folder above first |

## Publish on Cloudflare

The [Wrangler configuration](wrangler.jsonc) names the Worker `pilot-website` and serves `dist/` at `pilot.starbayhq.com`. Keep that name and domain when connecting the Worker to this repository.

Automatic builds require the [Cloudflare Workers & Pages GitHub App](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/github-integration/#repository-access) to have access to `starbayhq/pilot`. In the organization’s **Installed GitHub Apps**, choose **Configure** for that app. If **Repository access** is set to **Only select repositories**, include `pilot` in the list.

In [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/advanced-setups/), choose `starbayhq/pilot`, production branch `main` and root directory `website`. Use `pnpm build` for the build and `npx wrangler deploy` for deployment. Pull requests and other branches use the **Preview command** `npx wrangler preview`, which needs the `previews` block in the configuration. They don’t change the live site. Set the [include path](https://developers.cloudflare.com/workers/ci-cd/builds/build-watch-paths/) to `website/*` so app-only changes can skip the build.

After pushing a change under `website/` to `main`, open the build history for `pilot-website`. Find the build triggered by your push, match its commit to the one you pushed and check that its version is serving traffic. Search [Pilot’s Handbook](https://pilot.starbayhq.com/handbook/) for “routines” and open the chapter.

## Read the handbook from a terminal

Start with [the agent directory](http://127.0.0.1:4321/llms.txt). It lists the Pilot revision and links to each chapter, the command reference and the glossary. Fetch only the pages you need.

```sh
curl -fsS http://127.0.0.1:4321/llms.txt
curl -fsS http://127.0.0.1:4321/handbook/cli.md
curl -fsS http://127.0.0.1:4321/handbook/http-api.md
```

Every chapter and the glossary link to their Markdown edition with `rel="alternate"`. The entire book, including the CLI reference, is at `/llms-full.txt`. These are static files. [The exporter](scripts/agent-docs.ts) reads the built HTML, including the reading view of each figure and the text inside every deep dive.

## Where things are

```text
src/pages/index.astro        the homepage
src/pages/handbook/          the handbook’s front page, chapters and glossary
src/data/handbook.ts         parts, chapters and the version of Pilot they describe
src/data/site.ts             names, descriptions and addresses
src/content/chapters/        the text of the handbook
src/components/              header and footer, homepage, handbook and figures
src/styles/                  colors, type and layout
scripts/                     checks and tools
```

[AUTHORING.md](AUTHORING.md) explains how to write a chapter.

## Quotes stay true

The handbook quotes Pilot’s code. With a copy of that code in `.source/`, every build compares the quotes and fails if one doesn’t match. A fresh clone has no copy, so its build skips the check. [AUTHORING.md](AUTHORING.md#check-every-fact) explains how to get it.

## Design

The site follows the Starbay design rules: the Starship Dawn and Starship Day palettes, Fraunces and Literata for reading, and Instrument Sans for controls. `src/styles/colors.css`, the fonts and everything in `public/brand/` are unchanged copies from Starbay’s branding files. Change them there first.

## License

The code and text are available under the [MIT License](../LICENSE). The Starbay names and logos are not part of it. The typefaces have their own license, the SIL Open Font License 1.1, in each folder of `src/assets/fonts/`.

The published scripts contain code from Astro, Svelte, Expressive Code and Pagefind. [src/pages/licenses.txt.ts](src/pages/licenses.txt.ts) publishes their notices at `/licenses.txt`. Add a package there when its code starts to reach the browser.
