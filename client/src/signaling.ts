// WebSocket signaling client: wraps request/response as Promises, routes
// server-initiated notifications to a callback.
//
// Wire protocol (must match server/src/index.js):
//   request  : { id, action, data }  -> reply { id, response:true, data|error }
//   notify   : { action, data }       (no id, no `response` field)
type NotificationHandler = (action: string, data: any) => void;

interface Pending {
  resolve: (data: any) => void;
  reject: (err: Error) => void;
}

export class Signaling {
  private ws?: WebSocket;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private onNotification: NotificationHandler;
  // JWT handed back by joinRoom. Auto-attached to every later request so the
  // server can verify the peer + room without holding session state.
  private token?: string;

  constructor(onNotification: NotificationHandler) {
    this.onNotification = onNotification;
  }

  // Store the signaling token (from welcome, or refreshed on host promotion).
  setToken(token: string): void {
    this.token = token;
  }

  connect(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(url);
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error('websocket connection failed'));
      this.ws.onmessage = (ev) => this.handleMessage(ev.data);
      this.ws.onclose = () => this.onNotification('_disconnected', {});
    });
  }

  private handleMessage(raw: string): void {
    const msg = JSON.parse(raw);
    if (msg.response) {
      // Reply to one of our requests.
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error));
      else p.resolve(msg.data);
    } else if (msg.action) {
      // Server-initiated notification (welcome, peerJoined, newProducer, ...).
      this.onNotification(msg.action, msg.data);
    }
  }

  // Close the socket and reject any in-flight requests. Used to tear down a
  // half-open connection after a failed join so the next attempt starts clean.
  close(): void {
    if (this.ws) {
      // Drop the onclose handler so we don't fire a spurious _disconnected.
      this.ws.onclose = null;
      try {
        this.ws.close();
      } catch {
        /* already closing */
      }
      this.ws = undefined;
    }
    for (const [, p] of this.pending) p.reject(new Error('connection closed'));
    this.pending.clear();
  }

  request<T = any>(action: string, data?: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      // Attach the token on every request except the initial joinRoom (which
      // has no token yet — that's the request that mints it).
      const token = action === 'joinRoom' ? undefined : this.token;
      this.ws!.send(JSON.stringify({ id, action, data, token }));
      // Timeout guard so a lost reply doesn't hang the caller forever.
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`request timeout: ${action}`));
        }
      }, 10000);
    });
  }
}
