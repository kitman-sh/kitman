import { defineRepository } from '@kitman-sh/sdk/repository'

// #region postgres
export default defineRepository({
  checks: { test: 'bun run test' },
  sandbox: { services: [{ kind: 'postgres', checks: ['test'] }] }
})
// #endregion
