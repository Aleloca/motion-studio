# Service API — Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A stable `/api/svc/v1` API lets external platforms (first Trion) create automatic projects, import assets, have the server's agent compose carousels, singles, stories and reels with nobody waiting, export them, learn each job's cost through signed webhooks, and purge anything for good.

**Architecture:**
- A platform module `platform/svc/` holds four parts:
  - service clients (keys, webhook secrets);
  - an ownership table mapping public ids and `externalRef`s to workspace objects;
  - an idempotency store;
  - a webhook outbox.
- Façade routes authenticate by `Bearer mss_…`. They resolve ownership, then call the existing core routes through an internal `app.inject` caller signed in as the client's actor, as the remote MCP does.
- Projects the façade creates are marked `automatic` in `project.json`. That flag changes three things in the core: no media in git, nobody waits, no Cestino.

**Tech Stack:** TypeScript (Node ≥ 22.13), Fastify, zod, node:sqlite (platform DB), vitest, React (packages/web).

**Spec:** `docs/superpowers/specs/2026-12-23-service-api-design.md` (approved 2026-12-23), sections "This design and Trion's draft" and §1–§8. Phase 2 (§9–§10) is out of scope.

## Global Constraints

- **Keys:** `mss_` followed by ≥ 32 random bytes in base64url. Store `key_prefix` (first 12 characters) and `key_hash` (sha256); show the key once. A rotated key keeps working for 24 h. The webhook secret is encrypted like the workspace secrets and shown once.
- **Auth:** client keys work only under `/api/svc/v1`. No cookies or CSRF there; JSON only, except multipart asset upload.
- **Client actor:** `{ userId: 'client:<id>', label: <client name>, role: 'member', via: 'service', tokenName: <client name> }`.
- **Errors:** `{ error: { code, message } }`. Codes: `not-found`, `invalid-request`, `forbidden`, `budget-exceeded`, `idempotency-conflict`, `idempotency-in-progress`, `rate-limited`, `provider-error`, `purged`, `timeout`, `no-claude-account`, `claude-unavailable` (+ `retryAfter`), `project-quarantined`, `purge-incomplete`.
- **Idempotency:** `Idempotency-Key` scoped per client and route, kept 24 h. 2xx and 4xx answers are stored; 5xx are not. A different body answers 409 `idempotency-conflict`; a request still in flight answers 409 `idempotency-in-progress`.
- **`externalRef`:** up to 200 characters, unique per `(client, kind)`. `POST /projects` with a used `externalRef` answers 200 with the existing project and ignores `name`.
- **Kinds and formats:** `carousel` and `single` take `instagram-post-4x5` (default) or `instagram-post-1x1`, and the Facebook feed presets. `story` and `reel` take `instagram-reel-9x16` or `facebook-story-9x16`. A carousel has up to 20 slides, one format instance per slide, in order.
- **Job status:** `queued | running | done | failed | needs_confirmation | cancelled`. `needs_confirmation` appears only when `maxUsd` was given. A turn with no change ends `done`, with no `versionId` and note `no-change`. Each job has a 45-minute ceiling.
- **Webhook headers:** `X-MS-Timestamp` (unix seconds) and `X-MS-Signature: v1=<hex HMAC-SHA256(secret, timestamp + "." + body)>`. A 2xx answer within 10 s counts as delivered; otherwise retry for 24 h, then show the failure to workspace admins.
- **Events:** `job.done`, `job.failed`, `job.needs_confirmation`, `job.cancelled`, `asset.purged`, `creative.purged`, `project.purged`.
- **Webhook body:** `{ eventId, type, createdAt, jobId?, creativeId?, projectId?, assetId?, externalRef?, versionId?, costUsd?, estimatedUsd?, error? }`.
- **Limits per client:** 4 concurrent jobs and 60 requests a minute. Asset URLs: https only, private addresses refused, 200 MB. Webhook URLs: https only, safe fetch.
- **Automatic projects:** no media in git (images, video, audio, PDF and non-Google fonts are ignored anywhere in the tree). A deleted automatic project is purged, never trashed. Only a client can create one; existing projects never become automatic.
- **Strings:** API texts in English. App screens in Italian and English (`packages/shared/src/i18n/en.ts`, `it.ts`; `pnpm check:i18n`).
- **Tests:** simulated providers and a simulated client/webhook receiver; no real network. Platform DB migrations are plain SQL in `platform/db.ts` (never prisma).
- **Commits:** end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Branch `feat/service-api` in a worktree; no push without the user's yes.

