# Service API `/llm`, delivery 2: web search, OpenAI, audio (design)

Draft of 2026-12-30, written for the user's approval. It extends `2026-12-29-service-api-llm-design.md` (delivery 1 is
live and verified with one real call per model).

## Why

The user wants every AI call of Trion to pass through Motion Studio. After delivery 1, three of Trion's uses still go
straight to the providers:

- **Competitors** (`src/server/social/competitors.ts`): Claude Opus 5.5 with web search, 10 searches to find a site's
  competitors (localized to the site's country and city), 4 to re-read one. Trion uses the answer's text and its
  sources (url, title, page age).
- **AI visibility** (`src/server/social/aiVisibility.ts`): OpenAI's Responses API with web search, model `chat-latest`,
  the bare question with no instructions (to see what ChatGPT answers), localized to the country. Trion uses the text
  and the sources. It is OpenAI's only use at Trion.
- **Audio transcription**, Gemini, two uses on the same engine (`createGeminiTranscriptionClient`):
  - AI Listening: a visit recorded in the browser, `audio/webm` with Opus at 32 kbit/s, in segments of 20-25 minutes
    (5-7 MB), up to 7 segments. A background worker sends one segment per call and waits up to 8 minutes.
  - The doctor's spoken answer in the reinforced consent (ME-D9): one file, at most 10 MB.

  Both ask for a JSON schema (utterances with speaker, text, start, end), no reasoning, and record the audio tokens for
  the cost.

Phone calls are not in scope: Audin transcribes them, and Trion only reads Audin's result.

## Decisions already taken

- By the user (2026-12-30): calls that carry audio may last up to 10 minutes instead of 5, so the audio stays in the
  synchronous `/llm`. Delivery 3 (asynchronous long audio) is dropped unless a new need appears.
- By Trion (2026-12-30): one synchronous call per segment is fine; `audio/webm` with Opus must be accepted as it is,
  with no conversion on their side; on audio they want the schema with its field order, `reasoning: 'none'` and
  `usage.inputByModality.audio`.

## Goals

- `tools: [{ type: 'web_search', ... }]` on `anthropic` and `openai`, with the search fees in `costUsd`.
- `provider: 'openai'`: text through the Responses API, with the workspace's existing `openai` key.
- `Part { type: 'audio' }` on `gemini`, up to 20 MB of audio in one call, with a 10-minute deadline for such calls.
- The answer carries the sources found by web search and the number of searches.
- Nothing kept, as in delivery 1: search results, sources, audio and transcripts live in memory for the call only.

## Non-goals

- Other provider tools: web fetch, code execution, client-defined function tools.
- Web search on Gemini (Trion does not use it).
- Pictures, PDF and audio on OpenAI (Trion sends OpenAI text only). The price list marks them as not accepted, so they
  answer `400`.
- Audio on Anthropic (Claude takes no audio input).
- Audio by URL to a provider file API, asynchronous jobs, audio over 20 MB.
- Schema together with web search (Trion asks for JSON in the prompt and parses the text). The pair answers `400`.

## Approaches considered

For audio (the only real choice):

1. **A longer deadline for calls with audio (chosen by the user).** Trion keeps its background worker and calls `/llm`
   once per segment. Small change; a call holds one of the 16 server slots for up to 10 minutes, which is fine for
   Trion's one-segment-at-a-time worker.
2. **Keep 5 minutes.** Trion would have to cut segments to about 10 minutes. Rejected: a change on Trion's side for no
   gain.
3. **Asynchronous jobs now (delivery 3).** A job id and a webhook. Rejected: more work, and Trion's worker is already in
   the background.

For web search the design follows the providers' own tools (no server-side search of our own): the client names the
tool, the provider runs it.

## Design

### 1. Request

New optional field `tools` on `POST /api/svc/v1/llm`:

```
tools?: [                                    // at most 1 entry in delivery 2
  { type: 'web_search',
    maxUses?: number,                        // 1..20; Anthropic only (OpenAI has no such limit); default 5
    location?: { country?: string,           // ISO 3166-1 alpha-2
                 city?: string, region?: string,
                 timezone?: string }         // IANA id
  }
]
```

- `web_search` is accepted on `anthropic` and `openai`; on `gemini` it answers `400 tool-not-supported`.
- With `schema` it answers `400 tool-not-supported`.
- `location` is passed as the providers' `approximate` user location. Absent fields are left out, and a field a
  provider does not take is dropped for that provider (the builder maps them from each provider's docs).
- `temperature` and `reasoning` on a model that does not take them are dropped, as in delivery 1.

New part:

```
Part |= { type: 'audio', data: string, mediaType: string }   // base64
      | { type: 'audio', url: string, mediaType?: string }   // https, the same safe fetch as pictures and PDF
```

- Media types: `audio/webm`, `audio/ogg`, `audio/mpeg`, `audio/mp3`, `audio/wav`, `audio/aac`, `audio/flac`,
  `audio/mp4`. A parameter such as `;codecs=opus` is stripped before the check and sent without it. A URL's media type
  comes from the request, else from the response's `content-type`.
- Audio is accepted only where the price list says the model takes it (the Gemini models); elsewhere `400`.

### 2. Limits

- Audio: at most 20 MB per part and 20 MB of audio per call, counted after base64 decoding. The 32 MB body limit stays,
  and a 20 MB file as base64 (about 27 MB) fits.
- The 20 MB of attachments per call from delivery 1 stays, and audio counts in it: one call carries at most 20 MB of
  pictures, PDF and audio together (base64 of that fits the 32 MB body). Trion's largest audio is 10 MB. An audio URL
  is fetched with the same safe fetch, size cap (cut while downloading) and fetch timeout as pictures and PDF.
- The builder checks Gemini's current limit for inline data in one request. If it is lower than the request this makes
  (audio as base64 plus the rest), the audio cap is lowered to fit, but never under 12 MB (Trion's largest file is
  10 MB). The audio is sent inline; the Files API is not used.
- Deadline: 300 s as today; 600 s when the call has an audio part. Each provider attempt and the whole call (retries
  included) obey it. `SVC_LLM_AUDIO_DEADLINE_MS` overrides it, like the other limits.
- Reverse proxy: Caddy was read on 2026-12-30 and has no request timeout or size limit for Motion Studio; nothing to
  change. The platform's Fastify instance (`platform/app.ts`) sets no `requestTimeout` and relies on Fastify's default
  of 0; the builder sets it explicitly and adds a test in which a held call answers after more than 5 minutes of fake
  time is not cut by the server. Trion's HTTP client must wait at least 11 minutes on calls with audio (told to Trion).
- Slots: a call with audio holds one of the per-client 12 and server 16 slots, as any call. No separate limit.

### 3. Answer

New fields on `200`:

```
sources?: [ { url: string, title?: string, pageAge?: string } ]  // with web search: deduplicated by URL, in order of
                                                                 // first appearance; absent without web search
usage.webSearches?: number                                       // searches billed; absent without web search
```

- Anthropic: sources from `web_search_tool_result` blocks (url, title, page_age) and from text citations of type
  `web_search_result_location` (url, title). `cited_text` is not returned. Searches from
  `usage.server_tool_use.web_search_requests`, summed over the rounds.
- OpenAI: sources from `url_citation` annotations and from `web_search_call.action.sources` (requested with
  `include: ['web_search_call.action.sources']`). Searches: the `web_search_call` items whose action is a search.
- `text` with web search: the text blocks of the final answer, in order. On Anthropic that is all text blocks of all
  rounds, as Trion builds it today.
- `inputByModality.audio` comes from Gemini's prompt token details, as the other modalities do.
- A search call whose final text is empty answers `200` with `text: ''` and its `stopReason`, as delivery 1 does for an
  empty answer: the client decides.

### 4. Providers

- **Anthropic web search.**
  - Tool `web_search_20260318`, name `web_search`, `max_uses`, `user_location`. It is the version Trion uses today.
    Dynamic filtering (the default `allowed_callers`) stays on, as at Trion.
  - `pause_turn`: the server sends the paused assistant content back unchanged and calls again, at most 3 times
    (4 rounds), as Trion does. Still paused after that: `502 provider-error` with `reason: 'search-unfinished'`.
  - A round that fails (network, `429`, `5xx`) ends the call with that error; there is no restart from round 1. The
    call's deadline (300 s, or 600 s with audio) covers all rounds.
  - Paid but failed: the rounds already answered are billed as delivery 1 bills a failed-but-billed call: one call row
    with their tokens and searches and an error status, the cost in the usage ledger and in `/usage` `costUsd`. The
    error body carries no text and no sources.
  - The fallback beta and `output_config.effort` work as in delivery 1.
  - The rounds and their usage are added up for the answer and the cost.
- **OpenAI.**
  - `POST https://api.openai.com/v1/responses`, the key in the `Authorization` header, `store: false` on every call.
  - `input`: the messages as `{ role, content: [{ type: 'input_text' | 'output_text', text }] }`; `system` goes as
    `instructions`. A single user message with no system is sent as in Trion's code (`input` as a plain string is the
    same request).
  - Web search: `tools: [{ type: 'web_search', user_location }]`, `tool_choice: 'auto'`,
    `include: ['web_search_call.action.sources']`.
  - `maxOutputTokens` → `max_output_tokens`; `reasoning` → `reasoning.effort` where the model accepts it; `temperature`
    where it accepts it.
  - Text from the `output_text` parts of the `message` items; `stopReason` from `status` and
    `incomplete_details.reason` (`max_output_tokens` → `max-tokens`, `content_filter` → `refusal`).
  - Usage: `input_tokens`, `input_tokens_details.cached_tokens`, `output_tokens`,
    `output_tokens_details.reasoning_tokens` (already inside `output_tokens`, so not billed twice).
  - Schema (without web search, since the pair is refused): `text.format` `json_schema`, as sketched in delivery 1:
    strict when the schema allows it, else non-strict, with the server's validation in both cases.
- **Gemini audio.** An `inlineData` part with the media type, in the order the client sent the parts. Everything else as
  in delivery 1 (schema with `propertyOrdering`, `reasoning: 'none'`).

### 5. Prices and cost

- Price list additions, figures from the providers' official pages on the day, with date and source next to each:
  - per-search fees, as a field of each model's price entry (`searchFeePerK`, USD per 1,000 searches): Anthropic web
    search ($10 per 1,000 on 2026-12-30, every model and tool version); OpenAI web search per tool call, per model as
    OpenAI lists it;
  - audio input prices for the Gemini models that list a separate audio rate (they are billed per audio token at a
    rate different from text);
  - OpenAI: `chat-latest` (Trion's model) and the current OpenAI flagship and mini text models that take web search,
    at their token prices, each with whether it takes `reasoning` and `temperature`. If `chat-latest` answers with
    another model id, the delivery 1 rule applies: priced by the reported id when it is in the list, else by the
    requested one, and the row is flagged.
- Budget gate estimate (it only matters when a cap is set; OpenAI's cap is shared with images and voices): the delivery
  1 token estimate, × 4 on Anthropic search calls (up to 4 rounds re-read the results), plus `maxUses` searches at the
  fee on Anthropic and 10 searches on OpenAI, which has no per-call limit.
- `costUsd` = tokens at their modality prices + searches × the search fee. A search that the provider reports as
  failed is not billed and not counted (Anthropic's rule).
- A `pause_turn` round is part of the same call: its tokens and searches go into the one answer.
- OpenAI spend goes under the workspace's existing `openai` cap, shared with images and voices (one key), as decided in
  delivery 1.
- The `svc_llm_calls` row gets one more column, `web_searches` (integer, default 0), through migration 19. `/usage`
  groups add `webSearches`.

### 6. Errors

New codes:

- `400 tool-not-supported`: web search on Gemini, or with a schema.
- `400 part-not-supported`: a part the model does not take (audio on Anthropic or OpenAI, pictures on OpenAI).
- `400 invalid-request`: audio over its cap (the code delivery 1 uses for sizes, with the audio limit in the message).
- `502 provider-error` with `reason: 'search-unfinished'` at the top of `error` (next to `code`, as delivery 1 puts
  its extras) when the search turn is still paused after 4 rounds.
- `504 timeout` uses the 600 s deadline for calls with audio.

### 7. Nothing kept

- Search results, sources, citations and audio are request content: they are never logged, audited, stored or written
  in error reports. Only the number of searches is stored.
- The no-content test of delivery 1 grows: a marker in the audio bytes' file name and URL, in the search location, in
  the provider's sources and in a paused round; none may reach the logs, the DB or the data folder.

### 8. Tests (main cases)

- Anthropic: web search body (tool version, `max_uses`, `user_location`), `pause_turn` loop with summed usage and
  sources, the 4-round cut, sources deduplicated, search fees in the cost.
- OpenAI: the request (store false, include, instructions, input shapes), the answer (text, sources, searches, stop
  reasons, usage), schema strict and non-strict.
- Gemini audio: inline part with `audio/webm` (codecs parameter stripped), the audio modality in usage and cost.
- Route: the 600 s deadline only with audio, the audio caps, the `400` codes, `/usage` with `webSearches`.
- Live check after deploy: one web search call on Claude Opus 5.5 and on OpenAI `chat-latest`, and one transcription
  of a short `audio/webm` Opus file on `gemini-3.6-flash` with the utterances schema.

## My calls (the user can change any)

- One tool entry per call, web search only.
- `maxUses` default 5 when the client leaves it out (Trion always sends it).
- No schema with web search.
- Three `pause_turn` continuations, as Trion does today.
- OpenAI takes text only in this delivery.
- Audio by URL is allowed (same safe fetch as pictures), although Trion sends base64.
- No new budget scope: OpenAI shares the `openai` cap, Gemini and Anthropic stay without a cap.

## Left to the builder

- Exact request and response shapes from each provider's current documentation.
- Gemini's inline-data limit and the audio prices, from the docs on the day.
- The exact OpenAI model ids at launch, from OpenAI's model and price pages.
