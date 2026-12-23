import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { VIDEO_MODELS, type KeyCapability, type PlatformActor, type ServerMessage } from '@motion-studio/shared';
import { z } from 'zod';
import type { ApprovalBroker } from '../approvals/broker.ts';
import { confirmPaid, passPaidGate, type CorePaidGate, type JobParty, type PaidCost } from '../approvals/confirm-paid.ts';
import { jobHttp, type AgentVideoJobs, type VideoJobOutcome } from '../bridge/provider-tools.ts';
import { JobConflictError, JobFailedError, type JobQueue } from '../jobs/job-queue.ts';
import { LibraryStore } from '../library/library-store.ts';
import type { Git } from '../git.ts';
import type { MediaTools } from '../media/media-tools.ts';
import { elevenlabsMusic, elevenlabsSoundEffect, MUSIC_MODEL, validateMusic, validateSoundEffect } from '../providers/elevenlabs-audio.ts';
import { saveGeneratedFile } from '../providers/files.ts';
import { checkVideo, hfEstimate, videoBody, type CheckedVideo, type VideoRequest } from '../providers/higgsfield.ts';
import { isStopped, pendingVideos, resumePendingVideos, runVideo, stoppedNote, type VideoOutcome, type VideoRunDeps, type VideoRunInput } from '../providers/higgsfield-run.ts';
import type { PendingVideo } from '../providers/higgsfield-pending.ts';
import { namedPermission, ProviderError, type HttpDeps } from '../providers/http.ts';
import { KEY_PERMISSIONS, type KeyCheckCache } from '../providers/key-check.ts';
import { generateImage, normalizeImageSize, OPENAI_IMAGE_MODEL } from '../providers/openai-images.ts';
import { ELEVENLABS_TTS_MODEL, elevenlabsDefaultVoice, elevenlabsSpeech, OPENAI_TTS_MODEL, openaiSpeech, TTS_MAX_CHARS } from '../providers/tts.ts';
import { canonicalVoice, voiceProviderOf } from '../providers/voices.ts';
import type { SecretsVault } from '../secrets/vault.ts';
import { imageBill, musicBill, recordPaidUsage, sfxBill, voiceBill, type PaidBill } from '../usage/paid-usage.ts';
import type { UsageLedger } from '../usage/usage-ledger.ts';
import { CodedError, WorkspaceError, type WorkspaceStore } from '../workspace-store.ts';
import { t } from '../i18n.ts';
import type { AutomaticProjectOf } from '../automatic-project.ts';

export interface GenerateRoutesContext {
  requireWorkspace: () => WorkspaceStore; vault: SecretsVault; approvals: ApprovalBroker; media: MediaTools; queue: JobQueue;
  keyChecks: KeyCheckCache; http: Pick<HttpDeps, 'fetch' | 'transport' | 'lookup' | 'timeoutMs'>; broadcast: (m: ServerMessage) => void;
  /** Report 66: each generation the provider answered is recorded in the project's `usage.jsonl`. */
  ledger: UsageLedger;
  /** Server phase 2: the platform's paid gate (budgets), asked at the POST and again before the confirmation. Absent: none. */
  paidGate?: CorePaidGate;
  /** Service API: whether a project is automatic (its generations never raise a card). Absent: none is. */
  automaticProject?: AutomaticProjectOf;
  /** Who each job acts for (a person's generation always asks, M1). Absent: nobody (the desktop app). */
  jobParty?: (jobId: string) => JobParty;
  /** Server phase 7: the generated file is committed once registered (the project's history has it). */
  git: Pick<Git, 'commitAll'>;
  /** The Higgsfield runner's dependencies (its `http` is never bound to a job's signal: see `VideoRunDeps`). */
  videoDeps: VideoRunDeps;
}

const LABEL = { openai: 'OpenAI', elevenlabs: 'ElevenLabs', higgsfield: 'Higgsfield' } as const;
type Provider = 'openai' | 'elevenlabs';
const VIDEO_RULE = 'provider:video-higgsfield';
/** Image to video at estimate time: Higgsfield prices the request with a stand-in picture (nothing is uploaded to ask a price). */
const ESTIMATE_IMAGE_URL = 'https://example.com/estimate.png';
const VOICE = /^[A-Za-z0-9_-]{1,64}$/;
const name = z.string().trim().max(60).optional();
const num = z.number().finite();

