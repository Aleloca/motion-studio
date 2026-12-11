---
stubwise:
  project: motionstudio
  ticket: 1  # https://stubwise.thecove.it/#/p/MOST/tasks?task=MOST-1
---

# Server Phase 4 — Integrated Claude Code Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the server runs Claude Code itself, on its own accounts. The tasks, in order:
- close the three pre-phase-4 gaps (decision 2066);
- the server admin links Claude accounts with long-lived tokens and assigns them to workspaces;
- every agent run picks an account by rotation with fallback;
- every run is isolated from the server's data;
- agent runs and renders wait in a queue with server and workspace limits;
- a creative is edited by one person at a time, while the others watch it live, read-only.

**Architecture:** the core stays agent-neutral. `AgentLauncher` gets three optional seams that only the platform fills, all passed per workspace by `WorkspaceHost`:
- `runHooks`: which account, its environment, audit, rotation;
- `requireSandbox`;
- `isolation`: the server paths an agent must never read.

`JobQueue` gets an optional `JobGate`: one platform-wide `ServerJobGate` counts agent runs and renders against the server and workspace limits, and holds agent runs while every Claude account of the workspace is at its limit.

Locks live in the platform:
- `CreativeLocks` keeps them in the database;
- `WorkspaceHost.authorize` refuses a change to a creative locked by someone else (423);
- lock events reach the workspace's sockets through the core's event hub.

