import {
  type RunnerContainersOutsideSlice,
  runnerContainersOutsideSliceMaxLengths,
  type RunnerPriority,
  type RunnerProblemReport
} from '@kitman/core'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import type { ChildProcessSpawner } from 'effect/process'
import { runCommand } from './command'

/** `systemd-escape`: a `-` in a unit name nests a slice in its prefix's, so it and any byte outside [A-Za-z0-9:_.] become `\xNN`. */
const systemdEscape = (text: string) =>
  [...new TextEncoder().encode(text)]
    .map((byte, index) => {
      const char = String.fromCharCode(byte)

      return /[A-Za-z0-9:_]/u.test(char) || (char === '.' && index > 0)
        ? char
        : `\\x${byte.toString(16).padStart(2, '0')}`
    })
    .join('')

/** The name people read for Runner `runnerId`'s slice, as its service is `kitman-runner-<id>.service`. */
export const runnerSliceTitle = (runnerId: string) => `kitman-runner-${runnerId}`

/** The slice that holds Runner `runnerId`'s service, Verifications and Step scopes, beside the user's `app.slice`. */
export const runnerSliceName = (runnerId: string) => `${systemdEscape(runnerSliceTitle(runnerId))}.slice`

/**
 * The slice of the system's systemd for the containers a root Docker daemon starts for Runner `runnerId`, which cannot
 * join its user slice. Its `system-` prefix nests it in `system.slice`, where that daemon puts containers anyway.
 */
export const runnerSystemSliceName = (runnerId: string) => `system-${runnerSliceName(runnerId)}`

export const runnerSystemSliceCgroup = (runnerId: string) => `system.slice/${runnerSystemSliceName(runnerId)}`

/**
 * Where this Runner process runs, from its `/proc/self/cgroup`: in its slice, as its service outside it, or outside
 * its service, as from a terminal. None without a cgroup v2 path.
 */
export const runnerSlicePlacement = (procCgroup: string | undefined, runnerId: string) => {
  const path = procCgroup
    ?.split('\n')
    .find(line => line.startsWith('0::/'))
    ?.slice('0::/'.length)

  if (path === undefined) return undefined
  const parts = path.split('/')

  if (parts.at(-1) !== `kitman-runner-${runnerId}.service`) return 'outside_service' as const

  return parts.at(-2) === runnerSliceName(runnerId) ? ('in_slice' as const) : ('service_outside_slice' as const)
}

export type RunnerSlicePlacement = ReturnType<typeof runnerSlicePlacement>

/**
 * The cgroup v2 path, below the cgroup root, of the Runner's slice, from this process's `/proc/self/cgroup`: its
 * service's parent when it runs there, else, given `runnerId`, beside the systemd user manager it runs under. None
 * outside both, as on a machine without a systemd user manager.
 */
export const runnerSliceCgroup = (procCgroup: string | undefined, runnerId?: string) => {
  const path = procCgroup
    ?.split('\n')
    .find(line => line.startsWith('0::/'))
    ?.slice('0::/'.length)

  if (path === undefined) return undefined
  const parts = path.split('/')
  const service = /^kitman-runner-(.+)\.service$/u.exec(parts.at(-1) ?? '')?.[1]

  if (
    service !== undefined &&
    (runnerId === undefined || runnerId === service) &&
    parts.at(-2) === runnerSliceName(service)
  )
    return parts.slice(0, -1).join('/')

  const manager = parts.findIndex(part => /^user@\d+\.service$/u.test(part))

  return runnerId === undefined || manager === -1
    ? undefined
    : [...parts.slice(0, manager + 1), runnerSliceName(runnerId)].join('/')
}

/**
 * The Runner Problem for a Runner whose service runs outside its slice: installed before it had one, or, when
 * `overridden`, with a drop-in that sets another `Slice=`.
 */
