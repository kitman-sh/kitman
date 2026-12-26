import { movedGuides } from '@kitman/core/plain-guide'
import { fileURLToPath } from 'node:url'
import { appPages, site } from './shared/site'
import { selfHostFolder } from './self-host'
import { sitePages } from './site-pages'

const toApp = Object.fromEntries(
  appPages.flatMap(page => [
    [`/${page}`, { redirect: `${site.app}/${page}` }],
    [`/${page}/**`, { redirect: `${site.app}/${page}/**` }]
  ])
)

/** What is not the site's to build, by the first part of its path. */
const elsewhere = new Set<string>([site.app.slice(1), ...appPages])

const toGuides = Object.fromEntries(
  [...movedGuides].map(([from, to]) => [`/docs/${from}`, { redirect: { to: `/docs/${to}`, statusCode: 301 } }] as const)
)

// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  modules: ['@nuxt/fonts'],

  devtools: {
    enabled: false
  },

  // Components go by their own names, wherever they are.
  components: [
    { path: '~/components', pathPrefix: false },
    { path: fileURLToPath(new URL('../../packages/brand/components', import.meta.url)), pathPrefix: false }
  ],

  css: ['@kitman/brand/colors.css', '~/assets/css/main.css', '@kitman/brand/dog.css'],

  fonts: {
    // The typefaces are named in the brand's CSS variables. Read there, each also gets a fallback of the same size, so
    // nothing moves when it arrives.
    processCSSVariables: true,
    families: [
      { name: 'Gabarito', weights: ['400 900'], styles: ['normal'], subsets: ['latin'], preload: true },
      { name: 'Public Sans', weights: ['400 800'], styles: ['normal'], subsets: ['latin'], preload: true },
      { name: 'JetBrains Mono', weights: ['400 700'], styles: ['normal'], subsets: ['latin'], preload: false }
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
    // Served as it is in the repository: `curl -fsSLO https://kitman.sh/compose.yml`.
    publicAssets: [{ baseURL: '/', dir: fileURLToPath(selfHostFolder), maxAge: 0 }],
    prerender: {
      crawlLinks: true,
      failOnError: true,
      routes: ['/', '/404.html', '/sitemap.xml', '/robots.txt', '/llms.txt', '/llms-full.txt'],
      // The app is another service on the same domain.
      // Its old addresses too: as a file, a redirect would lose the query.
      ignore: [path => elsewhere.has(path.split(/[/?#]/u)[1] ?? '')]
    },
    // The app, the CLI and MCP read the same guides.
    serverAssets: [{ baseName: 'docs', dir: '../../web/content/docs' }],
    virtual: {
      '#site-build': `export const sitePages = ${JSON.stringify(sitePages)}
export const ogFonts = ${JSON.stringify(fileURLToPath(new URL('./server/og', import.meta.url)))}`
    }
  },

  // The first paint waits for no stylesheet.
  features: { inlineStyles: true },

  experimental: {
    // The 404 page is a whole page in its file, for a visitor without JavaScript too.
    prerenderErrorPages: true,
    defaults: {
      // A guide's sidebar links every other guide: fetching each one in view costs a phone more than the guide itself.
      nuxtLink: { prefetchOn: { visibility: false, interaction: true } }
    }
  },

  routeRules: {
    '/**': {
      headers: {
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
        // The rest of the policy is in each page, by the hashes of its scripts: server/plugins/content-security-policy.ts.
        'Content-Security-Policy': "frame-ancestors 'none'",
        // A page names the hashed files of its own build, so a browser asks for it again each time. Unchanged, it is a 304.
        // A proxy may answer for a minute, so a crowd on one page reaches the server once.
        'Cache-Control': 'public, max-age=0, s-maxage=60, must-revalidate'
      }
    },
    '/og/**': { headers: { 'Cache-Control': 'public, max-age=86400' } },
    // Where these pages were before the site: links in old messages, pull requests and the CLI still work.
    '/knowledge/docs/**': { redirect: { to: '/docs/**', statusCode: 301 } },
    ...toGuides,
    ...toApp
  },

  compatibilityDate: '2026-12-01'
})
