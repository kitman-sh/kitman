import { timingSafeEqualBytes } from '@kitman/core/crypto'
import * as Clock from 'effect/Clock'
import * as Console from 'effect/Console'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FiberSet from 'effect/FiberSet'
import * as FileSystem from 'effect/FileSystem'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import type * as Duration from 'effect/Duration'
import { connect, createServer, isIP, type LookupFunction, type Socket } from 'node:net'
import { databaseAt } from '../database-ports'
import { environmentAddressGuard } from './address-guard'
import { serveControl } from './control'
import { isHttp, isTls, type NameReading, nameIn, placeholderAddress } from './destination'
import type { EgressFiles } from './egress-files'
import { engineAnswer, type EnginePrelude, readPrelude } from './engine-prelude'
import {
  blockedReason,
  type EnvironmentPolicy,
  listedAsPrivate,
  policyReason,
  secretHostsAt,
  secretRegistryOf,
  secretsFor,
  type VmId
} from './policy'
import { openPolicies, type Policies } from './policy-files'
import { isHostRefusal, type Refusal, refusalLine, type RefusalReason, type SecretRefusalReason } from './refusal'
import { refusalAnswers } from './refusal-answer'
import { type PushedImages, pushedImagesByVm } from './pushed-images'
import { refusedHostsByVm, type RefusedHosts } from './refused-hosts'
import type { SecretRefusal } from '../secret-proxy'
import { openSecretRefusals, type SecretRefusals } from './secret-refusals'
import {
  answerRefused,
  holdsWholeHead,
  plainRequest,
  signingAuthorities,
  swapBudget,
  swappedConnection
} from './secret-swap'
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
  /** What it trusts at a Secret's host instead of this machine's authorities; a test seam. */
  readonly upstreamCA?: string | Buffer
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
  /** Whether it is on record already, by the Secret it is about. */
  readonly noted?: boolean
}> {}

type Destination = { readonly vm: VmId; readonly host: string; readonly port: number }

const notHttp = 'The connection is not HTTP, so no header can carry the Secret.'

/** Where a program may hold a connection open before it has a request for it. */
const webPorts: readonly number[] = [80, 443]

/** What it keeps of each VM for the Runner to read. */
type Kept = {
  readonly secretRefusals: SecretRefusals
  readonly refusedHosts: RefusedHosts
  readonly pushedImages: PushedImages
}

