# docs.riftor.dev

The documentation site for Riftor, built with [Astro Starlight](https://starlight.astro.build).
It is fully static and served by Cloudflare Workers Static Assets (Worker `riftor-docs`, no Worker script).

It lives outside the Bun workspace (`packages/*`) and keeps its own npm lockfile, so root
`bun install`, `bun test` and `bun run build` never touch it.

## Develop

Requires Node.js 22 or newer.

```sh
cd docs-site
npm install
npm run dev      # http://localhost:4321
npm run build    # writes dist/ and fails on broken internal links
```

Pages are Markdown in `src/content/docs/`. The sidebar is defined in `astro.config.mjs`.
Do not name test files `*.test.ts` or `*.test.js` here, because the root `bun test` would pick them up.

## Deploy

Pushes to `main` that touch `docs-site/*` deploy automatically through Workers Builds.
`npm run deploy` is the manual fallback. Security headers, including the CSP, live in `public/_headers`;
keep `https://static.cloudflareinsights.com` in `script-src` and `https://cloudflareinsights.com` in `connect-src`.
