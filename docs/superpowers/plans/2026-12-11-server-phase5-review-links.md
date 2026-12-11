---
stubwise:
  project: motionstudio
  ticket: 1  # https://stubwise.thecove.it/#/p/MOST/tasks?task=MOST-1
---

# Server Phase 5 — Client Review Links Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a client with no account opens `/r/<token>` and watches the rendered videos and images of a creative. They leave notes pinned to a moment and a point of the frame, then approve or ask for changes. The team sees all of it in a new "Cliente" tab. The server agent reads the notes, applies the changes, publishes the next version on the same link with a changelog in the client's language, and answers every note.

**Architecture:**
- **The platform owns the review data.** A new `ReviewStore` (`platform/review-store.ts`) keeps links, rounds, notes, replies and views in the platform database.
- **The core only renders and copies.** A new optional seam `ServerDeps.review: ReviewHooks`, filled per workspace by `WorkspaceHost` like `runHooks`, lets a core job publish a round and lets the bridge tools read and answer notes. Without the seam (the single-user core), the review routes and tools do not exist.
- **Publishing is a core job** of a new kind, `review-publish`. It renders what is missing through the existing export preparation, copies the chosen files into `creatives/<c>/outputs/review/<roundId>/`, waits until the project is in the bucket, then records the round through the seam. `outputs/` is already git-ignored and mirrored, so the copies are on S3 and never in git.
- **Public routes** (`/api/review/:token/*`, `/r-media/*`) sit on the platform root app, outside the guarded scopes, like the invite routes. The token in the path is the capability. Media are served by the server with HMAC-signed, expiring URLs.
- **The client page** is a second Vite entry (`review.html`, `src/review/`). It has no shell, no session and no socket.

