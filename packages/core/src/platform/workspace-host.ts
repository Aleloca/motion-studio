import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { ServiceObjects } from './svc/objects.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Duplex } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PROJECT_LOCK_SCOPE, lockScopeOf, type AgentServerStatus, type JobSummary, type LockView, type PlatformActor, type ServerMessage, type WorkspaceRole } from '@motion-studio/shared';
import { cachedSandboxDetection, type SandboxSupport } from '../agent/sandbox.ts';
import { AppConfigStore } from '../app-config.ts';
import { AgentBridge } from '../bridge/bridge.ts';
import type { Git } from '../git.ts';
import { LanguageController, t } from '../i18n.ts';
import type { JobQueue } from '../jobs/job-queue.ts';
import { IntegrityStore } from '../project-integrity.ts';
import { jobTouches, keyInProject, projectOfJobKey } from '../project-removal.ts';
import { buildServer, type ServerDeps } from '../server/app.ts';
import { DownloadArea } from '../creatives/download-area.ts';
import type { DraftPlatform } from '../creatives/local-sync.ts';
import { CodedError, SLUG_RE, WorkspaceStore } from '../workspace-store.ts';
import { serverDenyPaths } from './agent-isolation.ts';
import { PlatformAgentRuns } from './agent-runs.ts';
import { AuditLog, auditActorOf } from './audit.ts';
import { serverTrash } from './server-trash.ts';
import { reviewHooksFor } from './review-hooks.ts';
import { ReviewStore } from './review-store.ts';
import type { ClaudeAccounts } from './claude-accounts.ts';
import { Budgets } from './budgets.ts';
import { CreativeLocks, LOCK_SWEEP_MS, LockError } from './creative-locks.ts';
import type { PlatformDb } from './db.ts';
import type { ServerJobGate } from './server-job-gate.ts';
import { PlatformError } from './guards.ts';
import { ProjectTrash } from './project-trash.ts';
import { allows, needFor } from './route-policy.ts';
import type { StorageService } from './storage/storage-service.ts';
import { WorkspaceVault } from './workspace-vault.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The one route the loopback bridge path reaches (`/w/<id>/api/bridge/<tool>` → this pattern). */
const BRIDGE_ROUTE = '/api/bridge/:tool';
/** Task 8: the routes that change a creative (its lock, scope = the creative's slug) and the brand kit (the project lock). */
const CREATIVE_ROUTE = /\/creatives\/:c(?:\/|$)/;
const BRAND_ROUTE = /^\/api\/projects\/:slug\/brand(?:\/|$)/;
/** Final review B1: changes under a creative that also write the brand kit: they need the project lock as well. */
const BRAND_WRITE_UNDER_CREATIVE = new Set([
  'POST /api/projects/:slug/creatives/:c/versions/:n/formats/:f/use-as-brand-logo',
]);
/**
 * Ruling T8-D: changes under a creative that only look at it, neither checked nor taking its lock: the live preview's
 * session (§11 "sola lettura dal vivo"). `export/prepare` is not here: it starts the renders an export needs (writes
 * outputs), so it stays locked like every render.
 */
const LOCK_EXEMPT = new Set([
  'POST /api/projects/:slug/creatives/:c/versions/:n/preview-session',
  'DELETE /api/projects/:slug/creatives/:c/versions/:n/preview-session/:token',
  // Remote MCP: discarding one's own draft changes nothing anyone else sees (the route frees the person's lock).
  'DELETE /api/projects/:slug/creatives/:c/draft',
  'DELETE /api/projects/:slug/brand/draft',
  // Remote MCP (spec §5.6): previewing one's own draft only looks at it, like a version's live preview.
  'POST /api/projects/:slug/creatives/:c/draft/preview-session',
]);
/** Final review I1: the only changes a workspace admin may make to a service client's project: stopping its jobs. */
const CLIENT_JOB_STOP = new Set(['POST /api/jobs/:id/cancel', 'POST /api/jobs/:id/stop']);
/** Remote MCP (spec §5.5): a person's draft routes; their reads through the MCP count as the lock's heartbeat. */
const DRAFT_ROUTE = /\/(?:creatives\/:c|brand)\/draft(?:\/|$)/;

/** A route a core registered: the method and the pattern, as Fastify's `onRoute` reports them. */
export interface CoreRoute { method: string; url: string }

/** The route a forwarded request matched in its core: the pattern and its params (never the URL, nor its query). */
export interface MatchedRoute { method: string; pattern: string; params: Record<string, string> }

/**
 * What the platform's start passes once to every workspace core (git, runner, doctor, render, media, sandbox, mcpCommand…),
 * the live preview's included (server phase 6): `uiOrigins` (PLATFORM_ORIGIN or the listen origin, plus MS_DEV_UI_ORIGIN)
 * and `compositionServer`, the platform's one composition server that every core mints its preview sessions on.
 */
export type WorkspaceBaseDeps = Omit<ServerDeps, 'appConfig' | 'trustedFront' | 'configDir' | 'vault' | 'bridge' | 'integrity' | 'onRoute' | 'codebaseRoots' | 'agentSecurityServerAdminOnly' | 'userSettingsOnly' | 'runHooks' | 'requireSandbox' | 'rulesProtectedDir' | 'isolation' | 'whisperModelsDir' | 'serverOnlyTranscription' | 'usageSink' | 'paidGate' | 'jobGate' | 'externalEvents' | 'review' | 'downloads' | 'onExportDone' | 'draftPlatform' | 'projectRemoval' | 'automaticClientOf' | 'onServiceJobSettled'>;

