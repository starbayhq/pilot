# Build and install a Pilot extension

**Start with [an add-on](add-ons.md).** It is one folder that you add to a running Pilot, without a build or a change to the configuration. This guide covers what add-ons can’t do yet: Svelte components that are compiled into Pilot, themes that change fonts or the layout, and models.

Publish your extension as a Git repository. The operator clones it on the machine that runs Pilot. A single checkout can supply UI commands, [Svelte](https://svelte.dev/docs/svelte/overview) components and model-callable tools. Installed UI extensions are available to everyone who opens that Pilot instance.

## Learn from the bundled extensions

Two extensions run by default. Start with [Prompt Starters](../packages/web/src/extensions/prompt-starters/index.ts) to see a command and a composer button share one action. For a larger example, follow [Eclipse](../packages/web/src/extensions/eclipse/README.md#read-the-code) from its UI slots, themes and search results to its [HTTP-only notebook module](../packages/server/src/extensions/eclipse/notes.mjs). Try disabling each example in **Settings → Add-ons** and reloading.

[Discourse](../packages/web/src/extensions/discourse/McpDiscourse.svelte) and [Logbook](../packages/web/src/lib/McpAdd.svelte) are off by default. Their switches show or hide setup buttons in **Settings → MCP** immediately. Pilot loads the forum form on demand. Logbook uses the standard add-server form with a fixed name. These buttons are specific to Settings and add no public component slot.

## Package an extension as a Git repository

For example, a publisher could lay out a checklist extension like this. Include only the pieces your feature uses.

```text
pilot-checklist/
  README.md               # Installation steps and compatible Pilot versions
  package.json            # Optional display name and description for Settings
  index.ts                # UI entry point (index.js also works)
  ChecklistButton.svelte  # Optional composer control
  host/
    checklist.mjs         # Optional tools for the model
```

Provide one UI entry point, either `index.ts` or `index.js`, at the root of the extension repository. Start with the [checklist command below](#write-your-first-ui-command). Commit the files it imports, including any Svelte components and styles. The approval pins files in that Git commit. Keep extension imports within the repository or use dependencies provided by the Pilot build. Repositories containing symlinks or submodules are unsupported. Keep host imports out of the UI entry point. Pilot loads the host module separately in Node.js when the operator enables it.

To describe the extension in **Settings → Add-ons**, add `displayName` and `description` strings to the root `package.json`. For example, use `"displayName": "Checklist"` and `"description": "Turn a draft into a checklist with /checklist."`. Pilot includes these fields in the public web build so people can read them even when the extension is off.

## What installing an extension authorizes

A UI extension runs in the same page as the workspace. It can read displayed conversations and make API requests with the signed-in session. The fields in `UiContext` are conveniences for authors. The browser gives the module the same access as the rest of the client. At build time, extension imports and CSS asset references can also copy files readable by the build account into the public web bundle. Review these references in the commit you enable.

Enabling a host module authorizes its code to run **at server startup**, with the Pilot service account’s access to files, environment variables, network, and reachable Docker engines. Enabled tools are available to Pilot and its delegated tasks, subject to workspace binding and approval checks at execution. Authors can separate read-only tools and tools that change external state into modules so operators can enable them independently. [Server trust boundary](server.md#trust-boundary)

## Install from Git

From the Pilot root, clone the extension into a sibling directory. Replace `<extension-repo-url>` and `<release-tag>` with the publisher’s URL and a compatible release. You can do this with `pnpm dev` running. Choose your own extension ID. Pilot reserves `prompt-starters`, `eclipse`, `discourse` and `logbook` for its bundled extensions.

```sh
git clone --branch '<release-tag>' '<extension-repo-url>' ../pilot-checklist
git -C ../pilot-checklist rev-parse HEAD
```

Review that revision and its dependencies. Pass the full commit ID you reviewed to `enable`, using the extension’s exported `id` as the first argument.

```sh
pnpm ui-extension enable checklist ../pilot-checklist '<full-reviewed-commit>'
pnpm --filter @starbayhq/pilot-web build
```

For a running server, rebuild only the web client and reload the workspace. Use the same base path as before, for example `pnpm --filter @starbayhq/pilot-web build --base=/ai/`. If `pnpm dev` is running, wait for its watch build and reload. For a fresh checkout, run `pnpm build` followed by `pnpm start`. Type `/checklist` in a new chat to verify this example.

Pilot copies files from the commit into `packages/web/src/.pilot-ui/<id>-<commit>/`. The active record at `packages/web/src/.pilot-ui-active/<id>.js` identifies the source and selected commit. Pulling new commits or editing the working tree leaves the built extension on its approved revision. Use the CLI to manage these generated files.

UI extension modules may evaluate before sign-in because their chunks are public and API calls that require a session return HTTP 401 without one.

### Update, roll back or disable

To turn an installed UI extension off in your browser, uncheck it under **Settings → Add-ons** and choose **Reload to apply** if prompted. You can enable it again in the same list. This preference covers the extension’s commands, components, search and palettes. Host tools are configured separately in TOML.

Fetch the next release, review its diff against the active commit and run `enable` with the new full commit ID. To roll back, enable the previous commit. To remove the UI extension, run `pnpm ui-extension disable checklist`. Rebuild and reload after each change. Disabling removes the active record but keeps approved snapshots for rollback. A browser that turned off this ID remembers that choice on reinstall.

The build ignores loose source folders under `packages/web/src/extensions/`. Put your extension in its own Git repository, commit the source and enable the reviewed commit as described in [Install from Git](#install-from-git).

### Enable a host tool from the same repository

Hosting a UI and a tool in one repository still gives the operator two separate choices. For the host, use a dedicated checkout pinned to a reviewed commit so development edits cannot change what the next server restart imports. For example, create a detached worktree from the reviewed repository.

```sh
git -C ../pilot-checklist worktree add --detach ../pilot-checklist-host '<full-reviewed-host-commit>'
```

With `config.toml` at the Pilot root and `host/checklist.mjs` exporting the name `example.checklist`, merge these entries into your configuration. Append the module to `extensions.add` to retain the current and future defaults. Declaring its path alone does not load it. If you use a strict `extensions.enabled` allowlist, add its name there instead; do not combine the two modes.

```toml
[extensions]
add = ["example.checklist"]

[extensions.modules]
"example.checklist" = "../pilot-checklist-host/host/checklist.mjs"
```

Restart Pilot. Existing chats pick up the tools on their next message. A tools-only repository needs just this setup. To disable or remove the module, follow the [host instructions](server.md#custom-tool-extensions).

## Choose what to extend

| I want to… | Start here |
| --- | --- |
| Add tools, skills, commands or a panel without a rebuild | [Make an add-on](add-ons.md#make-one) |
| Add a slash command or quick-switcher action | [Write a UI command](#write-your-first-ui-command) in JavaScript or TypeScript |
| Put a control in the composer or content on the new-chat screen | [Add a Svelte component](#add-a-component) to the extension |
| Change the colors | [Make an add-on with a theme](add-ons.md#themes) |
| Change fonts or the layout too | [Add a CSS theme](#add-a-theme) |
| Change Pilot’s instructions or give the model a new tool | [Configure instructions and host tools](#extend-what-the-model-can-do) |
| Keep data from a host tool, such as saved notes | [Give the tool its own database](#give-a-host-tool-its-own-database) |
| Replace the sidebar, transcript, composer or entire workspace | [Build a custom client](#build-a-custom-client) against Pilot’s HTTP API |

## Write your first UI command

Follow the [local setup](../README.md#try-it) and create `index.ts` in your extension repository, for example `../pilot-checklist/`. The type import below resolves inside the approved snapshot. After enabling it, run `pnpm check` from Pilot’s root to catch misspelled fields. The web build alone skips type checking. Plain JavaScript in `index.js` works too.

```ts
import type { UiExtension } from '../../lib/ui-extensions';

export default {
  id: 'checklist',
  commands: [{
    command: '/checklist',
    label: 'Start a checklist',
    available: context => context.canEditDraft,
    run(context) {
      context.setDraft('- [ ] ' + context.draft);
    }
  }]
} satisfies UiExtension;
```

Commit `index.ts` in the extension repo, then run `pnpm ui-extension enable checklist ../pilot-checklist <full-commit>` from the Pilot root. Repeat this step with a new commit for each change you want to test. After the watch build finishes, reload Pilot. In a new chat, type `/checklist` and press Enter. The composer should contain `- [ ] ` ready to edit. To try the same command on existing text, type `Call the supplier`, open the quick switcher with **⌘K** or **Ctrl+K**, and choose **Start a checklist**. The draft should read `- [ ] Call the supplier`. Neither action requires a model connection. For a one-off build, run `pnpm check` and `pnpm build` from the repository root.

Pilot calls `available(context)` to decide when to offer a command. Its `run(context)` can be synchronous or return a promise. The context supplies `conversationId` (`null` on a new chat), the selected `model` ID, its catalog entry `modelInfo` when available, the current `draft` text and `canEditDraft`. The optional `uiExtensions` list contains the IDs that registered successfully. Use `setDraft(text)` to update the text while preserving the draft’s attachments and focusing the composer. [UI extension types](../packages/web/src/lib/ui-extensions.ts)

Use `context.assistantName ?? 'Pilot'` for the name above replies. Call `context.renameAssistant?.()` to open the shared name editor. The owner chooses one name for all devices.

### Respond to server capabilities

Set `usesHostExtensions: true` on the UI extension to request the shared list of enabled host extension IDs. Pilot fetches it after sign-in and updates `context.hostExtensions` when it arrives. Treat an absent list as unavailable. Call `context.refreshHostExtensions?.()` to refresh it after a workspace change. A failed refresh retains the last successful list.

Eclipse checks `context.hostExtensions?.includes('eclipse')` before [offering Notes](../packages/web/src/extensions/eclipse/index.ts), [offering its commands or searching titles](../packages/web/src/extensions/eclipse/notes/commands.ts). The browser can still show the welcome panel and palettes when the operator turns off the notebook. Server routes enforce access independently.

## Add a component

**Use Svelte 5 for components you register with Pilot.** All slots accept a Svelte component with one reactive prop, `context`. Keep shared logic in ordinary JavaScript or TypeScript. If you already have a custom element, a small Svelte wrapper can render it and pass through the values it needs.

| Export field | Where Pilot renders the component |
| --- | --- |
| `newConversation` | Below the welcome heading when there is no selected conversation |
| `composerActions` | Beside Runtime in the composer toolbar |
| `headerActions` | Immediately before the Appearance button in the workspace header |
| `sidebar` | Above the workspace navigation footer |
| `appearance` | Inside the Appearance picker |
| `panel(context)` | A tab in the right sidebar |

Return `{ title, component }` from `panel(context)` for a tab, or `undefined` to hide it. For a lazy tab, use `{ title, load: () => import('./View.svelte').then(m => m.default) }`. Pilot mounts only the selected view and supplies the frame, divider and close button. Use `context.showPanel(id)` with your extension ID to open the view, check `context.panel` for the active ID and call `context.showPanel(null)` to close the sidebar. Before following a link to a chat, await `context.revealChat()`. It checks for unsaved changes, closes the panel on a phone and returns whether to continue. A view can export an async `beforeLeave(back)` function. Return `false` to stay in the view, for example after a failed save or when Escape (`back === true`) returns from a detail to the list.

On small screens, including when a phone keyboard is open, the welcome region scrolls and stays anchored to its end next to the composer. Put content that must stay visible last.

To link back to a message in the main transcript, set the chat URL’s fragment to `#message-` followed by the article’s `data-message-id`. The `data-pilot-message-links` attribute on the transcript indicates that Pilot handles loading earlier pages and focusing the linked message.

An extension can also export an asynchronous `search(query, context)`. Return results with a stable `id`, a display `label` and a `run()` action. The quick switcher searches nonempty terms that don’t start with `/`.

To give the checklist command a button, create `ChecklistButton.svelte` beside `index.ts`. The toolbar sits inside the message form, so use `type="button"` for a control that edits a draft.

```svelte
<script lang="ts">
  import type { UiContext } from '../../lib/ui-extensions';
  let { context }: { context: UiContext } = $props();
</script>

<button type="button" disabled={!context.canEditDraft}
  onclick={() => context.setDraft('- [ ] ' + context.draft)}>
  Start a checklist
</button>
```

In `index.ts`, add `import ChecklistButton from './ChecklistButton.svelte';` and add `composerActions: ChecklistButton,` beside `id` in the default export. Commit both files, enable that commit, then reload after the build and click **Start a checklist** with a draft in the composer. For a working example that shares prompt logic between a command and a component, see the [bundled prompt starters](../packages/web/src/extensions/prompt-starters/index.ts).

### Registration and troubleshooting

Use a unique extension ID starting with a lowercase letter, followed by lowercase letters, digits, dots, underscores or hyphens. Command names start with a slash and a lowercase letter and may continue with lowercase letters, digits, underscores or hyphens. Pilot reserves its built-in commands and registers enabled modules in extension ID order. An ID mismatch or command conflict prevents the whole module from registering.

For compile errors, check the build output. For import or registration failures, open **Settings → Add-ons → Errors in this page**. If `available` or `search` throws, Pilot omits that command or those results and logs the error in the browser console.

## Add a theme

For colors alone, [make an add-on](add-ons.md#themes). It needs no build. This section is for a theme in CSS, which can also change fonts and the layout.

An enabled UI extension can supply `themes/light/*.css` and `themes/dark/*.css` in its repository. Give each palette a unique ID within its scheme. On a separate line, `/* Preferred theme */` selects the initial palette for that scheme. Use `/* Default theme */` to also start in that scheme on a first visit. Pilot checks installed Git extensions before bundled ones and respects saved choices. Eclipse starts in [Starship Dawn](https://www.arpitjalan.com/posts/starship-dawn-a-dark-theme-for-omarchy/) and offers Starship Day as its preferred light palette. When no enabled extension supplies a preferred palette, the workspace uses its base colors, which are the same two palettes, and follows the device’s light or dark mode by default.

For a theme-only extension, create a Git repository with a root `index.js` containing `export default { id: "ocean" };`. Add `themes/light/ocean.css` with the following contents, commit both files, and enable that revision with `pnpm ui-extension enable ocean ../ocean <full-commit>`. After rebuilding and reloading, select **Ocean** under **Appearance → Light theme**.

```css
/* Theme: Ocean */
[data-scheme="light"][data-palette="ocean"] {
  --palette-bg: #f8fbfc;
  --palette-fg: #182c38;
  --palette-accent: #155879;
}
```

The lowercase, hyphen-separated filename is the palette ID. The build rejects duplicate IDs within a scheme. Prefix your theme IDs when distributing several palettes. Match the selector to the directory and ID so the picker swatch and the workspace use the same colors. The optional first-line comment sets the display name. Add a file under `themes/dark/` with a dark selector for a dark variant. **System** remembers each scheme's selection.

Borders, panels and muted text derive from the palette. Use `--palette-accent` for controls and links, `--accent-text` for a stronger shade of accent-colored text when the accent is too faint to read, `--palette-on` for text on accent-colored buttons and `--palette-selection` for selected rows. Use `--pilot-font` for the interface, `--pilot-font-chat` for messages and the composer, and `--pilot-font-mono` for code. The Corners control sets `--radius` and `--radius-sm`. Leave them unset to honor the user’s choice. For layout changes, scope selectors to the active theme and address a workspace region by name. Available `data-pilot-region` values are `sidebar`, `header`, `welcome`, `welcome-title`, `transcript`, and `composer`.

```css
:root[data-scheme="light"][data-palette="ocean"] [data-pilot-region="composer"] {
  border-inline-start: 3px solid var(--pilot-accent);
}
```

## Extend what the model can do

Pilot has one configurable agent. Edit the plain Markdown file `agents/chat.md`, or set `[agent] instructions` to another file. Instructions load at startup. Host configuration selects enabled tools and model defaults; chats keep their selected model and thinking level. [Bundled instructions](../agents/chat.md)

Delegation is enabled by default through `pilot.delegate`. If you set `extensions.enabled`, include it there. The model supplies a self-contained task to `delegate`, which starts a child immediately and returns its ID. Use `wait_delegate` to collect results, `delegation_status` to inspect progress, `continue_delegate` for follow-ups, and `cancel_delegate` to stop an assignment. Children inherit the model, thinking level, web access and workspace. They cannot delegate, schedule routines or ask the owner questions. [Parallel delegation](server.md#parallel-delegation)

Start with the [clock module](../examples/tools/clock.mjs) and [host setup and approvals](server.md#custom-tool-extensions). A UI command can put a request in the draft with `context.setDraft('Use the clock to tell me the UTC time.')`. The host must enable the tool separately. The optional `namespace` describes a module’s tools in Code Mode.

For chat-specific instructions, add a prompt section beside `name`. This example uses a `Set` of numeric chat IDs called `pending`.

```js
sections: [{ key: 'todos', render: ({ conversationId }) =>
  pending.has(conversationId) ? 'Check the pending tasks.' : undefined }]
```

Pi calls `render` before each model request, possibly several times per reply. Return `undefined` to omit the section. If it throws, Pi logs `extension_error` and keeps any previous text. Omit unused `tools` or `sections` arrays. For Pi’s hooks, [make an add-on](add-ons.md#hooks). Update state in `execute` or handle a UI action in `fetch` below.

### Give a host tool its own database

A host module that keeps data, such as saved notes, can default-export a function instead of the extension object. At startup, Pilot creates a private directory named after the extension under `extensions/` in its data directory. It calls the function with `{ dataDir }` set to that directory, then loads the extension the function returns. With the default `storage.data_dir`, this module keeps its notes in `data/extensions/example.notes/notes.sqlite`. It uses Node’s built-in `node:sqlite`, so it needs no dependencies.

```js
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export default function ({ dataDir }) {
  let db;
  function notes() {
    if (!db) {
      db = new DatabaseSync(join(dataDir, 'notes.sqlite'));
      db.exec('CREATE TABLE IF NOT EXISTS notes (task_id INTEGER PRIMARY KEY, text TEXT NOT NULL)');
    }
    return db;
  }
  return {
    name: 'example.notes',
    tools: [{
      name: 'save_note',
      description: 'Save a note for later.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false
      },
      replay: 'safe',
      async execute({ text }, api) {
        notes().prepare('INSERT OR IGNORE INTO notes (task_id, text) VALUES (?, ?)').run(api.taskId, text);
        return { output: [{ type: 'text', text: 'Saved the note.' }] };
      }
    }]
  };
}
```

**Keep your tables out of `durable.sqlite`.** Pi Durable takes a write lock on that database for every transaction, including reads. A second connection can stall the server, and a failed Pi commit stops every conversation until Pilot restarts. Leave the other files in the data directory to Pilot as well.

Open the database when a tool first runs, as `notes()` does. Module startup and tool execution both run under the data-directory lease. Pilot runs no module code at shutdown. SQLite keeps every committed change when the process exits.

Pi saves each tool call before `execute` runs. If Pilot stops mid-call, Pi reruns the call on the next start only when the tool sets `replay: 'safe'`. Otherwise the model gets an `interrupted` error and may request the same action in a new call. A rerun keeps the call’s `api.taskId`, and Pi never reuses a task ID in the same store. Keying each row on that ID with `INSERT OR IGNORE` makes a rerun harmless. [Tool recovery policy](adr-runtime.md#recovery-evidence)

Build paths from `dataDir` so [backups](backup.md) include the files and restores use the new location.

To serve a panel, add `fetch(request, path)` beside `name` and return a Web `Response`. See the [`ExtensionFetch` type](../packages/server/src/extensions.ts). From the UI, `fetch(import.meta.env.BASE_URL + 'api/v1/extensions/example.notes/items')` reaches that module with `path === '/items'`, even under `/ai/`. Browser chat IDs are strings. HTTP-only modules can omit `tools`.

All signed-in clients can reach an enabled module’s endpoints. Pilot checks the session and, except for GET and HEAD, the origin. It strips cookie and authorization headers and limits bodies to 8 MiB. Responses default to a sandboxed CSP that blocks scripts and subresources. Return an error response for expected failures. An unexpected exception gives the client a generic 500.

## Build a custom client

The component slots add content inside the bundled workspace. To take control of navigation, message rendering or the composer itself, edit the workspace in your checkout. The web entry point mounts the root component, which owns those regions and decides where extensions appear. [Web entry point](../packages/web/src/main.ts) · [Workspace component](../packages/web/src/App.svelte)

A client in Svelte 5, another framework or plain JavaScript can use the same HTTP and streaming APIs as the bundled workspace.

Point the web entry at your own client, or configure your own frontend build to emit `index.html`, its assets and `pilot-base-path.txt` containing the base path (usually `/`) into `packages/web/build/`. Run `pnpm --filter @starbayhq/pilot-server build` and `pnpm start` to serve that build and the API from the same origin. Keep your source outside the output directory because the stock `pnpm build` regenerates it. A replacement client chooses which features to expose and must mount any UI extensions it wants to support.

To bring up a minimal chat client, implement this round trip first. All paths below use the `/api/v1` prefix.

1. In token mode, prompt for the workspace token and post `{token}` as JSON to `/session`. In passkey mode, use the WebAuthn sign-in routes. Serve the client on the configured origin so the browser supplies the matching Origin on writes and sends the session cookie on API requests. [Sign-in routes](server.md#http-interface)
2. Post `{"location":"none","yolo":false,"offline":true}` to `/conversations` and take the conversation ID from the returned snapshot. This starts without a workspace or web access. An empty object uses the owner’s defaults, which can include YOLO.
3. Open an `EventSource` at `/conversations/:id/events` under the API prefix. Listen for the named `snapshot` event. For both versions 1 and 2, replace the displayed conversation window with the payload’s `snapshot`. Close the stream when switching conversations.
4. Post `{text, requestId}` to `/conversations/:id/messages`. Send the displayed model as `expectedModel`, the `workspaceRevision` (initially 0) and `offline: true` when web access is off. Generate a UUID for each new submission and reuse it with the same payload on retry. A 202 response acknowledges submission. Render the reply as it arrives on the stream.

To let Pilot ask questions, include `allowQuestions: true` in the message request. Look for `pendingQuestionId` regardless of `status`. The matching message holds `questions`, a list of `{question, options: [{label, description}]}`. If it has left `messages`, read `pendingQuestion`. Post `{questionId, answers}` to `/conversations/:id/answers` with one option number (starting at 1) or text per question, in order.

A `liveTools` entry can carry `approval`. Each child in `delegations` can carry `approvals`, with the tool `name` and its `approval`. Show the arguments, any `serverUrl` and any `routine` schedule and prompt. With `addon`, approving adds code to Pilot. Warn about `hiddenCharacters` and `stale` requests. Post `{allow, park}` to `/conversations/:id/workspace-approvals/:task` in the parent or the child at `conversationId`, whichever owns the request. On a 409, use the latest snapshot. If the MCP server or tool definition changed, show the new request for review. Never reuse a decision for another `park`.

A message can carry one `artifact` and a child task a list of `artifacts`. Web artifacts also support preview. [Approval and artifact fields](server.md#http-interface)

[HTTP and streaming reference](server.md#http-interface) · [Server routes](../packages/server/src/app.ts) · [Core runtime](../packages/core/src/index.ts)
