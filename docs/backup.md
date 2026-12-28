# Back up and restore a local Pilot store

Before stopping Pilot, copy any unsent text you need on another machine or at a new address. Drafts stay in the browser tab and are absent from the backup.

Stop local background jobs and other programs writing to the data directory. Jobs can outlive Pilot. Stop the host with Ctrl+C or SIGTERM and wait for it to exit (up to 28 seconds). Keep it stopped throughout the backup. SQLite can store committed data in sidecar files.

From the project root, the following backs up the default data directory to a new private directory. Substitute your configured `storage.data_dir` if you changed it.

```sh
umask 077
mkdir -p "$HOME/pilot-backups"
backup_dir=$(mktemp -d "$HOME/pilot-backups/store.XXXXXX")
tar -czf "$backup_dir/data.tar.gz" -C ./data .
```

The archive contains conversations, original uploads, any access token and passkey store, any saved ChatGPT refresh credential, the token of a Telegram bot connected in Settings, the keys and sign-ins of MCP servers, local projects under `projects/`, skills under `skills/`, workspace settings, and host extension data under `extensions/`. It includes MCP programs’ `mcp-home/` folders only when they live in the data directory. With the systemd unit they live in `$CACHE_DIRECTORY` instead. Back up any files you need there separately. Keep the archive private. Save the matching config, any file named by `mcp.config`, the agent instruction file, workspace files, Docker volumes and databases separately as needed, and provision any provider credentials through your usual secret store. Record the Pilot commit (`git rev-parse HEAD`) with the backup.

For an SSH workspace, back up `projects_root` and any separately mapped project directories on the development machine. Include uncommitted source, Compose files and the data in each application's Docker volumes or databases. Use database dumps or stop the relevant writers for a consistent copy. Stopping Pilot closes its connection while detached services can keep writing on the development machine. Keep the dedicated SSH identity and verified host key with the private deployment configuration. After a restore, open a new chat if the machine or project directory identity changed. [Persistent development accounts](deployment.md#use-a-persistent-development-account)

Restore into a new private directory. Use only backups from a trusted source.

```sh
restore_dir=$(mktemp -d "$HOME/pilot-restore.XXXXXX")
tar -xzf "$backup_dir/data.tar.gz" -C "$restore_dir"
```

Stop the original host and account for outstanding external actions before enabling their extensions. Point `storage.data_dir` in a copy of your configuration to the restored directory, keeping paths to the agent instruction file and extension configuration valid. Overdue routines and Telegram can restart before you sign in. Start the host with `PILOT_CONFIG=/absolute/path/to/restored-config.toml pnpm start` (write `pnpm dev` instead of `pnpm start` if that is how you run Pilot), sign in and open a known conversation to check its history and settings. Use the restored token in token mode or a passkey enrolled at the configured hostname in passkey mode. In-memory browser sessions expire on restart. [Passkey recovery and hostname changes](server.md#sign-in-with-a-passkey)

Pilot ties chats and routines to the exact folder of a local project, and a restored folder is a new one. To go on working in such a chat, finish or stop its reply, click the workspace name and switch to **No workspace**, then back to **This machine** and the same project. The chat's approvals are manual again after that, and it can no longer resume an interrupted reply, so send a new message. Delete the routines that work in such a project and create them again. Look for one-time routines there that were due in the meantime.

At startup Pilot resumes unfinished runs except expired runs and OpenCode Go replies and summaries interrupted by the restart. For those, choose **Resume response** or **Try again** in the chat. The 20-minute default (`runtime.run_timeout_ms`) includes downtime. Pending approvals stay open and pause the clock. Bash commands and Git clones have their own timeouts. Keep the original directory until you have verified the restore.