export interface WorkspaceHostOptions {
  dataDir: string;
  /** The platform database and `SECRET_KEY`: the workspaces' provider keys live there, sealed. */
  store: PlatformDb;
  secretKey: Buffer;
  baseDeps: WorkspaceBaseDeps;
  /** The workspaces' budgets (shared with the platform's budget routes); default one on `store`. */
  budgets?: Budgets;
  /** Test seam (counts builds, fakes an instance); default `buildServer`. */
  build?: typeof buildServer;
  /**
   * The bucket mirror (server phase 3): a workspace's folders are hydrated before its core is built, and every request
   * that may change them marks them dirty once answered; a review write (phase 5) asks it for a database backup soon.
   * Absent: nothing mirrored.
   */
  storage?: Pick<StorageService, 'hydrateWorkspace' | 'markDirty' | 'forgetProject' | 'rememberProject' | 'releaseProject'>
    & Partial<Pick<StorageService, 'scheduleBackup'>>;
  /**
   * Server phase 4, Task 5: the server's Claude accounts. Given: every agent run of a workspace leases one of the accounts
   * assigned to it (PlatformAgentRuns, one for the server). Absent: the server's own Claude login.
   */
  claudeAccounts?: ClaudeAccounts;
  /**
   * Server phase 4, Task 7 (spec §17): the server's one queue gate; each core's queue waits at its view of it
   * (`forWorkspace`). Absent: each core's lanes alone.
   */
  jobGate?: ServerJobGate;
  /** The clock of the creative locks (Task 8); default `Date.now`. Test seam. */
  now?: () => number;
  /**
   * Server phase 5: the bucket a published review round must reach before it is recorded (`syncUnitNow` of its project).
   * Absent or null: storage is off, nothing to wait for.
   */
  mirror?: Pick<StorageService, 'syncUnitNow'> | null;
}

interface Instance { ready: Promise<FastifyInstance>; bridge: AgentBridge; routes: CoreRoute[] }
interface LiveSocket { userId: string; close(code: number, reason: string): void }

/**
 * `url` without its first `drop` path segments, `prefix` put in their place. The rest of the path and the query string are
 * kept byte for byte (signed URLs are signed over the internal path). `id` must be the last dropped segment, decoded: a
 * request is never sent to another workspace's core than the one the platform checked.
 */
function rewriteUrl(url: string, drop: number, prefix: string, id: string): string {
  const q = url.indexOf('?');
  const path = q < 0 ? url : url.slice(0, q);
  const parts = path.split('/');
  let seg: string;
  try { seg = decodeURIComponent(parts[drop] ?? ''); } catch { seg = ''; }
  if (parts[0] !== '' || parts.length <= drop || seg !== id) throw new Error(`workspace url mismatch: ${url}`);
  const rest = parts.slice(drop + 1);
  return (rest.length ? `${prefix}/${rest.join('/')}` : prefix || '/') + (q < 0 ? '' : url.slice(q));
}

/**
 * Server phase 1 (spec §6 A): one single-user core (`buildServer`) per workspace, built on first use and kept, behind the
 * platform. Instances never listen: the platform hands them its requests (`forward`), WebSocket upgrades (`upgrade`) and,
 * from loopback, the `studio` MCP server's bridge calls (`forwardBridge`).
 */
export class WorkspaceHost {
  /** Who each forwarded request acts for, set by the platform before it forwards (never a header a client could send). */
  readonly actors = new WeakMap<IncomingMessage, PlatformActor>();
  /**
   * The role the route policy checks for a forwarded request, when it differs from the actor's (a server admin who is also
   * a member of the workspace keeps the server admin's reach). Absent: the actor's role.
   */
  readonly policyRoles = new WeakMap<IncomingMessage, WorkspaceRole | 'server-admin'>();
  /** The route each forwarded request matched in its core (read by the platform's request audit once it is answered). */
  readonly matched = new WeakMap<IncomingMessage, MatchedRoute>();
  /**
   * Requests a signed link opened (a download's or a video analysis's: the verified signature is the capability, for one
   * file): the rule of the service clients' projects (people only, final review I1) is not theirs.
   */
  readonly linkRequests = new WeakSet<IncomingMessage>();
  /** Requests that came through the loopback bridge path: they may reach the bridge route and nothing else. */
  private readonly bridgeCalls = new WeakSet<IncomingMessage>();
  /**
   * The actor of the request being handed to a core: the vault's `onChange` fires deep inside that core's handler, where the
   * request is out of reach, so `forward` runs the core's routing inside this scope (async context follows the handler).
   */
  private readonly actorScope = new AsyncLocalStorage<PlatformActor | null>();
  private readonly audit: AuditLog;
  /** Monthly budgets: every core's paid gate and usage sink go through this one instance (its reservations are in memory). */
  readonly budgets: Budgets;
  private readonly instances = new Map<string, Instance>();
  /** Projects held by a purge (`holdProject`), with how many holds each. */
  private readonly held = new Map<string, number>();
  /** Each built core's job queue (Service API: a purge or a revoke cancels jobs in it). */
  private readonly queues = new Map<string, JobQueue>();
  private readonly sockets = new Map<string, Set<LiveSocket>>();
  private readonly build: typeof buildServer;
  /**
   * Process-wide state every core shares: the integrity store Git and the routes read (the active one; records are keyed
   * by the project's real path, so workspaces never collide) and the language (`t()` reads one locale for the process).
   */
  readonly integrity: IntegrityStore;
  readonly language: LanguageController;
  /** Server phase 4, Task 5: the agent runs' accounts, records and audit (null without `claudeAccounts`). */
  readonly agentRuns: PlatformAgentRuns | null;
  /** Server phase 4, Task 7: the queue limits every core waits at (null without one). */
  readonly jobGate: ServerJobGate | null;
  /** Server phase 4, Task 8 (spec §11): the creative and project locks of every workspace; changes go to its sockets. */
  readonly locks: CreativeLocks;
  /** Server phase 5 (spec §2.13): the client review links of every workspace; each core gets its seam (`reviewHooksFor`). */
  readonly reviews: ReviewStore;
  /** Who hears each workspace's platform events (its core's hub, through `externalEvents`). */
  private readonly listeners = new Map<string, Set<(m: ServerMessage) => void>>();
  /** Service API (webhooks): told each job of a core that may be a service client's once it settled. */
  private readonly jobSettledListeners = new Set<(workspaceId: string, jobId: string) => void>();
  private readonly sweepTimer: NodeJS.Timeout;
  /**
   * The projects' Cestino: every core's project deletion and the server admin's Cestino routes go through this one
   * instance (a restore or purge running is refused a second time by it).
   */
  readonly projectTrash: ProjectTrash;
  private platformPort: number | null = null;
  private closed = false;
  /** One sandbox detection for every core and the admin's agents card (Task 6). */
  private readonly sandbox: () => Promise<SandboxSupport>;
  private versionCache: { at: number; value: Promise<string | null> } | null = null;

