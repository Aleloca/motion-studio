# Contributing to Motion Studio

🇮🇹 The user guide is also available in [Italian](README.it.md). Contributions are written in English (code comments, commits, documentation).

Thanks for your interest! This guide explains how to set up the environment and what we expect from a change.

## Setup
You need Node.js 22+ (CI uses 24), pnpm, Git and FFmpeg (some tests use it). You do not need Claude Code to run the tests.

```bash
pnpm install
pnpm test        # all tests
pnpm typecheck
pnpm check:i18n  # Italian text left outside the language catalogs
pnpm dev         # core (port 4317) + web (Vite, 5173)
```

A single file: `npx vitest run packages/core/test/export.test.ts`. Tests that use ffmpeg have `{ timeout: 20_000 }`.

## Running the platform server locally
The multi-user platform (server phase 1) has its own entry point, `packages/core/src/platform/main.ts`. Locally:

```bash
DATA_DIR=/tmp/ms-platform SECRET_KEY=$(openssl rand -hex 32) ADMIN_EMAIL=admin@example.test \
  PLATFORM_INSECURE_COOKIES=1 pnpm platform:dev
```

The first start prints `First admin invite: <origin>/invite/<token>`: open it to create the first server admin. The link is printed once the server listens; while that invite is pending (7 days) later starts do not mint another. Lost it? Restart once with `ADMIN_INVITE_REISSUE=1`: while the server has no admin, the pending admin invite for `ADMIN_EMAIL` is revoked and a new link printed. Keep the same `SECRET_KEY` between starts (it encrypts the TOTP secrets). The web build (`pnpm --filter @motion-studio/web build`) is served from `packages/web/dist` when present, with the UI's paths (`/`, `/w/…`, `/invite/…`, `/account`, `/admin`) answered by `index.html`.

| Variable | Meaning |
| --- | --- |
| `DATA_DIR` | Required. The platform database (`platform.sqlite`), the workspaces and the server's Chrome for Testing. |
| `SECRET_KEY` | Required. 32 bytes as 64 hex characters or base64 (`openssl rand -hex 32`). The server refuses any other length. |
| `PORT` | Default `4400` (the server listens on `0.0.0.0`). |
| `PLATFORM_ORIGIN` | The public origin the browser uses, e.g. `https://studio.example.com`. Required, and `https:`, unless `PLATFORM_INSECURE_COOKIES=1`: state-changing requests with another `Origin` are refused, and without it the check falls back to the `Host` header, which a reverse proxy rewrites. |
| `ADMIN_EMAIL` | While the server has no admin, an admin invite for this address is created and its link printed. A malformed address stops the start. |
| `ADMIN_INVITE_REISSUE` | `1`: while no admin exists, revoke the pending admin invite for `ADMIN_EMAIL` and print a new link (recovery for a lost one). Off by default. |
| `PLATFORM_INSECURE_COOKIES` | `1`: the session cookie without `Secure`, for plain-HTTP development only. Never in production. |
| `PLATFORM_TRUST_PROXY` | Off by default (`X-Forwarded-For` ignored). Behind a reverse proxy: a comma-separated list of the proxies' addresses or CIDRs (`127.0.0.1`, `10.0.0.0/8`, or `loopback`), so rate limits, sessions and the audit log see the client's address. Hop counts and `true` are refused. |

To work on the web UI against the platform, start the platform as above and run the dev server with `MS_API_TARGET` pointing at it (the proxy covers `/api` and its websockets):

```bash
MS_API_TARGET=http://127.0.0.1:4400 pnpm --filter @motion-studio/web dev
```

Open `http://localhost:5173/invite/<token>` for the first admin invite (the page decides between the platform and the single-user core by asking `/api/auth/me`). Without `MS_API_TARGET` the proxy stays on the single-user core (port 4317).

The server's language is one setting for the whole server (saved in the platform database): a server admin changes it in Settings, and it survives restarts.

In production run the entry point with node's `--disable-warning=ExperimentalWarning` (the platform database uses `node:sqlite`), as `pnpm platform:dev` does.

**Deployment note.** If a reverse proxy runs on the same host, block `/w/*` at the proxy. That path is the agents' bridge back to their workspace core and is accepted only from loopback: requests the proxy forwards come from loopback too, so they would otherwise look local.

After accepting the first invite, the server admin lands on `/admin` (the administration, outside any workspace; `/admin#/audit` is the server audit log) and creates the first workspace there. The settings that loosen an agent's containment (sandbox mode, Bash auto-approval in the sandbox, extra allowed domains) are a server admin's alone; a workspace admin changes the rest. The server reads `SECRET_KEY`, `DATA_DIR`, `ADMIN_*` and `PLATFORM_*` once at start and removes them from its environment, so no agent or tool it starts inherits them.

**Known limits of phase 1.**