const opt = <T extends z.ZodRawShape>(shape: T) => z.preprocess((v) => v ?? {}, z.object(shape).strict());
const body = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('image'), provider: z.literal('openai'), prompt: z.string().max(32_000), options: opt({
    width: num.default(1024), height: num.default(1024), quality: z.enum(['low', 'medium', 'high', 'auto']).optional(), background: z.enum(['transparent', 'opaque', 'auto']).optional(), name }) }).strict(),
  z.object({ kind: z.literal('voice'), provider: z.enum(['openai', 'elevenlabs']), text: z.string().max(5000), options: opt({
    voice: z.string().regex(VOICE).optional(), instructions: z.string().max(1000).optional(), format: z.enum(['mp3', 'wav']).default('mp3'), name }) }).strict(),
  z.object({ kind: z.literal('sfx'), provider: z.literal('elevenlabs'), prompt: z.string().max(5000), options: opt({
    durationSec: num.optional(), loop: z.boolean().optional(), promptInfluence: num.optional(), name }) }).strict(),
  z.object({ kind: z.literal('music'), provider: z.literal('elevenlabs'), prompt: z.string().max(5000), options: opt({
    durationSec: num, instrumental: z.boolean().optional(), name }) }).strict(),
  // The model's own limits are `checkVideo`'s (translated messages); here only the shape.
  z.object({ kind: z.literal('video'), provider: z.literal('higgsfield'), prompt: z.string().max(5000), options: opt({
    model: z.string().max(40), mode: z.enum(['text', 'image']), image: z.string().max(1000).optional(), durationSec: num.optional(),
    aspectRatio: z.string().max(10).optional(), resolution: z.string().max(20).optional(), audio: z.boolean().optional(), name }) }).strict(),
]);
type AnyBody = z.infer<typeof body>;
type VideoBody = Extract<AnyBody, { kind: 'video' }>;
type Body = Exclude<AnyBody, { kind: 'video' }>;
/**
 * Beside the request (a person's own Claude, in two steps): `estimate` answers what the card would say and cost, with no
 * job; `confirmedUsd` (the remote MCP only) is the cost the person confirmed in their Claude.
 */
const pluginFields = z.object({ estimate: z.literal(true).optional(), confirmedUsd: z.number().finite().min(0).optional() }).strict();

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'file';
/** The confirmation rule of a request and what it is estimated to cost (the price lists of report 66), before any call. */
function paidOf(b: Body, size: { width: number; height: number } | null, prompt: string): PaidCost & { rule: string } {
  if (b.kind === 'image') return { rule: 'provider:openai-images', provider: 'openai', estimatedUsd: imageBill(null, { quality: b.options.quality, width: size!.width, height: size!.height }).costUsd };
  if (b.kind === 'voice') return { rule: `provider:tts-${b.provider}`, provider: b.provider, estimatedUsd: voiceBill(b.provider, prompt.length).costUsd };
  if (b.kind === 'sfx') return { rule: 'provider:sfx-elevenlabs', provider: 'elevenlabs', estimatedUsd: sfxBill(b.options.durationSec).costUsd };
  return { rule: 'provider:music-elevenlabs', provider: 'elevenlabs', estimatedUsd: musicBill(b.options.durationSec).costUsd };
}

/** The approval card of a request: its rule, title and detail (the same text the remote tools show before `confirm: true`). */
function cardOf(b: Body, checked: { prompt: string; size: { width: number; height: number } | null }): { rule: string; title: string; detail: string } {
  if (b.kind === 'image') {
    const size = checked.size!;
    return { rule: 'provider:openai-images', title: t().approvals.generateImage, detail: t().approvals.imageDetail({ width: size.width, height: size.height, refs: 0, prompt: checked.prompt.slice(0, 300) }) };
  }
  if (b.kind === 'voice') return { rule: `provider:tts-${b.provider}`, title: t().approvals.generateVoice({ provider: LABEL[b.provider] }), detail: checked.prompt.slice(0, 300) };
  if (b.kind === 'sfx') return { rule: 'provider:sfx-elevenlabs', title: t().approvals.generateSfx({ provider: LABEL.elevenlabs }), detail: t().approvals.audioDetail({ provider: LABEL.elevenlabs, seconds: b.options.durationSec ?? null, prompt: checked.prompt.slice(0, 300) }) };
  return { rule: 'provider:music-elevenlabs', title: t().approvals.generateMusic({ provider: LABEL.elevenlabs }), detail: t().approvals.audioDetail({ provider: LABEL.elevenlabs, seconds: b.options.durationSec, prompt: checked.prompt.slice(0, 300) }) };
}

