# TODO

Pilot is used in the browser. Nothing that people need may work only in a terminal, apart from installing Pilot and getting back in when no browser is signed in.

## Add-ons

The goal is a small Pilot that people build up from pieces. [The design](docs/adr-add-ons.md)

- [x] **Load add-ons into a running Pilot.** One folder can bring tools, instructions, hooks, skills, commands and a panel. The Goal add-on is the first. [Guide](docs/add-ons.md)

- [x] **Move Eclipse’s notes into an add-on, and let add-ons bring themes.** Notes and nine palettes come with Pilot, and you can turn them off. [Themes](docs/add-ons.md#themes) · [Notes](docs/using-pilot.md#notes)

- [x] **Publish a ready-built release with a one-line install.** It is 6 MB to download and 18 MB installed, plus Node.js. [How it works](docs/server.md#the-folder-of-a-one-line-install) · [Publishing](CONTRIBUTING.md#versioning)

- [x] **“Make me an add-on that…” in a chat.** Pilot writes the add-on, shows its code and asks before anything runs. When it fails to load, the model gets the error and corrects it. [Guide](docs/add-ons.md#ask-pilot-to-make-one)

- [x] **Add, update, turn off and remove from Settings.** It shows what an add-on contains and asks first. [Guide](docs/add-ons.md#add-one)

- [x] **Share an add-on that a chat made.** **Download** next to it in Settings makes one file, and **Add from a file** takes it. [Guide](docs/add-ons.md#make-one)

- [x] **Make Logbook an add-on.** You turn it on once for all browsers. It brings its connection form, **Save to Logbook**, its commands and the notes beside the chat. Without it, Pilot shows nothing about Logbook. [Guide](docs/server.md#connect-logbook)

- [x] **Make Eclipse and the prompt starters add-ons.** One switch turns each off for all browsers, and nothing needs a reload. Page extensions that had to be built into Pilot and `pnpm ui-extension` are gone. An add-on can now change [fonts and the layout](docs/add-ons.md#fonts-and-layout) too.

- [x] **Make Discourse an add-on.** You enter the forum address, choose what Pilot may do and sign in on the forum. Any add-on can now offer a sign-in. The program for forums without their own MCP server is gone. [Guide](docs/server.md#connect-a-discourse-forum)

- [x] **Make Telegram an add-on.** You connect your bot and choose a channel for routines under its switch, without a configuration file. Any add-on can now be a [messenger](docs/add-ons.md#a-messenger), such as one for Slack or ntfy. [Guide](docs/server.md#connect-telegram)

- [x] **Turn off what you don’t use.** Routines, delegated tasks, questions, plans, skills, web search, previews, computer health and the search of other chats each have a switch in Settings, which shows how many tokens their tools take. They stay built in, because Pilot saves their state together with the chat. [Guide](docs/add-ons.md#choose-what-the-model-can-do)

- [x] **Let add-ons bring models.** They appear without a restart and replace `extensions.modules`, which needed a configuration file and a copy of Pilot’s source. [Guide](docs/add-ons.md#models)

- [x] **Set up a provider with only its key.** Good models are ticked already, and Pilot tries the key as soon as you save it. [Guide](docs/server.md#api-models)

- [x] **Ask a model again when it falls silent in the middle of an answer.** Pilot waits for 90 seconds instead of five minutes.

- [x] **Use OpenAI with an API key from Settings,** also while ChatGPT is connected, and any number of DeepSeek models. Neither needs the configuration file any more.

- [x] **Let models think.** Without a chosen level, Pilot turned thinking off in DeepSeek, Kimi, MiniMax and Claude. They now start at **Medium**, or the next level up that they have.

- [x] **Find a model by typing.** The list in Runtime has a search and is grouped by provider. `/model` opens it. [Guide](docs/using-pilot.md#models)

- [x] **Use your own model server from Settings.** Enter the address of Ollama, LM Studio, llama.cpp, vLLM or a gateway, and choose its models. Pilot gives a model in Ollama a context window that is large enough. [Guide](docs/server.md#your-own-model-server)

- [x] **Hide keys from the model.** Files and command output lose API keys, tokens and passwords before they go to the model. It is an add-on, so you can turn it off or read how it works. [Guide](docs/server.md#keep-keys-from-the-model)

- [x] **Fail the build when Pilot grows past a size limit.** [The limits](scripts/release.ts) cover the download and the first page load.

## The first five minutes

- [x] **Sign in with a link.** It works once and for ten minutes. The installer opens it in the browser. [Guide](docs/server.md)

- [x] **Sign in another device from Settings.** It shows a link and a QR code. [Guide](docs/server.md)

- [x] **Stay signed in.** A sign-in lasts for 30 days after the last use and survives restarts. Settings can sign out every other browser. Passkeys keep their twelve hours. [Guide](docs/server.md)

- [x] **Open Pilot on a phone.** One button in Settings turns on private access with Tailscale and shows a QR code. [Guide](docs/server.md#open-pilot-on-your-phone)

- [x] **Run in the background from the start.** The installer sets this up on Linux and macOS, and **Automatic start** in Settings turns it off. [Guide](docs/server.md#keep-pilot-running)

- [x] **Update from Settings, and delete old versions.** Pilot restarts by itself if it runs in the background. [Guide](docs/server.md#the-folder-of-a-one-line-install)

## Reliable tests

- [x] **No flaky tests.** Every suite ran again and again under load. Tests that failed now and then wait for what they need now. Do the same with new tests.

## For people who use term-llm

- [x] **Bring a term-llm setup along.** Settings copies the skills you choose and fills in its MCP servers for review. [Skills](docs/using-pilot.md#skills) · [MCP servers](docs/using-pilot.md#mcp-servers)

- [ ] **Make pictures.** An add-on that creates and changes them with a key that is already in Pilot. Pi can do this with OpenRouter; other providers need a request of their own. `term-llm serve mcp` is no way to get them: Pilot connects to it, but it returns only the path of a picture, and its other tools are in Pilot already.

- [x] **Notify in the browser when a reply is done or needs an answer.** [Guide](docs/using-pilot.md)

- [ ] **Pick a named agent for a chat.** An add-on could bring its instructions, model and tools.

## ideas from do.computer

- [x] **Track local background commands by job ID.** Start an approved background command, then inspect its status and output or stop it from another chat bound to the same project. A Pilot process restart preserves the job and its output. If the job supervisor disappears, the job reports its last known output and a lost status. [Pilot project tools](docs/server.md#project-tools-and-shells) · [Do Computer job interface](https://github.com/SawyerHood/do-computer/blob/862e73a4dc6c4e913588ec95dd1c33bae24b2377/packages/sandbox/src/jobs.ts#L50)

- [x] **Share workspace behavior tests across backends.** Local, SSH, and Docker fixtures check project binding, cancellation, exit status and reuse after a stop. Background job checks apply to local projects, the only backend that supports them. [Do Computer sandbox tests](https://github.com/SawyerHood/do-computer/blob/862e73a4dc6c4e913588ec95dd1c33bae24b2377/packages/sandbox/src/testing.ts#L100)

- [x] **Check routine conditions before calling a model.** A recurring routine can watch one local service, keep its last stable state across restarts, and run its prompt in the existing chat when that state changes. The first check establishes the baseline. [Pilot service-change routines](docs/server.md#service-change-routines) · [Do Computer schedule checks](https://github.com/SawyerHood/do-computer/blob/862e73a4dc6c4e913588ec95dd1c33bae24b2377/packages/agent/src/schedules.ts#L185)

## ideas from mote

- [x] **Load MCP tool schemas on demand.** Large catalogs use Pi Durable’s `tool-search` extension by default. Set `"exposure": "direct"` on a connector to offer its tools immediately. [MCP configuration](docs/server.md#mcp-tools) · [Mote connector design](https://github.com/slavingia/mote/blob/eb8f5b2399134e1bdfd3b8a02b5799c88bb6a76f/README.md#connectors)

- [ ] **Search editable Markdown playbooks across chats.** Add an opt-in, read-only search tool for a folder of operator-written runbooks. Return a few relevant snippets with file and line references so a fresh chat can find a procedure without loading every runbook into context. [Mote recall](https://github.com/slavingia/mote/blob/eb8f5b2399134e1bdfd3b8a02b5799c88bb6a76f/mote/recall.py#L30)

- [x] **Measure whole tasks before trimming prompts.** Across three tasks on GPT-6.2-Sol, hinted discovery used 41% more input with a 2.2 kB GitHub catalog and 64% less with a 32.1 kB catalog. Both modes answered correctly in both passes. These results informed the 24 KiB cutoff. [Mote prompt experiment](https://github.com/slavingia/mote/blob/eb8f5b2399134e1bdfd3b8a02b5799c88bb6a76f/mote/home.py#L185)

## ideas from term-llm

- [x] **Show what the last reply changed.** **Last reply** in **Changes** compares two private snapshots of the project, taken before the reply first changes it and at the end. They cover changes made by commands and leave the project’s Git data alone. This works on **This machine**. [How it works](docs/server.md#project-tools-and-shells) · [term-llm’s last-turn changes](https://github.com/term-llm/term-llm/blob/c9b95e387ee8a76068e1f662439aa8592c0fb888/docs-site/content/reference/sessions.md?plain=1#L159)

- [x] **Undo the last reply’s changes.** **Undo** in the **Last reply** view restores files from its snapshots. It leaves alone any file that changed after the reply, names it, and tells the model. [How it works](docs/server.md#project-tools-and-shells)

## Hand over a job

The reason to choose Pilot: hand it a job, close the laptop and get back a result that Pilot has checked.

- [x] **Keep working until a check passes.** The owner says what should be done, picks a command that shows it and sets a time limit. Pilot reads the result of that command from its own record, so the model can’t claim success, and sends the model back to work until it succeeds. [How to use it](docs/using-pilot.md#jobs)

- [x] **Let a job run for hours.** A reply ends after 200 turns or 40 minutes. A job has a limit of 1 to 24 hours.

- [x] **Ask for permission once, at the start.** The owner can let a job edit files and run commands without asking. This ends with the job.

- [x] **Limit what a job may cost.** The limit counts delegated tasks, and the job ends with an answer. [How to use it](docs/using-pilot.md#jobs)

- [x] **Work in a separate copy.** A job, or any new chat in an opened folder, can work in a Git worktree of its own. **Changes** moves the result over and deletes the copy. [How copies work](docs/using-pilot.md#work-in-a-separate-copy)

- [x] **Get a new copy ready to run.** It lacks ignored files such as `node_modules` and `.env`. The owner can name a command for each folder, such as `pnpm install`, that runs in every new copy. [How copies work](docs/using-pilot.md#work-in-a-separate-copy)

- [x] **Show the result in one place.** A line above the message box shows whether the check passed, how long the job took and what it cost, and opens the changes, where **Undo** is.

- [x] **Continue when a usage limit resets.** A plan such as ChatGPT’s can run out in the middle of the night. The job then waits and goes on by itself, also after an outage. [How it works](docs/using-pilot.md#when-a-plan-runs-out-during-a-job)

- [ ] **Take a job from another agent.** Pilot could offer this over MCP, so that someone in Claude Code or term-llm can start one.

- [ ] **Give one job to several models.** Each works in its own worktree, and the owner keeps the best result.

## A good coding harness

What someone who codes with an agent all day would still miss. [Jobs](#hand-over-a-job) come first.

- [x] **Wake the chat when a background job ends.** The model starts a long build or test, finishes its answer, and goes on when the result is there. [How it works](docs/using-pilot.md#long-builds-and-tests)

- [x] **Commit and open a pull request from Changes.** Pilot drafts the message, and the owner picks the files. [How it works](docs/using-pilot.md#work-in-a-project)

- [ ] **Watch the checks of a pull request without asking a model, and continue the chat when one fails.** This needs a way to read them from GitHub or GitLab.

- [x] **Comment on several lines in Changes, and send all comments at once.** [How it works](docs/using-pilot.md#work-in-a-project)

- [x] **Mention a project file with `@`.** [How it works](docs/using-pilot.md#work-in-a-project)

- [x] **Open any file of the project in the browser.** It’s in **Files** in the sidebar.

- [x] **Use the skills that are in the project.** Pilot lists them for the model next to its `AGENTS.md` or `CLAUDE.md`. Your own skill wins over one with the same name. [How it works](docs/using-pilot.md#skills-in-a-project)

- [x] **Pick another model for a delegated task.** One model can then check the work of another: “Let Grok review these changes”.

- [x] **Measure coding on real tasks.** Six bugs from this repository’s history, each with a test that the model doesn’t see, and ten small tasks. With DeepSeek V4.1 Flash, Pilot took about half the time and half the money of term-llm. With GLM 5.3 Flash both took the same time. The runs led to four fixes: models think by default, silent providers are asked again sooner, failed edits show the lines that nearly match, and slow tests no longer run again only to see more of their output.

- [x] **Show Changes in a linked Git worktree.** **Undo** works there too.

- [x] **Attach any text file, and turn a very long paste into one.** The model gets the start and end of a long text, and searches the rest.

- [x] **Notice a pasted API key.** Pilot asks before it sends one, and points to Settings.

## Waiting on upstream

- [ ] **Delete chats permanently.** Add a confirmed **Delete chat…** action in both Recent and Archived. Keep **Archive** for chats the user may want to restore. Deletion should remove the conversation, its specialist transcripts, artifacts, and routines while preserving project files and uploads shared with other chats.

  **Blocked as of 2026-12-04.** Pilot stores multiple chats in one SQLite database. Conversation deletion remains unreleased in Pi Durable 1.12.0. Hiding Pilot’s chat metadata leaves the transcript on disk, and deleting rows directly would tie Pilot to Pi’s private schema.

  **Revisit when** Pi Durable publishes a release with conversation deletion for its SQLite backend. The open PR proposes `harness.deleteConversations(ids, context)` and covers owned conversations and background work. After upgrading, wire the released API into Pilot and verify that deletion survives restart, scheduled routines stay gone, and another chat can still open a shared upload. [Upstream issue #11026](https://github.com/earendil-works/pi/issues/11026) · [Implementation PR #12562](https://github.com/earendil-works/pi/pull/12562)
