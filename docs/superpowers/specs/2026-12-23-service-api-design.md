# Service API: Motion Studio as the media hub for other platforms (design)

Draft of 2026-12-23, written for the user's approval.

## Why

The user builds several products (first Trion, the clinics' management app). Each needs to generate images and
videos, and to analyse pictures, videos and PDFs. Today each would have to integrate OpenAI, ElevenLabs, Higgsfield,
Gemini and the Claude CLI on its own. The user wants that part centralised in Motion Studio. Any of their platforms
calls one stable API with its own key and finds the providers' keys, budgets, costs, the brand kit, and the agent
already there.

The first client is Trion's Social module. A social post approved in Trion (carousel, single graphic, story, reel)
becomes graphics or video made by Motion Studio's agent with no person in between. The files go back to Trion. A
clinic's change request becomes a new version. The pictures can show patients, with their consent, so a true,
final deletion is part of the first delivery. Trion's proposed contract is in
`/Users/it/git/trion/trion-gestionale/.orchestrazione/task/SOC-MS-contratto-motion-studio.md`; this design keeps its
shape where it fits and says where it changes it.

## Goals

- **Clients.** Each external platform is a *service client* registered in one workspace. It has a key, a webhook URL
  and a webhook secret, all managed by the workspace's admins in the app. Costs and budgets are the workspace's.
- **One stable API** under `/api/svc/v1`, documented. It works the same for any client and does not change when the
  app's own routes do.
- **Phase 1: the project flow, which is what Trion needs.**
  - Projects for the client, with a brand kit.
  - Assets imported from a URL.
  - Creatives of four kinds (carousel, single, story, reel) composed by the server's agent with nobody waiting.
  - Change requests as new versions.
  - Exports with links.
  - Cost per job, signed webhooks, and true deletion of assets, creatives and projects.
- **Phase 2: calls without a project.**
  - Generation: image, video, voice, music, sound effect. The file is downloadable for 24 hours, then deleted.
  - Analysis: pictures, video, PDF, with the caller's prompt and JSON schema. The answer is that JSON. Nothing is
    kept.
  - Two new pay-as-you-go providers: Google Gemini and Anthropic (Claude by API key).

## Non-goals

- A spending cap per project or per client. No cap for now (confirmed by the user, 2026-12-23). `maxUsd` per job is
  optional, and the workspace's monthly budget caps still apply. The code keeps a per-client cap cheap to add later.
- People working in client projects through the app. Client projects are driven only by their client (decided by the
  user). The app may show them read-only, but this design adds no editing for them.
- Review links, client feedback or publishing for client projects. Review happens in the client's own product.
- One client spanning several workspaces.
- Moving Trion's clinical analyses from Gemini to Motion Studio. That is the user's later decision; Phase 2 only makes
  it possible.
- Using the workspaces' Claude subscription accounts for client traffic. Analysis uses API keys. The agent that
  composes creatives keeps using the workspace's Claude account as today.

## Anti-goals (failures even if it works)

- **Lingering pixels.** A patient's picture survives a purge anywhere: project folder, git history, outputs, exports,
  caches, the bucket, or logs.
- **A stuck job.** A client's job waits for a person who will never come.
- **Crossed clients.** A client reads, changes or deletes something of another client, or of the workspace's own
  projects.
- **Key leaks.** A client key or webhook secret is logged, shown twice, or accepted after revocation.
- **Hidden costs.** A job finishes and the client cannot learn what it cost.

## Approaches considered

- **A dedicated, stable API with service clients, and projects marked automatic.** Chosen. The client talks to a
  documented interface. Internally it reuses the core's routes and services, the way the remote MCP does (an injected
  request signed in as an actor). Client projects follow rules made for nobody watching.
- **A service key on the app's own routes.** Rejected. Clients would depend on internal routes that change with the
  app, and external refs and idempotency would have to be added across the app.
- **A separate service outside Motion Studio.** Rejected as too heavy for this work.

For calls without a project, two ways were considered:

- **Direct calls.** Chosen. Analysis goes straight to the provider and keeps nothing. Generation keeps only the file,
  for 24 hours, in the download area.
- **A hidden scratch project per client.** Rejected. Clinical material would pass through a project folder, git and the
  bucket, even if briefly.

## Decided by the user (2026-12-23)

