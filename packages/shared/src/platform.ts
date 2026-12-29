import { z } from 'zod';

export const workspaceRoleSchema = z.enum(['admin', 'member', 'viewer']);
export type WorkspaceRole = z.infer<typeof workspaceRoleSchema>;

/** Who a request acts for, as the platform in front of a workspace core names them (audit trails read it). */
export const platformActorSchema = z.object({
  userId: z.string(),
  label: z.string(),
  role: z.union([workspaceRoleSchema, z.literal('server-admin')]),
  /**
   * `mcp`: the request came from a person's own Claude through the remote MCP (a connector's connection). `plugin`: the
   * local plugin of 0.2.0 and earlier, retired at 0.3.0 (no request carries it any more; kept so older records still read).
   */
  via: z.enum(['plugin', 'mcp', 'service']).optional(),
  /** With `via`: the connector's client (or the old plugin token's name) the request signed in with (the audit names it). */
  tokenName: z.string().optional(),
});
export type PlatformActor = z.infer<typeof platformActorSchema>;

/** A service client as the workspace's administrators see it: never the key (only its prefix) and never the webhook secret. */
export const serviceClientSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  name: z.string(),
  keyPrefix: z.string(),
  webhookUrl: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  /** What the client cost this UTC month (USD), its live projects, and its events given up. */
  monthUsd: z.number(),
  projectCount: z.number().int(),
  failedEvents: z.number().int(),
});
export type ServiceClientView = z.infer<typeof serviceClientSchema>;

export const serviceClientCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  webhookUrl: z.string().trim().max(2048).nullable().optional(),
});
export const serviceClientUpdateSchema = z.object({
  webhookUrl: z.string().trim().max(2048).nullable(),
});

export const userSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  isAdmin: z.boolean(),
  disabled: z.boolean(),
  totpEnabled: z.boolean(),
});
export type User = z.infer<typeof userSchema>;
/** What the admin list shows: the same fields as `User`. */
export type UserView = User;

export const sessionViewSchema = z.object({
  userId: z.string(),
  user: userSchema,
  totpVerified: z.boolean(),
  expiresAt: z.number().int(),
});
export type SessionView = z.infer<typeof sessionViewSchema>;

export const workspaceViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number().int(),
  createdBy: z.string(),
});
export type WorkspaceView = z.infer<typeof workspaceViewSchema>;

/** A deleted project in the Cestino, as the server administration lists it (`GET /api/admin/trash`). */
export interface TrashedProjectView {
  id: string;
  workspaceId: string;
  /** `null` when the workspace no longer exists: the project cannot be restored. */
  workspaceName: string | null;
  slug: string;
  name: string;
  deletedBy: string | null;
  deletedAt: number;
  expiresAt: number;
  sizeBytes: number | null;
}

export const memberViewSchema = z.object({
  userId: z.string(),
  email: z.string(),
  name: z.string(),
  role: workspaceRoleSchema,
  addedAt: z.number().int(),
});
export type MemberView = z.infer<typeof memberViewSchema>;

export const auditActorTypeSchema = z.enum(['user', 'agent', 'plugin', 'client', 'system']);
export type AuditActorType = z.infer<typeof auditActorTypeSchema>;

export const auditEntryInputSchema = z.object({
  actorType: auditActorTypeSchema,
  actorId: z.string().nullable().optional(),
  actorLabel: z.string(),
  workspaceId: z.string().nullable().optional(),
  /** Dotted action name, e.g. `auth.login`, `workspace.member_set`. Never carries secret values. */
  action: z.string(),
  target: z.string().nullable().optional(),
  details: z.record(z.string(), z.unknown()).nullable().optional(),
  ip: z.string().nullable().optional(),
  client: z.string().nullable().optional(),
  costUsd: z.number().nullable().optional(),
});
export type AuditEntryInput = z.infer<typeof auditEntryInputSchema>;

