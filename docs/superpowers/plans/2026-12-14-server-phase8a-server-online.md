---
stubwise:
  project: motionstudio
  ticket: 1  # https://stubwise.thecove.it/#/p/MOST/tasks?task=MOST-1
---

# Server Phase 8a — The Server Online — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Motion Studio runs as a Docker container at `https://motionstudio.thecove.it`, with live previews on `https://preview.motionstudio.thecove.it`, storage on the production bucket `motion-studio`, and agent isolation working on Linux. The manual checks of phases 4–7 then happen there.

**Architecture:**
- **One image.** A multi-stage `Dockerfile` builds the web UI and the composition runtime, and installs the server's sources with their production dependencies. It runs the platform entry through `tsx`, because the core uses TS parameter properties, which Node's type stripping refuses.
- **What the image carries.** Every program the server needs: git, ffmpeg, Chrome for Testing, `whisper-cli`, a pinned Claude Code, bubblewrap and socat.
- **Publishing.** A GitHub workflow publishes `ghcr.io/aleloca/motion-studio`, as Prototyper does:
  - `latest` from `main`;
  - `x.y.z` from tags.
- **Behind the existing Caddy.** The host already runs Caddy inside the Stubwise compose (ports 80 and 443, site snippets in `/opt/stubwise/caddy.d/*.caddy`). The container joins that network and publishes no port. A snippet with the two Motion Studio hostnames points them to it. Caddy issues their certificates.
- **The Linux gates of phase 4 run here** (decisions 2103, 2128):
  - G1: the token never reaches Bash;
  - G3: `/proc` shows no secrets;
  - G4: Bash still works with the account folder hidden.

  Bubblewrap inside Docker needs user namespaces, and the host restricts unprivileged ones (`kernel.apparmor_restrict_unprivileged_userns = 1`). Task 2 measures the least container permission that makes the sandbox work, and pins it in the compose file.

**Tech Stack:** Docker (BuildKit, buildx for `linux/amd64` + `linux/arm64`), GitHub Actions, Caddy 2 (existing), Node 24, pnpm, tsx. No new npm dependency, except `tsx` moving from dev to production dependencies of `@motion-studio/core`.

**Spec:** `docs/superpowers/specs/2026-12-10-server-workspaces-design.md`:
- §19, Deploy: the image contents, the data volume, the `.env`, HTTPS behind a proxy, `deploy/`;
- §21, phase 8, in part: the Docker image, compose, the guide, the first server on Hetzner.

The release half of phase 8 is a later plan: the new desktop app version and its separate update channel, the published plugin, the README rewrite, and the guide screenshots (decision 2174).

**User decisions (2026-12-14):**
- Deploy first, then all manual checks of phases 4–7 on the real server.
- The server uses the production bucket `motion-studio` from the start. Test data is deleted at the end of the checks.
- Hostnames: `motionstudio.thecove.it` (app) and `preview.motionstudio.thecove.it` (previews).
- The machine is the existing host of Stubwise and Prototyper, `178.105.49.91`:
  - Ubuntu 24.04, 16 vCPU, 30 GB RAM, about 314 GB free, Docker 29, Compose v5;
  - SSH as `root` with `~/.ssh/motion_studio_server`.
- Fixes found during the checks go out as new images.

## Global Constraints

- **Secrets never printed.** `SECRET_KEY`, the `S3_*` keys and any Claude token never appear in chat, in logs, in a command line visible in `ps`, or in git.
  - `SECRET_KEY` is generated on the server with `openssl rand -hex 32` straight into `.env`.
  - The `S3_*` values reach the server's `.env` through ssh stdin from the repo's `.env`, never echoed.
  - `/opt/motion-studio/.env` is mode `0600`, owner root.
