<h1 align="center">
  <img src="branding/svg/cover.svg" width="100%" alt="Starbay Pilot. Your AI agent. Always on board. Beside the words, a rocket lifts off in front of the rising sun, over water.">
</h1>

<p align="center">
  <a href="https://pilot.starbayhq.com/">Website</a> &nbsp; ✦ &nbsp;
  <a href="https://pilot.starbayhq.com/handbook/">Pilot’s Handbook</a> &nbsp; ✦ &nbsp;
  <a href="#try-it">Try it</a> &nbsp; ✦ &nbsp;
  <a href="#things-to-ask">Things to ask</a> &nbsp; ✦ &nbsp;
  <a href="#always-on-board">Always on board</a> &nbsp; ✦ &nbsp;
  <a href="#make-it-yours">Make it yours</a> &nbsp; ✦ &nbsp;
  <a href="#run-it-on-a-server">Run it on a server</a> &nbsp; ✦ &nbsp;
  <a href="#guides">Guides</a>
</p>

<p align="center">
  <em>What happens to your AI agent when you close the tab?</em>
</p>

**Pilot** keeps working. It is a minimal, durable AI harness: an
open-source agent that runs on your own computer or server, and that you
talk to in the browser. Close the tab in the middle of a reply and come
back later. The reply is in the chat. Unfinished work survives a server
restart.

