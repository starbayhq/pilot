# Running Pilot

[One line](../README.md#try-it) installs Pilot, starts it in the background and opens it in your browser. [How it keeps running](#keep-pilot-running)

If you [build Pilot from its source](../README.md#try-it), the first start installs dependencies, builds Pilot and starts the server. If you’re already inside the cloned `pilot` folder, run `node scripts/first-start.mjs` there. Press **Ctrl+C** to stop Pilot. From then on, run `pnpm start` in that folder. For development, use `pnpm dev` to watch for changes. Stop one before starting the other. Open the link printed in the terminal.

Pilot’s address is `http://127.0.0.1:1969/` unless you change it. Keep the hostname and any path such as `/ai/` as printed. In a service log, look for `url` on the `ready` line.

The link that opens Pilot for the first time signs you in once, in the ten minutes after it was made. You stay signed in on that browser, also after a restart, until you don’t use Pilot for 30 days. [With a passkey](#sign-in-with-a-passkey), a sign-in ends after twelve hours.

- **Sign in on another device:** where you are signed in, choose **Settings → Account → Sign in another device**. Scan the code or open the link there. It opens the Pilot that you are using, at the address beside the code. It works once, for ten minutes, and anyone who has it can sign in. If you lose a device, the same place signs out every browser but the one you are using. A new Pilot answers only on its own computer. To use it on a phone, [turn on phone access](#open-pilot-on-your-phone) in the same place.
- **Get back in when no browser is signed in:** run `~/pilot/pilot sign-in` in a terminal for a new link. In a copy that you built, run `pnpm sign-in` in its folder. It needs the same access to the token file as the way below. A service log never gets such a link.

To sign in without a link, use the 256-bit token that Pilot creates in `data/access-token` on first start. The terminal shows the full path. At the local HTTP address, click **Choose token file** and select that file to sign in. You can also open the file in a text editor, paste its contents into **Access token** and choose **Open workspace**. Treat the token as a password. Use the same file after a restart.

The web build writes Brotli and gzip sidecar files for JavaScript, CSS and HTML assets of at least 1 KiB. Vite uses Brotli quality 4 in watch mode for faster rebuilds and quality 11 for one-off builds. The server negotiates precompressed files when available. Hashed assets are cached as immutable, and other static files use `no-cache`. The model catalog, chat list, activity, search results, chat snapshots and history pages support gzip or deflate for responses of at least 1 KiB. API responses use `no-store`. Event streams compress only their first frame, the chat snapshot, for clients that accept deflate.

## The folder of a one-line install

[The installer](../scripts/install.sh) puts everything into `~/pilot`, [starts Pilot in the background](#keep-pilot-running) and opens it in your browser. From then on, you do everything in the browser. It works on Linux and macOS. Outside that folder it makes only the background service, and a link in `~/.local/bin` if your terminal looks there. Where it can’t make the service, such as in a container, Pilot runs in the terminal.

| In `~/pilot` | What it is |
| --- | --- |
| `pilot` | Starts Pilot in a terminal. `pilot sign-in` prints a link for when no browser is signed in. |
| `app/`, `node/` | Pilot, and the Node.js it runs on. Updates replace them. |
| `data/` | Your chats, files and settings. [Back it up](backup.md) |
| `config.toml` | Your [configuration](#configuration), if you make one. Start from [the example](../config.example.toml). |

- **Update:** in **Settings → Account**, choose **Check for updates** and then **Update**. Pilot asks GitHub only when you do that. If Pilot [runs in the background](#keep-pilot-running), it restarts by itself. You stay signed in, and a running reply continues. Otherwise restart it yourself. Running the install line again updates Pilot too. Your chats and settings stay. The new version deletes the one before it once it runs.
- **Choose another folder:** put `PILOT_HOME="$HOME/another-folder"` before `sh`, now and with every update.
- **Go back:** run the `install.sh` of the [earlier release](https://github.com/starbayhq/pilot/releases). Restore the matching [backup](backup.md) too, since a newer version can change the format of the store.
- **Remove:** run `~/pilot/pilot service off`, and delete the folder. This also deletes your chats. On Linux, `~/.cache/pilot-node` holds [compiled code](#startup-cache) that you can delete too.

The installer compares both downloads with the checksums it was published with. Without Node.js for your system, or to change Pilot itself, [build it from its source](../README.md#try-it). Extension modules under `extensions.modules` and a `--base` path need a build, too.

## Keep Pilot running

The one-line install runs Pilot in the background. It starts again when you log in and after a crash. To change whether it starts when you log in, choose **Settings → Account → Automatic start**. Turning that off doesn’t stop the Pilot you are using.

In a copy that you built, the same button sets it up for your next login. To switch right away, press **Ctrl+C** in the terminal where Pilot runs, then use `pnpm service on` in its folder. Settings doesn’t show **Automatic start** where it can’t change it, such as in [the server setup](deployment.md) or a container.

These commands do the same from a terminal:

| Command | What it does |
| --- | --- |
| `pilot service on` | Sets this up, starts Pilot, also at each login, and prints a link that signs you in. |
| `pilot service restart` | Restarts Pilot, for example after a change to `config.toml`. |
| `pilot service off` | Stops Pilot and removes the service. Your chats stay. |
| `pilot service` | Says whether Pilot runs in the background and where its log is. |

- **Model keys:** the service doesn’t get variables such as `OPENAI_API_KEY` from your terminal. Add keys in **Settings → Account**. It does keep the `PATH` and `PILOT_CONFIG` of the terminal where you turned it on.
- **On a Linux server,** the service stops when you log out. `loginctl enable-linger` keeps it running and starts it with the computer. To give Pilot an account of its own, use [the server setup](deployment.md).
- **In a copy that you built,** turn the service on again after you change Node.js, because it uses the one that you ran the command with.

On Linux this is the systemd user service `pilot.service`, and on macOS the launch agent `com.starbayhq.pilot`.

## Open Pilot on your phone

If Pilot runs on [a server with its own HTTPS address](deployment.md), your phone can open that address already, and Pilot doesn’t offer this.

A new Pilot answers only on its own computer. So does one with a local name from a tool such as [Portless](https://github.com/vercel-labs/portless). [Tailscale](https://tailscale.com/download) connects your own devices in a private network, and Pilot can use it with one button. Its address then has the name that Pilot’s computer has in Tailscale, such as `https://laptop.your-network.ts.net:1969`. This works for other computers too.

1. Install Tailscale on Pilot’s computer and on your phone, and sign in to the same account on both.
2. In Pilot, choose **Settings → Account → Sign in another device → Turn on phone access**.
3. Scan the code with the phone’s camera.

If Tailscale needs something first, Pilot shows what to do. On Linux, that can be one command in a terminal, because only an administrator can let your account change Tailscale.

- **Who can open it:** the devices that your Tailscale network lets reach this computer. In a network that you share, other people can open the sign-in page, but they need a link or the access token to get in. If the network has [access rules](https://tailscale.com/docs/features/access-control), allow your phone to reach this computer on TCP port 1969. Pilot isn’t on the public internet, and it refuses to turn this on where Tailscale Funnel would put it there.
- **The name of your computer:** Tailscale gets a certificate for the address, and [certificates are listed publicly](https://tailscale.com/docs/how-to/set-up-https-certificates). The list shows the names of your computer and your network. Rename the computer in Tailscale first if its name is private.
- **When it works:** while Pilot’s computer is on and awake, and Tailscale is connected on both devices. It stays on after a restart. Links in Telegram messages open this address too.
- **Turn it off** in the same place. Pilot then refuses the address at once, and removes it from Tailscale. Other apps that you share through Tailscale stay as they are.

If you rename the computer in Tailscale, turn phone access off and on again. Settings doesn’t offer this with a passkey, because a passkey belongs to one address. [Set up Tailscale by hand](#configuration) for that.

## Why port 1969

In July 1969, [Apollo 11](https://www.nasa.gov/history/apollo-11-mission-overview/) carried the first people to land on the Moon.

That same year, Ken Thompson at Bell Labs wrote *Space Travel*, a game in which you guide a ship around the solar system and try to land on its planets and moons. It was jerky, and one game cost about $75 in computer time. So he and Dennis Ritchie rewrote it for a little-used PDP-7. The file system and tools Thompson went on to write for that machine became Unix. Ritchie tells the story in [The Evolution of the Unix Time-sharing System](https://www.nokia.com/bell-labs/about/dennis-m-ritchie/hist.html), and he gives the date too: “Unix was born in 1969.”

So Unix began with somebody who wanted to pilot a spaceship.

To use another port, set `port` under `[server]` in `config.toml`. If `origin` or your reverse proxy names the port, change it there too.

## Startup cache

On supported POSIX hosts other than macOS, `pnpm start` and the local development watcher enable Node’s compile cache in `~/.cache/pilot-node` before loading the server. Pilot checks the directory ancestry and requires the cache and version directories to have mode `0700` and belong to the effective user. Existing files in each version directory must be singly linked regular files owned by the effective user, with group and other write permissions disabled. Pilot starts without the automatic cache if these checks fail or the path is unavailable.

macOS skips the automatic cache because directory modes alone cannot establish write access when extended ACLs are present. On any host, set `NODE_COMPILE_CACHE` to an operator-provisioned directory to let Node use it directly. Set `NODE_DISABLE_COMPILE_CACHE=1` to disable caching. You can delete Node’s cache while Pilot is stopped. With the supplied systemd unit, keep `/var/cache/pilot/mcp-home/`. It holds MCP programs’ own files and can contain keys.

`pnpm build` produces the server and browser bundles. Stop the host before a full rebuild because it can still request files from the previous build. For a UI-only update, rebuild [just the web client](customization.md) and reload. Keep the checkout and installed dependencies available. The server loads worker files from source. If you enable a custom host module listed in `[extensions.modules]`, Pilot runs the source server so the modules share its Pi registries.

The systemd unit sets `NODE_ENV=production` and supplies its own cache directory. With that environment, `node packages/server/src/main.ts` runs the same bundle as `pnpm start`. For development, `node packages/server/src/start.mjs` always runs the source server. [Linux deployment](deployment.md)

## Sign in with a passkey

Enable passkey mode in `config.toml`:

```toml
[server]
auth = "passkey"
origin = "http://localhost:1969"
```

Set `origin` to the HTTPS origin for remote access, such as `https://home.example.com`. Local HTTP requires the `localhost` hostname. Keep the hostname stable because it determines where your passkeys can be used. The access token is accepted only with `server.auth = "token"`, the default mode.

1. Start Pilot and open the workspace URL. Read the setup code from `data/passkeys/setup-code` on the host. The startup log prints the file path. The code expires ten minutes after startup and enrolls one passkey. Restart to generate a fresh setup code if it expired before enrollment.
2. Enter the code, name the passkey, and approve creation in your browser or password manager. Each sign-in requires user verification by the authenticator, such as a fingerprint or PIN.
3. Open **Settings → Account → Passkeys** and add a backup using a separate password manager or security key. Adding or removing a passkey requires a fresh check with an enrolled key. Pilot prevents removal of the last passkey. Removing a key ends any sessions created with it.

To recover when you lose access to every passkey, stop Pilot and start it once with `PILOT_PASSKEY_RECOVERY=1 pnpm start` (write `pnpm dev` instead of `pnpm start` if that is how you run Pilot). Open the workspace URL in a signed-out browser and choose **Recover with a code**. Read `data/passkeys/recovery-code` on the host and use it within ten minutes to enroll a new key. Successful recovery ends all existing sessions. Remove lost keys in Settings, then start Pilot normally without the recovery setting. [Recovery under systemd](deployment.md#enable-https-and-sign-in)

Keep `data/passkeys/` private and back it up with the data directory. `data/passkeys/auth.sqlite` holds credential IDs, names, public keys and counters. Browser sessions expire after 12 hours. To move to a different hostname, stop Pilot, move `data/passkeys/` to a private backup location, update `server.origin` and start Pilot to enroll a new key for that hostname.

## Connect ChatGPT

1. Unlock your Pilot workspace. Open **Settings** in the sidebar and choose **Connect ChatGPT**, or enter `/login` in the composer. Start sign-in and follow the link to OpenAI.
2. Choose your ChatGPT account and workspace and review the request to use your plan. OpenAI handles authentication and consent.
3. If the new tab says **Authentication successful**, return to Pilot. If it says **This site can’t be reached**, copy the entire address from the address bar. In the original Pilot tab, paste it into **Return link**. Pilot finishes sign-in automatically. The link contains a one-time code for that workspace. If the attempt has expired, start again and use the new link.
4. Once Pilot shows **Connected**, Pilot uses the connected model automatically in a new chat. In an existing conversation, select it in the composer.

If your personal plan supports credits, you can let Pilot keep working after your included usage runs out. In [ChatGPT usage settings](https://chatgpt.com/settings/usage), review automatic purchases first. Then allow apps to use credits and set this app’s weekly limit to 100%. The permission applies across participating apps. A lower limit keeps that app from using credits. OpenAI enforces these settings and any workspace limits. Pilot never switches to API billing on its own. [How OpenAI handles app usage and credits](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites)

The model picker includes the visible chat models that your ChatGPT account and the installed [Pi](https://github.com/earendil-works/pi) catalog both support. [OpenAI model discovery](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)

[Pi AI](https://github.com/earendil-works/pi/tree/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/ai)’s OpenAI provider runs the browser authorization flow on the Pilot host and refreshes the saved credential as needed. For a browser on that machine, OpenAI redirects to Pi’s temporary listener at `http://127.0.0.1:1455/auth/callback`. If another application already owns port 1455, finish its login or release the port and retry. [Pi AI OAuth providers](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/ai/README.md#oauth-providers)

Choose **Disconnect from Pilot** to remove the saved tokens and [end the OpenAI session](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions). If Pilot can’t confirm sign-out, remove **Starbay Pilot** from your connections in ChatGPT Settings.

Pilot remembers the connection number and account details on the host so you can sign in again. Pick a saved connection, choose **Use a different account**, or select **Forget connection** to remove a saved registration from this host. One plan is active at a time, including for routines that use ChatGPT.

Pilot sign-in controls access to your workspace. Connecting ChatGPT authorizes model requests for this single-user server. Anyone with workspace access can use the connected account’s allowance. OpenAI handles eligibility and lets you review or revoke Pilot’s access in ChatGPT settings. [Sign in with ChatGPT](https://developers.openai.com/siwc/quickstart)

## Connect Grok

Use your own account on a private, single-user Pilot server. Anyone with workspace access can use the subscription. Pi 1.12.0 describes sign-in with [SuperGrok or X Premium](https://github.com/earendil-works/pi/blob/145f6b3a1f9239e82e587ad60a17290227ae1b55/packages/coding-agent/docs/subscriptions.md#supergrok-or-x-premium). Pilot lists models from Pi’s catalog. Check with xAI which models your account can use and what charges apply.

1. Open **Settings → Account → Connect Grok**. Leave the dialog open. Keep the link and code private.
2. Follow the link to sign in to xAI. Enter the displayed code if asked and review the request. If the code expires or you decline, choose **Try again** in Pilot for a new code.
3. When Pilot shows **Connected**, choose **Done**. Click the model name in the composer and select a Grok model in **Runtime**. If you have no ChatGPT connection and no API model in `config.toml` that Pilot can use by default, [new chats start with Grok](#api-models). Otherwise your default stays the same. Existing chats and drafts keep their model.

You can keep ChatGPT connected or use a configured OpenAI API model alongside Grok. Leave `OPENAI_CUSTOM_HEADERS` unset. Pilot never falls back to `XAI_API_KEY`. Keep `xai/` models out of `runtime.api_models`.

Pi handles device sign-in and token refresh. Pilot saves the tokens in `grok-auth.json` in the host’s data directory. Keep that file and [backups](backup.md#what-the-archive-holds) private.

After a restart during sign-in, choose **Connect Grok** again. For a temporary token refresh failure, retry the reply. If Pilot requires a new sign-in, choose **Settings → Account → Manage Grok → Disconnect from Pilot**, then **Connect Grok**.

**Routines and tasks use the chat’s model**, unless you [ask for another one](using-pilot.md#replies) for a task. Switch a chat to Grok to use it for future replies, scheduled prompts and new assignments to delegated tasks. To use Grok for Telegram replies, select it in the **Telegram** chat. Automatic titles, summaries and retries can also use your plan. Check your account’s limits and permitted uses before scheduling work.

For a news report, select Grok, enter `/routines` and choose **New routine**. Enter the name and prompt. Choose **Daily** or **Weekly**, check the next run and time zone, then save. With public web access enabled, Grok can use Pilot’s search tool to send queries to Exa.

Disconnect removes the saved tokens from this host. Revoke access separately with xAI. Saved chats keep their model and routines keep their schedules. A prompt that comes due while disconnected can fail. Reconnect or switch the chat to an available model before the next run.

## OpenCode Go in chats

Select OpenCode Go in **Runtime** only for chats you start yourself. Pause the chat’s routines before switching. Choose another model for routines, delegation or automated Telegram replies.

Pilot skips automatic titles and background summaries. It can still summarize during a reply. If a restart interrupts a reply or its summary, choose **Resume response** or **Try again** in the chat.

## Configuration

Copy `config.example.toml` to `config.toml` to override the defaults. Set `PILOT_CONFIG` to select a different file. Relative paths resolve from the configuration directory. An explicitly selected missing configuration file is an error. Restart to apply changes.

Pilot starts with routines, delegation, questions, diagnostics, web artifacts, a clock, hosted web search, public URL reading and fallback search, [skills](using-pilot.md#skills), a search of your other chats, [add-ons from a chat or Settings](add-ons.md), plus coding and Bash tools that require workspace setup. Use `extensions.add` to add tools, custom modules, or MCP servers without copying that list. Use `extensions.disabled` to opt out of named defaults. A name cannot appear in both `add` and `disabled`. This mode inherits future defaults. Include each custom module and each MCP server from a file in `add`. Servers added in Settings are enabled by default.

Eclipse Notes (`eclipse`) is also enabled by default. Its HTTP API serves one notebook to all signed-in clients on the instance. It adds no model tools. Put `"eclipse"` in `extensions.disabled` and restart to disable the API. Reload the browser to hide Notes while keeping Eclipse’s welcome screen and themes. Disabling Eclipse in **Settings → Add-ons** affects only that browser. Both settings preserve `<storage.data_dir>/extensions/eclipse/notes.sqlite`.

A strict `extensions.enabled` allowlist replaces the defaults and grants only the capabilities it names. Set `enabled = []` to disable all host extensions. Include `pilot.mcp` only if signed-in users may add [MCP servers](#mcp-tools), and with them programs, in Settings. Include `pilot.add-ons` only if they may add code to Pilot itself. You cannot combine `enabled` with `add` or `disabled`, even if a list is empty. At startup, Pilot warns that a strict allowlist does not inherit future defaults.

To switch to `add` and `disabled`, compare your allowlist with the [host extension table](architecture.md#host-extensions). In the same edit, remove `enabled`, put the non-default extensions you want in `add` and list every default you want to exclude in `disabled`. Keep `enabled` if you want to approve each new capability explicitly.

Instructions load from the plain Markdown path in `[agent] instructions`. Without it, Pilot uses `agents/chat.md` beside the configuration, or else the file that comes with Pilot.

Pilot uses `pilot.workspace` when it is enabled with a dedicated `extensions.workspace_root`. Pilot with this extension enabled can list a directory, search recursively for case-sensitive literal text, and read individual UTF-8 files up to 16 KiB. Listing and search skip dotfiles, dot directories and any file the reader rejects, such as one over 16 KiB or a binary file. They report when a scan or its results were truncated. Supply a narrower relative directory to focus the scan.

`top_processes` ranks up to ten visible processes by resident memory or CPU on macOS, Linux, and Windows. `system_overview` reports physical memory, CPU count, uptime, and root volume capacity. `service_status` looks up a named launchd job on macOS or a systemd unit on Linux. `listening_port` checks one local TCP port and reports the process owners visible to the server account. It uses `lsof` on macOS, `ss` on Linux, and PowerShell on Windows. Use `service_logs` with a systemd unit on Linux or an executable name for the last five minutes of unified logs on macOS. A log can hold secrets that a service wrote to it, and what `service_logs` returns enters the model context and chat history. Pilot therefore asks for your approval before each `service_logs` call, in every chat and also in YOLO mode, and a scheduled run waits for the decision. The request always shows what it covers. On Linux it names the service, the scope and the number of lines, which default to `system` and 30. On macOS it names the executable, the five minutes and the number of lines. macOS has no scope for logs, so the request covers every process with that executable name, and Pilot refuses one that asks for a scope. The other diagnostics tools run without asking. It can read only logs that the server account can read. That includes the system journal if the account belongs to a group such as `adm` or `systemd-journal`. Put `pilot.system-diagnostics` in `extensions.disabled` to turn these tools off.

Add `"codemode"` to let Pilot combine the default diagnostics tools and filter results in sandboxed JavaScript:

```toml
[extensions]
add = ["codemode"]
```

Restart, select a tool-capable model, and ask for overall memory and the three processes using the most RAM. The direct diagnostics tools are also available. Existing conversations pick up the host’s enabled tools on the next message. Remove `"codemode"` and restart to turn it off. Pi exposes approval-gated actions, including `service_logs`, and delegation only as direct model calls. A script can search the project and read its visible files. When it asks for a hidden one that needs approval, the call fails and tells the model to call the tool directly. Await every call. Pilot cancels pending calls when the script ends. A script gets up to two minutes and 64 MiB of memory. The time it waits for a sleeping tool of an extension doesn’t count.

Pilot can search through a compatible model provider with `pilot.web-search`, which is enabled by default. Put it in `extensions.disabled` to turn hosted search off. The provider receives the queries. Compaction runs without this grant.

The independent `pilot.public-web` extension is also enabled by default. Its `read_url` tool sends public page URLs to Jina Reader for Markdown extraction. Its `search_public_web` tool sends queries to Exa and returns titles, URLs, excerpts and any publication dates Exa supplies in ISO format. Both services use keyless access and are subject to provider rate limits. These tools run outside the project, so the Docker workspace shell stays offline.

Pilot uses Jina Reader’s [`X-Assert-Status-Code` header](https://docs.jina.ai/openapi.json) to require HTTP 200 from the page. If the site returns a different status, such as 403 or 404, Reader returns HTTP 422 and Pilot marks the read as failed. This check can’t detect error pages served with HTTP 200.

Pilot can run up to three page reads and searches at once in each chat or delegated task. Each page that needs approval has its own card. When a service reports a rate limit, Pilot refuses further requests to it until its retry time, at most an hour, or for 30 seconds if it gives none.

Exa searches run without approval. [After MCP use or a search of your other chats](#trust-boundary), Pilot asks before sending Jina Reader a page address you didn’t supply. A misleading page can get the model to put private text in an address or search query. [Turn web access off](using-pilot.md#keep-a-chat-off-the-web) for sensitive work.

Both tools keep their JSON output within Pi’s 50 KiB limit. Pilot marks shortened excerpts with `truncated: true`. A page that goes on comes with `nextOffset`, and the model can fetch it again to read on from there. If the full search results exceed the limit, Pilot keeps the highest-ranked results that fit and sets the same flag on the list.

Pilot selects the search backend for each model request. When the model and request settings support hosted search, Pilot withholds Exa. A hosted search error does not resend the query to Exa. For models or settings without hosted search, Pilot offers Exa.

The model decides whether to call `read_url`. The default instructions reserve it for page content that existing results and the provider’s built-in tools cannot supply. Pilot sends a URL to Jina Reader only when the tool runs. To use Exa even on compatible models, disable `pilot.web-search`. To turn off both Exa and Jina Reader, disable `pilot.public-web`. Restart after changing the extension list.

The default `pilot.plan` extension lets the model write a plan for longer work, which the chat shows above the message box. It stores the plan with the chat and runs nothing. Put it in `extensions.disabled` to turn it off.

The default `pilot.clock` extension supplies current UTC time so Pilot can calculate date windows without relying on model knowledge.

Exa’s keyless endpoint requires a direct IPv4 connection. IPv6 and proxies can receive HTTP 403. [Exa MCP troubleshooting](https://exa.ai/docs/get-started/exa-mcp#troubleshooting)

The server listens on IPv4 or IPv6 loopback. For a public HTTPS URL, use a reverse proxy and set `server.origin` to the exact HTTPS origin. Run `pnpm build --base=/ai/` to mount the UI and API under `/ai/`, and have the proxy preserve that path. Forwarded identity and protocol headers have no role in application authentication. [Linux deployment with Caddy and systemd](deployment.md)

Enable HTTP/2 between the browser and the proxy if you open several chats in separate tabs. Each tab keeps an event stream open. With HTTP/1.1, six open chats can use all of Chrome’s connections to the site and leave other tabs waiting.

nginx limits request bodies to 1 MiB by default. Add `client_max_body_size 10m;` to the `location` that proxies Pilot so you can upload files up to Pilot’s 10 MiB limit.

For access over a tailnet, use [phone access](#open-pilot-on-your-phone). To set it up by hand, for example to sign in with a passkey, keep the loopback listener, restrict access through your tailnet policy and run Tailscale Serve on the same host. For the default port and a root build, the proxy target is `tailscale serve --bg http://127.0.0.1:1969`. Set `server.origin` to the exact HTTPS origin from Serve and restart Pilot before signing in there. [Tailscale Serve reference](https://tailscale.com/docs/reference/tailscale-cli/serve)

### API models

In **Settings → Providers**, choose **Set up OpenRouter** and enter your key. **Browse models** searches the installed Pi catalog by name or ID without contacting the provider. You can also enter one exact ID per line, such as `anthropic/claude-sonnet-4.6`. Pilot adds the provider prefix. The same controls work for Fireworks, Anthropic, Gemini, OpenCode Go and DeepSeek. Extensions manage their own credentials.

For OpenRouter, **Check account models** uses the selected key to filter the catalog and show account limits and base prices where available. This can prompt for 1Password approval. The lookup sends no chat content and leaves your selections and stored key unchanged.

Choose **Save changes** to enable the selected models in **Runtime**. New chats use the first model on the list if no other provider takes priority. **Test connection** sends a short, potentially billable prompt with no chat history, tools or files.

For [Nexus Auto](https://docs.fireworks.ai/nexus/auto), choose **Set up Fireworks**, enter your [Nexus key](https://docs.fireworks.ai/nexus/plans) and use `auto` as the model ID. For a specific Fireworks model, use its Pi ID, such as `accounts/fireworks/routers/glm-latest`. Auto can route turns to other providers enabled on your Nexus account. Check usage in Nexus because Pilot has no fixed price for Auto.

**All signed-in users share the connections and can spend their balances.** Changes apply immediately to future requests, including scheduled work. Passkey mode asks for confirmation on each change. Pilot stores keys entered here in `providers-auth.json` in the data directory, a private file (mode `0600`) without separate encryption. It never returns keys to the browser. Protect that directory and [backups](backup.md). Use HTTPS for remote access.

Settings override the server configuration per provider. **Disconnect** removes the saved key and disables its models across restarts. **Restore server settings** clears that override and uses the current server configuration. Neither action revokes a key upstream. Existing chats keep their selected model and may need a replacement before their next run.

For host-managed setup, set the key in the server environment and list full IDs under `[runtime]` in `config.toml`. For 1Password, leave the key unset and set the corresponding variable with `_REF` appended, such as `OPENROUTER_API_KEY_REF="op://Vault/OpenRouter/credential"`. Pilot runs `op read` on demand. Unattended jobs can fail if approval is required. Restart Pilot after changing server settings.

```toml
[runtime]
api_models = [
  "anthropic/claude-sonnet-4-6",
  "google/gemini-3.5-flash",
  "opencode-go/kimi-k3",
  "openrouter/anthropic/claude-sonnet-4.6",
]
```

| Provider | Server environment | Model ID |
| --- | --- | --- |
| [Anthropic API](https://platform.claude.com/docs/en/manage-claude/authentication) | `ANTHROPIC_API_KEY` | Prefix a Claude API model ID with `anthropic/`. Use a Console API key. |
| [Fireworks](https://docs.fireworks.ai/nexus/apis-and-sdks) | `FIREWORKS_API_KEY` | Use `fireworks/auto` for Nexus Auto or prefix the full Pi ID with `fireworks/`. |
| [Gemini API](https://aistudio.google.com/docs/api-key) | `GEMINI_API_KEY` | Prefix a chat model ID with `google/`. [Deep Research](https://aistudio.google.com/docs/deep-research) needs a different API. |
| [OpenCode Go](https://opencode.ai/docs/console/harnesses/pi/) | `OPENCODE_API_KEY` | Use a personal Console key on a paid Go plan and prefix the model ID with `opencode-go/`. |
| [OpenRouter](https://openrouter.ai/docs/quickstart) | `OPENROUTER_API_KEY` | Prefix the complete model slug with `openrouter/`, including its publisher. |

A missing key or unsupported model disables that connection and appears in **Settings → Providers**. A key alone never enables a model. Keep subscription tokens out of these settings.

Use [OpenCode Go](https://opencode.ai/docs/console/go/) only with your own account in [chats you start yourself](#opencode-go-in-chats). Choose **Check usage** in **Runtime** for [plan limits and local reset times](https://opencode.ai/docs/console/go/#usage). Turn off **Use balance** in OpenCode Console to prevent charges beyond your allowance.

Pilot uses a Gemini API key. Google limits [direct AI Ultra sign-in](https://aistudio.google.com/docs/google-ai-plan-in-other-apps) to listed apps. Pilot does not run the separate [Antigravity agent](https://antigravity.google/terms/) or accept its credentials.

Follow the [Gemini API terms](https://aistudio.google.com/docs/terms) for adult professional or business use in supported regions. Serving users in the EEA, Switzerland or the UK requires paid services. Keep sensitive, personal and confidential data out of unpaid requests.

For API-key access with OpenAI Platform billing, set `runtime.openai_model` to its Pi AI catalog ID and restart. Supply `OPENAI_API_KEY` on the host or enter a key in **Settings → Providers**. The browser lists the configured model in place of ChatGPT models. While `runtime.openai_model` is set, ChatGPT sign-in is unavailable and a saved connection goes unused. Keep secrets out of instruction files and TOML.

To use DeepSeek, set `deepseek_model = "deepseek-flash"` under `[runtime]` and supply `DEEPSEEK_API_KEY` in the host process environment. After restarting, select DeepSeek in the composer. This configuration works alongside ChatGPT sign-in or an OpenAI API-key model. DeepSeek Flash supports hosted web search through Pi’s Chat Completions adapter. Pilot also accepts `deepseek-v4-pro` for chat, with hosted search disabled on that model. [DeepSeek web tools](https://api-docs.deepseek.com/guides/web_tools/)

Without an explicit `agent.model`, Pilot starts new chats with the connected ChatGPT model, then the configured OpenAI or DeepSeek model, then the first available non-Go entry in `api_models`, then a connected Grok subscription. Without any of these, Pilot checks providers configured in **Settings → Providers**, then [OpenAI-compatible servers](#openai-compatible-servers), then [model provider extensions](#model-provider-extensions). It uses the first model of the first eligible provider in registration order. The alphabetical order in Settings only affects the display. OpenCode Go is never the automatic default, because it can’t answer Telegram messages or run schedules. Local echo is the default only when nothing else is available. Changing the default leaves existing chats and populated drafts on their selected models. Choose a replacement in Runtime if a model becomes unavailable. When an existing chat would move to a different remote destination, confirm the switch. Its next request can include earlier messages, files and tool results. Choosing Local echo keeps subsequent replies on the host.

### OpenAI-compatible servers

For a server that accepts Chat Completions, add a provider to `config.toml` and restart Pilot. Use a unique provider ID and the model ID expected by the server.

```toml
[[runtime.providers]]
id = "lab"
name = "Lab gateway"
base_url = "https://models.example.com/v1"
api_key_env = "LAB_API_KEY"
models = [{ id = "lab/chat", name = "Lab chat", contextWindow = 128000, maxTokens = 8192 }]
```

Pilot appends `/chat/completions` to the base URL. Use HTTPS or a loopback HTTP address. Set the key in the named environment variable on the Pilot host. Omit `api_key_env` for a server that accepts requests without a key. Pilot sends no Authorization header in that case.

Choose **Settings → Providers → Details** to test the connection. The configured models appear in **Runtime**. Change the endpoint, key source and model list on the host. Use a new provider ID when changing destinations so previous chats keep their original routing.

### Model provider extensions

A trusted [host module](#custom-tool-extensions) can supply a `providers` array on its own or alongside tools and prompt sections. Enable the module and restart Pilot. Its models appear under **Runtime → Model**. Only install code you trust with the full conversation, including tool output. Turning web access off still sends the conversation to its model provider.

For example, save this as `gateway.mjs` beside your configuration. Replace the example URL and model ID with your gateway's Chat Completions endpoint and model ID.

```js
export default {
  name: 'gateway',
  providers: [{
    id: 'team', name: 'Team gateway', api: 'openai-completions',
    models: [{ id: 'lab/chat', name: 'Team chat', contextWindow: 128000, maxTokens: 8192 }],
    async request(init, send) {
      const key = process.env.TEAM_API_KEY?.trim();
      if (!key) return new Response(null, { status: 401 });
      const headers = new Headers(init.headers);
      headers.set('Authorization', 'Bearer ' + key);
      return send('https://models.example.com/v1/chat/completions', { ...init, headers });
    }
  }]
};
```

Merge these settings into the corresponding tables in `config.toml`. With a strict `extensions.enabled` list, include `gateway` there instead of setting `add`.

```toml
[extensions]
add = ["gateway"]

[extensions.modules]
gateway = "./gateway.mjs"

[agent]
# Optional default for new chats, including chats started outside the browser.
# model = "team/lab/chat"
```

- Provider IDs must be unique across enabled modules and cannot replace built-in providers. Use lowercase letters, digits, periods, underscores and hyphens, starting with a letter. Each model needs a unique ID within its provider. Pilot saves `provider/model` and sends the complete model ID after the first slash upstream. Keep the combined ID within 160 characters.
- Set `destination` to the same lowercase slug for routes within one module that share a data destination. Pilot skips the provider-change prompt between those routes. Set `credential: '1password'` to label the credential source and `mayRequireApproval: true` to warn about unattended runs.
- Give each route an optional `quality` label such as `'Fast'`. Routes with the same destination and model ID share a **Model** entry in Runtime. **Quality** selects the route. Give the models the same display name and list the default route first. Saved model IDs remain distinct.
- Set `billing` to `'company'` or `'variable'` to explain usage without a fixed price. Pilot retains reported charges.
- The module owns endpoint selection and authentication. Pilot calls `request(init, send)` for each generation, including summaries and automatic titles. It supplies a POST with a JSON string body, content headers, cancellation signal and `redirect: 'error'`. Use the supplied fetch function `send(url, init)` so Pilot observes the gateway’s retry delay. Return a standard `Response` with a streaming Chat Completions body. Keep credentials out of metadata, error messages and responses. For a local failure, return a synthetic response with an `X-Pilot-Failure` header of `credential_unavailable` or `credential_cli_missing` (401), or `service_discovery` (503).
- Models default to text input and zero estimated cost. Set `supportsImages: true` for image input and `cost` for Pi's per-million-token rates. Set `reasoning: true` to expose thinking levels. Pi's `thinkingLevelMap` maps levels to provider values, hides levels set to `null`, and requires explicit entries for `xhigh` and `max`. An optional `defaultThinkingLevel` applies when no compatible level was chosen. Explicit **Auto** delegates to Pi.
- Set model `compat` for Pi's OpenAI Chat Completions compatibility options. For token-based reasoning, the provider can set `thinkingBudgets` with `minimal`, `low`, `medium` and `high` token counts. Pi uses the high budget for higher levels too. [Provider schema and adapter](../packages/server/src/model-provider.ts)

New chats start with an extension’s first model only when [no other model is set up](#api-models). To prefer it, set `agent.model`. An explicit `agent.model` must resolve at startup and must allow background work. Before disabling its module, remove that default and move scheduled chats to another model. Existing chats retain their saved model selection until you change it.

### Parallel delegation

`pilot.delegate` is enabled by default. Put it in `extensions.disabled` to turn delegation off. Each `delegate({task})` call starts a durable child agent and immediately returns its ID. The parent can continue its work and launch other independent tasks. Research and writing tasks need no development workspace.

Children receive the explicit assignment rather than the parent transcript. They inherit the model, thinking level, workspace binding and applicable approval mode. A routine passes on its saved workspace. Children cannot schedule routines or ask the user questions. Give each child enough context, clear constraints, and an expected result. Avoid overlapping writes in their shared workspace. Delegation is one level deep, with bounded active tasks.

Use `delegation_status({id})` to inspect progress, `wait_delegate({id,seconds?})` to collect a result, `continue_delegate({id,task})` for a follow-up, and `cancel_delegate({id})` to cancel. Waiting parks durably and completion wakes it promptly. A timed wait or **Stop response** leaves the child running. After a stop, the parent shows counts of delegated tasks still running, waiting for approval or stopping. Choose **Cancel** on a task to stop that assignment. Neither control undoes completed actions or stops detached jobs. The UI lists task states, transcripts, artifacts, approvals, and cancellation controls in the parent chat. Child tasks have independent `runtime.worker_timeout_ms` and `runtime.worker_max_turns` budgets. Restart recovery reuses saved children and submission IDs.

## Web artifacts

Pilot can publish a self-contained HTML document up to 64 KiB. Ask for a widget or interactive demo using a tool-capable model. Select **Open preview** to run its inline JavaScript and CSS in a sandboxed iframe with an opaque origin. **Download HTML** saves the original source under the artifact's title, with an ASCII fallback name for browsers that need one. Asking for a revision publishes a new version with a reference to the previous artifact.

The preview has no storage (localStorage, sessionStorage, IndexedDB, cookies) and no top-level navigation or popups, and its Content Security Policy blocks fetch, XHR, WebSocket, beacons and external subresources. Inline scripts and styles, eval, WebAssembly, forms handled in JavaScript, alert/confirm/prompt, `data:` or `blob:` images and media, and `blob:` workers work. The preview card warns about WebRTC before loading the frame. Opening downloaded HTML separately runs it outside this policy. The policy cannot stop WebRTC, so a preview's scripts can still open STUN or TURN connections to any host. Such a connection can carry data from the artifact, or text typed into the preview, and reveals the browser's IP address to that host.

A delegated specialist's artifacts appear with its result in the parent conversation. Every conversation in that delegation tree, the top-level chat and the specialists it delegated to, can read and revise them. Other conversations get not found.

`pilot.web-artifacts` is on by default for local and remote origins. Put it in `extensions.disabled` to turn its tools off. Saved conversations gain the tools on their next message after restart. Published versions are entries in `durable.sqlite` and are included in a quiesced backup.

## Project tools and shells

With `pilot.coding` enabled, Pilot sends the model the selected project’s top-level `AGENTS.md` with each new message or delegated assignment. If it’s missing, Pilot looks for `CLAUDE.md`. The file must pass the same checks as a text read. Pilot labels it as project guidance, includes up to 8 KiB and tells the model when there is more to read. Changes take effect on the next message. The model still checks for instructions closer to the files it edits. Project text grants no approvals.

With `pilot.skills` enabled as well, the same message lists the [skills of the project](using-pilot.md#skills-in-a-project) in `.agents/skills` and `.claude/skills`, with up to 500 characters of each description. Pilot finds them during the lookup for `AGENTS.md`, so they need no extra process or SSH connection. To leave them out, put `pilot.skills` in `extensions.disabled`, which also turns off your own skills.

With `pilot.coding` enabled for a workspace, Pilot can attach an existing project file with `publish_file({path})`. **Download file** saves the exact bytes and filename captured at publication. Pass the earlier file’s artifact ID in `revises` to show **Download updated file** for a correction. Each version stays available after edits or deletion of the workspace copy. The project file limit is 512 KiB.

Enable **This machine** or **SSH machine** in **Settings → Workspace** to install dependencies and run detached services across chats. In passkey mode, turning on **This machine** needs your passkey. Settings shows the account and folder for each location. On this machine, Bash runs as the Pilot service user and can read that account’s files, including its chat database, saved model login, API keys and tokens. Local shell approvals and the YOLO setting explain this access. Foreground commands and background jobs inherit only [selected environment variables](deployment.md#run-projects-on-the-pilot-host). Set other build variables in the project or command. An SSH workspace runs under the configured development account. The first send in a new chat binds its location and project. Its workers inherit both. The **Docker** option runs each shell command in a fresh container with network access disabled. Project files persist on a volume. [Workspace deployment](deployment.md#configure-a-developer-workspace)

Use the workspace button beside the chat title to change locations in an idle chat. Choose an enabled location or **No workspace**, review the destination and click **Switch workspace**. Wait for running replies and delegated tasks to finish or stop them first. Switching clears YOLO and the option to resume an interrupted reply. Send a new message to continue. Files stay on the original machine or Docker volume. Background jobs keep running there.

Choose **Show sidebar** at the right end of the chat header or enter `/changes`. Open a file to see the old and new line numbers and up to three lines of context on each side of a change.

On **This machine**, the panel opens on **In this chat** by default. It compares the current files with the project just before the first edit, write or command in this chat, whoever made the changes since. If Pilot could not save a copy then, it starts at the next reply with one. It starts again when you switch the chat to another project.

**Last reply** compares the project from just before the latest reply first ran an edit, write or command with the project at the end of that reply. Steering, answers to Pilot's questions and **Resume** belong to the same reply, and so do its delegated tasks. The panel compares with the current files while a reply runs, if a delegated task goes on to change files after it, and if Pilot stopped before it could save the end. Changes by other tools, such as MCP servers, count only between those two points.

**Since last commit** compares the working files with the last Git commit, including staged and unstaged edits and new files outside the project's ignore rules. It includes work from other chats and people who share the project. Docker and SSH offer only this view.

Pilot keeps both snapshots of the latest reply of each chat, and those of its first reply that changed files, in `changes/` in its data directory. They hold a copy of each file that differs from the Git objects of the project, including new files. The project's history, staging area and object store stay as they are. Pilot skips the same files as above and mentions it when one of them changed. The first change of a reply waits for the snapshot, which takes up to half a second in a project with 30,000 files. Pilot takes none if more than 5,000 files or 64 MiB differ from Git, if a merge has conflicts, or if it takes longer than ten seconds. The tool still runs, and the panel says that there is no copy.

**Undo** under **Last reply** writes each file that the reply edited or deleted back from the first snapshot, and deletes the files it added along with folders that are then empty. Each file moves into place in one step and keeps its permissions. If the reply switched the executable bit, that goes back too. The staging area and history stay as they are. Pilot prepares every file first, so a failure at that point changes nothing.

A file stays as it is, and Pilot names it, if it is not exactly as the reply left it, if it has a Git `filter` attribute such as Git LFS, or if its line endings are mixed in a way Git does not record. Where Git attributes normalize line endings, Pilot goes by the file on disk. A deleted file comes back with the endings that Git would write, and a later edit that changes only line endings does not count as a change. Skipped files keep the reply's changes, and Pilot says so if the reply may have changed any.

After an undo, **Last reply** shows only what is left, so a second **Undo** never touches what you have edited since in a file that is already back. Pilot takes no new message in the chat until the undo is done. It then adds an entry that shows the result and tells the model which files went back. If the undo is interrupted, the entry says that some files may be back, and **Undo** can finish the rest.

Opening the sidebar on another tab checks only whether the project has a `.git`. While **Changes** is open, Pilot reads them again after edits, writes, commands and completed replies. It makes one request at a time, at most once every two seconds. Use **Refresh changes** for work done elsewhere. **Review** adds an editable request after any text you've typed. Opening the panel sends nothing to the model. The request includes no file names or code from the list.

The project root needs a Git checkout with a commit, and Git on that machine. A linked worktree works if its repository is on the same machine and links back to the same folder. Pilot skips hidden paths, links and submodules. It shows up to 40 files and 128 KiB of changes, with a notice when it cuts the list short. Binary files have no text preview. Pilot ignores Git configuration and external filters, so the result can differ from a command in your shell. A command can hide an edit from Git with `git update-index --skip-worktree`, so this view cannot prove what a command did.

On **This machine**, ask Pilot to run a build or test in the background and give you its job ID. `bash_background` starts an approved command and returns immediately. In any chat on the same project, ask to list recent jobs, check a job's status and latest output, wait for it to end, or stop it. A wait takes up to four minutes at a time and does not count toward the time limit of the reply. Starting and stopping use the chat's workspace approvals. When the model needs the result, it can start a job with `wake`. Pilot then [continues the chat](using-pilot.md#long-builds-and-tests) when the job ends. Jobs have a one-hour lifetime by default and keep their last 16 KiB of output. Check the job ID for the exit code and whether the output was truncated. If a stop request is still pending, check the same ID for the final result. Restarting only the Pilot process leaves the job running. If the machine or its service manager terminates the job supervisor, Pilot reports the job as interrupted or lost and keeps the latest saved output. The supplied systemd unit stops its entire control group on a service restart. Disabling the local workspace blocks further job calls until it is enabled again. Use the account's service manager for services that need to survive a machine reboot. [systemd service shutdown](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html#KillMode=)

Project files are opt-in. Add `pilot.project-read` to `extensions.add`, put `pilot.coding` in `extensions.disabled` to avoid conflicting readers, and set `extensions.coding_root` to the host project you want Pilot to inspect. Choose a dedicated, visible directory for the files the model may read. Hidden entries are excluded except for `.gitignore`. Keep that directory under operator control. This extension reads the configured host directory. The host rejects enabling it alongside `pilot.coding`, because both define `read` and the [search tools](#project-tools-and-shells).

The Docker workspace uses the default `pilot.coding` and `pilot.bash` extensions. Configure its backend without setting an extension list, then enable Docker in Settings. A strict `extensions.enabled` allowlist must include the project tools you want. Use a trusted Linux image on the selected engine with Node.js, `/bin/bash`, GNU `/usr/bin/timeout`, and the tools you plan to run. A plain local Docker volume writable by container UID/GID `1000:1000` provides a persistent workspace. It can be empty at setup. [Create a writable workspace and verify it from chat](deployment.md#configure-a-developer-workspace)

```toml
[extensions.project_shell]
image = "node:22-bookworm"
volume = "pilot-project"
allow_git_clone = true
```

Pilot runs the `docker` CLI as its service account, with the server's environment, so a variable such as `DOCKER_HOST` selects the engine. The account needs access to that engine, and on a rootful engine that access is equivalent to root: Pilot and every in-process host module could start a privileged container that controls the host. Use rootless Docker for the service account, or a dedicated engine or VM that holds only the project. [Docker rootless mode](https://docs.docker.com/engine/security/rootless/) · [Docker daemon attack surface](https://docs.docker.com/engine/security/#docker-daemon-attack-surface)

Restart after editing TOML. Enable **Docker** in Settings and select it in a new chat. Enabling the location checks the engine, volume and image. The first call cleans up containers from interrupted calls. If a probe fails, Settings shows the reason and lets you retry. Pilot pins the image ID and the volume’s identity. After rebuilding the image or recreating the volume, reopen the location and start a new chat.

The default extension list makes `pilot.bash` and `pilot.coding` available for opt-in. `extensions.disabled` can remove either capability before Settings grants access. If both are absent, Pilot ignores the Docker backend and logs a warning.

Each Docker shell command or file operation runs in a fresh container labeled `pilot.project=<volume>`, with a read-only root filesystem, no network, the project volume mounted at `/workspace`, at most 2 CPUs or the engine's CPU count if lower, 1 GiB of memory, 128 processes, and a 256 MiB `/tmp`. Calls for the project run one at a time across all conversations, in the order they arrive. A queued call waits for its turn, and **Stop response** cancels it.

| What you want to do | How to do it from Pilot |
| --- | --- |
| Find a package or read its documentation | Enable hosted search or the public-web tools. These return information to the chat. [Web access configuration](#configuration) |
| Check out a repository in `/workspace` | Enable `allow_git_clone` and ask Pilot to clone the repository URL into a new folder. |
| Install dependencies from a package registry | Start a **This machine** or **SSH machine** chat and check out the project there. To build in the Docker workspace, supply the dependencies in the image or project volume ahead of time. |

`allow_git_clone` defaults to `false`. Set it to `true` with `pilot.bash` to let Pilot clone a user-selected repository from chat. `git_clone` takes an HTTP(S) clone URL accessible without credentials, in plain ASCII, and the name of a new folder under `/workspace`. Write an internationalized host in its `xn--` form, so that the approval card shows the host that Git contacts. It runs under the workspace approval policy. A separate networked Git process mounts only a fresh volume subdirectory. An offline operation publishes the finished checkout. Existing destinations are preserved. The image needs Git and the Docker CLI and engine need volume-subpath support (26 or newer). Changing the clone setting invalidates the previous workspace approval scope. [Deployment and chat verification](deployment.md#configure-a-developer-workspace)

Docker's local volume driver sets no size limit, so files that the project's commands write, such as dependencies, build output, or a runaway log, can grow until they fill the filesystem that holds the engine's data root. That is `/var/lib/docker` by default, or `~/.local/share/docker` for rootless Docker, and it is often the same disk as Pilot's data directory. On a full disk SQLite cannot commit, and a failed commit makes Pilot exit with a failure status. The supplied systemd unit restarts it. Free disk space before retrying. Set the engine's `data-root` to a dedicated filesystem, or give it a filesystem quota, and monitor its free space, for example with `df -h` and `docker system df -v`. [Docker daemon configuration](https://docs.docker.com/engine/daemon/)

For `read`, `edit`, `write` and `publish_file`, end the path with a filename and omit any `~/` prefix. `read` returns text, up to 2,000 lines or 50 KiB per call with a note on how to continue with `offset`, or a supported image. An offset past the end of the file is an error. `write` creates or replaces a UTF-8 text file. `edit` requires each match to occur exactly once in the original file. Overlapping changes, mixed line endings and standalone carriage returns fail the entire batch. Edits preserve the UTF-8 byte order mark and the file’s LF or CRLF line endings.

`grep` searches the lines of project files with a JavaScript regular expression, `find` finds files by name, and `ls` lists a directory. In `grep`, set `context_lines` to show up to 10 lines before and after each match, or set `files_with_matches` to `true` to list each matching path once. These tools need only Node on the machine that has the files. In a directory, `find` and `grep` skip hidden files, what `.gitignore` and `.ignore` files exclude, and links. `grep` also skips binary files and files over 2 MiB. Name an ignored file or directory to search it, or a larger file up to 16 MiB. A search says when it could not read something. A search returns at most 200 lines, 50 for each file, and stops after 10 seconds with what it has found.

`read`, `edit` and `write` accept files up to 512 KiB. File tools refuse paths inside `.git` and never follow symbolic links. `ls` can show several hard links to one file, but file tools refuse its contents. `edit` and `write` also refuse a file that Pilot may not write, such as a read-only one. Bash also handles larger files and the project's normal build commands. A `working_dir` must already exist in the project, or the call fails with “No such project directory” and creates nothing. Errors from Docker or the file tools include the engine's or the container's message.

File publishing, edits, writes, Bash calls, clones, and stopping jobs wait for approval by default. So do `read`, `grep`, `find` and `ls` when a part of the path inside the project starts with a dot, such as `.env` or `.ssh/config`, or when the path leads out of the project on **This machine**. The file and search tools take an absolute path there. They refuse Pilot’s data directory, `.git` folders and symbolic links, for which they name the real path. In Docker and on an SSH machine, they refuse every path outside the project. The same applies to `working_dir` for commands. Other reads and searches and `background_jobs` are available without approval. So are reads and searches in `.agents/skills` and `.claude/skills` at the top of the project, except for hidden names inside them. `ls` shows the names of hidden entries, and a recursive search skips them. Naming a visible file directly bypasses Git ignore rules without asking. Keep credentials in hidden files or outside the project. Review the proposed arguments in the transcript and choose **Approve** or **Deny**. Characters in the arguments that have no visible shape or change the text direction, such as bidirectional controls, zero-width characters, fillers, and non-ASCII spaces, appear as `\uXXXX` escapes, and the card warns when it shows any. Standard emoji stay as they are. A delegated specialist's request also appears in the parent chat, and the specialist's transcript row reads “waiting for approval”. A decision applies only to the request on the card you used. If the call has asked again since, for example after you approved a request to an MCP server that has moved, Pilot refuses the decision with “This workspace request changed. Review the current request.” and the transcript shows the current request.

A request waits until you decide or cancel its run. The wait pauses that conversation’s clock. A top-level chat waiting for approval or a delegated result releases its run slot. A child keeps its slot. Use **Stop response** for a top-level request or **Cancel** for a child. On an outdated card, **Deny** ends the call. **Approve** checks the current rules. A missing project tool or mismatched project makes the call fail. While an [MCP tool](#mcp-tools) is missing, Pilot refuses **Approve** and the call keeps waiting. A changed one asks again.

An approved `write` replaces only the file that was there when Pilot asked. If the file has changed since, or a new one has taken its place, the write fails without touching it, and the model can read the file and ask again. This also holds when Pilot restarts in between. `edit` checks its replacements against the current file.

Enable **Start new chats in YOLO mode** in **Settings → Workspace** to approve these actions automatically in new chats with workspace access. YOLO covers the project workspace and, on **This machine**, paths outside the project that the file tools are given. [MCP](#mcp-tools) and [routine](#routines) approval rules still apply. Searches of other chats and [reads of service logs](#configuration) always ask. **Runtime → Workspace approvals** lets you choose the approval mode for an individual chat. The composer shows a **YOLO** badge while it applies. Eligible specialists inherit the chat’s grant. Pilot follows the `AGENTS.md` or `CLAUDE.md` of a project and its skills, so keep YOLO and [web access](using-pilot.md#keep-a-chat-off-the-web) off where you don’t trust its files. Replacing its project, for example by rebuilding its Docker image or recreating its volume, requires a fresh opt-in.

Each command gets a fresh Bash shell with no interactive input. Pilot streams combined stdout and stderr and reports the exit code. If SSH drops during a command or file change, check the project before retrying. The change may have taken effect. Live output keeps the last 50 KiB or 2,000 lines, whichever limit is reached first. When Bash exits, the chat keeps the complete output if it fits. For larger logs the chat shows both ends, up to 4 KiB or 200 lines at the start and 12 KiB or 1,000 lines at the end, so the first error and final summary can both reach the model. Bash commands, including Git commands, default to a 60-second timeout and can request up to 3,600 seconds. The networked Git clone has a 3,600-second timeout and streams Git’s progress. While a command runs, it keeps its concurrency slot and uses its own time allowance. The affected conversation then continues with its remaining response time. Waiting in the project queue counts toward the response deadline. Pilot detects a timeout from the elapsed time, so a command that exits with code 124 on its own reports that exit code. **Stop response** interrupts the command and keeps its recorded output. A call that does not stop within 10 seconds is reported as an error, and the chat goes on without it. Pi reports an interrupted command after a server restart, with any retained output.

With a project selected, each reply and delegated assignment gets 200 turns and 40 minutes by default. You can override these [run limits](architecture.md#run-limits-and-deadlines) separately for chats and delegated tasks. Changes apply when the next run starts, including in saved chats. A [job](using-pilot.md#jobs) has a time limit of its own.

If the response deadline arrives while Pilot is already streaming reply text, the run gets one finishing window equal to the configured response timeout, capped at 90 seconds. As a tool-using run approaches its turn limit, Pilot prompts the model to publish requested work while tools are still available and reserves a final reply for the outcome and remaining checks. After this reply, a turn-limit failure, a timeout, a provider failure, or **Stop response**, choose **Resume response** to continue in the same chat with a fresh budget. If the run failed without text or a tool result, the button reads **Try again**. Pilot gives the model its previous tool results and the end of the interrupted reply.

Pilot retries transient failures for about a minute within the response deadline, unless it has already seen reply text, a search or a citation. Partial summary text does not stop retries. A requested wait over 60 seconds ends retries. Exhausted quotas, invalid credentials and rejected requests fail at once. Unless the turn was reserved for the final answer, Pilot can ask once more after an empty reply or a cut-off tool call. A routine or delegated task that still has no final text counts as failed. The existing workspace approval policy applies to any new command.

### Commit and push

**Changes** can [commit and push](using-pilot.md#work-in-a-project) on **This machine** and an **SSH machine**. A draft, a commit and a push use the Git configuration of the account that runs the project’s commands and of the repository, with its filters and hooks. Each may take up to five minutes. A commit takes the whole of each chosen file. Up to 500 files are on offer at once.

Pilot reads the list of files and the state of the branch by itself while **Changes** is open. That runs no filters, hooks, file system monitor or other command from a Git configuration. Git LFS and similar filters are left out too, so a file they manage can be on the list although its content is the same. Uncommitted edits inside a submodule don’t show.

A file that Git no longer tracks, such as after `git rm --cached .env`, is committed as deleted and stays on disk. Its content goes neither into the commit nor to the model. If a commit is refused or interrupted, what you had staged stays as it was. Pilot doesn’t commit while `.git/index.lock` exists. Delete that file only if no Git command is running.

To push, Git uses the saved credentials and the SSH configuration of that account. It can’t ask for a password, and it doesn’t get `SSH_AUTH_SOCK`. To use an SSH agent, name its socket with `IdentityAgent` in `~/.ssh/config`. The agent may then ask for approval on that machine. On a server, a deploy key or a credential helper does the job. Commits signed with an SSH key need the key file or an agent that works without `SSH_AUTH_SOCK`.

Pilot pushes to `branch.<name>.pushRemote`, `remote.pushDefault` or the remote that the branch follows, in that order, and otherwise to `origin`. The link to a pull request appears once the branch there is ahead of the remote’s default branch, for `github.com`, `codeberg.org` and hosts whose name starts with `github.` or `gitlab.`. It goes by what Git last saw there. Run `git fetch` to bring that up to date.

**Draft message** sends the chat’s model up to 60,000 bytes of the changes in the chosen files, only the names of deleted ones, the last 12 commit subjects, the project’s `AGENTS.md` or `CLAUDE.md` and the latest messages of the chat.

## MCP tools

Open **Settings → MCP → Add a server**. Paste a URL, command, JSON or a `claude mcp add` or `codex mcp add` line. For Airtable, Cloudflare, Linear, Miro, Netlify, Notion, PostHog, Sentry, Stripe and Supabase, type the name and Pilot fills in the address from the service’s documentation. Check the command or address before choosing **Add server**. Pilot starts enabled programs to list their tools, even before a chat uses them. References like `${NAME}` or `--bearer-token-env-var NAME` can give the server a secret from Pilot’s environment. Use only trusted packages pinned to an exact version. If a tool list or an answer repeats a key Pilot recognizes from the entry, Pilot refuses it. A disguised key can still get through.

Expand a server to see which tools ask first. With **Ask before changes** on (the default), only tools marked read-only (`readOnlyHint: true`) and [Logbook notes you allow](#connect-logbook) run without asking. Pilot trusts the server’s label. This applies to routines and delegated tasks too, even in YOLO mode. With approvals off, a misleading page could prompt the model to publish a post without asking.

Check the arguments and, for a web server, the address on the approval card. If the connection or tool definition changes while you decide, Pilot asks again if the tool is still available. This can also happen on upgrade from 0.5.0 or earlier. If the server or tool has a hyphen in its name, an upgrade from 0.5.1 or earlier renames the tool. Deny a call that still waits under the old name and ask for it again.

In passkey mode, confirm each addition, replacement and sign-in with your passkey. You also need it to turn a server back on, turn approvals off or keep the server in chats without web access. Settings changes need no restart. **Turn off** keeps the entry and credentials. **Remove** also deletes a program’s home. To hide the tab and ignore all Settings entries, disable `pilot.mcp` in TOML and restart.

### What a program can reach

A program runs as Pilot’s system user, even when the chat uses SSH or Docker. On Linux x64 or arm64 with Landlock and a system call filter (Linux 6.2 or newer and `setpriv` from util-linux 2.41 or newer), Pilot limits the program and its children. **Without this protection**, including on macOS, the program can read everything Pilot can. Settings warns you beside the server.

With the protection in place, the program has its own writable home. It can read system folders such as `/usr`, `/etc` and `/opt` and normally the folder of its command. Pilot keeps its own files private except for the Discourse program’s own profile. Unix sockets are blocked, so a server that starts with `docker run` won’t work.

An existing directory named as `cwd` or as an absolute path in the arguments can give the program **read and write access** there. Give it only the directory it needs. A program that can edit your shell’s startup files can get out.

It can still reach the network, including local services. It can see running processes and their arguments, stop Pilot or change file permissions.

To keep a database or memory file after **Remove**, create a dedicated directory, set `cwd` to its absolute path and tell the program to save the file there. A file path in `args` or `env` alone grants no access to the directory.

For Playwright MCP and Chrome DevTools MCP, **Ready** means Pilot got the tool list. The first browser call still needs a browser installed on Pilot’s machine. Without a display, add `--headless` to `args`. If Chromium reports “No usable sandbox”, check that the service user can run Chrome with its sandbox enabled. Pilot’s file restrictions don’t replace the browser’s sandbox.

### Connect a Discourse forum

In **Settings → Add-ons**, turn on **Discourse**. It is off by default, and its switch is for this browser. It shows or hides the button immediately. You can still finish signing in, use a connected forum and change its access on any device.

Open **MCP → Discourse**. Paste the forum address or a link to a topic or post. This connects the whole forum. The forum sees Pilot’s queries and your model provider sees the results.

Choose **Connect**. If you see **Open** instead of **Continue to**, read the [program warning](#the-discourse-program) first. Otherwise, check the address on **Continue to** and follow the link. Review the permissions before choosing **Authorize**. Back in Settings, look for **Ready** beside `discourse`. If sign-in stops, expand the entry and choose **Sign in**. Starting over with **Connect** reuses an unfinished connection with your latest choices.

If you’ve already connected that forum, Pilot shows the server name and offers **Add another connection** for a second account. This creates a separate entry such as `discourse-2`. If you authorize the same account with the same client ID, Discourse revokes the earlier tokens as soon as you approve.

If Pilot asks for a client ID, a forum admin can open `/admin/config/mcp/clients/new` and choose **Custom → Set up**. Enter a name and an ID, paste the exact callback address Pilot shows into **Redirect URIs**, then choose **Add client**. Enter that same ID in Pilot.

- **Read only** is the default. Pilot requests access to topics, posts, profiles, groups, calendars and documentation indexes.
- **Let Pilot write posts** also allows posts, reactions, marking solutions and voting.
- **Let Pilot manage the forum** requires writing. It adds profile edits, moderation, users, groups, settings, categories, tags, documentation indexes, themes, webhooks, reports, source code and Data Explorer.

On the forum’s own server, **Include private messages, drafts and chat** is off by default at every level. Select it to let Pilot read them and, if you allow writing, write them too. Signing in again keeps this choice.

New forums give only admins MCP access by default. If Discourse says “That page is private” or grants fewer permissions than you requested, ask an admin to check your group at `/admin/config/mcp/access` on the forum. Settings shows the access you requested. Expand the entry to check which tools you got.

On a forum you connected in Settings, **Change access** removes the connection before you choose permissions and sign in again. Canceling leaves it disconnected. For an entry from [your own file](#configure-servers-in-a-file), edit the file, restart and sign in again.

By default, Discourse ends an MCP sign-in after 30 days or when your account loses access. When renewal fails, look for **Sign-in needed**. A routine can finish with a reply saying the forum was unavailable. Pilot won’t rerun it when access returns. Ask for the missing period in chat.

#### The Discourse program

If the forum has no MCP server, Pilot offers to run `npx -y @discourse/mcp@0.4.1`. **Even the read-only key covers everything you can read**, including private messages, drafts, chat and any admin pages you can see. Allowing writing grants everything your account can do, even with management unchecked. For narrower access, ask an admin to enable the forum’s own server at `/admin/config/mcp/settings`.

Choose **Open** and approve on the forum. Enter the short code there if asked. On older forums, paste the encrypted answer into **Answer from the forum** in Pilot and choose **Finish**. If sign-in expires, choose **Start again**.

**Remove** requests revocation and deletes the profile. If the forum doesn’t confirm, revoke the key in your forum preferences.

To update the program, or if npm no longer has this version, stop Pilot and change only `0.4.1` in the entry’s `args` in the data directory’s `mcp.json` to a [published version](https://www.npmjs.com/package/@discourse/mcp?activeTab=versions). Keep the arguments in order and keys out of them. Restart Pilot to use the new version with the same sign-in.

### Sign in to a web server

For **Sign-in needed**, expand the server, choose **Sign in** and finish in the same browser within ten minutes. Check the host and any permissions listed before you leave. Approve access there to return to Settings. Pilot renews access when it can. If the server refuses, sign in again. Pilot then asks the service to revoke the access it had before, unless the service may count both as one. **Remove** deletes the saved credentials and requests revocation when the service offers it on the sign-in host. If Pilot can’t confirm revocation, revoke access in your account settings on the service.

Use HTTPS for sign-in, or HTTP on `localhost`, `127.0.0.1` or `[::1]`. If the service uses another host for sign-in, check its address with the service before you confirm or enter it. The server you added gets the access you approve there. Registration, authorization and token exchange must use the same origin. Use an access token in an `Authorization` header if it offers one. If the service needs you to register a client, copy Pilot’s callback address into the registration, then give Pilot the client ID and any required secret. Behind a tunnel, set `server.origin` to the public address. Pilot includes the build’s base path in the callback.

### Configure servers in a file

Settings saves entries in the private data directory’s `mcp.json`. If your `mcp.config` already points there, stop Pilot, move your file outside the data directory and update the path before adding servers in Settings. To manage servers yourself, keep the file beside `config.toml`. Set `config = "mcp.json"` under `[mcp]`, add `"mcp.forum"` and `"mcp.docs"` to `extensions.add` (or the strict `extensions.enabled` list), and restart Pilot. Use unique names across both files. Only selected entries in your file run. Keep `pilot.mcp` enabled to sign in through Settings. Edit these entries in the file.

```json
{
  "mcpServers": {
    "forum": {
      "url": "https://forum.example.com/mcp",
      "protocol": "2026-07-28",
      "discourse": "read"
    },
    "docs": {
      "url": "https://docs.example.com/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }
    }
  }
}
```

Set `DOCS_TOKEN` in Pilot’s environment. `${NAME}` works in `url`, `headers`, `args` and `env`. If a variable is missing, a server from Settings fails with its name, while one from your file keeps Pilot from starting. Programs inherit only `PATH`, `USER`, `LANG`, `LC_*`, `TZ`, `SHELL` and their own `env`. Pilot adds the folder of its own Node to `PATH`, so that `npx` works. `HOME`, `TMPDIR` and the working directory are in the program’s own folder under `mcp-home`, under `CACHE_DIRECTORY` if set (as in the systemd unit) or in the data directory. Set `cwd` for [another folder](#what-a-program-can-reach). Web servers use Streamable HTTP with OAuth or static headers. Pilot manages protocol headers and does not run header commands. Omit `protocol` for automatic negotiation or set it to `"2026-07-28"` for stateless MCP only.

If a web server uses a private certificate authority, set `NODE_EXTRA_CA_CERTS` to the path of its trusted PEM file. For a proxy, set `NODE_USE_ENV_PROXY=1` along with `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`. List local servers in `NO_PROXY`, such as `localhost,127.0.0.1`. Otherwise the proxy receives their requests, including keys. Set these in Pilot’s environment and restart. They affect other requests from Pilot too. Programs need their own `env` settings.

For a forum’s own `/mcp` server, `discourse` takes `"read"`, `"write"` or `"admin"`. Add `"privateMessages": true` to include private messages, drafts and chat. After restarting, [sign in](#sign-in-to-a-web-server) in Settings.

Set `"enabled": false` to skip an entry, `"approval": "never"` to skip approvals for new calls or `"offline": true` to keep it in [chats without web access](using-pilot.md#keep-a-chat-off-the-web). The server still receives the model’s arguments.

Pilot can read a resource only if the server listed its address or a matching template on this chat’s current connection. These reads need no approval. The server can list up to 1,024 resources and templates combined, within 4 MiB. After a reconnect, the chat must list them again.

Pilot can run up to three read-only web MCP calls at once in each chat or delegated task, sharing the limit with page reads, public searches and the host project reader. Program calls, resource lookups and changes keep the whole round in order, even with approvals off.

Chats have separate connections. Pilot closes them on archive or after ten idle minutes. At the limit of eight, Pilot closes the longest-idle connection only if it can’t reclaim a slot from a closed one. After a program exits or a session expires, the next connection starts with fresh state. Pilot never automatically repeats an interrupted write. The `timeout` in seconds defaults to 30, or 120 for a new program connection. Progress restarts the timer up to ten times the original timeout or ten minutes in total, whichever comes first, without shortening a longer timeout.

Pilot restores saved tools at startup and refreshes them in the background and on change notifications. If a server goes down, its tools stay listed and Pilot retries after five seconds, doubling the wait up to five minutes. If a server that offered tools now lists none and has no resource reader, Pilot removes the old tools immediately and checks once more after five seconds. Settings shows **Starting…** until that check finishes. A server can request a longer wait. Choose **Read again** in Settings to retry now. Pilot lists up to 1,024 tools and 4 MiB per server. The model reads up to 32,768 characters of a tool’s description. If the arguments take more than 256 KiB to describe, it only gets the description. Above 64 tools or from 24 KiB of definitions, the model finds them with `tool_search`. Common tools on a connected Discourse forum stay available directly. Set `"exposure": "direct"` to offer them all immediately. A custom search extension also keeps them direct. Claude models don’t get a tool that has a field name such as `$filter`, because Anthropic would refuse every message in the chat.

Pilot includes up to 4,000 characters of server instructions. Answers can be up to 8 MiB. The model receives up to 12 pictures, up to 20 KiB of text (160 KiB for Logbook and a forum’s own MCP server, which limit their answers), and one PDF under the [attachment limits](#http-interface). Pilot scales pictures down or converts them if necessary, and leaves out those that it can’t read, such as SVG. Pilot includes structured fields missing from the text and leaves out audio and other binary files.

Pilot doesn’t support questions from servers during a call (elicitation) or model requests from servers (sampling). A tool that relies on these may refuse or skip its own confirmation.

### Connect Logbook

1. In [Starbay Logbook](https://logbook.starbayhq.com/), make a key under **Settings → Agents**. Give Pilot search and read access to check for duplicates and write access to save passages.
2. In Pilot, turn on **Settings → Add-ons → Logbook**. It is off by default in each browser.
3. Choose **MCP → Logbook**. Enter the address where you open Logbook and the key. Check the address that will receive the key, then choose **Connect**. Pilot adds `/mcp` and names the server `logbook`. If a server already has that name, open its row instead.

Turning off the extension only hides the button. To disconnect, choose **Turn off** on the server you added in Settings. Eclipse’s Notes stay available either way, and Pilot keeps them separate.

To [configure Logbook in a file](#configure-servers-in-a-file), set `LOGBOOK_KEY` in Pilot’s environment. In `config.toml`, set `config = "mcp.json"` under `[mcp]` and add `"mcp.logbook"` to `extensions.add`. Save `mcp.json` beside it and restart Pilot.

```json
{
  "mcpServers": {
    "logbook": {
      "url": "https://notes.example.com/mcp",
      "headers": { "Authorization": "Bearer ${LOGBOOK_KEY}" }
    }
  }
}
```

To disconnect a server from the file, remove `mcp.logbook` from the list, restart Pilot and reload the page.

With Eclipse enabled, `/logbook` opens Logbook. `/notes` and `/new-note` do so only if [Notes is turned off](#configuration). **Files** links to Logbook and the chat’s notes. **Save to Logbook** sends a selection, chat title and URL directly, without approval, even with [web access off](using-pilot.md#keep-a-chat-off-the-web). Saving the same passage again links to the existing entry. Pilot tags it `#pilot` and asks the agent to tag new notes too. The agent follows the [usual approval rules](#mcp-tools) and can read pictures and one PDF at a time. To let it use Logbook in chats without web access, choose **Keep in chats without web access** or set `"offline": true` in the file.

To let a routine add notes without approval, tick the box when Pilot asks to create a note, or add a folder such as `Pilot/Daily News` under **Settings → MCP → logbook → New notes without asking**. This works for file connections too. Any chat can add notes there and in subfolders. A web page could prompt unwanted additions. The same chat can replace a note it created, even after you edit it or put another note at its path. Other changes, moves, deletions and log entries without a path still ask.

Pilot keeps folders by server address in `logbook-folders.json`, even across key changes or reconnections. It remembers up to 256 recent creations by path and chat, counting delegated tasks separately. A restart, move, deletion or restore through Pilot clears that memory, so edits ask again.

## Custom tool extensions

To add tools without a restart or a change to the configuration, [make an add-on](add-ons.md). Its tools have the options described here.

The [example UTC clock](../examples/tools/clock.mjs) has a default export with a stable `name` and a `tools` array. Each tool supplies a name, description, JSON Schema `parameters` and an async `execute(args, api, context)` function. Pi validates the model’s arguments before calling it. A module can also [supply instructions](customization.md#extend-what-the-model-can-do) or [receive a private directory and serve HTTP requests](customization.md#give-a-host-tool-its-own-database).

1. Register the local module in your TOML file and select its name in `extensions.add`. This example disables the default `pilot.clock`, because the module supplies the same `current_time` tool.

   ```toml
   [extensions]
   add = ["example.clock"]
   disabled = ["pilot.clock"]

   [extensions.modules]
   "example.clock" = "./examples/tools/clock.mjs"
   ```

2. Restart Pilot. In a new or existing chat, select a tool-capable model and ask for the current UTC time. Local echo cannot call tools.

Set `approval: { scope: 'example.reports' }` to ask before every call, even with YOLO. The scope names what a decision covers. To decide per call, add an async `review(args, api, ctx)` to `approval`. Return `true` to ask, a `RoutineReview` to show a routine with the request, or `undefined` to run without asking. Pilot allows extra tool fields, so a misspelled `approval` leaves the tool unguarded. Test with a harmless action first.

By default, Pilot runs a round containing your tool in call order. Set `executionMode: 'parallel'` only for independent reads that can safely overlap and never call other tools. A nested call could otherwise wait for a slot held by its caller. If every tool in the round opts in, Pilot runs up to three at once in each chat or delegated task. The model gets the results in call order.

Use `api.output` for live progress and return `output` for the final result. Pass `context.abortSignal` to slow operations. Ten seconds **after cancellation**, Pilot stops waiting but cannot end the work. Combine the signal with your own timeout for a per-call limit.

```js
{
  name: 'publish_report',
  description: 'Publish a report.',
  parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  approval: { scope: 'example.reports' },
  async execute({ text }, api, context) {
    const timeout = AbortSignal.timeout(30_000);
    const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, timeout]) : timeout;
    api.output('Publishing…');
    const response = await fetch('https://reports.example.com', { method: 'POST', body: text, signal });
    return { output: [{ type: 'text', text: 'Status ' + response.status }] };
  }
}
```

In TypeScript, check each tool literal with `satisfies GuardedTool`. In the [sibling layout](customization.md#package-an-extension-as-a-git-repository), a file in `pilot-checklist/host/` can use `import type { GuardedTool } from '../../pilot/packages/core/src/index.ts'`. Type-check host files in your own project.

If two of your modules supply the same tool name, the later one in the list wins. To replace a built-in tool, disable its module.

Pilot cannot tell where a module sends data, so a chat with [web access off](using-pilot.md#keep-a-chat-off-the-web) goes without it, including its prompt sections. If it sends nothing to another service, export `offline: true` beside `name` to keep it there.

Use operator-controlled paths. Modules run with the service user’s privileges. Startup waits for each one, so defer slow work. The TOML key must match the exported name.

To disable a module, remove it from `extensions.add` or `extensions.enabled` and restart. To uninstall, also remove its `extensions.modules` entry and any reference in `extensions.disabled`. Existing chats keep their history and refresh tools on the next message. Pilot leaves `extensions/<name>/` in the data directory.

## Routines

A new message or answer sets the chat’s default timezone from the browser. Steering leaves it unchanged. An explicit timezone in the request takes precedence. A routine’s run uses the timezone of its schedule for words like “today”, and tells the model that nobody may be there to answer. Each retry keeps the original timezone, and replaying an accepted request does not change the saved default. A later new message can update it after travel. Clients that omit it retain the chat’s saved default; without one, the agent asks when the timezone is unclear. Scheduled routines retain their own saved timezone.

The default `pilot.routines` extension lets the main chat manage its own routines. Delegated specialists cannot manage them. Include `pilot.routines` in an explicit `extensions.enabled` allowlist or use `extensions.disabled` to switch off the chat tools. Changes take effect for existing chats on their next message. With the tools off, Pilot offers a prompt and schedule for **Routines → New routine**. The web app and HTTP API still use the same scheduler. Jobs scheduled outside Pilot do not appear in Routines.

Use `create_routine` with a name, self-contained prompt and schedule. If an identical routine is already active in this chat with the same workspace and revision, the tool returns that routine. This includes routines you created manually. You can still create a separate copy in **Routines**.

`create_routine` waits for your approval with a card that shows the name, schedule, workspace and whole prompt of the routine. The other tools ask when they change a prompt, schedule or service check, or resume a paused routine. Pausing, deleting, and reusing an identical active routine need no approval. Renaming needs it only if a [routine channel](#telegram-in-the-configuration-file) is set, because the name is sent there. YOLO does not cover these requests, and **Approve** saves exactly what the card shows: if you edit the routine in the meantime, the tool call fails. Changes that you make in the web app or through the HTTP API do not ask.

Before changing a routine, take its ID and current revision from `list_routines`. Pass both to `update_routine`, `pause_routine` or `delete_routine`. The update tool accepts just the fields to change and keeps the rest. On hosts with service checks, set `condition` to `false` to remove a check. To resume a routine, call `pause_routine` with `paused` set to `false`.

The list tool returns up to eight routines at once. Tool results show a `promptPreview` for prompts longer than 256 characters. To read the stored text, call `list_routines` with `readPrompt` containing the routine’s ID and revision. If either operation returns `next`, use that object as the arguments for the next call. An edit between prompt pages invalidates the old revision. The web app and HTTP API still receive the full definitions.

Tool results include the next run in local time with its UTC offset and time zone (`nextRunLocal`), or `null` when no run is scheduled. Mutations record their result atomically with the routine and alarm, so recovering an interrupted tool call cannot create a duplicate or reapply a change.

A scheduled prompt keeps its original location and project, including when you later edit the schedule. After a workspace switch, these runs require manual approval for edits and commands. Approval cards identify the destination. If that workspace is unavailable, the prompt does not start, and the chat says why. It never uses the new location instead. To move a schedule, pause it and create a replacement in the desired workspace.

A routine sends a named text prompt to an existing top-level conversation. For example, post the following definition to `/api/v1/conversations/:id/routines` to run a weekday report at 9 AM in Kolkata.

```json
{
  "name": "Morning system report",
  "prompt": "Summarize disk and memory usage.",
  "schedule": { "kind": "cron", "expression": "0 9 * * 1-5", "timezone": "Asia/Kolkata" }
}
```

For a one-off, use a schedule such as `{"kind":"once","localTime":"2027-06-04T09:00","timezone":"Europe/London"}`. The local time must be in the future and identify one instant in the named timezone. The preview flags a local time skipped by a clock change. If the time occurs twice, the preview shows both UTC instants so you can switch the timezone to UTC and choose one. Cron schedules use five numeric fields in minute, hour, day-of-month, month, day-of-week order. They support wildcards, nonoverlapping lists, ranges and steps. Sunday is 0 or 7. When you specify both a day of the month and a weekday, either can match. The timezone must be an IANA name such as `Asia/Kolkata` or `UTC`. An ID outside the IANA database, such as `BST`, gets HTTP 400. Calendar calculations use the routine's timezone on the server. A name takes 1–160 characters and a prompt up to 32,768. An expression or timezone takes up to 128. A chat holds up to 50 routines.

When clocks go back, a daily or weekly routine normally runs at the first matching time. If it missed that time while paused, it can run at the second occurrence after you resume it. Schedules that cover every hour can run in both copies of a repeated hour. When clocks go forward, the first missing time in a restricted hour shifts by the size of the gap if it still falls on the same day before the next match. Check the preview for the next three runs.

Send `{schedule,routine?}` to `POST /routines/preview` to get the host's `serverNow` in Unix milliseconds alongside the preview, and `utcOffsets`, the host's UTC offset in minutes at each previewed time, keyed by its Unix milliseconds. A browser's timezone data can differ from the host's, so use these offsets to show local times. For an edit, include `routine: {conversationId,id,revision}`. With the schedule unchanged, a paused routine shows when it would run if resumed now. An active routine returns only its saved next run, even if it is waiting for the chat to be free. A stale revision returns HTTP 409 with `code: "routine_revision_conflict"`.

To save the date you previewed, send its `nextRunAt` as `expectedNextRunAt` on creation or replacement. If the active routine would have a different next run, Pilot returns HTTP 409 with `code: "routine_schedule_conflict"` and leaves the schedule unchanged. Preview again before retrying. Repeating an accepted creation with the same UUID and definition still returns the saved routine.

Pi Durable wakes a background task when a routine is due. The host checks the wall clock at least once a minute, so a prompt that came due while the host machine slept runs soon after it wakes. If the host was offline or the chat was busy for several occurrences, it sends the most recent due prompt once. A routine that comes due while its chat runs waits for that run to end. At the host’s concurrent-run limit, a routine retries a few times in the first 5 seconds, then every 5 seconds. A run that waits for an approval keeps its chat busy until the decision. A dispatched prompt uses the chat’s model and response budget, the routine’s workspace and no `ask_user` tool. **Stop response** applies to the current reply. Pause or delete a routine to cancel future occurrences. Archiving pauses all active routines in that chat. A restored chat needs an explicit resume. A paused one-off whose time has passed cannot resume, so edit its time instead.

The response gives the routine's `revision`, `state`, `nextRunAt` in Unix milliseconds, and `lastRun`. A one-off becomes `finished` when dispatched or when admission fails permanently. **Routines** leaves it out once its run has completed, because the chat shows the result. When you add the next routine to the chat, Pilot deletes the one-offs it has sent. Its last run reports `running`, `waiting`, `completed`, `stopped`, or `failed`, with a transcript message ID when available. `waiting` means that the run waits for an approval, in the chat or in a specialist it delegated to. Pilot reads it from the chat's live state each time it lists the routine, so it returns to `running` after the decision. **Stop response** reports `stopped`. A run that reaches its time limit reports `failed` with the reason `time limit reached`, as the chat's status does. Otherwise `reason` holds Pi's code for a run that ended without an answer, such as `model_error`, or a sentence for an occurrence that Pilot could not send. The chat shows that sentence too, and the message ID points to it. If the routine keeps failing for the same reason, the chat repeats the message only after you have seen it or written in the chat. If the server cannot calculate the next run, it pauses the routine. The transcript keeps each scheduled prompt's routine name even after a rename or deletion.

When earlier runs are available, `previousRuns` lists up to four of them, newest first, in the same format as `lastRun`. When `messageId` changes from the prompt to the answer, `promptId` gives the original prompt's message ID. A completed run includes `toolError: true` if one of its own tools reported an error, excluding denied approvals. The list starts with the last run Pilot knows about when you upgrade. Older messages stay in the chat.

Each routine includes `utcOffsets` in the same format for `nextRunAt`, `lastCheck.checkedAt` and each run’s `scheduledAt`. If the host no longer recognizes a saved timezone, it omits this field.

`revision` is 1 when the routine is created. It increases when the routine is replaced, paused, or resumed, and when the scheduler finishes it or pauses it after an error. Updates to `nextRunAt`, `lastRun`, `previousRuns` and `lastCheck` keep the revision. Send the revision you read in the PUT or PATCH body, or as `?revision=…` on DELETE, to guard against concurrent edits. A mismatch returns HTTP 409 with `code: "routine_revision_conflict"`. Omitting it applies the action to the current version. The web app and chat tools always send the revision. On a conflict the editor keeps your draft and offers to reload. Pause, resume and delete refresh the list for review.

### Service-change routines

The **On service state change** option uses `pilot.system-diagnostics` on Linux with systemd or macOS with launchd. Choose one service on the Pilot host and the **System** or **User** scope. System is the default. Send a `condition` with `create_routine`, `update_routine`, or the routine API. The existing cron schedule sets how often to check. This example checks every five minutes.

```json
{
  "name": "Watch Caddy",
  "prompt": "Tell me whether Caddy went down or recovered.",
  "schedule": { "kind": "cron", "expression": "*/5 * * * *", "timezone": "UTC" },
  "condition": { "kind": "service", "name": "caddy", "scope": "system" }
}
```

The service manager reports whether the service is active. The first stable reading establishes a baseline. Unchanged and unavailable readings use no model calls. An unavailable reading leaves the baseline intact. When a check finds a change, Pilot includes the old and new states and the observation time with the prompt in the existing chat. The usual routine limits and approvals apply to that run. A restart preserves the baseline and any observed change waiting for its chat. Only changes observed at a check can trigger a run.

For a conditional routine, `nextRunAt` is the next check. `lastCheck` gives its `checkedAt` timestamp and `status` (`active`, `inactive`, or `unavailable`). `lastRun` describes the last prompt sent or a scheduling failure. Replacing the service name or scope establishes a fresh baseline on the next check. Include the `condition` on a PUT to keep it, or omit it to run the prompt at each scheduled time.

### Connect Telegram

Leave a task running and close the tab. Pilot tells you in Telegram when it has ended, or when it needs you. You need no configuration file and no restart. To open chat links on your phone, [turn on phone access](#open-pilot-on-your-phone) first. The default address works only on the Pilot host.

1. Open **Settings** and choose **Set up Telegram**. During a long reply, the chat offers the same.
2. Choose **Open BotFather** and send `/newbot`. Give your bot a name, and a username that ends in “bot”.
3. Paste the token or the whole message from BotFather and choose **Continue**. If you sign in with a passkey, Pilot asks for it again.
4. Choose **Open @your_bot** and press **Start** in Telegram. If you use Telegram on another device, send the bot the message that Pilot shows.

The bot confirms the connection. If a reply ends while you set this up, it tells you that too. Results from more than an hour before stay in **Needs attention**. Reconnecting the same bot and account covers the last 24 hours. The link in the last step holds a random code that works once and expires after 15 minutes. The account that sends it is the only one that the bot answers from then on.

If you reload the page, paste the token again to replace the old link. Closing the dialog cancels a pending setup. If Pilot cannot confirm cancellation, you can close it again to leave. The link may still work until it expires.

Create a bot for Pilot alone. Telegram delivers a message to one reader, so a bot that another app reads cannot answer you here. Settings shows when that happens, when Telegram no longer accepts the token, and when Pilot’s last message may not have reached you. Choose **Disconnect** there to make Pilot forget the bot. To retire the bot itself, send `/deletebot` to BotFather.

Pilot keeps the token in `telegram.json` in the data directory with permissions `0600`, and never sends it to a browser. Check the Telegram account in **Settings** after you recover passkey access or rotate the access token, since it stays connected. Messages between you and a bot are not end-to-end encrypted, so Telegram can read them.

### Telegram direct messages

Send your bot a question in its private chat, with an image or PDF of up to 10 MiB if you like. Only the connected account can use the bot this way. Whoever holds that account can have Pilot do everything that a chat does without asking you. The bot marks your message with 👀 once Pilot has it. It says so when it cannot read something, such as a voice message or an album. Pilot does not see edited messages. What you forward, or send through an inline bot, reaches the model marked as untrusted, with its text quoted. If you reply to a message, Pilot sees only what you write. The bot replies to the original message, with headings, lists, tables and code as in the web chat. A picture in a reply appears as a link, so that Telegram does not load it. If a reply is too complex to format, Telegram refuses the formatting, or the reply has more than 32,768 characters, Pilot sends up to 4,096 characters as plain text, including a notice when shortened. Replies that are cut short, fail or have sources link to the answer in Pilot. If a response is already running, it asks you to send your question again when the response finishes. With `/new` you can ask it in another chat at once.

The bot’s menu has three commands. They also work during a response, and Pilot answers `/status` and `/help` itself, without the model:

- `/new` starts a new chat. Write a question after it, also below a photo or PDF, to ask it there at once. A response that is still running finishes in the earlier chat and reaches you as usual.
- `/status` lists the chats that wait for you, have a new or failed reply, or are running, each with its title and a link. It shows up to five and counts the rest.
- `/help` tells you what you can do in Telegram.

`/start` also shows help. Unknown commands get a pointer to `/help`. If another program used the bot before, Pilot’s menu replaces its menu in your private chat, and Pilot’s next answer removes the buttons it left below the message field. **Disconnect** removes Pilot’s menu again.

In the web sidebar, open **Telegram** to see your questions and full answers, choose a model, or approve an action, such as a routine that you asked for. The first question creates this chat in the default workspace. If that workspace is unavailable, the chat starts without one so you still get an answer. You can switch it to a workspace later. The chat keeps its history after a rename or restart. If you archive it, your next question restores it. After `/new`, **Telegram** is the new chat, with the model and workspace of the earlier one. It has no web access if that one had none, or if new chats in its workspace start without. YOLO stays on only if it was on and new chats start with it. The earlier chat gets its first question as a name, unless you named it yourself, and you can continue it in the web workspace. An open sidebar shows it when you return to the page. Messages you send from the web receive their answers there.

### Telegram alerts

The bot messages you about any chat in two cases:

- **It needs you.** The chat has waited a minute for you to approve an action or answer a question. Each request sends one alert. An approval alert names the tool and, when applicable, its workspace. Turning off `pilot.questions` also silences alerts for unanswered questions.
- **It has ended.** A reply finished or failed, or a routine could not start, and no device has shown the result within a minute. You get one alert per chat until you open it, and one more if something in it fails after that. While a task that the reply delegated still runs, Pilot waits for its end before it says that the reply finished. Replies that you stop send none.

An alert gives the title of the chat and links to it at `server.origin`, at the first result that you have not seen. A title can be the start of what you asked. The alert leaves out the reply and the tool's arguments, which can contain secrets. Decide in the web workspace: a reply in Telegram starts a normal message and approves nothing. Alerts go only to your account, never to the routine channel. If a routine channel is set when a routine runs, its result goes there and sends no alert. If Telegram cannot be reached, Pilot tries again until it gets through, you have read the result, or you have answered the request. An alert can therefore arrive late or, rarely, twice.

### Telegram in the configuration file

You can set the account on the host instead. Settings then shows it and cannot change it. Set `PILOT_TELEGRAM_BOT_TOKEN` in the server environment, add your numeric Telegram user ID to the active Pilot TOML and restart Pilot. If you use the bot for routine posts, add `dm_user_id` to the existing `[telegram]` section.

```toml
[telegram]
dm_user_id = 123456789
```

To find your ID on a bot with no incoming receiver, send it `/start` in a private chat. From the repository root, with `PILOT_TELEGRAM_BOT_TOKEN` exported, run `node scripts/telegram-id.mjs`. Match the UTC time of your message before copying the `dm_user_id` line. If unsure, send `/start` again and check for the same ID at the new time. The lookup leaves updates pending and grants no access.

If another receiver is active, skip the command and read `message.from.id` on your private `/start` there. Then stop that receiver or remove its webhook, because Pilot needs sole use of the bot’s incoming updates. A conflict that lasts stops the DM receiver and logs `telegram_dm_poll_stopped`. [Telegram update delivery](https://core.telegram.org/bots/api#getupdates)

### Telegram routine notifications

To publish the outcome of every routine that runs on this host, create a bot through BotFather and add it to the destination channel as an administrator with **Post Messages**. Set `PILOT_TELEGRAM_BOT_TOKEN` in the server environment. With the bundled systemd service, put the variable in `/etc/pilot/environment`. Add the following to the active Pilot TOML and restart the server. [Telegram bot setup](https://core.telegram.org/bots/faq#how-do-i-create-a-bot)

```toml
[telegram]
routine_channel = "@my_channel"
```

A private channel can use its quoted numeric ID, such as `"-1001234567890"`. Omit `routine_channel` to keep routine posts off. The server uses outbound HTTPS and Node's built-in `fetch`.

When a run completes, fails, or stops, the bot posts its name, scheduled time, actual start (if it ran), and end time in the routine's timezone. A completed run includes its final answer up to Telegram’s message limit. A failed run includes its reason. An approval wait keeps the run open. When Pilot catches up after an outage, the occurrence it actually runs generates the notification.

Pilot saves delivery alongside each dispatch, so a restart or a later edit to the routine preserves the pending outcome. A pending post goes out only if the configured destination still matches at delivery time. A connection failure before sending, a confirmed rate limit, or an explicit temporary Telegram rejection gets up to six retries, honoring Telegram's retry delay. If a send may already have reached Telegram, Pilot records an unconfirmed delivery in the server log and skips resending it to avoid a duplicate. Delivery failures leave the routine's result and next run intact. [Telegram Bot API](https://core.telegram.org/bots/api#sendmessage)

## HTTP interface

`GET /healthz` returns `{"ok":true}`. The following routes use the prefix `/api/v1`. When the build uses a base like `/ai/`, prepend `/ai` to both paths. Send the exact configured `Origin` on every mutation.

Outside extension routes, JSON requests require `Content-Type: application/json`. A different media type returns 415. Invalid JSON returns 400 with `Invalid JSON.` If the JSON does not match the route’s schema, the server returns 400 with `Invalid request fields.`

Text limits on these routes count UTF-16 code units, like JavaScript’s `string.length`. For example, `🌱` counts as two. Pilot trims chat titles and routine names before checking their length. Message text and routine prompts keep their surrounding whitespace.

In passkey mode, a Telegram, MCP or workspace confirmation authorizes one change of that kind. Send the same session and ceremony cookies within two minutes of verification.

| Method | Route | Request or response |
| --- | --- | --- |
| GET | `/access` | Public sign-in mode and passkey setup or recovery availability |
| POST | `/session` | Exchange `{token}`, or the one-time `{code}` of a sign-in link, for a session cookie in token mode |
| POST | `/session/passkey/options`, `/session/passkey/verify` | Begin sign-in with `{}` and verify a WebAuthn assertion in passkey mode |
| POST | `/session/passkey/enroll/options`, `/session/passkey/enroll/verify` | Begin setup or recovery with `{code,name}` and verify the new passkey |
| POST | `/session/link` | In token mode, make a sign-in link for another device. It works once, for ten minutes. Returns `{url,reachable,others}`. `reachable` says whether other devices can open the address, and `others` counts the other signed-in browsers. `phone` says whether [phone access](#open-pilot-on-your-phone) is on, and is missing where Pilot doesn’t offer it. |
| PUT | `/phone-access` | Turn phone access on or off with `{on}`. Returns the same. A refusal says what to do first. |
| DELETE | `/session` | End the current session |
| DELETE | `/session/others` | End every other session |
| GET | `/passkeys` | List enrolled key IDs and names for the current session |
| POST | `/passkeys/change/options`, `/passkeys/change/verify` | Request a fresh assertion with `{name}`, `{remove}`, `{"telegram":true}`, `{"mcp":true}`, `{"workspace":true}`, `{"providers":true}` or `{"addons":true}`. Verification returns registration options, removes the key or authorizes one change of the selected kind |
| POST | `/passkeys/add/verify` | Complete passkey addition for the current session |
| GET | `/providers/openai/status` | Provider connection and pending sign-in state for the current session |
| POST | `/providers/openai/login` | Start with `{}` for the most recent connection, `{"profile":1}` for a saved connection or `{"profile":null}` for a new one. Poll status for the authorization link |
| POST | `/providers/openai/login/:id/callback` | Submit `{callback}` with the complete redirect URL for a pending sign-in |
| DELETE | `/providers/openai/login/:id` | Cancel the current session’s pending sign-in |
| DELETE | `/providers/openai/profiles/:id` | Forget a saved registration while disconnected |
| DELETE | `/providers/openai/connection` | Remove saved tokens and request sign-out at OpenAI. A response with `revoked: false` means OpenAI didn’t confirm sign-out. |
| GET | `/providers/xai/status` | Returns `{connected,model,problem?,attempt?}`. The suggested `model` is empty while disconnected. `problem` explains a conflict with `OPENAI_CUSTOM_HEADERS`. Only the session that started sign-in sees `attempt`, with its `id` and `status` of `pending`, `ready` (with `url` and `userCode`) or `failed` (with `error`). |
| POST | `/providers/xai/login` | Send `{}` to start or resume sign-in. Returns HTTP 202 with the current status. Poll status while the attempt is pending or ready. Another session’s pending sign-in or a configuration conflict returns 409. |
| DELETE | `/providers/xai/login/:id` | Cancel this session’s attempt. Returns `{ok:true}` or 404 if the attempt is missing or belongs to another session. |
| DELETE | `/providers/xai/connection` | Remove the local Grok connection and return the updated status. A pending sign-in returns 409. |
| GET | `/mcp/servers` | List server targets, status and tools without credentials. For a forum, `discourse` shows the requested access (`read`, `write` or `admin`) and `privateMessages` the choice for the forum’s own server. `connectedForum` gives the forum address for a saved connection unless the address needs masking. `unconfined: true`, on the answer and on each program, means that programs can read everything Pilot can. |
| POST | `/mcp/servers` | Add `{name,entry}` and return the server view with 201. Use 1–128 ASCII letters, digits, hyphens or underscores for `name`. In passkey mode, adding requires a fresh MCP confirmation, and so does a patch that sets `entry`, `enabled: true`, `offline: true` or `approval: "never"`. |
| PATCH | `/mcp/servers/:name` | Set `enabled`, `offline`, `approval` (`"never"` or `null`) or replace `entry`. For Logbook, send `{logbookFolder:{id,folder,remove?}}` alone. Use the ID from `newNotes: {id,folders}` in the server view or send the approval card’s `logbookFolder`. Adding needs fresh MCP confirmation in passkey mode. Removing (`remove: true`) doesn’t. |
| POST | `/mcp/servers/:name/refresh` | Refresh the tool list in the background. |
| POST | `/mcp/servers/:name/sign-in` | Start OAuth with an empty request or optional `clientId`, `clientSecret` and `authorizationServer`. Returns `{url}` or `{clientRequired:true,redirectUrl}`. A 400 response may include a separate sign-in origin in `authorizationServer`. Send it back only after the owner confirms it. Each sign-in POST requires a fresh MCP confirmation in passkey mode. |
| GET | `/mcp/callback` | Finish OAuth with the one-time state and the initiating browser’s ten-minute callback cookie. No workspace session required. Redirects to Settings. |
| GET | `/mcp/term-llm` | Returns `{found}`: whether term-llm has MCP servers on this computer that Pilot lacks. |
| POST | `/mcp/term-llm` | Returns them as `{text}`, the JSON for the add form. A value that only term-llm can look up is in angle brackets. Requires a fresh MCP confirmation in passkey mode. HTTP 409 if there are none. |
| POST | `/mcp/discourse` | Send `{site,write,admin?,privateMessages?}` with a fresh MCP confirmation in passkey mode. Both options default to false. Admin requires write. Only the forum’s own server can exclude private messages. For `clientRequired: true`, [register the returned `redirectUrl`](#connect-a-discourse-forum) and use `name` for the server sign-in route. Otherwise open `url` in the same browser. With `redirect: true`, wait for the callback. With `code`, enter it if asked and poll `/mcp/servers`. With `paste: true`, use the next route. |
| POST | `/mcp/discourse/:name` | Send the forum’s encrypted answer as `{payload}` with another fresh MCP confirmation in passkey mode. |
| DELETE | `/mcp/servers/:name` | Remove a server and its saved credentials, or cancel a pending forum sign-in. Use `?pending=1` to cancel only a pending forum sign-in. If it has already ended, Pilot returns 409 and keeps any saved connection. A 502 on revocation means Pilot removed the credentials locally but the service didn’t confirm. |
| GET | `/telegram` | Telegram connection and the current session’s pending setup without its link |
| POST | `/telegram/connection` | Check a bot with `{token}` and start a setup. Only this response includes the one-time link in `attempt.url`. Passkey mode requires a fresh Telegram confirmation. Poll `/telegram` until it is connected |
| DELETE | `/telegram/attempts/:id` | Cancel the current session’s pending setup |
| DELETE | `/telegram/connection` | Forget the bot and its token. Returns HTTP 409 if the configuration file sets the account |
| GET | `/providers/opencode-go/usage` | Check the configured Go plan’s five-hour, weekly and monthly limits on demand. Returns percentages used and reset times in Unix milliseconds. |
| GET | `/models`, `/agent` | Model catalog and resolved single-agent defaults. Models list `supportsImages`, `thinkingLevels` and an optional `defaultThinkingLevel`. The server reports its version in `build.version` and the full Git commit ID in `build.commit` when known. Agent metadata includes workspace availability, `locations`, `defaultLocation`, and `defaultYolo` when enabled. Each location reports projects, creation support, or temporary unavailability. |
| GET | `/updates` | Ask GitHub for the newest version. Returns `{version,newer,installable,restarts}`. `installable` is false for a copy that was built from its source, and `restarts` is true if Pilot runs in the background. |
| POST | `/updates` | Install `{version}`, which has to be newer. Returns `{restarting}` after the download. HTTP 502 gives the installer’s reason if it failed. |
| GET | `/login-start` | Whether Pilot starts when its user logs in, as `{on,background}`. `background` is true if it runs in the background now. Returns `{}` where this can’t be changed here. |
| PUT | `/login-start` | Turn that on or off with `{on}`. The running Pilot goes on. |
| GET | `/extensions` | Enabled server extension names. Project extension names appear when a configured location is ready. |
| GET | `/addons` | List add-ons as `{id,name,description,source,on,version?,web?,themes?,error?}`. The `source` of one that comes with Pilot is `Pilot`. The next six need `pilot.add-ons`. |
| POST | `/addons/find` | Read an add-on without running it. Send `{source}` with an `https://` Git address, or `{update}` with the ID of one you have. Returns `{id,name,description,version,source,commit?,parts,files,replaces?,same?}`. |
| POST | `/addons/file` | Read an add-on from a `.tar.gz` file without running it. The body is the file, up to 10 MiB. Returns the same as `/addons/find`. |
| GET | `/addons/:id/file` | Download an add-on as such a file. |
| POST | `/addons` | Add what the last `/addons/find` or `/addons/file` returned with `{id,version}`. HTTP 409 if that was something else. In passkey mode, each call requires a fresh `addons` confirmation. |
| PATCH | `/addons/:id` | Turn an add-on on or off with `{on}`. In passkey mode, turning on one that you added requires a fresh `addons` confirmation. |
| DELETE | `/addons/:id` | Remove an add-on. What it saved stays. One that comes with Pilot is turned off. |
| GET | `/addons/:id/:version/:path` | A file for the page from an add-on that is on. |
| * | `/extensions/addon.:id/*` | Requests to an add-on’s own `fetch`. |
| GET, PUT, DELETE | `/extensions/pilot.skills/` | List skills as `{name,text,purpose}` entries. PUT `{name,text,base?}` to save, DELETE `{name,base}` to remove the whole folder. Send the previous text as `base` for changes. A conflict returns 409. |
| GET, POST | `/extensions/pilot.skills/others` | List the skills of other agents on this computer that Pilot lacks, as `{name,purpose,folder}`. POST `{name}` copies one and returns all of Pilot’s skills. HTTP 409 if it is gone or Pilot has one with its name, 400 if it is too large. |
| GET | `/extensions/mcp.logbook/open`, `/extensions/mcp.logbook/new` | Redirect to Logbook or its new entry page. `open?path=Daily/Brief.md` leads to that note. |
| POST | `/extensions/mcp.logbook/notes` | Send `{id,body,source:{url,title}}` to [save a passage](#connect-logbook). Returns 201 with `{url}`, or 502 if Logbook did not confirm the save. |
| GET, POST, PATCH, DELETE | `/extensions/eclipse/notes`, `/extensions/eclipse/notes/:id`, `/extensions/eclipse/notes/:id/restore` | List, search, create, read, edit, delete and restore [Eclipse notes](../packages/server/src/extensions/eclipse/notes.mjs) when enabled. |
| GET | `/settings/workspace` | Return the revision, enabled locations, default location, `defaultYolo`, `offline`, opened `folders` and connection details for this signed-in installation. |
| PUT | `/settings/workspace` | Save `{revision, enabled, defaultLocation}` with an optional boolean `defaultYolo`. Omitting `defaultYolo` keeps its saved value. The default location belongs to the enabled list, or is `null` when empty. A stale revision returns HTTP 409. In passkey mode, adding `local` to the list requires a fresh workspace confirmation. A failed probe preserves the saved preferences. |
| GET | `/settings/workspace/files?location=&project=&q=` | List files of a project for `@` in a message, without hidden and ignored ones. Returns `{files, truncated?}` with up to 10,000 paths. With `q`, only paths that have its letters in this order. HTTP 409 if the project is unavailable. |
| GET | `/settings/workspace/file?location=&project=&path=` | Download a file inside the project, up to 512 KiB, always as an attachment. HTTP 409 for a path that leads out of the project, a link, anything in `.git` or a missing file. |
| GET | `/settings/workspace/browse?path=` | List the folders in a directory on the Pilot host, starting at the home folder without `path`. Returns `{path, home, parent?, folders, truncated?}`. Each folder has `name`, `path` and optional `git` and `opened`. Leaves out hidden folders and stops at 500. Refuses paths outside the home folder and the opened folders with HTTP 400. |
| POST | `/settings/workspace/folders` | Open an existing folder as a local project with `{path}`. Returns `{name, directory}` for the Git checkout around it, or for the folder itself. In passkey mode, each call requires a fresh workspace confirmation. HTTP 400 for a missing folder, the home folder or one that overlaps the data directory, and 409 while **This machine** is off. |
| PUT | `/settings/workspace/folders/:name/setup` | Save the Bash command that [prepares new copies](using-pilot.md#work-in-a-separate-copy) of an opened folder as `{command}`, up to 2,000 characters. An empty one removes it. Returns the workspace settings. |
| POST | `/settings/workspace/folders/:name/copies` | Add a Git worktree of an opened folder with `{title}`, which names its folder and branch. Returns HTTP 201 with `{name, directory, copy: {source, branch, setup?}}`, where `setup` is the ID of the background job that prepares the copy. Start a chat in the project `name` to work there. New chats in the copy start without web access if those in the original do. HTTP 409 if the folder isn’t the root of a Git repository with a commit. |
| POST | `/settings/workspace/folders/:name/move` | Apply everything that changed in a copy to the files of its original, without a commit. Returns `{files}`, the number of files. A later call applies what is new since. HTTP 409 if a change doesn’t fit, and then no file has changed. |
| DELETE | `/settings/workspace/folders/:name` | Remove an opened folder from Pilot and return the workspace settings. Keeps the files and reserves the name, so a later chat can’t start in an empty project instead. Deletes the folder of a copy, including changes that weren’t committed, and its branch if all its commits are elsewhere. |
| PUT | `/settings/assistant-name` | Save `{"assistantName":"Luna"}` for all devices. Use one line of up to 40 characters after trimming, without control characters or bidirectional formatting marks. An empty string restores Pilot. Returns the same as `GET /agent`. Both `GET /agent` and `GET /conversations/activity` include `assistantName` only when set. |
| PUT | `/settings/web-access` | Save `{location, project?, offline}`: whether new chats in this workspace start without web access. Returns the same as `GET /agent`, whose `offline` lists these workspaces as `location` or `location/project`. |
| POST | `/uploads` | Upload original bytes with their `Content-Type` and a percent-encoded `X-Filename`, a file name of up to 255 characters after trimming. Omit path separators and ASCII control characters. Returns HTTP 201 with `id`, `name`, `mimeType`, and byte `size` |
| GET | `/uploads/:id` | Open an original image, PDF or text with a signed-in session. Pilot serves it inline with the saved filename and blocks framing. |
| GET | `/conversations` | Top-level conversation summaries, including archived conversations. A summary carries `yolo: true` while the chat's YOLO grant matches the configured project, and `offline: true` while its web access is off |
| GET | `/conversations/search?q=<terms>&archived=false` | Search titles and saved messages in top-level conversations. Returns `{results}` with the conversation summary and `snippet` per result. An excerpt includes its public `messageId`. A title-only match has a null snippet. The query accepts 1–256 characters. Set `archived=true` to search the archive |
| POST | `/conversations` | [Send the first message](#first-message) or create an empty chat. Accepts optional `title` (up to 160 characters), `autoTitle`, `model`, `location`, `project`, `thinkingLevel`, `yolo`, `offline` and UUID `requestId`. `autoTitle: true` allows titles after the first and fifth successful interactive replies, except on Local echo and OpenCode Go. A title PATCH permanently disables them. The location can be `local`, `ssh`, `docker` or `none`. An omitted location uses the current default for the agent. An agent with `canCreateProjects` opens or creates the requested project, defaulting to `pilot-scratch`. Retrying the same ID and settings returns the original conversation’s current snapshot. Conflicting reuse returns HTTP 409. Omitting `yolo` uses the saved default when the chat has workspace access. Send `yolo: false` to require approval. Explicit `yolo: true` requires workspace access. `offline: true` turns web access off. Omitting it uses the default of the workspace. |
| GET | `/conversations/activity` | Summaries of top-level chats as `{waiting, asking, running, unread}`: chats with a pending approval, chats that wait for an answer to a question, chats with a reply or a specialist at work, and chats with a result that no device has shown yet. `waiting` and `running` include the chats whose specialists wait or run. A chat can appear in more than one list. `unread` lists chats by newest result first. Pilot keeps up to 100 chats with unread results, favoring failures, plus chats with a run still to settle. Each adds a `messageId`: the reply, the last message of a run that ended without one, or the message about a routine that could not start, whichever is newest. `replies` holds the IDs of all its unread replies, first one first, and `failures` those of the messages about unread failures. Each is absent when empty. `toolErrors`, when present, lists the IDs in `replies` for completed routines that reported a tool error. Denied approvals and errors in delegated tasks do not count. Replies already recorded before the upgrade keep their original marks. A chat keeps 50 results, of which failures stay longest, and 50 messages about routines that could not start. A routine’s reply that was cut off counts as a failure too. A chat can be in `unread` while it works on its next reply. When MCP discovery fails, `mcpIssues` lists each affected server’s configured `name` and `reason` (`down`, `denied` or `failed`). A server that needs sign-in and has a saved tool list has `reason: "failed"` and `signIn: true`. |
| POST | `/conversations/read` | Mark results as read with `{chats: [{id, messageId, responseId?}]}`, up to 300 at a time. `messageId` is a message whose end the user has seen. It counts for the reply or failure that ends there and for no other. List a chat once for each such message. An unknown chat is ignored. If a reply was still running then, pass the snapshot’s `responseId`, so that its result stays unread as well. Returns `{ok:true}` |
| GET | `/conversations/awaiting-approval` | The `waiting` list alone, for clients written before `/conversations/activity` |
| GET | `/conversations/:id` | Authoritative recent history and current live view |
| GET | `/conversations/:id/changes?workspaceRevision=0` | [Project changes](#project-tools-and-shells) for the current workspace revision. Returns `{files, omitted}`. On **This machine**, `view=reply` returns only what the latest reply changed, and `view=chat` what is different from before the chat’s first change. Both add `unavailable: true` if Pilot has no copy from before it. `view=reply` adds `undo` when there is something to undo. Each file has `path`, line counts `plus` and `minus`, `binary` and `lines`. Each entry in `lines` gives the old line number, new line number and text with its diff prefix. Zero means no line on that side. The response includes `noGit: true` if there is no Git repository. Add `probe=1` to check only that. A stale revision or unavailable project returns 409. |
| POST | `/conversations/:id/changes/undo` | Undo the file changes of the latest reply with `{undo,workspaceRevision?}`, where `undo` comes from the changes on screen. Returns `{message}`, which says how many files went back and names those left alone. If the changes are out of date, the chat is busy or archived, or the project is not on **This machine**, it returns 409. A 503 says whether any file may have changed. |
| GET | `/conversations/:id/commit?workspaceRevision=0` | What the project can [commit and push](#commit-and-push). Returns `{branch?,files,omitted?,push?,pullRequest?}`. Each file has `path` and `change`, which is `new`, `changed`, `deleted` or `conflict`. `push` has the destination `to` and the number of `commits`. A project without a Git repository of its own returns 409. |
| POST | `/conversations/:id/commit` | Commit with `{files,message,workspaceRevision?}`. Returns the short commit `id`. Returns 409 with what Git or a hook said if nothing was committed, or if the chat is busy or archived. |
| POST | `/conversations/:id/commit/message` | Draft a message for `{files,workspaceRevision?,expectedModel?}` with the chat’s model. Returns `{message}`. |
| POST | `/conversations/:id/push` | Push the current branch with `{workspaceRevision?}`. Returns `{ok:true}`, or 409 with the reason. |
| GET | `/conversations/:id/export` | Download a Markdown file with the title, creation date, all messages saved when the download started, attachment links and tool names. Marks failed and denied calls and omits arguments and output. |
| GET | `/routines` | List routines grouped by owning chat, including paused and finished routines in archived chats. Add `?listed=1` for the **All routines** view, which omits completed one-offs and chats with no remaining routines |
| POST | `/routines/preview` | Send a schedule object for `nextRunAt` in Unix milliseconds and, for cron, two more times in `following`. Invalid or past schedules get HTTP 400 with the reason. See [Routines](#routines) for edit previews and `serverNow` |
| GET, POST | `/conversations/:id/routines` | List routines or create one with `{name,prompt,schedule,condition?,id?,expectedModel?,offline?,workspaceRevision?,expectedNextRunAt?}`. Pass the displayed model and workspace revision to detect changes during editing. A stale model, or `offline: true` for a chat that has web access on again, returns HTTP 409 with `code: "submission_conflict"`. A stale workspace revision returns HTTP 409 with `code: "workspace_revision_conflict"` for a new routine. Creation returns HTTP 201 and the routine. Supply a stable UUID to retry creation. An identical retry returns the same routine as long as it exists, whatever the UUID's letter case. Reusing an existing ID with a different definition returns HTTP 409 with `code: "routine_id_conflict"`. An archived chat, a delegated child or a chat with 50 routines also returns HTTP 409. A delegated child lists no routines |
| PUT | `/conversations/:id/routines/:routine` | Replace the routine with `{name,prompt,schedule,condition?,revision?,offline?,expectedNextRunAt?}`. Omitting `condition` removes the service check. `offline` works as for creation. A `revision` other than the routine's current one returns HTTP 409 with `code: "routine_revision_conflict"` and a human-readable `error` message. A `revision` that is not a positive integer returns HTTP 400. An unknown routine returns HTTP 404, as it does for PATCH and DELETE |
| PATCH | `/conversations/:id/routines/:routine` | Pause or resume with `{paused,revision?,offline?}`. `offline` works as for creation. Resuming in an archived chat, or resuming a one-off whose time has passed, returns HTTP 409 |
| POST | `/conversations/:id/routines/:routine/run` | Send the routine's prompt now with `{revision?,offline?,requestId?}`, also for a paused or finished routine. The schedule stays as it is. `offline` works as for creation. Returns HTTP 202 and the current routine. Use a fresh UUID for each manual run. Reusing an accepted `requestId` for this routine in this chat skips delivery and notification. UUIDs ignore case. A stale `revision` returns HTTP 409 even on retry. A new run also returns 409 if the chat is archived or busy or the routine's workspace is unavailable. The chat gets no message about it, because the response says why |
| DELETE | `/conversations/:id/routines/:routine` | Remove the definition and its future schedule. Pass `?revision=…` to guard against concurrent changes. Returns `{ok:true}` |
| POST | `/conversations/:id/side-questions` | Answer `{question,expectedModel?}` with `{answer}` from what the chat has so far, also during a run. The question must contain 1–4,000 characters after trimming. It uses no tools and saves nothing. A model failure returns 503. |
| GET | `/conversations/:id/session-info` | Conversation ID, SQLite file, message and tool counts, durations, per-model usage, cost and estimated cache re-billing. Chats with delegated work also return `specialists` with their combined `count`, `tokens` and `cost`. |
| PATCH | `/conversations/:id` | Update `title`, `pinned`, `archived`, `model`, `thinkingLevel`, `yolo` or `offline`. For model and thinking changes, include the displayed `provider/model` as `expectedModel` to reject stale changes with HTTP 409. Wait for delegated tasks to finish or cancel them before switching models or changing `offline`. Returns a snapshot or, with `?summary=1`, just the updated chat summary. Pinning sets `pinnedAt` in Unix milliseconds. Unpinning removes it. `yolo: true` follows the same rule as creation. To switch an idle, unarchived chat, send a separate patch with `location` (`docker`, `local`, `ssh` or `none`), optional destination `project` and the current `workspaceRevision` (initially 0). The revision increases on each switch. A stale revision, running task or unavailable destination returns HTTP 409. You can also send the revision with approval mode changes. For another project at the same location, start a new chat or switch to `none` first. Use the new revision to switch back. |
| GET | `/conversations/:id/files` | Up to 200 published pages, files and sent attachments, newest first, from up to 256 history entries or eight messages with uploads. Returns metadata only. With `?sources=1`, returns up to 200 saved citations in `sources` instead, with each answer’s message ID and citation number. Both views can include `topics`, a list of `{url, title}` for topic reads through a Discourse forum’s own MCP server. With Logbook connected, `notes` lists `{path, saved, timestamp}` for notes that this chat saved, or only read when `saved` is false. If `before` is present, pass it as `?before=<cursor>` to continue, even when `files` is empty. With `?probe=1`, returns only `{found}`: whether the whole chat has any of these. |
| GET | `/conversations/:id/history?before=<cursor>` | Read older messages. Add `&around=<entryId>` to open a link or `&from=<entryId>` to read forward. |
| GET | `/conversations/:id/pictures/:messageId/:position` | Open a saved PNG, JPEG, GIF or WebP from a tool result. Use the result’s message ID and a zero-based position among its `pictureCount` pictures. Missing, unsupported or out-of-chat pictures return HTTP 404. For a delegated task, use its own conversation ID. |
| GET | `/conversations/:id/artifacts/:artifactId/preview` | Artifact HTML under the preview policy, for a same-origin iframe request. Other signed-in requests get HTTP 403. An artifact outside the conversation's delegation tree gets HTTP 404 |
| GET | `/conversations/:id/artifacts/:artifactId/download` | Pilot serves a published project file inline as `application/pdf` if its name ends in `.pdf` and its bytes start with `%PDF-`. It blocks framing. Other project files are `application/octet-stream` attachments. Web artifact source is a `text/plain` attachment with an `.html` name from its title. All use RFC 5987 `filename*` and attachments also have an ASCII `filename` fallback. The same HTTP 404 rule applies |
| POST | `/conversations/:id/branches` | Send `{messageId,requestId,expectedModel?,offline?,workspaceRevision?}` with a new creation UUID. Returns the new chat’s snapshot (201) with `branchedFrom: {id,messageId}`. Reuse the UUID on retry. A message marked `branchable` can be a completed reply or an ordinary prompt. A prompt needs a preceding entry and is itself excluded. The source may be archived but must be a top-level chat with no reply running. |
| POST | `/conversations/:id/messages` | Submit `{text,requestId,attachments?,timezone?,expectedModel?,offline?,workspaceRevision?,steerId?,followUp?,allowQuestions?,job?}`. `job: {check,minutes,trusted?,dollars?}` hands over a [job](using-pilot.md#jobs) with a command of up to 1,000 characters, a limit of 1 to 1,440 minutes and, if you like, one of $0.01 to $1,000. It needs a project and can’t be combined with `steerId`. `allowQuestions: true` lets the model ask with `ask_user` if `pilot.questions` is on. Pass the displayed `provider/model` as `expectedModel` and `offline: true` if the chat was shown without web access. A stale model or workspace revision, or web access that is on again, rejects a fresh send with HTTP 409. A matching retry returns the original receipt unless the steer or follow-up was withdrawn. Retrying a withdrawn message returns HTTP 409 even if Resume included its text. The optional timezone is an IANA name. Text may be empty when files are present. Returns HTTP 202 and a durable receipt `{id, requestId, messageId?}`. For an ordinary send, `messageId` identifies the committed user message in the transcript. Receipts for steers and queued follow-ups omit it. |
| POST | `/conversations/:id/answers` | Answer the question in the snapshot’s `pendingQuestionId` with `{questionId,answers,timezone?,expectedModel?,offline?,workspaceRevision?}`. `answers` holds one item per question, in order: the number of an option, from 1, or text of up to 2,048 characters. Returns a receipt like a message does. Repeating an answer returns its original receipt. Any other answer to a question that is no longer open returns HTTP 409. |
| DELETE | `/conversations/:id/steering/:submission` | Use the `id` of a `{id,text,followUp?}` item in `steering.queued` to withdraw just that message, or of one in `undelivered` to dismiss it. Returns `{ok:true}` on removal or HTTP 409 if the message is no longer queued in this chat. |
| POST | `/conversations/:id/workspace-approvals/:task` | Approve or deny a waiting action with `{allow,park}`. Use `approval.taskId` from `liveTools` as `:task`, in the conversation whose snapshot lists it, and `approval.park` as `park`. Returns `{ok:true}`. A missing or invalid `park` returns HTTP 400. The first request has `park: 1`. A malformed task ID returns 404, and a task that is not waiting for a decision in that conversation returns 409, “This workspace action is no longer awaiting approval.” A task that now waits on a different park returns 409, “This workspace request changed. Review the current request.” In passkey mode, approving a request with `approval.addon` requires a fresh `addons` confirmation. |
| POST | `/conversations/:id/resume` | Send `{runId,expectedModel?,offline?}` using the same model and web access checks as a message and the snapshot’s `resumableRunId` after a stopped or failed run, a turn or output limit, or a reply without text. `unanswered: true` beside it means the run failed before any text or tool result. Returns 202 with the new submission receipt. Retrying the same run ID returns that receipt. A stale request for a different interruption returns 409. |
| POST | `/conversations/:id/stop` | Pass the running snapshot’s `?runId=<id>` to cancel that parent run; independent child tasks continue. The ID names one step of a reply. It still stops the reply after a tool round has started the next step. A delayed request for an earlier reply has no effect. Omitting the ID stops the current run in that conversation, or ends the wait of a job that has `retryAt`. The snapshot’s `responseId` is the same for every step of one reply. A user stop yields `stopped`. A deadline yields `failed` with `time limit reached`. |
| POST | `/conversations/:id/delegations/:child/cancel` | Send `{assignmentId: string}` from this parent’s latest snapshot. Returns `{ok:true}` for that assignment, including repeats. Missing or malformed IDs return 400. If the child has a new assignment, the request returns 409 and leaves it running. |
| GET | `/conversations/:id/events` | Same-origin authenticated SSE |

By default, `GET /conversations` returns the full list, newest first. To open a chat before the whole list arrives, send `X-Pilot-Open-Chat` with its ID, or `recent` to open the latest unarchived chat. If the response has an `X-Pilot-Before` header, it contains the newest 100 summaries and the selected chat if it is older. Fetch the rest with `GET /conversations?before=<header value>` and the same request header. This skips the selected chat and keeps the boundary stable if another device creates a chat in the meantime.

<a id="first-message"></a>
To **send the first message** with the chat settings, include `firstMessage: {text, timezone?, allowQuestions?, job?}` in `POST /conversations`. Supply a UUID `requestId`, `model`, `thinkingLevel` (which can be `null`) and `yolo`. With `offline`, a message that was not accepted yet returns HTTP 409 if the chat’s web access has changed since. HTTP 201 returns `{id, requestId, messageId?, snapshot}`. Use `snapshot.id` for the chat and `id` for the submission. The returned request ID uses lowercase. The snapshot precedes admission, except in the answer to a retry. Open the chat’s event stream to see the reply.

Creation and submission commit separately. A rejected send can leave an empty chat. Retry the original body with the same UUID to recover the chat and its receipt. A fresh first send returns 409 if the chat has since run or its workspace, model, effort or approval mode has changed. For attachments, create the chat first and use its `/messages` route.

Chat search returns up to 50 conversations. Title substring matches come first, followed by conversations ranked on their best matching message. After a host restart, the first search of recent or archived chats indexes their saved messages in memory using SQLite FTS5. Subsequent searches pick up new entries. Search includes user and assistant text, questions and attached text files. It skips model-only PDF inputs, other tool results and specialist transcripts.

History returns `messages` in chronological order from up to 200 entries, or 24 around a link. A page that would begin with a tool result goes on to its call. Use the snapshot’s `before` cursor as the inclusive upper bound. A plain request reads backward. The optional response field `before` is the cursor for the next older page.

For a link such as `#message-45.2`, add `&around=45` to read the entries surrounding entry 45. Check for the full message ID in the response. To fill the interval toward the live transcript, pass `&from=<next>` with the same upper bound. Both modes return `next`, the first unread newer entry ID, or `null` when the interval is complete. Some entries have no visible messages, so follow the cursor even on an empty page. Supply at most one of `around` and `from`. Each bound must be a positive safe integer no greater than the upper bound.

A parent snapshot’s `delegations` array lists its child tasks with `conversationId`, `assignmentId`, `title`, `status`, optional `approvals`, optional `artifacts`, and `model` if you asked for another one than the chat’s. A running task also has `startedAt`. A follow-up keeps the child ID and history and replaces the assignment ID and title. If the parent has switched models, the child picks up the new model and its thinking level. Otherwise the child keeps its own effort setting. During cancellation the status can be `stopping`. Review the new assignment before retrying a stale cancellation. Reload the web app after a server update. Use the child ID with the snapshot, events, and history routes. Direct input, PATCH, stop, and routine changes on a child return HTTP 409. Use the parent’s cancellation endpoint or delegation tools to manage it.

While an MCP tool runs, `liveTools[].output` shows any progress it reports. A call waiting for a decision appears in `liveTools` with `status: "sleeping"` and an `approval` object. When present, `location` and `workspaceName` describe where the action would run. A routine can still use its original workspace after the chat switches. `external: true` marks a tool with its own approval rule, such as an MCP tool, a routine change, a search of other chats, a page read or a read of service logs. Its request omits `location` and `workspaceName`. `outsideProject: true` marks a file tool on this machine whose path leads out of the project. For an MCP web server, `serverUrl` gives the address at the time of the request, masked as in Settings. With `discourse: true`, the card links topic, category and post IDs to that forum. For a routine change, `routine` holds the `name`, `prompt`, `schedule`, and any `condition` and `workspaceName` that would be saved, with the same escapes as `arguments`. The approval’s `taskId` is the Pi task ID of the waiting call, and `arguments` is the call's arguments as indented JSON with characters that have no visible shape or change the text direction written as `\uXXXX` escapes. `hiddenCharacters: true` means that something was escaped, and `stale: true` marks a request made under an earlier project, grant or external tool scope. This includes a changed MCP tool definition. `park` is the sequence number of the park that the call sleeps on, which grows each time the same call asks again. Send it back with the decision, so the route decides only the request that the user saw. A specialist's request appears in the specialist's own snapshot and in the parent's, where its task in `delegations` lists it in `approvals` as `{name, approval}`, with the specialist's tool name and the same `park`. The parent's stream sends a new snapshot when those requests change, so a client can show them without following the specialist. Post the decision to the specialist's conversation, `delegation.conversationId`. Unlike input, patches and stops, approvals work on a delegated child's ID.

To select Grok or OpenCode Go, pass the ID from `/models` as `model` when creating a chat. For OpenCode Go, new requests to `/messages`, `/answers`, `/side-questions` and `/resume` require that ID as `expectedModel`. Omitting it returns 409.

Model and thinking settings are durable per conversation and can change between runs. Each generation request tells the assistant the configured provider, model ID and thinking setting (including Auto). The provider may resolve that ID differently. This context stays out of the transcript. Use a level from the selected model’s `thinkingLevels`, or send JSON `null` for Auto. Switching models keeps a compatible level and resets an unsupported one to Auto. An explicitly requested unsupported level returns HTTP 400. Requests to change runtime settings during a run return HTTP 409.

The snapshot’s `contextWindow` describes the selected model’s capacity and the tokens in the current committed context. Pi’s latest applicable response supplies the token count. New messages after that response and context changes such as compaction can require an estimate.

During model backoff, `retry` contains the failed `attempt` (starting at 1), Unix times in milliseconds for when the wait was scheduled (`from`) and when the next try is due (`at`), and a public `reason` such as `rate_limit`. Active `compactions` list each summary task’s `taskId`, `trigger`, `blocking`, `attempt`, and optional `retry: {from, at, reason}`. A blocking task holds the response. A background summary can continue after the reply is complete, so use `status` for the conversation’s run state. A fresh connection receives the current schedules and tasks in its baseline. Subsequent deltas remove a retry when its wait ends and remove a task when it settles.

`lastCompactionFailure` records the failed task’s ID, trigger, and public reason until a summary succeeds. The context-window panel shows it as a past failure. A run ending with `error: "model error"` also includes `failureReason`. These reasons come from a fixed vocabulary, with `unknown` for unrecognized diagnostics.

Session info covers the conversation’s recorded history, including entries outside the current context. The `tokens` and `cost` totals include the usage recorded in `models` and, when present, `tools` for this chat. Both totals exclude automatic title generation. For a chat with specialists, the browser shows their usage separately and includes it in the displayed total. Input includes fresh tokens, cache reads and cache writes. The model breakdown lists these separately. Cost uses the provider’s reported cost when available and Pi’s pricing estimate otherwise. The estimated cache re-billed amount is part of that cost. Model and tool times sum recorded message durations. A missing duration makes that role’s time unavailable.

When a snapshot includes `steering`, send its `steering.inputId` as `steerId` with text and a fresh request ID to guide that response. By default the message joins the current work after the tool round, or starts a new reply if the answer finishes first. Add `followUp: true` to wait for a separate reply. Follow-ups run one at a time in submission order. They require `steerId`, and both modes accept text only. Invalid combinations return 400. Keep the same target and mode on retries. A stale target returns 409.

Pending text appears in `steering.queued`, with `followUp: true` on messages waiting for a separate reply. Stop discards pending text. If the run fails, times out or stops because a restart interrupted OpenCode Go, the snapshot lists the text in `undelivered` until the user resumes, sends another message or dismisses it. `POST /conversations/:id/resume` includes it in its request, except items with `earlier: true`, which belong to an earlier run or were queued when their workspace was switched off.

Generate a unique request ID for each new message, such as a UUID. Use 1–128 ASCII letters, digits, hyphens or underscores. Send `attachments` in selection order. Each item is an upload UUID string, at most once per message, or an inline text file with `name` and `text` strings. The prompt and formatted text files share the message limit. Count each text file as `File:`, one space, its name, a newline and its contents. Add two newlines before each file when text already precedes it. The host adds quoted names and file boundaries for the model only. Those extra characters do not count against the limit. Retry with the same ID, text and ordered attachments.

HTTP errors carry `{error,code?}`. A busy conversation returns 409. The concurrent run limit returns 429. If a reply was lost, keep the original ID through temporary rejections. A 409 with `submission_conflict` or `workspace_revision_conflict` means the original request can no longer be used. Review the chat and workspace before sending with a new ID.

Request bodies allow 128 KiB, except for extension routes (8 MiB), uploads and add-on files (10 MiB). Message text allows 32,768 characters. A message can reference up to four originals totaling 20 MiB. The host checks the file signature against its declared type and accepts PNG, JPEG, GIF, WebP, PDF, and UTF-8 text as `text/plain`. Of a text over 32,768 characters the model receives the first 16,000 and the last 8,000. Images are limited to 32 megapixels. The model receives a still image up to 2,000 pixels on each side and 2 MiB after base64 encoding. Preparing one image can take up to 20 seconds. After that the message fails with HTTP 400 and names the file. The transcript shows when Pilot turns an image upright, takes a still frame, removes photo details such as the location, resizes it, or changes its encoding. The attachment link opens the original.

PDF processing runs locally. Pilot extracts text in page order and, for image-capable models, renders each page at 1,536 pixels on its longer edge. A PDF must have 1–12 pages and at most 32,768 characters of extracted text. For text-only models, this includes filled form fields and typed annotations. Text beyond the edge of a page is left out. If a PDF names a Chinese, Japanese or Korean font without including it, those characters are missing from the page picture, but the model still gets them as text. Rendered images allow 3 MiB of encoded data per page and 6 MiB per PDF. A message can carry up to 12 MiB of prepared attachment content. Oversize or password-protected documents produce an error before model submission. For a scan with no selectable text, choose an image-capable model. The transcript records whether the model received text, page images, or both. When only some pages have selectable text, it shows how many. The original is retained in the private `uploads/` directory, including when a subsequent message submission fails.

On every SSE connection the server sends a `snapshot` event containing `{version,snapshot}`. By default, each later event replaces the displayed window. With `?compact=1`, an unchanged committed window produces an `update` event with the same envelope and all snapshot fields except `messages`. Reuse the messages from the latest full snapshot on this connection. `version` is 1 unless the snapshot has `pendingQuestion`, when it is 2. The field holds the open question when it is no longer in `messages`, and a client that does not show it can treat both versions alike.

With `?delta=1`, subsequent changes send a `delta` event containing `{version,revision,edits}`. As above, `version` is 2 while the resulting snapshot has `pendingQuestion`, and 1 again afterwards. Delta mode takes precedence if both flags are set. Each revision advances by one from the full snapshot at revision zero. The edits apply in order to the previous public JSON snapshot. A revision is sent only when the snapshot changes.

| Edit | Effect |
| --- | --- |
| `["set",path,value]` | Set an object property or replace an existing array element |
| `["delete",path]` | Remove an object property |
| `["slice",path,start,end,tail]` | Keep the range from `start` (inclusive) to `end` (exclusive), then concatenate `tail` of the same type. Strings use UTF-16 code units. Arrays use element indices |

A path is an array of object keys and array indices from the snapshot root. Apply a delta only to the same connection's replica with the expected revision. On invalid data or `resync` with `{version:1}`, discard the replica and open a new connection for a full snapshot. Revisions are local to a connection.

The upstream watch captures the initial view and subsequent changes together. The adapter coalesces updates for slow consumers. Event streams set `Cache-Control: no-store, no-transform` and `X-Accel-Buffering: no` to discourage buffering and recompression by proxies. Every 8 seconds a delta stream sends a `ping` event with `{}` as its data. Other streams send a heartbeat comment. Partial text, live tools and live searches (`liveSearches`) are transient fields, while `messages` contains committed entries. A disconnected client can open a new stream for a fresh snapshot. The server closes the stream after sending `resync`. Disconnecting leaves the run active. For a client that accepts deflate, the first frame is compressed, as `GET /conversations/:id` is. Later frames are stored uncompressed inside the same stream, so the size of an update never reveals whether attacker-influenced text matches private chat. A client that does not accept deflate, or refuses it with `q=0`, gets the whole stream uncompressed.

## Trust boundary

Run Pilot under a dedicated unprivileged user with private local storage. On Unix, an existing data directory must have owner-only permissions (0700). Keep the token file, passkey store, and setup or recovery codes owner-only. Session cookies are host-only, HttpOnly and SameSite=Strict, and carry Secure on the configured HTTPS origin. They expire 30 days after the last use in token mode and 12 hours after sign-in in passkey mode. The host keeps up to 32 sessions. `sessions.json` in the data directory holds a digest and the end of each, so a restart signs nobody out, and the file lets nobody in. Signing out revokes a session. To rotate the token in token mode, stop the server, move the old token to a private location, then start Pilot to generate a fresh token. This ends every session too.

All signed-in sessions share one workspace. Passkey mode requires fresh confirmation for key changes, connecting Telegram, [granting MCP access](#mcp-tools), enabling **This machine** and opening an existing folder on it. An in-process extension runs with the OS privileges of the service user. With the Docker project tools enabled, those privileges include the service user's access to the Docker engine, which is root-equivalent on a rootful engine, as [Project tools and shells](#project-tools-and-shells) describes. Enable only trusted extensions at startup and enable only the tools you need. Configure `pilot.workspace` with a dedicated, operator-controlled directory of shareable text files. Keep secret files out of that directory and prevent untrusted local users from changing its layout. The reader rejects traversal, dotfiles and symlink escapes but canonical path checks depend on trusted parent directories. [Skills](using-pilot.md#skills) are instructions for every chat. A command that runs on **This machine** has the rights of the service user, so it can also write one.

The store contains conversations and tool outputs in plaintext. Protect filesystem access and backups. Remote model providers receive the context submitted to their models. The local echo can exercise the UI and runtime without a network model call.

Web pages, documents, forwarded messages and tool results can contain instructions meant for the model. Pilot tells the model to treat them as data, but does not rely on that. The approvals for project actions, hidden files, service logs, searches of your other chats, [MCP tools that may change data](#mcp-tools) and [routine changes](#routines) apply when a tool executes, whatever led to the call, and also in delegated tasks and scheduled runs.

Once a chat or any of its delegated tasks uses MCP or searches your other chats, or if the chat starts from another chat’s answer, `read_url` asks before sending Jina Reader a new address, even in YOLO mode. This includes a lookup requested in the same round as the page, in either order. Links in your own messages or a routine’s prompt can go through without asking. Quoted lines and Telegram forwards don’t count as yours. A successful approved read covers further parts of that page in the same chat or task.

Your model provider’s search can still open pages. It can send private text without asking, as can Exa searches and read-only MCP tools. In YOLO mode, so can repository clones and commands that reach the network. With [web access off](using-pilot.md#keep-a-chat-off-the-web), MCP servers marked `"offline": true` can still receive private text. Use YOLO and `"approval": "never"` only where a misled model could do no lasting harm.

Give Pilot a hostname of its own, not just a port of its own. Browsers ignore the port when they send a cookie, so a service on another port of the same hostname can receive Pilot’s session cookie and use it until the session ends. This also applies on `127.0.0.1`, for example to a development server that you open there. [Shared hostnames](deployment.md#enable-https-and-sign-in)

## Quiesced backup and restore

Before updating, stop local background jobs and Pilot. Copy the entire data directory, including SQLite sidecars. If you need to return to the previous release, restore this backup. A newer release can change the format of `durable.sqlite` when it first opens the file, and the older release then refuses to open it. A release from before web access could be turned off ignores that setting, so its chats have web access again, and it does not start with a custom module that exports `offline`. Keep the archive private. [Backup and restore](backup.md) covers MCP program files, credentials and expired sign-ins.

Pilot takes an exclusive SQLite transaction in a separate `owner.sqlite` file before opening the durable store. The OS releases the lock on process exit. Keep the file in place while Pilot runs and use a local filesystem with SQLite-compatible locking. The host test opens a quiesced copy independently and verifies conversation content, settings, the submission receipt and token. Run `pnpm exec vitest run packages/server` to repeat the host tests.
