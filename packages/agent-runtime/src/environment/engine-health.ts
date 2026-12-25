import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import type * as Duration from 'effect/Duration'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's HTTP client has no option for a Unix socket
import { request } from 'node:http'

const EngineHealth = Schema.Struct({ version: Schema.String })

const decodeHealth = Schema.decodeUnknownEffect(Schema.fromJsonString(EngineHealth))

/** What the Engine on `socket` says of itself, or undefined when none answers there. */
export const askEngine = (socket: string) =>
  Effect.callback<string, Error>((resume, signal) => {
    const sent = request({ socketPath: socket, path: '/health', signal }, response => {
      const chunks: Buffer[] = []

      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('error', error => resume(Effect.fail(error)))
      response.on('end', () => resume(Effect.succeed(Buffer.concat(chunks).toString('utf8'))))
    })

    sent.on('error', error => resume(Effect.fail(error)))
    sent.end()
  }).pipe(
    Effect.timeout('2 seconds'),
    Effect.flatMap(decodeHealth),
    Effect.orElseSucceed(() => undefined)
  )

/** Whether the Engine on `socket` answers as `version` within `within`. */
export const engineAnswers = (socket: string, version: string, within: Duration.Input) =>
  askEngine(socket).pipe(
    Effect.filterOrFail(health => health?.version === version),
    Effect.retry(Schedule.spaced('100 millis')),
    Effect.as(true),
    Effect.timeoutOrElse({ duration: within, orElse: () => Effect.succeed(false) })
  )