**Tech Stack:** TypeScript, Node ≥ 22.13 (`node:sqlite`), Fastify 5, React 19, Vitest/jsdom. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-10-server-workspaces-design.md`. This plan covers phase 5 of §21:
- §2.13, review links now;
- §8, the tables `review_links`, `review_rounds`, `review_notes`, `review_replies`;
- §9: viewers see client notes and download what is produced;
- §12: review media are on S3 and served only by the server;
- §13: client actions (open, notes, approval) and team link actions in the audit;
- §14, all of it, for the server agent. The plugin's `share_with_client`, `check_feedback` and `reply` come in phase 7 and reuse this phase's seam.

Phases 1–4 and decisions 1992–2128 describe what exists.

## Execution model
- Worktree and branch `feat/server-review-links` from `main` (f1289807). Tasks in order; the orchestrator merges only when the user asks.
- Stubwise: same ticket MOST-1. When execution starts, attach a short pointer to this plan with `set_plan`.
- No external account is needed. The live check of Task 7 uses the Claude test token in `.env` (`CLAUDE_TEST_OAUTH_TOKEN`), added through the admin route as in phase 4. The token stays test-only: accounts are managed only from the browser.

## Global Constraints
- Node ≥ 22.13, pnpm, TypeScript strict, Fastify 5, React 19, Vitest. **No new dependency.**
- Every user-facing string goes through i18n, in both `en` and `it` (core: `packages/core/src/i18n/*.ts` through `t()`; web and the client page: `packages/shared/src/i18n/{en,it}.ts`). The Italian is plain, with no jargon. The client page uses the link's language, never the team's.
- Database: one migration, `SCHEMA_VERSION` 7 → 8, in `packages/core/src/platform/db.ts`.
- **Tokens.**
  - A review token is `randomToken(32)` from `platform/crypto.ts` (base64url, 43 characters).
  - It is stored twice: as `token_hash` (`sha256`) for lookup, and as a `seal`ed copy, so the team can copy the link again.
  - It never appears in a log, an audit entry, an error message or a media URL.
  - Regenerating it gives a new token and increments `generation`. The old token answers 404 at once, and every media URL signed for the old generation stops working.
- **Public answers.** An unknown token, a disabled link, or a link whose creative or project no longer exists all answer the same 404 `{ code: 'review-not-found' }`. The client page shows the same message for all of them: «Questo link non è più attivo».
- **Link states:** `open` (the client watches and writes), `read-only` (the client watches; writes answer 409 `review-read-only`), `disabled` (404).
- **Round states:** `open` → `sent` (the client pressed Approva or Chiedi modifiche) → `imported` (the first team or agent reply on a sent round).
  - Only the newest round takes client writes, and only while it is `open`.
  - An older round still `open` is shown to the team as «Non rivisto: è uscita una versione più nuova».
- **Limits** (validated on the server; 400 `bad-request` past them):
  - note text 1–5000 characters;
  - client name 1–80;
  - decision message 0–5000;
  - at most 300 notes per round;
  - changelog 0–20,000;
  - at most 20 files per round.
- **Rate limits** (`ctx.rateLimit`, keyed by `req.ip`):
  - `GET /api/review/:token`: 120 a minute;
  - writes: 30 a minute;
  - media: 600 a minute.
- **Media URLs:**
  - `/r-media/<linkId>/<roundId>/<file>?s=<exp>.<mac>`;
  - HMAC-SHA256 over `"<linkId>\n<generation>\n<roundId>\n<file>\n<exp>"`, keyed by `hkdf(SECRET_KEY, 'review-media')` (`node:crypto`), so the URLs survive a restart;
  - TTL 6 h; the page renews them by reading the state again.
  - Headers: `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, `Referrer-Policy: no-referrer`, `Cache-Control: private, max-age=3600`.
  - Range requests answer 206.
- **Audit actions:**
  - team: `review.link.created`, `review.link.status`, `review.link.regenerated`, `review.published`, `review.replied`;
  - client (`actorType: 'client'`, `actorLabel` = the client's name or «Cliente»): `review.opened` (once per client and round), `review.note.added`, `review.note.changed`, `review.note.removed`, `review.sent` (details: decision);
  - details name the link by id and the round by number, never by token.
- **Socket message:** `{ type: 'review'; project: string; scope: string; event: 'link' | 'published' | 'note' | 'sent' | 'replied' }`, where `scope = lockScopeOf(creative)`. It is broadcast with `WorkspaceHost.broadcast`.
- **One link per creative group:** the key is `(workspace, project, scope)`, and a variant's rounds name which variant they show.
- Run `pnpm typecheck` and `pnpm test` (root) green at the end of every task. Known load flakes (render-process.chrome, export-jobs and the others in the phase 4 notes) pass alone.

## Review Focus
1. **The client opens an old link:** after a regeneration, a disable, or the creative's deletion, they get the same calm 404 page and never a stack trace or a hint of why. Tests in Task 3.
2. **A long video:**
   - the client seeks (Range 206);
   - the client pauses for more than 6 h: the media URL expires, and the page reads the state again and resumes at the same time without losing the note being written.

   Tests in Task 3 (server) and Task 6 (page).
3. **Two people of the client share one link with different names:** each edits and deletes only their own notes, matched by the page's client key. Test in Task 3.
4. **The team publishes while the client is still writing on the previous round:** the old round's notes stay; the client's next write to the old round answers 409 `review-round-closed`; the page reloads on the new version and shows «Novità nella versione N». Tests in Tasks 1 and 3.
5. **The server's disk was emptied (a restore):** opening a link hydrates the workspace from the bucket before serving. Media of a round still play, because the copies are in the mirrored `outputs/`. Test in Task 3 with `MemoryObjectStore`.

---

### Task 1: Review store and migration v8

**Files:**
- Create: `packages/core/src/platform/review-store.ts`
- Modify: `packages/core/src/platform/db.ts` (migration 8), `packages/shared/src/platform.ts` (views)
- Test: `packages/core/test/platform-review-store.test.ts`

**Interfaces:**
- Tables (migration 8). Every one of them has `workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE`:
  - `review_links (id TEXT PK, workspace_id, project TEXT, scope TEXT, token_hash TEXT UNIQUE, token_sealed TEXT, generation INTEGER, status TEXT CHECK (status IN ('open','read-only','disabled')), locale TEXT CHECK (locale IN ('it','en')), created_by TEXT, created_at INTEGER, UNIQUE(workspace_id, project, scope))`;
  - `review_rounds (id TEXT PK, link_id REFERENCES review_links ON DELETE CASCADE, number INTEGER, creative TEXT, version INTEGER, files_json TEXT, changelog TEXT, status TEXT CHECK (status IN ('open','sent','imported')), decision TEXT NULL CHECK (decision IN ('approved','changes')), message TEXT NULL, sent_by TEXT NULL, sent_at INTEGER NULL, imported_at INTEGER NULL, published_by TEXT, published_at INTEGER, UNIQUE(link_id, number))`;
  - `review_notes (id TEXT PK, round_id REFERENCES review_rounds ON DELETE CASCADE, file TEXT, t REAL NULL, x REAL NULL, y REAL NULL, text TEXT, author TEXT, client_hash TEXT, status TEXT CHECK (status IN ('open','resolved','answered')), created_at INTEGER, updated_at INTEGER)`;
  - `review_replies (id TEXT PK, note_id REFERENCES review_notes ON DELETE CASCADE, status TEXT CHECK (status IN ('resolved','answered')), text TEXT, author_type TEXT CHECK (author_type IN ('user','agent')), author_label TEXT, created_at INTEGER)`;
  - `review_views (round_id, client_hash, first_at, PRIMARY KEY(round_id, client_hash))`.
- Shared views (`packages/shared/src/platform.ts`):
  ```ts
  export type ReviewLinkStatus = 'open' | 'read-only' | 'disabled';
  export type ReviewRoundStatus = 'open' | 'sent' | 'imported';
  export interface ReviewFile { key: string; format: string; locale: string | null; kind: 'video' | 'image';
    name: string; width: number; height: number; durationSec: number | null; sha256: string }
  export interface ReviewReplyView { id: string; status: 'resolved' | 'answered'; text: string; author: string; at: number }
  export interface ReviewNoteView { id: string; file: string; t: number | null; x: number | null; y: number | null; text: string;
    author: string; status: 'open' | 'resolved' | 'answered'; at: number; replies: ReviewReplyView[] }
  export interface ReviewRoundView { id: string; number: number; creative: string; version: number; files: ReviewFile[];
    changelog: string; status: ReviewRoundStatus; decision: 'approved' | 'changes' | null; message: string | null;
    sentBy: string | null; sentAt: number | null; publishedAt: number; viewedAt: number | null; notes: ReviewNoteView[] }
  export interface ReviewLinkView { id: string; url: string; status: ReviewLinkStatus; locale: 'it' | 'en'; createdAt: number;
    rounds: ReviewRoundView[] }
  ```
- `class ReviewStore`:
  - The constructor takes `(store: PlatformDb, secretKey: Buffer, now?: () => number)`.
  - Methods:
    - `create(ws, project, scope, locale, by: PlatformActor): { link: ReviewLinkView; token: string }`; a second link for the same key throws 409 `review-link-exists`;
    - `ofScope(ws, project, scope, origin: string): ReviewLinkView | null`, which rebuilds `url = origin + '/r/' + unseal(token_sealed)`;
    - `setStatus(linkId, status)`;
    - `regenerate(linkId): string`;
    - `resolve(token): { link: LinkRow; ws: string; project: string; scope: string } | null`, which returns null for an unknown token or a disabled link;
    - `addRound(linkId, input: { creative, version, files: ReviewFile[], changelog, by: PlatformActor }): ReviewRoundView`, numbered from 1;
    - `currentRound(linkId): ReviewRoundView | null` (the newest);
    - `addNote(roundId, input: { file, t, x, y, text, author, clientKey }): ReviewNoteView`;
    - `changeNote(noteId, clientKey, text)`;
    - `removeNote(noteId, clientKey)`; both refuse a different client key with 403 `review-not-yours`;
    - `send(roundId, input: { decision, message, author })`;
    - `reply(noteId, input: { status, text, authorType, authorLabel })`, which sets the note's status and turns a `sent` round into `imported`;
    - `markViewed(roundId, clientKey): boolean`, true the first time.
  - Errors use `PlatformError` with new codes added to `PlatformErrorCode`: `review-not-found` 404, `review-link-exists` 409, `review-read-only` 409, `review-round-closed` 409, `review-not-yours` 403, `review-too-many-notes` 409, `review-no-link` 409, `review-media-expired` 403.
  - `client_hash = sha256(clientKey)`; the client key itself is never stored.
- Ruling: `x` and `y` are both null or both in [0, 1]; `t` is null or ≥ 0. `file` must be one of the round's file keys, otherwise 400.

- [ ] **Step 1: Failing tests:**
  - `create stores the token only hashed and sealed; ofScope rebuilds the url; a second link for the scope is 409`;
  - `resolve: unknown and disabled are null; read-only resolves`;
  - `regenerate: the old token resolves to null, the new one resolves, generation is incremented`;
  - `rounds are numbered per link; only the newest open round takes notes; an older open round answers review-round-closed` (Review Focus 4);
  - `a note with only x, x outside 0..1, or an unknown file is refused`;
  - `changeNote/removeNote by another client key is review-not-yours` (Review Focus 3);
  - `send closes the round to client writes; reply sets the note status and moves a sent round to imported`;
  - `the 301st note is review-too-many-notes`;
  - `markViewed is true only the first time per client`;
  - `migration 8 applies on a v7 database; SCHEMA_VERSION is 8`.
- [ ] **Step 2:** Run the new tests. Expected: FAIL.
- [ ] **Step 3: Implement as specified.**
- [ ] **Step 4:** Run the tests, then `pnpm test` and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(platform): review store — links, rounds, notes, replies (schema v8)"`

---

### Task 2: Publishing a round — the core job and the review seam

**Files:**
- Create: `packages/core/src/creatives/review-publish.ts`, `packages/core/src/platform/review-hooks.ts`
- Modify:
  - `packages/core/src/server/app.ts` (`ServerDeps.review?: ReviewHooks`; route registration);
  - `packages/core/src/server/creative-routes.ts` (route);
  - `packages/core/src/platform/route-policy.ts`;
  - `packages/core/src/platform/workspace-host.ts` (passes the seam per workspace);
  - `packages/shared/src/events.ts` (`JobKind` gains `'review-publish'`);
  - core i18n.
- Test: `packages/core/test/review-publish.test.ts`, `packages/core/test/platform-review-hooks.test.ts`

**Interfaces:**
- Core seam (`server/app.ts`; types in `review-publish.ts`):
  ```ts
  export interface ReviewHooks {
    /** Records a published round; called only after the copies are in the bucket. Throws 409 review-no-link without a link. */
    publish(input: { project: string; creative: string; version: number; files: ReviewFile[]; changelog: string;
      actor: PlatformActor }): Promise<ReviewRoundView>;
    /** Saves the project to the bucket now; false when it could not. */
    persist(projectDir: string): Promise<boolean>;
    feedback(project: string, creative: string): ReviewFeedback | null;
    reply(project: string, creative: string, actor: { type: 'user' | 'agent'; label: string },
      replies: Array<{ note: string; status: 'resolved' | 'answered'; text: string }>): ReviewRoundView;
  }
  export interface ReviewFeedback { link: { status: ReviewLinkStatus; locale: 'it' | 'en' }; round: ReviewRoundView;
    previous: ReviewRoundView | null }
  ```
- `platform/review-hooks.ts`:
  - `reviewHooksFor(ws: string, deps: { reviews: ReviewStore; storage: StorageService | null; audit: AuditLog; broadcast(ws, m): void }): ReviewHooks`;
  - `persist` is `storage?.syncUnitNow(dir) ?? true`;
  - `publish` writes `review.published` and broadcasts `published`;
  - `reply` checks that every note belongs to the newest round that is `sent` or `imported` (otherwise 409 `review-round-closed`), writes `review.replied` and broadcasts `replied`.
- Route: `POST /api/projects/:slug/creatives/:c/review/publish`, body `{ version: number; formats: string[] (1–20); locales?: string[]; changelog?: string }`.
  - It returns 202 with the `JobSummary`.
  - Policy `member`. It is under `/creatives/:c`, so the creative lock is checked as for a render.
  - It exists only when `deps.review` is set.
- Job `review-publish` (`ReviewPublishService.start(ref, body, actor)`):
  1. It renders what is missing with `prepareExportRenders` (the same preparation as the export) and waits for those render jobs.
  2. It refuses an output with `problems`, with the problems listed.
  3. It copies each file into `creatives/<c>/outputs/review/<roundId>/<name>` with `copyFile`, computing `sha256` while it reads.
  4. It calls `persist(projectDir)`; on false it fails with `t().review.notStored` and removes the copies.
  5. It calls `publish`.
- `gateResource('review-publish')` is null. It waits on render jobs, which are gated (rule of decisions 2081/2085).
- `ReviewFile.key` is `<format>` or `<format>.<locale>`. `kind` comes from the extension (`mp4`/`webm` video, `png`/`jpg`/`webp` image).
- Ruling: the copies under `outputs/review/` are never removed by version deletion, re-renders or the outputs clean-up. Find each place that removes under `outputs/` and leave `review/` out. Cost if wrong: a client link loses its media.

- [ ] **Step 1: Failing tests:**
  - `publish renders the missing formats, copies them under outputs/review/<round>/, records the round with sha256 and the changelog`;
  - `a render with problems refuses the publication and lists them`;
  - `persist false: the job fails with notStored and no round is recorded; the copies are removed`;
  - `without a link the job fails with review-no-link before rendering`;
  - `the route is 404 on a core without the review seam; it answers 423 to a non-holder of the creative lock`;
  - `deleting the version and re-rendering leave outputs/review untouched`;
  - `review-publish is not gated; its renders are`;
  - `ROUTE_POLICY classifies the new route` (the existing classification test).
- [ ] **Step 2:** Run the new tests. Expected: FAIL.
- [ ] **Step 3: Implement as specified.**
- [ ] **Step 4:** Run the tests, then `pnpm test` and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(core): publish a creative for client review (render, copy, persist, record)"`