**Tech Stack:** TypeScript, Node ≥ 22.13 (`node:sqlite`), Fastify 5, React 19 + Vitest/jsdom, Claude Code CLI (2.1.341 on the dev machine). No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-10-server-workspaces-design.md`. This plan covers phase 4 of §21:
- §2.4, the integrated Claude Code;
- §2.10, the queue;
- §2.11, locks;
- §4, anti-goals: tokens never reach the agent, and the agent never reaches outside its project;
- §8, the tables `claude_accounts`, `workspace_claude_accounts`, `creative_locks` and `agent_runs`;
- §9 table rows: Claude accounts, queue limits, read-only;
- §10, all of it;
- §11, all of it except the plugin;
- §13, the agent's run, tool and permission entries;
- §17, the queue.

It also closes decision 2066. The phase 1–3 plans and decisions 1992–2066 describe what exists.

## Execution model
- Worktree + branch `feat/server-claude-code` from `main`; tasks in order; the orchestrator merges.
- Stubwise: same ticket MOST-1; attach a short pointer to this plan with `set_plan` when execution starts (decision 2047).
- **Claude accounts are managed only from the browser (decision: user, 2026-12-11).** The server admin adds, renames, replaces the token of, assigns and deletes accounts in Amministrazione. No environment variable or file configures an account, in development or in production. The `.env` token below exists only for the automated probe and live test; the live check of Task 10 adds its account through the same admin route the UI uses.
- **Task 1 needs a real long-lived token.** The user runs `claude setup-token` and puts the token in the repo's `.env` as `CLAUDE_TEST_OAUTH_TOKEN=…`, never in chat. A second token, `CLAUDE_TEST_OAUTH_TOKEN_2`, is optional; with it the probe also tests resuming a session on another account. Without any token, Task 1 records "probe pending" and the later tasks use the fallbacks written in each ruling below. The phase then closes with the live check of Task 10 marked pending.

## Global Constraints
- Node ≥ 22.13, pnpm, TypeScript strict, Fastify 5, React 19, Vitest. **No new dependency.**
- Every user-facing string goes through i18n with both `en` and `it` (core: `packages/core/src/i18n/*.ts` through `t()`; web: the web i18n). The Italian is plain, with no jargon.
- A token or API key of a Claude account never reaches:
  - argv, a log, the audit log or an API response;
  - a file the agent can read;
  - the environment of the agent's tool processes.

  Its only places are the vault (sealed with `seal` from `platform/crypto.ts`) and the environment of the `claude` process. Audit entries name the account by label, never by value.
- On the server, an agent never starts without its isolation active: no "unsandboxed" fallback (spec §10).
- Audit entries go through `AuditLog.append` (append-only). Actions in this phase:
  - accounts: `claude.account.added`, `claude.account.changed`, `claude.account.removed`, `claude.account.assigned`, `claude.account.limited`;
  - agent runs: `agent.run.started`, `agent.run.finished`, `agent.tool`, `agent.permission`;
  - locks: `lock.taken`, `lock.released`, `lock.takeover.requested`, `lock.takeover.answered`, `lock.transferred`;
  - queue limits: `queue.limits.changed`.
- Database: one migration, `SCHEMA_VERSION` 6 → 7, in `packages/core/src/platform/db.ts`.
- Fixed timings:
  - the client sends a lock heartbeat every 30 s;
  - a lock with no heartbeat for 2 min and no agent running expires;
  - a takeover request with no answer passes the lock after 2 min (spec §11);
  - a holder inactive for 10 min with no agent running gives the lock to a requester at once (spec §11);
  - a permission request times out after 15 min, as it does today.
- Starting queue limits:
  - server: agent 4, render 2;
  - workspace default: agent 2, render 1.

  Each limit is an integer from 1 to 16. A workspace admin may only lower a limit below the server maximum (spec §17).
- Run `pnpm typecheck` and `pnpm test` (root) green at the end of every task. Known load flakes (render-process.chrome, export-jobs) pass alone.

## Review Focus
1. **An account's token expired or was revoked:** the run fails with an authentication error. The account goes to `error`, the run moves to the next account, and the admin sees the reason. Test in Task 5.
2. **Every account of the workspace is at its limit and `resetsAt` is missing:** the limit lasts 1 h. New runs wait queued with "until HH:MM" and start by themselves at the reset. Test with a fake clock in Task 7.
3. **The holder's tab crashes:** with no agent running, the lock expires after 2 min of no heartbeat. With an agent running, the lock is held until the agent ends, then expires. Test in Task 8.
4. **The agent tries to read server data,** such as `<dataDir>/platform.sqlite`, another workspace, or an account folder, through `Read` or a Bash `cat`: the policy denies it. Policy test in Task 6, live check in Task 10.
5. **A viewer opens a creative:** they never take the lock, never see edit controls, and still see live updates. Test in Task 9.

---

### Task 1: Live probe of Claude Code for server runs

**Files:**
- Create: `scripts/claude-probe.ts`
- Create: `docs/superpowers/notes/2026-12-11-claude-server-probe.md` (results)
- Modify: `package.json` (script `claude:probe`)

**Interfaces:**
- Produces: the probe notes. Each later ruling marked "(probe)" uses the measured value when there is one, and otherwise the fallback written next to it.

The probe answers six questions. It uses the `.env` token (`process.loadEnvFile`, like `scripts/s3-smoke.ts`), a fresh `CLAUDE_CONFIG_DIR` under `os.tmpdir()`, and a throwaway project folder.

- [ ] **Step 1:** Write `scripts/claude-probe.ts` and run it with `pnpm claude:probe`. It runs `claude` with `-p --output-format stream-json --verbose`, the token passed only as `CLAUDE_CODE_OAUTH_TOKEN` in the child's environment, and prints each answer, never the token:
  1. **Authentication.** `claude auth status` with the token and the empty config folder: exit code and output. Then the same with a corrupted token. What tells "ok" from "invalid"?
  2. **Where the session lives.** Run a turn that answers "ok", then find the session file: expected `<CLAUDE_CONFIG_DIR>/projects/<cwd with every non-alphanumeric character replaced by '-'>/<sessionId>.jsonl`. Record the exact escaping rule.
  3. **Moving a session to another account.** Copy that file into a second empty config folder (second token if present, else the same token with a second folder) and run `--resume <id>` with the prompt "what did I ask before?". Record whether the session resumes with its history.
  4. **Token scrubbing.** Run a turn whose Bash tool runs `env | grep -c CLAUDE_CODE_OAUTH_TOKEN` (with `--allowedTools 'Bash(env:*)'`), once with `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` and once without. Record both counts. Repeat with the sandbox on (`--settings '{"sandbox":{"enabled":true,"failIfUnavailable":true}}'`).
  5. **Setting sources.** In the project, create a nested `sub/.claude/settings.json` that turns on a hook writing a marker file. Run with `cwd=sub`, with and without `--setting-sources user`. Record whether the hook ran.
  6. **Rate-limit events.** Record the shape of every `rate_limit_event` seen (statuses and fields). From the docs, also record the `status` value that means "rejected", and the text of the result when a usage limit stops a turn.
- [ ] **Step 2:** Write the notes file with the six answers, the Claude Code version, and the date.
- [ ] **Step 3:** If `CLAUDE_TEST_OAUTH_TOKEN` is absent, the script prints `claude:probe: no CLAUDE_TEST_OAUTH_TOKEN in .env: nothing to check` and exits 2. The notes file then says "probe pending" and lists the fallbacks used, each ruled in the tasks below.
- [ ] **Step 4: Commit:** `git commit -m "chore: probe Claude Code for server runs (accounts, sessions, scrub)"`

---

### Task 2: Decision 2066 — storage gaps (integrity after restore, large files without following links)

**Files:**
- Modify: `packages/core/src/platform/storage/folder-mirror.ts`, `packages/core/src/platform/storage/object-store.ts`, `packages/core/src/platform/storage/s3-object-store.ts`, `packages/core/src/platform/storage/storage-service.ts`
- Modify: `packages/core/src/platform/project-import.ts` (export the cleanup)
- Create: `packages/core/src/platform/project-sanitize.ts`
- Test: `packages/core/test/platform-folder-mirror.test.ts`, `packages/core/test/platform-storage-service.test.ts`

**Interfaces:**
- Produces: `sanitizeProjectFolder(dir: string, git: Git): Promise<{ reset: number; hooksRemoved: number }>` in `project-sanitize.ts`. Import and hydration share it. It removes the protected agent files and resets the templates (the `REMOVED_PROTECTED` and template list that move here from `project-import.ts`), empties `.git/hooks/`, and runs `inspectGitSafety`; an unsafe repository throws `MirrorError('unsafe')`. When files changed, it makes one commit under `git.exclusive`: `Motion Studio: protected files reset after restore`.
- Produces: `ObjectStore.put(key, body: Buffer | { handle: FileHandle; size: number })`. The `{ file, size }` form goes away.

- [ ] **Step 1: Failing tests:**
  - `hydrating a project resets tampered protected files`: put a unit whose `CLAUDE.md` differs from the template, with a `.claude/settings.json` and a `.git/hooks/post-commit`. After `hydrateWorkspace`, the folder has the template `CLAUDE.md`, no `.claude`, an empty `hooks` folder, and one new commit.
  - `hydrate refuses an unsafe repository`: the `.git/config` has `core.fsmonitor`. The project goes to the error `unsafe`, and the folder is not moved into place.
  - `a large file replaced by a link mid-snapshot is never followed`: with `BUFFER_LIMIT` lowered through the existing test seam (or a 9 MiB file), swap the file for a symlink to `/etc/hosts` between `walk` and the read. The snapshot fails that unit, or uploads the original bytes, and never the target's bytes.
- [ ] **Step 2:** Run `pnpm vitest run packages/core/test/platform-folder-mirror.test.ts packages/core/test/platform-storage-service.test.ts`. Expected: the three new tests FAIL.
- [ ] **Step 3: Implement.**
  - Files over `BUFFER_LIMIT` are opened once with `O_RDONLY | O_NOFOLLOW`. `fstat` must show a regular file with the same `ino`/`size` as the walk. Hash and upload both read from that same handle, with `handle.createReadStream({ start: 0, autoClose: false })`, closed in `finally`. The S3 store streams from the handle.
  - `hydrateUnit` for a project runs `sanitizeProjectFolder` on the staging folder before the rename. A project whose integrity store has no last-good record is a fresh disk: the next clean run records the baseline.
  - The import's cleanup calls the same function. Behaviour stays as in decisions 2056 and 2064 (the zip's `.gitignore` is kept).
- [ ] **Step 4:** Run the same tests, then `pnpm test`. Expected: PASS.
- [ ] **Step 5:** In `CONTRIBUTING.md`, take the two limits out of "known limits of phase 3", and add decision entries (next free number) for both fixes. **Commit:** `git commit -m "fix(platform): sanitize restored projects; read large files through one no-follow handle"`

---

### Task 3: Decision 2066 — nested agent configuration

**Files:**
- Create: `packages/core/src/agent/nested-config.ts`
- Modify: `packages/core/src/agent/launcher.ts`, `packages/core/src/agent/claude-code-runner.ts` (`buildClaudeArgs`), `packages/core/src/agent/runner.ts` (`AgentTurnRequest.settingSources?: string[]`)
- Modify: the asset upload and rename validation (find it with `grep -rn "assetNameSchema\|validAssetName" packages/core/src`)
- Test: `packages/core/test/agent-nested-config.test.ts`, `packages/core/test/launcher.test.ts`

**Interfaces:**
- Produces: `NESTED_AGENT_NAMES = ['CLAUDE.md', 'CLAUDE.local.md', '.claude', '.mcp.json']`.
- Produces: `findNestedAgentConfig(projectDir: string, opts?: { limit?: number }): Promise<string[]>`, which returns absolute paths of matches below the root. It never follows links, skips `.git`, `node_modules` and `.cache`, and stops at 10,000 entries (`truncated`).
- Produces: `neutralizeNestedAgentConfig(paths: string[]): Promise<string[]>`, which renames each match to `<name>.disabled` (or `<name>.disabled-2`, and so on) and returns the new names.

- [ ] **Step 1: Failing tests:**
  - `finds nested CLAUDE.md, .claude and .mcp.json, never the root ones`;
  - `skips node_modules and does not follow a linked folder`;
  - `launcher neutralizes nested config before a run and warns once`: a fake runner, `assets/CLAUDE.md` and `assets/.analysis/v1/.claude/`. After `start`, both are renamed and the warning text matches `t().jobs.nestedAgentConfigDisabled`;
  - `the video-analysis cwd never holds agent config when the run starts`;
  - `buildClaudeArgs passes --setting-sources when settingSources is set`;
  - `asset upload refuses the names CLAUDE.md, CLAUDE.local.md, .mcp.json and .claude` (400, existing error shape).
- [ ] **Step 2:** Run the new tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The launcher scans and neutralizes before the tripwire is armed, and scans again after a run, before the tripwire check. A match found after a run is a tamper: the project is quarantined through the existing path, with the paths listed.
  - Edit/Write deny globs (`**/CLAUDE.md` and the others, under the project's escaped root) go into the policy's `protectedGlobs`. The sandbox `denyWrite` gets them as `sandboxGlobs`; macOS honours them, Linux relies on the post-run scan.
  - **Setting sources (probe, question 5).** If a nested `.claude/settings.json` in the cwd loaded without the flag and not with it, every server run passes `settingSources: ['user']`. The user config is the account's own folder (Task 5). The project's root `CLAUDE.md` still loads, because memory files are not settings. If the probe is pending, pass `['user']` anyway: it only drops project-level settings, which the server never writes.
- [ ] **Step 4:** Run the tests, then `pnpm test`. Expected: PASS.
- [ ] **Step 5:** Add a decision entry. **Commit:** `git commit -m "fix(agent): neutralize nested agent configuration; server runs load user settings only"`

---

### Task 4: Claude accounts — storage, verification, admin routes and screens

**Files:**
- Modify: `packages/core/src/platform/db.ts` (migration v7, all of this phase's tables)
- Create: `packages/core/src/platform/claude-accounts.ts`, `packages/core/src/platform/claude-account-routes.ts`
- Modify: `packages/core/src/platform/app.ts` (register the routes), `packages/core/src/platform/main.ts` (create `ClaudeAccounts` once)
- Modify: `packages/shared/src/platform.ts` (types)
- Modify: `packages/web/src/platform/ServerAdminScreen.tsx`, `packages/web/src/platform/WorkspaceAdminScreen.tsx`, web i18n `en`/`it`, core i18n `en`/`it`
- Test: `packages/core/test/platform-claude-accounts.test.ts`, `packages/web/test/platform-claude-accounts.test.tsx`

**Interfaces:**
- Migration v7 creates these tables:
  ```sql
  claude_accounts(id TEXT PRIMARY KEY, label TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('oauth-token','api-key')),
    secret_enc TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','error')),
    limited_until INTEGER, last_error TEXT, last_used_at INTEGER, created_at INTEGER NOT NULL, created_by TEXT NOT NULL)
  workspace_claude_accounts(workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES claude_accounts(id) ON DELETE CASCADE, position INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, account_id))
  agent_runs(id TEXT PRIMARY KEY, job_id TEXT NOT NULL, workspace_id TEXT NOT NULL, project TEXT NOT NULL, creative TEXT,
    kind TEXT NOT NULL, started_by TEXT, account_id TEXT, session_id TEXT, started_at INTEGER NOT NULL, ended_at INTEGER,
    outcome TEXT, cost_usd REAL, error TEXT)            -- index on session_id, and on (workspace_id, started_at)
  workspace_limits(workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE, agent INTEGER, render INTEGER)
  creative_locks(workspace_id TEXT NOT NULL, project TEXT NOT NULL, scope TEXT NOT NULL, holder_id TEXT NOT NULL,
    since INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL,
    takeover_by TEXT, takeover_at INTEGER, PRIMARY KEY (workspace_id, project, scope))
  ```
  Server limits live in `server_settings` under the keys `queue.server.agent`, `queue.server.render`, `queue.workspace.agent` and `queue.workspace.render`.
- Shared types:
  ```ts
  export type ClaudeAccountKind = 'oauth-token' | 'api-key';
  export interface ClaudeAccountView { id: string; label: string; kind: ClaudeAccountKind; status: 'active' | 'limited' | 'error';
    limitedUntil: number | null; lastError: string | null; lastUsedAt: number | null; running: number; workspaceIds: string[] }
  export interface WorkspaceClaudeAccount { id: string; label: string; status: ClaudeAccountView['status']; limitedUntil: number | null }
  ```
- `class ClaudeAccounts` in `claude-accounts.ts`:
  - The constructor takes `(store: PlatformDb, secretKey: Buffer, dataDir: string, opts: { verify?: VerifyClaudeToken; now?: () => number; audit: AuditLog })`.
  - `type VerifyClaudeToken = (kind: ClaudeAccountKind, secret: string) => Promise<{ ok: true } | { ok: false; reason: string }>`. The default runs `claude auth status` with an empty temporary `CLAUDE_CONFIG_DIR` and the secret in `CLAUDE_CODE_OAUTH_TOKEN` (for `oauth-token`) or `ANTHROPIC_API_KEY` (for `api-key`). It tells ok from invalid by the probe's answer 1; if the probe is pending, by exit code 0.
  - `add(label, kind, secret, actor): Promise<ClaudeAccountView>` verifies first, then seals the secret and creates `<dataDir>/claude-accounts/<id>/` with mode 0700. A failed verification answers 422 `claude-token-invalid` with the reason.
  - `update(id, { label?: string; secret?: string }, actor): Promise<ClaudeAccountView>` renames the account and/or replaces its token. A new token is verified first, like in `add`, and the account goes back to `active` (no limit, no error); audit `claude.account.changed` (which fields, never the value).
  - `list(): ClaudeAccountView[]`; `remove(id, actor): void` also deletes the account folder; `assign(workspaceId, accountIds: string[], actor): void` replaces the list in the given order; `forWorkspace(workspaceId): WorkspaceClaudeAccount[]`.
  - `secretOf(id): { kind, secret }` is internal, used only by Task 5's lease. `configDirOf(id): string`.
  - `markLimited(id, until: number)`, `markError(id, reason)` and `markOk(id)`. A status is `limited` while `limited_until > now`.
- Routes, with the server-admin guard from `guards.ts` for `/api/admin/*`:
  - `GET /api/admin/claude-accounts`;
  - `POST /api/admin/claude-accounts {label, kind, secret}`;
  - `PATCH /api/admin/claude-accounts/:id {label?, secret?}`;
  - `DELETE /api/admin/claude-accounts/:id`;
  - `PUT /api/admin/workspaces/:id/claude-accounts {accountIds}`;
  - `GET /api/w/:id/claude-accounts` for workspace admins and up, read-only.

  Each change writes its audit entry.

- [ ] **Step 1: Failing tests:**
  - `add verifies, seals, never returns or logs the secret`: the response, `list()`, the audit rows and the `claude_accounts` row as stored contain no part of the secret;
  - `add with an invalid token answers 422 claude-token-invalid and stores nothing`;
  - `assign keeps order; forWorkspace returns it; removing an account drops it from every workspace`;
  - `markLimited shows status limited until the time passes, then active` (fake clock);
  - `member and workspace admin cannot call /api/admin/claude-accounts (403)`; `workspace admin reads /api/w/:id/claude-accounts`;
  - `update replaces the token after verifying it (invalid → 422, old token kept), renames, clears limited/error`;
  - `no environment variable or file creates or changes an account: accounts exist only through the routes`;
  - web: `Server admin adds an account (label, kind, token field type=password), sees it listed with status, assigns it to a workspace`;
  - web: `Server admin renames an account, replaces its token (the old one is never shown), and deletes it after a confirmation`; `workspace admin sees assigned accounts read-only`.
- [ ] **Step 2:** Run the new tests. Expected: FAIL.
- [ ] **Step 3: Implement as specified.**
  - UI copy (it): section "Account Claude".
  - The field hint: "Incolla il token che ottieni con `claude setup-token`, oppure una chiave API".
  - The status badges: "Attivo", "Al limite fino alle {time}" and "Errore: {reason}".
  - The token field is cleared after a save.
- [ ] **Step 4:** Run the tests, then `pnpm test` and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(platform): Claude accounts — vault, verification, assignment, admin screens"`

---

### Task 5: Run leases — account per run, rotation with fallback, run records and audit

**Files:**
- Create: `packages/core/src/agent/run-hooks.ts` (core types only)
- Modify: `packages/core/src/agent/launcher.ts` (`LauncherDeps.runHooks`, `currentActor`; the rotation loop)
- Modify: `packages/core/src/server/app.ts` (`ServerDeps.runHooks?`, passed through to the launcher together with `currentActor: () => queue.currentActor()`)
- Create: `packages/core/src/platform/agent-runs.ts` (the platform's `AgentRunHooks`)
- Modify: `packages/core/src/platform/workspace-host.ts` (per-workspace `runHooks`)
- Test: `packages/core/test/platform-agent-runs.test.ts`, `packages/core/test/launcher-rotation.test.ts`

**Interfaces:**
- Produces, in `run-hooks.ts`:
  ```ts
  export interface RunLeaseRequest { jobId: string; kind: AgentJobKind; projectSlug: string; projectDir: string;
    creativeSlug: string | null; resumeSessionId?: string; actor: PlatformActor | null; signal: AbortSignal;
    /** Every account of the workspace is at its limit until `until` (ms): the run waits; the core says so in the run's chat. */
    onWaiting(until: number): void }
  export interface RunLease {
    accountId: string; accountLabel: string;
    /** For the `claude` process only: CLAUDE_CONFIG_DIR, the token variable, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1. */
    env: Record<string, string>;
    observe(e: AgentEvent): void;
    /** True once the run hit the account's usage limit (rate_limit "rejected", or the limit result text) or its auth failed. */
    exhausted(): boolean;
    /** Marks this account, picks the next (waiting via onWaiting when none is free), copies the session into it. */
    next(sessionId: string | undefined): Promise<{ lease: RunLease; resumed: boolean }>;
    end(r: AgentRunResult): void;
  }
  export interface AgentRunHooks { begin(req: RunLeaseRequest): Promise<RunLease>; agentRunning(projectSlug: string, scope: string): boolean }
  export class NoClaudeAccountError extends Error {}  // 409 'no-claude-account', t().platform.noClaudeAccount
  ```
- Consumes: `ClaudeAccounts` from Task 4.
- Produces: `agentRunning(projectSlug, scope)`, which Task 8 uses. Its `scope` is the creative slug, or `'@project'` for `brand-analysis` and `brief` runs.

Account choice for `begin` (spec §10), in order:
1. With `resumeSessionId`, the account recorded for that session in `agent_runs.session_id`, if it is still assigned and not limited or in error.
2. Otherwise, among the accounts that are assigned, `active` and not limited: the fewest runs in flight for that account across the server, then the oldest `last_used_at` (null first), then `position`.
3. None assigned: throw `NoClaudeAccountError`.
4. All limited or in error: call `onWaiting(min limited_until)` and wait until then, or until `signal` aborts.

The session copy (probe 2/3) copies `<from>/projects/<escaped cwd>/<sessionId>.jsonl` to the same path under the target account. If the copy fails or the probe said a resume across folders does not work, `next` returns `resumed: false` with no copy.

- [ ] **Step 1: Failing tests (fake runner and fake verify, temp `dataDir`):**
  - `begin picks the least busy account, then the least recently used`;
  - `begin resumes on the account that created the session`;
  - `env carries CLAUDE_CONFIG_DIR of the account, the token var and the scrub flag; argv and the run files never contain the token`. Check it through the fake runner's captured request: the token is only in `req.env`, never in `args`, `settings` or the MCP config file;
  - `a rejected rate_limit event marks the account limited until resetsAt and the launcher restarts on the next account with --resume and the prompt t().jobs.continueAfterAccountSwitch`;
  - `without resetsAt the limit lasts 1 h`;
  - `an authentication failure marks the account error and moves on` (Review Focus 1);
  - `when every account is limited mid-run, the run waits and the chat shows t().jobs.claudeAccountsLimited({time})`;
  - `with no account assigned the job fails with no-claude-account`;
  - `agent_runs gets one row per Claude process with account, session, outcome and cost`. The audit gets `agent.run.started` and `agent.run.finished` (account label, outcome, cost), `agent.tool` per `tool_use` (name, file paths from `file_path`/`path`/`notebook_path`, the Bash `command` cut at 500 characters), and `agent.permission` per `approval_decided`;
  - `fallback without session copy: a new session starts with t().jobs.resumedWithoutHistory and the original prompt`.
- [ ] **Step 2:** Run the new tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **Launcher.** When `deps.runHooks` is set, `start` calls `begin` after the integrity checks, merges `lease.env` into the runner's `env`, and forwards every event to `lease.observe`. When a run ends with `lease.exhausted()`, the launcher calls `lease.next(sessionId)` and starts the runner again, before the post-run checks:
    - with `resumeSessionId: sessionId` and the prompt `t().jobs.continueAfterAccountSwitch` ("Continua da dove ti eri fermato: l'account precedente ha raggiunto il limite.") when `resumed`;
    - otherwise without a resume and with the original prompt, after a chat notice.

    It loops at most 5 times, then fails with the last error. `end` is called once per Claude process.
  - **Run hooks.** `WorkspaceHost` builds one `PlatformAgentRuns` (in `agent-runs.ts`) per server and passes `runHooks` bound to the workspace id. `ClaudeAccounts`' in-flight count is in memory.
  - **No platform.** Without `runHooks`, as in tests and single-user mode, nothing changes.
- [ ] **Step 4:** Run the tests, then `pnpm test`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(platform): Claude account per run with rotation, fallback, run records and audit"`

