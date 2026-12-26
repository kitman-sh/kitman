import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import type * as Duration from 'effect/Duration'
import {
  type Command,
  CommandEvent,
  Engine,
  engineRetryTime,
  EngineRefused,
  EngineUnavailable,
  type EngineValue,
  type Environment,
  EnvironmentFileMissing,
  EnvironmentKind,
  EnvironmentLost,
  type EnvironmentSpec,
  type EnvironmentState,
  type EnvironmentWork,
  hasLabels,
  type ImageProblem
} from './engine'
import { commandProgress, readCommand, startCommand } from './engine-commands'
import { type EngineAnswer, type EngineRequest, requestEngine } from './engine-request'

const label = {
  runner: 'kitman.runner',
  run: 'kitman.run',
  workUnit: 'kitman.work-unit',
  repoBinding: 'kitman.repo-binding',
  kind: 'kitman.kind',
  /** The processor time used before the Environment was last paused: smolvm counts anew from each resume. */
  cpuMillis: 'kitman.cpu-millis'
} as const

const Mount = Schema.Struct({ source: Schema.String, target: Schema.TemplateLiteral(['/', Schema.String]) })

const Machine = Schema.Struct({
  name: Schema.String,
  state: Schema.String,
  labels: Schema.Record(Schema.String, Schema.String),
  mounts: Schema.optionalKey(Schema.Array(Mount)),
  allowedHosts: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  workloadError: Schema.optionalKey(Schema.NullOr(Schema.String))
})

type Machine = typeof Machine.Type

const Machines = Schema.Struct({ machines: Schema.Array(Machine) })

const Metrics = Schema.Struct({
  state: Schema.String,
  cpuMillis: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  memoryMb: Schema.optionalKey(Schema.NullOr(Schema.Finite))
})

const Executed = Schema.Struct({ exitCode: Schema.Int, stdoutB64: Schema.String, stderr: Schema.String })

const Failure = Schema.Struct({ error: Schema.String })

const machinesPath = '/api/v1/machines'

const machinePath = (environment: string) => `${machinesPath}/${encodeURIComponent(environment)}`

const filePath = (environment: string, path: string) =>
  `${machinePath(environment)}/files${path.split('/').map(encodeURIComponent).join('/')}`

const jsonBody = (value: Schema.Json) => ({ type: 'application/json', content: JSON.stringify(value) }) as const

/** Waits until an Environment is ready for work; only an image with something to wait for, such as Docker, has the program. */
const awaitReady = {
  command: ['sh', '-c', 'if command -v kitman-environment-ready >/dev/null; then exec kitman-environment-ready; fi'],
  env: {}
} as const

/**
 * A VM's network with every way out closed: smolvm looks no name up for it, not even a listed one, and drops its UDP.
 * Egress is added as a later rule, which can open TCP alone.
 */
export const closedNetwork = {
  allowedCidrs: [],
  allowedHosts: [],
  egressRules: [{ transport: 'udp', action: 'deny' }]
} as const

/** As smolvm lists a name: without the `=` it would allow every subdomain too. */
const allowedHost = (host: string) => (host.startsWith('*.') ? host : `=${host}`)

/**
 * Sends name lookups to smolvm, which answers those of `allowedHosts`: Kitman's own image has a resolver that gives
 * every name one placeholder address. An image may lack `ip`, and the kernel gives the gateway's bytes in reverse.
 */
const resolveAllowedHosts = {
  command: [
    'sh',
    '-c',
    `gateway=
while read -r _ to via _; do
  if [ "$to" = 00000000 ]; then gateway=$via; fi
done </proc/net/route
[ -n "$gateway" ] || { echo 'the VM has no gateway to look names up at' >&2; exit 1; }
first=\${gateway#??????} second=\${gateway#????} third=\${gateway%????} fourth=\${gateway%??????}
address=$(printf '%d.%d.%d.%d' "0x$first" "0x\${second%??}" "0x\${third#??}" "0x$fourth")
rm -f /etc/resolv.conf && echo "nameserver $address" >/etc/resolv.conf`
  ],
  env: {},
  user: '0'
} as const

/** Starting an Environment pulls its image first, and a file may be large. */
const slow: Duration.Input = '30 minutes'

const workLabels = (work: EnvironmentWork) => ({
  [label.run]: work.runId,
  [label.workUnit]: work.workUnitId,
  [label.repoBinding]: work.repoBindingId,
  [label.kind]: work.kind
})

const present = (labels: Readonly<Record<string, string | undefined>>) =>
  Object.fromEntries(
    Object.entries(labels).flatMap(([key, value]) => (value === undefined ? [] : [[key, value] as const]))
  )

