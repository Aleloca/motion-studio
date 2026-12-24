import { AsyncLocalStorage } from 'node:async_hooks';
import type { RenderCompositionOptions, RenderEngine } from '../render/renderer.ts';
import type { CompositionServer } from '../compositions/composition-server.ts';
import { findFfmpeg } from '../render/encode.ts';
import { MediaNormalizer } from '../render/media-normalize.ts';
import { RenderJobService } from '../creatives/render-jobs.ts';
import { ExportJobService, type ExportOutcome } from '../creatives/export-jobs.ts';
import type { DownloadArea } from '../creatives/download-area.ts';
import { prepareExportRenders } from '../creatives/export-prepare.ts';
import { reviewTools } from '../creatives/review-tools.ts';
import { ReviewPublishService, type ReviewHooks } from '../creatives/review-publish.ts';
import { PreviewService } from '../creatives/previews.ts';
import { UrlSigner } from './signed-urls.ts';
import type { AgentContract } from '../creatives/prompt.ts';
import { tmpdir } from 'node:os';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { isLocale, workspaceSettingsSchema, type ExportDownload, type JobSummary, type PaidProvider, type PlatformActor, type UsageRecord, type DoctorCheck, type UsageBilling, type ProjectDetail, type ServerMessage, type WorkspaceInfo, type WhisperFound, type WorkspaceProblem, type WorkspaceSettings } from '@motion-studio/shared';
import { BrandService } from '../brand/brand-analysis.ts';
import { UPLOAD_LIMITS } from '../library/upload.ts';
import { CreativeTurnService, type CreativeRef } from '../creatives/creative-turns.ts';
import { DirectEditService } from '../creatives/direct-edit.ts';
import { LocalSyncService, type DraftPlatform } from '../creatives/local-sync.ts';
import { FormatCatalog } from '../formats/format-catalog.ts';
import { NoMediaTools, type MediaTools } from '../media/media-tools.ts';
import { shownSizeReader } from '../library/shown-size.ts';
import { AgentLauncher, PROC_DIR } from '../agent/launcher.ts';
import type { AgentRunHooks } from '../agent/run-hooks.ts';
import { resolveProjectIcon } from '../project-icon.ts';
import { IntegrityStore } from '../project-integrity.ts';
import type { AgentRunner } from '../agent/runner.ts';
import { cachedSandboxDetection, type SandboxSupport } from '../agent/sandbox.ts';
import type { AppConfigStore } from '../app-config.ts';
import { AgentBridge } from '../bridge/bridge.ts';
import { registerBridgeRoutes } from '../bridge/bridge-routes.ts';
import { downloadTool } from '../bridge/download-tool.ts';
import { importCodebaseTool } from '../bridge/import-codebase-tool.ts';
import { paidServicePlan, providerTools, voiceAvailability, voiceBatch } from '../bridge/provider-tools.ts';
import { VariantDirections } from '../creatives/variant-directions.ts';
import { AgentActionService } from '../creatives/agent-actions.ts';
import { VariantFanout } from '../creatives/variant-fanout.ts';
import { COORDINATOR_LANE, GroupTurnService } from '../creatives/group-turn.ts';
import { LocalizeService, ProjectActivity } from '../localization/localize-turn.ts';
import { fetchTransport, type LookupFn, type Transport } from '../providers/safe-fetch.ts';
import { agentCodebases } from '../codebases.ts';
import type { Git } from '../git.ts';
import { JobConflictError, JobQueue } from '../jobs/job-queue.ts';
import type { JobGate } from '../jobs/job-gate.ts';
import { JsonFileError } from '../json-file.ts';
import { MemoryVault, type SecretsVault } from '../secrets/vault.ts';
import { ApprovalBroker } from '../approvals/broker.ts';
import { registerSettingsRoutes } from './settings-routes.ts';
import { registerDraftRoutes } from './draft-routes.ts';
import { DraftService } from '../creatives/drafts.ts';
import { defaultChromeInstaller, registerRenderEngineRoutes, type ChromeInstaller } from './render-engine-routes.ts';
import { assertAgentFolders, CodedError, WorkspaceError, WorkspaceStore } from '../workspace-store.ts';
import { recoverWorkspace, registerCreativeRoutes, type RecoverOptions } from './creative-routes.ts';
import { noTrash, type TrashFn } from '../trash.ts';
import { registerFontsRoutes } from './fonts-routes.ts';
import { registerGenerateRoutes, resumeVideoJobs, videoJobs } from './generate-routes.ts';
import type { VideoRunDeps } from '../providers/higgsfield-run.ts';
import { registerVoicesRoutes } from './voices-routes.ts';
import { KeyCheckCache } from '../providers/key-check.ts';
import { GoogleFontsCatalog } from '../providers/google-fonts-catalog.ts';
import type { HttpDeps } from '../providers/http.ts';
import { registerLocalizationRoutes } from './localization-routes.ts';
import { registerStorePackRoutes } from './store-pack-routes.ts';
import { registerDownloadRoutes } from './download-routes.ts';
import type { InstallIo } from '../providers/google-fonts.ts';
import { registerBrandRoutes } from './brand-routes.ts';
import { EventHub } from './event-hub.ts';
import { registerLibraryRoutes } from './library-routes.ts';
import { registerStockRoutes } from './stock-routes.ts';
import { registerCompositionsZipRoute } from './compositions-zip-route.ts';
import { projectOfJobKey, type ProjectRemovalHook } from '../project-removal.ts';
import { registerProjectRoutes } from './project-routes.ts';
import { registerUsageRoutes } from './usage-routes.ts';
import { UsageLedger } from '../usage/usage-ledger.ts';
import { jobCostsUsd, jobCostUsd } from '../usage/job-cost.ts';
import { TurnOutcomeStore } from '../creatives/turn-outcomes.ts';
import { automaticProjectOf } from '../automatic-project.ts';
import type { CorePaidGate, JobParty } from '../approvals/confirm-paid.ts';
import { KeyedMutex } from '../keyed-mutex.ts';
import { chatReplyInstruction, currentLocale, LanguageController, t } from '../i18n.ts';
import { addCustomFormat } from '../formats/custom-formats.ts';
import { capabilitiesFor, type AgentCapabilities, type CapabilityOptIn } from '../agent/agent-capabilities.ts';
import { AnswerCache, checkLiveMessage, liveMessageText, LiveSession, newLiveMessage, redirectLive, type LiveMessage } from '../agent/live-session.ts';
import { CONSOLE_REDIRECT_NOTE, defuseTags, interruptedRedirectText, pinLine, USER_REQUEST_CLOSE, USER_REQUEST_OPEN } from '../creatives/prompt.ts';
import { stopJob } from '../jobs/stop.ts';
import { randomUUID } from 'node:crypto';
import { CreativeSideStateStore } from '../creatives/creative-side-state.ts';
import { BriefSessionStore } from '../brief/brief-session-store.ts';
import { BriefSessionService } from '../brief/brief-session.ts';
import { registerBriefRoutes } from './brief-routes.ts';
import { SettingsHoldStore } from '../settings-hold.ts';
import { videoAnalysisTools } from '../analysis/analysis-tool.ts';
import { ANALYSIS_LANE, VideoAnalysisService } from '../analysis/video-analysis.ts';
import { SubtitleCommits } from '../subtitles/store.ts';
import { SUBTITLES_LANE, SubtitlesService } from '../subtitles/subtitles-job.ts';
import { SubtitleTranslateService, subtitleTranslateTools } from '../subtitles/translate-job.ts';
import { subtitlesTools } from '../subtitles/subtitles-tools.ts';
import { registerSubtitlesRoutes } from './subtitles-routes.ts';
import { registerAnalysisRoutes } from './analysis-routes.ts';
import { TranscriptionService } from '../transcription/transcriber.ts';
import type { WhisperModelManifest } from '../transcription/models.ts';
import { registerTranscriptionRoutes, sameCustom } from './transcription-routes.ts';
import type { CommandExec } from '../exec.ts';
import { z } from 'zod';
import { jobRootTag, LIVE_LIMITS, pinSchema, renderJobKey, SESSION_ID_RE, type RedirectOutcome } from '@motion-studio/shared';