---

### Task 3: Team and public routes, signed media

**Files:**
- Create: `packages/core/src/platform/review-routes.ts` (team), `packages/core/src/platform/review-public-routes.ts` (public and media), `packages/core/src/platform/review-media.ts` (signer and file sender)
- Modify: `packages/core/src/platform/app.ts` (registration; `SPA_PATH` and the review page), `packages/shared/src/events.ts` (`review` message), `packages/core/src/platform/guards.ts` (error codes)
- Test: `packages/core/test/platform-review-routes.test.ts`, `packages/core/test/platform-review-public.test.ts`

**Interfaces:**
- Team routes, in the `/api/w` scope before the forwarder, like `registerLockRoutes`:
  - `GET /api/w/:id/review/:project/:scope` (viewer) → `ReviewLinkView | null`. File URLs for the team use the existing `files/*` route of the round's creative.
  - `POST /api/w/:id/review/:project/:scope/link {locale}` (member) → `ReviewLinkView`;
  - `PATCH /api/w/:id/review/:project/:scope/link {status}` (member);
  - `POST /api/w/:id/review/:project/:scope/link/regenerate` (member);
  - `POST /api/w/:id/review/:project/:scope/notes/:note/replies {status, text}` (member), through `ReviewHooks.reply` with `{ type: 'user', label: name }`.
  - Viewers: 403 `role` on writes.
