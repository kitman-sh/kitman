import { fileURLToPath } from 'node:url'
import { defineVitestProject } from '@nuxt/test-utils/config'
import { defineConfig } from 'vitest/config'

const mounted = '**/*.nuxt.test.ts'

const root = fileURLToPath(new URL('./', import.meta.url))

export default defineConfig({
  test: {
    projects: [
      {
        resolve: {
          alias: [
            {
              find: /^~~\//,
              replacement: root
            }
          ]
        },
        // In a process each, these files spend more time on starting than on their tests.
        test: { name: 'unit', exclude: ['**/node_modules/**', mounted], isolate: false, unstubGlobals: true }
      },
      // The Nuxt app is here, wherever vitest runs from.
      await defineVitestProject({
        test: {
          name: 'mounted',
          include: [mounted],
          // Starting the Nuxt environment for a file takes longer than 10 s on a loaded Runner, and its first mount longer than 5 s.
          hookTimeout: 60_000,
          testTimeout: 30_000,
          setupFiles: ['./test/mounted-setup.ts'],
          environment: 'nuxt',
          environmentOptions: { nuxt: { rootDir: root } }
        }
      })
    ]
  }
})
