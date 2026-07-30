// Stage-1 mediasoup demo: HTTP static server + WebSocket signaling.
//
// Signaling protocol (JSON over WebSocket). Two message shapes:
//   request  : { id, action, data }  -> server replies { id, response:true, data|error }
//   notify   : { action, data }       -> fire-and-forget (server -> client broadcasts)
//
// Full media flow this file orchestrates:
//   1. client connects  -> server assigns peerId, sends router RTP capabilities
//   2. getRouterRtpCapabilities (already sent on connect, kept for symmetry)
//   3. createWebRtcTransport (x2: one send, one recv)
//   4. connectTransport (DTLS handshake)
//   5. produce            -> peer publishes a track; server broadcasts newProducer
//   6. consume            -> peer subscribes to another peer's producer
//   7. resumeConsumer     -> consumers start paused, then resume
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';

import { config } from './config.js';
import { signToken, verifyToken } from './auth.js';
import { startMediasoup, createWebRtcTransport } from './mediasoup.js';
import {
  Peer,
  getRoom,
  hasRoom,
  createRoom,
  deleteRoom,
  generateMeetingId,
} from './room.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- tiny WS helpers -------------------------------------------------------

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function reply(ws, requestId, data) {
  send(ws, { id: requestId, response: true, data });
}

function replyError(ws, requestId, message) {
  send(ws, { id: requestId, response: true, error: message });
}

function notify(ws, action, data) {
  send(ws, { action, data });
}

// Broadcast a notification to every peer in the room except `exceptId`.
function broadcast(room, exceptId, action, data) {
  for (const peer of room.peers.values()) {
    if (peer.id === exceptId) continue;
    notify(peer.ws, action, data);
  }
}

// Mint a signaling token for a peer in a room. `sub` + `roomId` are checked on
// every later request; `role` tracks host vs guest (re-issued on promotion).
function mintToken(peer, room) {
  return signToken(
    {
      sub: peer.id,
      roomId: room.id,
      role: room.hostId === peer.id ? 'host' : 'guest',
    },
    config.auth.jwtSecret,
    config.auth.expiresInSec,
  );
}

// Tell everyone in the room who the host is now. The (new) host also needs a
// refreshed token so its `role:host` claim stays truthful; others just learn
// the new hostId. Shared by host-leave reassignment and explicit transfer.
function announceHostChange(room, newHostId) {
  const newHost = room.getPeer(newHostId);
  const token = newHost ? mintToken(newHost, room) : undefined;
  for (const p of room.peers.values()) {
    notify(p.ws, 'hostChanged', {
      hostId: newHostId,
      token: p.id === newHostId ? token : undefined,
    });
  }
}

// ---- request handlers ------------------------------------------------------

