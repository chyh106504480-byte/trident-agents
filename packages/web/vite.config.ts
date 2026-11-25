import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const HUB = process.env.TRIDENT_URL ?? 'http://127.0.0.1:4317'

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: true },
  server: {
    port: 4318,
    proxy: {
      '/api': { target: HUB, changeOrigin: true },
      '/ws': { target: HUB.replace(/^http/, 'ws'), ws: true },
    },
  },
})