const decider = (
  options: EgressOptions,
  policies: Policies,
  { secretRefusals, refusedHosts, pushedImages }: Kept,
  token: Uint8Array
) => {
  const {
    report = refusal => Console.log(refusalLine(refusal)),
    lookup = machineLookup,
    connect = connectedTo,
    nameWithin = '10 seconds'
  } = options

  const guard = environmentAddressGuard(options.addressGuard, options.interfaces)
  const authorityOf = signingAuthorities(options.authorities)
  const budget = swapBudget()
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

  /** The addresses of `host` that an Environment with `policy` may reach. */
  const reachableAddresses = (policy: EnvironmentPolicy, host: string, port: number) =>
    Effect.gen(function* () {
      const refuse = (reason: RefusalReason) => Effect.fail(new ConnectionRefused({ host, reason }))
      const found = yield* addressesOf(host, lookup).pipe(Effect.orElseSucceed(() => []))

      if (found.length === 0) return yield* refuse('not_found')
      const judged = found.map(address => ({ address, reason: addressReason(policy, host, address, port) }))
      const reachable = judged.flatMap(({ address, reason }) => (reason === undefined ? [address] : []))

      return reachable.length === 0
        ? yield* refuse(judged.find(({ reason }) => reason !== 'private_address')?.reason ?? 'private_address')
        : reachable
    })

  const inTime = (host: string) =>
    Effect.timeoutOrElse({
      duration: connectWithin,
      orElse: () => Effect.fail(new ConnectionRefused({ host, reason: 'unreachable' }))
    })

  /** A connection to `host` at an address it has and an Environment with `policy` may reach. */
  const open = (policy: EnvironmentPolicy, host: string, port: number) =>
    Effect.flatMap(reachableAddresses(policy, host, port), reachable =>
      connectedToFirst(reachable, port, connect).pipe(
        Effect.mapError(() => new ConnectionRefused({ host, reason: 'unreachable' }))
      )
    ).pipe(inTime(host))

  /** Records what `vm` was refused because of a Secret, and reports it the first time. */
  const noteRefused = (
    vm: VmId,
    {
      detail,
      ...refusal
    }: Omit<Refusal, 'vm' | 'reason' | 'port' | 'reference'> & {
      readonly port: number
      readonly reference: string
      readonly reason: SecretRefusalReason
      readonly detail: string
    }
  ) =>
    Effect.gen(function* () {
      // One that is refused as its VM goes would otherwise be kept for ever.
      if (policies.get(vm) === undefined) return

      if (secretRefusals.note(vm, { ...refusal, detail }, yield* Clock.currentTimeMillis))
        yield* report({ vm, ...refusal })
    })

  /**
   * The Secrets of `policy` whose host a connection to `address:port` that names none is for: one with that address or,
   * when the program connected by a name, one listed with that very port. At a database's port it is `perhaps` for any
   * listed without one, as every name has the same address.
   */
  const namelessSecrets = (policy: EnvironmentPolicy, address: string, port: number) => {
    const atPort = secretHostsAt(policy.secrets, port)

    if (address === placeholderAddress)
      return Effect.succeed({
        meant: atPort.filter(({ namesPort }) => namesPort && !webPorts.includes(port)),
        perhaps: databaseAt(port) === undefined ? [] : atPort.filter(({ namesPort }) => !namesPort)
      })

    return Effect.filter(atPort, ({ name }) =>
      name.startsWith('*.')
        ? Effect.succeed(false)
        : addressesOf(name, lookup).pipe(
            inTime(name),
            Effect.match({ onFailure: () => false, onSuccess: found => found.includes(address) })
          )
    ).pipe(Effect.map(meant => ({ meant, perhaps: [] })))
  }

  /**
   * Carries the HTTPS connection of `vm` to a Secret's `host`, each request with its references swapped, or refused.
   * `accept` lets the program send on.
   */
  const swap = (
    {
      vm,
      host,
      port,
      policy,
      own
    }: Destination & { readonly policy: EnvironmentPolicy; readonly own: readonly string[] },
    socket: Socket,
    bytes: Buffer,
    accept: Effect.Effect<void>
  ) =>
    Effect.gen(function* () {
      const run = yield* FiberSet.makeRuntime()

      yield* Effect.raceFirst(
        refusedOnce(vm, host, now => policyReason(now, host, port)),
        inTime(host)(reachableAddresses(policy, host, port))
      )

      const authority = policy.trusts === undefined ? undefined : yield* authorityOf(policy.trusts)

      if (authority === undefined) return yield* new ConnectionRefused({ host, reason: 'no_authority' })
      const dialled = new Set(isIP(host) === 0 ? [] : [host])

      /** Judges the addresses anew each time a request needs a connection. */
      const reachableNow: LookupFunction = (_, { all }, found) => {
        const now = policies.get(vm)

        run(
          (now === undefined
            ? Effect.fail(new ConnectionRefused({ host, reason: 'unknown_vm' }))
            : reachableAddresses(now, host, port)
          ).pipe(
            inTime(host),
            Effect.match({
              onFailure: ({ reason }) => found(new Error(`Egress refused ${host}: ${reason}`), []),
              onSuccess: reachable => {
                const [first = '', ...others] = reachable
                const taken = all === true ? [first, ...others] : [first]
                taken.forEach(address => dialled.add(address))

                if (all === true)
                  found(
                    null,
                    taken.map(address => ({ address, family: isIP(address) }))
                  )
                else found(null, first, isIP(first))
              }
            })
          )
        )
      }

      yield* Effect.raceFirst(
        refusedOnce(
          vm,
          host,
          now =>
            blockedReason(now, host, port) ??
            [...dialled].map(address => addressReason(now, host, address, port)).find(reason => reason !== undefined)
        ),
        Effect.andThen(
          accept,
          swappedConnection(socket, bytes, {
            ...requestsOf({ vm, host, port }, run),
            authority,
            lookup: reachableNow,
            budget,
            upstreamCA: options.upstreamCA,
            notHttp: () =>
              void run(
                Effect.forEach(own, reference =>
                  noteRefused(vm, { host, port, reference, reason: 'secret_not_in_header', detail: notHttp })
                )
              )
          })
        )
      )
    })

  /** What decides on the requests of `vm` to a Secret's `host`, by the references it holds at each. */
  const requestsOf = ({ vm, host, port }: Destination, run: (effect: Effect.Effect<void>) => void) => ({
    host,
    port,
    registry: () => secretRegistryOf(policies.get(vm)?.secrets),
    pushed: (image: Omit<Parameters<PushedImages['add']>[1], 'host'>) => {
      // One that ends as its VM goes would otherwise be kept for ever.
      if (policies.get(vm) !== undefined)
        pushedImages.add(vm, { host: port === 443 ? host : `${host}:${port}`, ...image })
    },
    refused: (refusals: readonly SecretRefusal[]) =>
      run(
        Effect.forEach(
          refusals,
          ({ reference = '', reason: detail }) =>
            noteRefused(vm, { host, port, reference, reason: 'secret_refused', detail }),
          { discard: true }
        )
      )
  })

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
          const nameless = (left: boolean) => Effect.succeed({ found: 'none' as const, left })

          return Effect.andThen(
            redirect,
            readUntil(socket, firstBytes, read => {
              received = read
              const name = nameIn(read)

              return name === 'more' ? undefined : name
            })
          ).pipe(
            Effect.timeoutOrElse({ duration: within, orElse: () => nameless(false) }),
            Effect.catchTag('StoppedSending', () => nameless(true))
          )
        })

      yield* Effect.gen(function* () {
        const early = nameIn(firstBytes)
        const seen = early === 'more' || early === 'none' ? undefined : early
        const refuse = (reason: RefusalReason) => Effect.fail(new ConnectionRefused({ reason, ...seen }))

        if (!timingSafeEqualBytes(shown.token, token)) return yield* refuse('wrong_token')

        const known = policies.get(vm)

        if (known === undefined) return yield* refuse('unknown_vm')
        const isSecretHost = secretsFor(known.secrets, address, port).length > 0
        const within = listedAsPrivate(known, address, port) && !isSecretHost ? nameToListedWithin : nameWithin

        const read: { readonly found: NameReading; readonly left?: boolean } =
          early === 'more' ? yield* readOn(within) : { found: early }

        const name = read.found
        const bytes = received
        const policy = policies.get(vm)
        const isSilent = bytes.length === 0

        // A program that only looked whether the port answers has not tried to use the Secret.
        if (
          policy !== undefined &&
          name === 'none' &&
          !isTls(bytes) &&
          !isHttp(bytes) &&
          !(isSilent && (read.left === true || webPorts.includes(port)))
        ) {
          const { meant, perhaps } = yield* namelessSecrets(policy, address, port)

          yield* Effect.forEach(meant, ({ reference, name: host }) =>
            noteRefused(vm, { host, port, reference, reason: 'secret_not_in_header', detail: notHttp })
          )

          if (meant.length > 0) return yield* new ConnectionRefused({ reason: 'secret_not_in_header', noted: true })
          const at = yield* Clock.currentTimeMillis

          for (const { reference } of perhaps)
            secretRefusals.note(vm, { port, reference, reason: 'secret_not_in_header', detail: notHttp }, at)
        }

        if (name === 'none' && (policy === undefined || !listedAsPrivate(policy, address, port)))
          return yield* new ConnectionRefused({ reason: 'no_name' })

        const host = name === 'none' || name === 'more' ? address : name.host

        if (policy === undefined) return yield* new ConnectionRefused({ host, reason: 'unknown_vm' })

        const own = secretsFor(policy.secrets, host, port)

        if (own.length > 0 && isTls(bytes)) {
          const accept = Effect.andThen(
            redirect,
            Effect.sync(() => void (carried = true))
          )

          return yield* swap({ vm, host, port, policy, own }, socket, bytes, accept)
        }

        // What it sends later would go on unread.
        if (own.length > 0 && !holdsWholeHead(bytes) && !(isSilent && read.left === true))
          return yield* new ConnectionRefused({ host, reason: 'no_name' })

        const request =
          own.length > 0 && isHttp(bytes)
            ? plainRequest(bytes, requestsOf({ vm, host, port }, yield* FiberSet.makeRuntime()))
            : { refusal: undefined, start: bytes, rest: undefined }

        if (request.refusal !== undefined) {
          yield* redirect

          return yield* Effect.asVoid(Effect.timeoutOption(answerRefused(socket, request.refusal), '1 second'))
        }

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
            upstream.write(request.start)
            yield* relay(socket, upstream, request.rest)
          })
        )
      }).pipe(
        Effect.catchTag('EgressConnectionRefused', ({ reason, host, noted }) =>
          Effect.gen(function* () {
            if (noted !== true) yield* report({ vm, ...(host === undefined ? undefined : { host }), port, reason })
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
                  toAgent: policies.get(vm)?.work.kind === 'agent',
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
    const secretRefusals = openSecretRefusals()
    const refusedHosts = refusedHostsByVm()
    const pushedImages = pushedImagesByVm()
    const run = yield* FiberSet.makeRuntime<FileSystem.FileSystem>()
    const decide = decider(options, policies, { secretRefusals, refusedHosts, pushedImages }, Buffer.from(token, 'hex'))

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
      secretRefusals,
      refusedHosts,
      pushedImages,
      binding: { address: `127.0.0.1:${port}`, token },
      kitman: options.kitman
    })

    return { port, token }
  }).pipe(
    Effect.mapError(error =>
      error instanceof EgressNotStarted ? error : new EgressNotStarted({ reason: error.message })
    )
  )
