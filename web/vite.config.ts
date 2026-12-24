import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// The hub (real or fake) listens on 127.0.0.1:4317 by default.
const target = process.env.HUB_URL ?? 'http://127.0.0.1:4317';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target, changeOrigin: true },
      // Fake hub test controls (only exist on the fake hub).
      '/__fake': { target, changeOrigin: true },
      '/ws': { target: target.replace(/^http/, 'ws'), ws: true, changeOrigin: true },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}', 'tests-integration/**/*.test.ts'],
  },
});
