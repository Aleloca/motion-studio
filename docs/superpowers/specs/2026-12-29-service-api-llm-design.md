# Service API, Phase 2 extended: one way in for every AI call of a client (design, delivery 1)

Draft of 2026-12-29, written for the user's approval. It extends `2026-12-23-service-api-design.md` (Phase 1 is live).

## Why

The user wants every AI call of Trion to pass through Motion Studio, so that Trion no longer calls any provider
directly. Trion has 17 AI functions:

- A: pictures and PDF to JSON;
- B: audio transcription;
- C: text only, including multi-turn builders and web search.

The approved Phase 2 had only `POST /analyze` (pictures, video, PDF to JSON). This design replaces it with one generic
call to a model. `/analyze` becomes a special case of it and is not built separately.

The user approved the extended scope on 2026-12-29, with this order of deliveries:

1. `/llm` synchronous, with Gemini, Anthropic and OpenAI: text, pictures, PDF, JSON schema, tags and usage.
2. Provider tools (web search) and short audio.
3. Async jobs for long audio.
4. Generation without a project (the old §9), if still needed.

This document designs delivery 1 in full and sketches 2 and 3, so that delivery 1 does not close doors on them.

Trion's answers (2026-12-29):

- no streaming;
- tags `module` (the Trion AI module, for example `IMAGING_SESSION`, `SOCIAL_CONTENT`) and `site` (the clinic site's
  id);
- the provider keys are Trion's own, entered by the user in the app once delivery 1 is live;
- one adapter per function on Trion's side, behind a per-function switch;
- they start with the photo analyses.

## Goals (delivery 1)

- `POST /api/svc/v1/llm`, synchronous:
  - providers and models: `gemini` or `anthropic`, with an exact model id (`openai` comes with delivery 2, when its
    only use at Trion needs web search);
  - a multi-turn conversation with an optional system text;
  - attachments: pictures and PDF;
  - an optional JSON Schema for the answer;
  - tags;
  - the answer carries tokens and cost in USD.
- Nothing kept. Prompts, attachments and answers live in memory for the call only. They never appear in logs, the
  audit, the usage ledger, error reports or idempotency storage.
- Keys: Gemini and Anthropic (an API key, not a Claude subscription account) join the workspace's key vault, its key
  check and its usage. OpenAI's existing key will be reused for text in delivery 2.
- Separate limits for `/llm`, independent from the 60 requests a minute and 4 jobs of the graphics flow.
- Per-call cost with tags. `GET /usage` adds the calls, grouped by tags, provider and model.

## Non-goals (delivery 1)

- Streaming (Trion does not use it).
- Provider tools such as web search (delivery 2).
- Audio input (deliveries 2 and 3).
- Async LLM jobs (delivery 3).
- Embeddings, fine-tuning, batch APIs.
- Server-side resizing of pictures. The core has no image library, and Trion sizes its pictures today. It can come
  later with `sharp` if needed.
- Keeping a conversation on the server. The client sends the whole history every turn.
- New budget scopes per provider in the app for Gemini and Anthropic. The workspace's total cap still applies; the user
  chose no cap for now.
- Generation without a project (§9 of the old design).

## Anti-goals

- **Prompts or answers written anywhere.** This includes logs (request logging, error stacks, provider error bodies) and
  idempotency storage. Trion sends clinical data: a single leak in a log is a failure even if everything else works.
- **A model whose cost is unknown.** Every call has a price, or it is refused before calling the provider.
- **The graphics flow slowed by LLM traffic.** The limits are separate, and LLM calls never take a job slot.

## Approaches considered

1. **A generic endpoint (chosen).** The client names the provider and the model and sends messages in one neutral shape.
   The server translates to each provider's API.
   - One adapter on Trion's side per group, and new models with no new route.
   - It costs a translation layer per provider.
2. **A raw pass-through.** The client sends each provider's native body and the server forwards it with the key.
   - Least work, and every provider feature for free.
   - But the server cannot check sizes, price the call reliably, enforce the no-tools rule, or validate the schema; and
     Trion's code stays tied to three APIs.
   - Rejected.
3. **Task endpoints (`/analyze`, `/transcribe`, `/extract`, ...).** Rejected: 17 functions do not fit a handful of
   shapes, and every new use would need a new route.

## Design

### 1. The route

`POST /api/svc/v1/llm`, with the client's `mss_` key, as every service route.

Body (zod-validated):

