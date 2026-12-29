import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { CreativeSideStateStore } from '../../creatives/creative-side-state.ts';
import type { DatabaseSync } from 'node:sqlite';
import { lockScopeOf } from '@motion-studio/shared';
import type { DownloadArea } from '../../creatives/download-area.ts';
import { forgetTurnOutcome } from '../../creatives/turn-outcomes.ts';
import type { Git } from '../../git.ts';
import { KeyedMutex } from '../../keyed-mutex.ts';
import type { IntegrityStore } from '../../project-integrity.ts';
import { newPurgeId, pendingPurges, purge, readJournal, type PurgeDeps, type PurgeResult, type PurgeStep, type PurgeTarget } from '../../purge/purge.ts';
import type { AuditEntryInput } from '@motion-studio/shared';
import type { AuditLog } from '../audit.ts';
import { purgeTrashOf } from '../server-trash.ts';
import type { StorageService } from '../storage/storage-service.ts';
import { CodedError } from '../../workspace-store.ts';
import { SvcError } from './errors.ts';
import type { ServiceObjects, SvcObject } from './objects.ts';
import { scrubPurgedNames, type PurgedName } from './scrub.ts';
import type { SvcOutbox } from './webhooks.ts';

/** A purge answers once done, or `202 { jobId }` when it takes longer than this (spec §7). */
export const SVC_PURGE_WAIT_MS = 30_000;

/** Who asked for a purge, as the audit names it (ids and names of people or clients, never a file name). */
export type PurgeActor = Partial<Pick<AuditEntryInput, 'actorId' | 'ip' | 'client'>> & Pick<AuditEntryInput, 'actorType' | 'actorLabel'>;

/** What the platform's journal keeps of a purge beside its steps. */
interface Owner { objectId: string; jobId: string; actor: PurgeActor }

export interface SvcPurgesDeps {
  dataDir: string;
  objects: ServiceObjects;
  outbox: SvcOutbox;
  db: DatabaseSync;
  audit: AuditLog;
  /** The cores' side: their jobs, their one Git, the integrity records. Null without a workspace host (nothing to purge). */
  host: {
    cancelProjectJobs(ws: string, slug: string, creative?: string): Promise<void>;
    /** Refuses every change to the project through the core's routes until released (409). */
    holdProject(ws: string, slug: string): () => void;
    readonly git: Git;
    readonly integrity: Pick<IntegrityStore, 'forget'>;
  } | null;
  storage: Pick<StorageService, 'purgeBlobs' | 'purgeUnit' | 'releaseProject'> | null;
  downloads: (workspaceId: string) => DownloadArea;
  logError: (err: unknown) => void;
  /** Test seam: after each step of each purge. */
  afterStep?: (step: PurgeStep) => Promise<void>;
  /** The wait before a purge answers 202 (default 30 s). Test seam. */
  waitMs?: number;
  /** The first backoff of a failed purge's retry (default `PURGE_RETRY_BASE_MS`). Test seam. */
  retryBaseMs?: number;
}

/** A failed purge is tried again by the sweep after this, doubling with each failure up to `PURGE_RETRY_MAX_MS` (M4). */
export const PURGE_RETRY_BASE_MS = 30_000;
export const PURGE_RETRY_MAX_MS = 60 * 60_000;

export interface PurgeStarted { jobId: string; done: Promise<PurgeResult> }

/** How the purge job `GET /jobs/:j` reads is doing. */
export type PurgeStatus = { status: 'running' } | { status: 'done' } | { status: 'failed'; error: { code: string; message: string } };

const EVENT = { asset: 'asset.purged', creative: 'creative.purged', project: 'project.purged' } as const;

/**
 * Service API (spec §7): the purges of the clients' assets, creatives and projects, as recoverable background jobs (the
 * core's `purge`, journal under `<dataDir>/purges/<workspace>/`). Each purge has a job object of the client (internal id
 * `purge:<id>`, `meta.purge`), so `GET /jobs/:j` follows it; its event is the target's `*.purged`, never a job event. The
 * purges of one project run one at a time, and no new job starts in a project while one runs (`busy`).
 */
export class SvcPurges {
  /** The purge running for each object (by its public id). */
  private readonly running = new Map<string, PurgeStarted>();
  /** Purges started (running or waiting for their turn) per project. */
  private readonly projects = new Map<string, number>();
  private readonly serial = new KeyedMutex();
  /** M4: the purges that failed in this process (by purge id): how many times, and when the sweep may try again. */
  private readonly retries = new Map<string, { failures: number; nextAt: number }>();

  constructor(private readonly deps: SvcPurgesDeps) {}

  /** How long a purge's answer waits for it. */
  get waitMs(): number { return this.deps.waitMs ?? SVC_PURGE_WAIT_MS; }

