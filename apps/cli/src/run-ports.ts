// oxlint-disable-next-line effecttsgo/node-builtin-import -- atomic write requires fsync before rename and synchronous cleanup on failure
import { closeSync, constants, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import {
  CommandEvent,
  type EngineValue,
  type Environment,
  type EnvironmentPort
} from '@kitman/agent-runtime/environment/engine'
import { readKept } from '@kitman/agent-runtime/kept-file'
import type { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'
import * as Stream from 'effect/Stream'
import { CliError } from './errors'
import { engineOf, OpenRunnerEngine } from './runner-engine'
import { findRunEnvironment, withResumedEnvironment } from './run-terminal'

export type ListeningPort = {
  readonly port: number
  readonly address: string
  readonly family: 'tcp4' | 'tcp6'
  /** True when the server binds only to the guest's loopback (`127.0.0.0/8` or `::1`). */
  readonly loopbackOnly: boolean
  /** Local loopback port forwarding to this guest port, if open. */
  readonly host?: number
  readonly url?: string
}

const decodeIpv4Hex = (hex: string) => {
  if (!/^[0-9a-fA-F]{8}$/u.test(hex)) return undefined

  const octets = [
    Number.parseInt(hex.slice(6, 8), 16),
    Number.parseInt(hex.slice(4, 6), 16),
    Number.parseInt(hex.slice(2, 4), 16),
    Number.parseInt(hex.slice(0, 2), 16)
  ]

  return octets.join('.')
}

const decodeAddress = (hex: string, family: 'tcp4' | 'tcp6') => {
  const upper = hex.toUpperCase()

  if (family === 'tcp4') {
    const address = decodeIpv4Hex(upper)

    return address === undefined ? undefined : { address, loopbackOnly: address.startsWith('127.') }
  }

  if (upper.length !== 32) return undefined

  if (upper === '00000000000000000000000000000000') return { address: '::', loopbackOnly: false }

  if (upper === '00000000000000000000000001000000') return { address: '::1', loopbackOnly: true }

  if (upper.startsWith('0000000000000000FFFF0000')) {
    const mapped = decodeIpv4Hex(upper.slice(24))

    return mapped === undefined ? undefined : { address: mapped, loopbackOnly: mapped.startsWith('127.') }
  }

  return { address: '::', loopbackOnly: false }
}

/** Parses `/proc/net/tcp` or `/proc/net/tcp6` content and returns TCP LISTEN sockets. */
export const parseProcNetTcp = (content: string, family: 'tcp4' | 'tcp6'): readonly ListeningPort[] => {
  const result: ListeningPort[] = []

  for (const rawLine of content.split('\n').slice(1)) {
    const parts = rawLine.trim().split(/\s+/u)

    if (parts[3]?.toUpperCase() !== '0A') continue
    const local = parts[1]

    if (local === undefined) continue
    const sep = local.indexOf(':')

    if (sep === -1) continue
    const addrHex = local.slice(0, sep)
    const portHex = local.slice(sep + 1)
    const port = Number.parseInt(portHex, 16)

    if (!Number.isInteger(port) || port < 1 || port > 65535) continue
    const decoded = decodeAddress(addrHex, family)

    if (decoded === undefined) continue
    result.push({ port, address: decoded.address, family, loopbackOnly: decoded.loopbackOnly })
  }

  return result
}

/** Merges tcp4/tcp6 listeners, deduplicating by port and preferring non-loopback entries. */
export const mergeListeningPorts = (
  entries: readonly ListeningPort[],
  forwarded: readonly EnvironmentPort[] = []
): readonly ListeningPort[] => {
  const byPort = new Map<number, ListeningPort>()

  for (const entry of entries) {
    const existing = byPort.get(entry.port)

    if (existing === undefined || (existing.loopbackOnly && !entry.loopbackOnly)) byPort.set(entry.port, entry)
  }

  const forwardedByGuest = new Map(forwarded.map(({ guest, host }) => [guest, host]))

  return [...byPort.values()]
    .toSorted((left, right) => left.port - right.port)
    .map(entry => {
      const host = forwardedByGuest.get(entry.port)

      return host === undefined ? entry : { ...entry, host, url: `http://127.0.0.1:${host}` }
    })
}

const tcpMarker = '---KITMAN-TCP6---'

/** Reads `/proc/net/tcp` and `/proc/net/tcp6` inside a running Environment and returns listening TCP ports. */
export const listEnvironmentListeningPorts = (engine: EngineValue, environmentId: string) =>
  Effect.gen(function* () {
    const command = yield* engine.run(environmentId, {
      command: [
        'sh',
        '-c',
        `cat /proc/net/tcp 2>/dev/null; printf '\\n${tcpMarker}\\n'; cat /proc/net/tcp6 2>/dev/null || true`
      ],
      user: '0'
    })

    const chunks: Uint8Array[] = []
    let exitCode: number | undefined

    yield* engine.follow(command).pipe(
      Stream.runForEach(event =>
        Effect.sync(() => {
          CommandEvent.$match(event, {
            Output: ({ bytes }) => {
              chunks.push(bytes)
            },
            Exited: ({ exit }) => {
              exitCode = exit.exitCode
            }
          })
        })
      )
    )

    if (exitCode !== undefined && exitCode !== 0)
      return yield* new CliError({
        message: `Could not read listening ports in Environment ${environmentId} (exit code ${exitCode}).`
      })

    const output = new TextDecoder().decode(Buffer.concat(chunks))
    const [tcp4 = '', tcp6 = ''] = output.split(tcpMarker)

    return mergeListeningPorts([...parseProcNetTcp(tcp4, 'tcp4'), ...parseProcNetTcp(tcp6, 'tcp6')])
  }).pipe(Effect.mapError(error => (error instanceof CliError ? error : new CliError({ message: error.message }))))

/** Allocates a free ephemeral TCP port bound strictly to `127.0.0.1`; tests substitute a stub. */
export const FreeLoopbackPort = Context.Reference<Effect.Effect<number, CliError>>('kitman/cli/FreeLoopbackPort', {
  defaultValue: () =>
    Effect.callback<number, CliError>(resume => {
      const server = createServer()

      server.once('error', error => {
        resume(Effect.fail(new CliError({ message: `Could not pick a free loopback port: ${String(error)}` })))
      })

      server.listen(0, '127.0.0.1', () => {
        const parsed = Schema.decodeUnknownOption(Schema.Struct({ port: Schema.Int }))(server.address())

        server.close(() => {
          Option.match(parsed, {
            onSome: ({ port }) => resume(Effect.succeed(port)),
            onNone: () => resume(Effect.fail(new CliError({ message: 'Could not read the chosen loopback port.' })))
          })
        })
      })
    })
})

export const SavedPortEntry = Schema.Struct({
  runId: Schema.String,
  environmentId: Schema.String,
  guest: Schema.Int,
  host: Schema.Int
})

export type SavedPortEntry = typeof SavedPortEntry.Type

const SavedPortsFile = Schema.fromJsonString(
  Schema.Struct({
    ports: Schema.Array(SavedPortEntry)
  })
)

export const openPortsFile = (engineDirectory: string) => `${engineDirectory}/open-ports.json`

const LockHoldLimit = '45 seconds'

const LockWaitLimitMs = 60_000

const LockPollInterval = '25 millis'

const SqliteBusy = 5

const localLocks = new Map<string, Semaphore.Semaphore>()

const localLockFor = (lockPath: string) => {
  const existing = localLocks.get(lockPath)

  if (existing !== undefined) return existing
  const created = Semaphore.makeUnsafe(1)
  localLocks.set(lockPath, created)

  return created
}

const tryOpenPortsLock = (lockPath: string) =>
  Effect.try({
    try: () => {
      const lock = new DatabaseSync(lockPath)

      try {
        lock.exec('BEGIN EXCLUSIVE')

        return lock
      } catch (error) {
        lock.close()

        if (Predicate.hasProperty(error, 'errcode') && error.errcode === SqliteBusy) return undefined

        throw error
      }
    },
    catch: error =>
      new CliError({
        message: `Could not lock ${lockPath}: ${error instanceof Error ? error.message : String(error)}`
      })
  })

const acquireOpenPortsLock = (lockPath: string) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + LockWaitLimitMs

    while (true) {
      const lock = yield* tryOpenPortsLock(lockPath)

      if (lock !== undefined) return lock

      if ((yield* Clock.currentTimeMillis) >= deadline)
        return yield* new CliError({
          message: `Another kitman process kept ${lockPath} for ${LockWaitLimitMs / 1000} seconds`
        })

      yield* Effect.interruptible(Effect.sleep(LockPollInterval))
    }
  })

