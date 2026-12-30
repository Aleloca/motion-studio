# Service API `/llm` delivery 2 (web search, OpenAI, audio) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `POST /api/svc/v1/llm` gains web search on Anthropic and OpenAI, an OpenAI text module, and audio parts on Gemini with a 600 s deadline.

**Architecture:** The provider modules in `packages/core/src/providers/llm/` grow (Anthropic web search with the `pause_turn` loop, a new `openai.ts`, Gemini audio). Shared types carry `tools`, audio parts, `sources` and `usage.webSearches`; the price list prices searches and audio tokens. The route in `platform/svc/routes-llm.ts` validates, picks the deadline, tallies paid rounds and answers the new fields; migration 19 adds `web_searches` to `svc_llm_calls`.

**Tech Stack:** TypeScript (Node 24, `--import tsx`), Fastify, zod, `node:sqlite`, vitest. pnpm (never npm). No provider SDK.

**Spec:** `docs/superpowers/specs/2026-12-30-service-api-llm-delivery2-design.md` (extends `docs/superpowers/specs/2026-12-29-service-api-llm-design.md`).

## Global Constraints

- Nothing kept: no prompt, attachment, audio, transcript, search result, source, citation or answer in logs, audit, DB, files or error reports. Only counts (tokens, searches) and metadata are stored. Errors go through `svcLogError` (class, code, frames; never a message).
- Provider error text goes back to the client only, redacted, as `llmPost` does today.
- Web search: `tools: [{ type: 'web_search', maxUses?: 1..20 (default 5), location?: { country?, city?, region?, timezone? } }]`, at most 1 entry, on `anthropic` and `openai` only. `400 tool-not-supported` on `gemini` and with `schema`.
- Anthropic tool: `type: 'web_search_20260318'`, `name: 'web_search'`, `max_uses`, `user_location: { type: 'approximate', ... }`. Dynamic filtering stays on (no `allowed_callers`).
- `pause_turn`: send the paused assistant content back unchanged, at most 3 continuations (4 rounds). Still paused: `502 provider-error` with `reason: 'search-unfinished'` at the top of `error`.
- Search fee: Anthropic $10 per 1,000 searches (2026-12-30, platform.claude.com web-search-tool page, "Usage and pricing"). A failed search is not billed.
- OpenAI: `POST https://api.openai.com/v1/responses`, `Authorization: Bearer`, `store: false` always; web search with `tool_choice: 'auto'`, `include: ['web_search_call.action.sources']`. Text only (no pictures, PDF, audio).
- Audio part: `{ type: 'audio', data, mediaType }` or `{ type: 'audio', url, mediaType? }`; media types `audio/webm`, `audio/ogg`, `audio/mpeg`, `audio/mp3`, `audio/wav`, `audio/aac`, `audio/flac`, `audio/mp4`; parameters such as `;codecs=opus` stripped. Gemini only (`400 part-not-supported` elsewhere).
- Attachments: pictures, PDF and audio together at most 20 MB per call (decoded); one audio part at most 20 MB; at most 20 attachments. Body limit stays 32 MB.
- Deadline: 300 s; 600 s when any part is audio (`SVC_LLM_AUDIO_DEADLINE_MS` overrides). It covers downloads, every round and the schema retry.
- Answer adds `sources?: [{ url, title?, pageAge? }]` (dedup by URL, first appearance order; absent without web search) and `usage.webSearches?` (absent without web search).
- Paid-but-failed calls are billed like delivery 1's: one call row with an error status, the ledger entry, the cost in `/usage`; the error body has no text and no sources.
- Budget estimate: delivery 1 estimate, × 4 on Anthropic search calls, + `maxUses` searches at the fee on Anthropic, + 10 searches on OpenAI. OpenAI spend goes to the `openai` cap.
- Price-list figures come from the providers' official pages on the day; every entry names its date and page.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Tests: `cd packages/core && npx vitest run <files>`; `pnpm typecheck` at the repo root.

## Review Focus