## Review Focus

1. **A purge leaving pixels behind.** An asset the agent copied into a composition folder, a rendered output, an export in the download area, or a bucket blob shared with nothing else must all be gone after `DELETE /assets/:a`. *Task 8 test:* `purges every copy, output, download and blob of an asset`.
2. **One client reaching another's object.** Client B calling `GET/DELETE` with client A's `projectId`/`assetId`/`jobId`, or with a workspace project's slug, answers `not-found` and changes nothing. *Task 2 test:* `a client never sees another client's objects`.
3. **A job waiting for a person.** In an automatic project, an agent question, a non-sandbox tool prompt and a paid card all resolve without a card. *Task 4 test:* `an automatic turn raises no approval card`.
4. **A webhook receiver that is down.** Events are retried and survive a restart; the same `eventId` is never sent with a different body. *Task 7 test:* `undelivered events survive a restart and are retried with the same eventId`.
5. **A revoked or rotated key.** A revoked key answers 401 at once. An old key after rotation works for 24 h, then answers 401. *Task 1 test:* `rotation keeps the old key 24 h; revocation is immediate`.

---

### Task 1: Service clients (platform store, keys, admin routes)

**Files:**
- Modify: `packages/core/src/platform/db.ts` — migration 17: tables `service_clients`, `service_objects`, `svc_idempotency`, `svc_outbox`; `SCHEMA_VERSION = 17`.
- Create: `packages/core/src/platform/svc/clients.ts`
- Create: `packages/core/src/platform/svc/client-routes.ts` — admin routes under `/api/w/:ws/service-clients`.
- Modify: `packages/core/src/platform/app.ts` — register them in the workspace scope.
- Modify: `packages/core/src/platform/route-policy.ts` — workspace admin for these routes.
- Modify: `packages/shared/src/platform.ts` — `via` gains `'service'`; add `serviceClientSchema` (public view).
- Test: `packages/core/test/platform-svc-clients.test.ts`, `packages/core/test/platform-db.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface ServiceClientRow { id: string; workspaceId: string; name: string; keyPrefix: string; webhookUrl: string | null; createdBy: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null }
  export class ServiceClients {
    constructor(db: DatabaseSync, crypto: SecretBox, now: () => number);
    create(ws: string, name: string, by: string, webhookUrl: string | null): { client: ServiceClientRow; key: string; webhookSecret: string };
    rotateKey(id: string): { key: string };        // old key valid 24 h
    rotateWebhookSecret(id: string): { webhookSecret: string };
    setWebhookUrl(id: string, url: string | null): void;
    revoke(id: string): void;
    authenticate(key: string): ServiceClientRow | null;   // constant-time; null if revoked/expired; touches lastUsedAt
    webhookSecret(id: string): string | null;
    list(ws: string): ServiceClientRow[];
    get(id: string): ServiceClientRow | null;
  }
  export const SVC_KEY_PREFIX = 'mss_';
  export function clientActor(c: ServiceClientRow): PlatformActor;
  ```
  `SecretBox` is the class the workspace secrets already use (find it in `platform/crypto.ts`).
- Columns:
  - `service_clients(id, workspace_id → workspaces ON DELETE CASCADE, name, key_prefix, key_hash, prev_key_hash, prev_key_until, webhook_url, webhook_secret_enc, created_by, created_at, last_used_at, revoked_at)`.
  - `service_objects(public_id PK, client_id, kind CHECK IN ('project','asset','creative','job'), external_ref, workspace_id, project_slug, internal_id, created_at, purged_at, UNIQUE(client_id, kind, external_ref))`.
  - `svc_idempotency(client_id, route, key, body_hash, status CHECK IN ('pending','done'), response_status, response_body, created_at, PRIMARY KEY(client_id, route, key))`.
  - `svc_outbox(event_id PK, client_id, type, body, created_at, attempts, next_at, delivered_at, failed_at)`.

- [ ] **Step 1: Write the failing tests**
  - `creates a client and shows the key and secret once`: `create` returns a key matching `/^mss_[A-Za-z0-9_-]{43,}$/`; `list` never contains the key or the secret; `authenticate(key)` returns the row.
  - `rotation keeps the old key 24 h; revocation is immediate`: after `rotateKey`, both keys authenticate; at now + 24 h + 1 s only the new one does; after `revoke`, neither does.
  - Admin routes (through `platform-test-host` helpers):
    - a member gets 403;
    - an admin creates, lists, rotates, revokes;
    - the POST answer carries `key` and `webhookSecret`, and GET never does;
    - a webhook URL that is not https, or is a private address, is refused 400.
  - `platform-db.test.ts`: `v17: the service tables exist and a v16 database upgrades with its rows kept`.
- [ ] **Step 2: Run them to see them fail** — `pnpm vitest run packages/core/test/platform-svc-clients.test.ts packages/core/test/platform-db.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Hash keys with sha256 and compare with `timingSafeEqual`. Keys are random base64url. The audit records `service_client.created`, `.rotated`, `.revoked`, naming the admin.
- [ ] **Step 4: Run them to see them pass**, plus `pnpm typecheck`.
- [ ] **Step 5: Commit** — `feat(platform): service clients with keys and webhook secrets, managed by workspace admins`

