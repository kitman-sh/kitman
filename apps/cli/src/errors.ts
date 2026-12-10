import * as Data from 'effect/Data'

/** A user-facing CLI failure; its message is what the user sees, and `status` what Kitman answered, when it did. */
export class CliError extends Data.TaggedError('CliError')<{
  readonly message: string
  readonly status?: number
  readonly cause?: unknown
  /** What `--json` prints of the failure besides its message. */
  readonly details?: unknown
}> {}
