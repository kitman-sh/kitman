import type { RunnerProblemReport } from '@kitman/core'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import { ChildProcessSpawner } from 'effect/process'
import * as net from 'node:net'
import { runCommand } from './command'
import { tempDirectoryScoped } from './temp-directory'

/** The label of what an agent created through Docker in one StepAttempt; removed when the attempt ends. */
export const stepAttemptDockerLabel = (attemptId: string) => `kitman.step-attempt.${attemptId}`

/** The label of what any StepAttempt of one Runner created, removed when the Runner starts after a crash. */
export const stepRunnerDockerLabel = (runnerId: string) => `kitman.step-runner.${runnerId}`

/** A label an agent sets on what it creates to hand it on past its Step, so the Step's end leaves it. */
export const handedOnDockerLabel = 'kitman.handed-on'

const createPath = /^\/(?:v[\d.]+\/)?(?:containers|networks|volumes)\/create(?:\?|$)/

// Docker hijacks an attach's connection for a stream, with or without an Upgrade header, and an exec's unless detached.
const attachPath = /^\/(?:v[\d.]+\/)?containers\/[^/]+\/attach(?:\?|$)/

const execStartPath = /^\/(?:v[\d.]+\/)?exec\/[^/]+\/start(?:\?|$)/

const crlf = Buffer.from('\r\n')

const headEnd = Buffer.from('\r\n\r\n')

const maxHead = 1024 * 1024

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

const Labels = Schema.Record(Schema.String, Schema.Unknown)

const labelled = (body: Buffer, labels: Readonly<Record<string, string>>) => {
  const parsed = Schema.decodeOption(CreateBody)(body.toString())

  if (Option.isNone(parsed)) return body
  const current = Option.getOrElse(Schema.decodeUnknownOption(Labels)(parsed.value['Labels']), () => ({}))

  if (handedOnDockerLabel in current) return body

  return Buffer.from(JSON.stringify({ ...parsed.value, Labels: { ...current, ...labels } }))
}

type State =
  | { readonly kind: 'head' }
  | { readonly kind: 'fixed'; remaining: number }
  | { readonly kind: 'chunk-size' }
  | { readonly kind: 'chunk-data'; remaining: number }
  | { readonly kind: 'trailer' }
  | { readonly kind: 'create' | 'exec'; readonly head: Head; readonly length: number | 'chunked' }
  | { readonly kind: 'raw' }

/**
 * Reads the Docker API requests a client sends on one connection and returns, read by read, what to send the daemon:
 * each request as it came, except that a container, network or volume it creates carries `labels`. One whose labels
 * hand it on is left as it is. After a request the daemon answers by taking over the connection, the rest passes as it is.
 * A request whose body it holds back is answered `100 Continue` through `answer` when its client waits for that.
 */
