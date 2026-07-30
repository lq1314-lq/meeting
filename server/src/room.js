// In-memory room + peer model for stage 1. One process, one router, all peers
// in a single room share that router. Stage 3 replaces this with Redis-backed
// room routing across multiple media nodes.
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export class Peer {
  constructor(id, ws) {
    this.id = id;
    this.ws = ws;
    this.displayName = `User-${id.slice(0, 4)}`;
    this.handRaised = false;
    this.room = null; // set once the peer joins a room via joinRoom
    // mediasoup objects owned by this peer:
    this.transports = new Map(); // transportId -> WebRtcTransport
    this.producers = new Map(); // producerId  -> Producer
    this.consumers = new Map(); // consumerId  -> Consumer
  }

  addTransport(transport) {
    this.transports.set(transport.id, transport);
  }

  addProducer(producer) {
    this.producers.set(producer.id, producer);
  }

  addConsumer(consumer) {
    this.consumers.set(consumer.id, consumer);
  }

  close() {
    // Closing a transport cascades to its producers/consumers in mediasoup.
    for (const t of this.transports.values()) t.close();
    this.transports.clear();
    this.producers.clear();
    this.consumers.clear();
  }
}

export class Room {
  constructor(id, router, audioLevelObserver) {
    this.id = id;
    this.peers = new Map(); // peerId -> Peer
    this.hostId = null; // the first peer to join controls the room
    this.router = router; // this meeting's mediasoup router
    this.audioLevelObserver = audioLevelObserver; // active-speaker observer
    // Optional meeting password. We store only a salted scrypt hash (never the
    // plaintext); null means the room is open. Set once by the creator.
    this.passwordHash = null;
  }

  // True if this room requires a password to join.
  get hasPassword() {
    return this.passwordHash !== null;
  }

  // Hash + store a password (or clear it when falsy). Uses scrypt with a random
  // salt; the stored form is `salt:hash` in hex.
  setPassword(plain) {
    const pw = String(plain || '').trim();
    if (!pw) {
      this.passwordHash = null;
      return;
    }
    const salt = randomBytes(16);
    const hash = scryptSync(pw, salt, 32);
    this.passwordHash = `${salt.toString('hex')}:${hash.toString('hex')}`;
  }

  // Constant-time password check. Open rooms accept any input.
  verifyPassword(plain) {
    if (!this.passwordHash) return true;
    const [saltHex, hashHex] = this.passwordHash.split(':');
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    const actual = scryptSync(String(plain || '').trim(), salt, expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  addPeer(peer) {
    this.peers.set(peer.id, peer);
    // First arrival becomes host; promotion on host-leave is handled below.
    if (!this.hostId) this.hostId = peer.id;
  }

  getPeer(peerId) {
    return this.peers.get(peerId);
  }

  removePeer(peerId) {
    const peer = this.peers.get(peerId);
    if (peer) peer.close();
    this.peers.delete(peerId);
  }

  // If the departing peer was the host, promote the oldest remaining peer.
  // Returns the new hostId, null if the room emptied, or undefined if the host
  // did not change (nothing to broadcast).
  reassignHostIfNeeded(leftPeerId) {
    if (this.hostId !== leftPeerId) return undefined;
    // Map preserves insertion order, so the first key is the oldest peer.
    this.hostId = this.peers.size ? this.peers.keys().next().value : null;
    return this.hostId;
  }

  // Every producer in the room except the ones owned by `exceptPeerId`.
  // Used to tell a freshly joined peer what streams already exist.
  otherProducers(exceptPeerId) {
    const list = [];
    for (const peer of this.peers.values()) {
      if (peer.id === exceptPeerId) continue;
      for (const producer of peer.producers.values()) {
        list.push({
          producerId: producer.id,
          peerId: peer.id,
          kind: producer.kind,
          // mediaType lets the client tell camera vs screen-share apart.
          mediaType: producer.appData?.mediaType || producer.kind,
        });
      }
    }
    return list;
  }

  // Tear down the meeting: close the router (cascades to all transports /
  // producers / consumers) and drop the observer.
  close() {
    try {
      this.router?.close();
    } catch {
      /* router may already be closed */
    }
    this.router = undefined;
    this.audioLevelObserver = undefined;
  }
}

// Rooms are created on demand when a peer starts a meeting, and destroyed when
// the last peer leaves. Each room owns its own router.
import { createRouter } from './mediasoup.js';

const rooms = new Map();

export function getRoom(roomId) {
  return rooms.get(roomId);
}

export function hasRoom(roomId) {
  return rooms.has(roomId);
}

// Build a new room with its own router + active-speaker observer, and wire the
// observer to broadcast active-speaker hints to that room's peers.
export async function createRoom(roomId) {
  if (rooms.has(roomId)) return rooms.get(roomId);
  const { router, audioLevelObserver } = await createRouter();
  const room = new Room(roomId, router, audioLevelObserver);
  rooms.set(roomId, room);

  const notify = (action, data) => {
    for (const peer of room.peers.values()) {
      if (peer.ws.readyState === peer.ws.OPEN) {
        peer.ws.send(JSON.stringify({ action, data }));
      }
    }
  };
  audioLevelObserver.on('volumes', (volumes) => {
    const { producer, volume } = volumes[0];
    const peerId = producer.appData?.peerId;
    if (peerId) notify('activeSpeaker', { peerId, volume });
  });
  audioLevelObserver.on('silence', () => {
    notify('activeSpeaker', { peerId: null });
  });

  return room;
}

export function deleteRoom(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  room.close();
  rooms.delete(roomId);
}

// Generate a Tencent-style 9-digit numeric meeting id that isn't in use.
export function generateMeetingId() {
  let id;
  do {
    id = String(Math.floor(100000000 + Math.random() * 900000000));
  } while (rooms.has(id));
  return id;
}
