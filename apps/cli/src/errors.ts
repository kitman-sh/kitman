import * as Data from 'effect/Data'
import * as Runtime from 'effect/Runtime'

/** A user-facing CLI failure; its message is what the user sees, and `status` what Kitman answered, when it did. */
export class CliError extends Data.TaggedError('CliError')<{
  readonly message: string
  readonly status?: number
  readonly cause?: unknown
  /** What `--json` prints of the failure besides its message. */
  readonly details?: unknown
}> {}

/** A command Kitman ran for the user exited with `code`: Kitman exits with it too, and says nothing of its own. */
export class CommandExited extends Data.TaggedError('CommandExited')<{ readonly code: number }> {
  override readonly [Runtime.errorExitCode] = this.code
  override readonly [Runtime.errorReported] = false

  override get message() {
    return `The command exited with code ${this.code}`
  }
}
