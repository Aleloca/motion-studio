# Service API

A stable HTTP API, `/api/svc/v1`, for other platforms (Trion, ...) that need graphics and videos made by Motion Studio's agent with nobody in between: a carousel, a single graphic, a story or a reel from a brief, a new version from a change request, files to download, the cost of each job, and true deletion afterwards. It is also the one way in for the platforms' own AI calls: `POST /llm` calls a Gemini, Anthropic or OpenAI model with the workspace's key and keeps nothing of it (see [Model calls](#model-calls-llm)).

The routes, bodies and answers are listed in the OpenAPI 3.1 document the server generates from its own route registry: `GET /api/svc/v1/openapi.json` (no key needed). Build clients and fake servers from it. This page covers what the document cannot: the rules around the routes.

- [For clients](#for-clients)
- [For self-hosters](#for-self-hosters)

## For clients

### Keys and scope

A workspace admin creates a **client** in the app (**Platforms**), gives it a name and a webhook URL, and copies the **key** and the **webhook secret**. Both are shown once.

- Keys look like `mss_...`. Send `Authorization: Bearer mss_...` on every request. No cookies, no CSRF, JSON only (a file upload is multipart). A key opens nothing outside `/api/svc/v1`.
- A client sees and changes only the projects it created, and their creatives, assets and jobs. It never sees the workspace's other projects. Anything else answers `404 not-found`.
- People never change a client's projects: in the app, through the remote MCP or otherwise. The workspace's admins can read them and stop their jobs; members and viewers do not see them at all.
- Costs and budgets are the workspace's. Spending is recorded under the client's name.
- Admins **rotate** the key (the old one keeps working for 24 hours, so you can switch without a gap; only the latest old key does: a second rotation within those 24 hours ends the oldest key at once), rotate the webhook secret, change the URL, or **revoke** the client. Revoking stops the key at once and cancels the client's running jobs. Its projects stay, and an admin can purge them from the app.
- `GET /ping` answers the client's name: use it to check a key.

### Ids and external references

Ids are opaque strings. You never see a slug or a path. A version id is `<creativeId>.v<n>`.

Projects, assets, creatives and turns (jobs) take your own `externalRef` (1 to 200 characters), unique per client and kind. `POST /projects` with an `externalRef` already used answers `200` with the existing project and ignores the new name; the same holds for assets and creatives. `GET` lists take `?externalRef=`.

### Errors

Every refusal is `{ "error": { "code": "...", "message": "..." } }`. The messages are English and for developers: branch on `code`.

| Status | `code` | Meaning |
|---|---|---|
| 401 | `unauthorized` | No key, a wrong one, a revoked one, or a rotated one past its 24 hours. |
| 400 | `invalid-request` | The body, a query or a pairing is wrong (the message names the field). Also `image: jpg` on an export, and a wrong `Idempotency-Key`. |
| 403 | `forbidden` | Not allowed. |
| 404 | `not-found` | No such object, or it is not yours. |
| 409 | `conflict` | Not now: a turn already runs on that creative, a purge of the project is running, a creative lock is held by someone else. Retry later. |
| 409 | `external-ref-taken` | Never: the `externalRef` belonged to a purged object, or names an asset of another project. Use another `externalRef`. |
| 409 | `asset-purged` | Never: the version used an asset that was purged, so it cannot be exported. Start a new turn and export the new version. |
| 409 | `budget-exceeded` | The workspace budget refused the call. |
| 400 | `model-not-priced` | `/llm` only: the model is not in the price list. The message lists the priced models of that provider. |
| 409 | `provider-not-configured` | `/llm` only: the workspace has no key for that provider. |
| 409 | `idempotency-conflict` | This `Idempotency-Key` was used with another body. |
| 409 | `idempotency-in-progress` | A request with this key is still running. |
| 409 | `purge-incomplete` | A purge could not prove it removed every copy (carries `jobId`). |
| 410 | `purged` | The object was purged: it is gone for good. |
| 429 | `rate-limited` | Over the rate or the concurrent-job limit. `Retry-After` and `retryAfter` (seconds) when known. |
| 502 | `provider-error` | A provider (images, voices, a model on `/llm`, ...) refused or failed. On `/llm` see [its errors](#errors-of-llm). |
| 504 | `timeout` | `/llm` only: the call took over 300 s (600 s when a part is audio). |
| 500 | `internal` | Something went wrong on the server. The message tells nothing more. |

A **job** that fails carries its own `error` in `GET /jobs/:j` and in the webhook, with these codes: `timeout` (the job took over its 45-minute ceiling), `no-claude-account` (the workspace has none), `claude-unavailable` (every Claude account is limited until after the ceiling; `retryAfter` is the reset time), `budget-exceeded`, `project-quarantined` (an integrity check holds the project; a workspace admin must review it), `interrupted` (the server restarted before the job ended: start it again), and `failed` (anything else). While the workspace's Claude accounts are limited but a reset is within the ceiling, the job stays `queued` and waits.

### Idempotency

`POST` and `DELETE` accept `Idempotency-Key` (1 to 255 visible ASCII characters), scoped to the client and the route; only `POST /llm` refuses it (see [Model calls](#model-calls-llm)). For 24 hours:

- the same key with the same body answers the stored answer, with the header `Idempotent-Replayed: true`;
- the same key with another body answers `409 idempotency-conflict`;
- the same key while the first request still runs answers `409 idempotency-in-progress`.

**Stored:** `2xx` answers and `4xx` answers such as `invalid-request`, `not-found`, `forbidden`, `idempotency-conflict`, `external-ref-taken`, `asset-purged` and `purged`.
**Not stored (a retry with the same key runs again):** every `5xx`, `429 rate-limited`, `409 conflict` and `409 budget-exceeded`. Those say "not now", not "no".

### Limits

- **60 requests a minute** per client; over it, `429 rate-limited` with `Retry-After`. `/llm` does not count here: it has [its own limits](#limits-of-llm).
- **4 jobs queued or running at once** per client, exports included; over it, `429 rate-limited`.
- A creative takes **one turn at a time**: a turn on a creative that is busy answers `409 conflict`.
- A job has a ceiling of **45 minutes**, then it fails with `timeout`.
- Files: assets up to 200 MB. A URL must be `https`; private addresses are refused.
- Multipart uploads: **one at a time** per client, and two at a time on the whole server; another one meanwhile answers `429 rate-limited` with `Retry-After`.
- A carousel has 1 to 20 slides.

### Creatives: kinds and formats

`POST /projects/:p/creatives` takes a `kind`, a `format`, the `brief`, and for a carousel `slides` or for a story or reel `scenes`, an optional `caption` and `assetIds`. It starts the server's agent at once.

| Kind | `format` (the first is the default) | Result |
|---|---|---|
| `carousel`, `single` | `instagram-post-4x5`, `instagram-post-1x1`, `facebook-feed-4x5`, `facebook-feed-1x1` | PNG images |
| `story` | `instagram-reel-9x16`, `facebook-story-9x16` | a PNG image |
| `reel` | `instagram-reel-9x16`, `facebook-story-9x16` | an MP4 video |

A wrong pairing answers `invalid-request`.

- **Still images use still presets.** Carousels, singles and stories are still images, so the creative's formats are the catalog's still presets of the same pixel size: whatever you asked, `files[].format` shows `instagram-image-4x5`, `instagram-image-1x1` or `instagram-story-image-9x16`. A carousel's slides are instances of that format: slide 1 is the bare format (`instagram-image-4x5`), slide `n` from 2 on is `instagram-image-4x5@<n>` (`instagram-image-4x5@2`, `@3`, ...). A reel is the only video. `GET /creatives/:c` keeps reporting the format you asked for.
- **A carousel's slide is its position**: `slides[i]` is slide `i + 1` and format instance `i + 1`; `files[].slide` is that 1-based position (`null` for the other kinds).
- Agent questions in these projects are never asked: the agent decides and states its assumptions. Tool prompts are denied, so the agent goes on without that tool.

`POST /creatives/:c/turns` with an `instruction` makes a new version. A turn that changes nothing ends `done` with no new `versionId` and `"note": "no-change"`.

### Jobs

Creating a creative, a turn, an export and a purge that takes long all answer a `jobId`. Read it with `GET /jobs/:j` or wait for the webhook.

`status` is one of `queued`, `running`, `done`, `failed`, `needs_confirmation`, `cancelled`.

- `done` carries `versionId` (not on `no-change`), and `files` for an export.
- `needs_confirmation` appears only when you sent `maxUsd` and the next **paid service** (images, voices, music, sound effects, Higgsfield clips) would pass it. The job ends without spending and carries `estimatedUsd`; start a new turn with a higher `maxUsd`. The agent's own Claude cost is not capped by `maxUsd`. Without `maxUsd` there is no cap of yours, but the workspace's budget still applies (`budget-exceeded`).
- `costUsd` is the job's cost so far in USD: the agent's Claude cost (an estimate, as in the app), the paid services, and its child jobs. It is final in the webhook. `GET /usage` sums by job, with `projectId`, `creativeId`, `from` and `to`, and adds the `/llm` calls (see [Usage of `/llm`](#usage-of-llm)).
- `cancelled` follows a cancel: a revoked client, a purge, or a person in the app.

### Export

`POST /creatives/:c/export` with `{ versionId, image?, video?, quality? }` starts a job. When it is `done`, `GET /jobs/:j` and the `job.done` webhook carry:

```json
"files": [
  { "slide": 1, "format": "instagram-image-4x5", "url": "https://...", "expiresAt": "2026-12-24T10:00:00.000Z", "sha256": "…", "bytes": 482113 }
]
```

The links are signed and last 24 hours. `sha256` is that of the bytes the link serves: check it. Images are PNG (`image: jpg` answers `400 invalid-request` for now); a reel is MP4 (`quality`: `standard`, `high` or `max`). Exporting renders what is not rendered yet, so it can take minutes. A version that used a purged asset cannot be exported (`409 asset-purged`): start a new turn and export the new version.

### Webhooks

Events go to the client's webhook URL, which must be `https` on the default port with a public address (no redirects are followed). They are written to a durable outbox first, so a restart loses none.

Events: `job.done`, `job.failed`, `job.needs_confirmation`, `job.cancelled`, `asset.purged`, `creative.purged`, `project.purged`.

The body is JSON. A job's event carries what `GET /jobs/:j` answers (`jobId`, `status`, `creativeId`, `versionId`, `costUsd`, `estimatedUsd`, `error`, `note`, `files`) plus `projectId` and your `externalRef` when the job has one. A purge event carries `projectId`, `creativeId` or `assetId`, and `externalRef`. Every event has `eventId` and `createdAt`, the same on every attempt.

| Header | Value |
|---|---|
| `X-MS-Timestamp` | Unix time in seconds of this attempt. |
| `X-MS-Signature` | `v1=` and the hex HMAC-SHA256, with your webhook secret, of `timestamp + "." + body` (the raw body bytes). |

**Delivery.** A `2xx` within 10 seconds counts. Otherwise it is retried after 10 s, 30 s, 2 min, 10 min, 30 min, then every hour, until 24 hours after the event; then it is given up and shown to the workspace's admins. Delivery is at least once: **dedupe by `eventId`**, and reject a timestamp more than a few minutes old.

Verify in Node (use the raw body, before any JSON parsing):

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyWebhook(rawBody, headers, secret, toleranceSec = 300) {
  const timestamp = headers['x-ms-timestamp'];
  const signature = headers['x-ms-signature'];
  if (!timestamp || !signature) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > toleranceSec) return false;
  const expected = 'v1=' + createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}
// then: parse the body, skip it if its eventId was already handled, answer 200.
```

### Purge: true deletion

A picture may show a patient, so every `DELETE` (`/assets/:a`, `/creatives/:c`, `/projects/:p`) is a **purge**. There is no soft delete and no Cestino; `?purge=true` is accepted and changes nothing.

The answer is `200 { "purged": true }` once done, or `202 { "jobId" }` when it takes longer than 30 seconds (follow it with `GET /jobs/:j`). The `asset.purged`, `creative.purged` or `project.purged` event follows either way. A purge is a recoverable job: after a restart it resumes where it stopped.

A purge that fails (its job ends `failed`, or the `DELETE` answers an error) is **not** done: the object stays live. The server tries it again by itself, from where it stopped, after 30 seconds and then less often (at most every hour); you can also send the same `DELETE` again at any time to retry it at once. Only the `*.purged` event, or `410 purged` on the id, says it is gone.

**What is removed**

- the file and its metadata, its description and analysis;
- every copy the agent made, in work folders or compositions, found by **content** (sha256), and library duplicates of the same bytes (one that is another live asset of the same client stays, and the event's `keptDuplicates` counts it);
- the renders of every version that used it, derived versions included (a version whose inputs came from those renders), and the review copies and exports made from them: the version stays in the history, marked as such, and cannot be exported again;
- caches, thumbnails and export downloads;
- the workspace trash's entries from it;
- the agents' session transcripts that read it;
- in the server's bucket: the blobs no manifest names any more, and the old versions of those keys (see [versioning](#for-self-hosters)).

A purged creative also loses its folder, brief, caption, compositions and job records. A purged project loses its whole folder, its unit in the bucket with every blob, and its downloads.

Text is the exception: the brief, caption and composition text of a purged asset's or creative's versions stay in the project's git history (never media: see the limits below) until the whole project is purged.

**While it runs**, the project is held: new jobs and imports in it answer `409 conflict`, and its running jobs are cancelled first. **After it**, the ids answer `410 purged`, and their `externalRef` **stays taken**: a new object with it answers `409 external-ref-taken`. Audit lines and webhooks keep ids, never a file name you gave. The server's own records of what was purged (its audit log, its agent runs, its usage rows) keep ids too: a project's slug (made from its name), a creative's (made from its brief) and an asset's file name are replaced by their public ids, and the agent's commands under a purged project or creative are dropped. A project purge also removes the bucket mirror's list of the project's files. Your webhook events that name a purged project (an export's download links) get the same ids, and every delivered event is removed from the server 7 days after its delivery (events given up stay, for admins to see).

**Limits, stated plainly**

- Copies are found by their **bytes**. A copy that was re-encoded, cropped, resized or transcoded (by the agent, or by you outside Motion Studio) has other bytes and **cannot be found by content**. Renders of the versions that used the asset are removed whole, which covers what the agent made from it inside the project; anything else derived and saved elsewhere is not found.
- Projects made through this API are **automatic**: git never receives media (images, video, audio, PDF, fonts), nor the library (`assets/`, `references/`) or the analysis text. But git history **does keep text**: briefs, captions and composition text of the creatives. Purging a creative removes its files and prunes what git no longer reaches; purging a project removes the repository with the folder. If bytes of a purged asset are still found in git, the purge fails with `409 purge-incomplete` instead of claiming success.
- Logs and the audit trail hold no pixels. The bucket's own backups are covered only as in the next section.

### Model calls: `/llm`

`POST /llm` makes one synchronous call to a model with the workspace's own provider key, and answers when the model has answered. The cost goes to the workspace's usage and budget, under the client's name. Nothing of the request or the answer is kept (see [Nothing kept](#nothing-kept)).

**Providers.** `gemini`, `anthropic` and `openai`. OpenAI is called through its Responses API and takes text only: no pictures, PDF or audio. The model is the provider's exact id, and it must be in the price list; any other is refused with `400 model-not-priced` before any call, and the message lists the priced ones.

| Provider | Priced models |
|---|---|
| `gemini` | `gemini-3.1-pro-preview`, `gemini-3.5-flash`, `gemini-3.6-flash`, `gemini-3.5-flash-lite` |
| `anthropic` | `claude-opus-5-5`, `claude-opus-5`, `claude-opus-4-8`, `claude-sonnet-5-5`, `claude-sonnet-5`, `claude-haiku-5-5` |
| `openai` | `chat-latest`, `gpt-6.3-astra`, `gpt-6-luna` |

`gemini-3.5-flash` is deprecated: Google answers it with Gemini 3.6 Flash, and it is priced at 3.6 Flash's figures. Move to `gemini-3.6-flash`.

**Body**

| Field | Value |
|---|---|
| `provider` | `gemini`, `anthropic` or `openai`. |
| `model` | The exact provider id, from the price list. |
| `system` | Optional system text. |
| `messages` | 1 to 200 `{ role: 'user' \| 'assistant', content }`, alternating as the provider requires, the last one from the user. `content` is a string or a list of parts. |
| `schema` | Optional JSON Schema (2020-12) of the answer, an object at the root. The order of `properties` is kept. For Anthropic every object that does not set `additionalProperties` is sent with `additionalProperties: false`, which its structured outputs require; one that sets it to `true` is refused by Anthropic (`502`). |
| `schemaName` | `[A-Za-z0-9_-]{1,64}`, default `answer`. |
| `maxOutputTokens` | 1 to 64,000. Default: the model's own default in the price list. |
| `temperature` | 0 to 2. Passed only when the model accepts it (`gemini-3.1-pro-preview` and `gemini-3.5-flash-lite`); dropped silently otherwise (every Claude model, `gemini-3.5-flash` and `gemini-3.6-flash`). |
| `schemaValidation` | `retry` (default) or `none`. |
| `reasoning` | `none`, `low`, `medium`, `high`. Omitted: the provider's default. Gemini: `none` is a thinking budget of 0, the others the thinking level; Gemini 3.1 Pro and 3.5 Flash-Lite cannot stop thinking, so there `none` is the `low` level. Anthropic: `none` sends no effort, the others the effort. |
| `cache` | Anthropic prompt caching of the system text and the conversation so far. Default `false`: a single call with a long system text would pay the cache write and never read it. |
| `fallback` | Anthropic's server-side fallback when the model is overloaded (Claude Opus 5.5, Opus 5 and Sonnet 5.5). Default `true`. |
| `tools` | Optional, at most one entry: the provider's web search (see [Web search](#web-search)). Anthropic and OpenAI only. |
| `tags` | Optional, see [Tags](#tags). |

A part is `{ type: 'text', text }`, `{ type: 'image', data, mediaType }` (`image/jpeg`, `image/png`, `image/webp`, `image/gif`), `{ type: 'pdf', data }`, `{ type: 'audio', data, mediaType }`, or `{ type: 'image' | 'pdf' | 'audio', url }`. `data` is bare base64, without a `data:` prefix. A `url` must be `https` on a public address and answer `200`; the server downloads it into memory (never to disk) under the same size limits, and a picture's type comes from its `content-type`.

**Audio** is for Gemini only. `mediaType` is one of `audio/webm`, `audio/ogg`, `audio/mpeg`, `audio/mp3`, `audio/wav`, `audio/aac`, `audio/flac`, `audio/mp4`. Parameters are dropped, so `audio/webm;codecs=opus` (what a browser recorder gives) is taken as `audio/webm`. With a `url`, `mediaType` is optional and the response's `content-type` is used. A part the model does not take (audio on Anthropic or OpenAI, pictures or PDF on OpenAI) answers `400 part-not-supported`. Delivery 1 answered `400 invalid-request` for pictures and PDF there.

#### Web search

`tools: [{ type: 'web_search', maxUses?, location? }]` lets the model search the web with the provider's own tool. Anthropic and OpenAI only: on Gemini, or together with `schema`, the answer is `400 tool-not-supported`, before any call.

- `maxUses`: 1 to 20 searches, default 5. Anthropic only; OpenAI has no such limit and ignores it. It is Anthropic's limit for one request, not for the call: with dynamic filtering (searches run from code) and up to 4 rounds, a call can run, and be billed for, more searches than `maxUses`.
- `location`: `country` (two letters, ISO 3166-1; it is upper-cased, so `it` becomes `IT`), `city`, `region` and `timezone` (an IANA id). The provider treats it as the user's approximate place.
- The answer adds `sources`: `[{ url, title?, pageAge? }]`, one per page, no URL twice, in order of first appearance. It is `[]` when the model searched and found no source, and absent when the call has no `tools`.
- `usage.webSearches` is the number of searches billed (absent without search). `costUsd` includes the fee: $10 per 1,000 searches on both providers, plus the tokens the results add. A failed search is not billed.
- On Anthropic the call can take up to 4 rounds. If the search is still unfinished after the last one, the answer is `502 provider-error` with `error.reason: 'search-unfinished'`. The rounds already billed are charged.
- The budget check reserves more for a search call: four times the token estimate on Anthropic, plus `maxUses` searches there, and 10 searches on OpenAI. The estimate assumes `maxUses` searches: a call that runs more costs more than was reserved, and the excess is charged all the same.

**Answer `200`**

| Field | Value |
|---|---|
| `text` | The model's answer (with a schema: the JSON as text). |
| `json` | With a schema, the parsed answer whenever it parses. |
| `schemaErrors` | With a schema, what did not match: `[{ path, rule }]`, never the values. |
| `stopReason` | `end`, `max-tokens`, `refusal` or `other`. |
| `providerStopReason` | The provider's own value (`STOP`, `SAFETY`, `end_turn`, ...). |
| `provider`, `model` | `model` is the model that answered, as the provider reports it (after an Anthropic fallback, the fallback model). |
| `usage` | `inputTokens`, `outputTokens`, `cachedInputTokens`, `reasoningTokens`, and `inputByModality` (`text`, `image`, `audio`, `document`) when the provider reports it. Summed over every attempt. |
| `costUsd` | The call's cost in USD, every attempt included. |
| `tags` | Your tags, echoed (`{}` without). |
| `callId` | `l_...`: the id of the call in `/usage` and in support questions. |
| `durationMs` | The time the call took on the server. |

**Schema.** The server passes the schema to the provider's structured output and checks the answer itself.

- `retry` (default): a mismatch is tried once more with the same request. Both attempts are charged and reported. A second mismatch answers `502 provider-error` with `error.schemaErrors`.
- `none`: no retry. The answer is `200` with `schemaErrors`; you decide whether to try again.
- A cut answer (`max-tokens`), a `refusal` or another stop is never tried again and is never an error: it comes back `200` as it is, with `schemaErrors` when it does not match.
- A schema the server cannot use (a `pattern` that is not a valid regular expression, a `$ref` that does not resolve inside it, a root that is not an object) is refused with `400 invalid-request` before any call, so it costs nothing.

**No `Idempotency-Key`.** It is refused with `400 invalid-request`: storing the answer would keep it. **A retry is a new call and costs again.** Do not retry blindly on a timeout or a lost connection.

#### Limits of `/llm`

Separate from the 60 requests a minute and the 4 jobs above: `/llm` never takes a job slot.

| What | Limit |
|---|---|
| Requests | 600 a minute per client |
| Calls in flight | 12 per client; the 13th answers `429` at once (no queue) |
| Calls in flight, whole server | 16 |
| Body | 32 MB (over it: `413 invalid-request`) |
| Pictures, PDFs and audio | 20 parts in all; decoded, a picture at most 10 MB, a PDF or an audio part 20 MB, all of them 20 MB together |
| Messages | 200; 1,000,000 text characters in all, the system text included |
| Deadline | 300 s for the whole call: downloads, every search round, the provider and a schema retry. 600 s when any part is audio |

**Trion's HTTP client must wait at least 11 minutes** on calls with audio: the server's deadline is 10 minutes, and the answer (or the `504`) comes after it.

The server's admin can raise the first three, and change the audio deadline (see [For self-hosters](#for-self-hosters)).

#### Tags

At most 4. A key is `[a-z][a-z0-9_]{0,31}`, a value `[A-Za-z0-9_.:-]{1,64}`: ids and module names, never free text (no spaces). For Trion: `module` (the AI module, such as `IMAGING_SESSION`) and `site` (the clinic site's id). Tags are echoed in the answer and grouped by in `/usage`.

#### Errors of `/llm`

The table under [Errors](#errors) applies. What is particular to `/llm`:

- `400 invalid-request`: a field, a size or a count is wrong (the message names the part, such as `messages.0.content.1.data`), an `Idempotency-Key` was sent, the schema cannot be used, or a `url` could not be fetched.
- `400 model-not-priced`: the model is not in the price list; the message lists the priced models of that provider.
- `400 tool-not-supported`: web search on Gemini, or together with `schema`.
- `400 part-not-supported`: a part the model does not take: audio on Anthropic or OpenAI, pictures or PDF on OpenAI. The message names the part.
- `409 provider-not-configured`: the workspace has no key for that provider. An admin of the workspace adds it in its settings.
- `409 budget-exceeded`: the workspace's monthly budget does not allow the call. The server reserves an upper bound before the call (the input estimated from its size, plus `maxOutputTokens`, doubled with a schema retry) and settles to the real cost after.
- `429 rate-limited`: Motion Studio's own limit (the message starts with "Motion Studio's own limit") or the provider's. Either way `retryAfter` (seconds) and `Retry-After` come when known; the provider's comes from its own `retry-after`.
- `502 provider-error`: the provider refused or failed, with the provider's HTTP status in `error.providerStatus` (absent when it could not be reached or answered something unreadable) and its own message, cut to 500 characters, with the key removed. Or the answer mismatched the schema twice, with `error.schemaErrors`. A web search still unfinished after its last round is also `502 provider-error`, with `error.reason: 'search-unfinished'`. The extras (`providerStatus`, `schemaErrors`, `reason`) are at the top level of `error`, as `retryAfter` is. **A provider's 401 or 403 is `502 provider-error`, never `401 unauthorized`**: it is the workspace's provider key that was refused, not your `mss_` key.
- `504 timeout`: the call took over 300 s, or 600 s with audio.

#### Cost

`costUsd` is computed from the usage the provider reports, at the price list's figures (reasoning tokens billed as output). Every billed attempt counts:

- a schema retry: both attempts;
- an Anthropic fallback: the attempts the overloaded model declined, each at its own model's price, and the answer at the model that gave it;
- a fallback model that is not in the price list is priced at the requested model's figures (the call's row is marked `ok-unpriced-fallback`).

A call that fails after the provider has answered (a schema mismatched twice, a client that left) still costs what was billed. So does a search call that fails after a round was paid: the error carries no text and no sources, and the call row, the usage and `/usage` show the cost and the searches.

A call aborted while the provider was still generating (the deadline, or the client leaving before the answer) is recorded at $0, although the provider may still bill it. Keep `maxOutputTokens` within what the model can produce in 300 s.

#### Usage of `/llm`

`GET /usage` keeps its answer and adds `llm`, for the same `from` and `to`:

```json
"llm": { "totalUsd": 0.0765, "calls": 12, "groups": [
  { "tags": { "module": "IMAGING_SESSION" }, "provider": "gemini", "model": "gemini-3.6-flash", "calls": 12, "inputTokens": 30500, "outputTokens": 4100, "webSearches": 0, "costUsd": 0.0765 }
] }
```

- `groupBy` is a comma list of `provider`, `model` and tag keys (`?groupBy=module,model`). Without it, one group of all the calls. A call without a grouped tag leaves that key out of `tags`.
- `calls` and the tokens count only the successful calls. `webSearches` counts every search billed, failed calls included.
- `costUsd` and `totalUsd` count all the money spent, including calls that were cancelled (the client left after the provider answered) or failed after a billed attempt. So a group can show cost with no call.
- `projectId` and `creativeId` narrow the jobs only, never `llm`.
- A call aborted while the provider was still generating (the deadline, or the client leaving) is recorded at $0, although the provider may still bill it.
- `/llm` spend shows in the workspace's Budget screen and in the client's usage, not in the per-project Usage screen.

#### Nothing kept

Clients send clinical data. The prompt, the system text, the attachments (audio included, and the files fetched from a `url`), the schema, the search location, the sources and the answer live in memory for the call only.

What is recorded per call, metadata only:

- a call row: `callId`, the client, the workspace, provider, model, input, cached input and output tokens, searches billed, cost, tags, status (`ok`, `ok-no-usage`, `ok-unpriced-fallback`, `cancelled` or the error code), duration and time. It stays with the workspace's usage until the workspace is deleted;
- when the provider answered, a usage row of the workspace (kind `llm`, the provider, the cost, the `callId`) and an audit line (provider, model, cost, `callId`).

What is never written: anything of the request or the answer, in any table, log or file. An error log line holds the error's class, code and stack frames only, never its message (a provider's refusal may quote the prompt). The provider's message goes back to you in the `502` and nowhere else. A test sends markers in every field (audio, a `url`, `location.city`, the sources, an error message) and checks that none reaches the output, the logs, the database or any file under the data folder.

## For self-hosters

- **Create a client** as a workspace admin in the app: **Platforms**. The key and the webhook secret are shown once. Server admins see every client.
- **Object versioning.** True deletion removes the purged files' old versions from the bucket too, if it keeps versions. The access key then needs to list and delete versions (`s3:ListBucketVersions`, `s3:DeleteObjectVersion`). Use no Object Lock or retention rule: a version that cannot be deleted keeps a purged picture. See [Self-hosting](self-hosting.md).
- **Migration.** The service API adds tables to `platform.sqlite` (migration 17). Copy the file before the first start of a version that has it.
- **A new default format**, `instagram-story-image-9x16` (Instagram, Story image 9:16, 1080x1920), joins the built-in catalog: stories made through the API use it.
- **Set `PLATFORM_ORIGIN`** to the public address clients reach: the download links of exports are made on it. Unset, `GET /jobs/:j` makes them on the request's own address, and the webhooks on the address the server listens on (its bind address, usually unreachable from outside).
- **People and client projects.** A client's projects are its own: nobody changes them in the app or through the remote MCP. Workspace admins can open them read-only and stop their jobs; members and viewers do not see them.
- **Jobs need the workspace's Claude account** like any agent work: with none, a job fails with `no-claude-account`.
- **`/llm` needs the workspace's key for the provider called** (Gemini, Anthropic or OpenAI), entered by a workspace admin in the workspace's settings (an Anthropic API key, not a Claude account; see [Providers](providers.md#service-api-text-gemini-anthropic-and-openai)). The server's environment is never read for them.
- **`/llm` limits.** `SVC_LLM_RPM` (default 600 requests a minute per client), `SVC_LLM_CONCURRENT` (12 calls in flight per client) and `SVC_LLM_SERVER_CONCURRENT` (16 on the server) raise them without a release. `SVC_LLM_AUDIO_DEADLINE_MS` (default 600000) is the deadline of calls with audio; it can only lower it, since 600 s is the most (the Gemini module and the sample proxy files stop there). A value that is not a positive integer keeps the default.
- **The reverse proxy must accept a 32 MB body and wait 300 s for an answer, 600 s for calls with audio** (11 minutes to be safe), on `/api/svc/v1/llm`. The shipped Caddy and nginx files already do. See [Self-hosting](self-hosting.md#the-service-apis-model-calls).
- **Migration 18** adds the `/llm` call table and lets the key vault and the usage take `gemini` and `anthropic`. **Migration 19** adds the searches column to it. Copy `platform.sqlite` before the first start of a version that has them.
