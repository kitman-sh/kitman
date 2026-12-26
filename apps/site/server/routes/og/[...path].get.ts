import { ogFonts } from '#site-build'

/**
 * A page's share image, `/og/<path>.png`, and the home page's `/og/home.png`. The build draws them all from the pages'
 * titles; a running server has only the files.
 */
export default defineEventHandler(async event => {
  if (import.meta.prerender) {
    const name = (getRouterParam(event, 'path') ?? '').replace(/\.png$/u, '')
    const path = name === 'home' ? '/' : `/${name}`
    const { drawShareImage } = await import('../../og/draw')
    setHeader(event, 'Content-Type', 'image/png')

    return drawShareImage({ path, ...(await headOf(event, path)) }, ogFonts)
  }

  throw createError({ statusCode: 404, statusMessage: 'No such image' })
})
