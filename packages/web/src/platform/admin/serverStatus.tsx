import type { AgentServerStatus, StorageStatus } from '@motion-studio/shared';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { call } from '../session.ts';

/** One status read from the server: the last answer (kept when a later read fails) and the last read's error. */
interface Read<T> { value: T | null; error: unknown }

/** Reads `url` on demand. A read already under way is shared, unless `fresh` asks for one that starts after now. */
function useRead<T>(url: string): [Read<T>, (fresh?: boolean) => Promise<void>] {
  const [read, setRead] = useState<Read<T>>({ value: null, error: null });
  const flight = useRef<Promise<void> | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const reload = useCallback((fresh = false) => {
    if (flight.current && !fresh) return flight.current;
    const p: Promise<void> = call<T>('GET', url).then(
      (value) => { if (alive.current) setRead({ value, error: null }); },
      (error: unknown) => { if (alive.current) setRead((r) => ({ value: r.value, error })); },
    ).finally(() => { if (flight.current === p) flight.current = null; });
    flight.current = p;
    return p;
  }, [url]);
  return [read, reload];
}

export interface ServerStatus {
  agents: Read<AgentServerStatus>;
  storage: Read<StorageStatus>;
  reloadAgents(fresh?: boolean): Promise<void>;
  reloadStorage(fresh?: boolean): Promise<void>;
  /**
   * Whether the server needs a look: isolation off, storage off or held, units failing, or a status that could not be
   * read. `null` while the first reads are under way (the dot then stays neutral, like «System check» while it runs).
   */
  warn: boolean | null;
}

const Context = createContext<ServerStatus | null>(null);

/**
 * The agents' and the storage's status, read once for the whole administration: the nav's dot and the Server status
 * section show the same answers, so a refresh made by the section (every 30 s, after a backup) moves the dot too.
 */
export function ServerStatusProvider({ children }: { children: ReactNode }) {
  const [agents, reloadAgents] = useRead<AgentServerStatus>('/api/admin/agents');
  const [storage, reloadStorage] = useRead<StorageStatus>('/api/admin/storage');
  useEffect(() => { void reloadAgents(); void reloadStorage(); }, [reloadAgents, reloadStorage]);
  const value = useMemo<ServerStatus>(() => {
    const a = agents.value;
    const s = storage.value;
    const warn = agents.error || storage.error || (a && !a.isolation.available) || (s && (!s.configured || s.held || s.failing > 0))
      ? true
      : a && s ? false : null;
    return { agents, storage, reloadAgents, reloadStorage, warn };
  }, [agents, storage, reloadAgents, reloadStorage]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useServerStatus(): ServerStatus {
  const status = useContext(Context);
  if (!status) throw new Error('useServerStatus outside ServerStatusProvider');
  return status;
}