  /** Claude Code's session folders of the server's accounts (`<dataDir>/claude-accounts/<id>/projects`). */
  private async sessionRoots(): Promise<string[]> {
    const root = join(this.deps.dataDir, 'claude-accounts');
    return (await readdir(root).catch(() => [] as string[])).map((id) => join(root, id, 'projects'));
  }

  private journalDir(ws: string): string { return join(this.deps.dataDir, 'purges', ws); }

  /** True while a purge of the project is started and not finished: its jobs and imports wait (409). */
  busy(ws: string, slug: string): boolean { return (this.projects.get(`${ws}\0${slug}`) ?? 0) > 0; }

  /**
   * Starts the purge of a live object of a client (an asset, a creative or a project), or joins the one already running for
   * it. A purge of it that failed earlier (its journal kept) is run again, with its job.
   */
  async start(object: SvcObject, actor: PurgeActor): Promise<PurgeStarted> {
    const known = this.running.get(object.publicId);
    if (known) return known;
    if (object.kind === 'job') throw new Error('a job is not purged');
    const earlier = (await pendingPurges(this.journalDir(object.workspaceId))).find((j) => (j.owner as Owner | undefined)?.objectId === object.publicId);
    const again = this.running.get(object.publicId);
    if (again) return again;
    let id: string;
    let owner: Owner;
    if (earlier) {
      id = earlier.id;
      owner = earlier.owner as unknown as Owner;
    } else {
      id = newPurgeId();
      const job = this.deps.objects.add({
        clientId: object.clientId, kind: 'job', externalRef: null, workspaceId: object.workspaceId, projectSlug: object.projectSlug,
        internalId: `purge:${id}`, meta: { purge: { kind: object.kind, objectId: object.publicId } },
      });
      // Its event is the target's `*.purged`: never a job event.
      this.deps.outbox.skipJob(job.publicId);
      owner = { objectId: object.publicId, jobId: job.publicId, actor };
    }
    return this.run(object.workspaceId, targetOf(object), id, owner);
  }

  /** `start`, then the answer of a DELETE: `{ purged: true }` once done within the wait, else `202 { jobId }`. */
  async answer(object: SvcObject, actor: PurgeActor): Promise<{ status: number; body: unknown }> {
    const started = await this.start(object, actor);
    const outcome = await settleWithin(started.done, this.waitMs);
    if (outcome === 'late') return { status: 202, body: { jobId: started.jobId } };
    if (outcome instanceof CodedError && outcome.apiCode === 'purge-incomplete') throw new SvcError(409, 'purge-incomplete', outcome.message, { jobId: started.jobId });
    if (outcome instanceof Error) throw outcome;
    return { status: 200, body: { purged: true } };
  }

  /** The state of a purge job (`meta.purge`, internal id `purge:<id>`). */
  async status(job: SvcObject): Promise<PurgeStatus> {
    const id = job.internalId.slice('purge:'.length);
    const objectId = (job.meta?.purge as { objectId?: string } | undefined)?.objectId;
    if (objectId && this.running.get(objectId)?.jobId === job.publicId) return { status: 'running' };
    const j = await readJournal(this.journalDir(job.workspaceId), id);
    if (!j) return { status: 'done' };
    return j.error ? { status: 'failed', error: j.error } : { status: 'running' };
  }

  /**
   * Every purge a restart cut, or that failed, is run again from where it stopped (none running twice): at start-up, and
   * from the platform's sweep (M4), where one that failed in this process waits its backoff first (30 s, doubling, at most
   * an hour).
   */
  async resume(): Promise<void> {
    const now = Date.now();
    for (const ws of await readdir(join(this.deps.dataDir, 'purges')).catch(() => [] as string[])) {
      for (const j of await pendingPurges(this.journalDir(ws))) {
        const owner = j.owner as Owner | undefined;
        if (!owner?.objectId || !owner.jobId || this.running.has(owner.objectId)) continue;
        if ((this.retries.get(j.id)?.nextAt ?? 0) > now) continue;
        void this.run(ws, j.target, j.id, owner).done.catch(() => {});
      }
    }
  }