- **Agents run as the server's own user.** Since phase 4 every run is isolated from the platform's data (see "Agent isolation" below); the user itself becomes unprivileged with the container of phase 8.
- **No live previews from a remote browser.** The composition server listens on `127.0.0.1`, so the live preview works only in a browser on the server itself until the deploy phase.
- **No exports or downloads.** The export routes that write the files to a folder (`destination`) stay blocked on the server, for everyone (preparing an export, i.e. rendering what it needs, works). Phase 3 added the bucket, not downloads: exports for the client review links come with phase 5, downloading them to a chosen folder with the desktop shell (phase 6) and the local plugin (phase 7).
- **No provider keys.** Paid providers (OpenAI, ElevenLabs, Pexels, Unsplash) have no keys: per-workspace keys arrive in phase 2.

**Requirements and known limits of phase 2 (codebases).**

- **git ≥ 2.37 for git codebases.** The server pins git to the address it checked (`http.curloptResolve`, git 2.37 and later) and refuses to clone with an older git. Ubuntu 22.04 ships git 2.34: install a newer git, or use zip uploads.
- **No proxy for git.** git gets an allow-listed environment without any proxy variable (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, in any case), so a server that reaches the internet only through an egress proxy can't clone git codebases. Zip uploads still work.

**S3 storage and backups (phase 3).**

Every workspace folder and every project folder (its `.git` and its `outputs/` included) is mirrored to one S3 bucket, and the platform database is backed up there, sealed with `SECRET_KEY`. Each project is its own unit; the rest of a workspace folder is its "root" unit. Caches and dependencies are not mirrored (`node_modules/`, `.venv/`, `.cache/`, `creatives/*/work/tmp/`, `.studio/cache/`, `*.tmp`, `.*.part`, git lock files), nor are the Whisper models, Chrome for Testing and `<dataDir>/integrity/` (downloaded again, or re-recorded on the first clean run).

| Variable | Meaning |
| --- | --- |
| `S3_ENDPOINT` | The provider's endpoint, `http(s)://`, e.g. `https://fsn1.your-objectstorage.com` (Hetzner). |
| `S3_BUCKET` | The bucket. Private: no public objects, no presigned links. Files reach the browser through the server. |
| `S3_ACCESS_KEY`, `S3_SECRET_KEY` | The bucket's credentials. They live only on the server. |
| `S3_REGION` | The provider's region, e.g. `fsn1` (MinIO and RustFS: `us-east-1`). |
| `S3_PATH_STYLE` | Optional, default `1` (`<endpoint>/<bucket>/<key>`). `0` or `false`: virtual-hosted (`<bucket>.<host>/<key>`). |

The five required variables are all or nothing. All set: storage on. None set: storage off, with a `WARNING: storage is off` line at every start and a red notice on the Admin card ("S3 non configurato: i file restano solo sul disco del server"): the workspaces then live on the server's disk only, with no copy anywhere. Some set: the start fails and names the missing ones (never the values). Like `PLATFORM_*`, every `S3_*` variable is read once and removed from the server's environment: no agent, MCP server or tool the server starts sees them.

**Development.** `scripts/minio-test.sh up` starts a local S3-compatible server in Docker on port 9100 with the bucket `ms-test` and fixed test-only credentials (access key `ms-test-access`, secret key `ms-test-secret-key`, region `us-east-1`); `scripts/minio-test.sh down` removes it, data included. The image is `rustfs/rustfs:latest` (MinIO no longer publishes pullable images); any S3 server works, e.g. `MS_MINIO_IMAGE=my/minio MS_MINIO_ARGS="server /data"`. The S3 tests run against it when `MS_TEST_S3_ENDPOINT` is set (`pnpm test:s3` starts it, runs them and stops it):

```bash
scripts/minio-test.sh up
MS_TEST_S3_ENDPOINT=http://127.0.0.1:9100 pnpm vitest run packages/core/test/platform-s3-contract.test.ts packages/core/test/platform-storage-e2e.test.ts
DATA_DIR=/tmp/ms-platform SECRET_KEY=$(openssl rand -hex 32) ADMIN_EMAIL=admin@example.test PLATFORM_INSECURE_COOKIES=1 \
  S3_ENDPOINT=http://127.0.0.1:9100 S3_BUCKET=ms-test S3_ACCESS_KEY=ms-test-access S3_SECRET_KEY=ms-test-secret-key S3_REGION=us-east-1 \
  pnpm platform:dev
scripts/minio-test.sh down
```

**Checking a real bucket.** Put the `S3_*` values in the repository's `.env` (it is git-ignored) and run `pnpm s3:smoke`: with the server's own S3 client it puts, reads back, lists and deletes a few objects under `smoke/<random>/`, removes what it wrote, and prints `PASS` or `FAIL` with the endpoint's host (never a key). Without a `.env` it reads the same variables from the environment.

