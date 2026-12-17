# Remote MCP: Motion Studio from claude.ai, the Claude apps and Claude Code

Status: draft for the user's approval · 2026-12-17 · follows the 0.2.0 server release.

## 1. Intent

A Motion Studio server today can be driven in two ways: the web/desktop UI, where the creative work is done by the
server's own Claude Code with the workspace's Claude account, and the Claude Code plugin, which clones a project to the
person's computer and pushes local edits back.

The user wants **one MCP, hosted by the server**, that works the same from claude.ai (web), the Claude desktop and
mobile apps, and Claude Code. Through it a person does **everything a workspace member can do on projects from the
UI**, and the creative work is done by **the person's own Claude** (their subscription), not the server's Claude
account. The results land on the server as normal versions, so the workspace stays in sync.

The user's words: «utilizzando l'mcp si può fare tutto quello che si farebbe dall'interfaccia e in più il "claude"
utilizzato invece che essere quello sul server è quello personale dell'utente».

## 2. Goals, non-goals, anti-goals

Goals
- A Streamable HTTP MCP endpoint at `<PLATFORM_ORIGIN>/mcp`, addable as a custom connector in claude.ai and the Claude
  apps, and with `claude mcp add --transport http` in Claude Code.
- Sign-in with the server's own accounts (password + TOTP), through the standard connector OAuth.
- Project work from the UI, as tools: projects, creatives and briefs, formats, versions, variants, library assets,
  brand kit, paid and free services, subtitles, exports, review links and client feedback, locks.
- Editing creative files **on the server**, in a draft owned by the person, that becomes a normal version on save.
- A preview and downloads that open from a link in claude.ai or on a phone.
- Files on the person's computer are allowed but never required.

Non-goals (this round)
- Administration: people and invites, keys/secrets, budgets (writes), Claude accounts, queue limits, codebases and git
  credentials, workspace settings, trash, audit. Decided by the user: they stay in the UI.
- Starting the **server's** Claude Code from the MCP (chat turns, variant runs, brand analysis, brief sessions). The
  point is that the person's Claude does the work; the server's account is not spent through the MCP.
- A local working copy for Claude Code (approach 2 below). It can be added later.

Anti-goals (would be a failure even if it works)
- A connector token that can reach administration, even for an admin.
- A path by which the MCP writes outside the draft, the brand files or the library, or reads outside the project.
- Versions saved from the MCP that skip the validation every other version passes.
- Two people silently overwriting each other: the existing creative locks still decide who writes.

## 3. Constraints (from the code and from the connector docs)

- Server: Fastify 5 platform app (`packages/core/src/platform`), per-workspace core apps reached in-process
  (`host.forward`), roles from `route-policy.ts`, creative/project locks enforced on every write
  (`workspace-host.ts`). The MCP reuses these, it does not reimplement them.
- `@modelcontextprotocol/sdk` 1.32.x (today only in `packages/mcp`) provides the Streamable HTTP transport.
- Connector requirements (claude.com/docs/connectors/building, read 2026-12-17):
  - HTTPS on 443. Unauthenticated calls answer `401` with `WWW-Authenticate: Bearer resource_metadata="…"`.
  - RFC 9728 protected-resource metadata whose `resource` equals the URL the user enters. RFC 8414 authorization
    server metadata.
  - Client identification by Client ID Metadata Documents (preferred; needs `client_id_metadata_document_supported`
    and `"none"` auth) or Dynamic Client Registration.
  - PKCE S256. `/token` accepts `application/x-www-form-urlencoded`.
  - Refresh tokens: Claude refreshes on 401 and before expiry. Rotate them for public clients; a dead one answers
    `invalid_grant`.
  - Redirects: exactly `https://claude.ai/api/mcp/auth_callback` for the hosted apps; loopback `http://localhost:<port>/callback`
    and `http://127.0.0.1:<port>/callback` for Claude Code.
  - Calls come from Anthropic's cloud. Endpoints answer within 10 s.
  - Tool results up to about 150k characters in claude.ai, and about 25k tokens by default in Claude Code. Tool
    calls time out at 240 s in claude.ai.
  - Image results are supported. Whether claude.ai honours server `instructions` is not documented.
