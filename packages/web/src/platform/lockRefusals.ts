import type { LockView } from '@motion-studio/shared';
import { toast } from '../ui/toast.tsx';

/**
 * Server phase 4, Task 9 (spec §11): a change the server refused with 423 `locked` (someone else holds the creative or the
 * project). The API layer reports it here; the open screen's LockProvider for that lock takes it (its banner then names the
 * holder, says the change was not saved (final review B2-I1 d), and the screen turns read-only). When no screen claims it, a
 * toast says who holds it and that the change was not saved, so a refused change never ends in a generic error.
 */
type Listener = (lock: LockView) => boolean;
const listeners = new Set<Listener>();

export function onLockRefusal(l: Listener): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

export function reportLockRefusal(lock: LockView | null, message: string): void {
  let claimed = false;
  if (lock) for (const l of [...listeners]) claimed = l(lock) || claimed;
  if (!claimed) toast.show(message);
}

/** The `lock` of a 423 answer, when it has the shape of a LockView (anything else is ignored). */
export function lockOfBody(body: unknown): LockView | null {
  const lock = (body as { lock?: unknown } | null)?.lock as Partial<LockView> | undefined;
  if (!lock || typeof lock !== 'object') return null;
  if (typeof lock.project !== 'string' || typeof lock.scope !== 'string' || typeof lock.since !== 'number') return null;
  const holder = lock.holder as Partial<LockView['holder']> | undefined;
  if (!holder || typeof holder.userId !== 'string' || typeof holder.name !== 'string') return null;
  return lock as LockView;
}

/** Whole minutes since `since` (0 for the first minute). */
export const minutesSince = (since: number, now: number = Date.now()): number => Math.max(0, Math.floor((now - since) / 60_000));
