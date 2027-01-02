# Contributing

[Run Pilot locally](README.md#try-it) first. `pnpm dev` keeps running and rebuilds the UI when you edit it. Refresh the browser to see the change. Edits to server or core modules restart the backend automatically. For a one-off build of the server and UI, run `pnpm build` followed by `pnpm start`.

The [architecture guide](docs/architecture.md) says where each part of the code is and which checks belong to it. For artwork, colors, and icon exports, see the [branding guide](branding/README.md). Start each commit message as the [commit message guidelines](AGENTS.md#commit-messages) describe.

## Verification

Install Chromium once with `pnpm exec playwright install chromium --only-shell`. Then run

```sh
pnpm check
pnpm test:all
```

`pnpm test:all` rebuilds the server and web client, then runs `pnpm test` and `pnpm test:e2e` in parallel. Each browser case has its own context and temporary data. Both suites [size their worker pools](tests/workers.ts) from CPU and memory limits. To set a smaller limit, run each suite separately with `pnpm test --maxWorkers=4` and `pnpm test:e2e --workers=4` after building.

Add few tests. Cover what would hurt the user if it broke, and extend a case before you write another. Run a new one five times before you commit it. Remove one that fails by chance if you can’t make it reliable.

Keep the browser suite small. Add a case there only when a unit test can’t show the behavior and its failure would hurt the user. A browser case runs once, on the desktop. If it depends on the phone’s layout, touch, on-screen keyboard or side panel, tag it `@mobile` to run it on both, or `@mobile-only` to run it on the phone alone.

Aim to keep the full run under a minute. Keep cases independent so they can run in parallel. Wait for the event a test cares about. For deadlines and retries, advance [the runtime clock](tests/manual-clock.ts), Vitest timers or Playwright’s `page.clock` where possible.

The [CI workflow](.github/workflows/ci.yml) checks only the website for changes confined to `website/` and only the app for changes confined to `packages/`, `tests/` and `scripts/`. Pull requests and pushes to `main` run both for mixed changes, shared files such as the root README or an uncertain diff. A manual run always checks both.

App CI runs `pnpm check` once and tests in four parallel jobs. Each test job builds the app and runs one shard of both suites. The website job checks, builds and tests the site separately.

To reproduce a shard locally, use its number and the same total job count.

| CPUs per runner | Jobs | Command for each job |
| --- | --- | --- |
| 4 | 4 | `pnpm test:all --shard=1/4` through `--shard=4/4` |
| 2 | 8 | `pnpm test:all --shard=1/8` through `--shard=8/8` |

To check for order-dependent failures, use `pnpm test --sequence.shuffle.tests --sequence.seed=311226`. Reuse the seed to reproduce the order. If you set `TMPDIR`, choose a path without hidden directories. Pilot applies its workspace path checks to temporary projects too.

For a quick check, run one file with `pnpm test packages/web/test/message-delivery.test.ts` or, after building, `pnpm test:e2e tests/browser/questions.spec.ts --project=desktop`.

Run `pnpm spike` for just the crash recovery tests. Playwright drives the production client and server with desktop Chromium, and with a phone profile for the tagged cases.

To exercise the same browser tests on the subpath deployment, run `pnpm build --base=/ai/` before `pnpm test:e2e`. Stop Pilot before taking a filesystem backup. [Backup and restore](docs/backup.md)

## Website

The homepage and Pilot’s Handbook are in [website/](website/README.md). They have their own lockfile and checks, and `pnpm install`, `pnpm build` and `pnpm test` at the repository root leave them out. Cloudflare publishes them from `main`. `.gitattributes` keeps the folder out of release archives.

## Versioning

Pilot's core, server, and web client ship together. The root `package.json` holds their shared version. Read it with `pnpm pkg get version` from the repository root. **Settings → Account → About** shows the running server's version and links to the commit recorded at build time when available. The server also logs its version in the `ready` event at startup. For an untagged checkout, include the output of `git describe --tags --match 'v[0-9]*' --always --dirty` in bug reports to identify local changes.

Pilot uses semantic versioning. After `0.9.0`, releases are `0.9.1`, `0.9.2` and so on, for fixes and features alike. Say in the release notes what breaks, such as a renamed configuration key or a removed extension hook. Cut `1.0.0` when the documented interfaces are stable. From then on, breaking changes bump the major, compatible features bump the minor, and compatible fixes bump the patch. The HTTP API prefix (`/api/v1`) and the event stream's envelope version track protocol compatibility independently of the Pilot release.

Bump the root version once for the changes since the last tag. For example, `pnpm version patch --no-git-tag-version` prepares a patch bump for review. Then run `pnpm pictures` in `website/`. It retakes every screenshot that the homepage and the README use, so nobody has to look for stale ones. After verification, give the release commit an annotated `vMAJOR.MINOR.PATCH` tag matching the manifest. Summarize the changes in the tag message in Markdown, along with any steps needed to update an existing server. Create the tag with `git tag --annotate --cleanup=whitespace`, because Git otherwise drops the headings. [Verification steps](#verification)

Pushing the tag publishes the release. The [release workflow](.github/workflows/release.yml) builds Pilot, installs the result on Linux and macOS, and publishes it with the tag message as its notes. If one install fails, it publishes nothing. To try the same steps, run `pnpm build`, `node scripts/release.ts` and `sh scripts/try-release.sh`. This uses a temporary home folder and port 1969. [The release script](scripts/release.ts) lists the packages that load from disk. Everything else has to be inside the build, and [a browser test](tests/browser/release.spec.ts) checks the result.

The installer carries the version, the checksums and the Node.js version that it installs. To update Node.js, change its version and the eight checksums in [install.sh](scripts/install.sh) from `https://nodejs.org/dist/v<version>/SHASUMS256.txt`.
