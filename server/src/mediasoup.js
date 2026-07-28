// Thin wrapper around mediasoup: boot one shared worker, and create a router
// (+ its own active-speaker observer) per meeting room. One worker can host
// many routers; each router isolates one meeting's media.
import * as mediasoup from 'mediasoup';
import { config } from './config.js';

let worker;

export async function startMediasoup() {
  worker = await mediasoup.createWorker({
    logLevel: config.worker.logLevel,
    logTags: config.worker.logTags,
    rtcMinPort: config.worker.rtcMinPort,
    rtcMaxPort: config.worker.rtcMaxPort,
  });

  // If the worker subprocess dies the whole SFU is unusable; fail loud.
  worker.on('died', () => {
    console.error('[mediasoup] worker died, exiting in 2s...');
    setTimeout(() => process.exit(1), 2000);
  });

  console.log(`[mediasoup] worker pid=${worker.pid} ready`);
  return { worker };
}

// Create a fresh router (one per meeting) plus an audio-level observer scoped
// to that router. Returned together so the room can own and later close them.
export async function createRouter() {
  if (!worker) throw new Error('worker not initialized');
  const router = await worker.createRouter({
    mediaCodecs: config.router.mediaCodecs,
  });
  // Watches the loudest audio producer(s) in this router and emits 'volumes' /
  // 'silence' events. Relayed to that room's clients as active-speaker hints.
  const audioLevelObserver = await router.createAudioLevelObserver(
    config.audioLevelObserver,
  );
  console.log(`[mediasoup] router ${router.id.slice(0, 8)} created`);
  return { router, audioLevelObserver };
}

// Create a WebRtcTransport on the given room's router and return both the
// transport and the params the client needs to connect to it (id, ICE, DTLS).
export async function createWebRtcTransport(router) {
  const transport = await router.createWebRtcTransport({
    listenInfos: config.webRtcTransport.listenInfos,
    enableUdp: true,
    enableTcp: true,
    preferUdp: true,
    initialAvailableOutgoingBitrate:
      config.webRtcTransport.initialAvailableOutgoingBitrate,
  });

  if (config.webRtcTransport.maxIncomingBitrate) {
    try {
      await transport.setMaxIncomingBitrate(
        config.webRtcTransport.maxIncomingBitrate,
      );
    } catch {
      // Non-fatal: some setups reject this before DTLS connects.
    }
  }

  return {
    transport,
    params: {
      id: transport.id,
      iceParameters: transport.iceParameters,
      iceCandidates: transport.iceCandidates,
      dtlsParameters: transport.dtlsParameters,
    },
  };
}
