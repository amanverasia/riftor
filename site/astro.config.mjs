import { defineConfig } from 'astro/config';

// Fully static output: Cloudflare Workers serves dist/ as static assets (see wrangler.jsonc).
export default defineConfig({
  site: 'https://riftor.dev',
});
