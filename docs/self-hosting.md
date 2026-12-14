# Self-hosting the Motion Studio server

[Italiano](self-hosting.it.md)

Motion Studio's server is one Docker image, `ghcr.io/aleloca/motion-studio`. It holds the multi-user platform, the web app and every program it runs: git, FFmpeg, Chrome for Testing, `whisper-cli`, Claude Code, bubblewrap and socat. Its data lives in one volume, mirrored to an S3 bucket. This guide sets it up behind HTTPS. The files are in [`deploy/`](../deploy/), and [`deploy/README.md`](../deploy/README.md) has the commands in order.

## Requirements

- **A Linux host with Docker Engine and Compose v2**, `amd64` or `arm64`.
- **AppArmor 4, so Ubuntu 24.04 or later.** The agent's sandbox needs a host AppArmor profile (see [Container security options](#container-security-options)) written for AppArmor 4. On another distribution the three security options must be measured again: the server still starts without them, but agents and renders do not work.
- **Two hostnames** pointing to the host: one for the app, one for the live preview (see [DNS](#dns)).
- **HTTPS.** Either a reverse proxy already on the host in Docker (Caddy, nginx, Traefik), or the standalone compose file, whose own Caddy takes ports 80 and 443.
- **An S3-compatible bucket** (Hetzner Object Storage, AWS S3, MinIO…) with an access key that may read, write, list and delete in it. It holds the backups; the server also runs without one, with its data only on the host's disk, which is not for production.
- **A Claude account** for the agents (a Claude subscription's token from `claude setup-token`, or an API key). It is added later in the app, never in a file.

## Sizing

One render and two agent runs at once need about **4 vCPU and 8 GB** of memory. Disk: every opened workspace is kept on the host in full, plus the Whisper models (about 2 GB for both) and the image (about 2 GB).

Start with the queue limits low and raise them when the host has room. In **Administration → Queue**, on the whole server: **agent runs 2, renders 1** (the defaults are 4 and 2). The jobs beyond the limits wait in line and start by themselves.

## DNS

Two `A` (and, with IPv6, `AAAA`) records to the host:

| Host | Used for | Variable |
|---|---|---|
| `studio.example.com` | the app, its API, the Claude Code plugin | `PLATFORM_ORIGIN=https://studio.example.com` |
| `preview.studio.example.com` | the live preview of compositions | `PREVIEW_ORIGIN=https://preview.studio.example.com` |

The preview must be on a host of its own (another port is not enough): the browser then keeps the previewed compositions away from the app's session. Both hosts go to the same container, and the proxy must pass `Host` unchanged, because the server tells the preview's requests by it. Caddy does both by default; the nginx file sets `proxy_set_header Host $host`.

## Container security options

The server runs every agent inside bubblewrap, and Chrome renders inside its own sandbox. Both need user namespaces, which Docker's default container profile forbids, and Ubuntu 24.04 restricts them for unprivileged processes (`kernel.apparmor_restrict_unprivileged_userns = 1`). The compose files start the container with three options, the least set that works, measured on Ubuntu 24.04 (each one is necessary):

| Option | Why |
|---|---|
| `seccomp=./seccomp-bwrap.json` | Docker's default seccomp profile plus `clone`, `unshare`, `mount`, `umount2` and `pivot_root` with new namespaces, for the container's user (no capability is added). |
| `apparmor=motion-studio-bwrap` | Docker's own `docker-default` profile plus `userns`, `mount` and `pivot_root`, so the sandboxes may create their namespaces and build their file system view. |
| `systempaths=unconfined` | Lets bubblewrap mount a fresh `/proc` for the sandbox. The AppArmor profile still denies `/proc/kcore`, `/proc/sysrq-trigger` and writes to `/proc/sys`; the container's user is uid 1000 with no capabilities. |

The AppArmor profile is loaded on the host once, by root, and kept in `/etc/apparmor.d/` so it is loaded again at boot:

```bash
install -m 644 deploy/docker/apparmor-motion-studio-bwrap /etc/apparmor.d/motion-studio-bwrap
apparmor_parser -r -W /etc/apparmor.d/motion-studio-bwrap
```

It changes nothing for the other containers on the host, and the host-wide setting stays as it is: never turn off `kernel.apparmor_restrict_unprivileged_userns` for this.

- **Profile not loaded:** Docker refuses to start the container ("unable to apply apparmor profile").
- **Container started without the options** (another orchestrator, an edited compose file): the server starts, but every agent run is refused with `isolation-unavailable` and renders fail because Chrome has no usable sandbox. **Administration → Agents** says "Isolation not available" with the reason. The server never runs an agent without its sandbox.

## `.env`

Copy `deploy/.env.example` to `.env` next to the compose file, `chmod 600`, and fill it in. The server reads:

| Variable | Value |
|---|---|
| `DATA_DIR` | `/data`, the volume. |
| `PORT` | `4400`. |
| `PLATFORM_ORIGIN` | The app's address, `https://` only. |
| `PREVIEW_ORIGIN` | The preview's address, on another host. |
| `SECRET_KEY` | **Secret.** 32 random bytes as 64 hex characters, generated on the host (`openssl rand -hex 32`, written straight into `.env`). It encrypts the stored secrets and the bucket's backups: keep a copy somewhere safe. |
| `ADMIN_EMAIL` | The first server admin's address. |
| `PLATFORM_TRUST_PROXY` | The reverse proxy's network subnet, e.g. `172.18.0.0/16` ([`deploy/README.md`](../deploy/README.md) shows how to read it). The server then takes the client's address from `X-Forwarded-For`, only from a peer inside it, so rate limits and the audit log see the real client. |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION` | The bucket: all five or none. The two keys are **secret**. `S3_PATH_STYLE=0` switches to virtual-hosted addressing. |
| `TZ` | The server's time zone, e.g. `Europe/Rome`. |

The compose file also reads `MS_TAG` (the image tag), `PROXY_NETWORK` (the proxy's Docker network) and, for the standalone file, `MS_PANEL_HOST` and `MS_PREVIEW_HOST`.

Every value is checked before the server starts. A missing or wrong one (no `SECRET_KEY`, a short key, a preview on the app's host, a partial `S3_*` set, a bucket that refuses the credentials on a fresh volume) stops the container with one line naming the variable, and no secret in it. The session cookie is always `Secure`: there is no plain-HTTP mode in production.

**Claude accounts are never configured in `.env` or the environment.** A server admin adds them in the app (see [Administration](#administration)).

**Time zone.** The times the server writes (a Claude account's "at the limit until HH:MM", the queue's estimate, the chat's "continues at HH:MM") use `TZ`. A viewer in another zone still sees the server's times.

Two more variables exist for the programs, and the image already sets them: `CHROME_PATH` (the browser the renders use, `/opt/chrome/chrome-headless-shell`) and `MOTION_STUDIO_CLAUDE_COMMAND` (unset: `claude`, the pinned Claude Code).

## First start and the admin invite

```bash
docker compose up -d
docker compose ps                                     # wait for "healthy"
docker compose logs motion-studio | grep 'First admin invite'
```

While the server has no admin, it creates an invite for `ADMIN_EMAIL` and prints its link once. Open it, choose a password, and turn on two-step verification in **Account**. You land in **Administration** (`/admin`), where you create the first workspace and invite the others.

A lost link: add `ADMIN_INVITE_REISSUE=1` to `.env`, run `docker compose up -d`, read the new link in the logs, then remove the line.

With a reverse proxy already on the host, add its site block now (`deploy/caddy/motion-studio.caddy` for Caddy, `deploy/nginx/motion-studio.conf` for nginx), validate its configuration and reload it.

## Administration

In **Administration**, as the server admin:

- **Claude accounts.** Add one or more accounts: the token from `claude setup-token` (run on your own computer), or an API key. The server checks it with a short call before saving it, and stores it encrypted with `SECRET_KEY`. Then assign the accounts to each workspace, in order: when one reaches its limit the agent moves to the next. Only a server admin sees and changes them; they never come from `.env` or an environment variable.
- **Transcription (Whisper).** The image has `whisper-cli`, but no model: install **Small** or **Large v3 Turbo** here. Models are downloaded into the volume and serve every workspace.
- **Two-step verification.** In **Settings**, turn on **Require two-step verification for everyone**. Members without it are then asked to set it up; the Claude Code plugin requires it in any case.
- **Agents.** It should read "Isolation active". "Isolation not available" means the [container security options](#container-security-options) are missing.
- **Queue.** The limits of [Sizing](#sizing).
- **S3 storage and backups.** The bucket, the units in sync and the last database backup.

## Backups and restore

With `S3_*` set, the server mirrors itself to the bucket:

- **Projects** reach the bucket within seconds of a change.
- **The platform database** (users, workspaces, settings, encrypted keys, audit) is backed up every hour, at start and at shutdown, and about 30 s after a workspace is created, a member changes or an invite is accepted. **Back up now** in **Administration → S3 storage and backups** makes one at once. The backups are encrypted with `SECRET_KEY`.

At start, the server checks that the bucket is its own (its marker opens with `SECRET_KEY`). A bucket that belongs to another key is refused.

**Restore**, after a lost disk or on a new host: start the same image with an **empty volume**, the **same `SECRET_KEY`** and the same `S3_*`. The server restores the latest database backup before it opens, and each workspace's projects come back from the bucket when the workspace is first opened. The logs say `the platform database was restored from the bucket's latest backup`.

What a restore can lose: the database changes since its last backup (at most an hour: sessions, settings, audit rows). Project files are not affected. Without `SECRET_KEY` the backups cannot be opened: keep it outside the host.

The volume itself (`docker volume inspect motion-studio_ms-data`) can also be copied while the container is stopped, but the bucket is the backup the server knows how to restore.

## Updating

```bash
docker compose pull && docker compose up -d
```

The container is replaced and the `ms-data` volume is kept: database, workspaces and the bucket's sync state survive. On SIGTERM the server finishes uploading to the bucket first; the compose files give it 70 s. `MS_TAG` in `.env` pins a version (`0.2.0`, or `0.2` for its patch releases); unset, it is `latest`, built from `main`. Going back to an older image is not guaranteed to work on a database a newer one has already upgraded.

## The Claude Code plugin

Members can work on the server's projects from Claude Code on their own computer with the `motion-studio` plugin. Its server address is the app's host, `PLATFORM_ORIGIN` (for example `studio.example.com`), never the preview host. In Claude Code, after installing the plugin, ask Claude to sign in to that address (the `login` tool): the browser opens on the server, where the member approves with a two-step code. The sign-in lasts 90 days; **Account → Computers connected with Claude Code** lists and revokes them. The plugin's git goes through the same address, so the proxy must accept large requests (the nginx file allows 2 GB).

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
