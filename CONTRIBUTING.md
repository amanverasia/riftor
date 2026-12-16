# Contributing to Riftor

Check [open issues](https://github.com/amanverasia/riftor/issues) and their
handoff notes before starting. Read [AGENTS.md](AGENTS.md) for the package map,
review boundaries and project invariants. Use the [private reporting process](SECURITY.md)
for a security or privacy concern.

## Verify a change

Use the Bun version in the root `package.json` for the workspace. From the
repository root:

```sh
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run build
bun run test
```

`bun run test` isolates test files and uses a temporary home and scratch directory.
Append a file path to run one suite. `bun run test:coverage` checks the full
suite's aggregate LCOV totals (85% lines, 80% functions). A partial coverage
run can fall below these thresholds. `bun run test:e2e` rebuilds before running Playwright;
install its Chromium browser first with `bunx playwright install chromium`.
Use a dedicated `*.test.ts` file for a new behavior.
CI also fails on dependencies with a known high-severity vulnerability
(`bun audit --audit-level=high`) and runs CodeQL.
Fixtures must be synthetic. Close databases and remove temporary files even on
failed assertions. Do not publish local data, real credentials or raw test traces.

`bun run typecheck:tools` covers repository scripts, the Playwright config and
E2E tests. All TypeScript projects extend `tsconfig.base.json`, and both sites
check exact optional properties too: an optional property is either set or missing,
not `undefined`. Build records with `omitUndefined`, and use `Loose` for inputs
that may contain `undefined`. Both are in `@riftor/contracts`.

The [public site](site/README.md) and [docs site](docs-site/README.md) have
independent npm lockfiles. Use `npm ci`, `npm run check` and `npm run build`
in the site you changed. Run `npx playwright install --only-shell chromium`
once per Playwright version, then `npm run test:browser` against the build.
For `site/`, also run `npm test` and `npm run test:build`.
Keep `*.test.ts` and `*.test.js` out of `docs-site/` to avoid root test discovery.

## Submit a pull request

- Work on a branch from `main`. Link the issue and describe the visible change,
  how you checked it, and any outstanding work. Use `Closes #…` only for a full fix.
- Update the matching page in `docs-site/src/content/docs/` in the same PR as
  a CLI, API or UI change. Include a short [Unreleased](CHANGELOG.md#unreleased)
  entry for changes people need to know about, under the heading that fits.
- Review automated dependency PRs like any other change. Keep action references
  pinned to full commit SHAs with a version comment.

## Releases

When preparing a release, move the relevant Unreleased entries under a dated
version heading linked to the GitHub release. Note compatibility changes and
any required action first. Keep an empty Unreleased section for the next PR.
The tag workflow builds the archives, checksums and Homebrew formula, and
generates the full list of changes on GitHub. Coordinate
security notes with the private advisory before publishing them.

This repository is also the Homebrew tap. After the release is published, update
the formula in a separate PR. The Homebrew workflow then installs it on Linux
and macOS.

```bash
gh release download vX.Y.Z -p riftor.rb -D Formula --clobber
```
