# Higgsfield Video Clips Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Generated video clips (text to video and image to video) from Higgsfield on three models, as a paid service in the Generate dialog, the server agent and the connector, with estimate-first confirmation, budgets, usage lines and no paid clip ever lost.

**Architecture:** A new provider `higgsfield` (key `ID:SECRET` in the vault) and a new paid kind `video`. One module holds the per-model table, the checks and the HTTP client; one module runs a confirmed request to the end (upload, submit, poll, bill, download, save, register, commit) and keeps a per-project pending file so a restart resumes it. The generate route, the agent tool and the connector tool all estimate with Higgsfield's `/estimate`, confirm, then hand the confirmed request to that runner on a job lane of its own (`video`, 2).

**Tech Stack:** TypeScript (Node ≥ 22.13), Fastify, zod, vitest, React (packages/web), SQLite platform DB.

**Spec:** `docs/superpowers/specs/2026-12-22-higgsfield-video-design.md` (approved 2026-12-22).

## Global Constraints

- Base URL `https://api.higgsfield.ai`; auth header `Authorization: Key <ID>:<SECRET>`; the key is never logged, printed or sent to any other host; the upload PUT carries no credentials.
- Key format: exactly one `:` with non-empty parts and no whitespace (`/^[^:\s]+:[^:\s]+$/`); anything else refused on save.
- Models, endpoints and limits (the only ones accepted):
  - `kling-4.5`: `kling-video/v4.5-preview/{text-to-video,image-to-video}`, 3–45 s, resolutions `1080p` (default) and `480p-draft` (sent as `resolution: "480p", draft: true`), no audio.
  - `seedance-2.5`: `bytedance/seedance-2.5/{text-to-video,image-to-video}`, 4–30 s, `480p` / `720p` (default) / `1080p`, `generate_audio` (default true).
  - `minimax-h3`: `minimax/h3/{text-to-video,image-to-video}`, 5–15 s, `2K` only, always `aigc_watermark: false`; image to video needs a prompt.
- Aspect ratios (text to video only): `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16`; default `16:9`. Image to video sends none.
- Default duration 5 s. Input pictures: jpeg, png, webp, gif from the project's Assets, at most 20 MB. Download limit 1 GiB.
- Poll every 5 s; give up after 30 min. 429 `account_queue_full` and 503: wait `retry_after_seconds` (else 10 s), resubmit with the same `Idempotency-Key` (= job id), at most 3 times.
- Every cost comes from `POST /estimate/<endpoint>`; an estimate that fails refuses the generation; no `estimatedUsd: null` path for video.
- Usage line on `completed` only: `{ provider: 'higgsfield', service: 'video', model: <endpoint id>, units: { amount: durationSec, unit: 'seconds' }, costUsd: <confirmed estimate> }`.
- Approval rule name `provider:video-higgsfield`. Brief service `video`: `auto | higgsfield | none`, default `auto`.
- Job lane `video` with 2 slots; job kind `asset-generation`.
- Pending file `<project>/.studio/higgsfield-pending.json`; entries older than 7 days dropped with a warning.
- Agent tool waits at most 12 min; connector uses the existing ~200 s wait then `wait_job`.
- Every string a person sees exists in `packages/shared/src/i18n/en.ts` and `it.ts` (`pnpm check:i18n` passes).
- Tests use a simulated fetch; no real Higgsfield call in the suite.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Work on branch `feat/higgsfield-video` in a worktree; no push without the user's yes.

## Review Focus

1. A server restart while a clip is generating → after the workspace opens, the clip lands in Assets and exactly one usage line exists (Task 4 test `resumes a pending request after a restart without billing twice`).
2. A connector confirmation whose job-time estimate rose above `max_usd` → nothing is submitted, no usage line, a message saying the price moved (Task 5 test `fails before submitting when the estimate rose above confirmedUsd`).
3. Higgsfield answers `nsfw` or `failed` → job failed with a plain message, no usage line, pending entry removed (Task 4 test `nsfw and failed are not billed`).
4. Cancel after submit and Higgsfield still completes → clip saved, billed once, job `succeeded` with the late-cancel note (Task 4 test `a cancel that comes too late keeps the clip`).
5. A key pasted with spaces or without the `:` → refused on save with the format message, nothing stored (Task 1 test `refuses a Higgsfield key without ID:SECRET`).