const asWorkspaceError = (e: unknown): never => {
  if (e instanceof ProviderError) throw new WorkspaceError(e.status === 400 || e.status === 429 ? e.status : 503, e.message);
  throw e;
};

/** The approval card of a video request (the same text the agent's and the connector's tools show). */
function videoCard(c: CheckedVideo): { title: string; detail: string } {
  return { title: t().approvals.generateVideo, detail: t().approvals.videoDetail({ model: VIDEO_MODELS[c.model].label, mode: c.mode, seconds: c.durationSec, resolution: c.resolution, aspect: c.aspectRatio, audio: c.audio, prompt: c.prompt.slice(0, 300) }) };
}
const usd = (n: number) => `$${n.toFixed(2)}`;
/** A video job's key: an asset generation of the project (`projectBusy` reads `generate:…:<slug>`). */
const videoJobKey = (id: string, projectSlug: string) => `generate:${id}:${projectSlug}`;
const videoLabel = () => t().jobs.assetGenerationLabel({ kind: t().providers.videoTag });

/** Higgsfield's price for the request (image mode: with the stand-in picture URL). `signal`: the job's, inside a job. */
function estimateVideo(base: GenerateRoutesContext['http'], c: CheckedVideo, apiKey: string, signal?: AbortSignal): Promise<number> {
  const http = signal ? { ...jobHttp(base, { signal }), ...(base.timeoutMs ? { timeoutMs: base.timeoutMs } : {}) } : base;
  return hfEstimate({ ...http, apiKey }, c.endpoint, videoBody(c, c.mode === 'image' ? ESTIMATE_IMAGE_URL : null));
}
/** Image to video: whether the picture is one of the project's Assets (text to video: always). */
async function pictureInAssets(media: MediaTools, projectDir: string, c: CheckedVideo): Promise<boolean> {
  return c.mode !== 'image' || (await new LibraryStore(projectDir, media).listAssets()).some((a) => a.file === c.image);
}

/** A confirmed request, as the job that runs it takes it (`release`: the budget gate's pass, the runner's to free). */
type ConfirmedVideo = Omit<VideoRunInput, 'jobId' | 'progress' | 'resume'>;
/**
 * The body of a `video` job whose request is confirmed: the runner, with its phases and outcome as the job's notes. Shared by
 * the route's job and the agent's tool.
 */
async function runConfirmedVideo(ctx: Pick<GenerateRoutesContext, 'queue' | 'videoDeps'>, v: ConfirmedVideo, signal: AbortSignal, jobId: string): Promise<VideoOutcome> {
  const out = await runVideo(ctx.videoDeps, { ...v, jobId, progress: (phase) => ctx.queue.patch(jobId, { notes: [t().jobs.videoPhase[phase]] }) }, signal);
  // The server is stopping: the request stays pending for the next open (not the person's cancel: said in the note).
  if (isStopped(out)) ctx.queue.patch(jobId, { notes: [stoppedNote(out)] });
  else if (out === 'cancelled-unsent') ctx.queue.patch(jobId, { notes: [t().providers.video.cancelUnsent] });
  else if (out !== 'cancelled') ctx.queue.patch(jobId, { notes: out.lateCancel ? [t().providers.higgsfieldLateCancel] : undefined });
  return out;
}

/**
 * The server agent's `generate_video` (Task 6): the route's card and estimate, and its `video` job for a request the agent's
 * own confirmation already covered. The job runs as the actor of the code that starts it (the agent run's starter) and is
 * the one the person sees and can stop; the tool only waits for its outcome.
 */
