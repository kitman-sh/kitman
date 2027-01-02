import * as Data from 'effect/Data'

export const surfaceReadyTimeoutVariable = 'KITMAN_SURFACE_READY_TIMEOUT_MS'

/** How long one call of a `prepare` or `capture` hook may take. */
export const surfaceHookTimeoutVariable = 'KITMAN_SURFACE_HOOK_TIMEOUT_MS'

export type SurfaceHookName = 'up' | 'ready' | 'prepare' | 'capture'

const defineFunctions = {
  up: 'defineUp',
  ready: 'defineReady',
  prepare: 'definePrepare',
  capture: 'defineCapture'
} as const

const withOutput = (message: string, output: string) =>
  output.trim() === '' ? message : `${message}\nIts last output:\n${output.trim()}`

const key = (surface: string, hook: SurfaceHookName) => `surfaces.${surface}.${hook}`

/** `up` threw, exited or could not start before the Surface was up. */
export class SurfaceUpFailed extends Data.TaggedError('SurfaceUpFailed')<{
  readonly surface: string
  readonly reason: string
  readonly output: string
}> {
  override get message() {
    return withOutput(
      `Surface ${this.surface} did not come up: ${this.reason}. Fix ${key(this.surface, 'up')}, which has to keep running until Kitman stops it.`,
      this.output
    )
  }
}

export class SurfaceNotReady extends Data.TaggedError('SurfaceNotReady')<{
  readonly surface: string
  readonly timeoutMs: number
  readonly reason: string
  readonly output: string
}> {
  override get message() {
    return withOutput(
      `Surface ${this.surface} was not ready after ${this.timeoutMs} ms: ${this.reason}. Fix what keeps it from being ready, or set ${surfaceReadyTimeoutVariable} to more milliseconds if it needs longer.`,
      this.output
    )
  }
}

export class SurfacePrepareFailed extends Data.TaggedError('SurfacePrepareFailed')<{
  readonly surface: string
  readonly problems: readonly string[]
}> {
  override get message() {
    return [
      `Surface ${this.surface} could not be prepared. Fix what ${key(this.surface, 'prepare')} reports:`,
      ...this.problems.map(problem => `- ${problem}`)
    ].join('\n')
  }
}

/** A hook could not be loaded, or exited or threw without an answer. */
export class SurfaceHookFailed extends Data.TaggedError('SurfaceHookFailed')<{
  readonly surface: string
  readonly hook: SurfaceHookName
  readonly reason: string
  readonly output: string
  /** False when the hook never ran, so running it again would fail the same way. */
  readonly ran: boolean
}> {
  override get message() {
    return withOutput(`The hook ${key(this.surface, this.hook)} failed: ${this.reason}. Fix the hook.`, this.output)
  }
}

export class SurfaceHookOutputInvalid extends Data.TaggedError('SurfaceHookOutputInvalid')<{
  readonly surface: string
  readonly hook: SurfaceHookName
  readonly issues: readonly string[]
}> {
  override get message() {
    return `The hook ${key(this.surface, this.hook)} answered with output its contract does not allow. Fix ${this.issues.join('; ')}`
  }
}

export class SurfaceHookMismatch extends Data.TaggedError('SurfaceHookMismatch')<{
  readonly surface: string
  readonly hook: SurfaceHookName
  readonly module: string
}> {
  override get message() {
    return `The default export of ${this.module} is not a ${defineFunctions[this.hook]}(…). Export one from @kitman-sh/sdk/surface as its default, or change ${key(this.surface, this.hook)}.`
  }
}

export class SurfaceSecretMissing extends Data.TaggedError('SurfaceSecretMissing')<{
  readonly surface: string
  readonly secrets: readonly string[]
}> {
  override get message() {
    return `No value was given for ${this.secrets.join(', ')}, which ${key(this.surface, 'prepare')} names under secrets. Give each one a value: kitman surface reads them from environment variables of the same names.`
  }
}

export class SurfaceServiceUnavailable extends Data.TaggedError('SurfaceServiceUnavailable')<{
  readonly surface: string
  readonly reason: string
}> {
  override get message() {
    return `Surface ${this.surface} needs a Postgres, which could not start: ${this.reason}. Start Docker on this machine, or remove ${this.surface} from the surfaces of sandbox.services.`
  }
}

export class SurfaceSettingInvalid extends Data.TaggedError('SurfaceSettingInvalid')<{
  readonly setting: string
}> {
  override get message() {
    return `${this.setting} is not a number of milliseconds. Set it to a whole number above 0, or unset it.`
  }
}

/** `up` ended after the Surface was up and before Kitman stopped it. */
export class SurfaceLost extends Data.TaggedError('SurfaceLost')<{
  readonly surface: string
  readonly reason: string
  readonly output: string
}> {
  override get message() {
    return withOutput(
      `Surface ${this.surface} was lost: ${this.reason} while it was in use. Fix what ended it.`,
      this.output
    )
  }
}

/** A capture that asks for what the Surface does not declare. */
export class SurfaceCaptureRefused extends Data.TaggedError('SurfaceCaptureRefused')<{
  readonly surface: string
  readonly reason: string
}> {
  override get message() {
    return `Surface ${this.surface} cannot be captured: ${this.reason}`
  }
}
