import { captureVariants } from '@kitman-sh/sdk/loop/internal'
import {
  SurfaceCaptureOutput,
  SurfacePrepareOutput,
  SurfaceReadyOutput,
  type SurfaceCaptures,
  type SurfaceCaptureTargets,
  type SurfaceProblemKind,
  type SurfaceUpInput
} from '@kitman-sh/sdk/surface'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Equal from 'effect/Equal'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import type { ChildProcessSpawner } from 'effect/process'
import { connect, createServer } from 'node:net'
import type { StartCheckPostgres } from './check-postgres'
import { checkPostgresUrl } from './check-postgres-container'
import type { OutputSink } from './command'
import type { ProfileSurface } from './repository-profile'
import {
  SurfaceCaptureRefused,
  SurfaceHookMismatch,
  surfaceHookTimeoutVariable,
  SurfaceLost,
  SurfaceNotReady,
  SurfacePrepareFailed,
  surfaceReadyTimeoutVariable,
  SurfaceSecretMissing,
  SurfaceServiceUnavailable,
  SurfaceSettingInvalid,
  SurfaceUpFailed
} from './surface-errors'
import { runHook, shownText, startHook, type SurfaceHookContext } from './surface-hooks'
import { tempDirectoryScoped } from './temp-directory'
import { hostCheckEnvironment } from './verification-executor'

const defaultReadyTimeoutMs = 120_000

const defaultHookTimeoutMs = 600_000

const timeoutSetting = (setting: string, defaultMs: number) =>
  Config.Int(setting).pipe(
    Config.withDefault(defaultMs),
    Effect.filterOrFail(ms => ms > 0),
    Effect.mapError(() => new SurfaceSettingInvalid({ setting }))
  )

const readyTimeout = timeoutSetting(surfaceReadyTimeoutVariable, defaultReadyTimeoutMs)

const hookTimeout = timeoutSetting(surfaceHookTimeoutVariable, defaultHookTimeoutMs)

const readyInterval = '250 millis'

const upReturnedInterval = '50 millis'

const decodeAddress = Schema.decodeUnknownEffect(Schema.Struct({ port: Schema.Int }))

const freePort = Effect.scoped(
  Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>, Error>(resume => {
      const server = createServer()

      server.once('listening', () => resume(Effect.succeed(server)))
      server.once('error', error => resume(Effect.fail(error)))
      server.listen(0, '127.0.0.1')
    }),
    server => Effect.callback<void>(resume => void server.close(() => resume(Effect.void)))
  ).pipe(Effect.flatMap(server => decodeAddress(server.address())))
).pipe(
  Effect.map(({ port }) => port),
  Effect.orDie
)

/** The ports this process's Surfaces hold, as a port is free again until the software listens on it. */
const heldPorts = new Set<number>()

const holdPort: Effect.Effect<number> = Effect.flatMap(freePort, port =>
  Effect.suspend(() => {
    if (heldPorts.has(port)) return holdPort

    heldPorts.add(port)

    return Effect.succeed(port)
  })
)

const allocatedPort = Effect.acquireRelease(holdPort, port => Effect.sync(() => heldPorts.delete(port)))

const accepts = (port: number, host: string) =>
  Effect.callback<boolean>(resume => {
    const socket = connect({ port, host })

    const answer = (accepted: boolean) => {
      socket.destroy()
      resume(Effect.succeed(accepted))
    }

    socket.once('connect', () => answer(true))
    socket.once('error', () => answer(false))

    return Effect.sync(() => socket.destroy())
  })

/** Whether something accepts connections on `port` of this machine; a dev server may listen on `::1` alone. */
const isAccepting = (port: number) =>
  Effect.map(Effect.all([accepts(port, '127.0.0.1'), accepts(port, '::1')], { concurrency: 2 }), answers =>
    answers.includes(true)
  )

/** `address` with each `$NAME` or `${NAME}` that `values` holds filled in. */
const filledIn = (address: string, values: Readonly<Record<string, string>>) =>
  address.replaceAll(
    /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/gu,
    (written, braced: string | undefined, bare: string | undefined) => values[braced ?? bare ?? ''] ?? written
  )

/** The environment of the services the sandbox gives the Surface, stopped with the scope. */
const startedServices = (surface: ProfileSurface, id: string, postgres: StartCheckPostgres | undefined) =>
  Effect.gen(function* () {
    if (!surface.postgres) return {}

    if (postgres === undefined)
      return yield* new SurfaceServiceUnavailable({
        surface: surface.name,
        reason: 'nothing here can start one'
      })

    const started = yield* postgres(id).pipe(
      Effect.mapError(error => new SurfaceServiceUnavailable({ surface: surface.name, reason: error.reason }))
    )

    return { POSTGRES_URL: checkPostgresUrl(started, '127.0.0.1', started.hostPort) }
  })