const handlers = {
  // Create or join a meeting. This must be the first request a peer makes; it
  // returns the welcome payload (peerId, host, meeting id, RTP caps, roster).
  //   create:true  -> mint a new meeting id + room and become host
  //   create:false -> join an existing room, or error if it doesn't exist
  async joinRoom(peer, _room, { roomId, create, displayName, password }) {
    if (peer.room) throw new Error('already in a meeting');

    let room;
    if (create) {
      const id = String(roomId || '').trim() || generateMeetingId();
      room = await createRoom(id);
      // The creator may protect the meeting with a password. Stored as a
      // salted hash inside the room; joiners must present the plaintext.
      if (password) room.setPassword(password);
    } else {
      const id = String(roomId || '').trim();
      if (!id || !hasRoom(id)) throw new Error('会议不存在');
      room = getRoom(id);
      // Password-gated rooms reject joiners with a wrong/missing password.
      if (!room.verifyPassword(password)) throw new Error('会议密码错误');
    }

    peer.displayName = String(displayName || '').slice(0, 32) || peer.displayName;
    room.addPeer(peer);
    peer.room = room;

    console.log(
      `[ws] peer ${peer.id.slice(0, 8)} joined room ${room.id} (${room.peers.size} peer(s))`,
    );

    // Announce the newcomer to everyone already in this room.
    broadcast(room, peer.id, 'peerJoined', {
      peerId: peer.id,
      displayName: peer.displayName,
    });

    return {
      peerId: peer.id,
      meetingId: room.id,
      hostId: room.hostId,
      hasPassword: room.hasPassword,
      // Signaling token: the client attaches it to every later request.
      token: mintToken(peer, room),
      routerRtpCapabilities: room.router.rtpCapabilities,
      peers: [...room.peers.values()]
        .filter((p) => p.id !== peer.id)
        .map((p) => ({ peerId: p.id, displayName: p.displayName, handRaised: p.handRaised })),
    };
  },

  getRouterRtpCapabilities(peer, room) {
    return room.router.rtpCapabilities;
  },

  async createWebRtcTransport(peer, room, { direction }) {
    const { transport, params } = await createWebRtcTransport(room.router);
    peer.addTransport(transport);
    // Log ICE/DTLS state transitions helps debugging the demo.
    transport.on('dtlsstatechange', (state) => {
      if (state === 'failed' || state === 'closed') {
        // Connection dropped; nothing to do at stage 1 beyond noting it.
      }
    });
    return { ...params, direction };
  },

  async connectTransport(peer, room, { transportId, dtlsParameters }) {
    const transport = peer.transports.get(transportId);
    if (!transport) throw new Error(`transport ${transportId} not found`);
    await transport.connect({ dtlsParameters });
    return { connected: true };
  },

  async produce(peer, room, { transportId, kind, rtpParameters, appData }) {
    const transport = peer.transports.get(transportId);
    if (!transport) throw new Error(`transport ${transportId} not found`);

    const mediaType = appData?.mediaType || kind;
    const producer = await transport.produce({
      kind,
      rtpParameters,
      appData: { ...appData, peerId: peer.id, mediaType },
    });
    peer.addProducer(producer);

    // Feed audio producers to this room's active-speaker observer.
    if (kind === 'audio') {
      try {
        await room.audioLevelObserver.addProducer({ producerId: producer.id });
      } catch {
        // Non-fatal: observer may reject if the producer closed immediately.
      }
    }

    // When a producer closes (e.g. user stops screen share), tell everyone so
    // they can drop the corresponding tile. This fires for close() and on
    // transport teardown.
    producer.on('transportclose', () => producer.close());
    producer.observer.on('close', () => {
      broadcast(room, peer.id, 'producerClosed', {
        producerId: producer.id,
        peerId: peer.id,
        mediaType,
      });
    });

    // Tell everyone else a new stream is available so they can consume it.
    broadcast(room, peer.id, 'newProducer', {
      producerId: producer.id,
      peerId: peer.id,
      kind: producer.kind,
      mediaType,
    });

    return { id: producer.id };
  },

  // Explicit producer close (used when the client stops screen sharing).
  closeProducer(peer, room, { producerId }) {
    const producer = peer.producers.get(producerId);
    if (!producer) throw new Error(`producer ${producerId} not found`);
    producer.close();
    peer.producers.delete(producerId);
    return { closed: true };
  },

  chatMessage(peer, room, { text }) {
    const clean = String(text || '').slice(0, 500);
    if (!clean.trim()) return { sent: false };
    // Broadcast to everyone else; sender echoes locally for instant feedback.
    broadcast(room, peer.id, 'chatMessage', {
      peerId: peer.id,
      displayName: peer.displayName,
      text: clean,
      ts: Date.now(),
    });
    return { sent: true, ts: Date.now() };
  },

  async consume(peer, room, { transportId, producerId, rtpCapabilities }) {
    const router = room.router;
    if (!router.canConsume({ producerId, rtpCapabilities })) {
      throw new Error(`cannot consume producer ${producerId}`);
    }

    const transport = peer.transports.get(transportId);
    if (!transport) throw new Error(`transport ${transportId} not found`);

    // Start paused: the client resumes once the <video>/<audio> element is
    // wired up, avoiding a burst of media before it can be rendered.
    const consumer = await transport.consume({
      producerId,
      rtpCapabilities,
      paused: true,
    });
    peer.addConsumer(consumer);

    // If the source producer goes away, tell this peer to tear down the consumer.
    consumer.on('producerclose', () => {
      peer.consumers.delete(consumer.id);
      notify(peer.ws, 'consumerClosed', { consumerId: consumer.id });
    });

    return {
      id: consumer.id,
      producerId,
      kind: consumer.kind,
      rtpParameters: consumer.rtpParameters,
    };
  },

  async resumeConsumer(peer, room, { consumerId }) {
    const consumer = peer.consumers.get(consumerId);
    if (!consumer) throw new Error(`consumer ${consumerId} not found`);
    await consumer.resume();
    return { resumed: true };
  },

  // Sent by the client right after it knows its transports; returns the list of
  // producers that already exist in the room so the newcomer can consume them.
  getProducers(peer, room) {
    return room.otherProducers(peer.id);
  },

  setDisplayName(peer, room, { displayName }) {
    peer.displayName = String(displayName || '').slice(0, 32) || peer.displayName;
    broadcast(room, peer.id, 'peerUpdated', {
      peerId: peer.id,
      displayName: peer.displayName,
    });
    return { displayName: peer.displayName };
  },

  // Raise / lower hand. Broadcast the state so everyone can show a badge and
  // the roster can surface who wants to speak.
  raiseHand(peer, room, { raised }) {
    peer.handRaised = !!raised;
    broadcast(room, peer.id, 'handChanged', {
      peerId: peer.id,
      displayName: peer.displayName,
      raised: peer.handRaised,
    });
    return { raised: peer.handRaised };
  },

  // Host-only: ask every other peer to mute their mic. Each client obeys by
  // pausing its own mic producer, so their toolbar stays in sync. This is a
  // request, not a hard cut — participants can unmute themselves afterwards,
  // matching how consumer/producer toggles already work in this demo.
  muteAll(peer, room) {
    if (room.hostId !== peer.id) throw new Error('only the host can mute all');
    broadcast(room, peer.id, 'mutedByHost', {
      byName: peer.displayName,
    });
    return { muted: true };
  },

  // Host-only: ask one peer to mute their mic (soft mute, same semantics as
  // muteAll — the target can unmute again afterwards).
  mutePeer(peer, room, { peerId }) {
    if (room.hostId !== peer.id) throw new Error('only the host can mute others');
    const target = room.getPeer(peerId);
    if (!target) throw new Error('参会者不存在');
    if (target.id === peer.id) throw new Error('不能对自己使用该操作');
    notify(target.ws, 'forceMute', { byName: peer.displayName });
    return { muted: true };
  },

  // Host-only: remove a peer from the meeting. We tell the target it was kicked
  // so it can show a message, then close its socket; the socket's 'close'
  // handler runs the normal teardown (peerLeft broadcast, resource cleanup).
  kickPeer(peer, room, { peerId }) {
    if (room.hostId !== peer.id) throw new Error('only the host can remove others');
    const target = room.getPeer(peerId);
    if (!target) throw new Error('参会者不存在');
    if (target.id === peer.id) throw new Error('不能移除自己');
    notify(target.ws, 'kicked', { byName: peer.displayName });
    // Give the notification a moment to flush before cutting the connection.
    setTimeout(() => {
      try {
        target.ws.close(4001, 'kicked by host');
      } catch {
        /* already closing */
      }
    }, 100);
    return { kicked: true };
  },

  // Host-only: hand the host role to another peer in the room. Demotes the
  // current host to guest and announces the change (both get fresh tokens).
  transferHost(peer, room, { peerId }) {
    if (room.hostId !== peer.id) throw new Error('only the host can transfer host');
    const target = room.getPeer(peerId);
    if (!target) throw new Error('参会者不存在');
    if (target.id === peer.id) throw new Error('你已经是主持人');
    room.hostId = target.id;
    announceHostChange(room, target.id);
    // The former host's role dropped to guest; refresh its token too so its
    // claims match (announceHostChange only reissues the new host's token).
    notify(peer.ws, 'roleChanged', { token: mintToken(peer, room) });
    return { hostId: target.id };
  },
};