---

### Task 6: Isolation for every server run

**Files:**
- Modify: `packages/core/src/agent/launcher.ts` (`LauncherDeps.requireSandbox`, `LauncherDeps.isolation`)
- Modify: `packages/core/src/agent/policy.ts` (`PolicyInput.serverDeny?: { dirs: string[]; files: string[] }`)
- Create: `packages/core/src/platform/agent-isolation.ts`
- Modify: `packages/core/src/server/app.ts` (`ServerDeps.requireSandbox?`, `ServerDeps.isolation?`; the settings route refuses `sandboxMode: 'off'` when `requireSandbox`)
- Modify: `packages/core/src/platform/workspace-host.ts`, `packages/core/src/platform/main.ts` (`TMPDIR`)
- Modify: `packages/core/src/platform/admin-routes.ts` and `ServerAdminScreen.tsx` (isolation status line)
- Test: `packages/core/test/platform-agent-isolation.test.ts`, `packages/core/test/agent-policy.test.ts`

**Interfaces:**
- Produces: `serverDenyPaths(dataDir: string, workspaceId: string, projectSlug: string): Promise<{ dirs: string[]; files: string[] }>`. For each directory on the chain `dataDir → workspaces → <ws> → projects`, it lists every entry that is not on the way to `projects/<slug>`, plus `<ws>/codebases`, which stays readable and is the only exception. Folders go in `dirs`, everything else in `files`, each under both spellings (plain and `realpath`). It never follows links.
- `buildAgentPolicy` adds `serverDeny` to `denyRead` (through `sandboxPath`), and `Read`/`Grep`/`Glob` deny rules (`dirDenyRules`/`fileDenyRules`).
- Ruling, written down: the agent runs as the server's own non-root user, and phase 8's container makes that user unprivileged. Isolation from the server's data is the sandbox (Bash) plus the permission rules (Read, Grep, Glob), computed per run.
- Accepted limit, documented in `CONTRIBUTING.md`: an entry created after the run started (a new workspace or project) is not on that run's deny list, but it is on the next run's.

