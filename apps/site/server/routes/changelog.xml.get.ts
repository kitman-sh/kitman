import { releaseFeed } from '#shared/releases'
import { site } from '#shared/site'

/** The changelog as a feed. */
export default defineEventHandler(async event => {
  const { releases } = await readChangelog()
  setHeader(event, 'content-type', 'application/atom+xml; charset=utf-8')

  return releaseFeed(releases, site.url)
})
