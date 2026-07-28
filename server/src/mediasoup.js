// Thin wrapper around mediasoup: boot one worker + one router, and a helper to
// create WebRtcTransports. Stage 2 will grow this into a multi-worker pool.
import * as mediasoup from 'mediasoup';
import { config } from './config.js';

let worker;
let router;
let audioLevelObserver;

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

  router = await worker.createRouter({ mediaCodecs: config.router.mediaCodecs });

  // Watches the loudest audio producer(s) in the router and emits 'volumes' /
  // 'silence' events. We relay these to clients as active-speaker hints.
  audioLevelObserver = await router.createAudioLevelObserver(
    config.audioLevelObserver,
  );

  console.log(
    `[mediasoup] worker pid=${worker.pid} router=${router.id.slice(0, 8)} ready`,
  );
  return { worker, router, audioLevelObserver };
}

export function getRouter() {
  if (!router) throw new Error('router not initialized');
  return router;
}

export function getAudioLevelObserver() {
  if (!audioLevelObserver) throw new Error('audioLevelObserver not initialized');
  return audioLevelObserver;
}

// Create a WebRtcTransport and return both the transport and the params the
// client needs to connect to it (id, ICE, DTLS).
export async function createWebRtcTransport() {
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