export const runnerServiceOutsideSlice = (
  runnerId: string,
  cause: 'unit' | 'overridden' = 'unit'
): RunnerProblemReport => ({
  code: 'service_outside_slice',
  message: `The Runner's service runs outside its slice ${runnerSliceTitle(runnerId)}, so its Priority and any limit set on that slice miss the Runner's own process and its Verifications.`,
  fix:
    cause === 'overridden'
      ? `On the Runner's machine, remove the Slice= line from the drop-in that \`systemctl --user cat ${runnerSliceTitle(runnerId)}.service\` shows, then run \`kitman runner install --runner ${runnerId}\`.`
      : `On the Runner's machine, run \`kitman runner install --runner ${runnerId}\`, which moves its service into its slice, keeping the rest of it, and restarts it.`
})

/** The Priority a Runner runs at, none when it cannot tell, and why it is not the one its settings say. */
export type AppliedPriority = { readonly priority?: RunnerPriority; readonly notApplied?: string }

/**
 * Gives Runner `runnerId`'s slice the CPU weight of `priority`: `idle` for background, systemd's default for normal.
 * `--runtime` leaves Kitman's setting the one a reboot keeps. The slice holds every Step scope, so it covers the
 * Steps already running. `scoped`: this machine has a systemd user manager. `inEffect`: the Priority it last applied,
 * which its slice keeps when systemctl fails.
 */
export const applyRunnerPriority = (
  runnerId: string,
  priority: RunnerPriority,
  options: { readonly scoped: boolean; readonly platform?: NodeJS.Platform; readonly inEffect?: RunnerPriority }
): Effect.Effect<AppliedPriority, never, ChildProcessSpawner.ChildProcessSpawner> => {
  const platform = options.platform ?? process.platform

  if (platform !== 'linux')
    return Effect.succeed({
      priority: 'normal',
      notApplied: `Priority applies only on Linux with a systemd user manager, and this Runner runs on ${platform}`
    })

  if (!options.scoped)
    return Effect.succeed({
      priority: 'normal',
      notApplied:
        'its machine has no systemd user manager it can reach (`systemd-run --user --scope true` fails), such as without `loginctl enable-linger`'
    })

  return runCommand(
    'systemctl',
    [
      '--user',
      'set-property',
      '--runtime',
      runnerSliceName(runnerId),
      `CPUWeight=${priority === 'background' ? 'idle' : ''}`
    ],
    { timeout: '30 seconds' }
  ).pipe(
    Effect.as<AppliedPriority>({ priority }),
    Effect.catch(error =>
      Effect.succeed<AppliedPriority>({
        ...(options.inEffect === undefined ? undefined : { priority: options.inEffect }),
        notApplied: `\`systemctl --user set-property\` on its slice failed: ${error.message}`.slice(0, 500)
      })
    )
  )
}

/** The Docker daemon's cgroups, as `docker info` reports them. */
export type DockerDaemonCgroups = {
  readonly cgroupDriver: string
  readonly cgroupVersion: string
  readonly rootless: boolean
  /** The name of the machine it runs on. */
  readonly name: string
}

export const dockerDaemonCgroupsFormat = '{{.CgroupDriver}}\t{{.CgroupVersion}}\t{{json .SecurityOptions}}\t{{.Name}}'

/** The daemon's cgroups from `docker info --format` {@link dockerDaemonCgroupsFormat}; none from an empty answer. */
export const dockerDaemonCgroups = (info: string): DockerDaemonCgroups | undefined => {
  const [cgroupDriver = '', cgroupVersion = '', securityOptions = '', name = ''] = info.trim().split('\t')

  if (cgroupDriver === '') return undefined

  return { cgroupDriver, cgroupVersion, rootless: securityOptions.includes('name=rootless'), name }
}

/** Where this Runner's `docker` reaches its daemon: a Unix socket on its machine, or another scheme, such as ssh. */
export type DockerEndpoint =
  | { readonly kind: 'unix'; readonly path: string }
  | { readonly kind: 'other'; readonly scheme: string }

export const dockerEndpointOf = (host: string): DockerEndpoint =>
  host.startsWith('unix://')
    ? { kind: 'unix', path: host.slice('unix://'.length) }
    : { kind: 'other', scheme: host.split('://')[0] ?? host }