export const auditEntrySchema = z.object({
  id: z.number().int(),
  at: z.number().int(),
  actorType: auditActorTypeSchema,
  actorId: z.string().nullable(),
  actorLabel: z.string(),
  workspaceId: z.string().nullable(),
  action: z.string(),
  target: z.string().nullable(),
  details: z.record(z.string(), z.unknown()).nullable(),
  ip: z.string().nullable(),
  client: z.string().nullable(),
  costUsd: z.number().nullable(),
});
export type AuditEntry = z.infer<typeof auditEntrySchema>;

// ---- auth and account API (platform) ----

/** A plausible email address: one `@`, non-empty parts, no spaces. Used by sign-in and invites. */
export const emailSchema = z.string().trim().max(320).regex(/^[^@\s]+@[^@\s]+$/);

export const loginRequestSchema = z.strictObject({
  email: emailSchema,
  password: z.string().min(1).max(1024),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

/** `totp`: the session waits for a code; `login`: an invite for an existing account, which signs in with its own password. */
export const loginResponseSchema = z.object({ next: z.enum(['done', 'totp', 'login']) });
export type LoginResponse = z.infer<typeof loginResponseSchema>;

export const totpCodeRequestSchema = z.strictObject({ code: z.string().regex(/^\d{6}$/) });
export type TotpCodeRequest = z.infer<typeof totpCodeRequestSchema>;

// ---- connector consent ----

/** Where the consent screen sends the browser: the connector's redirect with `code` and `state`. */
export const oauthAuthorizeResponseSchema = z.object({ redirect: z.string() });
export type OAuthAuthorizeResponse = z.infer<typeof oauthAuthorizeResponseSchema>;

// ---- remote MCP connectors ----

/**
 * The consent screen's approval for a connector (claude.ai, the Claude apps, Claude Code): the client and its redirect as
 * `/oauth/authorize` received them, the PKCE challenge, the state, the resource and a fresh 2FA code (absent: refused).
 */
export const mcpAuthorizeRequestSchema = z.strictObject({
  clientId: z.string().min(1).max(500),
  redirectUri: z.string().max(500),
  codeChallenge: z.string().regex(/^[\w-]{43}$/),
  state: z.string().max(500),
  resource: z.string().max(500).optional(),
  code: z.string().regex(/^\d{6}$/).optional(),
});
export type McpAuthorizeRequest = z.infer<typeof mcpAuthorizeRequestSchema>;

/** A connection of the signed-in user, as the account page lists it (never a token). */
export const mcpConnectionViewSchema = z.object({
  id: z.string(), clientName: z.string(), clientId: z.string(), createdAt: z.number(), lastUsedAt: z.number().nullable(),
});
export type McpConnectionView = z.infer<typeof mcpConnectionViewSchema>;

export const meResponseSchema = z.object({
  user: userSchema,
  workspaces: z.array(workspaceViewSchema.extend({ role: z.union([workspaceRoleSchema, z.literal('server-admin')]) })),
  mustEnrollTotp: z.boolean(),
  totpPending: z.boolean(),
});
export type MeResponse = z.infer<typeof meResponseSchema>;

export const inviteInfoResponseSchema = z.object({ email: z.string(), workspaceName: z.string().nullable() });
export type InviteInfoResponse = z.infer<typeof inviteInfoResponseSchema>;

export const inviteAcceptRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  password: z.string().min(1).max(1024),
});
export type InviteAcceptRequest = z.infer<typeof inviteAcceptRequestSchema>;

export const passwordChangeRequestSchema = z.strictObject({
  current: z.string().min(1).max(1024),
  next: z.string().min(1).max(1024),
});
export type PasswordChangeRequest = z.infer<typeof passwordChangeRequestSchema>;

export const totpBeginResponseSchema = z.object({ secret: z.string(), uri: z.string() });
export type TotpBeginResponse = z.infer<typeof totpBeginResponseSchema>;

/** `POST /api/account/totp/begin`: the current password, asked again before a second factor is bound to the account. */
export const totpBeginRequestSchema = z.strictObject({ password: z.string().min(1).max(1024) });
export type TotpBeginRequest = z.infer<typeof totpBeginRequestSchema>;

export const totpDisableRequestSchema = z.strictObject({
  password: z.string().min(1).max(1024),
  code: z.string().regex(/^\d{6}$/),
});
export type TotpDisableRequest = z.infer<typeof totpDisableRequestSchema>;

