import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the answer is a Node stream
import { createWriteStream } from 'node:fs'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's HTTP client has no option for a Unix socket
import { request } from 'node:http'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the answer is a Node stream
import { pipeline } from 'node:stream'

export type EngineRequest = {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  readonly path: string
  readonly body?: {
    readonly type: 'application/json' | 'application/octet-stream'
    readonly content: string | Uint8Array
  }
  /** The most bytes of the answer's body to take, all by default. */
  readonly limit?: number
  /** The file that gets the body of a successful answer, which then has none. */
  readonly into?: string
}

export type EngineAnswer = {
  readonly status: number
  readonly type: string | undefined
  readonly body: Buffer
  /** Whether the body was over the request's `limit`, and `body` is only its start. */
  readonly cut: boolean
}

/** No whole answer came back over the Engine's socket. */
export class EngineConnectionFailed extends Data.TaggedError('EngineConnectionFailed')<{ readonly message: string }> {}

export const isSuccess = (status: number) => status >= 200 && status < 300

/** One request to the Engine on `socket`. An answer of any status is a success. */
export const requestEngine = (socket: string, { method, path, body, limit = Infinity, into }: EngineRequest) =>
  Effect.callback<EngineAnswer, EngineConnectionFailed>((resume, signal) => {
    const fail = ({ message }: Error) => resume(Effect.fail(new EngineConnectionFailed({ message })))
    const headers = body === undefined ? {} : { 'content-type': body.type }

    const sent = request({ socketPath: socket, method, path, headers, signal }, response => {
      const status = response.statusCode ?? 0
      const chunks: Buffer[] = []
      let taken = 0

      const answer = (cut: boolean) =>
        resume(
          Effect.succeed({
            status,
            type: response.headers['content-type'],
            body: Buffer.concat(chunks),
            cut
          })
        )

      if (into !== undefined && isSuccess(status)) {
        pipeline(response, createWriteStream(into, { mode: 0o600 }), error => (error ? fail(error) : answer(false)))

        return
      }

      response.on('data', (chunk: Buffer) => {
        const room = limit - taken
        chunks.push(chunk.subarray(0, room))
        taken += chunk.byteLength

        if (chunk.byteLength <= room) return
        answer(true)
        response.destroy()
      })
      response.on('error', fail)
      response.on('end', () => {
        if (response.complete) answer(false)
      })
      response.on('close', () => fail(new Error('the connection closed before the answer ended')))
    })

    sent.on('error', fail)
    sent.end(body?.content)
  })