// ---- connection lifecycle --------------------------------------------------

function handleConnection(ws) {
  const peerId = randomUUID();
  const peer = new Peer(peerId, ws);
  // The peer is not in any room until it sends `joinRoom`. `peer.room` is set
  // there and read by every subsequent handler.

  console.log(`[ws] peer ${peerId.slice(0, 8)} connected`);

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return; // ignore malformed frames
    }

    // Only requests carry an `id` + `action`. Notifications are ignored here.
    const { id, action, data } = msg;
    if (!action || id === undefined) return;

    const handler = handlers[action];
    if (!handler) {
      replyError(ws, id, `unknown action: ${action}`);
      return;
    }

    // Every action except joinRoom requires the peer to already be in a room.
    if (action !== 'joinRoom' && !peer.room) {
      replyError(ws, id, 'not in a meeting');
      return;
    }

    // JWT auth: joinRoom is the only unauthenticated action (it mints the
    // token). Every later request must carry a token whose claims match this
    // connection's peer + room. This is the stateless check that will let any
    // signaling node trust a request once room routing moves to Redis.
    if (action !== 'joinRoom') {
      try {
        const claims = verifyToken(msg.token, config.auth.jwtSecret);
        if (claims.sub !== peer.id || claims.roomId !== peer.room.id) {
          throw new Error('token does not match session');
        }
      } catch (err) {
        console.warn(`[auth] ${action} rejected: ${err.message}`);
        replyError(ws, id, 'unauthorized');
        return;
      }
    }

    try {
      const result = await handler(peer, peer.room, data || {});
      reply(ws, id, result);
    } catch (err) {
      console.error(`[ws] action ${action} failed:`, err.message);
      replyError(ws, id, err.message);
    }
  });

  ws.on('close', () => {
    const room = peer.room;
    if (!room) {
      console.log(`[ws] peer ${peerId.slice(0, 8)} disconnected (no room)`);
      return;
    }
    const wasHost = room.hostId === peerId;
    room.removePeer(peerId);
    // Reassign the host from the remaining peers if the host just left.
    const newHostId = wasHost ? room.reassignHostIfNeeded(peerId) : undefined;
    broadcast(room, peerId, 'peerLeft', { peerId });
    if (newHostId) {
      // The promoted peer's role changed to host; announce it (and refresh the
      // new host's token so its claims stay truthful).
      announceHostChange(room, newHostId);
    }
    console.log(
      `[ws] peer ${peerId.slice(0, 8)} left room ${room.id} (${room.peers.size} left)`,
    );
    // Last one out ends the meeting: close the router and drop the room.
    if (room.peers.size === 0) {
      deleteRoom(room.id);
      console.log(`[ws] room ${room.id} ended (empty)`);
    }
  });
}

