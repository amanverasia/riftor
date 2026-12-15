import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

// Fully static output: Cloudflare Workers serves dist/ as static assets (see wrangler.jsonc).
export default defineConfig({
  site: 'https://riftor.dev',
  integrations: [sitemap()],
  // Keep bundled scripts and styles in fingerprinted files. Only the pre-paint
  // theme bootstrap in Layout.astro is inline and approved by hash in _headers.
  vite: { build: { assetsInlineLimit: 0 } },
});
