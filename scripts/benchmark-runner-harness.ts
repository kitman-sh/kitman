import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import { runScript } from './script'

const [file = '', seedMib = '0', everySeconds = '10', sessionId = ''] = process.argv.slice(2)

const filler = 'The benchmark stands in for an agent that waits on its model. '.repeat(64)

const line = (turn: number, text: string) =>
  Effect.map(DateTime.now, now => {
    const timestamp = DateTime.formatIso(now)
    const uuid = `${sessionId}-${turn}`

    const message =
      turn % 2 === 0
        ? {
            role: 'assistant',
            model: 'claude-benchmark',
            content: [{ type: 'text', text }],
            usage: { input_tokens: 0, output_tokens: 0 }
          }
        : { role: 'user', content: [{ type: 'tool_result', tool_use_id: `call-${turn}`, content: text }] }

    return `${JSON.stringify({ type: message.role, sessionId, timestamp, uuid, message })}\n`
  })

runScript(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const seed: string[] = []
    let turn = 0
    let seeded = 0

    yield* fs.makeDirectory(path.dirname(file), { recursive: true })

    while (seeded < Number(seedMib) * 1024 * 1024) {
      const next = yield* line(turn++, filler)

      seed.push(next)
      seeded += next.length
    }

    yield* fs.writeFileString(file, seed.join(''))

    yield* Effect.flatMap(
      Effect.suspend(() => line(turn++, `waiting ${turn}`)),
      next => fs.writeFileString(file, next, { flag: 'a' })
    ).pipe(Effect.repeat(Schedule.spaced(`${Number(everySeconds)} seconds`)))
  })
)
