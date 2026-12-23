# Higgsfield: generated video clips (design)

Draft of 2026-12-22, written for the user's approval. The user picked approach B (a curated set of three models).

## Why

The team makes motion-graphics videos and today can generate images (OpenAI), voices, sound effects and music
(ElevenLabs), but no moving footage. The user wants generated clips as a paid service, used in a mix of ways with no
fixed default: a clip made from a description, and a clip that animates a picture already in the project's Assets.
They opened a Higgsfield API account with $20 of credit for the tests.

Higgsfield (docs.higgsfield.ai, read 2026-12-22) sells API access pay-as-you-go from a prepaid USD balance (no plan, $5
minimum top-up, funds expire after a year, commercial use allowed per its Help Center). One API reaches many video
models; generation is asynchronous (minutes); a free estimate endpoint prices a request before it is sent.

Success: from the app, from the server's own Claude and from a person's Claude through the connector, someone asks for a
clip, sees its cost, says yes, and a few minutes later the clip is in Assets, ready for a composition, with the cost in
the usage ledger and the workspace budget respected.

## Goals

- A new provider, **Higgsfield**, with the workspace's own key, entered in the app by a person (never by Claude, never
  from the repo's `.env`).
- A new paid kind, **video**: text to video and image to video, on three models:
  - **Kling 4.5 Preview**: 3–45 s; 480p draft or 1080p; no audio.
  - **Seedance 2.5**: 4–30 s; 480p, 720p or 1080p; scene audio on or off.
  - **MiniMax H3**: 5–15 s; 2K only; no audio.
- Available in the three places the other paid services are: the Generate dialog in Assets, the server agent's tools,
  and the connector's MCP tools.
- Same rules as every paid service: the cost is shown first and nothing runs without a yes; the budget gate applies;
  every billed call writes a usage line; the file lands in Assets and is committed.

## Non-goals

- Reference-to-video (Seedance and MiniMax), video edit and extend, last-frame images (`end_image_url`), Kling's
  draft finalize: possible later, not now.
- Higgsfield images (Soul): OpenAI stays the image provider.
- Any other Higgsfield model, or a pass-through to any endpoint (approach C, rejected).
- Webhooks.

## Anti-goals (a failure even if it works)

- A clip billed and lost: paid for at Higgsfield but never reaching Assets (a restart, a cancel, a failed download).
- A cost shown that is not the cost charged, or a call that runs without the person's yes.
- Claude choosing a model or settings the server cannot check before spending.

## Approaches considered

- **A. Kling 4.5 only.** Simplest, predictable prices, a cheap 480p draft. Not chosen: the user wanted more choice.
- **B. A curated set: Kling 4.5, Seedance 2.5, MiniMax H3.** Chosen by the user: more choice of style, and Seedance's
  scene audio. Costs: each model has its own fields and limits, so the server keeps a small table per model and checks
  every request against it before estimating; the person and Claude must pick a model.
- **C. Pass-through to any Higgsfield endpoint.** Rejected: the server could not check anything before spending, and a
  wrong call by Claude would cost money.

## Higgsfield API, as used

- Base `https://api.higgsfield.ai`; header `Authorization: Key <ID>:<SECRET>`; `Idempotency-Key` accepted.
- Submit `POST /<endpoint>` → `{ request_id, status_url, cancel_url, … }`. Poll `GET /requests/<id>/status`: `queued`,
  `in_progress`, `completed`, `failed`, `nsfw`, `canceled`. On `completed` the clip is at `video.url` (Seedance's audio is
  inside the same file). Outputs are kept at least 7 days.
- Estimate `POST /estimate/<endpoint>` with the same body → `{ "usd": "0.094" }`.
- Input images: `POST /files/generate-upload-url { content_type }` → `{ upload_url, upload_headers, public_url }`; PUT the
  bytes to `upload_url` with no credentials (it expires after an hour); send `public_url` as `image_url`. Types: jpeg,
  png, webp, gif.
- Errors `{ detail }`: 403 insufficient balance; 429 `account_queue_full` with `retry_after_seconds`; 503 retryable. Every
  answer carries `X-Correlation-ID`. `failed`, `nsfw` and timed-out requests are not charged.
- `DELETE /requests/<id>` removes a request's outputs before the 7 days (documented on the requests page).
- The answer never says what was billed: the estimate is the only figure the server has.

Endpoints and fields (from the model pages):

| Model | Text to video | Image to video | Duration | Resolution | Aspect ratio | Other |
|---|---|---|---|---|---|---|
| Kling 4.5 Preview | `kling-video/v4.5-preview/text-to-video` | `…/image-to-video` (`image_url`) | 3–45 | `1080p`, or the 480p draft (`resolution: 480p` + `draft: true`) | text only: 21:9, 16:9, 4:3, 1:1, 3:4, 9:16 | — |
| Seedance 2.5 | `bytedance/seedance-2.5/text-to-video` | `…/image-to-video` (`image_url`) | 4–30 | `480p`, `720p`, `1080p` | text only: same six | `generate_audio` |
| MiniMax H3 | `minimax/h3/text-to-video` | `…/image-to-video` (`image_url`, prompt required) | 5–15 | `2K` | text: same six; image: follows the picture | `aigc_watermark: false` |