- Go ahead. The service is for any of their platforms, not only Trion.
- Client projects are driven only by their client, with no people in them.
- True deletion is in the first delivery. Patient pictures may be sent from the start.
- Analysis uses Gemini and Claude by API key. The subscriptions stay for the agent.
- Direct calls for work without a project. Phase 1 is the project flow, Phase 2 the calls without a project. One
  design, two deliveries.
- No spending cap for now (confirmed 2026-12-23).
- Expected volume at the start: a few jobs a day per clinic, tens in all. Defaults: 4 concurrent jobs and 60 requests
  a minute per client; the in-process queue is enough.

## This design and Trion's draft

This design is the contract. Trion adapts to it. It differs from Trion's draft of 2026-12-23 in these points:

- Key prefix `mss_` (Trion's draft already says so).
- Assets: `POST /projects/:p/assets`, not `.../assets/import`. It also takes multipart.
- No `PUT /projects/:p/budget` (no caps for now).
- Export runs as a job. The files arrive in `GET /jobs/:j` and in the `job.done` webhook, not in the POST answer.
- Delete is always a purge. `?purge=true` is accepted and ignored.
- Job status adds `cancelled`.
- Events add `job.cancelled`, `creative.purged` and `project.purged`.
- The webhook signature header is `X-MS-Signature: v1=<hex>`.
- Errors are `{ error: { code, message } }`.
- Ids are opaque. Lookup by `externalRef` works on each GET list.
- The webhook body adds `createdAt`, `projectId`, `assetId` and `estimatedUsd`.

## Phase 1

### 1. Service clients

- A platform table `service_clients`:
  - `id`, `workspace_id`, `name`;
  - `key_prefix`, `key_hash` (the key is shown once, then only its hash is kept);
  - `webhook_url`, `webhook_secret` (encrypted like the workspace secrets, shown once);
  - `created_by`, `created_at`, `last_used_at`, `revoked_at`.
- Keys look like `mss_<random>`, at least 32 random bytes. `ms_` is not usable: it belongs to the retired tokens.
- **Workspace admins in the app** can create a client, rotate its key (the old one keeps working for 24 hours), rotate
  its webhook secret, change its URL, revoke it, and see its last use and its costs. Server admins see every client.
- **The client's actor** is a `PlatformActor` with `userId: 'client:<id>'`, `role: 'member'`,
  `via: 'service'`, and `label` set to the client's name. Audit lines name it. Locks taken by it read "client: <name>".
- **Scope.** A client sees and changes only the projects it created, and their creatives, assets and jobs. It never
  sees the workspace's other projects, and they never see it. Every façade route checks ownership before calling the
  core.
- **Ownership** lives on the platform. A table `service_objects` holds `clientId`, `kind` (project, asset, creative,
  job), `externalRef`, `workspaceId`, the internal ids (project slug, creative slug, asset file, job id) and the opaque
  public id. It is unique on `(clientId, kind, externalRef)`. The project's settings also carry `automatic:
  { clientId }`, so the core knows its rules.
- **Revoked clients.** Revoking a client stops its key at once and cancels its running jobs. The cancel is a person's
  cancel, so a paid Higgsfield clip that still arrives is kept, as today. Its projects stay. A workspace admin can
  purge them from the app's client screen, one by one or all of them. Admins can also read client projects in the app,
  but cannot edit them.
- **Limits.** A per-client rate limit of its own (wide, like the MCP's), and a cap on concurrent jobs per client.

### 2. The façade

- Routes live in the platform app under `/api/svc/v1`, authenticated by `Authorization: Bearer mss_…` only. No
  cookies and no CSRF; JSON only.
- Every request runs as the client's actor, through an internal caller like the MCP's (`app.inject` with a boot
  secret and the client id), so route policy, roles and locks apply as for anyone.
- **Idempotency.** Every POST and DELETE accepts `Idempotency-Key`, scoped per client and route. Within 24 hours:
  - the same key with the same body answers the stored answer (2xx and 4xx are stored; 5xx are not, so a retry runs
    again);
  - the same key with another body answers 409 `idempotency-conflict`;
  - a request still in progress with the same key answers 409 `idempotency-in-progress`.

  The store is a platform table with a sweep. `POST /projects` with an `externalRef` already used answers 200 with the
  existing project and ignores the new `name`.
- **External refs.** Projects, assets, creatives and jobs carry the client's `externalRef` (string, up to 200
  characters), unique per client and kind. They can be found by it (`GET …?externalRef=`).
- **Errors** are `{ error: { code, message } }`, with stable codes: `not-found`, `invalid-request`, `forbidden`,
  `budget-exceeded`, `idempotency-conflict`, `rate-limited`, `provider-error`, `purged`.
- **IDs** are opaque strings. The client never sees slugs or paths.
- An OpenAPI document is served at `/api/svc/v1/openapi.json`, so clients can build fake servers that match exactly.

### 3. Automatic projects

A project created by a client is marked automatic in its project settings: `automatic: { clientId }`. It changes
three things.

- **No pixels in git.** The project's `.gitignore` excludes every media file anywhere in the tree: images, video,
  audio, PDF, and fonts other than Google fonts. Git keeps only text: briefs, compositions, versions, usage. The files
  stay on disk, and the bucket mirror still copies them, so a restore works. This is what makes true deletion possible
  without rewriting history.
- **Nobody waits.** See section 5.
- **No Cestino.** A deleted automatic project is purged, never moved to the trash.

### 4. Routes (Phase 1)

| Method | Route | Body → answer |
|---|---|---|
| POST | `/projects` | `{ externalRef, name }` → `{ projectId }`. Idempotent by `externalRef`. |
| GET | `/projects/:p` | → `{ projectId, externalRef, name, createdAt }` |
| PUT | `/projects/:p/brand` | `{ colors[], fonts[], tone?, logoAssetId? }` → `{ ok }`. Writes the brand kit (the same schema as the app's). Fonts are names of Google fonts, fetched by the server. |
| POST | `/projects/:p/assets` | `{ url, externalRef, fileName }` or multipart with the file → `{ assetId, kind, width?, height?, durationSec? }`. URL: https only, private addresses refused, up to 200 MB. Short-lived signed URLs work. |
| DELETE | `/assets/:a` | → `{ purged: true }` once done. Always a purge (section 7). |
| POST | `/projects/:p/creatives` | `{ externalRef, kind, format, brief, slides?, scenes?, caption?, assetIds[], maxUsd? }` → `{ creativeId, jobId }` |
| POST | `/creatives/:c/turns` | `{ instruction, externalRef?, assetIds?, maxUsd? }` → `{ jobId }`. A new version. |
| GET | `/creatives/:c` | → `{ creativeId, externalRef, kind, format, slides, versions: [{ versionId, createdAt, status }] }` |
| GET | `/jobs/:j` | → `{ jobId, status, creativeId?, versionId?, costUsd, estimatedUsd?, error? }` |
| POST | `/creatives/:c/export` | `{ versionId, image?: 'png'\|'jpg', video?: 'mp4', quality? }` → `{ jobId }`. The files come with the job: `GET /jobs/:j` then also carries `files: [{ slide, format, url, expiresAt, sha256, bytes }]`. Links last 24 hours. |
| GET | `/usage` | `?projectId&creativeId&from&to` → costs by job and in total. |
| DELETE | `/creatives/:c` | → `{ purged: true }` |
| DELETE | `/projects/:p` | → `{ purged: true }` |

- **Kinds and formats.** The caller gives `format`:
  - `carousel` and `single`: `instagram-post-4x5` (default) or `instagram-post-1x1`.
  - `story` and `reel`: `instagram-reel-9x16`.
  - The Facebook presets are accepted too.
  - A wrong pairing answers `invalid-request`.
- **Carousel.** The creative has N format instances of the same preset, one per slide, in slide order. This uses the
  existing format instances; their limit is 20. `slides: [{ title, text, assetIds[] }]`: slide *i* is instance *i*.
  The agent is told in the brief to treat the slides as one series with a shared look.
- **Reel and story.** `scenes: [{ title, text, note }]` is the script. A reel is a video composition. The agent may
  call the paid services (voice, music, sound effects, and Higgsfield clips) within `maxUsd`.
- **Assets.** `assetIds` are the client's own assets; any other id answers `not-found`.
- **Job status.** One of `queued | running | done | failed | needs_confirmation | cancelled`. `needs_confirmation`
  appears only when `maxUsd` was given and the next paid call would go over it. The job then ends without spending,
  with `estimatedUsd` set to what it would need. The client starts a new turn with a higher `maxUsd`.
- **Turns.** A turn that changes nothing ends `done` with no new `versionId` and the note `no-change`.

### 5. Nobody waits (automatic projects)

Each place a turn can wait for a person gets an automatic answer when the project is automatic.

- **Questions** (the agent's `AskUserQuestion`) are answered at once: "Nobody can answer: choose the most reasonable
  option and say so in your summary." The prompt for automatic projects also tells the agent not to ask.
- **Tool permission prompts** outside the sandbox's auto-approval are denied with a reason. The agent goes on without
  that tool.
- **Paid calls.** No card is shown. With `maxUsd`, each call is checked against what the job has spent so far, and
  going over ends the job `needs_confirmation`. Without `maxUsd`, there is no cap, but the workspace budget gate still
  applies; refused, the job fails `budget-exceeded`.
- **Locks.** The client's actor holds the creative's lock during the job. Two jobs on one creative queue one after the
  other.
- **Integrity quarantine.** The job fails with code `project-quarantined`. A workspace admin sees it in the app.
- **Transcription choice** (video analysis inside a turn) uses the workspace's saved method, or none.
- **Timeouts.** A job has a ceiling of 45 minutes (my call), then fails `timeout`.
- **Claude account.** The agent uses the workspace's Claude account as today.
  - No account at all: the job fails at once with `no-claude-account`.
  - Every account limited: the job stays `queued` and waits, within its 45 minutes, for a reset. If the reset is
    farther away than that, it fails at once with `claude-unavailable` and `retryAfter`, the reset time.
- **Budget actor.** Spend by a client is recorded with the client's actor (`client:<id>`). Usage screens show it under
  the client's name. The Claude agent's cost is shown but not gated, as today.

### 6. Costs per job

- Every ledger line already carries a job id. Jobs started by a job, such as Higgsfield clips or generations made
  during a turn, carry the parent's id as `parentJobId`.
- `costUsd` of a job is its own lines plus its children's: the agent's Claude cost, which is an estimate as today,
  plus the paid services. It is updated until the job and its children end, and is final in the webhook.
- `GET /usage` sums by job, creative and project for the client.

### 7. True deletion

A purge is a background job. The answer comes when it is finished, or a `202 { jobId }` when it takes longer than 30
seconds, then the `asset.purged` event.

- **Asset.** It removes:
  - the file and its metadata, and its describe and analysis files;
  - every copy the agent made in work folders or compositions (found by content hash);
  - the outputs and exports that contain it, meaning those whose version used it: the whole version's outputs;
  - its caches and thumbnails;
  - the download area entries.

  Then it syncs the bucket mirror and deletes those blobs at once, after a reference check against the other
  manifests. Versions that used the asset stay, marked "asset removed", and the client may export them again only
  after a new turn.
- **Creative.** The same for every file of the creative, plus its folder.
- **Project.** The project folder, its bucket unit with all its blobs, its download entries, its client refs and
  pending files. No Cestino.
- **Git.** Automatic projects never commit media (section 3), so no history rewrite is needed. Projects become
  automatic only when a client creates them: an existing project never does. Clients cannot import whole projects. A
  purge that still finds the asset's bytes in git fails loudly (`purge-incomplete`) instead of claiming success.
- **Text.** "No pixels" covers media. Purging a creative or a project also removes its text: briefs, captions and
  compositions. The usage lines (costs, ids, no content) stay.
- **Restart.** A purge is a recoverable job with an idempotent list of steps. After a restart it resumes where it
  stopped.
- **Logs and audit** keep no pixels. The audit line is `asset.purged` with ids and the client, never file names given by
  the client.
- **Bucket backups.** If the bucket has object versioning, the purge deletes the old versions of those keys too. This
  is documented as a requirement for self-hosters.

### 8. Webhooks

- They are sent to the client's `webhook_url` from a platform outbox table, so they survive a restart.
- The body is `{ eventId, type, createdAt, jobId?, creativeId?, projectId?, assetId?, externalRef?, versionId?,
  costUsd?, estimatedUsd?, error? }`.
- Signature: `X-MS-Timestamp`, and `X-MS-Signature: v1=<hex HMAC-SHA256(secret, timestamp + "." + body)>`.
- Events: `job.done`, `job.failed`, `job.needs_confirmation`, `job.cancelled`, `asset.purged`, `creative.purged`,
  `project.purged`.
- Delivery: a 2xx answer within 10 seconds counts as delivered. Otherwise retries come at growing delays for 24 hours,
  then the event is given up and shown to the workspace admins.
- The client verifies the timestamp window and dedupes by `eventId`.
- Webhook URLs are https only, and private addresses are refused (the safe fetch).

## Phase 2

### 9. Generation without a project

| Method | Route | Body |
|---|---|---|
| POST | `/generate/image` | `{ prompt, width, height, quality?, references?: [{ url }], maxUsd? }` |
| POST | `/generate/video` | `{ model, mode, prompt, image?: { url }, durationSec?, aspectRatio?, resolution?, audio?, maxUsd? }` |
| POST | `/generate/voice` | `{ provider?, text, voice?, format? }` |
| POST | `/generate/music` | `{ prompt, durationSec, instrumental? }` |
| POST | `/generate/sfx` | `{ prompt, durationSec?, loop? }` |

- Each answers `{ jobId }`. The job uses the existing provider modules and the workspace's keys.
- The result is files in the existing download area (`creatives/download-area.ts`, `<dataDir>/downloads/`, outside
  projects and outside the bucket mirror), `files: [{ url, expiresAt, sha256, bytes, contentType }]`. They are deleted
  after 24 hours, and at once when the client is purged. Nothing goes into a project.
- `maxUsd` works as in section 4. The estimate is free: `?estimate=true` answers `{ estimatedUsd }`.
- Higgsfield runs through the same runner, its pending file kept in a client area outside projects, so a restart
  still recovers a paid clip.

### 10. Analysis

`POST /analyze`:

- Body:
  - `inputs: [{ url } | { data: base64, mediaType }]`: up to 20 pictures, or 1 video, or PDFs;
  - `prompt` and `schema` (a JSON Schema for the answer);
  - `model` (exact id) or `tier: 'fast' | 'precise'`;
  - `provider?: 'gemini' | 'anthropic'`, `temperature?`, `maxImageEdge?` (the server resizes before sending), and
    `language?`.
- It answers synchronously: `{ result, model, provider, inputTokens, outputTokens, costUsd }`. With `async: true` it
  answers a `jobId` and a webhook instead (for videos).
- Nothing is kept: inputs and answer stay in memory only. Logs and the ledger keep the model, tokens, cost and the
  client, never the prompt, inputs or answer.
- A result that does not match the schema is retried once, then answers `provider-error` with the validation errors.
- Providers:
  - Gemini (`GEMINI_API_KEY`) for pictures, PDF and video;
  - Anthropic (`ANTHROPIC_API_KEY`, the workspace's API key, not a Claude account) for pictures and PDF.

  Both join the vault, the key checks, the price lists, budgets and usage like the other providers.
- Limits: 20 inputs, 20 MB per picture, 50 MB per PDF, video by the provider's own limit. Over that answers
  `invalid-request`.

## Constraints

- Keys and secrets: shown once, stored hashed (the client key) or encrypted (the webhook secret), never logged, and
  redacted from errors. Client keys work only on `/api/svc/v1`.
- Every outbound fetch (imports, webhooks, provider downloads) uses the safe fetch.
- English for the API's own texts. Italian and English for everything shown in the app (the clients' admin screen).
- Tests: simulated providers and a simulated client. A fake client server checks the webhook signature.
- The shared host rules hold: changes to Caddy, Stubwise or Prototyper are announced and get a yes; Caddy is reloaded,
  never restarted.

## My calls (the user can change any)

- Client keys are scoped to the projects the client created, with ownership in a platform table.
- Revoking a client cancels its jobs and keeps its projects, which admins can purge from the app.
- Idempotency is per client and route; 5xx answers are not stored.
- No Claude account fails at once; a limited account waits within the job's 45 minutes.
- Limits: 4 concurrent jobs and 60 requests a minute per client.
- A rotated key keeps working for 24 hours.
- Keys use the prefix `mss_`.
- Opaque ids, and an OpenAPI document served by the API.
- Automatic projects keep no media in git. The bucket mirror still holds them until a purge.
- Agent questions in automatic projects are answered with "choose the most reasonable option". Tool prompts are
  denied.
- A job ceiling of 45 minutes.
- Export through a job, with the files in `GET /jobs/:j` and the webhook (not in the POST answer).
- Delete is always a purge for client objects. There is no soft delete through the API.
- A purge removes the whole outputs of the versions that used the asset.
- Webhook retries for 24 hours; then the event is shown to the workspace admins.
- Analysis is synchronous by default, with async for videos. Nothing is kept.
- Phase 2 generation files live 24 hours.

## Left to the builder

- Where in the platform the façade's caller and the client actor plug in (likely next to the MCP caller).
- The exact media extensions for the automatic `.gitignore`, and how existing projects stay unaffected.
- How the purge finds agent-made copies (content hash over the project tree) and the bucket blobs (the manifests).
- The outbox worker's schedule and back-off curve.
- Gemini's and Anthropic's request formats and price tables. Read them when building Phase 2.
- The app screen for clients (a section in workspace Settings).
