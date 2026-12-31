import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'
import * as Stream from 'effect/Stream'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import type * as Duration from 'effect/Duration'
import type { EgressControl } from '../egress/control'
import { placeholderAddress } from '../egress/destination'
import { type EnvironmentPolicy, VmId } from '../egress/policy'
import { certificateId } from '../runner-authority'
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
  EnvironmentFileTooLarge,
  EnvironmentKind,
  EnvironmentLost,
  type EnvironmentNetwork,
  type EnvironmentPort,
  noNetwork,
  type EnvironmentSpec,
  type EnvironmentState,
  type EnvironmentWork,
  hasLabels,
  type ImageProblem
} from './engine'
import {
  commandProgress,
  forgetNotes,
  listCommands,
  listedCommands,
  readCommand,
  startCommand
} from './engine-commands'
import { EngineHealth } from './engine-health'
import { type EngineAnswer, type EngineRequest, isSuccess, requestEngine } from './engine-request'
import { dockerUser, offerCertificate } from './environment-builds'
import { workOf } from './environment-sizes'
import { trustCertificate } from './environment-trust'
import { linuxVmHost, type VmHost } from './vm-host'

const label = {
  runner: 'kitman.runner',
  run: 'kitman.run',
  workUnit: 'kitman.work-unit',
  repoBinding: 'kitman.repo-binding',
  kind: 'kitman.kind',
  /** The processor time used before the Environment was last paused: smolvm counts anew from each resume. */
  cpuMillis: 'kitman.cpu-millis',
  /** The id Egress holds its policy by, for whichever process starts or resumes it: that of its VM, once it had one. */
  policy: 'kitman.policy',
  /** Set on an Environment made from a snapshot, whose programs were running before it started. */
  restored: 'kitman.restored',
  /** The boot of the machine its VM last started in. */
  boot: 'kitman.boot',
  /** The cgroup of the VM it last had: smolvm no longer names the VM once that has ended. */
  cgroup: 'kitman.cgroup',
  /** Set on an agent Environment kept idle between Steps of its Run. */
  idle: 'kitman.idle'
} as const

const Mount = Schema.Struct({
  source: Schema.String,
  target: Schema.TemplateLiteral(['/', Schema.String]),
  readonly: Schema.optionalKey(Schema.Boolean)
})

const Port = Schema.Struct({
  host: Schema.Int,
  guest: Schema.Int,
  protocol: Schema.optionalKey(Schema.String)
})