Prices: Kling's page gives $0.049/s for the 480p draft and $0.197/s at 1080p. Seedance and MiniMax publish none. The
server never keeps a price list for Higgsfield: every estimate comes from `/estimate`.

## What gets built

### 1. The provider and its key

- `higgsfield` joins `PROVIDER_IDS` (shared), the vault (`HIGGSFIELD_API_KEY` in `PROVIDER_ENV`, so it is also scrubbed
  from programs the core starts), the Settings key list and `docs/providers.md`.
- The key is one string `ID:SECRET`, exactly as the Higgsfield console shows it; a value without exactly one `:` is
  refused when saved, with a message that says the format.
- Key check: capabilities `key` and `video`. The check is a free call, the estimate of a 5 s Kling draft (401 → key
  refused). A 403 for balance is not a key problem: shown as "credit used up", not as a missing permission.
- `paidProviderSchema` gains `higgsfield`, `paidServiceSchema` gains `video`; the unit is `seconds`.

### 2. The request and its checks (one module, `providers/higgsfield.ts`)

A request is `{ model, mode: 'text' | 'image', prompt, image?, durationSec, aspectRatio?, resolution?, audio? }`.

- A table per model holds its endpoints, duration range, resolutions, default resolution and whether it takes an aspect
  ratio and audio. The request is checked against it before any estimate, so a bad field fails at once and costs nothing.
- `image` is a file in the project's Assets (a path relative to `assets/`), jpeg, png, webp or gif, at most 20 MB
  (my call; Higgsfield publishes no limit). Image to video takes no aspect ratio: the clip follows the picture.
- Defaults: Kling 1080p, Seedance 720p with audio on (the provider's default, and its reason to be in the set), MiniMax
  2K; aspect ratio 16:9 for text to video; duration 5 s.
- MiniMax image to video needs a prompt (the others make it optional).
- The body sent is built from the table, never passed through from the caller.

### 3. The estimate

- `POST /estimate/<endpoint>` with the real body. For image to video the estimate uses a placeholder image URL if
  Higgsfield accepts one; otherwise the picture is uploaded first (free) and its `public_url` reused for the generation
  if it is still within its hour. The builder checks which works.
- When: at the POST (it answers `estimate: true` and feeds the first budget check, as `paidOf` does today, but async)
  and again inside the job just before the confirmation. The card shows the job's figure. With `confirmedUsd` (the
  connector), a job estimate above it fails the job before anything is spent, saying the price moved; the person asks
  again. What is recorded is the job's estimate, never above the confirmed figure.
- The estimate is the cost on the approval card, in the connector's answer and in the budget gate. It is what the usage
  line records (`costUsd`), with `units: { amount: durationSec, unit: 'seconds' }` and the model's endpoint as `model`.
- An estimate that fails (network, 5xx) refuses the generation: an unknown cost is never confirmed (video never takes
  the `estimatedUsd: null` path the other kinds may have).
- `model` in the usage line is free text (the endpoint id); nothing enumerates it.

### 4. Running it: a background job

- `POST /api/projects/:slug/generate` gains `kind: 'video'`, `provider: 'higgsfield'`, with the same two-step
  `estimate` / `confirmedUsd` behaviour as the other kinds. The job is `asset-generation` on a lane of its own, `video`
  (2 at a time), so long clips never hold the slots of images, voices, sounds and music.
- The budget reservation from the confirmation is held until the request ends (billed or not), then released.
- Order inside the job: checks → estimate → budget gate → confirmation (card or `confirmedUsd`) → upload the picture (if
  any) → submit with `Idempotency-Key` = the job id → poll every 5 s → download → save → register → commit.
- The usage line is written when Higgsfield answers `completed` (that is when it is billed), before the download, as the
  other kinds do once the provider answered.
- `failed`, `nsfw`, `canceled`: the job fails with a plain message ("Higgsfield refused the content" for `nsfw`), no
  usage line (not billed).
- A cancel before submit stops everything. A cancel after submit calls `cancel_url` and the job keeps polling: if
  Higgsfield reports `canceled` the job ends `cancelled`; if it still completes, the clip is saved and billed and the job
  ends `succeeded` with a note that the cancel came too late (a clip paid for is never thrown away).
- Polling gives up after 30 minutes: the job fails with the request id in its message, and the request stays in the
  pending list below.
- 429 `account_queue_full`: wait `retry_after_seconds` and submit again (same idempotency key), up to 3 times. 503:
  retried the same way. 403 balance: fails with "the Higgsfield credit is used up".

### 5. Surviving a restart

A submitted request is written to a small pending file in the project (`.studio/higgsfield-pending.json`: request id,
job id, model, prompt, name, confirmed cost, who asked and how (`confirmedBy`), when, and a `billed` flag set when the
usage line is written) before the submit and removed once its clip is in Assets or Higgsfield reports it not billed.

- When a workspace's core opens (they open lazily; the same place that starts its other background work), each pending
  entry younger than 7 days resumes as a `video` job under the recorded actor.
