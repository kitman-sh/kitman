import { NetworkHostRefusal, PushedImage } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FiberSet from 'effect/FiberSet'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as SecureRandom from 'effect/crypto/SecureRandom'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the Engine's request over a Unix socket has the same reason
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { type EngineRequest, requestEngine } from '../environment/engine-request'
import { EnvironmentPolicy, VmId } from './policy'
import type { Policies } from './policy-files'
import type { PushedImages } from './pushed-images'
import type { RefusedHosts } from './refused-hosts'
import { EnvironmentSecretRefusal, type SecretRefusals } from './secret-refusals'

/** Egress did not answer on its control socket, so the change may not count. */
export class EgressUnavailable extends Data.TaggedError('EgressUnavailable')<{ readonly reason: string }> {
  override get message() {
    return `Egress does not answer: ${this.reason}`
  }
}

/** Egress answered, but did not take the change of an Environment's policy. */
export class EgressPolicyRefused extends Data.TaggedError('EgressPolicyRefused')<{ readonly reason: string }> {
  override get message() {
    return `Egress did not take the policy: ${this.reason}`
  }
}

/** Where the Engine asks Egress about each connection, and the token it shows there. */
export const EgressBinding = Schema.Struct({ address: Schema.String, token: Schema.String })

export type EgressBinding = typeof EgressBinding.Type

/** The version of what Egress takes and answers on its control socket. It rises when an earlier Runner could not use it. */
const controlVersion = 2

/** The version of an Egress from before its control socket named one. */
const unnamedControlVersion = 1

const readableControlVersions: readonly number[] = [unnamedControlVersion, controlVersion]

/** What an Egress says of itself. Every version answers so. */
const EgressVersion = Schema.Struct({
  control: Schema.Int,
  /** The `kitman` it runs; left out by one from a checkout. */
  kitman: Schema.optionalKey(Schema.String),
  /** Left out by one from before a policy held Secrets, which would take them and swap none. */
  swapsSecrets: Schema.optionalKey(Schema.Boolean),
  /** Left out by one from before a reference could be for one image repository, which would swap it anywhere at its host. */
  bindsToRepositories: Schema.optionalKey(Schema.Boolean),
  /** Left out by one from before it held a reference to a `use`, which would swap it in any request to its host. */
  holdsToUse: Schema.optionalKey(Schema.Boolean)
})

export type EgressVersion = typeof EgressVersion.Type

/** Whether this Runner can tell such an Egress of its Environments. */
export const isReadableEgress = ({ control }: EgressVersion) => readableControlVersions.includes(control)

const versionPath = '/version'

const bindingPath = '/binding'

const startPath = '/start'

const policiesPath = '/policies'

const PolicyBody = Schema.fromJsonString(EnvironmentPolicy)

const refusedHostsPath = '/refused'

const RefusedHostList = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ host: Schema.String, reason: NetworkHostRefusal, at: Schema.Finite }))
)

const secretRefusalsPath = '/secret-refusals'

const pushedImagesPath = '/pushed-images'

const PushedImagesBody = Schema.fromJsonString(Schema.Array(PushedImage))

const SecretRefusalsBody = Schema.fromJsonString(Schema.Array(EnvironmentSecretRefusal))

/** A policy holds the values of its Secrets. */
const maxBodyBytes = 16 * 1024 * 1024

const EgressStart = Schema.fromJsonString(Schema.String)

const VmIds = Schema.fromJsonString(Schema.Array(VmId))

const policyPath = (vm: VmId) => `${policiesPath}/${vm}`

const answerWithin = '10 seconds'

