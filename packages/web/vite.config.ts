import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const HUB = process.env.TRIDENT_URL ?? 'http://127.0.0.1:4317'

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: true },
  server: {
    port: 4318,
    // The page and the proxied API carry the hub token; Vite's default CORS would let any
    // other localhost page read them, so the dev server answers same-origin only.
    cors: false,
    proxy: {
      // Exactly `/api/…`: a bare `/api` would reach the hub's page fallback, which inlines the token.
      '^/api/': { target: HUB, changeOrigin: true },
      // The hub refuses any Host but its own loopback address, so the proxy must rewrite it.
      '/ws': { target: HUB.replace(/^http/, 'ws'), ws: true, changeOrigin: true },
    },
  },
})