/**
 * Serializes updates to `open-ports.json` and the Environment port list it mirrors across fibers and OS processes.
 * Uses SQLite's exclusive lock on `${file}.lock`, matching `auth-lock.ts`: the OS releases it if the holder crashes.
 */
const withOpenPortsLock = <A, E, R>(file: string, use: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const lockPath = `${path.resolve(file)}.lock`

    yield* fs
      .makeDirectory(path.dirname(lockPath), { recursive: true })
      .pipe(
        Effect.mapError(
          error => new CliError({ message: `Could not create directory for ${lockPath}: ${error.message}` })
        )
      )

    return yield* localLockFor(lockPath).withPermits(1)(
      Effect.acquireUseRelease(
        acquireOpenPortsLock(lockPath),
        () =>
          use.pipe(
            Effect.timeoutOrElse({
              duration: LockHoldLimit,
              orElse: () => Effect.fail(new CliError({ message: `Gave up updating ${file} after ${LockHoldLimit}` }))
            })
          ),
        lock => Effect.sync(() => lock.close())
      )
    )
  })

const readSavedPorts = (file: string) =>
  Effect.map(
    readKept({ file, schema: SavedPortsFile, unreadable: 'open_ports_file_unreadable' }),
    kept => kept?.ports ?? []
  )

