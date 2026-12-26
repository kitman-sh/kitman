// #region everyday
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  checks: {
    types: 'bun run typecheck',
    test: 'bun run test'
  },
  commands: {
    setup: 'bun install',
    start: { command: 'bun run dev', url: 'http://localhost:3000' }
  },
  constraints: ['rule:protected_paths:db/released/**', 'Add no runtime dependency.'],
  network: ['github.com']
})
// #endregion