  private readonly objects: ServiceObjects;

  constructor(private readonly opts: WorkspaceHostOptions) {
    this.build = opts.build ?? buildServer;
    this.audit = new AuditLog(opts.store);
    this.budgets = opts.budgets ?? new Budgets(opts.store, this.audit);
    this.integrity = new IntegrityStore(opts.dataDir).activate();
    // Not applied here: building the host (or a core) never changes the current locale.
    this.language = opts.baseDeps.language ?? new LanguageController('system', []);
    // An agent starting or ending on a scope changes its lock (reported again, or free to expire): the locks are told.
    this.agentRuns = opts.claudeAccounts ? new PlatformAgentRuns({
      store: opts.store, accounts: opts.claudeAccounts, audit: this.audit,
      onRunningChange: (ws, project, scope) => this.locks.agentChanged(ws, project, scope),
      claimLock: (ws, project, scope, actor, o) => this.locks.claimForRun(ws, project, scope, actor, o),
      // Ruling F-B: a run waiting for an account's reset does not hold a place in the queue limits meanwhile.
      onWaiting: (ws, jobId) => this.jobGate?.pause(ws, jobId),
      onResumed: (ws, jobId) => this.jobGate?.resume(ws, jobId),
    }) : null;
    this.locks = new CreativeLocks(opts.store, {
      ...(opts.now ? { now: opts.now } : {}), audit: this.audit,
      agentRunning: (ws, project, scope) => this.agentRuns?.agentRunning(ws, project, scope) ?? false,
      onChange: (ws, project, scope, lock) => this.broadcast(ws, { type: 'lock', project, scope, lock }),
    });
    this.sweepTimer = setInterval(() => {
      try { this.locks.sweep(); } catch { /* the database is closing: the next sweep (if any) tries again */ }
    }, LOCK_SWEEP_MS);
    this.sweepTimer.unref();
    this.sandbox = opts.baseDeps.sandbox ?? cachedSandboxDetection();
    this.jobGate = opts.jobGate ?? null;
    this.reviews = new ReviewStore(opts.store, opts.secretKey, opts.now);
    this.objects = new ServiceObjects(opts.store.db);
    // An automatic project commits no media, whatever its own files say: the platform's record (service_objects) OR the
    // project's own `automatic` mark turns the policy on (fail closed: a record that failed to be written never leaves it off).
    const real = (path: string): string => { try { return realpathSync(path); } catch { return resolve(path); } };
    opts.baseDeps.git?.setAutomaticPolicy((dir) => {
      const parts = relative(real(join(opts.dataDir, 'workspaces')), real(dir)).split(sep);
      if (parts.length !== 3 || parts[1] !== 'projects' || parts[0] === '..' || parts[0] === '') return false;
      if (this.objects.byInternal('project', parts[0]!, parts[2]!, parts[2]!) !== null) return true;
      try { return (JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8')) as { automatic?: unknown }).automatic !== undefined; } catch { return false; }
    });
    this.projectTrash = new ProjectTrash({
      db: opts.store, dataDir: opts.dataDir, storage: opts.storage ?? null, git: opts.baseDeps.git, integrity: this.integrity,
    });
  }

  /**
   * Remote MCP: a workspace core's side of a draft save (`ServerDeps.draftPlatform`), for the actor of the request being
   * served (its `actorScope`): the person's name and email from the users table, and their locks.
   */
  private draftPlatformFor(workspaceId: string): DraftPlatform {
    const actor = (): PlatformActor => {
      const a = this.actorScope.getStore();
      if (!a) throw new CodedError(403, t().platform.roleTooLow, 'role');
      return a;
    };
    return {
      person: () => {
        const a = actor();
        const row = this.opts.store.db.prepare('SELECT name, email FROM users WHERE id = ?').get(a.userId) as { name: string; email: string } | undefined;
        return { name: row?.name.trim() || a.label, email: row?.email ?? a.label };
      },
      released: (project, scopes) => {
        const a = actor();
        for (const scope of new Set(scopes.map(lockScopeOf))) this.locks.release(workspaceId, project, scope, a);
      },
    };
  }

  /**
   * Task 6: what the server admin's Agents card shows: the installed Claude Code (cached for a minute, as the cores do) and
   * whether agent runs can be isolated, with the reason when not (no run starts without it).
   */
  async agentStatus(): Promise<AgentServerStatus> {
    const read = this.opts.baseDeps.claudeVersion;
    if (read && (!this.versionCache || Date.now() - this.versionCache.at > 60_000)) {
      this.versionCache = { at: Date.now(), value: read().catch(() => null) };
    }
    const [claudeVersion, sandbox] = await Promise.all([
      this.versionCache?.value ?? Promise.resolve(null),
      this.sandbox().catch((err: unknown): SandboxSupport => ({ available: false, reason: err instanceof Error ? err.message : String(err) })),
    ]);
    return { claudeVersion, isolation: { available: sandbox.available, reason: sandbox.reason } };
  }

  /** The port the platform listens on (Task 9 calls it right after `listen`): the agents' bridge goes through it. */
  setPlatformPort(port: number): void {
    this.platformPort = port;
    for (const [id, inst] of this.instances) inst.bridge.setOrigin(this.bridgeUrl(id));
  }

  private bridgeUrl(id: string): string { return `http://127.0.0.1:${this.platformPort}/w/${id}`; }

  /** The bridge origin the agents of a running workspace core call back to, or null (not built, or no port yet). */
  bridgeOrigin(id: string): string | null { return this.instances.get(id)?.bridge.origin ?? null; }

  /** The cores' one hardened Git (its per-dir lock and change listeners are shared): the platform's project import uses it. */
  get git(): Git { return this.opts.baseDeps.git; }

  /** The workspace's core, built once: concurrent callers share one build; a failed build is forgotten, so the next call retries. */
  get(workspaceId: string): Promise<FastifyInstance> {
    if (!UUID.test(workspaceId)) return Promise.reject(new Error(`not a workspace id: ${workspaceId}`));
    if (this.closed) return Promise.reject(new Error('workspace host closed'));
    const existing = this.instances.get(workspaceId);
    if (existing) return existing.ready;
    const bridge = new AgentBridge();
    if (this.platformPort !== null) bridge.setOrigin(this.bridgeUrl(workspaceId));
    const routes: CoreRoute[] = [];
    const inst: Instance = { bridge, routes, ready: this.start(workspaceId, bridge, routes) };
    this.instances.set(workspaceId, inst);
    inst.ready.catch(() => { if (this.instances.get(workspaceId) === inst) this.instances.delete(workspaceId); });
    return inst.ready;
  }

  /**
   * The folder of a project of the workspace (`<dataDir>/workspaces/<ws>/projects/<slug>`), its core built first (a folder
   * the disk lacks comes back from the bucket then). 404 when the project does not exist.
   */
  async projectDirOf(ws: string, slug: string): Promise<string> {
    const notFound = () => new PlatformError(404, 'not-found', t().errors.notFound);
    if (!SLUG_RE.test(slug)) throw notFound();
    await this.get(ws);
    const dir = join(this.opts.dataDir, 'workspaces', ws, 'projects', slug);
    if (!(await stat(dir).catch(() => null))?.isDirectory()) throw notFound();
    return dir;
  }

  /**
   * 404 unless project `slug` of the workspace exists (its `project.json`), its core built first: a lock is never taken
   * on a deleted project (the heartbeat of a screen still open on it).
   */
  async assertProject(ws: string, slug: string): Promise<void> {
    const dir = await this.projectDirOf(ws, slug);
    if (!(await stat(join(dir, 'project.json')).catch(() => null))?.isFile()) throw new PlatformError(404, 'not-found', t().errors.notFound);
  }

  /**
   * Service API (true deletion): cancels every queued or running job of the workspace that may write into project `slug`
   * (into its creative `creative` when given), as a person's cancel, and waits until they all ended. A core not built has no
   * job. Throws when a job is still running after `timeoutMs` (the purge is tried again).
   */
  async cancelProjectJobs(ws: string, slug: string, creative?: string, timeoutMs = 120_000): Promise<void> {
    const queue = this.queues.get(ws);
    if (!queue) return;
    const root = join(this.opts.dataDir, 'workspaces', ws, 'projects');
    await this.cancelAndWait(queue, queue.list().filter((j) => jobTouches(j, root, slug, creative)).map((j) => j.id), timeoutMs);
  }

  /**
   * Service API (true deletion): holds project `slug` of the workspace for a purge's whole length: every change to it through
   * the core's routes is refused (409 `project-purging`) until the returned release is called. Holds nest.
   */
  holdProject(ws: string, slug: string): () => void {
    const key = `${ws}\0${slug}`;
    this.held.set(key, (this.held.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = (this.held.get(key) ?? 1) - 1;
      if (n > 0) this.held.set(key, n); else this.held.delete(key);
    };
  }

  private isHeld(ws: string, slug: string): boolean { return this.held.has(`${ws}\0${slug}`); }

  /** Whether project `slug` of the workspace is a service client's (the platform's record). */
  isClientProject(ws: string, slug: string): boolean { return this.objects.byInternal('project', ws, slug, slug) !== null; }

  /** The project a job key of the workspace names (`projectBusy`'s reading of keys), or null. */
  private slugOfKey(ws: string, key: string): string | null {
    return projectOfJobKey(key, join(this.opts.dataDir, 'workspaces', ws, 'projects'));
  }

  /** The held project a job key of the workspace belongs to, or null. */
  private heldSlugOf(ws: string, key: string): string | null {
    const root = join(this.opts.dataDir, 'workspaces', ws, 'projects');
    for (const k of this.held.keys()) {
      const [w, slug] = k.split('\0') as [string, string];
      if (w === ws && keyInProject(key, root, slug)) return slug;
    }
    return null;
  }

  /** Service API (a revoked client): cancels these jobs of the workspace (the ones still queued or running) and waits. */
  async cancelJobs(ws: string, jobIds: readonly string[], timeoutMs = 120_000): Promise<void> {
    const queue = this.queues.get(ws);
    if (!queue) return;
    const ids = new Set(jobIds);
    await this.cancelAndWait(queue, queue.list().filter((j) => ids.has(j.id) && (j.state === 'queued' || j.state === 'running')).map((j) => j.id), timeoutMs);
  }

  private async cancelAndWait(queue: JobQueue, ids: string[], timeoutMs: number): Promise<void> {
    for (const id of ids) queue.cancel(id);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((ok) => { timer = setTimeout(() => ok('late'), timeoutMs); timer.unref(); });
    try {
      const r = await Promise.race([Promise.all(ids.map((id) => queue.whenSettled(id))), late]);
      if (r === 'late') throw new Error(`${ids.length} job(s) did not end within ${Math.round(timeoutMs / 1000)} s of their cancel`);
    } finally { clearTimeout(timer); }
  }

  /** The core's summary of a job of the workspace while its queue knows it (null: not built, unknown or forgotten). */
  jobSummary(ws: string, jobId: string): JobSummary | null {
    return this.queues.get(ws)?.list().find((j) => j.id === jobId) ?? null;
  }

  /** Hears the workspace's platform events (lock changes); returns the unsubscribe. */
  subscribe(workspaceId: string, fn: (m: ServerMessage) => void): () => void {
    const set = this.listeners.get(workspaceId) ?? new Set();
    this.listeners.set(workspaceId, set);
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0 && this.listeners.get(workspaceId) === set) this.listeners.delete(workspaceId);
    };
  }

  /**
   * Service API (webhooks): hears every core's settled jobs that may be a service client's (`ServerDeps.onServiceJobSettled`),
   * the cores built later included. Returns the unsubscribe.
   */
  onServiceJobSettled(fn: (workspaceId: string, jobId: string) => void): () => void {
    this.jobSettledListeners.add(fn);
    return () => { this.jobSettledListeners.delete(fn); };
  }

  /** Sends a platform event to the workspace's sockets (through its core's hub, when it is running). */
  broadcast(workspaceId: string, message: ServerMessage): void {
    for (const fn of [...(this.listeners.get(workspaceId) ?? [])]) {
      try { fn(message); } catch { /* a listener never stops the others */ }
    }
  }

  /** Every route the workspace's core registered (empty until it is built): the route policy's test enumerates them. */
  routesOf(workspaceId: string): CoreRoute[] {
    return [...(this.instances.get(workspaceId)?.routes ?? [])];
  }

  /** The workspace's provider keys; every change is audited (`secrets.set` / `secrets.removed`, target = provider, never the value). */
  private vaultFor(workspaceId: string): WorkspaceVault {
    return new WorkspaceVault(this.opts.store, this.opts.secretKey, workspaceId, {
      setBy: () => this.actorScope.getStore()?.userId ?? null,
      onChange: ({ provider, action }) => {
        const actor = this.actorScope.getStore() ?? null;
        this.audit.append({
          ...(actor ? auditActorOf(actor) : { actorType: 'system' as const, actorId: null, actorLabel: 'system' }),
          workspaceId, action: action === 'set' ? 'secrets.set' : 'secrets.removed', target: provider,
        });
      },
    });
  }

  private async start(id: string, bridge: AgentBridge, routes: CoreRoute[]): Promise<FastifyInstance> {
    const folder = join(this.opts.dataDir, 'workspaces', id);
    const configDir = join(folder, '.config');
    const projects = join(folder, 'projects');
    // The workspace's codebase store (the platform's one CodebaseStore writes there): the only folders its core links.
    const codebases = join(folder, 'codebases');
    // Before anything is created in the folder: a workspace (or project) the disk lacks comes back from the bucket first.
    await this.opts.storage?.hydrateWorkspace(id);
    await mkdir(configDir, { recursive: true });
    await mkdir(codebases, { recursive: true });
    // The projects folder is the core's workspace from the first build on (the core never recreates a missing one itself).
    await WorkspaceStore.open(projects, this.opts.baseDeps.git);
    const appConfig = new AppConfigStore(configDir);
    if ((await appConfig.read()).workspacePath !== projects) await appConfig.setWorkspacePath(projects);
    const app = await this.build({
      ...this.opts.baseDeps,
      // The start-up checks name the workspace's assigned Claude accounts, not the server's own Claude sign-in.
      ...(this.opts.claudeAccounts ? { doctor: (extra) => this.opts.baseDeps.doctor({ ...extra, claudeAccounts: async () => this.opts.claudeAccounts!.health(id) }) } : {}),
      sandbox: this.sandbox, trash: serverTrash(this.opts.dataDir, id),
      // Server phase 6: exports are staged in `<dataDir>/downloads/<id>/` (outside `workspaces/`: never mirrored), 24 h.
      downloads: new DownloadArea(join(this.opts.dataDir, 'downloads', id), this.opts.now),
      // `export.created`, when an export finishes, by whoever started it: the creative, the files, the bytes, the download.
      onExportDone: ({ project, creative, download, bytes, actor }) => {
        this.audit.append({
          ...(actor ? auditActorOf(actor) : { actorType: 'system' as const, actorId: null, actorLabel: 'system' }), workspaceId: id,
          action: 'export.created', target: `${project}/${creative}`,
          details: { project, creative, download: download.id, files: download.files, bytes },
        });
      },
      // Deleting a project: its folder goes to the Cestino (recorded with who deleted it), `project.deleted` is audited.
      automaticClientOf: (slug) => this.objects.byInternal('project', id, slug, slug)?.clientId ?? null,
      onQueue: (queue) => {
        this.queues.set(id, queue);
        // No job of a project held by a purge starts (settle hooks, auto-runs, queued requests, analyses...).
        queue.setGuard((spec) => (this.heldSlugOf(id, spec.key) !== null ? 'project-purging' : null));
        this.opts.baseDeps.onQueue?.(queue);
      },
      onServiceJobSettled: (jobId) => {
        for (const fn of [...this.jobSettledListeners]) {
          try { fn(id, jobId); } catch { /* a listener never stops the others */ }
        }
      },
      projectRemoval: {
        remove: async ({ slug, name, projectDir, actor, underLock }) => {
          const recordId = await this.projectTrash.remove(id, slug, name, projectDir, actor?.label ?? null, underLock);
          this.audit.append({
            ...(actor ? auditActorOf(actor) : { actorType: 'system' as const, actorId: null, actorLabel: 'system' }), workspaceId: id,
            action: 'project.deleted', target: slug, details: { recordId, name },
          });
          return { recordId };
        },
      },
      language: this.language, integrity: this.integrity,
      appConfig, configDir, bridge, vault: this.vaultFor(id),
      // R10 (decision 2157 point 3): no "Always" approval rule may cover or contain the server's data folder.
      rulesProtectedDir: this.opts.dataDir,
      // Only the workspace's own codebases are linked and read by an agent: no other folder of the server (spec §4).
      codebaseRoots: [codebases],
      // The settings that loosen the agent's containment (sandbox, auto-approval, extra domains): a server admin's alone.
      agentSecurityServerAdminOnly: true,
      // Decision 2066, point 3: the agent loads the account's user settings only, never a project's or a nested `.claude`.
      userSettingsOnly: true,
      // Task 5: each run uses one of the workspace's Claude accounts (rotation, fallback, run records and audit).
      ...(this.agentRuns ? { runHooks: this.agentRuns.forWorkspace(id) } : {}),
      // Task 7 (spec §17): agent runs and renders wait for the server's and the workspace's limits.
      ...(this.jobGate ? { jobGate: this.jobGate.forWorkspace(id) } : {}),
      // Task 6 (spec §10): no run without the sandbox (ServerDeps.requireSandbox, true by default since server phase 6), and
      // each run is denied the server's data: everything in `DATA_DIR` but its own project and the workspace's codebases,
      // listed when the run starts.
      isolation: async (projectDir) => {
        if (dirname(projectDir) !== projects) throw new Error(t().jobs.isolationWrongProject({ path: projectDir }));
        return serverDenyPaths(this.opts.dataDir, id, basename(projectDir));
      },
      // Whisper models are the server's: one folder, `<dataDir>/whisper/`, for every workspace; method and model are the
      // workspace's, the program (`custom`) a server admin's alone.
      whisperModelsDir: this.opts.dataDir, serverOnlyTranscription: true,
      // Budgets (spec §2.7, §16): every usage record of this workspace's projects is counted (paid) or shown (Claude), and
      // every paid call asks the workspace's caps first; the project is the folder's name (its slug).
      usageSink: ({ projectDir, record, actor }) => { this.budgets.record(id, record, actor, basename(projectDir)); },
      paidGate: ({ provider, estimatedUsd, jobId }) => this.budgets.check(id, provider, estimatedUsd, jobId !== undefined ? { jobId } : {}),
      // Task 8: the workspace's lock changes reach its sockets like the core's own events.
      externalEvents: { subscribe: (fn) => this.subscribe(id, fn) },
      // Phase 5: publishing for client review and the agent's review tools, on the platform's review store.
      // Final review A-I1: a recorded round or reply asks for a database backup soon (decision 2065).
      review: reviewHooksFor(id, {
        reviews: this.reviews, storage: this.opts.mirror ?? null, audit: this.audit, broadcast: (ws, m) => this.broadcast(ws, m),
        onChanged: () => this.opts.storage?.scheduleBackup?.(),
      }),
      trustedFront: {
        publicApiBase: `/api/w/${id}`,
        actor: (req) => this.actorOf(req.raw),
        // Final review R3: the role the route policy checks (a server admin who is also a member keeps the server admin's).
        policyRole: (req) => { const a = this.actors.get(req.raw); return a ? this.policyRoles.get(req.raw) ?? a.role : null; },
        authorize: (req, reply) => this.authorize(id, req, reply),
      },
      // Remote MCP: a person's draft becomes a version (the draft routes).
      draftPlatform: this.draftPlatformFor(id),
      onRoute: (r) => { routes.push({ method: r.method, url: r.url }); },
    });
    try {
      // The route policy is checked on the routes this core reported: a core that reported none could not be checked.
      if (routes.length === 0) throw new Error('workspace core reported no routes: the route policy cannot apply');
      // Each events socket is remembered with its user, so access lost (member removed, user disabled) closes it.
      app.websocketServer?.on('connection', (ws, req) => {
        const actor = this.actors.get(req);
        if (!actor) { ws.close(1008, 'forbidden'); return; }
        const set = this.sockets.get(id) ?? new Set<LiveSocket>();
        this.sockets.set(id, set);
        const live: LiveSocket = { userId: actor.userId, close: (code, reason) => ws.close(code, reason) };
        set.add(live);
        ws.on('close', () => set.delete(live));
      });
      await app.ready();
    } catch (err) {
      await app.close().catch(() => {});
      throw err;
    }
    return app;
  }

  /**
   * The route policy (spec §9), run by the core on every request once its own router has matched it, before any body is
   * read or any handler runs (the WebSocket upgrade included): the decision is taken on the very route that would answer.
   * A path no route matches is answered 404 here, so the core's not-found handler (which may serve its web build) is
   * never reached either. Refusals are `{ code, error }` like the platform's own.
   */
  private authorize(workspaceId: string, req: FastifyRequest, reply: FastifyReply): FastifyReply | undefined {
    const raw = req.raw;
    const pattern = req.routeOptions.url;
    const refuse = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => {
      // A refused WebSocket upgrade leaves the raw socket open: close it once the answer is flushed.
      if (raw.headers.upgrade) reply.raw.once('finish', () => raw.socket.destroy());
      return reply.status(status).send({ code, error: message, ...extra });
    };
    const notFound = () => refuse(404, 'not-found', t().errors.notFound);
    if (this.bridgeCalls.has(raw)) return req.method === 'POST' && pattern === BRIDGE_ROUTE ? undefined : notFound();
    const actor = this.actors.get(raw);
    if (!actor || pattern === undefined) return notFound();
    this.matched.set(raw, { method: req.method, pattern, params: { ...(req.params as Record<string, string> | undefined) } });
    const need = needFor(req.method, pattern);
    if (need === undefined) return refuse(403, 'route-unclassified', t().platform.routeUnclassified);
    if (!allows(this.policyRoles.get(raw) ?? actor.role, need)) {
      return refuse(403, 'role', need === 'blocked' ? t().platform.notOnServer : t().platform.roleTooLow);
    }
    const routeParams = (req.params as Record<string, string> | undefined) ?? {};
    // The job a route speaks to (redirect, a console message, stop...), and its key while the queue knows it.
    const jobId = pattern.startsWith('/api/jobs/') ? routeParams.id : pattern.startsWith('/api/console/') ? routeParams.job : undefined;
    const jobKey = jobId !== undefined ? this.queues.get(workspaceId)?.list().find((j) => j.id === jobId)?.key : undefined;
    // Final review I1 (spec §1, "admins can read"): a service client's project is the client's alone. People never change it
    // (nor its jobs: they would run as nobody's in automatic mode); its workspace admins may read it and stop its jobs;
    // anyone else is answered as if it did not exist. Service clients' own calls are the façade's (it checks the ownership).
    let clientReadOnly = false;
    if (actor.via !== 'service' && !this.linkRequests.has(raw)) {
      const slug = routeParams.slug ?? (jobKey !== undefined ? this.slugOfKey(workspaceId, jobKey) : null);
      if (slug != null && this.isClientProject(workspaceId, slug)) {
        const role = this.policyRoles.get(raw) ?? actor.role;
        if (role !== 'admin' && role !== 'server-admin') return notFound();
        clientReadOnly = req.method !== 'GET' && req.method !== 'HEAD' && !CLIENT_JOB_STOP.has(`${req.method} ${pattern}`);
      }
    }
    // Service API (spec §7): while a project is purged nothing writes into it, whoever asks (people, the MCP, clients).
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (routeParams.slug !== undefined && this.isHeld(workspaceId, routeParams.slug)) return refuse(409, 'project-purging', t().platform.projectPurging);
      // Words to a running job: refused when the job is a held project's.
      if (jobKey !== undefined && this.heldSlugOf(workspaceId, jobKey) !== null && !/\/(cancel|stop)$/.test(pattern)) return refuse(409, 'project-purging', t().platform.projectPurging);
    }
    if (clientReadOnly) return refuse(403, 'client-project', t().platform.clientProjectReadOnly);
    // Task 8 (spec §11): a change to a creative, or to the brand kit, locked by someone else is refused; a free one is taken
    // by this change. The creative lock and the project lock never block each other. Bridge calls never get here: the agent
    // works under its starter's lock.
    const read = req.method === 'GET' || req.method === 'HEAD';
    const viaMcp = actor.via === 'mcp';
    if (!read && !LOCK_EXEMPT.has(`${req.method} ${pattern}`)) {
      const params = this.matched.get(raw)!.params;
      const scope = CREATIVE_ROUTE.test(pattern) ? params.c : BRAND_ROUTE.test(pattern) ? PROJECT_LOCK_SCOPE : undefined;
      // Final review B1: "Use as brand logo" writes the brand kit too: the project lock is checked (and taken) first.
      const scopes = scope === undefined ? [] : BRAND_WRITE_UNDER_CREATIVE.has(`${req.method} ${pattern}`) ? [PROJECT_LOCK_SCOPE, scope] : [scope];
      for (const s of params.slug !== undefined ? scopes : []) {
        // Remote MCP: a draft change holds the lock `via: 'mcp'` (its 15-minute expiry, spec §5.5); any other change made
        // through the MCP (export, update_creative, a review, variants, subtitles…) takes or checks it like the UI, with the
        // UI's short expiry, so it leaves no 15-minute lock behind (M1).
        const held = viaMcp && DRAFT_ROUTE.test(pattern)
          ? this.touchMcp(workspaceId, params.slug!, s, actor)
          : this.locks.check(workspaceId, params.slug!, s, actor, { uiExpiry: true });
        // Task 9: with the holder's view (`lock`), so the page names who edits and since when (as the lock routes' 423).
        if (held) return refuse(423, 'locked', t().platform.lockedBy({ name: held.holder.name }), { lock: held });
      }
    } else if (read && viaMcp && DRAFT_ROUTE.test(pattern)) {
      // Remote MCP: reading one's draft is activity on the lock one holds (a stateless MCP has no page to beat from). A read
      // never takes a free lock, and someone else's does not stop a read of one's own draft: the next change says it.
      const { slug, c } = this.matched.get(raw)!.params;
      const scope = c ?? PROJECT_LOCK_SCOPE;
      const mine = slug !== undefined
        && this.locks.list(workspaceId).some((l) => l.project === slug && l.scope === scope && l.holder.userId === actor.userId);
      if (mine) this.touchMcp(workspaceId, slug!, scope, actor);
    }
    return undefined;
  }