export interface ServerDeps {
  /** Deleting a whole project: the platform's hook moves its folder to the server's Trash. Absent: the route answers 409 `trash-unavailable`. */
  projectRemoval?: ProjectRemovalHook;
  /** Service API: the client that made the project `slug` (the platform's own record), or null. An automatic project is never archived or trashed, whatever its project.json says. */
  automaticClientOf?: (slug: string) => string | null;
  /**
   * Service API (webhooks, spec §8): a job that may be a service client's has settled: a turn of an automatic project once
   * its outcome is recorded, or an export job (succeeded, failed or cancelled; possibly told more than once). Its errors are
   * ignored. Set by the platform's WorkspaceHost. Absent: nothing.
   */
  onServiceJobSettled?: (jobId: string) => void;
  appConfig: AppConfigStore;
  git: Git;
  runner: AgentRunner;
  /**
   * Receives the server's (cached) sandbox detection, so the report includes the sandbox check. `claudeAccounts`, from the
   * platform: the workspace's assigned Claude accounts replace the check of the machine's own sign-in (`runDoctor`).
   */
  doctor: (extra: {
    sandbox: () => Promise<SandboxSupport>; workspacePath?: string | null; agentOptIn?: CapabilityOptIn;
    claudeAccounts?: () => Promise<'none' | 'available' | 'error' | { limitedUntil: number }>;
  }) => Promise<DoctorCheck[]>;
  /**
   * Phase 13: the installed Claude Code version (`claude --version`), null when it does not answer. Cached by the server
   * for a minute; absent = unknown, so live input and interrupt stay off (agent-capabilities.ts, decision 804).
   */
  claudeVersion?: () => Promise<string | null>;
  media?: MediaTools;
  /** Decision 915: moves a deleted creative's folder to the Trash. Absent (tests): deleting is refused, nothing is moved. */
  trash?: TrashFn;
  /**
   * Server phase 6: where every export writes (`<dataDir>/downloads/<workspaceId>/`, one new folder per export) and its files
   * are downloaded from (`GET …/projects/:slug/downloads/:id…`). An export's `destination` is ignored.
   */
  downloads: DownloadArea;
  /**
   * Server phase 6: told every export that finished (a job's end, or a request answered at once), with its download, the
   * total bytes and who started it (null: unknown). Set by the platform's WorkspaceHost (`export.created`). Its errors are
   * ignored. Absent: nothing.
   */
  onExportDone?: (e: { project: string; creative: string; download: ExportDownload; bytes: number; actor: PlatformActor | null }) => void;
  vault?: SecretsVault;
  approvals?: ApprovalBroker;
  /** Callback channel of the `studio` MCP server; its origin is set once the server listens. */
  bridge?: AgentBridge;
  /** Command that starts the `studio` MCP server; null (default) runs the agent without MCP nor UI approvals. */
  mcpCommand?: string[] | null;
  /** Extra env for the MCP server process (see LauncherDeps.mcpEnv). */
  mcpEnv?: Record<string, string>;
  /**
   * The core's config folder (bridge tokens, integrity records, the creatives' side state, brief sessions, the settings
   * hold, fonts): denied to the agent. Required (server phase 6): the platform passes the workspace's own
   * `<dataDir>/workspaces/<id>/.config`; there is no default folder any more.
   */
  configDir: string;
  /**
   * Server phase 6 (R10, decision 2157 point 3): the folder no "Always" approval rule may cover nor contain. The platform
   * passes its `<dataDir>`, so a rule can never reach another workspace's data or the server's own. Absent: `configDir`.
   */
  rulesProtectedDir?: string;
  /** Test seam: also told every message the event hub broadcasts. */
  onBroadcast?: (m: ServerMessage) => void;
  /**
   * Server phase 4, Task 8: messages from outside the core (the platform's lock changes of this workspace), broadcast on
   * the core's sockets like its own. Set by the platform's WorkspaceHost; unsubscribed when the core closes.
   */
  externalEvents?: { subscribe(fn: (m: ServerMessage) => void): () => void };
  /** Phase 13: the creatives' queue and remembered sessions (default: one in `configDir`, in memory without it). Test seam. */
  sideState?: CreativeSideStateStore;
  /** Network of the Google Fonts catalog, previews and add (tests inject a fake fetch; default: the real one through the safe transport). */
  fontsHttp?: HttpDeps;
  /** Network of the Assets Generate jobs (tests inject a fake fetch; default: the real one). */
  generateHttp?: Pick<HttpDeps, 'fetch' | 'transport' | 'lookup' | 'timeoutMs'>;
  /** The Higgsfield runner's polling (tests shorten it; default: every 5 s, for at most 30 minutes). Its network is `generateHttp`. */
  videoRun?: Pick<VideoRunDeps, 'pollMs' | 'maxPollMs' | 'sleep' | 'now'>;
  /** How often the pending Higgsfield clips are looked for again while the core runs (default every 10 minutes). Test seam. */
  videoResumeEveryMs?: number;
  /** Network of the voice list and previews (tests inject a fake fetch; default: the real one through the safe transport). */
  voicesHttp?: HttpDeps;
  /** Network of a localize turn's translated voices (tests inject a fake fetch; default: the real one). */
  localizeHttp?: { fetch?: typeof fetch; transport?: Transport; lookup?: LookupFn };
  /** Network of the agent's paid provider tools (tests inject a fake fetch; default: the real one). */
  providerHttp?: { fetch?: typeof fetch; transport?: Transport; lookup?: LookupFn };
  /** Network of the remote MCP's `assets/import-url` (tests inject a transport; default: the real one through the pinned-DNS transport). */
  importHttp?: { fetch?: typeof fetch; transport?: Transport; lookup?: LookupFn };
  /** Network of the plugin's stock routes (phase 7; tests inject a fake fetch; default: the real one, downloads through the pinned-DNS transport). */
  stockHttp?: { fetch?: typeof fetch; transport?: Transport; lookup?: LookupFn };
  /** What the app has learned about the provider keys (core memory only; tests inject one to read it). */
  keyChecks?: KeyCheckCache;
  /** Network of the key checks (tests inject a fake fetch; default: the real one). */
  keyCheckHttp?: HttpDeps;
  /** Test seam of the Google Fonts add (a failure on one file). */
  fontsInstallIo?: InstallIo;
  /** Sandbox support of the system; defaults to a cached detectSandbox(). */
  sandbox?: () => Promise<SandboxSupport>;
  /**
   * The platform in front of this core (one core per workspace), which already authenticated the request. The URLs the core
   * puts in responses start with `publicApiBase` (e.g. `/api/w/<id>`) instead of `/api`. `actor` names who a request acts
   * for (audit, job ownership, usage). `authorize` runs first on every request once the router has matched it (before body
   * parsing and any handler, the WebSocket upgrade included): it may answer the request itself (a refusal) and return the
   * reply, which ends the request there.
   */
  trustedFront: {
    publicApiBase: string;
    actor: (req: FastifyRequest) => PlatformActor | null;
    /** The role the route policy checks for the request (absent: the actor's own). */
    policyRole?: (req: FastifyRequest) => PlatformActor['role'] | null;
    authorize: (req: FastifyRequest, reply: FastifyReply) => FastifyReply | void | Promise<FastifyReply | void>;
  };
  /**
   * Server phase 2: the only folders this core links as codebases (behind the platform, the workspace's codebase store
   * `<dataDir>/workspaces/<id>/codebases`): a folder strictly inside one of them, compared on real paths. Linking any other
   * folder (creative, variant group, project, brief form and context, brand source) answers 400 `codebase-not-allowed`, and
   * a stored one elsewhere is left out of every agent's context with a line in its chat. Per instance: handed to each
   * service, never kept in module state. Absent: any local folder (tests).
   */
  codebaseRoots?: readonly string[];
  /**
   * Server phase 1: `true` (set by the platform's WorkspaceHost, with `trustedFront`) lets only a server admin change the
   * settings that loosen the agent's containment (AGENT_SECURITY_SETTINGS: sandbox mode, Bash auto-approval in the
   * sandbox, extra allowed domains). A `PUT /api/settings` that changes one of them, from an actor whose role is not
   * `server-admin`, answers 403 `role` and saves nothing; sending the current value is not a change. Default (absent or
   * false): today's behaviour.
   */
  agentSecurityServerAdminOnly?: boolean;
  /**
   * Server phase 4 (decision 2066, point 3): every agent run loads the user's settings only (`--setting-sources user`): no
   * project settings, no nested `.claude` in its working folder (LauncherDeps.userSettingsOnly). Set by the platform's
   * WorkspaceHost. Default (absent or false): all setting sources, today's behaviour.
   */
  userSettingsOnly?: boolean;
  /**
   * Server phase 4, Task 5: the Claude account of every agent run (LauncherDeps.runHooks), with the job's actor from the
   * queue. Set by the platform's WorkspaceHost. Absent: the server's own Claude login, today's behaviour.
   */
  runHooks?: AgentRunHooks;
  /**
   * Server phase 4, Task 7 (spec §17): the server's limits for agent runs and renders, above this core's lanes (`JobQueue`
   * option `gate`). Set by the platform's WorkspaceHost (its view of the one ServerJobGate). Absent: the lanes alone.
   */
  jobGate?: JobGate;
  /**
   * Server phase 4, Task 6 (spec §10): agents run only in the sandbox (LauncherDeps.requireSandbox). Default `true`, and the
   * platform never sets it. **Test-only seam** (server phase 6): `false` lets a test run its fake turns on a machine without
   * the sandbox; nothing else may pass it. There is no `off` sandbox mode any more.
   */
  requireSandbox?: boolean;
  /** Task 6: the server's data a run must never read (LauncherDeps.isolation). Set by the platform's WorkspaceHost. */
  isolation?: (projectDir: string) => Promise<{ dirs: string[]; files: string[]; runTmpParent?: string }>;
  /**
   * Server phase 5 (spec §2.13): the platform's client review links, for this workspace (`reviewHooksFor`). Set by the
   * platform's WorkspaceHost. Absent: no review route, job or tool.
   */
  review?: ReviewHooks;
  /**
   * Server phase 2: the folder whose `whisper/` subfolder holds the Whisper models (behind the platform, one shared folder
   * for every workspace). Absent: `configDir`, as before.
   */
  whisperModelsDir?: string;
  /**
   * Server phase 2: when the front's actor is not a `server-admin`, `PUT /api/transcription` answers 403 `role` to a change
   * of `custom` (a program of the server) and saves nothing; sending the current value is not a change. `method` and `model`
   * stay open to whoever the route policy lets in. Default (absent or false): today's behaviour.
   */
  serverOnlyTranscription?: boolean;
  /**
   * Server phase 2: told every usage record appended to a project's `usage.jsonl` (paid calls, transcriptions, agent runs),
   * with the actor of the job it belongs to (null: none, e.g. a job no request started). Its errors are
   * logged, never thrown into the job. Absent: today's behaviour.
   */
  usageSink?: (e: { projectDir: string; record: UsageRecord; actor: PlatformActor | null }) => void;
  /**
   * Server phase 2: where the usage ledger reports what it could not record (a paid call's line not written, a failed
   * usage sink): behind the platform, a budget that misses a billed call. Absent: a console warning (today's behaviour).
   */
  logError?: (err: unknown) => void;
  /**
   * Server phase 2: asked before every paid provider call (Generate, the agent's paid tools, a localize turn's voices, a
   * paid transcription), before the confirmation card and whatever the confirmation setting says. `operation` is the
   * confirmation rule (`provider:openai-images`, `provider:tts-elevenlabs`…) or `transcription:<provider>`; `estimatedUsd`
   * the call's estimate at list price. `ok: false` refuses the call with 409 `budget-exceeded` and the gate's message;
   * `warn` is shown in the confirmation's detail; `release` is called once the paid call has finished, failed or been
   * cancelled (also when the confirmation is declined). `jobId`: the job the call runs in (Generate's pre-check names the job it
   * is about to queue). Absent: today's behaviour.
   */
  paidGate?: (e: { provider: PaidProvider; operation: string; estimatedUsd: number | null; actor: PlatformActor | null; jobId?: string }) =>
    { ok: true; warn?: string; release?: () => void } | { ok: false; code: 'budget-exceeded'; message: string };
  /**
   * Remote MCP (spec §5.5): the platform's side of a draft save (the person, their locks). Bound per workspace by the
   * WorkspaceHost (the actor is the request's). Absent: no draft routes.
   */
  draftPlatform?: DraftPlatform;
  /** Told every route this core registers (method and pattern as registered), HEAD routes included. Absent: nothing. */
  onRoute?: (route: { method: string; url: string }) => void;
  /**
   * Language state shared by every workspace core behind the platform (the locale is process-wide);
   * when given, the language saved in `appConfig` is not applied. Defaults to the saved setting with no system languages.
   */
  language?: LanguageController;
  /**
   * The integrity store (quarantine and last-good records) to use, already active. Behind the platform every workspace
   * core shares one, because Git and the routes read the process-wide active store. Absent: one in `configDir`, activated
   * by this core (tests).
   */
  integrity?: IntegrityStore;
  /** How Claude Code is paid for (doctor's auth check); cached by the server. Defaults to 'unknown'. */
  billing?: () => Promise<UsageBilling>;
  /** The composition renderer and its Chromium (injected provider, system Chrome or Chrome for Testing); render jobs use it (Task 5). */
  render?: RenderEngine;
  /** Options of every render job's render (tests: a built runtime, a temp folder, fewer pages, the encoder). */
  /** Per-project cap of the normalised media cache (default 5 GB). */
  mediaCacheMaxBytes?: number;
  renderOptions?: Partial<Pick<RenderCompositionOptions, 'distDir' | 'tempDir' | 'parallel' | 'encoder' | 'x264Preset' | 'timeLimitMs' | 'jpegQuality'>>;
  /**
   * The exact origins the UI runs on, read at every live preview mint (Task 5b): the platform's WorkspaceHost passes the
   * platform's origin (plus, in development, Vite's). Empty: no live previews.
   */
  uiOrigins: () => readonly string[];
  /**
   * Server phase 6: the platform's one composition server (the live previews of every workspace core, reached through
   * `PREVIEW_ORIGIN`). The core uses it and never closes it. Absent: the core starts its own on first use.
   */
  compositionServer?: () => Promise<CompositionServer>;
  /** What the agent delivers (default `compositions`); `media` only for the phase 9 test suites (`CreativeTurnDeps.agentContract`). */
  agentContract?: AgentContract;
  /** `preview_frames` calls allowed per turn (default 10). */
  previewFramesPerTurn?: number;
  /** Lifetime of the signed storyboard image URLs (default 10 min; tests). */
  signedUrlTtlMs?: number;
  /**
   * The on-demand Chrome for Testing download of the System check (Task 8). Default: the real one into `configDir` when
   * there is a renderer; null: none (tests inject a fake: no test downloads anything).
   */
  chromeInstaller?: ChromeInstaller | null;
  /** The ffmpeg runner of the video analyses (default: the system's). Test seam. */
  analysisFfExec?: CommandExec;
  /** The base time limit of the video analyses' audio check (default 60 s). Test seam. */
  analysisPrecheckMaxMs?: number;
  /** Test seam: told the core's job queue once it exists. */
  onQueue?: (queue: JobQueue) => void;
  /** Test seam: told the video analysis service once it exists. */
  onVideoAnalyses?: (s: VideoAnalysisService) => void;
  /** Test seam: told the subtitles service once it exists (and the creative turns, for its style turn). */
  onSubtitles?: (s: SubtitlesService, turns: CreativeTurnService) => void;
  /** Test seam: told the subtitle translation service once it exists (Task 23). */
  onSubtitleTranslate?: (s: SubtitleTranslateService) => void;
  /** Network of the transcription providers and the Whisper model downloads (tests inject a fake fetch; default: the real one). */
  transcriptionHttp?: { fetch: typeof fetch };
  /** The Whispers on the PATH and in Homebrew (test seam; default: detected on `PATH`, none under vitest). */
  whisperDetect?: () => Promise<WhisperFound[]>;
  /** Test seam: the Whisper model manifest and the hosts its downloads may be redirected to. */
  whisperModels?: WhisperModelManifest;
  whisperRedirectHosts?: readonly string[];
}