1. Trion sends `mediaType: 'audio/webm;codecs=opus'` with base64: it must be accepted and reach Gemini as `audio/webm` (Task 3 and Task 6 tests).
2. Trion's competitors call has no `maxOutputTokens` → 32,000 > `STREAM_ABOVE_MAX_TOKENS`, so web search runs over SSE: the accumulated message must keep `server_tool_use` input (from `input_json_delta`), `web_search_tool_result` content, `citations` (from `citations_delta`) and code-execution blocks, so a `pause_turn` resend is byte-for-byte what the API sent (Task 4 test).
3. A round after a paid round fails (429, 5xx, network, or still paused after 4): the paid rounds are billed and the client gets the error without content (Task 4 `LlmPaidError` test, Task 6 route test).
4. `chat-latest` answers with another model id: priced by the reported id when priced, else by `chat-latest` with status `ok-unpriced-fallback` (Task 6 test).
5. `schema` + `web_search`, or `web_search` on Gemini, or audio on Anthropic/OpenAI: `400` before the key lookup, the budget gate and any provider call (Task 6 test).

---

### Task 1: Shared types, prices, cost

**Files:**
- Modify: `packages/core/src/providers/llm/types.ts`
- Modify: `packages/core/src/providers/llm/prices.ts`
- Test: `packages/core/test/llm-prices.test.ts`

**Interfaces:**
- Produces:
  - `LlmPart` adds `{ type: 'audio'; bytes: Buffer; mediaType: string }` (mediaType without parameters).
  - `LlmWebSearch = { type: 'web_search'; maxUses: number; location?: { country?: string; city?: string; region?: string; timezone?: string } }`; `LlmRequest.tools?: LlmWebSearch[]`.
  - `LlmUsage.webSearches?: number`.
  - `LlmSource = { url: string; title?: string; pageAge?: string }`; `LlmResult.sources?: LlmSource[]`.
  - `class LlmPaidError extends ProviderError { readonly paid: { model: string; usage: LlmUsage }[]; readonly reason?: string }` in `types.ts` (constructor `(status, message, providerStatus | undefined, paid, reason?)`): a module throws it when rounds were billed before the failure.
  - `ModelPrice.accepts` adds `audio: boolean` and `webSearch: boolean`; `ModelPrice.audioInputPerM?: number` (absent: audio at `inputPerM`); `ModelPrice.searchFeePerK?: number` (USD per 1,000 searches).
  - `costOf(price, usage)` adds audio tokens (`usage.inputByModality.audio`, minus nothing: cached audio is not split) at `audioInputPerM` instead of `inputPerM`, and `webSearches × searchFeePerK / 1000`.
  - `estimateUsd(price, textChars, parts, maxOutputTokens, searches = 0)`: adds `searches × searchFeePerK / 1000`.
  - `REASONING_ON_TOP.openai` stays false.

- [ ] **Step 1: Write the failing tests** in `test/llm-prices.test.ts`:
  - `costOf bills audio tokens at the audio price`: a price with `inputPerM: 1, audioInputPerM: 3, outputPerM: 0`; usage `inputTokens: 1_000_000, inputByModality: { text: 400_000, audio: 600_000 }` → `0.4 + 1.8 = 2.2`.
  - `costOf adds the search fee`: `searchFeePerK: 10`, `webSearches: 3`, zero tokens → `0.03`.
  - `every Anthropic model takes web search at $10 per 1,000`: for each `pricedModels('anthropic')`, `accepts.webSearch === true` and `searchFeePerK === 10`; Gemini models `webSearch === false`, `audio === true`; Claude models `audio === false`.
  - `OpenAI models are priced, text only`: `pricedModels('openai')` contains `'chat-latest'`; each has `accepts.images === false && pdf === false && audio === false && webSearch === true` and a positive `searchFeePerK`.
  - `estimateUsd adds the searches`: `estimateUsd(p, 0, 0, 0, 5)` equals `5 × searchFeePerK / 1000`.