- Public routes on the root app:
  - `GET /api/review/:token` → `{ link: { status, locale }, project: { name }, creative: { title }, round: PublicRound | null, previous: PublicRound | null }`, where `PublicRound` is `ReviewRoundView` without `sentBy`/`viewedAt`, and with `files[].url` signed.
    - It hydrates the workspace (`WorkspaceHost.get`) before reading names and files.
    - A header `x-review-client: <key>` (16–128 base64url characters) marks the view (`review.opened`, once).
  - `POST /api/review/:token/notes {file, t, x, y, text, author}`; `PATCH|DELETE /api/review/:token/notes/:note {text}`; `POST /api/review/:token/send {decision, message, author}`.
    - All of them require `x-review-client`, and refuse `read-only` (409 `review-read-only`) and a closed round.
    - Each one broadcasts `note` or `sent` and writes the client audit entry.
  - `GET /r-media/:link/:round/:file?s=` sends the copy from `outputs/review/<round>/<file>`:
    - it is confined like `sendConfinedFile`: no `..`, no links, only files of that round;
    - it checks the link is not disabled and the generation matches;
    - it answers 403 `review-media-expired` for a bad or expired signature, which the page renews.
  - `GET /r/:token` serves `review.html` from `webDir`. `SPA_PATH` is unchanged; the route is explicit.
