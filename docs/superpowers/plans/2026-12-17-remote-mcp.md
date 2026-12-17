# Remote MCP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Streamable HTTP MCP at `<PLATFORM_ORIGIN>/mcp`, signed in through OAuth 2.1, through which a person's own Claude (claude.ai, Claude apps, Claude Code) does the UI's project work and edits creatives in a server-side draft that saves as a normal version.

**Architecture:**
- **OAuth:** the platform gains an OAuth 2.1 authorization server for connectors (metadata, CIMD and DCR, rotating refresh tokens).
- **`/mcp` endpoint:** it is stateless. Each tool calls the existing workspace routes in-process as the signed-in person, through an allow-list, so roles, locks, budgets, validation and audit are the UI's.
- **Drafts:** a new draft service in core holds the person's working files under `.studio/drafts/`. Saving reuses the sync service's apply steps, with a new version origin `mcp`.
- **Plugin:** at the end the plugin's local MCP, its `ms_` tokens and `/git` are removed, and the release is 0.3.0.

**Tech Stack:** TypeScript, Fastify 5, node:sqlite, zod 4, `@modelcontextprotocol/sdk` ^1.32.2 (moves into `packages/core`), React (packages/web), vitest.

**Spec:** `docs/superpowers/specs/2026-12-17-remote-mcp-design.md`. The fact sheet with file:line references used to write this plan is reproduced in the spec's constraints. Implementers read the spec section named in their task.

## Global Constraints

- **Endpoint:**
  - URL: `<PLATFORM_ORIGIN>/mcp`, Streamable HTTP, stateless.
  - Unauthenticated calls answer `401` with `WWW-Authenticate: Bearer resource_metadata="<PLATFORM_ORIGIN>/.well-known/oauth-protected-resource/mcp"`.
- **Metadata:**
  - The protected-resource `resource` is exactly `<PLATFORM_ORIGIN>/mcp`.
  - The authorization-server metadata advertises:
    - `code_challenge_methods_supported: ["S256"]`;
    - `token_endpoint_auth_methods_supported: ["none"]`;
    - `client_id_metadata_document_supported: true`;
    - `grant_types_supported: ["authorization_code","refresh_token"]`;
    - `scopes_supported: ["projects"]`;
    - a `registration_endpoint`.
- **Redirects allowed:**
  - exactly `https://claude.ai/api/mcp/auth_callback`;
  - `http://localhost:<any port>/callback`, `http://127.0.0.1:<any port>/callback` and `http://[::1]:<any port>/callback`.
  - The redirect must also be among the client's registered or metadata `redirect_uris`; loopback ones compare ignoring the port.
  - No other host this round.
- **Tokens:**
  - Access token `msa_` + 43 base64url characters, lifetime 3600 s.
  - Refresh token `msr_` + 43 base64url characters, rotated on each use, valid 30 days from its last use.
  - Reuse of a rotated refresh token later than 30 s after its rotation revokes the whole connection. Within 30 s it is only `invalid_grant`.
  - Only sha256 hashes are stored.
