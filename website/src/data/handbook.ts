/**
 * The structure of the handbook: its parts, its chapters and the version of Pilot it describes.
 *
 * Navigation, the table of contents, previous and next links, part pages and the link
 * checker all read this file. A chapter's text is in src/content/chapters/<slug>.mdx.
 * Slugs are addresses, so don't change one after it has been published.
 */

export const handbook = {
  title: 'Pilot’s Handbook',
  subtitle: 'From your first chat to running your own server. Follow a message through Pilot and see where you can change how it works.',
  description:
    'The illustrated guide to Starbay Pilot: use it every day, run it on your own machine, and see how a reply survives a closed tab and a restart.'
} as const;

/** The version of Pilot that every explanation, quote and source link was checked against. */
export const pilot = {
  version: '0.9.3',
  checked: '2027-01-02',
  repo: 'https://github.com/starbayhq/pilot',
  /** Links to GitHub point at this commit, and `pnpm source:sync` reads it from your checkout. */
  commit: 'e4822d33a17f1517b4ac1740538a72526fa2f834',
  /** The Pi packages in Pilot's pnpm catalog. */
  pi: { version: '1.12.0', repo: 'https://github.com/earendil-works/pi', commit: '145f6b3a1f9239e82e587ad60a17290227ae1b55' }
} as const;

/** One color for each place where something runs or is kept. See --layer-* in tokens.css. */
export const layers = {
  browser: { label: 'Browser', what: 'The Svelte workspace in your tab' },
  server: { label: 'Server', what: 'Hono and the host process: packages/server' },
  core: { label: 'Core', what: 'Pilot’s own rules: packages/core' },
  pi: { label: 'Pi', what: 'The harness underneath: Pi Durable and Pi AI' },
  store: { label: 'Disk', what: 'SQLite files, uploads, tokens and keys' },
  outside: { label: 'Outside', what: 'Model providers and the public internet' },
  sandbox: { label: 'Docker', what: 'Containers and volumes' },
  devbox: { label: 'SSH machine', what: 'A development machine reached over SSH' }
} as const;
export type LayerName = keyof typeof layers;

export type Level = 'beginner' | 'intermediate' | 'advanced';

export interface Part {
  id: string;
  /** Roman numeral. The reference pages have none. */
  numeral: string;
  title: string;
  blurb: string;
}

export interface Chapter {
  slug: string;
  part: Part['id'];
  title: string;
  /** One sentence for the table of contents and link previews. */
  summary: string;
  level: Level;
  /** The files to open first, as paths in Pilot's repository. */
  sources: string[];
}

export const parts: Part[] = [
  {
    id: 'start', numeral: 'I', title: 'Start here',
    blurb: 'What Pilot is, how to use it every day, who does which job inside it, and where every piece lives and runs.'
  },
  {
    id: 'pi', numeral: 'II', title: 'Built on Pi',
    blurb: 'Pilot stands on Pi, an agent harness that writes everything down before it acts. Learn what Pi gives you, how that makes a conversation durable, and what Pilot adds on top.'
  },
  {
    id: 'message', numeral: 'III', title: 'The life of a message',
    blurb: 'Press Send and follow the message through the browser, Hono, the core runtime, Pi and SQLite, then back to your screen as a stream.'
  },
  {
    id: 'workspace', numeral: 'IV', title: 'The Svelte workspace',
    blurb: 'The part you can see. How the browser client is put together, how it stays in step with the server, and how to extend it.'
  },
  {
    id: 'abilities', numeral: 'V', title: 'What Pilot can do',
    blurb: 'Models and tools, delegated work, shared files, scheduled prompts, Telegram messages and chat search.'
  },
  {
    id: 'projects', numeral: 'VI', title: 'Where Pilot works',
    blurb: 'Project tools can run on the machine Pilot runs on, on another one over SSH, or in Docker. You can switch in an idle chat. The conversation stays with you, and the files stay where you worked on them.'
  },
  {
    id: 'running', numeral: 'VII', title: 'Running Pilot',
    blurb: 'Configuring, deploying, securing, repairing and changing Pilot. The chapters you will come back to.'
  },
  {
    id: 'reference', numeral: '', title: 'Reference',
    blurb: 'Pages to look things up in.'
  }
];