- `class ReviewMediaSigner`: the constructor takes `(secretKey: Buffer, now?, ttlMs = 6 * 3600_000)`. It has `sign(link: { id; generation }, roundId, file): string` and `verify(link, roundId, file, s): boolean`, the latter in constant time.

- [ ] **Step 1: Failing tests:**
  - team: `a member creates, sets read-only, disables, regenerates; a viewer reads but gets 403 on writes; each writes its audit entry and broadcasts link`;
  - public: `unknown token, disabled link, regenerated old token, deleted creative: identical 404 review-not-found` (Review Focus 1);
  - public: `state lists the newest round and the previous one with replies; no token in any audit row or log line`;
  - public: `notes: add, change, remove with the same client key; another key gets 403` (Review Focus 3);
  - public: `read-only refuses writes 409; send closes the round; a note to the old round after a publication is review-round-closed` (Review Focus 4);
  - public: `the 31st write in a minute is 429 with Retry-After`;
  - media: `a signed URL streams with Range 206 and the security headers; expired or wrong-generation signature 403; a path outside the round 404` (Review Focus 2);
  - media: `after emptying the workspace folder, opening the link hydrates from MemoryObjectStore and the media play` (Review Focus 5);
  - `GET /r/<token> serves review.html`.
- [ ] **Step 2:** Run the new tests. Expected: FAIL.
- [ ] **Step 3: Implement as specified.**
- [ ] **Step 4:** Run the tests, then `pnpm test` and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(platform): review link routes for the team, public client API, signed media"`

