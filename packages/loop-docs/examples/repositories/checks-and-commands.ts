// #region checks-and-commands
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  checks: {
    test: 'bun run test',
    quality: { command: 'scripts/check.sh', pipeline: true },
    'migration-history': { command: 'bun run test:vitest packages/db/src/migration-history.test.ts', readsTarget: true }
  },
  commands: { changelog: '.kitman/changelog' }
})
// #endregion