/** What the Runner tells the Egress whose control socket is `socket`. Every operation is safe to repeat. */
export const egressControl = (socket: string) => {
  const ask = (request: EngineRequest) =>
    requestEngine(socket, request).pipe(
      Effect.mapError(({ message }) => new EgressUnavailable({ reason: `${socket}: ${message}` })),
      Effect.timeoutOrElse({
        duration: answerWithin,
        orElse: () => Effect.fail(new EgressUnavailable({ reason: `${socket} took over ${answerWithin}` }))
      })
    )

  const send = (request: EngineRequest) =>
    Effect.flatMap(ask(request), ({ status, body }) =>
      status === 204 ? Effect.void : Effect.fail(new EgressPolicyRefused({ reason: body.toString('utf8') }))
    )

  const decoded = <S extends Schema.Constraint>(schema: S, body: Buffer) =>
    Schema.decodeEffect(schema)(body.toString('utf8')).pipe(
      // The error would quote the answer, which may hold a Secret's value.
      Effect.mapError(() => new EgressUnavailable({ reason: 'its answer makes no sense' }))
    )

  const read = <S extends Schema.Constraint>(schema: S, path: string) =>
    Effect.flatMap(ask({ method: 'GET', path }), ({ body }) => decoded(schema, body))

  const version = Effect.flatMap(ask({ method: 'GET', path: versionPath }), ({ status, body }) =>
    status === 404
      ? Effect.succeed<EgressVersion>({ control: unnamedControlVersion })
      : decoded(Schema.fromJsonString(EgressVersion), body)
  )

  const olderThan = (feature: string, work: string) =>
    new EgressPolicyRefused({
      reason: `it runs at a version from before it ${feature}, so no work that ${work} can run in \`vm\` until the Runner has switched it to its own, once no Environment runs.`
    })

  /** Fails for an Egress that would not hold the references of `secrets` to where they may be swapped. */
  const mayHold = (secrets: EnvironmentPolicy['secrets'] = {}) =>
    Effect.gen(function* () {
      const held = Object.values(secrets)

      if (held.length === 0) return
      const { swapsSecrets, bindsToRepositories, holdsToUse } = yield* version

      if (swapsSecrets !== true) return yield* olderThan('swapped Secrets', 'names a Secret')

      if (bindsToRepositories !== true && held.some(({ repository }) => repository !== undefined))
        return yield* olderThan('held a reference to one image repository', 'pushes images')

      if (holdsToUse !== true && held.some(({ use }) => use !== undefined))
        return yield* olderThan('held an agent to what it may do at GitLab', 'gives an agent access to GitLab')
    })

  return {
    /** An answer also says that Egress runs, also one whose other answers this Runner cannot read. */
    version,
    /** What a VM is started or resumed with. */
    binding: read(Schema.fromJsonString(EgressBinding), bindingPath),
    /** Names this run of Egress: every restart, which closes all connections, gives another. */
    start: read(EgressStart, startPath),
    /** The VMs it holds a policy for. */
    policies: read(VmIds, policiesPath),
    /** The policy a VM is held to, if any. */
    policy: (vm: VmId) =>
      Effect.flatMap(ask({ method: 'GET', path: policyPath(vm) }), ({ status, body }) =>
        status === 404 ? Effect.undefined : decoded(PolicyBody, body)
      ),
    /** The hosts a VM was refused since it started, once each; none from an Egress that does not keep them. */
    refusedHosts: (vm: VmId) =>
      Effect.flatMap(ask({ method: 'GET', path: `${refusedHostsPath}/${vm}` }), ({ status, body }) =>
        status === 404 ? Effect.succeed([]) : decoded(RefusedHostList, body)
      ),
    /** Holds a VM to `policy`, through restarts of Egress. Its open connections that `policy` blocks are closed. */
    setPolicy: (vm: VmId, policy: EnvironmentPolicy) =>
      Effect.andThen(
        mayHold(policy.secrets),
        send({
          method: 'PUT',
          path: policyPath(vm),
          body: { type: 'application/json', content: JSON.stringify(policy) }
        })
      ),
    /** What it refused a VM because of a Secret since it holds a policy for it, each once. */
    secretRefusals: (vm: VmId) =>
      Effect.flatMap(ask({ method: 'GET', path: `${secretRefusalsPath}/${vm}` }), ({ status, body }) =>
        status === 404 ? Effect.succeed([]) : decoded(SecretRefusalsBody, body)
      ),
    /** The images a VM pushed with a reference of their repository; none from an Egress that does not keep them. */
    pushedImages: (vm: VmId) =>
      Effect.flatMap(ask({ method: 'GET', path: `${pushedImagesPath}/${vm}` }), ({ status, body }) =>
        status === 404 ? Effect.succeed([]) : decoded(PushedImagesBody, body)
      ),
    /** Forgets a VM, which reaches nothing from now on: its open connections are closed. One it does not know is no error. */
    removePolicy: (vm: VmId) => send({ method: 'DELETE', path: policyPath(vm) })
  }
}

export type EgressControl = ReturnType<typeof egressControl>