---

### Task 1: The provider, the kind and the budget column

**Files:**
- Modify: `packages/shared/src/permissions.ts` (`PROVIDER_IDS` + `'higgsfield'`)
- Modify: `packages/shared/src/services.ts` (`SERVICE_KINDS` + `'video'`, `SERVICE_CHOICES.video = ['auto','higgsfield','none']`, `BriefServices.video`, `effectiveServices`, `KEY_CAPABILITIES.higgsfield = ['key','video']`, `KEY_PERMISSIONS.higgsfield = {}`, `KeyCapability` + `'video'`, `serviceCapability` returns `'video'` for kind video)
- Modify: `packages/shared/src/usage.ts` (`paidProviderSchema` + `'higgsfield'`, `paidServiceSchema` + `'video'`)
- Modify: `packages/shared/src/platform.ts` (budget caps + `higgsfieldUsd`)
- Modify: `packages/core/src/secrets/vault.ts` (`PROVIDER_ENV.higgsfield = 'HIGGSFIELD_API_KEY'`; `cleanSecret` for higgsfield checks the format)
- Modify: `packages/core/src/providers/key-check.ts` (plan for higgsfield, see Step 3)
- Modify: `packages/core/src/platform/db.ts` (migration 16: `ALTER TABLE workspace_budgets ADD COLUMN higgsfield_usd REAL`; `SCHEMA_VERSION = 16`)
- Modify: `packages/core/src/platform/budgets.ts` (the third provider cap)
- Modify: every `Record<ProviderId|PaidProvider, …>` the typechecker then flags (web labels: `ServicesSelector.tsx`, `AppSettings.tsx` key row `['higgsfield', 'Higgsfield', 'HIGGSFIELD_API_KEY', 'Hf']`, `BudgetScreen.tsx`, usage views)
- Modify: `packages/shared/src/i18n/en.ts`, `it.ts`
- Test: `packages/core/test/vault.test.ts`, `key-check.test.ts`, the budgets test that covers caps (find with `grep -l "elevenlabsUsd" packages/core/test`)

**Interfaces:**
- Produces: `ProviderId` includes `'higgsfield'`; `PaidProvider` includes `'higgsfield'`; `PaidService` includes `'video'`; `ServiceKind` includes `'video'`; `KeyCapability` includes `'video'`; `BudgetCaps.higgsfieldUsd: number | null`; `t().errors.invalidHiggsfieldKey` (string).

- [ ] **Step 1: Write the failing tests**

```ts
it('refuses a Higgsfield key without ID:SECRET', async () => {
  const v = new MemoryVault();
  for (const bad of ['abc', 'a:b:c', ' id:secret', 'id :secret', ':secret', 'id:']) {
    await expect(v.set('higgsfield', bad)).rejects.toThrow(t().errors.invalidHiggsfieldKey);
  }
  await v.set('higgsfield', 'id123:sec456');
  expect(await v.get('higgsfield')).toBe('id123:sec456');
});
// key-check.test.ts
it('checks a Higgsfield key with a free estimate', async () => { /* fake fetch: POST https://api.higgsfield.ai/estimate/kling-video/v4.5-preview/text-to-video → 200 {"usd":"0.245"}; expect key ok, video ok, header authorization 'Key id:sec' */ });
it('a 401 from the Higgsfield estimate marks the key missing; a 403 is not a missing permission', async () => { /* 401 → key 'missing'; 403 → key 'ok', video 'error' with detail mentioning credit */ });
// budgets test
it('caps Higgsfield spending like the other providers', ...); // set higgsfieldUsd 1, check(ws,'higgsfield',2) → budget-exceeded
```

Note: `.trim()` in `cleanSecret` runs before the check, so `' id:secret'` is trimmed; for Higgsfield the format check runs on the raw value (a leading space means a bad paste). The test above pins that.

- [ ] **Step 2: Run them to see them fail**