  private run(ws: string, target: PurgeTarget, id: string, owner: Owner): PurgeStarted {
    const pkey = `${ws}\0${target.projectSlug}`;
    this.projects.set(pkey, (this.projects.get(pkey) ?? 0) + 1);
    // Held for the purge's whole length: nobody (people, the MCP, previews, clients) writes into the project meanwhile.
    const release = this.deps.host?.holdProject(ws, target.projectSlug) ?? (() => {});
    const done = this.serial.run(pkey, () => purge(this.depsFor(ws, target.projectSlug, owner), target, id, owner as unknown as Record<string, unknown>));
    const started: PurgeStarted = { jobId: owner.jobId, done };
    this.running.set(owner.objectId, started);
    done.then(() => { this.retries.delete(id); }, (err: unknown) => {
      const failures = (this.retries.get(id)?.failures ?? 0) + 1;
      const base = this.deps.retryBaseMs ?? PURGE_RETRY_BASE_MS;
      this.retries.set(id, { failures, nextAt: Date.now() + Math.min(PURGE_RETRY_MAX_MS, base * 2 ** (failures - 1)) });
      this.deps.logError(err);
    }).finally(() => {
      release();
      if (this.running.get(owner.objectId) === started) this.running.delete(owner.objectId);
      const n = (this.projects.get(pkey) ?? 1) - 1;
      if (n > 0) this.projects.set(pkey, n); else this.projects.delete(pkey);
    });
    return started;
  }

