import type { OutputIssue } from './creative.ts';
import type { LanguageSetting, Locale } from './i18n/index.ts';
import type { Explanation } from './explain/index.ts';
import type { ModelUsage, TokenCounts } from './usage.ts';
import type { BrandPhase } from './services.ts';
import type { PaidBatch } from './permissions.ts';
import type { AgentQuestion } from './questions.ts';
import type { ProjectFile, WorkspaceSettings, WorkspaceSettingsView } from './schemas.ts';
import type { BriefField } from './brief-session.ts';
import type { VideoAnalysisView } from './video-analysis.ts';
import type { LocaleTag } from './localization/locales.ts';
import type { LockView } from './platform.ts';

/** Agent-neutral event stream produced by any AgentRunner. */
export type AgentEvent =
  /** `sandboxed`: set by the launcher (the job's own sandbox decision); absent in older logs and for runs it did not start. */
  | { kind: 'session'; sessionId: string; model?: string; sandboxed?: boolean }
  | { kind: 'text'; text: string }
  | { kind: 'tool_use'; id: string; name: string; input: unknown }
  | { kind: 'tool_result'; toolUseId: string; isError: boolean; content: string }
  | { kind: 'rate_limit'; status: string; resetsAt?: number }
  /**
   * `phase` (brand analysis, Phase 11): where the analysis is. The agent reports reading…writing with report_progress; the
   * core adds `queued` when the run starts and `done` when the proposal is written, with an empty `text` (markers only).
   */
  | { kind: 'progress'; text: string; phase?: BrandPhase }
  | { kind: 'stderr'; text: string }
  | { kind: 'parse_error'; line: string }
  | { kind: 'usage'; live: boolean; tokens: TokenCounts; costUsd: number | null; models?: ModelUsage[] }
  /** `toolUseId`: the agent's tool call this approval answered (absent in older logs or when the agent sent none). */
  | { kind: 'auto_approved'; toolName: string; command: string; explanation: Explanation; toolUseId?: string }
  /**
   * The user's (or the timer's) answer to an approval request, recorded in the job's log so a finished turn can tell
   * the commands you approved or denied from those that ran without asking. `toolUseId` links it to the `tool_use`.
   */
  | { kind: 'approval_decided'; toolName: string; decision: ApprovalDecision | 'expired' | 'cancelled'; toolUseId?: string }
  /**
   * User note 8: what became of the agent's `AskUserQuestion` (a question card, never a permission). `answered`: each item
   * has the answer the agent received; `deny` (the user chose not to answer), `expired`, `cancelled`: no answers.
   */
  /**
   * `other` (re-review of phase 3): the part of `answer` the user wrote themselves (the "Other" text), not one of the options
   * the agent wrote. Absent: the answer is only the agent's options (or none).
   */
  | { kind: 'question_answered'; outcome: 'answered' | 'deny' | 'expired' | 'cancelled'; items: Array<{ header: string; question: string; answer?: string; other?: string }>; toolUseId?: string }
  /**
   * `cumulativeCostUsd` is Claude Code's `total_cost_usd`: CUMULATIVE over a resumed session, never this run's cost
   * (that is the final `usage` event, re-emitted by the core with per-run values). Older stored events may carry it as `costUsd`.
   * `interrupted` (decision 804): the turn the user stopped (the CLI acknowledged our interrupt and ended the turn with
   * `error_during_execution`): not ok, but not a failure either, so it carries no `error`.
   */
  | { kind: 'result'; ok: boolean; sessionId?: string; text?: string; cumulativeCostUsd?: number; error?: string; durationMs?: number; numTurns?: number; interrupted?: boolean }
  /**
   * Phase 13: a message sent while the agent works was written to the running session (or given with the prompt). It
   * means "sent": the write alone does not prove the CLI read it (see `user_message_read`).
   */
  | { kind: 'user_message_delivered'; clientId: string }
  /**
   * Decision 804: evidence from the CLI that it took a message written into the session. Claude Code answers each input
   * with its own `result` (measured on 2.1.301: two messages, two results), so the message written as the k-th input
   * after the prompt is read once the k-th `result` came and the agent then produced new output (its turn started).
   * Never emitted on a guess: a message the CLI folded into a running turn stays "sent".
   */
  | { kind: 'user_message_read'; clientId: string }
  /**
   * Fix round 1 (Ruling Z, M3): a message no run took after all (its run never started, or failed before reading it, and the
   * turn ended): never delivered, whatever was announced before. Console turns (creative turns queue such words instead).
   */
  | { kind: 'user_message_not_delivered'; clientId: string }
  /** Phase 13: the CLI acknowledged an interrupt of the current step. */
  | { kind: 'interrupted' };