export const chapters: Chapter[] = [
  // I · Start here
  {
    slug: 'meet-pilot', part: 'start', title: 'Meet Pilot', level: 'beginner',
    summary: 'Install Pilot with one line, send your first message, open it on your phone and see what goes to a model provider.',
    sources: [
      'README.md',
      'docs/server.md',
      'scripts/install.sh',
      'packages/server/src/service-command.ts',
      'packages/server/src/sign-in.ts',
      'packages/server/src/auth.ts',
      'packages/server/src/updates.ts',
      'packages/server/src/phone-access.ts',
      'packages/web/src/lib/Settings.svelte',
      'packages/web/src/lib/SignInLink.svelte',
      'packages/web/src/App.svelte',
      'packages/core/src/models.ts',
      'packages/web/src/lib/WorkspacePicker.svelte',
      'packages/web/src/extensions/eclipse/Home.svelte'
    ]
  },
  {
    slug: 'using-pilot', part: 'start', title: 'Using Pilot', level: 'beginner',
    summary: 'Use the right sidebar, follow a reply, hand over a longer job, try a different question in a new chat and save a conversation.',
    sources: [
      'docs/using-pilot.md',
      'packages/web/src/App.svelte',
      'packages/web/src/lib/SidePanel.svelte',
      'packages/web/src/lib/SideFiles.svelte',
      'packages/web/src/lib/SideTasks.svelte',
      'packages/web/src/lib/Changes.svelte',
      'packages/web/src/lib/SideQuestion.svelte',
      'packages/web/src/lib/Selection.svelte',
      'packages/web/src/lib/MessageActions.svelte',
      'packages/web/src/lib/JobSetup.svelte',
      'packages/web/src/lib/Addons.svelte',
      'packages/core/src/chat-export.ts',
      'packages/web/src/lib/commands.ts',
      'packages/web/src/lib/CommandSwitcher.svelte',
      'packages/web/src/lib/Composer.svelte',
      'packages/web/src/lib/Sidebar.svelte',
      'packages/web/src/lib/QuestionPanel.svelte',
      'packages/web/src/lib/drafts.ts',
      'packages/web/src/lib/ConversationThread.svelte',
      'packages/core/src/unread.ts'
    ]
  },
  {
    slug: 'the-cast', part: 'start', title: 'The cast', level: 'beginner',
    summary: 'Pi, Hono, Svelte, SQLite and Docker. Who does which job, and why each one is here.',
    sources: [
      'packages/server/src/host.ts',
      'packages/server/src/images.ts',
      'packages/server/src/pdf-worker.ts',
      'packages/server/src/config-file.ts',
      'packages/core/src/routine-schedule.ts',
      'package.json',
      'pnpm-workspace.yaml',
      'packages/core/package.json',
      'packages/server/package.json',
      'packages/web/package.json',
      'packages/server/src/workspace-locations.ts'
    ]
  },
  {
    slug: 'tour-of-the-repo', part: 'start', title: 'A tour of the repository', level: 'beginner',
    summary: 'Three packages, two seams between them, and how to find the file that does a thing.',
    sources: [
      'packages/core/package.json',
      'packages/core/src/index.ts',
      'packages/core/src/direct-messages.ts',
      'packages/server/src/host.ts',
      'packages/server/src/builtins.ts',
      'packages/server/src/workspace-locations.ts',
      'packages/server/src/project-tool-definitions.ts',
      'packages/server/src/public-web.ts',
      'packages/server/src/addons.ts',
      'packages/server/src/updates.ts',
      'packages/web/src/main.ts',
      'packages/web/src/lib/DeveloperWorkspace.svelte',
      'packages/web/src/lib/workspace-choice.ts',
      'agents/'
    ]
  },
  {
    slug: 'where-everything-lives', part: 'start', title: 'Where everything lives and runs', level: 'beginner',
    summary: 'Your machine, one Node.js process, a private data folder, a model in the cloud, and the places an agent is allowed to touch.',
    sources: [
      'scripts/install.sh',
      'docs/backup.md',
      'packages/server/src/host.ts',
      'packages/core/src/credentials.ts',
      'packages/server/src/project-files.mjs',
      'packages/core/src/store-lock.ts',
      'packages/server/src/images.ts',
      'packages/server/src/uploads.ts',
      'packages/server/src/auth.ts',
      'packages/server/src/phone-access.ts',
      'packages/server/src/addon-files.ts',
      'addons/notes/server.mjs',
      'packages/server/src/workspace-locations.ts',
      'packages/server/src/project-shell.ts',
      'packages/server/src/public-web.ts'
    ]
  },

  // II · Built on Pi
  {
    slug: 'what-pi-gives-you', part: 'pi', title: 'What Pi gives you', level: 'beginner',
    summary: 'The harness underneath: conversations, tasks, tools, and a common API for chat models.',
    sources: [
      'patches/pi-durable-1.12.0-runtime.patch',
      'patches/pi-ai-1.12.0-openai.patch',
      'patches/chord-1.12.0-json.patch',
      'node_modules/@earendil-works/pi-durable/README.md',
      'node_modules/@earendil-works/pi-ai/README.md',
      'node_modules/@earendil-works/chord/README.md',
      'node_modules/@earendil-works/pi-schema/README.md',
      'node_modules/@earendil-works/pi-codemode/README.md',
      'node_modules/@earendil-works/pi-mcp/README.md',
      'pnpm-workspace.yaml',
      'docs/adr-runtime.md'
    ]
  },
  {
    slug: 'durable-by-default', part: 'pi', title: 'Durable by default', level: 'intermediate',
    summary: 'Commit first, then act. How a reply survives a closed tab, a restart, and a crash in the middle of a sentence.',
    sources: [
      'packages/core/src/index.ts',
      'packages/core/src/turn-budget.ts',
      'packages/core/src/view.ts',
      'packages/core/src/store-lock.ts',
      'packages/core/test/runtime.test.ts',
      'patches/pi-durable-1.12.0-runtime.patch',
      'packages/core/test/generation-retry.test.ts',
      'tests/recovery.test.ts',
      'tests/recovery-worker.ts',
      'packages/core/src/drain.ts',
      'packages/core/src/job-retry.ts'
    ]
  },
  {
    slug: 'what-pilot-adds', part: 'pi', title: 'What Pilot adds to Pi', level: 'intermediate',
    summary: 'The distance between a library and a product, feature by feature.',
    sources: [
      'packages/core/src/index.ts',
      'packages/core/src/chat.ts',
      'packages/core/src/questions.ts',
      'packages/server/src/project-files.mjs',
      'packages/core/src/view.ts',
      'packages/core/src/web-artifacts.ts',
      'packages/core/src/contracts.ts',
      'packages/core/src/hosted-search.ts',
      'packages/server/src/host.ts',
      'packages/server/src/app.ts',
      'packages/core/src/jobs.ts',
      'packages/server/src/addons.ts'
    ]
  },

  // III · The life of a message
  {
    slug: 'follow-one-message', part: 'message', title: 'Follow one message', level: 'beginner',
    summary: 'Press Send and watch every hop, from the keypress to the last streamed word.',
    sources: [
      'packages/web/src/lib/message-delivery.ts',
      'packages/web/src/lib/drafts.ts',
      'packages/server/src/request.ts',
      'packages/web/src/App.svelte',
      'packages/web/src/lib/api.ts',
      'packages/web/src/lib/watch-conversation.ts',
      'packages/web/src/lib/transcript.svelte.ts',
      'packages/server/src/app.ts',
      'packages/core/src/index.ts',
      'packages/core/src/view.ts'
    ]
  },
  {
    slug: 'the-hono-server', part: 'message', title: 'The Hono server', level: 'intermediate',
    summary: 'Startup, the middleware chain, the routes, two ways to sign in and how long a sign-in lasts.',
    sources: [
      'packages/server/src/host.ts',
      'packages/server/src/app.ts',
      'packages/server/src/request-guards.ts',
      'packages/server/src/auth.ts',
      'packages/server/src/passkeys.ts',
      'packages/server/src/config-file.ts',
      'packages/server/src/mcp-oauth.ts',
      'packages/server/src/start.mjs',
      'packages/server/src/mcp.ts',
      'packages/core/src/drain.ts',
      'packages/server/src/sign-in.ts',
      'packages/server/src/phone-access.ts',
      'packages/server/src/addon-routes.ts'
    ]
  },
  {
    slug: 'the-core-runtime', part: 'message', title: 'The core runtime', level: 'advanced',
    summary: 'Admission, limits, deadlines and jobs: the rules that keep runs orderly.',
    sources: [
      'packages/core/src/index.ts',
      'packages/core/src/chat.ts',
      'packages/core/src/questions.ts',
      'patches/pi-durable-1.12.0-runtime.patch',
      'packages/core/src/turn-budget.ts',
      'packages/core/src/view.ts',
      'packages/core/src/web-artifacts.ts',
      'packages/core/src/store-lock.ts',
      'packages/core/src/errors.ts',
      'packages/core/src/contracts.ts',
      'packages/core/src/jobs.ts',
      'packages/core/src/job-retry.ts',
      'packages/core/src/background-jobs.ts'
    ]
  },
  {
    slug: 'live-streams', part: 'message', title: 'Live streams', level: 'intermediate',
    summary: 'Snapshots over server-sent events, deltas, and why reconnecting needs no cursor.',
    sources: [
      'packages/server/src/conversation-events.ts',
      'packages/web/src/lib/api.ts',
      'packages/web/src/lib/DelegateTranscript.svelte',
      'packages/web/src/lib/watch-conversation.ts',
      'packages/server/src/app.ts',
      'packages/core/src/index.ts',
      'packages/core/src/view.ts',
      'packages/core/src/contracts.ts',
      'packages/web/src/lib/transcript.svelte.ts',
      'packages/web/src/lib/TranscriptView.svelte'
    ]
  },
  {
    slug: 'the-data-model', part: 'message', title: 'The data model', level: 'advanced',
    summary: 'What is inside durable.sqlite, which records are Pi’s and which are Pilot’s, and the IDs that tie them together.',
    sources: [
      'packages/core/src/view.ts',
      'packages/core/src/chat.ts',
      'packages/core/src/questions.ts',
      'packages/core/src/credentials.ts',
      'packages/core/src/unread.ts',
      'packages/core/src/message-delivery.ts',
      'packages/core/src/contracts.ts',
      'packages/core/src/index.ts',
      'packages/core/src/turn-budget.ts',
      'packages/core/src/routines.ts',
      'packages/core/src/jobs.ts',
      'packages/core/src/plan.ts',
      'packages/core/src/background-jobs.ts'
    ]
  },

  // IV · The Svelte workspace
  {
    slug: 'the-svelte-workspace', part: 'workspace', title: 'The Svelte workspace', level: 'intermediate',
    summary: 'How Svelte keeps your draft, groups tool calls and finds the right message when you follow a link.',
    sources: [
      'packages/web/src/App.svelte',
      'packages/web/src/lib/Sidebar.svelte',
      'packages/web/src/lib/SidePanel.svelte',
      'packages/web/src/lib/SideTasks.svelte',
      'packages/web/src/lib/SearchActivity.svelte',
      'packages/web/src/lib/ToolActivity.svelte',
      'packages/web/src/lib/ToolGroup.svelte',
      'packages/web/src/lib/tool-summary.ts',
      'packages/web/src/lib/ComposerInput.svelte',
      'packages/web/src/lib/QuestionPanel.svelte',
      'packages/web/src/lib/ConversationThread.svelte',
      'packages/web/src/lib/chat-workspace.svelte.ts',
      'packages/web/src/lib/transcript.svelte.ts',
      'packages/web/src/main.ts',
      'packages/web/src/lib/Settings.svelte',
      'packages/web/src/lib/DeveloperWorkspace.svelte',
      'packages/web/src/lib/ActivityGroup.svelte',
      'packages/web/src/lib/workspace-extensions.svelte.ts',
      'packages/web/src/lib/Selection.svelte'
    ]
  },
  {
    slug: 'extending-the-ui', part: 'workspace', title: 'Extending the UI', level: 'intermediate',
    summary: 'What an add-on can’t do in the page: Svelte components built with Pilot, CSS themes and your own client. See how Notes and Eclipse fit in.',
    sources: [
      'packages/web/src/lib/load-ui-extensions.ts',
      'packages/web/src/lib/workspace-extensions.svelte.ts',
      'packages/web/src/lib/AppearancePicker.svelte',
      'packages/web/test/base-colors.test.ts',
      'packages/web/src/addons/notes/',
      'addons/notes/server.mjs',
      'packages/web/src/lib/Selection.svelte',
      'packages/web/src/lib/default-commands.ts',
      'packages/web/src/extensions/eclipse/',
      'scripts/ui-extension.mjs',
      'packages/web/src/extensions/prompt-starters/',
      'packages/web/src/lib/ui-extensions.ts',
      'packages/web/src/lib/extension-preferences.ts'
    ]
  },

  // V · What Pilot can do
  {
    slug: 'agent-and-models', part: 'abilities', title: 'The agent and its models', level: 'beginner',
    summary: 'Shared Markdown instructions, skills, model providers in Settings, saved model choices, ChatGPT sign-in and thinking levels.',
    sources: [
      'agents/chat.md',
      'packages/core/src/agent.ts',
      'packages/core/src/index.ts',
      'packages/core/src/models.ts',
      'packages/core/src/api-models.ts',
      'packages/web/src/lib/ModelProviders.svelte',
      'packages/server/src/skills.ts',
      'packages/core/src/chatgpt-session.ts',
      'packages/core/src/credentials.ts',
      'packages/server/src/provider-login.ts',
      'packages/web/src/lib/ChatGPTLogin.svelte',
      'packages/web/src/lib/RuntimePicker.svelte'
    ]
  },
  {
    slug: 'add-ons', part: 'abilities', title: 'Add-ons', level: 'beginner',
    summary: 'Build Pilot up from pieces: turn on Goal, ask for an add-on in a chat, add or share one, make a theme, and know whom to trust.',
    sources: [
      'docs/add-ons.md',
      'docs/adr-add-ons.md',
      'addons/goal/server.mjs',
      'addons/goal/web.js',
      'packages/server/src/addon-files.ts',
      'packages/server/src/addons.ts',
      'packages/server/src/addon-tools.ts',
      'packages/server/src/addon-routes.ts',
      'packages/web/src/lib/Addons.svelte',
      'packages/web/src/lib/addon-page.ts',
      'packages/web/src/lib/themes.ts'
    ]
  },
  {
    slug: 'tools-and-extensions', part: 'abilities', title: 'Tools and extensions', level: 'intermediate',
    summary: 'How tools reach the model, who may call them, when a host module beats an add-on, and how hosted search and public-web tools work.',
    sources: [
      'packages/server/src/config.ts',
      'packages/server/src/builtins.ts',
      'packages/server/src/host.ts',
      'packages/server/src/start.mjs',
      'packages/server/src/extensions.ts',
      'packages/core/src/questions.ts',
      'packages/core/src/index.ts',
      'packages/core/src/hosted-search.ts',
      'packages/core/src/search-metadata.ts',
      'packages/core/src/workspace-approval.ts',
      'packages/server/src/public-web.ts',
      'examples/tools/clock.mjs'
    ]
  },
  {
    slug: 'mcp-tools', part: 'abilities', title: 'Connecting tools with MCP', level: 'intermediate',
    summary: 'Connect Discourse, Logbook or another MCP server. See what it can reach and when Pilot asks first.',
    sources: [
      'packages/web/src/lib/McpServers.svelte',
      'packages/web/src/extensions/discourse/McpDiscourse.svelte',
      'packages/web/src/lib/mcp-entry.ts',
      'packages/web/src/lib/McpAdd.svelte',
      'packages/server/src/mcp-discourse.ts',
      'packages/server/src/mcp-oauth.ts',
      'packages/server/src/mcp-confine.ts',
      'packages/server/src/mcp.ts',
      'packages/server/src/mcp-tools.ts',
      'packages/server/src/mcp-connections.ts',
      'packages/server/src/mcp-config.ts',
      'packages/server/src/term-llm.ts',
      'packages/server/src/logbook.ts',
      'tests/mcp.test.ts',
      'tests/mcp-signin.test.ts'
    ]
  },
  {
    slug: 'delegation', part: 'abilities', title: 'Delegation', level: 'intermediate',
    summary: 'Give child agents independent tasks, check their work and cancel an assignment.',
    sources: [
      'packages/core/src/workers.ts',
      'packages/core/src/index.ts',
      'packages/core/src/web-artifacts.ts',
      'packages/core/src/view.ts',
      'packages/core/test/delegation.test.ts',
      'packages/web/src/lib/DelegateTranscript.svelte',
      'packages/web/src/lib/SideTasks.svelte',
      'packages/web/src/lib/TranscriptView.svelte',
      'packages/server/src/app.ts',
      'packages/core/src/contracts.ts',
      'packages/core/src/turn-budget.ts'
    ]
  },
  {
    slug: 'files-and-artifacts', part: 'abilities', title: 'Files in, artifacts out', level: 'intermediate',
    summary: 'Send documents and pictures, find them again in Files and preview a page Pilot made.',
    sources: [
      'packages/core/src/attachments.ts',
      'packages/web/src/lib/message-delivery.ts',
      'packages/server/src/uploads.ts',
      'packages/web/src/lib/SideFiles.svelte',
      'packages/server/src/images.ts',
      'packages/server/src/pdf-worker.ts',
      'packages/core/src/index.ts',
      'packages/core/src/web-artifacts.ts',
      'packages/server/src/project-coding.ts',
      'packages/server/src/app.ts',
      'packages/web/src/lib/WebArtifact.svelte'
    ]
  },
  {
    slug: 'routines', part: 'abilities', title: 'Routines', level: 'intermediate',
    summary: 'Schedule a prompt, watch a local service and find the next run and earlier results.',
    sources: [
      'packages/core/src/routines.ts',
      'packages/core/src/routine-schedule.ts',
      'packages/core/src/index.ts',
      'packages/core/src/routine-notifications.ts',
      'packages/server/src/routine-routes.ts',
      'packages/web/src/lib/Routines.svelte',
      'packages/web/src/lib/RoutineStatus.svelte',
      'packages/web/src/lib/RoutineEditor.svelte',
      'packages/core/src/unread.ts',
      'packages/server/src/system-diagnostics.ts',
      'packages/core/test/routine-tools.test.ts'
    ]
  },
  {
    slug: 'telegram', part: 'abilities', title: 'Telegram', level: 'intermediate',
    summary: 'Connect a bot that tells you when a task you left has ended or needs you, ask it questions, and send scheduled answers to a channel.',
    sources: [
      'packages/web/src/lib/TelegramSetup.svelte',
      'packages/server/src/telegram-connection.ts',
      'packages/server/src/telegram.ts',
      'packages/core/src/direct-messages.ts',
      'packages/core/src/routine-notifications.ts',
      'packages/core/src/message-delivery.ts',
      'packages/core/src/index.ts',
      'packages/core/src/owner-alerts.ts',
      'packages/server/test/telegram.test.ts',
      'packages/server/src/config.ts'
    ]
  },
  {
    slug: 'search-context-and-cost', part: 'abilities', title: 'Search, context and cost', level: 'intermediate',
    summary: 'Finding an old chat, measuring the context window, and adding up what a session cost.',
    sources: [
      'packages/core/src/transcript-search.ts',
      'packages/core/src/context-window.ts',
      'packages/core/src/session-info.ts',
      'packages/core/src/cache-rebilled.ts',
      'packages/core/src/turn-budget.ts',
      'packages/web/src/lib/Sidebar.svelte',
      'packages/web/src/lib/ConversationThread.svelte',
      'packages/web/src/lib/ContextMeter.svelte',
      'packages/web/src/lib/SessionDetails.svelte',
      'packages/core/src/hosted-search.ts',
      'packages/core/src/jobs.ts',
      'addons/notes/server.mjs'
    ]
  },

  // VI · Where Pilot works
  {
    slug: 'three-ways-to-reach-a-project', part: 'projects', title: 'Three ways to reach a project', level: 'beginner',
    summary: 'Compare host readers, Docker and development folders, then see what changes when you switch workspaces in one chat.',
    sources: [
      'packages/server/src/workspace-locations.ts',
      'packages/server/src/development-workspace.ts',
      'packages/server/src/coding.ts',
      'packages/server/src/coding-environment.ts',
      'packages/server/src/coding-search.ts',
      'packages/server/src/project-search.mjs',
      'packages/server/src/project-coding.ts',
      'packages/server/src/project-changes.mjs',
      'packages/web/src/lib/Changes.svelte',
      'packages/server/src/project-shell.ts',
      'packages/core/src/workspace.ts',
      'packages/core/src/contracts.ts'
    ]
  },
  {
    slug: 'jobs', part: 'projects', title: 'Jobs', level: 'beginner',
    summary: 'Hand over work with a command that decides when it is done, then review it, move it or open a pull request.',
    sources: [
      'packages/core/src/jobs.ts',
      'packages/core/src/job-retry.ts',
      'packages/core/src/background-jobs.ts',
      'packages/core/src/turn-budget.ts',
      'packages/core/src/index.ts',
      'packages/server/src/project-copies.ts',
      'packages/server/src/project-git.ts',
      'packages/server/src/project-changes.mjs',
      'packages/server/src/local-background-jobs.ts',
      'packages/server/src/development-workspace.ts',
      'packages/web/src/lib/JobSetup.svelte',
      'packages/web/src/lib/jobs.ts',
      'packages/web/src/lib/Changes.svelte',
      'packages/web/src/lib/Commit.svelte',
      'packages/web/src/lib/CopySetup.svelte',
      'docs/using-pilot.md',
      'docs/server.md'
    ]
  },
  {
    slug: 'the-docker-project', part: 'projects', title: 'The Docker project', level: 'intermediate',
    summary: 'Offline Bash and file calls in fresh containers, a persistent volume, and web lookups outside the container.',
    sources: [
      'packages/server/src/project-shell.ts',
      'packages/server/src/project-tool-definitions.ts',
      'packages/server/src/project-coding.ts',
      'packages/server/src/project-files.mjs',
      'packages/server/src/clone-stage.mjs',
      'packages/server/src/workspace-locations.ts',
      'packages/server/src/public-web.ts',
      'packages/core/src/hosted-search.ts',
      'packages/server/test/project-shell.test.ts',
      'docs/deployment.md'
    ]
  },
  {
    slug: 'the-development-workspace', part: 'projects', title: 'The development workspace', level: 'beginner',
    summary: 'Work in a persistent folder here or over SSH, follow a local background build, and see where Docker fits.',
    sources: [
      'packages/server/src/development-workspace.ts',
      'packages/server/src/development-runner.mjs',
      'packages/server/src/local-background-jobs.ts',
      'packages/server/src/local-background-worker.mjs',
      'packages/server/src/project-files.mjs',
      'packages/server/src/workspace-locations.ts',
      'packages/server/src/project-tool-definitions.ts',
      'packages/server/src/project-coding.ts',
      'packages/server/src/project-shell.ts',
      'packages/web/src/lib/message-delivery.ts'
    ]
  },
  {
    slug: 'approvals-and-yolo', part: 'projects', title: 'Approvals and YOLO', level: 'intermediate',
    summary: 'Project edits, commands and reads of hidden files wait for your approval or a matching YOLO grant. MCP servers have their own approval settings.',
    sources: [
      'packages/core/src/index.ts',
      'packages/core/src/workspace-approval.ts',
      'packages/core/src/contracts.ts',
      'packages/server/src/system-diagnostics.ts',
      'packages/server/src/workspace-locations.ts',
      'packages/web/src/lib/WorkspaceApproval.svelte',
      'packages/web/src/lib/approval-text.ts',
      'packages/web/src/lib/EditReview.svelte',
      'packages/web/src/lib/RuntimePicker.svelte',
      'tests/browser/workspace.spec.ts'
    ]
  },
  {
    slug: 'workers', part: 'projects', title: 'Workers', level: 'advanced',
    summary: 'Durable supervisors, parallel task slots, independent budgets, and cancellation.',
    sources: [
      'packages/core/src/workers.ts',
      'packages/core/test/delegation.test.ts',
      'packages/core/src/turn-budget.ts',
      'packages/core/src/index.ts',
      'packages/core/src/view.ts',
      'packages/server/src/config.ts',
      'packages/server/src/workspace-locations.ts',
      'packages/server/src/development-workspace.ts',
      'packages/core/src/web-artifacts.ts',
      'packages/core/test/provider-switch.test.ts'
    ]
  },

  // VII · Running Pilot
  {
    slug: 'configuration', part: 'running', title: 'Configuration, annotated', level: 'beginner',
    summary: 'What to put in config.toml and which options to set in the browser.',
    sources: [
      'config.example.toml',
      'packages/server/src/config.ts',
      'packages/server/src/builtins.ts',
      'packages/server/src/config-file.ts',
      'packages/server/src/host.ts',
      'packages/core/src/api-models.ts',
      'packages/server/src/service-command.ts',
      'packages/core/src/questions.ts',
      'packages/server/src/mcp-config.ts',
      'docs/server.md',
      'scripts/telegram-id.mjs',
      'packages/server/src/workspace-locations.ts'
    ]
  },
  {
    slug: 'deployment', part: 'running', title: 'Deploying Pilot', level: 'intermediate',
    summary: 'When you need a server of your own, and how systemd and Caddy run Pilot there.',
    sources: [
      'docs/deployment.md',
      'docs/server.md',
      'deploy/linux/pilot.service',
      'deploy/linux/Caddyfile',
      'deploy/linux/pilot.toml',
      'packages/web/vite.config.ts',
      'packages/server/src/host.ts',
      'package.json',
      'packages/server/src/main.ts'
    ]
  },
  {
    slug: 'the-security-model', part: 'running', title: 'The security model', level: 'advanced',
    summary: 'Each trust boundary, what it checks, and what it does not promise.',
    sources: [
      'packages/core/src/chatgpt-session.ts',
      'packages/core/src/credentials.ts',
      'packages/server/src/app.ts',
      'packages/core/src/web-artifacts.ts',
      'packages/server/src/auth.ts',
      'packages/server/src/passkeys.ts',
      'packages/server/src/sign-in.ts',
      'packages/server/src/phone-access.ts',
      'packages/server/src/addon-files.ts',
      'packages/server/src/pdf.ts',
      'packages/server/src/project-shell.ts',
      'packages/core/src/workspace-approval.ts',
      'packages/server/src/project-files.mjs',
      'packages/server/src/development-workspace.ts'
    ]
  },
  {
    slug: 'when-things-go-wrong', part: 'running', title: 'When things go wrong', level: 'intermediate',
    summary: 'Reading an error, getting back in, surviving a crash and restoring a backup.',
    sources: [
      'docs/server.md',
      'docs/backup.md',
      'packages/server/src/service-command.ts',
      'packages/server/src/auth.ts',
      'packages/core/src/errors.ts',
      'packages/core/src/fault-log.ts',
      'packages/core/src/view.ts',
      'packages/core/src/index.ts',
      'patches/pi-durable-1.12.0-runtime.patch',
      'packages/server/src/app.ts',
      'packages/server/src/workspace-locations.ts',
      'packages/server/src/host.ts',
      'packages/web/src/lib/status-text.ts',
      'packages/web/src/lib/DeveloperWorkspace.svelte'
    ]
  },
  {
    slug: 'changing-pilot', part: 'running', title: 'Changing Pilot', level: 'intermediate',
    summary: 'Run Pilot from its source, add few but reliable tests, and find where to change what.',
    sources: [
      'CONTRIBUTING.md',
      'README.md',
      'package.json',
      'playwright.config.ts',
      'tests/manual-clock.ts',
      'packages/server/src/app.ts',
      'packages/web/src/lib/connection-dialog.svelte.ts',
      'packages/server/src/request.ts',
      'packages/core/src/index.ts',
      'packages/core/src/api-models.ts',
      'pnpm-workspace.yaml',
      'packages/server/src/host.ts',
      'packages/server/src/builtins.ts',
      'tests/browser/server.ts',
      'AGENTS.md'
    ]
  },

  // Reference
  {
    slug: 'http-api', part: 'reference', title: 'The HTTP API at a glance', level: 'intermediate',
    summary: 'Every route under /api/v1, what it takes and what it returns.',
    sources: [
      'packages/server/src/app.ts',
      'packages/server/src/request.ts',
      'packages/core/src/contracts.ts',
      'packages/core/src/chat.ts',
      'packages/core/src/questions.ts',
      'packages/core/src/api-models.ts',
      'packages/server/src/provider-login.ts',
      'packages/server/src/telegram-connection.ts',
      'packages/server/src/routine-routes.ts',
      'packages/server/src/conversation-events.ts',
      'packages/core/src/unread.ts',
      'packages/server/src/auth.ts',
      'packages/server/src/addon-routes.ts',
      'packages/server/src/updates.ts',
      'packages/server/src/grok-login.ts',
      'addons/notes/server.mjs'
    ]
  },
  {
    slug: 'design-decisions', part: 'reference', title: 'Decisions and trade-offs', level: 'advanced',
    summary: 'The choices that shaped Pilot, why each was made, and what each one costs.',
    sources: [
      'docs/adr-runtime.md',
      'packages/core/src/transcript-search.ts',
      'packages/server/src/host.ts',
      'pnpm-workspace.yaml',
      'docs/architecture.md',
      'docs/adr-development-workspace.md',
      'packages/server/src/workspace-locations.ts',
      'patches/pi-durable-1.12.0-runtime.patch',
      'patches/pi-ai-1.12.0-openai.patch',
      'patches/chord-1.12.0-json.patch',
      'packages/core/src/index.ts',
      'docs/adr-add-ons.md',
      'packages/core/src/jobs.ts'
    ]
  }
];