  /** The MCP's heartbeat on a scope (`CreativeLocks.touchMcp`): null when the person holds it now, else the holder's view. */
  private touchMcp(workspaceId: string, project: string, scope: string, actor: PlatformActor): LockView | null {
    try {
      this.locks.touchMcp(workspaceId, project, scope, actor);
      return null;
    } catch (err) {
      if (err instanceof LockError) return err.lock;
      throw err;
    }
  }

  /**
   * Who a forwarded request acts for, with the role that counts: a server admin who is also a member of the workspace
   * keeps the server admin's role (as the route policy does).
   */
  private actorOf(raw: IncomingMessage): PlatformActor | null {
    const actor = this.actors.get(raw);
    if (!actor) return null;
    return this.policyRoles.get(raw) === 'server-admin' && actor.role !== 'server-admin' ? { ...actor, role: 'server-admin' } : actor;
  }

  /** Hands an HTTP request for `/api/w/<id>/…` to the workspace's core as `/api/…`. */
  async forward(workspaceId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const app = await this.get(workspaceId);
    req.url = rewriteUrl(req.url ?? '/', 3, '/api', workspaceId);
    const storage = this.opts.storage;
    if (storage && req.method !== 'GET' && req.method !== 'HEAD') {
      // Once answered: the project the route named (if any) and the workspace root (settings, config) may have changed.
      res.once('finish', () => {
        const folder = join(this.opts.dataDir, 'workspaces', workspaceId);
        const slug = this.matched.get(req)?.params.slug;
        if (slug !== undefined && SLUG_RE.test(slug)) storage.markDirty(join(folder, 'projects', slug));
        storage.markDirty(folder);
      });
    }
    this.actorScope.run(this.actorOf(req), () => app.routing(req, res));
  }

