import type { PaidProvider, PaidUsage, UsageRecord } from '@motion-studio/shared';
import type { UsageLedger } from './usage-ledger.ts';

/**
 * OpenAI speech per character, from its token prices: $12 per million audio output tokens at about $0.015 a minute is 1,250
 * audio tokens a minute; a minute of speech is about 1,000 characters (1.25 audio tokens a character); the text input,
 * $0.60 per million tokens at about 4 characters a token, adds $0.15 per million characters.
 */
const OPENAI_TTS_USD_PER_CHAR = (12 / 1e6) * (1250 / 1000) + 0.60 / 1e6 / 4;

/**
 * Report 66 (decisions 1606–1625 and 1631–1635): every list price the app estimates the paid services with, in USD, checked
 * in October 2026 against the published figures (no billing API is ever called). The estimate is shown as such: the bill is
 * on the user's own provider account. A price marked "da verificare" in the decisions log has sources that disagree.
 */
/** The providers that transcribe. */
type SttProvider = 'openai' | 'elevenlabs';

export const PAID_PRICES = {
  checkedOn: '2026-10-22',
  /** OpenAI image tokens (gpt-image-2 list prices, per million): text and image input, image output. */
  openaiImages: {
    model: 'gpt-image-2', usdPerMTokens: { textInput: 5, imageInput: 8, output: 30 },
    /** Without `usage` in the answer: per picture of 1024×1024 by quality (`auto` counts as high), scaled by its pixels. */
    usdPerImage1024: { low: 0.006, medium: 0.053, high: 0.211 },
  },
  /** OpenAI speech (about $0.015 a minute), per character of input: see OPENAI_TTS_USD_PER_CHAR. */
  openaiTts: { model: 'gpt-4o-mini-tts', usdPerChar: OPENAI_TTS_USD_PER_CHAR },
  /** ElevenLabs speech: Multilingual v2, $0.08 per 1,000 characters (one credit a character). */
  elevenlabsTts: { model: 'eleven_multilingual_v2', usdPerChar: 0.08 / 1000 },
  /** ElevenLabs music: $0.15 a minute of music asked. */
  elevenlabsMusic: { model: 'music_v1', usdPerSec: 0.15 / 60 },
  /**
   * ElevenLabs sound effects: $0.12 a generation, whatever its length. The seconds asked are the unit shown; with no duration
   * asked the provider picks one, shown as 5 s marked as an estimate.
   */
  elevenlabsSfx: { model: 'eleven_text_to_sound_v3', usdPerGeneration: 0.12, defaultSeconds: 5 },
  /** Decision 1509: transcription per minute of audio. OpenAI `whisper-1`; ElevenLabs Scribe v2 at $0.22 an hour. */
  stt: {
    openai: { model: 'whisper-1', usdPerMin: 0.006 },
    elevenlabs: { model: 'scribe_v2', usdPerMin: 0.22 / 60 },
  },
} as const;

/** A paid call's measure and its estimated cost, ready for the ledger. */
export interface PaidBill extends PaidUsage { costUsd: number; inputTokens?: number; outputTokens?: number }

const round = (usd: number) => Number(Math.max(0, usd).toFixed(6));
const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/** The `usage` block of an Images API answer (only the fields the estimate reads). */
export interface ImageApiUsage {
  input_tokens?: unknown; output_tokens?: unknown;
  input_tokens_details?: { text_tokens?: unknown; image_tokens?: unknown } | null;
}

/**
 * An OpenAI picture: the tokens the answer's `usage` gives (input split into text and image when told, else all text), or
 * without it a price per picture by quality and size.
 */
export function imageBill(usage: ImageApiUsage | null | undefined, req: { quality?: string; width: number; height: number }): PaidBill {
  const p = PAID_PRICES.openaiImages;
  const input = count(usage?.input_tokens);
  const output = count(usage?.output_tokens);
  if (input !== null && output !== null) {
    const image = Math.min(input, count(usage?.input_tokens_details?.image_tokens) ?? 0);
    const cost = ((input - image) * p.usdPerMTokens.textInput + image * p.usdPerMTokens.imageInput + output * p.usdPerMTokens.output) / 1e6;
    return { provider: 'openai', service: 'images', model: p.model, units: { amount: input + output, unit: 'tokens' }, costUsd: round(cost), inputTokens: input, outputTokens: output };
  }
  const quality = req.quality === 'low' || req.quality === 'medium' ? req.quality : 'high';
  const cost = p.usdPerImage1024[quality] * Math.max(1, (req.width * req.height) / (1024 * 1024));
  return { provider: 'openai', service: 'images', model: p.model, units: { amount: 1, unit: 'images' }, costUsd: round(cost) };
}

/** Speech: the characters sent (ElevenLabs: the ones its `character-cost` header says it charged, when given). */
export function voiceBill(provider: PaidProvider, characters: number): PaidBill {
  const p = provider === 'openai' ? PAID_PRICES.openaiTts : PAID_PRICES.elevenlabsTts;
  const chars = Math.max(0, Math.round(characters));
  return { provider, service: 'voice', model: p.model, units: { amount: chars, unit: 'characters' }, costUsd: round(chars * p.usdPerChar) };
}

