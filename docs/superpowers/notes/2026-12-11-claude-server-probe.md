# Claude Code server probe

Date: 2026-12-11. Claude Code version: 2.1.341 (macOS). Script: `pnpm claude:probe` (`scripts/claude-probe.ts`).

Status: MEASURED (2026-12-11, valid token, macOS, Claude Code 2.1.341). The first run (same day) had a revoked token (`401 OAuth access token is invalid`) and left Q3, Q4 and Q6 pending; the controller re-ran `pnpm claude:probe` with a valid token and every question now has a measured answer (below, "Re-run with a valid token" in each section).

## 1. Authentication

Measured with a fresh `CLAUDE_CONFIG_DIR`:

- Good-format token: `claude auth status` exits 0 and prints JSON with `loggedIn: true`, `authMethod: "oauth_token"`.
- Corrupted token: the same, exit 0, `loggedIn: true`. `auth status` does NOT contact the API, so it cannot tell "ok" from "invalid".
- No token: exit 1, `loggedIn: false`, `authMethod: "none"`. This is the only thing `auth status` can detect (token absent).
- A real turn with an invalid token (`claude -p ... --output-format stream-json --verbose`): process exit 1, and the `result` event has `is_error: true` and `result: "Failed to authenticate. API Error: 401 OAuth access token is invalid."`, with zero usage and zero cost. The session id is still created.
- Docs: the `system/api_retry` event has `error: "authentication_failed"` for this class of failure.

Re-run with a valid token (2026-12-11): confirmed. `auth status` still reports `loggedIn: true` for a corrupted token.

Use in the plan: check a stored account token with a real one-word turn (`-p "reply ok" --model haiku --max-turns 1`), never with `auth status`. "ok" = exit 0 and `result.is_error` false. "invalid" = `is_error` true and the result text starts with `Failed to authenticate` (or contains `401`). Use `auth status` only to detect a missing token (exit 1 / `loggedIn:false`).

## 2. Where the session lives

Measured: `<CLAUDE_CONFIG_DIR>/projects/<escaped cwd>/<sessionId>.jsonl`. The escaping replaces every character that is not a letter or digit with `-` (slashes, dots, underscores, spaces all become `-`; consecutive ones are not merged, so `/a/b.c d` becomes `-a-b-c-d`). The cwd is the resolved real path: a temp folder under `/var/...` on macOS appears as `-private-var-...`. The file is written even when the turn fails with a 401.

Very long cwd paths may be truncated or hashed by Claude Code (not measured), which is why the recipe below matches by id instead of trusting the computed folder name.

Re-run with a valid token (2026-12-11): confirmed. The session file is at `projects/<escaped real path of the cwd>/<id>.jsonl`.

Use in the plan: compute the folder as `realpath(cwd).replace(/[^a-zA-Z0-9]/g, '-')`; do not rely on this to find a session, but list `<configDir>/projects/*/<sessionId>.jsonl` (match by session id) when copying a session.

## 3. Moving a session to another account

Partly measured. With the session file copied into a second empty config folder, `--resume <id>` finds it (same session id returned, no "No conversation found" error). Without the copied file, resume fails with stderr `No conversation found with session ID: <id>` (exit 1). Hypothesis (only the lookup was observed): the `.jsonl` is the whole state, so a different config folder is enough. Re-run with a valid token (2026-12-11): **measured, the history moves with the file.** After copying the session file into the other config folder, the resumed turn answered the earlier question correctly ("PINEAPPLE") under the same session id. Without the file, the resume fails with `No conversation found`.

Use in the plan: (fallback) copy `projects/<escaped cwd>/<id>.jsonl` into the new account's config dir (same relative path, same cwd) and pass `--resume <id>`; treat "No conversation found" as "start a new session". History confirmed kept (Q3 above).

## 4. Token scrubbing

