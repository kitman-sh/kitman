/**
 * A guide for the page that shows it. Prerendering puts it in the page, so the browser never asks here, and the server
 * that runs needs no parser.
 */
export default defineEventHandler(async event => {
  if (import.meta.prerender || import.meta.dev) {
    const path = (getRouterParam(event, 'path') ?? '').replace(/^index$/u, '')
    const guide = await readGuide(path)

    if (guide !== undefined) {
      const { parseGuide } = await import('../../docs/parse-guide')

      return await parseGuide(path, guide.markdown, guide.file)
    }
  }

  throw createError({ statusCode: 404, statusMessage: 'No such page' })
})