- [ ] **Step 2: Run** `npx vitest run test/llm-prices.test.ts`: FAIL.
- [ ] **Step 3: Implement.** Types as above. Price list: Anthropic entries get `searchFeePerK: 10`, `accepts.webSearch: true`, `audio: false`; Gemini entries `audio: true`, `webSearch: false`, and `audioInputPerM` where Google's price page lists a separate audio input rate for that model (read https://ai.google.dev/gemini-api/docs/pricing on the day; write date and page). OpenAI entries: `chat-latest` plus the current flagship and mini text models that take the `web_search` tool, from https://platform.openai.com/docs/pricing and the model pages on the day: token prices, `searchFeePerK` for web search tool calls for that model, `accepts.temperature` and `accepts.reasoning` as the model page says, `schema: true`, `defaultMaxOutput` from the model page (capped at 16,000).
- [ ] **Step 4: Run** the test file and the other `llm-*.test.ts`: PASS.
- [ ] **Step 5: Commit** `feat(svc): /llm delivery 2 types and prices: audio parts, web search, OpenAI models`.

### Task 2: Call rows and `/usage` count searches

**Files:**
- Modify: `packages/core/src/platform/db.ts` (migration 19, `SCHEMA_VERSION = 19`)
- Modify: `packages/core/src/platform/svc/llm-calls.ts`
- Modify: `packages/core/src/platform/svc/routes-creatives.ts` (the `/usage` `llm.groups` output schema and description)
- Test: `packages/core/test/platform-db.test.ts`, `packages/core/test/platform-svc-llm.test.ts` (a groups test)

**Interfaces:**
- Produces: `LlmCallRow.webSearches: number`; `LlmCallGroup.webSearches: number` (summed over all rows, like `costUsd`, since searches are paid even on failed calls).

- [ ] **Step 1: Failing tests.** `platform-db`: a v18 database migrates to 19 and `svc_llm_calls` has `web_searches INTEGER NOT NULL DEFAULT 0`; old rows read 0. `LlmCalls`: two rows with `webSearches` 2 and 3 (one `ok`, one `provider-error`) group to `webSearches: 5`, `calls: 1`.
- [ ] **Step 2: Run**: FAIL.
- [ ] **Step 3: Implement** migration 19 as `ALTER TABLE svc_llm_calls ADD COLUMN web_searches INTEGER NOT NULL DEFAULT 0`; `add` writes it; `groups` sums it; `/usage` documents and returns it.
- [ ] **Step 4: Run** both files and `test/platform-svc-creatives.test.ts`: PASS.
- [ ] **Step 5: Commit** `feat(svc): /llm call rows and /usage count web searches (schema 19)`.

### Task 3: Gemini audio

**Files:**
- Modify: `packages/core/src/providers/llm/gemini.ts`
- Test: `packages/core/test/llm-gemini.test.ts`

**Interfaces:**
- Consumes: `LlmPart` audio (Task 1).

- [ ] **Step 1: Failing tests:** `sends audio inline with its media type`: a request with a text part then `{ type: 'audio', bytes, mediaType: 'audio/webm' }` sends parts in that order, the second `{ inlineData: { mimeType: 'audio/webm', data: <base64> } }`. `reads the audio modality`: `usageMetadata.promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 900 }, { modality: 'TEXT', tokenCount: 10 }]` → `inputByModality: { audio: 900, text: 10 }`. `keeps schema order and reasoning none with audio`: with `schema` and `reasoning: 'none'` on `gemini-3.6-flash` the body has `propertyOrdering` and `thinkingConfig: { thinkingBudget: 0 }`.
- [ ] **Step 2: Run**: FAIL (the first one at least).
- [ ] **Step 3: Implement** the audio branch of `part()`; check that the existing modality reader maps `AUDIO`.
- [ ] **Step 4: Run**: PASS.
- [ ] **Step 5: Commit** `feat(svc): Gemini takes audio parts inline`.

### Task 4: Anthropic web search