/** The endpoint this Runner's `docker` reaches: `DOCKER_HOST`, else the current context's; none without the docker CLI. */
export const dockerEndpoint: Effect.Effect<DockerEndpoint | undefined, never, ChildProcessSpawner.ChildProcessSpawner> =
  Effect.gen(function* () {
    const configured = yield* Config.String('DOCKER_HOST').pipe(
      Config.withDefault(''),
      Effect.orElseSucceed(() => '')
    )

    if (configured !== '') return dockerEndpointOf(configured)

    const host = yield* runCommand('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
      timeout: '10 seconds'
    }).pipe(Effect.option)

    return Option.getOrUndefined(
      Option.flatMap(host, value => (value.trim() === '' ? Option.none() : Option.some(dockerEndpointOf(value.trim()))))
    )
  })

/** Where a Docker daemon that runs as root listens; a rootless one listens in its user's own directory. */
const rootDockerSockets = ['/var/run/docker.sock', '/run/docker.sock']

/**
 * The socket through which this user reaches a Docker daemon that runs as root, which makes it root on the machine: one
 * of `usual`, or the one its `docker` uses when root owns it. On macOS only a socket root owns: Docker's daemon runs
 * in a VM there.
 */
export const reachedRootDockerSocket = (
  usual: readonly string[] = rootDockerSockets,
  platform: NodeJS.Platform = process.platform
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const endpoint = yield* dockerEndpoint
    const configured = endpoint?.kind === 'unix' && !usual.includes(endpoint.path) ? [endpoint.path] : []

    return yield* Effect.findFirst([...usual, ...configured], socket =>
      Effect.gen(function* () {
        const { uid } = yield* fs.stat(socket)

        if (!(platform === 'linux' && usual.includes(socket)) && Option.getOrUndefined(uid) !== 0) return false
        yield* fs.access(socket, { readable: true, writable: true })

        return true
      }).pipe(Effect.orElseSucceed(() => false))
    ).pipe(Effect.map(Option.getOrUndefined))
  })

/** What asking this Runner's Docker found: none there, a daemon that did not answer, or the daemon and its endpoint. */
export type DockerProbe =
  | { readonly kind: 'none' }
  | { readonly kind: 'unanswered'; readonly error: string; readonly socket: string }
  | { readonly kind: 'other'; readonly scheme: string }
  | {
      readonly kind: 'daemon'
      readonly daemon: DockerDaemonCgroups
      readonly socket: string
      readonly socketOwner: number | undefined
    }

/**
 * Asks the daemon at this Runner's Docker endpoint for its cgroups. No docker CLI, or no socket at its Unix endpoint,
 * is none; a daemon it reaches another way is not asked.
 */
export const probeDocker: Effect.Effect<
  DockerProbe,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> = Effect.gen(function* () {
  const endpoint = yield* dockerEndpoint

  if (endpoint === undefined) return { kind: 'none' }

  if (endpoint.kind === 'other') return endpoint

  const socket = yield* Effect.option((yield* FileSystem.FileSystem).stat(endpoint.path))

  if (Option.isNone(socket)) return { kind: 'none' }

  return yield* runCommand(
    'docker',
    ['--host', `unix://${endpoint.path}`, 'info', '--format', dockerDaemonCgroupsFormat],
    { timeout: '10 seconds' }
  ).pipe(
    Effect.map((info): DockerProbe => {
      const daemon = dockerDaemonCgroups(info)

      return daemon === undefined
        ? { kind: 'unanswered', error: 'it named no cgroup driver', socket: endpoint.path }
        : { kind: 'daemon', daemon, socket: endpoint.path, socketOwner: Option.getOrUndefined(socket.value.uid) }
    }),
    Effect.catch(error =>
      Effect.as(Effect.logWarning('runner_docker_unanswered', { error: error.message }), {
        kind: 'unanswered',
        error: error.reason === 'timed out' ? 'it timed out' : 'it failed',
        socket: endpoint.path
      } satisfies DockerProbe)
    )
  )
})

/** What says whether a Runner's containers can join its slice: its user manager, platform, user id and machine name. */
export type RunnerContainerOptions = {
  readonly scoped: boolean
  readonly platform?: NodeJS.Platform
  readonly uid?: number | undefined
  readonly hostname?: string | undefined
}

