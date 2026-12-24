import type { ServerMessage } from '@motion-studio/shared';

export interface WebSocketLike {
  send(data: string): void;
  readonly readyState: number;
  on(event: 'close', cb: () => void): void;
}

const OPEN = 1;

export class EventHub {
  private readonly sockets = new Set<WebSocketLike>();
  /** Final review R2: what each socket may hear (a message, or another one in its place, or null: nothing). Absent: all. */
  private readonly filters = new WeakMap<WebSocketLike, (msg: ServerMessage) => ServerMessage | null>();

  add(socket: WebSocketLike, filter?: (msg: ServerMessage) => ServerMessage | null): void {
    this.sockets.add(socket);
    if (filter) this.filters.set(socket, filter);
    socket.on('close', () => this.sockets.delete(socket));
  }

  send(socket: WebSocketLike, msg: ServerMessage): void {
    if (socket.readyState === OPEN) socket.send(JSON.stringify(msg));
  }

  private readonly listeners = new Set<(msg: ServerMessage) => void>();
  /** Also tells `fn` every message broadcast (e.g. the project activity a localize turn reads). */
  listen(fn: (msg: ServerMessage) => void): void { this.listeners.add(fn); }

  broadcast(msg: ServerMessage): void {
    for (const fn of this.listeners) { try { fn(msg); } catch { /* a listener never stops the broadcast */ } }
    const data = JSON.stringify(msg);
    for (const s of this.sockets) {
      if (s.readyState !== OPEN) continue;
      const filter = this.filters.get(s);
      if (!filter) { s.send(data); continue; }
      let out: ServerMessage | null;
      try { out = filter(msg); } catch { out = null; }
      if (out) s.send(out === msg ? data : JSON.stringify(out));
    }
  }
}
