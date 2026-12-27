# Back up and restore a local Pilot store

Stop the Pilot host with Ctrl+C in its terminal or send SIGTERM to its process. Wait for the process to exit, which can take up to 30 seconds while running work finishes. Keep all hosts using the directory stopped for the entire backup. SQLite can store committed data in sidecar files.

From the project root, the following backs up the default data directory to a new private directory. Substitute your configured `storage.data_dir` if you changed it.

```sh
umask 077
mkdir -p "$HOME/pilot-backups"
backup_dir=$(mktemp -d "$HOME/pilot-backups/store.XXXXXX")
tar -czf "$backup_dir/data.tar.gz" -C ./data .
```

The archive contains conversations, original uploads, any access token and passkey store, any saved ChatGPT refresh credential, the token of a Telegram bot connected in Settings and any data that host extensions keep under `extensions/`. Keep it private. Save the matching config, agent instruction file, workspace files and any Docker project volume separately as needed, and provision any provider credentials through your usual secret store. Record the Pilot commit (`git rev-parse HEAD`) with the backup.

The archive also includes the saved workspace settings and local projects under `projects/`. Stop any applications writing into those folders before taking a consistent snapshot. Back up local Docker volumes and databases from the service account’s Docker engine separately.

For an SSH workspace, back up `projects_root` and any separately mapped project directories on the development machine. Include uncommitted source, Compose files and the data in each application's Docker volumes or databases. Use database dumps or stop the relevant writers for a consistent copy. Stopping Pilot closes its connection while detached services can keep writing on the development machine. Keep the dedicated SSH identity and verified host key with the private deployment configuration. After a restore, open a new chat if the machine or project directory identity changed. [Persistent development accounts](deployment.md#use-a-persistent-development-account)

Restore into a new private directory. Use only backups from a trusted source.

```sh
restore_dir=$(mktemp -d "$HOME/pilot-restore.XXXXXX")
tar -xzf "$backup_dir/data.tar.gz" -C "$restore_dir"
```

Point `storage.data_dir` in a copy of your configuration to the restored directory, keeping paths to the agent instruction file and extension configuration valid. Start the host with `PILOT_CONFIG=/absolute/path/to/restored-config.toml pnpm start` (write `pnpm dev` instead of `pnpm start` if that is how you run Pilot), sign in and open a known conversation to check its history and settings. Use the restored token in token mode or a passkey enrolled at the configured hostname in passkey mode. In-memory browser sessions expire on restart. [Passkey recovery and hostname changes](server.md#sign-in-with-a-passkey)

Pilot ties chats and routines to the exact folder of a local project, and a restored folder is a new one. To go on working in such a chat, finish or stop its reply, click the workspace name and switch to **No workspace**, then back to **This machine** and the same project. The chat's approvals are manual again after that, and it can no longer resume an interrupted reply, so send a new message. Delete the routines that work in such a project and create them again. Look for one-time routines there that were due in the meantime.

An unfinished run resumes when Pilot opens the restored store, unless its time has run out. Each run gets 20 minutes by default (`runtime.run_timeout_ms`). The clock starts when Pilot accepts the message and keeps running while Pilot is stopped. Workspace approvals pause it, and Bash commands and Git clones use their own timeouts. Pilot stops expired runs at startup, and their chats show that the response reached its time limit. Pending workspace approvals stay open. To continue an expired run, or an OpenCode Go request that the backup captured during model generation, choose **Resume response** in the chat. Overdue routines catch up, and a Telegram bot connects again, also before you sign in. Stop the original before activating a restored server, and account for outstanding external actions before enabling their extensions. Keep the original directory until you have verified the restore.