Your chats and files are stored on your own machine. What you ask, and
what Pilot reads to answer it, goes to the model you choose. You can connect
ChatGPT or Grok, use an API key for OpenAI, DeepSeek, Claude, Gemini,
Fireworks, OpenRouter or OpenCode Go, or connect
[your own model server](docs/server.md#your-own-model-server), such as Ollama.
With some models, web searches go to Exa. Pilot can also open
a public page through Jina Reader.
[You can turn both off](docs/server.md#configuration).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="website/src/assets/screenshots/chat/starship-dawn.webp">
  <img src="website/src/assets/screenshots/chat/starship-day.webp" width="100%" alt="A chat in Pilot about slow tests. Pilot found the slow file and changed it, the changed lines are open beside the chat, and it asks before it runs the tests again.">
</picture>

<p align="center">
  <sub>Pilot in <a href="https://www.arpitjalan.com/posts/starship-dawn-a-dark-theme-for-omarchy/">Starship Dawn</a> or Starship Day. This page shows the one that matches your GitHub theme.</sub>
</p>

## Try it

On Linux or macOS, run this in a terminal:

```sh
curl -fsSL https://github.com/starbayhq/pilot/releases/latest/download/install.sh | sh
```

It puts Pilot and its own Node.js into the folder `pilot` in your home folder,
starts it and opens it in your browser, where you are signed in.
[What is in that folder](docs/server.md#the-folder-of-a-one-line-install)

1. Choose **Connect ChatGPT** below the message box, [connect a Grok subscription](docs/server.md#connect-grok) in **Settings → Account**, or [add an API key](docs/server.md#api-models). Select Grok or [OpenCode Go](docs/server.md#opencode-go-in-chats) in the chat’s **Runtime** menu.
2. Ask “How does a passkey work?”
3. To use Pilot on your phone, [turn on phone access](docs/server.md#open-pilot-on-your-phone) in **Settings → Account**. For alerts there, turn on [**Telegram**](docs/server.md#connect-telegram) in **Settings → Add-ons**.

No model account at hand? Skip step 1. **Local echo** repeats your
message for testing. After you connect a model, choose it in **Runtime** to
continue that chat.

Pilot [runs in the background](docs/server.md#keep-pilot-running) from now on,
at **http://127.0.0.1:1969/**. ([Why 1969?](docs/server.md#why-port-1969))
Update it in **Settings → Account**.

<details>
<summary>Build it from its source</summary>

Do this to change Pilot itself, or on a system that the line above doesn’t
support. You need Node.js 26 LTS (26.13.1 or newer) and pnpm 12.30.1. If you
don’t have pnpm, run `npm install --global pnpm@12.30.1`.

Run both commands in the same folder. The second installs dependencies,
builds Pilot and starts it.

```sh
git clone https://github.com/starbayhq/pilot.git
node pilot/scripts/first-start.mjs
```

Leave the terminal running and open the link it prints. It signs you in. Press
**Ctrl+C** to stop Pilot, and run `pnpm --dir pilot start` from the same folder
to start it again. Or turn on **Automatic start** in **Settings → Account**.

</details>

<details>
<summary>Sign in with a passkey</summary>

Pilot starts with a token. To use your fingerprint, face or security key
instead, turn on [passkey mode](docs/server.md#sign-in-with-a-passkey).

</details>

<details>
<summary>Faster starts</summary>

On Linux, Pilot keeps compiled code in `~/.cache/pilot-node` and uses it
again at the next start. There is nothing to set up. On a Mac, set
`NODE_COMPILE_CACHE` to a folder of your own.
[Startup cache settings](docs/server.md#startup-cache)

</details>

## Things to ask

| Say this | What Pilot does |
| --- | --- |
| “What’s taking the most RAM?” | Looks at the machine it runs on. These checks only read. |
| “Every morning at 7, post the top 15 Hacker News stories in this chat.” | Shows you the schedule and prompt to approve, then runs it on the server while your browser is closed. |
| “Check Caddy every five minutes and tell me when it goes down or comes back.” | Watches the service and calls the model only when something changes. |
| “Where is this function called?” | Searches your project. By default it asks before it runs a command, edits a file or opens a hidden one. |
| “What’s new on my forum this week?” | Reads your [Discourse forum](docs/server.md#connect-a-discourse-forum). It leaves out private messages unless you include them. |
| “Make me a tip calculator.” | Builds a small web page. Open it in a sandboxed preview, or download the HTML. |

Pilot has one agent for all of this, so a single chat can go from a web
search to a code change. To work on your projects, create the folder
`data/projects` and put them in it. Turn on **This machine** in
**Settings → Workspace**, choose **Save changes**, then [choose your project](docs/using-pilot.md#project-access) in a new chat.
[Everything Pilot can do →](docs/using-pilot.md)

## Always on board

| You | Pilot |
| --- | --- |
| Close the tab in the middle of a reply | Carries on. The reply is there when you open the chat again. If you connected Telegram, your bot tells you when it is done. |
| Restart the server | Resumes unfinished work from its database. For an interrupted OpenCode Go reply, sign in and resume it yourself. |
| Think of something while it is working | Lets you **Steer** the current reply or **Send after this reply**. |
| Stop a reply, or let it time out | Offers **Resume response** or **Try again**. |
| Go to bed | Runs your routines and leaves the results in the chat. |

[Pi Durable](https://github.com/earendil-works/pi/tree/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/durable)
makes this possible. When you send a message, it records it in SQLite and
runs the conversation from there.

```mermaid
flowchart LR
  browser["Your browser"] <--> pilot["Pilot, one Node.js process"]
  pilot <--> store[("SQLite, on your machine")]
  pilot --> model["The model you choose"]
  pilot --> tools["Your projects and the web"]
```

Our tests kill the server while a reply is streaming, and again in the
middle of a tool call. Run `pnpm spike` to watch it recover.

One process runs [Hono](https://hono.dev/docs), which serves the API and
the [Svelte](https://svelte.dev/docs/svelte/overview) interface.
[Pi AI](https://github.com/earendil-works/pi/tree/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/ai)
calls the model, and the reply streams to your browser as server-sent events.
[Architecture guide](docs/architecture.md) · [How we chose the runtime](docs/adr-runtime.md)

## Make it yours

Pilot comes with a light and a dark theme. The rest of its look comes as
[add-ons](docs/add-ons.md) that you can turn off:
[**Eclipse**](packages/web/src/addons/eclipse/README.md) with a welcome screen
that looks like a terminal and a choice of fonts, nine more palettes such as
Nord and Gruvbox, and a Markdown notebook beside the chat.

| Starship Dawn, with the welcome screen | Starship Day, with a note open |
| --- | --- |
| ![Eclipse’s welcome screen with the Starship Dawn dark palette and the Local echo model.](website/src/assets/screenshots/welcome.png) | ![A Markdown checklist open beside the workspace in Starship Day.](website/src/assets/screenshots/notes.png) |

The notebook is there for quick notes. For notes you want to keep, we recommend
[Logbook](https://logbook.starbayhq.com/). It stores them as Markdown files,
works offline, and lets Pilot search and read them. By default, Pilot asks
before changing a note. You can [connect it](docs/server.md#connect-logbook) and turn the notebook off.

Prefer it plain? Turn Eclipse off in **Settings → Add-ons**. The colors stay.

The core stays small. A new chat starts with about 3,200 tokens of Pilot’s own tools and instructions, or 800 once you [turn off](docs/add-ons.md#choose-what-the-model-can-do) everything you can. You add the rest:

- **Add a piece while it runs** with [an add-on](docs/add-ons.md): one folder that can bring tools, skills, commands, buttons, a panel and themes. Ask in a chat, “Make me an add-on that…”, and approve the code Pilot shows you. Or turn on **Goal** in **Settings → Add-ons**, which keeps Pilot working until a goal is met.
- **Show it how you work** with [a skill](docs/using-pilot.md#skills), a page of instructions for one kind of work.
- **Connect a service** with [an MCP server](docs/server.md#mcp-tools). Paste its address or setup line in **Settings → MCP → Add a server**. By default, Pilot asks before each call unless the server says the tool only reads.
- **Teach it something new** with [a tool of your own](docs/add-ons.md#tools-and-instructions) or [models of your own](docs/add-ons.md#models).
- **Change how it looks** with [a theme](docs/add-ons.md#themes): a name and ten colors in one file. Or ask for one in a chat.
- **Replace the whole interface** with [one you wrote](docs/customization.md#build-a-custom-client). Pilot’s HTTP and streaming APIs work with any framework.

## Run it on a server

Put Pilot on a Linux server with Caddy and systemd, and it is there from
every device you own. It can also live at a path such as
`https://home.example.com/ai/`. Only share that origin with sites you trust.
[Deployment guide →](docs/deployment.md)

On Android, open that address in your browser and choose **Install** from
the menu. Some versions put it under **Add to home screen** or
**Install and create shortcut**.

## Guides

| Guide | Read it to |
| --- | --- |
| [Using Pilot](docs/using-pilot.md) | Learn the chats, routines, notes, web search and projects |
| [Server](docs/server.md) | Set up sign-in, models, tools and Telegram |
| [Deployment](docs/deployment.md) | Install Pilot on a server and update it |
| [Backup](docs/backup.md) | Save your data and restore it |
| [Add-ons](docs/add-ons.md) | Add to Pilot without a rebuild, or make your own |
| [Customization](docs/customization.md) | Change its instructions or build your own client |
| [Architecture](docs/architecture.md) | See how it works inside |
| [Contributing](CONTRIBUTING.md) | Run the checks and prepare a change |
| [Website](website/README.md) | Build and test the homepage and Pilot’s Handbook |

## Part of Starbay

[Starbay](https://github.com/starbayhq) is a home for independent, open-source
projects for personal computing, developer productivity and AI.

- [**Deck**](https://github.com/starbayhq/deck) is a personal Linux workstation built on Omarchy.
- [**Outpost**](https://outpost.starbayhq.com/) sets up and maintains your own always-on development server.
- [**Logbook**](https://logbook.starbayhq.com/) keeps your notes as Markdown files, and works offline.
- **Pilot** is the AI agent you talk to every day.

Each one is useful without the others.

## Credits and license

Pilot is built on [Pi](https://github.com/earendil-works/pi), which runs
the agent, and takes design inspiration from
[term-llm](https://github.com/term-llm/term-llm).

Pilot is available under the [MIT License](LICENSE). It doesn’t cover the
Starbay names and logos.

Ready? [Try it ↑](#try-it)
