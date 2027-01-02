# TODO

Pilot is used in the browser. Nothing that people need may work only in a terminal, apart from installing Pilot and getting back in when no browser is signed in.

## Add-ons

The goal is a small Pilot that people build up from pieces. [The design](docs/adr-add-ons.md)

- [x] **Load add-ons into a running Pilot.** One folder can bring tools, instructions, hooks, skills, commands and a panel. The Goal add-on is the first. [Guide](docs/add-ons.md)

- [ ] **Move Eclipse’s notes into an add-on, and let add-ons bring themes.** Anyone who has notes keeps them and the app.

- [ ] **Publish a ready-built release with a one-line install.** Today a new user clones the repository, installs pnpm and builds. In a test, a ready-built copy took 20 MB without Node.js.

- [x] **“Make me an add-on that…” in a chat.** Pilot writes the add-on, shows its code and asks before anything runs. When it fails to load, the model gets the error and corrects it. [Guide](docs/add-ons.md#ask-pilot-to-make-one)

- [x] **Add, update, turn off and remove from Settings.** It shows what an add-on contains and asks first. [Guide](docs/add-ons.md#add-one)

- [x] **Share an add-on that a chat made.** **Download** next to it in Settings makes one file, and **Add from a file** takes it. [Guide](docs/add-ons.md#make-one)

- [ ] **Move the rest of Eclipse, routines, Telegram, Discourse and Logbook into add-ons.** They are about a fifth of the source.

- [ ] **Remove `pnpm ui-extension` and `extensions.modules`.** Add-ons have to supply models first.

- [x] **Fail the build when Pilot grows past a size limit.** [The limits](scripts/release.ts) cover the download and the first page load.

## The first five minutes

- [x] **Sign in with a link.** It works once and for ten minutes. The installer opens it in the browser. [Guide](docs/server.md)

- [x] **Sign in another device from Settings.** It shows a link and a QR code. [Guide](docs/server.md)

- [x] **Stay signed in.** A sign-in lasts for 30 days after the last use and survives restarts. Settings can sign out every other browser. Passkeys keep their twelve hours. [Guide](docs/server.md)

- [ ] **Open Pilot on a phone.** A new Pilot answers only on its own computer, so a phone can’t use the QR code. One button in Settings could turn on private access with Tailscale Serve, without a change to `config.toml`. [T3 Code’s Tailscale module](https://github.com/pingdotgg/t3code/blob/29a3e280/packages/tailscale/src/tailscale.ts)

- [x] **Run in the background from the start.** The installer sets this up on Linux and macOS, and **Automatic start** in Settings turns it off. [Guide](docs/server.md#keep-pilot-running)

- [x] **Update from Settings, and delete old versions.** Pilot restarts by itself if it runs in the background. [Guide](docs/server.md#the-folder-of-a-one-line-install)

## Reliable tests

- [ ] **No flaky tests.** Repeat every suite under load. Fix a test that fails now and then, or delete it and say what is no longer covered.

## For people who use term-llm

- [ ] **Bring a term-llm setup along.** A button in Settings copies its skills and adds its MCP servers, after showing both. The skills have the same format already.

- [ ] **Connect to `term-llm serve mcp`.** Test it, then document it, so that Pilot can use tools such as image generation without code of its own.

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

- [ ] **Keep working until a check passes.** The owner says what should be done, picks a command that shows it, such as the tests, and sets a limit for time and cost. Pilot runs that command itself after each reply, so the model can’t claim success. It starts the next reply until the check passes. It stops when the owner presses **Stop**, when it needs an answer, when nothing changes any more, and at the limit. The [Goal add-on](addons/goal/server.mjs) does this within one reply, without a check. The saved plan and **Resume** are the base. [term-llm’s goals](https://github.com/term-llm/term-llm/blob/c9b95e387ee8a76068e1f662439aa8592c0fb888/docs-site/content/guides/usage.md?plain=1#L276)

- [ ] **Give each job its own Git worktree.** The owner’s files stay as they are, and several jobs can work in one repository. A new worktree starts without ignored files such as `node_modules`, and a plugin that another app loads through a link still runs from its main folder. [term-llm’s worktrees](https://github.com/term-llm/term-llm/blob/c9b95e387ee8a76068e1f662439aa8592c0fb888/docs-site/content/reference/sessions.md?plain=1#L108)

- [ ] **Let a job run for hours.** A reply ends after 200 turns or 40 minutes. A job goes on in the next reply, up to its own limit.

- [ ] **Show the result on one card.** What the check said, what changed, what it cost, and **Keep** or **Discard**. It works on the phone too.

- [ ] **Ask for permission once, at the start.** The job gets what it needs in its own worktree and nothing outside it.

- [ ] **Continue when a usage limit resets.** A plan such as ChatGPT’s can run out in the middle of the night. Today the reply ends there. [T3 Code’s recovery](https://github.com/pingdotgg/t3code/blob/29a3e280/apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts)

- [ ] **Take a job from another agent.** Pilot could offer this over MCP, so that someone in Claude Code or term-llm can start one.

- [ ] **Give one job to several models.** Each works in its own worktree, and the owner keeps the best result.

## A good coding harness

What someone who codes with an agent all day would still miss. [Jobs](#hand-over-a-job) come first.

- [ ] **Wake the chat when a background job ends.** Today nothing happens until the model or the owner asks for its status.

- [ ] **Commit and open a pull request from Changes.** Pilot drafts the message, and the owner picks the files. Then watch the checks without asking a model, and continue the chat when one fails.

- [ ] **Comment on several lines in Changes, and send all comments at once.** Today each line number adds a reference to the draft.

- [ ] **Open any file of the project, and mention one with `@`.** Changes shows only what changed.

- [ ] **Use the skills that are in the project.** Pilot reads its `AGENTS.md` or `CLAUDE.md`, but not its skills.

- [ ] **Pick another model for a delegated task.** One model can then check the work of another. Today a task uses the model of its chat.

- [ ] **Measure coding on real tasks.** Take ten changes from this repository’s history, each with a test that the model doesn’t see. Compare success, time and cost before and after a change to the prompts or tools.

- [ ] **Show Changes in a linked Git worktree.** It needs a `.git` folder today.

- [ ] **Attach any text file, and turn a very long paste into one.** Pilot takes images and PDFs today, and refuses text over 32,768 characters.

- [ ] **Notice a pasted API key.** Offer to save it in Settings instead of sending it to the model.

## Waiting on upstream

- [ ] **Delete chats permanently.** Add a confirmed **Delete chat…** action in both Recent and Archived. Keep **Archive** for chats the user may want to restore. Deletion should remove the conversation, its specialist transcripts, artifacts, and routines while preserving project files and uploads shared with other chats.

  **Blocked as of 2026-12-04.** Pilot stores multiple chats in one SQLite database. Conversation deletion remains unreleased in Pi Durable 1.12.0. Hiding Pilot’s chat metadata leaves the transcript on disk, and deleting rows directly would tie Pilot to Pi’s private schema.

  **Revisit when** Pi Durable publishes a release with conversation deletion for its SQLite backend. The open PR proposes `harness.deleteConversations(ids, context)` and covers owned conversations and background work. After upgrading, wire the released API into Pilot and verify that deletion survives restart, scheduled routines stay gone, and another chat can still open a shared upload. [Upstream issue #11026](https://github.com/earendil-works/pi/issues/11026) · [Implementation PR #12562](https://github.com/earendil-works/pi/pull/12562)
