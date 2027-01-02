# Add-ons

An add-on gives Pilot something new: tools for the model, instructions, a command, a button, a side panel or a theme. It is one folder, and you add it while Pilot runs. There is nothing to build, configure or restart.

**Settings → Add-ons** has three lists. **Added by you** has the ones you added and the ones Pilot made for you. Under **Included with Pilot** you switch Pilot’s own extras on and off, and under **What the model can do** the parts that are built into Pilot.

## Turn on Goal

[Goal](../addons/goal/server.mjs) comes with Pilot and is off at first. Turn it on under **Included with Pilot**, type `/goal` in a chat and say what should be true at the end, for example `Goal: all tests pass`. Pilot then keeps working after an answer that leaves the goal open, up to ten times in one reply. Press **Stop** to end it sooner.

## Use a model on your own computer

[Model servers](server.md#your-own-model-server) also comes with Pilot and is off at first. It connects Ollama, LM Studio, llama.cpp, vLLM or your company’s gateway. Turn it on and enter the address in the form below its switch.

## Turn off what you don’t use

Five add-ons come with Pilot and are on at first. Turning one off removes it from every browser. What you saved with it and your choices stay.

- [**Eclipse**](../packages/web/src/addons/eclipse/README.md) is Pilot’s look. It brings the welcome screen and lets you choose fonts, an accent and the text size.
- [**Hidden keys**](server.md#keep-keys-from-the-model) hides keys and passwords in files and command output from the model.
- [**Notes**](using-pilot.md#notes) keeps Markdown notes beside the chat.
- [**Palettes**](../addons/palettes) adds nine themes to **Appearance**, such as Nord, Gruvbox and Rose Pine. They change only colors, and work with and without Eclipse.
- [**Prompt starters**](../addons/prompt-starters/web.js) offers prompts for a new chat with the **Starters** menu or `/starter`. To have your own prompts there, ask for them in a chat. Pilot then uses its copy with your changes.

## Choose what the model can do

Delegated tasks, questions, plans, routines, skills, web search, web previews, computer health and the search of your other chats are built into Pilot. Each has a switch under **What the model can do**, which applies to all chats from their next message.

The number beside a switch says about how many tokens its tools add to each request. A new chat without a project starts with about 3,200 tokens of Pilot’s own tools and instructions. With everything off, it is about 800.

Turning one off deletes nothing. Routines wait, and Pilot catches up when you turn them on again. Delegated tasks that are running finish, and you can still answer a question that is open.

## Add one

Open **Settings → Add-ons**. Pilot shows what an add-on contains and asks before it adds it. It can come from two places:

- **From a Git repository.** Enter its web address. End it with `#v1` to choose a tag or a branch.
- **From a file.** Choose **Add from a file** and pick a `.tar.gz` that someone sent you.

You can also update, turn off and remove add-ons there, and see why one could not load. Removing one keeps what it saved. Chats get a change with their next message. Where you sign in with a passkey, Pilot asks for it before it runs new code. If an update fails to load, the previous version runs until Pilot restarts.

**Only add code that you have read or whose author you trust.** An add-on can do everything that Pilot can. Its `server.mjs` can read your chats, keys and files, and its `web.js` acts as you. Pilot keeps its own copy of the files, so a later change at the source reaches you only when you add it again.

## Ask Pilot to make one

Say what you want in any chat, for example “Make me an add-on that shows today’s weather beside the chat”. The command `/add-on` starts such a message. Pilot writes the files and shows all of them, and nothing runs until you choose **Approve**. Where you sign in with a passkey, Pilot asks for it too. A later “Make the button smaller” changes the same add-on.

The model can’t see what happens in the page. If a button or a panel looks wrong, tell it what you see.

To allow changes only [from a terminal](#try-a-change), put `"pilot.add-ons"` in [`extensions.disabled`](server.md#configuration). Add-ons that you have keep working.

## Make one

Make a folder with an `addon.json` and at least one of the other parts.

```text
standup/
  addon.json              ID, name and description
  server.mjs              Tools, instructions, hooks, models, a messenger and HTTP requests
  web.js                  Commands, a side panel and controls for the page
  skills/<name>/SKILL.md  Instructions for one kind of work
  themes/<name>.json      Colors under Appearance
```

```json
{ "id": "standup", "name": "Standup", "description": "Collects what you did today." }
```

The ID can have up to 24 lowercase letters, digits and single hyphens, and starts with a letter. Files are used as they are. To write Svelte, React or TypeScript, compile it first and publish the result. Pilot installs no packages, so bundle what you need. A folder can hold up to 1,000 files and 20 MB, without links.

To share an add-on, such as one that was made in a chat, choose **Download** next to it in **Settings → Add-ons**. Others add that file there. For more than a few people, put the folder in a Git repository with `addon.json` at the top. They add it with the repository’s address and get your changes with **Update**.

### Skills only

An add-on with only `skills/` contains no code. It is the simplest way to share how your team works. Each skill has [the usual format](using-pilot.md#skills). If you have a skill of the same name in **Settings → Skills**, Pilot uses yours.

### Themes

An add-on with only `themes/` contains no code either. Each file is one theme. Its name has lowercase letters, digits and single hyphens.

```json
{
  "name": "Ocean",
  "scheme": "light",
  "colors": {
    "background": "#f8fbfc", "text": "#182c38", "accent": "#155879",
    "red": "#a8323a", "orange": "#a04f10", "yellow": "#7c5b00", "green": "#3c6b2f",
    "cyan": "#12686b", "blue": "#245f9e", "magenta": "#8a3f78"
  }
}
```

The theme appears in **Appearance** under **Light theme** or **Dark theme**, whichever `scheme` says. Write every color as `#rrggbb`. Links have the color `accent`, so choose one that is easy to read on `background`. You can add `selection` for selected rows, `surface` for boxes and `sidebar`. Otherwise Pilot mixes them from the others. It also picks readable text for colored buttons.

You can ask for one in a chat, such as “Make me a dark theme like a forest at night”. A theme only has colors. An add-on can also change [fonts and the layout](#fonts-and-layout).

### Tools and instructions

`server.mjs` exports an object, or a function that returns one.

```js
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export default ({ dataDir }) => {
  const file = join(dataDir, 'today.txt');
  return {
    offline: true,
    sections: [{ key: 'rules', render: () => 'When the user finishes something, note it with standup__note.' }],
    tools: [{
      name: 'note',
      description: 'Note one thing the user finished today.',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      async execute({ text }) {
        await appendFile(file, text + '\n');
        return { output: [{ type: 'text', text: 'Noted.' }] };
      }
    }],
    async fetch(request, path) {
      if (path !== '/today') return new Response(null, { status: 404 });
      return new Response(await readFile(file, 'utf8').catch(() => 'Nothing yet.'));
    }
  };
};
```

- **Tool names** get the add-on’s ID in front. The model sees `note` as `standup__note`. In tool names, hyphens of the ID become underscores.
- **`execute`** gets the arguments and returns what the model reads. Throw an error to say what went wrong.
- **`dataDir`** is a private folder for your files. To use a service that needs a key, ask for the key in your panel and keep it there. It must not be in the code.
- **`offline: true`** says that the add-on sends nothing to another service. Without it, chats with [web access off](using-pilot.md#keep-a-chat-off-the-web) go without the add-on.
- **`reload()`**, which your function gets beside `dataDir`, runs it again. Call it when the user has changed something that your tools or models depend on. If that fails, it throws, and what you had goes on.
- **`fetch`** answers requests from your own page part. Only someone who is signed in can reach it. Its third argument has `confirm()`, which refuses the request unless the person has just used their passkey, where Pilot has them. Call `await context.confirm()` on the page before such a request. `session` is a signal that ends when they sign out.
- **`mcp`** improves the tools of an [MCP server](#an-mcp-server).
- **`messenger`** lets Pilot [reach you elsewhere](#a-messenger).
- **`providers`** brings [models](#models).

`render` gets the numeric `conversationId` and runs before each request to the model. Return `undefined` to say nothing in that chat.

A tool can also have these options:

| Option | What it does |
| --- | --- |
| `approval: { scope: 'notes' }` | Pilot asks before every call, even with YOLO. To decide for each call, add `async review(args, api, context)`. Return `true` to ask and `undefined` to go ahead. A misspelled `approval` asks nothing, so try it with something harmless. |
| `executionMode: 'parallel'` | Up to three calls can run at once. Use it only for reads that call no other tools. |
| `replay: 'safe'` | Pilot runs the call again if it stopped in the middle of it. Make sure that a second run does no harm. `api.taskId` stays the same. |

`execute(args, api, context)` can show its progress with `api.output('Publishing…')`. Pass `context.abortSignal` to slow work, such as `fetch`, so that **Stop** ends it.

To keep a lot of data, make a database of your own in `dataDir` with Node’s `node:sqlite`. Open it when you first need it. **Never open `durable.sqlite`**, because a second connection can stop every chat.

### Hooks

A hook changes what happens around a request to the model or a tool call. The function gets Pi as `pi`. Never import Pi yourself, because hooks of another copy of Pi do nothing.

```js
export default ({ pi }) => ({
  hooks: [pi.hook(pi.GenerationTask, { onYield(answer, api, ctx) { /* After an answer without tool calls. */ } })]
});
```

`pi` has `hook`, `GenerationTask`, `ToolTask`, `CompactionTask` and `LiveDoc` from Pi Durable. Two helpers are Pilot’s own: `chatState(key, initial)` saves something with a chat, and `notice(shown, text)` writes a follow-up for the model that the chat shows as a notice. [Goal](../addons/goal/server.mjs) uses all of this in 70 lines. A hook that always continues never lets a reply end, so give yours a limit.

### An MCP server

If the service has an MCP server, Pilot already gives the model its tools. An add-on can connect it with a form of its own, decide which calls ask first and list what the calls read or saved. [Logbook](../addons/logbook/server.mjs) does all of this.

`mcp` gets the `name`, `url` and `tools` of each web server that is connected. Return nothing for those that aren’t yours.

```js
export default ({ mcpServer }) => ({
  mcp({ name, url }) {
    if (name !== 'recipes') return;
    return {
      asks: (tool, args) => tool !== 'add_to_shopping_list',
      async call(tool, args, next) {
        const result = await next();
        if (tool !== 'save_recipe' || result.isError) return result;
        const page = new URL('/recipes/' + encodeURIComponent(args.title), url).href;
        return { ...result, links: [{ url: page, title: args.title, heading: 'Recipes', saved: true }] };
      }
    };
  },
  async fetch() {
    return Response.json({ connected: mcpServer('recipes')?.state === 'ready' });
  }
});
```

All parts of the answer are optional:

| Part | What it does |
| --- | --- |
| `asks(tool, args, chat)` | Return `false`, or a promise of it, to run a call that changes something without asking. Without this, Pilot asks each time. |
| `remember(tool, args)` | Offers a checkbox when Pilot asks. Return a `label`, a `value` such as a folder, `save()` to keep the choice and, if you like, a `note` about the risk. |
| `call(tool, args, next, chat)` | Runs in place of a call. `next()` makes it, and `next(tool, args)` makes another one on the same server. Add `links` to the result for **Files** to list them under their `heading`. |
| `sections` | Instructions for chats that have the server. |
| `whole: true` | The server keeps its answers short itself, so Pilot doesn’t cut them. |
| `basics` | Names of tools that stay at hand when the server has so many that the model has to search for them. |
| `pages(tool, args)` | Web addresses by argument name, such as `{ recipe_id: 'https://…' }`. Pilot links them when it asks about a call. |

`mcpServer(name)` gives you the server’s `url`, `state` and `message`, and `call(tool, args)` for a request from your page part. Such a call asks nobody, so make it only when the user chose something.

On the page, export `settings` for a form under your switch in **Settings → Add-ons**. These parts of its `context` connect the server. The user confirms with a passkey where Pilot has them.

- `connect({ url, headers })` connects the server under your add-on’s ID, or changes its address or key. Pilot keeps the key, and your code doesn’t see it again.
- `connect({ url, scope })` is for a service with a sign-in. `scope` lists the rights that Pilot asks for, separated by spaces.
- `signIn()` leaves for the service’s sign-in page. Offer it when the server’s `state` is `signin`. The user comes back to **Settings → MCP**.
- `servers()` gives you the `name`, `url`, `state`, `message` and `scope` of what you connected. For a second server, give `connect` and `signIn` a name with a number, such as `recipes-2`.

Turning off the add-on leaves the server connected. The [Discourse add-on](../addons/discourse/web.js) uses all of these.

### A messenger

When you close the tab, Pilot can still tell you that a chat needs you or that a reply has ended. A messenger says how. This one sends a notification to your phone with [ntfy](https://ntfy.sh):

```js
const topic = 'a-long-name-that-nobody-guesses';

export default {
  messenger: {
    name: 'ntfy',
    address: topic,
    async alert({ title, state, url }, signal) {
      const response = await fetch('https://ntfy.sh/' + topic, { method: 'POST', body: title + ' · ' + state, headers: { Click: url }, signal });
      if (!response.ok) throw new Error('ntfy did not take the message.');
    }
  }
};
```

`address` says who gets the messages. Leave it empty while nobody is connected. If you have several messengers, Pilot uses the first one that can do what it needs. These are the parts:

| Part | What it does |
| --- | --- |
| `alert({ title, state, url, tool }, signal)` | A chat has waited a minute for you, or a reply that you left has ended. `state` says which, such as `waiting for approval`. |
| `reply({ id, text, plain, link }, signal)` | Optional. Answers your message `id`. `text` is Markdown, unless it is `plain`. `link` has the `url` of the answer in Pilot and, where there is more to see, a `label`. |
| `channel` and `routine(result, signal)` | Optional. Where the results of routines go, and how. A result has the `name`, `status`, `detail` and times of its run. |
| `listen(pilot, signal)` | Optional, and only with `reply`. Runs while the add-on is on, until `signal` ends it. Pass each of your messages on with `await pilot.receive({ id, text })`. |

If the service has certainly not taken a message, return `{ retryAfterMs }`, and Pilot tries again. Throw an error if you can’t know, or if the service refused it. Any other result means that it is sent. Pilot waits for a minute at most. `pilot.receive` also takes `fresh: true` for a new chat and a `file` with a `name`, a `type` and a `load()` function. Once it returns, Pilot has saved the message and ignores the same `id`. `pilot.chats()` lists what is running and what needs you. **Pass on only messages that you are sure come from the owner**, because whoever writes there can have Pilot do what a chat does without asking. [Telegram](../addons/telegram/bot.mjs) uses all of this.

### Models

For a server with an API like OpenAI’s, you need no code: use [Model servers](server.md#your-own-model-server). An add-on can bring models from any other service. They are under **Runtime → Model** as soon as the add-on is on.

```js
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export default ({ dataDir }) => ({
  providers: [{
    name: 'Team gateway',
    api: 'openai-completions',
    models: [{ id: 'lab/chat', name: 'Team chat', contextWindow: 128000, maxTokens: 8192 }],
    async request(init, send) {
      const key = await readFile(join(dataDir, 'key.txt'), 'utf8').catch(() => '');
      if (!key) return new Response(null, { status: 401 });
      const headers = new Headers(init.headers);
      headers.set('Authorization', 'Bearer ' + key.trim());
      return send('https://models.example.com/v1/chat/completions', { ...init, headers });
    }
  }]
});
```

Pilot calls `request` for each answer, with a body in the format of OpenAI’s Chat Completions, and reads the stream that comes back. Use `send` in place of `fetch`, so that Pilot notices when the service asks it to wait. **The service gets the whole conversation**, also from a chat with web access off.

The full ID of this model is `addon.gateway/lab/chat` if the add-on’s ID is `gateway`. Each further provider needs an `id`, such as `fast`. Its models then start with `addon.gateway.fast/`. [All options](server.md#models-from-an-add-on)

[Model servers](../addons/model-servers/server.mjs) is a complete example. It has a form, keeps keys and calls `reload()` when someone saves.

### The page

`web.js` exports plain functions. This one adds a command and a panel in the sidebar:

```js
const today = async context => (await context.request('/today')).text();

function view(element, context) {
  const text = element.appendChild(document.createElement('pre'));
  today(context).then(notes => { text.textContent = notes; });
}

export default {
  commands: [{
    command: '/standup',
    label: 'Write my standup',
    run: async context => context.setDraft('Write my standup from these notes:\n\n' + await today(context))
  }],
  panel: () => ({ title: 'Standup', view })
};
```

| In `context` | What it is |
| --- | --- |
| `request(path, options)` | Calls your own `fetch`. Reach other services from there, because most refuse requests from a page. |
| `address(path)` | The same as a link, to open in a new tab. |
| `draft`, `setDraft(text)`, `canEditDraft` | The message that the user is writing. |
| `conversationId` | The open chat, or `null` before its first message. |
| `model`, `modelInfo`, `thinkingLevel` | What answers in this chat. |
| `panel`, `showPanel(id)` | The open panel. Yours has the ID `addon.` and then your own ID. `null` closes it. |

[All of them](../packages/web/src/lib/ui-extensions.ts)

To put something in another place, export a function under the name of that place: `composerActions`, `newConversation`, `sidebar`, `headerActions`, `appearance` or `settings`. Every view gets an empty element and can return these functions:

| Function | When Pilot calls it |
| --- | --- |
| `update(context)` | Something in `context` changed, such as the draft. |
| `destroy()` | The view goes away. |
| `beforeLeave(back)` | Only in a panel, before the user leaves it. Return `false` to keep it open. |

To offer something for the text that the user selects in a chat, add a button beside **Quote**:

```js
selectionActions: [{
  label: 'Add to standup',
  async run({ body }, context) { await context.request('/note', { method: 'POST', body }); }
}]
```

`run` gets the text as Markdown in `body`, a link to the message in `source` and an `id` that stays the same when the user tries again. Return `{ url, label }` to show a link in place of the button. Throw an error to show its message.

The styles of the page apply to your elements. Use its colors, such as `var(--muted)`, `var(--line)` and `var(--accent-text)`, to follow the theme.

To add results to the quick switcher, export `search(query, context)`. Return a list with an `id`, a `label` and a `run()` function for each.

### Fonts and layout

An add-on can bring its own styles. Add them in `appearance`, which Pilot runs in every page, and remove them in `destroy()`.

```js
const styles = new CSSStyleSheet();
styles.replaceSync(`
  :root { --pilot-font-chat: Georgia, serif; }
  [data-pilot-region="composer"] { border-width: 2px; }
`);

export default {
  appearance() {
    document.adoptedStyleSheets.push(styles);
    return { destroy() { document.adoptedStyleSheets = document.adoptedStyleSheets.filter(sheet => sheet !== styles); } };
  }
};
```

`--pilot-font` is for the interface, `--pilot-font-chat` for messages and `--pilot-font-mono` for code. A font that someone chooses in Eclipse comes first. The values of `data-pilot-region` are `sidebar`, `header`, `welcome`, `welcome-title`, `transcript` and `composer`. Other names in the page can change with any version of Pilot.

A font file can be part of your folder. Load it in `web.js` with `new FontFace('My font', `url(${new URL('my-font.woff2', import.meta.url)})`)`.

### Try a change

While you write an add-on, `~/pilot/pilot addon` adds it from your own folder. In a copy of Pilot that you built, run `pnpm addon` in its folder instead. Run it again after each change, and reload the page. Chats get the new version with their next message. Without an error in **Settings → Add-ons**, it loaded.

| Command | What it does |
| --- | --- |
| `pilot addon add <folder or Git address>` | Adds an add-on, or updates it. It also takes an SSH address. |
| `pilot addon list` | Shows your add-ons. |
| `pilot addon off <id>`, `pilot addon on <id>` | Turns one off or on. |
| `pilot addon remove <id>` | Removes one. What it saved stays. |
| `pilot addon copy <id> [folder]` | Copies its files into a new folder. |

[Why add-ons work like this](adr-add-ons.md)