export function videoJobs(ctx: Pick<GenerateRoutesContext, 'queue' | 'videoDeps' | 'http' | 'media'>): AgentVideoJobs {
  return {
    card: videoCard,
    estimate: async (c, apiKey, projectDir, signal) => {
      if (!(await pictureInAssets(ctx.media, projectDir, c))) throw new ProviderError(400, t().providers.video.imageMissing({ file: c.image! }));
      return estimateVideo(ctx.http, c, apiKey, signal);
    },
    start: (r) => {
      let settle!: (o: VideoJobOutcome) => void;
      const outcome = new Promise<VideoJobOutcome>((resolve) => { settle = resolve; });
      const actor = ctx.queue.currentActor();
      try {
        const job = ctx.queue.enqueue({
          key: videoJobKey(randomUUID(), r.projectSlug), kind: 'asset-generation', label: videoLabel(), lane: 'video',
          // Stopped before it started: nothing was sent, and the budget's pass goes back.
          onCancelledBeforeStart: () => { r.release(); settle({ cancelled: true }); },
          run: async (signal, jobId) => {
            try {
              const parentJobId = ctx.queue.parentOf(jobId);
              const out = await runConfirmedVideo(ctx, { ...r, actor, ...(parentJobId ? { parentJobId } : {}) }, signal, jobId);
              settle(out === 'cancelled' || out === 'cancelled-unsent' ? { cancelled: true } : isStopped(out) ? { stopped: true } : { file: out.file });
              return out === 'cancelled' || out === 'cancelled-unsent' || isStopped(out) ? 'cancelled' : undefined;
            } catch (e) {
              // As the queue reads it: a failure after the person's stop is the stop. A failure once the clip was billed (its
              // pending entry says so) is not the end of it: the resume fetches it, so the agent is told it is on its way.
              const billed = await pendingVideos(r.projectDir).list().then((all) => all.some((p) => p.jobId === jobId && p.billed), () => false);
              settle(signal.aborted && !(e instanceof JobFailedError) ? { cancelled: true } : billed ? { pending: true } : { error: e instanceof Error ? e : new Error(String(e)) });
              throw e;
            }
          },
        });
        return { jobId: job.id, outcome };
      } catch (e) {
        r.release();
        throw e;
      }
    },
  };
}

/**
 * At a workspace's open: each project's pending Higgsfield requests are resumed as `video` jobs, under the actor recorded in
 * the entry, with no confirmation and no budget gate (the money was confirmed and committed before the restart). A job that
 * finds its request already followed by another run ends quietly (it is not the person's cancel).
 */
export async function resumeVideoJobs(ctx: Pick<GenerateRoutesContext, 'queue' | 'videoDeps'>, projects: Array<{ slug: string; dir: string }>): Promise<void> {
  // A stopping server queues nothing more (its pending requests wait for the next start).
  if (ctx.videoDeps.shutdown?.aborted) return;
  await resumePendingVideos(ctx.videoDeps, projects, (p: PendingVideo, projectSlug, projectDir) => {
    try {
      const job = ctx.queue.runAs(p.actor, () => ctx.queue.enqueue({
        key: videoJobKey(p.requestId, projectSlug), kind: 'asset-generation', label: videoLabel(), lane: 'video',
        run: async (signal, jobId) => {
          const note = (text: string) => ctx.queue.patch(jobId, { notes: [text] });
          // The usage line is the resume job's own (its actor is this job's, captured from `runAs`); a placeholder is still
          // submitted with its first job's id as the idempotency key (`resume.jobId`).
          const out = await runVideo(ctx.videoDeps, {
            projectSlug, projectDir, jobId, checked: p.checked, confirmedUsd: p.confirmedUsd, ...(p.confirmedBy ? { confirmedBy: p.confirmedBy } : {}),
            actor: p.actor, creativeSlug: p.creativeSlug, release: () => {}, resume: p, progress: (phase) => note(t().jobs.videoPhase[phase]),
            ...(p.parentJobId ? { parentJobId: p.parentJobId } : {}),
          }, signal);
          if (isStopped(out)) { note(stoppedNote(out)); return 'cancelled'; }
          if (out === 'cancelled-unsent') { note(t().providers.video.cancelUnsent); return 'cancelled'; }
          // A request the person had stopped (`cancelRequested`) and Higgsfield cancelled ends cancelled, as their stop.
          if (out === 'cancelled') return signal.aborted || p.cancelRequested ? 'cancelled' : undefined;
          ctx.queue.patch(jobId, { notes: out.lateCancel ? [t().providers.higgsfieldLateCancel] : undefined });
        },
      }));
      // Final review I4: the clip's first job and its resumed one are the parent's children again (its cost, its final event).
      if (p.parentJobId) { ctx.queue.addChild(p.parentJobId, p.jobId); ctx.queue.addChild(p.parentJobId, job.id); }
    } catch (e) {
      if (!(e instanceof JobConflictError)) throw e;
    }
  });
}