- Today's OAuth (`oauth-routes.ts`, `plugin-tokens.ts`):
  - It accepts only loopback redirects, reads the token request as JSON only, and has no refresh tokens, no client
    registration, no metadata and no scopes.
  - `ms_` tokens last 90 days and carry the person's full role.
- Today's preview page is an iframe meant to sit inside the web UI (`frame-ancestors`, postMessage `play`). A bare link
  does not play. Server preview sessions exist only for saved versions.
- Downloads are Bearer-only (24 h). A link opened from claude.ai in a browser has no Bearer.
- Asset uploads are multipart (200 MiB/file). JSON-RPC has no multipart.

## 4. Approaches (chosen with the user)

1. **Tools on the server's files, the same for every client.** The MCP offers the UI's project actions plus file tools
   on a server-side draft (list, read, write, edit, delete, validate, preview, save). Files from the computer arrive by
   a short-lived upload link. Exports leave by download links. One path to build, test and maintain. Claude Code edits
   through the MCP instead of its own file tools: a little slower on big edits. **Chosen.**
2. Approach 1 plus the local working copy for Claude Code (clone/pull/push and local preview kept in the plugin). It is
   faster for big jobs, but there would be two ways of working, two sets of locks and conflicts, and today's local code
   to keep. Left for later, if the user misses it.
3. Coarse tools only: whole composition in, validation out. Few tools, but fragile on large creatives and no targeted
   edits. Dropped.

## 5. Design

### 5.1 Endpoint and transport
- `POST/GET/DELETE <PLATFORM_ORIGIN>/mcp`, Streamable HTTP from the MCP SDK, mounted in the platform Fastify app.
  - It is stateless: no server-side MCP session is needed for correctness.
  - All state lives in the database and on disk: drafts, locks, jobs.
- Every call carries a connector access token. A missing or bad token answers `401` with the `WWW-Authenticate`
  pointer (§5.2).
- Tools act **as the signed-in person**. They call the existing workspace routes in-process with that identity, so
  roles, locks, budgets, audit and validation are the ones the UI gets. Audit rows say `via: mcp` and the client's
  name.
- The MCP never reaches an administration route. An allow-list of routes the MCP tools use is enforced at the
  in-process call, for admins too.

### 5.2 Sign-in (OAuth 2.1 authorization server on the platform)
- Metadata routes:
  - `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp` (resource =
    `<PLATFORM_ORIGIN>/mcp`);
  - `/.well-known/oauth-authorization-server`.
- Clients:
  - CIMD: an `https` `client_id` URL is fetched, with the safe-url checks, 5 s timeout, small size cap and cache. Its
    `redirect_uris` must include the request's redirect.
  - DCR at `/oauth/register` for clients that do not use CIMD: public clients only, registered redirect URIs,
    rate-limited.