/** Where the containers a Runner's Steps and checks start go: in its slice, outside it and why, or unknown and why. */
export type RunnerContainerPlacement =
  | { readonly kind: 'none' }
  | { readonly kind: 'in_slice'; readonly cgroupParent: string }
  | {
      readonly kind: 'outside'
      readonly reason: string
      /** The slice of the system's systemd that tells their CPU time from other processes'; none where Docker has none. */
      readonly cgroupParent?: string
    }
  | { readonly kind: 'unknown'; readonly reason: string }

/**
 * Puts Runner `runnerId`'s containers in its slice where Docker can: a rootless daemon run by the Runner's own user, on
 * a Unix socket on its machine, naming that machine as its own, with systemd's cgroup driver on cgroup v2, starts them under that user's systemd
 * manager, which holds the slice. A root daemon puts a container only in its own systemd's slices, so on the Runner's
 * machine they go in the Runner's slice there.
 */
export const runnerContainerPlacement = (
  runnerId: string,
  probe: DockerProbe,
  options: RunnerContainerOptions
): RunnerContainerPlacement => {
  const platform = options.platform ?? process.platform

  if (probe.kind === 'none') return probe

  if (platform !== 'linux')
    return { kind: 'outside', reason: `a Runner has a slice only on Linux, and this one runs on ${platform}` }

  if (probe.kind === 'unanswered')
    return {
      kind: 'unknown',
      reason: `its Docker daemon did not answer \`docker info\` (${probe.error}), so it cannot tell where Docker puts them`
    }

  if (probe.kind === 'other')
    return {
      kind: 'outside',
      reason: `it reaches Docker over ${probe.scheme}, not a Unix socket on its machine, so the daemon may run on another machine, which its slice is not on`
    }

  const { daemon } = probe
  // A socket forwarded from another machine looks local; the daemon's machine name tells them apart.
  const onThisMachine = options.hostname !== undefined && daemon.name === options.hostname
  const placesInSlices = daemon.cgroupDriver === 'systemd' && daemon.cgroupVersion === '2'

  if (!daemon.rootless)
    return {
      kind: 'outside',
      reason:
        "its Docker daemon runs as root, under system.slice/docker.service, and puts a container only in a slice of the system's systemd, never in a user's; a rootless Docker of the Runner's user would put them in its slice",
      ...(onThisMachine && placesInSlices ? { cgroupParent: runnerSystemSliceName(runnerId) } : undefined)
    }

  if (!options.scoped)
    return { kind: 'outside', reason: 'its machine has no systemd user manager it can reach to hold its slice' }

  if (options.uid === undefined || probe.socketOwner !== options.uid)
    return {
      kind: 'outside',
      reason: "its rootless Docker daemon runs as another user, whose systemd manager does not hold the Runner's slice"
    }

  if (!onThisMachine)
    return {
      kind: 'outside',
      reason: `its Docker daemon names its machine ${daemon.name === '' ? 'nothing' : `"${daemon.name}"`}, not this one's${options.hostname === undefined ? '' : ` ("${options.hostname}")`}, so it may run on another machine, whose systemd does not hold the Runner's slice`
    }

  if (!placesInSlices)
    return {
      kind: 'outside',
      reason: `its rootless Docker daemon uses the ${daemon.cgroupDriver} cgroup driver on cgroup v${daemon.cgroupVersion}, and puts a container in the Runner's slice only with the systemd driver on cgroup v2`
    }

  return { kind: 'in_slice', cgroupParent: runnerSliceName(runnerId) }
}

const allContainers = 'The Docker containers its Steps and checks start'

