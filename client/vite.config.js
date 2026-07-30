import { defineConfig } from 'vite';
import fs from 'node:fs';

// During dev, the client is served by Vite (:5173) but signaling lives on the
// mediasoup server (:3000). Proxy the WebSocket so the client can use a
// same-origin ws:// URL and we avoid CORS/mixed-origin headaches.
//
// HTTPS in dev: getUserMedia is blocked over http:// on non-localhost hosts, so
// LAN/multi-device testing needs TLS. Set TLS_CERT + TLS_KEY (same vars the
// server uses) to serve Vite over https:// and proxy to the server over wss://.
// See .env.example for how to make a self-signed pair.
const certPath = process.env.TLS_CERT || '';
const keyPath = process.env.TLS_KEY || '';
const useHttps = Boolean(certPath && keyPath);

const httpsOptions = useHttps
  ? { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) }
  : undefined;

// When Vite serves https, the dev server must also reach the signaling server
// over TLS; target wss:// and skip cert verification for the self-signed pair.
const wsTarget = useHttps ? 'wss://localhost:3000' : 'ws://localhost:3000';

export default defineConfig({
  server: {
    port: 5173,
    host: true, // 允许局域网访问，方便多设备测试
    https: httpsOptions,
    proxy: {
      '/ws': {
        target: wsTarget,
        ws: true,
        secure: false, // accept the self-signed server cert in dev
      },
    },
  },
});
