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

  constructor(onNotification: NotificationHandler) {
    this.onNotification = onNotification;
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

  request<T = any>(action: string, data?: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws!.send(JSON.stringify({ id, action, data }));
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
