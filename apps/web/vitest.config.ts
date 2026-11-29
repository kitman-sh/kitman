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
        test: { name: 'unit', exclude: ['**/node_modules/**', mounted] }
      },
      // The Nuxt app is here, wherever vitest runs from.
      await defineVitestProject({
        test: {
          name: 'mounted',
          include: [mounted],
          setupFiles: ['./test/mounted-setup.ts'],
          environment: 'nuxt',
          environmentOptions: { nuxt: { rootDir: root } }
        }
      })
    ]
  }
})
