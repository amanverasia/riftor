import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import starlightLinksValidator from 'starlight-links-validator';

// Fully static output: Cloudflare Workers serves dist/ as static assets (see wrangler.jsonc).
export default defineConfig({
  site: 'https://docs.riftor.dev',
  integrations: [
    starlight({
      plugins: [starlightLinksValidator()],
      title: 'Riftor Docs',
      description: 'Documentation for Riftor, the multi-machine red-team agent harness and Mission Control.',
      logo: { src: './src/assets/logo.svg', alt: 'Riftor' },
      favicon: '/favicon.svg',
      social: [{ icon: 'github', label: 'GitHub', href: 'https://github.com/amanverasia/riftor' }],
      editLink: { baseUrl: 'https://github.com/amanverasia/riftor/edit/main/docs-site/' },
      customCss: ['./src/styles/custom.css'],
      components: { ThemeSelect: './src/components/ThemeToggle.astro' },
      head: [
        { tag: 'link', attrs: { rel: 'preconnect', href: 'https://fonts.googleapis.com' } },
        { tag: 'link', attrs: { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' } },
        {
          tag: 'link',
          attrs: {
            rel: 'stylesheet',
            href: 'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;700&family=Silkscreen:wght@400;700&display=swap',
          },
        },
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
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'CLI reference', slug: 'reference/cli' },
            { label: 'Access and RBAC', slug: 'reference/access-rbac' },
            { label: 'MCP server', slug: 'reference/mcp' },
            { label: 'Configuration files', slug: 'reference/configuration' },
            { label: 'Telemetry and opt-out', slug: 'reference/telemetry' },
          ],
        },
        {
          label: 'Concepts',
          items: [
            { label: 'Architecture', slug: 'concepts/architecture' },
            { label: 'Evidence chain', slug: 'concepts/evidence-chain' },
          ],
        },
      ],
    }),
  ],
});
