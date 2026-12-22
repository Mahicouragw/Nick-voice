import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// Single-port setup: the API server runs Vite in middleware mode, so there is
// no proxy hop and no origin mismatch when the app is served from a preview host.
export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    allowedHosts: true,
    fs: { allow: [path.resolve('.')] },
  },
  resolve: {
    alias: { '@shared': path.resolve('shared') },
  },
  build: { outDir: 'dist' },
});