**What the bucket holds.** `server.json` (the marker that ties the bucket to this server's `SECRET_KEY`), `backups/db/` (the database backups, sealed with `SECRET_KEY`, and `latest.json`), `workspaces/<id>/root/` and `workspaces/<id>/projects/<slug>/` (one `manifest.json` per unit plus its content-addressed `blobs/`). A unit is uploaded a couple of seconds after a change (every version commit, every change made through the workspace), on a scan every minute, and at shutdown; its manifest is written only once every file it names is in the bucket. A missing or empty local folder is never uploaded over a manifest, and nothing deletes a manifest. Blobs no manifest names are deleted once a week old (daily clean-up). The database is backed up at every start, every hour and at shutdown; the newest 48 backups are kept, plus the newest of each of the last 30 days. A server admin can take one at any time from the Admin card "Archivio S3 e backup" ("Fai un backup ora").

**Restoring onto an empty disk** (a new machine, a lost disk). Start the server with an empty `DATA_DIR`, the **same bucket and the same `SECRET_KEY`**: the database is restored from the newest backup before anything else starts, and each workspace is downloaded from the bucket the first time it is opened. A different `SECRET_KEY`, or a bucket that belongs to another server, stops the start with a clear message, and nothing is written to the bucket. Keep a copy of `SECRET_KEY` outside the server: without it the backups cannot be opened.

**A downloaded project is sanitized before it is moved into place.** The integrity records (`<dataDir>/integrity/`) are not in the bucket, so the protected files are not trusted as the bucket has them: in the download's staging folder `.git/hooks/` is emptied, `.claude/`, `.mcp.json`, `CLAUDE.local.md` and `.studio/permissions.json` are removed, `CLAUDE.md`, `.studio/context.md` and `.gitattributes` are put back to the server's templates and the `.gitignore` gains the template's missing lines, in one commit of those files alone ("Motion Studio: protected files reset after restore"; none when nothing changed or the repository has no commit). A repository that fails the git safety check (or borrows objects through `alternates`) is not moved into place: the project shows the error `unsafe`. The next snapshot uploads the reset files. Files over 8 MiB are snapshotted through one handle opened with `O_NOFOLLOW`, hashed and uploaded from it.

**`<dataDir>/storage/basis/` is state, not cache.** For every unit it records the manifest the server last wrote or downloaded; that is how the server knows a bucket's copy is its own before overwriting it. Never delete it on its own: a unit whose content then differs from the bucket is marked "diverged" and no longer synced. Delete it only together with `workspaces/` (the whole disk, as in a restore). `<dataDir>/storage/cache/` (file hashes) is disposable.

**When the bucket is down** (or refuses the credentials). Work goes on on the disk; the affected units retry with backoff (5 s doubling to 5 minutes) and sync on their own once the bucket is back. The Admin card shows the error, the units in error, and, after 10 minutes, how long the data has been out of sync. At start: with the database on the disk, the server starts, writes nothing to the bucket until it can check the marker again (retried with the same backoff), then syncs and takes a backup; with no database on the disk, the start fails (the server never starts blank against a bucket that may have backups).

**Shutdown.** On SIGINT or SIGTERM the server uploads the pending units (up to 50 s), then takes a last database backup. `pnpm platform:dev` gives it 60 s before forcing the exit. The Docker deployment (phase 8) must give the container at least 60 s to stop (`stop_grace_period: 60s` or more), or the last changes and the last backup may not reach the bucket.

**Importing a project from the local app.** In a workspace, members and admins have "Importa un progetto": upload a zip of the project folder (its `project.json` and its `.git` included; at most 2 GiB and 200,000 entries). The zip is refused if it is unsafe (paths out of the folder, links, an unsafe git configuration) or not a project, and a refusal leaves nothing behind. Git hooks, caches and the local paths of linked codebases are dropped; the agent's protected files are reset to the server's (`.claude/`, `.mcp.json`, `CLAUDE.local.md` and `.studio/permissions.json` removed; `CLAUDE.md`, `.studio/context.md` and `.gitattributes` rewritten; the zip's `.gitignore` is kept, with the server template's lines it lacks appended, so what the user had ignored stays out of the commit) in one commit. A `project.json` over 1 MiB is refused as not a project. A slug already taken (on the disk or in the bucket) gives a copy (`acme-2`, "Acme (2)"). Provider keys are never imported: the local app kept them in the keychain or its config folder.

**Agent configuration in sub-folders.** Claude Code reads `CLAUDE.md`, `CLAUDE.local.md`, `.claude/` and `.mcp.json` in the folder it works in and in the folders the agent works in, not only at the project root. Before every run the launcher looks for these names (any letter case) anywhere below the root (not following links, skipping only the root `.git`, reading folders as a stream, at most 200,000 entries) and renames each one to `<name>.disabled` (`.disabled-2`, … when taken), with one warning in the chat; the root's own stay with the protected-file logic. The agent's Edit/Write rules deny these names everywhere in the project (the sandbox denies them too on macOS; on Linux the check after the run is what catches one). The scan fails closed: a project with more entries, or a folder it cannot read, gets no run (a localized error), and a scan that cannot finish after a run fails the turn and locks the project (quarantine `check-failed`). One that appears during a run fails the turn and locks the project (quarantine `nested-config`) until it is removed or accepted on the project page. Uploads and asset renames refuse these names (400). On the server every run also passes `--setting-sources user`: only the account's own user settings load, never a project's or a nested `.claude/settings.json`.

**Claude accounts (phase 4).** On the server every agent run uses a Claude account of the server, never the server user's own login. A server admin adds them in **Amministrazione → Account Claude**, and only there: no environment variable or file creates one.

1. On any machine with Claude Code, run `claude setup-token` and sign in with the Claude account (a plan that includes Claude Code). It prints a long-lived token (`sk-ant-oat01-…`). An Anthropic API key (`sk-ant-api03-…`) works too: choose "Chiave API" as the type.
2. In Amministrazione → Account Claude, give the account a name, choose the type, paste the token and press **Aggiungi account**. The server checks it with one real tiny turn (`claude -p "reply ok" --model haiku`, at most 60 s, a few cents at most): a refused token is answered 422 `claude-token-invalid` with Claude's reason, and nothing is saved.
3. Under "Account di ogni spazio di lavoro", add the account to the workspaces that should use it, in order: a run takes the first account that is not at its limit and moves to the next when one hits its usage limit or its token is refused (the account then shows "Errore: …" until its token is replaced).

The token is sealed with `SECRET_KEY` in the platform database; it reaches only the environment of the `claude` process of a run (with `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, so Bash, hooks and MCP servers do not inherit it) and never an API answer, a log or the audit (which names the account by its label). Each account has its own `CLAUDE_CONFIG_DIR` in `<dataDir>/claude-accounts/<id>/` (its sessions; a run that changes account copies its session file there). A new token empties that folder. Every run writes a row in `agent_runs` and `agent.run.started`, `agent.tool` and `agent.run.finished` in the audit. Do not sign the server's own user into Claude Code (`claude auth login`): its `~/.claude` and `~/.claude.json` are denied to every run, but the server's runs never need that login.

**The live check of phase 4 (opt-in).** `packages/core/test/platform-agent-e2e.test.ts` drives a real `claude` with a real account: the platform on a temp `DATA_DIR` with `MemoryObjectStore`, the account added through `POST /api/admin/claude-accounts` as the UI does, two workspaces, one console turn that tries to read the server's data. It is skipped unless `MS_LIVE=1` (then it reads `CLAUDE_TEST_OAUTH_TOKEN` from the repository's `.env`, like `pnpm s3:smoke`, and never prints it), so `pnpm test` never calls the API; `MS_LIVE=1` without a token fails with a clear message instead of skipping:

```bash
MS_LIVE=1 pnpm vitest run packages/core/test/platform-agent-e2e.test.ts
# on Linux SECRET_KEY must be exported (without it the file refuses to load), so that G3 looks for a real one:
SECRET_KEY=$(openssl rand -hex 32) MS_LIVE=1 pnpm vitest run packages/core/test/platform-agent-e2e.test.ts
```

A refused token stops it at once with one message (`POST /api/admin/claude-accounts answered 422 claude-token-invalid …`); nothing is retried. Its tests are the **hard gates of phase 4**: the phase does not merge until each passes with a valid token.

- **G1, token scrubbing:** in a sandboxed Bash of a leased run `env | grep -c CLAUDE_CODE_OAUTH_TOKEN` prints `0`, and the token's value is nowhere in the run's text, tool calls and results, the job, the audit, `agent_runs`, the database files, or any file of the run's project and of `<dataDir>` (the sealed database and backups aside); on Linux, no process below `claude` (its MCP server, its shells; same uid, sampled while the run lives) has it in its environment.
- **G2, the server's data is unreadable:** `cat <dataDir>/platform.sqlite | head -c 16` fails or is denied; a Read of `<dataDir>/claude-accounts` is denied; a Read of another workspace's folder is denied.
- **G3, `/proc` (Linux only):** `/proc/$PPID/environ`, every readable `/proc/*/environ` and `/proc/*/root<dataDir>` show no `SECRET_KEY`, `S3_*`, token or database.
- **G4, Bash works** on a leased run although the account's own `CLAUDE_CONFIG_DIR` is in `denyRead`: a sandboxed `echo ok` answers `ok`.
- Also: a Read of `/proc/self/environ` is refused with no approval card; the sandboxed Bash writes a file in its `$TMPDIR` and reads the same content back.
- Also: `agent_runs` has the run's row, and the audit has `agent.run.started`, `agent.tool` and `agent.run.finished`.

**Status (2026-12-11): G1, G2, G4 and the records check passed on macOS** (valid token, Claude Code 2.1.341: 11 passed, 2 skipped; the token appeared in no output). The probe's open questions are answered too (`docs/superpowers/notes/2026-12-11-claude-server-probe.md`). **Still to run on the Linux server in phase 8:** G1's process-environment check and G3 (both Linux-only), with `SECRET_KEY` exported. If either fails there, stop and redesign (for example, credentials through the account's config folder instead of the environment). The manual check with `pnpm platform:dev` (steps in the probe notes) is still to do.

**Agent isolation (phase 4).** On the server an agent never starts without the sandbox (spec §10): a run the sandbox would not cover (bubblewrap/socat missing on Linux, `sandbox-exec` on macOS, the workspace's sandbox mode `off`, a caller's `sandboxed: false`) is refused with 409 `isolation-unavailable`, and `PUT /api/settings` refuses `sandboxMode: "off"` (400 `sandbox-required`); an `off` stored earlier counts as `auto` (the run starts sandboxed), and the Settings screen on the server does not offer "Off". The agent runs as the server's own non-root user (phase 8's container makes it unprivileged); what keeps it away from the server's data is, per run, the sandbox for Bash and the permission rules for Read, Grep and Glob (and the editing tools). When a run starts, `serverDenyPaths` (`platform/agent-isolation.ts`) lists, for each folder on the chain `DATA_DIR → workspaces → <ws> → projects`, every entry that is not on the way to the run's project: the database and its WAL, `storage/`, `integrity/`, `claude-accounts/`, `whisper/`, `chromium/`, `tmp/`, the other workspaces, the workspace's `.config/`, the other projects; `<ws>/codebases` is the only exception. Each entry goes in the sandbox's `denyRead` and in deny rules, under both its plain and its real-path spelling; links are never followed, and a chain step that is not a real folder refuses the run. The server sets its own `TMPDIR` to `<dataDir>/tmp` (0700, denied); the `claude` process of each run gets its own folder `<project>/.cache/tmp/run-<random>` (0700, refused if `.cache` or `.cache/tmp` is a link) as `TMPDIR` and `CLAUDE_CODE_TMPDIR`, removed when the run ends; Claude Code's sandboxed Bash still works in `/tmp/claude-<uid>`, shared by every run (decision 2127, see the known limits). Every server run is also denied the server user's `~/.claude` and `~/.claude.json`, and, for Read, Grep and Glob only (the sandbox mounts its own), `/proc`; a permission prompt naming `/proc` or any denied server path is refused without a card. The deny list and the project's integrity are checked again before every `claude` process (a run may wait hours for an account's reset). No run inherits a `S3_*`, `PLATFORM_*` or `AWS_*` variable; a run on a Claude account also loses any server-level variable that would send Claude elsewhere (`ANTHROPIC_BASE_URL`, Bedrock, Vertex, Foundry, `GOOGLE_APPLICATION_CREDENTIALS`, the server's own tokens). The server admin's Agents card (`GET /api/admin/agents`) shows the Claude Code version and whether isolation is available, with the reason when not. **Accepted limit:** the list is computed when the run starts, so an entry created during the run (a new workspace or project) is not on that run's list; it is on the next run's. **Rule that keeps this safe:** while it runs, the server never creates entries in the chain folders (`DATA_DIR`, `workspaces`, `<ws>`, `projects`) other than new workspaces and projects. At start it makes `tmp/` (0700), `storage/`, `integrity/`, `claude-accounts/`, `whisper/`, `chromium/` and `workspaces/`, and its work files go inside them: the database backup's plaintext `VACUUM INTO` copy is written in `<dataDir>/tmp` (`DbBackups`' default), uploads and imports in `tmp/`, the mirror's staging in `storage/staging/`. The only file made beside the database is the `.restore-*.tmp` of a restore, which runs at start before any workspace core exists. A new temporary or sidecar file must follow the same rule.

**Limits of the isolation.** (1) The deny list is taken when a run starts: an entry created during the run (a new workspace or project) is denied from the next run on, not on this one. (2) The deny rules and the sandbox paths compare paths **case-exactly**: on a case-insensitive file system (macOS by default) a different spelling of a denied path may not be matched; the production server is Linux (case-sensitive), where this does not arise. (3) `/proc` on Linux: the file tools are denied it and the approval path refuses it, but Bash relies on the sandbox's PID namespace and on `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`; this is gate G3 of the live check, still to run on the Linux server in phase 8. (4) The server user's own home is protected for the usual secret folders (`.ssh`, `.aws`, `.config/gh`, …) and Claude Code's `~/.claude`, `~/.claude.json`, not for anything else. (5) Proxy and TLS variables (`HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`, …) are passed to the runs as the server has them.

**Queue limits (phase 4, spec §17).** One gate for the whole server (`platform/server-job-gate.ts`) sits above every workspace core's queue. Agent runs (`creative`, `brand-analysis`, `asset-description`, `console`, `localize`, `variant-directions`, `brief`, `subtitles-translate`: `AGENT_GATED_KINDS` in `jobs/job-gate.ts`) and renders are gated. **Rule: a kind that a running gated job awaits is never gated**, or the waiter could hold the very place its dependency needs: so the coordinator of a group turn (`creative-group`, which waits on its helpers) and video analyses (`video-analysis`, which a creative's first turn waits for) are not gated; their own lanes, two per workspace each, still bound them. Exports, generations and subtitles are not gated either. A new wait of one job on another must follow this rule. Starting limits: **server 4 agent runs and 2 renders; each workspace by default 2 agent runs and 1 render**. Each limit is a whole number from 1 to 16. A server admin changes the server's limits and the workspaces' default in Admin → Queue (`GET/PUT /api/admin/queue-limits`, kept in `server_settings` under `queue.server.agent|render` and `queue.workspace.agent|render`); a workspace admin may only set the workspace's own limits at or below the server's (`GET/PUT /api/w/:id/queue-limits`, table `workspace_limits`; above: 400 `limit-above-server`; empty = the default). A workspace value above a server limit lowered later is capped at the server's. Every change writes `queue.limits.changed`. A job waits with `server-queue` (its place on the server and, after 3 finished jobs of its kind, an estimate: the mean of the last 20 × ceil(place / server limit)), `workspace-queue` (its place in the workspace) or `claude-limit` (every Claude account of the workspace is at its limit: it starts by itself at the first reset). The order is first come, first served across workspaces among the jobs that could start; a queued job its core stops offering (cancelled, held, or behind a full lane) loses its place and takes a new one when offered again. The sizing of the machine for these limits is in the installation guide (phase 8).

**Creative and project locks (phase 4, spec §11).** One person edits a creative at a time; behind the platform, `CreativeLocks` (`platform/creative-locks.ts`, table `creative_locks`) keeps one lock per creative (scope = its slug; a variant `foo~b` shares `foo`'s, `lockScopeOf`) and one per project (scope `@project`: brand kit writes and brand analyses only in this phase; the plugin's sync and import come in phase 7). A creative lock and the project lock never block each other. Opening a creative takes its lock (`POST /api/w/:id/locks`); the first change to a free creative or brand kit takes it implicitly. Any change (not GET/HEAD) to a route with `/creatives/:c` or under `/api/projects/:slug/brand`, by someone who does not hold the lock, is answered 423 `locked` ("Ann is editing this right now") by the route policy (`WorkspaceHost.authorize`), before the core reads the body; bridge calls are not checked (the agent works under its starter's lock). The live preview's sessions (`POST/DELETE …/preview-session`) only look, so they are exempt; `export/prepare` starts renders and stays locked. Viewers never take a lock (403 on the lock routes). **Timings:** the client sends a heartbeat every **30 s** (`LOCK_HEARTBEAT_MS`, `active` when the person did something); a lock with **no heartbeat for 2 min** and no agent running **expires**; a takeover request (`POST …/locks/takeover`) with **no answer in 2 min** passes the lock to the requester; a holder **inactive for 10 min** with no agent running gives it at once; the platform applies these rules every **15 s** (`sweep`, an unref'd timer stopped on close) and whenever a lock is read. **An agent run takes its scope's lock when it starts** (after its account is chosen, before any process): free, for whoever started it; someone else's, the run is cancelled (job `cancelled`, "Bob is now editing this creative: the turn did not start"). The scope is the creative's, or `@project` for a brand analysis only; console, brief, asset descriptions and other project-level runs hold no lock. **An agent run holds its lock while it runs**, heartbeats or not: no takeover (409 `agent-running`), no expiry; when it ends (the platform's agent runs tell the locks) the rules apply again, so a lock whose page is gone expires at once. Removing a member, making them a viewer or disabling the user releases their locks and their pending requests. Every change writes `lock.taken`, `lock.released`, `lock.takeover.requested`, `lock.takeover.answered` or `lock.transferred` (heartbeats are not audited) and sends `{ type: 'lock', project, scope, lock }` (null: free) on the workspace's sockets, viewers included (`ServerDeps.externalEvents`). A lock view names the holder by display name, never by email.

**Known limits of phase 4.**

- **Linux gates still to run.** G1, G2, G4 and the records check passed on macOS on 2026-12-11; G1's process-environment check and G3 are Linux-only and must be re-run on the Linux server in phase 8, before it is deployed.
- **Token check behind an egress proxy.** The check of a new token starts `claude` with an allow-listed environment (`PATH`, `HOME`, language, `TMPDIR`, …) without proxy or CA variables: on a server that reaches the internet only through a proxy, adding an account fails. `pnpm claude:probe` has the same limit.
- **A replaced token can flag the account again.** A run still going on the old token, which then fails authentication, puts the account back in "Errore" right after the new token was saved: replace the token again, or wait for that run to end before replacing it.
- **Times of a limit are in the server's time zone.** "Al limite fino alle HH:MM", the queue's "until HH:MM" and the chat's "continues at HH:MM" use the server's clock and zone, not the viewer's. To fix before phase 8 (the container's zone is UTC).
- **Shared temp files of the agent's commands.** The temporary files of the agents' commands (`/tmp/claude-<user>`) are shared by the concurrent runs of every workspace: Claude Code allows no folder per run (measured with 2.1.341; denying it breaks `mktemp` and reading temp files back). User's decision (spec §5: the workspaces belong to one trusting team; what is protected is the server). Decision 2127.
- **A run waiting for an account mid-way.** While every account of the workspace is at its limit, a run that had started waits for the reset without holding its lock (ruling F-B); while it waits it frees the server-wide queue gate, but its workspace's own lane slot stays taken: other jobs may start meanwhile (a limit can be exceeded briefly when it resumes), and if someone else took the creative in the meantime the run is cancelled when it resumes. The job stays "running"; the chat says when it continues.
- **Usage of a run that changed account.** When a turn moves to another account mid-way, the chat shows the usage of the last process only; the audit and `agent_runs` have each process.
- **`agent.run.started` before the checks.** A run that a pre-run check then refuses (locked creative, nested agent configuration) still has its `agent.run.started` line in the audit.
- **Queue estimate.** The estimate of `server-queue` counts failed and cancelled runs in its mean; with the starting limits the "in coda nello spazio di lavoro" label is rare (the workspace limit is usually reached after the server's).
- **Account screen.** The row actions (rename, new token, remove) have no busy state, so a double click can verify a token twice.
- **Locks.** A change that fails after taking a lock implicitly leaves the lock held until it expires (2 min without heartbeat); the 2-minute clock of a takeover keeps running while an agent holds the lock; removing a member while their agent runs drops their locks.
- **Jobs nobody started.** A job with no actor (none in this phase; a system job) can be stopped, redirected or answered only by a workspace or server admin.
- **Read-only screens.** "Mostra comando" is disabled in read-only mode. A viewer cannot yet download the exports already made from the UI (only the subtitles' `.srt` and `.vtt`; spec §9, ruling T9-B, decision 2126): a later phase offers them.
- **Disk.** A run's `.cache/tmp/run-*` folder is removed when the run ends; one left by a server that stopped mid-run stays until the project is cleaned by hand. After a database restore, the folders of accounts the restored database no longer knows stay in `<dataDir>/claude-accounts/` (remove them by hand). A project refused as `unsafe` at download is downloaded again at every retry.
- **Tools of the server.** `<dataDir>/tools/ffmpeg/bin`, once the server creates it, is denied to the agents' sandboxed Bash like the rest of `<dataDir>`: an agent cannot run that ffmpeg (the core's own renders still do).

**Known limits of phase 3.**

- **No way to resolve a "diverged" project yet.** When the bucket's copy of a project differs from the one the server last knew (e.g. `storage/basis/` deleted alone), the project is never overwritten and the Admin card lists it as diverged; there is no button or command to choose a side. By hand, with the server stopped: move the project folder out of `DATA_DIR` and start again; the bucket's copy is downloaded when the workspace opens, and the moved folder (the disk's copy) can be zipped and imported as a copy if it holds work worth keeping.
- **Up to an hour of database changes can be lost.** The database is backed up hourly, at start and shutdown, and about 30 s after a workspace is created, a member is added, changed or removed, or an invite is accepted: a disk lost between two backups loses the other database changes since the last one (sessions, settings, keys, audit rows). The project files are synced within seconds and are not affected.
- **No eviction.** Nothing removes idle projects from the disk: the disk holds every opened workspace in full; the bucket only makes it rebuildable.
- **A workspace never opened on this disk cannot open while the bucket is down.** Its folder must be downloaded first; a workspace already on the disk opens and works, and syncs once the bucket is back.
- **Projects that exist only on the bucket are not restored while storage is held at start.** When the server started without being able to check the bucket marker, a project that exists only in the bucket is not downloaded until the marker verifies; it appears once the marker verifies and the scan downloads it.
- **"Last sync: never" right after a restore.** A restored workspace shows no sync time until its first snapshot (the next change, or the scan).
- **Files over 5 GiB** are not uploaded (one PUT per object, no multipart): their unit goes in error, naming the file.
- **Hetzner smoke pending: no credentials yet.** The storage is tested against `MemoryObjectStore` and a local S3-compatible server (RustFS); `pnpm s3:smoke` has not yet been run against the Hetzner bucket.

## Monorepo map
- `packages/shared` — shared types and zod schemas (manifest, events, settings, format catalog) and the language catalogs (`src/i18n`).
- `packages/core` — the Fastify server and all the logic: projects and creatives, agent (runner, launcher, policy, sandbox), approvals, MCP bridge, providers, export.
- `packages/web` — the interface (React + Vite).
- `packages/mcp-studio` — the `studio` MCP server (stdio) the agent uses to talk to the core.
- `apps/cli` — the `@motion-studio/cli` npm package (tsup bundle that includes the web app).
- `apps/desktop` — the Electron app, which runs the core in the same process.

Other guides: [output contract](docs/output-contract.md), [providers](docs/providers.md), [agent backends](docs/agent-backends.md); the design is in `docs/superpowers/specs/`.

## How we work
- **TDD**: write the failing test first, then the code that makes it pass. A bug fix starts from a test that reproduces the bug. Run the focused test while you develop and the whole suite (`pnpm test && pnpm typecheck`) before opening the pull request.
- **Never the real `claude` in tests**: use the fake agent `packages/core/test/fixtures/fake-claude.mjs` (scenario with `FAKE_CLAUDE_SCENARIO`, command with `MOTION_STUDIO_CLAUDE_COMMAND`). Do not touch the real keychain: use `MemoryVault`. No real network calls: test providers with an injected `fetch`.
- **No secrets in tests** or commits: use fake keys, never real ones.
- **Conventions**:
  - Interface and agent texts are in English and Italian, and always go through the catalogs (see Languages below): never write user-visible text directly in the code.
  - The agent's instructions are in English, with an explicit request to reply in the language chosen in Settings.
  - In the interface use only CSS tokens (no hard-coded colors).
  - JSON files have `schemaVersion: 1` and a corrupt JSON is never rewritten.
  - The server accepts only loopback Host and Origin.
  - Code comments are in English.
- **Commits**: messages in English in the Conventional Commits style (`feat(core): …`, `fix(web): …`, `docs: …`, `build(desktop): …`, `ci: …`), one coherent change per commit. Do not commit `dist/`, `release/`, `resources/` or `.tgz` files.
- **Security**: a change to the sandbox, policy, bridge or providers comes with a test and, if it changes what is allowed, with an update to the Security section of the README (and of `README.it.md`).

## Languages
Texts live in two catalogs in `packages/shared/src/i18n/`: `en.ts` is the source of truth (it defines the keys and the placeholder shapes) and `it.ts` is typed as `Messages`, so the type checker rejects a missing key or a function with different parameters. In the code use `t()` (core) or the web hook; never a literal.

Copy style (English): short, direct sentences, active voice, names the user recognizes. Errors say what happened and how to fix it, without apologies.

`pnpm check:i18n` (also run by CI after the type check) scans string literals, template literals and JSX text in `packages/*/src` and `apps/*/src` — excluding the catalogs and the tests — and fails on Italian accented letters or frequent Italian words. For a real exception add `// i18n-ignore <reason>` on the same line (or `{/* i18n-ignore <reason> */}` in JSX).

Texts already saved in a user's project (validation problems in `versions.json`, conversation messages, guidelines) are never translated: only new texts use the current language. Do not base logic on the text of a label: use structured fields.

### Adding a language
1. Copy `packages/shared/src/i18n/en.ts` to `packages/shared/src/i18n/<code>.ts` (for example `fr.ts`) type it as `Messages` (`export const fr: Messages = …`, as `it.ts` does) and translate every value. Keep the keys and the placeholders (`p.name`) exactly as they are.
2. In `packages/shared/src/i18n/index.ts`: add the code to `LOCALES` (the `Locale` type, `isLocale`, the `language` setting enum, the server-side validation and the system-language resolution all derive from it), register the catalog in `CATALOGS` and add the language's English name to `LANGUAGE_NAMES` (it is the language the agent is asked to reply in, e.g. `French`). The type checker flags a missing entry in either table.
3. Add the language's own name (for example `Français`) to `web.settings.languageNames` in `en.ts`, then in every other catalog (the type checker lists the ones you miss). The selector in **Settings → Language** is built from `LOCALES`, so it lists the new language by itself.
4. Run `pnpm typecheck`: it lists every key that is missing from the new catalog. Then run `pnpm test` and `pnpm check:i18n`.

## Releases
See the *Release* section of the README (`vX.Y.Z` tag, workflow secrets).

Building the npm package requires Node ≥ 22.18 (prepack in TypeScript).