export const profileRequestSchema = z.strictObject({ name: z.string().trim().min(1).max(200) });
export type ProfileRequest = z.infer<typeof profileRequestSchema>;

// ---- admin, members and audit API (platform) ----

export const adminInviteRequestSchema = z.strictObject({
  email: emailSchema,
  isAdmin: z.boolean().optional(),
  workspaceId: z.string().optional(),
  role: workspaceRoleSchema.optional(),
});
export type AdminInviteRequest = z.infer<typeof adminInviteRequestSchema>;

export const workspaceInviteRequestSchema = z.strictObject({ email: emailSchema, role: workspaceRoleSchema });
export type WorkspaceInviteRequest = z.infer<typeof workspaceInviteRequestSchema>;

export const inviteLinkResponseSchema = z.object({ link: z.string() });
export type InviteLinkResponse = z.infer<typeof inviteLinkResponseSchema>;

export const userUpdateRequestSchema = z.strictObject({ disabled: z.boolean().optional(), isAdmin: z.boolean().optional() });
export type UserUpdateRequest = z.infer<typeof userUpdateRequestSchema>;

export const workspaceNameRequestSchema = z.strictObject({ name: z.string().trim().min(1).max(200) });
export type WorkspaceNameRequest = z.infer<typeof workspaceNameRequestSchema>;

export const memberRoleRequestSchema = z.strictObject({ role: workspaceRoleSchema });
export type MemberRoleRequest = z.infer<typeof memberRoleRequestSchema>;

/** Server settings; the audit retention has a floor of 30 days (spec §13). */
export const serverSettingsSchema = z.strictObject({
  requireTotp: z.boolean(),
  auditRetentionDays: z.number().int().min(30).max(36500),
});
export type ServerSettings = z.infer<typeof serverSettingsSchema>;