const Machine = Schema.Struct({
  name: Schema.String,
  state: Schema.String,
  labels: Schema.Record(Schema.String, Schema.String),
  mounts: Schema.optionalKey(Schema.Array(Mount)),
  ports: Schema.optionalKey(Schema.Array(Port)),
  mediationMachineId: Schema.optionalKey(Schema.NullOr(VmId)),
  workloadError: Schema.optionalKey(Schema.NullOr(Schema.String)),
  pid: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  memoryMb: Schema.optionalKey(Schema.NullOr(Schema.Finite))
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

/**
 * Lets a program reserve more address space than the VM has memory, as oxlint does and Linux refuses by default. The
 * setting holds for the whole VM, its containers included, until it boots again.
 */
const allowLargeReservations = {
  command: ['sh', '-c', 'echo 1 >/proc/sys/vm/overcommit_memory'],
  env: {},
  user: '0'
} as const

/** A VM's clock stands still while it is paused, and nothing in it sets it right. */
const clockSet = (millis: number) => ({
  command: ['date', '-s', `@${Math.round(millis / 1000)}`],
  env: {},
  user: '0'
})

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

/** `closedNetwork` with each TCP connection handed to Egress. */
const mediatedNetwork = {
  ...closedNetwork,
  network: true,
  egressRules: [...closedNetwork.egressRules, { transport: 'tcp', action: 'redirect' }]
} as const

/**
 * Gives the names $@ one placeholder address in an image without Kitman's own resolver, which does so for every name:
 * smolvm looks none up, and Egress reads the name from the connection.
 */
const nameHosts = `[ ! -e /etc/kitman/resolv.conf ] || exit 0
named=' '
if [ -e /etc/hosts ]; then
  while read -r address name _; do
    if [ "$address" = ${placeholderAddress} ]; then named="$named$name "; fi
  done </etc/hosts
fi
for name; do
  shift
  case "$named" in *" $name "*) ;; *) set -- "$@" "$name" ;; esac
done
[ $# -eq 0 ] || { echo; printf '${placeholderAddress} %s\\n' "$@"; } >>/etc/hosts`

/**
 * Readies a VM to be saved. The files it holds in memory would be saved with it, and read back at each start from there.
 * An image may let nobody empty them.
 */
const beforeSave = `${forgetNotes}
sync
{ echo 3 >/proc/sys/vm/drop_caches; } 2>/dev/null || :`

/** The names of `allowed` that a hosts file can hold, which has no wildcards. */
const exactNames = (allowed: EnvironmentNetwork['allowed']) => [
  ...new Set(
    allowed.map(host => host.replace(/:\d+$/u, '')).filter(name => name !== 'localhost' && !name.startsWith('*.'))
  )
]

/** smolvm refuses a label with a longer value. */
const longestLabel = 255

/** Starting an Environment pulls its image first, and a file may be large. */
const slow: Duration.Input = '30 minutes'

const workLabels = (work: EnvironmentWork) => ({
  [label.run]: work.runId,
  [label.workUnit]: work.workUnitId,
  [label.repoBinding]: work.repoBindingId,
  [label.kind]: work.kind,
  [label.idle]: 'idle' in work && work.idle === true ? 'true' : undefined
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
const environmentOf = ({
  name,
  state,
  labels,
  memoryMb,
  mounts = [],
  ports = []
}: Machine): Environment | undefined => {
  const runnerId = labels[label.runner]
  const kind = labels[label.kind]
  const runId = labels[label.run]
  const workUnitId = labels[label.workUnit]
  const repoBindingId = labels[label.repoBinding]

  if (runnerId === undefined || !isKind(kind)) return undefined

  const mappedMounts = mounts.map(({ source, target, readonly }) =>
    readonly === false ? { source, target, writable: true as const } : { source, target }
  )

  const mappedPorts: readonly EnvironmentPort[] = ports
    .filter(({ protocol }) => protocol === undefined || protocol === 'tcp')
    .map(({ host, guest }) => ({ host, guest }))

  const own = {
    id: name,
    runnerId,
    state: environmentState(state),
    ...(memoryMb === undefined || memoryMb === null ? undefined : { memoryMib: memoryMb }),
    ...(mappedMounts.length === 0 ? undefined : { mounts: mappedMounts }),
    ...(mappedPorts.length === 0 ? undefined : { ports: mappedPorts })
  }

  if (kind === 'spare') return { ...own, work: { kind } }

  if (kind === 'other' || kind === 'preparation')
    return {
      ...own,
      work: {
        kind,
        ...(runId === undefined ? undefined : { runId }),
        ...(workUnitId === undefined ? undefined : { workUnitId }),
        ...(repoBindingId === undefined ? undefined : { repoBindingId })
      }
    }

  const isIdle = labels[label.idle] === 'true'

  return runId === undefined || workUnitId === undefined
    ? undefined
    : { ...own, work: { kind, runId, workUnitId, repoBindingId, ...(isIdle ? { idle: true as const } : undefined) } }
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

const succeeded = ({ status }: EngineAnswer) => isSuccess(status)

const refusal = (operation: string, { status, body }: EngineAnswer) =>
  new EngineRefused({
    operation,
    reason: Option.match(Schema.decodeOption(Schema.fromJsonString(Failure))(body.toString('utf8')), {
      onNone: () => `it answered ${status}`,
      onSome: ({ error }) => error
    })
  })

/** Waits out a restart of Egress. */
const whileEgressRestarts = <A, E>(asking: Effect.Effect<A, E>) =>
  Effect.retry(asking, {
    while: Predicate.isTagged('EgressUnavailable'),
    schedule: Schedule.spaced('500 millis').pipe(Schedule.upTo({ duration: engineRetryTime }))
  })

/** Runs what is given under one key one at a time, in turn. */
const takingTurns = () => {
  const queues = new Map<string, { readonly turn: Semaphore.Semaphore; users: number }>()

  return <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const queue = queues.get(key) ?? { turn: Semaphore.makeUnsafe(1), users: 0 }
        queues.set(key, queue)
        queue.users += 1

        return queue
      }),
      ({ turn }) => turn.withPermits(1)(effect),
      queue =>
        Effect.sync(() => {
          queue.users -= 1

          if (queue.users === 0) queues.delete(key)
        })
    )
}

const engineOver = (socket: string, egress: EgressControl, host: VmHost): EngineValue => {
  /** Held by whatever moves, changes or removes the policy of one Environment. */
  const holdingPolicyOf = takingTurns()
  /** The ids that hold the policies of Environments being made, which no machine names yet. */
  const beingMade = new Set<VmId>()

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

  const machines = Effect.gen(function* () {
    const operation = 'list Environments'
    const answer = yield* send({ method: 'GET', path: machinesPath })

    if (!succeeded(answer)) return yield* refusal(operation, answer)

    return (yield* decoded(Machines, operation, answer)).machines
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

  const forgetPolicy = (vm: string | null | undefined) =>
    Option.match(Schema.decodeUnknownOption(VmId)(vm), {
      onNone: () => Effect.void,
      // Nothing can use a policy whose VM is gone.
      onSome: gone =>
        egress
          .removePolicy(gone)
          .pipe(
            Effect.catch(({ message }) => Effect.logWarning('egress_policy_not_removed', { vm: gone, reason: message }))
          )
    })

  const setPolicy = (operation: string, vm: VmId, policy: EnvironmentPolicy) =>
    egress.setPolicy(vm, policy).pipe(
      whileEgressRestarts,
      Effect.catchTag('EgressPolicyRefused', ({ message }) =>
        Effect.fail(new EngineRefused({ operation, reason: message }))
      )
    )

  /** The policy Egress holds for the Environment `machine` is, and the id it holds it by. */
  const policyOf = (operation: string, machine: Machine) =>
    Effect.gen(function* () {
      const heldBy = yield* Schema.decodeUnknownEffect(VmId)(machine.labels[label.policy]).pipe(
        Effect.mapError(() => new EngineRefused({ operation, reason: 'it names no policy of Egress' }))
      )

      const policy = yield* whileEgressRestarts(egress.policy(heldBy))

      return policy === undefined
        ? yield* new EngineRefused({ operation, reason: 'Egress no longer holds its policy' })
        : { heldBy, policy }
    })

  /** Changes the policy Egress holds for an Environment, whichever of its VMs or states it is in. */
  const changePolicy = (
    environment: string,
    operation: string,
    change: (policy: EnvironmentPolicy) => EnvironmentPolicy
  ) =>
    Effect.gen(function* () {
      const { heldBy, policy } = yield* policyOf(operation, yield* machineOf(environment))
      yield* setPolicy(operation, heldBy, change(policy))
    })

  /** Holds the VM an Environment has now to its policy, in place of the id that held it. */
  const movePolicy = (environment: string, operation: string) =>
    Effect.gen(function* () {
      // Another start or resume may have moved it since this one was answered.
      const machine = yield* liveMachine(environment)

      // Paused meanwhile, it has no VM until its next resume, which moves the policy.
      if (environmentState(machine.state) === 'paused') return
      const vm = machine.mediationMachineId

      if (vm === undefined || vm === null)
        return yield* new EngineRefused({ operation, reason: 'it gave no name for the VM to Egress' })

      const { heldBy, policy } = yield* policyOf(operation, machine)

      if (heldBy === vm) return
      yield* setPolicy(operation, vm, policy)
      yield* relabel(environment, operation, { [label.policy]: vm })
      yield* forgetPolicy(heldBy)
    })

  /** Notes on an Environment what tells later, once its VM has ended, why it did. Work goes on without it. */
  const noteVm = (environment: string, operation: string, { pid }: Machine) =>
    Effect.gen(function* () {
      const cgroup = pid === undefined || pid === null ? undefined : yield* host.cgroupOf(pid)

      yield* relabel(environment, operation, {
        [label.boot]: (yield* host.bootId) ?? null,
        [label.cgroup]: cgroup === undefined || cgroup.length > longestLabel ? null : cgroup
      })
    }).pipe(
      Effect.catch(({ message }) => Effect.logWarning('environment_vm_not_noted', { environment, reason: message }))
    )

  const lossOf = (environment: string) =>
    Effect.gen(function* () {
      const { state, labels } = yield* machineOf(environment)

      if (environmentState(state) !== 'stopped') return undefined
      const boot = labels[label.boot]
      const cgroup = labels[label.cgroup]

      if (boot !== undefined && boot !== (yield* host.bootId)) return 'machine_restarted' as const
      const oomKills = cgroup === undefined ? undefined : yield* host.oomKills(cgroup)

      return oomKills !== undefined && oomKills > 0 ? ('out_of_memory' as const) : ('vm_exited' as const)
    }).pipe(Effect.catchTag('EnvironmentLost', () => Effect.succeed('unknown' as const)))

  /** Starts or resumes a VM whose every connection Egress decides on, by the policy of its Environment. */
  const launch = (environment: string, operation: string, action: 'start' | 'resume') =>
    Effect.gen(function* () {
      const binding = yield* whileEgressRestarts(egress.binding)

      const machine = yield* decoded(
        Machine,
        operation,
        yield* ask(
          environment,
          operation,
          {
            method: 'POST',
            path: `${machinePath(environment)}/${action}`,
            body: jsonBody({ egressInterceptor: { ...binding, mediated: true } })
          },
          { within: slow, find: action === 'start' ? machineOf : liveMachine }
        )
      )

      if (machine.workloadError !== undefined && machine.workloadError !== null)
        return yield* new EngineRefused({
          operation,
          reason: `its image did not start: ${machine.workloadError}`,
          image: 'unusable'
        })

      yield* noteVm(environment, operation, machine)
      yield* holdingPolicyOf(environment, movePolicy(environment, operation))
    })

  const nameAllowedHosts = (environment: string, operation: string) =>
    Effect.gen(function* () {
      const { policy } = yield* holdingPolicyOf(
        environment,
        Effect.flatMap(machineOf(environment), machine => policyOf(operation, machine))
      )

      const names = exactNames(policy.allowed)

      if (names.length > 0)
        yield* execute(environment, operation, {
          command: ['sh', '-c', nameHosts, 'sh', ...names],
          env: {},
          user: '0'
        })
    })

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

        const { stdoutB64, stderr } = yield* execute(
          command.environment,
          operation,
          readCommand(command.id, offset, command.user)
        )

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
          Option.some({ from: next, wait: bytes.length > 0 ? 0 : Math.min(Math.max(wait * 2, 100), 500) })
        ]
      })
    )

  /** Makes the machine that `body` asks for, as an Environment that has yet to start, with its policy in Egress. */
  const make = (
    operation: string,
    { runnerId, work, network }: Pick<EnvironmentSpec, 'runnerId' | 'work' | 'network'>,
    body: Readonly<Record<string, Schema.Json>>
  ) =>
    Effect.gen(function* () {
      const id = `env-${SecureRandom.uuidV4Unsafe()}`
      // It has no VM yet: until one starts, a random id holds its policy.
      const heldBy = VmId.make(Buffer.from(SecureRandom.randomBytesUnsafe(16)).toString('hex'))
      const { allowed, privateHosts, blocked } = network ?? noNetwork

      const policy: EnvironmentPolicy = {
        allowed,
        ...(privateHosts === undefined ? undefined : { privateHosts }),
        blocked,
        // An Egress from before spares knows none.
        work: work.kind === 'spare' ? { kind: 'other' } : workOf(work)
      }

      const asked = send(
        {
          method: 'POST',
          path: machinesPath,
          body: jsonBody({
            ...body,
            name: id,
            labels: present({
              [label.runner]: runnerId,
              ...workLabels(work),
              [label.policy]: heldBy,
              [label.restored]: 'from' in body ? 'yes' : undefined
            })
          })
        },
        slow
      ).pipe(
        // The name is new, so a conflict is with this very request, made before its answer was lost.
        Effect.filterOrElse(
          answered => succeeded(answered) || answered.status === 409,
          answered => imageRefusal(refusal(operation, answered))
        )
      )

      yield* Effect.acquireUseRelease(
        Effect.sync(() => beingMade.add(heldBy)),
        () =>
          setPolicy(operation, heldBy, policy).pipe(
            Effect.andThen(asked),
            Effect.onError(() => forgetPolicy(heldBy))
          ),
        () => Effect.sync(() => beingMade.delete(heldBy))
      )

      return { id, runnerId, work, state: 'created' } satisfies Environment
    })

  const create = (spec: EnvironmentSpec) =>
    make('create an Environment', spec, {
      image: spec.image,
      cpus: spec.cpus,
      memoryMb: spec.memory * 1024,
      // smolvm's default backend breaks Docker's own networks.
      networkBackend: 'virtio-net',
      ...mediatedNetwork,
      // Docker cannot use overlayfs on the VM's root, which is one.
      diskVolumes: ['/var/lib/docker'],
      mounts: (spec.mounts ?? []).map(({ source, target, writable }) => ({
        source,
        target,
        readonly: writable !== true
      })),
      env: spec.env ?? {}
    }).pipe(
      Effect.map((environment): Environment =>
        spec.mounts === undefined || spec.mounts.length === 0 ? environment : { ...environment, mounts: spec.mounts }
      )
    )

  return {
    create,
    save: (environment, file) =>
      Effect.gen(function* () {
        const operation = 'save an Environment'
        yield* execute(environment, operation, { command: ['sh', '-c', beforeSave], env: {}, user: '0' })
        yield* ask(
          environment,
          operation,
          { method: 'POST', path: `${machinePath(environment)}/checkpoint`, into: file },
          { within: slow }
        )
      }),
    restore: (file, spec) => make('start from a snapshot', spec, { from: file }),
    start: environment =>
      Effect.gen(function* () {
        const operation = 'start an Environment'
        yield* launch(environment, operation, 'start')
        yield* execute(environment, operation, allowLargeReservations)
        yield* execute(environment, operation, awaitReady)
        yield* nameAllowedHosts(environment, operation)
      }).pipe(Effect.catchTag('EngineRefused', refused => Effect.fail(imageRefusal(refused)))),
    trust: (environment, certificate) =>
      Effect.gen(function* () {
        const operation = "have an Environment trust its Runner's certificate"
        const { labels } = yield* liveMachine(environment)
        const isRestored = labels[label.restored] !== undefined
        const { stdoutB64 } = yield* execute(environment, operation, trustCertificate(certificate, { isRestored }))
        const refused = Buffer.from(stdoutB64, 'base64').toString('utf8').trim()

        if (refused !== '')
          yield* Effect.logWarning('environment_java_without_certificate', { environment, reason: refused })

        const user = yield* execute(environment, operation, dockerUser)
        yield* execute(environment, operation, offerCertificate(Buffer.from(user.stdoutB64, 'base64').toString('utf8')))

        yield* holdingPolicyOf(
          environment,
          changePolicy(environment, operation, policy => ({ ...policy, trusts: certificateId(certificate) }))
        )
      }),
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
      Effect.gen(function* () {
        const operation = 'resume an Environment'
        yield* launch(environment, operation, 'resume')
        yield* execute(environment, operation, clockSet(yield* Clock.currentTimeMillis))
      }),
    remove: environment =>
      Effect.gen(function* () {
        const operation = 'remove an Environment'
        const found = yield* send({ method: 'GET', path: machinePath(environment) })

        if (found.status === 404) return

        if (!succeeded(found)) return yield* refusal(operation, found)
        const { labels, mediationMachineId } = yield* decoded(Machine, operation, found)
        const answer = yield* send({ method: 'DELETE', path: `${machinePath(environment)}?force=true` })

        if (!succeeded(answer) && answer.status !== 404) return yield* refusal(operation, answer)
        yield* forgetPolicy(labels[label.policy])

        // Its start may have ended before the label named the VM.
        if (mediationMachineId !== labels[label.policy]) yield* forgetPolicy(mediationMachineId)
      }).pipe(removing => holdingPolicyOf(environment, removing)),
    list: labels =>
      Effect.map(machines, listed =>
        listed.flatMap(machine => {
          const environment = environmentOf(machine)

          return environment !== undefined && hasLabels(environment, labels) ? [environment] : []
        })
      ),
    run: (environment, spec) =>
      Effect.gen(function* () {
        const id = SecureRandom.uuidV4Unsafe()
        yield* execute(environment, 'run a command', startCommand(id, spec))

        return {
          environment,
          id,
          ...(spec.name === undefined ? undefined : { name: spec.name }),
          ...(spec.user === undefined ? undefined : { user: spec.user })
        }
      }),
    follow: (command, { from = 0 } = {}) => follow(command, from),
    noted: environment =>
      Effect.gen(function* () {
        const operation = 'list the commands of an Environment'
        const { stdoutB64 } = yield* execute(environment, operation, listCommands)
        const said = Buffer.from(stdoutB64, 'base64').toString('utf8')

        return (
          listedCommands(environment, said) ??
          (yield* new EngineRefused({ operation, reason: `its answer makes no sense: ${said.slice(0, 400)}` }))
        )
      }),
    readFile: (environment, path, limit) =>
      Effect.gen(function* () {
        const operation = 'read a file'
        yield* requireRunning(environment, operation)
        const answer = yield* send({ method: 'GET', path: filePath(environment, path), limit }, slow)

        if (!succeeded(answer)) {
          yield* liveMachine(environment)

          return yield* answer.status === 404
            ? new EnvironmentFileMissing({ environment, path })
            : refusal(operation, answer)
        }

        // A file's own content is always an octet-stream; JSON is a directory's listing.
        if (answer.type?.startsWith('application/json') === true)
          return yield* new EngineRefused({ operation, reason: `${path} is a directory` })

        if (answer.cut) return yield* new EnvironmentFileTooLarge({ path, limit })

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
      Effect.gen(function* () {
        const operation = 'assign an Environment'
        yield* relabel(
          environment,
          operation,
          Object.fromEntries(Object.entries(workLabels(work)).map(([key, value]) => [key, value ?? null]))
        )
        yield* changePolicy(environment, operation, ({ secrets, ...policy }) => ({
          ...policy,
          work: workOf(work),
          // Another Run has Secrets of its own.
          ...(secrets === undefined || work.runId !== policy.work.runId ? undefined : { secrets })
        }))
      }).pipe(assigning => holdingPolicyOf(environment, assigning)),
    lossOf,
    setNetwork: (environment, network) =>
      holdingPolicyOf(
        environment,
        changePolicy(environment, "change an Environment's network", ({ work, secrets, trusts }) => ({
          ...network,
          ...(trusts === undefined ? undefined : { trusts }),
          ...(secrets === undefined ? undefined : { secrets }),
          work
        }))
      ),
    setPorts: (environment, ports) =>
      Effect.asVoid(
        ask(environment, 'set the ports of an Environment', {
          method: 'PUT',
          path: `${machinePath(environment)}/ports`,
          body: jsonBody({
            ports: ports.map(({ host, guest }) => ({ host, guest, protocol: 'tcp' }))
          })
        })
      ),
    setSecrets: (environment, secrets) =>
      holdingPolicyOf(
        environment,
        changePolicy(environment, 'give an Environment its Secrets', policy => ({ ...policy, secrets }))
      ),
    secretRefusals: environment =>
      Effect.gen(function* () {
        const operation = 'say what an Environment was refused'
        const { heldBy } = yield* policyOf(operation, yield* machineOf(environment))

        return yield* whileEgressRestarts(egress.secretRefusals(heldBy))
      }),
    pushedImages: environment =>
      Effect.gen(function* () {
        const operation = 'say what images an Environment pushed'
        const { heldBy } = yield* policyOf(operation, yield* machineOf(environment))

        return yield* whileEgressRestarts(egress.pushedImages(heldBy))
      }),
    refusedHosts: environment =>
      Effect.gen(function* () {
        const { labels } = yield* machineOf(environment)
        const vm = Schema.decodeUnknownOption(VmId)(labels[label.policy])

        return Option.isNone(vm) ? [] : yield* egress.refusedHosts(vm.value)
      }),
    version: Effect.gen(function* () {
      const operation = 'say its version'
      const answer = yield* send({ method: 'GET', path: '/health' })

      return succeeded(answer)
        ? (yield* decoded(EngineHealth, operation, answer)).version
        : yield* refusal(operation, answer)
    }),
    egressStart: egress.start,
    forgetLeftPolicies: Effect.gen(function* () {
      const held = yield* egress.policies
      // Read between the two lists, so that each policy held then is of one being made or of a machine listed after.
      const inUse = new Set<string | null | undefined>(beingMade)

      for (const { labels, mediationMachineId } of yield* machines) {
        inUse.add(labels[label.policy])
        inUse.add(mediationMachineId)
      }

      yield* Effect.forEach(
        held.filter(vm => !inUse.has(vm)),
        forgetPolicy,
        { discard: true }
      )
    })
  }
}

/** The Engine whose API answers on `socket`, with every connection out of its Environments decided by `egress`. */
export const engineLayer = (socket: string, egress: EgressControl, host: VmHost = linuxVmHost) =>
  Layer.succeed(Engine, engineOver(socket, egress, host))