```
{
  provider: 'gemini' | 'anthropic' | 'openai',
  model: string,                       // exact provider id, must be in the price list (§4)
  system?: string,
  messages: [                          // 1..200, alternating as the provider requires; the last one is 'user'
    { role: 'user' | 'assistant',
      content: string | Part[] }
  ],
  schema?: object,                     // JSON Schema of the answer (an object at the root)
  schemaName?: string,                 // [A-Za-z0-9_-]{1,64}, default 'answer'
  maxOutputTokens?: number,            // 1..64000, default: the model's entry in the price list
  temperature?: number,                // 0..2, passed when the model accepts it
  schemaValidation?: 'retry' | 'none', // default 'retry' (see below)
  reasoning?: 'none' | 'low' | 'medium' | 'high', // mapped per provider (§3); omitted: the provider's default
  cache?: boolean,                     // Anthropic prompt caching; default false
  fallback?: boolean,                  // Anthropic server-side fallback on overload; default true
  tags?: { [key: string]: string },    // at most 4; key [a-z][a-z0-9_]{0,31}, value [A-Za-z0-9_.:-]{1,64}
}

Part =
  | { type: 'text', text: string }
  | { type: 'image', url: string }                         // https, fetched with the safe fetch
  | { type: 'image', data: string, mediaType: 'image/jpeg'|'image/png'|'image/webp'|'image/gif' }
  | { type: 'pdf', url: string }
  | { type: 'pdf', data: string }                          // base64
```

Answer `200`:

```
{
  text: string,                 // the model's text answer (with schema: the JSON as text)
  json?: object,                // with schema: the parsed answer (validated with 'retry'; whenever it parses with 'none')
  schemaErrors?: [...],         // with schema: what did not match (paths and rules only, never values)
  stopReason: 'end' | 'max-tokens' | 'refusal' | 'other',
  providerStopReason: string,   // the provider's raw value (STOP, SAFETY, RECITATION, end_turn, ...)
  provider, model,              // model: the id the provider reports
  usage: {
    inputTokens, outputTokens, cachedInputTokens, reasoningTokens,
    inputByModality: { text, image, audio, document }   // when the provider reports it, else absent
  },
  costUsd: number,
  tags: { ... },                // echoed
  callId: string,               // 'l_...', the id in /usage and in support questions
  durationMs: number
}
```

- **Schema.** The client sends a real JSON Schema. The server passes it to the provider's structured output feature
  (§3), keeping the order of `properties`: clients rely on the model writing its reasoning field before the value.
  It then validates the answer with its own JSON Schema validator.
  - `schemaValidation: 'retry'` (default): on a mismatch the server retries once with the same request; the cost of
    both attempts is charged and reported. A second mismatch answers `502 provider-error`, with the validation errors
    (paths and rules only, never the values) in `details.schemaErrors`.
  - `schemaValidation: 'none'`: no retry. The answer is `200` with `text`, `json` when it parses, and `schemaErrors`
    when it does not match. The client keeps the raw output and decides itself whether to try again.
- **Stop reasons.** A `max-tokens` answer is never retried and is never an error, whatever `schemaValidation` says. It
  comes back `200` as it is, with `schemaErrors` when a schema was given. `refusal` is also an answer `200`, not an
  error: the client decides what to do.
- **Idempotency.** `Idempotency-Key` is refused on `/llm` with `400 invalid-request`, because storing the answer would
  keep content. A retry is a new call and is charged again; Trion's adapter must not retry blindly on timeouts.
- **Errors**, new codes in bold:
  - `400 invalid-request`: a field, size or count is wrong, or a `url` part is refused (not https, a private address,
    too big, unreachable).
  - `413 invalid-request`: the body is over 32 MB, as the existing handler already answers.
  - **`400 model-not-priced`**: the model is not in the price list; the message lists the priced ids of that provider.
  - **`409 provider-not-configured`**: the workspace has no key for that provider.
  - `409 budget-exceeded`.
  - `429 rate-limited`: Motion Studio's own limit, or the provider's 429. The provider's `retry-after` is carried
    through, and the message says which.
  - `502 provider-error`: the provider refused or failed, or the schema mismatched twice. The provider's status
    goes in `details.providerStatus`. The provider's message is passed through only after redaction (key) and a 500
    character cut, in English. It is never logged.
    - A provider 401 or 403 on the workspace key is also `502 provider-error`, never `401 unauthorized`, which would read
      as the client's own `mss_` key.
  - **`504 timeout`**: the call took over the deadline (§5).
  - `500 internal`.

  The idempotency storage rules of the existing table do not apply: nothing on `/llm` is stored.