/**
 * POST /api/projects/:slug/generate: a direct user action (no agent, and brief.services does not apply). The request is
 * validated and the key checked at once; the paid call then runs as a core job (`asset-generation`) that asks the same
 * confirmation as the agent tools, can be cancelled, and registers its result in the library (then commits it).
 * For a person's own Claude (the remote MCP): `estimate: true` runs the checks, the key and the budget gate and answers
 * `{ estimatedUsd, provider, title, detail, warn? }` (`warn`: the budget gate's warning, from 80%) with no job;
 * `confirmedUsd` (only from a remote MCP request, else 400 `invalid-request`) skips the approval card when the estimate is
 * within it (the budget gate still runs), and the usage line and its audit say who confirmed it (`confirmedBy: 'mcp'`).
 */
export function registerGenerateRoutes(app: FastifyInstance, ctx: GenerateRoutesContext) {
  const keyChecks = ctx.keyChecks;
  const jobLabel = (b: Body) => t().jobs.assetGenerationLabel({ kind: b.kind === 'image' ? t().providers.imageTag : b.kind === 'voice' ? t().providers.voiceTag : b.kind === 'sfx' ? t().providers.soundTag : t().providers.musicTag });

  /** Limit checks of the provider functions, run before anything is queued, asked or sent. */
  const validate = (b: Body) => {
    try {
      if (b.kind === 'image') {
        const prompt = b.prompt.trim();
        if (!prompt) throw new ProviderError(400, t().providers.describeImage);
        return { prompt, size: normalizeImageSize(b.options.width, b.options.height) };
      }
      if (b.kind === 'voice') {
        const text = b.text.trim();
        if (!text) throw new ProviderError(400, t().providers.writeText);
        // Over the provider's limit would be refused only after the paid confirmation: refused here.
        if (text.length > TTS_MAX_CHARS[b.provider]) throw new ProviderError(400, t().providers.textTooLong({ provider: LABEL[b.provider], max: TTS_MAX_CHARS[b.provider] }));
        // A voice of the other provider would be refused only after the paid confirmation (I1): refused here.
        const v = b.options.voice;
        if (v && voiceProviderOf(v) !== b.provider) throw new ProviderError(400, t().providers.voiceWrongProvider({ voice: v, provider: LABEL[b.provider] }));
        return { prompt: text, size: null };
      }
      if (b.kind === 'sfx') return { prompt: validateSoundEffect({ prompt: b.prompt, ...b.options }), size: null };
      return { prompt: validateMusic({ prompt: b.prompt, durationSec: b.options.durationSec, instrumental: b.options.instrumental }), size: null };
    } catch (e) { return asWorkspaceError(e); }
  };

  /** `checkVideo` on the request (its translated 400s), before the key, the picture or any Higgsfield call. */
  const validateVideo = (b: VideoBody): CheckedVideo => {
    try {
      return checkVideo({ ...b.options, model: b.options.model as VideoRequest['model'], prompt: b.prompt });
    } catch (e) { return asWorkspaceError(e); }
  };

  interface VideoPost { c: CheckedVideo; apiKey: string; projectSlug: string; projectDir: string; jobId: string; actor: PlatformActor | null; confirmed: number | undefined; confirmer: 'mcp' | null; estimate: boolean }
  /**
   * A video clip: the picture must be in the Assets; Higgsfield's estimate is the cost (one that fails refuses the request:
   * an unknown cost is never confirmed); the budget gate as for the other kinds; then a job on the `video` lane.
   */
  async function postVideo(v: VideoPost, reply: FastifyReply) {
    const { c } = v;
    if (!(await pictureInAssets(ctx.media, v.projectDir, c))) {
      throw new WorkspaceError(400, t().providers.video.imageMissing({ file: c.image! }));
    }
    let estimatedUsd: number;
    try { estimatedUsd = await estimateVideo(ctx.http, c, v.apiKey); }
    catch (e) {
      if (e instanceof ProviderError) throw new WorkspaceError(503, e.message);
      throw e;
    }
    const cost = { provider: 'higgsfield' as const, estimatedUsd };
    const pass = passPaidGate(ctx.paidGate, { jobId: v.jobId, operation: VIDEO_RULE, ...cost, actor: v.actor });
    pass.release();
    if (v.estimate) {
      const card = videoCard(c);
      return reply.send({ estimatedUsd, provider: cost.provider, title: card.title, detail: card.detail, ...(pass.warn ? { warn: pass.warn } : {}) });
    }
    try {
      const job = ctx.queue.enqueue({
        id: v.jobId, key: videoJobKey(randomUUID(), v.projectSlug), kind: 'asset-generation', label: videoLabel(), lane: 'video',
        run: (signal, jobId) => runVideoJob(v, signal, jobId),
      });
      return reply.status(202).send({ jobId: job.id });
    } catch (e) {
      if (e instanceof JobConflictError) throw new WorkspaceError(409, e.message);
      throw e;
    }
  }

  /**
   * The job of a video request: Higgsfield's estimate again (a figure above the connector's `confirmedUsd` fails the job before
   * anything is sent), the gate and the confirmation with that figure, then the runner (which owns the budget's release from
   * there, and keeps following a request it sent even after a cancel). The figure recorded is this estimate.
   */
  async function runVideoJob(v: VideoPost, signal: AbortSignal, jobId: string): Promise<void | 'cancelled'> {
    const { c } = v;
    let release = () => {};
    try {
      const estimatedUsd = await estimateVideo(ctx.http, c, v.apiKey, signal);
      if (v.confirmed !== undefined && estimatedUsd > v.confirmed) {
        throw new JobFailedError(t().providers.higgsfieldPriceMoved({ confirmed: usd(v.confirmed), now: usd(estimatedUsd) }));
      }
      const preConfirmed = v.confirmed !== undefined ? v.confirmer : null;
      const card = videoCard(c);
      release = await confirmPaid({ approvals: ctx.approvals, settings: () => ctx.requireWorkspace().readSettings(), paidGate: ctx.paidGate, automaticProject: ctx.automaticProject, ...(ctx.jobParty ? { jobParty: ctx.jobParty } : {}) },
        { jobId, projectSlug: v.projectSlug, projectDir: v.projectDir, creativeSlug: null, signal }, VIDEO_RULE, card.title, card.detail, undefined,
        { provider: 'higgsfield', estimatedUsd }, { preConfirmed: preConfirmed !== null });
      if (signal.aborted) return 'cancelled';
      const out = await runConfirmedVideo(ctx, {
        projectSlug: v.projectSlug, projectDir: v.projectDir, checked: c, confirmedUsd: estimatedUsd, ...(preConfirmed ? { confirmedBy: preConfirmed } : {}),
        actor: v.actor, creativeSlug: null, release,
      }, signal, jobId);
      if (isStopped(out) || out === 'cancelled' || out === 'cancelled-unsent') return 'cancelled';
    } catch (e) {
      if (signal.aborted && !(e instanceof JobFailedError)) return 'cancelled';
      throw e;
    } finally {
      release();
    }
  }

  app.post<{ Params: { slug: string } }>('/api/projects/:slug/generate', async (req, reply) => {
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const { estimate, confirmedUsd, ...rest } = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {};
    const parsed = body.safeParse(rest);
    const extra = pluginFields.safeParse({ estimate, confirmedUsd });
    if (!parsed.success || !extra.success) throw new WorkspaceError(400, t().errors.invalidRequest);
    const b: AnyBody = parsed.data;
    const actor = ctx.queue.currentActor();
    const confirmed = extra.data.confirmedUsd;
    // Confirmed in the person's own Claude through the remote MCP (whose tools never confirm by themselves).
    const confirmer = actor?.via === 'mcp' ? 'mcp' as const : null;
    if (confirmed !== undefined && !confirmer) throw new CodedError(400, t().errors.invalidRequest, 'invalid-request');
    const ws = ctx.requireWorkspace();
    await ws.getProject(req.params.slug);
    const projectDir = ws.projectDir(req.params.slug);
    const keyOf = async (provider: keyof typeof LABEL) => {
      const key = await ctx.vault.get(provider);
      if (!key) throw new WorkspaceError(400, t().providers.configureKey({ provider: LABEL[provider] }));
      return key;
    };
    const projectSlug = req.params.slug;
    const jobId = randomUUID();
    if (b.kind === 'video') {
      const c = validateVideo(b);
      const apiKey = await keyOf(b.provider);
      return postVideo({ c, apiKey, projectSlug, projectDir, jobId, actor, confirmed, confirmer, estimate: extra.data.estimate === true }, reply);
    }
    const checked = validate(b);
    const apiKey = await keyOf(b.provider);
    // Server phase 2: a call the budget already refuses answers 409 `budget-exceeded` here, before any job (the job asks
    // again before its confirmation, so this check holds nothing: released at once).
    const { rule, ...cost } = paidOf(b, checked.size, checked.prompt);
    // The job does not exist yet: the request's own actor is named (the job will capture the same one when queued).
    const pass = passPaidGate(ctx.paidGate, { jobId, operation: rule, ...cost, actor });
    pass.release();
    if (extra.data.estimate) {
      const card = cardOf(b, checked);
      // Spec §16: the person who launches is warned from 80% of a budget (the remote tools show it with the estimate).
      return reply.send({ estimatedUsd: cost.estimatedUsd, provider: cost.provider, title: card.title, detail: card.detail, ...(pass.warn ? { warn: pass.warn } : {}) });
    }
    const preConfirmed = confirmed !== undefined && cost.estimatedUsd !== null && cost.estimatedUsd <= confirmed ? confirmer : null;

    try {
      const job = ctx.queue.enqueue({
        id: jobId, key: `generate:${randomUUID()}:${projectSlug}`, kind: 'asset-generation', label: jobLabel(b), lane: 'generate',
        run: (signal, jobId) => run({ b, checked, apiKey, projectSlug, projectDir, signal, jobId, preConfirmed }),
      });
      return reply.status(202).send({ jobId: job.id });
    } catch (e) {
      if (e instanceof JobConflictError) throw new WorkspaceError(409, e.message);
      throw e;
    }
  });

  interface Run { b: Body; checked: { prompt: string; size: { width: number; height: number } | null }; apiKey: string; projectSlug: string; projectDir: string; signal: AbortSignal; jobId: string; preConfirmed: 'mcp' | null }

  async function run(r: Run): Promise<void | 'cancelled'> {
    const { b, checked, apiKey, projectSlug, projectDir, signal } = r;
    const alive = () => { if (signal.aborted) throw new ProviderError(499, t().errors.jobCancelled); };
    const cost = paidOf(b, checked.size, checked.prompt);
    /** The gate and the confirmation; the pass is released once the paid call is over (`paidCall`'s finally). */
    let release = () => {};
    const card = cardOf(b, checked);
    const paid = async () => {
      release = await confirmPaid({ approvals: ctx.approvals, settings: () => ctx.requireWorkspace().readSettings(), paidGate: ctx.paidGate, automaticProject: ctx.automaticProject, ...(ctx.jobParty ? { jobParty: ctx.jobParty } : {}) }, { jobId: r.jobId, projectSlug, projectDir, creativeSlug: null, signal }, card.rule, card.title, card.detail, undefined, cost, { preConfirmed: r.preConfirmed !== null });
    };
    const http = { ...jobHttp(ctx.http, { signal }), ...(ctx.http.timeoutMs ? { timeoutMs: ctx.http.timeoutMs } : {}), apiKey };
    /** A 401/403 from the provider means the key lacks this capability: remembered in memory, then the error goes on. */
    // Recorded only while the key read at POST is still the vault's (M2): the job may wait in the queue and for the
    // confirmation while the user replaces the key.
    const lease = keyChecks.lease(b.provider, apiKey);
    const checkedCall = async <T>(provider: Provider, capability: KeyCapability, call: () => Promise<T>): Promise<T> => {
      let out: T;
      try { out = await call(); }
      catch (e) {
        if (e instanceof ProviderError && e.refusal === 'permission') await keyChecks.recordUse(ctx.vault, { ...lease, provider }, capability, 'missing', namedPermission(e, KEY_PERMISSIONS[provider][capability]));
        throw e;
      }
      await keyChecks.recordUse(ctx.vault, { ...lease, provider }, capability, 'ok');
      return out;
    };
    /** A paid call: billed once answered, so recorded before saving the file or a cancel can fail the job (report 66, decision 1611). */
    const paidCall = async <T extends { bill: PaidBill }>(provider: Provider, capability: KeyCapability, call: () => Promise<T>): Promise<T> => {
      try {
        const out = await checkedCall(provider, capability, call);
        await recordPaidUsage(ctx.ledger, projectDir, { jobId: r.jobId, creativeSlug: null, bill: out.bill, ...(r.preConfirmed ? { confirmedBy: r.preConfirmed } : {}) });
        return out;
      } finally { release(); }
    };
    const fileName = (ext: string) => `${b.options.name || slug(checked.prompt)}.${ext}`;
    const store = async (dir: 'generated' | 'audio', ext: string, bytes: Uint8Array, item: (f: string) => Parameters<LibraryStore['registerAssets']>[0][number]) => {
      alive();
      const file = await saveGeneratedFile(projectDir, dir, fileName(ext), Buffer.from(bytes));
      try {
        alive();
        await new LibraryStore(projectDir, ctx.media).registerAssets([item(file)]);
      } catch (e) {
        await rm(join(projectDir, 'assets', ...file.split('/')), { force: true }).catch(() => {});
        throw e;
      }
      ctx.broadcast({ type: 'library', project: projectSlug });
      // Server phase 7: committed, so the project's history has it. A failed commit fails nothing (the next commit takes it along).
      await ctx.git.commitAll(projectDir, t().jobs.generatedAssetCommit({ file })).catch((err: Error) => {
        console.warn(`Motion Studio: the generated file ${file} was not committed: ${err.message}`);
      });
    };
    const attribution = (p: Provider) => t().providers.audioAttribution({ provider: LABEL[p] });

    try {
      if (b.kind === 'image') {
        const size = checked.size!;
        await paid();
        alive();
        const img = await paidCall('openai', 'images', () => generateImage(http, { prompt: checked.prompt, width: size.width, height: size.height, quality: b.options.quality, background: b.options.background }));
        await store('generated', 'png', img.bytes, (f) => ({ file: f, origin: 'generated', description: checked.prompt.slice(0, 2000), tags: ['gpt-image-2'], provider: 'openai', model: OPENAI_IMAGE_MODEL }));
      } else if (b.kind === 'voice') {
        const text = checked.prompt;
        // ElevenLabs with no voice: the account's first voice, a free read under `voices`, BEFORE the confirmation (M3): a key
        // that cannot list voices fails the job without an approval card (and a refused list is not a missing text_to_speech).
        const voice = b.provider === 'elevenlabs' && !b.options.voice ? await checkedCall('elevenlabs', 'voices', () => elevenlabsDefaultVoice(http)) : b.options.voice && canonicalVoice(b.options.voice);
        alive();
        await paid();
        alive();
        const speech = { text, voice, instructions: b.options.instructions || undefined, format: b.options.format } as const;
        const out = b.provider === 'openai'
          ? await paidCall('openai', 'tts', () => openaiSpeech(http, speech))
          : await paidCall('elevenlabs', 'tts', () => elevenlabsSpeech(http, speech));
        const model = b.provider === 'openai' ? OPENAI_TTS_MODEL : ELEVENLABS_TTS_MODEL;
        await store('audio', b.options.format, out.bytes, (f) => ({ file: f, origin: 'generated', description: text.slice(0, 2000), tags: [t().providers.voiceTag, b.provider], attribution: t().providers.voiceAttribution({ provider: LABEL[b.provider] }), provider: b.provider, model }));
      } else if (b.kind === 'sfx') {
        await paid();
        alive();
        const { name: _n, ...o } = b.options;
        const out = await paidCall('elevenlabs', 'sfx', () => elevenlabsSoundEffect(http, { ...o, prompt: checked.prompt }));
        await store('audio', 'mp3', out.bytes, (f) => ({ file: f, origin: 'generated', description: checked.prompt, tags: [t().providers.soundTag, 'elevenlabs'], attribution: attribution('elevenlabs'), provider: 'elevenlabs', model: out.model, ...(b.options.loop !== undefined ? { loop: b.options.loop } : {}) }));
      } else {
        await paid();
        alive();
        const out = await paidCall('elevenlabs', 'music', () => elevenlabsMusic(http, { prompt: checked.prompt, durationSec: b.options.durationSec, instrumental: b.options.instrumental }));
        await store('audio', 'mp3', out.bytes, (f) => ({ file: f, origin: 'generated', description: checked.prompt, tags: [t().providers.musicTag, 'elevenlabs'], attribution: attribution('elevenlabs'), provider: 'elevenlabs', model: MUSIC_MODEL }));
      }
    } catch (e) {
      // Once the job is cancelled, whatever failed is reported as the cancellation.
      if (signal.aborted) return 'cancelled';
      throw e;
    } finally {
      // A cancel between the confirmation and the call: the pass is released all the same (a second release does nothing).
      release();
    }
  }
}

