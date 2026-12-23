import { createReadStream, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { defineConfig } from 'vitest/config';

import { feeds } from './feedsPlugin.ts';

/** The Pyodide runtime files the Strategy Tester's Python tab loads (about 13 MB, served locally). */
const PYODIDE_FILES: Record<string, string> = {
  'pyodide.mjs': 'text/javascript',
  'pyodide.asm.mjs': 'text/javascript',
  'pyodide.asm.wasm': 'application/wasm',
  'python_stdlib.zip': 'application/zip',
  'pyodide-lock.json': 'application/json',
};

/**
 * Serves Pyodide from `node_modules` under `/pyodide/` in development and copies it into the
 * build, so Python strategies compile offline and no CDN is involved.
 */
function pyodideAssets(): Plugin {
  const dir = dirname(createRequire(import.meta.url).resolve('pyodide/package.json'));
  return {
    name: 'quantterminal-pyodide',
    configureServer(server) {
      server.middlewares.use('/pyodide', (req, res, next) => {
        const name = (req.url ?? '').replace(/^\//, '').split('?')[0] ?? '';
        const type = PYODIDE_FILES[name];
        if (type === undefined) {
          next();
          return;
        }
        res.setHeader('Content-Type', type);
        createReadStream(join(dir, name)).pipe(res);
      });
    },
    generateBundle() {
      for (const name of Object.keys(PYODIDE_FILES)) {
        this.emitFile({ type: 'asset', fileName: `pyodide/${name}`, source: readFileSync(join(dir, name)) });
      }
    },
  };
}

/**
 * The installable, offline-first PWA: `manifest.webmanifest` and the service worker built from
 * `src/sw.ts`, with every built asset precached (the app shell, the Rust/WASM core, DuckDB-WASM
 * and its extensions: about 45 MB, so the workstation opens with the network off). Pyodide and
 * source maps are left out of the precache. The page registers the worker itself
 * (`src/pwa.ts`).
 */
const pwa = VitePWA({
  strategies: 'injectManifest',
  srcDir: 'src',
  filename: 'sw.ts',
  injectRegister: false,
  manifestFilename: 'manifest.webmanifest',
  manifest: {
    id: '/',
    name: 'QuantTerminal Pro',
    short_name: 'QuantTerminal',
    description: 'Local-first quantitative trading workstation: charts, order flow, backtests and the six quant checks, offline.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: '#000000',
    theme_color: '#2e2e2e',
    categories: ['finance', 'productivity'],
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  },
  injectManifest: {
    rollupFormat: 'iife',
    globPatterns: ['**/*.{js,mjs,css,html,wasm,json,png,svg,webp,txt,webmanifest,woff2}'],
    globIgnores: ['**/*.map', 'pyodide/**'],
    maximumFileSizeToCacheInBytes: 64 * 1024 * 1024,
  },
  devOptions: { enabled: false },
});

export default defineConfig({
  plugins: [react(), tailwindcss(), pyodideAssets(), feeds(), pwa],
  build: {
    target: 'es2023',
    sourcemap: true,
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    exclude: ['pyodide'],
  },
  test: {
    include: ['src/**/*.test.ts'],
  },
});