/**
 * Phase 13: what the running Claude Code can do while a turn runs (GET /api/agent/capabilities). Effective values: a
 * capability is on only for a version verified live (2.1.301+) with the workspace setting on (decision 804).
 */
export interface AgentCapabilities {
  cliVersion: string | null;
  liveInput: boolean;
  interrupt: boolean;
  checkedAt: string;
}

export type JobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/** What a job does: logic and the UI branch on this, never on the (localized) label. */
/** `localize` (Phase 12): an agent turn that translates an existing version (overlays only, no new version). */
/** `variant-directions` (Phase 15): the short agent turn that proposes the missing directions of a variant group (no file written). */
/** `creative-group` (phase 3 of the single agent): a variant group's turn: the coordinator, its helpers, its closing message. */
/** `brief` (decision 1421): a turn of a project's brief session: a read-only agent that fills the New creative form. */
/** `video-analysis` (decision 1468): the analysis of one video of a brief, its runs read only the extracted frames. */
/** `subtitles` (decision 1640): the transcription of a creative's audio mix into its subtitle sets (no agent). */
/** `subtitles-translate` (Task 23): a read-only agent run that translates a creative's subtitle set into another language. */
/** `review-publish` (server phase 5): renders what a client review round needs, copies it for the client and records the round. */
export type JobKind = 'creative' | 'brand-analysis' | 'asset-description' | 'console' | 'render' | 'asset-generation' | 'localize' | 'variant-directions' | 'export' | 'creative-group' | 'brief' | 'video-analysis' | 'subtitles' | 'subtitles-translate' | 'review-publish';

/**
 * An export job (decision 974, user report 20): the export runs in the background, so the dialog may close. `stage`
 * `rendering` while it waits for the renders it needs (`pct` over them, null before any reports), `copying` while the files
 * are written, `done` with what it wrote. `renders`: the render jobs it waits for (its own are cancelled with it).
 */
export interface ExportJobInfo {
  stage: 'rendering' | 'copying' | 'done';
  pct: number | null;
  /** The destination folder (absolute). */
  destination: string;
  renders?: string[];
  /** Once done: the files written (absolute paths). */
  files?: string[];
  /** Once done: what was not exported (missing files, a group format left out), as text. */
  skipped?: string[];
  /** Once done: renders made now with problems, not copied (I2), with their problems and codes (P2). */
  excluded?: Array<{ format: string; version: number; locale?: string; problems: string[]; issues?: OutputIssue[] }>;
  /**
   * A failed export refused by a rule the dialog can answer (its `code`, e.g. `localization-needs-force`: "Render anyway"),
   * with the core's list of what is concerned. Absent for any other failure (the job's `error` says it).
   */
  refusal?: { code: string; problems?: string[] };
  /** Server phase 6: once done, the download the files were staged in (`GET …/projects/:slug/downloads/:id`). */
  download?: ExportDownload;
}

/**
 * Server phase 6: an export's files, staged on the server for 24 h. `files`: the names to download one by one (POSIX paths
 * inside the download); `zipBytes`: the size of the one stored zip of them all, null when there is none (over 4 GiB − 1 or
 * 65 535 files); `expiresAt`: epoch ms.
 */
export interface ExportDownload { id: string; files: string[]; zipBytes: number | null; expiresAt: number }

/**
 * Why a queued job waits although the queue has room (Phase 15), for the turns of a variant run: `variant-directions`, the
 * directions turn has not answered yet; `variant-confirm`, the run's paid-services card has not been answered yet;
 * `variant-slot`, its group already has `MAX_RUNNING_VARIANTS` turns running. Absent: it waits only for a free slot of the
 * queue, or it is not queued. Stable codes: the web shows them (`web.variantGroup.waitReasons`).
 */
