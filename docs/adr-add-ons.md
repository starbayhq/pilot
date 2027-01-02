# ADR 003 · Add-ons

[How to add and make one](add-ons.md)

## Decision

An add-on is one folder. The owner adds it with one command, and a running Pilot picks it up without a rebuild or a restart. Pilot’s own optional features move into the same format, so the base gets smaller as the set of add-ons grows.

## Why

Before this, an extension came in two halves. The page half had to be compiled into Pilot, and the server half needed an entry in `config.toml` and a restart. An owner who wanted both cloned a repository, approved a commit, rebuilt the page, edited the configuration and restarted.

That had three further costs:

- A server module that imports Pi makes Pilot start from its source files instead of its build. A ready-built release has no source files, so it could never run one.
- A page extension is compiled with Pilot’s own Svelte and Vite. A ready-built release would have to ship both.
- Modules could add tools and instructions but not hooks, although Pilot builds its own plan, turn limit and web search out of Pi’s hooks.

## The folder

```text
goal/
  addon.json              ID, name and description
  server.mjs              Tools, instructions, hooks and HTTP requests
  web.js                  Commands, a side panel and controls for the page
  skills/<name>/SKILL.md  Instructions for one kind of work
  themes/<name>.json      Colors under Appearance
```

`addon.json` and one of the other parts are required. Each part is plain JavaScript, Markdown or JSON that is used as it is. An author who prefers Svelte, React or TypeScript compiles first and publishes the result.

```json
{ "id": "goal", "name": "Goal", "description": "Keeps working until a goal you set is met." }
```

### The server part

`server.mjs` has a default export: an object, or a function that returns one. Pilot calls the function with `pi` and `dataDir`.

```js
export default ({ pi, dataDir }) => ({
  offline: true,
  sections: [{ key: 'rules', render: () => 'How to use these tools.' }],
  tools: [{ name: 'start', description: '…', parameters: { type: 'object', properties: {} }, async execute(args, api, ctx) {} }],
  hooks: [pi.hook(pi.GenerationTask, { onYield(reply, api, ctx) {} })]
});
```

- **Pi is passed in, never imported.** Pi compares hooks, documents and signals by identity, so an add-on with its own copy of Pi would silently do nothing. Passing it in also lets the same file run in a bundled Pilot.
- **Pilot adds the prefixes.** The model sees the tool `start` of the add-on `goal` as `goal__start`. No built-in tool has two underscores apart from MCP’s `mcp__`, and `mcp` is a reserved ID. An add-on therefore can’t replace `bash` and its approval by using the same name.
- **`dataDir`** is a private folder for the add-on’s own files. Pilot creates it when the add-on first reads the property. Removing the add-on keeps it.
- **Web access** works as for modules. Without `offline: true`, a chat with web access turned off goes without the add-on.

### The page part

`web.js` has a default export with the fields a page extension has today: `commands`, `panel`, `search` and the component slots. A component is a function instead of a Svelte component.

```js
export default {
  commands: [{ command: '/goal', label: 'Set a goal', run: context => context.setDraft('Goal: ' + context.draft) }],
  composerActions(element, context) {
    element.textContent = context.model;
    return { update(context) { element.textContent = context.model; }, destroy() {} };
  }
};
```

Pilot’s own Notes is the exception. Its panel is a large Svelte component that shares Pilot’s styles and icons, so it is compiled with Pilot and loads only while the add-on is on. Its server part is an ordinary one.

Plain DOM is the one interface that every framework can target and that doesn’t tie an add-on to a Svelte version. `context.request(path, init)` reaches the add-on’s own `fetch` handler on the server.

### Themes

A theme is JSON and not CSS. CSS can load files from another server, cover the page or hide what Pilot asks before it runs something. Thirteen named colors can’t, so the owner can add a theme without reading it as code. Pilot also works out the text color for buttons and the muted shades, which authors of the CSS themes had to get right by hand.

## Adding one

```sh
pnpm addon add https://github.com/example/goal#v1
pnpm addon add ../goal
```

The command copies the files, shows what they contain and asks. It runs none of them before the answer. `list`, `on`, `off` and `remove` cover the rest. Adding the same source again updates it. Settings does all of this too, and is the place for everyone who doesn’t write add-ons. Folders and SSH addresses are left to the command, because they use what only the owner of the machine has. Instead of a folder, Settings takes the `.tar.gz` that its **Download** makes.

