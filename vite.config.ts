/// <reference types="vitest" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

// BASE_PATH is set by the GitHub Pages workflow (e.g. /Junk/).
const base = process.env.BASE_PATH || '/';

export default defineConfig({
  base,
  build: {
    rollupOptions: {
      // auth-redirect.html is the tiny page Microsoft's sign-in popup returns to.
      input: { main: 'index.html', authRedirect: 'auth-redirect.html' },
    },
  },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg'],
      workbox: {
        // The sign-in popup must load the real redirect page, and /api calls must reach the worker.
        navigateFallbackDenylist: [/auth-redirect\.html/, /^\/api\//],
        // Shows the notification the server import sends when it finishes.
        importScripts: ['push-sw.js'],
      },
      manifest: {
        name: 'Junk',
        short_name: 'Junk',
        description: 'Junk mail caught by your keywords, with a whitelist and one-tap restore.',
        theme_color: '#6b3fa0',
        background_color: '#f7f7f5',
        display: 'standalone',
        start_url: base,
        scope: base,
        icons: [
          { src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      },
    }),
  ],
  test: {
    environment: 'node',
    setupFiles: ['src/test/setup.ts'],
  },
});
