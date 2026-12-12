import { shownTotal, type ServerMessage } from '@motion-studio/shared';
import { useEffect, useReducer } from 'react';
import { api } from './api.ts';
import { apiBase } from './platform/base.ts';
import { sessionAlive } from './platform/session.ts';
import { eventsReducer, initialEventsState, type EventsState } from './eventsReducer.ts';
import { localDay, localMidnightIso, msToMidnight } from './usageLive.ts';

/** Delay before the one retry of a failed day-total fetch. */
export const USAGE_RETRY_MS = 5000;

export function useServerEvents(): EventsState {
  const [state, dispatch] = useReducer(eventsReducer, initialEventsState);
  useEffect(() => {
    let ws: WebSocket | null = null;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let midnight: ReturnType<typeof setTimeout> | undefined;
    // Today's token total from the ledger (spec §5.4): after every snapshot (startup and each reconnection) and at
    // local midnight. Only the latest request's answer is applied; a failure leaves the total as it was (unknown at
    // first: the top bar shows "—", never a made-up 0).
    // A failed fetch is retried once after USAGE_RETRY_MS; meanwhile a total of another day reads as unknown
    // (todayTokens), so yesterday's figure is never shown as today's.
    let usageSeq = 0;
    let usageRetry: ReturnType<typeof setTimeout> | undefined;
    const fetchToday = (retry = false) => {
      const seq = ++usageSeq;
      const now = new Date();
      const day = localDay(now);
      clearTimeout(usageRetry);
      Promise.resolve().then(() => api.getUsage({ from: localMidnightIso(now) }))
        .then((r) => { if (!stopped && seq === usageSeq) dispatch({ type: 'usage-today', day, tokens: shownTotal(r.total.tokens), billing: r.billing }); })
        .catch(() => { if (!stopped && seq === usageSeq && !retry) usageRetry = setTimeout(() => fetchToday(true), USAGE_RETRY_MS); });
      clearTimeout(midnight);
      midnight = setTimeout(() => fetchToday(), msToMidnight(now) + 1000);
    };
    const connect = () => {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      // The session cookie authenticates the socket.
      const socket = new WebSocket(`${proto}://${location.host}${apiBase()}/events`);
      ws = socket;
      socket.onmessage = (e) => {
        let msg: ServerMessage;
        try { msg = JSON.parse(String(e.data)) as ServerMessage; } catch { return; } // ignore malformed frames
        dispatch(msg);
        if (msg.type === 'snapshot') fetchToday();
      };
      // An error is followed by 'close' (which reconnects); closing explicitly covers sockets stuck after an error.
      socket.onerror = () => socket.close();
      // A closed socket may mean the session ended: ask, and stop when it did (the sign-in screen takes over).
      socket.onclose = () => {
        if (stopped || ws !== socket) return;
        void sessionAlive().then((alive) => { if (alive && !stopped && ws === socket) retry = setTimeout(connect, 1000); });
      };
    };
    connect();
    return () => { stopped = true; clearTimeout(retry); clearTimeout(midnight); clearTimeout(usageRetry); ws?.close(); };
  }, []);
  return state;
}
