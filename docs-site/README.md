# docs.riftor.dev

The documentation site for Riftor, built with [Astro Starlight](https://starlight.astro.build).
It is fully static and served by Cloudflare Workers Static Assets (Worker `riftor-docs`, no Worker script).

It lives outside the Bun workspace (`packages/*`) and keeps its own npm lockfile, so root
`bun install`, `bun test` and `bun run build` never touch it.

## Develop

Requires Node.js 22.23.4 or newer, matching the pinned Astro version.

```sh
cd docs-site
npm ci
npm run dev      # http://localhost:4321
npm run check    # Astro and TypeScript diagnostics, including component frontmatter
npm run build    # writes dist/ and fails on broken internal links
npx playwright install --only-shell chromium  # once per Playwright version
npm run test:browser  # keyboard and theme checks against dist/ on port 4323
```

Pages are Markdown in `src/content/docs/`. The sidebar is defined in `astro.config.mjs`.
Pages track `main`. Starlight uses each page's most recent Git commit for its
last-updated date, so use a full checkout when validating dates. The Project
sidebar links to the changelog and tagged releases.
Do not name test files `*.test.ts` or `*.test.js` here; browser tests live in `test/` and run through Playwright, not the root Bun suite.

`overrides` in `package.json` replaces `css-what` 7, which has known vulnerabilities.
Remove it once `svgo` uses version 8 itself.

## Static assets and appearance

- `src/styles/custom.css` loads Latin WOFF2 subsets of JetBrains Mono and Silkscreen from
  Fontsource. Astro fingerprints them under `/_astro/`. Keep `font-src 'self'` and the
  notices in `public/font-licenses.txt` when updating the fonts.
- The header and mobile menu share a theme preference. On mobile pages without a
  menu, including the homepage and 404, the switcher appears below the header.
  Light and Dark use Starlight's `starlight-theme` key; Auto clears it and follows
  changes to the system theme.
- `astro.config.mjs` enables viewport prefetching and points social previews to
  `public/social-card.png` (1200 × 630). `public/robots.txt` references the generated `/sitemap-index.xml`.

## Deploy

Pushes to `main` that touch `docs-site/*` deploy automatically through Workers Builds.
`npm run deploy` is the manual fallback. `public/_headers` sets HSTS, the CSP and cache rules.
Keep `https://static.cloudflareinsights.com` in `script-src` and `https://cloudflareinsights.com`
in `connect-src` for Cloudflare Web Analytics. Only fingerprinted Astro and Pagefind files get
one-year immutable caching. Pagefind's manifest, scripts, styles and WASM use stable URLs
and must revalidate after a deploy.
