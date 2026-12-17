import { acceptsGzip } from '@kitman/core/accept-encoding'
import * as RuntimeType from '@kitman/core/runtime-type'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'

const gzipAsync = promisify(gzip)

/** Below this, gzip's framing costs about what it saves. */
const MinCompressedLength = 1_024

/** Gzips server-rendered pages, since nothing in front of the web server compresses; assets are precompressed at build. */
export default defineNitroPlugin(nitroApp => {
  nitroApp.hooks.hook('render:response', async (response, { event }) => {
    if (!RuntimeType.isString(response.body) || response.body.length < MinCompressedLength) return

    // Nuxt's error handler fetches this render and reads it as text before sending it on.
    if (event.context?.nuxt?.['~rendering-error']) return

    if (!acceptsGzip(getRequestHeader(event, 'accept-encoding'))) return

    const vary = response.headers?.vary

    response.body = await gzipAsync(response.body)
    response.headers = {
      ...response.headers,
      'content-encoding': 'gzip',
      vary: vary === undefined ? 'accept-encoding' : `${vary}, accept-encoding`
    }
  })
})
