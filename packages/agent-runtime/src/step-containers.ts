import type { RunnerProblemReport } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import { ChildProcessSpawner } from 'effect/process'
import * as net from 'node:net'
import { runCommand } from './command'
import { dockerEndpoint, type DockerTarget, type RunnerContainers } from './runner-slice'
import { tempDirectoryScoped } from './temp-directory'

/** The label of what an agent created through Docker in one StepAttempt; removed when the attempt ends. */
export const stepAttemptDockerLabel = (attemptId: string) => `kitman.step-attempt.${attemptId}`

/** The label of what any StepAttempt of one Runner created, removed when the Runner starts after a crash. */
export const stepRunnerDockerLabel = (runnerId: string) => `kitman.step-runner.${runnerId}`

/** A label an agent sets on what it creates to hand it on past its Step, so the Step's end leaves it. */
export const handedOnDockerLabel = 'kitman.handed-on'

const createPath = /^\/(?:v[\d.]+\/)?(?:containers|networks|volumes)\/create(?:\?|$)/

const containerCreatePath = /^\/(?:v[\d.]+\/)?containers\/create(?:\?|$)/

// Docker hijacks an attach's connection for a stream, with or without an Upgrade header, and an exec's unless detached.
const attachPath = /^\/(?:v[\d.]+\/)?containers\/[^/]+\/attach(?:\?|$)/

const execStartPath = /^\/(?:v[\d.]+\/)?exec\/[^/]+\/start(?:\?|$)/

const crlf = Buffer.from('\r\n')

const headEnd = Buffer.from('\r\n\r\n')

const maxHead = 1024 * 1024

/** Upper bound on buffered Docker create/exec JSON request bodies to prevent unbounded memory growth / OOM. */
const defaultMaxBufferedBody = 16 * 1024 * 1024

const payloadTooLargeResponse = Buffer.from(
  'HTTP/1.1 413 Payload Too Large\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
  'latin1'
)

type Head = { readonly method: string; readonly path: string; readonly lines: readonly string[] }

const parseHead = (head: string): Head => {
  const [requestLine = '', ...lines] = head.split('\r\n')
  const [method = '', path = ''] = requestLine.split(' ')

  return { method, path, lines: [requestLine, ...lines] }
}

const header = (head: Head, name: string) =>
  head.lines
    .slice(1)
    .flatMap(line => {
      const at = line.indexOf(':')

      return at > 0 && line.slice(0, at).trim().toLowerCase() === name ? [line.slice(at + 1).trim()] : []
    })
    .at(0)

/** A complete chunked body at the start of `data`, decoded, and the bytes it took; `undefined` until all of it came. */
const decodeChunked = (data: Buffer) => {
  const parts: Buffer[] = []
  let at = 0

  for (;;) {
    const lineEnd = data.indexOf(crlf, at)

    if (lineEnd < 0) return undefined
    const size = Number.parseInt(data.subarray(at, lineEnd).toString().split(';')[0] ?? '', 16)

    at = lineEnd + 2

    if (size === 0 || Number.isNaN(size)) break

    if (data.length < at + size + 2) return undefined
    parts.push(data.subarray(at, at + size))
    at += size + 2
  }

  // Trailer lines up to an empty one.
  for (;;) {
    const lineEnd = data.indexOf(crlf, at)

    if (lineEnd < 0) return undefined
    const empty = lineEnd === at

    at = lineEnd + 2

    if (empty) break
  }

  return { body: Buffer.concat(parts), consumed: at }
}

const CreateBody = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

const detached = (body: Buffer) =>
  Option.match(Schema.decodeOption(CreateBody)(body.toString()), {
    onNone: () => false,
    onSome: parsed => parsed['Detach'] === true
  })

const JsonObject = Schema.Record(Schema.String, Schema.Unknown)

// Docker reads an absent or null object as empty.
const CreateObject = Schema.NullishOr(JsonObject)

const CgroupParentField = Schema.NullishOr(Schema.String)

const NumberField = Schema.NullishOr(Schema.Finite)

const HostConfigLimits = Schema.Struct({
  CpuQuota: Schema.optionalKey(NumberField),
  CpuPeriod: Schema.optionalKey(NumberField),
  NanoCpus: Schema.optionalKey(NumberField),
  CpuShares: Schema.optionalKey(NumberField),
  Memory: Schema.optionalKey(NumberField)
})

