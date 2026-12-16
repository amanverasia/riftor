# riftor.dev

The Astro site for [riftor.dev](https://riftor.dev). It is fully static and is
served by Cloudflare Workers Static Assets (no Worker script, no adapter).

It lives outside the Bun workspace (`packages/*`) and keeps its own npm
lockfile, so root `bun install`, `bun test` and `bun run build` never touch it.

## Develop

Requires Node.js 22.23.4 or newer.

```sh
cd site
npm ci
npm run dev      # http://localhost:4321
npm run check    # typecheck Astro pages and scripts
npm run build    # writes dist/
npm test         # http-cache-semantics patch check
npm run test:build  # check emitted HTML against the production CSP
npx playwright install --only-shell chromium  # once per Playwright version
npm run test:browser  # keyboard navigation, layout and theme sync against dist/
```

`npm run dev` and `npm run build` copy the repository's root `install.sh` to
`public/install.sh` first, so `curl -fsSL https://riftor.dev/install.sh | sh`
always serves the installer from the same commit as the site. The copy is
gitignored; edit the root `install.sh`, never the copy.

The version in the banner and footer comes from the root `package.json`.

The homepage and 404 page share the `riftor-theme` preference across tabs.
Clearing it restores the system color scheme. The browser tests use a local
Astro preview on port 4322 and stop it on completion.

`overrides` in `package.json` replaces `css-what` 7, which has known vulnerabilities.
Remove it once `svgo` uses version 8 itself.

## Content

- `src/pages/index.astro`: every section and its copy.
- `src/components/Crew.astro`: the animated "Meet the crew" scenes.
- `src/components/PageWidgets.astro`: the critters roaming the page edges (desktop only).
  They react to the pointer only from 1360px on, where they fit beside the content.
- `public/svg/`: the 16×16 pixel sprites.
- `public/social.png`, `public/robots.txt`: link preview and sitemap discovery.
- `public/_headers`: security headers and the `install.sh` content type.

JetBrains Mono and Silkscreen are served from the build's fingerprinted assets
as Latin WOFF2 fonts. See `public/font-licenses.txt` for the font notices.
All animation stops under `prefers-reduced-motion`. The walker also stops when
the tab is hidden or the viewport is narrower than 1100px.

The CSP allows the pre-paint theme script by SHA-256 hash. If you edit that
script, rebuild and run `npm run test:build` to get the new hash for
`public/_headers`. Keep all other scripts and styles in external assets.

## Deploy

`wrangler.jsonc` serves `dist/` on the `riftor.dev` custom domain with no
`*.workers.dev` URL.

**Automatic:** Workers Builds deploys every push to `main` that touches the
watch paths. The trigger lives on the `riftor-site` Worker (Settings → Build):

| Setting | Value |
| --- | --- |
| Branch | `main` |
| Root directory | `site` |
| Build command | `npm run build` |
| Deploy command | `npx wrangler@4 deploy` |
| Build watch paths | `site/*`, `install.sh`, `package.json` |
| Build variable | `NODE_VERSION=22` |

Keep `packageManager` out of the root `package.json`. Cloudflare reads that file too,
and expects the field to match the project it builds, but this site uses npm.

**By hand:** `npm run deploy` (needs `wrangler login`). Only needed to redeploy
without a commit.

Cloudflare Web Analytics is allowed: the CSP in `public/_headers` permits
`static.cloudflareinsights.com` (beacon script) and `cloudflareinsights.com`
(beacon reports). Keep both if you tighten the policy.

Before the first deploy, remove the old GitHub Pages DNS records for
`riftor.dev`. The custom domain route creates its own record and fails if one
already exists.
