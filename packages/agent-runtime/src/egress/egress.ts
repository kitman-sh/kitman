import { timingSafeEqualBytes } from '@kitman/core/crypto'
import * as Console from 'effect/Console'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FiberSet from 'effect/FiberSet'
import * as FileSystem from 'effect/FileSystem'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import type * as Duration from 'effect/Duration'
import { connect, createServer, type Socket } from 'node:net'
import { environmentAddressGuard } from './address-guard'
import { serveControl } from './control'
import { type NameReading, nameIn } from './destination'
import type { EgressFiles } from './egress-files'
import { engineAnswer, type EnginePrelude, readPrelude } from './engine-prelude'
import { blockedReason, policyReason, type VmId } from './policy'
import { openPolicies, type Policies } from './policy-files'
import { type Refusal, refusalLine, type RefusalReason } from './refusal'
import { endWith, readUntil, relay } from './sockets'
import { addressesOf, connectedToFirst, type Lookup, machineLookup } from './upstream'

export class EgressNotStarted extends Data.TaggedError('EgressNotStarted')<{ readonly reason: string }> {
  override get message() {
    return `Egress did not start: ${this.reason}`
  }
}

export type EgressOptions = {
  readonly files: EgressFiles
  /** Its port on this machine's loopback, the only place smolvm asks. Running VMs hold it, so a restart must keep it. */
  readonly port: number
  /** Takes each refused connection; prints it as one line by default. */
  readonly report?: (refusal: Refusal) => Effect.Effect<void>
  /** How it looks a name up, if not as this machine does; a test seam. */
  readonly lookup?: Lookup
  /** The address guard's options and this machine's interfaces; test seams. */
  readonly addressGuard?: Parameters<typeof environmentAddressGuard>[0]
  readonly interfaces?: Parameters<typeof environmentAddressGuard>[1]
  /** How long a connection may take to name its host. */
  readonly nameWithin?: Duration.Input
}

/** smolvm writes the whole prelude at once. */
const preludeWithin = '5 seconds'

/** Less than the 15 seconds smolvm waits for an answer. */
const connectWithin = '12 seconds'

class ConnectionRefused extends Data.TaggedError('EgressConnectionRefused')<{
  readonly reason: RefusalReason
  readonly host?: string
}> {}

const decider = (options: EgressOptions, policies: Policies, token: Uint8Array) => {
  const {
    report = refusal => Console.log(refusalLine(refusal)),
    lookup = machineLookup,
    nameWithin = '10 seconds'
  } = options

  const permitted = environmentAddressGuard(options.addressGuard, options.interfaces)

  const requireAllowed = (vm: VmId, host: string, port: number) => {
    const policy = policies.get(vm)
    const reason = policy === undefined ? 'unknown_vm' : policyReason(policy, host, port)

    return reason === undefined && policy !== undefined
      ? Effect.succeed(policy)
      : Effect.fail(new ConnectionRefused({ host, reason: reason ?? 'unknown_vm' }))
  }

  /** A connection to `host` at an address it has and an Environment may reach. */
  const open = (vm: VmId, host: string, port: number) =>
    Effect.gen(function* () {
      const refuse = (reason: RefusalReason) => Effect.fail(new ConnectionRefused({ host, reason }))
      const policy = yield* requireAllowed(vm, host, port)

      const found = yield* addressesOf(host, lookup).pipe(Effect.orElseSucceed(() => []))

      if (found.length === 0) return yield* refuse('not_found')
      const reachable = found.filter(address => permitted(address, port))

      if (reachable.length === 0) return yield* refuse('private_address')
      const unblocked = reachable.filter(address => blockedReason(policy, address, port) === undefined)
      const [first] = reachable

      if (unblocked.length === 0 && first !== undefined)
        return yield* refuse(blockedReason(policy, first, port) ?? 'not_allowed')

      return yield* connectedToFirst(unblocked, port).pipe(Effect.catch(() => refuse('unreachable')))
    }).pipe(
      Effect.timeoutOrElse({
        duration: connectWithin,
        orElse: () => Effect.fail(new ConnectionRefused({ host, reason: 'unreachable' }))
      })
    )

  /** Decides on one connection of a VM, and carries it until it ends. */
  const serve = (socket: Socket, { vm, port, firstBytes, ...shown }: EnginePrelude) =>
    Effect.gen(function* () {
      let redirected = false

      const redirect = Effect.sync(() => {
        if (!redirected) socket.write(Buffer.from([engineAnswer.redirect]))
        redirected = true
      })

      /** smolvm gives at most what came in 100 ms, and passes the rest on only once it is redirected. */
      const readOn = Effect.andThen(
        redirect,
        readUntil(socket, firstBytes, bytes => {
          const name = nameIn(bytes)

          return name === 'more' ? undefined : name
        })
      ).pipe(
        Effect.timeoutOrElse({
          duration: nameWithin,
          orElse: () => Effect.fail(new ConnectionRefused({ reason: 'no_name' }))
        }),
        Effect.catchTag('StoppedSending', () => Effect.fail(new ConnectionRefused({ reason: 'no_name' })))
      )

      yield* Effect.gen(function* () {
        if (!timingSafeEqualBytes(shown.token, token)) return yield* new ConnectionRefused({ reason: 'wrong_token' })

        if (policies.get(vm) === undefined) return yield* new ConnectionRefused({ reason: 'unknown_vm' })
        const early: NameReading = nameIn(firstBytes)
        const { found: name, bytes } = early === 'more' ? yield* readOn : { found: early, bytes: firstBytes }

        if (name === 'none') return yield* new ConnectionRefused({ reason: 'no_name' })
        const upstream = yield* open(vm, name.host, port)
        yield* redirect
        upstream.write(bytes)
        yield* relay(socket, upstream)
      }).pipe(
        Effect.catchTag('EgressConnectionRefused', ({ reason, host }) =>
          Effect.gen(function* () {
            yield* report({ vm, ...(host === undefined ? undefined : { host }), port, reason })

            // Once redirected, a connection can be refused only by closing it.
            if (!redirected) yield* Effect.timeoutOption(endWith(socket, engineAnswer.deny), '1 second')
          })
        )
      )
    })

  return (socket: Socket) =>
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => socket.destroy()))
      const { found } = yield* readUntil(socket, Buffer.alloc(0), readPrelude).pipe(Effect.timeout(preludeWithin))

      if (found !== 'none') return yield* serve(socket, found)
      yield* report({ reason: 'not_the_engine' })
      yield* Effect.timeoutOption(endWith(socket, engineAnswer.deny), '1 second')
    }).pipe(
      Effect.scoped,
      // It closed, or said nothing, before it could be decided on.
      Effect.catchTag(['StoppedSending', 'TimeoutError'], () => Effect.void)
    )
}