const writeSavedPortsUnlocked = (file: string, next: readonly SavedPortEntry[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const text = yield* Schema.encodeEffect(SavedPortsFile)({ ports: next }).pipe(
      Effect.mapError(error => new CliError({ message: `Could not encode open ports file: ${error.message}` }))
    )

    const tempPath = `${file}.${process.pid}.${SecureRandom.uuidV4Unsafe()}.next`

    yield* fs
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(
        Effect.mapError(error => new CliError({ message: `Could not create directory for ${file}: ${error.message}` }))
      )

    yield* Effect.try({
      try: () => {
        let fd: number | undefined

        try {
          fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
          writeFileSync(fd, text, 'utf8')
          fsyncSync(fd)
          closeSync(fd)
          fd = undefined
          renameSync(tempPath, file)
        } catch (error) {
          if (fd !== undefined) {
            try {
              closeSync(fd)
            } catch {
              // Best effort cleanup before rethrowing the write error.
            }
          }

          rmSync(tempPath, { force: true })

          throw error
        }
      },
      catch: error =>
        new CliError({
          message: `Could not write ${file}: ${error instanceof Error ? error.message : String(error)}`
        })
    })
  })

const saveOpenedPortUnlocked = (file: string, entry: SavedPortEntry) =>
  Effect.gen(function* () {
    const previous = yield* readSavedPorts(file)

    const next = [
      ...previous.filter(item => !(item.environmentId === entry.environmentId && item.guest === entry.guest)),
      entry
    ]

    yield* writeSavedPortsUnlocked(file, next)
  })

const removeSavedPortUnlocked = (file: string, environmentId: string, guest: number) =>
  Effect.gen(function* () {
    const previous = yield* readSavedPorts(file)
    const next = previous.filter(item => !(item.environmentId === environmentId && item.guest === guest))

    if (next.length !== previous.length) yield* writeSavedPortsUnlocked(file, next)
  })

const refreshEnvironment = (engine: EngineValue, runnerId: string, runId: string, environmentId: string) =>
  engine.list({ runnerId, kind: 'agent', runId }).pipe(
    Effect.mapError(error => new CliError({ message: error.message })),
    Effect.flatMap(listed => {
      const fresh = listed.find(item => item.id === environmentId)

      return fresh === undefined || fresh.state === 'stopped'
        ? Effect.fail(new CliError({ message: `Environment ${environmentId} is no longer running.` }))
        : Effect.succeed(fresh)
    })
  )

const isPortInUse = (error: { readonly message: string }) => /PORT_IN_USE|already in use/iu.test(error.message)

/**
 * Reconciles persisted open loopback ports against the Engine: drops entries whose Environment ended or was removed,
 * and re-applies missing mappings on live Environments (for example after a Runner or Engine restart).
 */