export const auditQuerySchema = z.object({
  workspaceId: z.string().optional(),
  actorId: z.string().optional(),
  action: z.string().optional(),
  target: z.string().optional(),
  from: z.coerce.number().int().optional(),
  to: z.coerce.number().int().optional(),
  before: z.coerce.number().int().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
export type AuditQuery = z.infer<typeof auditQuerySchema>;

// ---- queue limits (server phase 4, spec §17) ----

/** One queue limit: how many agent runs (or renders) may run at once. */
export const QUEUE_LIMIT_MIN = 1;
export const QUEUE_LIMIT_MAX = 16;
const queueLimitSchema = z.number().int().min(QUEUE_LIMIT_MIN).max(QUEUE_LIMIT_MAX);

export const queueResourceLimitsSchema = z.strictObject({ agent: queueLimitSchema, render: queueLimitSchema });
export type QueueResourceLimits = z.infer<typeof queueResourceLimitsSchema>;

/** `GET/PUT /api/admin/queue-limits` (server admins): the server's limits, and the default of every workspace. */
export const queueLimitsSchema = z.strictObject({ server: queueResourceLimitsSchema, workspaceDefault: queueResourceLimitsSchema });
export type QueueLimits = z.infer<typeof queueLimitsSchema>;

/** The limits a new server starts with. */
export const DEFAULT_QUEUE_LIMITS: QueueLimits = { server: { agent: 4, render: 2 }, workspaceDefault: { agent: 2, render: 1 } };

/** `PUT /api/w/:id/queue-limits` (workspace admins): the workspace's own limits; null = the server's default for workspaces. */
export const workspaceQueueLimitsSchema = z.strictObject({ agent: queueLimitSchema.nullable(), render: queueLimitSchema.nullable() });
export type WorkspaceQueueLimits = z.infer<typeof workspaceQueueLimitsSchema>;

/** `GET /api/w/:id/queue-limits`: the workspace's own limits, with the server's (the most it may set) and the default. */
export interface WorkspaceQueueLimitsView extends WorkspaceQueueLimits {
  server: QueueResourceLimits;
  workspaceDefault: QueueResourceLimits;
}

// ---- budgets (server phase 2, spec §2.7 and §16) ----

/** A monthly cap in USD: null = no cap; 0 refuses every paid call of its scope. */
const budgetCapSchema = z.number().finite().min(0).max(1_000_000).nullable();

/** The monthly caps of a workspace (UTC calendar month): the total of the paid services and each provider's own. */
export const budgetCapsSchema = z.strictObject({
  totalUsd: budgetCapSchema,
  openaiUsd: budgetCapSchema,
  elevenlabsUsd: budgetCapSchema,
  higgsfieldUsd: budgetCapSchema,
});
export type BudgetCaps = z.infer<typeof budgetCapsSchema>;

/** A cap's scope: one paid provider, or the total of them. */
export const budgetScopeSchema = z.enum(['total', 'openai', 'elevenlabs', 'higgsfield']);
export type BudgetScope = z.infer<typeof budgetScopeSchema>;

/** What the paid services cost this month (estimates at list price, as recorded). */
export const budgetSpentSchema = z.object({ total: z.number(), openai: z.number(), elevenlabs: z.number(), higgsfield: z.number(), gemini: z.number(), anthropic: z.number() });
export type BudgetSpent = z.infer<typeof budgetSpentSchema>;

/**
 * `GET /api/w/:id/budget`: the caps, this month's spend, `warn` (a capped scope at 80% or more), the scopes refused
 * (`blocked`, at 100%) and the Claude runs of the month, shown apart: they never count against a cap (spec §16).
 */
export const budgetViewSchema = z.object({
  caps: budgetCapsSchema,
  spent: budgetSpentSchema,
  month: z.string(),
  warn: z.boolean(),
  blocked: z.array(budgetScopeSchema),
  claude: z.object({ runs: z.number().int(), costUsd: z.number() }),
});
export type BudgetView = z.infer<typeof budgetViewSchema>;

/**
 * `GET /api/admin/whisper` (server admins): the Whisper program found on the server's PATH (detected once, at start; null:
 * none), the models with their size and whether they are installed (shared by every workspace), and the last install.
 */
export const whisperAdminViewSchema = z.object({
  program: z.object({ path: z.string(), version: z.string().nullable() }).nullable(),
  models: z.array(z.object({ id: z.enum(['small', 'large-v3-turbo']), sizeBytes: z.number().int(), installed: z.boolean() })),
  install: z.object({
    model: z.enum(['small', 'large-v3-turbo']), state: z.enum(['running', 'done', 'failed']), bytes: z.number(), total: z.number(), error: z.string().optional(),
  }).nullable(),
});
export type WhisperAdminView = z.infer<typeof whisperAdminViewSchema>;

// ---- codebases and git credentials (server phase 2, spec §2.15 and §16) ----

/** `PUT /api/w/:id/git-credentials/:host`: the token is sealed on the server and never sent back. */
export const gitCredentialRequestSchema = z.strictObject({
  username: z.string().trim().min(1).max(200),
  token: z.string().trim().min(1).max(4096),
});
export type GitCredentialRequest = z.infer<typeof gitCredentialRequestSchema>;

/** A stored git credential as listed: its host, user name, who saved it and when (never the token). */
export const gitCredentialViewSchema = z.object({
  host: z.string(), username: z.string(), setBy: z.string().nullable(), setAt: z.number(),
});
export type GitCredentialView = z.infer<typeof gitCredentialViewSchema>;

/** `POST /api/w/:id/codebases` with JSON: a git codebase (`https://` only; `ref` a branch or tag, default the remote's HEAD). */
export const codebaseGitRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  url: z.string().trim().min(1).max(2000),
  ref: z.string().trim().min(1).max(200).optional(),
});
export type CodebaseGitRequest = z.infer<typeof codebaseGitRequestSchema>;

export const codebaseStatusSchema = z.enum(['ready', 'syncing', 'error']);
export type CodebaseStatus = z.infer<typeof codebaseStatusSchema>;

/** A codebase of a workspace: read-only files the workspace's agent can read, from a git clone or a zip upload. */
export const codebaseViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['git', 'zip']),
  url: z.string().nullable(),
  ref: z.string().nullable(),
  status: codebaseStatusSchema,
  error: z.string().nullable(),
  sizeBytes: z.number().nullable(),
  syncedAt: z.number().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.number(),
  /** Only in the list (`GET`): the folder to link the codebase by (a server path). */
  folder: z.string().optional(),
});
export type CodebaseView = z.infer<typeof codebaseViewSchema>;

