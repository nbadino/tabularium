import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// The /api -> backend proxy avoids CORS in development. `TABULARIUM_API` moves the backend when
// 8787 is taken by something else.
const apiTarget = process.env.TABULARIUM_API ?? 'http://127.0.0.1:8787'

// Base path for a reverse proxy that serves the interface under a sub-path, e.g.
// `TABULARIUM_BASE_PATH=/tabularium/ npm run build`. Vite rewrites asset URLs and
// exposes the same value as `import.meta.env.BASE_URL`, which the API client and the
// router use, so one build serves both `/` and `/tabularium/`. The proxy must strip
// the prefix before forwarding (see docs/guide/installation.md).
const base = process.env.TABULARIUM_BASE_PATH || '/'

export default defineConfig({
  base,
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true,
        // The Studio's live channel is a WebSocket on the same prefix: without `ws` the
        // development proxy would answer 426 to the handshake.
        ws: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    // A loaded machine runs the longest forms past the default 5 s.
    testTimeout: 15_000,
  },
})