export const reconcileOpenPorts = (engine: EngineValue, file: string, runnerId: string) =>
  Effect.gen(function* () {
    const setPorts = engine.setPorts

    if (setPorts === undefined) return

    yield* withOpenPortsLock(
      file,
      Effect.gen(function* () {
        const saved = yield* readSavedPorts(file)

        if (saved.length === 0) return

        const listed = yield* engine.list({ runnerId })
        const byId = new Map<string, Environment>(listed.map(env => [env.id, env]))

        const kept: SavedPortEntry[] = []
        const byEnv = new Map<string, SavedPortEntry[]>()

        for (const entry of saved) {
          const env = byId.get(entry.environmentId)

          if (env === undefined || env.state === 'stopped') continue
          kept.push(entry)
          const group = byEnv.get(entry.environmentId) ?? []
          group.push(entry)
          byEnv.set(entry.environmentId, group)
        }

        for (const [environmentId, entries] of byEnv) {
          const env = byId.get(environmentId)

          if (env === undefined) continue

          const current = env.ports ?? []

          const missing = entries.filter(
            entry => !current.some(item => item.guest === entry.guest && item.host === entry.host)
          )

          if (missing.length === 0) continue

          const merged: EnvironmentPort[] = [
            ...current.filter(item => !missing.some(entry => entry.guest === item.guest || entry.host === item.host)),
            ...missing.map(({ host, guest }) => ({ host, guest }))
          ]

          yield* setPorts(environmentId, merged).pipe(
            Effect.catch(error =>
              Effect.logWarning('open_port_not_restored', {
                runnerId,
                environmentId,
                error: error.message
              })
            )
          )
        }

        if (kept.length !== saved.length) yield* writeSavedPortsUnlocked(file, kept)
      })
    )
  }).pipe(
    Effect.catch(error =>
      Effect.logWarning('open_ports_not_reconciled', {
        runnerId,
        error: error instanceof Error ? error.message : String(error)
      })
    )
  )

const parsePortNumber = (raw: string | undefined) => {
  if (raw === undefined || !/^\d+$/u.test(raw))
    return Effect.fail(
      new CliError({ message: `Expected a TCP port number between 1 and 65535, got ${raw ?? 'nothing'}.` })
    )

  const port = Number(raw)

  if (!Number.isInteger(port) || port < 1 || port > 65535)
    return Effect.fail(new CliError({ message: `Expected a TCP port number between 1 and 65535, got ${raw}.` }))

  return Effect.succeed(port)
}

const openLocalRunnerEnvironment = (input: { readonly runnerId: string; readonly runId: string }) =>
  Effect.gen(function* () {
    const engine = yield* (yield* OpenRunnerEngine)(input.runnerId).pipe(
      Effect.mapError(error => new CliError({ message: error.message }))
    )

    if (engine === undefined)
      return yield* new CliError({
        message: `This machine does not run Runner ${input.runnerId}. Run this on the machine that does.`
      })

    const environment = yield* findRunEnvironment(engine, input.runnerId, input.runId)

    if (environment === undefined)
      return yield* new CliError({
        message: `No running or paused Environment for Run ${input.runId} was found on Runner ${input.runnerId}.`
      })

    const { files } = yield* engineOf(input.runnerId)

    return { engine, environment, files }
  })

/** Lists listening TCP ports in a Run's Environment, resuming it temporarily if it is paused. */
export const listRunPortsCommand = (input: {
  readonly client: KitmanEffectClient
  readonly runId: string
  readonly runnerId?: string
}) =>
  Effect.gen(function* () {
    const auth = yield* input.client.authorizeRunPorts(input.runId, {
      action: 'list',
      ...(input.runnerId === undefined ? undefined : { runnerId: input.runnerId })
    })

    const { engine, environment } = yield* openLocalRunnerEnvironment({
      runnerId: auth.runnerId,
      runId: input.runId
    })

    return yield* withResumedEnvironment(engine, environment, active =>
      Effect.gen(function* () {
        const listening = yield* listEnvironmentListeningPorts(engine, active.id)
        const forwarded = active.ports ?? []
        const ports = mergeListeningPorts(listening, forwarded)

        const openNotListening = forwarded
          .filter(mapping => !ports.some(item => item.port === mapping.guest))
          .map((mapping): ListeningPort => ({
            port: mapping.guest,
            address: 'unknown',
            family: 'tcp4',
            loopbackOnly: false,
            host: mapping.host,
            url: `http://127.0.0.1:${mapping.host}`
          }))

        return {
          runId: auth.runId,
          runnerId: auth.runnerId,
          environmentId: active.id,
          ports: [...ports, ...openNotListening].toSorted((left, right) => left.port - right.port)
        }
      })
    )
  })

