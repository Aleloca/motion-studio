---
stubwise:
  project: motionstudio
  ticket: 1  # https://stubwise.thecove.it/#/p/MOST/tasks?task=MOST-1
---

# Server Phase 7 — Plugin for Local Claude Code — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** people with Claude Code on their own computer install the `motion-studio` plugin, sign in to the server, clone a project into a linked local folder, work on its creatives with local Claude, and send the result back. What they send becomes a normal version, checked by the server. From the plugin they also use the workspace's paid services, export, and the client review loop.

**Architecture:**
- **One sign-in, reused everywhere.** The plugin signs in with OAuth (authorization code, PKCE, loopback redirect). The person needs 2FA turned on and gives a fresh code. They get a long-lived API token (`ms_…`).
  - On the platform, that token is accepted as a sign-in on `/api/w/<id>/…`, on `GET /api/auth/me`, and on `/git/…`. Nowhere else.
  - So the plugin reuses the server's existing routes: exports and downloads, locks, review links, import, jobs, voices, fonts.
  - Plugin requests are audited with actor type `plugin` and client `plugin`.
- **Internal git.** `/git/<workspace>/<project>.git` serves a project over git's smart HTTP.
  - Fetch and clone (`git-upload-pack`) read the project's own repository on the server.
  - Pushes (`git-receive-pack`) land in a server-owned quarantine repository, whose objects borrow from the project's (`objects/info/alternates`). Only `refs/incoming/<uuid>` refs can be created there.
  - Nothing a client pushes ever reaches the project repository directly.
- **Sync turns a push into a version.** After pushing its commit, the plugin calls the core's `POST /api/projects/:slug/sync` with `{ base, commit, message }`. The server:
  1. refuses when its `HEAD` moved past `base`;
  2. reads the changed paths;
  3. refuses changes to anything it owns;
  4. checks locks and busy creatives;
  5. runs the agent turn's checks on every new composition;
  6. then writes a new version for each creative touched, as a direct save does: origin `local`, commit attributed to the person.

  The plugin then fetches the server's new `HEAD`.
- **The plugin** is a new package, `packages/mcp`, bundled with esbuild into `plugin/server/motion-studio-mcp.mjs`. The repository is the marketplace, as in Prototyper.
  - The local copy keeps its git in `.motion-studio/git`; the person's own `.git` is never touched.
  - The link to the server is in `.motion-studio.json`.
  - Login, credentials and sync logic are ported from `~/git/prototyper/packages/mcp/src/` (`login.ts`, `config.ts`, `client.ts`, `git.ts`).

