/// <reference types="vitest" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    // Screen tests render React against a DOM; pure-logic tests are unaffected.
    environment: 'jsdom',
  },
  server: {
    proxy: {
      '/auth': 'http://localhost:3001',
      '/health': 'http://localhost:3001',
      '/api': { target: 'http://localhost:3001', ws: true },
    },
  },
});
