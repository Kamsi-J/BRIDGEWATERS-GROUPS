/// <reference types="vitest" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';

// The till's version comes from the Tauri config, which the release script bumps.
const { version } = JSON.parse(readFileSync(new URL('./src-tauri/tauri.conf.json', import.meta.url), 'utf8'));

// `vite build --mode web` makes the web till, served by the staff portal at /till/ (see scripts/build-site.mjs).
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  base: mode === 'web' ? '/till/' : '/',
  build: mode === 'web' ? { outDir: 'dist-web', emptyOutDir: true } : undefined,
  define: { __APP_VERSION__: JSON.stringify(version) },
  server: { port: 5180, strictPort: true },
  test: { environment: 'jsdom', globals: true, setupFiles: ['src/test/setup.ts'] },
}));