- **Claude accounts come from the Admin UI only.** They never come from `.env` or environment variables (decision recorded in memory: claude-accounts-ui-only). `CLAUDE_TEST_OAUTH_TOKEN` in the repo `.env` is for the gate tests only and never reaches the server's `.env`.
- **Shared host: don't break the neighbours.** Stubwise, Prototyper and Caddy are in production on the same host.
  - A step that changes them, such as adding a snippet to `/opt/stubwise/caddy.d/` or reloading Caddy, is announced and confirmed by the user before it runs.
  - Reload Caddy with `caddy reload`, never with a restart of the stack.
  - `caddy validate` runs on the new config first, and nothing is reloaded if it fails.
- **No published ports.** The container publishes no host port. It is reachable only through Caddy on the shared Docker network (`stubwise_default`).
- **Platform environment.** The server reads these variables:
  - `DATA_DIR=/data` and `PORT=4400`;
  - `PLATFORM_ORIGIN=https://motionstudio.thecove.it` and `PREVIEW_ORIGIN=https://preview.motionstudio.thecove.it`;
  - `SECRET_KEY`;
  - `ADMIN_EMAIL` (the user's address, set by the user);
  - `PLATFORM_TRUST_PROXY` = the `stubwise_default` subnet;
  - `S3_ENDPOINT`, `S3_BUCKET=motion-studio`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION`;
  - `TZ=Europe/Rome`.

  Cookies are secure: there is no `PLATFORM_INSECURE_COOKIES`.
- **Pinned versions.** These are recorded as build arguments in the `Dockerfile` and in the guide:
  - Node 24;
  - Claude Code at the version the phase 4 gates passed with (2.1.341, decision 2128) unless Task 2 has to move it;
  - whisper.cpp, a fixed tag;
  - Chrome for Testing, a fixed version.
- **Decisions log** continues from **2211**.
- **Language.** The guide `docs/self-hosting.md` is in English, `docs/self-hosting.it.md` in Italian. Decisions are in Italian.

## Review Focus

1. **A wrong or missing environment.**
   - A missing `SECRET_KEY` or `DATA_DIR`, or a wrong `S3_*`, must stop the container at start with one clear line, and never start half-configured.
   - `PREVIEW_ORIGIN` on the same host as `PLATFORM_ORIGIN` must be refused, as phase 6 rules.

   Pinned in Task 1 (entry tests) and Task 3 (smoke).
2. **The data volume after a restart or an image update.**
   - Database, workspaces and the `storage/basis` state survive `docker compose up -d` with a new image.
   - A container whose `/data` is empty but whose bucket holds data restores from the bucket (phase 3 behaviour).

   Pinned in Task 3's smoke script, both cases, against the local S3 test server.
3. **The agent sandbox refused at runtime.** If bubblewrap cannot create its namespaces in the container, an agent run must fail with the existing `isolation-unavailable` error. It must never run without the sandbox, since `requireSandbox` defaults to true. Pinned in Task 2.
4. **Caddy forwarding and the client IP.**
   - Behind Caddy, the platform's rate limits and the audit must see the real client IP. They must not see Caddy's: `PLATFORM_TRUST_PROXY` is the network's subnet.
   - `Host` must reach the platform unchanged, so the preview host is recognised.

   Pinned in Task 4: an nginx/Caddy-free test of `parseTrustProxy` with a CIDR, plus a step of the bring-up that checks the audit IP.
5. **The image running as non-root and the volume's owner.** The container runs as an unprivileged user. A fresh named volume must be writable by it without a manual `chown`. Pinned in Task 3.

---

### Task 1: The production entry and the image

**Files:**
- Create: `packages/core/src/platform/server.ts`. It is the production entry: it reads the env, validates it, and starts `startPlatformServer`. `dev.ts` becomes a thin call to it, plus its dev-only options (`MS_DEV_UI_ORIGIN`, `PLATFORM_INSECURE_COOKIES`).
- Modify: `packages/core/package.json`:
  - `tsx` moves to `dependencies`;
  - new script `"start": "tsx --disable-warning=ExperimentalWarning src/platform/server.ts"`.
- Create: `Dockerfile`, `.dockerignore`
- Create: `deploy/docker/healthcheck.mjs`. It sends `GET http://127.0.0.1:4400/api/server-info` and exits 0 on a 200.
- Test: `packages/core/test/platform-server-entry.test.ts`

**Interfaces:**
- Produces:
  - `export function serverConfigFromEnv(env: NodeJS.ProcessEnv): PlatformServerOptions`, in `server.ts`. It throws `Error` with a one-line message naming the variable.
  - `export async function main(): Promise<void>`. It runs only when `server.ts` is the entry, like `dev.ts` today.

The `Dockerfile`:
- **Build stage** `node:24-bookworm-slim`:
  - `pnpm install --frozen-lockfile`, then `pnpm build` (runtime and web);
  - `pnpm deploy --filter @motion-studio/core --prod /app`, or the equivalent that keeps `packages/shared`, `composition-runtime/dist`, `mcp-studio` and `web/dist` at the paths the core resolves.
- **Runtime stage** `node:24-bookworm-slim`:
  - `apt-get install --no-install-recommends`: `ca-certificates git ffmpeg bubblewrap socat tzdata` plus the system libraries Chrome for Testing needs.
  - Chrome for Testing goes into `/opt/chrome`, at the pinned version. Pass the path through the variable or option the core's Chrome lookup already reads (read `render/chromium-provider.ts`). Add `MS_CHROME_PATH` only if no such seam exists, and record that as a decision.
  - `whisper-cli` is built from whisper.cpp at a pinned tag in a separate stage, then copied to `/usr/local/bin`. No model is included: models are installed from Admin into `/data`.
  - Claude Code: `npm install -g @anthropic-ai/claude-code@<pinned>`.
  - `USER node`; `VOLUME /data`; `/data` is created and owned by `node`, mode 700.
  - `ENV NODE_ENV=production DATA_DIR=/data PORT=4400`; `EXPOSE 4400`.
  - `HEALTHCHECK` runs `deploy/docker/healthcheck.mjs`.
  - `CMD ["pnpm", "--filter", "@motion-studio/core", "start"]`, or the direct `tsx` call: whichever keeps PID 1 a process that forwards SIGTERM. Add `init: true` in compose (Task 4) if needed.
- **Server version:** `GET /api/server-info` answers the root `package.json` version. Pass it as build argument `MS_VERSION` and keep the existing reading working.

- [ ] **Step 1: Write the failing tests.** In `platform-server-entry.test.ts`:
  - **Missing values.** `serverConfigFromEnv({})` throws `/DATA_DIR is required/`. With `DATA_DIR` set but no `SECRET_KEY` it throws `/SECRET_KEY is required/`. A short `SECRET_KEY` throws `/32 bytes/`.
  - **Origins.** `PREVIEW_ORIGIN` equal to `PLATFORM_ORIGIN` throws, with the message phase 6 gives.
  - **Full env.** A complete env (local S3 values) gives options with `trustProxy` parsed and the `previewOrigin` and `origin` values. `insecureCookies` is absent.
  - **Port.** `PORT=abc` throws `/PORT must be a port number/`.
- [ ] **Step 2: Run them to see them fail.** `pnpm vitest run --project @motion-studio/core test/platform-server-entry.test.ts`
- [ ] **Step 3: Write the code.** Implement `server.ts`, slim `dev.ts` onto it, and write `Dockerfile`, `.dockerignore` and `healthcheck.mjs`. Keep `scrubPlatformEnv()` as the first thing after reading the env.
- [ ] **Step 4: Check.**
  - The tests pass, and `pnpm typecheck` passes.
  - `docker build -t motion-studio:dev .` succeeds on this Mac, natively for arm64.
  - `docker run --rm motion-studio:dev sh -c 'git --version && ffmpeg -version | head -1 && bwrap --version && socat -V | head -2 && whisper-cli --help | head -1 && claude --version && ls /opt/chrome'` prints each tool.
- [ ] **Step 5: Commit.** `feat(deploy): production entry and the Motion Studio server image`

---

### Task 2: Agent isolation inside the container, and the Linux gates

**Files:**
- Modify, if the measurement needs it: `packages/core/src/platform/agent-isolation.ts` and the sandbox detection, only to report the container case clearly.
- Create: `deploy/docker/seccomp-bwrap.json`, only if the measurement shows a custom profile is the least privilege. Start from Docker's default profile and allow `unshare`/`clone` with `CLONE_NEWUSER` and `CLONE_NEWNS`.
- Create: `Dockerfile` target `gates`. It is the runtime image plus the repo's dev dependencies and tests, so the phase 4 live test runs on Linux.
- Create: `scripts/linux-gates.sh`. It builds the `gates` target and runs it with the chosen security options. It passes `CLAUDE_TEST_OAUTH_TOKEN` from the repo `.env` as a Docker secret file, never as `-e`, and runs `MS_LIVE=1 pnpm vitest run packages/core/test/platform-agent-e2e.test.ts packages/core/test/platform-agent-isolation.test.ts`.
- Modify: `docs/superpowers/notes/2026-12-11-claude-server-probe.md` (Linux results)
- Test: the existing `platform-agent-isolation.test.ts` and `platform-agent-e2e.test.ts` (G1–G4), run on Linux

**What to measure.** Run in this order, and stop at the first that passes all four gates. Docker Desktop's Linux VM is the first target, and the Hetzner host is the reference (Task 5 reruns the script there).
1. No extra options.
2. `--security-opt apparmor=unconfined`.
3. The custom seccomp profile above, plus `apparmor=unconfined`.
4. `--security-opt seccomp=unconfined --security-opt apparmor=unconfined`.

Never `--privileged`, never `--cap-add SYS_ADMIN`. The chosen line is what Task 4's compose file uses.

- [ ] **Step 1: Write the failing test.** Add a case to `platform-agent-isolation.test.ts`: on Linux, when bubblewrap cannot create a user namespace (simulated through the existing detection seam), an agent run answers `isolation-unavailable` and starts no `claude` process (Review Focus 3).
- [ ] **Step 2: Run it to see it fail, where it does.**
- [ ] **Step 3: Measure, then pin the result.**
  - Run `scripts/linux-gates.sh` with each option set in the order above.
  - Record each attempt's outcome in the probe notes: G1, G2, G3, G4 pass or fail, plus the error text.
  - Pin the least option set that passes.
  - Fix anything the gates reveal. If G1 or G3 fails on Linux, stop and report BLOCKED with the evidence: decision 2103 says to redesign then, not to patch.
- [ ] **Step 4: Check.** `scripts/linux-gates.sh` passes all four gates on Linux. Write the transcript summary, never a token, into the probe notes.
- [ ] **Step 5: Commit.** `feat(deploy): agent sandbox inside the container; phase 4 Linux gates pass`

---

### Task 3: The smoke test of the image

**Files:**
- Create: `scripts/docker-smoke.sh`
- Modify: `package.json`, new script `"docker:smoke": "scripts/docker-smoke.sh"`

**What the script does:**
1. It builds the image, then starts the local S3 test server (`scripts/minio-test.sh up`).
2. It runs the container on a fresh named volume with a generated `SECRET_KEY` and the local S3 env. It publishes port 4400 on `127.0.0.1` only, for the test.
3. **Start.** It waits for `healthy`. `GET /api/server-info` answers the version.
4. **Admin invite.** The admin invite line appears in the logs for `ADMIN_EMAIL=smoke@example.com`.
5. **Accept and create.** Using the invite link from the logs, it accepts the invite over HTTP, creates a workspace and a project, and waits until the storage status in `GET /api/admin/storage` (the existing admin route) shows the project unit uploaded.
6. **Restart (Review Focus 2).** It runs `docker compose up -d --force-recreate` on the same volume. The project and the user are still there.
7. **Restore (Review Focus 2).** It starts a second container on a new empty volume with the same `SECRET_KEY` and bucket. It restores, and the project lists.
8. **Volume owner (Review Focus 5).** No manual `chown` is needed: the volume is created by Docker from the image's `/data`, so the owner is `node`.
9. **Wrong env (Review Focus 1).** A container with `SECRET_KEY` missing exits non-zero, and its log has the one-line message.
10. It cleans up containers, volumes and the S3 server, and prints PASS or FAIL per step.

- [ ] **Step 1: Write the script.** It is the test itself: each numbered check is an assertion that exits non-zero with the step's name.
- [ ] **Step 2: Run it.** `pnpm docker:smoke`. Expected: every step PASS.
- [ ] **Step 3: Commit.** `test(deploy): docker smoke test — start, restart, restore from the bucket, wrong env`

---

### Task 4: The deploy kit, the image workflow, and the guide

**Files:**
- Create: `.github/workflows/docker.yml`. It is Prototyper's workflow adapted:
  - it publishes `ghcr.io/${{ github.repository_owner }}/motion-studio` for `linux/amd64,linux/arm64`;
  - `latest` from `main`, `x.y.z` and `x.y` from `v*` tags;
  - `MS_VERSION` comes from the root `package.json`.
- Create: `deploy/compose.yaml`:
  - service `motion-studio`, `image: ghcr.io/aleloca/motion-studio:${MS_TAG:-latest}`;
  - `env_file: .env`, `init: true`, `restart: unless-stopped`;
  - volume `ms-data:/data`;
  - the security options pinned by Task 2;
  - network `proxy`, external, with name `${PROXY_NETWORK:-stubwise_default}` and alias `motion-studio`;
  - no `ports:`.
- Create: `deploy/compose.standalone.yaml`. It is the same service with its own Caddy, for a host without a proxy: ports 80/443, and a Caddyfile from `deploy/caddy/Caddyfile.standalone`.
- Create: `deploy/caddy/motion-studio.caddy`, the snippet for an existing Caddy:

```
{$MS_PANEL_HOST:motionstudio.thecove.it}, {$MS_PREVIEW_HOST:preview.motionstudio.thecove.it} {
	encode zstd gzip
	reverse_proxy motion-studio:4400
}
```

  The final file uses the literal hostnames of this host. The README of `deploy/` explains that the generic copy takes the operator's names. Caddy keeps `Host` and appends `X-Forwarded-For` by default.
- Create: `deploy/nginx/motion-studio.conf`, the nginx alternative named in §19. It has the two server names, `proxy_set_header Host $host`, `X-Forwarded-For`, websocket upgrade for `/api/w/*/events`, and `client_max_body_size 2g` for imports.
- Create: `deploy/.env.example`, with every variable of the Global Constraints, a comment each, and no values for secrets.
- Create: `deploy/README.md`, for the operator. It covers:
  - which compose file to use;
  - how to set `PROXY_NETWORK` and `PLATFORM_TRUST_PROXY`, using `docker network inspect <net> -f '{{(index .IPAM.Config 0).Subnet}}'`;
  - the update command.
- Create: `docs/self-hosting.md` and `docs/self-hosting.it.md`, the guide. Its sections:
  - requirements;
  - sizing: one render and two agents at once need about 4 vCPU and 8 GB; queue limits to start with, server agents 2 and renders 1;
  - DNS for the two hosts;
  - `.env`;
  - the first start and the admin invite from the logs;
  - Admin: the Claude accounts, the Whisper models, the 2FA requirement;
  - backups and restore (phase 3);
  - updating with `docker compose pull && docker compose up -d`;
  - the Claude Code plugin's server address.
- Modify: `packages/core/src/platform/main.ts` or `dev.ts` tests, only if `parseTrustProxy` does not accept a CIDR yet. Add a test: `parseTrustProxy('172.18.0.0/16')` gives `['172.18.0.0/16']` (Review Focus 4).
- Modify: `CONTRIBUTING.md`:
  - **Known limit on time zones:** times are in the server's time zone (CONTRIBUTING line about «the container's zone is UTC»). It now says `TZ` sets it, and that viewers in another zone still see the server's.
  - **Deploy section:** a pointer to the guide.