/** Whether something answers on the Unix socket `socket`. */
const answers = (socket: string) =>
  Effect.callback<boolean>(resume => {
    const probe = connect(socket)
    probe.on('connect', () => resume(Effect.succeed(true)))
    probe.on('error', () => resume(Effect.succeed(false)))

    return Effect.sync(() => probe.destroy())
  })

const tokenPattern = /^[0-9a-f]{64}$/u

/** The token in `file`, made there the first time. */
const keptToken = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (!(yield* fs.exists(file))) {
      yield* fs.writeFileString(`${file}.next`, Buffer.from(SecureRandom.randomBytesUnsafe(32)).toString('hex'), {
        mode: 0o600
      })
      yield* fs.rename(`${file}.next`, file)
    }

    const token = (yield* fs.readFileString(file)).trim()

    return tokenPattern.test(token)
      ? token
      : yield* new EgressNotStarted({ reason: `${file} does not hold a token of 64 hex digits` })
  })

/** Only this user may open what is in `directory`, also when it was there before. */
const privateDirectory = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
    yield* fs.chmod(directory, 0o700)
  })

/**
 * Decides every connection out of the Environments whose Engine shows its token, until its scope closes: it connects
 * them itself to the names their policies list, and refuses all others.
 */
export const startEgress = (options: EgressOptions) =>
  Effect.gen(function* () {
    const { files, port } = options
    const fs = yield* FileSystem.FileSystem
    yield* privateDirectory(files.directory)
    yield* privateDirectory(files.policies)

    if (yield* answers(files.socket))
      return yield* new EgressNotStarted({ reason: `another one answers on ${files.socket}` })

    const token = yield* keptToken(files.token)
    const policies = yield* openPolicies(files.policies)
    const run = yield* FiberSet.makeRuntime()
    const decide = decider(options, policies, Buffer.from(token, 'hex'))

    const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, socket => {
      // Without a listener, an error ends the process. The close after it is what counts.
      socket.on('error', () => socket.destroy())
      run(decide(socket))
    })

    yield* Effect.acquireRelease(
      Effect.callback<void, EgressNotStarted>(resume => {
        server.once('error', ({ message }) => resume(Effect.fail(new EgressNotStarted({ reason: message }))))
        server.listen(port, '127.0.0.1', () => resume(Effect.void))
      }),
      () => Effect.sync(() => server.close())
    )

    // One that was killed leaves its socket, which nothing can listen on again.
    yield* fs.remove(files.socket, { force: true })
    yield* serveControl(files.socket, policies)

    return { port, token }
  }).pipe(
    Effect.mapError(error =>
      error instanceof EgressNotStarted ? error : new EgressNotStarted({ reason: error.message })
    )
  )
