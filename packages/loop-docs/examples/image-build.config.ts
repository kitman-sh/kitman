// #region image-build
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  commands: {
    build: {
      command: 'scripts/build-images',
      directory: 'ops',
      platforms: ['linux/amd64', 'linux/arm64'],
      emulate: true
    }
  }
})
// #endregion
