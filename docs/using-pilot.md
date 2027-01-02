# Using Pilot

The first start is in the [README](../README.md#try-it). This guide covers the workspace itself. Your browser needs to be at least Safari 17.4, Firefox 125 or Chrome 117.

Open **Settings → Account** and look under **About** for the running version and links to Pilot’s website and source code. If a short commit ID appears next to the version, select it to open that revision on GitHub.

[Models](#models) · [Chats](#chats) · [Replies](#replies) · [Files and images](#files-and-images) · [Appearance and notes](#appearance-and-notes) · [Routines](#routines) · [Web artifacts](#web-artifacts) · [Web search](#web-search) · [MCP servers](#mcp-servers) · [Project access](#project-access) · [Skills](#skills) · [Instructions and tools](#instructions-and-tools)

## Models

To use your ChatGPT plan, open **Settings** at the foot of the sidebar and choose **Connect ChatGPT**, or enter `/login` in the composer. Follow the OpenAI sign-in link, choose your account and approve plan usage. In a new chat, Pilot uses the connected model automatically. For an existing conversation, select it in the composer. Setup happens in the browser. For an offline test, select **Local echo**. It repeats the text you send. [ChatGPT connection](server.md#connect-chatgpt)

For a Grok subscription, open **Settings → Account → Connect Grok**. Follow the link, enter the code if asked and wait for **Connected**. New chats use Grok if you have no ChatGPT connection and the server settings list no API model. Otherwise choose it in a chat’s **Runtime** menu. Grok then handles that chat’s replies, delegated tasks and scheduled runs. [Account access and reconnection](server.md#connect-grok)

[Configure API models](server.md#api-models) for OpenAI, DeepSeek, Claude, Gemini, Fireworks, OpenRouter or OpenCode Go. [OpenCode Go](server.md#opencode-go-in-chats) is for chat only. Pause active routines before switching to it. If neither ChatGPT nor Grok is connected and the server settings list no other model, new chats start with the first model of the first provider set up in **Settings → Providers**. OpenCode Go always needs an explicit choice.

Click the model name in the composer to open **Runtime**, where you can change the conversation’s model. With ChatGPT connected, the list includes your account’s visible chat models supported by Pi. Reasoning models also have a **Thinking** control. **Auto** turns thinking off when the model offers **Off**, and otherwise uses the provider’s default effort. Changing these settings applies to the next message and preserves the transcript. The assistant sees the configured provider, model ID and thinking setting. The provider may resolve that ID to a different model.

## Chats

Press **⌘K** (Mac) or **Ctrl+K** (Windows/Linux) to open the quick switcher. Search recent and archived chats by title, project or machine, or choose an action. To search messages for the same words, press ↑ from the first result or choose **Search messages** at the end of the list. Use the arrow keys and Enter to open a result, or Escape to return to your draft. Actions with a slash command show the command beside their name. You can also enter it in the composer.

Type `/` at the start of an empty message to see available commands above the composer. Keep typing to filter the list, then use ↑ or ↓ to highlight a command. Enter or a tap runs it, Tab fills it in, and Escape dismisses the list while preserving your text.

Use **Search chats** in the sidebar to find a conversation by its title or by words in a saved message. Put the whole search in double quotes, like “release plan”, to find those words together in order. Message matches show an excerpt. Pilot searches recent chats on the server, or the archive after you choose **Archived** at the foot of the sidebar. The shortcut button at the right of **Search chats** opens the quick switcher.

Pilot can also look something up in your other chats. Ask, for example, “What did we decide about the backup in the other chat?” Pilot shows you what it wants to search for and waits for your approval, each time and also in YOLO mode. It gets up to five chats, with the messages around the match, and their text goes to the model of the chat you are in. It searches archived chats when you ask for that. Chats with [web access off](#keep-a-chat-off-the-web) are never found this way.

New web chats start with the first line of your message or an attachment name. After the first and fifth successful replies, Pilot asks the chat’s model for a short title in the background. Rename a chat to keep your own title. Local echo and OpenCode Go skip title generation.

Choose **Pin** from a chat’s options to keep it above recent chats. The most recently pinned chat comes first. Archiving hides a pin until you restore the chat.

**Needs attention** at the top of the sidebar gathers what happened while you were away: chats that **need approval**, **have a question** for you, **failed** or have a **new reply**, including replies to routines and routines that could not start. A chat with several new replies says how many. It opens at the first thing that you have not seen, also from a Telegram alert. The number in the browser tab’s title counts the chats, and on a phone a dot on the menu button points them out. A dot beside a chat’s title marks one that is still working.

Pilot keeps this list on the server, so it is the same on every device. A reply counts as read once its end has been on your screen. One that arrives in a background tab, or that is above or below the part of the chat you are reading, stays in the list. Open the chat from the list to go to it. Writing in a chat also counts as reading it. Choose **Mark all read** to clear the replies and failures without opening them. Approvals and questions stay until you deal with them. Replies you get in Telegram and replies you stop yourself never enter the list. If one of Pilot’s messages may not have reached Telegram, the chat says so and is in the list.

To hear about the same things while you do something else, choose **Turn on notifications** in **Settings → Account**. They show the chat’s title and need an open Pilot tab in this browser. In a tab that you left for more than five minutes, the browser can delay them by up to a minute. On a phone, or without an open tab, [Telegram](server.md#connect-telegram) tells you instead.

When two chats share a title, a short date or time appears beside each one. Hover over the title, focus the link with the keyboard or open **Chat options** to see the full creation time.

Drag the chat list’s right edge to resize it on desktop. You can also focus the divider and use the left and right arrow keys. Pilot remembers the width in this browser. Double-click the divider to restore the default.

**Show sidebar** beside **Appearance** opens a panel on the right. Press **Ctrl+E**, **Ctrl+.** or **⌘.** to toggle it. Move between tabs with the arrow keys, then press Enter or Space to switch views. **Tasks** and **Files** appear once the chat has something to show there. Until you choose a view, the sidebar opens on the chat’s steps, or else its files. It stays open as you change chats and remembers your last view and width. On a desktop, you can drag its left edge to resize it. On a phone it fills the screen and starts closed. Use Back or swipe back to return to the chat where you left off. If you opened a file or task from a list, Back returns to that list first. The × closes the whole panel.

**Hide chat list** at the left end of the header gives the chat the full width. Press **Ctrl+B** to hide or show the list, on a Mac too. A dot on the button means that another chat needs attention. In a text field, these shortcuts replace the ones a Mac has for going back a character and to the end of the line.

Older messages load on demand. On touchscreens, Return inserts a newline and **Send** submits the message.

To return to a message, select its timestamp and choose **Copy message link**. Opening the link highlights the message and loads nearby replies. In a long chat, choose **Load messages in between** to keep reading toward the latest reply. Anyone opening the link needs access to the same Pilot instance.

To try another direction, wait for the reply to finish. Beside **Copy**, choose the branch icon (**Continue in new chat**) to keep the conversation through that reply. On your own message, choose the pencil (**Edit in new chat**) to keep everything before it and put the message and files back in the composer. You can change them before sending.

The link under a branch’s title returns to the original message, even in an archived chat. Editing the first message opens **New chat** instead. Pilot asks before replacing a draft there and creates the chat only when you send.

Both actions keep the current model, reasoning effort and workspace. The chats share the same workspace files. If the original workspace is unavailable when you edit the first message, the draft opens with **No workspace**. If web access was off, it stays off. YOLO starts off. Routines, active tasks, approvals and earlier costs stay with the original.

Choose **Chat options** next to a chat in the sidebar, then **Save as Markdown**. For the open chat, you can also enter `/export` or choose **Save chat as Markdown** in the quick switcher. The file includes earlier messages you haven’t loaded. Tool steps show the tool’s name and mark failed or denied calls. Pilot omits arguments and output because they can contain private data. Attachment links open the original upload or the message with the attached text. You’ll need to sign in to Pilot to follow them.

To ask something while Pilot works, such as “Which file are you changing?”, enter `/side`. The chat’s model answers from what the chat has so far. The work goes on, and the chat keeps neither the question nor the answer. It answers without tools and, in a long chat, sees the older messages only in part. You can open another tab or close the sidebar while you wait, but leaving the chat cancels the question. To change the work, send a message instead.

To continue a long task in a fresh chat, choose **Handover for a new chat** in the empty **Ask** tab and review the question before asking. **Use in new chat** quotes any answer there as background in an unsent draft that keeps the project, model and reasoning effort, with web access and YOLO off. If you turn web access on, Pilot [asks before it opens a link](#web-search) from the quote.

Drafts survive a reload in the same tab, including text in **New chat**. Look for **Draft** beside **New chat** to return to an unfinished prompt. Reattach local files when prompted. Use **Cancel upload** to stop before the message is sent. Files the server has already confirmed stay attached for retry. If the server doesn’t answer, Pilot retries for about 45 seconds. If delivery is unconfirmed, check the chat before pressing **Send** again. For a first message, check your recent chats. **Sign out** clears the tab’s drafts. If your session ends by itself, sign in again in the same tab to find them.

Click the context meter beside **Send** or enter `/session` to open **Info**. **Context** shows how many tokens the chat uses and the model’s limit, if known. When Pilot estimates the count, the label reads **Estimated context**. **Estimated total cost** includes delegated tasks and uses reported charges or API prices. Token and cost totals exclude automatic chat titles and side questions. Choose **Refresh statistics** to check costs during a reply.

When a model has no known price, Pilot can show **Company hosted**, **Variable pricing** or **Pricing unavailable**. A **partial** estimate includes only the charges Pilot could calculate.

Expand **All figures** to see how many tokens are **Free** and what the chat and its delegated tasks cost separately. The report shows timing, message and tool counts, and token usage by model and metered tool. The cache re-billing estimate shows how much of the total Pilot attributes to repeated input after a cache miss. **Session storage** gives the shared SQLite file and conversation ID.

To leave a task running and hear about it on your phone, choose **Set up Telegram** in **Settings**. Your bot writes to you when a reply that you left has finished or failed, and when a chat has waited a minute for your approval or answer. Send it `/status` to see what is running and what needs you, or ask a question. Pilot replies there and keeps the conversation in a regular web chat named **Telegram**. Send `/new` to start another one. [Connect Telegram](server.md#connect-telegram)

## Replies

A long message that you sent, such as a pasted log, shows its first lines. Choose **Show full message** to read the rest. The model always gets all of it.

When the assistant needs a detail, choose an option or write your own answer above the message box. Use **Back** to review, then **Send answer**. **Skip** folds the questions without sending anything. They stay open when a routine or a Telegram message follows them, until you answer or send another message in the chat. Your message draft and files stay separate.

To correct a reply in progress, type your message and press **Enter** or choose **Steer**. Pilot reads it after the current round of tools. If the final answer is already streaming, Pilot starts another reply.

For a separate request, type your message and choose **Send after this reply** beside **Steer**, or press **Alt+Enter**. Pilot finishes the current reply first. Follow-ups run one at a time, in order. A correction sent during the final answer can join the first follow-up. Wait until Pilot finishes to attach files.

Both kinds of message appear above the message box while they wait. Use **Copy** to keep the full text or **×** to remove it. **Stop response** discards waiting messages. If the reply fails, times out or stops because a restart interrupted OpenCode Go, the messages stay above the box as **Not delivered**. Resuming includes them, except those marked **Not delivered earlier**.

If a queued message is still in your draft after reconnecting, check the chat and **Not delivered** before sending it again. A resumed reply may already include it.

Use delegation for small independent tasks: Pilot can start several child agents, continue its own work, and collect their results. Children receive an explicit assignment and inherit the parent’s model, thinking level and workspace. To have another model check the work, name it in your message, for example “Let Grok review these changes”. It has to be connected in Settings, its provider gets the task, and **Tasks** shows its name. Their status and approval requests appear in the parent chat. **Stop response** ends the parent reply and shows how many delegated tasks remain active. When a task ends after the reply, the chat says so and appears under **Needs attention**. Open **Tasks** in the sidebar or enter `/tasks` to see each task and its result. Select a task to read its transcript. Approval requests stay in the parent chat. Choose **Cancel** on a task to stop its current assignment. If it stays at **stopping**, you can choose **Cancel** again. This leaves background jobs running and preserves completed actions.

For work with several steps, Pilot can write a short plan and keep it up to date. A line above the message box shows where it is, such as **Step 2 of 3 · Correct the setup**. Select it to see the whole plan at the top of **Tasks**. The plan is the assistant’s own account, so check the steps in the chat if a result matters. If a reply stops early, unfinished steps stay for when you resume. A finished plan leaves with your next message.

Pilot groups the searches and commands between two messages into one line, such as **2 steps · Command: Run the tests · Edited setup.ts**, with the time they took. A longer line counts what was done, such as **12 steps · 6 file reads, 5 searches, 1 edit**. While a step runs, the line names it and counts the seconds. Select the line to see the steps right in the chat, then select a step to read its output. Failed steps have a red cross, and the closed line counts them, as in **1 failed**. Pilot often tries another way, so a failed step doesn’t mean the reply failed. If Pilot can’t tell whether an action took effect, the line says **Outcome unknown. Check before retrying.** Approval requests always stay visible in chat.

To read long output beside the chat, choose **Open in Tasks** below the steps. For a long reply, choose **Load earlier messages** in **Tasks** to see older steps. **Load messages in between** fills a gap in the history. If either request fails, choose **Retry** beside the error.

In **Tasks**, expand a step to read its output, inspect **Arguments** or compare an edit. Opening **Tasks** directly shows the running reply or the latest loaded reply with activity, newest step first. After a minute, running steps and delegated tasks show how long they’ve been running. A delegated task’s time includes its waits for approval. On a phone, **Show sidebar** opens **Tasks** while Pilot works. Choose **Load earlier messages** if the beginning is missing.

If a tool returned pictures, expand its step to see them below the text. Select a picture to open the saved copy at full size in a new tab.

In a code block, **Wrap long lines** changes how the code fits on screen. **Copy** keeps the original line breaks.

Choose **Resume response** above the composer if you stop a reply, it hits a time, turn or output limit, or the provider fails. Pilot continues in the same chat using saved results and the end of the reply. If the run failed without text or a tool result, the button reads **Try again**. Pilot still has your message and files. Tool requests cut short by the model’s output limit are marked **not run**. Your unsent draft stays in the composer.

## Jobs

Hand Pilot a job when you want a result rather than an answer, such as “Make the tests pass” or “Move this package to the new API”. You choose a command that shows when the work is done, and Pilot keeps going until that command succeeds. You can close the browser meanwhile.

1. In a [project chat](#project-access), write what should be done and choose **Hand over as a job** beside **Send**. You can also enter `/job`.
2. Under **Done when this command succeeds**, enter a command such as `pnpm test`. Pilot runs it in the project folder. Choose one that fails now and that would pass only if the work is right.
3. Choose a **Time limit** of 1 to 24 hours. The usual limits for a reply don’t apply to a job. Choose a **Cost limit** too if you like. It counts delegated tasks and uses reported charges or API prices, also for a plan such as ChatGPT’s. Pilot checks it between steps, so a job can go a little over, and then asks for a final answer. The choice is missing for a model whose price Pilot doesn’t know.
4. Select **Edit files and run commands without asking** if you won’t be there to approve them. This ends with the job, and when you stop it, also for its delegated tasks. Without it, Pilot waits for your approval each time, and waiting doesn’t use up the time limit.
5. In a new chat on a folder that you opened, select **Work in a separate copy** if you want to go on with the project yourself meanwhile. [How copies work](#work-in-a-separate-copy)
6. Choose **Start job**.

The line above the message box shows how the job stands. Pilot reads the result of the command itself, so a claim in the reply isn’t enough. If the command hasn’t succeeded since the last change, Pilot sends the model back to work and says so in the chat. A job ends with one of these:

| Line | Meaning |
| --- | --- |
| **Job done · check passed** | The command succeeded after the last change. The time the job took and its cost, if known, follow. |
| **Job not done · check not passed** | The model stopped working on it. Its last message says why. |
| **Job ended at its cost limit · check not passed** | The last message says what is left. **Resume response** goes on with as much money again. |
| **Job waits for a background command** | A [long build or test](#long-builds-and-tests) still runs. The job goes on when it ends, with the time it had left. |
| **Job paused · tries again at …** | The provider can’t answer for now. [Pilot goes on by itself](#when-a-plan-runs-out-during-a-job). |
| **Job waits for your answer** | Answer the question above the message box, and the job goes on. |
| **Job stopped · check not passed** | You stopped it, it reached its time limit, or the model failed in a way that waiting doesn’t fix. **Resume response** goes on with the job and gives it the full time again. |

Choose **Review changes** to see what the job changed. **Undo** in the same place puts the files back.

A passing check shows only what it checks, so read the changes too. The model is told not to weaken the command or its tests, but only the changes show whether it did. Pilot runs your command without asking, and that includes any script that the job has changed.

While a job works, you can **Steer** it as usual. A message that you send for after the reply becomes part of the job too. A routine in the same chat waits until the job has ended. It takes no slot from ordinary replies in other chats. Pilot remembers the command, the limits and the choice of a copy for each project in this browser.

### When a plan runs out during a job

A job doesn’t end because the usage limit of your plan is reached, the provider is down or the connection breaks. Pilot tries again after 1, 5 and 15 minutes, and then every half hour. Once the provider answers, the job goes on from where it stopped. It gives up after about a day without an answer.

Waiting doesn’t use up the time limit, and a restart of Pilot doesn’t end the wait. **Resume response** or **Try again** goes on at once, for example after you have chosen another model. **Stop trying** ends the job. Pilot can’t try again by itself with an OpenCode Go plan, because that plan requires somebody at the keyboard.

## Files and images

Open **Files** in the sidebar or type `/files` to find pages and files Pilot made and attachments you sent in this chat. Select a file name to open it or **Show in chat** to return to the message. If a short text file is the only one, you can read it right in the list. Previews show hidden characters as codes such as `\u202e`. PDFs open in a new tab if your browser can display them. Text you attached opens in its message. In a project chat, **Open a project file…** at the top finds any other file by its name and shows it, up to 512 KiB. It leaves out hidden files and those that Git ignores.

With Logbook connected, **Files** also shows when Pilot last saved each note or, if it only read the note, when it last read it. Select a note to open it in Logbook. **Look further back** checks older messages for files and notes, so an older save can still turn up there. Notes from a delegated task aren’t listed.

If an answer cites more than three sources, select the source count below it to see the numbered list in **Files**. **Copy source links** copies all the addresses for that answer. Open **Files** directly for the sources in the messages you’ve loaded. When Pilot reads a topic through a Discourse forum’s own MCP server, its link also appears here. Each address appears once, with a **Show in chat** link for each answer that cited it. Choose **Look for older sources** to check earlier messages.

Use **Attach files**, drop files anywhere in the chat, or paste a screenshot. Select a thumbnail to check the image before sending. PNG, JPEG, GIF, and WebP images require an image-capable model. PDFs work with either kind of model, but a PDF with no selectable text requires an image-capable model. Both get the selectable text by page. A text-only model also gets filled form fields and typed annotations. An image-capable model gets a picture of each page. Animated images contribute a still frame. Check the note under an image to see what changed for the model. Click the attachment to open the original.

The model gets a photo without the details that phones and cameras save in it, such as the place, the time, the camera and any embedded video. The original in Pilot keeps them, and so does a photo that Pilot publishes from a project.

Each message allows four images, PDFs or long texts, up to 10 MiB per file and 20 MiB combined. Images can have up to 32 megapixels. Each PDF can have up to 12 pages and 32,768 characters of extracted text. For longer documents, export the relevant pages. UTF-8 text files such as diffs, Markdown, or logs appear as collapsed filenames in chat. Select a filename to read it. The model receives the full text if it fits in the message with what you wrote, up to 32,768 characters. A longer text, such as a log, goes along as a file. The model gets its start and end, and can search and read the rest. Pasting more than 32,768 characters attaches them as **Pasted text.txt**. Pilot leaves the color codes of a terminal out of text files.

If a message or a text file in it seems to contain an API key, a token or a private key, Pilot asks before it sends it. Keys for models belong in **Settings → Providers**, where no model sees them. Pilot only knows common formats, so still check what you paste.

## Appearance and notes

[Eclipse](../packages/web/src/extensions/eclipse/README.md) is the theme Pilot comes with. It opens in [Starship Dawn](https://www.arpitjalan.com/posts/starship-dawn-a-dark-theme-for-omarchy/). Choose **Appearance** in the workspace header to pick another theme, select **Light** for Starship Day, or use **System** to follow your device. Nine of the themes come from the add-on [Palettes](add-ons.md#turn-off-notes-or-palettes). With Eclipse turned off, Pilot follows your device by default, with Starship Dawn in dark mode and Starship Day in light mode. The selected corner style applies across the workspace.

To give your assistant a name, select **Pilot** beside **name** on Eclipse’s new chat screen. You can also choose **Rename your assistant** in **Settings → Account** or the quick switcher. Save a name of up to 40 characters, or clear it to go back to Pilot. The name appears above replies on every device. From your next message, even in an existing chat, the assistant knows what you call it. The same name works in Telegram, routines and side questions. The app, its settings and its alerts still say Pilot.

Pilot uses Instrument Sans for the interface and 16px chat text, with JetBrains Mono for code. Expand **Eclipse preferences** to choose **UI font** and **Chat font** independently or change the text size. Pilot saves these preferences in this browser. [Make your own theme](add-ons.md#themes)

Eclipse shows a terminal-style summary in new chats. To hide just the summary, open **Appearance → Eclipse preferences** and uncheck **Show Eclipse home panel**.

### Notes

![A Markdown checklist open beside the workspace in Starship Day, with code wrapping enabled in Preview.](screenshots/notes.png)

Choose **Show sidebar** beside **Appearance**, then **Notes**, or type `/new-note` to start a note. The first line becomes its title, and Pilot saves while you type. If your session ends before that, the text returns when you sign in again in the same tab. Write in Markdown and look at the result under **Preview**, where you can also check off tasks. In the editor, press **Ctrl+Enter** or **⌘Enter** on the line of a task. **Insert into message** puts the note into your draft.

Select text in the chat or in tool output and choose **Quote** to put it above your draft, or **Save note** to keep it with a link to the message. The quick switcher finds notes by title, and the search field in Notes also looks inside them.

Everyone who signs in to this Pilot shares the notes. Pilot sends one to a model only when you put it into a message. If two windows change the same note, Pilot asks which text to keep. A deleted note can be brought back for a moment with **Undo delete**.

If you [connect](server.md#connect-logbook) [Logbook](https://logbook.starbayhq.com/), use Notes for quick notes beside the chat and Logbook for those you want to keep. A selection then also offers **Save to Logbook**. **Open Logbook** in **Files**, or `/logbook`, opens it in a new browser tab. The two don’t sync, and the switcher searches only Notes.

Notes is [an add-on](add-ons.md). Turn it off in **Settings → Add-ons**. Your notes stay in the data directory, and come back when you turn it on again. While it is off, `/notes` and `/new-note` open Logbook if that is connected.

### Hand off work

To keep a handoff note in the current chat, type `/handoff` and edit the request before sending it. If Logbook is connected, the request asks Pilot to save the note there so you can refer to it by title in another chat.

### Turn these off

Pilot enables [Prompt Starters](../packages/web/src/extensions/prompt-starters/index.ts) and [Eclipse](../packages/web/src/extensions/eclipse/README.md) by default. Open **Settings → Add-ons** to turn either one off, then choose **Reload to apply**. Pilot remembers the choice for this workspace in this browser. The [Discourse and Logbook extensions](#mcp-servers) are off by default. Their switches take effect immediately. In the same place you turn **Notes** and **Palettes** off for everyone, [add your own](add-ons.md) and turn on [Goal](add-ons.md#turn-on-goal).

## Routines

Try asking “Every morning at 7 AM in Kolkata, post a digest of the top 15 Hacker News stories from the past 24 hours in this chat.” A card shows the schedule and the whole prompt. Choose **Approve** to save the routine, and Pilot confirms the next run. It uses your browser’s timezone unless you specify another. You can also ask it to list, edit, pause, resume or delete routines in the current chat without a project workspace. Pilot asks again before it changes a prompt or schedule or resumes a routine, also in YOLO mode, because such a prompt runs later while nobody is watching. Listing, pausing and deleting need no approval. Renaming needs it only if a routine channel is set, because the name is sent there. Saving changes yourself under **Routines** needs no separate approval.

- **Schedule a message** by typing in an existing chat and selecting the calendar beside Send. Edit the suggested name and pick a date and time. Only text is scheduled. If you attach files, the original draft stays in the composer. The quick switcher also offers **Schedule message**. Enter `/schedule` for a blank prompt.
- **Repeat a prompt** daily, on weekdays or with five-field cron. Open **Chat options → Routines → New routine** or enter `/routines`. Choose **Weekly** to pick one or more days. Check the timezone and expand **More runs** to see upcoming dates. If the first time passes while you save, check the new date and save again.
- **Retry a new routine** in the same tab and chat if Pilot didn’t confirm the save. Reopen the original draft or return to **New routine** if you started there. Keep the name, prompt, schedule and any service check the same. Changes can create a second routine. If Pilot already saved it, you’ll see that routine. If the saved routine has different details, check its name and schedule. To keep both, select **Prepare a separate copy**, review your draft and save again.
- **Try a routine** with **Run now**. Pilot sends the prompt with the current time and leaves the schedule in place. If you lose the confirmation, choose **Retry run** before editing, pausing or resuming the routine. Pilot sends the prompt only if it missed the original request. Choose **Run now** again for a separate run. Both kinds of retry survive a reload if your browser allows tab storage. Signing out clears them.
- **Find a result** under **Routines** in the sidebar, including for archived chats. Expand **Previous runs** to see up to four runs before the latest one, newest first. **Completed with a tool error** means a tool reported an error during the run, even if a later attempt worked. Select **View in chat** to jump to the reply or the chat title to manage its schedules. If a run says **Waiting for approval**, choose **Open chat** to review the request.

For these reports, open an existing chat or send a first message. In **Runtime**, choose a model that can run routines, such as ChatGPT, and turn **Web access** on. Enter `/routines`, choose **New routine** and paste either request into **Prompt**. Check the timezone before saving.

Pilot uses the chat’s web setting when the report runs. It gives the model the scheduled time even when a run starts late. If several runs of a routine are overdue, Pilot sends only the latest.

**Morning news** · Choose **Daily** at 7 AM.

> Summarize up to five major world news stories from the 24 hours ending at the scheduled time. Cover each story once, link to a dated source and explain why it matters. Omit unverified details and say what you couldn’t check.

**Browser releases** · Choose **Weekly**, leave only **Mon** selected and set **Local time** to 9 AM.

> Review Chrome, Firefox and Safari releases in the seven days ending at the scheduled time. Link each change to official release notes. Skip changes covered last week and highlight any action I should take. Name any browser you couldn’t check.

To monitor a service on the Pilot host, ask “Check Caddy every five minutes and tell me when it goes down or comes back.” Or create a recurring routine and set **Run prompt** to **On service state change**. The first successful check establishes a baseline. Later checks call the model only when the service switches between active and inactive. [Service check setup](server.md#service-change-routines)

Pilot runs prompts on the server while your browser is closed. Each run uses the chat’s current model and the workspace selected when you scheduled it. Edits, commands and reads of hidden files require approval unless YOLO still applies to that workspace. Switching workspaces clears that grant. Runs also wait for [service log and MCP approvals](#project-access) and [page reads that need your permission](#web-search). Runs that reach their time limit show as failed. If a routine cannot start, for example because its SSH machine is offline, its chat says why and appears under **Needs attention**.

Pilot asks before it closes a routine or Settings with unsaved changes. If the routine changes during an edit, Pilot keeps your unsaved input and offers **Reload routine**. Archiving a chat pauses its routines. After restoring the chat, resume the ones you want. [Timing and API details](server.md#routines)

To receive routine results in a Telegram channel, configure a bot and channel on the host. Each post includes the routine name, times in its saved timezone, and the final answer or failure reason. [Set up Telegram routine notifications](server.md#telegram-routine-notifications)

## Web artifacts

Ask Pilot to make an interactive demo, calculator, or widget. **Open preview** runs the artifact in a sandboxed frame in **Files**. You can keep chatting beside it on a desktop. **Download HTML** saves its source. Ask for a revision in the same chat to publish a new version alongside the original. Artifacts are self-contained HTML documents with inline CSS and JavaScript.

The preview has no storage, cookies, top-level navigation or popups, and its policy blocks fetches and external resources. Browsers still let its scripts open WebRTC connections, which can send data from the artifact, or text typed into it, to another host. Keep sensitive information out of previews. Opening downloaded HTML separately runs it outside Pilot’s sandbox. [Web artifacts](server.md#web-artifacts)

## Web search

Pilot prefers the model provider’s built-in tools for searching and opening pages. Including a URL in a message does not automatically send it to Jina Reader. Request timestamps ground relative dates without a separate clock call. The `pilot.clock` extension supplies `current_time` for a fresh UTC reading.

Hosted search (`pilot.web-search`) is enabled by default, including when you configure extra tools with `extensions.add`. Compatible OpenAI models support hosted search through ChatGPT sign-in or an API key, and DeepSeek Flash supports it through a DeepSeek API key. Select the web search line to see the reported queries or pages in **Tasks**. Source links supplied by the provider stay with the answer when you reopen the conversation. **Copy source links** copies those URLs, one per line. **Copy Markdown** keeps the answer as written.

Public URL reading and fallback search (`pilot.public-web`) are also enabled by default. Pilot offers Exa search only when hosted search is disabled or unavailable for that request. The model can call Jina Reader as a last resort if it still needs the contents of a public page. Both services work without API keys. A strict `extensions.enabled` list grants only the capabilities it names. Pilot can use either web extension in a Docker chat while its shell stays offline. [Configure web access](server.md#configuration)

Once a chat or one of its delegated tasks uses an MCP tool or searches your other chats, Pilot asks before sending Jina Reader a link you didn’t supply. Check the whole address for private text. The [same rule](server.md#trust-boundary) applies to routines and delegated tasks, even in YOLO mode. Provider search, Exa and read-only MCP tools can still send private text without asking.

### Keep a chat off the web

In **Runtime**, set **Web access** to **Off in this chat**. This turns off web search, page reading and repository clones. It also removes [MCP tools](server.md#mcp-tools) by default. You can keep a server that you run yourself, such as [Logbook](server.md#connect-logbook), by selecting **Keep in chats without web access** in Settings or setting `"offline": true` in its MCP file entry. **Web off** appears beside the model. The chat’s routines and delegated tasks follow this setting. Pilot excludes this chat from searches made by the model in other chats.

To protect a project, choose **Turn off for new chats in** that project below the setting. It applies on all your devices, and to a chat that you switch to the project. Existing chats keep their setting. Change it between replies, when no delegated task is running.

Some things stay as they are. The provider of your model still receives the chat, and a model that searches the web by itself keeps doing so. If you connect Telegram, its alerts still carry the chat’s title, and a routine channel still gets the results. Shell commands on **This machine** or an **SSH machine** can still use the network after you approve them, or at once in YOLO mode. In Docker they have no network. A [web artifact](server.md#web-artifacts) that you preview can still send data to another host over WebRTC.

## MCP servers

Open **Settings → MCP**. Chats with web access, their routines and delegated tasks can all use the same account. The service gets the arguments the model sends. The model provider gets the results. **Estimated total cost** in **Info** excludes the service’s own fees.

- For [Logbook](server.md#connect-logbook), turn on **Logbook** in **Settings → Add-ons**, then choose **MCP → Logbook**. Enter your Logbook address and a key from Logbook’s **Settings → Agents**.
- To connect a forum, turn on **Discourse** in **Settings → Add-ons**. Go to **MCP → Discourse**, paste a link to a topic or post and choose **Connect**. This connects the whole forum. Read-only access is the default. The forum’s own server leaves out private messages, drafts and chat unless you select them. If Pilot offers a program instead, its key can read everything you can. [Check the permissions](server.md#connect-a-discourse-forum) before granting access.
- **Add a server** accepts a URL, command, JSON or a `claude mcp add` or `codex mcp add` line. For some services, such as Linear or Notion, the name is enough. Check what Pilot will [run on its machine](server.md#what-a-program-can-reach) or contact. Fill in missing values and choose **Add server**. If a web server says **Sign-in needed**, expand it, choose **Sign in** and follow the link in the same browser.
- If you use term-llm on the computer where Pilot runs, choose **Add a server**, then **Use the servers from term-llm**. In passkey mode, confirm with your passkey, because the file can hold keys. Pilot shows every server before it adds one. Enter the values that only term-llm can look up, such as `op://…`.

Expand a **Ready** server to see which tools ask first. For servers added here, **Turn off** keeps the setup. Turning off **Discourse** or **Logbook** in **Settings → Add-ons** leaves the servers connected. For a forum, **Change access** removes the connection first, even if you cancel the new sign-in.

## Project access

To work locally, open **Settings → Workspace**, check **This machine** and choose **Save changes**. In passkey mode, confirm with your passkey. New chats can [open a folder you already have](#open-an-existing-folder) or use folders directly under `<storage.data_dir>/projects/`. Pilot lists names of up to 64 ASCII letters, digits, internal spaces, hyphens or underscores, starting with a letter or digit. Rename folders such as `my.site` to `my-site` before adding them. Commands run as the Pilot service user and can read that account’s files, including chats, the saved model login, API keys and tokens. Foreground commands and background jobs inherit only [selected environment variables](deployment.md#run-projects-on-the-pilot-host).

To build under another account or on another machine, open **Advanced** in the Workspace tab for SSH setup instructions. A configured **SSH machine** appears alongside **This machine**. Choose the default for new chats in **Settings → Workspace**. [Compare the two locations](development-workspace-comparison.md)

In a new chat, click the workspace name beside the model in the composer. Choose an enabled location or **No workspace** to chat without project tools. Separately enabled host tools remain available, unless [web access](#keep-a-chat-off-the-web) is off for those that need it. For **This machine** and **SSH machine**, choose a project or enter a new name. Each new chat suggests `pilot-scratch`. To stay in the current project, choose **New chat in this project** in the quick switcher or type `/new-here`. Click **Use workspace** if you change the selection.

### Open an existing folder

Pilot can work on a repository where it is. In a new chat, click the workspace name, select **This machine** and choose **Open folder…**. Browse your home folder or type a full path such as `~/Code/my-app`, then choose **Open folder** and **Use workspace**. In passkey mode, confirm each folder with your passkey.

- If the folder is inside a Git checkout, Pilot opens the whole checkout. A linked worktree opens as its own project.
- Pilot names the project after the folder, so `my.site` becomes `my-site`. A second folder with the same name gets a number.
- Pilot refuses your whole home folder and any folder that contains its data directory. To work on the checkout that Pilot runs from, first [move `storage.data_dir`](deployment.md#run-projects-on-the-pilot-host) out of it.
- Your editor and other tools see the same files. Pilot doesn’t coordinate with them, so avoid changing one checkout from two agents at once. Let one of them [work in a separate copy](#work-in-a-separate-copy) instead.

**Settings → Workspace** lists the folders you opened. **Remove** takes a folder off the list and leaves its files alone. Its chats lose project access until you open the folder again. A folder that you move, rename or delete becomes unavailable without affecting the others.

### Work in a separate copy

On **This machine**, a new chat can work in a copy of an opened folder. Your files stay as they are, and several chats can work on one project without getting in each other’s way. The folder needs its own Git repository with at least one commit.

1. In a new chat, click the workspace name, choose the project, select **Work in a separate copy** and choose **Use workspace**. For a [job](#jobs), the same checkbox is next to the other choices.
2. Send the message. Pilot makes the copy first. It is a Git worktree on a branch of its own, such as `pilot/fix-the-header`, in a folder next to yours, such as `my-app.worktrees/fix-the-header`.
3. When you like the result, open **Changes** and choose **Move changes to my-app**. Your files get everything that changed in the copy, committed or not, and nothing is committed for you. If a change doesn’t fit because you edited the same place, Pilot moves nothing and names the files. You can go on in the copy and move again. Only what is new since then comes along, including what you took back in the copy. Pilot also moves nothing while the copy has another Git repository inside it. To open a pull request instead, [commit and push](#work-in-a-project) from the copy.
4. Choose **Delete copy**. The chat goes on in the original project. Changes that you didn’t move or commit are lost. Commits that are nowhere else stay on the branch. If the copy is on no branch, they get one that ends in `-detached`.

The copy starts from the last commit, so it lacks your uncommitted changes. It also lacks files that Git ignores, such as `node_modules` and `.env`. To add them to every new copy, open **Settings → Workspace**, choose **Set up new copies…** under the folder and enter a command:

```sh
cp "$PILOT_ORIGINAL/.env" . && pnpm install
```

`PILOT_ORIGINAL` is the folder of the original. The command runs without asking, in the background, as soon as Pilot makes the copy. It may take up to an hour. Pilot starts on your message meanwhile, and waits for the command before it needs the packages. Without a command, the model can install packages itself, but you may have to add secrets yourself.

Git hooks don’t run while Pilot makes or moves a copy. An app that loads your project through a link still uses the original folder.

**Settings → Workspace** lists all copies. **Delete** there asks first. Deleting a copy also stops the background jobs in it.

### Long builds and tests

On **This machine**, Pilot can run a long command in the background and finish its answer meanwhile. When the command ends, the chat goes on by itself: a line says how the command ended, and Pilot reads its output and continues the work. This also works if you closed the browser or Pilot restarted in between. To ask for it, write something like “Run the full test suite in the background and fix what fails”.

The chat waits while another reply runs or a question is open. It doesn’t go on if you stopped its last reply, archived it or moved it to another project. After 20 times without a message from you, it stops going on by itself. Edits and commands need your approval as usual.

Routines, Telegram chats, delegated tasks and models of OpenCode Go can’t do this. They wait for the command instead.

### Work in a project

Choose **New chat in this project** in the quick switcher or type `/new-here` to start a blank chat with the same workspace, project, model and reasoning effort. YOLO starts off and web access stays off if the chat or project has it turned off.

In a project chat, choose **Show sidebar** at the right end of the chat header and select **Changes**, or type `/changes`. Tap a file to see its changed lines, and choose **Open file** below them to read all of it. Pilot updates the list as it works. Use **Refresh changes** to pick up other edits. The tab disappears if the project has no Git repository. Add one, and it’s back the next time you open the sidebar. [Some files are skipped](server.md#project-tools-and-shells).

On **This machine**, the menu starts on **In this chat**. Pilot saves a copy of the project before its first edit or command. You see what’s different since then, even after a commit. That includes your own edits and those of other chats. An older chat starts at the earliest copy Pilot still has.

Choose **Last reply** to see what changed during the latest reply, including changes made by commands and delegated tasks. Edits you make while Pilot replies show up too. Choose **Since last commit** to compare the project with Git instead. That’s the only view on Docker and SSH. Pilot keeps your choice for local projects until you reload the page.

Under **Last reply**, **Undo** puts the files back as they were before that reply, including work you hadn’t committed. It waits until the reply and its delegated tasks are done. Files that changed after the reply stay as they are, and Pilot names them. So do hidden files, links and files over 2 MB. You can’t redo an undo, and it doesn’t reverse commits, installed packages or databases. Pilot adds a line to the chat and tells the model, so the next reply doesn’t build on changes that are gone.

To keep the work, commit it there:

1. Choose **Commit…** and untick the files you want to leave out. They stay as they are, including what you had staged. A new file that may hold a password or key, such as `.env`, starts unticked.
2. Write the message, or choose **Draft message**. Pilot then sends the changes in these files to the chat’s model, along with the project’s rules and the latest messages. Edit the draft as you like.
3. Choose **Commit**. Your Git name and the repository’s hooks apply. If a hook refuses, Pilot shows what it said and commits nothing.
4. **Push** names the branch it pushes to, which is always the one with the same name. Pilot never forces a push.
5. **Open a pull request** opens the form on GitHub, GitLab or Codeberg with both branches filled in. Pilot needs no access token for it.

These buttons wait until the reply and its delegated tasks are done. They work in every workspace with Git, except in Docker. [How Pilot signs in to push](server.md#commit-and-push)

**Review** adds a request to your draft. You can edit it before sending. Pilot keeps the file list and code out of the request.

To comment on a change, tap its line number and write below it. Tap another number to include the lines up to it. **Add to message** puts the comment and up to 20 of its lines in your draft, and you stay in Changes. Comment on as many lines as you like, then send them all in one message. With a keyboard, Tab to the first changed line in a file, move with ↑ or ↓ and press Enter.

To name a project file in a message, type `@` and part of its name, then pick it from the list. This works in a new chat too, once you’ve chosen the project. The message carries only the path, and Pilot reads the file when it needs it. Hidden files and those that Git ignores aren’t on the list, but you can type their path.

To switch during a conversation, finish or stop the reply and any delegated tasks. Click the workspace name beside the chat title, choose a destination and click **Switch workspace**. Pilot keeps the conversation, draft and model, records the switch in the chat and resets approvals to manual. Files, background jobs and existing routines stay in their original workspace. The default for new chats stays the same.

Location settings persist across restarts. Every location stays off until you enable it in Settings. Changing the default leaves existing chats and their workers on their selected projects. Disabling a location cancels outstanding actions and delegated tasks in that location. A task that a routine started in another workspace keeps running. A detached Docker service keeps running on the machine that started it. [Deployment guide](deployment.md#configure-a-developer-workspace) · [Project tools and shells](server.md#project-tools-and-shells)

File edits, shell commands and reads of hidden files such as `.env` ask for approval by default. On **This machine**, so do reads and searches outside the project. The [skills of a project](#skills-in-a-project) are in hidden folders too, but Pilot reads them without asking. Enable **Start new chats in YOLO mode** in **Settings → Workspace** to approve these actions automatically in new chats with workspace access. Use **Runtime → Workspace approvals** to choose the mode for a specific chat.

To let Pilot use another folder on **This machine**, such as a library next to your project, give its full path in your message. Pilot asks before each read, search or edit there, or works without asking in YOLO mode. File tools can’t open Pilot’s own data folder. Shell commands can.

YOLO applies to one chat and its selected project. On **This machine**, it also lets the file tools and shell commands of that chat use any other file that your account can use. In **Docker** and on an **SSH machine**, the file tools stay in the project. [MCP tools](#mcp-servers), [routines](#routines) and [page reads](#web-search) keep their own approval rules. Pilot always asks before searching other chats or reading service logs. Pilot can search the project and read its visible files without asking, including those that Git ignores, so keep credentials in hidden files or outside the project. In YOLO mode on **This machine**, it can read those too.

Ask Pilot for a Git patch or another project file. Its **Download file** link saves the published version, even if the workspace changes later.

In the **Docker** workspace, shell commands run without network access. With web search enabled, Pilot can look up a package’s documentation. With `extensions.project_shell.allow_git_clone = true`, you can also ask “Clone `https://github.com/pallets/flask.git` into `flask`.” The checkout persists at `/workspace/flask` across calls and chats. To download dependencies with `npm install` or `pip install`, choose **This machine** or **SSH machine** and check out the project there. [Docker setup and clone requirements](server.md#project-tools-and-shells)

The Docker project uses a named volume that can start empty. Use rootless Docker or a dedicated engine. A rootful engine on the Pilot host gives root-equivalent access, and the volume can grow to fill its filesystem.

`pilot.project-read` provides read-only inspection of a configured host directory when coding tools are unavailable. In a configured development workspace, Pilot reads and reviews the selected project directly.

You can grant a dedicated, read-only directory through `pilot.workspace`.

1. Create a dedicated directory of shareable text files outside the data directory. Avoid hidden folders anywhere in its path.
2. Add `"pilot.workspace"` to `extensions.add` and set `extensions.workspace_root` to that directory in TOML. This preserves the default tools. If you use a strict `extensions.enabled` list, add it there instead.
3. Restart Pilot. Existing chats pick up the enabled workspace tools on the next message.
4. Ask “Where is this function called?” The tools can list directories, search for literal text with line numbers, and read UTF-8 files up to 16 KiB. For a review of staged or uncommitted changes, attach the diff.

To remove this reader, disable `pilot.workspace` and restart.

Use an operator-controlled workspace. Keep credentials outside it and prevent untrusted local writes during path resolution. Extensions run with the service user's OS privileges. [Trust boundary](server.md#trust-boundary)

## Skills

A skill is a text that tells Pilot how you want one kind of work done, such as your weekly review or the release notes of your app. Open **Settings → Skills** and choose **New skill**. Say in the first line when to use it, then write the steps in your own words. The model sees the names and first lines of your skills in every chat, and is told to read the whole text when a request fits. To be sure, name the skill in your message. Chats have a new skill from their next message. Text that you have not saved yet waits in the same browser tab, also when you close Settings.

If term-llm, Claude Code or another agent already has skills on the computer where Pilot runs, **Settings → Skills** shows **Copy from other agents**. Choose the skills you want, then **Copy skills**. Pilot looks in `~/.config/term-llm/skills`, `~/.agents/skills` and `~/.claude/skills`. It copies the whole folder of a skill, up to 1,000 files and 20 MiB, without hidden files and links. The folder itself can be a link. Pilot never replaces a skill you have, and later changes to the original don’t reach the copy.

To copy a skill into Pilot by hand, put its folder under `skills` in the data directory, for example `data/skills/weekly-review/SKILL.md`. Use letters and digits in the folder name, with single spaces, hyphens or underscores between words. Settings can save names of up to 64 characters. Deleting a skill removes its whole folder. Read the skill first, because Pilot follows it like your own words. If the file has a `description` at the top, Pilot uses that instead of the first line. Open **Settings → Skills** once, or restart Pilot, so that it finds the new folder. A skill can hold other text files, and Pilot can read them when the skill mentions them. Each file can have up to 128 KiB. Pilot leaves out hidden files and links that lead out of the folder, and does not run scripts from there. Skills work in all chats, also with web access off, and approvals still apply. Their text goes to the model that you chose for the chat.

An [add-on](add-ons.md) can bring skills too. **Settings → Skills** marks them **From an add-on**. To change one, save your own skill under the same name.

### Skills in a project

Coding agents keep skills in the repository, and a chat in that project can use them too. Pilot looks in `.agents/skills` and `.claude/skills` in the top folder of the project, for folders such as `.claude/skills/release/SKILL.md`. Nothing needs turning on. The model gets the names and descriptions with each message, and reads a skill when your request fits or names it. The chat shows that as **Read .claude/skills/release/SKILL.md**. Ask “Which skills does this project have?” to see the list.

If names collide, your own skill wins, then one from an add-on, then `.agents/skills`, then `.claude/skills`. Capitals, spaces, hyphens and underscores make no difference. A skill with `disable-model-invocation: true` at its top is only for when you name it. Pilot lists up to 40 skills of a project. Their folder names follow the same rules as your own. It leaves out files over 512 KiB and skills behind a link, so put the real folder in one of the two places.

A project’s skills are instructions like its `AGENTS.md`, and someone else may have written them. They give no permission. Their scripts run only as commands that you approve, or in YOLO mode. Pilot reads visible files in these two folders without asking, so keep no credentials there.

This works on **This machine** and an **SSH machine**. In **Docker**, Pilot looks only at the top of the project volume, `/workspace`, as it does for `AGENTS.md`. It doesn’t find the skills of a repository that you cloned into a folder there.

## Instructions and tools

Every conversation uses **Pilot**, one agent for research, writing, planning, coding, review, and host diagnostics. It calls the enabled tools directly, so a request that combines research and another action stays in the same conversation. In a new chat, open **Starters** in the composer toolbar for editable prompts, or type `/starter` to insert one.

Pilot’s instructions live in the plain Markdown file `agents/chat.md`, configured by `[agent] instructions`. It receives the host’s enabled tools, including custom modules and MCP servers. Editing the file takes effect after restart; existing chats adopt the instructions and tools on their next message. Host configuration controls capabilities, workspace access requires setup, and command approvals still apply. Actions in another app require that app’s configured tool extension or MCP connection.

Read-only host diagnostics are enabled by default. Ask “What’s taking the most RAM?” or check a service, local TCP listener, or recent service logs. Pilot asks for approval before it reads logs. Use `extensions.add` for extra tools and `extensions.disabled` for opt-outs without replacing the defaults. [Host diagnostics](server.md#configuration)
