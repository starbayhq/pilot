# Customization

**Start with [an add-on](add-ons.md).** It is one folder that you add to a running Pilot, and it can bring tools, instructions, commands, a panel, themes and styles. You can also ask Pilot to make one. This guide covers what is left: the instructions that Pilot starts with and a client of your own.

| I want to… | Start here |
| --- | --- |
| Add tools, skills, commands, buttons or a panel | [Make an add-on](add-ons.md#make-one) |
| Use models that Pilot doesn’t have | [Bring them with an add-on](add-ons.md#models) |
| Change the colors | [Make a theme](add-ons.md#themes) |
| Change fonts or the layout | [Add styles from an add-on](add-ons.md#fonts-and-layout) |
| Change Pilot’s instructions | [Write your own](#extend-what-the-model-can-do) |
| Replace the entire workspace | [Build a custom client](#build-a-custom-client) on Pilot’s HTTP API |

## Extend what the model can do

Pilot has one configurable agent. Edit the plain Markdown file `agents/chat.md`, or set `[agent] instructions` to another file. Instructions load at startup. Host configuration selects enabled tools and model defaults; chats keep their selected model and thinking level. [Bundled instructions](../agents/chat.md)

Delegation is on by default, and [Settings → Add-ons](add-ons.md#choose-what-the-model-can-do) turns it off. The model supplies a self-contained task to `delegate`, which starts a child immediately and returns its ID. Use `wait_delegate` to collect results, `delegation_status` to inspect progress, `continue_delegate` for follow-ups, and `cancel_delegate` to stop an assignment. Children inherit the model, thinking level, web access and workspace. They cannot delegate, schedule routines or ask the owner questions. [Parallel delegation](server.md#parallel-delegation)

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
