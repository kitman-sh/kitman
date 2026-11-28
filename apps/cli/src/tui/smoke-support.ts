import * as BunServices from '@effect/platform-bun/BunServices'
import { runCommand } from '@kitman/agent-runtime'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'

type FrameRenderResult = {
  readonly renderOnce: () => Promise<void>
  readonly captureCharFrame: () => string
}

/** Renders until the frame contains `text`, failing after about five seconds. */
export function waitForFrame(result: FrameRenderResult, text: string) {
  return Effect.gen(function* () {
    let frame = ''

    for (let attempt = 0; attempt < 500; attempt += 1) {
      yield* Effect.promise(() => result.renderOnce())
      frame = result.captureCharFrame()

      if (frame.includes(text)) return frame

      yield* Effect.sleep('10 millis')
    }

    return yield* new TestFailure({ message: `Timed out waiting for frame text: ${text}\nLast frame:\n${frame}` })
  })
}

const cliRoot = new URL('../..', import.meta.url).pathname

/** Runs a TUI smoke script under Bun (the OpenTUI preload path) and returns its stdout; a non-zero exit fails. */
export function runSmoke(script: string) {
  return runCommand('bun', ['--preload', '@opentui/solid/preload', script], {
    cwd: cliRoot,
    timeout: '60 seconds'
  }).pipe(Effect.provide(BunServices.layer))
}
