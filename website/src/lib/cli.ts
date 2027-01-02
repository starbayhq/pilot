import { pilot } from '../data/handbook.ts';
import { inPilot } from '../data/site.ts';

/** A standalone command reference for readers outside the website. */
export function cliMarkdown(base: URL): string {
  const chapter = (slug: string) => new URL(`/handbook/${slug}.md`, base).href;

  return `# Pilot CLI and project commands

Starbay Pilot ${pilot.version} · [Commit \`${pilot.commit}\`](${inPilot()}) · [All chapters](${new URL('/llms.txt', base)})

You use Pilot in the browser. These commands install it, build it from its source and get you back in when no browser is signed in. Use the [HTTP API](${chapter('http-api')}) to automate chat requests.

## Install Pilot

On Linux or macOS, this puts the latest release and its own Node.js into \`~/pilot\`, starts it in the background and opens it in your browser. [What is in that folder](${inPilot('docs/server.md')}#the-folder-of-a-one-line-install)

\`\`\`sh
curl -fsSL ${pilot.repo}/releases/latest/download/install.sh | sh
\`\`\`

Update Pilot and choose whether it starts by itself in **Settings → Account**. The file \`~/pilot/pilot\` has these commands:

- \`~/pilot/pilot sign-in\` prints a link that signs you in once, in the next ten minutes. Keep it out of chat and logs.
- \`~/pilot/pilot service\` says whether Pilot runs in the background and where its log is. Add \`on\`, \`restart\` or \`off\`.
- \`~/pilot/pilot addon add <folder or Git address>\` adds an [add-on](${chapter('add-ons')}) or updates it. \`list\`, \`on <id>\`, \`off <id>\`, \`remove <id>\` and \`copy <id> [folder]\` manage them, as **Settings → Add-ons** does. An add-on can do everything that Pilot can, so read its code first.

In a checkout that you built, \`pnpm sign-in\`, \`pnpm service\` and \`pnpm addon\` do the same. The other [pnpm scripts](${inPilot('package.json')}) below need a checkout too. Run them in its root folder.

## Start from the source

Use Node.js \`>=26.13.1 <27\` and pnpm \`12.30.1\`. These commands start a fresh checkout of the revision above.

\`\`\`sh
git clone ${pilot.repo}.git &&
  git -C pilot checkout --detach ${pilot.commit} &&
  node pilot/scripts/first-start.mjs
\`\`\`

The [first start](${inPilot('scripts/first-start.mjs')}) installs dependencies, builds Pilot and starts the server. Open the printed link. It signs you in once, usually at \`http://127.0.0.1:1969/\`. Try [your first chat](${chapter('meet-pilot')}) with **Local echo** without a model account. Remote models receive the conversation context. Web lookups can send queries to Exa and URLs to Jina Reader.

Stop Pilot with Ctrl+C. For later starts, run \`pnpm start\` inside \`pilot/\`. For development, \`pnpm dev\` watches the server and web client. Reload the page after a client rebuild. Check the default listener from another terminal with \`curl -fsS http://127.0.0.1:1969/healthz\`. Expect \`{"ok":true}\`.

## Build and configure the server

Stop the foreground host with Ctrl+C before a full rebuild. It can take up to 30 seconds to exit while running work finishes. The [server](${inPilot('docs/server.md')}) still needs the checkout and installed dependencies after the build.

\`\`\`sh
pnpm build && pnpm start
\`\`\`

- For a [deployment](${chapter('deployment')}) under \`/ai/\`, build with \`pnpm build --base=/ai/\` and preserve the prefix at the proxy. The health check moves to \`/ai/healthz\`.
- Pilot uses defaults if \`config.toml\` is absent. See [config.example.toml](${inPilot('config.example.toml')}). To select an existing file, use \`PILOT_CONFIG=/etc/pilot/config.toml pnpm start\`. Relative data and instruction paths start beside that file. Set API keys in the host environment. Restart after [configuration](${chapter('configuration')}) changes.
- Keep \`storage.data_dir\` (default \`./data\`) private. It holds chats and credentials. Run one host per directory. Stop it before a [backup](${chapter('when-things-go-wrong')}).
- Enable [project locations](${chapter('three-ways-to-reach-a-project')}) in **Settings → Workspace**. Commands you [approve](${chapter('approvals-and-yolo')}) on **This machine** run as the host user and can read those files.

## Check and test Pilot

\`\`\`sh
pnpm pkg get version
pnpm check
pnpm test
pnpm build
pnpm exec playwright install chromium --only-shell
pnpm test:e2e
\`\`\`

\`pnpm spike\` runs just the crash recovery tests included in \`pnpm test\`. [Contributor guide](${inPilot('CONTRIBUTING.md')}) · [Changing Pilot](${chapter('changing-pilot')})

These commands leave out the homepage and this handbook in \`website/\`. That folder has its own lockfile and [commands](${inPilot('website/README.md')}).

## Manage UI extensions

An [add-on](${chapter('add-ons')}) can change the page too and needs no build. Use a UI extension only for what an add-on can’t do, such as another layout.

Replace the placeholders with the extension ID, its local Git checkout and the full commit ID you reviewed. A UI extension runs with your signed-in browser access. Its imports can expose files readable by the build account.

- Enable, update or roll back with \`pnpm ui-extension enable <id> <checkout> <full-commit>\`.
- Disable with \`pnpm ui-extension disable <id>\`. Use **Settings → Add-ons** for the ones that come with Pilot.
- After either CLI change, run \`pnpm --filter @starbayhq/pilot-web build\` with the deployed base path, or wait for the development watcher. Reload the page.

[Extension installer](${inPilot('scripts/ui-extension.mjs')}) · [Extending the UI](${chapter('extending-the-ui')})

## Other project tools

- Before enabling a [Telegram](${chapter('telegram')}) receiver, send the bot a private \`/start\`. With \`PILOT_TELEGRAM_BOT_TOKEN\` in the environment, run [\`node scripts/telegram-id.mjs\`](${inPilot('scripts/telegram-id.mjs')}). It reads pending updates from Telegram. Use only the ID matching your message’s UTC time.
- \`pnpm brand\` regenerates [brand assets](${inPilot('branding/README.md')}) using \`rsvg-convert\`. To check SVG exports without writing, run \`node branding/generate.mjs --svg-only --check\`.
`;
}
