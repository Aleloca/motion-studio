import { describe, expect, it } from 'vitest';
import { ProviderError } from '../src/providers/http.ts';
import { makeAnthropic, STREAM_ABOVE_MAX_TOKENS } from '../src/providers/llm/anthropic.ts';
import type { LlmRequest } from '../src/providers/llm/types.ts';

const KEY = 'sk-ant-api03-secret-key-123';

interface Sent { url: string; headers: Record<string, string>; body: any }

/** Answers each call with the next item of `answers` (the last one repeats): JSON, or an SSE text with `sse`. */
function fakeFetch(...answers: { status?: number; json?: unknown; sse?: string }[]) {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    const a = answers[Math.min(sent.length - 1, answers.length - 1)]!;
    if (a.sse !== undefined) return new Response(a.sse, { status: a.status ?? 200, headers: { 'content-type': 'text/event-stream' } });
    return new Response(JSON.stringify(a.json), { status: a.status ?? 200, headers: { 'content-type': 'application/json' } });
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
});