/**
 * Video analysis (decisions 1481, 1487): `video-long`, a video over 20 minutes waits for the user's confirmation;
 * `video-queue`, another analysis of the same project runs (one at a time per project); `transcription-choice`, the video
 * has speech and waits for the user's transcription choice (spec §6); `transcription-check`, the video's audio is being checked
 * for speech before the choice is asked (a first turn waits for it, decision 1547).
 *
 * Server phase 4, Task 7 (spec §17), the platform's queue limits: `server-queue`, the server already runs as many agent runs
 * (or renders) as its limit allows, or a job queued earlier on the server goes first (`queuePosition`, `estimateSec`);
 * `workspace-queue`, the workspace already runs as many as its own limit allows (`queuePosition`); `claude-limit`, every
 * Claude account of the workspace is at its usage limit (`waitUntil`: the first reset; the job starts by itself then).
 */
export type JobWaitReason = 'variant-directions' | 'variant-confirm' | 'variant-slot' | 'video-long' | 'video-queue' | 'transcription-choice' | 'transcription-check'
  | 'server-queue' | 'workspace-queue' | 'claude-limit';
export const JOB_WAIT_REASONS: readonly JobWaitReason[] = ['variant-directions', 'variant-confirm', 'variant-slot', 'video-long', 'video-queue', 'transcription-choice', 'transcription-check',
  'server-queue', 'workspace-queue', 'claude-limit'];

/**
 * Progress of a render job (Task 5), per format: `media` while the video sources are normalised ("Preparing media…",
 * sources done out of the total), `frames` while frames are captured (frames done out of the total), `finishing` while
 * the file is muxed, checked and recorded (and followers copied).
 */
export interface JobProgress { format: string; phase: 'media' | 'frames' | 'finishing'; done: number; total: number }

export interface JobSummary {
  id: string;
  key: string;
  kind: JobKind;
  /** Display text in the language current when the job was created. */
  label: string;
  state: JobState;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  /** Agent session to resume for the next turn, known once the agent reported it. */
  sessionId?: string;
  /** Informational notes the job reported (e.g. a change by the agent that was undone). */
  notes?: string[];
  /**
   * The formats a creative turn targets when the request named some (spec §2.5): primaries only, followers resolved to their
   * primary (their followers are materialized from them). Absent: the turn is not targeted (every format may change).
   */
  formats?: string[];
  /** Render jobs: where the current format is (see `JobProgress`); absent before the first format starts and once done. */
  progress?: JobProgress;
  /**
   * Queued render jobs: how many render jobs are ahead of this one in the render lane (running or queued earlier). With the
   * `server-queue` or `workspace-queue` wait reason (server phase 4): the job's place in that queue, from 1.
   */
  queuePosition?: number;
  /** Server phase 4 (`claude-limit`): when the workspace's first Claude account comes back (ISO); absent otherwise. */
  waitUntil?: string;
  /** Server phase 4 (`server-queue`): the expected wait in seconds, from the server's recent jobs; absent with too few of them. */
  estimateSec?: number;
  /** Phase 13: messages the user sent to this running turn (live and redirect); absent: none. */
  liveMessages?: number;
  /** Phase 15: why this queued job waits (see `JobWaitReason`); absent once it runs. */
  waitReason?: JobWaitReason;
  /** Export jobs (decision 974): progress, then the files written. */
  export?: ExportJobInfo;
  /** Phase 3 of the single agent: a helper's group turn (the variant's turn it runs for, spec §5 "Queue mechanics"). */
  parentJobId?: string;
  /** Phase 3: a helper's variant id, or a group turn's phase (`coordinator`, `helpers`, `report`). */
  variant?: string;
  /**
   * Server phase 4, Task 9: the user id of who started the job (behind the platform; absent single-user or for a job with no
   * actor). The page offers Stop, Redirect and the approval answers only to that person and to admins; the server checks
   * again (403 `job-not-yours`, `approval-not-yours`). Never a name or an email.
   */
  startedBy?: string;
  groupPhase?: 'coordinator' | 'confirm' | 'helpers' | 'report';
}

/**
 * `question` (user note 8): the agent's `AskUserQuestion`, answered with the options or a text; never "Always". `publish`
 * (server phase 5): the agent asks to publish a version for the client (`share_with_client`); shown like a provider card,
 * with its own button and no category tag; never "Always".
 */
