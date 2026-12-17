import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import starlightLinksValidator from 'starlight-links-validator';

const site = 'https://docs.riftor.dev';
const socialImage = `${site}/social-card.png`;
const socialImageAlt = 'Riftor Docs — docs.riftor.dev';

// Fully static output: Cloudflare Workers serves dist/ as static assets (see wrangler.jsonc).
export default defineConfig({
  site,
  prefetch: { prefetchAll: true, defaultStrategy: 'viewport' },
  integrations: [
    starlight({
      plugins: [starlightLinksValidator()],
      title: 'Riftor Docs',
      lastUpdated: true,
      description: 'Documentation for Riftor, the multi-machine red-team agent harness and Mission Control.',
      logo: { src: './src/assets/logo.svg' }, // No alt text: the title next to it names the link.
      favicon: '/favicon.svg',
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/amanverasia/riftor' }],
      editLink: { baseUrl: 'https://github.com/amanverasia/riftor/edit/main/docs-site/' },
      customCss: ['./src/styles/custom.css'],
      components: {
        ThemeSelect: './src/components/ThemeToggle.astro',
        Banner: './src/components/Banner.astro',
      },
      head: [
        { tag: 'meta', attrs: { property: 'og:image', content: socialImage } },
        { tag: 'meta', attrs: { property: 'og:image:type', content: 'image/png' } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1200' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '630' } },
        { tag: 'meta', attrs: { property: 'og:image:alt', content: socialImageAlt } },
        { tag: 'meta', attrs: { name: 'twitter:image', content: socialImage } },
        { tag: 'meta', attrs: { name: 'twitter:image:alt', content: socialImageAlt } },
      ],
      sidebar: [
        {
          label: 'Getting started',
          items: [
            { label: 'Introduction', slug: 'getting-started/introduction' },
            { label: 'Install', slug: 'getting-started/install' },
            { label: 'Quickstart', slug: 'getting-started/quickstart' },
          ],
        },
        {
          label: 'Guides',
          items: [
            { label: 'Mission Control tour', slug: 'guides/mission-control' },
            { label: 'Terminal dashboard', slug: 'guides/terminal' },
            { label: 'Engagements and sessions', slug: 'guides/engagements-and-sessions' },
            { label: 'Remote nodes', slug: 'guides/remote-nodes' },
            { label: 'Runtimes', slug: 'guides/runtimes' },
            { label: 'Scope and approvals', slug: 'guides/scope-and-approvals' },
            { label: 'Riftor Browser', slug: 'guides/browser' },
            { label: 'Burp and Caido', slug: 'guides/burp-caido' },
            { label: 'Findings review', slug: 'guides/findings-review' },
            { label: 'Reports and redaction', slug: 'guides/reports' },
            { label: 'Archives', slug: 'guides/archives' },
            { label: 'Webhooks and notifications', slug: 'guides/webhooks' },
            { label: 'Budgets', slug: 'guides/budgets' },
            { label: 'Monitoring and logs', slug: 'guides/monitoring' },
            { label: 'Access and privacy troubleshooting', slug: 'guides/access-troubleshooting' },
            { label: 'Troubleshooting', slug: 'guides/troubleshooting' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'CLI reference', slug: 'reference/cli' },
            { label: 'Agent tools', slug: 'reference/agent-tools' },
            { label: 'Access and RBAC', slug: 'reference/access-rbac' },
            { label: 'MCP server', slug: 'reference/mcp' },
            { label: 'REST API', slug: 'reference/rest-api' },
            { label: 'Configuration files', slug: 'reference/configuration' },
            { label: 'Telemetry and opt-out', slug: 'reference/telemetry' },
            { label: 'Privacy settings API', slug: 'reference/privacy-api' },
          ],
        },
        {
          label: 'Concepts',
          items: [
            { label: 'Architecture', slug: 'concepts/architecture' },
            { label: 'Security model', slug: 'concepts/security-model' },
            { label: 'Evidence chain', slug: 'concepts/evidence-chain' },
          ],
        },
        {
          label: 'Project',
          items: [
            { label: 'Changelog', link: 'https://github.com/amanverasia/riftor/blob/main/CHANGELOG.md' },
            { label: 'Releases', link: 'https://github.com/amanverasia/riftor/releases' },
            { label: 'Report a security issue', link: 'https://github.com/amanverasia/riftor/security/advisories/new' },
          ],
        },
      ],
    }),
  ],
});
