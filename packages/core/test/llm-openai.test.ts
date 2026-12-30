import { describe, expect, it } from 'vitest';
import { ProviderError } from '../src/providers/http.ts';
import { makeOpenAi, openAiBody, readResponse } from '../src/providers/llm/openai.ts';
import type { LlmRequest } from '../src/providers/llm/types.ts';

const KEY = 'sk-proj-secret-key-123';

interface Sent { url: string; headers: Record<string, string>; body: any }

function fakeFetch(...answers: { status?: number; json?: unknown }[]) {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    const a = answers[Math.min(sent.length - 1, answers.length - 1)]!;
    return new Response(JSON.stringify(a.json), { status: a.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}

const response = (over: Record<string, unknown> = {}) => ({
  id: 'resp_1', object: 'response', status: 'completed', model: 'chat-latest',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello', annotations: [] }] }],
  usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 4 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 2 } },
  ...over,
});

const req = (over: Partial<LlmRequest> = {}): LlmRequest => ({
  model: 'chat-latest', messages: [{ role: 'user', parts: [{ type: 'text', text: 'Which tools exist?' }] }],
  schemaName: 'answer', maxOutputTokens: 1000, cache: false, fallback: false, ...over,
});

const signal = () => new AbortController().signal;

describe('openai module', () => {
  it('sends a bare question as Trion does', async () => {
    const f = fakeFetch({ json: response() });
    await makeOpenAi({ fetch: f.fetch }).call(req({ tools: [{ type: 'web_search', maxUses: 5, location: { country: 'IT' } }] }), KEY, signal());
    const s = f.sent[0]!;
    expect(s.url).toBe('https://api.openai.com/v1/responses');
    expect(s.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(s.body).toEqual({
      model: 'chat-latest',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Which tools exist?' }] }],
      tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'IT' } }],
      tool_choice: 'auto', include: ['web_search_call.action.sources'], store: false, max_output_tokens: 1000,
    });
  });

  it('sends no tools fields without web search, and a bare tool without location', () => {
    const b = openAiBody(req());
    expect(b).toEqual({ model: 'chat-latest', input: expect.any(Array), store: false, max_output_tokens: 1000 });
    expect(openAiBody(req({ tools: [{ type: 'web_search', maxUses: 3 }] })).tools).toEqual([{ type: 'web_search' }]);
  });

  it('system goes as instructions; assistant turns as output_text', () => {
    const b = openAiBody(req({
      system: 'Be brief.',
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'a' }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'b' }] },
        { role: 'user', parts: [{ type: 'text', text: 'c' }] },
      ],
    }));
    expect(b.instructions).toBe('Be brief.');
    expect(b.input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'a' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'b' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'c' }] },
    ]);
  });

  it('reasoning and temperature only where accepted', () => {
    const none = openAiBody(req({ temperature: 0.5, reasoning: 'high' }));
    expect(none).not.toHaveProperty('temperature');
    expect(none).not.toHaveProperty('reasoning');
    const astra = openAiBody(req({ model: 'gpt-6.3-astra', temperature: 0.5, reasoning: 'high' }));
    expect(astra.reasoning).toEqual({ effort: 'high' });
    expect(astra).not.toHaveProperty('temperature');
    expect(openAiBody(req({ model: 'gpt-6.3-astra', reasoning: 'none' }))).not.toHaveProperty('reasoning');
  });

  it('schema as text.format json_schema', () => {
    const strict = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false };
    expect(openAiBody(req({ schema: strict })).text).toEqual({ format: { type: 'json_schema', name: 'answer', schema: strict, strict: true } });
    const loose = { type: 'object', properties: { a: { type: 'string' }, b: { type: 'object', properties: {}, additionalProperties: false } }, required: ['a'], additionalProperties: false };
    expect((openAiBody(req({ schema: loose })).text as any).format.strict).toBe(false);
    const open = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] };
    expect((openAiBody(req({ schema: open })).text as any).format.strict).toBe(false);
    const nested = { type: 'object', properties: { a: { type: 'array', items: { type: 'object', properties: { x: { type: 'number' } }, required: ['x'], additionalProperties: false } } }, required: ['a'], additionalProperties: false };
    expect((openAiBody(req({ schema: nested })).text as any).format.strict).toBe(true);
  });

  it('reads the answer', async () => {
    const j = response({
      model: 'chat-latest-2026',
      output: [
        { type: 'web_search_call', status: 'completed', action: { type: 'search', queries: ['q'], sources: [{ url: 'https://a.test/', title: 'A' }, { url: 'https://b.test/' }] } },
        { type: 'web_search_call', status: 'completed', action: { type: 'open_page', url: 'https://a.test/' } },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Answer', annotations: [
          { type: 'url_citation', url: 'https://a.test/', title: 'A again' }, { type: 'url_citation', url: 'https://c.test/', title: 'C' },
        ] }] },
      ],
    });
    const f = fakeFetch({ json: j });
    const r = await makeOpenAi({ fetch: f.fetch }).call(req({ tools: [{ type: 'web_search', maxUses: 5 }] }), KEY, signal());
    expect(r.text).toBe('Answer');
    expect(r.model).toBe('chat-latest-2026');
    expect(r.usage).toEqual({ inputTokens: 10, cachedInputTokens: 4, outputTokens: 5, reasoningTokens: 2, cacheWriteTokens: 0, webSearches: 1 });
    expect(r.sources).toEqual([{ url: 'https://a.test/', title: 'A' }, { url: 'https://b.test/' }, { url: 'https://c.test/', title: 'C' }]);
  });

  it('has no sources or searches without web search, and zero when none ran', async () => {
    const plain = readResponse(response(), 'chat-latest');
    expect(plain).not.toHaveProperty('sources');
    expect(plain.usage).not.toHaveProperty('webSearches');
    const f = fakeFetch({ json: response() });
    const r = await makeOpenAi({ fetch: f.fetch }).call(req({ tools: [{ type: 'web_search', maxUses: 5 }] }), KEY, signal());
    expect(r.usage.webSearches).toBe(0);
    expect(r.sources).toEqual([]);
  });

  it('stop reasons', () => {
    const stop = (over: Record<string, unknown>) => { const r = readResponse(response(over), 'chat-latest'); return [r.stopReason, r.providerStopReason]; };
    expect(stop({})).toEqual(['end', 'completed']);
    expect(stop({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })).toEqual(['max-tokens', 'max_output_tokens']);
    expect(stop({ status: 'incomplete', incomplete_details: { reason: 'content_filter' } })).toEqual(['refusal', 'content_filter']);
    expect(stop({ status: 'cancelled' })).toEqual(['other', 'cancelled']);
  });

  it('a message refusal part is a refusal', () => {
    const r = readResponse(response({ output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }), 'chat-latest');
    expect(r.stopReason).toBe('refusal');
    expect(r.text).toBe('');
  });

  it('counts only searches that did not fail', () => {
    const r = readResponse(response({ output: [
      { type: 'web_search_call', status: 'completed', action: { type: 'search' } },
      { type: 'web_search_call', status: 'failed', action: { type: 'search' } },
      { type: 'web_search_call', status: 'completed', action: { type: 'find_in_page' } },
      { type: 'web_search_call', status: 'completed' },
    ] }), 'chat-latest');
    expect(r.usage.webSearches).toBe(2);
  });

  it('honours deps.deadlineMs with a 504', async () => {
    const fetch = ((_u: string, init: RequestInit) => new Promise((_res, rej) => { init.signal!.addEventListener('abort', () => rej(new Error('aborted'))); })) as unknown as typeof globalThis.fetch;
    const e = await makeOpenAi({ fetch, deadlineMs: 20 }).call(req(), KEY, signal()).catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.status).toBe(504);
  });

  it('a failed response is a 502 with the redacted message', () => {
    const e = (() => { try { readResponse(response({ status: 'failed', error: { code: 'server_error', message: `bad ${KEY}` } }), 'chat-latest'); } catch (x) { return x; } })();
    expect(e).toBeInstanceOf(ProviderError);
    expect((e as ProviderError).status).toBe(502);
  });

  it('a failed response never carries the key', async () => {
    const f = fakeFetch({ json: response({ status: 'failed', error: { message: `boom ${KEY}` } }) });
    const e = await makeOpenAi({ fetch: f.fetch }).call(req(), KEY, signal()).catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.status).toBe(502);
    expect(e.message).toContain('boom');
    expect(e.message).not.toContain(KEY);
  });

  it('the key never reaches an error message', async () => {
    const f = fakeFetch({ status: 401, json: { error: { message: `Incorrect API key provided: ${KEY}` } } });
    const e = await makeOpenAi({ fetch: f.fetch }).call(req(), KEY, signal()).catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.status).toBe(401);
    expect(JSON.stringify(e.message)).not.toContain(KEY);
  });
});