export type ApprovalKind = 'tool' | 'provider' | 'paid-batch' | 'question' | 'publish';
export interface ApprovalRequest {
  id: string; jobId: string; projectSlug: string; creativeSlug: string | null; kind: ApprovalKind;
  /** Display title in the language current when the request was created, e.g. "Edit a file outside the project". Logic uses `kind`/`toolName`, never this text. */
  title: string;
  /** The command / path / provider summary, plain text. */
  detail: string;
  /** e.g. 'Bash', 'Write', 'provider:openai-images'. */
  toolName: string;
  /** Rule saved by "Sempre per questo progetto" (null = not offered). */
  alwaysRule: string | null;
  /** What the command does, in structured form (null = not analyzed, or an old client). */
  explanation: Explanation | null;
  /** The agent's own stated reason (e.g. the Bash description), shown only as a quote. */
  agentReason: string | null;
  /** The agent's tool call this request is about (Claude Code's `tool_use_id`), when it sent one. */
  toolUseId?: string;
  /** `paid-batch` requests only: the calls the user confirms together. */
  paidBatch?: PaidBatch;
  /** `question` requests only: the agent's questions, validated by the core (agent text: shown as plain text only). */
  questions?: AgentQuestion[];
  createdAt: string; expiresAt: string;
}
export type ApprovalDecision = 'once' | 'always' | 'deny';

export type ServerMessage =
  | { type: 'snapshot'; jobs: JobSummary[]; approvals: ApprovalRequest[]; locale: Locale; languageSetting: LanguageSetting; /** What 'system' resolves to on the core's machine. */ systemLocale: Locale;
    /** Report 41 (review C): per running creative job, the formats announced by `formatReady` so far. */
    ready?: Record<string, Record<string, { n: number; hash: string }>> }
  /** The language setting changed: the UI switches without reloading. */
  | { type: 'locale'; locale: Locale; setting: LanguageSetting; systemLocale: Locale }
  | { type: 'approval'; approval: ApprovalRequest }
  | { type: 'approval_resolved'; id: string; decision: ApprovalDecision | 'expired' | 'cancelled'; /** Same as the request's. */ toolUseId?: string }
  | { type: 'job'; job: JobSummary }
  | { type: 'agent'; jobId: string; event: AgentEvent }
  /** A creative's files changed (status, versions, conversation): clients refetch it. */
  | { type: 'creative'; project: string; creative: string }
  /**
   * Report 41: during creative turn `jobId`, format `format` of the version it is writing (`n`, not recorded yet) passed the
   * agent's check (validate_composition) with composition hash `hash`; null: a later check failed, it is not ready any more.
   * The UI shows it "in progress" until the turn ends (the version is still recorded at the end).
   */
  | { type: 'formatReady'; jobId: string; project: string; creative: string; n: number; format: string; hash: string | null }
  /** Brand kit, guidelines, sources or proposals of a project changed. */
  | { type: 'brand'; project: string }
  /** Assets or references of a project changed. */
  | { type: 'library'; project: string }
  /** The project's metadata (name, description, linked codebases) changed. */
  | { type: 'project'; project: string }
  /**
   * The project's brief session changed (decision 1421): clients refetch it. `fill`: the agent's `fill_brief` wrote `written`
   * and left `kept` as the user's, and took back `reclaimed` (the user asked); `ended`: the session was discarded or handed to
   * a creative. `revision`: the form's revision after the change (absent on `ended`).
   */
  | { type: 'brief-session'; project: string; sessionId: string; revision?: number; fill?: { written: BriefField[]; kept: BriefField[]; reclaimed: BriefField[] }; ended?: true }
  /** A video's analysis changed state (decision 1468): its view as `GET …/video-analyses/view` returns it. */
  | { type: 'video-analysis'; project: string; file: string; view: VideoAnalysisView }
  /**
   * A creative's first turn waits for the analyses of its brief's videos (decision 1478): `files` are their names; empty: the
   * wait ended (done or skipped).
   */
  | { type: 'analysis-wait'; project: string; creative: string; files: string[] }
  /** A creative's subtitle sets changed (decision 1636): `lang` the one set, absent: any of them. Clients refetch them. */
  | { type: 'subtitles'; project: string; creative: string; lang?: LocaleTag }
  /**
   * Server phase 4 (spec §11): the lock on a creative (`scope` = its slug) or on the project (`scope` = '@project') changed;
   * null: it is free. Sent on the workspace's sockets by the platform, never by a single-user core.
   */
  | { type: 'lock'; project: string; scope: string; lock: LockView | null }
  /**
   * Server phase 5: the client review of a creative group (`scope` = `lockScopeOf(creative)`) changed: its link, a round
   * published, a client note or decision, a team reply. Clients refetch the review. Sent by the platform only.
   */
  | { type: 'review'; project: string; scope: string; event: 'link' | 'published' | 'note' | 'sent' | 'replied' };

