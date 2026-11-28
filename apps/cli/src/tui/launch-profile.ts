import { runCommand } from '@kitman/agent-runtime'
import * as Effect from 'effect/Effect'

/** Whether `command` resolves on the login shell's PATH. */
export function commandAvailable(command: string) {
  return runCommand('sh', ['-lc', 'command -v "$1" >/dev/null 2>&1', 'sh', command]).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false)
  )
}
