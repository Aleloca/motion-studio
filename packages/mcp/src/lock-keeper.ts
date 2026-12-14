import { lockScopeOf, type LockView } from '@motion-studio/shared';
import { Api, ApiError } from './client.ts';
import type { ProjectLink } from './config.ts';

/** How often a held lock is beaten (the server's LOCK_HEARTBEAT_MS; a lock with no beat for 2 min expires). */
export const HEARTBEAT_MS = 30_000;
/** A lock is reported `active` while a tool ran in the last 10 minutes (the server passes an idle holder's lock on request). */
export const ACTIVE_WINDOW_MS = 10 * 60_000;

/** Who holds a refused lock, from a 423 answer (`lock.holder.name`). */
export function lockHolder(e: unknown): string | undefined {
  if (!(e instanceof ApiError) || e.status !== 423) return undefined;
  const lock = (e.body as { lock?: LockView } | undefined)?.lock;
  return lock?.holder?.name || undefined;
}

/**
 * The creative locks this Claude Code session holds on one project (spec §11): taken with `hold`, kept with a heartbeat every
 * 30 s while the session lives. When the session closes the beats stop and the server lets the lock expire after 2 minutes.
 * A heartbeat the server refuses (423: someone else has it now) drops the scope; the reason is told in the next tool answer
 * (`drainNotes`).
 */
export class LockKeeper {
  private readonly scopes = new Set<string>();
  private readonly notes: string[] = [];
  private readonly intervalMs: number;
  private readonly now: () => number;
  private lastTouched: number;
  private timer: ReturnType<typeof setInterval> | undefined;

  /**
   * `api`: an Api, or how to get the current one. The folder's keeper (`keeperFor`) asks the credentials each time, so a new
   * `login` (after a revoked token) is used at once, never the token the keeper started with.
   */
  constructor(
    private readonly api: Api | (() => Promise<Api>),
    private readonly link: ProjectLink,
    o: { intervalMs?: number; now?: () => number } = {},
  ) {
    this.intervalMs = o.intervalMs ?? HEARTBEAT_MS;
    this.now = o.now ?? Date.now;
    this.lastTouched = this.now();
  }

  private client(): Promise<Api> {
    return typeof this.api === 'function' ? this.api() : Promise.resolve(this.api);
  }

  private get path(): string {
    return `/api/w/${encodeURIComponent(this.link.workspaceId)}/locks`;
  }

  /** Takes the lock on `scope` (a creative's slug, or `@project`); someone else's: the 423 ApiError (see `lockHolder`). */
  async hold(scope: string): Promise<LockView> {
    this.touched();
    const view = await (await this.client()).request<LockView>('POST', this.path, { project: this.link.project, scope });
    // A variant (`foo~b`) shares its host's lock (`foo`): the keeper keeps the server's scope.
    this.scopes.add(lockScopeOf(view.scope ?? scope));
    this.start();
    return view;
  }

  /** Lets go of `scope` (the server ignores a lock that is not ours). */
  async release(scope: string): Promise<void> {
    this.touched();
    const s = lockScopeOf(scope);
    this.scopes.delete(s);
    if (!this.scopes.size) this.stop();
    await (await this.client()).request('DELETE', this.path, { project: this.link.project, scope: s });
  }

  async releaseAll(): Promise<void> {
    const all = [...this.scopes];
    this.scopes.clear();
    this.stop();
    for (const scope of all) await this.client().then((api) => api.request('DELETE', this.path, { project: this.link.project, scope })).catch(() => {});
  }

  /** Scopes the server freed by itself (a push releases the creatives it versioned): no more heartbeats for them. */
  forget(scopes: Iterable<string>): void {
    for (const s of scopes) this.scopes.delete(lockScopeOf(s));
    if (!this.scopes.size) this.stop();
  }

  /** A tool ran: the person is active. */
  touched(): void {
    this.lastTouched = this.now();
  }

  held(): string[] {
    return [...this.scopes].sort();
  }

  /** What happened to the locks since the last answer (a lock lost to someone else), once. */
  drainNotes(): string[] {
    return this.notes.splice(0);
  }

  /** Stops the heartbeats without releasing anything (the session ends: the server lets the locks expire). */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.beat(), this.intervalMs);
    this.timer.unref?.();
  }

  private async beat(): Promise<void> {
    const active = this.now() - this.lastTouched < ACTIVE_WINDOW_MS;
    let api: Api;
    try {
      api = await this.client();
    } catch (e) {
      // Signed out or the sign-in expired: no beat can be sent, the locks expire on the server.
      for (const scope of this.scopes) this.notes.push(`The lock on ${scope} is no longer kept: ${(e as Error).message}`);
      this.scopes.clear();
      this.stop();
      return;
    }
    for (const scope of [...this.scopes]) {
      try {
        await api.request('POST', `${this.path}/heartbeat`, { project: this.link.project, scope, active });
      } catch (e) {
        if (e instanceof ApiError && e.status === 423) {
          this.scopes.delete(scope);
          const who = lockHolder(e);
          this.notes.push(`You lost the lock on ${scope}: ${who ? `${who} holds it now` : 'someone else holds it now'}. Don't push changes to it; ask them in the app, or wait.`);
        } else if (e instanceof ApiError && e.status === 401) {
          this.scopes.delete(scope);
          this.notes.push(`The lock on ${scope} is no longer kept: ${e.message}`);
        }
        // Anything else (the network): the next beat tries again; the lock lasts 2 minutes without one.
      }
    }
    if (!this.scopes.size) this.stop();
  }
}

/** One keeper per project folder of this session (the heartbeats stop with the process). */
const keepers = new Map<string, LockKeeper>();

/** The folder's keeper, made on first use; it signs every call with the current sign-in of the link's server. */
export function keeperFor(root: string, link: ProjectLink): LockKeeper {
  let k = keepers.get(root);
  if (!k) {
    k = new LockKeeper(() => Api.connect(link.server), link);
    keepers.set(root, k);
  }
  return k;
}

/** The folder's keeper, if a lock was ever taken from it. */
export function existingKeeper(root: string): LockKeeper | undefined {
  return keepers.get(root);
}

/** Stops every heartbeat without releasing (a closed session; tests). */
export function stopAllKeepers(): void {
  for (const k of keepers.values()) k.stop();
  keepers.clear();
}