const decodeHostConfigLimits = Schema.decodeUnknownOption(HostConfigLimits)

type JsonRecord = (typeof JsonObject)['Type']

const defaultCpuPeriod = 100_000

const nanoCpusPerCore = 1_000_000_000

/** Default Docker container CPU (`HostConfig.NanoCpus`) and memory (`HostConfig.Memory`) caps injected by the proxy. */
export type ContainerResourceLimits = {
  /** CPU limit in nanocpus (1 CPU = 1e9). */
  readonly nanoCpus?: number | undefined
  /** Share of a contended CPU, over a higher one or none; applied beside a limit. */
  readonly cpuShares?: number | undefined
  /** Memory limit in bytes. */
  readonly memoryBytes?: number | undefined
}

const hasResourceLimits = (limits: ContainerResourceLimits | undefined) =>
  limits !== undefined &&
  ((limits.nanoCpus !== undefined && limits.nanoCpus > 0) ||
    (limits.memoryBytes !== undefined && limits.memoryBytes > 0))

type HostConfigPatch = {
  CgroupParent?: string
  CpuQuota?: number
  NanoCpus?: number
  CpuShares?: number
  Memory?: number
}

const boundedHostConfig = (
  currentHostConfig: JsonRecord,
  cgroupParent: string | undefined,
  resourceLimits: ContainerResourceLimits | undefined
): JsonRecord | undefined => {
  const limits = decodeHostConfigLimits(currentHostConfig)

  if (Option.isNone(limits)) return undefined

  const patches: HostConfigPatch = {}

  if (cgroupParent !== undefined) patches.CgroupParent = cgroupParent

  if (resourceLimits?.nanoCpus !== undefined && resourceLimits.nanoCpus > 0) {
    const budgetNanoCpus = Math.floor(resourceLimits.nanoCpus)
    const existingQuota = limits.value.CpuQuota
    const existingPeriod = limits.value.CpuPeriod
    const existingNano = limits.value.NanoCpus

    if (existingQuota !== undefined && existingQuota !== null && existingQuota > 0) {
      const period =
        existingPeriod !== undefined && existingPeriod !== null && existingPeriod > 0
          ? existingPeriod
          : defaultCpuPeriod

      const budgetQuota = Math.max(1_000, Math.floor((budgetNanoCpus / nanoCpusPerCore) * period))

      if (existingQuota > budgetQuota) patches.CpuQuota = budgetQuota
    } else if (
      existingNano === undefined ||
      existingNano === null ||
      existingNano <= 0 ||
      existingNano > budgetNanoCpus
    ) {
      patches.NanoCpus = budgetNanoCpus
    }
  }

  if (resourceLimits?.cpuShares !== undefined) {
    const existingShares = limits.value.CpuShares

    // Docker reads 0 as its default.
    if (
      existingShares === undefined ||
      existingShares === null ||
      existingShares <= 0 ||
      existingShares > resourceLimits.cpuShares
    )
      patches.CpuShares = resourceLimits.cpuShares
  }

  if (resourceLimits?.memoryBytes !== undefined && resourceLimits.memoryBytes > 0) {
    const budgetMemory = Math.floor(resourceLimits.memoryBytes)
    const existingMemory = limits.value.Memory

    if (
      existingMemory === undefined ||
      existingMemory === null ||
      existingMemory <= 0 ||
      existingMemory > budgetMemory
    ) {
      patches.Memory = budgetMemory
    }
  }

  return Object.keys(patches).length === 0 ? undefined : { ...currentHostConfig, ...patches }
}