Run: `pnpm vitest run packages/core/test/vault.test.ts packages/core/test/key-check.test.ts`
Expected: FAIL (`higgsfield` is not a provider).

- [ ] **Step 3: Implement**
  - The key-check plan for higgsfield is a single base probe `POST https://api.higgsfield.ai/estimate/kling-video/v4.5-preview/text-to-video` with body `{"prompt":"test","duration":5,"resolution":"480p","draft":true}`, capability `key` (base) and `video` taking the same outcome; 401 → missing (key refused); 403 → `video` `error` with the "credit used up" detail (`t().providers.higgsfieldNoCredit`). The probe mechanism today only does GET: add an optional `method`/`body` to `Probe`.
  - Budget caps read/write/label `higgsfield_usd` / `higgsfieldUsd` / 'Higgsfield'.

- [ ] **Step 4: Run tests and typecheck**

Run: `pnpm vitest run packages/core/test/vault.test.ts packages/core/test/key-check.test.ts packages/core/test/platform-budgets*.test.ts && pnpm typecheck && pnpm check:i18n`
Expected: PASS, no type errors.

- [ ] **Step 5: Commit** — `feat(providers): Higgsfield as a provider, video as a paid kind, its budget cap`

---

### Task 2: The Higgsfield client and the per-model checks

**Files:**
- Create: `packages/shared/src/video-models.ts` (the data table and types below, exported from the shared index; the web uses it in Task 8)
- Create: `packages/core/src/providers/higgsfield.ts`
- Test: `packages/core/test/higgsfield-client.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // packages/shared/src/video-models.ts
  export type VideoModel = 'kling-4.5' | 'seedance-2.5' | 'minimax-h3';
  export const VIDEO_MODELS: Record<VideoModel, { label: string; text: string; image: string; minSec: number; maxSec: number; resolutions: readonly string[]; defaultResolution: string; audio: boolean; promptRequiredForImage: boolean }>;
  export const VIDEO_ASPECTS: readonly ['21:9','16:9','4:3','1:1','3:4','9:16'];
  // packages/core/src/providers/higgsfield.ts
  export interface VideoRequest { model: VideoModel; mode: 'text' | 'image'; prompt: string; image?: string /* path under assets/ */; durationSec: number; aspectRatio?: string; resolution?: string; audio?: boolean; name?: string }
  export interface CheckedVideo extends Required<Pick<VideoRequest, 'model'|'mode'|'prompt'|'durationSec'>> { endpoint: string; resolution: string; aspectRatio: string | null; audio: boolean | null; image: string | null; name?: string }
  export function checkVideo(r: VideoRequest): CheckedVideo;            // throws ProviderError(400, translated message) on any field out of the table
  export function videoBody(c: CheckedVideo, imageUrl: string | null): Record<string, unknown>;
  export type HfDeps = HttpDeps & { apiKey: string; sleep?: (ms: number, signal: AbortSignal) => Promise<void> };
  export async function hfEstimate(d: HfDeps, endpoint: string, body: Record<string, unknown>): Promise<number>;               // USD
  export async function hfUpload(d: HfDeps, bytes: Buffer, contentType: string): Promise<string>;                               // public_url
  export async function hfSubmit(d: HfDeps, endpoint: string, body: Record<string, unknown>, idempotencyKey: string, signal: AbortSignal): Promise<{ requestId: string; cancelUrl: string | null }>;
  export type HfStatus = { state: 'queued' | 'in_progress' } | { state: 'completed'; videoUrl: string } | { state: 'failed' | 'nsfw' | 'canceled'; detail?: string };
  export async function hfStatus(d: HfDeps, requestId: string): Promise<HfStatus>;
  export async function hfCancel(d: HfDeps, requestId: string): Promise<void>;   // best effort, never throws
  export async function hfDelete(d: HfDeps, requestId: string): Promise<void>;   // best effort, never throws
  export async function hfDownload(d: HfDeps, url: string): Promise<Buffer>;     // safeDownload, maxBytes 1 GiB, no credentials
  ```
- Errors: `ProviderError` with translated messages: 403 → `t().providers.higgsfieldNoCredit` (status 402 so routes show it as-is), other codes through the existing `requestJson` classification; `detail` and `X-Correlation-ID` included in the message, key redacted.

