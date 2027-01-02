# Customization

**Start with [an add-on](add-ons.md).** It is one folder that you add to a running Pilot, and it can bring tools, instructions, commands, a panel, themes and styles. You can also ask Pilot to make one. This guide covers what is left: the instructions that Pilot starts with, tools that come with the configuration, and a client of your own.

| I want to… | Start here |
| --- | --- |
| Add tools, skills, commands, buttons or a panel | [Make an add-on](add-ons.md#make-one) |
| Change the colors | [Make a theme](add-ons.md#themes) |
| Change fonts or the layout | [Add styles from an add-on](add-ons.md#fonts-and-layout) |
| Change Pilot’s instructions, or give it a tool from the configuration | [Instructions and host tools](#extend-what-the-model-can-do) |
| Keep data from a host tool | [Give the tool its own database](#give-a-host-tool-its-own-database) |
| Replace the entire workspace | [Build a custom client](#build-a-custom-client) on Pilot’s HTTP API |

## Extend what the model can do

Pilot has one configurable agent. Edit the plain Markdown file `agents/chat.md`, or set `[agent] instructions` to another file. Instructions load at startup. Host configuration selects enabled tools and model defaults; chats keep their selected model and thinking level. [Bundled instructions](../agents/chat.md)

Delegation is enabled by default through `pilot.delegate`. If you set `extensions.enabled`, include it there. The model supplies a self-contained task to `delegate`, which starts a child immediately and returns its ID. Use `wait_delegate` to collect results, `delegation_status` to inspect progress, `continue_delegate` for follow-ups, and `cancel_delegate` to stop an assignment. Children inherit the model, thinking level, web access and workspace. They cannot delegate, schedule routines or ask the owner questions. [Parallel delegation](server.md#parallel-delegation)

Start with the [clock module](../examples/tools/clock.mjs) and [host setup and approvals](server.md#custom-tool-extensions). The optional `namespace` describes a module’s tools in Code Mode.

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

To serve a panel, add `fetch(request, path)` beside `name` and return a Web `Response`. See the [`ExtensionFetch` type](../packages/server/src/extensions.ts). A request to `api/v1/extensions/example.notes/items` under Pilot’s base path reaches that module with `path === '/items'`. Browser chat IDs are strings. HTTP-only modules can omit `tools`.

All signed-in clients can reach an enabled module’s endpoints. Pilot checks the session and, except for GET and HEAD, the origin. It strips cookie and authorization headers and limits bodies to 8 MiB. Responses default to a sandboxed CSP that blocks scripts and subresources. Return an error response for expected failures. An unexpected exception gives the client a generic 500.

## Build a custom client

Add-ons add content inside the workspace. To take control of navigation, message rendering or the composer itself, edit the workspace in your checkout. The web entry point mounts the root component, which owns those regions and decides where add-ons appear. [Web entry point](../packages/web/src/main.ts) · [Workspace component](../packages/web/src/App.svelte)

A client in Svelte 5, another framework or plain JavaScript can use the same HTTP and streaming APIs as the bundled workspace.

Point the web entry at your own client, or configure your own frontend build to emit `index.html`, its assets and `pilot-base-path.txt` containing the base path (usually `/`) into `packages/web/build/`. Run `pnpm --filter @starbayhq/pilot-server build` and `pnpm start` to serve that build and the API from the same origin. Keep your source outside the output directory because the stock `pnpm build` regenerates it. A replacement client chooses which features to expose and must load the page parts of add-ons itself.

To bring up a minimal chat client, implement this round trip first. All paths below use the `/api/v1` prefix.

1. In token mode, prompt for the workspace token and post `{token}` as JSON to `/session`. In passkey mode, use the WebAuthn sign-in routes. Serve the client on the configured origin so the browser supplies the matching Origin on writes and sends the session cookie on API requests. [Sign-in routes](server.md#http-interface)
2. Post `{"location":"none","yolo":false,"offline":true}` to `/conversations` and take the conversation ID from the returned snapshot. This starts without a workspace or web access. An empty object uses the owner’s defaults, which can include YOLO.
3. Open an `EventSource` at `/conversations/:id/events` under the API prefix. Listen for the named `snapshot` event. For both versions 1 and 2, replace the displayed conversation window with the payload’s `snapshot`. Close the stream when switching conversations.
4. Post `{text, requestId}` to `/conversations/:id/messages`. Send the displayed model as `expectedModel`, the `workspaceRevision` (initially 0) and `offline: true` when web access is off. Generate a UUID for each new submission and reuse it with the same payload on retry. A 202 response acknowledges submission. Render the reply as it arrives on the stream.

To let Pilot ask questions, include `allowQuestions: true` in the message request. Look for `pendingQuestionId` regardless of `status`. The matching message holds `questions`, a list of `{question, options: [{label, description}]}`. If it has left `messages`, read `pendingQuestion`. Post `{questionId, answers}` to `/conversations/:id/answers` with one option number (starting at 1) or text per question, in order.

A `liveTools` entry can carry `approval`. Each child in `delegations` can carry `approvals`, with the tool `name` and its `approval`. Show the arguments, any `serverUrl` and any `routine` schedule and prompt. With `addon`, approving adds code to Pilot. Warn about `hiddenCharacters` and `stale` requests. Post `{allow, park}` to `/conversations/:id/workspace-approvals/:task` in the parent or the child at `conversationId`, whichever owns the request. On a 409, use the latest snapshot. If the MCP server or tool definition changed, show the new request for review. Never reuse a decision for another `park`.

A message can carry one `artifact` and a child task a list of `artifacts`. Web artifacts also support preview. [Approval and artifact fields](server.md#http-interface)

[HTTP and streaming reference](server.md#http-interface) · [Server routes](../packages/server/src/app.ts) · [Core runtime](../packages/core/src/index.ts)