- **`/token`:** it accepts `application/x-www-form-urlencoded` and JSON. Errors are RFC 6749 JSON (`invalid_grant`, `invalid_request`, `invalid_client`, `unsupported_grant_type`), sent with `Cache-Control: no-store`. Discovery, registration and token endpoints answer within 10 s.
- **Consent:** it needs a full session, TOTP enabled, and a fresh 6-digit code (as today's `/#/connect`). It shows the client's name and the redirect host.
- **Reach:**
  - One connection reaches every workspace the person belongs to, with their role in each.
  - Connector tokens are refused everywhere except `/mcp`.
  - MCP tools reach only the allow-listed routes, for admins too. No administration routes at all.
  - Viewers can read; writes answer the UI's refusal.
- **Locks held via the MCP (`via: 'mcp'`):**
  - no 2-minute expiry; expiry after `MCP_LOCK_EXPIRY_MS = 900_000` without an MCP call;
  - `LOCK_IDLE_MS` (600 000) immediate takeover and `TAKEOVER_ANSWER_MS` (120 000) stay as they are.
- **Drafts:**
  - Location `<projectDir>/.studio/drafts/<userId>/<creativeSlug|@project>/`. One draft per person per creative. Drafts untouched for 14 days are deleted.
  - Writable paths: `compositions/<primary format>/**`, `work/**` except `work/editor/**` and `work/tmp/**`. For the brand draft: `brand/brand-kit.json` and `brand/guidelines.md` only.
  - Refused: `..`, absolute paths, backslashes, symlinks, NUL.
  - Size caps: `write_file` ≤ 5 MiB per call (text or base64); `composition.json` ≤ 5 MiB; draft total ≤ 500 MiB.
- **Versions:**
  - New origin `mcp`, labelled «Claude · <name>» in the UI.
  - `madeOutsideAgent` is true for `editor`, `local` and `mcp`.
- **Conflicts:**
  - A file the person changed in the draft **and** that changed on the server since the seed refuses save and rebase, naming each file.
  - `overwrite: string[]` (format ids or draft paths) forces those only.
  - Untouched files follow the server.
  - Files deleted in the draft are deleted on save, with the same rule.
- **Links:**
  - Preview: `<PLATFORM_ORIGIN>/p/<token>`, no login, 30-minute capability.
  - Upload: `<PLATFORM_ORIGIN>/u/<token>`, 15 minutes, one person and one project, ≤ 200 MiB per file, ≤ 50 files.
  - Download: valid while the download exists (24 h), signed, audited `export.downloaded` with `via: mcp`.
- **Long jobs:** a tool that starts one waits at most `JOB_WAIT_MS = 200_000`, then returns `{ job: <id>, done: false }`; `wait_job` waits another slice.
- **Server `instructions`:** at most 4 096 characters.
- **Paid calls:** keep the estimate → the person's OK → `confirm: true` + `max_usd` protocol. A tool never confirms by itself.
- **Out of this round:**
  - Localization, video analyses, brief sessions, store pack, codebase-linked creatives.
  - Any route that starts the server's Claude (`/turns`, `/messages`, `/variants/run`, `/brand/analyze`, `/brief-session`).
- **Language:** user-facing strings go through `t()` in both Italian and English, like the existing platform messages.
- **Release:** 0.3.0 for the root, desktop and plugin. At 0.3.0 every `ms_` plugin token is revoked, and `/git`, the git gateway, the quarantine repos, `packages/mcp` and `plugin/server` are removed.

## Review Focus

1. claude.ai's real token request: form-encoded, with `resource=<PLATFORM_ORIGIN>/mcp` and an `https` CIMD `client_id`. It must succeed, and the refresh must succeed an hour later (Task 1).
2. The same person with the UI editor open and an MCP draft on the same creative. The UI saves first; the MCP save must refuse on the overlapping format and not silently drop the UI's version (Task 4).
3. Hostile paths in file tools: `compositions/x/../../creative.json`, `compositions\\x`, `/etc/passwd`, a symlink planted inside the draft, `work/editor/a`. Each is refused, and nothing is written outside the draft (Task 4).
4. Two refreshes of the same refresh token within a second, as two Claude tabs would send. One succeeds, one gets `invalid_grant`, and the connection survives (Task 1).
5. An export whose render outlasts 200 s. The tool returns a job id, and `wait_job` brings the download links (Tasks 6 and 7).

---

## File map

New in `packages/core/src/platform/mcp/`:
- `oauth-clients.ts`: client registration, CIMD fetch, redirect rules.
- `connections.ts`: connections, access and refresh tokens.
- `oauth-server-routes.ts`: metadata, `/oauth/register`, `/oauth/authorize`, `/api/auth/oauth/authorize`, `/oauth/token`, connection list and revoke.
- `allow-list.ts`: `mcpMayReach`.
- `caller.ts`: in-process calls as the person.
- `endpoint.ts`: `/mcp`, the SDK server and registry.
- `instructions.ts`: server instructions and the `guide` texts.
- `links.ts`: preview, upload and download link routes and pages.
- `tools/*.ts`: the tools by area.

New in core:
- `packages/core/src/creatives/drafts.ts`: draft service.
- `packages/core/src/server/draft-routes.ts`: core draft routes.

Changed:
- `platform/db.ts` (migrations v12, v13)
- `platform/app.ts` (registration, Bearer hook)
- `platform/guards.ts`
- `platform/creative-locks.ts`
- `platform/route-policy.ts`
- `creatives/local-sync.ts` (shared apply)
- `creatives/previews.ts` and `compositions/composition-server.ts` (draft previews)
- `shared/src/creative.ts` (origin)
- `shared/src/platform.ts` (API shapes)
- web: `platform/ConnectClaude.tsx`, `platform/AccountScreen.tsx`, the version label

Removed in Task 8:
- `platform/plugin-tokens.ts`, `platform/oauth-routes.ts`, `platform/git-routes.ts`, `platform/git-gateway.ts`
- the sync route and the plugin path of `local-sync.ts`
- `packages/mcp`, `plugin/server`

---

### Task 1: OAuth authorization server and connections

Spec §5.2. Server only. The consent screen keeps working through the existing web page, which Task 2 updates.

**Files:**
- Create: `packages/core/src/platform/mcp/oauth-clients.ts`, `packages/core/src/platform/mcp/connections.ts`, `packages/core/src/platform/mcp/oauth-server-routes.ts`
- Modify: `packages/core/src/platform/db.ts` (`SCHEMA_VERSION` 12, migration v12), `packages/core/src/platform/app.ts` (register the routes; add the routes to the SPA/404 handling so `/.well-known/*` answers JSON)
- Test: `packages/core/test/platform-mcp-oauth.test.ts`

**Interfaces:**
- Produces:
  - `MCP_RESOURCE_PATH = '/mcp'`, `ACCESS_TOKEN_SECONDS = 3600`, `REFRESH_TOKEN_DAYS = 30`, `REFRESH_REUSE_GRACE_MS = 30_000`.
  - `isAllowedRedirect(uri: string, registered: readonly string[]): boolean`.
  - `class OAuthClients`:
    - `constructor(store: PlatformDb, now: () => number, fetchMetadata: (url: string) => Promise<unknown>)`;
    - `register(body: unknown): { client_id: string; client_name: string; redirect_uris: string[] }` (DCR; throws `OAuthError('invalid_client_metadata')`);
    - `resolve(clientId: string): Promise<{ id: string; name: string; redirectUris: string[] } | null>` (DCR id from the table; an `https` URL is fetched as CIMD and cached 1 h).
  - `class McpConnections`:
    - `constructor(store: PlatformDb, now: () => number)`;
    - `createCode({ userId, clientId, clientName, codeChallenge, redirectUri, resource }): string` (60 s, single use);
    - `exchangeCode({ code, codeVerifier, redirectUri, clientId }): TokenPair | null`;
    - `refresh(raw: string, clientId: string): TokenPair | null`;
    - `verifyAccess(raw: string): { connectionId: string; clientName: string; user: User } | null`;
    - `list(userId: string): McpConnectionView[]`;
    - `revoke(userId: string, id: string): boolean`;
    - `revokeAllOf(userId: string): number`.
  - `TokenPair = { access_token: string; refresh_token: string; token_type: 'Bearer'; expires_in: 3600; scope: 'projects' }`.
  - `McpConnectionView = { id; clientName; clientId; createdAt; lastUsedAt }` in `packages/shared/src/platform.ts`.
- Migration v12 tables:
  - `oauth_clients(id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('dcr','cimd')), created_at INTEGER NOT NULL, fetched_at INTEGER)`
  - `mcp_codes(code_hash TEXT PRIMARY KEY, user_id, client_id, client_name, code_challenge, redirect_uri, resource, expires_at)`
  - `mcp_connections(id TEXT PRIMARY KEY, user_id, client_id, client_name, created_at, last_used_at, revoked_at)`
  - `mcp_tokens(token_hash TEXT PRIMARY KEY, connection_id, kind TEXT CHECK(kind IN ('access','refresh')), expires_at, rotated_at)`
- `revokeAllOf` is called wherever `pluginTokens.revokeAllOf` is called today (user disabled).

- [ ] **Step 1: Write the failing tests** in `platform-mcp-oauth.test.ts`, against `buildPlatformApp` with a stubbed CIMD fetch:
  - `metadata: protected resource and authorization server documents`. `GET /.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-protected-resource` both return `resource === origin + '/mcp'` and `authorization_servers[0] === origin`. The AS document has every field from Global Constraints.
  - `redirect rules`:
    - `isAllowedRedirect('https://claude.ai/api/mcp/auth_callback', ['https://claude.ai/api/mcp/auth_callback'])` is true;
    - `isAllowedRedirect('http://localhost:5555/callback', ['http://localhost/callback'])` is true;
    - `isAllowedRedirect('https://evil.example/cb', ['https://evil.example/cb'])` is false;
    - `isAllowedRedirect('https://claude.ai/api/mcp/auth_callback', [])` is false;
    - `'http://localhost:5555/other'` is false.
  - `DCR registers a public client`: `POST /oauth/register` with `redirect_uris:['https://claude.ai/api/mcp/auth_callback'], client_name:'Claude'` gives 201 and a `client_id`. A body with `token_endpoint_auth_method:'client_secret_basic'` gives 400 `invalid_client_metadata`.
  - `CIMD client: full flow with form-encoded token request`:
    - `GET /oauth/authorize?client_id=https://claude.ai/oauth/claude-code-client-metadata&redirect_uri=http://localhost:4111/callback&code_challenge=…&code_challenge_method=S256&state=s&resource=<origin>/mcp` redirects 302 to `/#/connect?…`.
    - `POST /api/auth/oauth/authorize` (session + fresh TOTP) returns the redirect with `code` and `state=s`.
    - `POST /oauth/token` form-encoded `grant_type=authorization_code&code&code_verifier&redirect_uri&client_id&resource` returns 200 with a `TokenPair` whose `access_token` matches `/^msa_[A-Za-z0-9_-]{43}$/`.
  - `refresh rotates`:
    - refresh 1 gives a new pair; the old refresh token used 31 s later gives `invalid_grant`, and the connection is revoked (the new access token is now refused);
    - in a second scenario, two refreshes 1 s apart give one 200 and one `invalid_grant`, and the connection still works.
  - `access token expires after 3600 s` (fake clock): `verifyAccess` returns null at +3601 s.
  - `codes are single use and bound to client and redirect`: a second exchange, another `client_id` or another `redirect_uri` each give `invalid_grant`.
  - `consent requires TOTP and a fresh code`: without a code, 400 `bad-totp`; a user without TOTP gets 403 `totp-required`.
  - `disabled user loses every connection`.
  - `connections list and revoke`:
    - `GET /api/auth/connections` (cookie) lists `{clientName:'Claude Code'}`;
    - `DELETE /api/auth/connections/:id` makes the access token fail;
    - a Bearer `msa_` token on `/api/auth/connections` gives 403.
- [ ] **Step 2: Run** `cd packages/core && npx vitest run test/platform-mcp-oauth.test.ts`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement** the three modules and migration v12. Notes for the implementer:
  - The CIMD fetch uses `pinnedResolver`/`nodeTransport` from `providers/safe-fetch.ts`: 5 s timeout, 64 KiB cap, `https` only. The document's `client_id` must equal the URL.
  - Fastify needs `@fastify/formbody`, or a `application/x-www-form-urlencoded` content-type parser registered on the root app.
  - The authorize route keeps today's path `/oauth/authorize` and SPA redirect. It now validates `client_id` and `redirect_uri` before redirecting. A bad redirect is a 400 page and is never redirected to.
  - Until Task 8 the old plugin flow (`client_id=motion-studio-mcp`, loopback, JSON) must keep working through `plugin-tokens.ts`. Branch on `client_id === 'motion-studio-mcp'` in the authorize and token handlers.
- [ ] **Step 4: Run** the test file, then `npx vitest run test/platform-oauth.test.ts test/platform-plugin-auth.test.ts test/platform-db.test.ts`. Expected: all PASS.
- [ ] **Step 5: Commit** `feat(platform): OAuth 2.1 authorization server for connectors (CIMD, DCR, rotating refresh tokens)`.

### Task 2: Consent screen and Account → Connections (web)

Spec §5.2 and §5.11.

**Files:**
- Modify: `packages/web/src/platform/ConnectClaude.tsx` (read `client_id`, `resource`, `scope`; show the client's name and redirect host), `packages/web/src/platform/AccountScreen.tsx` (Connections section), `packages/web/src/platform/session.ts` (API calls), the web i18n files where the existing Account strings live
- Test: `packages/web/test/connect-claude.test.tsx` (extend or create), `packages/web/test/account-connections.test.tsx`

**Interfaces:**
- Consumes:
  - `GET /api/auth/oauth/client?client_id=…&redirect_uri=…`, added in this task to `oauth-server-routes.ts`. It is session-only and returns `{ name: string; redirectHost: string }`, or 400 `invalid-client`/`invalid-redirect`.
  - `POST /api/auth/oauth/authorize` with `{ clientId, redirectUri, codeChallenge, state, resource, code }` (the plugin shape still accepted until Task 8).
  - `GET`/`DELETE /api/auth/connections[/:id]` from Task 1.

- [ ] **Step 1: Failing tests:**
  - `consent shows the client and where it goes back`: query `client_id=https://claude.ai/oauth/claude-code-client-metadata&redirect_uri=http://localhost:4111/callback…` with the client route stubbed to `{name:'Claude Code', redirectHost:'localhost'}`. The page shows «Claude Code» and «localhost». Approving with code `123456` posts `clientId` and `resource`, then navigates to the returned redirect.
  - `consent refuses an unknown client`: with the client route returning 400, an error is shown and there is no approve button.
  - `Account lists connections and disconnects one`: two rows with client name and last use; «Disconnetti» → confirm → `DELETE /api/auth/connections/c1`; the row is gone.
  - `Account shows how to connect Claude`: the help shows `<origin>/mcp` and the command `claude mcp add --transport http motion-studio <origin>/mcp`.
- [ ] **Step 2: Run** `cd packages/web && npx vitest run test/connect-claude.test.tsx test/account-connections.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** the client route, the consent changes, the Connections section and the help. Copy is in Italian and English.
- [ ] **Step 4: Run** those tests plus `npx vitest run test/account*.test.tsx`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): connector consent and Account connections`.

### Task 3: The `/mcp` endpoint, in-process calls, allow-list, MCP locks, guide

Spec §5.1, §5.3 and the lock part of §5.5.

**Files:**
- Create: `packages/core/src/platform/mcp/allow-list.ts`, `caller.ts`, `endpoint.ts`, `instructions.ts`, `tools/account.ts`, `tools/registry.ts`
- Modify:
  - `packages/core/package.json` (add `@modelcontextprotocol/sdk` ^1.32.2);
  - `platform/app.ts`: mount `/mcp` before the Bearer hook. The root hook resolves the internal MCP header and refuses `msa_` Bearer tokens on every path but `/mcp`;
  - `platform/guards.ts`: `PluginVia`/actor `via` gains `'mcp'`; `pluginRole` is applied to MCP calls too;
  - `platform/creative-locks.ts`: `via: 'plugin' | 'mcp' | null`, plus the MCP expiry rule;
  - `packages/shared/src/platform.ts` (`LockView.via`);
  - web: the lock badge reads «via Claude» for `mcp`.
- Test: `packages/core/test/platform-mcp-endpoint.test.ts`, extend `test/platform-creative-locks.test.ts`

**Interfaces:**
- Produces:
  - `mcpMayReach(method: string, path: string): boolean`: path is the platform path `/api/w/<ws>/…`. The list is exactly the routes Tasks 4–7 use. This task adds the account and read routes, and each later task appends its own with a test.
  - `MCP_INTERNAL_HEADER = 'x-ms-mcp'`, value `<bootSecret>.<connectionId>`. The boot secret comes from `randomToken()` at app build and is never logged.
  - `type McpCaller = <T = unknown>(method: 'GET'|'POST'|'PUT'|'PATCH'|'DELETE', path: string, body?: unknown, opts?: { multipart?: FormData; raw?: boolean }) => Promise<T>`. Non-2xx throws `McpToolError { status: number; code: string; message: string; details?: unknown }`, carrying the route's own localized `error` text.
  - `interface McpContext { user: User; connectionId: string; clientName: string; call: McpCaller; origin: string; locale: Locale }`.
  - `type McpTool = { name: string; description: string; input: z.ZodRawShape; run: (ctx: McpContext, args: any) => Promise<McpResult> }`.
  - `McpResult` is the SDK's `CallToolResult`.
  - `registerAccountTools(add: (t: McpTool) => void)`.
  - Tools: `whoami`, `list_projects` (all workspaces with role, projects per workspace), `guide({ topic: 'start'|'contract'|'schema'|'review'|'paid', section?: string })`.
  - `MCP_LOCK_EXPIRY_MS = 900_000`.
  - `CreativeLocks.touchMcp(ws, project, scope, user)`: the heartbeat that every MCP tool touching a creative calls.

- [ ] **Step 1: Failing tests** in `platform-mcp-endpoint.test.ts`, using the SDK's `Client` with `StreamableHTTPClientTransport` pointed at a listening test platform:
  - `no token: 401 with the resource metadata pointer`.
  - `an msa_ token works on /mcp and is refused elsewhere`: `GET /api/w/<ws>/projects` with `Authorization: Bearer msa_…` gives 403 `plugin-not-allowed`.
  - `a forged internal header is refused`: a wrong secret gives 401.
  - `tools/list carries whoami, list_projects, guide; instructions ≤ 4096 chars and mention guide`.
  - `whoami and list_projects show every workspace with the role`.
  - `the allow-list refuses administration even for an admin`: calling `ctx.call('GET', '/api/w/<ws>/members')` from a test tool throws `McpToolError` 403. `mcpMayReach('GET','/api/w/x/members')`, `('PUT','/api/w/x/budget')` and `('POST','/api/w/x/projects/p/creatives/c/turns')` are all false.
  - `guide contract returns CONTEXT_MD; schema by section stays under 20 000 characters`.
  - `audit rows of MCP calls say via mcp and the client name`.
- [ ] **Step 2: Failing tests** in `platform-creative-locks.test.ts`:
  - `an mcp lock survives 2 minutes without heartbeat and expires after 15`;
  - `a colleague takes an mcp lock at once after 10 idle minutes`;
  - `takeover of an mcp lock passes after 2 minutes unanswered`.
- [ ] **Step 3: Run** both files. Expected: FAIL.
- [ ] **Step 4: Implement:**
  - The endpoint uses `StreamableHTTPServerTransport` with `sessionIdGenerator: undefined` (stateless) and a fresh `McpServer` per request.
  - The caller uses `app.inject` with `MCP_INTERNAL_HEADER`, so the request goes through the same hooks, `route-policy` and `workspace-host` lock gate as the UI.
  - The sweep in `creative-locks.ts` uses `MCP_LOCK_EXPIRY_MS` for rows with `via = 'mcp'`.
- [ ] **Step 5: Run** the two files plus `npx vitest run test/platform-lock-routes.test.ts test/platform-plugin-auth.test.ts test/platform-route-policy.test.ts`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(platform): remote MCP endpoint, allow-listed in-process calls, MCP lock timer`.

### Task 4: Drafts (core service, routes, origin `mcp`, draft tools)

Spec §5.5. This task carries most of the risk.

**Files:**
- Create: `packages/core/src/creatives/drafts.ts`, `packages/core/src/server/draft-routes.ts`, `packages/core/src/platform/mcp/tools/drafts.ts`
- Modify:
  - `packages/core/src/creatives/local-sync.ts`: extract the apply steps into `applyVersion(project: ProjectRef, input: ApplyInput): Promise<{ version: number }>`, used by both sync and drafts;
  - `packages/shared/src/creative.ts`: origin enum `'agent'|'editor'|'local'|'mcp'`, plus `madeOutsideAgent`;
  - `packages/core/src/platform/route-policy.ts`: draft routes, role member, GET viewer refused (drafts are private);
  - `allow-list.ts`;
  - the web version label («Claude · <name>» for `mcp`; find the place that renders «Claude Code · <name>» for `local`);
  - the core sweep that runs daily (drafts older than 14 days).
- Test: `packages/core/test/drafts.test.ts`, `packages/core/test/platform-mcp-drafts.test.ts`, web label test next to the existing `local` label test

**Interfaces:**
- Produces:
  - `class DraftService`, with `constructor(deps: { applyVersion: LocalSyncService['applyVersion']; now: () => number })`:
    - `open(p: ProjectRef, owner: { userId: string; name: string }, target: string /* creative slug or '@project' */, formats?: string[]): Promise<DraftView>` (idempotent);
    - `list(p, owner, target): Promise<DraftFile[]>`;
    - `read(p, owner, target, path: string, range?: { offset: number; length: number }): Promise<{ text?: string; base64?: string; mime: string; size: number }>`;
    - `write(p, owner, target, path, content: { text?: string; base64?: string }): Promise<void>`;
    - `edit(p, owner, target, path, oldText: string, newText: string): Promise<void>` (exactly one occurrence; 0 or more than 1 is `DraftError('edit-not-unique')`);
    - `remove(p, owner, target, path): Promise<void>`;
    - `copyFromAssets(p, owner, target, assetPath: string, to: string): Promise<void>`;
    - `validate(p, owner, target): Promise<{ ok: boolean; problems: Problem[] }>`;
    - `rebase(p, owner, target, overwrite?: string[]): Promise<{ conflicts: string[] }>`;
    - `save(p, owner, target, message: string, overwrite?: string[]): Promise<{ version: number } | { conflicts: string[] } | { problems: Problem[] }>`;
    - `discard(p, owner, target): Promise<void>`;
    - `sweep(projectDir: string, olderThanMs = 14 * DAY): Promise<number>`.
  - `DraftView = { target: string; base: number; formats: string[]; files: DraftFile[] }`.
  - `DraftFile = { path: string; size: number; changed: boolean }`.
  - `draft.json` holds `{ base: number; seeded: Record<string, string /* sha256 */>; formats: string[]; openedAt: number; touchedAt: number }`.
  - Core routes (`P` = `/api/projects/:slug`):
    - `POST P/creatives/:c/draft` (open);
    - `GET P/creatives/:c/draft/files`, `GET P/creatives/:c/draft/file?path=`;
    - `PUT P/creatives/:c/draft/file`, `PATCH P/creatives/:c/draft/file`, `DELETE P/creatives/:c/draft/file?path=`;
    - `POST P/creatives/:c/draft/copy-asset`, `POST P/creatives/:c/draft/validate`, `POST P/creatives/:c/draft/rebase`, `POST P/creatives/:c/draft/save`;
    - `DELETE P/creatives/:c/draft`;
    - the same set under `P/brand/draft`.
    - The owner is always the acting user; nobody can reach another person's draft.
  - MCP tools: `open_draft`, `open_brand_draft`, `list_files`, `read_file`, `write_file`, `edit_file`, `delete_file`, `copy_from_assets`, `validate_draft`, `rebase_draft`, `save_draft`, `discard_draft`. Each calls `touchMcp`.
  - `read_file` returns images as MCP `image` content, downscaled to at most 1568 px on the long side.
  - When a lock is lost, the result text says the draft is kept and save will report changes.

- [ ] **Step 1: Failing unit tests** in `drafts.test.ts`, on a real project made with `CreativeStore` and a test git, like `local-sync.test.ts`:
  - `open seeds the latest version's primary formats and work/, and is idempotent`;
  - `path rules`: each hostile path from Review Focus 3 throws `DraftError('path-refused')`; a symlink created in the draft dir makes `write` and `read` refuse; `work/editor/x` and `brand/other.json` are refused in their drafts;
  - `size caps`: a 5 MiB + 1 byte write is refused; a total above 500 MiB is refused (use a stubbed size check, not a real 500 MiB file);
  - `edit replaces exactly one occurrence, else edit-not-unique`;
  - `save makes version N+1 with origin mcp, author, message, carried primaries, and deletes the draft`;
  - `save with invalid composition returns problems and writes nothing`;
  - `a newer version on an untouched format: save follows the server and succeeds`;
  - `a newer version on an edited format: save returns conflicts [format]; overwrite [format] saves`;
  - `work/ file changed on both sides is a conflict; deleted in draft and untouched upstream is deleted`;
  - `brand draft saves brand-kit.json after schema check`;
  - `sweep deletes drafts untouched for 14 days`.
- [ ] **Step 2: Failing platform tests** in `platform-mcp-drafts.test.ts`, through the MCP client:
  - `open_draft takes the creative lock via mcp; another member's write gets 423`;
  - `a viewer cannot open a draft`;
  - `another person cannot read my draft`;
  - `UI editor saves first, MCP save refuses on that format` (Review Focus 2);
  - `lock lapsed and taken by a colleague: the draft is kept, re-open takes the lock when free`.
- [ ] **Step 3: Run** `cd packages/core && npx vitest run test/drafts.test.ts test/platform-mcp-drafts.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement:**
  - `applyVersion` is the existing apply body, parameterised by origin and by a staging dir instead of the git quarantine.
  - `local-sync.test.ts` must stay green.
  - Validation uses `checkComposition`/`checkTargets` from `creatives/composition-contract.ts` and `brandKitSchema`.
- [ ] **Step 5: Run** the two files plus `npx vitest run test/local-sync.test.ts test/platform-plugin-sync.test.ts`, and in web the label test. Expected: PASS.
- [ ] **Step 6: Commit** `feat: server-side drafts for the remote MCP, saved as origin mcp versions`.

### Task 5: Preview from a link

Spec §5.6.

**Files:**
- Create: the `/p/:token` route and page in `packages/core/src/platform/mcp/links.ts`
- Modify:
  - `packages/core/src/creatives/previews.ts`: `mintDraftPreview(ref, draftDir: string, format: string, parentOrigin: string, locale)`, which serves a read-only draft folder;
  - `compositions/composition-server.ts` (session for a folder path);
  - core route `POST P/creatives/:c/draft/preview-session`;
  - route-policy and allow-list;
  - `platform/mcp/tools/drafts.ts` (`preview_draft`), `tools/versions.ts` (`preview_version`, created here or in Task 7, whichever comes first);
  - the platform's `uiOrigins` handling, so the platform origin is accepted as `parentOrigin`.
- Test: `packages/core/test/platform-mcp-preview.test.ts`

**Interfaces:**
- Produces:
  - `preview_draft({ workspace, project, creative, format }) → { url: '<origin>/p/<token>', expiresAt }`; `preview_version` takes the same arguments plus `version`.
  - The `/p/:token` page:
    - It sets `Content-Security-Policy` with `frame-src <PREVIEW_ORIGIN>`.
    - It embeds `<PREVIEW_ORIGIN>/<token>/runtime/index.html?mode=preview&parentOrigin=<PLATFORM_ORIGIN>` and drives play, pause and seek by postMessage, like `packages/mcp/src/preview-host.ts` does today. That file is the model to copy before Task 8 deletes it.
- Optional `snapshot`: skip this round (spec leaves it to the builder; ruling: skip, YAGNI).

- [ ] **Step 1: Failing tests:**
  - `preview_draft returns a /p link that serves an HTML host page with the runtime iframe`;
  - `the draft preview serves the draft's composition.json, not the version's`;
  - `an expired or unknown token gives a 404 page`;
  - `writing to the draft after minting is seen on renew` (the token reads the folder live; renewing is not required);
  - `/p pages need no cookie and never set one`.
- [ ] **Step 2: Run** `npx vitest run test/platform-mcp-preview.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it plus `npx vitest run test/platform-preview.test.ts test/platform-main.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): preview links for drafts and versions`.

### Task 6: Upload links, import from URL, signed downloads

Spec §5.7 and §5.8.

**Files:**
- Modify:
  - `packages/core/src/platform/mcp/links.ts`: `/u/:token` page and `POST /u/:token` multipart; `GET /d/:id/:name` and `GET /d/:id/zip` signed downloads;
  - `platform/db.ts`: migration v13, table `upload_links(token_hash TEXT PRIMARY KEY, user_id, workspace_id, project, scope, expires_at, created_at)`;
  - core: `POST P/assets/import-url`, which fetches with `providers/safe-url.ts` `downloadBytes`, the upload limits and the same registration as uploads;
  - route-policy and allow-list.
- Create: `packages/core/src/platform/mcp/tools/files.ts`
- Test: `packages/core/test/platform-mcp-links.test.ts`

**Interfaces:**
- Produces:
  - `upload_link({ workspace, project, scope: 'library'|'reference' }) → { url, expiresAt }` (15 min);
  - `upload_status({ workspace, project, link }) → { files: Array<{ name, size, path }> }`;
  - `import_from_url({ workspace, project, url, scope }) → { asset }`;
  - `signDownload(ws: string, project: string, downloadId: string, name: string | 'zip', expiresAt: number): string`: HMAC-SHA256 with a key derived from `SECRET_KEY` (label `mcp-download`). The URL shape is `<origin>/d/<ws>.<project>.<downloadId>/<name>?e=<expiresAt>&s=<sig>`.
  - Downloads stream through the core download route with an internal actor and are audited `export.downloaded`, `via: 'mcp'`.

- [ ] **Step 1: Failing tests:**
  - `upload link: browser page renders; multipart POST stores two files in the library; status lists them`;
  - `upload link refuses after 15 minutes, for another project, and above 50 files`;
  - `upload link works with curl -F` (inject with multipart, no cookie);
  - `import_from_url refuses private addresses and stores a public file` (stubbed transport);
  - `signed download: a valid link streams the file; tampered sig 403; after expiresAt 410; audited via mcp`.
- [ ] **Step 2: Run** `npx vitest run test/platform-mcp-links.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it plus `npx vitest run test/platform-downloads.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): upload links, import from URL and signed downloads for the remote MCP`.

### Task 7: The project-work tools

Spec §5.4 and §5.9. Each tool is a thin wrapper over existing routes through `ctx.call`. Every route used goes into `allow-list.ts`.

**Files:**
- Create: `packages/core/src/platform/mcp/tools/projects.ts` (projects, integrity, recent), `creatives.ts` (creatives, formats, variants), `versions.ts` (list, read paged, restore, duplicate format), `library.ts` (assets and references: list, read, update, delete, register), `brand.ts` (read, fonts), `services.ts`, `subtitles.ts`, `exports.ts`, `review.ts`, `locks.ts`, `jobs.ts`, `readouts.ts`
- Modify: `allow-list.ts`, `endpoint.ts` (register them)
- Test: `packages/core/test/platform-mcp-tools.test.ts`

**Interfaces:**
- Produces:
  - `waitForJob(ctx: McpContext, ws: string, jobId: string, ms = JOB_WAIT_MS): Promise<{ done: boolean; job: JobView }>` (polls `GET /api/w/<ws>/jobs` every 2 s).
  - Tools, with arguments always including `workspace` (id) and `project` (slug) where relevant:
    - `create_project`, `update_project`, `get_project`;
    - `list_creatives`, `create_creative` (never `generate: true`), `get_creative`, `update_creative`, `set_format_links`, `set_export_picks`, `archive_creative`, `unarchive_creative`, `delete_creative`;
    - `list_formats`, `create_custom_format`, `update_custom_format`, `delete_custom_format`;
    - `list_versions`, `read_version` (paged composition), `restore_version`, `duplicate_format`;
    - variants: `create_variant`, `discard_variant`, `restore_variant`, `use_variant_for_all`, `set_variant_pick`, `set_variant_layout`, `set_variant_direction`;
    - library: `list_assets`, `read_asset`, `update_asset`, `delete_asset`;
    - brand and services: `get_brand`, `fonts_fetch`, `generate_image`, `tts`, `sound_effect`, `music`, `list_voices`, `stock_search`, `stock_download`;
    - subtitles: `start_subtitles`, `get_subtitles`, `update_subtitles`, `mark_subtitles_timing_checked`;
    - `export` (returns signed download links from Task 6);
    - review: `create_review_link`, `set_review_link_status`, `regenerate_review_link`, `share_with_client`, `check_feedback`, `reply`;
    - locks: `list_locks`, `lock`, `unlock`, `request_takeover`, `answer_takeover`;
    - jobs: `wait_job`, `cancel_job`;
    - read-outs: `get_budget`, `get_usage`.
  - The paid tools (`generate_*`, `tts`, `sound_effect`, `music`, paid `start_subtitles`) use the protocol below; the wording is copied from today's `packages/mcp/src/tools/services.ts`:
    - without `confirm` they return the estimate and the sentence asking the person;
    - with `confirm: true` they need `max_usd` ≥ the estimate.

- [ ] **Step 1: Failing tests**, through the MCP client against a test platform with fake providers like the existing platform tests:
  - `create_creative then get_creative shows the brief and primary formats; no server agent job starts`;
  - `a viewer: list tools work, create_creative is refused with the UI's message`;
  - `generate_image without confirm returns the estimate and spends nothing; confirm with max_usd below the estimate is refused; confirm within it spends and lands in assets`;
  - `export of a slow render returns {done:false, job}; wait_job returns the signed links` (Review Focus 5; controlled runner);
  - `share_with_client, check_feedback and reply reach the review routes and audit via mcp`;
  - `request_takeover then answer_takeover through two connections`;
  - `every route in allow-list.ts is used by at least one tool, and no tool calls a route outside it`: a static test that imports the registry and the list.
- [ ] **Step 2: Run** `npx vitest run test/platform-mcp-tools.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the tool files. Write the descriptions for a model that has never seen Motion Studio: one or two sentences, plus the rule it must not miss.
- [ ] **Step 4: Run** it plus `npx vitest run test/platform-mcp-*.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): remote MCP tools for the project work`.

### Task 8: Retire the local plugin, docs, 0.3.0

Spec §5.10 and §5.11, and the user's decision that old plugin tokens stop at 0.3.0.

**Files:**
- Modify: `platform/db.ts`, migration v14, which runs `UPDATE api_tokens SET revoked_at = <now> WHERE revoked_at IS NULL` and drops `oauth_codes` (the plugin codes). Keep `api_tokens` for history.
- Delete:
  - `platform/plugin-tokens.ts`, `platform/oauth-routes.ts`, `platform/git-routes.ts`, `platform/git-gateway.ts`;
  - their tests: `platform-plugin-*.test.ts`, `platform-oauth.test.ts`, `platform-git-gateway.test.ts`;
  - the `/sync` route, its route-policy row, and the git-quarantine path in `local-sync.ts` (keep `applyVersion`);
  - `packages/mcp`, `plugin/server`, `packages/mcp/test/bundle.test.ts`;
  - the `motion-studio-mcp` branch in the Task 1 handlers.
- Modify:
  - `guards.ts`: `pluginMayReach` and `pluginSignIn` are removed; Bearer `ms_` gives 401 `plugin-retired` with a localized message saying to add the connector;
  - delete `<DATA_DIR>/plugin-git` on start (one-time, logged);
  - web: remove the plugin tokens section from Account; Connections stays;
  - `plugin/`: `.claude-plugin/plugin.json` 0.3.0, no `mcpServers`; `skills/motion-studio/SKILL.md` and `commands/{clone,export,feedback}.md` rewritten for the remote tools. `clone` becomes `open` (open a creative's draft). The skill's first section says: if the `motion-studio` tools are missing, run `claude mcp add --transport http motion-studio https://<your server>/mcp`;
  - `.claude-plugin/marketplace.json` version;
  - versions 0.3.0 in the root `package.json`, `apps/desktop/package.json` and `plugin/.claude-plugin/plugin.json`;
  - `.github/workflows/release.yml` tag check (the list of files read stays these three);
  - docs: `README.md`/`README.it.md` (Claude section: connector in claude.ai, Settings → Connectors → Add custom connector, URL `<server>/mcp`; Claude Code command), `site/src/guide.html` (the plugin chapter becomes «Collegare Claude»), `docs/self-hosting.md`/`.it.md` (the `/mcp`, `/p`, `/u`, `/d` and `/.well-known` paths must reach the server through the proxy; Caddy and nginx samples updated if they filter paths). Keep `site/test/readme.test.mjs` green.
  - `docs/decisions-log.md`: one entry for the remote MCP, with the user's decisions (one remote MCP, the person's Claude does the creative work, no administration, old plugin tokens off at 0.3.0).