const environmentState = (state: string): EnvironmentState => {
  // smolvm takes a second or more to save an Environment's memory.
  if (state === 'pausing') return 'paused'

  return state === 'created' || state === 'running' || state === 'paused' ? state : 'stopped'
}

const isKind = Schema.is(EnvironmentKind)

/** The Environment a machine is, or undefined for one Kitman did not make. */
const environmentOf = ({ name, state, labels, mounts = [] }: Machine): Environment | undefined => {
  const runnerId = labels[label.runner]
  const kind = labels[label.kind]
  const runId = labels[label.run]
  const workUnitId = labels[label.workUnit]
  const repoBindingId = labels[label.repoBinding]

  if (runnerId === undefined || !isKind(kind)) return undefined

  const own = {
    id: name,
    runnerId,
    state: environmentState(state),
    ...(mounts.length === 0 ? undefined : { mounts })
  }

  if (kind === 'other')
    return {
      ...own,
      work: {
        kind,
        ...(runId === undefined ? undefined : { runId }),
        ...(workUnitId === undefined ? undefined : { workUnitId }),
        ...(repoBindingId === undefined ? undefined : { repoBindingId })
      }
    }

  return runId === undefined || workUnitId === undefined
    ? undefined
    : { ...own, work: { kind, runId, workUnitId, repoBindingId } }
}