- A resumed job asks no confirmation and no budget gate: the money is already committed and was confirmed. It polls with
  the workspace's current key; if that key no longer sees the request (404 or 401), the entry is dropped with a warning
  in the server log and in the job's message.
- It writes the usage line only if `billed` is not set, then downloads and saves.
- Entries older than 7 days are dropped with a warning in the server log.

### 6. Saving the clip

- Download `video.url` with the core's safe fetch (redirects and private addresses refused), at most 1 GB.
- Saved under `assets/generated/<name>.mp4`; name from `name` or the prompt, as for images.
- Registered like any video (the media probe fills duration and size), with `origin: 'generated'`, the prompt as
  description, tags `video`, the model name, `provider: 'higgsfield'`, `model: <endpoint>`.
- Higgsfield's copy is then deleted early (`DELETE /requests/<id>`): the clip lives in Assets only. My call; a failed
  delete fails nothing.

### 7. The Generate dialog (Assets)

- A fifth tab, **Video**, shown with or without a key (without: the usual "add the Higgsfield key in Settings").
- Fields: model (three, each with one line on what it is good for), from a description / from a picture in Assets
  (picker of the project's images), prompt, duration (slider bounded by the model), aspect ratio (text only; 16:9, 9:16,
  1:1, then the others), resolution (the model's), scene audio (Seedance only), file name.
- The cost appears before the button, from the estimate; the button reads "Generate for about $X".
- The job's progress shows "queued at Higgsfield" / "generating" / "downloading".
- Formats with no matching ratio (4:5, for example): no model makes them; the dialog suggests the nearest (3:4 or 1:1)
  and the composition crops it.

### 8. The server agent

- A tool `generate_video` with the same fields, under the brief's services: `services.video` = `auto | higgsfield |
  none` (default `auto`). It joins the `creative` and `console` tool lists, `mcp-studio`'s tool list and the agent's
  guide.
- The confirmation is the approval card with the estimate (rule `provider:video-higgsfield`, which "Always for this
  project" can save, as for the other kinds).
- The connector's own wait is the existing one (about 200 s), then `wait_job`.
- The tool waits for the clip up to 12 minutes (the agent's MCP timeout is 15). Past that it answers that the clip is
  still generating and will appear in Assets; the job goes on.

### 9. The connector (remote MCP)

- `generate_video` in `platform/mcp/tools/services.ts`, on the existing two-step protocol: without `confirm` the
  estimate is the answer; `confirm: true` with `max_usd`. A long job answers through `wait_job` as today.
- `image` names an Assets file. A picture the person has only in their chat goes through `upload_link` first (the tool's
  description says so).
- The contract guide's list of tools is kept in step (the existing test checks every backticked tool name).

### 10. Budgets and usage

- The budget gate gets the estimate like any paid call; per-provider and per-kind views show Higgsfield and video.
- The usage screens show video lines in seconds and USD.

## Constraints

- Keys only ever entered by a person in the app; never printed, logged, or sent anywhere but `api.higgsfield.ai`. The
  upload PUT carries no credentials and goes only to the `upload_url` Higgsfield answered; `video.url` is fetched with the
  safe fetch (no private addresses), not a host allowlist, since Higgsfield names no fixed host.
- Every paid call needs a yes; the connector's tools never confirm by themselves.
- Italian and English strings for everything a person sees (i18n `en.ts`, `it.ts`).
- Provider calls tested with a simulated fetch; one live test at the end, on the user's $20, with a 5 s Kling draft
  first (about $0.25), then one short clip per model, total under $5.

## Decided by the user

- Higgsfield as a new paid service, on its API (pay-as-you-go), with the account and $20 the user opened for tests.
- Text to video and image to video, used in a mix.
- Approach B: Kling 4.5 Preview, Seedance 2.5, MiniMax H3.
- A picture from Assets may be uploaded to Higgsfield at an unguessable public link to animate it (accepted
  2026-12-22, no extra warning on the card).

## My calls (the user can change any)

- Estimates always from `/estimate`; no Higgsfield price list in the code.
- Seedance's scene audio on by default.
- Polling, not webhooks; 5 s interval; 30 min ceiling.
- The pending file and the resume on open, so a paid clip is never lost.
- The clip is deleted from Higgsfield once saved.
- A cancel after submit keeps the clip if it still arrives.
- Picture limit 20 MB; download limit 1 GB.
- The agent tool waits 12 minutes at most.
- Reference to video, last frame, Kling finalize: later.
- The estimate is asked at the POST and again in the job; a connector job whose new estimate is above the confirmed
  figure fails before spending.
- Video has its own job lane (2 at a time); the budget reservation is held until the request ends.
- A resumed request asks no new confirmation, runs under the actor recorded, and polls with the current key.
- A cancel that comes too late ends the job `succeeded` with the clip and a note.

## Left to the builder

- Whether `/estimate` accepts a placeholder `image_url` (section 3).
- The exact status-response shape beyond `status` and `video.url` (read it from a live call during the live test).
- Where the per-model table and the request checks sit (one module in `providers/`, as for the other providers).
- The progress wording in the job panel.