**Files:**
- Modify: `packages/core/src/providers/llm/anthropic.ts`
- Test: `packages/core/test/llm-anthropic.test.ts`

**Interfaces:**
- Consumes: `LlmRequest.tools`, `LlmUsage.webSearches`, `LlmResult.sources`, `LlmPaidError` (Task 1).
- Produces: `makeAnthropic(...).call` handles `tools`; module deadline default becomes `LLM_AUDIO_DEADLINE_MS` (600,000, exported from `providers/llm/http.ts`), since the route's signal is the real cut.

- [ ] **Step 1: Failing tests:**
  - `sends the web search tool`: `tools: [{ type: 'web_search', maxUses: 10, location: { country: 'IT', city: 'Milano', timezone: 'Europe/Rome' } }]` → body `tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 10, user_location: { type: 'approximate', country: 'IT', city: 'Milano', timezone: 'Europe/Rome' } }]`; no `allowed_callers`.
  - `continues after pause_turn with the paused content unchanged`: first answer `stop_reason: 'pause_turn'` with blocks `[text, server_tool_use{input}, web_search_tool_result{content:[{url,title,page_age,encrypted_content}]}]`; the second request's messages end with `{ role: 'assistant', content: <those blocks, deep-equal> }`; second answer `end_turn` with a text block carrying a `web_search_result_location` citation. Result: `text` = all text blocks of both rounds joined; usage summed over rounds; `webSearches` = sum of `usage.server_tool_use.web_search_requests`; `sources` = `[{url,title,pageAge}]` from results then citations, deduplicated by URL.
  - `stops after 4 rounds`: four `pause_turn` answers → throws `LlmPaidError` with `status 502`, `reason: 'search-unfinished'`, `paid` with 4 usages (with their `webSearches`); exactly 4 requests sent.
  - `a failing later round reports the paid ones`: round 1 `pause_turn`, round 2 HTTP 429 → `LlmPaidError` with `status 429`, the 429's retry-after kept, `paid` with round 1's usage.
  - `streams web search and keeps every block whole`: `maxOutputTokens: 32_000` → SSE; events with `content_block_start` of `server_tool_use` + `input_json_delta` chunks, `web_search_tool_result` (full content in the start event), a text block with `citations_delta`; the accumulated content equals the non-streamed one (input parsed from the joined JSON, citations array built), and a `pause_turn` resend carries it.
  - `no web search: no sources and no webSearches` on a plain call.
- [ ] **Step 2: Run**: FAIL.
- [ ] **Step 3: Implement.** `anthropicBody` adds the tool; `call` loops: each round's raw `content` array is kept as the API sent it (blocks other than `fallback`, which only marks a handover), appended as an assistant message for the next round; on a thrown error after ≥1 billed round, wrap in `LlmPaidError` keeping status, providerStatus and retry-after. `accumulate` handles `input_json_delta` (join, `JSON.parse` at `content_block_stop`; empty → `{}`), `citations_delta` (push `delta.citation`) and keeps other block types from `content_block_start` as they are. Sources: `web_search_tool_result.content[]` (`url`, `title`, `page_age`) in any block position (nested results with `caller` included) and text `citations` of type `web_search_result_location`.
- [ ] **Step 4: Run** `test/llm-anthropic.test.ts`: PASS.
- [ ] **Step 5: Commit** `feat(svc): Anthropic web search with the pause_turn loop, sources and search count`.

### Task 5: OpenAI module

**Files:**
- Create: `packages/core/src/providers/llm/openai.ts`
- Test: `packages/core/test/llm-openai.test.ts`

**Interfaces:**
- Consumes: `llmPost` from `providers/llm/http.ts`, Task 1 types.
- Produces: `makeOpenAi(deps: { fetch: typeof fetch; deadlineMs?: number }): LlmModule`, `openai: LlmModule`, `openAiBody(req: LlmRequest): Record<string, unknown>`, `readResponse(j: unknown, requested: string): LlmResult`.