const labelledAndPlaced = (
  body: Buffer,
  labels: Readonly<Record<string, string>>,
  cgroupParent: string | undefined,
  resourceLimits?: ContainerResourceLimits
) => {
  const parsed = Schema.decodeOption(CreateBody)(body.toString())

  if (Option.isNone(parsed)) return body

  const current = Schema.decodeUnknownOption(CreateObject)(parsed.value['Labels'])

  const hostConfig = Schema.decodeUnknownOption(CreateObject)(parsed.value['HostConfig'])

  const needsHostConfig = cgroupParent !== undefined || hasResourceLimits(resourceLimits)

  // Docker refuses these; rewriting them would let the create through.
  const refused =
    Option.isNone(current) ||
    (needsHostConfig &&
      (Option.isNone(hostConfig) ||
        (cgroupParent !== undefined && !Schema.is(CgroupParentField)(hostConfig.value?.['CgroupParent'])) ||
        (hasResourceLimits(resourceLimits) &&
          (!Schema.is(NumberField)(hostConfig.value?.['NanoCpus']) ||
            !Schema.is(NumberField)(hostConfig.value?.['Memory']) ||
            !Schema.is(NumberField)(hostConfig.value?.['CpuShares']) ||
            !Schema.is(NumberField)(hostConfig.value?.['CpuQuota']) ||
            !Schema.is(NumberField)(hostConfig.value?.['CpuPeriod'])))))

  if (refused) return body

  const given = current.value ?? {}

  const labelling = Object.keys(labels).length > 0 && !(handedOnDockerLabel in given)

  const updatedHostConfig = needsHostConfig
    ? boundedHostConfig(Option.getOrUndefined(hostConfig) ?? {}, cgroupParent, resourceLimits)
    : undefined

  if (!labelling && updatedHostConfig === undefined) return body

  return Buffer.from(
    JSON.stringify({
      ...parsed.value,
      ...(labelling ? { Labels: { ...given, ...labels } } : undefined),
      ...(updatedHostConfig === undefined ? undefined : { HostConfig: updatedHostConfig })
    })
  )
}

const buildPath = /^\/(?:v[\d.]+\/)?build(?:\?|$)/

/** A build request's head with its build containers in `cgroupParent`, over its own. */
const buildIn = (head: Head, cgroupParent: string): Head => {
  const [path = '', query = ''] = head.path.split(/\?(.*)/s)

  const isCgroupParent = (field: string) => {
    try {
      return decodeURIComponent((field.split('=')[0] ?? '').replaceAll('+', ' ')) === 'cgroupparent'
    } catch {
      return false
    }
  }

  const kept = query.split('&').filter(field => field !== '' && !isCgroupParent(field))
  const placed = `${path}?${[...kept, `cgroupparent=${encodeURIComponent(cgroupParent)}`].join('&')}`
  const [requestLine = '', ...lines] = head.lines
  const [method = '', , ...rest] = requestLine.split(' ')

  return { ...head, path: placed, lines: [[method, placed, ...rest].join(' '), ...lines] }
}

type State =
  | { readonly kind: 'head' }
  | { readonly kind: 'fixed'; remaining: number }
  | { readonly kind: 'chunk-size' }
  | { readonly kind: 'chunk-data'; remaining: number }
  | { readonly kind: 'trailer' }
  | {
      readonly kind: 'create' | 'container-create' | 'exec'
      readonly head: Head
      readonly length: number | 'chunked'
    }
  | { readonly kind: 'raw' }
  | { readonly kind: 'rejected' }

/**
 * Reads the Docker API requests a client sends on one connection and returns, read by read, what to send the daemon:
 * each request as it came, except that a container, network or volume it creates carries `labels`, and a container it
 * creates, or a build's, is put in `cgroupParent`, over its own. One whose labels hand it on keeps its labels. After a
 * request the daemon answers by taking over the connection, the rest passes as it is.
 * A request whose body it holds back is answered `100 Continue` through `answer` when its client waits for that.
 */