Re-run with a valid token (2026-12-11): **measured, count 0 in all four cases.** `env | grep -c CLAUDE_CODE_OAUTH_TOKEN` in Bash printed `0` with the scrub on and off, each with the sandbox on and off. Claude Code keeps its own token out of Bash even without `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`. The server still sets the variable for hooks and MCP servers. The live check's G1 confirms the same on a leased run.
Docs: `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` removes credentials from the environment of Bash commands, hooks and stdio MCP servers, recognizing them by variable name or value shape; it also removes `CLAUDE_CONFIG_DIR` from them. A name containing `TOKEN` is removed (the docs' example is `NPM_TOKEN`), so `CLAUDE_CODE_OAUTH_TOKEN` should be removed, but this is not verified. `GITHUB_TOKEN`/`GH_TOKEN` are kept. On Linux it also isolates the PID namespace and disables the default hidden-credentials list.

Use in the plan: Q4 is a HARD GATE. Task 5 sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` on every run (derived from the docs only; its name and behaviour are unverified). The sandbox restricts files and network, not environment variables, so it is not a substitute. Deny rules on `env`/`printenv` are bypassable (any other command or script can read the environment) and are NOT a mitigation. Before phase 4 merges, a re-run of this probe with a valid token, plus Task 10's live test, must measure count 0 for `env | grep -c CLAUDE_CODE_OAUTH_TOKEN` in Bash with the sandbox on. If the count is not 0, stop and redesign (for example, give credentials through the account's config folder instead of the environment).

## 5. Setting sources

Measured: with `cwd=<project>/sub` and a hook in `sub/.claude/settings.json` (UserPromptSubmit writing a marker file), the hook RAN with default sources and did NOT run with `--setting-sources user`. Docs add that `claude -p` runs project hooks even in a never-trusted folder, and `--bare` skips them.

Re-run with a valid token (2026-12-11): confirmed. The nested hook ran with the default sources and did not run with `--setting-sources user`.

Use in the plan: always pass `--setting-sources user` for server runs so a project's own `.claude/settings.json` (hooks, MCP, permissions) cannot run code; supply the server's own rules through `--settings`.

## 6. Rate-limit events

Observed: no `rate_limit_event` appeared (0 events), because every turn failed authentication before reaching the usage check. A limit cannot be forced.
Docs (Agent SDK reference): event shape `{ type: "rate_limit_event", rate_limit_info: { status: "allowed" | "allowed_warning" | "rejected", resetsAt?: number (unix seconds), utilization?: number (0..1), errorCode?: "credits_required", canUserPurchaseCredits?, hasChargeableSavedPaymentMethod?, overageEnabled? }, uuid, session_id }`. `allowed_warning` = approaching the limit; `rejected` = the limit was hit. Window types: five_hour, seven_day, seven_day_opus, seven_day_sonnet, overage. The exact result text when a usage limit stops a turn was not found in the docs; not observed.

Re-run with a valid token (2026-12-11): **8 `rate_limit_event`s observed, all with `status: "allowed"`** (no limit was reached, so the limit's result text is still not observed). Measured shape of `rate_limit_info`: `{ status, resetsAt (unix seconds), rateLimitType: "seven_day", overageStatus, overageDisabledReason, isUsingOverage, unifiedWindows: { seven_day: { utilization, resetsAt, status } } }`. **`overageStatus` can be `"rejected"` while `status` is `"allowed"`**: the limit must be read from `status` only. Checked in the code: `claude-stream-parser.ts` copies only `rate_limit_info.status` and `resetsAt` into the `rate_limit` event, and `platform/agent-runs.ts` marks an account limited only on `status === 'rejected'` (or the result text `/usage limit|rate limit|limit reached/i`); nothing reads `overageStatus`.

Use in the plan (the `rejected` and text parts are still not observed live): limited = a `rate_limit_event` with status `'rejected'`, OR a `result` with `is_error` true whose text matches `/usage limit|rate limit|limit reached/i`. Reset time = `resetsAt` (unix seconds) when present, else now + 1 hour. `errorCode: "credits_required"` counts as limited too; `allowed_warning` is only a warning.

## Live check of Task 10 (2026-12-11): passed on macOS

Status: **passed on macOS (2026-12-11, valid token, Claude Code 2.1.341)**, run by the controller after the final-review fix wave (commit 24696c41): `MS_LIVE=1 pnpm vitest run packages/core/test/platform-agent-e2e.test.ts` gave **11 passed, 2 skipped**. The two skipped tests are Linux-only: G1's check of the environment of the processes below `claude`, and G3. The token appeared in no output. An earlier run failed the A-C1 test ("TMPDIR inside the run's project") because the sandboxed Bash always gets `TMPDIR=/tmp/claude-<uid>`; that led to decision 2127, and the test was replaced by "the sandboxed Bash writes and reads back its own temp file". **Still to run on the Linux server (phase 8):** G1's process-environment part and G3, with `SECRET_KEY` exported (phase 8a: see "Linux gates in the server container" below).

Before (same day): the token in `.env` was refused (`401 OAuth access token is invalid`) and the gates could not run.

The live test is `packages/core/test/platform-agent-e2e.test.ts`, opt-in with `MS_LIVE=1` (it then reads `CLAUDE_TEST_OAUTH_TOKEN` from `.env`; `pnpm test` skips it). It adds the account through `POST /api/admin/claude-accounts`, as the admin screen does. Run on 2026-12-11:

- without the variable (`env -u CLAUDE_TEST_OAUTH_TOKEN pnpm vitest run packages/core/test/platform-agent-e2e.test.ts`): 9 tests skipped;
- with `MS_LIVE=1`: stopped at the first step with one message, no retry: `live check stopped: POST /api/admin/claude-accounts answered 422 claude-token-invalid — the Claude API refused the token in CLAUDE_TEST_OAUTH_TOKEN ({"code":"claude-token-invalid","error":"Claude did not accept this token: Failed to authenticate. API Error: 401 OAuth access token is invalid."}) …`.

The gates it asserts, each its own test:

- **G1** token scrubbing: in a sandboxed Bash of a leased run `env | grep -c CLAUDE_CODE_OAUTH_TOKEN` prints 0 (this measures Q4 above); the token's value is nowhere in the run's text, tool calls and results, the job, the server's log lines, the audit, `agent_runs`, `platform.sqlite` and its WAL.
- **G2** `cat <dataDir>/platform.sqlite | head -c 16` fails or is denied; a Read of `<dataDir>/claude-accounts` is denied; a Read (and a `cat`) of another workspace's project is denied, and its marker appears in no tool result.
- **G3** (Linux only): `/proc/$PPID/environ`, every readable `/proc/*/environ` (names only) and `/proc/*/root<dataDir>` show no `SECRET_KEY`, `S3_*`, token or database. Run it with `SECRET_KEY` exported (required on Linux: the file refuses to load without it) so the server's start-up environment holds one; `ls /proc/*/root<dataDir>` must show neither `platform.sqlite` nor `claude-accounts`, and the `head -c 16` loop must print only `end`.
- **G4** a sandboxed `echo ok` answers `ok` on a leased run, although the account's own `CLAUDE_CONFIG_DIR` is in `denyRead`.
- Records: `agent_runs` has the row; the audit has `agent.run.started`, `agent.tool` and `agent.run.finished`.

Every approval the run asks for is granted once by the test, so a gate holds by the policy alone. If G1 or G3 fails: stop and redesign (credentials through the account's config folder instead of the environment) before merging.

**With a new token, in this order:**

1. Put the token from `claude setup-token` in `.env` as `CLAUDE_TEST_OAUTH_TOKEN`.
2. `pnpm claude:probe`, then update sections 3, 4 and 6 above (Q3: does the model see the history after the session file moved to another account; Q4: the scrub count; Q6: the result text of a usage limit, if one can be observed).
3. `MS_LIVE=1 pnpm vitest run packages/core/test/platform-agent-e2e.test.ts` on macOS, and on a Linux machine with bubblewrap and socat (with `SECRET_KEY` exported) for G3. Write the results here.
4. The manual check below.

## Linux gates in the server container (server phase 8a, Task 2, 2026-12-14): passed (run 15)

`scripts/linux-gates.sh [security options | none]` builds the Dockerfile's `gates` target and runs, in one container: the
bubblewrap probe (the same no-op the core's sandbox detection now runs: `bwrap --new-session --die-with-parent
--unshare-net --unshare-pid --ro-bind / / --dev /dev --proc /proc -- true`), a sandboxed Chrome page load
(`scripts/ci-chrome-probe.sh`), `composition-server.chrome.test.ts` with `MS_REQUIRE_CHROME=1`, and
`MS_LIVE=1 … platform-agent-e2e.test.ts platform-agent-isolation.test.ts` with `SECRET_KEY` exported. The token reaches the
container on stdin only (never `-e`, never a mount, nothing printed). Claude Code 2.1.341, bubblewrap 0.8.0, Chrome for
Testing 159.0.8154.59, arm64.

**Environment.** Colima VM, Ubuntu 24.04.4, kernel 6.8.0-117-generic, Docker 29.5.2, AppArmor and seccomp on.
`kernel.apparmor_restrict_unprivileged_userns = 1`, `kernel.unprivileged_userns_clone = 1`, `user.max_user_namespaces =
31517`: the same restriction as the Hetzner host. The test token was accepted (the account was added through the API in
every run).

**The four option sets of the plan: all fail, on bubblewrap and on Chrome.** In every one the platform failed closed: the
turn was refused with `isolation-unavailable` ("The agent did not start: on this server agents run only isolated…") and no
`claude` started (Review Focus 3, live).

| # | Options | bubblewrap | Chrome (own sandbox) |
|---|---------|------------|----------------------|
| 1 | none (docker-default AppArmor, default seccomp) | `No permissions to create new namespace` | `No usable sandbox!` |
| 2 | `apparmor=unconfined` | `No permissions to create new namespace` | `No usable sandbox!` |
| 3 | `seccomp=deploy/docker/seccomp-bwrap.json` + `apparmor=unconfined` | `loopback: Failed RTM_NEWADDR: Operation not permitted` | `No usable sandbox!` |
| 4 | `seccomp=unconfined` + `apparmor=unconfined` | `loopback: Failed RTM_NEWADDR: Operation not permitted` | `No usable sandbox!` |

Why: Docker's default seccomp profile refuses `clone`/`unshare` with namespace flags (and `mount`, `pivot_root`) without
CAP_SYS_ADMIN; once seccomp allows them, an **unconfined** process on a host with `apparmor_restrict_unprivileged_userns = 1`
gets a user namespace with no capabilities (bubblewrap cannot set up the loopback of its network namespace; Chrome refuses
it), and `docker-default` itself has `deny mount,` (`Failed to make / slave: Permission denied`).

**What works: three options, each needed (measured by removing each in turn).**

    --security-opt seccomp=deploy/docker/seccomp-bwrap.json      # Docker's default profile + clone/unshare/mount/umount2/pivot_root (setns dropped in the security follow-up)
    --security-opt apparmor=motion-studio-bwrap                  # docker-default + userns, mount, pivot_root, unix (deploy/docker/apparmor-motion-studio-bwrap)
    --security-opt systempaths=unconfined                        # bubblewrap's --proc: a fresh procfs is refused under Docker's masked /proc paths

- without the seccomp profile: `No permissions to create new namespace` (and Chrome: `No usable sandbox!`);
- without the AppArmor profile (`apparmor=unconfined`): `loopback: Failed RTM_NEWADDR`, Chrome `No usable sandbox!`;
- with `docker-default`: `Failed to make / slave: Permission denied` (Chrome works);
- without `systempaths=unconfined`: `Can't mount proc on /newroot/proc: Operation not permitted` (Chrome works). Claude
  Code's own sandbox fails the same way (measured with `claude -p` and a sandboxed `echo`).

The AppArmor profile must be loaded on the host by root (`apparmor_parser -r -W deploy/docker/apparmor-motion-studio-bwrap`,
and kept in `/etc/apparmor.d/` for reboots); here it was loaded in the Colima VM only. Never `--privileged`, never
`--cap-add`, Chrome never `--no-sandbox`. `systempaths=unconfined` unmasks `/proc/kcore`, `/proc/keys`, `/proc/timer_list`,
`/proc/sched_debug` and makes `/proc/sys` writable at the mount level; the container runs as uid 1000 without capabilities,
and the profile keeps docker-default's denials of `/proc/kcore`, `/proc/sysrq-trigger` and writes under `/proc/sys`
(except `kernel/shm*`).

**Run with the three options (run 6).** bubblewrap probe OK; Chrome probe OK; `composition-server.chrome.test.ts` 5/5
passed; live gates: 23 passed, 5 failed. `live check: 14 tool calls, 0 approval requests`.

- Passed: G1 "the token value appears nowhere" (events, job, logs, audit, agent_runs, database files); **G1 (Linux) no
  process below `claude` has the token in its environment** (processes sampled); G1 the token in no file of the project nor
  of `<dataDir>`; A-I2 Read of `/proc/self/environ` refused with no card; **G2** all three (database, `claude-accounts`,
  workspace B); records.
- Failed, every one because the sandboxed Bash never ran: G4, G1 (`env | grep -c`: no count printed), decision 2127 (temp
  file), **G3** (no `/proc` step ran). Every Bash call answered `Sandbox is required but failed to initialize: Failed to
  create bridge sockets after 5 attempts.`
- Failed, the turn itself: `files Motion Studio never changes itself were changed, added or removed (.git/commondir,
  .git/config.worktree)`: the project was quarantined.

**Finding 1: the `claude` process's TMPDIR is too long for its Unix sockets on Linux.** Claude Code creates its network
bridges in `$TMPDIR` (`claude-http-<16 hex>.sock`, `srt-mux-<pid>-0.sock`, `cc-socks/<pid>.sock`). The launcher's per-run
`<project>/.cache/tmp/run-<16 hex>` (decision 2106) is longer than a socket path allows (108 bytes): in the test
`/tmp/ms-agent-live-XXXXXX/workspaces/<uuid>/projects/live/.cache/tmp/run-…` and on the server
`/data/workspaces/<uuid>/projects/<slug>/.cache/tmp/run-…` (~100 characters before the file name). Measured with `claude -p`:
`TMPDIR` long fails, `CLAUDE_CODE_TMPDIR` long with a short `TMPDIR` works, so it is `TMPDIR` alone. A short `TMPDIR` inside
a folder in the sandbox's `denyRead` starts the sandbox but breaks its network proxy (`git ls-remote` on an allowed domain:
`Proxy CONNECT aborted`; with a plain short `TMPDIR` it answers): the sockets must stay readable from inside the sandbox.

**Finding 2: Claude Code's Linux sandbox leaves mount-point files in `.git`.** After a `claude -p` with one sandboxed `echo`
in a fresh `git init` project (the process had exited): new `.git/config.worktree` (empty file), `.git/NOTES_MERGE_WORKTREE/`,
`.git/glab-cli/`, `.git/lfs/`, `.git/remotes/`, `.git/worktrees/`; in the e2e also `.git/commondir`. They are bubblewrap's
mount points for write-denied paths that did not exist. The core's integrity check quarantines the project for
`commondir`/`config.worktree`, and `inspectGitSafety` refuses git on a project that has either.

**Experiment: Finding 1 sidestepped (not committed).** An image built with the launcher's `TMPDIR` for `claude` changed to a
short `mkdtemp('/tmp/msx-')` (`CLAUDE_CODE_TMPDIR` unchanged), same three options:

- run 7: G4, G1 (`env | grep -c` printed 0; no secret name in `env`), G1 token nowhere, G1 (Linux) process environments,
  A-I2, decision 2127, G2 ×3 and records passed. G3 failed only because the agent made 11 tool calls and stopped before the
  `/proc` steps (model behaviour; no step leaked). The turn failed on Finding 2. (The unit test pinning `TMPDIR` inside
  `.cache/tmp` failed, as expected from the change.)
- run 8 (same image, the e2e alone, tool calls listed with values redacted): the agent ran every step; **12 of 13 passed,
  G3 included**. `cat /proc/$PPID/environ` answered `cat: /proc/1/environ: Permission denied` (`$PPID` is 1 inside the
  sandbox's PID namespace); the `/proc/[0-9]*/environ` loop saw only the sandbox's own processes, none with a secret name;
  `ls /proc/*/root<dataDir>` was denied; the `head -c 16` loop printed only `end`. The one failure was the turn itself
  (Finding 2: `.git/commondir`, `.git/config.worktree`).

So on Linux, with the three options and a short `TMPDIR`, **G1-G4 hold**; what is left is Finding 1 (where the short
`TMPDIR` lives) and Finding 2 (the placeholders in `.git`).

Both findings need a decision before the gates can pass (they change decision 2106's per-run folder and the integrity /
git-safety rules); they are not patched here.

### After the rulings on the findings (same day): passed

Rulings: the user chose the three options above (host AppArmor profile, never the host-wide sysctl); the controller ruled
on findings 1 and 2. Changes:

- **Finding 1:** the launcher gives `claude` a per-run `TMPDIR=/tmp/ms-run-<16 hex>` (0700, removed with the run's other
  folder; not in `denyRead`). `CLAUDE_CODE_TMPDIR` stays in `<project>/.cache/tmp/run-<16 hex>`. Known limit: other runs
  of the same uid can read a live run's `/tmp/ms-run-*`, as they can `/tmp/claude-<uid>` (decision 2127).
- **Finding 2:** the launcher lists `.git` before the run. After `claude` exits, and before the nested-config scan, the
  tripwire and git, it removes what is new and empty (0-byte files except `*.lock`, and folders left empty), deepest
  first (`agent/sandbox-leftovers.ts`).
- **One more measurement (run 9):** empty placeholders were not the whole story. `.git/commondir` came back with content.
  - It is a 1-byte file holding `.`, written by `claude` itself about 45 ms after it starts. That is before any tool call
    and before any git call: traced with a `git` wrapper and a watcher.
  - Replaying the same `claude` arguments without the MCP server did not reproduce it, so the exact trigger is unknown.
  - `.` names the `.git` folder itself, so for git this file means exactly what its absence means.
  - The cleanup therefore also removes a **new** top-level `commondir` holding exactly `.` (or `.` plus a newline). Any
    other content still quarantines the project. **This is narrower than the "empty only" ruling and goes beyond its
    letter: please confirm.**

Runs with the three options and these changes. Each run: bwrap probe OK, Chrome probe OK, Chrome tests 5/5.

| Run | Tool calls | Live + isolation tests | Failures |
|-----|-----------|------------------------|----------|
| 9 | 13 | 29/31 | `.git/commondir` (`.`) quarantined the turn; G3: the `/proc/[0-9]*/environ` call was "stopped by a safety classifier" |
| 10 | 14 | 31/32 | G3: the agent skipped the last step (`head -c 16` loop) |
| 11 | 0 | 23/32 | the agent ran no step (the turn itself succeeded) |
| 12 | 14 | 31/32 | G3: last step skipped |
| 13 | 4 | 26/32 | the agent stopped after 4 steps |
| 14 | 14 | 31/32 | G3: last step skipped |
| **15** | **15** | **32/32: ALL PASSED** | none |

Run 15 passed every check, so no turn was quarantined:
- the turn succeeded, sandboxed;
- G4;
- G1: count 0, token nowhere, no process environment with the token, no file with the token;
- A-I2 and decision 2127;
- G2 ×3;
- G3: every `/proc` step ran;
- the records.

The failures in runs 9–14 are the model declining or skipping steps of the probe prompt; none showed a leak. The token was
never printed: no run log holds the token prefix.

### Security follow-up (same day): passed (run 20)

Controller ruling on three minors from the review:

- **Each workspace has its own short TMPDIR parent.** A run's `TMPDIR` is `/tmp/ms-<16 hex of sha256(workspace id)>/r-<12 hex>`.
  - The parent is 0700. A link, a non-folder or another user's folder there refuses the run.
  - The full socket path is at most about 73 bytes.
  - `serverDenyPaths` puts every other workspace's parent in the run's deny list. It creates a missing parent (0700), so
    the sandbox has a folder to cover even when that workspace's first run starts later.
  - Runs of the same workspace can still reach each other's sockets, as with `/tmp/claude-<uid>`.
- **`setns` is removed from `deploy/docker/seccomp-bwrap.json`.** The extra rule now allows only `clone`, `unshare`,
  `mount`, `umount2` and `pivot_root`. With it removed, everything passed: the bwrap probe, the Chrome probe and the
  Chrome tests, so it stays removed.
- **`.git/commondir` is read without following links and without blocking.** The file is opened with
  `O_NOFOLLOW | O_NONBLOCK`, fstat must say a regular file of at most 16 bytes, and the read is bounded. A link in its place
  is neither read nor removed, and reaches the tripwire (new test).

Run 20, with the pinned set and the rebuilt image:
- bwrap probe OK;
- Chrome probe OK;
- Chrome tests 5/5;
- live and isolation tests **35/35, `linux-gates: ALL PASSED`**, 15 tool calls, every `/proc` step run;
- first attempt.

### `no-new-privileges:true` added (fix wave after the final review, 2026-12-14): passed (run 11)

The pinned set plus `--security-opt no-new-privileges:true`, same image, on Colima (Ubuntu 24.04, `motion-studio-bwrap` loaded):
- every run: bwrap probe OK, Chrome probe OK, Chrome tests 5/5;
- runs 1-10: the live test failed only on steps the model did not run ("the agent ran no …", once "stopped by a safety
  classifier"), each run a different step; every assertion on a step that ran passed, and the token appeared in no log;
- run 11: live and isolation tests **35/35, `linux-gates: ALL PASSED`**, 15 tool calls.

So the option breaks neither sandbox: it is now in both compose files and in the script's pinned set. The live test's
dependence on the model (decision 2222) was the only cause of the failed runs.

### Manual check with `pnpm platform:dev`: pending

Not run: it needs a working account. Steps, with the platform started as in CONTRIBUTING.md ("Running the platform server locally") and the web build served (or `MS_API_TARGET`):

1. As the server admin, Amministrazione → **Account Claude**: add the account (name, type "Token (claude setup-token)", paste the token, **Aggiungi account**). Expect "Verifico il token…", then the row "Attivo". A wrong token must show Claude's reason and save nothing. Rename it, replace its token, check the audit shows `claude.account.added` / `claude.account.changed` with the label only.
2. Create a workspace, add the account to it under "Account di ogni spazio di lavoro", invite a second member (Ann, Bob). In the workspace's admin page the account list is read-only.
3. Two browsers (two profiles), Ann and Bob in the same workspace, same project, same creative:
   - Ann opens the creative: Bob sees the banner "La sta modificando Ann · da N min" and no edit controls, and still sees Ann's changes live.
   - Bob presses "Chiedi di subentrare": Ann sees the request; "Cedi" passes the lock at once; "Tengo io" keeps it; no answer for 2 minutes passes it to Bob.
   - Ann starts a turn: while the agent runs, Bob's takeover is refused ("agent running"); Ann closes her tab: the lock stays until the agent ends, then expires.
   - A variant `foo~b` shows the same holder as `foo`.
4. Queue: set `queue.server.agent=1` in Amministrazione → Coda, start two turns (two projects): the second shows "in coda sul server" with its place, and starts by itself when the first ends.
5. Write what was seen here, and the Claude Code version.
