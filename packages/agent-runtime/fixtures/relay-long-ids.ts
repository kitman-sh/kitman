import * as BunServices from '@effect/platform-bun/BunServices'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { transcriptRelay } from '../src/transcript-relay'

/**
 * Prints how many bytes of heap a relay holds after reading a session of `ask` calls with very long ids. This runs under
 * Bun, as the Runner does: its cut strings share the memory of the string they came from, and Node's do not.
 */
const lineCount = 48

const idChars = 2 * 1024 ** 2

const heapUsed = () => {
  Bun.gc(true)

  return process.memoryUsage().heapUsed
}

const askCall = (index: number) => ({
  type: 'assistant',
  message: {
    role: 'assistant',
    content: [
      {
        type: 'tool_use',
        id: `${index}-${'x'.repeat(idChars)}`,
        name: 'mcp__kitman__ask',
        input: { prompt: 'Which branch?' }
      }
    ]
  }
})

const heldBytes = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = `${yield* fs.makeTempDirectoryScoped()}/session.jsonl`

  for (let index = 0; index < lineCount; index++)
    yield* fs.writeFileString(path, `${encodeJsonStringSync(askCall(index))}\n`, { flag: 'a' })

  const relay = transcriptRelay({ harness: 'claude', send: () => Effect.void })
  const before = heapUsed()
  yield* relay.read({ kind: 'file', path })

  return heapUsed() - before
}).pipe(Effect.scoped, Effect.provide(BunServices.layer))

process.stdout.write(`${await Effect.runPromise(heldBytes)}\n`)
