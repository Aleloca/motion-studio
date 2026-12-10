---
stubwise:
  project: motionstudio
  backlogItem: e57e13cc-a3f8-4a6c-8452-8c1093e99887  # https://stubwise.thecove.it/#/p/MOST/requests?request=e57e13cc-a3f8-4a6c-8452-8c1093e99887
  ticket: 1  # https://stubwise.thecove.it/#/p/MOST/tasks?task=MOST-1
---

# Server Phase 1 — Foundations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a Motion Studio *platform server* that people sign in to (password, optional TOTP, invites), with workspaces, per-workspace roles (admin / member / viewer), a server admin, an append-only audit log, and every existing core feature served per workspace behind those roles.

**Architecture:** a new `packages/core/src/platform/` module owns the SQLite database (`node:sqlite`), accounts, sessions, workspaces, roles and audit, and serves `/api/auth/*`, `/api/admin/*` and `/api/w/:workspaceId/*`. Each server workspace gets its **own instance of today's core app** (`buildServer`, unchanged service graph) built lazily over the folder `DATA_DIR/workspaces/<id>/`; the platform authenticates, checks the role against a route policy table, writes the audit, and hands the raw request (and WebSocket upgrades) to that instance with the `/api/w/<id>` prefix stripped. The single-user local mode (`startServer`, desktop, CLI) stays untouched in this phase; later phases remove it (spec §20, release decision in spec §2.17).

**Tech Stack:** TypeScript (Node ≥ 22.13, `node:sqlite` `DatabaseSync`), Fastify 5 (+ existing `@fastify/websocket`), `node:crypto` (scrypt, AES-256-GCM, HMAC-SHA1 for TOTP), React 19 + Vitest/jsdom for the UI, zod in `packages/shared` for the API types.

**Spec:** `docs/superpowers/specs/2026-12-10-server-workspaces-design.md` — this plan implements phase 1 of §21 ("Fondamenta del server") and the parts of §8, §9, §13 it needs. Section numbers (§n) refer to the spec. Phases 2–8 get their own plans.

## Execution model

