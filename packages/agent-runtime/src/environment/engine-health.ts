import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import type * as Duration from 'effect/Duration'
import { requestEngine } from './engine-request'

export const EngineHealth = Schema.Struct({ version: Schema.String })

const decodeHealth = Schema.decodeUnknownEffect(Schema.fromJsonString(EngineHealth))

/** What the Engine on `socket` says of itself, or undefined when none answers there. */
export const askEngine = (socket: string) =>
  requestEngine(socket, { method: 'GET', path: '/health' }).pipe(
    Effect.timeout('2 seconds'),
    Effect.flatMap(({ body }) => decodeHealth(body.toString('utf8'))),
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
