/** Every guide as Markdown, at its address with `.md` after it. */
export default defineEventHandler(async event => {
  const path = /^\/docs(?:\/([^?]+))?\.md(?:\?|$)/u.exec(event.path)

  if (path === null) return
  const guide = await readGuide(path[1] ?? '')

  if (guide === undefined) throw createError({ statusCode: 404, statusMessage: 'No such page' })
  setHeader(event, 'Content-Type', 'text/markdown; charset=utf-8')

  return markdownTwin(guide.markdown)
})
