// In-memory room + peer model for stage 1. One process, one router, all peers
// in a single room share that router. Stage 3 replaces this with Redis-backed
// room routing across multiple media nodes.

export class Peer {
  constructor(id, ws) {
    this.id = id;
    this.ws = ws;
    this.displayName = `User-${id.slice(0, 4)}`;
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
  constructor(id) {
    this.id = id;
    this.peers = new Map(); // peerId -> Peer
  }

  addPeer(peer) {
    this.peers.set(peer.id, peer);
  }

  getPeer(peerId) {
    return this.peers.get(peerId);
  }

  removePeer(peerId) {
    const peer = this.peers.get(peerId);
    if (peer) peer.close();
    this.peers.delete(peerId);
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
}

// Stage 1 uses a single hardcoded room. Multi-room comes in stage 3.
const rooms = new Map();

export function getOrCreateRoom(roomId) {
  let room = rooms.get(roomId);
  if (!room) {
    room = new Room(roomId);
    rooms.set(roomId, room);
  }
  return room;
}