/** What smolvm says when the image is at fault, rather than the network, the registry's service or the machine. */
const imageProblems: readonly (readonly [RegExp, ImageProblem])[] = [
  [/^registry authentication failed: .*\b40[13]\b|^registry returned 40[13]\b/su, 'needs_login'],
  [/is built for architecture '|: no \S+ build available for this machine/u, 'other_platform'],
  [/^executable file `sh` not found/u, 'no_shell'],
  [/^image not found in the registry|^registry host '.*' is a private or loopback address/u, 'unusable']
]

/** `refused`, with what its image did wrong when that is why. */
const imageRefusal = (refused: EngineRefused) => {
  const problem = imageProblems.find(([said]) => said.test(refused.reason))?.[1]

  return problem === undefined
    ? refused
    : new EngineRefused({ operation: refused.operation, reason: refused.reason, image: problem })
}

const succeeded = ({ status }: EngineAnswer) => status >= 200 && status < 300

const refusal = (operation: string, { status, body }: EngineAnswer) =>
  new EngineRefused({
    operation,
    reason: Option.match(Schema.decodeOption(Schema.fromJsonString(Failure))(body.toString('utf8')), {
      onNone: () => `it answered ${status}`,
      onSome: ({ error }) => error
    })
  })

const engineOver = (socket: string): EngineValue => {
  /** One answer, tried again while nothing answers on the socket. */
  const send = (request: EngineRequest, within: Duration.Input = '2 minutes') =>
    requestEngine(socket, request).pipe(
      Effect.timeoutOrElse({
        duration: within,
        orElse: () => Effect.fail(new EngineUnavailable({ reason: `${request.method} ${request.path} took too long` }))
      }),
      Effect.retry({
        while: Predicate.isTagged('EngineConnectionFailed'),
        schedule: Schedule.spaced('500 millis').pipe(Schedule.upTo({ duration: engineRetryTime }))
      }),
      Effect.catchTag('EngineConnectionFailed', ({ message }) =>
        Effect.fail(new EngineUnavailable({ reason: `${socket}: ${message}` }))
      )
    )

  const decoded = <S extends Schema.Constraint>(schema: S, operation: string, { body }: EngineAnswer) =>
    Schema.decodeEffect(Schema.fromJsonString(schema))(body.toString('utf8')).pipe(
      Effect.mapError(error => new EngineRefused({ operation, reason: `its answer makes no sense: ${error.message}` }))
    )

  const machineOf = (environment: string) =>
    Effect.gen(function* () {
      const answer = yield* send({ method: 'GET', path: machinePath(environment) })

      if (answer.status === 404) return yield* new EnvironmentLost({ environment })

      if (!succeeded(answer)) return yield* refusal('find an Environment', answer)

      return yield* decoded(Machine, 'find an Environment', answer)
    })

  /** The machine, unless its VM has ended. */
  const liveMachine = (environment: string) =>
    Effect.filterOrFail(
      machineOf(environment),
      ({ state }) => environmentState(state) !== 'stopped',
      () => new EnvironmentLost({ environment })
    )

  /** An answer about one Environment. A 404 can also mean its image, or a file, so a failure asks for the machine. */
  const ask = (
    environment: string,
    operation: string,
    request: EngineRequest,
    options: { readonly within?: Duration.Input; readonly find?: typeof machineOf } = {}
  ) =>
    Effect.gen(function* () {
      const answer = yield* send(request, options.within)

      if (succeeded(answer)) return answer

      yield* (options.find ?? liveMachine)(environment)

      return yield* refusal(operation, answer)
    })

  const execute = (
    environment: string,
    operation: string,
    given: {
      readonly command: readonly string[]
      readonly env: Readonly<Record<string, string>>
      readonly user?: string
    }
  ) =>
    Effect.gen(function* () {
      const answer = yield* ask(environment, operation, {
        method: 'POST',
        path: `${machinePath(environment)}/exec`,
        // Without `autoStart: false` smolvm boots a VM that has ended, and the command finds none of what ran in it.
        body: jsonBody({ ...given, autoStart: false })
      })

      const executed = yield* decoded(Executed, operation, answer)

      if (executed.exitCode !== 0)
        return yield* new EngineRefused({
          operation,
          reason: executed.stderr.trim() === '' ? `exit code ${executed.exitCode}` : executed.stderr.trim()
        })

      return executed
    })

  const relabel = (environment: string, operation: string, labels: Readonly<Record<string, string | null>>) =>
    ask(
      environment,
      operation,
      { method: 'PATCH', path: `${machinePath(environment)}/labels`, body: jsonBody({ labels }) },
      { find: machineOf }
    )

  const sample = (environment: string) =>
    Effect.gen(function* () {
      const { labels } = yield* liveMachine(environment)
      const operation = 'measure an Environment'

      const metrics = yield* decoded(
        Metrics,
        operation,
        yield* ask(environment, operation, { method: 'GET', path: `${machinePath(environment)}/metrics` })
      )

      if (environmentState(metrics.state) === 'stopped') return yield* new EnvironmentLost({ environment })

      const pausedCpuMillis = Number(labels[label.cpuMillis] ?? 0)

      return {
        cpuMillis: pausedCpuMillis + (metrics.cpuMillis ?? 0),
        pausedCpuMillis,
        memoryMib: metrics.memoryMb ?? 0
      }
    })

  /** Files are only touched in a running VM: smolvm boots one that has ended to reach them. */
  const requireRunning = (environment: string, operation: string) =>
    Effect.filterOrFail(
      liveMachine(environment),
      ({ state }) => state === 'running',
      ({ state }) => new EngineRefused({ operation, reason: `Environment ${environment} is ${state}` })
    )

  const follow = (command: Command, from: number) =>
    Stream.paginate({ from, wait: 0 }, ({ from: offset, wait }) =>
      Effect.gen(function* () {
        yield* Effect.sleep(wait)
        const operation = 'follow a command'
        const { stdoutB64, stderr } = yield* execute(command.environment, operation, readCommand(command.id, offset))
        const progress = commandProgress(stderr)

        if (progress === undefined)
          return yield* new EngineRefused({ operation, reason: `its answer makes no sense: ${stderr}` })

        const read = Buffer.from(stdoutB64, 'base64')
        // What a process the command left behind writes after the command ended is not the command's.
        const bytes = progress.exit === undefined ? read : read.subarray(0, Math.max(0, progress.size - offset))
        const next = offset + bytes.length

        const events: CommandEvent[] =
          bytes.length === 0 ? [] : [CommandEvent.Output({ bytes: new Uint8Array(bytes), next })]

        // A VM that was cut off can lose the end of an output whose length it kept.
        if (progress.exit !== undefined && (next >= progress.size || bytes.length === 0))
          return [[...events, CommandEvent.Exited({ exit: progress.exit })], Option.none()]

        return [
          events,
          Option.some({ from: next, wait: bytes.length > 0 ? 0 : Math.min(Math.max(wait * 2, 100), 2000) })
        ]
      })
    )

  const create = (spec: EnvironmentSpec) =>
    Effect.gen(function* () {
      const id = `env-${SecureRandom.uuidV4Unsafe()}`
      const operation = 'create an Environment'

      const answer = yield* send(
        {
          method: 'POST',
          path: machinesPath,
          body: jsonBody({
            name: id,
            image: spec.image,
            cpus: spec.cpus,
            memoryMb: spec.memory * 1024,
            // smolvm's default backend breaks Docker's own networks.
            networkBackend: 'virtio-net',
            ...closedNetwork,
            allowedHosts: (spec.hosts ?? []).map(allowedHost),
            // Docker cannot use overlayfs on the VM's root, which is one.
            diskVolumes: ['/var/lib/docker'],
            mounts: (spec.mounts ?? []).map(({ source, target }) => ({ source, target, readonly: true })),
            env: spec.env ?? {},
            labels: present({ [label.runner]: spec.runnerId, ...workLabels(spec.work) })
          })
        },
        slow
      )

      // The name is new, so a conflict is with this very request, made before its answer was lost.
      if (!succeeded(answer) && answer.status !== 409) return yield* imageRefusal(refusal(operation, answer))

      return {
        id,
        runnerId: spec.runnerId,
        work: spec.work,
        state: 'created',
        ...(spec.mounts === undefined || spec.mounts.length === 0 ? undefined : { mounts: spec.mounts })
      } satisfies Environment
    })

  return {
    create,
    start: environment =>
      Effect.gen(function* () {
        const operation = 'start an Environment'

        const { workloadError, allowedHosts } = yield* decoded(
          Machine,
          operation,
          yield* ask(
            environment,
            operation,
            { method: 'POST', path: `${machinePath(environment)}/start`, body: jsonBody({}) },
            { within: slow, find: machineOf }
          )
        )

        if (workloadError !== undefined && workloadError !== null)
          return yield* new EngineRefused({
            operation,
            reason: `its image did not start: ${workloadError}`,
            image: 'unusable'
          })

        yield* execute(environment, operation, awaitReady)

        if ((allowedHosts ?? []).length > 0) yield* execute(environment, operation, resolveAllowedHosts)
      }).pipe(Effect.catchTag('EngineRefused', refused => Effect.fail(imageRefusal(refused)))),
    pause: environment =>
      Effect.gen(function* () {
        if ((yield* liveMachine(environment)).state === 'paused') return
        const { cpuMillis } = yield* sample(environment)
        const operation = 'pause an Environment'
        yield* ask(
          environment,
          operation,
          { method: 'POST', path: `${machinePath(environment)}/pause` },
          { within: slow }
        )
        yield* relabel(environment, operation, { [label.cpuMillis]: String(cpuMillis) })
      }),
    resume: environment =>
      Effect.asVoid(
        ask(
          environment,
          'resume an Environment',
          { method: 'POST', path: `${machinePath(environment)}/resume` },
          { within: slow }
        )
      ),
    remove: environment =>
      Effect.gen(function* () {
        const answer = yield* send({ method: 'DELETE', path: `${machinePath(environment)}?force=true` })

        if (!succeeded(answer) && answer.status !== 404) return yield* refusal('remove an Environment', answer)
      }),
    list: labels =>
      Effect.gen(function* () {
        const operation = 'list Environments'
        const answer = yield* send({ method: 'GET', path: machinesPath })

        if (!succeeded(answer)) return yield* refusal(operation, answer)
        const { machines } = yield* decoded(Machines, operation, answer)

        return machines.flatMap(machine => {
          const environment = environmentOf(machine)

          return environment !== undefined && hasLabels(environment, labels) ? [environment] : []
        })
      }),
    run: (environment, spec) =>
      Effect.gen(function* () {
        const id = SecureRandom.uuidV4Unsafe()
        yield* execute(environment, 'run a command', startCommand(id, spec))

        return { environment, id, ...(spec.name === undefined ? undefined : { name: spec.name }) }
      }),
    follow: (command, { from = 0 } = {}) => follow(command, from),
    readFile: (environment, path) =>
      Effect.gen(function* () {
        const operation = 'read a file'
        yield* requireRunning(environment, operation)
        const answer = yield* send({ method: 'GET', path: filePath(environment, path) }, slow)

        if (!succeeded(answer)) {
          yield* liveMachine(environment)

          return yield* answer.status === 404
            ? new EnvironmentFileMissing({ environment, path })
            : refusal(operation, answer)
        }

        // A file's own content is always an octet-stream; JSON is a directory's listing.
        if (answer.type?.startsWith('application/json') === true)
          return yield* new EngineRefused({ operation, reason: `${path} is a directory` })

        return new Uint8Array(answer.body)
      }),
    writeFile: (environment, path, bytes) =>
      Effect.gen(function* () {
        const operation = 'write a file'
        yield* requireRunning(environment, operation)
        yield* ask(
          environment,
          operation,
          {
            method: 'PUT',
            path: filePath(environment, path),
            body: { type: 'application/octet-stream', content: bytes }
          },
          { within: slow }
        )
      }),
    sample,
    assign: (environment, work) =>
      Effect.asVoid(
        relabel(
          environment,
          'assign an Environment',
          Object.fromEntries(Object.entries(workLabels(work)).map(([key, value]) => [key, value ?? null]))
        )
      )
  }
}

/** The Engine whose API answers on `socket`. */
export const engineLayer = (socket: string) => Layer.succeed(Engine, engineOver(socket))
