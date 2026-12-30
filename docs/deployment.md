# Deploy Pilot on a Linux server

This guide uses a Debian or Ubuntu DigitalOcean Droplet and `https://home.example.com/ai/` as the example URL. Substitute a hostname you control throughout. Caddy handles HTTPS and forwards `/ai` and its descendants to Pilot on `127.0.0.1:1969`. systemd runs Pilot as the `pilot` user and keeps its SQLite store and uploads in `/var/lib/pilot`.

The unit uses a private systemd-managed compile cache in `/var/cache/pilot` with mode `0700`. To disable it, set `NODE_DISABLE_COMPILE_CACHE=1` in `/etc/pilot/environment` and restart the service.

## Prepare the Droplet

1. Point the `home.example.com` A record to the Droplet's public IPv4 address. Add an AAAA record if the Droplet also serves the site over IPv6. [DigitalOcean DNS records](https://docs.digitalocean.com/products/networking/dns/how-to/manage-records/)
2. Allow inbound TCP 80 and 443 for Caddy, and allow SSH from your administration network. Keep 1969 and the ChatGPT sign-in listener on 1455 private. Allow outbound DNS and HTTPS for certificate issuance and provider requests. [DigitalOcean Cloud Firewall rules](https://docs.digitalocean.com/products/networking/firewalls/how-to/configure-rules/)

Install Git and the prerequisites for the official Node.js Linux binary.

```sh
sudo apt-get update
sudo apt-get install -y ca-certificates curl git libatomic1 xz-utils
```

Install [Node.js 26.13.1](https://nodejs.org/en/download) system-wide, then run `sudo npm install --global pnpm@12.30.1`. The supplied unit uses `/usr/local/bin/node`. If you install Node elsewhere, set `ExecStart` to its absolute path on the server. Install [Caddy as a system service](https://caddyserver.com/docs/install#debian-ubuntu-raspbian).

## Build and configure Pilot

Run these commands from an account with sudo and read access to the revision you want to deploy. Use a new checkout at `/opt/pilot` and substitute your repository URL if you use a fork or SSH access. If `umask` prints something stricter than `0022`, run `umask 022` first, also before each update, or the `pilot` user can’t read the files.

```sh
sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 0755 /opt/pilot
git clone https://github.com/starbayhq/pilot.git /opt/pilot
cd /opt/pilot
pnpm install --frozen-lockfile
pnpm build --base=/ai/

sudo useradd --system --user-group --home-dir /var/lib/pilot --no-create-home --shell /usr/sbin/nologin pilot
sudo install -d -o root -g pilot -m 0750 /etc/pilot
sudo install -o root -g pilot -m 0640 deploy/linux/pilot.toml /etc/pilot/config.toml
sudo install -m 0644 deploy/linux/pilot.service /etc/systemd/system/pilot.service
sudo systemctl daemon-reload
```

The `--base=/ai/` option sets the path for both the browser build and server routes. Keep `server.origin` in `/etc/pilot/config.toml` as `https://home.example.com` for the browser's Origin header and passkey verification. If you choose another hostname, update the DNS, Caddy site address, and `server.origin`. If you choose another path, update the Caddy matcher and the build flag. Path segments can contain letters, digits, underscores and hyphens, as in `/tools/ai/`.

For API-key models, set the model in `/etc/pilot/config.toml` and put the matching environment variable in `/etc/pilot/environment`, owned by root with mode `0600`. The unit loads that file at startup. To connect ChatGPT from the browser, leave `runtime.openai_model` unset. [Model and ChatGPT configuration](server.md#configuration)

## Enable HTTPS and sign in

On a fresh Caddy installation, install the supplied site configuration. If Caddy already serves `home.example.com`, add the `@pilot` matcher and its `handle` block to that site and keep the existing fallback. Serve only mutually trusted apps on the same origin. Browser code at other paths on `home.example.com` can make same-origin requests to Pilot. A different port does not separate a service from Pilot either. Browsers ignore the port when they send a cookie, so a service on any port of `home.example.com` can receive Pilot’s session cookie. If you do not trust every service on that hostname with your Pilot session, give Pilot a hostname of its own.

```sh
sudo install -m 0644 deploy/linux/Caddyfile /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
sudo systemctl enable --now pilot
```

Once Pilot is listening and Caddy has obtained the certificate, check both URLs.

```sh
curl -fsS http://127.0.0.1:1969/ai/healthz
curl -fsS https://home.example.com/ai/healthz
```

Both health checks return `{"ok":true}`. Caddy obtains and renews the public certificate when DNS and the inbound ports are ready. Use `sudo journalctl -u caddy -u pilot -n 50` to check startup. [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https)

If a Caddy restart stalls, close any open Pilot tabs. By default Caddy waits for active requests to finish, and a chat keeps its event stream open even when idle.

Open `https://home.example.com/ai/` and enroll your passkey with the code from `sudo cat /var/lib/pilot/passkeys/setup-code`. The setup code expires after ten minutes. Restart Pilot to issue a fresh code before enrollment. Add a backup passkey in Settings. For an initial browser check, send a message with **Local echo** and reload the chat URL after the reply arrives.

If you configure `auth = "token"` instead, read `/var/lib/pilot/access-token` on the host. To run passkey recovery under systemd, temporarily add `PILOT_PASSKEY_RECOVERY=1` to `/etc/pilot/environment` and restart `pilot`. Follow the recovery flow with `/var/lib/pilot/passkeys/recovery-code`, then remove the setting and restart. [Sign-in and recovery](server.md#sign-in-with-a-passkey)

### Connect ChatGPT from your browser

Connect the workspace once from **Settings → Account → Connect ChatGPT**. Approve access in the OpenAI tab. If that tab says **This site can’t be reached**, copy its entire address and paste it into **Return link** in the original Pilot tab. Once Pilot shows **Connected**, the saved connection works across devices. [Connect ChatGPT](server.md#connect-chatgpt)

### Connect Grok from your browser

For a private, single-user workspace, leave `OPENAI_CUSTOM_HEADERS` unset and choose **Settings → Account → Connect Grok**. Approve the code with xAI, then select a Grok model in the chat’s **Runtime** menu. Grok sign-in needs no inbound callback port. Scheduled runs use the model selected in that chat. [Connect Grok](server.md#connect-grok)

## Configure a developer workspace

Open **Settings → Workspace** to choose the allowed locations and the default for new chats. All locations are off by default, even if you configure SSH or Docker in TOML.

### Run projects on the Pilot host

Enable **This machine** and choose **Save changes**. In passkey mode, confirm with your passkey. Pilot starts Bash directly as its service account on Linux or macOS. The panel shows the actual user, host and projects directory. Approved commands, including package install scripts, have this account’s access to the chat database, saved model login, and the API keys and tokens in Pilot’s configuration and environment, such as `/etc/pilot/environment` values that the service loads. The bundled service writes local projects under `/var/lib/pilot/projects/`. With the default source checkout configuration the path is `data/projects/`. You can also [open folders elsewhere](using-pilot.md#open-an-existing-folder) that the service account can write to. The packaged Linux service hides `/home`, so keep such folders elsewhere, for example under `/srv`, and allow them with `ReadWritePaths=` in a systemd drop-in. Pilot refuses a folder that contains its data directory. To open such a checkout, stop Pilot, move the data directory out of it, set `storage.data_dir` to the new path and start Pilot again. The default tools include `pilot.bash` and `pilot.coding`; if you use a strict `extensions.enabled` allowlist, include both there.

Pilot passes a limited set of service environment variables to both foreground commands and local background jobs. These include `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`, `LC_MESSAGES`, `TZ`, `XDG_RUNTIME_DIR`, `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_TLS`, `DOCKER_TLS_VERIFY` and `DOCKER_CERT_PATH`. Keep credentials out of those values. Set other build variables in the project or command. This limits accidental sharing of provider and connector keys. Commands still have the service account’s file access. Use a separate development account for untrusted builds.

Start a new chat and select or name a project in **Runtime**. The first send creates the folder. Ask Pilot to run `pwd` to see exactly where it is working. Docker is optional for native tools. To start containers, give the service account access to its own rootless Docker engine and install the Docker CLI. Detached containers, images and named volumes live on that engine. The packaged systemd unit needs its rootless socket exposed as described below. [Connect the Docker engine](#connect-the-docker-engine)

### Use a persistent development account

For projects that download dependencies or run services between tool calls, choose `extensions.development_workspace`. The terminal, file tools and developer workers for a chat use the same Linux account and project directory. The account can access its other projects and network. Use a dedicated machine or account with its own Docker daemon, separate from Pilot's database, credentials and SSH key. On a shared host, give the development account ordinary user permissions and keep the Pilot account, sudo access and the host's rootful Docker socket outside its reach.

1. Create an unprivileged account such as `pilot-dev` that owns `/home/pilot-dev/projects`. Install Bash and Node.js 18 or newer. Noninteractive SSH logins must find `node` on PATH and keep stdout quiet. For Docker workloads, install rootless Docker for that account, enable its systemd user manager with linger, and select its rootless Docker CLI context. In a fresh noninteractive login, `docker info --format '{{json .SecurityOptions}}'` should include `name=rootless`. [Docker rootless installation](https://docs.docker.com/engine/security/rootless/)
2. Install the OpenSSH client on the Pilot host and give the service account a dedicated key for that login. Install its public key in the development account's `authorized_keys`. Verify the server's host key through a trusted channel and add it to a known-hosts file readable by Pilot. A `development.ssh` next to Pilot's configuration can specify the destination and key files.

   ```sshconfig
   Host development
     HostName devbox.example.com
     IdentityFile /var/lib/pilot/ssh/development
     IdentitiesOnly yes
     UserKnownHostsFile /var/lib/pilot/ssh/known_hosts
   ```

   On the Pilot host, check the same noninteractive login its service will use. The packaged unit hides `/home` and `/run/user`, so keep the client key and pinned hosts file in a service-readable location such as the one above. For a workspace using Docker Compose, verify the account, project directory, Node, rootless engine and Compose in one login.

   ```sh
   sudo -u pilot -H ssh -T -F /etc/pilot/development.ssh \
     -o BatchMode=yes -o StrictHostKeyChecking=yes -o ClearAllForwardings=yes -l pilot-dev development \
     'set -e; id -un; cd /home/pilot-dev/projects; test -w .; node --version; docker info --format "{{json .SecurityOptions}}"; docker compose version'
   ```

3. Select the development backend in Pilot's configuration. On an installation using `[extensions.project_shell]`, save a copy of its configuration and replace that table. Those tables configure alternative operator-provided backends. Either can be used alongside **This machine**. The default tools include coding, Bash, and delegation. If you use a strict `extensions.enabled` allowlist, include `pilot.coding`, `pilot.bash`, and `pilot.delegate` there. The stanza below configures the backend; enable its location in Settings after restart.

   ```toml
   [extensions.development_workspace]
   host = "development"
   user = "pilot-dev"
   ssh_config = "./development.ssh"
   projects_root = "/home/pilot-dev/projects"
   ```

4. Restart Pilot to load the SSH configuration and open **Settings → Workspace**. Enable **SSH machine** and save. If SSH is your only enabled location, a new chat uses it automatically. To select SSH, click the workspace name in the composer for a new chat or beside the title for an existing idle chat. Keep `pilot-scratch`, type a project name, or select an existing project. The first send opens the folder on the remote account. Ask for `pwd` and `docker info` to verify the destination and its engine. After a connection failure, restore connectivity and use **Retry connection** in Settings to reconnect existing chats to their original projects.

Pilot lists direct project directories under `projects_root`. A name can contain up to 64 ASCII letters, digits, internal spaces, hyphens or underscores and must start with a letter or digit. Use `[extensions.development_workspace.projects]` to map project names to specific directories. If you omit `projects_root`, Pilot creates user-named directories under `.pilot-projects` inside the first configured directory.

When switching from a Docker volume, keep a backup of the volume. To carry work forward, copy the desired checkout, including uncommitted and untracked files, to a directory owned by the development account under `projects_root`. Select that project when you switch workspaces and review the first workspace approval. Chat history stays in Pilot's store. Switching leaves the old files and routines in place and resets automatic approvals.

A foreground Bash call accepts a timeout from 1 to 3600 seconds. Use `docker compose up -d`, a detached container or a systemd user service for a server that should survive a command, a closed chat and a Pilot restart. A published container port such as `127.0.0.1:3000:3000` is reachable on the development machine. A browser on another device needs its own route or tunnel. Use the service's restart policy to control behavior after a machine reboot.

Parallel delegation is enabled by default through `pilot.delegate`. If you set `extensions.enabled`, include it there. A parent can start multiple independent tasks, continue its work, inspect progress, wait, send follow-ups, and cancel assignments. Research and writing tasks need no workspace; coding children inherit the parent’s selected project. Pending approvals and transcripts appear in the parent chat. Waiting or stopping the parent response leaves children running. Child assignments default to 200 turns and 40 minutes with a project, or 100 turns and 20 minutes without one. The last turn is for the final answer. Bash commands have their own timeouts. Configure `runtime.worker_max_turns` and `runtime.worker_timeout_ms` to change these limits. The host allows up to `runtime.max_concurrent_runs` active children in addition to ordinary chat runs.

### Connect the Docker engine

Use rootless Docker under the `pilot` account or a dedicated engine in a separate VM. Access to a rootful Docker socket on the Pilot host gives the service and its host modules root-equivalent control. For the local setup below, install Docker Engine with its CLI and rootless extras, `uidmap`, and a systemd user session. Allocate at least 65,536 unused subordinate UIDs and GIDs to `pilot` in `/etc/subuid` and `/etc/subgid`. [Docker rootless installation](https://docs.docker.com/engine/security/rootless/)

For a dedicated engine, set its secured endpoint as `DOCKER_HOST` in `/etc/pilot/environment`. Skip the local socket setup and use the Docker CLI for that endpoint wherever the volume setup uses `as_pilot docker`.

A plain local volume can grow to fill the disk. The rootless data root for the packaged account defaults to `/var/lib/pilot/.local/share/docker`, on the chat database's disk. Before starting the engine, choose a dedicated filesystem or a quota. To select a separate directory, set `data-root` in `/var/lib/pilot/.config/docker/daemon.json` and give `pilot` write access there. Verify the directory reported below and monitor its free space. [Docker storage and Pilot](server.md#project-tools-and-shells)

In one administrator shell on the host, start the user manager, install the daemon as `pilot`, and check its identity. The security options should include `rootless`. Pilot's CPU, memory, and process limits use cgroup v2 with those controllers delegated to the user service. [Rootless resource limits](https://docs.docker.com/engine/security/rootless/tips/#limiting-resources)

```sh
pilot_uid=$(id -u pilot)
pilot_runtime=/run/user/$pilot_uid
sudo loginctl enable-linger pilot
sudo systemctl start "user@$pilot_uid.service"
as_pilot() {
  sudo -H -u pilot env XDG_RUNTIME_DIR="$pilot_runtime" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=$pilot_runtime/bus" \
    DOCKER_HOST="unix://$pilot_runtime/docker.sock" "$@"
}
as_pilot dockerd-rootless-setuptool.sh install
as_pilot docker info --format '{{.SecurityOptions}} {{.CgroupDriver}} {{.DockerRootDir}}'
cat "/sys/fs/cgroup/user.slice/user-$pilot_uid.slice/user@$pilot_uid.service/cgroup.controllers"
```

The packaged `pilot.service` hides `/run/user` with `ProtectHome=true`. Use a systemd drop-in to expose just the engine socket. The leading `-` allows ordinary chats to start if Docker is down. Add or update the printed `DOCKER_HOST` line in `/etc/pilot/environment` (root-owned, mode `0600`), preserving its other entries. [systemd filesystem isolation](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#ProtectHome=)

```sh
sudo install -d -m 0755 /etc/systemd/system/pilot.service.d
sudo tee /etc/systemd/system/pilot.service.d/project-socket.conf >/dev/null <<EOF
[Service]
ProtectHome=tmpfs
BindReadOnlyPaths=-$pilot_runtime/docker.sock
EOF
sudo systemctl daemon-reload
printf 'DOCKER_HOST=unix://%s/docker.sock\n' "$pilot_runtime"
```

### Create a writable workspace

Use a trusted Linux image with Node.js, `/bin/bash`, and GNU `/usr/bin/timeout` on the selected engine. The full `node:22-bookworm` image also includes Git. For a fresh workspace, create a plain local volume and set its ownership from inside a container. If reusing a volume, check that container UID/GID `1000:1000` can read and write it.

```sh
as_pilot docker pull node:22-bookworm
as_pilot docker volume create --driver local pilot-project
project_mount=type=volume,source=pilot-project,target=/workspace,volume-nocopy
as_pilot docker run --rm --network=none --user 0:0 --mount "$project_mount" \
  node:22-bookworm chown 1000:1000 /workspace
```

Pilot mounts the same volume on each tool call. Files created in one call are available on subsequent calls.

### Enable and verify the tools

Add the Docker backend to `/etc/pilot/config.toml`. Coding and Bash are default extensions, so no extension list is needed. This keeps web access, delegation, and future default capabilities available. If you use a strict `extensions.enabled` allowlist, retain `pilot.coding` and `pilot.bash` in it.

```toml
[extensions.project_shell]
image = "node:22-bookworm"
volume = "pilot-project"
allow_git_clone = true
```

1. After changing TOML, restart Pilot and open **Settings → Workspace**. Enable **Docker** and choose **Save changes**. Pilot checks the configured engine, image and volume.
2. Open a new chat. The composer should show **Docker** as the workspace. If it shows anything else, click the workspace name, choose **Docker** and click **Use workspace**. Ask Pilot to run `pwd && test -w .` and approve the command. The result should be `/workspace` and exit code 0. With exit code 1, user `1000` cannot write to the volume. Set its ownership as above.
3. If Pilot cannot enable Docker, Settings shows the error. If Docker is enabled but unavailable when Pilot starts, the service journal shows the reason too. Restore the engine, image or volume, then retry in Settings. With the local socket drop-in, run `sudo systemctl restart pilot` once Docker is ready if Pilot started before the socket existed or Docker replaced it. Retrying in Settings alone cannot refresh the mount.

When you want a repository, ask Pilot to clone the repository URL into a folder you name. With `allow_git_clone = true`, Pilot calls `git_clone` and the default approval card shows the URL and destination. Supply an HTTP(S) URL in plain ASCII that the engine can reach without credentials. The tool returns `/workspace/<folder>` on success. Each checkout needs a new folder name. Only the Git fetch container gets network access and it mounts just a fresh staging directory. Bash and file tools remain offline. This requires Git in the image and Docker CLI and Engine 26 or newer for volume subpaths. [Docker volume subpaths](https://docs.docker.com/engine/storage/volumes/#mount-a-volume-subdirectory)

## Update and back up

To deploy a release, run `git fetch --tags` in the checkout, choose a published `vMAJOR.MINOR.PATCH` tag, and read its release notes with `git show --no-patch <tag>`. Use that tag as the revision in the update procedure below. After restarting, the `ready` event in `journalctl -u pilot` reports the server version. [Versioning](../CONTRIBUTING.md#versioning)

Let MCP calls finish and pause any routines you can’t safely repeat. A routine that runs after the backup can run again when you restore it. Stop local jobs, run `sudo systemctl stop pilot` and stop any other writers, including a rootless Docker engine that stores files under `/var/lib/pilot`. Keep Pilot stopped through the backup and build.

The service account owns the private store, so use these commands from `/opt/pilot` instead of the local backup example. They include connections added in Settings. [Save MCP programs’ files](backup.md#what-the-archive-holds) in `/var/cache/pilot/mcp-home/` separately, along with any `mcp.config` file outside the two directories below. Keep the backup private and check that every command succeeds before updating.

```sh
umask 077
backup_dir=$(mktemp -d "$HOME/pilot-backup.XXXXXX") &&
git rev-parse HEAD >"$backup_dir/revision" &&
sudo tar -czf - -C /var/lib/pilot . >"$backup_dir/data.tar.gz" &&
sudo tar -czf - -C /etc/pilot . >"$backup_dir/config.tar.gz" &&
umask 022
```

Check out the intended revision in `/opt/pilot`, run `pnpm install --frozen-lockfile` and `pnpm build --base=/ai/`. If either fails, leave Pilot stopped. A failed web build can leave the new server alongside the old web client. To go back, run `git checkout "$(cat "$backup_dir/revision")"` and repeat both commands.

If the new server has already started, stop it and the other writers before going back. Restore the matching backup too, since opening the store can change its format. First set aside the current store, configuration and `/var/cache/pilot/mcp-home/` if present. Keep this copy private. Pilot can delete program folders that the restored store no longer uses. Extract the archives as root into fresh `/var/lib/pilot` and `/etc/pilot` directories to preserve ownership and permissions. Restore any files you saved separately. The unit hides home directories.

Chats, approvals and forum connections added since the backup stay in the copy you set aside. Updating again won’t merge the two copies. Posts and grants on the forum survive a rollback. Check before posting again and revoke any access you no longer need on the forum.

Reinstall the supplied unit and run `sudo systemctl daemon-reload` if it changed. Restart any required Docker engine, run `sudo systemctl start pilot` and repeat both health checks. Keep a single Pilot process on the store. Check your chats, [MCP connections and local projects](backup.md#restore-a-trusted-backup) before resuming routines.

Pilot 0.4.0 can’t use servers added in Settings. Its `read_url` tool can send an address to Jina Reader without asking, even after a chat used MCP or searched other chats. [Turn off web access](using-pilot.md#keep-a-chat-off-the-web) in sensitive chats.
