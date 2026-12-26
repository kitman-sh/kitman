// #region repository-image
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  sandbox: {
    image: 'ghcr.io/acme/dev@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d',
    platform: 'linux'
  }
})
// #endregion