export const labelDockerRequests = (
  labels: Readonly<Record<string, string>>,
  answer: (reply: Buffer) => void = () => undefined,
  options: {
    readonly cgroupParent?: string
    readonly resourceLimits?: ContainerResourceLimits
    readonly maxBufferedBytes?: number
  } = {}
) => {
  const maxBufferedBytes = options.maxBufferedBytes ?? defaultMaxBufferedBody
  let pending: Buffer = Buffer.alloc(0)
  let state: State = { kind: 'head' }

  const rejectOverflow = () => {
    pending = Buffer.alloc(0)
    state = { kind: 'rejected' }
    answer(payloadTooLargeResponse)

    return false
  }

  const take = (count: number) => {
    const taken = pending.subarray(0, count)

    pending = pending.subarray(count)

    return taken
  }

  const step = (out: Buffer[]): boolean => {
    switch (state.kind) {
      case 'rejected': {
        pending = Buffer.alloc(0)

        return false
      }

      case 'raw': {
        if (pending.length === 0) return false
        out.push(take(pending.length))

        return true
      }

      case 'head': {
        const end = pending.indexOf(headEnd)

        if (end < 0) {
          if (pending.length > maxHead) state = { kind: 'raw' }

          return pending.length > maxHead
        }

        const taken = take(end + 4)
        const asSent = parseHead(taken.subarray(0, end).toString('latin1'))

        const head =
          asSent.method === 'POST' && buildPath.test(asSent.path) && options.cgroupParent !== undefined
            ? buildIn(asSent, options.cgroupParent)
            : asSent

        const raw = head === asSent ? taken : Buffer.from(`${head.lines.join('\r\n')}\r\n\r\n`, 'latin1')
        const chunked = /chunked/i.test(header(head, 'transfer-encoding') ?? '')
        const length = Number(header(head, 'content-length') ?? 0)

        const held =
          head.method === 'POST' && createPath.test(head.path)
            ? containerCreatePath.test(head.path)
              ? 'container-create'
              : 'create'
            : head.method === 'POST' && execStartPath.test(head.path)
              ? 'exec'
              : undefined

        if (header(head, 'upgrade') !== undefined || attachPath.test(head.path)) {
          out.push(raw)
          state = { kind: 'raw' }
        } else if (held !== undefined) {
          if (!chunked && length > maxBufferedBytes) return rejectOverflow()

          const continues = /100-continue/i.test(header(head, 'expect') ?? '')

          if (continues) answer(Buffer.from('HTTP/1.1 100 Continue\r\n\r\n', 'latin1'))
          state = {
            kind: held,
            head: continues ? { ...head, lines: head.lines.filter(line => !/^expect\s*:/i.test(line)) } : head,
            length: chunked ? 'chunked' : length
          }
        } else {
          out.push(raw)
          state = chunked
            ? { kind: 'chunk-size' }
            : length > 0
              ? { kind: 'fixed', remaining: length }
              : { kind: 'head' }
        }

        return true
      }

      case 'fixed':
      case 'chunk-data': {
        if (pending.length === 0) return false
        const taken = take(Math.min(state.remaining, pending.length))

        out.push(taken)
        state.remaining -= taken.length

        if (state.remaining === 0) state = state.kind === 'fixed' ? { kind: 'head' } : { kind: 'chunk-size' }

        return true
      }

      case 'chunk-size':
      case 'trailer': {
        const end = pending.indexOf(crlf)

        if (end < 0) {
          if (pending.length > maxHead) {
            state = { kind: 'raw' }

            return true
          }

          return false
        }

        const line = take(end + 2)

        out.push(line)

        if (state.kind === 'trailer') {
          if (end === 0) state = { kind: 'head' }
        } else {
          const size = Number.parseInt(line.toString('latin1').split(';')[0] ?? '', 16)

          state = size > 0 ? { kind: 'chunk-data', remaining: size + 2 } : { kind: 'trailer' }
        }

        return true
      }

      case 'create':
      case 'container-create':
      case 'exec': {
        const { kind, head, length } = state

        if (pending.length > maxBufferedBytes) return rejectOverflow()

        const decoded =
          length === 'chunked'
            ? decodeChunked(pending)
            : pending.length >= length
              ? { body: pending.subarray(0, length), consumed: length }
              : undefined

        if (decoded === undefined) return false
        take(decoded.consumed)

        const body =
          kind === 'exec'
            ? decoded.body
            : labelledAndPlaced(
                decoded.body,
                labels,
                kind === 'container-create' ? options.cgroupParent : undefined,
                kind === 'container-create' ? options.resourceLimits : undefined
              )

        const lines = head.lines.filter(
          (line, index) => index === 0 || !/^(content-length|transfer-encoding)\s*:/i.test(line)
        )

        out.push(Buffer.from([...lines, `Content-Length: ${body.length}`, '', ''].join('\r\n'), 'latin1'), body)
        state = kind === 'exec' && !detached(body) ? { kind: 'raw' } : { kind: 'head' }

        return true
      }
    }
  }

  return {
    push: (chunk: Uint8Array): Buffer[] => {
      if (state.kind === 'rejected') return []

      const isBufferingHeld = state.kind === 'create' || state.kind === 'container-create' || state.kind === 'exec'

      if (isBufferingHeld && pending.length + chunk.byteLength > maxBufferedBytes) {
        rejectOverflow()

        return []
      }

      pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk])
      const out: Buffer[] = []

      while (step(out));

      return out
    }
  }
}

