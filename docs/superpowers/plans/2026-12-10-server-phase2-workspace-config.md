---
stubwise:
  project: motionstudio
  ticket: 1  # https://stubwise.thecove.it/#/p/MOST/tasks?task=MOST-1
---

# Server Phase 2 — Workspace Configuration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** everything that configures services lives on the workspace: provider keys in a server vault, monthly budgets that warn at 80% and block at 100%, Whisper and paid transcription on the server, codebases from a git URL (with a workspace credential) or an uploaded zip — plus their screens, and the phase-1 leftovers scheduled for this phase.

**Architecture:** the platform (`packages/core/src/platform/`) gains a workspace vault, budgets with a usage table, git credentials and a codebase store in its SQLite database (schema v4). Each workspace core instance receives them through new opt-in `ServerDeps` hooks set by `WorkspaceHost` (vault, usage sink, paid gate, allowed codebase roots, shared Whisper models folder); default (absent) = today's single-user behaviour. New platform routes live inside the guarded scopes; new web screens follow the phase-1 platform screens.

**Tech Stack:** TypeScript, Node ≥ 22.13 (`node:sqlite`, `node:crypto`), Fastify 5, the system `git` and `unzip` binaries (already required on the server; no new npm dependency), React 19 + Vitest/jsdom.

**Spec:** `docs/superpowers/specs/2026-12-10-server-workspaces-design.md` — phase 2 of §21, sections §2.6, §2.7, §2.14, §2.15, §16, §9 (table), §13 (audit of keys and services). Phase 1 plan and its decisions log entries 1992–2016 describe what exists.

## Execution model
- Worktree + branch `feat/server-workspace-config` from `main`; tasks in order; the orchestrator merges.
- Stubwise: same ticket MOST-1 (the whole server pivot); this plan is attached with `set_plan` when execution starts.