/** A Surface at an address, as its capture hook needs it, whether Kitman brought it up or it was up already. */
export type SurfaceAt = {
  readonly surface: ProfileSurface
  readonly checkout: string
  readonly address: string
  readonly stateDir: string
  /** What Kitman adds to the environment of the Surface's hooks and of what runs against it. */
  readonly variables: Readonly<Record<string, string>>
  /** The Secret values nothing Kitman shows of a hook may hold. */
  readonly exposed?: readonly string[]
  /** Fails once the Surface is no longer up. */
  readonly lost?: Effect.Effect<never, SurfaceLost>
}

/** What a process that uses the Surface runs with: the host's environment without the Secrets only prepare gets. */
export const surfaceEnvironment = ({ surface, variables }: Pick<SurfaceAt, 'surface' | 'variables'>) => ({
  ...Object.fromEntries(Object.entries(hostCheckEnvironment()).filter(([name]) => !surface.secrets.includes(name))),
  ...variables
})

const contextOf = (at: Omit<SurfaceAt, 'address' | 'stateDir' | 'lost'>): SurfaceHookContext => ({
  surface: at.surface.name,
  checkout: at.checkout,
  environment: surfaceEnvironment(at),
  exposed: at.exposed ?? []
})

/**
 * Brings `surface` up from `checkout` for the scope: its ports, its state directory and services, then `up` in a
 * process group of its own, `ready` and `prepare`. However the scope ends, the group is killed, then the services stop
 * and the state directory is removed. `secrets` holds the values prepare names.
 */
export const bringUpSurface = (input: {
  readonly surface: ProfileSurface
  readonly checkout: string
  readonly secrets: Readonly<Record<string, string>>
  readonly postgres?: StartCheckPostgres | undefined
  /** The directory its state directory is made in; this machine's temporary directory by default. */
  readonly stateRoot?: string | undefined
  /** Added to the environment of its hooks. */
  readonly environment?: Readonly<Record<string, string>>
  readonly onUpOutput?: OutputSink
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { surface, checkout } = input
    const { name } = surface
    const unset = surface.secrets.filter(secret => input.secrets[secret] === undefined)

    if (unset.length > 0) return yield* new SurfaceSecretMissing({ surface: name, secrets: unset })

    const timeoutMs = yield* readyTimeout
    const hookTimeoutMs = yield* hookTimeout
    const secrets = Object.fromEntries(surface.secrets.map(secret => [secret, input.secrets[secret] ?? '']))
    const exposed = Object.values(secrets)

    const ports = Object.fromEntries(
      yield* Effect.forEach(surface.ports, port => Effect.map(allocatedPort, allocated => [port, allocated] as const))
    )

    const stateDir = yield* tempDirectoryScoped(fs, {
      prefix: 'kitman-surface-',
      ...(input.stateRoot === undefined ? undefined : { directory: input.stateRoot })
    })

    const portVariables = Object.fromEntries(Object.entries(ports).map(([port, number]) => [port, String(number)]))
    const address = filledIn(surface.address, { ...portVariables, KITMAN_SURFACE_STATE: stateDir })
    const services = yield* startedServices(surface, path.basename(stateDir), input.postgres)

    const variables = {
      ...input.environment,
      ...services,
      ...portVariables,
      KITMAN_SURFACE_ADDRESS: address,
      KITMAN_SURFACE_STATE: stateDir
    }

    const context = contextOf({ surface, checkout, variables, exposed })
    const place = { address, stateDir }

    const upFailed = (reason: string, output: string) =>
      new SurfaceUpFailed({ surface: name, reason: shownText(context, reason), output })

    const isModule = 'module' in surface.up

    const up = yield* startHook(context, 'up', surface.up, {
      ...(isModule ? { input: { ...place, ports } satisfies SurfaceUpInput } : undefined),
      ...(input.onUpOutput === undefined ? undefined : { onOutput: input.onUpOutput })
    }).pipe(Effect.mapError(error => upFailed(`up could not start: ${error.message}`, '')))

    const endedBefore = (stage: string) =>
      Effect.gen(function* () {
        const { reason } = yield* up.ended
        const outcome = yield* up.outcome

        if (Option.isSome(outcome) && 'module' in surface.up) {
          const { value } = outcome

          if (value.kind === 'mismatched')
            return yield* new SurfaceHookMismatch({ surface: name, hook: 'up', module: surface.up.module })

          if (value.kind === 'unloadable')
            return yield* upFailed(`${surface.up.module} could not be loaded: ${value.message}`, up.output())

          if (value.kind === 'threw') return yield* upFailed(`up threw: ${value.message}`, up.output())
        }

        return yield* upFailed(`up ${reason} before ${stage}`, up.output())
      })

    /** Runs `use` until `up` exits: what `up` leaves behind can still answer, and does not make the Surface up. */
    const whileUpRuns = <A, E, R>(use: Effect.Effect<A, E, R>, stage: string) =>
      Effect.raceFirst(Effect.asSome(use), Effect.as(up.exited, Option.none<A>())).pipe(
        Effect.flatMap(Option.match({ onNone: () => endedBefore(stage), onSome: Effect.succeed }))
      )

    const upReturned = Effect.map(
      up.outcome,
      Option.exists(outcome => outcome.kind === 'returned')
    )

    let waitingFor = 'up has not returned'

    const { ready } = surface

    const askReady =
      ready === undefined
        ? Effect.map(
            Effect.filter(Object.entries(ports), ([, port]) => Effect.map(isAccepting(port), accepting => !accepting)),
            (closed): SurfaceReadyOutput =>
              closed.length === 0
                ? { ready: true }
                : {
                    ready: false,
                    reason: `nothing accepts connections on ${closed.map(([port, number]) => `$${port} (${number})`).join(', ')}`
                  }
          )
        : runHook(context, 'ready', ready, { input: place, output: SurfaceReadyOutput }).pipe(
            // A hook that throws because nothing answers yet says "not ready".
            Effect.catchTag('SurfaceHookFailed', error =>
              error.ran
                ? Effect.succeed<SurfaceReadyOutput>({ ready: false, reason: `its ready hook failed: ${error.reason}` })
                : Effect.fail(error)
            )
          )

    const untilReady = Effect.gen(function* () {
      if (isModule) while (!(yield* upReturned)) yield* Effect.sleep(upReturnedInterval)

      waitingFor = 'its ready hook has not answered'

      for (;;) {
        const answer = yield* askReady

        if (answer.ready) return

        waitingFor = answer.reason
        yield* Effect.sleep(readyInterval)
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.failSync(
            () =>
              new SurfaceNotReady({
                surface: name,
                timeoutMs,
                reason: shownText(context, waitingFor),
                output: up.output()
              })
          )
      })
    )

    yield* whileUpRuns(untilReady, 'it was ready')

    const { prepare } = surface

    if (prepare !== undefined) {
      const { problems } = yield* whileUpRuns(
        runHook(context, 'prepare', prepare, {
          input: place,
          output: SurfacePrepareOutput,
          secrets,
          timeoutMs: hookTimeoutMs
        }),
        'prepare had finished'
      )

      if (problems.length > 0)
        return yield* new SurfacePrepareFailed({
          surface: name,
          problems: problems.map(problem => shownText(context, problem.message))
        })
    }

    const lost = Effect.flatMap(up.ended, ({ reason }) =>
      Effect.fail(new SurfaceLost({ surface: name, reason: `up ${reason}`, output: up.output() }))
    )

    return { surface, checkout, ...place, ports, variables, exposed, lost }
  })