export const labelDockerRequests = (
  labels: Readonly<Record<string, string>>,
  answer: (reply: Buffer) => void = () => undefined
) => {
  let pending: Buffer = Buffer.alloc(0)
  let state: State = { kind: 'head' }

  const take = (count: number) => {
    const taken = pending.subarray(0, count)

    pending = pending.subarray(count)

    return taken
  }

  const step = (out: Buffer[]): boolean => {
    switch (state.kind) {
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

        const raw = take(end + 4)
        const head = parseHead(raw.subarray(0, end).toString('latin1'))
        const chunked = /chunked/i.test(header(head, 'transfer-encoding') ?? '')
        const length = Number(header(head, 'content-length') ?? 0)

        const held =
          head.method === 'POST' && createPath.test(head.path)
            ? 'create'
            : head.method === 'POST' && execStartPath.test(head.path)
              ? 'exec'
              : undefined

        if (header(head, 'upgrade') !== undefined || attachPath.test(head.path)) {
          out.push(raw)
          state = { kind: 'raw' }
        } else if (held !== undefined) {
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

        if (end < 0) return false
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
      case 'exec': {
        const { kind, head, length } = state

        const decoded =
          length === 'chunked'
            ? decodeChunked(pending)
            : pending.length >= length
              ? { body: pending.subarray(0, length), consumed: length }
              : undefined

        if (decoded === undefined) return false
        take(decoded.consumed)
        const body = kind === 'create' ? labelled(decoded.body, labels) : decoded.body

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
      pending = Buffer.concat([pending, chunk])
      const out: Buffer[] = []

      while (step(out));

      return out
    }
  }
}

/**
 * Serves `socket` as a Docker daemon, forwarding each connection to the daemon at `upstream` with what it creates
 * labelled; closed with its scope.
 */
export const serveStepDocker = (input: {
  readonly upstream: string
  readonly socket: string
  readonly labels: Readonly<Record<string, string>>
}) =>
  Effect.acquireRelease(
    Effect.callback<{ server: net.Server; open: Set<net.Socket> }, Error>(resume => {
      const open = new Set<net.Socket>()

      const server = net.createServer({ allowHalfOpen: true }, client => {
        const upstream = net.connect({ path: input.upstream, allowHalfOpen: true })
        const labeller = labelDockerRequests(input.labels, reply => client.write(reply))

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
  /** Removes the containers, with their anonymous volumes, networks and volumes labelled `label`; whether all went. */
  readonly remove: (label: string) => Effect.Effect<boolean>
}

const unixPath = (host: string) => (host.startsWith('unix://') ? host.slice('unix://'.length) : undefined)

/**
 * The Unix socket of the daemon this Runner's `docker` reaches: `DOCKER_HOST`, else the current context's.
 * `undefined` without one, or for a daemon reached another way, which the Runner cannot stand in front of.
 */
const dockerSocket = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
  Effect.gen(function* () {
    const configured = yield* Config.String('DOCKER_HOST').pipe(
      Config.withDefault(''),
      Effect.orElseSucceed(() => '')
    )

    if (configured !== '') return unixPath(configured)

    const host = yield* runCommand('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
      timeout: '10 seconds'
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.option)

    return Option.getOrUndefined(Option.flatMap(host, value => Option.fromUndefinedOr(unixPath(value.trim()))))
  })

/** The host Docker's StepContainers; `undefined` where the Runner has no Docker on a Unix socket. */
export const dockerStepContainers: Effect.Effect<
  StepContainers | undefined,
  never,
  FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const upstream = yield* dockerSocket(spawner)

  if (upstream === undefined) return undefined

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

  return {
    environment: (runnerId, attemptId) =>
      Effect.gen(function* () {
        const dir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-docker-' })

        const socket = yield* serveStepDocker({
          upstream,
          socket: `${dir}/docker.sock`,
          labels: { [stepAttemptDockerLabel(attemptId)]: '', [stepRunnerDockerLabel(runnerId)]: '' }
        })

        return { DOCKER_HOST: `unix://${socket}` }
      }).pipe(
        Effect.catch(error =>
          Effect.as(Effect.logWarning('step_docker_unlabelled', { attempt: attemptId, error: String(error) }), {})
        )
      ),
    // Networks and volumes after the containers that use them.
    remove: label =>
      Effect.map(
        Effect.all([removeAll('container', label), removeAll('network', label), removeAll('volume', label)], {
          concurrency: 1
        }),
        removed => removed.every(Boolean)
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

const shown = (bytes: number) => `${(bytes / gib).toFixed(1)} GiB`

/** The Runner Problem for a filesystem with less free than 10 GiB or a tenth of it, whichever is less. */
export const diskSpaceProblem = (disks: readonly DiskSpace[]): RunnerProblemReport | undefined => {
  const full = disks.filter(disk => disk.available < Math.min(10 * gib, disk.size / 10))

  if (full.length === 0) return undefined

  const message = `The disk is nearly full, so checks and Steps may fail on it: ${full
    .map(
      disk =>
        `${shown(disk.available)} free of ${shown(disk.size)} where ${disk.paths.join(', ')} ${disk.paths.length === 1 ? 'is' : 'are'}`
    )
    .join('; ')}.`

  return {
    code: 'disk_nearly_full',
    message: message.length <= 500 ? message : `${message.slice(0, 499)}…`,
    fix: "Free space on the Runner's host, such as with `docker container prune`, `docker volume prune` and `docker image prune` for what nothing uses, or give it a larger disk."
  }
}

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
