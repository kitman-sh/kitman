import { sitePages } from '#site-build'

export default defineEventHandler(async event => {
  setHeader(event, 'Content-Type', 'application/xml; charset=utf-8')

  return sitemapOf([...sitePages, ...(await guidesInOrder()).map(path => `/docs/${path}`)])
})