### 2. Nothing kept: where content could leak, and the rule for each

- **Request logging.** Fastify runs with `logger: false` (`platform/app.ts:336`), so there is no request log. The real
  path to a log is `logError`, which is `console.error(err)` with the whole object and its cause chain (`main.ts:389`).
  The service API's error handler sends every `internal` error there (`svc/facade.ts:162`).
- **Error objects.**
  - On the service API, `logError` is replaced by a sanitized logger. It writes the error code, class and stack only:
    never the message of a provider error, never `cause`, never bodies.
  - `toSvcError` (`svc/errors.ts`) maps `ProviderError` to `502 provider-error`. Today an unmapped `ProviderError`
    becomes `500 internal` and goes to `console.error` with the provider's text, which may echo the prompt.
  - Provider adapters throw `ProviderError` with a status and a cleaned message, never the request or the response
    body.
- **Test.** A marker string must never reach the log, with stderr and `logError` captured, for success and for every
  error path.
- **Audit and usage.** One row per call, metadata only (§6).
- **Downloads of `url` parts.** These are fetched into memory with the safe fetch and never written to disk.
- **Crash reports and heap dumps.** None are configured; the design adds none.

### 3. Providers

Each provider is one module in `packages/core/src/providers/llm/`, all with the same interface:
`call(req: LlmRequest, key: string, signal: AbortSignal) => Promise<LlmResult>`.

- **Gemini.** `generateContent` on the Gemini API with the workspace's `gemini` key.
  - Pictures and PDF go as inline data.
  - Schema: `responseMimeType: application/json` with `responseJsonSchema` (the JSON Schema as sent). If a model
    accepts only `responseSchema`, a faithful conversion with `propertyOrdering` set to the order of `properties`.
  - `reasoning: 'none'` maps to a thinking budget of 0. The other values map to the thinking level or budget the model
    accepts.
- **Anthropic.** The Messages API with the workspace's `anthropic` key (`x-api-key`).
  - Pictures go as `image` blocks and PDF as `document` blocks.
  - Schema: the API's structured output (`output_config.format` with type `json_schema`), as Trion uses today. No
    tool-use emulation.
  - `reasoning: 'none'` sends no thinking or effort setting. `low` and `medium` map to `output_config.effort`; `high`
    to the model's high effort.
  - `fallback` (default true): the server-side fallback beta with `fallbacks: "default"`, as Trion uses today
    (`server-side-fallback-2026-07-01`). The answer's `model` then reports the model that actually answered, and the
    price is that model's. The builder checks the beta in Anthropic's docs; if the fallback model is not in the price
    list, the call still answers but the cost uses the requested model's prices and the row is flagged.
  - `cache` (default false): the server marks the system text and the conversation so far for prompt caching. It is
    off by default because single-turn calls with long system texts would pay the cache write and never read it.
  - The call is made without streaming. If a long answer needs streaming as transport (the API requires it above some
    output size), the server streams internally and returns the final message.
- **OpenAI (delivery 2).** Trion's only OpenAI use needs web search, so the OpenAI module moves to delivery 2.
  `provider: 'openai'` is accepted by the schema from delivery 1 but answers `400 model-not-priced` until then.
  The design of the module:
  - The Responses API with the existing `openai` key.
  - Pictures go as `input_image` and PDF as `input_file`.
  - Schema: `text.format` with type `json_schema` and `strict`. Strict mode demands every property to be required and
    `additionalProperties: false`. The server does not rewrite the client's schema. A schema strict mode rejects is
    sent non-strict, with the server's own validation still applied.
  - `reasoning` maps to `reasoning.effort` on reasoning models (`none` where the model accepts it, else omitted).
  - `store: false` on every call.

The builder reads each provider's current API documentation and uses the request shapes it gives. No provider SDK is
added.

- **HTTP for these calls.** The existing `http.ts` `send` is not enough as it is:
  - its deadline is 120 s;
  - an abort becomes `502 unreachable`;
  - a 429 drops `retry-after` (`http.ts:64-75`);
  - its text is cut at 300 characters and localized with `t()` (`http.ts:86`).

  The LLM modules use either an extended `send` or their own small helper. It has a 300 s signal, `504 timeout` on the
  deadline, reads `retry-after`, and gives English text redacted to 500 characters.
- **Gemini key.** It is sent in the `x-goog-api-key` header, never in the URL.

### 4. Prices