/**
 * Server phase 3: the bucket mirror as a server admin sees it. `units` are the mirrored folders (each workspace's root and
 * each project); `pending` those with changes not yet in the bucket, `failing` those whose last snapshot failed (retried
 * with backoff). Times are epoch ms. The backup fields describe the database backups.
 */
export const storageStatusSchema = z.object({
  configured: z.boolean(),
  endpoint: z.string().nullable(),
  bucket: z.string().nullable(),
  /** The bucket marker could not be verified at start: nothing is written to the bucket until it can be. */
  held: z.boolean(),
  units: z.number(),
  /** Units with nothing pending and no error. */
  synced: z.number(),
  pending: z.number(),
  failing: z.number(),
  /** The units in error, newest first (at most 20). `unit`: the bucket prefix, or a readable label once the route resolved the workspace. `code`: a MirrorError / StorageError code (`diverged`, `unreachable`, ...). */
  failingUnits: z.array(z.object({ unit: z.string(), code: z.string(), message: z.string(), since: z.number() })),
  oldestUnsyncedAt: z.number().nullable(),
  lastSyncAt: z.number().nullable(),
  lastError: z.string().nullable(),
  lastBackup: z.object({ at: z.number(), size: z.number() }).nullable(),
  backupError: z.string().nullable(),
});
export type StorageStatus = z.infer<typeof storageStatusSchema>;

/**
 * Server phase 4, Task 6: `GET /api/admin/agents`. `claudeVersion`: the installed Claude Code, null when not found.
 * `isolation`: whether agent runs can be isolated from the server's data (the sandbox); without it no run starts, and
 * `reason` says why (in the server's language).
 */
export interface AgentServerStatus {
  claudeVersion: string | null;
  isolation: { available: boolean; reason: string };
}

/**
 * Server phase 3: the answer of `POST /api/w/:id/projects/import` (a project of the local app, uploaded as a zip).
 * `renamed`: the slug was taken (here or in the bucket), so the project came in as a copy (`<slug>-2`, `<name> (2)`).
 * `droppedCodebases`: linked codebases that were folders of the user's computer, cleared. `stored`: the project reached
 * the bucket before the answer (false with storage off or the bucket unreachable: it syncs once the bucket is back).
 */
export const importResultSchema = z.object({
  slug: z.string(),
  name: z.string(),
  renamed: z.boolean(),
  droppedCodebases: z.number(),
  stored: z.boolean(),
});
export type ImportResult = z.infer<typeof importResultSchema>;

// ---- Claude accounts (server phase 4): managed only from the server admin screen, the token never sent back ----

export const claudeAccountKindSchema = z.enum(['oauth-token', 'api-key']);
export type ClaudeAccountKind = z.infer<typeof claudeAccountKindSchema>;

/** A Claude account as a server admin sees it: never its token. `running`: turns in flight on it now. */
export interface ClaudeAccountView {
  id: string;
  label: string;
  kind: ClaudeAccountKind;
  status: 'active' | 'limited' | 'error';
  limitedUntil: number | null;
  lastError: string | null;
  lastUsedAt: number | null;
  running: number;
  workspaceIds: string[];
}

/** A Claude account of a workspace, in its order of use, as a workspace admin reads it. */
export interface WorkspaceClaudeAccount { id: string; label: string; status: ClaudeAccountView['status']; limitedUntil: number | null }

const claudeLabel = z.string().trim().min(1).max(100);
const claudeSecret = z.string().trim().min(1).max(4096);

/** `POST /api/admin/claude-accounts`. */
export const claudeAccountCreateSchema = z.strictObject({ label: claudeLabel, kind: claudeAccountKindSchema, secret: claudeSecret });
export type ClaudeAccountCreate = z.infer<typeof claudeAccountCreateSchema>;