- Redirects allowed:
  - `https://claude.ai/api/mcp/auth_callback`;
  - loopback `localhost`, `127.0.0.1` and `[::1]` on any port, path `/callback`;
  - Other `https` redirects only if the client's metadata names them **and** the server admin adds the host to an
    allow-list setting (empty by default; builder's call whether this ships now).
- Consent: the existing `/#/connect` screen. It needs a full session, TOTP on, and a fresh 6-digit code, as today. It
  shows the client's name and where it will redirect.
- Token endpoint:
  - It accepts form-encoded and JSON bodies and answers RFC 6749 error shapes.
  - Grants: `authorization_code` (PKCE S256 required) and `refresh_token`.
- Tokens (my call):
  - The access token lasts 1 hour. The refresh token is rotated on each use and lasts 30 days from its last use.
  - Reuse of a rotated refresh token revokes the whole connection.
  - One scope, `projects`. Tokens are bound to the resource `<PLATFORM_ORIGIN>/mcp` and are refused on `/git` and
    elsewhere.
- Reach (my call): one connection reaches every workspace the person belongs to, with their role in each, like the
  plugin today. No workspace choice at consent.
- Account page: each connection is listed with name, client and last use, and can be disconnected. Disabling a user
  revokes everything, as today.

### 5.3 What the person's Claude learns
- Server `instructions`, at most 4 096 characters: what Motion Studio is, the draft loop, the paid-service rule, and
  "call `guide` first".
- A `guide` tool (and the same text as MCP prompts/resources) serves:
  - the composition contract (`CONTEXT_MD`);
  - the JSON schema (`compositionSchemaFile()`), by section on request so it fits Claude Code's output limit;
  - the review loop and the paid-service protocol, adapted from today's plugin skill.
- Tool descriptions carry the rules that must not be missed: never confirm a paid call by itself, reply to every
  client note in the link's language.

### 5.4 Tools (project work)
Names are the builder's. Each tool maps to existing routes unless marked **new**. All take `workspace` and `project`
where needed; `list_projects` returns the ids.

- Account: `whoami` (person, workspaces, roles), `list_projects`.
- Projects: create, read, update name, description and icon; read integrity and accept it.
- Creatives:
  - list (with archived), create with title and brief (with no server agent start), read (versions, formats,
    statuses), update brief and title, format links, export picks, archive and unarchive, delete (member, as in the UI);
  - recent creatives.
- Formats: catalog, custom formats (create, update, delete), the creative's primary formats.
- Versions: list, read a version's composition (paged), restore a version, duplicate a format instance.
- Variants: create, discard, restore, use-for-all, picks, layout, direction. Editing a variant is a draft on that
  variant.
- Library: list assets and references, update metadata, delete, register.
  - **new** `upload_link` (§5.7);
  - **new** `import_from_url` (server fetches a public URL with the safe-url checks and the upload limits);
  - read an asset (images returned as MCP image content, downscaled; other files as metadata).
- Brand: read the brand kit and guidelines; edit them through a project draft (§5.5, `@project` lock); fonts from
  Google Fonts.
- Services: `generate_image`, `tts`, `sound_effect`, `music` with today's estimate → person's OK → `confirm` +
  `max_usd` protocol; `list_voices`, `stock_search`, `stock_download`; outputs land in the project's assets.
- Subtitles: start (with the method choice and the same paid protocol), read, edit a language, mark timing checked.
- Exports: export a creative (renders what is missing) → **new** download links (§5.8).
- Review: create a link, change its status, regenerate it, publish a round (`share_with_client`), `check_feedback`,
  `reply` to a note.
- Locks: list, take, release, ask for takeover, answer a takeover request.
- Jobs: `wait_job` (§5.9), cancel a job.
- Read-outs: the workspace's budget and month spend, usage, the render engine status.

Not in this round (they need the server's agent or are rarely used; builder may list them in a follow-up):
localization (translations), video analyses, brief sessions (AI briefing), store pack, codebase-linked creatives.

### 5.5 Drafts: editing files on the server (**new**)
- `open_draft(creative, formats?)` (or `open_brand_draft(project)`):
  - takes the creative lock (or `@project`) for the person, as the UI does;
  - creates the person's draft seeded from the latest version's compositions of the requested primary formats (all
    primaries if omitted);
  - returns the draft id, the base version and the file list.
  - Re-opening returns the existing draft.
- Draft location: outside git and outside `outputs/`, e.g. `.studio/drafts/<userId>/<creative>/`. It is the person's
  own; another member cannot see it. One draft per person per creative.
- File tools, all paths relative to the draft and checked:
  - no `..`, no absolute paths, no symlinks;
  - writable only under `compositions/<primary format>/**`, `work/**` (except `work/editor`, `work/tmp`), and for
    brand drafts `brand/brand-kit.json` and `brand/guidelines.md`;
  - the tools: `list_files`, `read_file` (text; images as image content; ranges for large files), `write_file` (text,
    or base64 up to 5 MiB for small binaries), `edit_file` (replace one exact, unique string), `delete_file`,
    `copy_from_assets` (copy a library asset into a composition's `assets/`).
  - Reading the rest of the project (assets list, brand, earlier versions) goes through the read tools in §5.4, not the
    file tools.
- `validate_draft`: the same checks a version gets (`checkComposition` and `checkTargets`, brief duration, brand-kit
  schema), returning every problem.
- `preview_draft(format)`: a preview link (§5.6).
- `save_draft(message)`:
  - validates;
  - if a newer version appeared since the base, moves the draft forward like `rebase_draft` (untouched formats follow
    the server, edited ones are kept) and refuses only on conflicts (below);
  - otherwise writes `outputs/v<N+1>`, carries the other primaries, commits by the person and appends the version.
  - Origin: **new** `mcp`, labelled «Claude · <name>» in the UI; `madeOutsideAgent` true.
  - Then releases the lock and deletes the draft.
  - It reuses `LocalSyncService.apply`'s steps, without git transport.
- `discard_draft`.
- Lock life while drafting (my call, after the builder check): a stateless MCP cannot heartbeat between calls, so
  locks held through a draft get their own timer. Other MCP writes (export, brief, review…) lock like the UI
  (2-minute expiry), so they never leave a long lock behind.
  - No 2-minute expiry. The lock lapses after 15 minutes without an MCP call; **the draft is kept**.
  - Today's rules stay for colleagues: after 10 minutes without calls a colleague takes the lock at once, and a
    takeover request with no answer passes the lock after 2 minutes. So a colleague who asks never waits more than
    2 minutes.
  - The person's Claude learns it at the next call ("someone took the creative; your draft is kept; save will tell you
    if it changed"). Re-opening takes the lock again; `save_draft` re-checks the base.
- Conflicts (my call): nothing from a colleague is ever overwritten silently.
  - The draft records what it was seeded from (the base version, and the hash of every file it copied, including
    `work/`, which is seeded from the creative's current `work/`).
  - On save or `rebase_draft`, a format or `work/` file that the person changed **and** that changed on the server
    since the seed is a conflict: save refuses and names each one.
  - The person's Claude then either drops its edit to that file, or re-applies it on the new content after a rebase,
    or, only after asking the person, passes `overwrite: [<format or path>]`.
  - Files the person did not touch follow the server. Files deleted in the draft are deleted on save; the same
    conflict rule applies.
- Drafts untouched for 14 days are deleted by the existing sweep.

### 5.6 Preview from a link (**new**)
- A preview page on the **platform origin**: `/p/<token>`.
  - It needs no login; the token is a 30-minute capability.
  - It hosts the existing sandboxed runtime iframe from `PREVIEW_ORIGIN` and drives play, pause and seek, as the UI
    and the plugin's local host page do.
  - It works for a saved version and for a draft. The composition server learns to serve a draft folder read-only.
- `preview_draft` and `preview_version` return the link.
- Optional: a `snapshot` tool returning a few still frames as images, so the person's Claude can see its own work
  without a browser. Builder's call, using the render engine's frame capture.

### 5.7 Files from the person's computer (**new**)
- `upload_link(project, scope=library|reference)` returns a link valid 15 minutes, for one person and one project:
  - opened in a browser, a small page to pick files;
  - used by a program, `PUT`/multipart with the same limits as today (200 MiB/file, 50 files).
  - Claude Code can use it with `curl`; from claude.ai the person opens it.
  - `upload_status` lists what arrived.
- `import_from_url` covers files already online.

### 5.8 Downloads from a link (**new**)
- `export` returns, for each file and for the zip, a signed link on the platform origin, valid while the download
  exists (24 h). The link is bound to that download, and use is audited as `export.downloaded` (via mcp).

### 5.9 Long work
- Renders, exports, generations and subtitles are server jobs.
- A tool that starts one waits up to about 200 s (under claude.ai's 240 s limit). If the job is not done, the tool
  returns its id, and `wait_job(id)` waits another slice.
- Progress notifications are sent where the client supports them. They are not relied on.

### 5.10 The Claude Code plugin
- The plugin's local MCP (clone, pull, push, local preview) is retired; its other tools exist remotely.
- The plugin keeps the skill and the slash commands, rewritten for the remote tools.
- The README and the guide tell Claude Code users to run `claude mcp add --transport http motion-studio
  https://<server>/mcp`. The server URL differs per installation, so the plugin cannot ship it.
- Decided by the user: at 0.3.0 the old plugin tokens stop working. The upgrade revokes every existing `ms_` plugin
  token and removes the `/git` endpoint, the plugin quarantine repos and the `/oauth` loopback flow that issued
  full-role tokens. Anyone on plugin 0.2.0 adds the connector instead. Projects already pushed from the plugin keep
  their `local` versions.
- Version: release 0.3.0 (server, desktop, plugin).

### 5.11 UI touches
- Account → Connections: list and disconnect connectors (§5.2).
- Version label «Claude · <name>» for origin `mcp`.
- Locks held through the MCP show "via Claude" like today's "via plugin".
- A short "Connect Claude" help in Account: the URL to paste in claude.ai (Settings → Connectors → Add custom
  connector) and the Claude Code command.

## 6. Security notes
- Tokens are bound to `/mcp`. The allow-list of routes means no admin reach. Viewers can read but not write, as in the
  UI.
- CIMD fetches go through the safe-url checks: no private addresses, a 5 s timeout, a size cap.
- Rate limits: per token on `/mcp` (builder sets the numbers), per IP on `/oauth/*`.
- File tools: path checks, size caps per file and per draft (the composition limits: 500 MiB folder, 5 MiB
  `composition.json`), no symlinks, no executable surface. The draft is never served except by the preview server,
  read-only.
- Upload and download links are single-purpose capabilities, short-lived and audited.
- Paid calls keep the server-side budget gate. The MCP adds nothing that can bypass it.

## 7. Testing
- Unit tests for the OAuth server: metadata, CIMD, DCR, PKCE, form bodies, refresh rotation and reuse detection, and
  the redirect rules.
- Tool tests through an in-process MCP client against a test platform: roles, locks, the draft lifecycle (open, edit,
  validate, save, conflict, rebase, lock lapse), the admin allow-list, uploads and downloads.
- An end-to-end check on the live server with the user, from claude.ai, the Claude app and Claude Code: connect,
  create a creative, edit a draft, preview, save, export, review link.

## 8. Left to the builder
- Exact tool names, argument shapes and paging.
- Draft storage format and sweep details.
- Whether `snapshot` and the admin redirect allow-list ship in this round.
- Rate-limit numbers.
- How the in-process calls are made (inject vs direct service calls), as long as roles, locks, budgets and audit are the
  UI's.

## 9. My calls to check
1. Access token 1 h, refresh 30 days sliding, single scope.
2. New version origin `mcp`, labelled «Claude · <name>».
3. MCP locks: no 2-minute expiry, released after 15 minutes without calls (colleagues still get them in 2 minutes by
   asking); drafts kept 14 days; conflicts refuse and name the file, overwrite only on an explicit flag.
7. One connection reaches all the person's workspaces.
4. Local plugin MCP retired; plugin keeps skill and commands. (Old plugin tokens and `/git` end at 0.3.0: the user's decision.)
5. Localization, video analyses, brief sessions and store pack are out of this round.
6. Release number 0.3.0.
