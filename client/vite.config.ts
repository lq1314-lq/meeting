import { defineConfig } from 'vite';

// During dev, the client is served by Vite (:5173) but signaling lives on the
// mediasoup server (:3000). Proxy the WebSocket so the client can use a
// same-origin ws:// URL and we avoid CORS/mixed-origin headaches.
export default defineConfig({
  server: {
    port: 5173,
    host: true, // 允许局域网访问，方便多设备测试
    proxy: {
      '/ws': {
        target: 'ws://localhost:3000',
        ws: true,
      },
    },
  },
});