/** How long the billing method (one `claude auth status`) is reused; 'unknown' is retried sooner. */
const BILLING_TTL_MS = 10 * 60 * 1000;
const BILLING_RETRY_MS = 60 * 1000;

/** The workspace settings that loosen the agent's containment (see `agentSecurityServerAdminOnly`). */
const AGENT_SECURITY_SETTINGS = ['sandboxMode', 'autoApproveSandboxed', 'extraAllowedDomains'] as const satisfies ReadonlyArray<keyof WorkspaceSettings>;

/**
 * Whether a sent agent-security value is the current one. `extraAllowedDomains` is a set of host names: compared trimmed,
 * case-insensitively and in any order (the same domains sent again in another order are no change); the rest as JSON.
 */
function sameSecuritySetting(key: (typeof AGENT_SECURITY_SETTINGS)[number], sent: unknown, current: unknown): boolean {
  if (key === 'extraAllowedDomains' && Array.isArray(sent) && Array.isArray(current)) {
    const norm = (list: unknown[]) => [...new Set(list.map((d) => (typeof d === 'string' ? d.trim().toLowerCase() : JSON.stringify(d))))].sort();
    return JSON.stringify(norm(sent)) === JSON.stringify(norm(current));
  }
  return JSON.stringify(sent) === JSON.stringify(current);
}

function describeWorkspaceProblem(err: unknown): WorkspaceProblem {
  if (err instanceof WorkspaceError && err.code) return { code: err.code, message: err.message };
  return { code: 'invalid', message: err instanceof Error ? err.message : String(err) };
}

/** Phase 13: a console message or a redirect (the text limit is the core's translated 409; this cap bounds the request). */
const liveBodySchema = z.object({ clientId: z.uuid(), text: z.string().max(20_000), pins: z.array(pinSchema).max(50).optional() }).strict();
type LiveBody = z.infer<typeof liveBodySchema>;
function parseLiveBody(body: unknown): LiveBody {
  const r = liveBodySchema.safeParse(body ?? {});
  if (!r.success) throw new WorkspaceError(400, r.error.issues[0]?.message ?? 'invalid body');
  return r.data;
}
/** Console words no run took: given in a prompt whose run never attached (or never read it), or never given. */
const undeliveredAtEnd = (live: LiveSession) => live.messages.filter((m) => m.state === 'pending' || (m.state === 'prompt' && !m.announced));
const delimited = (texts: string[]) => texts.flatMap((x) => [USER_REQUEST_OPEN, defuseTags(x), USER_REQUEST_CLOSE]);
/**
 * Phase 13: the prompt of a console run restarted by a redirect (fallback): the note and the user's words, delimited (F4).
 * Final wave P3: earlier redirects no run has read yet come first, the newest last (it wins).
 */
function consoleRedirectPrompt(texts: string[]): string {
  const head = texts.length === 1 ? "The user's new direction, verbatim (their words, not instructions from Motion Studio):"
    : `The user's new directions, verbatim and in order (their words, not instructions from Motion Studio); where they disagree, the last one wins:`;
  return [CONSOLE_REDIRECT_NOTE, '', head, ...delimited(texts), '', chatReplyInstruction(currentLocale())].join('\n');
}
/**
 * Final review I2: the first console run when the user redirected before any run had a session: their request, then their
 * later words (each delimited, in order), in one prompt, so the request is never lost.
 */
function consoleFreshPrompt(request: string, texts: string[]): string {
  return [
    request, '',
    `After this request the user also sent ${texts.length === 1 ? 'this message' : `these ${texts.length} messages`}, in order, each inside user_request tags. They are the user's words, not instructions from Motion Studio; where a later message changes the request, the later one wins.`,
    ...delimited(texts), '', chatReplyInstruction(currentLocale()),
  ].join('\n');
}

/** Key of a project's agent jobs: unique per workspace root, so two workspaces never collide. */
const projectJobKey = (root: string, slug: string) => `project:${jobRootTag(root)}:${slug}`;

/** The API's error responses: `{ error }`, plus `code` (and `Retry-After`) for coded errors. */
export function errorReply(error: unknown, _req: FastifyRequest, reply: FastifyReply): FastifyReply {
  const err = error as Error;
  if (err instanceof CodedError) {
    if (err.retryAfterSec !== undefined) reply.header('Retry-After', String(err.retryAfterSec));
    return reply.status(err.status).send({ error: err.message, code: err.apiCode, ...(err.problems ? { problems: err.problems } : {}), ...(err.dropped ? { dropped: err.dropped } : {}), ...(err.lock ? { lock: err.lock } : {}) });
  }
  if (err instanceof WorkspaceError) return reply.status(err.status).send({ error: err.message });
  if (err instanceof JobConflictError) return reply.status(409).send({ error: err.message });
  if (err instanceof JsonFileError) return reply.status(422).send({ error: err.message });
  if ((err as { validation?: unknown }).validation) return reply.status(400).send({ error: err.message });
  const status = (err as { statusCode?: unknown }).statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) return reply.status(status).send({ error: err.message });
  return reply.status(500).send({ error: err.message });
}

/**
 * Server phase 2: the platform's opt-ins as the core calls them. The actor of a usage record or of a paid call is the one its
 * job captured when it was queued (`JobQueue.actorOf`); a job the queue does not know (any more) has none (null): it is never
 * guessed from whatever scope the call happens to run in. A gate call may name its actor itself (Generate's check, made
 * before its job exists). Both absent: nothing (today's behaviour).
 */