/** Opens a guest TCP port of a Run's Environment on a free local loopback port until the Run ends or `close`. */
export const openRunPortCommand = (input: {
  readonly client: KitmanEffectClient
  readonly runId: string
  readonly portArg: string | undefined
  readonly runnerId?: string
}) =>
  Effect.gen(function* () {
    const guest = yield* parsePortNumber(input.portArg)

    const auth = yield* input.client.authorizeRunPorts(input.runId, {
      action: 'open',
      port: guest,
      ...(input.runnerId === undefined ? undefined : { runnerId: input.runnerId })
    })

    const { engine, environment, files } = yield* openLocalRunnerEnvironment({
      runnerId: auth.runnerId,
      runId: input.runId
    })

    const setPorts = engine.setPorts

    if (setPorts === undefined)
      return yield* new CliError({
        message: `The Engine for Runner ${auth.runnerId} does not support port forwarding.`
      })

    const portsFile = openPortsFile(files.directory)

    if (environment.state === 'paused')
      yield* engine
        .resume(environment.id)
        .pipe(
          Effect.mapError(
            error => new CliError({ message: `Could not resume Environment ${environment.id}: ${error.message}` })
          )
        )

    const listening = yield* listEnvironmentListeningPorts(engine, environment.id).pipe(Effect.orElseSucceed(() => []))
    const matched = listening.find(item => item.port === guest)
    const freePort = yield* FreeLoopbackPort

    return yield* withOpenPortsLock(
      portsFile,
      Effect.gen(function* () {
        const fresh = yield* refreshEnvironment(engine, auth.runnerId, auth.runId, environment.id)
        const current = fresh.ports ?? []
        const existing = current.find(item => item.guest === guest)

        if (existing !== undefined) {
          yield* saveOpenedPortUnlocked(portsFile, {
            runId: auth.runId,
            environmentId: environment.id,
            guest,
            host: existing.host
          })

          return {
            runId: auth.runId,
            runnerId: auth.runnerId,
            environmentId: environment.id,
            guest,
            host: existing.host,
            url: `http://127.0.0.1:${existing.host}`,
            alreadyOpen: true,
            listening: matched !== undefined,
            loopbackOnly: matched?.loopbackOnly === true
          }
        }

        let assigned: number | undefined
        let lastError: string | undefined

        for (let attempt = 0; attempt < 5; attempt += 1) {
          const candidate = yield* freePort

          const ok = yield* setPorts(environment.id, [...current, { host: candidate, guest }]).pipe(
            Effect.as(true),
            Effect.catch(error => {
              lastError = error.message

              return isPortInUse(error) ? Effect.succeed(false) : Effect.fail(new CliError({ message: error.message }))
            })
          )

          if (ok) {
            assigned = candidate
            break
          }
        }

        if (assigned === undefined)
          return yield* new CliError({
            message: `Could not open port ${guest} on a free loopback port: ${lastError ?? 'unknown error'}`
          })

        yield* saveOpenedPortUnlocked(portsFile, {
          runId: auth.runId,
          environmentId: environment.id,
          guest,
          host: assigned
        })

        return {
          runId: auth.runId,
          runnerId: auth.runnerId,
          environmentId: environment.id,
          guest,
          host: assigned,
          url: `http://127.0.0.1:${assigned}`,
          alreadyOpen: false,
          listening: matched !== undefined,
          loopbackOnly: matched?.loopbackOnly === true
        }
      })
    )
  })

/** Closes a forwarded TCP port of a Run's Environment on this machine's loopback. */
export const closeRunPortCommand = (input: {
  readonly client: KitmanEffectClient
  readonly runId: string
  readonly portArg: string | undefined
  readonly runnerId?: string
}) =>
  Effect.gen(function* () {
    const guest = yield* parsePortNumber(input.portArg)

    const auth = yield* input.client.authorizeRunPorts(input.runId, {
      action: 'close',
      port: guest,
      ...(input.runnerId === undefined ? undefined : { runnerId: input.runnerId })
    })

    const { engine, environment, files } = yield* openLocalRunnerEnvironment({
      runnerId: auth.runnerId,
      runId: input.runId
    })

    const setPorts = engine.setPorts

    if (setPorts === undefined)
      return yield* new CliError({
        message: `The Engine for Runner ${auth.runnerId} does not support port forwarding.`
      })

    const portsFile = openPortsFile(files.directory)

    return yield* withOpenPortsLock(
      portsFile,
      Effect.gen(function* () {
        const fresh = yield* refreshEnvironment(engine, auth.runnerId, auth.runId, environment.id)
        const current = fresh.ports ?? []
        const remaining = current.filter(item => item.guest !== guest)
        const closed = remaining.length !== current.length

        if (closed)
          yield* setPorts(environment.id, remaining).pipe(
            Effect.mapError(error => new CliError({ message: error.message }))
          )

        yield* removeSavedPortUnlocked(portsFile, environment.id, guest)

        return {
          runId: auth.runId,
          runnerId: auth.runnerId,
          environmentId: environment.id,
          guest,
          closed
        }
      })
    )
  })