export type RunningSurface = Effect.Success<ReturnType<typeof bringUpSurface>>

/** Runs `use` while the Surface is up; it is interrupted, failing with `SurfaceLost`, once the Surface is not. */
export const whileUp = <A, E, R>(running: Pick<SurfaceAt, 'lost'>, use: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(use, running.lost ?? Effect.never)

type Captures = SurfaceCaptures['captures']

type Problems = SurfaceCaptures['problems']

/** The Surface's capture hook and the variants it is run for: those named, else every one declared, or `default`. */
export const captureCalls = (surface: ProfileSurface, names: readonly string[] | undefined) =>
  Effect.gen(function* () {
    const { capture } = surface

    const asked = captureVariants(
      { name: surface.name, hasCapture: capture !== undefined, variants: Object.keys(surface.variants) },
      names
    )

    if ('refused' in asked || capture === undefined)
      return yield* new SurfaceCaptureRefused({
        surface: surface.name,
        reason: 'refused' in asked ? asked.refused : 'it declares no capture hook.'
      })

    return { capture, variants: asked.variants.map(name => ({ name, variant: surface.variants[name] ?? {} })) }
  })

/** The real path of the file a hook wrote at `file` in `outDir`, or why it is not one. */
const capturedFile = (outDir: string, file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.realPath(outDir)
    const written = path.resolve(outDir, file)

    const isWithin = (from: string, to: string) => {
      const relative = path.relative(from, to)

      return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    }

    if (!isWithin(outDir, written) && !isWithin(root, written))
      return yield* Effect.fail(`its file ${file} is outside outDir`)

    const real = yield* fs.realPath(written).pipe(Effect.mapError(() => `its file ${file} does not exist`))

    if (!isWithin(root, real)) return yield* Effect.fail(`its file ${file} is outside outDir`)

    if ((yield* fs.stat(real)).type !== 'File') return yield* Effect.fail(`its file ${file} is not a file`)

    return real
  }).pipe(Effect.mapError(error => (Predicate.isString(error) ? error : error.message)))