// ---- static file server (serves the built client) -------------------------

const CLIENT_DIST = path.resolve(__dirname, '../../client/dist');
const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.map': 'application/json',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res) {
  let urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.join(CLIENT_DIST, urlPath);

  // Prevent path traversal outside the dist dir.
  if (!filePath.startsWith(CLIENT_DIST)) {
    res.writeHead(403).end('forbidden');
    return;
  }

  fs.readFile(filePath, (err, buf) => {
    if (err) {
      // SPA fallback: unknown paths return index.html if the build exists.
      const indexPath = path.join(CLIENT_DIST, 'index.html');
      fs.readFile(indexPath, (err2, indexBuf) => {
        if (err2) {
          res
            .writeHead(404, { 'content-type': 'text/plain' })
            .end('client not built yet — run `npm run dev` in /client');
        } else {
          res.writeHead(200, { 'content-type': 'text/html' }).end(indexBuf);
        }
      });
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
    res.end(buf);
  });
}

// ---- boot ------------------------------------------------------------------

async function main() {
  await startMediasoup();

  // Active-speaker relaying is wired per-room in createRoom(), since each
  // meeting has its own router + audio-level observer.

  // Serve over HTTPS when a cert + key are configured, else plain HTTP. Same
  // handler and WS server either way; only the transport differs. The client
  // picks ws:// vs wss:// from the page protocol, so no client change is needed.
  const { certPath, keyPath } = config.tls;
  let server;
  let secure = false;
  if (certPath && keyPath) {
    try {
      server = https.createServer(
        { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) },
        serveStatic,
      );
      secure = true;
    } catch (err) {
      console.error(`[tls] failed to load cert/key, falling back to HTTP: ${err.message}`);
      server = http.createServer(serveStatic);
    }
  } else {
    server = http.createServer(serveStatic);
  }

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', handleConnection);

  server.listen(config.listenPort, () => {
    const httpScheme = secure ? 'https' : 'http';
    const wsScheme = secure ? 'wss' : 'ws';
    console.log(`[http] listening on ${httpScheme}://localhost:${config.listenPort}`);
    console.log(`[ws]   signaling on ${wsScheme}://localhost:${config.listenPort}/ws`);
    if (!secure) {
      console.log('       (http mode: getUserMedia works on localhost only — set TLS_CERT/TLS_KEY for LAN)');
    }
    console.log('       (during dev, open the Vite URL printed by the client)');
  });
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});
