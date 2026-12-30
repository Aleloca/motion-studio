import { describe, expect, it } from 'vitest';
import { ProviderError } from '../src/providers/http.ts';
import { makeGemini, toResponseSchema } from '../src/providers/llm/gemini.ts';
import { llmPost } from '../src/providers/llm/http.ts';
import type { LlmRequest } from '../src/providers/llm/types.ts';

const KEY = 'AIzaSy-secret-key-123';

interface Sent { url: string; init: RequestInit; body: any }

function fakeFetch(answer: unknown, status = 200, headers: Record<string, string> = {}) {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, init, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json', ...headers } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}

const ok = (over: Record<string, unknown> = {}, finishReason = 'STOP') => ({
  candidates: [{ content: { role: 'model', parts: [{ text: 'hello' }] }, finishReason }],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
  modelVersion: 'gemini-3.5-flash',
  ...over,
});

const req = (over: Partial<LlmRequest> = {}): LlmRequest => ({
  model: 'gemini-3.5-flash',
  messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
  schemaName: 'answer', maxOutputTokens: 1000, cache: false, fallback: true,
  ...over,
});

const signal = () => new AbortController().signal;

describe('gemini module', () => {
  it('sends system, user and model turns, pictures and PDF inline', async () => {
    const f = fakeFetch(ok());
    const png = Buffer.from('png-bytes');
    const pdf = Buffer.from('%PDF-1.7');
    await makeGemini({ fetch: f.fetch }).call(req({
      system: 'Be brief.',
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'Look' }, { type: 'image', bytes: png, mediaType: 'image/png' }, { type: 'pdf', bytes: pdf }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'Seen.' }] },
        { role: 'user', parts: [{ type: 'text', text: 'And?' }] },
      ],
    }), KEY, signal());
    const s = f.sent[0]!;
    expect(s.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent');
    expect((s.init.headers as Record<string, string>)['x-goog-api-key']).toBe(KEY);
    expect(s.url).not.toContain(KEY);
    expect(s.init.method).toBe('POST');
    expect(s.body.systemInstruction.parts[0].text).toBe('Be brief.');
    expect(s.body.contents.map((c: { role: string }) => c.role)).toEqual(['user', 'model', 'user']);
    expect(s.body.contents[0].parts).toEqual([
      { text: 'Look' },
      { inlineData: { mimeType: 'image/png', data: png.toString('base64') } },
      { inlineData: { mimeType: 'application/pdf', data: pdf.toString('base64') } },
    ]);
    expect(s.body.generationConfig.maxOutputTokens).toBe(1000);
    expect(s.body.generationConfig.thinkingConfig).toBeUndefined();
    expect(s.body.generationConfig.responseMimeType).toBeUndefined();
  });

  it('sends audio inline with its media type', async () => {
    const f = fakeFetch(ok());
    const audio = Buffer.from('webm-bytes');
    await makeGemini({ fetch: f.fetch }).call(req({
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'Transcribe' }, { type: 'audio', bytes: audio, mediaType: 'audio/webm' }] }],
    }), KEY, signal());
    expect(f.sent[0]!.body.contents[0].parts).toEqual([
      { text: 'Transcribe' },
      { inlineData: { mimeType: 'audio/webm', data: audio.toString('base64') } },
    ]);
  });

  it('reads the audio modality', async () => {
    const f = fakeFetch(ok({
      usageMetadata: { promptTokenCount: 910, candidatesTokenCount: 2, promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 900 }, { modality: 'TEXT', tokenCount: 10 }] },
    }));
    const r = await makeGemini({ fetch: f.fetch }).call(req(), KEY, signal());
    expect(r.usage.inputByModality).toEqual({ audio: 900, text: 10 });
  });

  it('keeps schema order and reasoning none with audio', async () => {
    const f = fakeFetch(ok({ modelVersion: 'gemini-3.6-flash' }));
    const schema = { type: 'object', properties: { reasoning: { type: 'string' }, value: { type: 'integer' } }, required: ['reasoning', 'value'], additionalProperties: false };
    await makeGemini({ fetch: f.fetch }).call(req({
      model: 'gemini-3.6-flash', schema, reasoning: 'none',
      messages: [{ role: 'user', parts: [{ type: 'audio', bytes: Buffer.from('x'), mediaType: 'audio/mpeg' }] }],
    }), KEY, signal());
    const g = f.sent[0]!.body.generationConfig;
    expect(Object.keys(g.responseJsonSchema.properties)).toEqual(['reasoning', 'value']);
    expect(g.responseJsonSchema).toEqual(schema);
    expect(g.thinkingConfig).toEqual({ thinkingBudget: 0 });
  });

  it('sends the schema verbatim as responseJsonSchema and keeps the key order', async () => {
    const f = fakeFetch(ok());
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
    await makeGemini({ fetch: f.fetch }).call(req({ schema }), KEY, signal());
    const g = f.sent[0]!.body.generationConfig;
    expect(g.responseMimeType).toBe('application/json');
    expect(g.responseJsonSchema).toEqual(schema);
    expect(Object.keys(g.responseJsonSchema.properties)).toEqual(['reasoning', 'a', 'b', 'c', 'value']);
    expect(g.responseSchema).toBeUndefined();
  });

  it('converts a schema for models that take only responseSchema, with propertyOrdering at every level', () => {
    const s = toResponseSchema({
      type: 'object',
      properties: { z: { type: 'object', properties: { y: { type: 'string' }, x: { type: 'string' } } }, a: { type: 'array', items: { type: 'object', properties: { q: { type: 'string' }, p: { type: 'string' } } } } },
    }) as any;
    expect(s.propertyOrdering).toEqual(['z', 'a']);
    expect(s.properties.z.propertyOrdering).toEqual(['y', 'x']);
    expect(s.properties.a.items.propertyOrdering).toEqual(['q', 'p']);
  });

  it('maps reasoning none to the lowest level on the models that cannot stop thinking (live check 2026-12-30)', async () => {
    const f = fakeFetch(ok());
    const g = makeGemini({ fetch: f.fetch });
    for (const model of ['gemini-3.1-pro-preview', 'gemini-3.5-flash-lite']) {
      await g.call(req({ model, reasoning: 'none' }), KEY, signal());
      expect(f.sent.at(-1)!.body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' });
    }
  });

  it('maps reasoning none to thinkingBudget 0', async () => {
    const f = fakeFetch(ok());
    const g = makeGemini({ fetch: f.fetch });
    await g.call(req({ reasoning: 'none' }), KEY, signal());
    expect(f.sent[0]!.body.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
    for (const level of ['low', 'medium', 'high'] as const) {
      await g.call(req({ reasoning: level }), KEY, signal());
      expect(f.sent.at(-1)!.body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: level });
    }
  });

  it('sends temperature only to models that accept it', async () => {
    const f = fakeFetch(ok());
    const g = makeGemini({ fetch: f.fetch });
    await g.call(req({ model: 'gemini-3.1-pro-preview', temperature: 0.2 }), KEY, signal());
    expect(f.sent[0]!.body.generationConfig.temperature).toBe(0.2);
    // gemini-3.5-flash is routed to gemini-3.6-flash, which ignores temperature.
    await g.call(req({ temperature: 0.2 }), KEY, signal());
    expect(f.sent[1]!.body.generationConfig.temperature).toBeUndefined();
  });

  it('reads usage and the stop reason', async () => {
    const usageMetadata = { promptTokenCount: 1200, cachedContentTokenCount: 200, candidatesTokenCount: 300, thoughtsTokenCount: 50, totalTokenCount: 1550, promptTokensDetails: [{ modality: 'TEXT', tokenCount: 1000 }, { modality: 'IMAGE', tokenCount: 200 }] };
    const f = fakeFetch({
      candidates: [{ content: { role: 'model', parts: [{ text: 'thinking…', thought: true }, { text: '{"a":' }, { text: '1}' }] }, finishReason: 'SAFETY' }],
      usageMetadata, modelVersion: 'gemini-3.6-flash',
    });
    const r = await makeGemini({ fetch: f.fetch }).call(req(), KEY, signal());
    expect(r.usage).toEqual({ inputTokens: 1200, cachedInputTokens: 200, cacheWriteTokens: 0, outputTokens: 300, reasoningTokens: 50, inputByModality: { text: 1000, image: 200 } });
    expect(r.stopReason).toBe('refusal');
    expect(r.providerStopReason).toBe('SAFETY');
    expect(r.text).toBe('{"a":1}');
    expect(r.model).toBe('gemini-3.6-flash');

    for (const [raw, mapped] of [['MAX_TOKENS', 'max-tokens'], ['STOP', 'end'], ['MALFORMED_RESPONSE', 'other']] as const) {
      const r2 = await makeGemini({ fetch: fakeFetch(ok({}, raw)).fetch }).call(req(), KEY, signal());
      expect(r2.stopReason).toBe(mapped);
      expect(r2.providerStopReason).toBe(raw);
      expect(r2.usage.inputByModality).toBeUndefined();
    }
  });

  it('answers a blocked prompt as a refusal', async () => {
    const f = fakeFetch({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' }, usageMetadata: { promptTokenCount: 7 } });
    const r = await makeGemini({ fetch: f.fetch }).call(req(), KEY, signal());
    expect(r).toMatchObject({ text: '', stopReason: 'refusal', providerStopReason: 'PROHIBITED_CONTENT', model: 'gemini-3.5-flash' });
    expect(r.usage.inputTokens).toBe(7);
  });

  it('refuses an answer with neither candidates nor a block reason, without echoing it', async () => {
    const f = fakeFetch({ secretEcho: 'MARKER-PROMPT' });
    const e = await makeGemini({ fetch: f.fetch }).call(req(), KEY, signal()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect((e as ProviderError).status).toBe(502);
    expect((e as Error).message).not.toContain('MARKER');
  });
});

describe('llmPost', () => {
  const o = (over: Partial<Parameters<typeof llmPost>[4]> = {}) => ({ provider: 'Gemini' as const, secrets: [KEY], signal: signal(), deadlineMs: 5_000, ...over });

  it('times out at its deadline with a 504', async () => {
    const hang = ((_u: string, init: RequestInit) => new Promise((_res, rej) => {
      init.signal!.addEventListener('abort', () => rej(init.signal!.reason));
    })) as unknown as typeof fetch;
    const e = await llmPost({ fetch: hang }, 'https://x.test/', {}, {}, o({ deadlineMs: 20 })).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect((e as ProviderError).status).toBe(504);
    expect((e as Error).message).toMatch(/^Gemini /);
  });

  it("re-throws the caller's abort as is", async () => {
    const hang = ((_u: string, init: RequestInit) => new Promise((_res, rej) => {
      init.signal!.addEventListener('abort', () => rej(init.signal!.reason));
    })) as unknown as typeof fetch;
    const ac = new AbortController();
    const reason = new Error('client went away');
    const p = llmPost({ fetch: hang }, 'https://x.test/', {}, {}, o({ signal: ac.signal }));
    ac.abort(reason);
    const e = await p.catch((x: unknown) => x);
    expect(e).not.toBeInstanceOf(ProviderError);
    expect(e).toBe(reason);
  });

  it('carries retry-after on 429', async () => {
    const f = fakeFetch({ error: { code: 429, message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED' } }, 429, { 'retry-after': '17' });
    const e = await llmPost({ fetch: f.fetch }, 'https://x.test/', {}, {}, o()).catch((x: unknown) => x) as ProviderError;
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.status).toBe(429);
    expect(e.retryAfterSec).toBe(17);
    expect(e.message).toBe('Gemini answered 429: Resource exhausted');

    const date = new Date(Date.now() + 30_000).toUTCString();
    const f2 = fakeFetch({}, 429, { 'retry-after': date });
    const e2 = await llmPost({ fetch: f2.fetch }, 'https://x.test/', {}, {}, o()).catch((x: unknown) => x) as ProviderError;
    expect(e2.retryAfterSec).toBeGreaterThanOrEqual(28);
    expect(e2.retryAfterSec).toBeLessThanOrEqual(30);
    expect(e2.message).toBe('Gemini answered 429');

    // Decimal seconds round up; a date in the past is at least 1.
    const fd = fakeFetch({}, 429, { 'retry-after': '1.5' });
    expect(((await llmPost({ fetch: fd.fetch }, 'https://x.test/', {}, {}, o()).catch((x: unknown) => x)) as ProviderError).retryAfterSec).toBe(2);
    const fp = fakeFetch({}, 429, { 'retry-after': new Date(Date.now() - 60_000).toUTCString() });
    expect(((await llmPost({ fetch: fp.fetch }, 'https://x.test/', {}, {}, o()).catch((x: unknown) => x)) as ProviderError).retryAfterSec).toBe(1);

    // Gemini's own RetryInfo when there is no header.
    const f3 = fakeFetch({ error: { code: 429, message: 'Quota', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '12.5s' }] } }, 429);
    const e3 = await llmPost({ fetch: f3.fetch }, 'https://x.test/', {}, {}, o()).catch((x: unknown) => x) as ProviderError;
    expect(e3.retryAfterSec).toBe(13);
  });

  it('maps 401 and 403 to 401, other failures to 502 with the upstream status, redacted and cut', async () => {
    for (const st of [401, 403]) {
      const e = await llmPost({ fetch: fakeFetch({ error: { message: 'API key not valid' } }, st).fetch }, 'https://x.test/', {}, {}, o()).catch((x: unknown) => x) as ProviderError;
      expect(e.status).toBe(401);
      expect(e.upstreamStatus).toBe(st);
    }
    const long = `bad key ${KEY} ` + 'x'.repeat(2000);
    const e = await llmPost({ fetch: fakeFetch({ error: { message: long } }, 400).fetch }, 'https://x.test/', {}, {}, o()).catch((x: unknown) => x) as ProviderError;
    expect(e.status).toBe(502);
    expect(e.upstreamStatus).toBe(400);
    expect(e.message).not.toContain(KEY);
    expect(e.message.startsWith('Gemini answered 400: bad key •••')).toBe(true);
    expect(e.message.length).toBeLessThanOrEqual('Gemini answered 400: '.length + 500);
  });

  it('never puts a body without a message field into the error', async () => {
    const e = await llmPost({ fetch: fakeFetch({ echo: 'MARKER-PROMPT' }, 500).fetch }, 'https://x.test/', {}, {}, o()).catch((x: unknown) => x) as ProviderError;
    expect(e.message).toBe('Gemini answered 500');
    const res = await llmPost({ fetch: fakeFetch({ fine: 1 }).fetch }, 'https://x.test/', { a: 'b' }, { q: 1 }, o());
    expect(res).toEqual({ fine: 1 });
  });
});
