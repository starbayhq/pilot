# Back up and restore a local Pilot store

Copy any drafts you need on another machine or at a new address. They stay in the browser tab. For the supplied systemd unit, use the [deployment commands](deployment.md#update-and-back-up).

Stop local background jobs and other programs writing to the data directory. Jobs can outlive Pilot. Stop the host with Ctrl+C or SIGTERM and wait for it to exit (up to 28 seconds). Keep it stopped throughout the backup. SQLite can store committed data in sidecar files.

From the project root, the following backs up the default data directory to a new private directory. Substitute your configured `storage.data_dir` if you changed it.

```sh
umask 077
mkdir -p "$HOME/pilot-backups" &&
  backup_dir=$(mktemp -d "$HOME/pilot-backups/store.XXXXXX") &&
  tar -czf "$backup_dir/data.tar.gz" -C ./data .
```

## What the archive holds

Keep the archive private. It includes chats, original uploads, workspace settings, local projects, skills, add-ons, extension data and any saved access token, passkey records and Telegram bot token. The files `chatgpt-auth.json` and `grok-auth.json` can contain access and refresh tokens. The file `providers-auth.json` contains model overrides and any API keys entered in Settings. Keep these files private (mode `0600`).

| MCP files in the data directory | What they hold |
| --- | --- |
| `mcp.json` | Servers added in Settings, including any keys you entered directly. |
| `mcp-oauth.json` | Pending sign-ins, OAuth client details (including secrets), access tokens and refresh tokens. Forums with their own MCP server use this file. |
| `mcp-discourse-*.json` | One profile per Discourse program connection, with the forum address, client ID and user API key. |
| `logbook-folders.json` | Logbook folders where Pilot may add notes without asking. |
| `mcp-tools.json` | Cached tool definitions and server instructions. Pilot refreshes them at startup. |
| `mcp-home/` | Programs’ files, which can include keys. If `CACHE_DIRECTORY` is set, save its `mcp-home/` separately. The supplied unit puts it in `/var/cache/pilot/mcp-home/`. |

Record the Pilot revision (`git rev-parse HEAD`). Save the matching config, the separate file named by `mcp.config`, agent instructions and any external workspace files. Supply environment variables again on the new host, including keys referenced as `${NAME}`.

For SSH, save `projects_root` and separately mapped directories, including uncommitted work and Compose files. Keep the SSH identity and verified host key with your private config. Back up Docker volumes and databases separately. Detached services can keep writing after Pilot stops, so stop them or use database dumps. [Persistent development accounts](deployment.md#use-a-persistent-development-account)

## Restore a trusted backup

Keep the original host stopped. Set `backup_dir` to the directory holding the archive and extract it into a new private directory.

```sh
restore_dir=$(mktemp -d "$HOME/pilot-restore.XXXXXX") &&
  tar -xzf "${backup_dir:?Set backup_dir to the backup directory}/data.tar.gz" -C "$restore_dir"
```

Point `storage.data_dir` in a copy of the config to the restored directory. Check paths to instructions, extensions and programs. Pilot finds its Discourse profiles by filename in the restored directory. Leave their `--profile` arguments alone.

**Before starting Pilot**, check which commands and connections the backup enables and which actions already happened. Add-ons, MCP programs, Telegram and overdue routines can start before you sign in. An old backup can also bring back an old workspace token or a passkey you removed. [Passkey recovery and hostname changes](server.md#sign-in-with-a-passkey)

Start the matching build with `PILOT_CONFIG=/absolute/path/to/restored-config.toml pnpm start` (or use `pnpm dev` for development). Sign in with the restored token or a passkey for that hostname. Check a familiar chat and its attachments.

**Check Settings → Account.** A backup can restore tokens you removed from Pilot. Disconnect any accounts you no longer use. If a provider rejects a restored token, reconnect [ChatGPT](server.md#connect-chatgpt) or [Grok](server.md#connect-grok).

**Check Settings → MCP.** Restoring files cannot undo a key revocation or token rotation on the service. For **Sign-in needed**, expand the server and choose **Sign in**. If the Discourse program’s key no longer works, remove the entry and [connect the forum again](server.md#connect-a-discourse-forum). Test by reading a topic. **Ready** only confirms that Pilot got the tool list.

A restored local project has a new folder identity. In an idle chat, switch to **No workspace**, then back to **This machine** and the project. Approvals are manual again and you can no longer resume an interrupted reply. Send a new message. Check for missed one-offs. Pause the project’s old recurring routines before recreating them in the restored project. For SSH, start a new chat if the machine or project identity changed.

At startup Pilot resumes unfinished runs except expired runs and interrupted OpenCode Go replies and summaries. For those, choose **Resume response** or **Try again** in the chat. The response deadline (`runtime.run_timeout_ms`) includes downtime and defaults to 40 minutes with a project or 20 minutes without one. Pending approvals stay open and pause the clock. Bash commands and Git clones have their own timeouts. Keep the original directory until you have verified the restore.