- [ ] **Step 1: Write the failing tests** (fake `fetch` as in `generate-routes.test.ts`)
  - `checkVideo` accepts each model's bounds and refuses: Kling 2 s and 46 s, Seedance `2K`, MiniMax `1080p`, an aspect `4:5`, an aspect with `mode: 'image'`, MiniMax image to video with empty prompt, audio on Kling, an image path with `..` or a `.mov`.
  - `checkVideo` defaults: Kling → `1080p`; Seedance → `720p`, audio `true`; MiniMax → `2K`; text mode → aspect `16:9`; duration given is kept.
  - `videoBody`: Kling `480p-draft` → `{ resolution: '480p', draft: true }`; MiniMax always has `aigc_watermark: false`; image mode has `image_url` and no `aspect_ratio`; Seedance has `generate_audio`.
  - `hfEstimate` posts to `https://api.higgsfield.ai/estimate/<endpoint>` with header `authorization: Key id:sec` and returns `0.245` from `{"usd":"0.245"}`; a non-numeric `usd` throws.
  - `hfSubmit` sends `idempotency-key`; on 429 `{"detail":{"code":"account_queue_full","retry_after_seconds":2}}` sleeps 2000 ms and retries, succeeding on the 2nd; gives up after 3 retries; 403 throws the no-credit message.
  - `hfStatus` maps each state; `completed` reads `video.url`.
  - `hfUpload` calls `generate-upload-url`, then PUTs to `upload_url` with `upload_headers` and **no** `authorization` header (assert it), returns `public_url`.
  - No message or thrown error contains `sec` (the secret).

- [ ] **Step 2: Run to see them fail** — `pnpm vitest run packages/core/test/higgsfield-client.test.ts` → FAIL (module missing).

- [ ] **Step 3: Implement** with `requestJson` for JSON calls (`secrets: [apiKey]`), `safeDownload` for the clip, and an injectable `sleep` (default `setTimeout` honouring the signal). Model `label`s: "Kling 4.5", "Seedance 2.5", "MiniMax H3".

- [ ] **Step 4: Run to see them pass** — same command → PASS.

- [ ] **Step 5: Commit** — `feat(providers): Higgsfield client and the three video models' checks`

---

### Task 3: The video bill and the pending file

**Files:**
- Modify: `packages/core/src/usage/paid-usage.ts` (add `videoBill`)
- Create: `packages/core/src/providers/higgsfield-pending.ts`
- Test: `packages/core/test/paid-usage.test.ts`, `packages/core/test/higgsfield-pending.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function videoBill(endpoint: string, durationSec: number, usd: number): PaidBill;  // provider 'higgsfield', service 'video', units seconds
  export interface PendingVideo { requestId: string; jobId: string; checked: CheckedVideo; confirmedUsd: number; confirmedBy?: 'mcp'; actor: PlatformActor | null; creativeSlug: string | null; createdAt: string; billed: boolean }
  export class PendingVideos {
    constructor(projectDir: string);
    list(): Promise<PendingVideo[]>;
    add(p: PendingVideo): Promise<void>;
    markBilled(requestId: string): Promise<void>;
    remove(requestId: string): Promise<void>;
  }
  ```
  Writes are atomic (temp file + rename) and serialized per instance; a missing or unreadable file reads as `[]` (unreadable: warning in the log, file left as is).

