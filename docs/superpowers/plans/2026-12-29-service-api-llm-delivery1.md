# Service API `/llm` (delivery 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `POST /api/svc/v1/llm`, a synchronous call to a Gemini or Anthropic model for a service client: text, pictures, PDF, an optional JSON Schema, tags, cost per call, and nothing kept.

**Architecture:**
- Provider modules live in `packages/core/src/providers/llm/`, one per provider, behind one interface. They have their own HTTP helper with a 300 s deadline, and a price list in code.
- The route lives in `packages/core/src/platform/svc/routes-llm.ts`. The façade gains per-route body limit, rate limit and idempotency options.
- Keys come from the workspace vault. Costs go through `Budgets` into `workspace_usage`, and a new metadata-only table `svc_llm_calls` feeds `GET /usage`.

**Tech Stack:** TypeScript (Node, `--import tsx`), Fastify, zod 4, `node:sqlite`, vitest, React (packages/web). One new dependency: `@cfworker/json-schema`.

**Spec:** `docs/superpowers/specs/2026-12-29-service-api-llm-design.md` (approved 2026-12-29). Parent: `docs/superpowers/specs/2026-12-23-service-api-design.md`.

## Global Constraints

- Nothing kept: prompts, attachments and answers never reach logs, the audit, `workspace_usage`, `svc_llm_calls`, idempotency storage, error reports or disk.
- Providers in delivery 1: `gemini` and `anthropic`. `openai` is accepted by the body schema but answers `400 model-not-priced`.
- Priced models: `gemini-3.1-pro-preview`, `gemini-3.5-flash`, `claude-opus-5-5`, plus the models Anthropic's server-side fallback can answer with, plus each provider's current cheaper sibling. Prices are taken from the official price pages on the day, with date and source in a comment.
- Limits, per client unless stated:
  - 600 `/llm` requests a minute;
  - 20 calls in flight per client, 60 on the server;
  - 32 MB body;
  - 20 parts; picture 10 MB, PDF 20 MB, 20 MB of attachments in all (decoded);
  - 200 messages, 1,000,000 text characters;
  - 300 s deadline, including a schema retry.
- Env overrides: `SVC_LLM_RPM`, `SVC_LLM_CONCURRENT`, `SVC_LLM_SERVER_CONCURRENT`.
- Tags: at most 4, key `^[a-z][a-z0-9_]{0,31}$`, value `^[A-Za-z0-9_.:-]{1,64}$`.
- `Idempotency-Key` on `/llm` → `400 invalid-request`.
- New error codes:
  - `400 model-not-priced` (the message lists the priced ids of that provider);
  - `409 provider-not-configured`;
  - `504 timeout`.
- A provider 429 is `429 rate-limited`, with the provider's `retry-after` carried through.
- A provider 401 or 403 is `502 provider-error`, never `401`.
- Provider text is English, redacted, at most 500 characters, and never logged.
- Defaults: `schemaValidation: 'retry'`, `cache: false`, `fallback: true`. A `max-tokens` answer is never retried and never an error.
- English for API texts. Italian and English for app texts (`shared/src/i18n/it.ts` and `en.ts`).
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Tests: `cd packages/core && npx vitest run <file>`. Typecheck with `npm run typecheck` from the repo root.

## Review Focus

1. **A client disconnects mid-call.** The provider call is aborted, the in-flight counters go down, and the budget reservation is released. This is tested in Task 7.
2. **Any thrown error.** The in-flight counters always come back down, including on validation errors before the call. A loop of 30 failing requests must leave the counter at 0. This is tested in Task 7.
3. **A base64 `data` value with a `data:` prefix, whitespace or invalid characters.** It is refused `400` with the part's path, never sent on. This is tested in Task 7.
4. **The fallback answers with a model outside the price list.** The call answers `200` priced at the requested model, and its `svc_llm_calls` row has `status` `ok-unpriced-fallback`. This is tested in Task 6.
5. **A schema with `anyOf`, `additionalProperties: false` and five ordered properties.** It reaches Gemini verbatim as `responseJsonSchema`, with the key order intact, and Anthropic as `output_config.format.schema`. This is tested in Tasks 5 and 6.

---

### Task 1: Gemini and Anthropic as providers in shared types, the database and budgets

**Files:**
- Modify:
  - `packages/shared/src/permissions.ts:4` (`PROVIDER_IDS`)
  - `packages/shared/src/services.ts` (`KEY_CAPABILITIES`, `KEY_PERMISSIONS`, `KeyCapability`)
  - `packages/shared/src/usage.ts` (`usageKindSchema`, `paidProviderSchema`, `paidServiceSchema`)
  - `packages/shared/src/platform.ts:303-307` (`budgetSpentSchema`)
  - `packages/core/src/secrets/vault.ts:5` (`PROVIDER_ENV`)
  - `packages/core/src/platform/db.ts` (migration 18, `SCHEMA_VERSION = 18`)
  - `packages/core/src/platform/budgets.ts`