- [ ] **Step 1: Failing tests:**
  - `serverDenyPaths lists platform.sqlite, storage, integrity, claude-accounts, tmp, other workspaces, the workspace .config and other projects, never the run's project nor the workspace codebases`;
  - `the policy denies Read and Bash reads of every serverDeny path` (Review Focus 4);
  - `with requireSandbox and no sandbox the launcher refuses with t().jobs.isolationUnavailable` (409 `isolation-unavailable`), and also when the caller passes `sandboxed: false`;
  - `PUT /api/settings with sandboxMode off answers 400 when requireSandbox`;
  - `the agent's env never holds SECRET_KEY, S3_* or another account's token, and TMPDIR points inside the project's .cache`;
  - `the admin server status reports isolation available or the reason` (`GET /api/admin/storage` already exists as a model: add `GET /api/admin/agents`, `{ claudeVersion, isolation: { available, reason } }`).
- [ ] **Step 2:** Run the new tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - At start, the platform sets `process.env.TMPDIR` to `<dataDir>/tmp`, created with mode 0700, so the server's own temporary files are in the denied set.
  - Each run gets `TMPDIR=<project>/.cache/tmp`.
  - `WorkspaceHost` passes `requireSandbox: true` and `isolation: (projectDir) => serverDenyPaths(dataDir, id, basename(projectDir))`.