/**
 * Serves `socket` as a Docker daemon, forwarding each connection to the daemon at `upstream` with what it creates
 * labelled and its containers in `cgroupParent`; closed with its scope.
 */
export const serveStepDocker = (input: {
  readonly upstream: string
  readonly socket: string
  readonly labels: Readonly<Record<string, string>>
  readonly cgroupParent?: string
  readonly resourceLimits?: ContainerResourceLimits
}) =>
  Effect.acquireRelease(
    Effect.callback<{ server: net.Server; open: Set<net.Socket> }, Error>(resume => {
      const open = new Set<net.Socket>()

      const server = net.createServer({ allowHalfOpen: true }, client => {
        const upstream = net.connect({ path: input.upstream, allowHalfOpen: true })

        const labeller = labelDockerRequests(input.labels, reply => client.write(reply), {
          ...(input.cgroupParent === undefined ? undefined : { cgroupParent: input.cgroupParent }),
          ...(input.resourceLimits === undefined ? undefined : { resourceLimits: input.resourceLimits })
        })

        for (const connection of [client, upstream]) {
          open.add(connection)
          connection.on('close', () => open.delete(connection))
        }

        client.on('data', data => {
          const writes = labeller.push(Buffer.from(data)).map(chunk => upstream.write(chunk))

          if (writes.includes(false)) client.pause()
        })
        upstream.on('drain', () => client.resume())
        client.on('end', () => upstream.end())
        upstream.pipe(client)
        client.on('error', () => upstream.destroy())
        upstream.on('error', () => client.destroy())
      })

      server.once('error', error => resume(Effect.fail(error)))
      server.listen(input.socket, () => resume(Effect.succeed({ server, open })))
    }),
    ({ server, open }) =>
      Effect.callback<void>(resume => {
        server.close(() => resume(Effect.void))
        open.forEach(connection => connection.destroy())
      })
  ).pipe(Effect.as(input.socket))

/** What the agents of a Runner create through Docker, labelled per StepAttempt so their Step's end removes it. */
export type StepContainers = {
  /** The environment that sends an attempt's Docker clients through its labelling socket, open for the scope. */
  readonly environment: (
    runnerId: string,
    attemptId: string
  ) => Effect.Effect<Readonly<Record<string, string>>, never, Scope.Scope>
  /** The environment that sends a host check's Docker clients through a socket that places what they create. */
  readonly checkEnvironment: (checkId: string) => Effect.Effect<Readonly<Record<string, string>>, never, Scope.Scope>
  /** Removes the containers, with their anonymous volumes, networks and volumes labelled `label`; whether all went. */
  readonly remove: (label: string) => Effect.Effect<boolean>
}

/**
 * The host Docker's StepContainers, which sends what agents and host checks create to the daemon `placement` last
 * found, where it says, and notes there when one cannot have its proxy. Without a Docker on a Unix socket they reach
 * Docker directly.
 */
export type DockerStepContainerOptions = {
  /** Default container CPU/RAM limits for containers created by agent Steps. */
  readonly stepLimits?: () => ContainerResourceLimits | undefined
  /** Default container CPU/RAM limits for containers created by host checks. */
  readonly checkLimits?: () => ContainerResourceLimits | undefined
}

