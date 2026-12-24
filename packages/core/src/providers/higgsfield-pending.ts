import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PlatformActor } from '@motion-studio/shared';
import type { CheckedVideo } from './higgsfield.ts';

/** A video request sent to Higgsfield and not yet settled: kept on disk so a restart can resume it and bill it once. */
export interface PendingVideo {
  requestId: string; jobId: string; checked: CheckedVideo; confirmedUsd: number; confirmedBy?: 'mcp';
  /** The submit answer's `cancel_url`, needed to cancel a resumed request. */
  cancelUrl: string | null;
  /** The uploaded picture's public URL (image mode), kept so a request whose submit answer was never written can be sent again. */
  imageUrl?: string | null;
  actor: PlatformActor | null; creativeSlug: string | null; createdAt: string; billed: boolean;
  /**
   * The person stopped the job while its submit was uncertain: the resume submits it again only to learn the request (same
   * idempotency key), then cancels it at Higgsfield at once. A late `completed` is still saved and billed once.
   */
  cancelRequested?: boolean;
  /**
   * Service API (final review I4): the job the clip's job was a child of (an automatic turn whose agent asked for it): the
   * resumed job is made its child again, so the turn's cost and its final webhook still count the clip.
   */
  parentJobId?: string;
}

/**
 * `<project>/.studio/higgsfield-pending.json` (runtime state, never in git: `LOCAL_EXCLUDES`). Writes are atomic (temp file +
 * rename) and serialized per instance; a missing or unreadable file reads as no requests (unreadable: warned, left as is).
 */
export class PendingVideos {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  /** The last read found a file it could not use: the next write moves it aside first. */
  private bad = false;
  constructor(projectDir: string) { this.file = join(projectDir, '.studio', 'higgsfield-pending.json'); }

  list(): Promise<PendingVideo[]> { return this.serial(() => this.read()); }
  add(p: PendingVideo): Promise<void> { return this.serial(async () => { await this.write([...(await this.read()).filter((x) => x.requestId !== p.requestId), p]); }); }
  markBilled(requestId: string): Promise<void> {
    return this.serial(async () => { const all = await this.read(); if (all.some((x) => x.requestId === requestId)) await this.write(all.map((x) => (x.requestId === requestId ? { ...x, billed: true } : x))); });
  }
  markCancelRequested(requestId: string): Promise<void> {
    return this.serial(async () => { const all = await this.read(); if (all.some((x) => x.requestId === requestId)) await this.write(all.map((x) => (x.requestId === requestId ? { ...x, cancelRequested: true } : x))); });
  }
  /**
   * Test-and-set of the bill: false only when the entry is there and already billed; an entry not billed is marked billed and
   * the claim is true. A missing entry (the file unreadable or lost) is true too, with nothing written: Higgsfield billed the
   * clip, so its usage line is written; a second follower of the same request cannot exist (the runner's `followed` set).
   */
  claimBill(requestId: string): Promise<boolean> {
    return this.serial(async () => {
      const all = await this.read();
      const entry = all.find((x) => x.requestId === requestId);
      if (!entry) return true;
      if (entry.billed) return false;
      await this.write(all.map((x) => (x.requestId === requestId ? { ...x, billed: true } : x)));
      return true;
    });
  }
  remove(requestId: string): Promise<void> {
    return this.serial(async () => { const all = await this.read(); if (all.some((x) => x.requestId === requestId)) await this.write(all.filter((x) => x.requestId !== requestId)); });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
  private async read(): Promise<PendingVideo[]> {
    this.bad = false;
    let text: string;
    try { text = await readFile(this.file, 'utf8'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`Higgsfield pending file unreadable: ${(err as Error).message}`);
      return [];
    }
    try {
      const data: unknown = JSON.parse(text);
      if (Array.isArray(data)) return data as PendingVideo[];
      console.warn('Higgsfield pending file is not a list: left as is');
    } catch (err) { console.warn(`Higgsfield pending file unreadable: ${(err as Error).message}`); }
    this.bad = true;
    return [];
  }
  private async write(all: PendingVideo[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    if (this.bad) {
      const aside = `${this.file}.corrupt-${Date.now()}`;
      await rename(this.file, aside);
      console.warn(`Higgsfield pending file moved aside to ${aside}`);
      this.bad = false;
    }
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, JSON.stringify(all, null, 2) + '\n');
    await rename(tmp, this.file);
  }
}
