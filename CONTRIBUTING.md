# Contributing

[Run Pilot locally](README.md#try-it) first. `pnpm dev` keeps running and rebuilds the UI when you edit it. Refresh the browser to see the change. Edits to server or core modules restart the backend automatically. For a one-off build of the server and UI, run `pnpm build` followed by `pnpm start`.

The [architecture guide](docs/architecture.md) says where each part of the code is and which checks belong to it. For artwork, colors, and icon exports, see the [branding guide](branding/README.md). Start each commit message as the [commit message guidelines](AGENTS.md#commit-messages) describe.

## Verification

```sh
pnpm check
pnpm test
pnpm build
pnpm exec playwright install chromium --only-shell
pnpm test:e2e
```

For a quick check, run one file with `pnpm test packages/web/test/message-delivery.test.ts` or, after building, `pnpm test:e2e tests/browser/questions.spec.ts --project=desktop`.

The test suite kills and restarts a host during model generation and tool execution to verify recovery. Run `pnpm spike` to run just those cases. Playwright drives the production client and server with desktop and mobile Chromium.

To exercise the same browser tests on the subpath deployment, run `pnpm build --base=/ai/` before `pnpm test:e2e`. Stop Pilot before taking a filesystem backup. [Backup and restore](docs/backup.md)

## Website

The homepage and Pilot’s Handbook are in [website/](website/README.md). They have their own lockfile and checks, and `pnpm install`, `pnpm build` and `pnpm test` at the repository root leave them out. Cloudflare publishes them from `main`. `.gitattributes` keeps the folder out of release archives.

## Versioning

Pilot's core, server, and web client ship together. The root `package.json` holds their shared version. Read it with `pnpm pkg get version` from the repository root. **Settings → Account → Workspace session** shows the web build's version, and the server logs its version in the `ready` event at startup. For an untagged checkout, include the output of `git describe --tags --match 'v[0-9]*' --always --dirty` in bug reports to identify the revision.

Pilot uses semantic versioning. During `0.x`, bump the patch for compatible fixes and the minor for features or breaking changes. For example, renaming a configuration key or removing a documented extension hook requires a minor bump. Cut `1.0.0` when the documented interfaces are stable. From then on, breaking changes bump the major, compatible features bump the minor, and compatible fixes bump the patch. The HTTP API prefix (`/api/v1`) and the event stream's envelope version track protocol compatibility independently of the Pilot release.

The first release uses the version already in the root manifest. For later releases, bump it once for the changes since the last tag. For example, `pnpm version patch --no-git-tag-version` prepares a patch bump for review. After verification, give the release commit an annotated `vMAJOR.MINOR.PATCH` tag matching the manifest. Summarize the changes in the tag message, along with any steps needed to update an existing server. [Verification steps](#verification)
