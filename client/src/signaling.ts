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

  // --- reconnection state ---
  // The url we connected to, kept so a dropped socket can dial back.
  private url?: string;
  // While true, an unexpected close triggers backoff reconnection instead of a
  // one-shot _disconnected. close() clears it for an intentional teardown.
  private shouldReconnect = false;
  private reconnecting = false;
  private reconnectAttempt = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  // Backoff schedule (ms). After the last entry we keep retrying at the max.
  private static readonly BACKOFF = [500, 1000, 2000, 4000, 8000, 15000];
  private static readonly MAX_ATTEMPTS = 12;

  constructor(onNotification: NotificationHandler) {
    this.onNotification = onNotification;
  }

  // Store the signaling token (from welcome, or refreshed on host promotion).
  setToken(token: string): void {
    this.token = token;
  }

  connect(url: string): Promise<void> {
    this.url = url;
    return new Promise((resolve, reject) => {
      this.openSocket(
        () => {
          // A clean first open enables auto-reconnect for later drops.
          this.shouldReconnect = true;
          resolve();
        },
        () => reject(new Error('websocket connection failed')),
      );
    });
  }

  // Open a socket and wire its handlers. onOpen/onError are only used for the
  // very first connect(); reconnect attempts drive their own resolution.
  private openSocket(onOpen?: () => void, onError?: () => void): void {
    const ws = new WebSocket(this.url!);
    this.ws = ws;
    ws.onopen = () => onOpen?.();
    ws.onerror = () => onError?.();
    ws.onmessage = (ev) => this.handleMessage(ev.data);
    ws.onclose = () => {
      // Reject in-flight requests: their replies will never arrive on this
      // socket. The app rebuilds session state after reconnecting.
      for (const [, p] of this.pending) p.reject(new Error('connection lost'));
      this.pending.clear();
      if (this.shouldReconnect && !this.reconnecting) {
        this.scheduleReconnect();
      } else if (!this.shouldReconnect) {
        this.onNotification('_disconnected', {});
      }
    };
  }

  // Schedule the next reconnect attempt with capped exponential backoff.
  private scheduleReconnect(): void {
    this.reconnecting = true;
    if (this.reconnectAttempt >= Signaling.MAX_ATTEMPTS) {
      // Give up: the app treats this as a terminal disconnect.
      this.reconnecting = false;
      this.reconnectAttempt = 0;
      this.onNotification('_disconnected', {});
      return;
    }
    const idx = Math.min(this.reconnectAttempt, Signaling.BACKOFF.length - 1);
    const delay = Signaling.BACKOFF[idx];
    this.reconnectAttempt++;
    this.onNotification('_reconnecting', { attempt: this.reconnectAttempt, delay });
    this.reconnectTimer = setTimeout(() => this.tryReconnect(), delay);
  }

  // Attempt one reconnect. On success, tell the app to rebuild its session
  // (the old peer/producers/consumers are gone server-side). On failure, back
  // off and try again.
  private tryReconnect(): void {
    this.openSocket(
      () => {
        this.reconnecting = false;
        this.reconnectAttempt = 0;
        this.onNotification('_reconnected', {});
      },
      () => {
        // onclose will fire right after onerror and schedule the next attempt.
      },
    );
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
  // half-open connection after a failed join, or an intentional leave, so no
  // reconnection is attempted afterwards.
  close(): void {
    // Disable reconnection and cancel any pending retry.
    this.shouldReconnect = false;
    this.reconnecting = false;
    this.reconnectAttempt = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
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
