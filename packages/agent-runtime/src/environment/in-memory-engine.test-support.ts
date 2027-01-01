import type { PushedImage } from '@kitman/core'
import type { EnvironmentLoss } from '@kitman/core/runner-environment'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Latch from 'effect/Latch'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Stream from 'effect/Stream'
import { EgressUnavailable } from '../egress/control'
import type { EnvironmentSecrets } from '../egress/policy'
import type { RefusedHost } from '../egress/refusal'
import type { EnvironmentSecretRefusal } from '../egress/secret-refusals'
import {
  type Command,
  CommandEvent,
  type CommandExit,
  type CommandSpec,
  cutOff,
  Engine,
  engineRetryTime,
  EngineRefused,
  EngineUnavailable,
  type EngineValue,
  type Environment,
  EnvironmentFileMissing,
  EnvironmentFileTooLarge,
  EnvironmentLost,
  type EnvironmentSpec,
  type EnvironmentUsage,
  hasLabels
} from './engine'

export type InMemoryCommand = CommandSpec & {
  readonly environment: string
  /** Adds to the command's output. */
  readonly print: (text: string) => Effect.Effect<void>
}

type RunningCommand = {
  output: Uint8Array
  note: string | undefined
  readonly startedAt: number
  endedAt?: number
  exit?: CommandExit
  fiber?: Fiber.Fiber<void>
}

type Usage = Omit<EnvironmentUsage, 'pausedCpuMillis'>

type Held = {
  spec: EnvironmentSpec
  environment: Environment
  /** Why its VM ended, once it has. */
  loss?: EnvironmentLoss
  usage: Usage
  /** The processor time used when it was last paused. */
  pausedCpuMillis: number
  readonly files: Map<string, Uint8Array>
  readonly commands: Map<string, RunningCommand>
  /** Opened, and replaced, at every change a follower may wait for. */
  changed: Latch.Latch
}

/**
 * An Engine that keeps its Environments in memory, for tests of what uses one. `run` says what each command prints and
 * how it exits; without it, every command exits with 0 at once.
 */
