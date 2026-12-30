// #region image-push-config
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  sandbox: { registry: 'images' },
  commands: { build: { command: 'scripts/build-images', platforms: ['linux/amd64'] } }
})
// #endregion