/** `PATCH /api/admin/claude-accounts/:id`: a new name, a new token, or both (at least one). */
export const claudeAccountUpdateSchema = z.strictObject({ label: claudeLabel.optional(), secret: claudeSecret.optional() })
  .refine((b) => b.label !== undefined || b.secret !== undefined);
export type ClaudeAccountUpdate = z.infer<typeof claudeAccountUpdateSchema>;

/** `PUT /api/admin/workspaces/:id/claude-accounts`: the workspace's accounts, in their order of use. */
export const claudeAccountAssignSchema = z.strictObject({ accountIds: z.array(z.string().min(1).max(100)).max(50) });

// ---- creative and project locks (server phase 4, spec §11) ----

/** The scope of the project's own lock (brand kit writes, brand analyses); a creative's lock has the creative's slug. */
export const PROJECT_LOCK_SCOPE = '@project';
/**
 * The lock scope of a creative: a variant (`foo~b`, a sister of creative `foo`) shares its host's lock (ruling T8-A), so
 * the part before `~`; '@project' and plain slugs are unchanged.
 */
export function lockScopeOf(slug: string): string {
  const i = slug.indexOf('~');
  return i < 0 ? slug : slug.slice(0, i);
}
/** The client sends a heartbeat for each lock it holds this often (a lock with none for 2 min expires on the server). */
export const LOCK_HEARTBEAT_MS = 30_000;

/**
 * A lock on a creative (`scope` = its slug) or on the whole project (`scope` = PROJECT_LOCK_SCOPE). `holder.name` and
 * `takeover.name` are display names (never emails). `agentRunning`: an agent works there now; the lock cannot pass to
 * anyone else until it ends. `takeover`: someone asked for the lock and the holder has not answered yet.
 */
export interface LockView {
  project: string;
  scope: string;
  holder: { userId: string; name: string };
  since: number;
  lastActiveAt: number;
  agentRunning: boolean;
  takeover: { userId: string; name: string; askedAt: number } | null;
  /** `mcp`: the holder holds it from their own Claude through the remote MCP (their last take or heartbeat came from it). */
  via?: 'mcp';
}

/** `POST /api/w/:id/locks`, `DELETE /api/w/:id/locks`, `POST /api/w/:id/locks/takeover`. */
export const lockTargetSchema = z.strictObject({
  project: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  scope: z.string().regex(/^(?:@project|[a-z0-9][a-z0-9~-]{0,99})$/),
});
export type LockTarget = z.infer<typeof lockTargetSchema>;
/** `POST /api/w/:id/locks/heartbeat`: `active` when the person did something since the last one. */
export const lockHeartbeatSchema = lockTargetSchema.extend({ active: z.boolean() });
/** `POST /api/w/:id/locks/takeover/answer`: the holder gives the lock (`true`) or keeps it. */
export const lockAnswerSchema = lockTargetSchema.extend({ give: z.boolean() });

// ---- client review links (phase 5) ----

export type ReviewLinkStatus = 'open' | 'read-only' | 'disabled';
export type ReviewRoundStatus = 'open' | 'sent' | 'imported';
export interface ReviewFile {
  key: string; format: string; locale: string | null; kind: 'video' | 'image';
  name: string; width: number; height: number; durationSec: number | null; sha256: string;
}
export interface ReviewReplyView { id: string; status: 'resolved' | 'answered'; text: string; author: string; at: number }
/** `author` is the name the client typed (client notes). */
export interface ReviewNoteView {
  id: string; file: string; t: number | null; x: number | null; y: number | null; text: string;
  author: string; status: 'open' | 'resolved' | 'answered'; at: number; replies: ReviewReplyView[];
}
/** `viewedAt`: when the client first opened this round (null: not yet). */
export interface ReviewRoundView {
  id: string; number: number; creative: string; version: number; files: ReviewFile[];
  changelog: string; status: ReviewRoundStatus; decision: 'approved' | 'changes' | null; message: string | null;
  sentBy: string | null; sentAt: number | null; publishedAt: number; viewedAt: number | null; notes: ReviewNoteView[];
}
/** `rounds` newest first. */
export interface ReviewLinkView {
  id: string; url: string; status: ReviewLinkStatus; locale: 'it' | 'en'; createdAt: number; rounds: ReviewRoundView[];
}