/** One call's captures and problems, bound to the variant it was made for and to the targets it was given. */
const boundCaptures = (
  call: {
    readonly name: string
    readonly variant: Schema.JsonObject
    readonly outDir: string
    readonly targets: SurfaceCaptureTargets
  },
  output: SurfaceCaptureOutput
) =>
  Effect.gen(function* () {
    const requested = new Set(call.targets.map(target => target.id))
    const results = new Map<string, Captures[number]>()
    const refused = new Set<string>()
    const problems: Problems[number][] = output.problems.map(problem => ({ ...problem, variant: call.name }))

    const refuse = (target: string, message: string) => {
      refused.add(target)
      problems.push({ target, variant: call.name, kind: 'tool_failed', message })
    }

    for (const { variant, ...capture } of output.captures) {
      const { target } = capture

      if (!requested.has(target)) refuse(target, `capture returned ${target}, which was not asked for`)
      else if (!Equal.equals(variant, call.variant))
        refuse(target, `capture returned ${target} for a variant other than the one it was given`)
      else if (results.has(target)) refuse(target, `capture returned ${target} more than once; the first is kept`)
      else if (capture.status === 'missing') results.set(target, { ...capture, variant: call.name })
      else {
        const file = yield* Effect.result(capturedFile(call.outDir, capture.file))

        if (Result.isSuccess(file)) results.set(target, { ...capture, file: file.success, variant: call.name })
        else {
          refuse(target, `capture of ${target} was dropped: ${file.failure}`)
          results.set(target, { target, variant: call.name, status: 'missing', cause: 'tool_failed' })
        }
      }
    }

    const captures = call.targets.map(({ id }): Captures[number] => {
      const result = results.get(id)

      if (result !== undefined) return result

      if (!refused.has(id))
        problems.push({
          target: id,
          variant: call.name,
          kind: 'tool_failed',
          message: `capture returned nothing for ${id}`
        })

      return { target: id, variant: call.name, status: 'missing', cause: 'tool_failed' }
    })

    return { captures, problems }
  })

const toolFailed: SurfaceProblemKind = 'tool_failed'

/**
 * Captures `targets` with the Surface's capture hook, once per variant, each into its own directory of `outDir`. Every
 * result carries the name of the variant it was called for, whatever the hook says; a call that fails leaves each of its
 * targets missing, with a problem saying why.
 */
export const captureSurface = (
  at: SurfaceAt,
  request: {
    readonly targets: SurfaceCaptureTargets
    readonly variants?: readonly string[] | undefined
    readonly outDir: string
  }
): Effect.Effect<
  SurfaceCaptures,
  SurfaceCaptureRefused | SurfaceHookMismatch | SurfaceSettingInvalid,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { surface } = at
    const { targets } = request
    const { capture, variants } = yield* captureCalls(surface, request.variants)
    const context = contextOf(at)
    const timeoutMs = yield* hookTimeout

    const calls = yield* Effect.forEach(variants, ({ name, variant }) =>
      Effect.gen(function* () {
        const outDir = path.resolve(request.outDir, name)

        yield* fs.makeDirectory(outDir, { recursive: true }).pipe(
          Effect.mapError(
            error =>
              new SurfaceCaptureRefused({
                surface: surface.name,
                reason: `its captures cannot be written to ${outDir}: ${error.message}`
              })
          )
        )

        const failed = (message: string) => ({
          captures: targets.map(({ id }) => ({
            target: id,
            variant: name,
            status: 'missing' as const,
            cause: 'tool_failed' as const
          })),
          problems: [{ variant: name, kind: toolFailed, message }]
        })

        return yield* whileUp(
          at,
          runHook(context, 'capture', capture, {
            input: { address: at.address, stateDir: at.stateDir, outDir, targets, variant },
            output: SurfaceCaptureOutput,
            timeoutMs
          })
        ).pipe(
          Effect.flatMap(output => boundCaptures({ name, variant, outDir, targets }, output)),
          Effect.catchTags({
            SurfaceHookFailed: error => Effect.succeed(failed(error.message)),
            SurfaceHookOutputInvalid: error => Effect.succeed(failed(error.message)),
            SurfaceLost: error => Effect.succeed(failed(error.message))
          })
        )
      })
    )

    return {
      captures: calls.flatMap(call => call.captures),
      problems: calls.flatMap(call =>
        call.problems.map(problem => ({ ...problem, message: shownText(context, problem.message) }))
      )
    }
  })