/** Whether the desktop app updates itself: 'off' in a development run or an unsigned build, 'unknown' where there is no updater (browser, CLI) or before it has settled. */
export type UpdatesState = 'active' | 'off' | 'unknown';

export interface DoctorCheck {
  id: 'node' | 'git' | 'ffmpeg' | 'claude' | 'claude-auth' | 'sandbox' | 'shell-path' | 'workspace-path' | 'agent-deny-paths' | 'live-messages' | 'interrupt' | 'workspace-settings' | 'updates';
  label: string;
  ok: boolean;
  required: boolean;
  version?: string;
  message: string;
  fix?: string;
  /** Informational only: shown with a neutral mark and left out of the passed count (the updates row). */
  info?: true;
  /**
   * User report 91: what the setup can do for this row with one click (after a confirmation): install Claude Code, sign in
   * to Claude, install FFmpeg. The manual way stays in `fix`.
   */
  action?: 'install-claude' | 'sign-in' | 'install-ffmpeg';
  /** User report 91: the row waits for another one (the sign-in waits for Claude Code): no remedy box, nothing to do here. */
  waitsFor?: 'claude';
  /** User report 91: a technical row: the first-run setup shows it under "Technical details" (Settings shows every row). */
  technical?: true;
}

/** User report 91: one setup task (install Claude Code, sign in to Claude, install FFmpeg) as the core runs it. */
export interface SetupTaskState {
  state: 'idle' | 'running' | 'done' | 'failed' | 'cancelled';
  /** Why it failed: `timeout` (it took too long), `exit` (the installer or login ended with an error), `download` (FFmpeg). */
  error?: 'timeout' | 'exit' | 'download' | 'start';
  /** FFmpeg download progress. */
  bytes?: number;
  total?: number | null;
  /** Sign-in: the address to open when the browser did not open by itself (claude.ai/claude.com/anthropic.com only). */
  loginUrl?: string;
}

/** `GET /api/setup`: what the setup buttons may do here, and their tasks. */
export interface SetupStatus {
  platform: 'windows' | 'mac' | 'linux' | 'other';
  /** False when the server answers on a network address (not only on this computer): the buttons are refused. */
  allowed: boolean;
  /** The official native install command for this computer (shown under "Prefer to do it by hand?"). */
  claudeManual: string;
  /** The FFmpeg build the button installs here (null: none for this computer). */
  ffmpeg: { version: string; source: string; sizeBytes: number; license: string } | null;
  tasks: { claudeInstall: SetupTaskState; claudeLogin: SetupTaskState; ffmpegInstall: SetupTaskState };
}

export type ProjectListItem =
  /** `icon` (report 44): the icon shown, a path relative to the project (its files route), or null for the initials. */
  | { slug: string; ok: true; project: ProjectFile; icon?: string | null }
  | { slug: string; ok: false; error: string };

export type WorkspaceProblemCode = 'not-found' | 'invalid' | 'not-writable';
export interface WorkspaceProblem { code: WorkspaceProblemCode; message: string }

/** GET /api/workspace: `error` explains why a configured workspace is not usable (path is then the configured one). */
export interface WorkspaceInfo {
  path: string | null;
  settings: WorkspaceSettingsView | null;
  error: WorkspaceProblem | null;
  /** The folder the first-run setup suggests when none is configured: `<home>/MotionStudio` with the platform's separator. */
  suggestedPath?: string;
}

/** GET /api/projects/:slug. `jobKey` is the key of this project's agent jobs (to find an active one). */
export interface ProjectDetail { slug: string; project: ProjectFile; jobKey: string; /** Report 44: as in `ProjectListItem`. */ icon?: string | null }
/** A protected project file that differs from the state Motion Studio recorded (decisions log 141). */
export interface IntegrityFileChange { path: string; change: 'changed' | 'added' | 'removed' }
/**
 * The project's integrity state: a quarantine (no agent, no git) the user may lift by accepting the listed changes as
 * their own, and a git problem that is never acceptable (a config key, an attributes driver, a commondir/gitdir layout),
 * shown with its remedy. `token` identifies the listed state: accepting refuses when the files changed since.
 */
export interface ProjectIntegrity { quarantined: boolean; files: IntegrityFileChange[]; gitProblem: string | null; token: string }