---

### Task 4: Agent tools — share_with_client, check_feedback, reply

**Files:**
- Create: `packages/core/src/creatives/review-tools.ts`
- Modify:
  - `packages/mcp-studio/src/server.mjs` (three `TOOLS` entries);
  - `packages/core/src/agent/launcher.ts` (`REVIEW_TOOLS` in the `creative` and `creative-group` lists, only when the core has the seam);
  - `packages/core/src/server/app.ts` (`extraTools`);
  - `packages/core/src/creatives/prompt.ts` (a few lines on the review loop);
  - core i18n.
- Test: `packages/core/test/review-tools.test.ts`, `packages/mcp-studio/test/server.test.ts`

**Interfaces:**
- `reviewTools(deps: { review: ReviewHooks; publish: ReviewPublishService; approvals: ApprovalBroker }): Record<string, BridgeHandler>`. The creative always comes from `ctx.appScope`, never from arguments.
- `check_feedback {}` returns text for the model:
  - the link's language;
  - the round number, status and decision with its message;
  - one line per note: `- note <id> — <file> at <mm:ss.s>, point <x%> × <y%> (or "whole video") — <author>: "<text>"`;
  - the previous round's replies;
  - and a closing hint: "apply the changes, call share_with_client with a changelog in <language>, then reply to every note".
  - Without a link it says so and suggests creating it from the Cliente tab.
- `share_with_client { version?: number; formats?: string[]; locales?: string[]; changelog: string }`:
  - The defaults are the current version, and the formats and locales of the newest round.
  - Before starting, it asks the run's starter through the approval broker. The card's title is «Pubblicare per il cliente?» and it shows the changelog and the files.
  - A refusal answers "the person declined; do not publish".
  - It then starts the `review-publish` job and waits for it.
- `reply { replies: [{ note: string; status: 'resolved' | 'answered'; text: string }] }` goes through `ReviewHooks.reply` with `{ type: 'agent', label: <starter's name> + ' (agente)' }`.
- Ruling: only `share_with_client` asks for confirmation, because it is what the client sees first. Replies follow a publication the person already approved. Cost if wrong: one more card per round.

- [ ] **Step 1: Failing tests:**
  - `check_feedback formats notes with time, point and author, and names the link language`;
  - `check_feedback without a link explains how to create one`;
  - `share_with_client asks the starter; declined → no job; approved → a round is published with the changelog`;
  - `reply answers every note and imports the round; a note of another creative is refused`;
  - `the tools are absent from MCP_TOOLS when the core has no review seam`;
  - mcp-studio: `tools/list includes the three tools when listed in MOTION_STUDIO_TOOLS and posts to /api/bridge/<name>`.
- [ ] **Step 2:** Run the new tests. Expected: FAIL.
- [ ] **Step 3: Implement as specified.**
- [ ] **Step 4:** Run the tests, then `pnpm test` and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(agent): review tools — share with the client, read feedback, reply to notes"`

---

### Task 5: The Cliente tab for the team

