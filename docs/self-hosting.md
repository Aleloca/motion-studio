# Self-hosting the Motion Studio server

[Italiano](self-hosting.it.md)

Motion Studio's server is one Docker image, `ghcr.io/aleloca/motion-studio`. It holds the multi-user platform, the web app and every program it runs: git, FFmpeg, Chrome for Testing, `whisper-cli`, Claude Code, bubblewrap and socat. Its data lives in one volume, mirrored to an S3 bucket. This guide sets it up behind HTTPS. The files are in [`deploy/`](../deploy/), and [`deploy/README.md`](../deploy/README.md) has the commands in order.

## Requirements

- **A Linux host with Docker Engine and Compose v2**, `amd64` or `arm64`.
- **AppArmor 4, so Ubuntu 24.04 or later.** The agent's sandbox needs a host AppArmor profile (see [Container security options](#container-security-options)) written for AppArmor 4. On another distribution the three security options must be measured again: the server still starts without them, but agents and renders do not work.
- **Two hostnames** pointing to the host: one for the app, one for the live preview (see [DNS](#dns)).
- **HTTPS.** Either a reverse proxy already on the host in Docker (Caddy, nginx, Traefik), or the standalone compose file, whose own Caddy takes ports 80 and 443.
- **An S3-compatible bucket** (Hetzner Object Storage, AWS S3, MinIO…) with an access key that may read, write, list and delete in it. It holds the backups; the server also runs without one, with its data only on the host's disk, which is not for production.
  - **Object versioning.** The service API's true deletion (a client's picture purged for good) deletes the purged files' old versions too when the bucket keeps versions: the access key then also needs to list object versions (`s3:ListBucketVersions`) and delete them (`s3:DeleteObjectVersion`). Keep versioning off unless the key has those rights, and use no Object Lock or retention rule on the bucket: a version that cannot be deleted keeps a purged picture.
- **A Claude account** for the agents (a Claude subscription's token from `claude setup-token`, or an API key). It is added later in the app, never in a file.

## Sizing

One render and two agent runs at once need about **4 vCPU and 8 GB** of memory. Disk: every opened workspace is kept on the host in full, plus the Whisper models (about 2 GB for both) and the image (about 2 GB).

The compose files cap the container, so a runaway render or agent cannot starve the host's other services:

| Setting | Value in the files | How to size it |
|---|---|---|
| `mem_limit` | `12g` | What the host can spare after its other services, and at least 8 GB. At the limit the kernel stops a process inside the container (a render or an agent run fails), never a neighbour. |
| `cpus` | `8` | Half the host's vCPUs on a shared host; all of them on a dedicated one. |
| `pids_limit` | `4096` | Enough for Chrome and a few agents with their tools; a fork bomb in a sandbox stops there. |
| `logging` | `json-file`, 5 files of 20 MB | The container's logs stay under 100 MB on the host's disk. |

The values in the files are for the first server, a 16 vCPU / 30 GB host shared with other services. Change them in the compose file; keep the queue limits below them.

Start with the queue limits low and raise them when the host has room. In **Administration → Queue**, on the whole server: **agent runs 2, renders 1** (the defaults are 4 and 2). The jobs beyond the limits wait in line and start by themselves.

## DNS

Two `A` (and, with IPv6, `AAAA`) records to the host:

| Host | Used for | Variable |
|---|---|---|
| `studio.example.com` | the app, its API, the Claude connector (`/mcp`) | `PLATFORM_ORIGIN=https://studio.example.com` |
| `preview.studio.example.com` | the live preview of compositions | `PREVIEW_ORIGIN=https://preview.studio.example.com` |

The preview must be on a host of its own (another port is not enough): the browser then keeps the previewed compositions away from the app's session. Both hosts go to the same container, and the proxy must pass `Host` unchanged, because the server tells the preview's requests by it. Caddy does both by default; the nginx file sets `proxy_set_header Host $host`.

The proxy sends every path of the app's host to the server, not only `/api`: the Claude connector needs `/mcp`, `/.well-known/` (its discovery documents) and `/oauth/` (its sign-in), and the links Claude gives people need `/p/` (draft previews), `/u/` (uploads, up to 200 MB a file), `/d/` (downloads) and `/v/` (a video's analysis page). The Caddy and nginx files here pass everything; a proxy that filters paths must let these through.

## Container security options

The server runs every agent inside bubblewrap, and Chrome renders inside its own sandbox. Both need user namespaces, which Docker's default container profile forbids, and Ubuntu 24.04 restricts them for unprivileged processes (`kernel.apparmor_restrict_unprivileged_userns = 1`). The compose files start the container with three options, the least set that works, measured on Ubuntu 24.04 (each one is necessary), and one that only takes away:

| Option | Why |
|---|---|
| `seccomp=./seccomp-bwrap.json` | Docker's default seccomp profile plus `clone`, `unshare`, `mount`, `umount2` and `pivot_root` with new namespaces, for the container's user (no capability is added). |
| `apparmor=motion-studio-bwrap` | Docker's own `docker-default` profile plus `userns`, `mount` and `pivot_root`, so the sandboxes may create their namespaces and build their file system view. |
| `systempaths=unconfined` | Lets bubblewrap mount a fresh `/proc` for the sandbox. The AppArmor profile still denies `/proc/kcore`, `/proc/sysrq-trigger` and writes to `/proc/sys`; the container's user is uid 1000 with no capabilities. |
| `no-new-privileges:true` | Hardening, not needed by the sandboxes: no process in the container can gain privileges through a setuid binary or file capabilities. The isolation checks pass with it (`scripts/linux-gates.sh`). |

The AppArmor profile is loaded on the host once, by root, and kept in `/etc/apparmor.d/` so it is loaded again at boot:

```bash
install -m 644 deploy/docker/apparmor-motion-studio-bwrap /etc/apparmor.d/motion-studio-bwrap
apparmor_parser -r -W /etc/apparmor.d/motion-studio-bwrap
```

It changes nothing for the other containers on the host, and the host-wide setting stays as it is: never turn off `kernel.apparmor_restrict_unprivileged_userns` for this.

- **Profile not loaded:** Docker refuses to start the container ("unable to apply apparmor profile").
- **Container started without the options** (another orchestrator, an edited compose file): the server starts, but every agent run is refused with `isolation-unavailable` and renders fail because Chrome has no usable sandbox. **Administration → Server status** says, under **Agents**, "Isolation not available" with the reason. The server never runs an agent without its sandbox.

## The proxy network

Behind a reverse proxy that already runs in Docker, the server joins a network of its own, `ms_proxy`, that only it and the proxy are on, and publishes no port. Never put it on the proxy's existing network: the other services there, and their databases, would be one hop from the container the agents run in.

```bash
docker network create ms_proxy                      # once
docker network connect ms_proxy <proxy container>   # live, the proxy keeps running
```

A live connection is lost when the proxy's container is recreated. For a proxy started by Compose, add the network to its service in a `compose.override.yaml` next to its compose file ([`deploy/examples/proxy-compose.override.yaml`](../deploy/examples/proxy-compose.override.yaml)); it applies at the proxy's next recreate. `PLATFORM_TRUST_PROXY` is the subnet of `ms_proxy`: `docker network inspect ms_proxy -f '{{(index .IPAM.Config 0).Subnet}}'`.

## `.env`

Copy `deploy/.env.example` to `.env` next to the compose file, `chmod 600`, and fill it in. The server reads:

| Variable | Value |
|---|---|
| `DATA_DIR` | `/data`, the volume. |
| `PORT` | `4400`. |
| `PLATFORM_ORIGIN` | The app's address, `https://` only. |
| `PREVIEW_ORIGIN` | The preview's address, on another host. |
| `SECRET_KEY` | **Secret.** 32 random bytes as 64 hex characters, generated on the host (`openssl rand -hex 32`, written straight into `.env`, see below). It encrypts the stored secrets and the bucket's backups: keep a copy somewhere safe, and never change it on a server that has run. |
| `ADMIN_EMAIL` | The first server admin's address. Required until the server has an admin (or a pending admin invite): without it the server does not start. |
| `PLATFORM_TRUST_PROXY` | The subnet of `ms_proxy`, the network the server shares with the proxy (see [The proxy network](#the-proxy-network)), e.g. `172.20.0.0/16`. The server then takes the client's address from `X-Forwarded-For`, only from a peer inside it, so rate limits and the audit log see the real client. That is safe because Caddy does not pass on a client's own `X-Forwarded-For`: it replaces it with the address the connection comes from. |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION` | The bucket: all five or none. The two keys are **secret**. `S3_PATH_STYLE=0` switches to virtual-hosted addressing. |
| `TZ` | The server's time zone, e.g. `Europe/Rome`. |
| `SVC_LLM_RPM`, `SVC_LLM_CONCURRENT`, `SVC_LLM_SERVER_CONCURRENT`, `SVC_LLM_AUDIO_DEADLINE_MS` | Optional. The limits of the service API's model calls: requests a minute per client (default 600), calls in flight per client (12) and on the whole server (16), and the deadline of calls with audio in milliseconds (600000, which is also the most: a higher value does not lengthen it). Positive integers; any other value keeps the default. See [The service API's model calls](#the-service-apis-model-calls). |

The compose file also reads `MS_TAG` (the image tag), `PROXY_NETWORK` (the network shared with the proxy, default `ms_proxy`) and, for the standalone file, `MS_PANEL_HOST` and `MS_PREVIEW_HOST`. The standalone file's Caddy reads `caddy/Caddyfile.standalone` next to it: copy `deploy/caddy/Caddyfile.standalone` into a `caddy/` folder there.

`SECRET_KEY` is generated on the host straight into `.env`, never on a command line. The command refuses when `.env` already has a key:

```bash
if grep -q '^SECRET_KEY=.' .env; then echo "SECRET_KEY already set: not replacing it" >&2; false
else (umask 077; { grep -v '^SECRET_KEY=' .env; printf 'SECRET_KEY=%s\n' "$(openssl rand -hex 32)"; } > .env.new) && mv .env.new .env
fi
```

**A changed `SECRET_KEY` makes the bucket and its backups unreadable:** the server refuses a bucket marked with another key, and the backups and the stored secrets open only with the key that sealed them.

Every value is checked before the server starts. A missing or wrong one (no `SECRET_KEY`, a short key, a preview on the app's host, a partial `S3_*` set, a bucket that refuses the credentials on a fresh volume, no `ADMIN_EMAIL` while the server has no admin) stops the container with one line naming the variable, and no secret in it. The session cookie is always `Secure`: there is no plain-HTTP mode in production.

**Claude accounts are never configured in `.env` or the environment.** A server admin adds them in the app (see [Administration](#administration)). Nor are the workspaces' provider keys (OpenAI, ElevenLabs, Gemini, Anthropic...): a workspace admin enters them in the workspace's settings, and the server never reads its environment for them.

**Time zone.** The times the server writes (a Claude account's "at the limit until HH:MM", the queue's estimate, the chat's "continues at HH:MM") use `TZ`. A viewer in another zone still sees the server's times.

Two more variables exist for the programs, and the image already sets them: `CHROME_PATH` (the browser the renders use, `/opt/chrome/chrome-headless-shell`) and `MOTION_STUDIO_CLAUDE_COMMAND` (unset: `claude`, the pinned Claude Code).

## First start and the admin invite

Before the proxy sends anything to the server, check the runtime, in this order:

1. **The AppArmor profile is loaded:** `aa-status | grep motion-studio-bwrap`.
2. **The image can be pulled anonymously:** `DOCKER_CONFIG="$(mktemp -d)" docker pull ghcr.io/aleloca/motion-studio:<tag>` (an empty Docker configuration, so the host's logins are not used). GHCR packages start private: make the package public, or log the host in with a token that may only read packages, `docker login ghcr.io -u <user> --password-stdin < token-file`.
3. **It starts healthy:**
   ```bash
   docker compose up -d
   docker compose ps                                     # wait for "healthy"
   ```
4. **It runs under the profile:** `docker compose exec motion-studio cat /proc/1/attr/current` prints `motion-studio-bwrap (enforce)`.
5. **It stops cleanly:** `docker compose restart`, then `docker compose logs --since 3m motion-studio` has no `Shutdown timed out`, and the restart took well under the 70 s grace period (no SIGKILL; `docker compose stop` leaves `Exited (0)`, not `137`).
6. **The invite is logged:** `docker compose logs motion-studio | grep 'First admin invite'`.

While the server has no admin, it creates an invite for `ADMIN_EMAIL` and prints its link once. Open it, choose a password, and turn on two-step verification in **My account** (the round badge's menu). You land in **Administration** (`/admin`), where you create the first workspace and invite the others.

A lost link: add `ADMIN_INVITE_REISSUE=1` to `.env`, run `docker compose up -d`, read the new link in the logs, then remove the line.

With a reverse proxy already on the host, add its site block now (`deploy/caddy/motion-studio.caddy` for Caddy, `deploy/nginx/motion-studio.conf` for nginx):

1. `dig +short` each of the two hostnames returns the host's address (the proxy asks for their certificates as soon as it loads them).
2. The folder you copy the snippet into is the one the proxy reads: for Caddy, the host folder mounted at `/etc/caddy/conf.d` (`docker inspect <caddy container> -f '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{println}}{{end}}'`).
3. `caddy validate`, and only if it passes, `caddy reload` (never a restart of the proxy). A failed validation: remove the snippet; nothing was reloaded.

Then, once the admin exists: **Administration → Server status** reads "Isolation active" under **Agents**, one real agent turn runs (after adding a Claude account), one render completes, and the server audit log shows your own address on the sign-in. [`deploy/README.md`](../deploy/README.md) has the full sequence for a host shared with other services.

## Administration

In **Administration**, as the server admin:

- **Claude accounts.** Add one or more accounts: the token from `claude setup-token` (run on your own computer), or an API key. The server checks it with a short call before saving it, and stores it encrypted with `SECRET_KEY`. Then assign the accounts to each workspace, in order: when one reaches its limit the agent moves to the next. Only a server admin sees and changes them; they never come from `.env` or an environment variable.
- **Transcription (Whisper)**, in **Server status**. The image has `whisper-cli`, but no model: install **Small** or **Large v3 Turbo** here. Models are downloaded into the volume and serve every workspace.
- **Two-step verification.** In **Security**, turn on **Require two-step verification for everyone**. Members without it are then asked to set it up; connecting Claude requires it in any case.
- **Agents**, in **Server status**. It should read "Isolation active". "Isolation not available" means the [container security options](#container-security-options) are missing.
- **Queue.** The limits of [Sizing](#sizing).
- **Storage and backups**, in **Server status**. The bucket, the units in sync and the last database backup.
- **Trash.** In a workspace, an admin can archive a project (it leaves the projects list but stays on disk) or delete it. A deleted project is not removed at once: it goes to the server's trash for 30 days, its review links stop working, and it is listed here. Restore it into its workspace (under a free name if the original is taken; not possible once the workspace is gone), or delete it permanently by typing its name. After 30 days it is deleted for good.

## Backups and restore

With `S3_*` set, the server mirrors itself to the bucket:

- **Projects** reach the bucket within seconds of a change.
- **The platform database** (users, workspaces, settings, encrypted keys, audit) is backed up every hour, at start and at shutdown, and about 30 s after a workspace is created, a member changes or an invite is accepted. **Back up now** in **Administration → Server status** (under **Storage and backups**) makes one at once. The backups are encrypted with `SECRET_KEY`.

At start, the server checks that the bucket is its own (its marker opens with `SECRET_KEY`). A bucket that belongs to another key is refused.

**Restore**, after a lost disk or on a new host: start the same image with an **empty volume**, the **same `SECRET_KEY`** and the same `S3_*`. The server restores the latest database backup before it opens, and each workspace's projects come back from the bucket when the workspace is first opened. The logs say `the platform database was restored from the bucket's latest backup`.

What a restore can lose: the database changes since its last backup (at most an hour: sessions, settings, audit rows). Project files are not affected. Without `SECRET_KEY` the backups cannot be opened: keep it outside the host.

The volume itself (`docker volume inspect motion-studio_ms-data`) can also be copied while the container is stopped, but the bucket is the backup the server knows how to restore.

## Updating

```bash
docker compose pull && docker compose up -d
```

The container is replaced and the `ms-data` volume is kept: database, workspaces and the bucket's sync state survive. On SIGTERM the server finishes uploading to the bucket first; the compose files give it 70 s. `MS_TAG` in `.env` pins a version (`0.3.0`, or `0.3` for its patch releases); unset, it is `latest`, built from `main`. On a shared host, pin a version: the server then changes only when you choose. Going back to an older image is not guaranteed to work on a database a newer one has already upgraded.

When a release changes `compose.yaml` or `seccomp-bwrap.json`, copy them again next to `.env` before `up -d`; when it changes the AppArmor profile, install it again and reload it (`apparmor_parser -r -W /etc/apparmor.d/motion-studio-bwrap`). The release notes say so, and [`deploy/README.md`](../deploy/README.md) has the commands.

## Connecting Claude

Members connect their own Claude (claude.ai, the Claude apps, Claude Code) to the server as a remote MCP connector. Its address is the app's host followed by `/mcp`, `PLATFORM_ORIGIN` + `/mcp` (for example `https://studio.example.com/mcp`), never the preview host. In claude.ai and the Claude apps it is added in **Settings → Connectors → Add custom connector**; in Claude Code with `claude mcp add --transport http motion-studio https://studio.example.com/mcp`. The member approves on the server with a two-step code; **My account → Apps connected to Motion Studio** lists and disconnects the connections. The proxy must pass `/mcp`, `/.well-known/`, `/oauth/`, `/p/`, `/u/`, `/d/` and `/v/` to the server (see [DNS](#dns)).

The Claude Code plugin of 0.2.0 (its own sign-in, `/git` and pushes from a local folder) was retired at 0.3.0: updating revokes its sign-ins, and the server deletes the plugin's git repositories (`plugin-git/` in the data volume) at its first start. Versions pushed with it keep their "Claude Code" label. The plugin of 0.3.0 only adds a skill and commands, and works through the connector.

## The service API's model calls

Connected platforms call Gemini, Anthropic and OpenAI models through `POST /api/svc/v1/llm` ([Service API](service-api.md#model-calls-llm)) with the workspace's own keys:

- **Keys.** A workspace admin enters the Gemini key and the Anthropic API key in the workspace's settings. The Anthropic key is an API key, not a Claude account, and is only ever entered in the app. OpenAI calls use the workspace's existing OpenAI key, take text only, and their spend counts against the workspace's OpenAI cap, shared with images and the other OpenAI services. None of these keys comes from `.env`.
- **The reverse proxy must accept a 32 MB body and wait 300 s for an answer, 600 s for calls with audio** (so at least 11 minutes) on that route. The shipped Caddy and nginx files allow it (Caddy sets no body limit and no answer timeout by default; the nginx file allows 2 GB and waits 11 minutes). A proxy of your own must allow a 32 MB body and a 600 s answer, so a timeout of at least 11 minutes.
- **Limits.** 600 requests a minute and 12 calls in flight per client, 16 on the whole server. Raise them with `SVC_LLM_RPM`, `SVC_LLM_CONCURRENT` and `SVC_LLM_SERVER_CONCURRENT` in `.env` and a restart of the container; no release is needed. `SVC_LLM_AUDIO_DEADLINE_MS` (default 600000) can only lower the deadline of calls with audio: 600 s is the most, as the Gemini module and the shipped proxy files stop there. Each large call can hold a few times its body in memory: raise the in-flight limits only with memory to spare.
- **Nothing kept.** No prompt, attachment or answer is written anywhere: one row of metadata per call (tokens, cost, tags, status), the workspace's usage and an audit line. Error lines in the log hold the error's class and stack frames only.
- **Migrations 18 and 19.** Migration 18 adds the call table, migration 19 its searches column. Copy `platform.sqlite` before the first start of a version that has them.

## Pinned versions

The image is built with these versions, as build arguments of the [`Dockerfile`](../Dockerfile):

| Component | Version | Build argument |
|---|---|---|
| Node.js | 24 (`node:24-bookworm-slim`) | `NODE_IMAGE` |
| Claude Code | 2.1.341, the version the agent isolation checks passed with | `CLAUDE_CODE_VERSION` |
| whisper.cpp | `v1.9.6`, commit `96ec4d9823e9d0211944172da35f9f29134af990` (checked after the clone) | `WHISPER_CPP_VERSION`, `WHISPER_CPP_COMMIT` |
| Chrome for Testing (`chrome-headless-shell`) | 159.0.8154.59, its zip checked by SHA-256 per platform | `CHROME_VERSION`, `CHROME_SHA256_LINUX64`, `CHROME_SHA256_LINUX_ARM64` |

A new Claude Code version is adopted only after the agent isolation checks pass with it (`scripts/linux-gates.sh`).

To build the image yourself: `docker build --target runtime -t motion-studio .` (add `--build-arg MS_VERSION=x.y.z` to set the version `/api/server-info` reports).

## Known limits

- **Server time zone for everyone** (see `TZ` above).
- **The agent sandbox's denied folders are computed when a run starts.** A workspace created while another workspace's long run is going is denied to that run only from its next run on.
- **Hosts other than Ubuntu 24.04** are not measured: the security options may need changes there.