- One git worktree and branch `feat/server-foundations` from `main`; tasks run in order (each task's Interfaces name what later tasks use). The orchestrator merges; builders never push.
- Stubwise: the design and this plan are attached to a backlog item / ticket before execution (frontmatter added then).

## Global Constraints

- TDD: every task starts from a failing test. Targeted tests while working, plus `pnpm -r typecheck` and `pnpm -s check:i18n` per task; full `pnpm test` at the end of the phase.
- Every user-visible string goes through the i18n catalogs, **English and Italian** (`packages/shared/src/i18n/en.ts`, `it.ts` for the core; `packages/web/src/i18n.tsx` for the UI). English is the source language of code and comments.
- No new runtime dependency unless a task names it. TOTP, password hashing, encryption and the rate limiter are written on `node:crypto` (spec §9 copies Prototyper's model; port from `~/git/prototyper/apps/server/src/security.ts` and `db.ts` where it fits).
- Passwords: scrypt (N=16384, r=8, p=1, 64-byte key, 16-byte per-user salt). Session ids and invite/API tokens: 32 random bytes, base64url, stored as SHA-256 hashes only. Session cookie `ms_session`: `HttpOnly; SameSite=Lax; Path=/`, `Secure` unless `PLATFORM_INSECURE_COOKIES=1` (dev/tests), 30-day sliding expiry. TOTP: RFC 6238, SHA-1, 6 digits, 30 s, ±1 step, each code usable once per user. TOTP secrets encrypted at rest with AES-256-GCM under `SECRET_KEY` (32 bytes, hex or base64).
- Login lockout: 5 failed attempts for an email → refused for 15 minutes (spec §9).
- State-changing requests (`POST/PUT/PATCH/DELETE`) are refused with 403 when an `Origin` header is present and differs from the server's own origin (`PLATFORM_ORIGIN`, or the request's `Host` when unset).
- Ids of users, workspaces, invites: UUID v4 (`crypto.randomUUID()`); any `:workspaceId` that is not a UUID answers 404 before anything else.
- The audit log is append-only: the module exposes no update/delete except the retention purge (spec §13). Secret values never enter it.
- The single-user mode must keep passing its current tests unchanged; core changes in this phase are opt-in through new `BuildServerDeps` fields whose defaults reproduce today's behaviour.
- Tests never use the real `claude`, a paid provider, the user's keychain or `~/MotionStudio` (existing test-support guards stay on).

## Review Focus

1. **A member removed from a workspace (or a disabled user) with a page and a WebSocket open** → the next request answers 404/401 and the open events socket is closed within one request cycle; nobody keeps receiving another workspace's events. *(Test in Task 7.)*
2. **Two first requests to a cold workspace at the same time** → exactly one core instance is built for it (no duplicated queues, no two recoveries of the same folder). *(Test in Task 7.)*
3. **Image/video/storyboard URLs the core puts in its JSON** (`storyboard-files`, `pin-frame-files`, voice and font previews) → they carry the `/api/w/<id>` prefix and load through the platform with the session cookie. *(Test in Task 6.)*
4. **A route added to the core later without a policy entry** → the platform refuses it (403 `route-unclassified`) and a test fails, instead of the route being open to viewers. *(Test in Task 8.)*
5. **A user with 2FA required by the server but not yet enrolled** → can only reach `/api/auth/*` (enrol, sign out); every workspace and admin route answers 403 `2fa-required`. *(Test in Task 4.)*

---

### Task 1: Database and crypto primitives

**Files:**
- Create: `packages/core/src/platform/db.ts`, `packages/core/src/platform/crypto.ts`
- Modify: `package.json` (`engines.node` → `">=22.13"`)
- Test: `packages/core/test/platform-db.test.ts`, `packages/core/test/platform-crypto.test.ts`

**Interfaces:**
- Produces:
  - `openPlatformDb(dataDir: string): PlatformDb` — opens/creates `dataDir/platform.sqlite`, `PRAGMA foreign_keys=ON`, `journal_mode=WAL`, runs migrations. `PlatformDb = { db: DatabaseSync; close(): void }`.
  - Schema v1 (`schema_version` table): `users(id, email UNIQUE COLLATE NOCASE, name, password_hash, totp_secret_enc NULL, totp_last_step NULL, is_admin INTEGER, disabled INTEGER, created_at)`, `sessions(id_hash PK, user_id FK CASCADE, created_at, expires_at, last_seen_at, ip, user_agent, totp_verified INTEGER)`, `login_attempts(email, at)`, `invites(token_hash PK, email, is_admin, workspace_id NULL FK CASCADE, role NULL, created_by, created_at, expires_at, accepted_at NULL)`, `workspaces(id, name, created_at, created_by)`, `workspace_members(workspace_id FK CASCADE, user_id FK CASCADE, role CHECK IN ('admin','member','viewer'), added_at, PK(workspace_id,user_id))`, `audit_log(id INTEGER PK AUTOINCREMENT, at, actor_type CHECK IN ('user','agent','plugin','client','system'), actor_id NULL, actor_label, workspace_id NULL, action, target NULL, details_json NULL, ip NULL, client NULL, cost_usd NULL)` with indexes on `(workspace_id, at)` and `(at)`, `server_settings(key PK, value_json)`.
  - `hashPassword(pw: string): Promise<string>` (`scrypt$N$r$p$saltB64$keyB64`), `verifyPassword(pw: string, stored: string): Promise<boolean>` (timing-safe).
  - `randomToken(): string`, `sha256(s: string): string` (hex).
  - `loadSecretKey(raw: string | undefined): Buffer` — throws with a clear message unless it decodes to 32 bytes.
  - `seal(key: Buffer, plain: string): string`, `unseal(key: Buffer, sealed: string): string` (AES-256-GCM, `v1.<iv>.<tag>.<data>` base64url).
  - `newTotpSecret(): string` (20 random bytes, base32), `totpCode(secretB32: string, step: number): string`, `verifyTotp(secretB32: string, code: string, nowMs: number, lastStep: number | null): number | null` (returns the matched step, null if wrong or reused), `otpauthUri(secretB32: string, account: string, issuer = 'Motion Studio'): string`.

- [ ] **Step 1: Write the failing tests**
  - `platform-db.test.ts`: `creates every v1 table` (query `sqlite_master`); `migrating twice is a no-op` (open, close, open: `schema_version` = 1); `deleting a user cascades to sessions and memberships`; `role outside admin/member/viewer is refused` (expect throw on insert).
  - `platform-crypto.test.ts`: `password round trip` (`verifyPassword('s3cret', await hashPassword('s3cret'))` true, `'wrong'` false); `two hashes of one password differ`; `seal/unseal round trip and tamper detection` (flip one char of the data part → throws); `loadSecretKey rejects 31 bytes`; `RFC 6238 vector`: secret base32 of ASCII `12345678901234567890`, `totpCode(secret, Math.floor(59/30))` → `'287082'` and at T=1111111109 → `'081804'`; `verifyTotp accepts ±1 step and refuses reuse` (matched step returned; passing it back as `lastStep` makes the same code return null); `otpauthUri` contains `secret=`, `issuer=Motion%20Studio`, `period=30`, `digits=6`.
- [ ] **Step 2: Run them and see them fail** — `pnpm vitest run packages/core/test/platform-db.test.ts packages/core/test/platform-crypto.test.ts` → FAIL (modules missing).
- [ ] **Step 3: Implement `db.ts` and `crypto.ts`** with the signatures above (base32 encode/decode written inline, RFC 4648 alphabet, no padding).
- [ ] **Step 4: Run the tests** → PASS; `pnpm -r typecheck` clean.
- [ ] **Step 5: Commit** — `feat(platform): database schema v1 and crypto primitives (spec §8, §9)`.

### Task 2: Accounts — users, invites, sessions, lockout

**Files:**
- Create: `packages/core/src/platform/accounts.ts`
- Test: `packages/core/test/platform-accounts.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces `class Accounts(db: PlatformDb, key: Buffer, now: () => number = Date.now)`:
  - `createInvite(input: { email: string; isAdmin?: boolean; workspaceId?: string; role?: WorkspaceRole; createdBy: string | null; ttlDays?: number /* 7 */ }): { token: string; inviteId: string }`
  - `acceptInvite(token: string, input: { name: string; password: string }): User` — creates the user (or, for an existing email, only adds the membership), marks the invite accepted; refuses expired/used tokens (`AccountError('invite-invalid')`); password ≥ 10 chars (`'password-weak'`).
  - `bootstrapAdmin(email: string): { token: string } | null` — when no admin exists, an admin invite for `email`; null otherwise.
  - `checkPassword(email: string, password: string): Promise<User>` — throws `'locked'` after 5 failures in 15 min (failure rows in `login_attempts`, cleared on success), `'bad-credentials'` for wrong email or password (same message, same timing: hash a dummy when the email is unknown), `'disabled'`.
  - `createSession(userId: string, meta: { ip: string; userAgent: string; totpVerified: boolean }): string` (returns the raw id) ; `session(rawId: string): SessionView | null` (slides `expires_at` to now+30 d when older than 1 h; null when expired or user disabled); `markTotpVerified(rawId)`; `endSession(rawId)`; `endAllSessions(userId)`.
  - `beginTotp(userId): { secret: string; uri: string }` (stores the sealed secret as *pending* in a new column `users.totp_pending_enc`, added by a v2 migration), `confirmTotp(userId, code): void`, `disableTotp(userId, password, code): Promise<void>`, `verifyUserTotp(userId, code): boolean` (updates `totp_last_step`).
  - `setPassword(userId, current, next): Promise<void>` (ends the user's other sessions), `setDisabled(userId, disabled: boolean)` (disabling ends all sessions), `resetTotp(userId)` (admin), `listUsers(): UserView[]`.
  - Types (in `packages/shared/src/platform.ts`, zod + inferred): `WorkspaceRole = 'admin'|'member'|'viewer'`, `User { id, email, name, isAdmin, disabled, totpEnabled }`, `SessionView { userId, user: User, totpVerified, expiresAt }`. `AccountError(code)` extends `WorkspaceError` with status 400/401/403/423 per code.

- [ ] **Step 1: Failing tests** — `invite then accept creates the user and the membership`; `an invite works once`; `an expired invite is refused` (inject `now`); `bootstrapAdmin only while no admin exists`; `wrong password and unknown email give the same error`; `sixth attempt within 15 min is locked, and allowed again after 15 min`; `session slides and expires after 30 days`; `disabling a user kills its sessions`; `changing the password ends the other sessions only`; `TOTP enrol: begin → confirm with the current code → verifyUserTotp refuses the same code twice`; `disableTotp needs password and a valid code`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `accounts.ts` (+ schema v2 migration adding `users.totp_pending_enc`; shared types file exported from `packages/shared/src/index.ts`).
- [ ] **Step 4: Run** → PASS; typecheck.
- [ ] **Step 5: Commit** — `feat(platform): users, invites, sessions, TOTP and lockout (spec §9)`.

### Task 3: Workspaces, memberships and the audit log

**Files:**
- Create: `packages/core/src/platform/workspaces.ts`, `packages/core/src/platform/audit.ts`
- Test: `packages/core/test/platform-workspaces.test.ts`, `packages/core/test/platform-audit.test.ts`

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces:
  - `class Workspaces(db, dataDir, now)`: `create(name: string, createdBy: string): WorkspaceView` (also creates `dataDir/workspaces/<id>/`), `rename(id, name)`, `get(id)`, `list(): WorkspaceView[]`, `listFor(user: User): Array<WorkspaceView & { role: WorkspaceRole | 'server-admin' }>` (server admins see all, as `'server-admin'` where they are not members), `members(id): MemberView[]`, `setMember(id, userId, role)`, `removeMember(id, userId)`, `roleOf(user: User, id): WorkspaceRole | 'server-admin' | null`, `folderOf(id): string`. Removing or demoting the **last workspace admin** throws `'last-admin'` unless the caller is a server admin **(plan call)**. No workspace deletion in phase 1 **(plan call: deletion with S3 data comes with phase 3)**.
  - `class AuditLog(db, now)`: `append(e: AuditEntryInput): void`; `query(f: { workspaceId?: string | null /* null = server-wide only */; actorId?: string; action?: string; target?: string; from?: number; to?: number; before?: number /* id cursor */; limit?: number /* ≤ 500, default 100 */ }): { entries: AuditEntry[]; nextBefore: number | null }`; `toCsv(entries: AuditEntry[]): string` (RFC 4180 quoting, header `at,actor,workspace,action,target,details,ip,client,cost_usd`, ISO times); `purge(olderThanDays: number): number`. `AuditEntryInput`/`AuditEntry` types in `packages/shared/src/platform.ts`; `action` is a dotted string (`auth.login`, `auth.login_failed`, `workspace.member_set`, `core.request`…).
  - `retentionDays(db): number` / `setRetentionDays(db, n)` in `server_settings` (default 365, min 30) — spec §13.

- [ ] **Step 1: Failing tests** — workspaces: `create makes the folder`; `listFor: a member sees only their workspaces, a server admin sees all`; `roleOf returns null for strangers`; `the last workspace admin cannot be removed or demoted by a workspace admin`; `a server admin can`. Audit: `append then query by workspace, actor and time range`; `cursor paging returns older pages without overlap`; `CSV quotes commas, quotes and newlines`; `purge removes only entries older than N days`; `the module has no update or delete besides purge` (assert the class's own method names equal `['append','query','toCsv','purge']`).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; typecheck.
- [ ] **Step 5: Commit** — `feat(platform): workspaces, roles and the append-only audit log (spec §8, §13)`.

### Task 4: Platform HTTP app — auth and account routes

**Files:**
- Create: `packages/core/src/platform/app.ts`, `packages/core/src/platform/auth-routes.ts`, `packages/core/src/platform/guards.ts`
- Modify: `packages/shared/src/i18n/en.ts`, `it.ts` (new `platform` section), `packages/shared/src/platform.ts` (request/response schemas)
- Test: `packages/core/test/platform-auth.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces:
  - `buildPlatformApp(deps: PlatformDeps): Promise<FastifyInstance>` with `PlatformDeps = { dataDir: string; secretKey: Buffer; origin?: string; insecureCookies?: boolean; now?: () => number; webDir?: string; workspaceHost?: WorkspaceHost /* Task 7; absent: /api/w/* answers 503 */ }`. Decorates requests with `req.platform: { session: SessionView | null }` from the `ms_session` cookie.
  - `guards.ts`: `requireUser(req): SessionView` (401 `signed-out`), `requireTotpIfNeeded(req)` (403 `2fa-required` when the server requires 2FA and the user has none; 403 `2fa-pending` when the user has TOTP and this session is not yet verified), `requireServerAdmin(req)`, `originCheck` hook (Global Constraints), `rateLimit(key: string, max: number, windowMs: number)` in-memory (login: 10/min per IP **(plan call)**).
  - Routes (JSON; errors `{ code, error }`):
    - `POST /api/auth/login {email,password}` → `{ next: 'done' | 'totp' }`; sets the cookie; with TOTP the session starts unverified.
    - `POST /api/auth/totp {code}` → verifies the session.
    - `POST /api/auth/logout`.
    - `GET /api/auth/me` → `{ user, workspaces: listFor(user), mustEnrollTotp: boolean, totpPending: boolean }` (`401` when signed out).
    - `GET /api/auth/invite/:token` → `{ email, workspaceName|null }` (404 when invalid); `POST /api/auth/invite/:token {name,password}` → signs in.
    - `PUT /api/account/password {current,next}`; `POST /api/account/totp/begin` → `{ secret, uri }`; `POST /api/account/totp/confirm {code}`; `POST /api/account/totp/disable {password,code}`; `PUT /api/account/profile {name}`.
    - `server_settings.require_totp` (bool, default false) read by `requireTotpIfNeeded`.
    - `requireUser` + `requireTotpIfNeeded` run as a hook on every `/api/w/*` and `/api/admin/*` path from this task on (before any route exists there, so the Review Focus 5 test can already see the 403s).
  - Audit: `auth.login`, `auth.login_failed` (email in `target`, never the password), `auth.locked`, `auth.logout`, `auth.totp_enabled`, `auth.totp_disabled`, `account.password_changed`, `invite.accepted`.

- [ ] **Step 1: Failing tests** (via `app.inject`, temp data dir, `insecureCookies: true`) — `login sets an HttpOnly cookie and /me answers`; `wrong password → 401 bad-credentials and an auth.login_failed audit entry without the password`; `TOTP user: login → next totp; /me says totpPending and workspace routes answer 403 2fa-pending; /api/auth/totp verifies`; `require_totp on: a user without TOTP can enrol and sign out but /api/w/... and /api/admin/... answer 403 2fa-required` *(Review Focus 5)*; `cross-origin POST is refused 403 even with a valid cookie`; `11th login attempt in a minute from one IP → 429`; `invite link: GET shows the email, POST creates the user and signs in`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** (cookie parsing/serialising inline; no `@fastify/cookie` dependency).
- [ ] **Step 4: Run** → PASS; typecheck; `pnpm -s check:i18n`.
- [ ] **Step 5: Commit** — `feat(platform): sign-in, TOTP, invites and account routes (spec §9)`.

### Task 5: Admin and workspace-admin routes, audit routes

**Files:**
- Create: `packages/core/src/platform/admin-routes.ts`
- Modify: i18n catalogs, `packages/shared/src/platform.ts`
- Test: `packages/core/test/platform-admin.test.ts`

**Interfaces:**
- Consumes: Tasks 2–4.
- Produces routes:
  - Server admin (`requireServerAdmin`): `GET /api/admin/users`; `POST /api/admin/invites {email,isAdmin?,workspaceId?,role?}` → `{ link }` (link = `<origin>/invite/<token>`); `PUT /api/admin/users/:id {disabled?, isAdmin?}` (an admin cannot remove their own admin flag or disable themselves **(plan call)**); `POST /api/admin/users/:id/reset-totp`; `GET/POST /api/admin/workspaces`, `PUT /api/admin/workspaces/:id {name}`; `GET/PUT /api/admin/settings {requireTotp, auditRetentionDays}`; `GET /api/admin/audit` (all, filters as `AuditLog.query`) and `GET /api/admin/audit.csv`.
  - Workspace admin or server admin: `GET /api/w/:id/members`, `PUT /api/w/:id/members/:userId {role}`, `DELETE /api/w/:id/members/:userId`, `POST /api/w/:id/invites {email, role}` → `{ link }`, `GET /api/w/:id/audit` (+ `.csv`), scoped to that workspace.
  - These `/api/w/:id/*` platform routes are matched **before** the forwarder (Task 7) and are not forwarded.
  - Audit actions: `admin.invite_created`, `admin.user_updated`, `admin.totp_reset`, `admin.settings_changed`, `workspace.created`, `workspace.renamed`, `workspace.member_set`, `workspace.member_removed`, `audit.exported`.

- [ ] **Step 1: Failing tests** — `a member gets 403 on /api/admin/*`; `a workspace admin manages members of their workspace only (other workspace → 404)`; `a workspace admin cannot remove the last admin (409 last-admin)`; `a viewer gets 403 on members`; `workspace audit shows only that workspace; server audit shows everything`; `audit.csv answers text/csv with a Content-Disposition filename` and records `audit.exported`; `retention below 30 days is refused`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; typecheck; i18n check.
- [ ] **Step 5: Commit** — `feat(platform): admin, members and audit routes (spec §9, §13)`.

### Task 6: Core opt-ins for running behind the platform

**Files:**
- Modify: `packages/core/src/server/app.ts` (deps + loopback/ui-token hook), `packages/core/src/server/creative-routes.ts:1493,1535`, `packages/core/src/server/voices-routes.ts:16`, `packages/core/src/server/fonts-routes.ts:27`, and every other place that builds an `/api/…` URL returned to the client (grep `['\`]/api/` in `packages/core/src`)
- Test: `packages/core/test/platform-core-optins.test.ts`

**Interfaces:**
- Produces two new optional `BuildServerDeps` fields:
  - `trustedFront?: { publicApiBase: string; actor: (req: FastifyRequest) => PlatformActor | null }` — when set: the loopback Host/Origin check and the UI-token check are skipped (the platform did authentication), and every URL the core puts in a response uses `publicApiBase` (e.g. `/api/w/<id>`) instead of `/api`. Default (absent): today's behaviour, byte for byte.
  - `PlatformActor = { userId: string; label: string; role: WorkspaceRole | 'server-admin' }` (shared type) — read later by audit-producing services (phase 4); in this phase only exposed.
- Helper `apiUrl(base: string, path: string): string` in `server/api-base.ts`, used at every URL site.

- [ ] **Step 1: Failing tests** — `without trustedFront a non-loopback Host is still refused` (existing behaviour pinned); `with trustedFront a non-loopback Host and no UI token are accepted`; `with publicApiBase '/api/w/X' the storyboard and pin-frame URLs in the creative responses start with /api/w/X/` *(Review Focus 3; build a minimal project with the existing test fixtures used by the storyboard route tests)*; `voice and font preview URLs carry the base`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** the deps and replace each URL site with `apiUrl`.
- [ ] **Step 4: Run** the new test **and** the existing suites that cover those routes (`pnpm vitest run packages/core/test -t "storyboard|pin frame|voice|fonts"`) → PASS; typecheck.
- [ ] **Step 5: Commit** — `feat(core): trustedFront opt-in and configurable public API base`.

### Task 7: Workspace host — one core per workspace, forwarding HTTP and WebSocket

**Files:**
- Create: `packages/core/src/platform/workspace-host.ts`
- Modify: `packages/core/src/platform/app.ts` (mount the forwarder)
- Test: `packages/core/test/platform-workspace-host.test.ts`

**Interfaces:**
- Consumes: Tasks 3, 4, 6; `buildServer` and `BuildServerDeps` from `server/app.ts`.
- Produces `class WorkspaceHost(opts: { dataDir: string; baseDeps: Omit<BuildServerDeps, 'appConfig' | 'uiToken' | 'trustedFront' | 'configDir'>; build?: typeof buildServer })`:
  - `setPlatformPort(port: number): void` — called by Task 9 right after `listen`.
  - `get(workspaceId: string): Promise<FastifyInstance>` — builds once per id (concurrent callers share one promise — *Review Focus 2*), with `appConfig = new AppConfigStore(<dataDir>/workspaces/<id>/.config)` pre-set to `workspacePath = <dataDir>/workspaces/<id>/projects`, `configDir` = that `.config`, `uiToken: null`, `trustedFront: { publicApiBase: '/api/w/<id>', actor }`, and `vault: new DisabledVault()` (keys come in phase 2: reading returns none, writing answers 503 `keys-next-phase`) **(plan call)**; then `await app.ready()`.
  - `forward(workspaceId: string, req: IncomingMessage, res: ServerResponse): Promise<void>` — rewrites `req.url` from `/api/w/<id>/…` to `/api/…` and calls the instance's `routing(req, res)`.
  - `upgrade(workspaceId: string, req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>` — rewrites the URL and emits `upgrade` on the instance's `server`.
  - `closeSocketsOf(userId: string, workspaceId?: string): void` — closes the events sockets of a user (all workspaces or one); `close(): Promise<void>` closes every instance.
  - The platform passes the actor with a request-scoped `WeakMap<IncomingMessage, PlatformActor>` (never a header a client could set).
  - Platform wiring: `/api/w/:id/*` (not matched by Task 5's routes) → session + TOTP guards → `roleOf` (null → 404) → route policy (Task 8; until then every role passes) → `forward`. The events WebSocket `/api/w/:id/events` is authenticated from the cookie on upgrade. Membership removal and user disabling call `closeSocketsOf` *(Review Focus 1)*.
  - `BuildServerDeps` shared across instances: `git`, `runner`, `doctor`, `render`, `media`, `sandbox`, `mcpCommand` — passed once from the platform's start (Task 9).
  - **Agent bridge per instance.** Instances do not listen on a port, and the `studio` MCP server posts to `MOTION_STUDIO_BRIDGE_URL + '/api/bridge/<tool>'` (`packages/mcp-studio/src/server.mjs`). Each instance gets its **own** `AgentBridge` whose origin is `http://127.0.0.1:<platformPort>/w/<id>`. The platform serves `POST /w/:id/api/bridge/:tool` **only when the remote address is loopback**, without session checks (the bridge's per-job token is checked inside the instance), rewriting the URL to `/api/bridge/:tool` and forwarding. `WorkspaceHost` needs `platformPort` (set once the platform listens, before any instance is built).

- [ ] **Step 1: Failing tests** (two workspaces, fake runner, no render engine) — `a project created in workspace A is not listed in workspace B`; `a stranger gets 404 on /api/w/<A>/projects`; `two concurrent first requests build one instance` (count calls of an injected `build`); `the events WebSocket of A receives A's job updates and not B's`; `removing a member closes their open events socket and their next request answers 404` *(Review Focus 1)*; `a non-UUID workspace id answers 404`; `a bridge call from loopback reaches the instance's bridge route, the same call with a non-loopback remote address answers 404` (inject with `remoteAddress`); `setting a provider key answers 503 keys-next-phase`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; typecheck.
- [ ] **Step 5: Commit** — `feat(platform): one core per workspace behind the platform (spec §6 A, §21.1)`.

### Task 8: Route policy and request audit

**Files:**
- Create: `packages/core/src/platform/route-policy.ts`
- Modify: `packages/core/src/platform/workspace-host.ts` (collect the instance's routes with an `onRoute` hook), `packages/core/src/platform/app.ts`
- Test: `packages/core/test/platform-route-policy.test.ts`

**Interfaces:**
- Produces:
  - `type Need = 'viewer' | 'member' | 'workspace-admin' | 'server-admin' | 'blocked'`; `ROUTE_POLICY: Record<string /* 'METHOD /api/pattern' */, Need>`; `needFor(method: string, pattern: string): Need | undefined`; `allows(role: WorkspaceRole | 'server-admin', need: Need): boolean` (server-admin ⊃ workspace-admin(=admin) ⊃ member ⊃ viewer; `blocked` allows nobody).
  - Classification rules the table must follow (spec §9, §15):
    - `GET`/`HEAD` → `viewer`, except routes that start work or reveal secrets status beyond on/off.
    - Everything that creates, edits, generates, renders, exports, imports, deletes, talks to the agent or answers an approval → `member`.
    - Workspace settings and provider keys (`/api/settings/*` writes, `PUT /api/settings`) → `workspace-admin`.
    - Machine-level routes: Chrome/ffmpeg/Whisper installs, `/api/render-engine/*` writes, `/api/transcription/models/*` writes → `server-admin`.
    - `PUT /api/workspace` (choosing a folder), `/api/setup/*`, reveal/open-in-Finder routes, `/api/updates` → `blocked` (meaningless on a server).
    - `POST /api/bridge/:tool` → `blocked` on the `/api/w/:id/*` path (from browsers); the agent reaches it only through the loopback-only `/w/:id/api/bridge/:tool` route of Task 7.
  - The platform answers 403 `role` when `allows` is false and 403 `route-unclassified` when `needFor` is undefined *(Review Focus 4)*.
  - Request audit: every forwarded request whose method is not GET/HEAD appends `core.request` with `target` = route pattern, `details` = `{ method, status, params }` (no bodies), the actor, workspace, IP and client (`browser`/`desktop` from the user agent) — written after the response finishes.

- [ ] **Step 1: Failing tests** — `every route registered by a workspace instance is classified` (build one instance, collect routes, assert `needFor` defined for each — this test is the guard for future routes); `a viewer can list projects but POST creating a project answers 403 role`; `a member cannot change provider settings (403 role)`; `PUT /api/workspace answers 403 for a server admin too`; `an unclassified route answers 403 route-unclassified` (register a fake extra route through an injected `build`); `a POST that succeeds writes one core.request audit entry with the route pattern and status, without the body`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** the table (go through every `app.get/post/put/patch/delete` in `packages/core/src/server/*.ts` and `bridge/bridge-routes.ts`) and the checks.
- [ ] **Step 4: Run** → PASS; typecheck.
- [ ] **Step 5: Commit** — `feat(platform): role policy for every core route and request audit (spec §9, §13)`.

### Task 9: Platform server entry point

**Files:**
- Create: `packages/core/src/platform/main.ts`, `packages/core/src/platform/dev.ts`
- Modify: `packages/core/package.json` (scripts `platform:dev` → `tsx watch src/platform/dev.ts`), root `package.json` (script `platform:dev`), `CONTRIBUTING.md` (section "Running the platform server locally")
- Test: `packages/core/test/platform-main.test.ts`

**Interfaces:**
- Consumes: everything above; existing `createRenderEngine`, `ClaudeCodeRunner`, `Git`, `runDoctor`, `AgentBridge` wiring from `server/main.ts` (reuse its construction code by extracting the shared part into a function `createSharedCoreDeps(opts)` in `server/main.ts` used by both).
- Produces `startPlatformServer(opts: { dataDir: string; secretKey: string; port?: number /* 4400 */; host?: string /* '0.0.0.0' */; origin?: string; adminEmail?: string; webDir?: string; insecureCookies?: boolean }): Promise<{ url: string; close(): Promise<void> }>`:
  - env mapping in `dev.ts`: `DATA_DIR`, `SECRET_KEY`, `PORT`, `PLATFORM_ORIGIN`, `ADMIN_EMAIL`, `PLATFORM_INSECURE_COOKIES`.
  - on start: `bootstrapAdmin(adminEmail)` → logs `First admin invite: <origin>/invite/<token>` once; schedules the audit purge daily (and once at start) with `retentionDays`; serves the web build (`webDir`) with SPA fallback for non-`/api` paths.
  - after `listen`, `workspaceHost.setPlatformPort(port)`; the bridge path is loopback-only (Task 7).

- [ ] **Step 1: Failing test** — `starts on a free port with a temp data dir, logs the first admin invite once (not on the second start), /api/auth/me answers 401, and close() stops it`; `refuses to start with a SECRET_KEY that is not 32 bytes`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** (+ CONTRIBUTING section with the four env vars and `pnpm platform:dev`).
- [ ] **Step 4: Run** → PASS; typecheck; then the **whole core suite** (`pnpm vitest run --project @motion-studio/core`) to prove the single-user mode is unchanged.
- [ ] **Step 5: Commit** — `feat(platform): server entry point and local dev script`.

### Task 10: Web — workspace-aware API, sign-in, invite, 2FA, workspace switcher

**Files:**
- Create: `packages/web/src/platform/session.ts`, `packages/web/src/platform/SignIn.tsx`, `packages/web/src/platform/AcceptInvite.tsx`, `packages/web/src/platform/WorkspaceSwitcher.tsx`
- Modify: `packages/web/src/api.ts`, `packages/web/src/useServerEvents.ts`, `packages/web/src/usageLive.ts`, `packages/web/src/screens/CreativeCanvas.tsx`, `packages/web/src/screens/brand/VoicePicker.tsx`, `packages/web/src/components/ConsoleMessageBox.tsx`, `packages/web/src/components/commandLog.ts`, `packages/web/src/routes.ts`, `packages/web/src/App.tsx`, `packages/web/src/i18n.tsx`
- Test: `packages/web/test/platform-session.test.tsx`, `packages/web/test/platform-signin.test.tsx`

**Interfaces:**
- Consumes: Task 4 routes and shared types.
- Produces:
  - `apiBase(): string` in `api.ts` — `'/api'` in single-user mode; `'/api/w/<id>'` when the page path is `/w/<id>/…` (platform mode). Every hardcoded `/api/` in the files listed above goes through it; platform routes (`/api/auth`, `/api/admin`, `/api/account`) do not.
  - Platform mode detection: `GET /api/auth/me` answers (200 or 401 with `code: 'signed-out'`) → platform; 404 → single-user (today's UI, unchanged).
  - `useSession(): { me: MeResponse | null; loading: boolean; refresh(): void }`.
  - Screens: **Sign in** (email, password; then 6-digit code when `next: 'totp'`); **Accept invite** at `/invite/:token` (name, password ×2); **Enrol 2FA** forced when `mustEnrollTotp` (QR from `uri` drawn with an inline SVG QR encoder **(plan call: small vendored encoder, no dependency)**, code confirm); **Workspace switcher** in the top bar (lists `me.workspaces`, navigates to `/w/<id>/`); at `/` signed in → the last used workspace (localStorage) or the first.
  - The UI token logic (`uiToken.ts`) is skipped in platform mode.
  - A viewer sees a "Read only" badge in the top bar; the creation entry points (New project, New creative, Generate, chat composer send) are hidden for viewers **(plan call: full read-only pass across every screen is a phase-4 task together with locks)**.

- [ ] **Step 1: Failing tests** — `apiBase is /api outside /w/ and /api/w/<id> inside`; `api.listProjects calls /api/w/<id>/projects in platform mode`; `sign-in posts credentials, then shows the code step when next is totp`; `a 401 signed-out from any call shows the sign-in screen`; `the switcher lists the workspaces from /me and navigates`; `viewer: the New creative button is not rendered`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** (English + Italian strings).
- [ ] **Step 4: Run** → PASS; `pnpm --filter @motion-studio/web typecheck`; `pnpm -s check:i18n`; the existing web suite (`pnpm vitest run --project @motion-studio/web`) still passes in single-user mode.
- [ ] **Step 5: Commit** — `feat(web): platform mode — sign-in, invites, 2FA and workspace switcher`.

### Task 11: Web — Account, Workspace (members, audit) and Admin screens

**Files:**
- Create: `packages/web/src/platform/AccountScreen.tsx`, `packages/web/src/platform/WorkspaceAdminScreen.tsx`, `packages/web/src/platform/ServerAdminScreen.tsx`, `packages/web/src/platform/AuditTable.tsx`
- Modify: `packages/web/src/routes.ts`, `packages/web/src/App.tsx`, `packages/web/src/i18n.tsx`
- Test: `packages/web/test/platform-admin-screens.test.tsx`

**Interfaces:**
- Consumes: Tasks 4–5 routes.
- Produces routes and screens (spec §15, browser):
  - `/account`: name, password change, 2FA enable (QR) / disable.
  - `/w/<id>/settings/members` (workspace admin): members with role selector, remove, invite by email + role → shows the link to copy (no email sending in phase 1 **(plan call)**).
  - `/w/<id>/settings/audit` (workspace admin) and `/admin/audit` (server admin): `AuditTable` with filters (person, action, from/to), "Load more" (cursor), "Export CSV".
  - `/admin` (server admin): Users (invite, disable/enable, admin flag, reset 2FA), Workspaces (create, rename, members), Settings (require 2FA for everyone, audit retention days).
  - Menu entries shown only to the roles that can use them.

- [ ] **Step 1: Failing tests** — `invite from the members screen shows a copyable link`; `changing a role calls PUT members/:userId`; `the audit table pages with nextBefore and the CSV link carries the filters`; `the Admin entry is hidden for non-admins`; `require-2FA toggle saves`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** with the existing UI kit in `packages/web/src/ui` (no new design system).
- [ ] **Step 4: Run** → PASS; typecheck; i18n check.
- [ ] **Step 5: Commit** — `feat(web): account, members, audit and admin screens`.

### Task 12: Phase acceptance

**Files:**
- Modify: `docs/decisions-log.md` (one entry per "plan call" above, in Italian, in the log's existing format), `CONTRIBUTING.md` (if Task 9 left gaps)

- [ ] **Step 1:** Full suite: `pnpm test`, `pnpm typecheck`, `pnpm -s check:i18n` → all green.
- [ ] **Step 2:** Manual run: `DATA_DIR=$(mktemp -d) SECRET_KEY=$(openssl rand -hex 32) ADMIN_EMAIL=admin@example.test PLATFORM_INSECURE_COOKIES=1 pnpm platform:dev`, then with the web dev server: accept the printed invite, enable 2FA, create two workspaces, invite a member and a viewer (second browser profile), create a project in one workspace, check that the viewer cannot create and the other workspace does not see it, read both audits, export CSV.
- [ ] **Step 3:** Write the result of Step 2 in the task's review notes (what was checked, anything that failed).
- [ ] **Step 4: Commit** — `docs: decisions for server phase 1`.

---

## Known limits of this phase (handled later)

- Provider keys, budgets, transcription settings, codebase credentials: phase 2 (the `DisabledVault` answers 503).
- Files only on the server disk, no S3: phase 3. Do not deploy this phase for real work.
- The agent runs as today per instance (sandbox optional, user's `claude` login on the machine), no account pool, no global queue limits, no locks: phase 4.
- The live-preview composition server still listens on its own loopback port: fine for local runs, revisited with the deploy (phase 8).
- Desktop app and CLI keep their single-user mode until phase 6.