export const dockerStepContainers = (
  placement?: RunnerContainers,
  options?: DockerStepContainerOptions
): Effect.Effect<StepContainers, never, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const endpoint = dockerEndpoint.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

    const target: Effect.Effect<DockerTarget> =
      placement?.target ??
      Effect.map(endpoint, found => ({
        socket: found?.kind === 'unix' ? found.path : undefined,
        cgroupParent: undefined
      }))

    const docker = (args: readonly string[]) =>
      runCommand('docker', args, { timeout: '2 minutes' }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )

    const ids = (listing: string) =>
      listing
        .split('\n')
        .map(line => line.trim())
        .filter(line => line !== '')

    const removeAll = (kind: 'container' | 'network' | 'volume', label: string) =>
      Effect.gen(function* () {
        const found = ids(
          yield* docker(
            [kind, 'ls', '--all', '--quiet', '--filter', `label=${label}`].filter(
              arg => kind === 'container' || arg !== '--all'
            )
          )
        )

        if (found.length === 0) return true

        yield* docker(
          kind === 'container' ? ['container', 'rm', '--force', '--volumes', ...found] : [kind, 'rm', ...found]
        )
        yield* Effect.logInfo('step_docker_removed', { of: label, kind, count: found.length })

        return true
      }).pipe(
        Effect.catch(error =>
          Effect.as(Effect.logWarning('step_docker_unremoved', { of: label, kind, error: error.message }), false)
        )
      )

    const unproxied = (of: string, error: string, placing: boolean) =>
      Effect.andThen(
        placement === undefined || !placing
          ? Effect.void
          : placement.noteOutside({
              containers:
                'The containers its Steps and checks may have started with Docker after their Docker proxy failed to open',
              reason: 'they reach Docker directly, without the proxy that places them; its log has the error',
              uncertain: true
            }),
        Effect.as(Effect.logWarning('step_docker_unlabelled', { of, error }), {})
      )

    // The daemon is asked for at each launch, so a Docker context switched as the Runner runs takes the next one there.
    const proxied = (labels: Readonly<Record<string, string>>, of: string, resourceLimits?: ContainerResourceLimits) =>
      Effect.gen(function* () {
        const { socket: upstream, cgroupParent } = yield* target

        if (
          upstream === undefined ||
          (Object.keys(labels).length === 0 && cgroupParent === undefined && !hasResourceLimits(resourceLimits))
        )
          return {}

        return yield* Effect.gen(function* () {
          const dir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-docker-' })

          const socket = yield* serveStepDocker({
            upstream,
            socket: `${dir}/docker.sock`,
            labels,
            ...(cgroupParent === undefined ? undefined : { cgroupParent }),
            ...(resourceLimits === undefined ? undefined : { resourceLimits })
          })

          return { DOCKER_HOST: `unix://${socket}` }
        }).pipe(Effect.catch(error => unproxied(of, String(error), cgroupParent !== undefined)))
      })

    return {
      environment: (runnerId, attemptId) =>
        proxied(
          { [stepAttemptDockerLabel(attemptId)]: '', [stepRunnerDockerLabel(runnerId)]: '' },
          attemptId,
          options?.stepLimits?.()
        ),
      // Unlabelled: a check's and a deploy's containers are not a Step's to reap.
      checkEnvironment: checkId => proxied({}, checkId, options?.checkLimits?.()),
      // Networks and volumes after the containers that use them.
      remove: label =>
        Effect.flatMap(endpoint, found =>
          found === undefined
            ? Effect.succeed(true)
            : Effect.map(
                Effect.all([removeAll('container', label), removeAll('network', label), removeAll('volume', label)], {
                  concurrency: 1
                }),
                removed => removed.every(Boolean)
              )
        )
    }
  })

/** Where the host Docker keeps its images, containers and volumes; `undefined` without Docker. */
export const dockerRootDirectory = runCommand('docker', ['info', '--format', '{{.DockerRootDir}}'], {
  timeout: '10 seconds'
}).pipe(
  Effect.map(directory => directory.trim() || undefined),
  Effect.orElseSucceed(() => undefined)
)

/** One filesystem: the paths of the Runner's on it, and its free and whole size in bytes. */
export type DiskSpace = { readonly paths: readonly string[]; readonly available: number; readonly size: number }

const gib = 1024 ** 3

export const shownGib = (bytes: number) => `${(bytes / gib).toFixed(1)} GiB`

export type DiskSpaceTier = 'ok' | 'disk_nearly_full' | 'disk_low'

export type DiskSpaceAssessment = {
  readonly tier: DiskSpaceTier
  readonly problem: RunnerProblemReport | undefined
}

/**
 * Concurrency-scaled two-tier disk thresholds for a disk, capped for small disks:
 * - warn (`disk_nearly_full`): min(max(15 GiB, concurrency * 5 GiB), disk.size * 0.15)
 * - pause (`disk_low`):        min(max(10 GiB, concurrency * 3 GiB), disk.size * 0.10)
 */