**Tech Stack:**
- TypeScript, Node ≥ 22.13, Fastify 5, React 19, Vitest.
- New dependencies, only in `packages/mcp`:
  - `@modelcontextprotocol/sdk` (as Prototyper's);
  - `esbuild` as a dev dependency.
- `git` ≥ 2.38 on the server (already in the Docker image plan) and on the person's computer (needed for `merge-tree --write-tree`).

**Spec:** `docs/superpowers/specs/2026-12-10-server-workspaces-design.md`. This plan covers phase 7 of §21 and these parts of the spec:
- **§15, «Claude Code locale (plugin)».** Covered in full:
  - login;
  - projects: `list_projects`, `clone_project`, `pull`, `push`, `import_project`;
  - work: `lock`/`unlock`, `validate`, local preview, `export`;
  - services with `confirm: true`;
  - clients: `share_with_client`, `check_feedback`, `reply`;
  - the skill and the three commands.
- **§11.** The plugin takes and releases locks; a push to a creative locked by someone else is refused.
- **§13.** Every plugin call is audited, and the audit screen states that limit.
- **§9.** A viewer cannot work from the plugin.
- **§8.** New tables `api_tokens` and `oauth_codes`.
- **§15 Browser, Account.** The list of connected computers, each revocable.

The Prototyper sources these modules are adapted from are in `~/git/prototyper`:
- `apps/server/src/routes/oauth.ts`
- `apps/server/src/routes/git.ts`
- `apps/server/src/git.ts`
- `packages/mcp/src/*.ts`
- `plugin/`
- `.claude-plugin/marketplace.json`

Read them before Tasks 1, 3, 8 and 9.

## Global Constraints

- **Login.** OAuth with PKCE (`S256`) and a loopback redirect. Allowed redirects: `http:`, host `127.0.0.1`, `localhost` or `[::1]`, an explicit port, path `/callback`, no userinfo.
  - The person must have 2FA on and enter a fresh TOTP code (it must not reuse the last step).
  - The code lives 60 s and is used once.
  - The token lives 90 days and has the format `ms_<randomToken()>`. Only its `sha256` is stored.
- **Credentials file.** `~/.config/motion-studio/credentials.json` (`XDG_CONFIG_HOME` honoured), mode `0600`, folder `0700`. One entry per server, plus `default`.
- **Token validity.** A token is valid only while all of these hold:
  - it is not revoked and not expired;
  - its user is not disabled;
  - its user still has TOTP enabled.

  Anything else is `401 plugin-signed-out`.
- **Viewers cannot use the plugin.** A token used on a workspace where its user's role is `viewer` gets `403 plugin-viewer` (spec §9, «Collegare un Claude Code locale»: viewer —).
- **No server-admin reach.** Plugin requests never reach `/api/admin/*` or account-changing routes. On a workspace, a plugin request's policy role is the membership role. A server admin who is not a member gets `workspace-admin`, never `server-admin`.
- **Tokens never written down.** A token never goes into a command line, a URL, a git config file or a log. Git receives it through `GIT_CONFIG_COUNT`/`http.extraHeader` environment variables, as Prototyper does.
- **Folders.**
  - Local link file: `.motion-studio.json`.
  - Local private git: `.motion-studio/git`, with `.motion-studio/.gitignore` = `*`.
  - Sync base ref: `refs/motion-studio/base`.
  - Pushed refs: `refs/incoming/<uuid v4>`.
- **A push is a version** (spec §15, my call).
  - Commit author: the person (name, email). Version `origin: 'local'`, `author` = the person's name, `request` = the push message.
  - Same validator as the agent's: `checkTargets`, then `writeNormalized`, then `CreativeTurnService.finishCompositions`.
  - One problem anywhere means nothing is applied.
- **Paths a push may change.** Everything else is a problem: «`<path>` is managed by Motion Studio: change it from the app».
  - `creatives/<c>/outputs/v<N+1>/compositions/<format>/**`, where `N` is the creative's latest version and `<format>` a primary format of its brief;
  - `creatives/<c>/work/**`, except `work/editor/**` and `work/tmp/**`;
  - `brand/brand-kit.json` (must parse with `brandKitSchema`);
  - `brand/guidelines.md`.
- **Locks.** Each creative scope a push touches, plus `@project` when it changes `brand/`, is checked with `CreativeLocks.check` for the person. Free: taken. Someone else's: `423 locked`.
  - The plugin's `lock` tool sends a heartbeat every 30 s while it holds a lock; `active` is true when a tool ran in the last 10 min.
  - A successful push releases the locks of the creatives it versioned.
  - A Claude Code session that closes stops the heartbeats, and the lock expires after `LOCK_EXPIRY_MS` (2 min).
- **Paid services.** The tool first answers with the estimate and asks for `confirm: true`. Only then does the server run the call, without its approval card. The workspace budget gate still applies.
- **Language.**
  - Plugin tool texts, the skill and the commands: English (the model reads them).
  - Server messages: `t()` with en and it.
  - Web copy: en and it, `pnpm check:i18n` green.
- **Decisions log.** Entries continue from **2178**.
- **Push and merge.** Push to origin only on the user's request.

## Review Focus

1. **The server moved on.** A colleague's push or a server agent's version landed after the clone. `push` must answer «someone else changed the project: run pull, check, push again» (409 `sync-behind`), and the local files must stay exactly as they were. Pinned in Task 4 (server) and Task 9 (plugin).
2. **The token stops being valid mid-session.** It can be revoked from Account, the user disabled, or 2FA turned off. Every API and git call must then fail with «sign in again (the `login` tool)», never with a raw 401 body or a git credential prompt. Pinned in Task 2 (server) and Task 8 (plugin).
3. **A push that touches what the server owns, or carries a bad composition.** Examples: `versions.json`, an older `outputs/vK`, `.studio/`, a composition that fails the contract. The answer lists every problem, and no version, file or commit is left behind on the server. Pinned in Task 4.
4. **A pull that conflicts with local edits.** The same `composition.json` was changed on both sides. Conflict markers are written, and the files are listed. `push` then refuses while any listed file still contains `<<<<<<<`/`>>>>>>>` lines. Pinned in Task 9.
5. **A Claude Code session closed while holding a lock.** The creative must not stay blocked. Heartbeats stop, the lock expires after 2 min, and a colleague can take it. Pinned in Task 9, with a fake clock on the lock side and a stopped heartbeat timer on the plugin side.

---

### Task 1: Plugin tokens and OAuth on the server

**Files:**
- Modify: `packages/core/src/platform/db.ts` (`SCHEMA_VERSION` 9; migration 9)
- Create: `packages/core/src/platform/plugin-tokens.ts`
- Create: `packages/core/src/platform/oauth-routes.ts`
- Modify: `packages/core/src/platform/auth-routes.ts` (`PlatformContext.pluginTokens`; token list and revoke routes)
- Modify: `packages/core/src/platform/app.ts` (construct `PluginTokens`, register `registerOAuthRoutes`)
- Modify: `packages/shared/src/platform.ts` (schemas below)
- Modify: `packages/core/src/i18n` messages (en, it) for the new errors
- Test: `packages/core/test/platform-plugin-tokens.test.ts`, `packages/core/test/platform-oauth.test.ts`

**Interfaces:**
- Produces, in `@motion-studio/shared`:
  - `pluginTokenViewSchema` = `{ id, name, createdAt, expiresAt, lastUsedAt: number | null }`
  - `oauthAuthorizeRequestSchema` = strict `{ redirectUri: string ≤200, codeChallenge: /^[\w-]{43}$/, state: string ≤200, clientName: string 1–100 trimmed, code: /^\d{6}$/ }`
  - `oauthAuthorizeResponseSchema` = `{ redirect: string }`
- Produces, in `plugin-tokens.ts`:
  - `export const PLUGIN_TOKEN_DAYS = 90; export const OAUTH_CODE_SECONDS = 60;`
  - `export function isLoopbackRedirect(uri: string): boolean`
  - `export class PluginTokens { constructor(store: PlatformDb, now: () => number) }`, with these methods:
    - `createCode(input: { userId; codeChallenge; redirectUri; clientName }): string` (returns the raw code)
    - `exchange(input: { code; codeVerifier; redirectUri }): { token: string; user: User; expiresAt: number } | null` (single use; checks PKCE; checks user enabled with TOTP)
    - `verify(raw: string): { tokenId: string; tokenName: string; user: User } | null` (updates `last_used_at` at most once a minute)
    - `list(userId): PluginTokenView[]` (not revoked, not expired)
    - `revoke(userId, id): boolean`
    - `revokeAllOf(userId): number`
- Produces, in `auth-routes.ts`: `PlatformContext.pluginTokens: PluginTokens`.

Migration 9:

```sql
CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  last_used_at INTEGER, revoked_at INTEGER
);
CREATE INDEX api_tokens_user ON api_tokens(user_id);
CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), code_challenge TEXT NOT NULL,
  redirect_uri TEXT NOT NULL, client_name TEXT NOT NULL, expires_at INTEGER NOT NULL
);
```

Routes:

| Route | Who | Behaviour |
|---|---|---|
| `GET /oauth/authorize?…` | anyone | 302 to `/#/connect?<same query string>` (the consent screen, Task 7) |
| `POST /api/auth/oauth/authorize` | full session, same-origin (`originCheck`) | rate limit 20/min per user; `isLoopbackRedirect` else 400 `invalid-redirect`; user without TOTP: 403 `totp-required`; code via `accounts.verifyUserTotp` (fresh step) else 400 `bad-totp` + audit `plugin.mfa_failed`; then `createCode`, audit `plugin.authorized` `{ client }`; answers `{ redirect: <redirectUri>?code=…&state=… }` |
| `POST /oauth/token` | no session | JSON `{ grant_type: 'authorization_code', code, code_verifier (43–128), redirect_uri }`; rate limit 20/min per IP; failure: 400 `{ error: 'invalid_grant' }`; success: `{ access_token, token_type: 'Bearer', expires_in: 7776000, user: { email, name } }`, audit `plugin.token.issued` `{ client }` |
| `GET /api/auth/plugin-tokens` | full session | `PluginTokenView[]` of the signed-in user |
| `DELETE /api/auth/plugin-tokens/:id` | full session, same-origin | 204; audit `plugin.token.revoked`; unknown or another user's id: 404 |

When an admin disables a user, `revokeAllOf(user)` is called, next to the existing `endAllSessions`.

- [ ] **Step 1: Write the failing tests.**

  In `platform-plugin-tokens.test.ts`:
  - `isLoopbackRedirect`:
    - accepts `http://127.0.0.1:5123/callback`, `http://localhost:9/callback`, `http://[::1]:7/callback`;
    - refuses `https://127.0.0.1:5/callback`, `http://127.0.0.1/callback` (no port), `http://127.0.0.1:5/other`, `http://u:p@127.0.0.1:5/callback`, `http://evil.com:5/callback`.
  - `exchange`:
    - returns a token matching `/^ms_[A-Za-z0-9_-]{43}$/`;
    - a second `exchange` of the same code returns null;
    - a wrong verifier returns null;
    - a different `redirectUri` returns null;
    - a code older than 60 s (fake clock) returns null.
  - `verify`:
    - returns the user for a fresh token;
    - returns null after `revoke`, after 90 days + 1 ms, after the user is disabled, and after TOTP is reset;
    - stores only `sha256(token)` (`SELECT token_hash` never equals the token).
  - `list` hides revoked and expired tokens.

  In `platform-oauth.test.ts`, through `buildPlatformApp` (as `platform-auth.test.ts` does):
  - `GET /oauth/authorize?a=1` gives 302 with `location: /#/connect?a=1`.
  - authorize without TOTP gives 403 `totp-required`;
  - authorize with a wrong code gives 400, plus an audit row `plugin.mfa_failed`;
  - authorize with a code whose step was already used gives 400;
  - the full flow (authorize, then `/oauth/token` with the right verifier) gives `token_type: 'Bearer'` and `expires_in: 7776000`, with audit rows `plugin.authorized` and `plugin.token.issued`;
  - `GET /api/auth/plugin-tokens` lists it by name;
  - `DELETE` removes it, and another user's token id gives 404;
  - a cross-origin `POST /api/auth/oauth/authorize` gives 403.

- [ ] **Step 2: Run them and see them fail.** Run `pnpm vitest run --project @motion-studio/core test/platform-plugin-tokens.test.ts test/platform-oauth.test.ts`. They fail: the module is missing.

- [ ] **Step 3: Write the code.** Implement migration 9, `PluginTokens`, `registerOAuthRoutes(app, ctx)` and the two account routes. Then the i18n messages (en/it), the shared schemas, and the `revokeAllOf` call where users are disabled.

- [ ] **Step 4: Run them and see them pass.** Same command, plus `pnpm vitest run --project @motion-studio/core test/platform-db.test.ts test/platform-auth.test.ts`. Expected: all pass.

- [ ] **Step 5: Commit.** `feat(platform): plugin tokens and OAuth login with PKCE and a fresh 2FA code`

---

### Task 2: The plugin token as a sign-in on workspace routes

**Files:**
- Modify: `packages/core/src/platform/guards.ts` (`PlatformRequestState.plugin`, `requirePluginOrSession` helpers)
- Modify: `packages/core/src/platform/app.ts` (onRequest: Bearer; forwarded handler; audits)
- Modify: `packages/core/src/platform/audit.ts` (`clientOf` gains `'plugin'`)
- Modify: `packages/shared/src/platform.ts` (`platformActorSchema` gains optional `via: z.literal('plugin')`)
- Modify: `packages/core/src/platform/workspaces.ts` or wherever `workspaceActor` lives (role rules below)
- Test: `packages/core/test/platform-plugin-auth.test.ts`

**Interfaces:**
- Consumes: `PluginTokens.verify` (Task 1).
- Produces:
  - `PlatformRequestState.plugin: { tokenId: string; tokenName: string } | null`;
  - `PlatformActor.via?: 'plugin'`, set on every actor built for a plugin request;
  - `clientOf(userAgent, plugin?: boolean): 'browser' | 'desktop' | 'plugin'`.

Rules:
- An `Authorization: Bearer ms_…` header is read in the same `onRequest` hook as the cookie.
  - If valid, `req.platform` gets a `SessionView` built from the token's user (`totpVerified: true`) and `plugin` set.
  - If invalid, it is `401 { code: 'plugin-signed-out', error: t().platform.pluginSignedOut }`. Message: «The Claude Code sign-in is no longer valid (revoked, expired, or 2FA turned off). Sign in again with the `login` tool.»
- A plugin request is allowed on:
  - `/api/w/*` (platform workspace routes and forwarded core routes);
  - `GET /api/auth/me`;
  - `/git/*` (Task 3).

  Anywhere else it gets `403 plugin-not-allowed`. That covers `/api/admin/*`, the rest of `/api/auth/*`, the plugin-token routes and `/oauth/*`.
- The forwarded handler and the guarded scope's hook apply the role rules to plugin requests:
  - membership role `viewer`: `403 plugin-viewer` («Read-only members cannot work from Claude Code.»);
  - `host.policyRoles` gets the membership role;
  - a server admin who is not a member gets `workspace-admin`.
- WebSocket upgrades ignore the Bearer header: cookie only, as today.
- Audit for plugin requests:
  - `core.request` and `export.downloaded` rows get `actorType: 'plugin'`, `actorLabel: '<email> · <tokenName>'`, `client: 'plugin'`;
  - the platform's own workspace routes that build an audit row with `clientOf` pass the plugin flag.
- A request that carries both a cookie and a Bearer header: the Bearer wins.

- [ ] **Step 1: Write the failing tests** in `platform-plugin-auth.test.ts`. Use a platform app with a workspace host (reuse the setup of `platform-lock-routes.test.ts` or `platform-import.test.ts`), a member, a viewer and a server admin, each with a token issued through `PluginTokens` (TOTP enabled).
  - The member's Bearer on `GET /api/w/<ws>/projects` gives 200. The resulting audit row for a `POST` (`/api/w/<ws>/locks`) has `actorType: 'plugin'`, `client: 'plugin'`, and an `actorLabel` that ends with ` · <token name>`.
  - The viewer's Bearer on `GET /api/w/<ws>/projects` gives 403 `plugin-viewer`.
  - The server admin who is not a member: `PUT /api/w/<ws>/settings` passes (workspace-admin), while `PUT /api/w/<ws>/settings/language` gives 403.
  - Plugin requests are refused with 403 `plugin-not-allowed` on `GET /api/admin/users`, `POST /api/auth/logout` and `GET /api/auth/plugin-tokens`.
  - `GET /api/auth/me` with the Bearer gives 200 with the workspaces.
  - A revoked token gives 401 `plugin-signed-out`, and so does a token whose user turned TOTP off.
  - `Authorization: Bearer garbage` gives 401 `plugin-signed-out`.
  - A cookie session together with a revoked Bearer gives 401, because the Bearer wins.

- [ ] **Step 2: Run them and see them fail.** Run `pnpm vitest run --project @motion-studio/core test/platform-plugin-auth.test.ts`.

- [ ] **Step 3: Write the code.** Implement the rules above. Keep `requireTotpIfNeeded` passing for plugin sessions, since `totpVerified` is true.

- [ ] **Step 4: Run the tests and make sure they pass.** Run the new file plus `test/platform-auth.test.ts test/platform-audit.test.ts test/platform-lock-routes.test.ts test/platform-downloads.test.ts`. Expected: all pass.

- [ ] **Step 5: Commit.** `feat(platform): the plugin token signs in on workspace routes, never as a viewer or a server admin`

---

### Task 3: The internal git: `/git/<ws>/<project>.git`

**Files:**
- Create: `packages/core/src/platform/git-gateway.ts`
- Create: `packages/core/src/platform/git-routes.ts`
- Modify: `packages/core/src/platform/workspace-host.ts` (`projectDirOf`)
- Modify: `packages/core/src/platform/app.ts` (register the routes when there is a host)
- Test: `packages/core/test/platform-git-gateway.test.ts`

**Interfaces:**
- Consumes: Task 2's Bearer state. Route registration happens outside the `/api/w` guarded scope, so this task authenticates by itself:
  - `Authorization: Bearer <token>`, or HTTP Basic with the token as the password;
  - the same viewer and role rules as Task 2.
- Produces:
  - `WorkspaceHost.projectDirOf(ws: string, slug: string): Promise<string>`. It builds the core if needed. It answers 404 when the project folder does not exist.
  - `export class GitGateway { constructor(dataDir: string, log: (line: string) => void) }`, with:
    - `incomingDir(ws, slug): string`, which is `<dataDir>/plugin-git/<ws>/<slug>.git`;
    - `ensureIncoming(ws, slug, projectDir): Promise<string>`: `git init --bare`; `objects/info/alternates` = `<projectDir>/.git/objects`; config `receive.fsckObjects true`, `receive.denyDeletes false`, `http.receivepack true`; the `pre-receive` hook below;
    - `static service(rest, query, method): 'git-upload-pack' | 'git-receive-pack' | undefined` (as Prototyper);
    - `serve(req, reply, o: { gitDir: string; rest: string; remoteUser: string }): Promise<void>`: `git http-backend` with `GIT_PROJECT_ROOT` = the parent of `gitDir` and `PATH_INFO` = `/<basename(gitDir)>/<rest>`. Streaming and CGI header parsing follow Prototyper's `GitRepos.serve`. The environment starts from the core's `hardenedGitEnv()`.
    - `deleteIncoming(ws, slug, ref): Promise<void>` (`update-ref -d`; ignores missing).
  - `PLUGIN_GIT_RATE = { max: 120, windowMs: 60_000 }`, keyed per token id.

The pre-receive hook:

```sh
#!/bin/sh
z=0000000000000000000000000000000000000000
while read old new ref; do
  case "$ref" in
    refs/incoming/*) ;;
    *) echo "Motion Studio: push to refs/incoming/<id> only (got $ref)" >&2; exit 1 ;;
  esac
  if [ "$old" != "$z" ]; then echo "Motion Studio: $ref already exists" >&2; exit 1; fi
done
```

Routes:
- `GET|POST /git/:ws/:repo/*`, with `:repo` = `<slug>.git` and `:ws` a UUID.
  - `git-upload-pack` is served from the project's own repository, `<projectDir>/.git`: `GIT_PROJECT_ROOT` is the workspace's `projects` folder and `PATH_INFO` is `/<slug>/.git/<rest>`. `core.assertSafe`-style checks from `git-safety.ts` run before serving.
  - `git-receive-pack` is served from `ensureIncoming(…)`.
  - Pack bodies are streamed, never buffered (the content-type parsers of Prototyper's `gitRoutes`).
- Unauthenticated: `401` with `WWW-Authenticate: Basic realm="Motion Studio"` and the body «Sign in with the Motion Studio plugin (the login tool).».
- Unknown workspace, project or service: 404.
- No `git` on the server: `503 git-unavailable`.
- Audit:
  - upload-pack `POST`: `source.fetch`;
  - receive-pack `POST`: `source.upload`;
  - both with `actorType: 'plugin'`, `target: <slug>`.

- [ ] **Step 1: Write the failing tests** in `platform-git-gateway.test.ts`. They run the real `git` binary against a platform app listening on a port, with a workspace holding a project committed by `Git`.
  - `git clone http://127.0.0.1:<port>/git/<ws>/<slug>.git`, with the token in `http.extraHeader` through `GIT_CONFIG_COUNT`, gets the project's `HEAD` commit.
  - Pushes:
    - `git push <url> HEAD:refs/incoming/<uuid>` succeeds;
    - `git push <url> HEAD:refs/heads/main` is refused, and stderr contains `refs/incoming/<id> only`;
    - pushing the same incoming ref twice is refused.
  - After the push, the project's own repository has no `refs/incoming/*` ref, and `git --git-dir <incoming> cat-file -e <sha>` succeeds.
  - A viewer's token gives 403. No token gives 401 with a `WWW-Authenticate` header. Basic auth with `x:<token>` works.
  - `GIT_TERMINAL_PROMPT=0` with a revoked token makes the clone exit non-zero, with no prompt.
  - Audit rows `source.fetch` and `source.upload` are written.

- [ ] **Step 2: Run them and see them fail.** Run `pnpm vitest run --project @motion-studio/core test/platform-git-gateway.test.ts`.

- [ ] **Step 3: Write the code** for `GitGateway`, `registerGitRoutes(app, ctx, { host, gateway })` and `WorkspaceHost.projectDirOf`.

- [ ] **Step 4: Run them and see them pass.** Same command. Expected: PASS.

- [ ] **Step 5: Commit.** `feat(platform): internal git over smart HTTP, pushes quarantined in refs/incoming`

---

### Task 4: Sync, so a push becomes a version

**Files:**
- Create: `packages/core/src/creatives/local-sync.ts`
- Create: `packages/core/src/server/sync-routes.ts`
- Modify: `packages/core/src/server/app.ts` (register; `ServerDeps.pluginSync?`)
- Modify: `packages/core/src/git.ts` (`commitAll` option `author?: { name: string; email: string }`, used instead of `IDENTITY`)
- Modify: `packages/core/src/platform/workspace-host.ts` (per-workspace `pluginSync` deps)
- Modify: `packages/core/src/platform/route-policy.ts` (`POST /api/projects/:slug/sync`: `'member'`)
- Modify: `packages/shared/src/creative.ts` (version `origin` enum gains `'local'`; `author?: string` ≤ 200)
- Test: `packages/core/test/local-sync.test.ts`, `packages/core/test/platform-plugin-sync.test.ts`

**Interfaces:**
- Consumes:
  - `GitGateway.incomingDir`/`deleteIncoming` (Task 3);
  - `CreativeLocks.check(ws, project, scope, actor)`;
  - `checkTargets`, `acceptedDurationsOf`, `writeNormalized` (`creatives/composition-contract.ts`, `composition-turn.ts`);
  - `CreativeTurnService.finishCompositions(…, { direct: true, … })`, used as `DirectEditService.save` uses it;
  - `brandKitSchema`.
- Produces:
  - `ServerDeps.pluginSync?: { incomingDir(slug: string): string; assertWritable(project: string, scopes: string[]): void; released(project: string, scopes: string[]): void; done(ref: string): Promise<void> }`. The host binds it per workspace; the actor comes from the request's `AsyncLocalStorage` scope.
  - `syncBodySchema` = strict `{ base: /^[0-9a-f]{40}$/, commit: /^[0-9a-f]{40}$/, ref: /^refs\/incoming\/[0-9a-f-]{36}$/, message: string 1–500, dryRun?: boolean }`.
  - Answer 200: `{ head: string; versions: Array<{ creative: string; version: number }>; changed: string[] }`. With `dryRun`, `head` is the current `HEAD` and nothing changes.
  - Errors, each `{ code, error }`:
    - 409 `sync-behind`: `base` is not `HEAD`;
    - 422 `sync-problems` with `problems: string[]`;
    - 423 `locked`;
    - 409 `sync-busy`: a turn or render of a touched creative is queued or running;
    - 404 `sync-commit-missing`: the commit is not in the incoming repository;
    - 400 `invalid-request`.

The steps under the project's integrity guard and each creative's `runLocked`:
1. `HEAD` equals `base`, else `sync-behind`.
2. List the changes with `git --git-dir <incoming> diff-tree -r --no-renames -z --raw <base> <commit>`. Then classify each path by the Global Constraints' allowed list. Every other path becomes a problem.
   - Problems: symlinks (mode `120000`), submodules (`160000`) and files over `COMPOSITION_MAX_BYTES`.
   - Limits: at most 20 000 changed paths and 2 GB in total.
   - A deletion inside `outputs/v<N+1>/` is meaningless, so it is ignored.
3. For each creative that has new compositions:
   - `N+1` must be the creative's latest version plus 1, else a problem «write the new version in outputs/v<latest+1>».
   - The formats must be primaries of the brief.
   - Copy the files into a staging folder under `<projectDir>/.studio/cache/sync/<uuid>/` (`git cat-file blob <commit>:<path>`).
   - Then run `checkTargets` on them, with the brief's duration and `acceptedDurationsOf(latest…)`.
   - Problems read `<creative>/<format>: <text>`.
4. `brand/brand-kit.json` must parse with `brandKitSchema`.
5. If there are any problems: remove the staging, answer 422, and change nothing.
6. `assertWritable(project, scopes)` (423), then the busy check (409). Unless `dryRun`, apply:
   - `work/**` and `brand/**` files are written in place (deletions applied).
   - Each versioned creative gets its compositions moved from staging into `outputs/v<n>/compositions/`. Then `writeNormalized`, then `finishCompositions(ref, store, { creative, targets: <formats>, carried, carriedComps, links }, presets, latest, n, label, locale, { direct: true })`, with the version recorded as `origin: 'local'`, `author: <person's name>`, `request: message`, `basedOn: latest.n`.
   - One commit: `git.commitAll(projectDir, 'Claude Code (<name>): <message>', { author: { name, email } })`.
   - Then `done(ref)` deletes the incoming ref, and `released(project, versioned scopes)` frees those locks.
   - Audit `source.sync` with `{ changed: <paths, at most 200>, versions }`.
7. Any failure after the first write: the creatives' new `outputs/v<n>/` folders are removed, and `git checkout -- <paths>` restores the written `work/` and `brand/` files. Then the error goes on.

- [ ] **Step 1: Write the failing tests.**

  In `local-sync.test.ts`, use a core app from `test/helpers/core-app.ts` with a creative at v1 (compositions format) and an incoming bare repository built by the test with `git` (alternates to the project):
  - A commit adding `creatives/<c>/outputs/v2/compositions/<fmt>/composition.json` (valid) gives 200 `versions: [{ creative, version: 2 }]`.
    - `versions.json` has v2 with `origin: 'local'`, `author: 'Ada'`, `request: 'tighter intro'`.
    - The project's last commit author is `Ada <ada@example.com>`.
    - The incoming ref is gone.
  - A composition that fails the contract gives 422 `sync-problems`, with a problem that starts with `<c>/<fmt>: `. There is no `outputs/v2`, no new commit, and the staging folder is removed.
  - Server-owned paths: a commit that also changes `creatives/<c>/versions.json`, `creatives/<c>/outputs/v1/manifest.json` and `.studio/settings.json` gives 422, with three problems naming those paths and «managed by Motion Studio».
  - Base no longer `HEAD`: if `HEAD` moved after `base`, the answer is 409 `sync-behind`.
  - `outputs/v3` when the latest is v1 gives 422 «outputs/v2».
  - A symlink in the commit gives a 422 problem.
  - `dryRun: true` on a valid commit gives 200 with the planned versions, and no change on disk or in git.
  - A turn of that creative queued gives 409 `sync-busy`.
  - `work/notes.md` changed alone gives 200 `versions: []`, and the file is in the new commit.
  - `brand/brand-kit.json` invalid gives 422.

  In `platform-plugin-sync.test.ts`, through the platform with Task 3's real git push:
  - The holder of another user's creative lock pushes: 423 `locked`.
  - After a successful sync, the person's lock on that creative is released.
  - The audit has `source.sync` with `versions`.

- [ ] **Step 2: Run them and see them fail.** Run `pnpm vitest run --project @motion-studio/core test/local-sync.test.ts test/platform-plugin-sync.test.ts`.

- [ ] **Step 3: Write the code** for `LocalSyncService` in `local-sync.ts`, the route, the `Git.commitAll` author option, the host's `pluginSync` binding, and the shared schema change.

- [ ] **Step 4: Run them and see them pass.** Run the same command, plus `test/direct-edit*.test.ts` and `test/git*.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `feat(core): a plugin push becomes a version (origin local), checked like an agent turn`

---

### Task 5: Local versions in the server agent's turns and in the web

**Files:**
- Modify: `packages/core/src/creatives/composition-turn.ts` (`alignEditorCopies`: `origin === 'editor' || origin === 'local'`)
- Modify: `packages/core/src/creatives/creative-turns.ts` (the direct-edit prompt section for local bases)
- Modify: `packages/core/src/creatives/variant-group.ts` (any `origin === 'editor'` check that means «made without the server agent»)
- Modify: the web version badge or label component that shows `origin: 'editor'` (find it with `grep -rn "origin === 'editor'\|'editor'" packages/web/src`)
- Modify: web i18n (en, it)
- Test: `packages/core/test/local-version-turn.test.ts`; the existing web test that covers the editor badge gets a `local` case

**Interfaces:**
- Consumes: `VersionEntry.origin: 'local'`, `author` (Task 4).
- Produces: `export const madeOutsideAgent = (v: Pick<VersionEntry, 'origin'> | undefined) => v?.origin === 'editor' || v?.origin === 'local'` in `@motion-studio/shared`. Every «built on an editor version» check uses it.

Rules:
- A server agent turn whose base has `origin: 'local'` gets the `work/editor/<format>/` copies, as for an editor base.
- The prompt line reads: `vN was made by <author> with Claude Code on their computer: <request>. Build on vN; keep those changes unless the user asks to change them.` The editor line stays as it is for editor bases. A chain that mixes editor and local versions lists each line in order.
- Web: a local version shows «Claude Code · <author>» (it: «Claude Code · <author>») where an editor version shows its editor label.

- [ ] **Step 1: Write the failing tests.**
  - `local-version-turn.test.ts`: after a local v2 is recorded (write `versions.json` with `origin: 'local'` through the helpers Task 4 used), the next agent turn finds `work/editor/<fmt>/composition.json`, and the prompt contains `v2 was made by Ada with Claude Code on their computer: tighter intro.`
  - Web test: the version label for a `local` entry with `author: 'Ada'` reads `Claude Code · Ada`.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Write the code.** Add `madeOutsideAgent`, update the callers, add the prompt line and the web label.

- [ ] **Step 4: Run them and see them pass.** Run the new tests plus `pnpm vitest run --project @motion-studio/core test/direct-edit*.test.ts test/composition-turn*.test.ts`, then `pnpm typecheck` and `pnpm check:i18n`.

- [ ] **Step 5: Commit.** `feat: local versions are built on like editor versions, labelled Claude Code · <name>`

---

### Task 6: Services, feedback and lock labels for the plugin

**Files:**
- Modify: `packages/core/src/server/generate-routes.ts` (`estimate`, `confirmedUsd`; commit after store)
- Modify: `packages/core/src/approvals/confirm-paid.ts` (option `preConfirmed`)
- Create: `packages/core/src/server/stock-routes.ts` (search and download into the library)
- Modify: `packages/core/src/platform/route-policy.ts` (`POST ${P}/stock/search`: `'member'`; `POST ${P}/stock/download`: `'member'`)
- Modify: `packages/core/src/creatives/review-tools.ts` (extract `feedbackText`)
- Modify: `packages/core/src/platform/review-routes.ts` (`GET /:id/review/:project/:scope/feedback`)
- Modify: `packages/shared/src/platform.ts` (`LockView.via?: 'plugin'`) and `packages/core/src/platform/creative-locks.ts` (keep `via` of the holder's last take/heartbeat)
- Modify: `packages/web/src/platform/locks.tsx` (the holder line adds « (Claude Code)» when `via === 'plugin'`) plus i18n
- Test: `packages/core/test/generate-plugin-confirm.test.ts`, `packages/core/test/stock-routes.test.ts`, `packages/core/test/platform-review-feedback-text.test.ts`, a case in `test/platform-creative-locks.test.ts`, a web case in the locks test

**Interfaces:**
- Consumes: `PlatformActor.via` (Task 2), available in the core through `queue.currentActor()`.
- Produces:
  - `POST /api/projects/:slug/generate`, new body fields:
    - `estimate?: true`: the existing checks, the key and the budget gate (409 `budget-exceeded`) run. The answer is 200 `{ estimatedUsd: number; provider; title: string; detail: string }`, with no job.
    - `confirmedUsd?: number ≥ 0`: accepted only when the actor's `via === 'plugin'`, else 400 `invalid-request`. The job's confirmation skips the approval card when `estimatedUsd ≤ confirmedUsd` (`confirmPaid(…, { preConfirmed: true })`). The paid gate still runs. The usage line and the audit row record `confirmedBy: 'plugin'`.
  - Once a generation job's file is registered in the library: `git.commitAll(projectDir, t().jobs.generatedAssetCommit({ file }))`, so a plugin pull sees it.
  - `POST ${P}/stock/search` `{ provider: 'pexels'|'unsplash', query: string 1–200, kind?: 'photo'|'video', orientation?, limit?: 1–20 }`, answering `{ results }` (as the bridge's `stock_search`).
  - `POST ${P}/stock/download` `{ provider, id: string ≤100, kind? }`, answering `{ file: string }`: the file goes into the project library with its attribution, then a commit.
  - Both stock routes reuse `stockSearch`/`stockDownload` with the workspace vault keys, and are free (no confirmation).
  - `export function feedbackText(review: ReviewHooks, project: string, creative: string): string`: the exact text `check_feedback` returns today, which now calls it.
  - `GET /api/w/:id/review/:project/:scope/feedback` (viewer and up) answers `{ text: string }`.
  - `LockView.via?: 'plugin'`.
  - (Controller ruling, from Task 4: the project's `.gitignore` excludes `outputs/`, so a clone has no compositions.) `GET /api/projects/:slug/creatives/:c/versions/:n/compositions.zip` (`'viewer'` in the route policy): a stored zip (core zip-writer) of `creatives/<c>/outputs/v<n>/compositions/**`, paths relative to `compositions/`. 404 for a missing version or a legacy version with no compositions. Test: the zip of a v1 lists `<fmt>/composition.json` and its assets, byte-identical.

- [ ] **Step 1: Write the failing tests.**
  - `generate-plugin-confirm.test.ts`, with a fake provider fetch (as the existing generate tests):
    - `estimate: true` gives 200 `{ estimatedUsd > 0 }` and no job queued;
    - `confirmedUsd` from a non-plugin actor gives 400;
    - a plugin actor with `confirmedUsd ≥ estimate`: the job runs with no approval request (`approvals.request` never called), the file is registered, and the project's `HEAD` moved;
    - a plugin actor with `confirmedUsd < estimate`: an approval request is made, as today;
    - over budget: `estimate: true` gives 409 `budget-exceeded`.
  - `stock-routes.test.ts`: search answers results from a fake Pexels fetch; download writes the file under `assets/`, registers it with its attribution and commits; no key gives 400 `configureKey`.
  - `platform-review-feedback-text.test.ts`: the route's text equals what the bridge's `check_feedback` returns for the same link and round; a viewer can read it.
  - Locks: a lock taken by a plugin actor has `via: 'plugin'`; a later heartbeat from the browser clears it. Web: the holder line reads `Ada (Claude Code)`.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Write the code.**

- [ ] **Step 4: Run them and see them pass.** Run the new tests plus the existing `test/generate*.test.ts test/platform-review*.test.ts test/platform-creative-locks.test.ts`, `pnpm typecheck` and `pnpm check:i18n`.

- [ ] **Step 5: Commit.** `feat: paid services confirmed in Claude Code, stock routes, feedback text and plugin lock labels`

---

### Task 7: Web: the consent screen, connected computers, and the audit limit

**Files:**
- Create: `packages/web/src/platform/ConnectClaude.tsx`
- Modify: `packages/web/src/routes.ts` (`{ name: 'connect'; query: string }` for `#/connect?…`)
- Modify: `packages/web/src/platform/PlatformApp.tsx` (the route; a signed-out person signs in and comes back to the same `#/connect?…`)
- Modify: `packages/web/src/platform/AccountScreen.tsx` («Computer collegati con Claude Code» / «Computers connected with Claude Code»: name, last use, expiry, «Revoca» / «Revoke»)
- Modify: `packages/web/src/platform/AuditTable.tsx` (a note above the table: the plugin's own steps are not seen by the server, only its calls)
- Modify: `packages/web/src/platform/session.ts` or `api.ts` (calls `POST /api/auth/oauth/authorize`, `GET`/`DELETE /api/auth/plugin-tokens`)
- Modify: web i18n (en, it)
- Test: `packages/web/test/connect-claude.test.tsx`, `packages/web/test/account-plugin-tokens.test.tsx`, an audit table case

**Interfaces:**
- Consumes: Task 1's routes and schemas.

What the consent screen does:
- It reads `redirect_uri`, `code_challenge`, `state` and `client_name` from the query.
- With a bad redirect (the same `isLoopbackRedirect` rule, copied into the web) or a missing field, it shows «This link is not valid. Start the login again from Claude Code.» and never posts.
- Without 2FA on the account: «Turn on two-factor authentication in Account first», with a link to `#/account`.
- Otherwise it shows:
  - the title «Connect Claude Code» / «Collega Claude Code»;
  - the text «<client_name> wants to work on your Motion Studio projects as you.»;
  - a 6-digit code field;
  - «Connect» / «Collega».
- On success it does `window.location.assign(redirect)`.
- Errors (`bad-totp`, rate limit) show inline.

- [ ] **Step 1: Write the failing tests.**
  - `connect-claude.test.tsx` (jsdom, the shared fetch mock):
    - a valid query and a 6-digit code post the body `{ redirectUri, codeChallenge, state, clientName, code }` and navigate to the answered `redirect`;
    - `redirect_uri=http://evil.com:1/callback` shows the invalid text and makes no fetch;
    - a user without TOTP shows the Account link;
    - `bad-totp` shows the wrong-code message.
  - `account-plugin-tokens.test.tsx`: lists two tokens by name; «Revoca» sends `DELETE /api/auth/plugin-tokens/<id>` and removes the row.
  - Audit: the note text is present.

- [ ] **Step 2: Run them and see them fail.** Run `pnpm vitest run --project packages/web test/connect-claude.test.tsx test/account-plugin-tokens.test.tsx`.

- [ ] **Step 3: Write the code.**

- [ ] **Step 4: Run them and see them pass.** Run the same command, then `pnpm typecheck` and `pnpm check:i18n`.

- [ ] **Step 5: Commit.** `feat(web): connect Claude Code (consent with a fresh 2FA code), connected computers in Account`

---

### Task 8: The plugin package: login, credentials, client, and the plugin shell

**Files:**
- Create: `packages/mcp/package.json` (`@motion-studio/mcp`, private, type module; scripts `build: node build.mjs`, `typecheck: tsc -p tsconfig.json`; deps `@modelcontextprotocol/sdk`, `@motion-studio/shared` workspace, `zod`; devDeps `esbuild`)
- Create: `packages/mcp/tsconfig.json`, `packages/mcp/vitest.config.ts`, `packages/mcp/build.mjs` (as Prototyper's, output `../../plugin/server/motion-studio-mcp.mjs`, banner «Motion Studio MCP server (bundled; source: packages/mcp). Do not edit.»)
- Create: `packages/mcp/src/config.ts`, `packages/mcp/src/login.ts`, `packages/mcp/src/client.ts`, `packages/mcp/src/index.ts` (server and tool registry), `packages/mcp/src/tools/account.ts`
- Create: `plugin/.claude-plugin/plugin.json` (`name: "motion-studio"`, `version: "0.1.0"`, description, homepage and repository of this repo), `plugin/.mcp.json` (`node ${CLAUDE_PLUGIN_ROOT}/server/motion-studio-mcp.mjs`)
- Create: `.claude-plugin/marketplace.json` (marketplace `motion-studio`, plugin source `./plugin`)
- Modify: root `vitest.config.ts` (project `packages/mcp`); root `package.json` (`build:plugin`: `pnpm --filter @motion-studio/mcp build`)
- Test: `packages/mcp/test/config.test.ts`, `packages/mcp/test/login.test.ts`, `packages/mcp/test/client.test.ts`

**Interfaces:**
- Produces, in `config.ts`:
  - `CREDENTIALS_FILE`
  - `readCredentials()`, `saveCredentials()`
  - `normalizeServer(input)`: https only, except `localhost`, `127.0.0.1` and `*.localhost`
  - `PROJECT_FILE = '.motion-studio.json'`
  - `interface ProjectLink { server: string; workspaceId: string; project: string; name?: string }`
  - `projectRoot(dir?)` (`CLAUDE_PROJECT_DIR`, then cwd)
  - `readProjectLink(root)`, `writeProjectLink(root, link)`
- Produces, in `login.ts`:
  - `beginLogin(server): Promise<{ server; url; done: Promise<{ server; email; name }> }>`, with `client_id: 'motion-studio-mcp'` and `client_name: 'Claude Code on <hostname>'`. The 10-min timeout and `MOTION_STUDIO_NO_BROWSER=1` work as Prototyper's.
  - `pendingLogin()`
- Produces, in `client.ts`, `class Api`:
  - `static connect(server?)`: from the credentials file; `MOTION_STUDIO_SERVER` and `MOTION_STUDIO_TOKEN` override it, for tests;
  - `request<T>(method, path, body?, o?: { timeoutMs?: number })`, over `node:http`/`node:https`, never `fetch`, because undici cuts requests without headers after 5 min; default timeout 10 min;
  - `download(path, dest)`, streamed to disk;
  - `token`, `user`.
  - A 401 becomes `ApiError(401, 'The Motion Studio sign-in is not valid any more (revoked, expired or 2FA turned off). Use the login tool again.')`.
  - Other errors become `ApiError(status, 'Motion Studio: <error>')`, carrying the server's `code` and `problems` when present.
- Produces, in `index.ts`: `registerTool(name, schema, handler)` on the MCP SDK's `McpServer` over stdio; `serverInfo` `{ name: 'motion-studio', version: <plugin.json version> }`.
- Tools in this task:
  - `login { server }`: starts the browser flow and answers with the link;
  - `whoami`: server, email, workspaces and roles, from `GET /api/auth/me`;
  - `list_projects { workspace? }`: projects of one workspace, or of all non-viewer workspaces, from `GET /api/w/<id>/projects`.

- [ ] **Step 1: Write the failing tests.**
  - `config.test.ts`:
    - credentials are written `0600` in a `0700` folder (temp `XDG_CONFIG_HOME`);
    - `normalizeServer('ms.example.com/')` is `https://ms.example.com`;
    - `normalizeServer('http://ms.example.com')` throws;
    - `http://localhost:4400` is kept;
    - `readProjectLink` of a missing file is undefined.
  - `login.test.ts`, against a tiny `node:http` fake with `/oauth/token`:
    - `beginLogin` opens nothing when `MOTION_STUDIO_NO_BROWSER=1`;
    - its URL carries `code_challenge_method=S256`, a 43-character challenge and a `127.0.0.1` `redirect_uri`;
    - a GET to the callback with the right `state` exchanges the code, saves the token and resolves `done`;
    - a wrong `state` answers 400 and saves nothing.
  - `client.test.ts`: a 401 answer gives the sign-in-again message; a 422 `{ code: 'sync-problems', problems: ['a'] }` gives `ApiError` with `problems: ['a']`; the token is in the `authorization` header and nowhere in the URL.

- [ ] **Step 2: Run them and see them fail.** Run `pnpm vitest run --project packages/mcp`.

- [ ] **Step 3: Write the code.** Port from Prototyper (`login.ts`, `config.ts`, `client.ts`), renamed and with Motion Studio texts. Add `index.ts`, `build.mjs`, the plugin files and the marketplace.

- [ ] **Step 4: Run and build.** Run `pnpm vitest run --project packages/mcp`, then `pnpm build:plugin`. Then `node plugin/server/motion-studio-mcp.mjs`, fed one `initialize` line on stdin, must answer with `serverInfo.name` `motion-studio`; check it with a short script in the test, `test/bundle.test.ts`, which skips when the bundle is missing.

- [ ] **Step 5: Commit.** Commit the bundled `.mjs` too, as Prototyper does. Message: `feat(mcp): motion-studio plugin package: OAuth login, credentials, API client`

---

### Task 9: Plugin sources: clone, pull, push, import, status, locks

**Files:**
- Create: `packages/mcp/src/source-repo.ts` (port of Prototyper's `SourceRepo`)
- Create: `packages/mcp/src/tools/projects.ts`, `packages/mcp/src/tools/locks.ts`
- Create: `packages/mcp/src/lock-keeper.ts`
- Modify: `packages/mcp/src/index.ts` (register)
- Add a dev dependency on `@motion-studio/core` (workspace) in `packages/mcp`, for the e2e test only
- Test: `packages/mcp/test/source-repo.test.ts`, `packages/mcp/test/lock-keeper.test.ts`, `packages/mcp/test/e2e-sync.test.ts`

**Interfaces:**
- Consumes:
  - Task 3's git URL: `<server>/git/<ws>/<slug>.git`;
  - Task 4's sync route through the API: `POST /api/w/<ws>/projects/<slug>/sync`;
  - Task 2's lock routes: `POST`/`DELETE /api/w/<ws>/locks`, `POST …/locks/heartbeat`, with the bodies of `lockTargetSchema`/`lockHeartbeatSchema`;
  - the import route: `POST /api/w/<ws>/projects/import`;
  - `@motion-studio/core/zip-writer`.
- Produces, in `source-repo.ts`:
  - `GIT_DIR = '.motion-studio/git'`; `BASE = 'refs/motion-studio/base'`; `CONFLICTS_FILE = '.motion-studio/conflicts.json'`.
  - `EXCLUDES` = Prototyper's list, with its last two lines swapped for `/.motion-studio/` and `/.motion-studio.json`, plus `/.studio/cache/`, `/.cache/` and `/creatives/*/work/tmp/`.
  - `SourceRepo.open(root)`, `snapshot(message, author, parent)`, `fetch(remote)`, `remoteHead(remote)`, `checkout(to, from?)`, `merge(head, author): Promise<string[]>`. It records the conflicts in `CONFLICTS_FILE` and clears them when the merge is clean.
  - `pushIncoming(remote, sha): Promise<string>`, which returns the `refs/incoming/<uuid>` it pushed.
  - `unresolved(): Promise<string[]>`: files in `CONFLICTS_FILE` that still contain a line starting with `<<<<<<< ` or `>>>>>>> `.
- Produces, in `lock-keeper.ts`: `class LockKeeper { constructor(api, link, o?: { intervalMs?: number; now?: () => number }) }`, with:
  - `hold(scope)`
  - `release(scope)`
  - `releaseAll()`
  - `touched()`: marks activity
  - `held(): string[]`
  - The heartbeat interval is 30 s by default; `active` means a `touched()` in the last 10 min. A refused heartbeat (423) drops the scope and remembers why for the next tool answer.
- Tools:
  - (Controller ruling, from Task 4: `outputs/` is in the project's `.gitignore`.) After every clone and pull, for each creative, the tool downloads the latest version's `compositions.zip` (Task 6) into `outputs/v<N>/compositions/`, and removes other local `outputs/vK/` folders except the draft `outputs/v<N+1>/`. `snapshot` force-adds `creatives/*/outputs/v<latest+1>/compositions/**` (and nothing else under `outputs/`). The e2e test asserts a clone has `outputs/v1/compositions/<fmt>/composition.json`.
  - `clone_project { workspace, project, dir? }`
    - The default `dir` is `./<project slug>`. The target must be empty or missing.
    - It writes `.motion-studio.json`, checks out `HEAD` and sets the base.
    - It answers with the folder and the creatives with their latest version numbers.
  - `pull`
    - It merges the server's `HEAD` (Prototyper's `merge`).
    - It answers with changed files and conflicts.
    - Conflicts are reported as «resolve the conflict markers in: …, then push».
  - `push { message }`, in this order:
    1. it refuses when `unresolved()` is not empty;
    2. it snapshots on the base; nothing changed means «nothing to send»;
    3. it calls `pushIncoming`, then `sync` with `{ base, commit, ref, message }`;
    4. on 200, it fetches the new head, `checkout(head, local)` and sets the base. It answers with the versions created and «the server reformatted the compositions you sent; the folder now matches the server».
    - 409 `sync-behind` gives «Someone else changed the project on the server. Run pull, check the result, then push again.»
    - 422 lists every problem, one per line.
    - 423 says who holds the lock.
    - On any error the local files are not touched.
    - Released locks are dropped from the keeper.
  - `import_project { workspace, dir? }`: zips the folder (`.motion-studio/`, `node_modules/` and the secret patterns of `EXCLUDES` left out) and uploads it to the import route. It answers with the new project's slug, and whether it came in as a copy.
  - `status`: changed files since the base, the locks held and any unresolved conflicts.
  - `lock { creative }` / `unlock { creative }`: through `LockKeeper`. A lock held by someone else is answered with their name and «ask them in the app, or wait».

- [ ] **Step 1: Write the failing tests.**
  - `source-repo.test.ts`, using local bare repositories as the remote:
    - `snapshot` leaves `.motion-studio/` and `.motion-studio.json` out;
    - the user's own `.git` is untouched;
    - `merge` of a remote change to a file also changed locally writes conflict markers and lists the file in `CONFLICTS_FILE`;
    - `unresolved()` lists it until the markers are removed.
  - `lock-keeper.test.ts`, with fake timers and a fake API:
    - `hold` posts the lock, then heartbeats every 30 s with `active: true`;
    - after 10 minutes without `touched()`, heartbeats carry `active: false`;
    - `releaseAll` sends `DELETE`;
    - a 423 heartbeat drops the scope.
  - `e2e-sync.test.ts`: a real platform app from `@motion-studio/core` test helpers, with a member token issued through `PluginTokens`, real git and the tool handlers called directly.
    - clone, then write `outputs/v2/compositions/<fmt>/composition.json`, then push: v2 exists on the server with `origin: 'local'`, and the local folder equals the server's `HEAD`.
    - The server moves on (a commit made by the core): push gives the `sync-behind` text, and the local files are byte-identical before and after.
    - Pull, then push again, succeeds.
    - An invalid composition: push lists the problems, and the server has no v3.
    - Push with unresolved markers is refused locally, with no network call.
    - A revoked token makes `pull` give the sign-in-again text and never a git prompt (`GIT_TERMINAL_PROMPT=0`).
    - The lock expiry (Review Focus 5): hold a lock, stop the keeper without releasing, advance the platform's fake clock 2 min + 1 s, and another member's `POST …/locks` succeeds.

- [ ] **Step 2: Run them and see them fail.** Run `pnpm vitest run --project packages/mcp`.

- [ ] **Step 3: Write the code.**

- [ ] **Step 4: Run them and see them pass.** Run the same command, then `pnpm build:plugin`.

- [ ] **Step 5: Commit**, with the rebuilt bundle. Message: `feat(mcp): clone, pull, push as a version, import, status and locks with heartbeats`

---

### Task 10: Plugin work tools: validate, local preview, export

**Files:**
- Create: `packages/mcp/src/tools/work.ts`
- Create: `packages/mcp/src/preview-host.ts`
- Modify: `packages/mcp/build.mjs`
  - bundle `@motion-studio/core`'s `startCompositionServer` (import path `@motion-studio/core/src/compositions/composition-server.ts`; add a package export `./composition-server` if the build needs one);
  - copy `packages/composition-runtime/dist/*` to `plugin/server/runtime/`.
- Test: `packages/mcp/test/validate.test.ts`, `packages/mcp/test/preview-host.test.ts`, `packages/mcp/test/export.test.ts`

**Interfaces:**
- Consumes:
  - `validateComposition`/`normalizeComposition` from `@motion-studio/shared`;
  - Task 4's `sync` with `dryRun: true`;
  - `POST /api/w/<ws>/projects/<slug>/creatives/<c>/export`, with the phase 6 body, answering `{ files, download: { id } }`;
  - `GET …/downloads/<id>/files/<name>`.
- Tools:
  - `validate { creative?, format? }`
    - Local first: for each composition under `outputs/v<latest+1>/compositions/` it runs `normalizeComposition` and `validateComposition` with the format's preset. The preset comes from `GET /api/w/<ws>/formats`, cached per session.
    - Then the server's check: a snapshot, `pushIncoming`, and `sync` with `dryRun: true`. The incoming ref is deleted after a dry run, because `done` runs for dry runs too; Task 4's route must do this. Add the case to Task 4's dry-run test when implementing this task.
    - It answers with the local and server problems, each prefixed with `<creative>/<format>:`, or «ready to push».
  - `preview { creative, format, version? }`
    - The default version is the draft `v<latest+1>` when present, else the latest.
    - It starts (once per session) `startCompositionServer({ uiOrigins: () => [hostOrigin], distDir: <plugin>/server/runtime })` on `127.0.0.1:0`, and a host page server on `127.0.0.1:0`.
    - The host page embeds the preview session's URL (`mode: 'preview'`, `parentOrigin` = host origin) and sends `{ type: 'play', loop: true }` after `ready`. It shows the runtime errors it receives.
    - It opens the browser (the same `openBrowser` as login; `MOTION_STUDIO_NO_BROWSER=1` prints the link instead).
    - Video clips play their own files; there are no proxies, because ffmpeg is not required. When a clip needs the server's media normalisation, it says «the server preview shows it exactly».
  - `export { creative, version?, formats?, dest? }`
    - It calls the server export. The request timeout is 30 min.
    - It downloads every file into `dest`, default `~/Downloads/Motion Studio/<project>/<creative>/`. A name that exists gets ` (2)`, ` (3)`… and is never overwritten.
    - It answers with the paths.

- [ ] **Step 1: Write the failing tests.**
  - `validate.test.ts`: an invalid local composition is reported with the format prefix and never reaches the server (fake API asserts no call); a locally valid one calls `sync` with `dryRun: true` and reports its problems.
  - `preview-host.test.ts`: the host page HTML embeds an iframe whose `src` is on the composition server's origin, and posts `play` after a `ready` message (jsdom over the page script); both servers listen on `127.0.0.1` only.
  - `export.test.ts`, with a fake API serving two files: they are written to `dest`; an existing `a.mp4` becomes `a (2).mp4`; the request timeout passed is 30 min.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Write the code**, including the Task 4 dry-run ref deletion and its test case.

- [ ] **Step 4: Run, build and check by hand.** Run `pnpm vitest run --project packages/mcp`, then `pnpm build:plugin`, then the core sync tests. Then a manual smoke: `node plugin/server/motion-studio-mcp.mjs` starts, and `preview` on a fixture prints a link that loads the composition (a note in the report).

- [ ] **Step 5: Commit**, with the rebuilt bundle. Message: `feat(mcp): validate (local and server dry run), local preview with the composition runtime, export downloads`

---

### Task 11: Plugin services and the client review loop

**Files:**
- Create: `packages/mcp/src/tools/services.ts`
- Create: `packages/mcp/src/tools/review.ts`
- Modify: `packages/mcp/src/index.ts`
- Test: `packages/mcp/test/services.test.ts`, `packages/mcp/test/review.test.ts`

**Interfaces:**
- Consumes:
  - Task 6's `generate` (`estimate` and `confirmedUsd`), the stock routes and the feedback route;
  - `GET /api/w/<ws>/jobs` (wait for a job by id: poll every 2 s, at most 15 min);
  - `GET /api/w/<ws>/voices`;
  - `POST /api/w/<ws>/projects/<slug>/brand/fonts/google`;
  - `POST /api/w/<ws>/projects/<slug>/creatives/<c>/review/publish`;
  - `POST /api/w/<ws>/review/<project>/<scope>/notes/<note>/replies`;
  - Task 9's `pull`.
- Paid tools: `generate_image { prompt, width, height, quality?, background?, name? }`, `tts { text, provider?, voice?, instructions?, format?, name? }`, `sound_effect { prompt, durationSec?, loop?, promptInfluence?, name? }`, `music { prompt, durationSec, instrumental?, name? }`, each with `confirm?: boolean`.
  - Without `confirm`, the tool calls `estimate: true` and answers: «This costs about $<x> on the workspace's <provider> key. Ask the user; if they agree, call again with confirm: true.»
  - With `confirm: true`, it estimates again and sends `confirmedUsd` = that estimate, then waits for the job. Then it runs `pull` and answers with the new files under `assets/`.
- Free tools: `list_voices { search?, limit? }`, `stock_search`, `stock_download` (then `pull`), `fonts_fetch { family, weights?, italic? }` (then `pull`).
- Transcription (spec §15 «trascrizione»): `start_subtitles { creative, drawn? }` calls `POST /api/w/<ws>/projects/<slug>/creatives/<c>/subtitles` with the body that route already takes (read `server/` subtitles routes; the transcription method is the workspace's), waits for the job, then `pull`, and answers with the subtitle files. A method that needs a choice (`ask`) is answered with the choices and a `method` argument to call again with.
- Review tools:
  - `check_feedback { creative }`: the `text` of the feedback route, as is.
  - `share_with_client { creative, version, changelog, formats?, locales?, confirm? }`
    - Without `confirm`, it answers with what will be published (version, formats, changelog) and asks for `confirm: true`.
    - With it, it calls the publish route and answers with the round.
  - `reply { creative, replies: Array<{ note: string; status: 'resolved' | 'answered'; text: string }> }`: one call per note; the answer gives how many are still open.

- [ ] **Step 1: Write the failing tests**, against a fake API.
  - `start_subtitles` posts to the subtitles route, waits for the job and pulls.
  - `generate_image` without `confirm` makes exactly one call with `estimate: true` and the answer contains `confirm: true`.
  - With `confirm`, the second call carries `confirmedUsd` equal to the fresh estimate, then the jobs poll, then a pull.
  - A failed job answers its error, with no pull.
  - A budget 409 answers the server's message.
  - `share_with_client` without `confirm` makes no publish call.
  - `reply` posts one request per note.
  - `check_feedback` returns the text unchanged.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Write the code.**

- [ ] **Step 4: Run them and see them pass, then build.** Run `pnpm vitest run --project packages/mcp`, then `pnpm build:plugin`.

- [ ] **Step 5: Commit**, with the bundle. Message: `feat(mcp): paid services confirmed in the conversation, stock and fonts, client review tools`

---

### Task 12: Skill, commands, docs, decisions, and the manual check

**Files:**
- Create: `plugin/skills/motion-studio/SKILL.md`, and `plugin/commands/clone.md`, `plugin/commands/feedback.md`, `plugin/commands/export.md`
- Modify: `README.md`, `README.it.md` (section «Claude Code on your computer» / «Claude Code sul tuo computer»: install the marketplace with `/plugin marketplace add <repo>` and `/plugin install motion-studio@motion-studio`; login; clone; push)
- Modify: `CONTRIBUTING.md` (packages/mcp; how to rebuild the bundle; known limits below)
- Modify: `docs/decisions-log.md` (entries from 2178)
- Create: `docs/superpowers/notes/2026-12-14-local-plugin-check.md` (the manual check)
- Test: `packages/mcp/test/plugin-files.test.ts`

**What the skill teaches**, in English, under 250 lines, frontmatter `name: motion-studio`, with a description that triggers on Motion Studio projects and `.motion-studio.json`:
- the project layout;
- that new work goes in `creatives/<c>/outputs/v<latest+1>/compositions/<format>/` and scratch in `work/`;
- what the server owns (the allowed-paths list);
- the composition contract, pointing to `.studio/context.md` and `.studio/composition.schema.json`, which are in every clone;
- formats and brand (`brand/brand-kit.json`); a brand read from a local codebase (spec §16): local Claude reads the folder, writes `brand/brand-kit.json` (and logos/fonts are fetched with the tools), then pushes;
- variants (`<c>~b` are their own creatives);
- languages (translations stay in the app);
- the loop: `lock`, then edit, `validate`, `preview`, `push`; `pull` first when the server moved on;
- paid tools: ask the user before `confirm: true`;
- the review loop: `check_feedback`, then make the changes, `push`, `share_with_client` (ask first), then `reply` to every note in the link's language.

**The commands:**
- `/motion-studio:clone`: asks for the server or project when missing, then `clone_project`.
- `/motion-studio:feedback`: `check_feedback`, then applies the notes, then validate and push, then asks before `share_with_client`, then `reply`.
- `/motion-studio:export`: `export` of the current creative's ★ or the version named.

**Known limits** (CONTRIBUTING, with a decision each):
- New creatives, briefs, formats, translations, subtitles and variants are made in the app; the plugin works on existing creatives and the brand kit.
- The local preview has no media normalisation: some videos show exactly only in the server preview.
- The plugin needs git ≥ 2.38.
- The project library (`assets/` outside compositions) changes only through the services or the app.
- The plugin is not yet published in a release; that is phase 8.

**Decisions to record (2178–…):**
- the token as a sign-in on workspace routes;
- the quarantine repository;
- the allowed paths;
- origin `local` handled like editor;
- the plugin's policy role;
- the confirmation in the conversation;
- the lock `via`;
- the known limits;
- the manual check still to do.

**The manual check** (`docs/superpowers/notes/2026-12-14-local-plugin-check.md`), against `pnpm dev` with a real Claude Code:
1. install the plugin from the local marketplace;
2. log in, with 2FA;
3. clone;
4. take the lock, which shows «(Claude Code)» in the browser;
5. edit a composition with Claude;
6. validate, preview, push: a new version appears labelled «Claude Code · <name>»;
7. a push behind the server is refused;
8. a paid image after confirmation;
9. export;
10. the client feedback round trip;
11. revoke from Account: the next call asks to log in again.

- [ ] **Step 1: Write the failing test.** `plugin-files.test.ts` checks:
  - `plugin/.claude-plugin/plugin.json` parses, with `name: "motion-studio"`;
  - `.claude-plugin/marketplace.json` lists `./plugin`;
  - the skill has frontmatter `name: motion-studio`;
  - the three commands exist;
  - every tool name the skill mentions in backticks is registered by `index.ts`, checked against the registry export.

- [ ] **Step 2: Run it and see it fail.**

- [ ] **Step 3: Write the files.**

- [ ] **Step 4: Run the checks.** Run `pnpm vitest run --project packages/mcp`, `pnpm typecheck` and `pnpm check:i18n`. Then the full `pnpm vitest run`. Expected: green, except the known load-sensitive `render-process.chrome` crash test, which must pass alone.

- [ ] **Step 5: Commit.** `docs: Claude Code plugin skill, commands, README, decisions 2178+, manual check`