## Global Constraints
- Everything in the phase-1 plan's Global Constraints still applies (TDD; en+it strings; no new runtime dependency; single-user mode unchanged with opt-in deps defaulting to today's behaviour; tests never use real `claude`, paid providers, the keychain or `~/MotionStudio`; append-only audit; secrets never in the audit or in logs).
- Secrets at rest (provider keys, git tokens) are sealed with the platform's `seal`/`unseal` (AES-256-GCM under `SECRET_KEY`); no API ever returns a stored secret, only `configured: true/false` and who set it when.
- On the server, provider keys come only from the workspace vault: environment variables such as `OPENAI_API_KEY` are ignored there (spec §16).
- Budgets: per workspace and **UTC calendar month**, per provider (`openai`, `elevenlabs`) and/or total, in USD; warning at ≥ 80%, refusal at ≥ 100% (spec §2.7); the existing per-call confirmation stays.
- The agent never receives keys, git tokens or the vault (spec §4); codebase folders are read-only to the agent.
- Codebase sources: `https://` git URLs only, hosts that resolve to public addresses only (the core's `safe-url.ts` rules), shallow clone, 5-minute timeout, 2 GB cap per codebase; zip uploads capped at 2 GB / 50,000 entries, no symlinks, no absolute or `..` paths.

## Review Focus
1. **Two paid calls racing at 99% of the budget** → at most one of them runs past the cap check; the second is refused once the first is recorded. *(Task 3: concurrent `check` + `record` test.)*
2. **A git URL whose host resolves to a private or loopback address (or redirects there)** → refused before any network request leaves (clone is never started), with a clear message. *(Task 5.)*
3. **A zip containing `../evil`, an absolute path or a symlink** → the whole upload is refused and nothing is written outside the codebase's temp folder. *(Task 5.)*
4. **A workspace admin trying to point Whisper at a server program (`custom`) or to install a model** → 403 `role`; they can still change method and model. *(Task 4.)*
5. **A provider key set as an environment variable on the server** → not used by any workspace, and the key status shows "not configured". *(Task 1.)*

---

### Task 1: Workspace vault

**Files:**
- Create: `packages/core/src/platform/workspace-vault.ts`
- Modify: `packages/core/src/platform/db.ts` (schema v4 part 1: `workspace_secrets(workspace_id FK CASCADE, provider CHECK IN ('openai','elevenlabs','pexels','unsplash'), value_enc, set_by, set_at, PK(workspace_id, provider))`), `packages/core/src/platform/workspace-host.ts` (replace `DisabledVault`), `packages/shared/src/` (SecretStatus `source` gains `'workspace'`), web label for that source (`packages/web` settings key list), i18n en/it
- Test: `packages/core/test/platform-vault.test.ts`

**Interfaces:**
- Produces `class WorkspaceVault implements SecretsVault` — `constructor(db: PlatformDb, key: Buffer, workspaceId: string, opts: { onChange?: (e: { provider: ProviderId; action: 'set' | 'removed' }) => void; now?: () => number })`. Does **not** extend `BaseVault` (no env fallback). `status()` → `{ provider, configured, source: configured ? 'workspace' : null }`. `set` uses `cleanSecret`. WorkspaceHost passes `onChange` → audit `secrets.set` / `secrets.removed` with `target` = provider, actor = the request's actor (read it from the request scope the host already keeps), never the value.
- Remove `DisabledVault` and the `keys-next-phase` code/strings.

- [ ] **Step 1: Failing tests** — `set/get/delete round trip, value stored sealed (raw column ≠ plaintext)`; `status reports source workspace`; `OPENAI_API_KEY in process.env is ignored` *(Review Focus 5)*; `workspaces don't see each other's keys`; `through the platform: a workspace admin PUT /api/w/<id>/secrets/openai → 200 and an audit secrets.set entry without the value; a member → 403 role`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** platform tests + core settings-routes tests → PASS; typecheck; i18n.
- [ ] **Step 5: Commit** — `feat(platform): workspace vault for provider keys (spec §16)`.

### Task 2: Core opt-ins — usage sink and paid gate

**Files:**
- Modify: `packages/core/src/usage/usage-ledger.ts` (call an injected sink after every successful append/appendComputed), `packages/core/src/approvals/confirm-paid.ts` (call an injected gate before asking), `packages/core/src/transcription/` paid path (same gate before a paid STT call; estimate via `estimateSttCost`), `packages/core/src/server/app.ts` (ServerDeps)
- Test: `packages/core/test/platform-paid-optins.test.ts`

**Interfaces:**
- `ServerDeps.usageSink?: (e: { projectDir: string; record: UsageRecord; actor: PlatformActor | null }) => void` — called for every appended record (paid and agent usage); errors are logged, never thrown into the job.
- `ServerDeps.paidGate?: (e: { provider: PaidProvider; operation: string /* the confirmPaid rule, e.g. 'provider:openai-images' or 'transcription:openai' */; estimatedUsd: number | null; actor: PlatformActor | null }) => { ok: true; warn?: string } | { ok: false; code: 'budget-exceeded'; message: string }` — called before the confirmation; `ok:false` aborts the call with a `CodedError` 409, code `budget-exceeded`, carrying the gate's message **(plan call: 409; the UI shows the message)**; `warn` is shown in the confirmation detail.
- The actor of background jobs: the job carries the actor of the request that started it (store it on the job record when the job is created via the request; agent-started paid tools use the actor of the run's starter). Document where it is captured.
- Default (both absent): byte-for-byte today's behaviour.

- [ ] **Step 1: Failing tests** — `without hooks the ledger and confirmPaid behave as before` (pin with an existing test path); `usageSink receives a paid record from a generate job with the actor`; `paidGate ok:false aborts an image generation before any provider fetch (fake fetch never called) with 409 budget-exceeded`; `paidGate warn text appears in the approval request`; `paid STT goes through the gate with an estimate`.
- [ ] **Step 2–4:** RED, implement, GREEN (+ the existing generate/provider-tools/transcription suites).
- [ ] **Step 5: Commit** — `feat(core): usage sink and paid gate opt-ins`.

### Task 3: Budgets and workspace usage

**Files:**
- Create: `packages/core/src/platform/budgets.ts`, `packages/core/src/platform/budget-routes.ts`
- Modify: `db.ts` (v4 part 2: `workspace_budgets(workspace_id PK FK CASCADE, total_usd NULL, openai_usd NULL, elevenlabs_usd NULL, updated_by, updated_at)`, `workspace_usage(id PK AUTOINCREMENT, workspace_id, month TEXT 'YYYY-MM', provider, cost_usd, kind, project, job_id, actor_id NULL, at)` index (workspace_id, month)), `workspace-host.ts` (wire `usageSink` + `paidGate`), `packages/shared/src/platform.ts`, i18n
- Test: `packages/core/test/platform-budgets.test.ts`

**Interfaces:**
- `class Budgets(db, audit, now)`: `caps(ws)`, `setCaps(ws, caps: { totalUsd: number|null; openaiUsd: number|null; elevenlabsUsd: number|null }, actor)`, `spent(ws, month = currentUtcMonth(now)) → { total, openai, elevenlabs }`, `check(ws, provider, estimatedUsd|null) → gate result` (refuse when the provider's or the total spent ≥ cap, or spent + estimate > cap when an estimate exists; warn at ≥ 80%), `record(ws, record, actor)` (inserts paid records only; emits audit `service.call` {provider, operation/model, costUsd, project, job} and, once per month per scope, `budget.threshold` {scope, percent: 80|100}).
- **Concurrency** *(Review Focus 1)*: `check` reserves nothing; to keep two racing calls from both passing at 99%, `check` + an in-memory per-workspace "pending estimate" counter are updated synchronously (no await between), released by `record` or by the call's failure/cancel (the gate result carries a `release()` the core calls in `finally`). Extend the Task 2 gate signature with `release?: () => void` accordingly.
- Routes (workspace scope): `GET /api/w/:id/budget` → `{ caps, spent, month, warn: boolean, blocked: string[] }` (viewer and up **(plan call: everyone sees the spend)**); `PUT /api/w/:id/budget` (workspace admin; caps ≥ 0 or null; audit `budget.changed`).
- Agent (Claude) usage records go to `workspace_usage` with provider `claude` for display only; never counted in caps (spec §16, decision of the designer).

- [ ] **Step 1: Failing tests** — `refuse at 100% of the provider cap and of the total`; `warn at 80%`; `estimate that would cross the cap is refused`; `two concurrent checks at 99% → only one passes until the first is recorded or released` *(RF 1)*; `month rolls over at UTC midnight on the 1st`; `service.call audit entry with cost, no secrets`; `budget.threshold emitted once per month per scope`; `claude usage is listed separately and never counted against a cap`; routes: member GET ok, member PUT 403, admin PUT ok.
- [ ] **Step 2–4:** RED, implement, GREEN.
- [ ] **Step 5: Commit** — `feat(platform): monthly budgets per workspace with 80% warning and 100% block (spec §2.7, §16)`.

### Task 4: Transcription on the server

**Files:**
- Modify: `packages/core/src/server/app.ts` (ServerDeps `whisperModelsDir?: string` used as the transcriber's `appDataDir` for models when set; `serverOnlyTranscription?: boolean`), `packages/core/src/platform/route-policy.ts` (`PUT /api/transcription` → `workspace-admin`), `workspace-host.ts` (shared `<dataDir>` as models dir; opt-in on), `packages/core/src/platform/admin-routes.ts` (Whisper models for the server admin), web Admin screen block, i18n
- Test: `packages/core/test/platform-transcription.test.ts`, web test in `platform-admin-screens.test.tsx`

**Interfaces:**
- `serverOnlyTranscription: true` → `PUT /api/transcription` refuses (403 `role`) a change to `custom` below server-admin; `method` and `model` are workspace-admin *(Review Focus 4)*. Detect/probe/model download/delete stay server-admin.
- Models live in `<dataDir>/whisper/` shared by all workspaces; the Whisper program comes from the server's PATH (detected once at platform start; reported in the Admin screen).
- Admin routes: `GET /api/admin/whisper` → `{ program: { path, version } | null, models: [{ id, sizeBytes, installed }] }`; `POST /api/admin/whisper/models/:id` (install, uses the core's `installWhisperModel` with its manifest and redirect hosts; long-running: answer 202 and expose progress through `GET`), `DELETE /api/admin/whisper/models/:id`. Audit `whisper.model_installed/removed`.
- Paid transcription (OpenAI/ElevenLabs) uses the workspace vault (Task 1) and the paid gate (Task 2) automatically.

- [ ] **Step 1: Failing tests** — `workspace admin can change method/model, gets 403 on custom`; `models installed by the admin are visible to every workspace's transcription status`; `admin whisper status lists the PATH program (fake detect)`; `install route with a fake download writes into <dataDir>/whisper and audits`; web: Admin shows the models block and calls install.
- [ ] **Step 2–4:** RED, implement, GREEN.
- [ ] **Step 5: Commit** — `feat(platform): Whisper and paid transcription on the server, per-workspace method (spec §2.14)`.

### Task 5: Git credentials and the codebase store

**Files:**
- Create: `packages/core/src/platform/codebases.ts`, `packages/core/src/platform/codebase-routes.ts`
- Modify: `db.ts` (v4 part 3: `workspace_git_credentials(id, workspace_id FK CASCADE, host, username, token_enc, created_by, created_at, UNIQUE(workspace_id, host))`, `workspace_codebases(id, workspace_id FK CASCADE, name, kind CHECK IN ('git','zip'), url NULL, ref NULL, status CHECK IN ('ready','syncing','error'), error NULL, size_bytes, synced_at, created_by)`), `packages/shared/src/platform.ts`, i18n
- Test: `packages/core/test/platform-codebases.test.ts`

**Interfaces:**
- `class CodebaseStore(db, key, dataDir, audit, opts: { git?: GitRunner; resolveHost?: (host) => Promise<string[]>; allowFileUrlsForTests?: boolean; now? })`: `credentials(ws)` (host, username, set_by/at — never the token), `setCredential(ws, host, username, token, actor)`, `removeCredential`, `list(ws)`, `addGit(ws, { name, url, ref? }, actor)`, `addZip(ws, { name, filePath }, actor)`, `refresh(ws, id, actor)`, `remove(ws, id, actor)`, `folderOf(ws, id)` = `<dataDir>/workspaces/<ws>/codebases/<id>/` (read-only after sync: files 0444, dirs 0555).
- Git: `git -c protocol.allow=never -c protocol.https.allow=always clone --depth 1 --single-branch [--branch ref] --no-tags <url> <tmp>`, auth via `GIT_CONFIG_COUNT/KEY/VALUE` env (`http.extraHeader: Authorization: Basic base64(user:token)`) for the matching host only, `GIT_TERMINAL_PROMPT=0`, timeout 5 min, then size check (≤ 2 GB) and atomic swap into the final folder; `.git` removed after clone **(plan call: the agent reads files, not history)**. Before cloning, resolve the host and refuse private/loopback/link-local addresses with the core's `safe-url.ts` rules *(RF 2)*; disable redirects to other hosts (`-c http.followRedirects=false` **(plan call)**).
- Zip: list with `unzip -Z1`, validate every entry (no absolute, no `..`, no symlink via `unzip -Z` mode bits, ≤ 50,000 entries, total uncompressed ≤ 2 GB) *(RF 3)*, then extract into a temp folder and swap.
- Routes (workspace scope, workspace admin to change, member to list): `GET/PUT/DELETE /api/w/:id/git-credentials[/:host]`, `GET /api/w/:id/codebases`, `POST /api/w/:id/codebases` (git: JSON; zip: multipart upload — the platform scope gets a multipart parser for this route only), `POST /api/w/:id/codebases/:cbId/refresh`, `DELETE /api/w/:id/codebases/:cbId`. Sync runs in the background (status `syncing` → `ready`/`error`). Audit `codebase.*`, `git_credential.*` (host only).

- [ ] **Step 1: Failing tests** (a local bare repo over `file://` with `allowFileUrlsForTests`; a fake `resolveHost`) — `add git codebase → ready, files read-only, no .git`; `credential header used only for its host and never logged/audited`; `private/loopback host refused before git runs` *(RF 2)*; `zip with ../, absolute path, symlink → refused, nothing written` *(RF 3)*; `oversize zip refused`; `refresh replaces atomically (old content readable until swap)`; `remove deletes the folder`; routes: member lists, member POST → 403, admin POST ok; token never in any response.
- [ ] **Step 2–4:** RED, implement, GREEN.
- [ ] **Step 5: Commit** — `feat(platform): workspace git credentials and codebase store (spec §2.15, §16)`.

### Task 6: Core — codebases only from the workspace store

**Files:**
- Modify: `packages/core/src/workspace-store.ts`, `packages/core/src/codebases.ts`, and the other gates added in phase 1 for `localCodebases` (creative create/edit, variant group, project PUT, brief start/context/messages/form, brand codebase source, brand analysis, `agentCodebases`, `buildContext`, `BriefSessions.readable`), `packages/core/src/server/app.ts` (ServerDeps), `workspace-host.ts`, i18n
- Test: extend `packages/core/test/platform-route-policy.test.ts` codebase cases; new `packages/core/test/platform-codebase-roots.test.ts`

**Interfaces:**
- Replace `localCodebases?: boolean` with `codebaseRoots?: readonly string[]` (absent = today: any local folder; set = only folders strictly inside one of the roots, compared on realpath; anything else → 400 `codebase-not-allowed` (rename from `codebases-next-phase`, en+it: "Choose one of the workspace's codebases")). WorkspaceHost sets `[<dataDir>/workspaces/<id>/codebases]`.
- The refusal state becomes **per instance** (closes the phase-1 deferred minor about the process-global registry): plumb the roots through the deps of `WorkspaceStore`, `CreativeTurnService`, `BriefSessionService`, brand routes/analysis instead of a module-global map; delete the global registry.
- Stored codebases outside the roots keep being dropped from agent context, now with a one-line note in the conversation (closes the "dropped silently" minor).

- [ ] **Step 1: Failing tests** — `a codebase from the workspace store links to a creative and the agent context includes it read-only`; `a folder of another workspace's store → 400 codebase-not-allowed`; `/`, DATA_DIR, a symlink inside the store pointing outside → refused`; `brand analysis from a store codebase works`; `single-user: any local folder still accepted` (existing suites).
- [ ] **Step 2–4:** RED, implement, GREEN (+ creatives, brief-session, brand suites).
- [ ] **Step 5: Commit** — `feat(core): linked codebases come from the workspace codebase store`.

### Task 7: Web — budget, codebases, keys

**Files:**
- Create: `packages/web/src/platform/BudgetScreen.tsx`, `packages/web/src/platform/CodebasesScreen.tsx`, `packages/web/src/platform/BudgetBanner.tsx`, `packages/web/src/platform/CodebasePicker.tsx`
- Modify: `routes.ts` (`#/settings/budget`, `#/settings/codebases`), `TopBars.tsx` (menu by role), the forms that pick linked codebases today (creative creation/edit, brief context/form, brand sources, project settings — find them by `linkedCodebases`/folder picker) to use `CodebasePicker` in platform mode, i18n (`packages/shared/src/i18n/{en,it}.ts` web.platform)
- Test: `packages/web/test/platform-workspace-config.test.tsx`

**Interfaces:**
- Budget screen: caps per provider and total (empty = no cap), this month's spend per provider (+ Claude usage listed apart, "not counted"), 80%/100% states; editable only by workspace admins, read-only for others.
- Banner in the workspace top bar when `warn` or `blocked` (from `GET /api/w/:id/budget`, refreshed after paid jobs finish).
- Codebases screen: credentials (host, username, token write-only, remove), codebases (add from git URL with optional ref and credential host shown; upload zip; status syncing/ready/error with message; refresh; remove with confirmation).
- `CodebasePicker`: in platform mode lists the workspace's ready codebases (name → folder path from the API); single-user keeps today's folder picker.
- Key list shows source "Saved in the workspace".
- A 409 `budget-exceeded` from any paid action shows the server's message.

- [ ] **Step 1: Failing tests** — budget edit by admin, read-only for member; banner at 80% and 100%; codebase add git/zip/refresh/remove(confirm); picker lists ready codebases and sends their path; single-user picker unchanged; budget-exceeded message surfaced on a generate action.
- [ ] **Step 2–4:** RED, implement, GREEN; whole web project once.
- [ ] **Step 5: Commit** — `feat(web): budget, codebases and workspace keys screens`.

### Task 8: Phase-1 leftovers scheduled for phase 2

**Files:** platform `app.ts`, `admin-routes.ts`, `accounts.ts`, `auth-routes.ts`, `route-policy.ts`, `server/app.ts` (settings comparison), web `PlatformApp.tsx`, `ServerAdminScreen.tsx`, `App.tsx` (ServerNotReady), i18n; tests in the matching platform test files.

Each item gets a test:
1. Root `onRoute` tripwire: registering a route under `/api/w` or `/api/admin` outside the guarded scopes throws at startup.
2. Viewer GETs no longer reveal server paths behind the platform: `GET /api/workspace` omits `path`/`suggestedPath`; `GET /api/doctor` → `member` **(plan call)**; `GET ${P}/codebases` returns names, not absolute paths, to viewers.
3. `DELETE /api/w/:id/members/:userId` on a non-member → 404, no audit, no hook.
4. `PUT /api/admin/users/:id` applies `disabled` and `isAdmin` in one transaction.
5. Workspace audit routes 404 for an unknown workspace; server audit `workspaceId` filter validated as UUID, plus `workspaceId=none` for server-wide entries only.
6. Audit CSV: exact cap (10,000 rows) and `truncated: true` in the `audit.exported` details plus a response header `X-Truncated: 1`.
7. Admin invite with `role` but no `workspaceId` → 400.
8. **(plan call, open question from phase 1)** Enabling 2FA requires the current password: `POST /api/account/totp/begin {password}`; web asks for it.
9. **(plan call, open question from phase 1)** The standalone `/admin` page has a top bar with sign-out; `ServerNotReady` shows a link to `/admin` for server admins.
10. Agent-security settings comparison is order- and case-insensitive for `extraAllowedDomains` (unchanged sets pass).

- [ ] **Step 1: Failing tests** (one per item). **Step 2–4:** RED, implement, GREEN.
- [ ] **Step 5: Commit** — `fix(platform): phase-1 leftovers (tripwire, path disclosure, admin edge cases, 2FA re-auth, /admin sign-out)`.

### Task 9: Phase acceptance

- [ ] **Step 1:** `pnpm test`, `pnpm typecheck`, `pnpm -s check:i18n` → all green.
- [ ] **Step 2:** HTTP acceptance against a real `pnpm platform:dev` (temp DATA_DIR, curl with one cookie jar per user):
  - as workspace admin set a fake OpenAI key → audit shows `secrets.set` without the value; a member sees the key as configured;
  - set the OpenAI cap to 0 → a paid image generation answers 409 `budget-exceeded` before any provider call;
  - upload a small zip codebase, link it to a creative; linking another workspace's codebase folder → 400 `codebase-not-allowed`; adding a git codebase with `https://127.0.0.1/x.git` → refused before cloning;
  - workspace admin changes the transcription method → ok; `custom` → 403 `role`; the server admin reads the Whisper status.
- [ ] **Step 3:** Record results in the report; add decisions-log entries (Italian, existing format, continuing after the last number) for every "(plan call)" and controller ruling of this phase.
- [ ] **Step 4: Commit** — `docs: decisions for server phase 2`.

---

## Known limits after this phase
- Files still only on the server disk (S3 in phase 3); exports still blocked.
- Agents still not isolated and still run with the machine's Claude login (phase 4).
- Live previews still unreachable from a remote browser (phase 8).