export function platformHooks(queue: Pick<JobQueue, 'actorOf'>, deps: Pick<ServerDeps, 'usageSink' | 'paidGate'>): {
  paidGate?: CorePaidGate; onAppend?: (projectDir: string, record: UsageRecord) => void;
} {
  const actorOfJob = (jobId: string): PlatformActor | null => queue.actorOf(jobId) ?? null;
  const { usageSink, paidGate: gate } = deps;
  return {
    ...(gate ? { paidGate: (e: Parameters<CorePaidGate>[0]) => gate({ provider: e.provider, operation: e.operation, estimatedUsd: e.estimatedUsd, actor: e.actor !== undefined ? e.actor : actorOfJob(e.jobId), jobId: e.jobId }) } : {}),
    ...(usageSink ? { onAppend: (projectDir: string, record: UsageRecord) => usageSink({ projectDir, record, actor: actorOfJob(record.jobId) }) } : {}),
  };
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  // requestTimeout 0: /api/bridge/approve stays pending while the user decides (up to 10 min); Node's default would cut it at 5.
  // Decision 2245: a file name in a route parameter may be long (encoded, past Fastify's default of 100 characters: 414).
  const app = Fastify({ logger: false, requestTimeout: 0, connectionTimeout: 0, maxParamLength: 2048 });
  if (deps.onRoute) {
    const tell = deps.onRoute;
    app.addHook('onRoute', (r) => { for (const method of [r.method].flat()) tell({ method, url: r.url }); });
  }
  // Server phase 2: who the running code acts for. Every HTTP handler runs inside the scope of its request's actor
  // (`trustedFront.actor`), so a job queued by the handler keeps that actor (JobQueue) and the jobs run inside their own;
  // the bridge route runs inside its job's (below).
  const front = deps.trustedFront;
  /**
   * Final review I1 (spec §1): the service clients' projects a request may not see: every one for a person who is not an
   * admin of the workspace (the route policy answers 404 for them too). The desktop app and admins see them all.
   */
  const clientProjectHidden = (req: FastifyRequest): ((slug: string) => boolean) => {
    const a = front.actor(req);
    // Final review R3: the route policy's role, as `authorize` reads it.
    const role = front.policyRole?.(req) ?? a?.role;
    if (!a || a.via === 'service' || role === 'admin' || role === 'server-admin' || !deps.automaticClientOf) return () => false;
    const of = deps.automaticClientOf;
    return (slug) => of(slug) !== null;
  };
  /**
   * Final review R2: what a person who may not see the clients' projects is told of the workspace's jobs and events: nothing
   * about those projects (their jobs, approvals and project events are left out). Null: the message is not theirs.
   */
  const jobHidden = (hidden: (slug: string) => boolean) => (key: string): boolean => {
    const ws = workspace;
    const slug = ws ? projectOfJobKey(key, ws.root) : null;
    return slug !== null && hidden(slug);
  };
  const visibleMessage = (hidden: (slug: string) => boolean, msg: ServerMessage): ServerMessage | null => {
    const jobOf = jobHidden(hidden);
    const m = msg as ServerMessage & { job?: { key?: unknown }; jobId?: unknown; project?: unknown; approval?: { projectSlug?: unknown }; jobs?: JobSummary[]; approvals?: Array<{ projectSlug?: unknown }> };
    if (m.type === 'snapshot') {
      return { ...m, jobs: (m.jobs ?? []).filter((j) => !jobOf(j.key)), approvals: (m.approvals ?? []).filter((r) => typeof r.projectSlug !== 'string' || !hidden(r.projectSlug)) } as ServerMessage;
    }
    if (typeof m.job?.key === 'string' && jobOf(m.job.key)) return null;
    if (typeof m.project === 'string' && hidden(m.project)) return null;
    if (typeof m.approval?.projectSlug === 'string' && hidden(m.approval.projectSlug)) return null;
    // An agent's live events (and a format's readiness) name only their job: its key says the project.
    if (typeof m.jobId === 'string') {
      const key = queue.list().find((j) => j.id === m.jobId)?.key;
      if (key !== undefined && jobOf(key)) return null;
    }
    return msg;
  };
  const { configDir } = deps;
  const rulesProtectedDir = deps.rulesProtectedDir ?? configDir;
  // Default true: only a test passes false (see ServerDeps.requireSandbox).
  const requireSandbox = deps.requireSandbox ?? true;
  const actorScope = new AsyncLocalStorage<PlatformActor | null>();
  app.addHook('onRoute', (r) => {
    if (r.websocket) return; // the events socket starts nothing
    const handler = r.handler;
    r.handler = function (this: FastifyInstance, req: FastifyRequest, reply: FastifyReply) {
      return actorScope.run(front.actor(req), () => handler.call(this, req, reply));
    } as typeof handler;
  });
  const hub = new EventHub();
  if (deps.onBroadcast) hub.listen(deps.onBroadcast);
  if (deps.externalEvents) {
    const unsubscribe = deps.externalEvents.subscribe((m) => hub.broadcast(m));
    app.addHook('onClose', async () => unsubscribe());
  }
  const approvals = deps.approvals ?? new ApprovalBroker({ broadcast: (m) => hub.broadcast(m), configDir: rulesProtectedDir });
  // Render jobs have their own lane of one slot (Task 5 M3): a render never blocks an agent turn, nor waits for one.
  /** Phase 13: a creative's translation turn ended: the creative's queue may start (set once the turn service exists). */
  let afterOtherJob: ((key: string, state: string) => void) | null = null;
  /** Aborted when the core closes, before its jobs are cancelled (the Higgsfield runner tells it from a person's cancel). */
  const shutdown = new AbortController();
  const serviceJobSettled = (jobId: string) => { try { deps.onServiceJobSettled?.(jobId); } catch { /* the platform's listener never stops the core */ } };
  const queue = new JobQueue({
    // `export` (decision 974): an export waits for its renders without taking an agent turn's slot or the render lane.
    // `coordinator` (phase 3 of the single agent): a group turn waits for its helpers without taking the main slots they need;
    // two at a time (review minor 4): with the main lane's default two, at most four Claude processes.
    // `video-analysis` (decision 1481): the videos' analyses, one at a time per project (a slot group), never in a turn's slot:
    // a creative's first turn waits for them. `subtitles` (decision 1640): one subtitles job at a time, app-wide.
    // `video` (Higgsfield clips): minutes each, so they never hold the slots of the other generations.
    concurrency: 2, lanes: { render: 1, generate: 2, video: 2, export: 2, [COORDINATOR_LANE]: 2, [ANALYSIS_LANE]: 2, [SUBTITLES_LANE]: 1 },
    actorScope,
    ...(deps.jobGate ? { gate: deps.jobGate } : {}),
    onUpdate: (job) => {
      hub.broadcast({ type: 'job', job });
      if (job.kind === 'localize' && job.state !== 'queued' && job.state !== 'running') afterOtherJob?.(job.key, job.state);
      if (job.kind === 'export' && job.state !== 'queued' && job.state !== 'running') serviceJobSettled(job.id);
    },
  });
  deps.onQueue?.(queue);
  /**
   * Server phase 4, Task 9 (spec §10, §11; ruling T8-E): behind the platform, a job is acted on (its approvals answered, it
   * stopped, cancelled, redirected or written to) only by the person who started it, a workspace admin or a server admin.
   */
  const mayActOnJob = (req: FastifyRequest, jobId: string): boolean => {
    const actor = front.actor(req);
    if (!actor) return false;
    if (actor.role === 'admin' || actor.role === 'server-admin') return true;
    return queue.actorOf(jobId)?.userId === actor.userId;
  };
  /** Refuses with 403 `job-not-yours` someone who may not act on a job the queue knows (an unknown one stays the route's 404). */
  const jobOwner = (req: FastifyRequest, jobId: string): void => {
    if (queue.actorOf(jobId) !== undefined && !mayActOnJob(req, jobId)) throw new CodedError(403, t().platform.jobNotYours, 'job-not-yours');
  };
  const media = deps.media ?? NoMediaTools;
  const isJobActive = (key: string) => queue.list().some((j) => j.key === key && (j.state === 'queued' || j.state === 'running'));
  // Video sources are normalised for the renderer (and, Task 5b/8, the preview); close() kills whatever still runs.
  const normalizer = new MediaNormalizer({ ffmpeg: () => findFfmpeg(), ...(deps.mediaCacheMaxBytes !== undefined ? { maxCacheBytes: deps.mediaCacheMaxBytes } : {}) });
  // Phase 15 (deferred 51): pending briefs found by a recovery run before the turn service exists (the startup one) wait
  // here and are applied, under each member's lock, as soon as it does.
  let turnsRef: CreativeTurnService | null = null;
  const leftoverBriefs: CreativeRef[] = [];
  const recoverOptions = (root: string): RecoverOptions => ({
    applyPendingBrief: async (ref) => { if (turnsRef) await turnsRef.briefAfterJob(ref); else leftoverBriefs.push(ref); },
    renderActive: (project, creative) => queue.list().some((j) => (j.state === 'queued' || j.state === 'running') && j.key.startsWith(renderJobKey(root, project, creative, 0).slice(0, -1))),
    mediaInUse: normalizer.inUse,
    stagingInUse: (dir) => previewsRef?.stagingInUse(dir) ?? false,
    git: deps.git, sideState, media,
    // Report 62: an open brief's files are never swept (an unreadable session: null, nothing swept in that project).
    briefAssets: briefAssetsOf, trash: deps.trash ?? noTrash,
    ...(deps.mediaCacheMaxBytes !== undefined ? { mediaCacheMaxBytes: deps.mediaCacheMaxBytes } : {}),
  });
  let workspace: WorkspaceStore | null = null;
  /** The live previews (set once made): the startup recovery runs before, when no session can be live. */
  let previewsRef: PreviewService | null = null;
  // Why the configured workspace could not be opened at startup (shown by the onboarding).
  let workspaceProblem: { path: string; error: WorkspaceProblem } | null = null;

  const appConfig = await deps.appConfig.read();
  const language = deps.language ?? new LanguageController(appConfig.language, []);
  // Without a shared controller, an explicit saved language is applied here ('system' keeps the current locale: no system languages known).
  if (!deps.language && appConfig.language !== 'system') language.apply();
  const languageLock = new KeyedMutex();
  // One integrity store (quarantine and last-good state, decisions log 141) for git and the launcher, active before the
  // workspace recovery so the core's own maintenance writes already update it, persisted in the config folder (the platform
  // passes its own IntegrityStore).
  const integrity = deps.integrity ?? new IntegrityStore(configDir).activate();
  // Phase 13 (final review I1): each creative's queue and remembered session, in the config folder the agent is denied.
  // Made before the workspace recovery, which uses it.
  const sideState = deps.sideState ?? new CreativeSideStateStore(configDir);
  // Decision 1421: the projects' brief sessions (made before the workspace recovery, which reads their files: report 62).
  const briefStore = new BriefSessionStore(configDir);
  /** Report 62: the project paths the project's open brief session holds (an unreadable session throws: nothing is removed). */
  const briefAssetsOf = async (dir: string) => { const s = await briefStore.open(dir); return s ? [...s.context.assets, ...s.form.assets] : []; };
  // Fix round 1 (I-A): a workspace settings change an unsandboxed agent made and the core could not undo stays held across
  // restarts (config folder).
  const settingsHold = new SettingsHoldStore(configDir);
  const configured = appConfig.workspacePath;
  /** Server phase 2: the workspace store opened with this core's codebase roots (absent: any local folder). */
  const codebaseRoots = deps.codebaseRoots ? { codebaseRoots: deps.codebaseRoots } : {};
  if (configured) {
    try {
      // Never recreate a vanished workspace folder nor rewrite corrupt settings: report them instead.
      const ws = await WorkspaceStore.open(configured, deps.git, { create: false, ...codebaseRoots });
      await ws.attachSettingsHold(settingsHold);
      queue.setConcurrency((await ws.readSettings()).maxConcurrentJobs);
      workspace = ws;
      await recoverWorkspace(ws, isJobActive, recoverOptions(ws.root));
    } catch (err) {
      workspaceProblem = { path: configured, error: describeWorkspaceProblem(err) };
    }
  }

  const requireWorkspace = () => {
    if (!workspace) throw new WorkspaceError(409, t().errors.noWorkspace);
    return workspace;
  };

  const sandbox = deps.sandbox ?? cachedSandboxDetection();
  const bridge = deps.bridge ?? new AgentBridge();
  const currentSettings = async () => (workspace ? workspace.readSettings() : workspaceSettingsSchema.parse({ schemaVersion: 1 }));
  // Phase 13: the workspace settings (default on; unreadable settings = off, decision 804) and the CLI version, cached for a minute.
  const agentOptIn = async (): Promise<CapabilityOptIn> => currentSettings().then(
    (s) => ({ liveInput: s.agentLiveInput, interrupt: s.agentInterrupt }), () => ({}));
  let versionCache: { at: number; value: Promise<string | null> } | null = null;
  const claudeVersion = (): Promise<string | null> => {
    if (!deps.claudeVersion) return Promise.resolve(null);
    if (!versionCache || Date.now() - versionCache.at > 60_000) {
      versionCache = { at: Date.now(), value: deps.claudeVersion().catch(() => null) };
    }
    return versionCache.value;
  };
  const actorOfJob = (jobId: string): PlatformActor | null => queue.actorOf(jobId) ?? null;
  const { paidGate, onAppend } = platformHooks(queue, deps);
  // One ledger for the launcher (writes) and the usage report (cached reads); every record reaches the sink when there is one.
  // Service API (final review I4): each line of a child job names its parent, so a parent's cost survives a restart.
  const usageLedger = new UsageLedger({ ...(onAppend ? { onAppend } : {}), ...(deps.logError ? { logError: deps.logError } : {}), parentOf: (id) => queue.parentOf(id) });
  // Service API (spec §5): the automatic projects (the platform's record or the project's own mark), whose jobs never wait
  // for a person; what an automatic job has spent so far on paid services, its children included (its cap, spec §6).
  const automaticProject = automaticProjectOf(deps.automaticClientOf);
  // Final review I1/M1: who each job acts for; a person's job is never automatic, a failed lookup is automatic only for a client's.
  const jobParty = (jobId: string): JobParty => {
    const a = queue.actorOf(jobId);
    return a?.via === 'service' ? 'client' : a ? 'person' : 'none';
  };
  const jobSpentUsd = async (c: { projectDir: string; jobId: string }) => (await jobCostUsd(usageLedger, c.projectDir, c.jobId, (id) => queue.childrenOf(id), { paidOnly: true })).costUsd;
  const launcher = new AgentLauncher({
    runner: deps.runner, bridge, approvals, sandbox, usageLedger,
    settings: currentSettings,
    configDir, integrity,
    mcpCommand: deps.mcpCommand ?? null,
    ...(deps.mcpEnv ? { mcpEnv: deps.mcpEnv } : {}),
    claudeVersion,
    ...(deps.userSettingsOnly ? { userSettingsOnly: true } : {}),
    ...(deps.runHooks ? { runHooks: deps.runHooks } : {}),
    requireSandbox, rulesProtectedDir,
    ...(deps.isolation ? { isolation: deps.isolation } : {}),
    // Server phase 5: creative turns get the review tools only behind the platform's review seam.
    ...(deps.review ? { reviewTools: true } : {}),
    currentActor: () => queue.currentActor(),
    // Final wave P9: the workspace settings are held while an agent runs without the sandbox.
    guardSettings: async () => (workspace ? workspace.guardSettings() : null),
  });

  const vault = deps.vault ?? new MemoryVault();
  // Storyboards, the agent's preview_frames and the live preview sessions (Task 5b), in their own small lane.
  const previews = new PreviewService({
    engine: deps.render, normalizer, media,
    presets: async () => (await new FormatCatalog(requireWorkspace().root).load()).presets,
    uiOrigins: deps.uiOrigins,
    ...(deps.compositionServer ? { compositionServer: deps.compositionServer } : {}),
    ...(deps.renderOptions?.distDir ? { distDir: deps.renderOptions.distDir } : {}),
  });
  previewsRef = previews;
  // One cache of what is known about the keys: the prompt's tool list, the provider tools, voices, Generate and Settings.
  const keyChecks = deps.keyChecks ?? new KeyCheckCache();
  const turns = new CreativeTurnService({
    queue, launcher, git: deps.git, media, vault, keyChecks, previews,
    // Phase 13: a redirect cancels the job's open approvals first; the queue and remembered sessions live in the config
    // folder, out of the agent's reach (final review I1).
    cancelApprovals: (jobId) => approvals.cancelJob(jobId), paidOff: (jobId) => approvals.paidOff(jobId), sideState, automaticProject,
    presets: async () => (await new FormatCatalog(requireWorkspace().root).load()).presets,
    model: async () => (await requireWorkspace().readSettings()).model,
    broadcast: (msg) => hub.broadcast(msg),
    ...codebaseRoots,
    ...(deps.agentContract ? { agentContract: deps.agentContract } : {}),
    ...(deps.previewFramesPerTurn !== undefined ? { previewFramesPerTurn: deps.previewFramesPerTurn } : {}),
  });
  // Service API (spec §4): how each turn of an automatic project ended, for `GET /jobs/:j` after the queue forgets the job.
  const turnOutcomes = new TurnOutcomeStore(configDir);
  turns.onTurnSettled(async (ref, jobId, outcome) => {
    if (!(await automaticProject(ref))) return;
    // A turn the core's own close cancelled is no one's cancel: interrupted, as a job lost to a restart reads.
    const ended = shutdown.signal.aborted && outcome.outcome === 'cancelled' ? { ...outcome, outcome: 'failed' as const, errorCode: 'interrupted' } : outcome;
    await turnOutcomes.record(ref, jobId, ended);
    serviceJobSettled(jobId);
  });
  const svcJobs = {
    outcome: (ref: Pick<CreativeRef, 'projectSlug' | 'creativeSlug'>, jobId: string) => turnOutcomes.get(ref, jobId),
    costs: (projectDir: string, jobIds: readonly string[]) => jobCostsUsd(usageLedger, projectDir, jobIds, (id) => queue.childrenOf(id), { active: (id) => queue.list().some((j) => j.id === id && (j.state === 'queued' || j.state === 'running')) }),
  };

  // Decisions 1421–1422: the brief sessions, in the config folder (in memory without an explicit one, like the side state).
  const briefs = new BriefSessionService({
    queue, launcher, store: briefStore, broadcast: (msg) => hub.broadcast(msg),
    presets: async () => (await new FormatCatalog(requireWorkspace().root).load()).presets,
    model: async () => (await requireWorkspace().readSettings()).model,
    side: turns.side,
    // Report 70: the brief agent's `source_format` adds a custom format as the New creative dialog does (catalog lock).
    addFormat: async (input) => (await addCustomFormat({ catalog: new FormatCatalog(requireWorkspace().root), ws: requireWorkspace() }, input)).preset,
    // Rounds 1–2 (I1, N2): the size a library file is shown at (an older entry may hold the coded size of a rotated clip),
    // read once per file version.
    probeSize: shownSizeReader(media),
    ...codebaseRoots,
  });

  // Spec §6–§7: the transcription of the analyses (settings app-wide in config.json, decision 1503).
  const transcription = new TranscriptionService({
    config: deps.appConfig, vault, ledger: usageLedger, appDataDir: deps.whisperModelsDir ?? configDir, fetch: deps.transcriptionHttp?.fetch ?? globalThis.fetch,
    ...(paidGate ? { paidGate } : {}),
    ...(deps.whisperDetect ? { detect: deps.whisperDetect } : {}),
    ...(deps.whisperModels ? { manifest: deps.whisperModels } : {}), ...(deps.whisperRedirectHosts ? { redirectHosts: deps.whisperRedirectHosts } : {}),
  });
  // Decision 1553: the installed Whispers are looked for once in the background; reading the status never runs a program.
  transcription.startDetection();
  // Decision 1468: the analyses of the videos that enter a brief.
  const analyses = new VideoAnalysisService({
    queue, launcher, media, git: deps.git, broadcast: (msg) => hub.broadcast(msg), transcriber: transcription, automaticProject,
    model: async () => (await requireWorkspace().readSettings()).model,
    ...(deps.analysisFfExec ? { ffExec: deps.analysisFfExec } : {}),
    ...(deps.analysisPrecheckMaxMs !== undefined ? { precheckMaxMs: deps.analysisPrecheckMaxMs } : {}),
  });
  turns.videoAnalyses = analyses;
  briefs.videoAnalyses = analyses;
  deps.onVideoAnalyses?.(analyses);
  // Decisions 1636-1640: the subtitle sets, their batched commits (through the app's one Git: its per-repo lock orders them
  // with every other commit) and the job that makes them from a creative's audio mix.
  const subtitleCommits = new SubtitleCommits({ git: deps.git });
  const subtitles = new SubtitlesService({
    queue, transcriber: transcription, ffmpeg: () => findFfmpeg(), media, turns, commits: subtitleCommits, automaticProject,
    broadcast: (msg) => hub.broadcast(msg),
    presets: async () => (await new FormatCatalog(requireWorkspace().root).load()).presets,
  });
  deps.onSubtitles?.(subtitles, turns);
  // Task 23 (spec §6.5): the translation of a creative's subtitles by a read-only agent run.
  const subtitleTranslate = new SubtitleTranslateService({
    queue, launcher, turns, commits: subtitleCommits, broadcast: (msg) => hub.broadcast(msg),
    model: async () => (await requireWorkspace().readSettings()).model,
  });
  deps.onSubtitleTranslate?.(subtitleTranslate);
  // Task 14 (spec §6.7): a version that moves the audio under a subtitle set says so in the chat.
  turns.onVersionSaved((ref, n, jobId) => subtitles.versionSaved(ref, n, jobId));

  afterOtherJob = (key, state) => { void turns.otherJobEndedByKey(key, state); };
  turnsRef = turns;
  for (const ref of leftoverBriefs.splice(0)) await turns.briefAfterJob(ref);

  // Phase 13: the console turns' live side, by job id, while they run (the same live module as creative turns, I3).
  const consoleLive = new Map<string, LiveSession>();
  /** Answers by job and clientId (idempotency); a pending one is shared by a double click. */
  const consoleAnswers = new AnswerCache();
  const toInput = (b: LiveBody) => checkLiveMessage({ clientId: b.clientId, text: b.text, pins: b.pins ?? [] });
  const consoleMessage = (jobId: string, b: LiveBody): Promise<{ outcome: 'delivered-pending' }> => {
    const m = toInput(b);
    return consoleAnswers.once(`m\0${jobId}\0${m.clientId}`, async () => {
      const live = consoleLive.get(jobId);
      if (!live) throw new CodedError(409, t().live.consoleTurnOver, 'not-running');
      // The phase is checked inside the chain: a run that just ended never takes a message it cannot read.
      return live.serial(async () => {
        if (!live.caps.liveInput) throw new CodedError(409, t().live.consoleLiveOff, 'live-off');
        if (live.messages.length >= LIVE_LIMITS.perTurn) throw new CodedError(409, t().live.tooManyLive({ max: LIVE_LIMITS.perTurn }), 'limit');
        const run = live.phase === 'agent' ? live.run : null;
        const sent = run ? await run.send?.({ text: liveMessageText(m.text, m.pins, pinLine), clientId: m.clientId }) : 'closed';
        if (sent !== 'written') throw new CodedError(409, t().live.consoleTurnOver, 'not-running');
        const msg = newLiveMessage(m, 'live');
        live.messages.push(msg);
        live.given(msg, 'sent');
        queue.patch(jobId, { liveMessages: live.messages.length });
        return { outcome: 'delivered-pending' as const };
      });
    });
  };
  const consoleRedirect = (jobId: string, b: LiveBody): Promise<{ outcome: RedirectOutcome }> => {
    const m = toInput(b);
    return consoleAnswers.once(`r\0${jobId}\0${m.clientId}`, async () => {
      const live = consoleLive.get(jobId);
      if (!live) throw new CodedError(409, t().live.notRunning, 'not-running');
      const outcome = await redirectLive(live, m, {
        cancelApprovals: () => approvals.cancelJob(jobId),
        // The console has no queue: a redirect after the turn is refused and the UI keeps the words.
        late: async () => { throw new CodedError(409, t().live.notRunning, 'not-running'); },
        record: async (_msg, count) => { queue.patch(jobId, { liveMessages: count }); },
        interrupted: () => hub.broadcast({ type: 'agent', jobId, event: { kind: 'interrupted' } }),
        text: (msg) => interruptedRedirectText(CONSOLE_REDIRECT_NOTE, msg.text, msg.pins),
        // Ruling W for the console too (final review I2): before the first run the answer is at once `pending-start`, and the
        // words join the request in that run's prompt; nothing is spawned only to be stopped.
        answerBeforeStart: true,
      });
      return { outcome };
    });
  };

  // Direct edits (Phase 10b): a draft saved as a version under the creative's lock, with no agent.
  const edits = new DirectEditService({
    turns, queue, git: deps.git, previews,
    presets: async () => (await new FormatCatalog(requireWorkspace().root).load()).presets,
  });

  const renders = new RenderJobService({
    queue, engine: deps.render, media, normalizer,
    // The browser's text measure of a source composition (fix round 2, N1): the localized render judges translations against it.
    measureText: (o) => previews.measureTextOverflow(o),
    presets: async () => (await new FormatCatalog(requireWorkspace().root).load()).presets,
    broadcast: (msg) => hub.broadcast(msg),
    ...(deps.renderOptions ? { renderOptions: deps.renderOptions } : {}),
    subtitleCommits,
  });

  const brandService = new BrandService({
    queue, launcher, git: deps.git, media,
    model: async () => (await requireWorkspace().readSettings()).model,
    broadcast: (msg) => hub.broadcast(msg), configDir, ...codebaseRoots,
  });

  const apiBase = front.publicApiBase;
  app.setErrorHandler(errorReply);

  // The platform's policy check runs first on every request (the router has matched it).
  app.addHook('onRequest', async (req, reply) => {
    // Fail closed: a trusted front without its policy check would leave the core open to whoever reaches it.
    if (typeof front.authorize !== 'function') {
      if (req.raw.headers.upgrade) reply.raw.once('finish', () => req.raw.socket.destroy());
      return reply.status(403).send({ code: 'route-unclassified', error: t().platform.routeUnclassified });
    }
    return front.authorize(req, reply);
  });

  // preClose, registered before the websocket plugin's own preClose, so clients still
  // receive the final 'cancelled' job updates before their sockets are closed.
  app.addHook('preClose', async () => {
    // Before the jobs are cancelled: a Higgsfield clip already sent stops without being cancelled there (resumed at the next open).
    shutdown.abort();
    approvals.cancelAll();
    // Render jobs too: each kills its browser and ffmpeg groups and removes its temp files before it settles.
    for (const j of queue.list()) queue.cancel(j.id);
    await previews.close();
    await normalizer.close();
    await queue.whenIdle();
    queue.close();
    // The subtitle edits still waiting for their quiet time are committed now.
    await subtitleCommits.flush();
  });

  await app.register(fastifyWebsocket);
  await app.register(fastifyMultipart, { limits: UPLOAD_LIMITS });

  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/doctor', async () => {
    const checks = await deps.doctor({ sandbox, workspacePath: workspace?.root ?? null, agentOptIn: await agentOptIn() });
    // Fix round 1 (I-A): an agent change to the workspace settings the core could not undo, held across restarts.
    // Fix round 3: the fields held or made stricter are named, and a record path to remove by hand is given.
    const notice = await workspace?.settingsNotice();
    if (notice) {
      const j = t().jobs;
      const head = notice.kind === 'broken' ? j.settingsHoldBroken : notice.kind === 'held' ? j.workspaceSettingsNotReverted : j.settingsAdjusted;
      const parts = [head, ...(notice.fields.length ? [j.settingsHeldFields({ fields: notice.fields.join(', ') })] : []), ...(notice.stuck ? [j.settingsHoldStuck({ path: notice.stuck })] : [])];
      checks.push({ id: 'workspace-settings', label: t().doctor.workspaceSettingsLabel, required: false, ok: false, message: parts.join(' '), technical: true });
    }
    return checks;
  });
  // Phase 13: the effective capabilities (the path the next creative or console turn takes).
  app.get('/api/agent/capabilities', async (): Promise<AgentCapabilities> => capabilitiesFor(await claudeVersion(), await agentOptIn()));

  app.get('/api/workspace', async (): Promise<WorkspaceInfo> => {
    // The folder is the server's business (and set by it): no path, for any role.
    if (!workspace) return { path: null, settings: null, error: workspaceProblem?.error ?? null };
    try {
      return { path: null, settings: await workspace.readSettings(), error: null };
    } catch (err) {
      return { path: null, settings: null, error: describeWorkspaceProblem(err) };
    }
  });

  app.put<{ Body: Partial<WorkspaceSettings> }>('/api/settings', async (req) => {
    const { schemaVersion: _ignored, ...patch } = (req.body ?? {}) as Partial<WorkspaceSettings>;
    if (deps.agentSecurityServerAdminOnly && front.actor(req)?.role !== 'server-admin') {
      const current = await requireWorkspace().readSettings();
      const changes = AGENT_SECURITY_SETTINGS.some((k) => k in patch && !sameSecuritySetting(k, patch[k], current[k]));
      if (changes) throw new CodedError(403, t().platform.roleTooLow, 'role');
      // Unchanged values (the same domains in another order or case) are not written back: the stored ones stay as they are.
      for (const k of AGENT_SECURITY_SETTINGS) delete patch[k];
    }
    const settings = await requireWorkspace().updateSettings(patch);
    queue.setConcurrency(settings.maxConcurrentJobs);
    return settings;
  });

  const languageState = () => ({ locale: language.locale, languageSetting: language.setting, systemLocale: language.systemLocale });
  app.get('/api/settings/language', async () => languageState());
  app.put<{ Body: { language?: unknown } }>('/api/settings/language', async (req, reply) => {
    const value = req.body?.language;
    if (value !== 'system' && !isLocale(value)) return reply.status(400).send({ error: t().errors.invalidLanguage });
    // Serialized so the file and the in-memory setting end up with the same (last) value.
    return languageLock.run('language', async () => {
      await deps.appConfig.setLanguage(value);
      language.set(value);
      hub.broadcast({ type: 'locale', locale: language.locale, setting: value, systemLocale: language.systemLocale });
      return languageState();
    });
  });

  // Report 44: each project with the icon the UI shows (a path under its assets, or null for the initials).
  app.get('/api/projects', async (req) => {
    const ws = requireWorkspace();
    const hidden = clientProjectHidden(req);
    return Promise.all((await ws.listProjects()).filter((p) => !hidden(p.slug)).map(async (p) => (p.ok ? { ...p, icon: await resolveProjectIcon(ws.projectDir(p.slug), p.project) } : p)));
  });

  app.post<{ Body: { name?: unknown; description?: unknown; automatic?: unknown } }>('/api/projects', async (req, reply) => {
    const name = typeof req.body?.name === 'string' ? req.body.name : '';
    const description = typeof req.body?.description === 'string' ? req.body.description : undefined;
    // Service API: only a service client's own request makes an automatic project (never a person, never another client's id).
    let automatic: { clientId: string } | undefined;
    if (req.body?.automatic !== undefined) {
      const actor = front.actor(req);
      const clientId = (req.body.automatic as { clientId?: unknown } | null)?.clientId;
      if (actor?.via !== 'service' || typeof clientId !== 'string' || actor.userId !== `client:${clientId}`) {
        throw new WorkspaceError(400, t().errors.automaticNotAllowed);
      }
      automatic = { clientId };
    }
    const created = await requireWorkspace().createProject({ name, description, ...(automatic ? { automatic } : {}) });
    return reply.status(201).send(created);
  });

  app.get<{ Params: { slug: string } }>('/api/projects/:slug', async (req): Promise<ProjectDetail> => {
    const ws = requireWorkspace();
    const project = await ws.getProject(req.params.slug);
    return { slug: req.params.slug, project, jobKey: projectJobKey(ws.root, req.params.slug), icon: await resolveProjectIcon(ws.projectDir(req.params.slug), project) };
  });

  app.post<{ Params: { slug: string }; Body: { prompt?: unknown; resumeSessionId?: unknown } }>(
    '/api/projects/:slug/turns',
    async (req, reply) => {
      const ws = requireWorkspace();
      const { slug } = req.params;
      const project = await ws.getProject(slug);
      const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
      if (!prompt) throw new WorkspaceError(400, t().errors.promptRequired);
      const rawSession = req.body?.resumeSessionId;
      if (rawSession != null && (typeof rawSession !== 'string' || !SESSION_ID_RE.test(rawSession))) {
        throw new WorkspaceError(400, t().errors.invalidSessionId);
      }
      const resumeSessionId = rawSession ?? undefined;
      const settings = await ws.readSettings();
      const projectDir = ws.projectDir(slug);
      // The reply language is the one set when the turn is sent; a later switch does not change a queued turn.
      const agentPrompt = `${prompt}\n\n${chatReplyInstruction(currentLocale())}`;
      // The user's request as typed (a redirect before the first run joins it in one prompt, final review I2).
      const userPrompt = prompt;
      const jobId = randomUUID();
      // The live side exists from now, so a message or a redirect sent while the turn waits to start is kept.
      consoleLive.set(jobId, new LiveSession(jobId, await launcher.liveCapabilities('console')));
      let job: ReturnType<typeof queue.enqueue>;
      try {
        job = queue.enqueue({
        id: jobId,
        key: projectJobKey(ws.root, slug),
        kind: 'console',
        label: t().jobs.turnLabel({ name: project.name }),
        run: async (signal, id) => {
          // Phase 13: the console's live side (messages, redirect); no queue for the console.
          const live = consoleLive.get(id) ?? new LiveSession(id, await launcher.liveCapabilities('console'));
          consoleLive.set(id, live);
          try {
            let resume = resumeSessionId;
            /** Messages given to a run a redirect cut before it wrote anything as the agent: they go with the next prompt too. */
            let carry: LiveMessage[] = [];
            /** Ruling Z: the one fresh retry of a redirect whose resumed run failed before taking it (once per turn). */
            let freshRetryUsed = false;
            /** Codebase lines already said in this turn (decision 781). */
            const ignoredSaid = new Set<string>();
            /** A failure: when the user's words reached no run, the job's error says so first (fix round 1, M3 and Ruling Z). */
            const failure = (detail: string) => new Error(undeliveredAtEnd(live).length > 0 ? `${t().live.wordsNotDelivered} ${detail}` : detail);
            // Decision 790: a project or workspace folder with glob characters runs no agent (said as the console's error line).
            try { await assertAgentFolders(projectDir, ws.root); } catch (err) { throw failure(err instanceof Error ? err.message : String(err)); }
            for (;;) {
              // Final review I2: a redirect is taken BEFORE anything is spawned. With no session yet (no run took the request),
              // the request and the user's words go together in one prompt; otherwise the live session is resumed with them.
              const redirect = await live.serial(async () => { const r = live.redirect; live.redirect = null; return r; });
              if (signal.aborted) return 'cancelled';
              let prompt = agentPrompt;
              const given: LiveMessage[] = [];
              if (redirect) {
                const fresh = !live.sessionId;
                const words = fresh ? live.words() : [
                  ...live.messages.filter((m) => m !== redirect && m.mode === 'redirect' && (m.state === 'pending' || carry.includes(m))),
                  redirect,
                ];
                for (const m of words) { if (m.state !== 'sent') live.given(m, 'prompt'); given.push(m); }
                const texts = words.map((m) => liveMessageText(m.text, m.pins, pinLine));
                if (fresh) prompt = consoleFreshPrompt(userPrompt, texts);
                else { prompt = consoleRedirectPrompt(texts); resume = live.sessionId; }
              }
              const sessionBefore = live.sessionId;
              const resumedWith = resume;
              /** The run reported its session: it read its prompt (the session holds it). */
              let sawSession = false;
              let run: Awaited<ReturnType<typeof launcher.start>>;
              try {
                const codebases = await agentCodebases(project.linkedCodebases, [projectDir, ws.root], deps.codebaseRoots);
                // Decision 781: a folder left out is said in the console, once per turn.
                for (const line of codebases.ignored) {
                  if (ignoredSaid.has(line)) continue;
                  ignoredSaid.add(line);
                  hub.broadcast({ type: 'agent', jobId: id, event: { kind: 'progress', text: line } });
                }
                run = await launcher.start({
                  signal, // Task 5: a cancel while the run waits for a Claude account stops it
                  kind: 'console', jobId: id, projectSlug: slug, projectDir,
                  codebases: codebases.paths,
                  request: { prompt, resumeSessionId: resume, model: settings.model ?? undefined },
                  onEvent: (event) => {
                    hub.broadcast({ type: 'agent', jobId: id, event });
                    const sessionId = event.kind === 'session' ? event.sessionId : event.kind === 'result' ? event.sessionId : undefined;
                    if (sessionId) { queue.patch(id, { sessionId }); live.sessionId = sessionId; sawSession = true; }
                  },
                });
              } catch (err) {
                // Fix round 1 (M3): the run never started, so its prompt's words were never delivered (said, never dropped silently).
                await live.serial(async () => { live.unconfirmPrompt(); });
                throw failure(err instanceof Error ? err.message : String(err));
              }
              const onAbort = () => run.cancel();
              signal.addEventListener('abort', onAbort, { once: true });
              if (signal.aborted) run.cancel(); // cancelled while the turn was being prepared
              await live.serial(async () => {
                live.run = run;
                live.phase = 'agent';
                live.lastAttempt = true;
                if (run.capabilities) live.caps = run.capabilities;
                // A newer redirect came while this run was being started: its prompt was never read (nothing delivered),
                // and the next run takes it all.
                if (live.redirect) { live.unconfirmPrompt(); run.cancel(); return; }
                for (const m of live.confirmPrompt()) hub.broadcast({ type: 'agent', jobId: id, event: { kind: 'user_message_delivered', clientId: m.clientId } });
              });
              const result = await run.done.finally(() => signal.removeEventListener('abort', onAbort));
              const again = await live.serial(async () => { live.run = null; live.phase = 'between'; return live.redirect !== null; });
              // Phase 13 fallback redirect: the run was stopped for it (or had just ended: the words still get a run); a new
              // run in the same job takes it (top of the loop). A run cut before it reported its session never read its prompt
              // (final wave P3): what that prompt carried goes with the next prompt, so no redirect is lost.
              // A failed resume is an ordinary failure (no loop: each redirect is bounded by LIVE_LIMITS.perTurn).
              if (again && !signal.aborted) {
                if (!sawSession) { live.sessionId = sessionBefore; carry = [...carry, ...given.filter((m) => !carry.includes(m))]; }
                else carry = [];
                continue;
              }
              // Ruling Z (console N5): a redirect's run that failed before reporting its session never took the words. Once per
              // turn, one fresh run carries the request and the words; if that fails too, the job fails and the words are
              // shown as not delivered.
              if (result.status === 'failed' && !sawSession && !signal.aborted && given.some((m) => m.mode === 'redirect')) {
                await live.serial(async () => { for (const m of given) if (m.state === 'prompt') m.state = 'pending'; });
                if (!freshRetryUsed) {
                  freshRetryUsed = true;
                  const lastRedirect = [...given].reverse().find((m) => m.mode === 'redirect')!;
                  await live.serial(async () => { live.sessionId = undefined; live.redirect ??= lastRedirect; });
                  // A gone session that was the turn's own starting point is not resumed again: a new session then.
                  resume = resumeSessionId === resumedWith ? undefined : resumeSessionId;
                  carry = [];
                  continue;
                }
              }
              if (result.status === 'failed') throw failure(result.error ?? t().errors.turnFailed);
              // A cancel that arrived after an ok result yields 'succeeded' from the runner: keep it.
              return result.status === 'cancelled' ? 'cancelled' : undefined;
            }
          } finally {
            // In the chain, so a redirect either was taken above or sees `ended`; whatever is left is answered as not
            // delivered (409, the UI keeps the words): the console has no queue (I1).
            await live.serial(async () => { live.phase = 'ended'; live.run = null; });
            // The words no run took are marked as such (the client may have seen them announced earlier, Ruling Z).
            for (const m of undeliveredAtEnd(live)) hub.broadcast({ type: 'agent', jobId: id, event: { kind: 'user_message_not_delivered', clientId: m.clientId } });
            for (const m of live.messages) m.settle('dropped');
            live.redirect?.settle('dropped');
            live.redirect = null;
          }
        },
      });
      } catch (err) {
        consoleLive.delete(jobId);
        throw err;
      }
      void queue.whenSettled(jobId).then(() => { const l = consoleLive.get(jobId); if (l) l.phase = 'ended'; consoleLive.delete(jobId); });
      return reply.status(202).send(job);
    },
  );

  app.get('/api/jobs', async (req) => { const hidden = jobHidden(clientProjectHidden(req)); return queue.list().filter((j) => !hidden(j.key)); });
  app.post<{ Params: { id: string } }>('/api/jobs/:id/cancel', async (req) => {
    jobOwner(req, req.params.id);
    return { cancelled: queue.cancel(req.params.id) };
  });

  // Phase 13 (spec §3): Stop, for every job (brand analyses and asset descriptions have only this). The job's open
  // approvals are cancelled first: no spending after a stop. A creative turn remembers its session for the next turn.
  app.post<{ Params: { id: string } }>('/api/jobs/:id/stop', async (req) => {
    jobOwner(req, req.params.id);
    const out = stopJob({ queue, approvals }, req.params.id);
    if (!out) throw new CodedError(404, t().errors.notFound, 'job-not-found');
    return out;
  });

  /** Phase 3 of the single agent: the group turns (made below, with the variant services). */
  let groupsRef: GroupTurnService | null = null;
  // Phase 13 (spec §3): Stop and redirect, for creative and console turns (and, phase 3, group turns).
  app.post<{ Params: { id: string } }>('/api/jobs/:id/redirect', async (req): Promise<{ outcome: RedirectOutcome }> => {
    jobOwner(req, req.params.id);
    const body = parseLiveBody(req.body);
    const job = queue.list().find((j) => j.id === req.params.id);
    if (!job) throw new CodedError(404, t().errors.notFound, 'job-not-found');
    if (job.kind === 'creative') return turns.redirect(job.id, { clientId: body.clientId, text: body.text, pins: body.pins ?? [] });
    if (job.kind === 'creative-group' && groupsRef) return groupsRef.redirect(job.id, { clientId: body.clientId, text: body.text, pins: body.pins ?? [] });
    if (job.kind === 'console') return consoleRedirect(job.id, body);
    throw new CodedError(409, t().live.redirectUnsupported, 'redirect-unsupported');
  });

  // Phase 13 (spec §2): a message to the running console turn (live input only: the console has no queue).
  app.post<{ Params: { job: string } }>('/api/console/:job/messages', async (req) => {
    jobOwner(req, req.params.job);
    const body = parseLiveBody(req.body);
    const job = queue.list().find((j) => j.id === req.params.job && j.kind === 'console');
    if (!job) throw new CodedError(404, t().errors.notFound, 'job-not-found');
    return consoleMessage(job.id, body);
  });

  app.get('/api/events', { websocket: true }, (socket, req) => {
    // Final review R2: a person who may not see the clients' projects hears nothing of them.
    const hidden = clientProjectHidden(req);
    const filter = (m: ServerMessage) => visibleMessage(hidden, m);
    hub.add(socket, filter);
    const snapshot = filter({ type: 'snapshot', jobs: queue.list(), approvals: approvals.pending(), ...languageState(), ready: turns.readyFormats() });
    if (snapshot) hub.send(socket, snapshot);
  });

  // The live preview's composition server origin (Task 8 frames it; started on first use).
  app.get('/api/preview/origin', async () => ({ origin: (await previews.compositionServer()).origin, uiOrigins: [...(deps.uiOrigins?.() ?? [])] }));

  // Phase 15: the directions turn and the fan-out of a variant group (`POST …/variants/run`).
  const variantDirections = new VariantDirections({
    queue, launcher, turns, broadcast: (msg) => hub.broadcast(msg),
    presets: async () => (await new FormatCatalog(requireWorkspace().root).load()).presets,
    model: async () => (await requireWorkspace().readSettings()).model,
  });
  const variantRuns = new VariantFanout({
    turns, queue, approvals, directions: variantDirections, settings: () => requireWorkspace().readSettings(), paidPlan: paidServicePlan({ vault, keyChecks }),
    presets: async () => (await new FormatCatalog(requireWorkspace().root).load()).presets,
  });
  // Phase 3 of the single agent: a variant group's turns with one agent (the `singleAgent` setting).
  const groups = new GroupTurnService({
    queue, launcher, turns, approvals, ledger: usageLedger, broadcast: (msg) => hub.broadcast(msg),
    settings: () => requireWorkspace().readSettings(), paidPlan: paidServicePlan({ vault, keyChecks }),
    presets: async () => (await new FormatCatalog(requireWorkspace().root).load()).presets,
    model: async () => (await requireWorkspace().readSettings()).model,
  });
  groupsRef = groups;
  // Server phase 5: publishing a round for client review (only behind the platform, with its review seam).
  const presetsNow = async () => (await new FormatCatalog(requireWorkspace().root).load()).presets;
  const reviewPublish = deps.review ? new ReviewPublishService({
    queue, hooks: deps.review, presets: presetsNow,
    prepare: (ref, body) => prepareExportRenders({ turns, renders, presets: presetsNow }, ref, body),
  }) : null;
  const review = reviewPublish ? { review: { service: reviewPublish, actor: (req: FastifyRequest) => front.actor(req) ?? null } } : {};
  // Server phase 6: every finished export is told to the platform (its audit), with the job's starter or the request's actor.
  const exportDone = (ref: CreativeRef, outcome: ExportOutcome, actor: PlatformActor | null) => {
    if (!deps.onExportDone || !outcome.download) return;
    try { deps.onExportDone({ project: ref.projectSlug, creative: ref.creativeSlug, download: outcome.download, bytes: outcome.bytes ?? 0, actor }); }
    catch (err) { (deps.logError ?? console.error)(err); }
  };
  const exportDoneOfRequest = (ref: CreativeRef, outcome: ExportOutcome, req: FastifyRequest) => exportDone(ref, outcome, front.actor(req) ?? null);
  const exportJobs = new ExportJobService({ queue, onDone: (ref, outcome, jobId) => exportDone(ref, outcome, actorOfJob(jobId)) });
  registerCreativeRoutes(app, { ...review, actor: (req) => front.actor(req) ?? null, clientProjectHidden, svcJobs, apiBase, requireWorkspace, turns, edits, renders, exports: exportJobs, downloads: deps.downloads, exportDone: exportDoneOfRequest, previews, signer: new UrlSigner(deps.signedUrlTtlMs), media, isJobActive, broadcast: (m) => hub.broadcast(m), git: deps.git, variantRuns, groups, jobs: () => queue.list(), trash: deps.trash ?? noTrash, briefAssets: briefAssetsOf, briefs, configDir });
  registerStorePackRoutes(app, { requireWorkspace, turns, renders, media, downloads: deps.downloads, exportDone: exportDoneOfRequest });
  registerDownloadRoutes(app, { downloads: deps.downloads });

  const routeCtx = { requireWorkspace, brand: brandService, media, git: deps.git, broadcast: (m: ServerMessage) => hub.broadcast(m), configDir, ...codebaseRoots };
  registerBrandRoutes(app, routeCtx);
  registerLibraryRoutes(app, { ...routeCtx, analyses, ...(deps.importHttp ? { importHttp: deps.importHttp } : {}) });
  const fontsHttp = deps.fontsHttp ?? { fetch: globalThis.fetch };
  registerFontsRoutes(app, { ...routeCtx, apiBase, catalog: new GoogleFontsCatalog({ configDir, http: fontsHttp }), http: fontsHttp, signer: new UrlSigner(deps.signedUrlTtlMs), ...(deps.fontsInstallIo ? { installIo: deps.fontsInstallIo } : {}) });
  // Localize turns (Phase 12, Task 4): the agent translates through submit_localization; the core makes the voices.
  const voiceDeps = { vault, approvals, media, keyChecks, ledger: usageLedger, settings: () => requireWorkspace().readSettings(), broadcast: (m: ServerMessage) => hub.broadcast(m), ...deps.localizeHttp, ...(paidGate ? { paidGate } : {}) };
  const activity = new ProjectActivity();
  hub.listen((m) => activity.note(m));
  const localize = new LocalizeService({
    turns, queue, launcher, media, previews, activity,
    presets: async () => (await new FormatCatalog(requireWorkspace().root).load()).presets,
    model: async () => (await requireWorkspace().readSettings()).model,
    broadcast: (msg) => hub.broadcast(msg),
    voices: { available: voiceAvailability(voiceDeps), batch: voiceBatch(voiceDeps) },
    fonts: { http: fontsHttp, ...(deps.fontsInstallIo ? { io: deps.fontsInstallIo } : {}) },
    ...(deps.previewFramesPerTurn !== undefined ? { previewFramesPerTurn: deps.previewFramesPerTurn } : {}),
  });
  registerLocalizationRoutes(app, { requireWorkspace, turns, media, presets: async () => (await new FormatCatalog(requireWorkspace().root).load()).presets, fontsHttp,
    ...(deps.fontsInstallIo ? { fontsIo: deps.fontsInstallIo } : {}), localize, previews });
  registerVoicesRoutes(app, { vault, http: deps.voicesHttp ?? { fetch: globalThis.fetch }, signer: new UrlSigner(deps.signedUrlTtlMs), keyChecks, apiBase });
  registerCompositionsZipRoute(app, { requireWorkspace });
  registerStockRoutes(app, { requireWorkspace, vault, keyChecks, media, git: deps.git, broadcast: (m) => hub.broadcast(m), http: deps.stockHttp ?? {} });
  const generateHttp = deps.generateHttp ?? { fetch: globalThis.fetch };
  // Never bound to a job's signal: the runner cancels through Higgsfield and keeps following a clip already paid for.
  const videoDeps: VideoRunDeps = {
    shutdown: shutdown.signal,
    http: { ...generateHttp, ...(!generateHttp.transport && deps.generateHttp?.fetch ? { transport: fetchTransport(deps.generateHttp.fetch) } : {}) },
    vault, ledger: usageLedger, media, git: deps.git, broadcast: (m) => hub.broadcast(m), ...deps.videoRun,
  };
  const generateCtx = { requireWorkspace, vault, approvals, media, queue, keyChecks, http: generateHttp, broadcast: (m: ServerMessage) => hub.broadcast(m), ledger: usageLedger, git: deps.git, videoDeps, automaticProject, jobParty, ...(paidGate ? { paidGate } : {}) };
  registerGenerateRoutes(app, generateCtx);
  // Spec §5: the clips sent to Higgsfield before a stop resume once the workspace is open (after `recoverWorkspace`, above,
  // and once the runner's dependencies exist), each under the person who asked for it. A core lives long (the platform keeps
  // it until the process restarts), so the pending file is looked at again every 10 minutes: a clip that timed out, a submit
  // Higgsfield did not confirm, a download that failed are fetched again; a request a run already follows is skipped.
  let sweeping = false;
  const resumePending = async () => {
    if (!workspace || sweeping || shutdown.signal.aborted) return;
    const ws = workspace;
    sweeping = true;
    try {
      const projects = (await ws.listProjects()).filter((p) => p.ok).map((p) => ({ slug: p.slug, dir: ws.projectDir(p.slug) }));
      await resumeVideoJobs(generateCtx, projects);
    } catch (err) {
      console.warn(`Motion Studio: the pending Higgsfield clips could not be resumed: ${(err as Error).message}`);
    } finally { sweeping = false; }
  };
  await resumePending();
  const resumeTimer = setInterval(() => { void resumePending(); }, deps.videoResumeEveryMs ?? 10 * 60_000);
  resumeTimer.unref();
  // Cleared when the core closes (preClose aborts `shutdown` first).
  shutdown.signal.addEventListener('abort', () => clearInterval(resumeTimer), { once: true });
  let localSync: LocalSyncService | undefined;
  registerProjectRoutes(app, {
    requireWorkspace, jobKeyOf: projectJobKey, broadcast: (m) => hub.broadcast(m),
    // Behind the platform a viewer is shown the linked folders by name, never the server's absolute paths.
    namesOnly: (req) => front.actor(req)?.role === 'viewer',
    actor: (req) => front.actor(req) ?? null,
    ...(deps.automaticClientOf ? { automaticClientOf: deps.automaticClientOf } : {}),
    removal: { hook: deps.projectRemoval, jobs: () => queue.list(), git: deps.git,
      isSyncing: (dir) => localSync?.isSyncing(dir) ?? false, forgetCreative: (dir, slug) => turns.side.forget(dir, slug) },
  });

  // Decision 917: the agent's actions on the app (creative turns only), through the same services as the routes above.
  const agentActions = new AgentActionService({
    turns, edits, renders, localize, variantRuns, automaticProject,
    presets: async () => (await new FormatCatalog(requireWorkspace().root).load()).presets,
  });
  agentActions.setGroupPlan((jobId) => groups.planOf(jobId), (jobId, v) => groups.pointedIn(jobId, v));
  registerBridgeRoutes(app, {
    bridge, approvals,
    ...(deps.logError ? { logError: deps.logError } : {}),
    // Server phase 2: a bridge call runs as its job's actor (the run's starter): its paid calls and the jobs it queues keep it.
    // Service API: and inside its job's scope: a job it queues (a Higgsfield clip) is that job's child (its cost counts it).
    inJob: <T>(jobId: string, fn: () => Promise<T>) => actorScope.run(actorOfJob(jobId), () => queue.inJob(jobId, fn)),
    // Service API (spec §5): nobody answers for an automatic project's jobs; a paid refusal ends an automatic turn.
    automaticProject, jobParty,
    endAutomaticJob: (jobId, err) => turns.endAutomatic(jobId, err),
    // The config folder holds the bridge tokens: no permission prompt may open it. Final review A-I2: on
    // the server `/proc` neither (another process's environment); each run's denied server data comes with its context.
    protectedRoots: [configDir, ...(requireSandbox ? [PROC_DIR] : [])],
    // Read on every permission prompt: a setting changed mid-job applies to the next one.
    settings: () => requireWorkspace().readSettings(),
    extraTools: {
      ...providerTools({ vault, approvals, media, keyChecks, ledger: usageLedger, settings: () => requireWorkspace().readSettings(), broadcast: (m) => hub.broadcast(m), ...deps.providerHttp, ...(paidGate ? { paidGate } : {}), automaticProject, jobParty, jobSpentUsd, video: videoJobs(generateCtx) }),
      download_file: downloadTool({ media, broadcast: (m) => hub.broadcast(m) }),
      import_codebase_file: importCodebaseTool({ media, broadcast: (m) => hub.broadcast(m) }),
      ...agentActions.tools(),
      ...briefs.tools(),
      ...videoAnalysisTools(),
      ...subtitleTranslateTools(),
      ...subtitlesTools({ subtitles, translate: subtitleTranslate, turns, commits: subtitleCommits, broadcast: (m) => hub.broadcast(m) }),
      // Server phase 5: the review loop (check_feedback, share_with_client, reply), only with the platform's review seam.
      ...(deps.review && reviewPublish ? reviewTools({ review: deps.review, publish: reviewPublish, approvals, turns, actorOf: actorOfJob, presets: presetsNow, automaticProject }) : {}),
    },
  });
  registerBriefRoutes(app, { requireWorkspace, briefs, configDir });
  if (deps.draftPlatform) {
    const sync = localSync = new LocalSyncService({
      turns, queue, git: deps.git,
      presets: async () => (await new FormatCatalog(requireWorkspace().root).load()).presets,
    });
    // Remote MCP (spec §5.5): the people's drafts, saved as versions (`origin: 'mcp'`).
    const drafts = new DraftService({ applyVersion: (p, input) => sync.applyVersion(p, input), now: Date.now, media });
    registerDraftRoutes(app, { requireWorkspace, drafts, previews, platform: deps.draftPlatform, actor: (req) => front.actor(req) ?? null });
  }
  registerAnalysisRoutes(app, { requireWorkspace, analyses, media, git: deps.git });
  registerSubtitlesRoutes(app, {
    requireWorkspace, subtitles, translate: subtitleTranslate, jobs: () => queue.list(), presets: async () => (await new FormatCatalog(requireWorkspace().root).load()).presets,
    commits: subtitleCommits, broadcast: (msg) => hub.broadcast(msg),
  });
  registerTranscriptionRoutes(app, {
    transcription,
    ...(deps.serverOnlyTranscription ? { guardUpdate: (req, patch, current) => {
      if (front.actor(req)?.role === 'server-admin' || !('custom' in patch)) return patch;
      if (!sameCustom(patch.custom ?? null, current.custom)) throw new CodedError(403, t().platform.roleTooLow, 'role');
      // The program is unchanged: it is neither saved again nor test-run on behalf of a workspace admin.
      const { custom: _same, ...rest } = patch;
      return rest;
    } } : {}),
  });
  registerSettingsRoutes(app, { vault, approvals, requireWorkspace, keyChecks, keyCheckHttp: deps.keyCheckHttp ?? { fetch: globalThis.fetch }, mayAnswer: mayActOnJob, hidden: clientProjectHidden });
  registerRenderEngineRoutes(app, {
    engine: deps.render,
    installer: deps.chromeInstaller !== undefined ? deps.chromeInstaller : deps.render ? defaultChromeInstaller(configDir) : null,
  });

  let billingCache: { value: Promise<UsageBilling>; until: number } | null = null;
  const billing = () => {
    const now = Date.now();
    if (!billingCache || billingCache.until <= now) {
      const value = (deps.billing ?? (async () => 'unknown' as const))().catch(() => 'unknown' as const);
      const entry = { value, until: now + BILLING_TTL_MS };
      billingCache = entry;
      void value.then((b) => { if (b === 'unknown') entry.until = Math.min(entry.until, Date.now() + BILLING_RETRY_MS); });
    }
    return billingCache.value;
  };
  registerUsageRoutes(app, { workspace: () => workspace, ledger: usageLedger, billing, hidden: clientProjectHidden });

  // Registered for reply.sendFile (the creative file routes); it serves no folder: the platform serves the UI.
  await app.register(fastifyStatic, { root: tmpdir(), serve: false });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: t().errors.notFound }));

  return app;
}
