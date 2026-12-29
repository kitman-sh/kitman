import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  checks: {
    lint: 'bun run lint',
    typecheck: 'bun run typecheck',
    test: { command: 'bun run test', affected: 'bun run test:affected' },
    // Before a landing that touches what they cover. A Release does not prove them: it takes CI's pass, and CI starts no VMs yet.
    environments: {
      command: 'bun run test:environments --check',
      affected: 'bun run test:environments --affected',
      tier: 'gate'
    },
    'migration-history': { command: 'bun run test:vitest packages/db/src/migration-history.test.ts', readsTarget: true }
  },
  commands: {
    deploy: '.kitman/deploy',
    'after-merge': 'bun run db:rebase -- --target'
  },
  constraints: ['Regenerate generated files with their generator, as AGENTS.md says; never edit them by hand.'],
  signOff: true,
  network: ['deb.debian.org', 'github.com', 'releases.herdr.dev', 'security.debian.org'],
  sandbox: { services: [{ kind: 'postgres', checks: ['test'] }] }
})