export function musicBill(seconds: number): PaidBill {
  const p = PAID_PRICES.elevenlabsMusic;
  return { provider: 'elevenlabs', service: 'music', model: p.model, units: { amount: seconds, unit: 'seconds' }, costUsd: round(seconds * p.usdPerSec) };
}

export function sfxBill(seconds: number | undefined, model: string = PAID_PRICES.elevenlabsSfx.model): PaidBill {
  const p = PAID_PRICES.elevenlabsSfx;
  const units = seconds === undefined ? { amount: p.defaultSeconds, unit: 'seconds' as const, estimated: true as const } : { amount: seconds, unit: 'seconds' as const };
  return { provider: 'elevenlabs', service: 'sfx', model, units, costUsd: p.usdPerGeneration };
}

/** Transcription, billed on whole minutes (an upper bound of the bill). */
export function sttBill(provider: SttProvider, audioSec: number): PaidBill {
  const p = PAID_PRICES.stt[provider];
  const minutes = Math.max(1, Math.ceil(Math.max(0, audioSec) / 60));
  return { provider, service: 'transcription', model: p.model, units: { amount: minutes, unit: 'minutes' }, costUsd: round(minutes * p.usdPerMin) };
}

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * One ledger line for a paid call that succeeded: kind `paid` (`transcription` for a transcription, the kind older lines
 * have), no Claude tokens, the measure in `paid`. The image tokens go in the model's token counts (input/output).
 */
export function paidRecord(i: { jobId: string; creativeSlug?: string | null; bill: PaidBill; at?: Date; confirmedBy?: 'plugin' | 'mcp' }): UsageRecord {
  const { costUsd, inputTokens, outputTokens, ...paid } = i.bill;
  return {
    at: (i.at ?? new Date()).toISOString(), jobId: i.jobId, kind: paid.service === 'transcription' ? 'transcription' : 'paid',
    creativeSlug: i.creativeSlug ?? null, version: null, attempt: null, tokens: { ...ZERO }, costUsd,
    models: [{ model: paid.model, tokens: { ...ZERO, input: inputTokens ?? 0, output: outputTokens ?? 0 }, costUsd }],
    durationMs: null, outcome: 'ok', sessionId: null, cumulativeCostUsd: null, cumulativeModels: [], paid,
    ...(i.confirmedBy ? { confirmedBy: i.confirmedBy } : {}),
  };
}

/**
 * Appends the paid call's line; a failed write is logged through the ledger's `logError` and swallowed (recording never
 * fails the call it measures). Behind the platform a line not written is a call the workspace's budget does not count.
 */
export async function recordPaidUsage(ledger: UsageLedger, projectDir: string, i: { jobId: string; creativeSlug?: string | null; bill: PaidBill; confirmedBy?: 'plugin' | 'mcp' }): Promise<void> {
  try { await ledger.append(projectDir, paidRecord(i)); }
  catch (err) {
    const b = i.bill;
    ledger.logError(new Error(`the paid usage was not recorded (${b.provider} ${b.service}, $${b.costUsd}, job ${i.jobId}): ${(err as Error).message}`));
  }
}

const STT_BY_MODEL = new Map<string, SttProvider>([[PAID_PRICES.stt.openai.model, 'openai'], [PAID_PRICES.stt.elevenlabs.model, 'elevenlabs']]);

/**
 * The paid measure of a record, null for Claude's runs. A transcription line written before report 66 has no `paid`: its
 * provider comes from its model, its minutes from its cost at the list price it was written with.
 */
export function paidUsageOf(r: UsageRecord): PaidUsage | null {
  if (r.paid) return r.paid;
  if (r.kind !== 'transcription' && r.kind !== 'paid') return null;
  const model = r.models[0]?.model ?? '';
  const provider = STT_BY_MODEL.get(model);
  if (r.kind !== 'transcription' || !provider) return null;
  const minutes = r.costUsd !== null ? Math.max(1, Math.round(r.costUsd / PAID_PRICES.stt[provider].usdPerMin)) : 0;
  return { provider, service: 'transcription', model, units: { amount: minutes, unit: 'minutes' } };
}

/** A paid service's record (kind `paid` or `transcription`, with or without its measure): never one of Claude's runs. */
export const isPaidRecord = (r: UsageRecord) => r.kind === 'paid' || r.kind === 'transcription' || r.paid !== undefined;

/** A Higgsfield video clip: the seconds asked at the confirmed estimate (the endpoint id is the model). */
export function videoBill(endpoint: string, durationSec: number, usd: number): PaidBill {
  return { provider: 'higgsfield', service: 'video', model: endpoint, units: { amount: durationSec, unit: 'seconds' }, costUsd: round(usd) };
}
