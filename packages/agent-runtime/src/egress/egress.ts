import { timingSafeEqualBytes } from '@kitman/core/crypto'
import * as Clock from 'effect/Clock'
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
import { nameIn } from './destination'
import type { EgressFiles } from './egress-files'
import { engineAnswer, type EnginePrelude, readPrelude } from './engine-prelude'
import { blockedReason, type EnvironmentPolicy, listedAsPrivate, policyReason, type VmId } from './policy'
import { openPolicies, type Policies } from './policy-files'
import { isHostRefusal, type Refusal, refusalLine, type RefusalReason } from './refusal'
import { refusalAnswers } from './refusal-answer'
import { refusedHostsByVm, type RefusedHosts } from './refused-hosts'
import { endWith, readUntil, relay } from './sockets'
import { addressesOf, type Connect, connectedTo, connectedToFirst, type Lookup, machineLookup } from './upstream'

export class EgressNotStarted extends Data.TaggedError('EgressNotStarted')<{ readonly reason: string }> {
  override get message() {
    return `Egress did not start: ${this.reason}`
  }
}

export type EgressOptions = {
  readonly files: EgressFiles
  /** The directory of its Runner's authorities, which its Environments trust. */
  readonly authorities: string
  /** Its port on this machine's loopback, the only place smolvm asks. Running VMs hold it, so a restart must keep it. */
  readonly port: number
  /** The version of the `kitman` that runs it, which it names on its control socket; undefined from a checkout. */
  readonly kitman?: string | undefined
  /** Takes each refused connection; prints it as one line by default. */
  readonly report?: (refusal: Refusal) => Effect.Effect<void>
  /** How it looks a name up, if not as this machine does; a test seam. */
  readonly lookup?: Lookup
  /** How it connects to an address it decided on; a test seam. */
  readonly connect?: Connect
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

/** A connection to a listed address may never name a host: its program may wait for the server to speak first. */
const nameToListedWithin = '1 second'

class ConnectionRefused extends Data.TaggedError('EgressConnectionRefused')<{
  readonly reason: RefusalReason
  readonly host?: string
}> {}

const decider = (options: EgressOptions, policies: Policies, refusedHosts: RefusedHosts, token: Uint8Array) => {
  const {
    report = refusal => Console.log(refusalLine(refusal)),
    lookup = machineLookup,
    connect = connectedTo,
    nameWithin = '10 seconds'
  } = options

  const guard = environmentAddressGuard(options.addressGuard, options.interfaces)
  const answerRefusal = refusalAnswers(options.authorities)

  /** Why `policy` refuses `host` at an `address` it has, or undefined if it lets it through. */
  const addressReason = (policy: EnvironmentPolicy, host: string, address: string, port: number) =>
    guard(address, port, listedAsPrivate(policy, host, port)) ? blockedReason(policy, address, port) : 'private_address'

  /** Fails once the policy of `vm`, as it is or as it becomes, gives `reasonIn` a reason to refuse `host`. */
  const refusedOnce = (vm: VmId, host: string, reasonIn: (policy: EnvironmentPolicy) => RefusalReason | undefined) =>
    Effect.flatMap(
      policies.awaiting(vm, policy => (policy === undefined ? 'unknown_vm' : reasonIn(policy))),
      reason => Effect.fail(new ConnectionRefused({ host, reason }))
    )

  /** A connection to `host` at an address it has and an Environment with `policy` may reach. */
  const open = (policy: EnvironmentPolicy, host: string, port: number) =>
    Effect.gen(function* () {
      const refuse = (reason: RefusalReason) => Effect.fail(new ConnectionRefused({ host, reason }))
      const found = yield* addressesOf(host, lookup).pipe(Effect.orElseSucceed(() => []))

      if (found.length === 0) return yield* refuse('not_found')
      const judged = found.map(address => ({ address, reason: addressReason(policy, host, address, port) }))
      const reachable = judged.flatMap(({ address, reason }) => (reason === undefined ? [address] : []))

      if (reachable.length === 0)
        return yield* refuse(judged.find(({ reason }) => reason !== 'private_address')?.reason ?? 'private_address')

      return yield* connectedToFirst(reachable, port, connect).pipe(Effect.catch(() => refuse('unreachable')))
    }).pipe(
      Effect.timeoutOrElse({
        duration: connectWithin,
        orElse: () => Effect.fail(new ConnectionRefused({ host, reason: 'unreachable' }))
      })
    )

  /** Decides on one connection of a VM, and carries it until it ends. */
  const serve = (socket: Socket, { vm, address, port, firstBytes, ...shown }: EnginePrelude) =>
    Effect.gen(function* () {
      let redirected = false
      /** All the program sent before its connection was decided on. */
      let received = firstBytes
      /** Whether any of it was sent on. */
      let carried = false

      const redirect = Effect.sync(() => {
        if (!redirected) socket.write(Buffer.from([engineAnswer.redirect]))
        redirected = true
      })

      /** smolvm gives at most what came in 100 ms, and passes the rest on only once it is redirected. */
      const readOn = (within: Duration.Input) =>
        Effect.suspend(() => {
          const nameless = Effect.succeed({ found: 'none' as const })

          return Effect.andThen(
            redirect,
            readUntil(socket, firstBytes, read => {
              received = read
              const name = nameIn(read)

              return name === 'more' ? undefined : name
            })
          ).pipe(
            Effect.timeoutOrElse({ duration: within, orElse: () => nameless }),
            Effect.catchTag('StoppedSending', () => nameless)
          )
        })

      yield* Effect.gen(function* () {
        const early = nameIn(firstBytes)
        const seen = early === 'more' || early === 'none' ? undefined : early
        const refuse = (reason: RefusalReason) => Effect.fail(new ConnectionRefused({ reason, ...seen }))

        if (!timingSafeEqualBytes(shown.token, token)) return yield* refuse('wrong_token')

        const known = policies.get(vm)

        if (known === undefined) return yield* refuse('unknown_vm')
        const within = listedAsPrivate(known, address, port) ? nameToListedWithin : nameWithin
        const { found: name } = early === 'more' ? yield* readOn(within) : { found: early }
        const policy = policies.get(vm)

        if (name === 'none' && (policy === undefined || !listedAsPrivate(policy, address, port)))
          return yield* new ConnectionRefused({ reason: 'no_name' })

        const host = name === 'none' ? address : name.host

        if (policy === undefined) return yield* new ConnectionRefused({ host, reason: 'unknown_vm' })

        const { address: connectedAddress, socket: upstream } = yield* Effect.raceFirst(
          refusedOnce(vm, host, now => policyReason(now, host, port)),
          open(policy, host, port)
        )

        yield* Effect.raceFirst(
          // An open connection goes on when its host is no longer listed, but not to a private address.
          refusedOnce(
            vm,
            host,
            now => blockedReason(now, host, port) ?? addressReason(now, host, connectedAddress, port)
          ),
          Effect.gen(function* () {
            yield* redirect
            carried = true
            upstream.write(received)
            yield* relay(socket, upstream)
          })
        )
      }).pipe(
        Effect.catchTag('EgressConnectionRefused', ({ reason, host }) =>
          Effect.gen(function* () {
            yield* report({ vm, ...(host === undefined ? undefined : { host }), port, reason })
            const name = nameIn(received)

            if (isHostRefusal(reason) && name !== 'more' && name !== 'none') {
              const refused = { host: name.host, reason }
              refusedHosts.add(vm, { ...refused, at: yield* Clock.currentTimeMillis })

              if (!carried)
                yield* answerRefusal({
                  socket,
                  received,
                  refused,
                  trusted: policies.get(vm)?.trusts,
                  accept: redirect
                })
            }

            // Once redirected, a connection without an answer can be refused only by closing it.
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
      // It closed, or went silent, before its prelude was whole.
      Effect.catchTag(['StoppedSending', 'TimeoutError'], () => report({ reason: 'not_the_engine' }))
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
 * them itself to the hosts their policies list, and refuses all others, with an answer where the program named one.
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
    const run = yield* FiberSet.makeRuntime<FileSystem.FileSystem>()
    const refusedHosts = refusedHostsByVm()
    const decide = decider(options, policies, refusedHosts, Buffer.from(token, 'hex'))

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
    yield* serveControl(files.socket, {
      policies,
      refusedHosts,
      binding: { address: `127.0.0.1:${port}`, token },
      kitman: options.kitman
    })

    return { port, token }
  }).pipe(
    Effect.mapError(error =>
      error instanceof EgressNotStarted ? error : new EgressNotStarted({ reason: error.message })
    )
  )
