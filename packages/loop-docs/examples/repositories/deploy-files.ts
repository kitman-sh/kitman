import { defineRepository } from '@kitman-sh/sdk/repository'

// #region deploy-files
export default defineRepository({
  commands: { deploy: { command: '.kitman/deploy', files: ['charts/app', 'Dockerfile'] } }
})
// #endregion
