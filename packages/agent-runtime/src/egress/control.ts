import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FiberSet from 'effect/FiberSet'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the Engine's request over a Unix socket has the same reason
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { type EngineRequest, requestEngine } from '../environment/engine-request'
import { EnvironmentPolicy, VmId } from './policy'
import type { Policies } from './policy-files'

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

const PolicyBody = Schema.fromJsonString(EnvironmentPolicy)

const maxBodyBytes = 1024 * 1024

const policyPath = (vm: VmId) => `/policies/${vm}`

const answerWithin = '10 seconds'

/** What the Runner tells the Egress whose control socket is `socket`. Every operation is safe to repeat. */
export const egressControl = (socket: string) => {
  const send = (request: EngineRequest) =>
    requestEngine(socket, request).pipe(
      Effect.mapError(({ message }) => new EgressUnavailable({ reason: `${socket}: ${message}` })),
      Effect.timeoutOrElse({
        duration: answerWithin,
        orElse: () => Effect.fail(new EgressUnavailable({ reason: `${socket} took over ${answerWithin}` }))
      }),
      Effect.flatMap(({ status, body }) =>
        status === 204 ? Effect.void : Effect.fail(new EgressPolicyRefused({ reason: body.toString('utf8') }))
      )
    )

  return {
    /** Holds a VM to `policy`, through restarts of Egress. Its open connections that `policy` refuses are closed. */
    setPolicy: (vm: VmId, policy: EnvironmentPolicy) =>
      send({
        method: 'PUT',
        path: policyPath(vm),
        body: { type: 'application/json', content: JSON.stringify(policy) }
      }),
    /** Forgets a VM, which reaches nothing from now on: its open connections are closed. One it does not know is no error. */
    removePolicy: (vm: VmId) => send({ method: 'DELETE', path: policyPath(vm) })
  }
}

const bodyOf = (request: IncomingMessage) =>
  Effect.callback<string, EgressPolicyRefused>(resume => {
    const chunks: Buffer[] = []
    let size = 0

    request.on('data', (chunk: Buffer) => {
      size += chunk.length

      if (size > maxBodyBytes) resume(Effect.fail(new EgressPolicyRefused({ reason: 'it is over 1 MiB' })))
      else chunks.push(chunk)
    })
    request.on('end', () => resume(Effect.succeed(Buffer.concat(chunks).toString('utf8'))))
    request.on('error', ({ message }) => resume(Effect.fail(new EgressPolicyRefused({ reason: message }))))
  })

const answer = (policies: Policies, request: IncomingMessage) =>
  Effect.gen(function* () {
    const vm = Schema.decodeOption(VmId)(/^\/policies\/([^/]+)$/u.exec(request.url ?? '')?.[1] ?? '')

    if (Option.isNone(vm)) return { status: 404, body: 'there is no such path' }

    if (request.method === 'DELETE') yield* policies.remove(vm.value)
    else if (request.method === 'PUT')
      yield* policies.set(vm.value, yield* Schema.decodeEffect(PolicyBody)(yield* bodyOf(request)))
    else return { status: 405, body: 'a policy is only set and removed' }

    return { status: 204, body: undefined }
  }).pipe(
    Effect.catchTag(['SchemaError', 'EgressPolicyRefused'], ({ message }) =>
      Effect.succeed({ status: 400, body: message })
    ),
    Effect.catch(({ message }) => Effect.succeed({ status: 500, body: message }))
  )

/** Takes changes of `policies` on the Unix socket `socket`, which only this user can open, until its scope closes. */
export const serveControl = (socket: string, policies: Policies) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const run = yield* FiberSet.makeRuntime()

    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      run(
        Effect.map(answer(policies, request), ({ status, body }) => {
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
