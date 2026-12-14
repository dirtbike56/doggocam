import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // Monitoring iPads may be stuck on iPadOS 15 (Safari 15.x).
  build: { target: ['es2020', 'safari15'] },
  server: {
    proxy: {
      '/ws': { target: 'http://localhost:8080', ws: true },
      '/healthz': 'http://localhost:8080',
    },
  },
});