/** Which containers a placement leaves outside the slice, and why; for one in the slice, what Docker cannot move there. */
export const containersOutsideSlice = (placement: RunnerContainerPlacement): RunnerContainersOutsideSlice[] => {
  switch (placement.kind) {
    case 'none':
      return []
    case 'outside':
      return [{ containers: allContainers, reason: placement.reason }]
    case 'unknown':
      return [
        {
          containers: `${allContainers} while Docker does not answer it`,
          reason: `${placement.reason}; it asks again before it starts another`,
          uncertain: true
        }
      ]
    case 'in_slice':
      return [
        {
          containers: "The builds `docker build` runs through Docker's built-in BuildKit",
          reason: 'BuildKit runs them inside the Docker daemon, which takes no cgroup parent for them from its client'
        },
        {
          containers:
            'The builds run by a buildx builder its Steps and checks did not create: one already running, or a remote or Kubernetes one',
          reason:
            'buildx runs them in that builder, wherever it was started, without asking Docker to create a container'
        },
        {
          containers:
            'Containers made before the Runner placed its containers, or by anything but its Steps and checks, that one of them starts again',
          reason: 'Docker keeps the cgroup parent a container was created with'
        }
      ]
  }
}

/** The cgroup parent a container started now goes in; none where Docker cannot put it in a slice of the Runner's. */
export type CgroupParent = Effect.Effect<string | undefined>

/** The Unix socket of the Docker daemon the Runner last found, and the parent that daemon puts its containers in. */
export type DockerTarget = { readonly socket: string | undefined; readonly cgroupParent: string | undefined }

/** Where this Runner's containers go as it runs, asked again as Docker changes, with what it found outside its slice. */
export type RunnerContainers = {
  /** The daemon a container started now goes to, and its parent there; asks Docker again first unless Docker last answered. */
  readonly target: Effect.Effect<DockerTarget>
  readonly cgroupParent: CgroupParent
  /** Keeps `outside` in its report for as long as it runs, unless the report already names every container as outside. */
  readonly noteOutside: (outside: RunnerContainersOutsideSlice) => Effect.Effect<void>
  readonly refresh: Effect.Effect<void>
  /** Which containers its slice does not limit now, and why. */
  readonly outsideSlice: () => readonly RunnerContainersOutsideSlice[]
}

const bounded = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)

export const makeRunnerContainers = (
  runnerId: string,
  probe: Effect.Effect<DockerProbe>,
  options: RunnerContainerOptions
): Effect.Effect<RunnerContainers> =>
  Effect.gen(function* () {
    let found = yield* probe
    let placement = runnerContainerPlacement(runnerId, found, options)
    const noted = new Map<string, RunnerContainersOutsideSlice>()
    const { containers: containersMax, reason: reasonMax } = runnerContainersOutsideSliceMaxLengths

    const refresh = Effect.map(probe, answer => {
      found = answer
      placement = runnerContainerPlacement(runnerId, answer, options)
    })

    const noteOutside = ({ containers, reason, uncertain }: RunnerContainersOutsideSlice) =>
      Effect.sync(() => {
        if (placement.kind === 'outside') return

        noted.set(containers, {
          containers: bounded(containers, containersMax),
          reason: bounded(reason, reasonMax),
          ...(uncertain === true ? { uncertain } : undefined)
        })
      })

    const target = Effect.gen(function* () {
      if (placement.kind !== 'in_slice' && placement.kind !== 'outside') yield* refresh

      if (placement.kind === 'unknown')
        yield* noteOutside({
          containers: 'The containers it may have started while Docker did not answer it',
          reason: placement.reason,
          uncertain: true
        })

      return {
        socket: found.kind === 'daemon' || found.kind === 'unanswered' ? found.socket : undefined,
        cgroupParent: placement.kind === 'in_slice' || placement.kind === 'outside' ? placement.cgroupParent : undefined
      } satisfies DockerTarget
    })

    return {
      target,
      cgroupParent: Effect.map(target, ({ cgroupParent }) => cgroupParent),
      noteOutside,
      refresh,
      outsideSlice: () => [
        ...containersOutsideSlice(placement).map(outside => ({
          ...outside,
          reason: bounded(outside.reason, reasonMax)
        })),
        ...noted.values()
      ]
    }
  })

export const cgroupParentArgs = (cgroupParent: string | undefined) =>
  cgroupParent === undefined ? [] : ['--cgroup-parent', cgroupParent]