- [ ] **Step 1: Failing tests** (fake fetch as in `llm-anthropic.test.ts`):
  - `sends a bare question as Trion does`: one user text message, no system, web search with `{ country: 'IT' }` → body `{ model, input: [{ role: 'user', content: [{ type: 'input_text', text }] }], tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'IT' } }], tool_choice: 'auto', include: ['web_search_call.action.sources'], store: false, max_output_tokens }`; header `authorization: Bearer <key>`; URL `https://api.openai.com/v1/responses`.
  - `system goes as instructions; assistant turns as output_text`.
  - `reasoning and temperature only where accepted` (per the price entry).
  - `schema as text.format json_schema`: strict when every object has `additionalProperties: false` and all properties required, else `strict: false`.
  - `reads the answer`: `output` with a `web_search_call` (`action: { type: 'search', sources: [{url,title}] }`), one with `action.type: 'open_page'`, and a `message` whose `output_text` has `annotations: [{ type: 'url_citation', url, title }]` → `text`, `webSearches: 1`, `sources` deduplicated, `model` from `response.model`, usage `{ inputTokens: input_tokens, cachedInputTokens: input_tokens_details.cached_tokens, outputTokens: output_tokens, reasoningTokens: output_tokens_details.reasoning_tokens, cacheWriteTokens: 0 }`.
  - `stop reasons`: `status: 'completed'` → `end`; `incomplete` with `max_output_tokens` → `max-tokens`; with `content_filter` → `refusal`; `providerStopReason` is the raw status or reason.
  - `the key never reaches an error message` (401 body echoing the key).
- [ ] **Step 2: Run**: FAIL.
- [ ] **Step 3: Implement** with `llmPost` (provider `'OpenAI'`, `secrets: [key]`), checking OpenAI's Responses API reference for the shapes above.
- [ ] **Step 4: Run**: PASS.
- [ ] **Step 5: Commit** `feat(svc): OpenAI Responses module with web search`.

### Task 6: The route

**Files:**
- Modify: `packages/core/src/platform/svc/routes-llm.ts`
- Modify: `packages/core/src/platform/app.ts` (OpenAI module and key, `requestTimeout: 0` explicit on the platform Fastify)
- Modify: `packages/core/src/platform/budgets.ts` (`recordLlm` provider type adds `'openai'`)
- Test: `packages/core/test/platform-svc-llm.test.ts`

**Interfaces:**
- Consumes: Tasks 1-5.
- Produces: `LlmLimits.audioDeadlineMs` (default 600,000; `SVC_LLM_AUDIO_DEADLINE_MS`); `SvcLlmDeps.keyOf(ws, p: 'gemini' | 'anthropic' | 'openai')`, `modules: Record<'gemini' | 'anthropic' | 'openai', LlmModule>`; `LlmCallRow.webSearches` written.

- [ ] **Step 1: Failing tests** (fake modules as today, plus an `openai` fake):
  - `web search on Anthropic answers sources and the search cost`: the fake returns `sources` and `usage.webSearches: 3` → body `sources`, `usage.webSearches: 3`, `costUsd` = tokens + `3 × 10 / 1000`; the call row has `web_searches = 3`; the module got `tools: [{ type: 'web_search', maxUses: 5 }]` when `maxUses` was left out.
  - `refusals before any call`: `web_search` on gemini, `web_search` with `schema`, audio on anthropic, audio on openai, a picture on openai → `400` with codes `tool-not-supported` / `part-not-supported`; no module call, no budget check, `keyOf` not called.
  - `audio/webm;codecs=opus is accepted`: base64 audio with that mediaType reaches the Gemini fake as `{ type: 'audio', mediaType: 'audio/webm' }`; `audio/x-unknown` → `400 invalid-request`.
  - `audio caps`: 21 MB of audio → `400 invalid-request` whose message says "at most 20 MB"; 12 MB audio + 9 MB picture → `400 invalid-request` (20 MB together).
  - `audio by url`: the safe-fetch fake serves `audio/ogg` → part with that mediaType.
  - `the deadline is 600 s with audio, 300 s without`: a fake that waits for the signal; with fake timers, a text call times out at 300 s (`504`), an audio call is still running at 300 s and times out at 600 s; `SVC_LLM_AUDIO_DEADLINE_MS` read by `llmLimitsFromEnv`.
  - `paid rounds of a failed search are billed`: the fake throws `LlmPaidError(502, ..., [{ model, usage with webSearches 4 }], 'search-unfinished')` → `502`, `error.reason === 'search-unfinished'`, no `text`/`sources` in the body; one call row with status `provider-error`, the cost and `web_searches = 4`; one ledger row.
  - `OpenAI calls use the openai key and cap`: `keyOf(ws, 'openai')`, `budgets.check(ws, 'openai', …)`, `recordLlm` with provider `openai`; `chat-latest` answering `model: 'gpt-x-unpriced'` → priced as `chat-latest`, row status `ok-unpriced-fallback`.
  - `estimate`: Anthropic search call with `maxUses: 10` checks the gate with `4 × token estimate + 10 × fee`; OpenAI search call with `+ 10 × fee`.