/**
 * Final review A-M2/B-I2: whether the team or the agent may answer the notes of `round`. A round the client sent (`sent`,
 * `imported`) takes replies, and so does an `open` round that is no longer the newest (`newestId`): a newer version came out
 * before the client sent it. Only the newest `open` round is refused: the client is still writing there. The server and the
 * Cliente tab use this same rule.
 */
export function reviewRoundTakesReplies(round: Pick<ReviewRoundView, 'id' | 'status'>, newestId: string | null): boolean {
  return round.status !== 'open' || round.id !== newestId;
}

/**
 * Final review B-I1: the one order of a round's notes, for their numbers on the client page and in the Cliente tab (and their
 * markers): by the round's file order (`files`, when given), then whole-file notes (no time) first, then by time, then in
 * the order they were written. Returns a new array.
 */
export function orderReviewNotes<N extends Pick<ReviewNoteView, 'file' | 't' | 'at'>>(notes: readonly N[], files: ReadonlyArray<Pick<ReviewFile, 'key'>> = []): N[] {
  const rank = new Map(files.map((f, i) => [f.key, i]));
  const fileRank = (n: N) => rank.get(n.file) ?? files.length;
  return [...notes].sort((a, b) => fileRank(a) - fileRank(b) || (a.t ?? -1) - (b.t ?? -1) || a.at - b.at);
}

// ---- review link routes (phase 5, Task 3) ----

/** `POST /api/w/:id/review/:project/:scope/link`: the link's language (the client page's, never the team's). */
export const reviewLinkCreateSchema = z.object({ locale: z.enum(['it', 'en']) });
/** `PATCH /api/w/:id/review/:project/:scope/link`. */
export const reviewLinkStatusSchema = z.object({ status: z.enum(['open', 'read-only', 'disabled']) });
/** `POST /api/w/:id/review/:project/:scope/notes/:note/replies`: a team member answers a client's note. */
export const reviewTeamReplySchema = z.object({ status: z.enum(['resolved', 'answered']), text: z.string() });

/** The header the client page sends its key in (32 random bytes, base64url, kept in the browser). */
export const REVIEW_CLIENT_HEADER = 'x-review-client';
export const REVIEW_CLIENT_KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * `POST /api/review/:token/notes`. `round`: the round the page shows; a newer one published since answers 409
 * `review-round-closed`, so a note never lands on a version the client has not seen. `t` in seconds, `x`/`y` in 0–1 of the
 * frame (both or neither); the lengths are checked by the server.
 */
export const reviewNoteAddSchema = z.object({
  round: z.string(), file: z.string(), t: z.number().nullable(), x: z.number().nullable(), y: z.number().nullable(),
  text: z.string(), author: z.string(),
});
/** `PATCH /api/review/:token/notes/:note`. */
export const reviewNoteChangeSchema = z.object({ text: z.string() });
/** `POST /api/review/:token/send`: Approva or Chiedi modifiche, on the round the page shows. */
export const reviewSendSchema = z.object({
  round: z.string(), decision: z.enum(['approved', 'changes']), message: z.string(), author: z.string(),
});

/** A note as the client sees it: `mine` when it was written with this browser's client key. */
export interface ReviewPublicNote extends ReviewNoteView { mine: boolean }
/** A file with its signed media URL (`/r-media/<link>/<round>/<file>?s=…`, valid 6 h: the page reads the state again). */
export interface ReviewPublicFile extends ReviewFile { url: string }
/** A round as the client sees it: no team names, no view times. */
export interface ReviewPublicRound extends Omit<ReviewRoundView, 'sentBy' | 'viewedAt' | 'files' | 'notes'> {
  files: ReviewPublicFile[]; notes: ReviewPublicNote[];
}
/** `GET /api/review/:token`. `round` null: the team has not published yet. */
export interface ReviewPublicState {
  link: { id: string; status: 'open' | 'read-only'; locale: 'it' | 'en' };
  project: { name: string };
  creative: { title: string };
  round: ReviewPublicRound | null;
  previous: ReviewPublicRound | null;
}
