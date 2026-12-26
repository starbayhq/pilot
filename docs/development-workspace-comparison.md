# Local and SSH development workspaces

**For a trusted single-user installation, enable This machine.** The chat service runs an approved command as its own unprivileged OS user, in the project folder the owner selected. SSH is worth choosing when builds need another machine or their code should run under a separate account.

Choose locations in **Settings → Workspace**. All locations are off by default. [Workspace settings](../packages/server/src/workspace-locations.ts) · [Local and SSH runner](../packages/server/src/development-workspace.ts)

## What differs

| Question | This machine | SSH machine |
| --- | --- | --- |
| Who runs a command? | Pilot starts Bash directly as the OS user running the chat service. | Pilot logs in as the configured development user and starts Bash there. That account can be on the same server or a separate machine. |
| Where do I find my code and containers? | The project is an ordinary folder on the Pilot machine. For Docker projects, use that account’s Docker engine to see the containers and volumes. | The project folder, dependency caches, containers and volumes belong to the development account. Sign in there to inspect them. |
| What can an approved command reach? | Files accessible to the Pilot service user, including its chat database, saved model login, API keys and tokens. Selecting a project sets the starting folder. | Files accessible to the development user, including its other projects. Keeping Pilot’s private files outside that account’s permissions separates chat data from builds. |
| What does the operator maintain? | A writable projects folder and the tools needed for the work, such as Git and rootless Docker. Builds share the chat host’s CPU, memory and disk. | The same project tools, plus an SSH account, client key and verified host key. A separate account on the same host still shares its hardware. A second machine gives builds their own capacity. |

## A web app that keeps running

Both can download dependencies, reuse the same checkout from a later chat and leave a web app running. Docker or a user service manager keeps the app alive after the launching command finishes. Closing the chat or SSH connection leaves a detached container running. A loopback address such as `127.0.0.1:3000` belongs to the machine running the app. [Workspace lifecycle](adr-development-workspace.md#what-keeps-running)

## When to choose each

For a personal installation used for trusted projects, enable **This machine**, keep the usual command approvals, and use `pilot-scratch` or a named folder across chats. The important judgment is whether the owner trusts the code they ask Pilot to run. Approving a package install can also run scripts supplied by that package with the Pilot service user’s permissions.

Choose **SSH machine** for an unfamiliar build that should have no access to the chat store, or for a workload large enough to compete with the other services on the Pilot machine. The separation of accounts was the reason for Pilot’s original SSH design. Persistent projects, workers and long-running services are useful in either setup.

## Choosing a workspace

**Choose once in Settings.** The signed-in owner enables the locations Pilot may use. Saving applies the default immediately to new chats. Pilot keeps the preference on the server across browsers, devices and restarts. The owner can return to Settings at any time.

### Settings → Workspace

A fresh installation starts with local and SSH execution off. The first location the owner enables becomes the default. A default picker appears when there is more than one choice.

```text
Run project tools on
[x] This machine     pilot@app-server
[x] SSH machine      pilot-dev@build-box

Default for new chats    [ This machine ▾ ]
                         [ Save changes ]
```

- **This machine** shows the actual hostname, OS user and projects folder. The panel explains the consequence before enabling it. For the account in the example, it says “Commands run as pilot and can read this account’s files, including chats, the saved model login, API keys and tokens.”
- For first-time SSH setup, expand **Advanced**. Once configured, **SSH machine** appears in the main list with its login and remote projects folder. Enabling it checks the connection, pinned host key and folder before saving. An unsuccessful check keeps the previous selection and shows the reason.

### Starting a chat

In a new chat, the composer shows the destination and project together, for example **This machine · pilot-scratch**. In an existing chat, the workspace appears beside the title. On narrow screens, local projects show just the project name. Click the workspace name to see the full destination and select an enabled location or **No workspace**. The browser remembers the last project separately for each location and suggests `pilot-scratch` on first use.

The first message pins the chat to the location and project shown in the composer. If that location was disabled in another browser, the composer asks the owner to pick an enabled one. Follow-up prompts and workers use the pinned location. **Settings → Workspace** sets the default approval mode for new chats. **Runtime → Workspace approvals** lets you choose the mode for each chat.

### Changing the setting later

| Owner action | Behavior |
| --- | --- |
| Select **Switch workspace** in an idle chat | Keep the transcript and model. Start with manual approvals. Files, existing schedules and detached services remain in the original location. |
| Change the default from local to SSH | New chats open on SSH. An existing local chat and its worker keep using local while it is enabled. Identically named projects on the two machines have separate files. |
| Disable a location | Block new tool calls there, cancel pending approvals and request cancellation of active calls. Chat history stays readable. The UI explains which location a chat needs. Detached Docker services keep running until explicitly stopped. |
| Lose the SSH connection | Mark that location unavailable and keep the chat bound to it. Let the owner retry on the same destination when it returns. To continue locally, select **This machine** and confirm the switch. |

With one location checked, new chats use it automatically. Unchecking every location turns workspace tools off. Re-enabling a location lets a chat use its original project again once its identity is verified. Interrupted commands require a fresh request.