**Files:**
- Create: `packages/web/src/screens/creative/ClientTab.tsx`, `packages/web/src/screens/creative/PublishForClient.tsx`, `packages/web/src/screens/creative/clientReview.ts` (API and model)
- Modify:
  - `packages/web/src/screens/CreativeCanvas.tsx` (tab `'client'`, shown only in platform mode);
  - `packages/web/src/api.ts`;
  - `packages/web/src/eventsReducer.ts` (`reviewTicks['<project>/<scope>']`);
  - `packages/web/src/shell/useAttention.ts` (toast);
  - shared i18n `en`/`it`.
- Test: `packages/web/test/client-tab.test.tsx`

**Interfaces:**
- `ClientTab({ project, creative, live })` reads `GET …/review/:project/:scope` and reloads on `reviewTicks`. Its parts:
  - **No link:** «Crea il link per il cliente», with the language choice (Italiano / English; the default is the page's language).
  - **Link card:** the URL with Copia and Apri; Sola lettura / Riapri; Disattiva; Rigenera, with a confirmation that says the old link stops working.
  - **Pubblica per il cliente:** a dialog that picks the version (default: the starred one, else the newest), the formats from that version's outputs, the languages of the brief, and a changelog (required from the second round). It starts the job, and progress shows like a render.
  - **Rounds,** newest first. Each shows «Versione N · v<creative version> · <variant>», then its status:
    - «In attesa del cliente»;
    - «Visto il …»;
    - «Approvata da Anna»;
    - «Chiede modifiche: <message>»;
    - «Importata»;
    - «Non rivisto: è uscita una versione più nuova».
  - **Notes:** a player (`ui/VideoPlayer` plus `Transport` with `marks`) for the chosen file of the round, numbered markers at each note's time, and the point drawn on the frame when the playhead is on it (`framePins` `PinLayer`). The list beside it shows the replies. A member can answer a note (Risolta / Risposta, with text).
  - **Downloads:** every file of a round has a Scarica button (`fetchBlob` + `saveBlob`), viewers included (spec §9).
- Read-only (`useReadOnly()`) hides every write control but keeps reading, the player and the downloads.
- The tab label shows a count of the notes still open on rounds that are `sent`.
- Toast on a `review` message with `sent`: «<name> ha <approvato | chiesto modifiche a> <title>», with a link that opens the tab.
- Ruling: the tab exists only in platform mode. The single-user core has no seam, and its routes answer 404.

- [ ] **Step 1: Failing tests:**
  - `no link: a member creates it in Italian; a viewer sees «Nessun link per il cliente» and no button`;
  - `publish dialog defaults to the starred version and its formats; the changelog is required from round 2`;
  - `rounds show their status texts; an old open round reads «Non rivisto…»`;
  - `notes appear as markers on the transport; clicking one seeks and shows the point`;
  - `a member answers a note; a viewer has no answer control but can download the files`;
  - `regenerate asks for confirmation and shows the new URL`;
  - `a review socket message reloads the tab and the sent event shows the toast`.
- [ ] **Step 2:** Run the new tests. Expected: FAIL.
- [ ] **Step 3: Implement as specified.** Reuse `Transport`, `VideoPlayer`, `PinLayer` and `Tabs`, and keep new CSS in the creative screen's existing stylesheet.
- [ ] **Step 4:** Run the tests, then `pnpm test` and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(web): Cliente tab — link, publish for the client, rounds, notes on the video, replies"`

---

### Task 6: The client page

**Files:**
- Create: `packages/web/review.html`, `packages/web/src/review/main.tsx`, `packages/web/src/review/ReviewPage.tsx`, `packages/web/src/review/review.css`, `packages/web/src/review/clientKey.ts`
- Modify: `packages/web/vite.config.ts` (`build.rollupOptions.input = { main, review }`), shared i18n (`review` section, `en`/`it`)
- Test: `packages/web/test/review-page.test.tsx`

**Interfaces:**
- The page reads the token from `location.pathname` (`/r/<token>`).
  - The client key is 32 random bytes, base64url, kept in `localStorage['ms-review-client']`, and sent as `x-review-client`.
  - The name is kept in `localStorage['ms-review-name']`.
  - It imports neither the shell nor `api.ts` (no session, no UI token). It has its own small `fetch` wrapper.
- Layout:
  - **Header:** the project and creative names, «Versione N», and the selectors for format and language (from `round.files`).
  - **Player:** a native `<video controls playsInline>` (or `<img>`).
    - **Pausing.** A click on the paused frame places a point and opens the note form at that time. «Nota su tutto il video» opens it without a point.
    - **Notes.** They are listed by time, with their author; a click seeks to the note. A client can change or delete only their own notes.
    - **The first note** asks for the name («Come ti chiami?»).
  - **Footer:** Approva and Chiedi modifiche, each with an optional message and a confirmation. After sending, the round shows «Inviato. Riceverai la prossima versione su questo stesso link.» and writes are off.
  - **New versions.** On a round newer than the one this browser last saw (`localStorage['ms-review-seen:<linkId>']`), «Novità nella versione N» opens with the changelog and the previous round's notes, each with its reply and a «Risolta» or «Risposta» label.
  - **States.** Read-only shows «Puoi guardare, ma non lasciare note.» A 404 shows «Questo link non è più attivo» and nothing else.
- Media expiry: on a `<video>` error, or on a 403 from a media request, the page reads the state again, sets the new URL, and restores `currentTime` and play/pause. A note being written is kept (Review Focus 2).
- Language: the link's `locale` (`messages(locale).review`), never the browser's.

- [ ] **Step 1: Failing tests:**
  - `shows the newest round with format and language selectors in the link's language`;
  - `pausing and clicking places a point and opens the note form at the current time; the first note asks for the name`;
  - `the client edits and deletes only their own notes`;
  - `Approva with a message sends the decision and turns writes off`;
  - `a newer round opens «Novità nella versione N» with the changelog and replies, once`;
  - `read-only hides the note and decision controls; 404 shows only «Questo link non è più attivo»`;
  - `a media error re-reads the state, swaps the URL, and keeps the time and the draft note` (Review Focus 2).
- [ ] **Step 2:** Run the new tests. Expected: FAIL.
- [ ] **Step 3: Implement as specified.** Check `pnpm --filter @motion-studio/web build` emits `review.html` with no chunk-size warning.
- [ ] **Step 4:** Run the tests, then `pnpm test` and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(web): client review page — watch, notes on time and point, approve or ask for changes"`

---

### Task 7: Live check and documents

**Files:**
- Create: `packages/core/test/platform-review-e2e.test.ts` (skipped without `MS_LIVE=1` and `CLAUDE_TEST_OAUTH_TOKEN`)
- Modify: `CONTRIBUTING.md`, `docs/decisions-log.md`, `README.md`, `README.it.md`

- [ ] **Step 1: Write the live test.** It starts the platform on a temp `dataDir` with `MemoryObjectStore`, then:
  1. adds the account through the admin route;
  2. creates a project with a one-format creative from the test fixtures, renders v1, creates the link, and publishes round 1 through the route;
  3. as the client, on the public API, adds two notes (one with time and point) and sends «Chiedi modifiche»;
  4. runs a `creative` turn that asks the agent to «leggi le note del cliente, cambia il colore di sfondo come chiesto, pubblica per il cliente e rispondi a ogni nota», answering the share card with yes;
  5. asserts:
     - round 2 exists with a non-empty changelog in Italian;
     - every note of round 1 has a reply;
     - round 1 is `imported`;
     - the audit holds `review.sent`, `review.published` and `review.replied`;
     - no token value appears in the audit.
- [ ] **Step 2:** Run `MS_LIVE=1 pnpm vitest run packages/core/test/platform-review-e2e.test.ts`. Expected: PASS.
- [ ] **Step 3: Run `pnpm platform:dev` by hand.**
  - Open the link in a private window; check the player, notes, Approva and «Novità».
  - In the team window, check the tab, markers, replies, the toast, and a viewer's downloads.

  Write what was seen in `docs/superpowers/notes/2026-12-11-review-links-live.md`.
- [ ] **Step 4: Documents.**
  - `CONTRIBUTING.md`: review links (states, rounds, limits, media signing, what the agent tools do) and the known limits.
  - Decisions log entries for every ruling taken during execution.
  - `README`/`README.it`: the server section gains "Link di revisione per i clienti".
- [ ] **Step 5: Commit:** `git commit -m "docs: phase 5 — client review links, live check, decisions"`