- A price list in code, `packages/core/src/providers/llm/prices.ts`. Per model id, it holds the input, cached input
  and output prices in USD per million tokens, any long-context tier, the default `maxOutputTokens`, and which
  features the model accepts (pictures, PDF, schema, temperature, reasoning).
- Delivery 1 prices the models Trion uses: `gemini-3.1-pro-preview`, `gemini-3.5-flash` and `claude-opus-5-5`. It also
  prices the models Anthropic's fallback can answer with, and each provider's current cheaper sibling. OpenAI's text
  models come with delivery 2: Trion's only OpenAI use needs web search. The builder takes the figures from the providers' official price pages on the day, and
  writes the date and source next to each entry.
- `costUsd` is computed from the usage the provider reports. Reasoning tokens are billed as output.
- **Budget gate.** Before the call, the server reserves an upper bound: the input size estimated from the text length
  and attachment count, plus `maxOutputTokens`, at the model's prices. It settles to the real cost afterwards, as
  paid services do today. With no cap set (the current choice) the gate never refuses.

### 5. Limits

Per client, separate from the graphics flow:

| What | Limit |
|---|---|
| `/llm` requests | 600 a minute |
| `/llm` calls in flight | 12 (the 13th answers `429` at once, no queue) |
| `/llm` calls in flight, whole server | 16 |
| Body | 32 MB |
| Attachments | 20 parts in all, decoded sizes: picture 10 MB each, PDF 20 MB each, 20 MB in all |
| Messages | 200, text 1,000,000 characters in all |
| Deadline | 300 s per call, retry of a schema mismatch included |

- How it is wired:
  - `SvcRouteDef` gains `bodyLimit`, `rateLimit` and `idempotency: false`.
  - The facade's `onRequest` limiter (`facade.ts:173`) skips routes with their own limit.
  - `/llm` has its own per-minute limiter plus in-flight counters per client and per server.
  - The OpenAPI entry of `/llm` does not list `Idempotency-Key`.
- The numbers live in one config object and can be raised by environment variables
  (`SVC_LLM_RPM`, `SVC_LLM_CONCURRENT`, `SVC_LLM_SERVER_CONCURRENT`) without a release.
- The existing 60 a minute keeps applying to every other route and no longer counts `/llm`.
- The 20 MB total keeps every provider's inline limit. Larger files wait for the provider file APIs, which are not in
  delivery 1.
- The reverse proxy in front of the server must allow a 32 MB body and a 300 s answer. If Caddy needs a change for
  that, it is announced and needs the user's yes, and Caddy is reloaded, never restarted.

### 6. Usage and tags

- New table `svc_llm_calls`:
  - `id` (the `callId`), `client_id`, `workspace_id`, `provider`, `model`;
  - `input_tokens`, `cached_input_tokens`, `output_tokens`, `cost_usd`;
  - `tags_json`, `status` (`ok` | error code), `duration_ms`, `at`.
  - No content columns.
- Each call also records its cost in `workspace_usage` (`kind 'llm'`, the provider), so the workspace's usage screens and
  budgets see it.
- A schema migration (v18) rebuilds `workspace_secrets` and `workspace_usage` with `gemini` and `anthropic` in their
  provider CHECK lists, as v16 did.
- Budgets:
  - `Budgets.spent()` counts `gemini` and `anthropic` in `total` (today it adds only openai, elevenlabs and higgsfield,
    `budgets.ts:74-77`).
  - `capOf` gives them no cap; today an unknown provider falls to Higgsfield's cap.
  - The shared schemas (`PaidProvider`, the paid service list, `usageKindSchema` with `llm`, `BudgetSpent`) gain them.
  - The workspace's Budget screen shows Gemini and Anthropic as their own spending lines, with no cap field.
  - OpenAI text calls go under the existing `openai` cap, shared with images and voices, because it is one key.
- `GET /usage` keeps its current answer and adds `llm`:

  ```
  llm: { totalUsd, calls, groups: [{ tags, provider, model, calls, inputTokens, outputTokens, costUsd }] }
  ```

  - New query `groupBy`, a comma list of `module`, `site`, `provider`, `model` (any tag key is allowed).
  - `from` and `to` apply to calls as to jobs.
- Call rows go when the workspace is deleted (`ON DELETE CASCADE`, like the other service tables). Clients are only
  revoked today, never deleted, so the rows of a revoked client stay with the usage. They hold no personal data, since
  tags are ids and module names; the tag pattern forbids spaces and free text.
