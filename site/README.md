# riftor.dev

The Astro site for [riftor.dev](https://riftor.dev). It is fully static and is
served by Cloudflare Workers Static Assets (no Worker script, no adapter).

It lives outside the Bun workspace (`packages/*`) and keeps its own npm
lockfile, so root `bun install`, `bun test` and `bun run build` never touch it.

## Develop

Requires Node.js 22 or newer.

```sh
cd site
npm install
npm run dev      # http://localhost:4321
npm run build    # writes dist/
npm test         # http-cache-semantics patch check
```

`npm run dev` and `npm run build` copy the repository's root `install.sh` to
`public/install.sh` first, so `curl -fsSL https://riftor.dev/install.sh | sh`
always serves the installer from the same commit as the site. The copy is
gitignored; edit the root `install.sh`, never the copy.

The version in the banner and footer comes from the root `package.json`.

## Content

- `src/pages/index.astro`: every section and its copy.
- `src/components/Crew.astro`: the animated "Meet the crew" scenes.
- `src/components/PageWidgets.astro`: the critters roaming the page edges (desktop only).
- `public/svg/`: the 16×16 pixel sprites.
- `public/_headers`: security headers and the `install.sh` content type.

All animation stops under `prefers-reduced-motion`.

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

**By hand:** `npm run deploy` (needs `wrangler login`). Only needed to redeploy
without a commit.

Cloudflare Web Analytics is allowed: the CSP in `public/_headers` permits
`static.cloudflareinsights.com` (beacon script) and `cloudflareinsights.com`
(beacon reports). Keep both if you tighten the policy.

Before the first deploy, remove the old GitHub Pages DNS records for
`riftor.dev`. The custom domain route creates its own record and fails if one
already exists.