  private depsFor(ws: string, slug: string, owner: Owner): PurgeDeps {
    const { host, storage, objects } = this.deps;
    if (!host) throw new Error('no workspace host: nothing to purge');
    const projectDir = join(this.deps.dataDir, 'workspaces', ws, 'projects', slug);
    const configDir = join(this.deps.dataDir, 'workspaces', ws, '.config');
    /** The live job objects the target's purge takes with it (the creative's, or the whole project's). */
    const jobsOf = (target: PurgeTarget): SvcObject[] => {
      if (target.kind === 'asset') return [];
      return objects.liveOfProject(ws, slug).filter((o) => o.kind === 'job' && (target.kind === 'project' || o.meta?.creativeId === owner.objectId));
    };
    return {
      projectDir, journalDir: this.journalDir(ws), git: host.git, downloads: this.deps.downloads(ws),
      trashDir: join(this.deps.dataDir, 'trash', ws),
      purgeProjectTrash: () => purgeTrashOf(this.deps.dataDir, ws, slug),
      sessionRoots: () => this.sessionRoots(),
      // A duplicate of the purged bytes that is another live asset of the same client stays (the event says how many).
      keepDuplicate: (file) => objects.liveOfProject(ws, slug).some((o) => o.kind === 'asset' && o.internalId === file && o.publicId !== owner.objectId && o.clientId === objects.byPublicId(owner.objectId)?.clientId),
      // A copy of the purged content removed from the library that was a live asset of a client: purged with the target.
      assetObjectOf: (file) => {
        const o = objects.byInternal('asset', ws, slug, file);
        return o && o.publicId !== owner.objectId ? o.publicId : null;
      },
      // Every job of the project, a creative's purge too: another creative's agent could be copying its files.
      cancelJobs: () => host.cancelProjectJobs(ws, slug),
      sessionIdsOf: async (target) => {
        const rows = (target.kind === 'creative'
          ? this.deps.db.prepare('SELECT DISTINCT session_id AS s FROM agent_runs WHERE workspace_id = ? AND project = ? AND creative = ? AND session_id IS NOT NULL').all(ws, slug, target.id!)
          : this.deps.db.prepare('SELECT DISTINCT session_id AS s FROM agent_runs WHERE workspace_id = ? AND project = ? AND session_id IS NOT NULL').all(ws, slug)) as Array<{ s: string }>;
        const ids = new Set(rows.map((r) => r.s));
        // A creative's side state: a stopped turn's session, its group coordinator's, the brief session it forks.
        if (target.kind === 'creative') {
          const file = await new CreativeSideStateStore(configDir).fileFor(projectDir, target.id!);
          const text = file ? await readFile(file, 'utf8').catch(() => '') : '';
          for (const m of text.matchAll(/"sessionId"\s*:\s*"([A-Za-z0-9-]{8,80})"/g)) ids.add(m[1]!);
        }
        return [...ids];
      },
      storage: storage ? {
        purgeBlobs: (dir) => storage.purgeBlobs(dir),
        purgeUnit: () => storage.purgeUnit(ws, slug),
        releaseUnit: () => storage.releaseProject(ws, slug),
      } : null,
      forgetRecords: async (target) => {
        for (const job of jobsOf(target)) await forgetTurnOutcome(configDir, job.internalId);
        // Ids only from now on (spec §7): the slugs and file names of what goes leave the audit, agent runs and usage.
        const object = objects.byPublicId(owner.objectId);
        if (object) {
          const names: PurgedName[] = target.kind === 'project'
            ? [{ name: slug, publicId: object.publicId }, ...objects.liveOfProject(ws, slug)
              .filter((o) => (o.kind === 'creative' || o.kind === 'asset') && !o.internalId.startsWith('purged:'))
              .map((o) => ({ name: o.internalId, publicId: o.publicId }))]
            // The object's own internal id: the journal forgets an asset's file name once the file is gone.
            : object.internalId.startsWith('purged:') ? [] : [{ name: object.internalId, publicId: object.publicId }];
          scrubPurgedNames(this.deps.db, ws, slug, names,
            target.kind === 'asset' ? undefined : target.kind === 'creative' ? { creative: object.internalId } : {}, object.clientId);
        }
        if (target.kind === 'creative') {
          this.deps.db.prepare('DELETE FROM creative_locks WHERE workspace_id = ? AND project = ? AND scope = ?').run(ws, slug, lockScopeOf(target.id!));
          const file = await new CreativeSideStateStore(configDir).fileFor(projectDir, target.id!);
          if (file) await rm(file, { force: true });
        }
        if (target.kind === 'project') {
          this.deps.db.prepare('DELETE FROM creative_locks WHERE workspace_id = ? AND project = ?').run(ws, slug);
          await host.integrity.forget(projectDir);
          // The side state of all its creatives (keyed by the project's real path, as the core saw it).
          const parent = await realpath(dirname(projectDir)).catch(() => dirname(projectDir));
          for (const p of new Set([join(parent, slug), resolve(projectDir)])) {
            await rm(join(configDir, 'creative-state', createHash('sha256').update(p).digest('hex').slice(0, 32)), { recursive: true, force: true });
          }
        }
      },
      onPurged: async (target, info) => {
        const object = objects.byPublicId(owner.objectId);
        if (!object) return;
        const project = target.kind === 'project' ? object : objects.byInternal('project', ws, slug, slug);
        const ids = target.kind === 'project'
          ? [object.publicId, ...objects.liveOfProject(ws, slug).map((o) => o.publicId)]
          : [object.publicId, ...jobsOf(target).map((o) => o.publicId)];
        const idField = target.kind === 'asset' ? 'assetId' : target.kind === 'creative' ? 'creativeId' : null;
        // The live asset objects whose file went as a copy of the purged content: each gets its own `asset.purged`.
        const removed = info.removedAssets.map((id) => objects.byPublicId(id)).filter((o): o is SvcObject => o !== null && o.kind === 'asset' && o.purgedAt === null);
        ids.push(...removed.map((o) => o.publicId));
        objects.markPurgedThen(ids, () => {
          for (const o of removed) {
            const own = project && project.clientId === o.clientId ? project : null;
            this.deps.outbox.enqueue(o.clientId, EVENT.asset, {
              ...(own ? { projectId: own.publicId } : {}), assetId: o.publicId, ...(o.externalRef !== null ? { externalRef: o.externalRef } : {}),
            });
            this.deps.audit.append({
              ...owner.actor, workspaceId: ws, action: EVENT.asset, target: o.publicId,
              details: { clientId: o.clientId, jobId: owner.jobId, copyOf: object.publicId, ...(own ? { projectId: own.publicId } : {}) },
            });
          }
          this.deps.outbox.enqueue(object.clientId, EVENT[target.kind], {
            ...(project ? { projectId: project.publicId } : {}), ...(idField ? { [idField]: object.publicId } : {}),
            ...(object.externalRef !== null ? { externalRef: object.externalRef } : {}),
            ...(info.keptDuplicates > 0 ? { keptDuplicates: info.keptDuplicates } : {}),
          });
          // A purged project's rows keep its public id, not its slug (made from the name the client gave).
          if (target.kind === 'project') {
            this.deps.db.prepare('UPDATE service_objects SET project_slug = ? WHERE workspace_id = ? AND project_slug = ?').run(object.publicId, ws, slug);
          }
          // Ids only: never a file name a client gave.
          this.deps.audit.append({
            ...owner.actor, workspaceId: ws, action: EVENT[target.kind], target: object.publicId,
            details: { clientId: object.clientId, jobId: owner.jobId, ...(project && project !== object ? { projectId: project.publicId } : {}) },
          });
        });
      },
      ...(this.deps.afterStep ? { afterStep: this.deps.afterStep } : {}),
    };
  }
}

function targetOf(o: SvcObject): PurgeTarget {
  if (o.kind === 'project') return { kind: 'project', projectSlug: o.projectSlug };
  // Final review I2: an asset's stored hash (recorded when it was added) lets its copies be hunted once its file is gone.
  const sha256 = o.kind === 'asset' && typeof o.meta?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(o.meta.sha256) ? o.meta.sha256 : undefined;
  return { kind: o.kind as 'asset' | 'creative', projectSlug: o.projectSlug, id: o.internalId, ...(sha256 ? { sha256 } : {}) };
}

/** The promise's value (an Error when it failed), or `late` after `ms`. */
async function settleWithin<T>(p: Promise<T>, ms: number): Promise<T | Error | 'late'> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((ok) => { timer = setTimeout(() => ok('late'), ms); timer.unref(); });
  try {
    return await Promise.race([p.catch((err: unknown) => (err instanceof Error ? err : new Error(String(err)))), late]);
  } finally { clearTimeout(timer); }
}