  /**
   * Hands a `studio` MCP bridge call (`/w/<id>/api/bridge/<tool>`) to the workspace's core as `/api/bridge/<tool>`. Only a
   * running core has agents (and bridge tokens): false, and nothing built, when it is not running.
   */
  async forwardBridge(workspaceId: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const inst = this.instances.get(workspaceId);
    if (!inst) return false;
    const app = await inst.ready.catch(() => null);
    if (!app) return false;
    req.url = rewriteUrl(req.url ?? '/', 2, '', workspaceId);
    this.bridgeCalls.add(req);
    app.routing(req, res);
    return true;
  }

  /** Hands a WebSocket upgrade for `/api/w/<id>/…` (already authenticated by the platform) to the workspace's core. */
  async upgrade(workspaceId: string, req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const app = await this.get(workspaceId);
    req.url = rewriteUrl(req.url ?? '/', 3, '/api', workspaceId);
    app.server.emit('upgrade', req, socket, head);
  }

  /** Closes the events sockets of a user: on every workspace, or on one. */
  closeSocketsOf(userId: string, workspaceId?: string): void {
    for (const [id, set] of this.sockets) {
      if (workspaceId !== undefined && id !== workspaceId) continue;
      for (const s of [...set]) if (s.userId === userId) { set.delete(s); s.close(1008, 'access-revoked'); }
    }
  }

  /** Closes every core (each cancels its jobs and closes its sockets); later `get` calls fail. */
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.sweepTimer);
    const all = [...this.instances.values()];
    this.instances.clear();
    this.queues.clear();
    await Promise.allSettled(all.map(async (i) => (await i.ready).close()));
  }
}