- Test:
  - `packages/core/test/platform-budgets.test.ts`
  - `packages/core/test/platform-db.test.ts` (or the file that tests migrations: `grep -l SCHEMA_VERSION packages/core/test`)
  - `packages/core/test/vault.test.ts`

**Interfaces:**
- Produces:
  - `ProviderId` includes `'gemini' | 'anthropic'`;
  - `PaidProvider` includes `'gemini' | 'anthropic'`;
  - `PaidService` includes `'llm'`;
  - the usage kind `'llm'`;
  - `BudgetSpent` has `gemini` and `anthropic` numbers;
  - `KeyCapability` includes `'text'`;
  - `PROVIDER_ENV: Partial<Record<ProviderId, string>>` with `gemini: 'GEMINI_API_KEY'` and no `anthropic` entry;
  - `Budgets.recordLlm(ws: string, r: { provider: 'gemini' | 'anthropic'; model: string; costUsd: number; callId: string; actorId: string }): void`.
- `BudgetScope` and `BudgetCaps` do **not** change. There are no caps for the new providers.

- [ ] **Step 1: Write the failing tests**
  - `platform-budgets.test.ts`:
    - `it('counts gemini and anthropic in total and caps neither on its own')`. Set caps `{ totalUsd: 1, openaiUsd: null, elevenlabsUsd: null, higgsfieldUsd: 0.01 }`. `recordLlm(ws, { provider: 'gemini', model: 'gemini-3.5-flash', costUsd: 0.5, callId: 'l_1', actorId: 'client:c1' })`. Then:
      - `spent(ws)` equals `{ total: 0.5, openai: 0, elevenlabs: 0, higgsfield: 0, gemini: 0.5, anthropic: 0 }`;
      - `check(ws, 'gemini', 0.4).ok` is `true` (the Higgsfield cap is not applied);
      - `check(ws, 'gemini', 0.6).ok` is `false` with code `budget-exceeded` (total).
    - `it('recordLlm moves the reservation of its callId to the spend and audits service.call')`. Reserve with `check(ws, 'anthropic', 0.3, { jobId: 'l_2' })`, then `recordLlm` 0.1 with `callId 'l_2'`. The pending amount is 0.2. There is one `audit_log` row with action `service.call`, target `anthropic`, and `details.service === 'llm'`. `JSON.stringify(details)` has no key other than `provider, service, model, costUsd, project, job`.
  - Migration test: after `openPlatformDb` on a fresh DB, inserting `workspace_secrets` and `workspace_usage` rows with provider `gemini` and `anthropic` succeeds, and provider `bogus` throws. `SCHEMA_VERSION` is 18.
  - `vault.test.ts`: `SECRET_ENV` contains `GEMINI_API_KEY`. `PROVIDER_ENV.anthropic` is `undefined`.

- [ ] **Step 2: Run them and see them fail**
  - Run: `cd packages/core && npx vitest run test/platform-budgets.test.ts test/vault.test.ts`
  - Expected: FAIL (`recordLlm` is not a function; the schema version is 17).