---

### Task 2: The façade (auth, caller, ownership, idempotency, errors)

**Files:**
- Create: `packages/core/src/platform/svc/caller.ts` — like `platform/mcp/caller.ts`: header `x-ms-svc: <bootSecret>.<clientId>`, sign-in only for injected requests.
- Create: `packages/core/src/platform/svc/objects.ts` — the ownership table.
- Create: `packages/core/src/platform/svc/idempotency.ts`
- Create: `packages/core/src/platform/svc/facade.ts` — the Fastify plugin for `/api/svc/v1`: auth hook, rate limit, error mapper, `GET /openapi.json`.
- Modify: `packages/core/src/platform/app.ts` — root hook: `x-ms-svc` signs in the client actor (next to the MCP one); register the façade.
- Test: `packages/core/test/platform-svc-facade.test.ts`

**Interfaces:**
- Consumes: Task 1 `ServiceClients`, `clientActor`.
- Produces:
  ```ts
  export type SvcKind = 'project' | 'asset' | 'creative' | 'job';
  export interface SvcObject { publicId: string; clientId: string; kind: SvcKind; externalRef: string | null; workspaceId: string; projectSlug: string; internalId: string; purgedAt: string | null }
  export class ServiceObjects {
    add(o: Omit<SvcObject, 'publicId' | 'purgedAt'>): SvcObject;            // publicId: kind letter + '_' + 22 random base64url chars
    get(clientId: string, kind: SvcKind, publicId: string): SvcObject | null; // null for another client's or a purged object
    byRef(clientId: string, kind: SvcKind, externalRef: string): SvcObject | null;
    byInternal(kind: SvcKind, workspaceId: string, projectSlug: string, internalId: string): SvcObject | null;
    listForProject(clientId: string, projectSlug: string): SvcObject[];
    markPurged(publicId: string): void;
  }
  export interface SvcContext { client: ServiceClientRow; call: McpCaller; objects: ServiceObjects }   // McpCaller type reused
  export class SvcError extends Error { constructor(status: number, code: string, message: string, extra?: Record<string, unknown>) }
  export async function withIdempotency(req: FastifyRequest, reply: FastifyReply, run: () => Promise<{ status: number; body: unknown }>): Promise<void>;
  export function registerSvcRoute(def: { method: 'GET'|'POST'|'PUT'|'DELETE'; path: string; schema?: ZodType; openapi: OpenApiOp; handler: (ctx: SvcContext, req: FastifyRequest) => Promise<{ status: number; body: unknown }> }): void;
  ```
  Every route registered through `registerSvcRoute` lands in `openapi.json`. Errors thrown by the inner `call` (PlatformError, WorkspaceError, CodedError) are mapped to the spec's codes: 404 → `not-found`, 400 → `invalid-request`, 403 → `forbidden`, 409 `budget-exceeded` → `budget-exceeded`, 429 → `rate-limited`, 5xx from a provider → `provider-error`.