- Modify: `docs/decisions-log.md`, entries 2211 onward:
  - image and tsx;
  - behind the existing Caddy;
  - the container permissions from Task 2;
  - `TZ`;
  - the production bucket from the start, with cleanup after the checks;
  - pinned versions.

- [ ] **Step 1: Write the failing test** for `parseTrustProxy` with a CIDR, if needed.
- [ ] **Step 2: Write the files.**
- [ ] **Step 3: Check.**
  - `docker compose -f deploy/compose.yaml config` and `docker compose -f deploy/compose.standalone.yaml config` validate. Use a dummy `.env` copied from `.env.example`.
  - `docker run --rm -v $PWD/deploy/caddy:/c caddy:2-alpine caddy validate --adapter caddyfile --config /c/Caddyfile.standalone` passes.
  - `actionlint` passes on the workflow, if it is available; otherwise the YAML parses.
- [ ] **Step 4: Commit.** `feat(deploy): compose behind a proxy or standalone, Caddy and nginx examples, image workflow, self-hosting guide`

---

### Task 5: Bring-up on the host (controller, with the user)

The controller runs this task over SSH. Subagents do not run it. Each step that touches the shared host is announced to the user first, and the ones marked ⚠ need the user's explicit yes.

- [ ] **Step 1: DNS (user).** Add `A` records for `motionstudio.thecove.it` and `preview.motionstudio.thecove.it` pointing to `178.105.49.91`. Check them with `dig +short`.
- [ ] **Step 2: The image.**
  - Push to `main`; this needs the user's go, as every push does. The workflow then publishes `ghcr.io/aleloca/motion-studio:latest`.
  - On the host, `docker pull` it. If the package is private, the user makes it public or logs the host in to ghcr with a read-only token.
