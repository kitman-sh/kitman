import { fileURLToPath } from 'node:url'
import { appPages, site } from './shared/site'

const toApp = Object.fromEntries(
  appPages.flatMap(page => [
    [`/${page}`, { redirect: `${site.app}/${page}` }],
    [`/${page}/**`, { redirect: `${site.app}/${page}/**` }]
  ])
)

// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  modules: ['@nuxt/fonts'],

  devtools: {
    enabled: false
  },

  // The 404 page is a whole page in its file, for a visitor without JavaScript too.
  experimental: {
    prerenderErrorPages: true
  },

  // Components go by their own names, wherever they are.
  components: [
    { path: '~/components', pathPrefix: false },
    { path: fileURLToPath(new URL('../../packages/brand/components', import.meta.url)), pathPrefix: false }
  ],

  css: ['@kitman/brand/colors.css', '~/assets/css/main.css', '@kitman/brand/dog.css'],

  fonts: {
    families: [
      { name: 'Gabarito', weights: ['400 900'], styles: ['normal'], subsets: ['latin'], preload: true, global: true },
      {
        name: 'Public Sans',
        weights: ['400 800'],
        styles: ['normal'],
        subsets: ['latin'],
        preload: true,
        global: true
      },
      { name: 'JetBrains Mono', weights: ['400 700'], styles: ['normal'], subsets: ['latin'], global: true }
    ]
  },

  app: {
    head: {
      htmlAttrs: { lang: 'en' },
      link: [
        { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' },
        { rel: 'icon', href: '/favicon.ico', sizes: '32x32' },
        { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' }
      ],
      meta: [{ name: 'theme-color', content: '#92f1cf' }]
    }
  },

  // Every page is a file: the server answers with it, and has nothing to compute.
  nitro: {
    compressPublicAssets: true,
    prerender: {
      crawlLinks: true,
      failOnError: true,
      routes: ['/', '/404.html', '/sitemap.xml', '/robots.txt', '/llms.txt', '/llms-full.txt'],
      // The app is another service on the same domain.
      ignore: [path => path === site.app || path.startsWith(`${site.app}/`)]
    },
    // The app, the CLI and MCP read the same guides.
    serverAssets: [{ baseName: 'docs', dir: '../../web/content/docs' }]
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
    },
    // Where these pages were before the site: links in old messages, pull requests and the CLI still work.
    '/knowledge/docs/**': { redirect: { to: '/docs/**', statusCode: 301 } },
    ...toApp
  },

  compatibilityDate: '2026-12-01'
})
