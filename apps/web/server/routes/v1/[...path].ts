import * as RuntimeType from '@kitman/core/runtime-type'
import type { IncomingMessage } from 'node:http'

function requestBodyStream(source: IncomingMessage): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]()

  return new ReadableStream({
    async pull(controller) {
      try {
        const item = await iterator.next()

        if (item.done) {
          controller.close()

          return
        }

        if (RuntimeType.isString(item.value)) controller.enqueue(new TextEncoder().encode(item.value))
        else if (Buffer.isBuffer(item.value)) controller.enqueue(new Uint8Array(item.value))
        else controller.error(new TypeError('Proxy request emitted a non-byte chunk'))
      } catch (error) {
        controller.error(error)
      }
    },
    async cancel() {
      await iterator.return?.()
      source.destroy()
    }
  })
}

export default defineEventHandler(async event => {
  const config = useRuntimeConfig()
  const targetBaseUrl = config.kitmanApiProxyTarget

  if (!targetBaseUrl) {
    return new Response('Kitman API proxy target is not configured', { status: 502 })
  }

  if (event.node === undefined) {
    return new Response('Kitman API proxy requires a Node request event', { status: 500 })
  }

  const path = getRouterParam(event, 'path') ?? ''
  const pathSegments = safeProxyPathSegments(path)

  if (pathSegments === null) {
    return new Response('Invalid API proxy path', { status: 400 })
  }

  const targetUrl = new URL('/v1/', targetBaseUrl)
  targetUrl.pathname = `/${['v1', ...pathSegments.map(segment => encodeURIComponent(segment))].join('/')}`
  const requestUrl = event.node.req.url
  const queryStart = requestUrl?.indexOf('?') ?? -1

  if (queryStart >= 0 && requestUrl !== undefined) {
    targetUrl.search = requestUrl.slice(queryStart)
  }

  const method = event.node.req.method ?? 'GET'
  const body = method === 'GET' || method === 'HEAD' ? undefined : requestBodyStream(event.node.req)

  const init: RequestInit & { duplex?: 'half' } = {
    method,
    headers: proxyHeaders(event.node.req.rawHeaders),
    body,
    duplex: 'half'
  }

  const response = await fetch(targetUrl, init)

  // fetch has decoded the body, so the API's encoding and length no longer describe what is sent on.
  const headers = new Headers(response.headers)
  headers.delete('content-encoding')
  headers.delete('content-length')

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  })
})

function proxyHeaders(rawHeaders: readonly string[]) {
  const headers = new Headers()
  const skipped = new Set(['connection', 'content-length', 'host', 'keep-alive', 'transfer-encoding', 'upgrade'])

  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]
    const value = rawHeaders[index + 1]

    if (name === undefined || value === undefined || skipped.has(name.toLowerCase())) continue
    headers.append(name, value)
  }

  return headers
}

function safeProxyPathSegments(path: string) {
  const segments: string[] = []

  for (const segment of path.split('/')) {
    if (!segment) continue

    try {
      const decodedSegment = decodeURIComponent(segment)

      if (
        decodedSegment === '.' ||
        decodedSegment === '..' ||
        decodedSegment.includes('/') ||
        decodedSegment.includes('\\')
      ) {
        return null
      }

      segments.push(decodedSegment)
    } catch {
      return null
    }
  }

  return segments
}