- [ ] **Step 1: Write the failing tests**
  - `rejects a request without a valid mss_ key` (401 `{ error: { code: 'unauthorized' } }`), and `a cookie session does not open the façade`.
  - `a client key opens nothing outside /api/svc/v1` (a Bearer `mss_` on `/api/w/:ws/projects` → 401).
  - `a client never sees another client's objects`: client A creates a project. Client B's `GET /api/svc/v1/projects/<A's id>` → 404 `not-found`. B's request with a workspace slug as the id → 404.
  - `idempotency`: same key and body → identical answer and one project; another body → 409 `idempotency-conflict`; two concurrent same-key requests → one 409 `idempotency-in-progress`; a 500 answer is not stored.
  - `rate limit`: the 61st request in a minute → 429 `rate-limited`.
  - `openapi.json lists every route` (compare paths with the registered list).
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.** The idempotency sweep runs hourly with the existing connection sweep timer and deletes rows older than 24 h.
- [ ] **Step 4: Run them to see them pass**, plus `pnpm typecheck`.
- [ ] **Step 5: Commit** — `feat(platform): the /api/svc/v1 façade with client keys, ownership, idempotency and OpenAPI`

---

### Task 3: Automatic projects, projects, brand and assets routes

**Files:**
- Modify: `packages/shared/src/schemas.ts` — `projectFileSchema` gains `automatic: z.object({ clientId: z.string() }).optional()`.
- Modify: `packages/core/src/workspace-store.ts` — `createProject` accepts `automatic`; an automatic project's `.gitignore` adds the media block below; `delete`/archive routes refuse to trash an automatic project (Task 8 purges it).
- Modify: `packages/core/src/project-template.ts` — export `AUTOMATIC_MEDIA_IGNORE`.
- Create: `packages/core/src/platform/svc/routes-projects.ts` — `POST /projects`, `GET /projects/:p`, `PUT /projects/:p/brand`, `POST /projects/:p/assets`, `GET /projects/:p/assets?externalRef=`.
- Test: `packages/core/test/platform-svc-projects.test.ts`, `packages/core/test/automatic-project.test.ts`

**Interfaces:**
- Consumes: Task 2 `registerSvcRoute`, `ServiceObjects`.
- Produces: `AUTOMATIC_MEDIA_IGNORE: string` (gitignore lines). Projects are created through a core route `POST /api/projects` with body field `automatic: { clientId }`, accepted only from a `via: 'service'` actor (else 400).
- `AUTOMATIC_MEDIA_IGNORE` covers `*.png *.jpg *.jpeg *.webp *.gif *.avif *.heic *.tif *.tiff *.bmp *.mp4 *.mov *.webm *.mkv *.m4v *.mp3 *.wav *.m4a *.aac *.ogg *.flac *.pdf *.otf *.ttf *.woff *.woff2 *.svg`, case-insensitive. Use bracket patterns, e.g. `*.[pP][nN][gG]`.
- Brand body: `{ colors: [{ name?, hex }], fonts: [{ family, role? }], tone?: string, logoAssetId?: string }`. It maps onto `brand-kit.json` through the existing `PUT /api/projects/:slug/brand/kit`. Font families are fetched with the existing Google fonts fetch.
- Asset body: JSON `{ url, externalRef, fileName }` uses the existing `…/assets/import-url`. Multipart (`file` + `externalRef`) uses the existing upload route. The answer is `{ assetId, kind, width?, height?, durationSec? }`.

- [ ] **Step 1: Write the failing tests**
  - `automatic project keeps media out of git`: create via the façade; write `assets/a.png`, `creatives/x/work/b.JPG` and `brand/c.pdf`; commit all. `git ls-files` lists none of them but lists `project.json`.
  - `a workspace project is never automatic`: the core route with `automatic` from a cookie user → 400.
  - `POST /projects` is idempotent by externalRef: the second call answers 200 with the same id; the name is unchanged.
  - `PUT brand` writes colors, fonts and tone; an unknown `logoAssetId` → 404.
  - `POST assets from URL`: a fake https server serves a PNG, and the answer has `assetId` and `kind: 'image'`. `http://127.0.0.1/x.png` → 400 `invalid-request`. A file over 200 MB → 400.
  - `POST assets multipart` stores the file and answers the same shape.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to see them pass**, plus `pnpm typecheck`.