const bodyOf = (request: IncomingMessage) =>
  Effect.callback<string, EgressPolicyRefused>(resume => {
    const chunks: Buffer[] = []
    let size = 0

    request.on('data', (chunk: Buffer) => {
      size += chunk.length

      if (size > maxBodyBytes) resume(Effect.fail(new EgressPolicyRefused({ reason: 'it is over 16 MiB' })))
      else chunks.push(chunk)
    })
    request.on('end', () => resume(Effect.succeed(Buffer.concat(chunks).toString('utf8'))))
    request.on('error', ({ message }) => resume(Effect.fail(new EgressPolicyRefused({ reason: message }))))
  })

type Served = {
  readonly policies: Policies
  readonly secretRefusals: SecretRefusals
  readonly refusedHosts: RefusedHosts
  readonly pushedImages: PushedImages
  readonly binding: EgressBinding
  /** The `kitman` that serves it; undefined from a checkout. */
  readonly kitman: string | undefined
}

const answer = (
  { policies, secretRefusals, refusedHosts, pushedImages, binding, kitman }: Served,
  start: string,
  request: IncomingMessage
) =>
  Effect.gen(function* () {
    if (request.method === 'GET' && request.url === versionPath)
      return {
        status: 200,
        body: encodeJsonStringSync({
          control: controlVersion,
          swapsSecrets: true,
          bindsToRepositories: true,
          holdsToUse: true,
          ...(kitman === undefined ? undefined : { kitman })
        })
      }

    if (request.method === 'GET' && request.url === bindingPath)
      return { status: 200, body: encodeJsonStringSync(binding) }

    if (request.method === 'GET' && request.url === startPath) return { status: 200, body: encodeJsonStringSync(start) }

    if (request.method === 'GET' && request.url === policiesPath)
      return { status: 200, body: encodeJsonStringSync(policies.vms()) }

    const [, path, named = ''] =
      /^(\/policies|\/refused|\/secret-refusals|\/pushed-images)\/([^/]+)$/u.exec(request.url ?? '') ?? []

    const vm = Schema.decodeOption(VmId)(named)

    if (Option.isNone(vm)) return { status: 404, body: 'there is no such path' }

    if (path !== policiesPath) {
      const kept = path === refusedHostsPath ? refusedHosts : path === pushedImagesPath ? pushedImages : secretRefusals

      return request.method === 'GET'
        ? { status: 200, body: encodeJsonStringSync(kept.of(vm.value)) }
        : { status: 405, body: 'what it kept of a VM is only read' }
    }

    if (request.method === 'GET') {
      const held = policies.get(vm.value)

      return held === undefined
        ? { status: 404, body: 'it holds no policy for that VM' }
        : { status: 200, body: yield* Schema.encodeEffect(PolicyBody)(held) }
    }

    if (request.method === 'DELETE') {
      yield* policies.remove(vm.value)
      secretRefusals.forget(vm.value)
      refusedHosts.forget(vm.value)
      pushedImages.forget(vm.value)
    } else if (request.method === 'PUT') {
      const policy = yield* Schema.decodeEffect(PolicyBody)(yield* bodyOf(request)).pipe(
        // The error would quote what does not fit, which may be a Secret's value.
        Effect.catchTag('SchemaError', () => new EgressPolicyRefused({ reason: 'it makes no sense' }))
      )

      yield* policies.set(vm.value, policy)
    } else return { status: 405, body: 'a policy is only read, set and removed' }

    return { status: 204, body: undefined }
  }).pipe(
    Effect.catchTag(['SchemaError', 'EgressPolicyRefused'], ({ message }) =>
      Effect.succeed({ status: 400, body: message })
    ),
    Effect.catch(({ message }) => Effect.succeed({ status: 500, body: message }))
  )

/**
 * Gives its version and `binding`, and takes changes of `policies`, on the Unix socket `socket`, which only this user can open, until its
 * scope closes.
 */
export const serveControl = (socket: string, served: Served) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const run = yield* FiberSet.makeRuntime()
    const start = SecureRandom.uuidV4Unsafe()

    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      run(
        Effect.map(answer(served, start, request), ({ status, body }) => {
          response.writeHead(status, { connection: 'close' }).end(body)
        })
      )
    })

    yield* Effect.acquireRelease(
      Effect.callback<void, Error>(resume => {
        server.once('error', error => resume(Effect.fail(error)))
        server.listen(socket, () => resume(Effect.void))
      }),
      () =>
        Effect.sync(() => {
          server.close()
          server.closeAllConnections()
        })
    )
    yield* fs.chmod(socket, 0o600)
  })