- [ ] **Step 3: Files.**
  - `mkdir -p /opt/motion-studio`, then copy `deploy/compose.yaml` and `deploy/README.md` there.
  - Write `.env` (0600) with the non-secret values.
  - Generate `SECRET_KEY` on the host: `openssl rand -hex 32` appended without printing.
  - Send the `S3_*` lines from the repo `.env` through `ssh … 'cat >> /opt/motion-studio/.env'` on stdin.
  - Set `PLATFORM_TRUST_PROXY` from the subnet of `stubwise_default`.
  - The user gives `ADMIN_EMAIL`.
- [ ] **Step 4: Start.** Run `docker compose up -d` in `/opt/motion-studio`. Wait for `healthy`, then read the start logs. Never paste secret values; the admin invite link is shown only to the user.
- [ ] **Step 5 ⚠: Caddy.**
  1. Copy `motion-studio.caddy` into `/opt/stubwise/caddy.d/`.
  2. Run `docker exec stubwise-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`, then, only if that passes, `docker exec stubwise-caddy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile`.
  3. Check that `https://stubwise.thecove.it` and Prototyper still answer: a status line each, before and after.
- [ ] **Step 6: Smoke on the real host.**
  - `https://motionstudio.thecove.it/api/server-info` answers the version and `previewOrigin`.
  - The preview host answers through the composition server (404 on `/` is fine, the TLS certificate must be valid).
  - The admin accepts the invite and turns on 2FA.
  - Admin › Storage shows the bucket and a first database backup.
  - An audit row shows the user's real IP (Review Focus 4).
- [ ] **Step 7: Linux gates on the host.** Run `scripts/linux-gates.sh` on the host with Task 2's options. It runs from a checkout in `/opt/motion-studio/gates`, removed afterwards. The test token goes as a Docker secret file and is deleted after the run. Record the results in the probe notes and the decisions log.
- [ ] **Step 8: Hand-off.** Tell the user the URL. Then update `docs/superpowers/notes/` for phases 4–7: the manual checks now run against `https://motionstudio.thecove.it`, with the plugin's `login` pointed at it.

---

### Task 6: After the checks (later, on the user's word)

Not run in this plan's execution. It is written here so it is not lost:
- **Remove test data.** Delete the test workspaces, projects and users from the Admin UI, and the test exports and review links with them.
- **Clean the bucket.** Check in the bucket that no test data remains, using the storage service's own GC. Remove orphan prefixes only with the user's yes.
- **Record it.** Add a decisions-log line recording the cleanup.
