import { CommandFailed } from '@kitman/agent-runtime/command'
import * as Clock from 'effect/Clock'
import * as Console from 'effect/Console'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { ServiceManager } from './init'
import { systemdCommand } from './runner-service-command'

/** A process the pod keeps running, whatever becomes of the others. */
export type PodService = {
  readonly command: readonly string[]
  readonly directory: string
  readonly umask: string
  readonly environment: Readonly<Record<string, string | undefined>>
  /** How long it stays away the first time it ends, which doubles up to `longest` while it keeps ending at once. */
  readonly restartAfter: Duration.Duration
  readonly longest: Duration.Duration
  /** How long it may take to end once told to. */
  readonly stopWithin: Duration.Input
  /** An exit code that stops restarting this service and runs `onExit` instead. */
  readonly exitOn?: {
    readonly code: number
    readonly onExit: Effect.Effect<void>
  }
}

type Kept = { readonly fiber: Fiber.Fiber<void>; readonly service: PodService; readonly running: { pid?: number } }

type ServiceEnd = { readonly exitCode?: number; readonly ended: string }

/** One that ran this long started well, so its next restart is soon again. */
const settledMillis = 60_000

/** How long a service that ended after `quickEnds` others in a row stays away. */
export const restartDelay = ({ restartAfter, longest }: PodService, quickEnds: number) =>
  Duration.min(Duration.times(restartAfter, 2 ** Math.min(quickEnds, 20)), longest)

const setting = (definition: string, key: string) => new RegExp(`^${key}=(.*)$`, 'mu').exec(definition)?.[1]

/** The service the systemd unit `definition` describes, as Kitman writes those of an Engine and Egress. */
export const unitService = (definition: string, environment: PodService['environment']): PodService | undefined => {
  const command = systemdCommand(definition).map(word => word.replaceAll('$$', () => '$').replaceAll('%%', '%'))
  const directory = setting(definition, 'WorkingDirectory')?.replaceAll('%%', '%')

  if (command.length === 0 || directory === undefined) return undefined

  return {
    command,
    directory,
    umask: setting(definition, 'UMask') ?? '0022',
    environment,
    restartAfter: Duration.seconds(Number(setting(definition, 'RestartSec') ?? 5)),
    longest: Duration.seconds(Number(setting(definition, 'RestartMaxDelaySec') ?? 300)),
    stopWithin: '20 seconds'
  }
}

/** Raises the limit of open files as far as the container lets it, as an Engine and Egress need many. */
const startScript = 'ulimit -S -n "$(ulimit -H -n)"; umask "$1"; shift; exec "$@"'

/**
 * Runs services as processes of this one, and starts each that ends again, alone. `manager` has them answer to the
 * `systemctl` commands that install an Engine and Egress, over the units in `units`. All end with the scope, the last
 * started first.
 */
export const openPodServices = (options: {
  readonly units: string
  readonly unitEnvironment: PodService['environment']
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const context = yield* Effect.context<never>()
    const kept = new Map<string, Kept>()

    /** Runs `service` until it ends, and says how it did. */
    const runOnce = (service: PodService, running: Kept['running']) =>
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make('/bin/sh', ['-c', startScript, 'sh', service.umask, ...service.command], {
            cwd: service.directory,
            env: service.environment,
            // The VMs of an Engine outlive it, so only the service's own process is ended.
            detached: false,
            stdin: 'ignore',
            stdout: 'inherit',
            stderr: 'inherit',
            forceKillAfter: service.stopWithin
          })
        )

        running.pid = handle.pid

        return yield* handle.exitCode.pipe(
          Effect.map((exitCode): ServiceEnd => ({
            exitCode,
            ended: `ended with exit code ${exitCode}`
          })),
          Effect.orElseSucceed((): ServiceEnd => ({ ended: 'was ended by a signal' }))
        )
      }).pipe(
        Effect.scoped,
        Effect.catch(({ message }): Effect.Effect<ServiceEnd> =>
          Effect.succeed({ ended: `did not start: ${message}` })
        ),
        Effect.ensuring(Effect.sync(() => delete running.pid))
      )

    const keep = (name: string, service: PodService, running: Kept['running']) =>
      Effect.gen(function* () {
        let quickEnds = 0

        while (true) {
          const startedAt = yield* Clock.currentTimeMillis
          const { exitCode, ended } = yield* runOnce(service, running)

          if (service.exitOn !== undefined && exitCode === service.exitOn.code) {
            yield* Console.log(`${name} ${ended}. Not starting it again.`)
            yield* service.exitOn.onExit

            return
          }

          if ((yield* Clock.currentTimeMillis) - startedAt > settledMillis) quickEnds = 0
          const delay = restartDelay(service, quickEnds)
          quickEnds += 1
          yield* Console.error(`${name} ${ended}. It starts again in ${Duration.format(delay)}.`)
          yield* Effect.sleep(delay)
        }
      })

    const stop = (name: string) =>
      Effect.gen(function* () {
        const found = kept.get(name)

        if (found === undefined) return
        yield* Fiber.interrupt(found.fiber)
        kept.delete(name)
      })

    /** Starts `service` as `name`, in place of one of that name. */
    const start = (name: string, service: PodService) =>
      Effect.gen(function* () {
        yield* stop(name)
        const running: Kept['running'] = {}

        const fiber = yield* Effect.forkDetach(
          Effect.interruptible(Effect.provideContext(keep(name, service, running), context))
        )

        kept.set(name, { fiber, service, running })
      }).pipe(Effect.uninterruptible)

    const pid = (name: string) => kept.get(name)?.running.pid

    yield* Effect.addFinalizer(() => Effect.forEach([...kept.keys()].reverse(), stop, { discard: true }))

    const definitionOf = (unit: string) =>
      fs.readFileString(`${options.units}/${unit}`).pipe(Effect.orElseSucceed(() => undefined))

    const systemctl = (args: readonly string[]) =>
      Effect.gen(function* () {
        const [verb = '', ...rest] = args.filter(arg => arg !== '--user')
        const unit = rest.find(arg => arg.endsWith('.service'))
        const refused = (reason: string) => new CommandFailed({ command: `systemctl ${verb}`, reason })

        if (verb === 'daemon-reload' || verb === 'enable' || (verb === 'show' && unit === undefined)) return ''

        if (unit === undefined) return yield* refused('a pod has no service manager but its own')

        if (verb === 'show')
          return [
            `ActiveState=${pid(unit) === undefined ? 'inactive' : 'active'}`,
            'NeedDaemonReload=no',
            'UnitFileState=enabled'
          ].join('\n')

        if (verb === 'stop') return yield* Effect.as(stop(unit), '')

        if (verb !== 'start' && verb !== 'restart') return yield* refused('a pod does not do this')

        if (verb === 'start' && kept.has(unit)) return ''
        const service = unitService((yield* definitionOf(unit)) ?? '', options.unitEnvironment)

        if (service === undefined) return yield* refused(`${unit} is no unit a pod can run`)
        yield* start(unit, service)

        return ''
      })

    const run = (command: string, args: readonly string[]) =>
      command === 'systemctl'
        ? systemctl(args)
        : Effect.fail(new CommandFailed({ command, reason: 'a pod has no service manager but its own' }))

    const manager: typeof ServiceManager.Service = {
      platform: 'linux',
      run,
      attach: (command, args) => Effect.asVoid(run(command, args))
    }

    return { start, pid, manager }
  })
