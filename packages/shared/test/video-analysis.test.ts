import { describe, expect, it } from 'vitest';
import { appConfigSchema, messages, sidecarHeaderSchema, transcriptionChoiceSchema, transcriptionSettingsSchema, videoAnalysisJobKey, jobRootTag, writeVideoAnalysisSchema, JOB_WAIT_REASONS, usageKindSchema } from '../src/index.ts';

const SHA = 'ab'.repeat(32);
const header = {
  format: 'motion-studio-video-analysis/1', asset: 'assets/clip.mp4', sha256: SHA, bytes: 10, durationSec: 8, width: 640, height: 360,
  fps: 25, hasAudio: true, transcript: 'none-skipped', language: null, generator: 'Motion Studio 1.0 · claude', createdAt: '2026-10-21T10:00:00.000Z', edited: false,
};

describe('writeVideoAnalysisSchema', () => {
  it('accepts a timeline item with a frame', () => {
    expect(writeVideoAnalysisSchema.parse({ timeline: [{ from: 0, to: 2.5, onScreen: 'Logo', frame: 'f-00000000.jpg' }] }))
      .toEqual({ timeline: [{ from: 0, to: 2.5, onScreen: 'Logo', frame: 'f-00000000.jpg' }] });
  });
  it('refuses an empty write, an unknown key, a named colour, 31 tags and a long tag', () => {
    expect(writeVideoAnalysisSchema.safeParse({}).success).toBe(false);
    expect(writeVideoAnalysisSchema.safeParse({ extra: 1 }).success).toBe(false);
    expect(writeVideoAnalysisSchema.safeParse({ look: { colours: ['red'], typography: '', framing: '', audio: '' } }).success).toBe(false);
    expect(writeVideoAnalysisSchema.safeParse({ tags: Array.from({ length: 31 }, (_, i) => `t${i}`) }).success).toBe(false);
    expect(writeVideoAnalysisSchema.safeParse({ tags: ['x'.repeat(41)] }).success).toBe(false);
    expect(writeVideoAnalysisSchema.safeParse({ tags: ['x'.repeat(40)] }).success).toBe(true);
  });
});

describe('sidecarHeaderSchema', () => {
  it('takes our header and refuses a short hash or an unknown transcript kind', () => {
    expect(sidecarHeaderSchema.parse(header)).toEqual(header);
    expect(sidecarHeaderSchema.safeParse({ ...header, sha256: 'abc' }).success).toBe(false);
    expect(sidecarHeaderSchema.safeParse({ ...header, transcript: 'whisper' }).success).toBe(false);
    expect(sidecarHeaderSchema.safeParse({ ...header, asset: 'creatives/x.mp4' }).success).toBe(false);
    expect(sidecarHeaderSchema.safeParse({ ...header, more: 1 }).success).toBe(false);
  });
});

describe('video analysis job and copy', () => {
  it('keys a job by root, project and content', () => {
    expect(videoAnalysisJobKey('/w', 'acme', SHA)).toBe(`video-analysis:${jobRootTag('/w')}:acme:${SHA}`);
    expect(videoAnalysisJobKey('/w', 'acme', SHA)).not.toContain('/w');
  });
  it('adds the wait reasons, the usage kind and the copy in both languages', () => {
    expect(JOB_WAIT_REASONS).toContain('video-long');
    expect(usageKindSchema.parse('video-analysis')).toBe('video-analysis');
    expect(messages('it').videoAnalysis.waiting({ files: 'clip.mp4' })).toBe('Analisi del video in corso (clip.mp4)…');
    expect(messages('it').videoAnalysis.states).toEqual({ none: 'Non analizzato', queued: 'In coda', running: 'In corso', waiting: 'In attesa', ready: 'Pronta', stale: 'Non aggiornata', error: 'Errore' });
    expect(messages('en').jobs.videoAnalysisLabel({ file: 'clip.mp4' })).toBe('Video analysis · clip.mp4');
  });
});

describe('transcription settings and choice', () => {
  it('defaults to asking, the small model and no custom Whisper; an older config.json has none', () => {
    expect(transcriptionSettingsSchema.parse({})).toEqual({ method: 'ask', model: 'small', custom: null });
    expect(appConfigSchema.parse({ schemaVersion: 1, workspacePath: null, language: 'it' }).transcription).toBeUndefined();
  });
  it('takes an absolute custom program and model file, refuses a relative one or an unknown engine', () => {
    const custom = { program: '/opt/homebrew/bin/whisper-cli', engine: 'whisper.cpp', modelFile: '/models/ggml-small.bin' };
    expect(transcriptionSettingsSchema.parse({ custom }).custom).toEqual(custom);
    expect(transcriptionSettingsSchema.safeParse({ custom: { ...custom, program: 'bin/whisper-cli' } }).success).toBe(false);
    expect(transcriptionSettingsSchema.safeParse({ custom: { ...custom, modelFile: 'ggml-small.bin' } }).success).toBe(false);
    expect(transcriptionSettingsSchema.safeParse({ custom: { ...custom, engine: 'whisperx' } }).success).toBe(false);
    expect(transcriptionSettingsSchema.safeParse({ method: 'always' }).success).toBe(false);
  });
  it('a choice names a video and one of four answers', () => {
    expect(transcriptionChoiceSchema.parse({ file: 'assets/clip.mp4', choice: 'whisper', remember: false, sizeBytes: 487601967 }).choice).toBe('whisper');
    expect(transcriptionChoiceSchema.safeParse({ file: 'assets/clip.mp4', choice: 'google', remember: false }).success).toBe(false);
  });
  it('adds the wait reason, the usage kind and the copy', () => {
    expect(JOB_WAIT_REASONS).toContain('transcription-choice');
    expect(usageKindSchema.parse('transcription')).toBe('transcription');
    const it_ = messages('it').transcription;
    expect(it_.methods).toEqual({ ask: 'Chiedi ogni volta', whisper: 'Whisper sul server', openai: 'OpenAI', elevenlabs: 'ElevenLabs', never: 'Mai' });
    expect(it_.whisperTitle).toBe('Trascrivi con Whisper');
    expect(it_.modelOnce({ model: 'Small', size: '488 MB' })).toBe('modello Small, 488 MB una volta sola');
    expect(it_.withOpenai({ cost: '$0.01' })).toBe('Trascrivi con OpenAI · ~$0.01');
    expect(it_.withElevenlabs({ cost: '$0.01' })).toBe('Trascrivi con ElevenLabs · ~$0.01');
    expect(it_.continueWithout).toBe('Continua senza trascrizione');
    expect(it_.remember).toBe('Ricorda la scelta');
    expect(it_.why).toBe('Con la trascrizione l\'agente sa cosa viene detto e quando: può citarlo o sincronizzare i testi.');
    expect(it_.leavesMac).toBe('L\'audio lascia il server.');
    expect(it_.found({ engine: 'whisper.cpp', version: '1.9.5', model: 'small', gpu: 'sì' })).toBe('Whisper trovato: whisper.cpp, 1.9.5, small, Metal/GPU sì');
    expect(messages('en').web.variantGroup.waitReasons['transcription-choice']).toBeTruthy();
  });
});