- [ ] **Step 5: Commit** — `feat(svc): automatic projects without media in git; projects, brand and assets routes`

---

### Task 4: Nobody waits; costs per job

**Files:**
- Modify: `packages/core/src/bridge/bridge-routes.ts`:
  - `askUser`: in an automatic project, answer at once with the text below and raise no card.
  - Tool prompts: in an automatic project, deny anything not auto-approved, with reason `Nobody can approve tools in an automatic project.`
- Modify: `packages/core/src/approvals/confirm-paid.ts` — in an automatic project, never raise a card. With a job cap (`maxUsd`), a call whose estimate plus the job's spend so far exceeds the cap throws `JobNeedsConfirmation(estimatedUsd)`.
- Modify: `packages/core/src/creatives/creative-turns.ts`:
  - the turn accepts `maxUsd?` and `automatic`;
  - `JobNeedsConfirmation` ends the job with outcome `needs_confirmation`;
  - automatic turns get the prompt line below;
  - 45-minute ceiling (`AUTOMATIC_JOB_CEILING_MS = 45 * 60_000`) → fail code `timeout`.
- Modify: `packages/core/src/platform/agent-runs.ts` — for automatic projects:
  - no Claude account → fail at once with `no-claude-account`;
  - every account limited with a reset more than the remaining ceiling away → fail `claude-unavailable` with `retryAfter` (ISO time);
  - otherwise wait.
- Modify: `packages/core/src/jobs/job-queue.ts` — jobs gain `parentJobId?: string`, set automatically to the enclosing job when a job is enqueued from inside another job's scope.
- Modify: `packages/core/src/analysis/video-analysis.ts` and the subtitles hold — automatic projects take the workspace's saved transcription method, else none, and never hold.
- Create: `packages/core/src/usage/job-cost.ts`
- Test: `packages/core/test/automatic-turns.test.ts`, `packages/core/test/job-cost.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export class JobNeedsConfirmation extends Error { constructor(public estimatedUsd: number) }
  export async function jobCostUsd(ledger: UsageLedger, projectDir: string, jobId: string, childrenOf: (id: string) => string[]): Promise<{ costUsd: number; final: boolean }>;
  export const AUTOMATIC_QUESTION_ANSWER = 'Nobody can answer: choose the most reasonable option and say so in your summary.';
  export const AUTOMATIC_PROMPT_LINE = 'This is an automatic project: nobody is watching. Never ask questions; decide and state your assumptions in the summary.';
  ```
  - `JobQueue`: `childrenOf(jobId): string[]`.
  - `TurnSettledHook` gains `outcome: 'done' | 'failed' | 'needs_confirmation' | 'cancelled'`, `estimatedUsd?`, `errorCode?`, `retryAfter?`.

- [ ] **Step 1: Write the failing tests** (fake Claude runner fixtures as in the existing creative-turns tests)
  - `an automatic turn raises no approval card`: a fake agent asks a question, requests a non-sandbox tool and makes a paid image call. The broker's pending list stays empty. The question tool result equals `AUTOMATIC_QUESTION_ANSWER`. The tool is denied. The paid call runs.
  - `maxUsd stops the job before a paid call that would exceed it`: cap 0.10, estimate 0.21 → the job ends `needs_confirmation` with `estimatedUsd: 0.21`, and the provider is never called.
  - `without maxUsd the workspace budget still refuses` → job failed `budget-exceeded`.
  - `no Claude account fails at once` → `no-claude-account`. `a limited account far from reset fails with retryAfter`.
  - `the 45-minute ceiling fails a turn with timeout` (injectable ceiling).
  - `job cost sums the turn and its child jobs`: the turn's Claude line 0.30 plus a child Higgsfield job's 0.245 → `costUsd` 0.545.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to see them pass**, plus the existing creative-turns, bridge and confirm-paid test files.
- [ ] **Step 5: Commit** — `feat(core): automatic projects never wait for a person; per-job caps and costs`

---

### Task 5: Creatives, turns, jobs, usage routes

