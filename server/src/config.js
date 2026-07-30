// Stage-1 mediasoup demo config.
// Single worker, single router. Kept intentionally flat so it's easy to read.
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Pin the prebuilt worker binary we downloaded manually, so mediasoup never
// tries to download or compile it. This makes `npm start` work offline.
if (!process.env.MEDIASOUP_WORKER_BIN) {
  process.env.MEDIASOUP_WORKER_BIN = path.resolve(
    __dirname,
    '../vendor/mediasoup-worker.exe',
  );
}

export const config = {
  // Signaling WebSocket + static client server port.
  listenPort: Number(process.env.PORT) || 3000,

  // HTTPS/WSS. Set both TLS_CERT and TLS_KEY (paths to a cert + private key) to
  // serve over https:// and wss://. Leave unset for plain http:// (fine for
  // localhost, but getUserMedia is blocked over http:// on non-localhost hosts,
  // so LAN/multi-device testing needs TLS). See .env.example for how to make a
  // self-signed pair.
  tls: {
    certPath: process.env.TLS_CERT || '',
    keyPath: process.env.TLS_KEY || '',
  },

  worker: {
    // Log only warnings/errors to keep the console readable during the demo.
    logLevel: 'warn',
    logTags: ['info', 'ice', 'dtls', 'rtp', 'srtp', 'rtcp'],
    // rtcMinPort/rtcMaxPort bound the UDP range mediasoup uses for media.
    rtcMinPort: 40000,
    rtcMaxPort: 40100,
  },

  router: {
    // The codecs the SFU understands. Clients negotiate against this list.
    mediaCodecs: [
      {
        kind: 'audio',
        mimeType: 'audio/opus',
        clockRate: 48000,
        channels: 2,
      },
      {
        kind: 'video',
        mimeType: 'video/VP8',
        clockRate: 90000,
        parameters: {
          'x-google-start-bitrate': 1000,
        },
      },
    ],
  },

  webRtcTransport: {
    // For a local demo, listen on loopback. For LAN/production you'd listen on
    // 0.0.0.0 and set announcedIp to the public/LAN IP so ICE candidates are
    // reachable from other machines.
    listenInfos: [
      {
        protocol: 'udp',
        ip: process.env.LISTEN_IP || '127.0.0.1',
        announcedIp: process.env.ANNOUNCED_IP || undefined,
      },
      {
        protocol: 'tcp',
        ip: process.env.LISTEN_IP || '127.0.0.1',
        announcedIp: process.env.ANNOUNCED_IP || undefined,
      },
    ],
    initialAvailableOutgoingBitrate: 1000000,
    maxIncomingBitrate: 1500000,
  },

  // Simulcast encodings the client uses when publishing its camera. Three
  // spatial layers: the SFU receives all three and forwards the layer that
  // best fits each consumer's bandwidth. Low->high.
  camEncodings: [
    { rid: 'r0', maxBitrate: 150000, scaleResolutionDownBy: 4 },
    { rid: 'r1', maxBitrate: 500000, scaleResolutionDownBy: 2 },
    { rid: 'r2', maxBitrate: 1500000, scaleResolutionDownBy: 1 },
  ],

  // Active-speaker detection tuning. threshold in dBov (-127..0); higher =
  // must be louder to count. interval is how often (ms) volumes are reported.
  audioLevelObserver: {
    maxEntries: 1,
    threshold: -70,
    interval: 800,
  },

  numWorkers: Number(process.env.NUM_WORKERS) || 1, // stage 1: keep it at 1
  cpuCount: os.cpus().length,

  // Stage-3 JWT signaling auth. The server signs a token on joinRoom and
  // verifies it on every later request. In production, JWT_SECRET MUST be set
  // to a strong random value; the dev default below is only for local demos and
  // triggers a startup warning so it can't be shipped by accident.
  auth: {
    jwtSecret: process.env.JWT_SECRET || 'dev-insecure-meeting-secret-change-me',
    // Token lifetime. Long enough to outlast a demo meeting; refreshed on
    // host promotion so the role claim stays truthful.
    expiresInSec: Number(process.env.JWT_TTL_SEC) || 12 * 60 * 60, // 12h
  },
};

// Loud warning if we're running with the built-in dev secret.
if (!process.env.JWT_SECRET) {
  console.warn(
    '[auth] JWT_SECRET not set — using an insecure dev default. Set JWT_SECRET in production.',
  );
}
