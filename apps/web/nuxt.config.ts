import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as RuntimeType from '@kitman/core/runtime-type'
import { parseFrontmatter } from 'comark'
import { useNuxt } from 'nuxt/kit'
import { verifyBrowserImportBoundary } from './browser-import-boundary'

// Keep this check on the build/typecheck path instead of relying on a warmed client navigation.
verifyBrowserImportBoundary()

// https://nuxt.com/docs/api/configuration/nuxt-config
const smokeMode = process.env.KITMAN_WEB_SMOKE === '1'

const localhostProxyMode = process.env.KITMAN_WEB_URL?.startsWith('http://localhost:') === true

export default defineNuxtConfig({
  modules: ['@nuxt/ui', '@vueuse/nuxt', '@peterbud/nuxt-query', '@vue-dnd-kit/nuxt'],

  devtools: {
    enabled: false
  },

  // The brand's components go by their own names, wherever they are.
  components: [
    '~/components',
    { path: fileURLToPath(new URL('../../packages/brand/components', import.meta.url)), pathPrefix: false }
  ],

  fonts: {
    families: [
      { name: 'Gabarito', weights: ['400 900'], styles: ['normal'], subsets: ['latin', 'latin-ext'], global: true },
      {
        name: 'Public Sans',
        weights: ['400 800'],
        styles: ['normal', 'italic'],
        subsets: ['latin', 'latin-ext'],
        global: true
      },
      {
        name: 'JetBrains Mono',
        weights: ['400 700'],
        styles: ['normal'],
        subsets: ['latin', 'latin-ext'],
        global: true
      }
    ]
  },

  css: [
    '@kitman/brand/colors.css',
    '@kitman/brand/dog.css',
    '~/assets/css/main.css',
    '~/assets/css/routes/resources.css',
    '~/assets/css/routes/records.css',
    '~/assets/css/routes/decisions.css',
    '~/assets/css/routes/knowledge.css',
    '~/assets/css/routes/marketplace.css',
    '~/assets/css/routes/inbox.css',
    '~/assets/css/routes/runs.css',
    '~/assets/css/routes/work.css',
    '~/assets/css/routes/plan.css'
  ],

  app: {
    head: {
      meta: [
        {
          name: 'description',
          content: 'The live workbench for human-agent software teams.'
        }
      ]
    }
  },

  runtimeConfig: {
    // Where server rendering reaches the API: the in-cluster Service, so a page's API calls skip the public ingress.
    kitmanApiServerUrl: process.env.NUXT_KITMAN_API_SERVER_URL || '',
    kitmanApiProxyTarget: process.env.NUXT_KITMAN_API_PROXY_TARGET || process.env.KITMAN_API_PROXY_TARGET || '',
    public: {
      kitmanApiBaseUrl: process.env.NUXT_PUBLIC_KITMAN_API_BASE_URL || 'http://localhost:3000',
      kitmanDefaultWorkspaceId: process.env.NUXT_PUBLIC_KITMAN_DEFAULT_WORKSPACE_ID || '',
      kitmanLiveEnabled: process.env.NUXT_PUBLIC_KITMAN_LIVE_ENABLED !== 'false',
      kitmanLiveWebProjectionEnabled:
        process.env.NUXT_PUBLIC_KITMAN_LIVE_WEB_PROJECTION_ENABLED !== 'false' &&
        process.env.NUXT_PUBLIC_KITMAN_LIVE_ENABLED !== 'false',
      kitmanWebName: 'Kitman'
    }
  },

  routeRules: {
    '/**': {
      headers: {
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
      }
    }
  },

  compatibilityDate: '2024-07-11',

  hooks: {
    'build:done': () => {
      const result = verifyBrowserImportBoundary(undefined, {
        buildDir: useNuxt().options.buildDir,
        inspectClientGraph: process.env.NODE_ENV !== 'development'
      })

      console.info(`[browser-import-boundary] ${result.message}`)
    }
  },

  // Precompressed gzip and brotli copies of the client assets, served by Accept-Encoding; nothing in front compresses them.
  nitro: {
    compressPublicAssets: true,
    // The server runs on Bun, and Kitman's Compression module uses its zstd.
    typescript: { tsConfig: { compilerOptions: { types: ['bun-types'] } } }
  },
  vite: {
    plugins: [
      {
        name: 'kitman-guide-meta',
        enforce: 'pre',
        load(id) {
          if (!id.endsWith('.md?guide-meta')) return null
          const filePath = id.slice(0, -'?guide-meta'.length)
          this.addWatchFile(filePath)
          const { data } = parseFrontmatter(readFileSync(filePath, 'utf8'))

          return `export default ${JSON.stringify({
            title: RuntimeType.isString(data.title) ? data.title : undefined,
            description: RuntimeType.isString(data.description) ? data.description : ''
          })}`
        }
      }
    ],
    server:
      smokeMode || localhostProxyMode
        ? {
            hmr: false
          }
        : undefined,
    build: {
      rolldownOptions: {
        checks: {
          // Nuxt's virtual/import-protection plugins are expected to dominate this application build.
          pluginTimings: false
        },
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'contract-validation',
                test: /[\\/]typebox(?:@[^\\/]*)?[\\/]/,
                priority: 20
              },
              {
                name: 'prosemirror',
                test: /[\\/]prosemirror-[^\\/]+[\\/]/,
                priority: 20
              }
            ]
          }
        },
        onLog(level, log, handler) {
          const isVueUseAnnotation =
            log.code === 'INVALID_ANNOTATION' &&
            (log.id?.includes('/@vueuse+core@') === true || log.id?.includes('/@vueuse/core/') === true)

          if (!isVueUseAnnotation) handler(level, log)
        }
      }
    },
    optimizeDeps: {
      include: []
    }
  },

  nuxtQuery: {
    autoImports: ['useQuery', 'useMutation', 'useQueryClient'],
    devtools: process.env.NODE_ENV === 'development' && !smokeMode,
    queryClientOptions: {
      defaultOptions: {
        queries: {
          staleTime: 15_000,
          // gcTime is left unset: its default is 5 minutes in the browser and Infinity on the server, where a set
          // one would keep each SSR request's cache in memory for that long.
          refetchOnWindowFocus: false,
          retry: 1
        }
      }
    }
  }
})
