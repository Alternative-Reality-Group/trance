import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * Two builds of the same interface:
 *   vite build web                    → web/dist, talks to a runtime on a server (npm start)
 *   vite build web --mode standalone  → web/dist-standalone, runs the whole runtime in the browser
 */
export default defineConfig(({ mode }) => {
  const standalone = mode === 'standalone';
  return {
    root: import.meta.dirname,
    plugins: [react()],
    define: { 'import.meta.env.VITE_TRANCE_RUNTIME': JSON.stringify(standalone ? 'local' : 'remote') },
    build: { outDir: standalone ? 'dist-standalone' : 'dist', emptyOutDir: true, chunkSizeWarningLimit: 4000 },
    worker: { format: 'es' },
    // SQLite's WebAssembly build locates its own files; it must not be pre-bundled.
    optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
    server: {
      fs: { allow: ['..'] },
      proxy: standalone ? undefined : { '/ws': { target: 'ws://localhost:4747', ws: true }, '/blob': 'http://localhost:4747' },
    },
  };
});