/** Ways through the handbook, offered on its cover. */
export const paths = [
  {
    id: 'use', title: 'Use Pilot',
    blurb: 'Find a chat, choose a model and set up a routine.',
    chapters: ['meet-pilot', 'using-pilot', 'agent-and-models', 'files-and-artifacts', 'routines', 'add-ons', 'three-ways-to-reach-a-project', 'jobs', 'approvals-and-yolo']
  },
  {
    id: 'run', title: 'Run a server',
    blurb: 'Install Pilot, configure it and recover from a failure.',
    chapters: ['meet-pilot', 'where-everything-lives', 'configuration', 'deployment', 'the-security-model', 'when-things-go-wrong']
  },
  {
    id: 'web', title: 'Build the interface',
    blurb: 'Trace a reply from Hono to the Svelte workspace.',
    chapters: ['the-cast', 'tour-of-the-repo', 'follow-one-message', 'the-hono-server', 'live-streams', 'the-svelte-workspace', 'extending-the-ui']
  },
  {
    id: 'agents', title: 'Study the agent',
    blurb: 'See how Pi runs tools and saves each step.',
    chapters: ['what-pi-gives-you', 'durable-by-default', 'what-pilot-adds', 'the-core-runtime', 'the-data-model', 'tools-and-extensions', 'add-ons', 'mcp-tools', 'delegation', 'approvals-and-yolo', 'workers']
  }
] as const;

/** The address of a chapter or another page of the handbook. */
export const pagePath = (slug: string) => `/handbook/${slug}/`;
/** A part is a section of the handbook's front page. */
export const partPath = (part: Part) => `/handbook/#${part.id}`;

export const partById = (id: string) => parts.find(part => part.id === id);
export const chapterBySlug = (slug: string) => chapters.find(chapter => chapter.slug === slug);
/** Chapters count from 1. Reference pages have no number. */
export const chapterNumber = (slug: string) => {
  const index = chapters.filter(chapter => chapter.part !== 'reference').findIndex(chapter => chapter.slug === slug);
  return index < 0 ? undefined : index + 1;
};
