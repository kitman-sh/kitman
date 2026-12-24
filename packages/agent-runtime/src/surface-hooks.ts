import { decodeJsonStringOption, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { refusals } from '@kitman-sh/sdk/repository/evaluate'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { shellOutputTailChars, type OutputSink } from './command'
import { helperScriptPath } from './helper-scripts'
import type { ProfileSurfaceHook } from './repository-profile'
import {
  SurfaceHookFailed,
  SurfaceHookMismatch,
  SurfaceHookOutputInvalid,
  surfaceHookTimeoutVariable,
  type SurfaceHookName
} from './surface-errors'
import { compiled } from './srt-sandbox'
import { tempDirectoryScoped } from './temp-directory'
import { redactedWith } from './verification-executor'

/** What every hook of one Surface runs with. */
export type SurfaceHookContext = {
  readonly surface: string
  readonly checkout: string
  /** A hook's whole environment, without the Secrets only prepare gets. */
  readonly environment: Readonly<Record<string, string | undefined>>
  /** The Secret values that nothing Kitman shows may hold. */
  readonly exposed: readonly string[]
}

const stopGrace = '5 seconds'

/** How long output may still arrive once its process has exited: one it left behind can hold the pipe open. */
const drainGrace = '1 second'

const shownOutputChars = 2_000

const Outcome = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal('returned'), output: Schema.optionalKey(Schema.Unknown) }),
    Schema.Struct({ kind: Schema.Literal('threw'), message: Schema.String }),
    Schema.Struct({ kind: Schema.Literal('unloadable'), message: Schema.String }),
    Schema.Struct({ kind: Schema.Literal('unserializable'), message: Schema.String }),
    Schema.Struct({ kind: Schema.Literal('mismatched') })
  ])
)

const decodeOutcome = Schema.decodeEffect(Outcome)

/** `text` for a person: without Secrets or credentials. */
export const shownText = (context: SurfaceHookContext, text: string) =>
  redactedWith(context.exposed.filter(value => value !== ''))(text)

/**
 * Starts a hook in a process group of its own, which ends with the scope. A module runs in bun through
 * `surface-hook.ts`, which writes what became of it to a file, so what the module prints is only output.
 */
export const startHook = (
  context: SurfaceHookContext,
  name: SurfaceHookName,
  hook: ProfileSurfaceHook,
  options: {
    readonly input?: unknown
    readonly secrets?: Readonly<Record<string, string>>
    readonly onOutput?: OutputSink
  }
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const outcomeFile = path.join(yield* tempDirectoryScoped(fs, { prefix: 'kitman-surface-hook-' }), 'outcome.json')

    const [command, ...args] =
      'module' in hook
        ? ([process.execPath, yield* helperScriptPath('surface-hook.ts'), name, hook.module, outcomeFile] as const)
        : (['sh', '-c', hook.command] as const)

    const handle = yield* spawner.spawn(
      ChildProcess.make(command, args, {
        cwd: path.join(context.checkout, hook.workingDirectory ?? '.'),
        stdin:
          options.input === undefined
            ? 'ignore'
            : Stream.make(new TextEncoder().encode(encodeUnknownJsonStringSync(options.input))),
        extendEnv: false,
        env: {
          ...context.environment,
          ...options.secrets,
          // A compiled Kitman's execPath is the kitman CLI; this makes it run the module as Bun does.
          ...('module' in hook && compiled ? { BUN_BE_BUN: '1' } : undefined)
        },
        forceKillAfter: stopGrace
      })
    )

    let tail = ''
    let printed = ''

    const drain = (stream: typeof handle.stdout, keep: (text: string) => void) => {
      const decoder = new TextDecoder()

      return Stream.runForEach(stream, chunk =>
        Effect.suspend(() => {
          const text = decoder.decode(chunk, { stream: true })

          tail = (tail + text).slice(-shellOutputTailChars)
          keep(text)

          return Effect.ignore(options.onOutput?.(chunk) ?? Effect.void)
        })
      )
    }

    const drained = yield* Effect.forkScoped(
      Effect.all(
        [
          drain(handle.stdout, text => {
            if ('command' in hook && name !== 'up') printed += text
          }),
          drain(handle.stderr, () => {})
        ],
        { concurrency: 2, discard: true }
      )
    )

    const exited = handle.exitCode.pipe(
      Effect.map(code => ({ code: Number(code), reason: `exited with code ${Number(code)}` })),
      Effect.catch(error =>
        Effect.succeed({
          code: undefined,
          reason: `was ended: ${error.cause instanceof Error ? error.cause.message : error.message}`
        })
      )
    )

    return {
      exited,
      /** `exited`, once its last output has arrived. */
      ended: Effect.tap(exited, () => Effect.timeoutOption(Fiber.await(drained), drainGrace)),
      /** What became of the module so far; none for a command, or while the module runs. */
      outcome: fs.readFileString(outcomeFile).pipe(Effect.flatMap(decodeOutcome), Effect.option),
      printed: () => printed,
      output: () => shownText(context, tail).slice(-shownOutputChars)
    }
  })

/** Runs a hook to its end and decodes what it answers with its contract's `output`. */
export const runHook = <Output, Encoded>(
  context: SurfaceHookContext,
  name: SurfaceHookName,
  hook: ProfileSurfaceHook,
  options: {
    readonly input: unknown
    readonly output: Schema.Codec<Output, Encoded>
    readonly secrets?: Readonly<Record<string, string>>
    readonly timeoutMs?: number
  }
) =>
  Effect.gen(function* () {
    const { surface } = context

    const failed = (reason: string, output: string, ran = true) =>
      new SurfaceHookFailed({ surface, hook: name, reason: shownText(context, reason), output, ran })

    const invalid = (issues: readonly string[]) =>
      new SurfaceHookOutputInvalid({ surface, hook: name, issues: issues.map(issue => shownText(context, issue)) })

    const running = yield* startHook(context, name, hook, options).pipe(
      Effect.mapError(error => failed(`it could not start: ${error.message}`, '', false))
    )

    const { timeoutMs } = options

    const ended = yield* timeoutMs === undefined
      ? running.ended
      : running.ended.pipe(
          Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () =>
              Effect.failSync(() =>
                failed(
                  `it did not end within ${timeoutMs} ms, which ${surfaceHookTimeoutVariable} can raise`,
                  running.output()
                )
              )
          })
        )

    let answer: unknown

    if ('module' in hook) {
      const outcome = Option.getOrUndefined(yield* running.outcome)

      if (outcome === undefined) return yield* failed(`it ${ended.reason} before it answered`, running.output())

      if (outcome.kind === 'mismatched')
        return yield* new SurfaceHookMismatch({ surface, hook: name, module: hook.module })

      if (outcome.kind === 'unloadable')
        return yield* failed(`${hook.module} could not be loaded: ${outcome.message}`, running.output(), false)

      if (outcome.kind === 'unserializable')
        return yield* invalid([`what it returned, which JSON cannot hold: ${outcome.message}`])

      if (outcome.kind === 'threw') return yield* failed(`it threw: ${outcome.message}`, running.output())

      answer = outcome.output
    } else {
      if (ended.code !== 0) return yield* failed(`it ${ended.reason}`, running.output())

      const parsed = decodeJsonStringOption(running.printed())

      if (Option.isNone(parsed)) return yield* invalid(['stdout: it is not one JSON value'])

      answer = parsed.value
    }

    return yield* Schema.decodeUnknownEffect(options.output)(answer, { errors: 'all' }).pipe(
      Effect.mapError(error => invalid(refusals(error)))
    )
  }).pipe(Effect.scoped)