export const diskSpaceThresholds = (disk: Pick<DiskSpace, 'size'>, concurrency = 1) => {
  const slots = Math.max(1, Math.trunc(concurrency))

  return {
    warn: Math.min(Math.max(15 * gib, slots * 5 * gib), disk.size * 0.15),
    low: Math.min(Math.max(10 * gib, slots * 3 * gib), disk.size * 0.1)
  }
}

export const describeDisks = (disks: readonly DiskSpace[]) =>
  disks
    .map(
      disk =>
        `${shownGib(disk.available)} free of ${shownGib(disk.size)} where ${disk.paths.join(', ')} ${disk.paths.length === 1 ? 'is' : 'are'}`
    )
    .join('; ')

export const clampDiskMessage = (message: string) => (message.length <= 500 ? message : `${message.slice(0, 499)}…`)

const diskSpaceFix =
  "Free space on the Runner's host, such as with `docker container prune`, `docker volume prune` and `docker image prune` for what nothing uses, or give it a larger disk."

/** Two-tier concurrency-scaled disk guard: pauses claiming on `disk_low`, warns on `disk_nearly_full`. */
export const assessDiskSpace = (disks: readonly DiskSpace[], concurrency = 1): DiskSpaceAssessment => {
  const low = disks.filter(disk => disk.available < diskSpaceThresholds(disk, concurrency).low)

  if (low.length > 0)
    return {
      tier: 'disk_low',
      problem: {
        code: 'disk_low',
        message: clampDiskMessage(
          `The disk is too low, so this Runner paused claiming new work until free space recovers: ${describeDisks(low)}.`
        ),
        fix: diskSpaceFix
      }
    }

  const nearlyFull = disks.filter(disk => disk.available < diskSpaceThresholds(disk, concurrency).warn)

  if (nearlyFull.length > 0)
    return {
      tier: 'disk_nearly_full',
      problem: {
        code: 'disk_nearly_full',
        message: clampDiskMessage(
          `The disk is nearly full, so checks and Steps may fail on it: ${describeDisks(nearlyFull)}.`
        ),
        fix: diskSpaceFix
      }
    }

  return { tier: 'ok', problem: undefined }
}

/** The Runner Problem for a filesystem below its concurrency-scaled warn or pause threshold. */
export const diskSpaceProblem = (disks: readonly DiskSpace[], concurrency = 1): RunnerProblemReport | undefined =>
  assessDiskSpace(disks, concurrency).problem

/** The disks `paths` are on, from `df`'s POSIX lines in KiB, one per filesystem; a missing path is left out. */
export const diskSpaceFromDf = (listing: string, paths: readonly string[]): DiskSpace[] => {
  const disks = new Map<string, { paths: string[]; available: number; size: number }>()

  listing
    .split('\n')
    .slice(1)
    .filter(line => line.trim() !== '')
    .forEach((line, index) => {
      // A filesystem's name may hold spaces, so its numbers are found from the capacity on.
      const [, size, available, mountPoint] = /^.*?\s+(\d+)\s+\d+\s+(\d+)\s+\d+%\s+(.*)$/.exec(line.trim()) ?? []
      const path = paths[index]

      if (path === undefined || size === undefined || available === undefined || mountPoint === undefined) return
      const disk = disks.get(mountPoint)

      if (disk === undefined)
        disks.set(mountPoint, { paths: [path], available: Number(available) * 1024, size: Number(size) * 1024 })
      else disk.paths.push(path)
    })

  return [...disks.values()]
}

/** Measures the free space of the filesystems `paths` are on; nothing for a path `df` cannot tell of. */
export const diskSpaceMeter = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const measure = (path: string) =>
    Effect.gen(function* () {
      if (!(yield* fs.exists(path))) return []

      const listing = yield* runCommand('df', ['-P', '-k', '--', path], { timeout: '10 seconds' }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )

      return listing
        .split('\n')
        .filter(line => line.trim() !== '')
        .slice(1, 2)
        .map(line => ({ path, line }))
    }).pipe(Effect.orElseSucceed(() => []))

  return (paths: readonly string[]) =>
    Effect.map(Effect.forEach(paths, measure, { concurrency: 'unbounded' }), measured => {
      const found = measured.flat()

      return diskSpaceFromDf(
        ['', ...found.map(({ line }) => line)].join('\n'),
        found.map(({ path }) => path)
      )
    })
})