Files go to `addons/<id>/<version>/` in the data directory, where the version is a hash of the contents. `addons/addons.json` names the active version of each. A new version is therefore a new path, which Node and the browser load fresh, and an interrupted update leaves the previous version active.

Pilot watches `addons.json`. New tools, instructions and hooks reach a chat with its next message. The page shows its part at once after a change in Settings or in a chat, and with the next reload after the command.

Pilot’s own add-ons are in the `addons` folder of its installation and run from there. They need no copy and no question, because their code came with Pilot, and they change only with an update of Pilot. Settings lists them under **Included with Pilot**. One with `"on": true` in its `addon.json` is on until the owner turns it off.

An add-on that fails to load never stops Pilot or the other add-ons. **Settings → Add-ons** shows the error. After a failed update, the previous version runs until Pilot restarts.

## Making one in a chat

`read_addon` returns the guide and the add-ons there are. Only then does the chat get `save_addon`, so a chat that makes none carries one short tool. The model sends each new or changed file in full, and the version it read. Pilot refuses a change to another version, because the owner would decide about files that the model has not seen.

Pilot checks the format and the syntax before it asks, and loads the add-on after the owner has agreed. If that fails, the model gets the error. The page shows the new part at once, and tells the owner about a mistake in it, which the model can’t see.

## Trust

An add-on runs with the same access as Pilot: its server part can read the chats, the keys and every file that Pilot can, and its page part acts as the signed-in owner. There is no sandbox, and the command says so before it asks. Nothing adds an add-on without the owner’s answer. For one from a chat, that is the approval card with all its files, and a passkey where Pilot uses them. YOLO never covers it. Pinned contents mean that a change at the source can’t reach Pilot until the owner adds it again.

The checks in the format prevent accidents, such as two tools with one name. They are no protection against a hostile add-on.

## What stays in the base

Chats, models, projects, approvals, files, search and the add-on loader. Everything else is a candidate to become an add-on. A new feature starts as one unless it can’t work outside the base.

Routines, delegated tasks and questions can’t. Pilot has to save “this prompt was sent” in the same step as the prompt itself, or a crash at the wrong moment loses or repeats it. They and six smaller features stay built in, and each has an `addon.json` with `"builtIn": true`. That gives them the same switch as an add-on. The owner gets a small Pilot by turning off what they don’t use, without a second copy of the code that keeps chats consistent.

## Left out

- **Model providers.** Pilot reads them once at the start. An add-on that supplies one is refused with an explanation.
- **Pi’s tool wrappers and custom tasks.** A wrapper could sit around the approval check by accident. Both can follow when an add-on needs them.
- **Several users, roles, a marketplace and a sandbox.** They would make the format larger than the features it carries.
- **Dependencies.** Pilot installs no packages for an add-on. Authors bundle what they use.

## Steps

[The to-do list](../TODO.md#add-ons) tracks these.

1. The loader, the command and the goal add-on, which proves tools, instructions, hooks, a document and a page command.
2. Themes, and the notes app as an add-on, which proves a side panel, HTTP requests and stored data. Anyone who has notes keeps them and the app.
3. A ready-built release with a one-line install.
4. Adding from **Settings**, and “make me an add-on that…” in a chat, with the same question before anything runs.
5. Logbook, which proves settings, an MCP server with its own approval rules, and links in **Files**.
6. Eclipse and the prompt starters, and with them the end of page extensions that had to be built into Pilot. Eclipse uses Pilot’s own components, so its page part is still compiled with Pilot, as is that of Notes.
7. Discourse and Telegram, and a switch for each feature that stays built in, such as routines.
8. Remove `extensions.modules`, which add-ons replace.

## Acceptance

With Pilot running and a chat open, add the goal add-on. Without a restart, ask that chat to keep going until a condition holds. Verify that it continues after an answer that leaves the goal open, stops once the goal is met, stops when the user presses **Stop**, and can’t continue forever. Turn the add-on off and verify that the next message no longer has its tools. Add a broken version and verify that the previous one keeps working and that Settings shows why.