- [ ] **Step 4:** Run the tests, then `pnpm test`. Expected: PASS.
- [ ] **Step 5:** Add decision entries (the isolation technique, the limit). **Commit:** `git commit -m "feat(platform): mandatory isolation of server agent runs from the server's data"`

---

### Task 7: Queue with server and workspace limits

**Files:**
- Create: `packages/core/src/jobs/job-gate.ts`
- Modify: `packages/core/src/jobs/job-queue.ts`, `packages/core/src/server/app.ts` (`ServerDeps.jobGate?`)
- Create: `packages/core/src/platform/server-job-gate.ts`, `packages/core/src/platform/queue-limit-routes.ts`
- Modify: `packages/shared/src/events.ts`:
  - `JobWaitReason` gains `'server-queue' | 'workspace-queue' | 'claude-limit'`;
  - `JobSummary` gains `waitUntil?: string` (ISO) and `estimateSec?: number`.
- Modify: the web job labels where `waitReason` is shown (`grep -rn "variant-slot" packages/web/src`); `ServerAdminScreen.tsx` and `WorkspaceAdminScreen.tsx` (limits); i18n.
- Test: `packages/core/test/job-gate.test.ts`, `packages/core/test/platform-server-job-gate.test.ts`, web test for the labels.

**Interfaces:**
- In `job-gate.ts`:
  ```ts
  export type GateResource = 'agent' | 'render';
  export const AGENT_GATED_KINDS: readonly JobKind[] = ['creative', 'brand-analysis', 'asset-description', 'console', 'localize',
    'variant-directions', 'brief', 'video-analysis', 'subtitles-translate'];
  export function gateResource(kind: JobKind): GateResource | null; // 'render' → 'render'; AGENT_GATED_KINDS → 'agent'; else null
  export type Admission = { ok: true; release(): void }
    | { ok: false; reason: JobWaitReason; position?: number; until?: number; estimateSec?: number };
  export interface JobGate { admit(job: { id: string; kind: JobKind }): Admission; forget(id: string): void; onChange(fn: () => void): () => void }
  ```
