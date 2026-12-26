import { site } from '#shared/site'

export default defineEventHandler(event => {
  setHeader(event, 'Content-Type', 'text/plain; charset=utf-8')

  // `/app` alone would also match other addresses that begin with it.
  return [
    'User-agent: *',
    `Disallow: ${site.app}$`,
    `Disallow: ${site.app}/`,
    '',
    `Sitemap: ${site.url}/sitemap.xml`,
    ''
  ].join('\n')
})
