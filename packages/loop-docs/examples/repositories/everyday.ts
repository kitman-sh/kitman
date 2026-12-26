// #region everyday
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  checks: {
    types: 'bun run typecheck',
    test: 'bun run test'
  },
  commands: { setup: 'bun install' },
  surfaces: {
    web: {
      up: { command: 'bun run dev --port $PORT' },
      ports: ['PORT'],
      address: 'http://localhost:$PORT',
      paths: ['src/**']
    }
  },
  constraints: ['rule:protected_paths:db/released/**', 'Add no runtime dependency.'],
  network: ['github.com']
})
// #endregion