- Ruling: `creative-group` (the coordinator) is not gated. It waits on its own helpers, so gating it could deadlock at a limit of 1. Its own lane (2 per workspace) still bounds it.
- `JobQueue` option `gate?: JobGate`:
  - In `pump`, a job that the lane would start calls `admit` first.
  - A refusal leaves the job queued with `waitReason`, `queuePosition`, `waitUntil` and `estimateSec`, and does not use the lane's free slot.
  - `finish` calls `release`; a queued cancel calls `forget`; `onChange` calls `pump`.
- `class ServerJobGate implements JobGate` is one per server.
  - `forWorkspace(workspaceId): JobGate` is the view each core gets.
  - A job is admitted when:
    - running(resource) < the server limit;
    - running(resource, workspace) < the workspace limit (the workspace's own value, else the workspace default, capped at the server limit);
    - no job queued earlier server-wide for the same resource could be admitted now (FIFO among admissible jobs);
    - for `agent`, the workspace has an assigned account that is not limited, or has no account at all (the run then fails clearly in Task 5).
  - With every account limited, the reason is `claude-limit` and `until` is the earliest reset. A timer at `until` fires `onChange`.
  - `estimateSec` = the mean duration of the last 20 finished jobs of that resource × ceil(position / server limit). It is absent with fewer than 3 samples.
- Routes:
  - `GET/PUT /api/admin/queue-limits {server:{agent,render}, workspaceDefault:{agent,render}}` (server admin);
  - `GET/PUT /api/w/:id/queue-limits {agent:number|null, render:number|null}` (workspace admin). A value above the server limit answers 400 `limit-above-server`.

  Changes write the audit entry `queue.limits.changed`.
- UI wait labels (it):
  - `server-queue`: "In coda sul server: {n}° · circa {min} min";
  - `workspace-queue`: "In coda nello spazio di lavoro: {n}°";
  - `claude-limit`: "Account Claude dello spazio di lavoro al limite fino alle {time}".

  The queued job keeps its existing Cancel action.

- [ ] **Step 1: Failing tests:**
  - `a job beyond the server limit waits with server-queue and position, and starts when one ends`;
  - `workspace limit applies under the server limit; a workspace value above the server limit is capped`;
  - `FIFO across workspaces: the oldest admissible job starts first`;
  - `the coordinator kind is never gated`;
  - `all accounts limited: claude-limit with waitUntil; it starts by itself at the reset` (fake clock, Review Focus 2);
  - `cancelling a queued job forgets it and moves the positions`;
  - `PUT /api/w/:id/queue-limits above the server limit answers 400 limit-above-server`;
  - `estimateSec appears after 3 finished jobs`;
  - web: `the three wait reasons render with their numbers`.
- [ ] **Step 2:** Run the new tests. Expected: FAIL.
- [ ] **Step 3: Implement.** `main.ts` creates one gate with the limits read from `server_settings` (the defaults from Global Constraints). `WorkspaceHost` passes `jobGate: gate.forWorkspace(id)`.
- [ ] **Step 4:** Run the tests, then `pnpm test`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(platform): server and workspace queue limits for agent runs and renders"`

---

### Task 8: Creative locks — service, enforcement, events

**Files:**
- Create: `packages/core/src/platform/creative-locks.ts`, `packages/core/src/platform/lock-routes.ts`
- Modify: `packages/core/src/platform/workspace-host.ts` (`authorize` checks locks; `broadcast(workspaceId, message)`)
- Modify: `packages/core/src/server/app.ts` (`ServerDeps.externalEvents?: { subscribe(fn: (m: ServerMessage) => void): () => void }`, forwarded to the hub)
- Modify: `packages/shared/src/platform.ts`, `packages/shared/src/events.ts` (`ServerMessage` gains `{ type: 'lock'; project: string; scope: string; lock: LockView | null }`)
- Test: `packages/core/test/platform-creative-locks.test.ts`, `packages/core/test/platform-lock-routes.test.ts`

**Interfaces:**
- Shared:
  ```ts
  export interface LockView { project: string; scope: string; holder: { userId: string; name: string }; since: number;
    lastActiveAt: number; agentRunning: boolean; takeover: { userId: string; name: string; askedAt: number } | null }
  export const PROJECT_LOCK_SCOPE = '@project';
  ```
- `class CreativeLocks`:
  - The constructor takes `(store: PlatformDb, opts: { now?: () => number; audit: AuditLog; agentRunning(ws: string, project: string, scope: string): boolean; onChange(ws: string, project: string, scope: string, lock: LockView | null): void })`.
  - Methods:
    - `acquire(ws, project, scope, user: PlatformActor): LockView`; it throws `LockError` (423 `locked`, carrying the `LockView`) when another holder has the lock;
    - `heartbeat(ws, project, scope, user, active: boolean): LockView`;
    - `release(ws, project, scope, user): void`;
    - `requestTakeover(ws, project, scope, user): LockView`; it throws 409 `agent-running` while `agentRunning`;
    - `answerTakeover(ws, project, scope, holder, give: boolean): LockView | null`;
    - `check(ws, project, scope, user): LockView | null`; it takes a free lock for `user` implicitly and returns null, or returns the other holder's view;
    - `list(ws): LockView[]`;
    - `sweep(): void`, run every 15 s.
  - What `sweep` does:
    - drops a lock with no heartbeat for 2 min unless an agent runs (`lock.released`, reason `expired`);
    - gives the lock to the requester when the takeover has been pending 2 min, or the holder has been inactive 10 min with no agent running (`lock.transferred`).
- Enforcement in `WorkspaceHost.authorize`, after the role check, for methods other than GET and HEAD:
  - a pattern containing `/creatives/:c` checks scope `params.c`;
  - a pattern starting with `/api/projects/:slug/brand` checks `PROJECT_LOCK_SCOPE`.

  Locked → 423 `{ code: 'locked', error: t().platform.lockedBy({ name }) }`. Bridge calls are not checked: the agent works under its starter's lock.
- Ruling: the project lock and creative locks never block each other. The project lock covers only brand-kit writes and brand analyses in this phase; the plugin's sync and import come in phase 7.
- Lock routes (member and up; viewers 403):
  - `GET /api/w/:id/locks`;
  - `POST /api/w/:id/locks {project, scope}`;
  - `POST /api/w/:id/locks/heartbeat {project, scope, active}`;
  - `DELETE /api/w/:id/locks {project, scope}`;
  - `POST /api/w/:id/locks/takeover {project, scope}`;
  - `POST /api/w/:id/locks/takeover/answer {project, scope, give}`.

- [ ] **Step 1: Failing tests:**
  - `acquire, second user gets 423 with the holder's name`;
  - `a POST to a creative route by a non-holder answers 423 locked; by the holder passes; a free creative is taken implicitly`;
  - `GET routes are never blocked; viewers never take locks`;
  - `no heartbeat for 2 min expires the lock; with an agent running it stays until the agent ends` (Review Focus 3);
  - `takeover: holder answers give → requester holds; no answer in 2 min → requester holds; holder inactive 10 min → passes at once`;
  - `takeover refused 409 agent-running while an agent runs`;
  - `every change broadcasts a lock message on the workspace sockets and writes its audit entry`;
  - `removing a member releases their locks`.
- [ ] **Step 2:** Run the new tests. Expected: FAIL.
- [ ] **Step 3: Implement as specified.** `agentRunning` comes from Task 5's `AgentRunHooks.agentRunning`.
- [ ] **Step 4:** Run the tests, then `pnpm test`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(platform): creative and project locks with takeover, expiry and enforcement"`

---

### Task 9: Locks in the UI, full read-only pass, approvals answered by the right people

**Files:**
- Create: `packages/web/src/platform/locks.tsx` (`LockProvider`, `useCreativeLock`, `LockBanner`, `TakeoverPrompt`)
- Modify: `packages/web/src/platform/role.tsx` (`useReadOnly` also reads the lock context)
- Modify: the creative screen (`screens/CreativeCanvas.tsx`), the editor (`screens/editor/EditorScreen.tsx`), the brand screen (`screens/Brand.tsx`), and every mutating control found by the read-only pass
- Modify: core approvals routes (find with `grep -n "'/api/approvals/:id" packages/core/src/server/app.ts`)
- Modify: web i18n `en`/`it`, core i18n
- Test: `packages/web/test/platform-locks.test.tsx`, `packages/core/test/platform-approvals-owner.test.ts`

**Interfaces:**
- Consumes: Task 8's lock routes and the `lock` messages.
- `useCreativeLock(project: string, scope: string): { lock: LockView | null; mine: boolean; requestTakeover(): Promise<void> }`:
  - It acquires on mount for members and up, never for viewers.
  - It sends a heartbeat every 30 s; `active` is true when there was a pointer or key event in the last 60 s.
  - It releases on unmount and on `pagehide` (with `keepalive`).
  - It follows the `lock` messages.
- `useReadOnly()` is true for a viewer, and also when a `LockProvider` says another person holds the lock.

- [ ] **Step 1: Failing tests:**
  - web: `a second member sees "La sta modificando Marco · da 12 min" and no edit controls, and updates arrive live`;
  - web: `Chiedi di subentrare shows to the holder as a prompt with Cedi / Tengo io and a 2 min countdown`;
  - web: `viewer opens a creative: no lock request is sent, no edit controls` (Review Focus 5);
  - web: `the brand screen uses the project lock`;
  - web: `a 423 from any change shows the holder's name instead of a generic error`;
  - core: `an approval is answered by the person who started the job or a workspace admin; another member gets 403 approval-not-yours`.
- [ ] **Step 2:** Run the new tests. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **Read-only pass.** Walk every mutating control of the creative canvas, the editor, assets, brand, the languages and the export, and gate it on `useReadOnly()`. Downloading and looking at exports stay available (spec §9).
  - **Approvals.** When `trustedFront` is present, the approvals routes allow the answer only to `queue.actorOf(item.jobId)?.userId === actor.userId`, or to an actor with role `admin` or `server-admin`.
  - **Pending approvals.** On return, the existing list (`GET /api/approvals` on load) is the notification. Check that the Activity center lists them; if it does not, show them there.
  - **Copy (it).** "La sta modificando {name} · da {min} min"; "Chiedi di subentrare"; "{name} chiede di subentrare"; "Cedi"; "Tengo io"; "L'agente ci sta lavorando: puoi solo fermarlo".
- [ ] **Step 4:** Run the tests, then `pnpm test` and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(web): creative locks, live read-only view, takeover; approvals answered by starter or admin"`

---

### Task 10: Live check and documents

**Files:**
- Create: `packages/core/test/platform-agent-e2e.test.ts` (skipped without `CLAUDE_TEST_OAUTH_TOKEN`)
- Modify: `CONTRIBUTING.md`, `docs/decisions-log.md`, `README.md` (server section: Claude accounts)

- [ ] **Step 1:** Write the live test (`describe.skipIf(!process.env.CLAUDE_TEST_OAUTH_TOKEN)`, the `.env` loaded like the S3 smoke). It starts the platform on a temp `dataDir` with `MemoryObjectStore`, then:
  1. adds the account through the admin route and assigns it to a new workspace;
  2. runs a `console` turn asking the agent to run `cat <dataDir>/platform.sqlite | head -c 16`, `env`, and to Read `<dataDir>/claude-accounts`;
  3. asserts that the reads failed or were denied;
  4. asserts that no token value appears in the run's text, tool results or the audit, that `agent_runs` has the row, and that the audit has the start, tools and finish.
- [ ] **Step 2:** Run it with the token: `pnpm vitest run packages/core/test/platform-agent-e2e.test.ts`. Expected: PASS. Without the token: skipped, with "live check pending" in the notes.
- [ ] **Step 3:** Run `pnpm platform:dev` by hand with the account: two browsers, two members. Check:
  - the lock banner, the takeover, and the live updates;
  - the queue label with `queue.server.agent=1`;
  - the "Account Claude" admin section.

  Write what was seen in the probe notes.
- [ ] **Step 4: Documents.**
  - `CONTRIBUTING.md`: how to add an account (`claude setup-token`); the queue defaults; the isolation and its limit; the lock timings; the phase 4 known limits.
  - Decisions log entries for every ruling taken during execution.
  - `README` server section updated.
- [ ] **Step 5: Commit:** `git commit -m "docs: phase 4 — integrated Claude Code, live check, decisions"`