- Test: `packages/core/test/platform-plugin-retired.test.ts`, the docs tests

- [ ] **Step 1: Failing tests:**
  - `after the migration every ms_ token is revoked and Bearer ms_ gives 401 plugin-retired`;
  - `/git/<ws>/<slug>.git/info/refs gives 404`;
  - `POST /api/w/<ws>/projects/<slug>/sync gives 404`;
  - `plugin.json is 0.3.0 and declares no mcpServers`;
  - `README mentions /mcp and the claude mcp add command`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement** the removals and docs. Then run `pnpm -r exec tsc --noEmit` (or the repo's typecheck script) until clean.
- [ ] **Step 4: Run** the full suites:
  - `cd packages/core && npx vitest run` (known: `render-scale.chrome` fails only on this Mac);
  - `cd packages/web && MS_LAYOUT_CHROME=1 npx vitest run`;
  - `node --test site/test/*.test.mjs`;
  - `node --test scripts/check-release-assets.test.mjs`.

  Expected: PASS apart from the known Mac-only test.
- [ ] **Step 5: Commit** `feat!: retire the local plugin MCP and /git; release 0.3.0 docs and versions`.

### Task 9: Live checks and release (controller only, with the user)

- [ ] Merge, push and deploy each need the user's yes. Shared host rule: changes to Caddy need an explicit yes; reload Caddy, never restart it.
- [ ] On the live server, check the paths `/mcp`, `/.well-known/*`, `/oauth/*`, `/p/*`, `/u/*` and `/d/*` through Caddy.
- [ ] With the user, from claude.ai (Settings → Connectors → Add custom connector → `https://motionstudio.thecove.it/mcp`):
  - sign in;
  - `list_projects`;
  - create a test creative in The Cove;
  - open a draft, edit and validate;
  - `preview_draft` (open the link on a phone);
  - save and see the version «Claude · <name>» in the app;
  - export and open the download link.
- [ ] The same from the Claude desktop app, and from Claude Code with `claude mcp add --transport http motion-studio https://motionstudio.thecove.it/mcp`.
- [ ] Clean up the test creative.
- [ ] Release: tag `v0.3.0` (yes #1), draft check (no `latest*.yml`), make it public (yes #2).