**Files:**
- Create: `packages/core/src/platform/svc/routes-creatives.ts`:
  - `POST /projects/:p/creatives`, `GET /creatives/:c`, `POST /creatives/:c/turns`;
  - `GET /jobs/:j`, `GET /projects/:p/creatives?externalRef=`;
  - `GET /usage`.
- Create: `packages/core/src/platform/svc/brief.ts` — turns `{ kind, format, brief, slides?, scenes?, caption?, assetIds[] }` into the core creative body (title, brief text, formats with instances, the slide/scene list as structured brief text, and asset references).
- Modify: `packages/core/src/server/creative-routes.ts` — `POST …/creatives` (with `generate: true`) and `POST …/turns` accept `maxUsd`, read from a `via: 'service'` actor only.
- Test: `packages/core/test/platform-svc-creatives.test.ts`, `packages/core/test/svc-brief.test.ts`

**Interfaces:**
- Consumes: Task 3 automatic projects; Task 4 `outcome`, `jobCostUsd`, `childrenOf`; the format-instance helpers in `packages/shared/src/format-instance.ts` (`nextInstanceId`, `MAX_INSTANCES`).
- Produces:
  ```ts
  export function svcCreativeBody(input: SvcCreativeInput, assetFiles: Map<string, string>): CreativeCreateBody;   // throws SvcError invalid-request
  export type SvcJobStatus = 'queued'|'running'|'done'|'failed'|'needs_confirmation'|'cancelled';
  export function svcJobView(job: JobSummary, outcome: TurnOutcome | null, cost: { costUsd: number }, obj: SvcObject): { jobId: string; status: SvcJobStatus; creativeId?: string; versionId?: string; costUsd: number; estimatedUsd?: number; error?: { code: string; message: string; retryAfter?: string }; note?: 'no-change'; files?: SvcFile[] };
  ```
  - A carousel with N slides gets `formats` = [preset, then preset instances 2..N]. Slide *i* maps to the *i*-th format in order. Over 20 → `invalid-request`.
  - `versionId` is `<creativeId>.v<n>` (the creative's public id, a dot and the version number). It is parsed back on input, and a malformed one answers `not-found`.
  - Concurrent jobs: a client with 4 jobs `queued` or `running` gets 429 `rate-limited` on `POST creatives`, `turns` and `export`, with the message naming the limit.
  - `GET /usage` answers `{ totalUsd, byJob: [{ jobId, creativeId?, costUsd, at }] }`, filtered by `projectId`, `creativeId`, `from`, `to`.

- [ ] **Step 1: Write the failing tests**
  - `svcCreativeBody`: a carousel of 3 slides on `instagram-post-4x5` → 3 formats, the first the preset and the next two instances of it. `reel` with `instagram-post-4x5` → invalid. 21 slides → invalid. An unknown `assetId` → `not-found`.
  - `POST creatives starts an automatic turn and answers creativeId and jobId`. `GET /jobs/:j` goes `queued → running → done` with `versionId` and `costUsd > 0`.
  - `a turn with no change ends done with note no-change`.
  - `needs_confirmation surfaces estimatedUsd` (Task 4 cap through the façade).
  - `GET /usage` sums by job for the client only.
  - `a fifth concurrent job is refused with rate-limited`.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit** — `feat(svc): creatives with carousels, turns, job status with costs, usage`

---

### Task 6: Export

**Files:**
- Create: `packages/core/src/platform/svc/routes-export.ts` — `POST /creatives/:c/export`.
- Modify: `packages/core/src/platform/svc/routes-creatives.ts` — `GET /jobs/:j` adds `files` for export jobs.
- Test: `packages/core/test/platform-svc-export.test.ts`

**Interfaces:**
- Consumes: the existing REST export route (`creative-routes.ts` export, with `quality`), the download area (`creatives/download-area.ts`, 24 h signed links).
- Produces: `SvcFile = { slide: number | null, format: string, url: string, expiresAt: string, sha256: string, bytes: number }`.
  - `slide` is the 1-based instance position for carousels; `null` otherwise.
  - `image: 'png'|'jpg'` (default `png`), `video: 'mp4'` (default), `quality?: 'standard'|'high'|'max'`.

- [ ] **Step 1: Write the failing tests:**
  - an export of a 3-slide carousel → `files` has slides 1, 2, 3 in order, each with a sha256 matching the downloaded bytes and an `expiresAt` 24 h out;
  - an unknown `versionId` → 404;
  - a reel → one mp4 with `slide: null`.
- [ ] **Step 2: Run them to see them fail.** **Step 3: Implement.** **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit** — `feat(svc): export as a job, files with slide, sha256 and expiry`

---

### Task 7: Webhooks

**Files:**
- Create: `packages/core/src/platform/svc/webhooks.ts` — outbox, signer, delivery worker.
- Modify: `packages/core/src/platform/app.ts` — start the worker (every 5 s), stop it in preClose; subscribe to the turn-settled, export-settled and purge-settled hooks of every workspace core.
- Modify: the client admin routes (Task 1) — `GET /api/w/:ws/service-clients/:id/failed-events`.
- Test: `packages/core/test/platform-svc-webhooks.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function signWebhook(secret: string, timestamp: number, body: string): string;   // 'v1=' + hex
  export class SvcOutbox { enqueue(clientId: string, type: SvcEventType, body: Omit<SvcEvent, 'eventId'|'type'|'createdAt'>): SvcEvent; due(now: number): OutboxRow[]; delivered(eventId: string): void; retryLater(eventId: string, now: number): void; failed(clientId: string): OutboxRow[] }
  export function startWebhookWorker(deps: { outbox: SvcOutbox; clients: ServiceClients; fetch: SafeFetchDeps; now: () => number }): { stop(): void };
  ```
  - Back-off: 10 s, 30 s, 2 min, 10 min, 30 min, then hourly until 24 h after `createdAt`; then `failed_at` is set.
  - The body bytes are stored once, so a retry sends the identical body.

- [ ] **Step 1: Write the failing tests** (a local fake receiver that verifies the signature)
  - `a job.done event is signed and delivered once`: the receiver recomputes `v1=` HMAC over `timestamp.body` and they match; the body has `eventId`, `type`, `createdAt`, `jobId`, `creativeId`, `versionId` and `costUsd`.
  - `undelivered events survive a restart and are retried with the same eventId`: the receiver answers 500 twice; the app is closed and reopened; on the 3rd attempt the delivered body equals the first byte for byte.
  - `after 24 h the event is failed and listed for admins`.
  - `a slow receiver (>10 s) counts as not delivered`.
  - `a webhook URL resolving to a private address is never called`.
- [ ] **Step 2: Run them to see them fail.** **Step 3: Implement.** **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit** — `feat(svc): signed webhooks from a durable outbox, retried for 24 hours`

---

### Task 8: True deletion; revoked clients

**Files:**
- Create: `packages/core/src/purge/purge.ts` — a recoverable purge job in the core, with an idempotent step list kept in `.studio/purge-<id>.json` (or the platform DB for project purges).
- Modify: `packages/core/src/platform/storage/storage-service.ts` / `folder-mirror.ts` — `purgeBlobs(prefix, shas)`: snapshot the unit, then delete each blob whose sha no other manifest of the store references. `purgeUnit(prefix)` deletes a whole project unit (manifest and blobs). If the bucket keeps object versions, delete those versions too, through the object store's version listing when available.
- Create: `packages/core/src/platform/svc/routes-purge.ts` — `DELETE /assets/:a`, `/creatives/:c`, `/projects/:p` (`?purge=true` accepted and ignored).
- Modify: the client admin routes — `POST …/service-clients/:id/purge-projects` (all, or `{ projectIds }`); revoke cancels the client's running jobs.
- Test: `packages/core/test/svc-purge.test.ts`, `packages/core/test/platform-svc-purge.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface PurgeTarget { kind: 'asset' | 'creative' | 'project'; projectSlug: string; id?: string }
  export async function purge(deps: PurgeDeps, target: PurgeTarget): Promise<{ removedFiles: number; removedBlobs: number }>;   // throws CodedError 'purge-incomplete'
  ```
  - **Asset steps:**
    1. hash the asset;
    2. remove it and its library entry, `assets/.describe/*` and analysis files;
    3. find every file with the same sha256 under the project (`creatives/**`, `brand/**`, `references/**`) and remove them;
    4. remove `outputs/v*` folders of versions whose compositions referenced the asset, and mark those versions `assetRemoved: true`;
    5. remove `.studio/cache` entries and the download-area entries of exports of those versions;
    6. `git ls-files` plus `git log --all --format= --name-only` must not show the sha. If it does, throw `purge-incomplete`;
    7. purge the blobs;
    8. mark the service object purged;
    9. emit `asset.purged`.
  - **Creative:** the creative folder, its outputs and downloads, then the same blob purge.
  - **Project:** close the project (cancel its jobs), remove the folder, `purgeUnit`, the download entries, and its service objects. No Cestino.
  - Answers come within 30 s, or `202 { jobId }` and the event follows.

- [ ] **Step 1: Write the failing tests**
  - `purges every copy, output, download and blob of an asset`. Import a PNG, copy it into a composition folder, render a version (fake renderer output), export it, and snapshot to an in-memory object store. After `DELETE /assets/:a`: no file under the project has its sha; `outputs/v1` is gone; the download entry is gone; the bucket has no blob with that sha; `asset.purged` is in the outbox.
  - `a blob another project still uses is kept`.
  - `a purge resumes after a restart` (crash after step 3, reopen, the job finishes).
  - `a project purge leaves no folder, no bucket unit, no trash entry`.
  - `purge-incomplete when the bytes are in git` (a non-automatic fixture with a committed PNG, purged through the core function directly).
  - `revoking a client cancels its running jobs; admins can purge its projects`.
- [ ] **Step 2: Run them to see them fail.** **Step 3: Implement.** **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit** — `feat(svc): true deletion of assets, creatives and projects, files to bucket; revoked clients`

---

### Task 9: The clients screen in the app

**Files:**
- Create: `packages/web/src/screens/settings/ServiceClients.tsx`
- Modify: the workspace Settings screen — a "Platforms" ("Piattaforme") section, visible to admins.
- Modify: `packages/web/src/api.ts` — client routes.
- Modify: `packages/shared/src/i18n/en.ts`, `it.ts`
- Test: `packages/web/src/screens/settings/ServiceClients.test.tsx`

**Interfaces:**
- Consumes: Task 1 routes, Task 7 failed events, Task 8 purge-projects.
- UI:
  - **The list:** name, key prefix, webhook URL, last use, this month's cost, failed events count.
  - **Create:** name and webhook URL. A one-time panel shows the key and secret, with copy buttons and the text "You won't see these again" / "Non li vedrai più".
  - **Actions:** rotate key, rotate secret, edit URL, revoke (confirm dialog), purge its projects (confirm dialog naming how many).

- [ ] **Step 1: Write the failing tests:**
  - an admin sees the section and a member does not;
  - creating shows the key once, and closing the panel hides it for good;
  - revoke asks for confirmation;
  - failed events show a count.
- [ ] **Step 2: Run them to see them fail.** **Step 3: Implement.** **Step 4: Run them to see them pass**, plus `pnpm typecheck && pnpm check:i18n && pnpm build`.
- [ ] **Step 5: Commit** — `feat(web): the Platforms section for service clients`

---

### Task 10: Docs and the full suite

**Files:**
- Create: `docs/service-api.md`. It covers:
  - for clients: auth, ids, idempotency, routes, statuses, webhooks with verification code (Node example), purge, limits;
  - for self-hosters: the bucket versioning note.
- Modify: `docs/decisions-log.md` — entries for the spec's "My calls", numbered after the last one.
- Modify: `README.md`, `README.it.md` — one line on the service API.

- [ ] **Step 1:** Write the docs.
- [ ] **Step 2:** Run `pnpm test && pnpm typecheck && pnpm check:i18n && pnpm build`. Expected: all green.
- [ ] **Step 3: Commit** — `docs: the service API for other platforms`

---

### After the branch (each needs the user's yes)

1. Merge, push, deploy. Copy `platform.sqlite` first, because of migration 17.
2. A workspace admin creates the Trion client in the app. The user puts the key and secret in Trion's `.env`.
3. A live check with Trion's session:
   - one carousel of 3 slides and one reel in a test project;
   - webhooks arrive, and an export downloads;
   - a purge leaves nothing behind (verified on the server: folder, bucket, downloads).
