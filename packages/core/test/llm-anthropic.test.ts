import { describe, expect, it } from 'vitest';
import { ProviderError } from '../src/providers/http.ts';
import { makeAnthropic, STREAM_ABOVE_MAX_TOKENS } from '../src/providers/llm/anthropic.ts';
import { costOf, priceOf } from '../src/providers/llm/prices.ts';
import { LlmPaidError, type LlmRequest } from '../src/providers/llm/types.ts';

const KEY = 'sk-ant-api03-secret-key-123';

interface Sent { url: string; headers: Record<string, string>; body: any }

/** Answers each call with the next item of `answers` (the last one repeats): JSON, or an SSE text with `sse`. */
function fakeFetch(...answers: { status?: number; json?: unknown; sse?: string; headers?: Record<string, string> }[]) {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    const a = answers[Math.min(sent.length - 1, answers.length - 1)]!;
    if (a.sse !== undefined) return new Response(a.sse, { status: a.status ?? 200, headers: { 'content-type': 'text/event-stream' } });
    return new Response(JSON.stringify(a.json), { status: a.status ?? 200, headers: { 'content-type': 'application/json', ...a.headers } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}

const message = (over: Record<string, unknown> = {}) => ({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
  content: [{ type: 'text', text: 'hello' }],
  stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  ...over,
});

const req = (over: Partial<LlmRequest> = {}): LlmRequest => ({
  model: 'claude-opus-5-5',
  messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
  schemaName: 'answer', maxOutputTokens: 1000, cache: false, fallback: true,
  ...over,
});

const signal = () => new AbortController().signal;

const sse = (events: Record<string, unknown>[]) => events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');

describe('anthropic module', () => {
  it('sends system, turns, image and document blocks', async () => {
    const f = fakeFetch({ json: message() });
    const png = Buffer.from('png-bytes');
    const pdf = Buffer.from('%PDF-1.7');
    await makeAnthropic({ fetch: f.fetch }).call(req({
      system: 'Be brief.',
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'Look' }, { type: 'image', bytes: png, mediaType: 'image/png' }, { type: 'pdf', bytes: pdf }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'Seen.' }] },
        { role: 'user', parts: [{ type: 'text', text: 'And?' }] },
      ],
    }), KEY, signal());
    const s = f.sent[0]!;
    expect(s.url).toBe('https://api.anthropic.com/v1/messages');
    expect(s.headers['x-api-key']).toBe(KEY);
    expect(s.headers['anthropic-version']).toBe('2023-06-01');
    expect(s.body.model).toBe('claude-opus-5-5');
    expect(s.body.max_tokens).toBe(1000);
    expect(s.body.system).toEqual([{ type: 'text', text: 'Be brief.' }]);
    expect(s.body.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(s.body.messages[0].content).toEqual([
      { type: 'text', text: 'Look' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf.toString('base64') } },
    ]);
    expect(s.body.stream).toBeUndefined();
    expect(s.body.temperature).toBeUndefined();
    expect(s.body.tools).toBeUndefined();
  });

  it('closes every object of the schema with additionalProperties false, as structured outputs require (live check 2026-12-30)', async () => {
    const f = fakeFetch({ json: message() });
    const schema = {
      type: 'object', required: ['ok'],
      properties: {
        ok: { type: 'boolean' },
        list: { type: 'array', items: { type: 'object', properties: { x: { type: 'string' } } } },
        either: { anyOf: [{ type: 'object', properties: { y: { type: 'number' } } }, { type: 'null' }] },
        free: { type: 'object', additionalProperties: true },
      },
      $defs: { d: { type: 'object', properties: { z: { type: 'string' } } } },
    };
    const before = JSON.stringify(schema);
    await makeAnthropic({ fetch: f.fetch }).call(req({ schema }), KEY, signal());
    const s = f.sent[0]!.body.output_config.format.schema;
    expect(s.additionalProperties).toBe(false);
    expect(s.properties.list.items.additionalProperties).toBe(false);
    expect(s.properties.either.anyOf[0].additionalProperties).toBe(false);
    expect(s.properties.either.anyOf[1]).toEqual({ type: 'null' });
    expect(s.properties.free.additionalProperties).toBe(true); // the client's own choice is kept
    expect(s.$defs.d.additionalProperties).toBe(false);
    expect(s.properties.ok).toEqual({ type: 'boolean' });
    expect(JSON.stringify(schema)).toBe(before); // the request's schema is not changed in place
  });

  it('sends the schema as output_config.format', async () => {
    const f = fakeFetch({ json: message() });
    const schema = {
      type: 'object',
      properties: {
        reasoning: { type: 'string' },
        a: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        b: { type: 'number' },
        c: { type: 'boolean' },
        value: { type: 'integer' },
      },
      required: ['reasoning', 'value'],
      additionalProperties: false,
    };
    await makeAnthropic({ fetch: f.fetch }).call(req({ schema }), KEY, signal());
    const b = f.sent[0]!.body;
    expect(b.output_config.format).toEqual({ type: 'json_schema', schema });
    expect(Object.keys(b.output_config.format.schema.properties)).toEqual(['reasoning', 'a', 'b', 'c', 'value']);
    expect(b.tools).toBeUndefined();
    expect(b.tool_choice).toBeUndefined();
  });

  it('maps reasoning', async () => {
    const f = fakeFetch({ json: message() });
    const a = makeAnthropic({ fetch: f.fetch });
    await a.call(req({ reasoning: 'none' }), KEY, signal());
    expect(f.sent[0]!.body.thinking).toBeUndefined();
    expect(f.sent[0]!.body.output_config).toBeUndefined();
    await a.call(req(), KEY, signal());
    expect(f.sent[1]!.body.output_config).toBeUndefined();
    for (const level of ['low', 'medium', 'high'] as const) {
      await a.call(req({ reasoning: level }), KEY, signal());
      const b = f.sent.at(-1)!.body;
      expect(b.output_config).toEqual({ effort: level });
      expect(b.thinking).toBeUndefined();
    }
  });

  it('turns fallback on by default and off on request', async () => {
    const f = fakeFetch({ json: message() });
    const a = makeAnthropic({ fetch: f.fetch });
    await a.call(req(), KEY, signal());
    expect(f.sent[0]!.headers['anthropic-beta']).toBe('server-side-fallback-2026-07-01');
    expect(f.sent[0]!.body.fallbacks).toBe('default');
    await a.call(req({ fallback: false }), KEY, signal());
    expect(f.sent[1]!.headers['anthropic-beta']).toBeUndefined();
    expect(f.sent[1]!.body.fallbacks).toBeUndefined();
    // A model without server-side fallback (Claude Haiku 5.5 has no fallback model) gets neither.
    await a.call(req({ model: 'claude-haiku-5-5' }), KEY, signal());
    expect(f.sent[2]!.headers['anthropic-beta']).toBeUndefined();
    expect(f.sent[2]!.body.fallbacks).toBeUndefined();
  });

  it('marks cache only with cache: true', async () => {
    const f = fakeFetch({ json: message() });
    const a = makeAnthropic({ fetch: f.fetch });
    const two = {
      system: 'Long system text.',
      messages: [
        { role: 'user' as const, parts: [{ type: 'text' as const, text: 'one' }] },
        { role: 'assistant' as const, parts: [{ type: 'text' as const, text: 'two' }] },
        { role: 'user' as const, parts: [{ type: 'pdf' as const, bytes: Buffer.from('%PDF') }, { type: 'text' as const, text: 'three' }] },
      ],
    };
    await a.call(req({ ...two, cache: false }), KEY, signal());
    expect(JSON.stringify(f.sent[0]!.body)).not.toContain('cache_control');
    await a.call(req({ ...two, cache: true }), KEY, signal());
    const b = f.sent[1]!.body;
    expect(b.system).toEqual([{ type: 'text', text: 'Long system text.', cache_control: { type: 'ephemeral' } }]);
    expect(b.messages[2].content[1]).toEqual({ type: 'text', text: 'three', cache_control: { type: 'ephemeral' } });
    expect(b.messages[2].content[0].cache_control).toBeUndefined();
    expect(JSON.stringify(b.messages.slice(0, 2))).not.toContain('cache_control');
    expect(b.cache_control).toBeUndefined();
  });

  it('reads usage, model and stop reason', async () => {
    const f = fakeFetch({ json: message({
      model: 'claude-sonnet-5-5', stop_reason: 'max_tokens',
      content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text: '{"a":' }, { type: 'text', text: '1}' }],
      usage: { input_tokens: 900, cache_read_input_tokens: 100, cache_creation_input_tokens: 50, output_tokens: 400 },
    }) });
    const r = await makeAnthropic({ fetch: f.fetch }).call(req({ model: 'claude-sonnet-5-5' }), KEY, signal());
    expect(r.model).toBe('claude-sonnet-5-5');
    expect(r.usage).toEqual({ inputTokens: 1050, cachedInputTokens: 100, cacheWriteTokens: 50, outputTokens: 400, reasoningTokens: 0 });
    expect(r.stopReason).toBe('max-tokens');
    expect(r.providerStopReason).toBe('max_tokens');
    expect(r.text).toBe('{"a":1}');

    for (const [raw, mapped] of [['refusal', 'refusal'], ['end_turn', 'end'], ['stop_sequence', 'end'], ['model_context_window_exceeded', 'max-tokens'], ['pause_turn', 'other']] as const) {
      const r2 = await makeAnthropic({ fetch: fakeFetch({ json: message({ stop_reason: raw }) }).fetch }).call(req(), KEY, signal());
      expect(r2.stopReason).toBe(mapped);
      expect(r2.providerStopReason).toBe(raw);
    }
  });

  it('reports the model that answered after a fallback, its text and usage, and the declined attempt apart', async () => {
    const f = fakeFetch({ json: message({
      model: 'claude-opus-5',
      content: [
        { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' }, trigger: { type: 'refusal', category: 'cyber' } },
        { type: 'text', text: 'answer' },
      ],
      usage: {
        input_tokens: 412, output_tokens: 264, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
        iterations: [
          { type: 'message', model: 'claude-opus-5-5', input_tokens: 535, output_tokens: 40, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 },
          { type: 'fallback_message', model: 'claude-opus-5', input_tokens: 412, output_tokens: 264, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        ],
      },
    }) });
    const r = await makeAnthropic({ fetch: f.fetch }).call(req(), KEY, signal());
    expect(r.model).toBe('claude-opus-5');
    expect(r.text).toBe('answer');
    expect(r.usage).toEqual({ inputTokens: 412, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 264, reasoningTokens: 0 });
    expect(r.otherAttempts).toEqual([
      { model: 'claude-opus-5-5', usage: { inputTokens: 550, cachedInputTokens: 10, cacheWriteTokens: 5, outputTokens: 40, reasoningTokens: 0 } },
    ]);
    // No fallback: no other attempts.
    const plain = await makeAnthropic({ fetch: fakeFetch({ json: message() }).fetch }).call(req(), KEY, signal());
    expect(plain.otherAttempts).toBeUndefined();
  });

  it('streams internally when the API demands it and returns the final message', async () => {
    const events = [
      { type: 'message_start', message: { ...message({ content: [], stop_reason: null }), usage: { input_tokens: 900, cache_read_input_tokens: 100, cache_creation_input_tokens: 50, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'ping' },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '{"a":' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '1}' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'max_tokens', stop_sequence: null }, usage: { output_tokens: 400 } },
      { type: 'message_stop' },
    ];
    const f = fakeFetch({ sse: sse(events) });
    const max = STREAM_ABOVE_MAX_TOKENS + 1;
    const r = await makeAnthropic({ fetch: f.fetch }).call(req({ maxOutputTokens: max }), KEY, signal());
    expect(f.sent[0]!.body.stream).toBe(true);
    expect(f.sent[0]!.body.max_tokens).toBe(max);
    expect(r).toEqual({
      text: '{"a":1}', stopReason: 'max-tokens', providerStopReason: 'max_tokens', model: 'claude-opus-5-5',
      usage: { inputTokens: 1050, cachedInputTokens: 100, cacheWriteTokens: 50, outputTokens: 400, reasoningTokens: 0 },
    });

    // At the threshold the call is not streamed.
    const g = fakeFetch({ json: message() });
    await makeAnthropic({ fetch: g.fetch }).call(req({ maxOutputTokens: STREAM_ABOVE_MAX_TOKENS }), KEY, signal());
    expect(g.sent[0]!.body.stream).toBeUndefined();
  });

  it('keeps only the text, model and usage of the answering attempt after a fallback partway through a stream, and lists the declined one', async () => {
    const events = [
      { type: 'message_start', message: { ...message({ content: [], stop_reason: null }), usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 700, cache_creation_input_tokens: 300 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-4-8' }, trigger: { type: 'refusal', category: 'cyber' } } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'full answer' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: {
        input_tokens: 20, output_tokens: 30,
        iterations: [
          { type: 'message', model: 'claude-opus-5-5', input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 700, cache_creation_input_tokens: 300 },
          { type: 'fallback_message', model: 'claude-opus-4-8', input_tokens: 20, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        ],
      } },
      { type: 'message_stop' },
    ];
    const r = await makeAnthropic({ fetch: fakeFetch({ sse: sse(events) }).fetch }).call(req({ maxOutputTokens: 64_000 }), KEY, signal());
    expect(r.text).toBe('full answer');
    expect(r.model).toBe('claude-opus-4-8');
    // The answering attempt only: none of the declined model's cache counts from message_start.
    expect(r.usage).toEqual({ inputTokens: 20, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 30, reasoningTokens: 0 });
    expect(r.otherAttempts).toEqual([
      { model: 'claude-opus-5-5', usage: { inputTokens: 1010, cachedInputTokens: 700, cacheWriteTokens: 300, outputTokens: 7, reasoningTokens: 0 } },
    ]);
  });

  it('turns a stream error event or a cut stream into a 502 without echoing content', async () => {
    const start = { type: 'message_start', message: { ...message({ content: [], stop_reason: null }) } };
    const withError = sse([start, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'MARKER-OUTPUT' } }, { type: 'error', error: { type: 'overloaded_error', message: `Overloaded ${KEY}` } }]);
    const e = await makeAnthropic({ fetch: fakeFetch({ sse: withError }).fetch }).call(req({ maxOutputTokens: 64_000 }), KEY, signal()).catch((x: unknown) => x) as ProviderError;
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.status).toBe(502);
    expect(e.message).toContain('Overloaded');
    expect(e.message).not.toContain(KEY);
    expect(e.message).not.toContain('MARKER');

    const cut = sse([start, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'MARKER-OUTPUT' } }]);
    const e2 = await makeAnthropic({ fetch: fakeFetch({ sse: cut }).fetch }).call(req({ maxOutputTokens: 64_000 }), KEY, signal()).catch((x: unknown) => x) as ProviderError;
    expect(e2).toBeInstanceOf(ProviderError);
    expect(e2.status).toBe(502);
    expect(e2.message).not.toContain('MARKER');

    const notJson = 'event: message_start\ndata: {not json MARKER\n\n';
    const e3 = await makeAnthropic({ fetch: fakeFetch({ sse: notJson }).fetch }).call(req({ maxOutputTokens: 64_000 }), KEY, signal()).catch((x: unknown) => x) as ProviderError;
    expect(e3.status).toBe(502);
    expect(e3.message).not.toContain('MARKER');
  });

  it('maps HTTP errors through llmPost, redacted', async () => {
    const f = fakeFetch({ status: 400, json: { type: 'error', error: { type: 'invalid_request_error', message: `bad ${KEY}` } } });
    const e = await makeAnthropic({ fetch: f.fetch }).call(req(), KEY, signal()).catch((x: unknown) => x) as ProviderError;
    expect(e.status).toBe(502);
    expect(e.upstreamStatus).toBe(400);
    expect(e.message.startsWith('Anthropic answered 400: bad ')).toBe(true);
    expect(e.message).not.toContain(KEY);
    // A stream refused before it starts is the same error.
    const g = fakeFetch({ status: 401, json: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } });
    const e2 = await makeAnthropic({ fetch: g.fetch }).call(req({ maxOutputTokens: 64_000 }), KEY, signal()).catch((x: unknown) => x) as ProviderError;
    expect(e2.status).toBe(401);
    expect(e2.upstreamStatus).toBe(401);
  });

  it('refuses an answer that is not a message, without echoing it', async () => {
    const e = await makeAnthropic({ fetch: fakeFetch({ json: { echo: 'MARKER-PROMPT' } }).fetch }).call(req(), KEY, signal()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect((e as ProviderError).status).toBe(502);
    expect((e as Error).message).not.toContain('MARKER');
  });
  it('bills as other attempts only the entries of declined attempts (fallback pages: an attempt that runs server tools has more than one entry)', async () => {
    const entry = (type: string, model: string, input: number, searches?: number) => ({
      type, model, input_tokens: input, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      ...(searches !== undefined ? { server_tool_use: { web_search_requests: searches } } : {}),
    });
    const fb = { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' }, trigger: { type: 'refusal', category: 'cyber' } };
    const top = (iterations: unknown[], model = 'claude-opus-5-5') => message({
      model, content: model === 'claude-opus-5-5' ? [{ type: 'text', text: 'a' }] : [fb, { type: 'text', text: 'a' }],
      usage: { input_tokens: 30, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 2 }, iterations },
    });
    // No fallback: every entry is the answering attempt's, which the top-level usage already holds.
    const plain = await makeAnthropic({ fetch: fakeFetch({ json: top([entry('message', 'claude-opus-5-5', 10, 1), entry('message', 'claude-opus-5-5', 20, 1)]) }).fetch }).call(req(), KEY, signal());
    expect(plain.otherAttempts).toBeUndefined();
    // A fallback whose answering attempt searched (several entries from its fallback_message on): only the declined one is billed apart.
    const answeringSearched = await makeAnthropic({ fetch: fakeFetch({ json: top([
      entry('message', 'claude-opus-5-5', 50), entry('fallback_message', 'claude-opus-5', 10, 1), entry('message', 'claude-opus-5', 20, 1),
    ], 'claude-opus-5') }).fetch }).call(req(), KEY, signal());
    expect(answeringSearched.otherAttempts).toEqual([
      { model: 'claude-opus-5-5', usage: { inputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1, reasoningTokens: 0 } },
    ]);
    // The declined model searched before it declined: its entries and their searches are billed.
    const declinedSearched = await makeAnthropic({ fetch: fakeFetch({ json: top([
      entry('message', 'claude-opus-5-5', 40, 2), entry('message', 'claude-opus-5-5', 60, 1), entry('fallback_message', 'claude-opus-5', 30, 2),
    ], 'claude-opus-5') }).fetch }).call(req(), KEY, signal());
    expect(declinedSearched.otherAttempts).toEqual([
      { model: 'claude-opus-5-5', usage: { inputTokens: 40, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1, reasoningTokens: 0, webSearches: 2 } },
      { model: 'claude-opus-5-5', usage: { inputTokens: 60, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1, reasoningTokens: 0, webSearches: 1 } },
    ]);
  });

  describe('web search', () => {
    const search = (over: Partial<LlmRequest> = {}) => req({ tools: [{ type: 'web_search', maxUses: 10 }], ...over });
    const searchUsage = (input: number, output: number, searches: number) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: searches } });
    const pausedContent = [
      { type: 'text', text: 'Let me search. ' },
      { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'MARKER-QUERY' } },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [
        { type: 'web_search_result', url: 'https://a.example/', title: 'A', page_age: '2 days ago', encrypted_content: 'enc-a' },
        { type: 'web_search_result', url: 'https://b.example/', title: 'B', page_age: null, encrypted_content: 'enc-b' },
      ] },
    ];
    const paused = message({ stop_reason: 'pause_turn', content: pausedContent, usage: searchUsage(100, 20, 1) });
    const final = message({
      content: [{ type: 'text', text: 'Answer.', citations: [
        { type: 'web_search_result_location', url: 'https://b.example/', title: 'B', encrypted_index: 'i1', cited_text: 'MARKER-CITED' },
        { type: 'web_search_result_location', url: 'https://c.example/', title: 'C', encrypted_index: 'i2', cited_text: 'MARKER-CITED' },
      ] }],
      usage: searchUsage(300, 30, 2),
    });

    it('sends the web search tool', async () => {
      const f = fakeFetch({ json: message() });
      await makeAnthropic({ fetch: f.fetch }).call(req({ tools: [{ type: 'web_search', maxUses: 10, location: { country: 'IT', city: 'Milano', timezone: 'Europe/Rome' } }] }), KEY, signal());
      expect(f.sent[0]!.body.tools).toEqual([
        { type: 'web_search_20260318', name: 'web_search', max_uses: 10, user_location: { type: 'approximate', country: 'IT', city: 'Milano', timezone: 'Europe/Rome' } },
      ]);
      expect(JSON.stringify(f.sent[0]!.body)).not.toContain('allowed_callers');
      // Without a location, no user_location.
      await makeAnthropic({ fetch: f.fetch }).call(search(), KEY, signal());
      expect(f.sent[1]!.body.tools).toEqual([{ type: 'web_search_20260318', name: 'web_search', max_uses: 10 }]);
    });

    it('continues after pause_turn with the paused content unchanged', async () => {
      const f = fakeFetch({ json: paused }, { json: final });
      const r = await makeAnthropic({ fetch: f.fetch }).call(search(), KEY, signal());
      expect(f.sent).toHaveLength(2);
      const second = f.sent[1]!.body;
      expect(second.messages).toHaveLength(2);
      expect(second.messages[0]).toEqual(f.sent[0]!.body.messages[0]);
      expect(second.messages.at(-1)).toEqual({ role: 'assistant', content: pausedContent });
      expect(second.tools).toEqual(f.sent[0]!.body.tools);
      expect(r.text).toBe('Let me search. Answer.');
      expect(r.stopReason).toBe('end');
      expect(r.providerStopReason).toBe('end_turn');
      // Each round is its own request: the last one is the answer's usage, the earlier ones are billed apart.
      expect(r.usage).toEqual({ inputTokens: 300, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 30, reasoningTokens: 0, webSearches: 2 });
      expect(r.otherAttempts).toEqual([{ model: 'claude-opus-5-5', usage: { inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0, webSearches: 1 } }]);
      expect(r.sources).toEqual([
        { url: 'https://a.example/', title: 'A', pageAge: '2 days ago' },
        { url: 'https://b.example/', title: 'B' },
        { url: 'https://c.example/', title: 'C' },
      ]);
      expect(JSON.stringify(r)).not.toContain('MARKER');
    });

    it('prices each round as its own request: two Haiku rounds of 55k prompt stay at the base tier', async () => {
      const haiku = (stop: string, content: unknown[]) => message({ model: 'claude-haiku-5-5', stop_reason: stop, content, usage: searchUsage(55_000, 100, 1) });
      const f = fakeFetch({ json: haiku('pause_turn', pausedContent) }, { json: haiku('end_turn', [{ type: 'text', text: 'Answer.' }]) });
      const r = await makeAnthropic({ fetch: f.fetch }).call(search({ model: 'claude-haiku-5-5', fallback: false }), KEY, signal());
      const round = { inputTokens: 55_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 100, reasoningTokens: 0, webSearches: 1 };
      expect(r.usage).toEqual(round);
      expect(r.otherAttempts).toEqual([{ model: 'claude-haiku-5-5', usage: round }]);
      const price = priceOf('anthropic', 'claude-haiku-5-5')!;
      const billed = [...r.otherAttempts!, { model: r.model, usage: r.usage }].reduce((t, a) => t + costOf(price, a.usage), 0);
      // Base tier: $0.10 / M input, $0.50 / M output, plus $10 / 1,000 searches, per round.
      const base = 2 * ((55_000 * 0.1 + 100 * 0.5) / 1e6 + 10 / 1000);
      expect(billed).toBeCloseTo(base, 9);
    });

    it('stops after 4 rounds', async () => {
      const f = fakeFetch({ json: paused });
      const e = await makeAnthropic({ fetch: f.fetch }).call(search(), KEY, signal()).catch((x: unknown) => x) as LlmPaidError;
      expect(f.sent).toHaveLength(4);
      expect(e).toBeInstanceOf(LlmPaidError);
      expect(e.status).toBe(502);
      expect(e.reason).toBe('search-unfinished');
      const usage = { inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0, webSearches: 1 };
      expect(e.paid).toEqual([1, 2, 3, 4].map(() => ({ model: 'claude-opus-5-5', usage })));
      expect(e.message).not.toContain('MARKER');
      // Each continuation carries every paused round so far.
      expect(f.sent[3]!.body.messages.slice(1)).toEqual([1, 2, 3].map(() => ({ role: 'assistant', content: pausedContent })));
    });

    it('a failing later round reports the paid ones', async () => {
      const f = fakeFetch({ json: paused }, { status: 429, json: { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, headers: { 'retry-after': '7' } });
      const e = await makeAnthropic({ fetch: f.fetch }).call(search(), KEY, signal()).catch((x: unknown) => x) as LlmPaidError;
      expect(e).toBeInstanceOf(LlmPaidError);
      expect(e.status).toBe(429);
      expect(e.upstreamStatus).toBe(429);
      expect(e.retryAfterSec).toBe(7);
      expect(e.reason).toBeUndefined();
      expect(e.message).toContain('slow down');
      expect(e.paid).toEqual([{ model: 'claude-opus-5-5', usage: { inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0, webSearches: 1 } }]);
      // A first round that fails is the plain error: nothing was paid.
      const g = fakeFetch({ status: 429, json: { type: 'error', error: { message: 'slow down' } } });
      const e2 = await makeAnthropic({ fetch: g.fetch }).call(search(), KEY, signal()).catch((x: unknown) => x);
      expect(e2).toBeInstanceOf(ProviderError);
      expect(e2).not.toBeInstanceOf(LlmPaidError);
    });

    it('bills the declined attempts of every round', async () => {
      const declined = { type: 'message', model: 'claude-opus-5-5', input_tokens: 50, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
      const fellBack = message({
        model: 'claude-opus-5', stop_reason: 'pause_turn',
        content: [{ type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' }, trigger: { type: 'refusal', category: 'cyber' } }, ...pausedContent],
        usage: { ...searchUsage(100, 20, 1), iterations: [declined, { type: 'fallback_message', model: 'claude-opus-5', ...searchUsage(100, 20, 1) }] },
      });
      const f = fakeFetch({ json: fellBack }, { json: final });
      const r = await makeAnthropic({ fetch: f.fetch }).call(search(), KEY, signal());
      // Without a declined part, the content goes back unchanged, the fallback block where it appeared.
      expect(f.sent[1]!.body.messages.at(-1)).toEqual({ role: 'assistant', content: fellBack.content });
      expect(r.model).toBe('claude-opus-5-5');
      expect(r.usage).toEqual({ inputTokens: 300, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 30, reasoningTokens: 0, webSearches: 2 });
      // Round 1's declined attempt, and round 1's answer by another model, are billed at their own models' prices.
      expect(r.otherAttempts).toEqual([
        { model: 'claude-opus-5-5', usage: { inputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0 } },
        { model: 'claude-opus-5', usage: { inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0, webSearches: 1 } },
      ]);
      expect(r.text).toBe('Let me search. Answer.');
    });

    it('sends a turn back after a fallback partway through as the fallback responses page says', async () => {
      const fallback = { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' }, trigger: { type: 'refusal', category: 'cyber' } };
      const declinedResult = { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_x', content: [{ type: 'web_search_result', url: 'https://x.example/', title: 'X', page_age: null, encrypted_content: 'enc-x' }] };
      const content = [
        { type: 'thinking', thinking: 'MARKER-THINK', signature: 'sig' },
        { type: 'redacted_thinking', data: 'enc' },
        { type: 'text', text: 'Declined start. ' },
        { type: 'server_tool_use', id: 'srvtoolu_x', name: 'web_search', input: { query: 'q' } },
        declinedResult,
        { type: 'server_tool_use', id: 'srvtoolu_open', name: 'web_search', input: { query: 'q2' } },
        { type: 'tool_use', id: 'toolu_1', name: 'x', input: {} },
        { type: 'connector_text', text: 'between' },
        fallback,
        { type: 'thinking', thinking: 'after', signature: 'sig2' },
        ...pausedContent,
      ];
      const f = fakeFetch({ json: message({ model: 'claude-opus-5', stop_reason: 'pause_turn', content, usage: searchUsage(100, 20, 1) }) }, { json: final });
      const r = await makeAnthropic({ fetch: f.fetch }).call(search(), KEY, signal());
      expect(f.sent[1]!.body.messages.at(-1)).toEqual({ role: 'assistant', content: [
        { type: 'text', text: 'Declined start. ' },
        { type: 'server_tool_use', id: 'srvtoolu_x', name: 'web_search', input: { query: 'q' } },
        declinedResult,
        fallback,
        { type: 'thinking', thinking: 'after', signature: 'sig2' },
        ...pausedContent,
      ] });
      // The answer's text and sources are what follows the last fallback block.
      expect(r.text).toBe('Let me search. Answer.');
      expect(r.sources!.map((s) => s.url)).toEqual(['https://a.example/', 'https://b.example/', 'https://c.example/']);
    });

    it('keeps the code-execution container across rounds', async () => {
      const f = fakeFetch(
        { json: { ...paused, container: { id: 'container_1', expires_at: '2026-12-31T12:00:00Z' } } },
        { json: paused },
        { json: final },
      );
      await makeAnthropic({ fetch: f.fetch }).call(search(), KEY, signal());
      expect(f.sent[0]!.body.container).toBeUndefined();
      expect(f.sent[1]!.body.container).toBe('container_1');
      // A round that names none keeps the latest one seen.
      expect(f.sent[2]!.body.container).toBe('container_1');

      const start = { type: 'message_start', message: { ...message({ content: [], stop_reason: null }), container: { id: 'container_s', expires_at: 'x' } } };
      const round = (stop: string, extra: Record<string, unknown> = {}) => sse([
        start,
        { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srvtoolu_9', name: 'code_execution' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null, ...extra }, usage: { output_tokens: 3 } },
        { type: 'message_stop' },
      ]);
      const g = fakeFetch({ sse: round('pause_turn') }, { sse: round('pause_turn', { container: { id: 'container_d' } }) }, { sse: round('end_turn') });
      await makeAnthropic({ fetch: g.fetch }).call(search({ maxOutputTokens: 32_000 }), KEY, signal());
      expect(g.sent[1]!.body.container).toBe('container_s');
      expect(g.sent[2]!.body.container).toBe('container_d');
      // A tool block streamed with no input at all gets an empty one.
      expect(g.sent[1]!.body.messages.at(-1).content).toEqual([{ type: 'server_tool_use', id: 'srvtoolu_9', name: 'code_execution', input: {} }]);
    });

    it('a later round whose answer is not a message reports the paid ones', async () => {
      const f = fakeFetch({ json: paused }, { json: { echo: 'MARKER' } });
      const e = await makeAnthropic({ fetch: f.fetch }).call(search(), KEY, signal()).catch((x: unknown) => x) as LlmPaidError;
      expect(e).toBeInstanceOf(LlmPaidError);
      expect(e.status).toBe(502);
      expect(e.message).not.toContain('MARKER');
      expect(e.paid).toHaveLength(1);
    });

    it('streams web search and keeps every block whole', async () => {
      const thinking = { type: 'thinking', thinking: 'MARKER-THINK', signature: 'sig-1' };
      const nested = { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_2', caller: { type: 'code_execution_20260120', tool_id: 'srvtoolu_0' }, content: [
        { type: 'web_search_result', url: 'https://d.example/', title: 'D', page_age: '1 week ago', encrypted_content: 'enc-d' },
        { type: 'web_search_result', url: 'https://a.example/', title: 'A again', page_age: null, encrypted_content: 'enc-a' },
      ] };
      const citation = { type: 'web_search_result_location', url: 'https://c.example/', title: 'C', encrypted_index: 'i2', cited_text: 'MARKER-CITED' };
      const expected = [
        thinking,
        { type: 'text', text: 'Let me search. ' },
        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'MARKER-QUERY' } },
        pausedContent[2],
        { type: 'server_tool_use', id: 'srvtoolu_0', name: 'code_execution', input: {} },
        nested,
        { type: 'text', text: 'Found it.', citations: [citation] },
      ];
      const round1 = [
        { type: 'message_start', message: { ...message({ content: [], stop_reason: null }), usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'MARKER-' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'THINK' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Let me search. ' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'content_block_start', index: 2, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} } },
        { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"query": "MARK' } },
        { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: 'ER-QUERY"}' } },
        { type: 'content_block_stop', index: 2 },
        { type: 'content_block_start', index: 3, content_block: pausedContent[2] },
        { type: 'content_block_stop', index: 3 },
        { type: 'content_block_start', index: 4, content_block: { type: 'server_tool_use', id: 'srvtoolu_0', name: 'code_execution', input: {} } },
        { type: 'content_block_delta', index: 4, delta: { type: 'input_json_delta', partial_json: '' } },
        { type: 'content_block_stop', index: 4 },
        { type: 'content_block_start', index: 5, content_block: nested },
        { type: 'content_block_stop', index: 5 },
        { type: 'content_block_start', index: 6, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 6, delta: { type: 'citations_delta', citation } },
        { type: 'content_block_delta', index: 6, delta: { type: 'text_delta', text: 'Found it.' } },
        { type: 'content_block_stop', index: 6 },
        { type: 'message_delta', delta: { stop_reason: 'pause_turn', stop_sequence: null }, usage: { output_tokens: 20, server_tool_use: { web_search_requests: 2 } } },
        { type: 'message_stop' },
      ];
      const round2 = [
        { type: 'message_start', message: { ...message({ content: [], stop_reason: null }), usage: { input_tokens: 300, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' Done.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 30, server_tool_use: { web_search_requests: 0 } } },
        { type: 'message_stop' },
      ];
      const f = fakeFetch({ sse: sse(round1) }, { sse: sse(round2) });
      const r = await makeAnthropic({ fetch: f.fetch }).call(search({ maxOutputTokens: 32_000 }), KEY, signal());
      expect(f.sent[0]!.body.stream).toBe(true);
      expect(f.sent[1]!.body.stream).toBe(true);
      expect(f.sent[1]!.body.messages.at(-1)).toEqual({ role: 'assistant', content: expected });
      expect(r.text).toBe('Let me search. Found it. Done.');
      expect(r.usage).toEqual({ inputTokens: 300, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 30, reasoningTokens: 0, webSearches: 0 });
      expect(r.otherAttempts).toEqual([{ model: 'claude-opus-5-5', usage: { inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0, webSearches: 2 } }]);
      expect(r.sources).toEqual([
        { url: 'https://a.example/', title: 'A', pageAge: '2 days ago' },
        { url: 'https://b.example/', title: 'B' },
        { url: 'https://d.example/', title: 'D', pageAge: '1 week ago' },
        { url: 'https://c.example/', title: 'C' },
      ]);
      expect(JSON.stringify(r)).not.toContain('MARKER');
    });

    it('no web search: no sources and no webSearches', async () => {
      const f = fakeFetch({ json: message({ usage: searchUsage(10, 2, 0) }) });
      const r = await makeAnthropic({ fetch: f.fetch }).call(req(), KEY, signal());
      expect(f.sent[0]!.body.tools).toBeUndefined();
      expect(r.sources).toBeUndefined();
      expect(r.usage.webSearches).toBeUndefined();
      expect('sources' in r).toBe(false);
      // With web search and nothing found: an empty list and 0 searches.
      const g = fakeFetch({ json: message({ usage: searchUsage(10, 2, 0) }) });
      const s = await makeAnthropic({ fetch: g.fetch }).call(search(), KEY, signal());
      expect(s.sources).toEqual([]);
      expect(s.usage.webSearches).toBe(0);
    });

    it('an abort after a paid round reports the paid ones, with the abort reason as cause', async () => {
      const ac = new AbortController();
      const reason = new Error('cancelled');
      let calls = 0;
      const fetch = (async () => {
        calls++;
        if (calls === 1) return new Response(JSON.stringify(paused), { status: 200 });
        ac.abort(reason);
        throw reason;
      }) as unknown as typeof globalThis.fetch;
      const e = await makeAnthropic({ fetch }).call(search(), KEY, ac.signal).catch((x: unknown) => x) as LlmPaidError;
      expect(e).toBeInstanceOf(LlmPaidError);
      expect(e.status).toBe(502);
      expect(e.message).toBe('Anthropic search interrupted');
      expect(e.reason).toBeUndefined();
      expect(e.cause).toBe(reason);
      expect(e.paid).toEqual([{ model: 'claude-opus-5-5', usage: { inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0, webSearches: 1 } }]);
    });

    it('any other error after a paid round reports the paid ones, without its content', async () => {
      let calls = 0;
      const fetch = (async () => {
        calls++;
        if (calls === 1) return new Response(JSON.stringify(paused), { status: 200 });
        return { get ok(): boolean { throw new TypeError('MARKER-BOOM'); } };
      }) as unknown as typeof globalThis.fetch;
      const e = await makeAnthropic({ fetch }).call(search(), KEY, signal()).catch((x: unknown) => x) as LlmPaidError;
      expect(e).toBeInstanceOf(LlmPaidError);
      expect(e.status).toBe(502);
      expect(e.message).not.toContain('MARKER');
      expect(e.paid).toEqual([{ model: 'claude-opus-5-5', usage: { inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0, webSearches: 1 } }]);
    });

    it('rethrows the caller abort as it is when no round was paid', async () => {
      const ac = new AbortController();
      const reason = new Error('cancelled');
      const fetch = (async () => { ac.abort(reason); throw reason; }) as unknown as typeof globalThis.fetch;
      const e = await makeAnthropic({ fetch }).call(search(), KEY, ac.signal).catch((x: unknown) => x);
      expect(e).toBe(reason);
    });
  });
});