export const makeInMemoryEngine = (
  options: { readonly run?: (command: InMemoryCommand) => Effect.Effect<CommandExit> } = {}
) => {
  const environments = new Map<string, Held>()
  /** What was saved, by the file it was saved to. */
  const snapshots = new Map<string, Pick<Held, 'spec' | 'files'>>()
  const ran: InMemoryCommand[] = []
  const trusted = new Map<string, string>()
  const secrets = new Map<string, EnvironmentSecrets>()
  const secretsGiven: EnvironmentSecrets[] = []
  const refusals = new Map<string, readonly EnvironmentSecretRefusal[]>()
  const pushedImages = new Map<string, readonly PushedImage[]>()
  const refusedHosts = new Map<string, Map<string, RefusedHost>>()
  const answers = Latch.makeUnsafe(true)
  let made = 0
  let egressRuns = true
  let egressStarts = 1

  const reached = Latch.await(answers).pipe(
    Effect.timeoutOrElse({
      duration: engineRetryTime,
      orElse: () => Effect.fail(new EngineUnavailable({ reason: 'it is stopped' }))
    })
  )

  const announce = (held: Held) => {
    const { changed } = held
    held.changed = Latch.makeUnsafe()
    Latch.openUnsafe(changed)
  }

  const held = (id: string) =>
    Effect.gen(function* () {
      yield* reached
      const found = environments.get(id)

      return found ?? (yield* new EnvironmentLost({ environment: id }))
    })

  const live = (id: string) =>
    Effect.filterOrFail(
      held(id),
      ({ environment }) => environment.state !== 'stopped',
      () => new EnvironmentLost({ environment: id })
    )

  const running = (id: string, operation: string) =>
    Effect.filterOrFail(
      live(id),
      ({ environment }) => environment.state === 'running',
      ({ environment }) => new EngineRefused({ operation, reason: `Environment ${id} is ${environment.state}` })
    )

  const move = (to: Held, state: Environment['state']) => {
    to.environment = { ...to.environment, state }
    announce(to)
  }

  const endCommands = (of: Held) =>
    Effect.gen(function* () {
      const unfinished = [...of.commands.values()].filter(({ exit }) => exit === undefined)

      for (const command of unfinished) {
        command.exit = cutOff
        command.endedAt = yield* Clock.currentTimeMillis

        if (command.fiber !== undefined) yield* Fiber.interrupt(command.fiber)
      }
    })

  const follow = (command: Command, from: number) =>
    Stream.paginate(from, offset =>
      Effect.gen(function* () {
        while (true) {
          const of = yield* running(command.environment, 'follow a command')
          const { changed } = of
          const found = of.commands.get(command.id) ?? { output: new Uint8Array(), exit: cutOff }

          const bytes = found.output.slice(offset)
          const next = offset + bytes.length
          const events: CommandEvent[] = bytes.length === 0 ? [] : [CommandEvent.Output({ bytes, next })]

          if (found.exit !== undefined)
            return [[...events, CommandEvent.Exited({ exit: found.exit })], Option.none<number>()]

          if (events.length > 0) return [events, Option.some(next)]
          yield* Latch.await(changed)
        }
      })
    )

  const add = (spec: EnvironmentSpec, files: ReadonlyMap<string, Uint8Array> = new Map()) =>
    Effect.sync(() => {
      made += 1

      const environment: Environment = {
        id: `environment-${made}`,
        runnerId: spec.runnerId,
        work: spec.work,
        state: 'created',
        memoryMib: spec.memory * 1024,
        ...(spec.mounts === undefined || spec.mounts.length === 0 ? undefined : { mounts: spec.mounts })
      }

      environments.set(environment.id, {
        spec,
        environment,
        usage: { cpuMillis: 1000, memoryMib: 100 },
        pausedCpuMillis: 0,
        files: new Map(files),
        commands: new Map(),
        changed: Latch.makeUnsafe()
      })

      return environment
    })

  const engine: EngineValue = {
    create: spec => Effect.andThen(reached, add(spec)),
    save: (id, file) =>
      Effect.map(running(id, 'save an Environment'), ({ spec, files, commands }) => {
        snapshots.set(file, { spec, files: new Map(files) })

        for (const command of commands.values()) command.note = undefined
      }),
    restore: (file, spec) =>
      Effect.gen(function* () {
        yield* reached
        const saved = snapshots.get(file)

        if (saved === undefined)
          return yield* new EngineRefused({ operation: 'start from a snapshot', reason: `there is no ${file}` })

        const { network: _network, mounts: _mounts, ...kept } = saved.spec

        return yield* add({ ...kept, ...spec }, saved.files)
      }),
    start: id =>
      Effect.gen(function* () {
        const found = yield* held(id)

        if (found.environment.state === 'paused')
          return yield* new EngineRefused({ operation: 'start an Environment', reason: 'it is paused; resume it' })

        move(found, 'running')
      }),
    trust: (id, certificate) => Effect.map(running(id, 'trust a certificate'), () => void trusted.set(id, certificate)),
    pause: id =>
      Effect.gen(function* () {
        const found = yield* live(id)

        if (found.environment.state === 'paused') return
        const { usage } = yield* running(id, 'pause an Environment')
        found.pausedCpuMillis = usage.cpuMillis
        move(found, 'paused')
      }),
    resume: id =>
      Effect.gen(function* () {
        const found = yield* live(id)

        if (found.environment.state === 'created')
          return yield* new EngineRefused({ operation: 'resume an Environment', reason: 'it never started' })

        move(found, 'running')
      }),
    remove: id =>
      Effect.gen(function* () {
        yield* reached
        const found = environments.get(id)

        if (found === undefined) return
        environments.delete(id)
        announce(found)
        yield* endCommands(found)
      }),
    list: labels =>
      Effect.map(reached, () =>
        [...environments.values()].flatMap(({ environment }) => (hasLabels(environment, labels) ? [environment] : []))
      ),
    run: (environment, spec) =>
      Effect.gen(function* () {
        const of = yield* running(environment, 'run a command')
        const id = `command-${of.commands.size + 1}`
        const startedAt = yield* Clock.currentTimeMillis
        const command: RunningCommand = { output: new Uint8Array(), note: spec.note, startedAt }
        of.commands.set(id, command)

        const given: InMemoryCommand = {
          ...spec,
          env: { ...of.spec.env, ...spec.env },
          environment,
          print: text =>
            Effect.sync(() => {
              command.output = Buffer.concat([command.output, Buffer.from(text)])
              announce(of)
            })
        }

        ran.push(given)

        command.fiber = yield* (options.run?.(given) ?? Effect.succeed<CommandExit>({ exitCode: 0 })).pipe(
          Effect.flatMap(exit =>
            Effect.map(Clock.currentTimeMillis, now => {
              command.exit = exit
              command.endedAt = now
              announce(of)
            })
          ),
          Effect.forkDetach
        )

        return { environment, id, ...(spec.name === undefined ? undefined : { name: spec.name }) }
      }),
    follow: (command, { from = 0 } = {}) => follow(command, from),
    noted: environment =>
      Effect.gen(function* () {
        const { commands } = yield* running(environment, 'list the commands of an Environment')
        const now = yield* Clock.currentTimeMillis

        return [...commands].flatMap(([id, { note, startedAt, endedAt, exit }]) =>
          note === undefined
            ? []
            : [
                {
                  command: { environment, id },
                  note,
                  ranMillis: (endedAt ?? now) - startedAt,
                  ...(exit === undefined ? undefined : { exit })
                }
              ]
        )
      }),
    readFile: (environment, path, limit) =>
      Effect.gen(function* () {
        const { files } = yield* running(environment, 'read a file')
        const found = files.get(path)

        if (found !== undefined)
          return found.byteLength > limit ? yield* new EnvironmentFileTooLarge({ path, limit }) : found

        if ([...files.keys()].some(name => name.startsWith(`${path}/`)))
          return yield* new EngineRefused({ operation: 'read a file', reason: `${path} is a directory` })

        return yield* new EnvironmentFileMissing({ environment, path })
      }),
    writeFile: (environment, path, bytes) =>
      Effect.map(running(environment, 'write a file'), ({ files }) => void files.set(path, bytes.slice())),
    sample: id =>
      Effect.map(live(id), ({ environment, usage, pausedCpuMillis }) => {
        if (environment.state === 'created') return { cpuMillis: 0, pausedCpuMillis, memoryMib: 0 }

        return environment.state === 'paused'
          ? { cpuMillis: pausedCpuMillis, pausedCpuMillis, memoryMib: 0 }
          : { ...usage, pausedCpuMillis }
      }),
    assign: (id, work) =>
      Effect.map(held(id), found => {
        found.environment = { ...found.environment, work }
      }),
    lossOf: id =>
      held(id).pipe(
        Effect.map(({ environment, loss }) => (environment.state === 'stopped' ? (loss ?? 'vm_exited') : undefined)),
        Effect.catchTag('EnvironmentLost', () => Effect.succeed('unknown' as const))
      ),
    setNetwork: (id, network) =>
      Effect.map(held(id), found => {
        found.spec = { ...found.spec, network }
      }),
    setPorts: (id, ports) =>
      Effect.map(live(id), found => {
        const next = ports.map(({ host, guest }) => ({ host, guest }))
        const { ports: _ignored, ...rest } = found.environment
        found.environment = next.length === 0 ? rest : { ...rest, ports: next }
      }),
    setSecrets: (id, given) =>
      Effect.map(held(id), () => {
        secrets.set(id, given)
        secretsGiven.push(given)
      }),
    secretRefusals: id => Effect.map(held(id), () => refusals.get(id) ?? []),
    pushedImages: id => Effect.map(held(id), () => pushedImages.get(id) ?? []),
    refusedHosts: id => Effect.map(held(id), () => [...(refusedHosts.get(id)?.values() ?? [])]),
    version: Effect.as(reached, 'in-memory'),
    egressStart: Effect.suspend(() =>
      egressRuns
        ? Effect.succeed(`start-${egressStarts}`)
        : Effect.fail(new EgressUnavailable({ reason: 'it is stopped' }))
    ),
    forgetLeftPolicies: Effect.void
  }

  return {
    layer: Layer.succeed(Engine, engine),
    /** Every command run so far. */
    ran,
    /** The certificate each Environment was last given to trust, whether or not it was removed since. */
    trusted,
    /** The Secrets each Environment has now, and all that any was given so far, in order. */
    secrets,
    secretsGiven,
    /** Has Egress refuse something of an Environment because of a Secret, now. */
    refuse: (environment: string, refused: Omit<EnvironmentSecretRefusal, 'firstAt' | 'lastAt'>) =>
      Effect.map(Clock.currentTimeMillis, now => {
        refusals.set(environment, [...(refusals.get(environment) ?? []), { ...refused, firstAt: now, lastAt: now }])
      }),
    /** Has Egress say that an Environment pushed these images. */
    push: (environment: string, images: readonly PushedImage[]) =>
      Effect.sync(() => void pushedImages.set(environment, images)),
    /** What each Environment not yet removed was created with, and the network it has now. */
    spec: (environment: string) => environments.get(environment)?.spec,
    /** Stops the Engine's service: operations wait for `startService`, then fail with `EngineUnavailable`. */
    stopService: Effect.asVoid(Latch.close(answers)),
    startService: Effect.asVoid(Latch.open(answers)),
    /** Ends an Environment's VM, and what runs in it, without the Engine being asked to. */
    kill: (environment: string, loss: EnvironmentLoss = 'vm_exited') =>
      Effect.gen(function* () {
        const found = environments.get(environment)

        if (found === undefined) return
        found.loss = loss
        move(found, 'stopped')
        yield* endCommands(found)
      }),
    /** Has Egress refuse an Environment a host, now. */
    refuseHost: (environment: string, refused: Omit<RefusedHost, 'at'>) =>
      Effect.map(Clock.currentTimeMillis, at => {
        const hosts = refusedHosts.get(environment) ?? new Map<string, RefusedHost>()
        refusedHosts.set(environment, hosts.set(refused.host, { ...refused, at }))
      }),
    stopEgress: Effect.sync(() => void (egressRuns = false)),
    startEgress: Effect.sync(() => {
      if (!egressRuns) egressStarts += 1
      egressRuns = true
    }),
    /** Sets what `sample` answers for a running Environment. */
    setUsage: (environment: string, usage: Usage) =>
      Effect.sync(() => {
        const found = environments.get(environment)

        if (found !== undefined) found.usage = usage
      })
  }
}
