import { site } from '#shared/site'

export const sitemapOf = (paths: readonly string[]) =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...paths.map(path => `  <url><loc>${site.url}${path}</loc></url>`),
    '</urlset>',
    ''
  ].join('\n')
