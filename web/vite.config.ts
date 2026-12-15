import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false },
  // `pnpm dev:api` serves /api locally (in-process MCP, your AWS credentials).
  server: { proxy: { '/api': 'http://localhost:8787' } },
})
