/** A guide for the page that shows it. Prerendering puts it in the page, so the browser never asks here. */
export default defineEventHandler(async event => {
  const path = (getRouterParam(event, 'path') ?? '').replace(/^index$/u, '')
  const guide = await readGuide(path)

  if (guide === undefined) throw createError({ statusCode: 404, statusMessage: 'No such page' })

  return await parseGuide(path, guide.markdown, guide.file)
})
