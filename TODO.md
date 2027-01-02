# TODO

## Add-ons

The goal is a small Pilot that people build up from pieces. [The design](docs/adr-add-ons.md)

- [x] **Load add-ons into a running Pilot.** One folder can bring tools, instructions, hooks, skills, commands and a panel. `pnpm addon` adds, updates and removes it. The Goal add-on is the first. [Guide](docs/add-ons.md)

- [ ] **Move Eclipse’s notes into an add-on, and let add-ons bring themes.** Anyone who has notes keeps them and the app.

- [ ] **Publish a ready-built release with a one-line install.** Today a new user clones the repository, installs pnpm and builds. In a test, a ready-built copy took 20 MB without Node.js.

- [x] **“Make me an add-on that…” in a chat.** Pilot writes the add-on, shows its code and asks before anything runs. When it fails to load, the model gets the error and corrects it. [Guide](docs/add-ons.md#ask-pilot-to-make-one)

- [x] **Add, update, turn off and remove from Settings.** It asks the same question as the command. [Guide](docs/add-ons.md#add-one)

- [x] **Share an add-on that a chat made.** `pnpm addon copy` saves it as a folder that is ready for Git. [Guide](docs/add-ons.md#make-one)

- [ ] **Move the rest of Eclipse, routines, Telegram, Discourse and Logbook into add-ons.** They are about a fifth of the source.

- [ ] **Remove `pnpm ui-extension` and `extensions.modules`.** Add-ons have to supply models first.

- [x] **Fail the build when Pilot grows past a size limit.** [The limits](scripts/release.ts) cover the download and the first page load.

## The first five minutes

- [x] **Sign in with a link from the terminal.** It works once and for ten minutes. `pilot sign-in` prints a new one. [Guide](docs/server.md)

- [x] **Keep running after the terminal closes.** `pilot service on` sets up the background service on Linux and macOS, and `pilot service off` removes it. [Guide](docs/server.md#keep-pilot-running)

- [x] **Update from Settings, and delete old versions.** Pilot restarts by itself if it runs in the background. [Guide](docs/server.md#the-folder-of-a-one-line-install)

## Reliable tests

- [ ] **No flaky tests.** Repeat every suite under load. Fix a test that fails now and then, or delete it and say what is no longer covered.

## For people who use term-llm

- [ ] **Bring a term-llm setup along.** One command copies its skills and adds its MCP servers, after showing both. The skills have the same format already.

- [ ] **Connect to `term-llm serve mcp`.** Test it, then document it, so that Pilot can use tools such as image generation without code of its own.

- [ ] **Mention a project file with `@` in a message.**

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

- [ ] **Keep working on a goal.** The [Goal add-on](addons/goal/server.mjs) continues up to ten times within one reply. What is left: let the user set a goal and a budget. Start the next reply by itself until the goal is done and checked. Stop when the user presses Stop, when Pilot needs an answer or approval, when it keeps failing, and when the budget runs out. The saved plan and **Resume** are the base for this. Build it once real tasks run into the limit of 200 turns or 40 minutes. [term-llm’s goals](https://github.com/term-llm/term-llm/blob/c9b95e387ee8a76068e1f662439aa8592c0fb888/docs-site/content/guides/usage.md?plain=1#L276)

- [ ] **Work in Git worktrees.** Show the diff of a linked worktree in **Changes**, then create a worktree and branch from a new chat. Leave merging to Git. This helps when several chats work in one repository. A new worktree starts without ignored files such as `node_modules`, and a plugin that another app loads through a link still runs from its main folder. [term-llm’s worktrees](https://github.com/term-llm/term-llm/blob/c9b95e387ee8a76068e1f662439aa8592c0fb888/docs-site/content/reference/sessions.md?plain=1#L108)

## Waiting on upstream

- [ ] **Delete chats permanently.** Add a confirmed **Delete chat…** action in both Recent and Archived. Keep **Archive** for chats the user may want to restore. Deletion should remove the conversation, its specialist transcripts, artifacts, and routines while preserving project files and uploads shared with other chats.

  **Blocked as of 2026-12-04.** Pilot stores multiple chats in one SQLite database. Conversation deletion remains unreleased in Pi Durable 1.12.0. Hiding Pilot’s chat metadata leaves the transcript on disk, and deleting rows directly would tie Pilot to Pi’s private schema.

  **Revisit when** Pi Durable publishes a release with conversation deletion for its SQLite backend. The open PR proposes `harness.deleteConversations(ids, context)` and covers owned conversations and background work. After upgrading, wire the released API into Pilot and verify that deletion survives restart, scheduled routines stay gone, and another chat can still open a shared upload. [Upstream issue #11026](https://github.com/earendil-works/pi/issues/11026) · [Implementation PR #12562](https://github.com/earendil-works/pi/pull/12562)