- Each paid call also writes the existing `service.call` audit row (metadata only). At 600 calls a minute that is a lot
  of rows: the builder checks that the audit's existing pruning covers it, or records one audit row per call only on
  errors.

### 7. Keys in the app

- `gemini` and `anthropic` join `PROVIDER_IDS` (`shared/permissions.ts:4`), `KEY_CAPABILITIES`, the key check's
  `plan()`, the vault, the key screen in workspace Settings (Italian and English) and
  the key check:
  - Gemini: list models with the key;
  - Anthropic: the models list endpoint.
- Labels: "Gemini (Google AI Studio)" and "Anthropic API (a key, not a Claude account)". The screen says that this key is
  used only by the platforms' API, not by the agent.
- Environment fallback names, from `PROVIDER_ENV` (`secrets/vault.ts:5`):
  - Gemini uses `GEMINI_API_KEY`.
  - Anthropic gets **no** environment fallback (make the map partial). `ANTHROPIC_API_KEY` is what the agent's Claude
    API-key accounts use (`claude-accounts.ts:43`, `agent/run-hooks.ts:104`), and Claude credentials never come from
    the environment.
- The user enters Trion's keys into «Trion Gestionale». The OpenAI key already there stays unless the user replaces it.

### 8. Tests

- Simulated providers on a local HTTP server, one per provider. They check the outgoing shape for text, pictures, PDF,
  schema and reasoning, and answer canned usage.
- Cost per provider from canned usage, including cached tokens and the schema retry.
- Errors:
  - a model with no price;
  - no key;
  - provider 429 with a retry-after;
  - provider 500;
  - provider timeout (504);
  - two schema mismatches;
  - oversize body and parts;
  - an `Idempotency-Key` sent.
- Limits: the 13th concurrent call, the per-minute bucket independent from the 60 a minute.
- No content anywhere: a marker string in system, messages, a picture's URL and the provider's error body, checked
  against the captured log stream, the platform DB file and the data dir after success and after each error.
- `/usage` grouping and dates, and purge of a client's call rows.
- OpenAPI lists `/llm` and the new codes.

## Later deliveries (sketch only)

- **2. Tools and short audio.**
  - `tools: [{ type: 'web_search', maxUses? }]` on Anthropic and OpenAI, from an allow-list. The search fees go in the
    price list and in `costUsd`.
  - `Part { type: 'audio', data | url, mediaType }` on Gemini (and OpenAI's audio-capable models) up to the inline limit.
  - The «name on the AIs» function becomes two parallel calls on Trion's side.
  - Trion's needs, from its review:
    - Claude web search with `max_uses` (4 or 10) and `user_location` (city, timezone Europe/Rome);
    - the server handles `pause_turn` itself until the turn ends;
    - the answer carries sources and citations (url, title) and the number of searches, for the cost;
    - OpenAI Responses with the `web_search` tool, `include: ['web_search_call.action.sources']` and `store: false`.
- **3. Long audio.**
  - `async: true` on `/llm` answers a `jobId`; the result arrives in the webhook and in `GET /jobs/:j`.
  - Audio comes by `url` and is uploaded to the provider's file API, then deleted there right after.
  - Nothing is kept: the job's result is held in memory until the webhook is delivered or 1 hour passes. After that,
    `GET /jobs/:j` answers the metadata only. Delivery 3 designs this in detail.
  - These jobs count in a separate limit, not the graphics' 4.

## My calls (the user can change any)

- One generic `/llm`, and no `/analyze`.
- No idempotency on `/llm`.
- A model must be in the price list.
- Limits 600 a minute, 12 in flight per client, 16 on the server, 300 s, 32 MB.
- No new per-provider budget scopes in the app.
- Anthropic prompt caching off by default, and the server-side fallback on by default (both asked by Trion).
- `schemaValidation` with `retry` as default; a cut answer is never retried.
- `/usage` groups the LLM calls, with no per-call list.
- Call rows kept with the usage (no expiry), with no content.
- Gemini and Anthropic shown as their own lines in the Budget screen, with no cap. OpenAI text shares the `openai` cap.
- No environment fallback for the Anthropic key.
- In production, the reverse proxy must take 32 MB and 300 s. If Caddy needs a change for that, I ask the user before
  the deploy.

## Left to the builder

- Exact request shapes and field names per provider, taken from their current docs.
- The JSON Schema validator. None is installed: add a small maintained one (`@cfworker/json-schema` or `ajv`).
- Whether to extend `http.ts` or write a separate helper for LLM calls.
- The OpenAPI wording.