- [ ] **Step 2: Run**: FAIL.
- [ ] **Step 3: Implement.** zod: `tools`, the audio part (`mediaType` string up to 100 chars; normalized by splitting at `;`, trimmed, lowercased, then checked against the list; `audio/mp3` kept as sent). `countParts` checks `accepts.audio`/`accepts.images`/`accepts.pdf` (code `part-not-supported`), and web search (`tool-not-supported` when `!accepts.webSearch` or with `schema`). `readMessages` handles audio (per-part cap 20 MB, shared 20 MB total). Deadline: `hasAudio ? audioDeadlineMs : deadlineMs`, also in the 504 text. `attempt()` catches `LlmPaidError` and adds each `paid` entry to the tally before rethrowing; the error body carries `reason` when present (top of `error`, as delivery 1's extras). `Tally` sums `webSearches` and keeps the last result's `sources`; the answer adds them; `answerOut` and the OpenAPI text name OpenAI, web search, audio, 600 s and the new codes; `provider` enum in `answerOut` adds `openai`. `app.ts`: `keyOf` for `openai` from the same vault, the OpenAI module wired like the others, `requestTimeout: 0` and `connectionTimeout: 0` set on the platform Fastify with a comment.
- [ ] **Step 4: Run** `test/platform-svc-llm.test.ts` and `pnpm typecheck`: PASS.
- [ ] **Step 5: Commit** `feat(svc): /llm takes web search, OpenAI and audio (600 s deadline)`.

### Task 7: Nothing kept, docs

**Files:**
- Modify: `packages/core/test/platform-svc-llm-nothing-kept.test.ts`
- Modify: `docs/service-api.md`, `docs/providers.md`, `docs/decisions-log.md`

- [ ] **Step 1: Extend the leak test**: markers in the audio bytes, an audio URL's path, `location.city`, the fake provider's `sources` (url and title) and in a `LlmPaidError` message; after a success and after the paid failure, none appears in the captured logs, the platform DB file, any file under the data dir, or the audit.
- [ ] **Step 2: Run** it: PASS (or fix the leak in the route).
- [ ] **Step 3: Docs.** `service-api.md`: `tools`, the audio part, limits (20 MB together, 600 s with audio, Trion's client should wait 11 minutes), `sources`, `usage.webSearches`, the new codes and `reason`, OpenAI text only, `/usage` `webSearches`. `providers.md`: the OpenAI text module and web search, with the verification status (tests only; live check due at deploy). `decisions-log.md`: one entry for delivery 2 (delivery 3 dropped, the audio deadline, no schema with search).
- [ ] **Step 4: Run** the full core suite (`npx vitest run` in `packages/core`), `pnpm typecheck` and `pnpm check:i18n`: PASS.
- [ ] **Step 5: Commit** `docs(svc): /llm delivery 2 in the service API and providers docs; leak test covers audio and search`.
