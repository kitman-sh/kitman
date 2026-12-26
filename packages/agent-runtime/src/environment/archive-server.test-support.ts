import * as Effect from 'effect/Effect'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a server of the test's own, for the real fetch to download from
import { createServer } from 'node:http'
import { listening, portOf } from '../half-close.test-support'

/** A server on this machine's loopback, in place of the Harnesses' makers. */
export const archiveServer = Effect.gen(function* () {
  const archives = new Map<string, Uint8Array>()
  const downloads: string[] = []
  let down = false

  const server = yield* listening(
    createServer(({ url = '' }, response) => {
      const archive = archives.get(url)
      response.statusCode = down ? 503 : archive === undefined ? 404 : 200

      if (response.statusCode === 200) downloads.push(url)
      response.end(response.statusCode === 200 ? archive : undefined)
    })
  )

  const port = yield* portOf(server)

  return {
    /** Serves `archive` at `path`, and gives its URL. */
    serve: (path: string, archive: Uint8Array) => {
      archives.set(path, archive)

      return `http://127.0.0.1:${port}${path}`
    },
    /** The path of each archive downloaded so far, sorted. */
    downloads: () => downloads.toSorted(),
    goDown: () => void (down = true),
    comeUp: () => void (down = false)
  }
})
