// #region further-repositories
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  commands: { export: 'scripts/export.sh' },
  repositories: [{ repository: 'acme/site', access: 'push', command: 'export' }]
})
// #endregion
