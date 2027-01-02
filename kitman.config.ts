import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  checks: {
    lint: 'bun run lint',
    typecheck: 'bun run typecheck',
    test: { command: 'bun run test:proven', affected: 'bun run test:affected' },
    'migration-history': { command: 'bun run test:vitest packages/db/src/migration-history.test.ts', readsTarget: true }
  },
  commands: {
    deploy: '.kitman/deploy',
    'after-merge': 'bun run db:rebase -- --target'
  },
  constraints: ['Regenerate generated files with their generator, as AGENTS.md says; never edit them by hand.'],
  signOff: true,
  network: ['api.github.com', 'deb.debian.org', 'github.com', 'releases.herdr.dev', 'security.debian.org'],
  sandbox: { services: [{ kind: 'postgres', checks: ['test'], surfaces: ['web'] }] },
  surfaces: {
    web: {
      up: { command: 'bun tools/surfaces/up.ts' },
      ports: ['PORT', 'API_PORT'],
      ready: { module: './tools/surfaces/ready.ts' },
      address: 'http://localhost:$PORT',
      prepare: { module: './tools/surfaces/qa-sign-in.ts', secrets: ['QA_PASSWORD'] },
      capture: { module: '@kitman-sh/capture-agent-browser' },
      paths: ['apps/web/**'],
      guide: 'apps/web/DESIGN.md',
      variants: {
        desktop: { width: 1440, height: 900 },
        tablet: { width: 834, height: 1112 },
        phone: { width: 390, height: 844 },
        desktopDark: { width: 1440, height: 900, colorScheme: 'dark' },
        tabletDark: { width: 834, height: 1112, colorScheme: 'dark' },
        phoneDark: { width: 390, height: 844, colorScheme: 'dark' }
      },
      skills: ['agent-browser']
    }
  }
})