- [ ] **Step 3: Implement**
  - Migration 18 rebuilds `workspace_secrets` and `workspace_usage` with the two providers in the CHECK lists, copying rows, exactly as migration 16 does (`db.ts:374-415`).
  - `Budgets`:
    - `spent()` adds `gemini` and `anthropic` and counts them in `total`;
    - `pendingOf` covers all five;
    - `check()`'s `used` covers all five;
    - `capOf` returns `null` for `gemini` and `anthropic` (fix the fallthrough that gave unknown scopes Higgsfield's cap);
    - `SCOPE_LABEL` gains `Gemini` and `Anthropic`.
  - `recordLlm` inserts a `workspace_usage` row with kind `'llm'`, `project` null, `job_id` = callId and `actor_id` = actorId. It moves the reservation, audits `service.call` with `service: 'llm'`, and calls `thresholds`.
  - Everything that iterates `PROVIDER_IDS` or `Record<ProviderId, …>` must still typecheck: `npm run typecheck` lists the places. Give the new providers empty or neutral entries where a table needs one, for example stock and TTS selectors (they are never offered there).

- [ ] **Step 4: Run the tests and the typecheck**
  - Run: `cd packages/core && npx vitest run test/platform-budgets.test.ts test/vault.test.ts`, the migration test, and `npm run typecheck` from the repo root.
  - Expected: PASS, and no type errors.

- [ ] **Step 5: Commit**: `feat(svc): gemini and anthropic join the providers, usage and budgets (schema 18)`

### Task 2: Key check and the app screens for Gemini and Anthropic keys

**Files:**
- Modify:
  - `packages/core/src/providers/key-check.ts` (`plan()`)
  - `packages/web/src/screens/AppSettings.tsx:22-28` (`PROVIDERS`)
  - `packages/web/src/platform/BudgetScreen.tsx` (spending lines)
  - `packages/shared/src/i18n/it.ts` and `en.ts`
- Test:
  - `packages/core/test/key-check.test.ts`
  - the BudgetScreen test, if one exists (`ls packages/web/src/platform/*.test.tsx`)

**Interfaces:**
- Consumes: Task 1's `ProviderId` and `KeyCapability 'text'`.
- Produces:
  - `KEY_CAPABILITIES.gemini = ['key', 'text']` and `KEY_CAPABILITIES.anthropic = ['key', 'text']`;
  - `KEY_PERMISSIONS.gemini = {}` and `KEY_PERMISSIONS.anthropic = {}`.

- [ ] **Step 1: Write the failing tests** in `key-check.test.ts`, with the existing fake fetch:
  - `it('checks a Gemini key with the key in a header, never in the URL')`. The probe goes to `https://generativelanguage.googleapis.com/v1beta/models` with the header `x-goog-api-key: <key>`. The recorded URL does not contain the key. A 200 gives `key: ok, text: ok`. A 400 or 403 with `API_KEY_INVALID` in the body gives `key: missing`.
  - `it('checks an Anthropic key on the models list')`. The probe goes to `https://api.anthropic.com/v1/models` with headers `x-api-key` and `anthropic-version: 2023-06-01`. A 200 gives `ok, ok`. A 401 gives `key: missing`.

- [ ] **Step 2: Run and see them fail**
  - Run: `cd packages/core && npx vitest run test/key-check.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement**
  - Add two `plan()` cases. The labels are `Gemini` and `Anthropic`, with `scoped: false`. The `text` capability is satisfied by the same base probe.
  - Gemini answers 400 `API_KEY_INVALID` for a bad key: treat a 400 whose body matches `/API_KEY_INVALID/` as `denied: invalid`.
  - App:
    - `PROVIDERS` gains `['gemini', 'Gemini (Google AI Studio)', 'GEMINI_API_KEY', 'Ge']` and `['anthropic', 'Anthropic API', '', 'An']`. An empty env name means no "environment fallback" line is shown for that row.
    - The anthropic row shows a hint (Italian and English): "Una chiave API Anthropic, non un account Claude. La usano solo le piattaforme collegate (API di servizio), non l'agente." / "An Anthropic API key, not a Claude account. Only connected platforms use it (service API), not the agent."
    - `BudgetScreen` shows Gemini and Anthropic as spend lines from `budget.spent`, with no cap input.

- [ ] **Step 4: Run** the key-check tests, the web tests touching these screens (`cd packages/web && npx vitest run src/platform src/screens/AppSettings*`) and the typecheck. Expected: PASS.

- [ ] **Step 5: Commit**: `feat(svc): Gemini and Anthropic keys in the workspace settings and the key check`

### Task 3: The service API logs no content, and maps provider errors

**Files:**
- Modify:
  - `packages/core/src/platform/svc/errors.ts` (`partsOf`, `toSvcError`)
  - `packages/core/src/platform/svc/facade.ts:162` (the error handler)
- Create: `packages/core/src/platform/svc/log.ts`
- Test: `packages/core/test/platform-svc-facade.test.ts`

**Interfaces:**
- Produces:
  - `svcLogError(log: (line: string) => void): (err: unknown) => void`. It writes `svc error: <name> <code?> \n<stack frames only>`. The stack is taken from `err.stack` with the first line (the message) removed. It never writes `message`, `cause` or any other property.
  - `toSvcError(new ProviderError(s, msg, upstream))` maps as follows:
    - 504 → `SvcError(504, 'timeout', msg)`;
    - 429 → `SvcError(429, 'rate-limited', msg, retryAfter?)` (from a new optional `ProviderError.retryAfterSec`);
    - 401 → `SvcError(502, 'provider-error', msg, { providerStatus: upstream })`;
    - 413 → `SvcError(400, 'invalid-request', msg)`;
    - anything else → `SvcError(502, 'provider-error', msg, { providerStatus: upstream })`.
  - `ProviderError` (`providers/http.ts`) gains an optional 6th constructor argument `retryAfterSec?: number`.

- [ ] **Step 1: Write the failing tests**
  - `it('maps a ProviderError to provider-error, timeout or rate-limited')`, covering the four mappings above, each with its status and code.
  - `it('logs an internal error with its stack but never its message or cause')`. A test route throws `Object.assign(new Error('MARKER-SECRET-1'), { cause: { body: 'MARKER-SECRET-2' } })`. The app is built with `logError: svcLogError(lines.push)`. The answer is 500 `internal`. `lines.join()` contains `Error` and not `MARKER`.

- [ ] **Step 2: Run and see them fail**
  - Run: `cd packages/core && npx vitest run test/platform-svc-facade.test.ts`
  - Expected: FAIL.

- [ ] **Step 3: Implement**
  - Add the `ProviderError` case to `partsOf` and `toSvcError`.
  - In `app.ts`, pass `logError: svcLogError((l) => console.error(l))` to `registerSvcFacade` instead of the raw `logError`. The rest of the app keeps its own.

- [ ] **Step 4: Run** the facade tests and the full svc tests (`npx vitest run test/platform-svc-*.test.ts`). Expected: PASS.

- [ ] **Step 5: Commit**: `fix(svc): provider errors get their codes and the service API logs stacks without messages`

### Task 4: Per-route body limit, rate limit and idempotency in the façade

**Files:**
- Modify: `packages/core/src/platform/svc/facade.ts`
- Test: `packages/core/test/platform-svc-facade.test.ts`

**Interfaces:**
- Produces: `SvcRouteDef` gains:
  - `bodyLimit?: number`;
  - `idempotency?: false` (a sent `Idempotency-Key` answers `400 invalid-request` "Idempotency-Key is not accepted on this route: a retry is a new call.");
  - `ownRateLimit?: true` (the façade's 60-a-minute limiter skips the route; the route limits itself).

  The OpenAPI document omits the `Idempotency-Key` parameter when `idempotency === false`.

- [ ] **Step 1: Write the failing tests**, with three test routes registered at the top of the file:
  - `POST /_test/big`: `bodyLimit: 2 * 1024 * 1024, idempotency: false, ownRateLimit: true`.
  - A 1.5 MB JSON body answers 200. A 3 MB body answers 413 `invalid-request`.
  - With `Idempotency-Key: k1` it answers 400 `invalid-request`, and the handler did not run.
  - 70 calls in a minute all answer 200, while a normal route's 61st answers 429.
  - `openApiDocument('x').paths['/_test/big'].post.parameters` has no `Idempotency-Key`.

- [ ] **Step 2: Run and see them fail.**

- [ ] **Step 3: Implement**
  - Pass `bodyLimit` to `scope.route`.
  - In `onRequest`, look up the matched route's def (by `req.routeOptions.url` minus the prefix, and the method) and skip `limit()` when `ownRateLimit`.
  - For `idempotency === false`, refuse the header, then run without `withIdempotency`.

- [ ] **Step 4: Run** the facade test file. Expected: PASS.

- [ ] **Step 5: Commit**: `feat(svc): routes can set their own body limit and rate limit, and refuse idempotency`

### Task 5: LLM types, price list, HTTP helper and the Gemini module

**Files:**
- Create:
  - `packages/core/src/providers/llm/types.ts`
  - `packages/core/src/providers/llm/prices.ts`
  - `packages/core/src/providers/llm/http.ts`
  - `packages/core/src/providers/llm/gemini.ts`
- Test:
  - `packages/core/test/llm-prices.test.ts`
  - `packages/core/test/llm-gemini.test.ts`

**Interfaces:**
- Produces, in `types.ts`:
  ```ts
  export type LlmProvider = 'gemini' | 'anthropic' | 'openai';
  export type LlmPart =
    | { type: 'text'; text: string }
    | { type: 'image'; bytes: Buffer; mediaType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' }
    | { type: 'pdf'; bytes: Buffer };
  export interface LlmRequest {
    model: string; system?: string;
    messages: { role: 'user' | 'assistant'; parts: LlmPart[] }[];
    schema?: Record<string, unknown>; schemaName: string;
    maxOutputTokens: number; temperature?: number;
    reasoning?: 'none' | 'low' | 'medium' | 'high'; cache: boolean; fallback: boolean;
  }
  export interface LlmUsage {
    inputTokens: number; outputTokens: number; cachedInputTokens: number; cacheWriteTokens: number;
    reasoningTokens: number; inputByModality?: { text?: number; image?: number; audio?: number; document?: number };
  }
  export interface LlmResult {
    text: string; stopReason: 'end' | 'max-tokens' | 'refusal' | 'other';
    providerStopReason: string; model: string; usage: LlmUsage;
  }
  export interface LlmModule { call(req: LlmRequest, key: string, signal: AbortSignal): Promise<LlmResult> }
  ```
- `prices.ts`:
  - `LLM_PRICES: Record<string, ModelPrice>`, keyed by model id. `ModelPrice` is `{ provider; inputPerM; cachedInputPerM; cacheWritePerM?; outputPerM; longContext?: { aboveTokens; inputPerM; cachedInputPerM; outputPerM }; defaultMaxOutput; accepts: { images; pdf; schema; temperature; reasoning } }`.
  - `priceOf(provider, model): ModelPrice | null`.
  - `pricedModels(provider): string[]`.
  - `costOf(price: ModelPrice, u: LlmUsage): number` gives USD rounded to 1e-6. Non-cached input = `inputTokens - cachedInputTokens`. Reasoning tokens are billed as output only when the provider does not already include them in `outputTokens` (note per provider in the module).
  - `estimateUsd(price, textChars: number, parts: number, maxOutputTokens: number): number`. The upper bound is `textChars/3` tokens plus 1,600 tokens per part, plus `maxOutputTokens`, at the non-cached and long-context prices.
- `http.ts`: `llmPost(deps: { fetch: typeof fetch }, url: string, headers: Record<string,string>, body: unknown, o: { provider: 'Gemini' | 'Anthropic' | 'OpenAI'; secrets: string[]; signal: AbortSignal; deadlineMs: number }): Promise<unknown>`. It parses JSON up to 16 MB and throws `ProviderError`:
  - 504 when its own deadline fires;
  - re-throws the caller's abort as is, which is not a 504;
  - 429 with `retryAfterSec` from the `retry-after` header (seconds or HTTP date);
  - 401 for a 401 or 403;
  - 502 otherwise, with `upstreamStatus`.

  Messages are English: `${provider} answered ${status}: ${detail}`, with the detail redacted with `redact()` and cut to 500 characters.
- `gemini.ts`: `export const gemini: LlmModule`. It posts `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent` with the header `x-goog-api-key`.

- [ ] **Step 1: Write the failing tests**
  - `llm-prices.test.ts`:
    - `priceOf('gemini', 'gemini-3.5-flash')` is not null, and `priceOf('openai', 'gpt-x')` is null;
    - `costOf` for 1,000,000 input (200,000 cached) and 100,000 output equals the hand-computed figure from the table entry;
    - the long-context tier applies above `aboveTokens`.
  - `llm-gemini.test.ts`, with a fake `fetch` that records the request and answers canned JSON:
    - `it('sends system, user and model turns, pictures and PDF inline')`: `systemInstruction.parts[0].text`; contents roles `user` and `model`; `inlineData { mimeType: 'image/png', data: <base64> }` and `{ mimeType: 'application/pdf', ... }`.
    - `it('sends the schema verbatim as responseJsonSchema and keeps the key order')`. The schema has properties `reasoning, a, b, c, value` (in that order), with `anyOf` and `additionalProperties: false`. The body has `generationConfig.responseMimeType === 'application/json'`, and `Object.keys(body.generationConfig.responseJsonSchema.properties)` deep-equals `['reasoning','a','b','c','value']`.
    - `it('maps reasoning none to thinkingBudget 0')`: `generationConfig.thinkingConfig.thinkingBudget === 0`. For `low`, `medium` and `high`, `thinkingConfig.thinkingLevel` is set to that value. Check the current field name in Google's Gemini API docs and use it.
    - `it('reads usage and the stop reason')`. The canned `usageMetadata { promptTokenCount: 1200, cachedContentTokenCount: 200, candidatesTokenCount: 300, thoughtsTokenCount: 50, promptTokensDetails: [{ modality: 'TEXT', tokenCount: 1000 }, { modality: 'IMAGE', tokenCount: 200 }] }` and `finishReason: 'SAFETY'` give:
      - `usage { inputTokens: 1200, cachedInputTokens: 200, outputTokens: 300, reasoningTokens: 50, inputByModality: { text: 1000, image: 200 } }`;
      - `stopReason: 'refusal'` and `providerStopReason: 'SAFETY'`;
      - `MAX_TOKENS` gives `max-tokens`, and `STOP` gives `end`.
    - `it('times out at its deadline with a 504')` and `it('carries retry-after on 429')`, through `llmPost`.

- [ ] **Step 2: Run and see them fail.**

- [ ] **Step 3: Implement.**
  - The builder reads Google's current Gemini API reference for field names and prices. If `responseJsonSchema` is refused for a model, falls back to `responseSchema` with `propertyOrdering` set from the `properties` key order at every level.
  - `temperature` is sent only when `price.accepts.temperature`.

- [ ] **Step 4: Run** both test files. Expected: PASS.

- [ ] **Step 5: Commit**: `feat(llm): price list, HTTP helper and the Gemini module`

### Task 6: The Anthropic module

**Files:**
- Create: `packages/core/src/providers/llm/anthropic.ts`
- Test: `packages/core/test/llm-anthropic.test.ts`

**Interfaces:**
- Consumes: Task 5's `types.ts`, `http.ts` and `prices.ts`.
- Produces: `export const anthropic: LlmModule`. It posts `https://api.anthropic.com/v1/messages` with the headers `x-api-key`, `anthropic-version: 2023-06-01`, and, when `fallback`, `anthropic-beta: server-side-fallback-2026-07-01`.

- [ ] **Step 1: Write the failing tests**
  - `it('sends system, turns, image and document blocks')`: `system`, `messages[].content[]` with `{ type: 'image', source: { type: 'base64', media_type, data } }` and `{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }`, and `max_tokens`.
  - `it('sends the schema as output_config.format')`: `output_config.format` is `{ type: 'json_schema', schema: <verbatim> }`, with the same five ordered keys as Task 5. There is no `tools` field.
  - `it('maps reasoning')`:
    - `none` gives no `thinking` and no `output_config.effort`;
    - `low` and `medium` give `output_config.effort` with that value;
    - `high` gives `output_config.effort: 'high'`.
  - `it('turns fallback on by default and off on request')`:
    - default: the beta header is present and `fallbacks: 'default'` is in the body (the builder checks the exact field shape in Anthropic's docs for the beta);
    - `fallback: false`: neither.
  - `it('marks cache only with cache: true')`:
    - `cache: false`: no `cache_control` anywhere in the body;
    - `cache: true`: `cache_control: { type: 'ephemeral' }` on the system block and on the last block of the last message.
  - `it('reads usage, model and stop reason')`. The canned `{ model: 'claude-sonnet-5-5', stop_reason: 'max_tokens', usage: { input_tokens: 900, cache_read_input_tokens: 100, cache_creation_input_tokens: 50, output_tokens: 400 } }` gives:
    - `model: 'claude-sonnet-5-5'` (the model that answered);
    - `inputTokens: 1050` (input plus cache read plus cache creation), `cachedInputTokens: 100`, `cacheWriteTokens: 50`;
    - `stopReason: 'max-tokens'` and `providerStopReason: 'max_tokens'`;
    - `refusal` gives `refusal`, and `end_turn` gives `end`.
  - `it('streams internally when the API demands it and returns the final message')`. When the fake answers 400 with the error text the API uses for "streaming is required", the module retries with `stream: true`, reads the SSE events, and returns the same `LlmResult`. If the current API states the limit up front (a max-tokens threshold), the module uses `stream: true` above that threshold instead, and the test checks that.

- [ ] **Step 2: Run and see them fail.**

- [ ] **Step 3: Implement.** Use the Anthropic docs for the Messages API, structured outputs, effort, prompt caching and the server-side fallback beta. The `claude-api` skill and `mcp__plugin_claude-platform_docs__search_docs` are the source.

- [ ] **Step 4: Run** the test file. Expected: PASS.

- [ ] **Step 5: Commit**: `feat(llm): the Anthropic module`

### Task 7: `POST /llm`

**Files:**
- Create:
  - `packages/core/src/platform/svc/routes-llm.ts`
  - `packages/core/src/platform/svc/llm-calls.ts` (the `svc_llm_calls` table access)
  - `packages/core/src/providers/llm/validate.ts`
- Modify:
  - `packages/core/src/platform/db.ts`: migration 18 also creates `svc_llm_calls`. Add it to the same migration if Task 1 is not deployed yet, which it is not.
  - `packages/core/src/platform/svc/facade.ts`: `SvcFacadeDeps.llm` and `SvcContext.llm`.
  - `packages/core/src/platform/app.ts`: wire them.
  - `packages/core/src/platform/workspace-host.ts`: make `vaultFor` public as `vaultOf`.
  - `packages/core/package.json`: add `@cfworker/json-schema`.
  - The route module import list: wherever `routes-creatives.ts` is imported for its side effect, import `routes-llm.ts` too.
- Test: `packages/core/test/platform-svc-llm.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 3, 4, 5 and 6.
- Produces:
  - Table:
    ```sql
    CREATE TABLE svc_llm_calls (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      provider TEXT NOT NULL, model TEXT NOT NULL,
      input_tokens INTEGER NOT NULL, cached_input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
      cost_usd REAL NOT NULL, tags_json TEXT NOT NULL, status TEXT NOT NULL,
      duration_ms INTEGER NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX svc_llm_calls_client_at ON svc_llm_calls (client_id, at);
    ```
  - `LlmCalls`, in `llm-calls.ts`:
    - `add(row)`;
    - `groups(clientId, workspaceId, from, to, groupBy: string[]): Array<{ tags; provider?; model?; calls; inputTokens; outputTokens; costUsd }>`.
  - `SvcFacadeDeps.llm` and `SvcContext.llm`:
    ```ts
    {
      keyOf(ws: string, p: 'gemini' | 'anthropic'): Promise<string | null>;
      budgets: Pick<Budgets, 'check' | 'recordLlm'>;
      calls: LlmCalls;
      modules: Record<'gemini' | 'anthropic', LlmModule>;
      fetch: typeof fetch;
      limits: LlmLimits;
    }
    ```
    `LlmLimits` is `{ rpm, perClient, server, bodyBytes, deadlineMs }`, read from the env with the defaults of the Global Constraints, in `routes-llm.ts` as `llmLimitsFromEnv(env)`.
  - `validate.ts`: `validateAgainst(schema: object, value: unknown): { path: string; rule: string }[]`. It returns `[]` when valid, using `@cfworker/json-schema` draft 2020-12. Paths and rule names only, never values.

- [ ] **Step 1: Write the failing tests** in `platform-svc-llm.test.ts`. Build the app as `platform-svc-facade.test.ts` does, with `llm.modules` as fakes that record each `LlmRequest` and answer from a queue, and a client of a workspace.
  - **Happy path.**
    - Gemini with text, a base64 PNG and a PDF answers 200 `{ text, stopReason: 'end', providerStopReason, provider: 'gemini', model, usage, costUsd, tags, callId: /^l_/, durationMs }`.
    - `costUsd` equals `costOf(priceOf(...), usage)`.
    - One `svc_llm_calls` row exists, with status `ok` and the tags.
    - One `workspace_usage` row exists, with kind `llm`, provider `gemini` and `actor_id` `client:<id>`.
  - **Schema `retry`.**
    - The first answer `{"a":1}` against a schema requiring `b`, then a valid answer, gives 200 with `json`. The cost is the sum of both, and the module was called twice.
    - Two mismatches give 502 `provider-error` with `details.schemaErrors[0]` having `path` and `rule` and no value.
  - **Schema `none`.** One mismatch gives 200 with `json` and `schemaErrors`, and one module call. Text that does not parse gives 200 with no `json` and `schemaErrors: [{ path: '', rule: 'json' }]`.
  - **`max-tokens`.** It is never retried, whatever the setting: 200 with `stopReason: 'max-tokens'` and `schemaErrors` when a schema is set.
  - **Refusals before any provider call** (the fake module records nothing):
    - `openai` model gives 400 `model-not-priced`, and the message lists nothing for openai;
    - `gemini` + `gemini-unknown` gives 400 `model-not-priced`, and the message lists `gemini-3.5-flash`;
    - no key gives 409 `provider-not-configured`;
    - `Idempotency-Key` gives 400;
    - 5 tags gives 400;
    - a tag value with a space gives 400;
    - `data` with a `data:image/png;base64,` prefix gives 400 naming `messages.0.content.1.data` (Review Focus 3);
    - a 25 MB decoded picture gives 400;
    - 21 parts gives 400;
    - a body over 32 MB gives 413.
  - **`url` parts.** The picture is fetched with the safe download (`safeDownload`, `providers/safe-url.ts`) using the injected fetch. A private address (`https://127.0.0.1/x.png`) gives 400 `invalid-request`, not 502.
  - **Limits.**
    - With `perClient: 2` and the module held on a gate, the 3rd concurrent call answers 429 at once.
    - After releasing, plus 30 calls that fail validation, the in-flight count is 0: the next 2 concurrent calls both pass (Review Focus 2).
    - `rpm: 5` makes the 6th call a 429, and the 60-a-minute limiter of other routes is unaffected.
  - **Client disconnect** (Review Focus 1). Abort the request mid-call, using `app.inject` with a raw socket or a real listen with `AbortController`. The module's `signal` is aborted, the in-flight count is back to 0, and the budget reservation is released (`budgets.pendingOf` via a spy on the `release` returned by `check`).
  - **Fallback to an unpriced model** (Review Focus 4). The Anthropic fake answers `model: 'claude-unknown-9'`. The call answers 200, `costUsd` uses `claude-opus-5-5` prices, and the row status is `ok-unpriced-fallback`.
  - **Provider errors.**
    - The module throws a ProviderError 429 with `retryAfterSec` 7: 429 with header `Retry-After: 7`.
    - 504 gives 504 `timeout`.
    - 401 gives 502 `provider-error` with `providerStatus`.
    - In each case the row status is the error code, the cost is 0, and the reservation is released.
  - **Budget.** With a total cap below the estimate, the call answers 409 `budget-exceeded` and no module call is made.

- [ ] **Step 2: Run and see them fail.**

- [ ] **Step 3: Implement `registerSvcRoute({ method: 'POST', path: '/llm', bodyLimit: limits.bodyBytes, idempotency: false, ownRateLimit: true, schema: llmBody, ... })`.** The handler, in order:
  1. Per-minute bucket.
  2. In-flight counters (increment, with `finally` decrement).
  3. Price lookup.
  4. Key lookup.
  5. Decode and fetch parts into `Buffer`s, checking sizes and media types (base64 strictly `^[A-Za-z0-9+/]*={0,2}$`).
  6. `budgets.check(ws, provider, estimateUsd(...), { jobId: callId })`.
  7. `module.call` with `AbortSignal.any([requestClosed, AbortSignal.timeout(deadline)])`, where `requestClosed` comes from `req.raw.on('close')` while the reply is not sent.
  8. Validate and retry as the spec says, within the same deadline.
  9. `recordLlm` once with the summed cost.
  10. `calls.add`.
  11. `release()` in `finally`.

  Defaults: `schemaName 'answer'`, `maxOutputTokens = price.defaultMaxOutput`, `cache false`, `fallback true`, `schemaValidation 'retry'`. `callId` is `l_` plus 22 base64url characters. The OpenAPI entry describes every field and the new codes.

- [ ] **Step 4: Run** `npx vitest run test/platform-svc-llm.test.ts test/platform-svc-facade.test.ts` and the typecheck. Expected: PASS.

- [ ] **Step 5: Commit**: `feat(svc): POST /llm, one synchronous call to a Gemini or Anthropic model`

### Task 8: `GET /usage` adds the LLM calls

**Files:**
- Modify: `packages/core/src/platform/svc/routes-creatives.ts:190-210, 327-365` (`usageQuery`, `usageOut`, the handler)
- Test: `packages/core/test/platform-svc-llm.test.ts`

**Interfaces:**
- Consumes: Task 7's `LlmCalls.groups`.
- Produces:
  - `usageQuery` gains `groupBy?: string`. It is a comma list, each item one of `provider`, `model`, or a tag key matching the tag key pattern.
  - The answer gains `llm: { totalUsd, calls, groups: [{ tags: Record<string,string>, provider?, model?, calls, inputTokens, outputTokens, costUsd }] }`.
  - Top-level `totalUsd` and `byJob` are unchanged (jobs only).
  - `projectId` and `creativeId` do not filter `llm`.

- [ ] **Step 1: Write the failing test**, `it('/usage groups the LLM calls by tags, provider and model')`:
  - Seed three calls: (`module=IMAGING_SESSION, site=s1`, gemini-3.5-flash, $0.01), (same, $0.02), (`module=SOCIAL_CONTENT, site=s1`, claude-opus-5-5, $0.30).
  - `?groupBy=module,model` gives two groups, with `calls` 2 and 1 and `costUsd` 0.03 and 0.30. `llm.totalUsd` is 0.31.
  - `from`/`to` that exclude the third leave one group.
  - `groupBy=bad key` gives 400.
  - Another client's calls never appear.

- [ ] **Step 2: Run and see it fail.**

- [ ] **Step 3: Implement.** Group in SQL with `json_extract(tags_json, '$.<key>')` for tag keys (validated by the pattern before being placed in the query) and the plain columns for `provider` and `model`.

- [ ] **Step 4: Run** the test file. Expected: PASS.

- [ ] **Step 5: Commit**: `feat(svc): /usage reports the LLM calls grouped by tags, provider and model`

### Task 9: Nothing kept, proven; docs

**Files:**
- Create: `packages/core/test/platform-svc-llm-nothing-kept.test.ts`
- Modify:
  - `docs/service-api.md` (a `/llm` section, the error table, limits, idempotency)
  - `docs/decisions-log.md` (one entry)
  - `docs/providers.md` (Gemini and Anthropic keys)
  - `docs/self-hosting.md` and `docs/self-hosting.it.md` (the `SVC_LLM_*` variables; the reverse proxy needs a 32 MB body and 300 s)

**Interfaces:** none.

- [ ] **Step 1: Write the test** `it('keeps no prompt, attachment or answer anywhere')`.
  - Use a real temp data dir and a real platform DB file. Capture `console.error`, `console.log` and `process.stderr.write`, and the facade's `logError` sink.
  - Run calls whose system, messages, picture bytes, url (`https://example.test/MARKER-U.png`, served by the fake fetch) and module answer all carry distinct markers `MARKER-S`, `MARKER-M`, `MARKER-P`, `MARKER-U`, `MARKER-A`:
    - one success;
    - one schema mismatch twice (502);
    - one module throwing a ProviderError whose message contains `MARKER-E`;
    - one module throwing a plain `Error('MARKER-X')` (500).
  - Then assert:
    - no marker in the captured output;
    - no marker in the bytes of every file under the data dir, including the SQLite file and WAL, after `VACUUM`;
    - the 502 answer body itself may echo `MARKER-E` (it goes to the client), but the log must not.

- [ ] **Step 2: Run it.** Expected: PASS. If anything leaks, fix the leak in the owning code; do not weaken the test.

- [ ] **Step 3: Write the docs.**
  - `service-api.md` gets the body and answer of `/llm`, the limits table, the new codes, the "a retry is a new call and costs again" rule, and the tag rules.
  - The decisions-log entry has the next number after 2274.

- [ ] **Step 4: Run** the full suite and the typecheck.
  - Run: `cd packages/core && npx vitest run`, then `npm run typecheck` from the root.
  - Expected: all pass. Note any known flaky test by name if it fails once, and re-run.

- [ ] **Step 5: Commit**: `test(svc): /llm keeps nothing; docs for the LLM call`