- [ ] **Step 1: Write the failing tests** — `videoBill('kling-video/v4.5-preview/text-to-video', 5, 0.245)` equals `{ provider:'higgsfield', service:'video', model:'kling-video/v4.5-preview/text-to-video', units:{ amount:5, unit:'seconds' }, costUsd:0.245 }`; `PendingVideos` add → list → markBilled → remove round-trip; two concurrent `add`s both persist; a corrupt file lists `[]`.
- [ ] **Step 2: Run to see them fail** — `pnpm vitest run packages/core/test/paid-usage.test.ts packages/core/test/higgsfield-pending.test.ts` → FAIL.
- [ ] **Step 3: Implement.** The file lives under `.studio/` (already outside git commits? check `.gitignore` of a project; if `.studio` is committed, add `higgsfield-pending.json` to the project's ignore list the same way other runtime files are).
- [ ] **Step 4: Run to see them pass.**
- [ ] **Step 5: Commit** — `feat(usage): the video bill and the pending Higgsfield requests`

---

### Task 4: The runner and the resume

**Files:**
- Create: `packages/core/src/providers/higgsfield-run.ts`
- Test: `packages/core/test/higgsfield-run.test.ts`

**Interfaces:**
- Consumes: Task 2 client, Task 3 `videoBill`, `PendingVideos`; existing `recordPaidUsage`, `saveGeneratedFile`, `LibraryStore.registerAssets`, `Git.commitAll`, `readConfinedBytes`.
- Produces:
  ```ts
  export interface VideoRunDeps { http: HttpDeps; vault: SecretsVault; ledger: UsageLedger; media: MediaTools; git: Pick<Git,'commitAll'>; broadcast: (m: ServerMessage) => void; pollMs?: number; maxPollMs?: number; sleep?: HfDeps['sleep'] }
  export interface VideoRunInput { projectSlug: string; projectDir: string; jobId: string; checked: CheckedVideo; confirmedUsd: number; confirmedBy?: 'mcp'; actor: PlatformActor | null; creativeSlug: string | null; release: () => void; progress?: (phase: 'uploading'|'queued'|'generating'|'downloading') => void; resume?: PendingVideo }
  export type VideoOutcome = { file: string; lateCancel: boolean } | 'cancelled';
  export async function runVideo(d: VideoRunDeps, r: VideoRunInput, signal: AbortSignal): Promise<VideoOutcome>;
  export async function resumePendingVideos(d: VideoRunDeps, projects: Array<{ slug: string; dir: string }>, enqueue: (p: PendingVideo, projectSlug: string, projectDir: string) => void, now?: () => Date): Promise<void>;
  ```
  `runVideo` order: (no resume) read the picture (≤ 20 MB, confined to `assets/`) → `hfUpload` → `PendingVideos.add` → `hfSubmit` (idempotency = jobId) → poll every `pollMs` (default 5000) up to `maxPollMs` (default 30 min) → on `completed`: `recordPaidUsage(videoBill(...))` + `markBilled` (skipped if `resume.billed`) → `release()` → `hfDownload` → `saveGeneratedFile(projectDir,'generated', `${name || slug(prompt)}.mp4`)` → `registerAssets` (`origin:'generated'`, description prompt ≤ 2000, tags `['video', VIDEO_MODELS[m].label]`, `provider:'higgsfield'`, `model: endpoint`) → broadcast `library` → `commitAll` (failure only warns) → `remove` pending → `hfDelete` (best effort). `failed`/`nsfw`/`canceled`: `remove` pending, `release()`, throw `ProviderError` (nsfw → `t().providers.higgsfieldNsfw`), or return `'cancelled'` for `canceled` after a cancel. Abort while polling: `hfCancel` once, keep polling; a later `completed` ⇒ outcome `lateCancel: true`. Timeout: throw with the request id in the message; the pending entry stays.
  `resumePendingVideos`: per project, entries older than 7 days are removed with `console.warn`; others are passed to `enqueue`.

- [ ] **Step 1: Write the failing tests** (fake fetch with a scripted status sequence, `pollMs: 1`, fake sleep):
  - `text to video lands in Assets with one usage line` — statuses queued → in_progress → completed; asset registered with provider/model/tags; ledger has one `video` line of 0.245; pending file empty; DELETE called.
  - `image to video uploads the picture without credentials` — the PUT has no `authorization`; submit body has `image_url` = the `public_url`.
  - `nsfw and failed are not billed` — job error message for nsfw is `t().providers.higgsfieldNsfw`; no ledger line; pending empty; `release` called once.
  - `a cancel that comes too late keeps the clip` — abort after submit; cancel URL called once; status then completed ⇒ `{ lateCancel: true }`, one ledger line.
  - `a cancel Higgsfield honours ends cancelled` — abort, status `canceled` ⇒ `'cancelled'`, no ledger line.
  - `a download that fails after billing keeps the pending entry billed` — completed, download 500 ⇒ throws; ledger one line; pending entry has `billed: true`.
  - `resumes a pending request after a restart without billing twice` — a pending entry with `billed: true` and status completed ⇒ asset saved, ledger still one line; an entry 8 days old is dropped with a warning and never enqueued.
  - `gives up after maxPollMs keeping the pending entry` — always in_progress ⇒ error message contains the request id; pending entry kept.
- [ ] **Step 2: Run to see them fail** — `pnpm vitest run packages/core/test/higgsfield-run.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to see them pass.**
- [ ] **Step 5: Commit** — `feat(providers): run a confirmed Higgsfield clip to Assets, resumable after a restart`

---

### Task 5: The generate route, the lane and the resume at open

**Files:**
- Modify: `packages/core/src/server/generate-routes.ts`
- Modify: `packages/core/src/server/app.ts` (lane `video: 2`; after `recoverWorkspace(...)`, call `resumePendingVideos` over the workspace's projects and enqueue each as a `video` job running `runVideo` with `release: () => {}`, under the entry's actor)
- Modify: `packages/shared/src/i18n/en.ts`, `it.ts` (`approvals.generateVideo`, `approvals.videoDetail({model, mode, seconds, resolution, aspect, audio, prompt})`, `providers.videoTag`, `providers.higgsfieldPriceMoved`, job progress labels)
- Test: `packages/core/test/generate-routes.test.ts` (new `describe('video')`), `packages/core/test/generate-plugin-confirm.test.ts`

**Interfaces:**
- Consumes: Tasks 2–4.
- Produces: body variant `{ kind: 'video', provider: 'higgsfield', prompt: string, options: { model, mode, image?, durationSec?, aspectRatio?, resolution?, audio?, name? } }`; `estimate: true` answer `{ estimatedUsd, provider: 'higgsfield', title, detail, warn? }`; 202 `{ jobId }`; job label from `t().jobs.assetGenerationLabel({ kind: t().providers.videoTag })`; `GenerateRoutesContext` gains `videoDeps: VideoRunDeps`.
- Flow at POST: `checkVideo` (400) → key present (400 configure) → for image mode the file must exist in Assets (400) → `hfEstimate` (failure → 503 with the message) → `passPaidGate` with the estimate → `estimate:true` answers. Job (lane `video`): `hfEstimate` again → if `confirmedUsd` given and new > confirmed: fail with `higgsfieldPriceMoved`, nothing submitted → `confirmPaid` (rule `provider:video-higgsfield`, cost `{ provider:'higgsfield', estimatedUsd }`, `preConfirmed` as today) → `runVideo` with `confirmedUsd` = the job estimate, `release` from `confirmPaid`. `lateCancel` ⇒ the job succeeds with a note (`t().providers.higgsfieldLateCancel`). `progress` updates the job's detail line with the phase (`t().jobs.videoPhase[phase]`: "uploading the picture", "queued at Higgsfield", "generating", "downloading").
- Image mode at estimate time: send the real body with a placeholder `image_url` `https://example.com/estimate.png`; if Higgsfield refuses it (4xx), upload first and reuse its `public_url` (spec §3 "builder checks"): implement the placeholder path; the fallback only if the live test shows it is needed.

- [ ] **Step 1: Write the failing tests** (`describe('generate route: video')`):
  - `estimate:true answers Higgsfield's estimate with no job`.
  - `generates a Kling clip as a video-lane job and registers it` (fake statuses; job `succeeded`; asset kind video).
  - `refuses a bad field before any Higgsfield call` (Seedance `2K` → 400, `calls` has no higgsfield URL).
  - `refuses without a Higgsfield key` → 400 with the configure message.
  - `an estimate that fails refuses the generation` → 503, no job.
  - `fails before submitting when the estimate rose above confirmedUsd` (MCP actor; first estimate 0.25, second 0.40, `confirmedUsd: 0.25` → job failed with the price-moved message; no submit call; no usage line).
  - `asks the approval card with rule provider:video-higgsfield`.
  - `video jobs do not take the generate lane` — two video jobs hanging in poll; an image POST still runs to `succeeded`.
- [ ] **Step 2: Run to see them fail** — `pnpm vitest run packages/core/test/generate-routes.test.ts packages/core/test/generate-plugin-confirm.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to see them pass**, plus `pnpm typecheck && pnpm check:i18n`.
- [ ] **Step 5: Commit** — `feat(generate): video clips from Higgsfield on the generate route, a lane of their own, resumed at open`

---

### Task 6: The server agent's tool and the brief service

**Files:**
- Modify: `packages/core/src/services/service-policy.ts` (`PROVIDERS.video = ['higgsfield']`, `AUTO_ORDER.video = ['higgsfield']`, `LABEL.higgsfield = 'Higgsfield'`, `servicesLine` mentions video)
- Modify: `packages/core/src/bridge/provider-tools.ts` (handler `generate_video`)
- Modify: `packages/core/src/agent/launcher.ts` (add `generate_video` to the `creative` and `console` tool lists)
- Modify: `packages/mcp-studio/src/server.mjs` (tool schema `generate_video`)
- Modify: the agent's guide text where `generate_image` is described (find with `grep -rn "generate_image" packages/core/src/agent packages/core/src/creatives | grep -v test`)
- Modify: `packages/core/src/creatives/agent-actions.ts` only if `servicesSchema` is not derived from `SERVICE_CHOICES`
- Test: `packages/core/test/provider-tools.test.ts`, the service-policy test (`grep -l resolveService packages/core/test`)

**Interfaces:**
- Consumes: Task 2 `checkVideo`, `hfEstimate`, `videoBody`; Task 4 `runVideo`; the job queue (to enqueue a `video` job); `confirmPaid` in the agent's own context.
- Produces: tool `generate_video` with args `{ model, prompt, image?, duration_sec?, aspect_ratio?, resolution?, audio?, name? }`; result `{ file: 'assets/generated/<name>.mp4', durationSec, model }` or `{ pending: true, note }` after 12 min.
- Flow: `allowed(c,'generate_video')` → `service(c,'video')` → `checkVideo` → key → `hfEstimate` → `confirmPaid(c, 'provider:video-higgsfield', …, { provider:'higgsfield', estimatedUsd })` → enqueue a `video`-lane job running `runVideo` with the `release` from `confirmPaid` and `creativeSlug` = the agent's → wait for that job up to 12 min (`AGENT_VIDEO_WAIT_MS = 12 * 60_000`) → result.

- [ ] **Step 1: Write the failing tests**: `generate_video` refused when the brief has `video: 'none'`; refused with no key (no estimate call); runs Kling and returns the file; returns `{ pending: true }` when the clip takes longer than the (test-shortened) wait, and the clip still lands later; `resolveService(undefined,'video',undefined,new Set(['higgsfield']))` → `{ ok:true, provider:'higgsfield' }`.
- [ ] **Step 2: Run to see them fail** — `pnpm vitest run packages/core/test/provider-tools.test.ts` + the policy test → FAIL.
- [ ] **Step 3: Implement** (the wait is injectable for the test).
- [ ] **Step 4: Run to see them pass**, plus `pnpm typecheck`.
- [ ] **Step 5: Commit** — `feat(agent): generate_video for the server's Claude, under the brief's video service`

---

### Task 7: The connector's tool

**Files:**
- Modify: `packages/core/src/platform/mcp/tools/services.ts` (`generate_video`; `GenerateRequest.kind` + `'video'`, provider + `'higgsfield'`; label `Higgsfield`)
- Modify: `packages/core/src/platform/mcp/instructions.ts` if the contract or services guide lists the paid tools
- Test: the services tools test (`grep -l "generate_image" packages/core/test/platform-mcp*`), and the existing contract-guide tool-name test must stay green

**Interfaces:**
- Produces: MCP tool `generate_video` with input `{ workspace, project, model: enum(3), prompt, image?: string (an Assets path, e.g. "generated/x.png"), duration_sec?, aspect_ratio?: enum(6), resolution?, audio?, name?, confirm?, max_usd? }`. Description: what each model is for (one line each), that pictures from the chat go through `upload_link` first, and the `PAID` sentence.

- [ ] **Step 1: Write the failing tests**: without `confirm` the answer names the cost and `max_usd`; with `confirm:true, max_usd` the generate POST carries `confirmedUsd` and the answer lists the new asset; a long job answers the existing still-running text pointing to `wait_job`.
- [ ] **Step 2: Run to see them fail.**
- [ ] **Step 3: Implement** by reusing `generate()` unchanged.
- [ ] **Step 4: Run to see them pass.**
- [ ] **Step 5: Commit** — `feat(mcp): generate_video on the connector`

---

### Task 8: The app: Video tab, key, services and usage

**Files:**
- Modify: `packages/web/src/api.ts` (`GenerateRequest` video variant; an `estimateAsset(slug, body)` call posting `estimate: true`)
- Modify: `packages/web/src/screens/assets/GenerateDialog.tsx` (Video tab)
- Modify: `packages/web/src/components/ServicesSelector.tsx` (video row), usage/budget screens if Task 1 left only labels
- Modify: `packages/shared/src/i18n/en.ts`, `it.ts`
- Test: the GenerateDialog test (`grep -l GenerateDialog packages/web/src --include=*.test.tsx` or `packages/web/test`)

**Interfaces:**
- Consumes: Task 5 route body and `estimate: true` answer; `VIDEO_MODELS`, `VIDEO_ASPECTS` from `@motion-studio/shared` (Task 2).
- UI: tab "Video" (icon `video` if the icon set has one, else `play`); fields in this order: model (with one line each: Kling "Movimento curato, bozza economica a 480p"; Seedance "Con l'audio della scena"; MiniMax "Alta definizione 2K, clip brevi"), source (description / picture in Assets: a picker over the project's image assets), prompt, duration (`NumberField` bounded by the model), aspect ratio (text only: 16:9, 9:16, 1:1, then 4:3, 3:4, 21:9), resolution (the model's), scene audio toggle (Seedance only), file name. The estimate is fetched 600 ms after the last change while the form is valid; the button reads `t().generate.videoButton({ usd })` ("Genera per circa $X"); while estimating it is disabled. No key: the usual configure-key message pointing to Settings.
- A format hint: when the creative has 4:5 formats the dialog shows `t().generate.videoNoRatio` suggesting 3:4 or 1:1.

- [ ] **Step 1: Write the failing tests**: the model switch clamps duration (Kling 30 → MiniMax 15); audio toggle only for Seedance; aspect hidden for picture mode; the button text carries the estimate; submit posts the expected body.
- [ ] **Step 2: Run to see them fail** — `pnpm vitest run packages/web` (scoped to the test file).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to see them pass**, plus `pnpm typecheck && pnpm check:i18n && pnpm build`.
- [ ] **Step 5: Commit** — `feat(web): the Video tab in Generate, the Higgsfield key and the video service`

---

### Task 9: Docs and the full suite

**Files:**
- Modify: `docs/providers.md` (a Higgsfield section: key format, models table, estimate, pending file, what leaves the server, rule name; the verification note says it is untested live until the live test)
- Modify: `docs/decisions-log.md` (entries for the spec's "My calls", next free numbers after 2247)
- Modify: `README.md`, `README.it.md` where the paid providers are listed

- [ ] **Step 1:** Write the docs.
- [ ] **Step 2:** Run `pnpm test && pnpm typecheck && pnpm check:i18n`. Expected: all green (macOS-only flaky tests excepted only if they also fail on `main`).
- [ ] **Step 3: Commit** — `docs: Higgsfield video clips`

---

### After the branch (needs the user's yes at each step)

1. Merge to main, push, wait for the image, deploy (`docker compose pull -q && docker compose up -d`).
2. The user enters the Higgsfield key in Settings (never Claude).
3. Live test, under $5: a 5 s Kling 480p draft first (~$0.25) from the app; then one short clip per model, one of them image to video, one through the connector; confirm the usage lines and the estimate-with-placeholder behaviour (spec §3); fix the image-estimate fallback if needed.
4. Update `docs/providers.md`'s verification note with what was tried live.
