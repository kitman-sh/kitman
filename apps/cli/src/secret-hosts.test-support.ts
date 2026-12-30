import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import type { Refusal } from '@kitman/agent-runtime/egress/refusal'
import { signedFor, testAuthority } from '@kitman/agent-runtime/egress/signed-for.test-support'
import { machineLookup } from '@kitman/agent-runtime/egress/upstream'
import { Engine, type EngineValue } from '@kitman/agent-runtime/environment/engine'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import type { RepositoryCheck } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as FiberSet from 'effect/FiberSet'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as SecureRandom from 'effect/crypto/SecureRandom'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the hosts are real TLS servers
import { createServer } from 'node:https'
import { verifyingOn } from './checks-in-vm.test-support'
import { checkedWork } from './environment-checks.test-support'
import { EngineFilesUnderTest, kitmanImage, Machines } from './environments.test-support'
import { freePort } from './user-unit'

export const planted = 'kitman-planted-value-3fa9'

export const reference = 'secret://team/API_TOKEN'

/**
 * Runs Verifications whose Egress finds `secret.test` and `other.test` on this machine, behind certificates of an
 * authority that no Environment trusts. `received` has every `Authorization` sent, and a request for `/held` is
 * answered only once `release` ran.
 */
export const verificationsWithSecrets = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const files = yield* EngineFilesUnderTest
  const machines = yield* Machines
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kegr-' })
  const runnerId = `runner-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
  const authorityDirectory = `${directory}/authority`
  const hostsAuthority = testAuthority('Authority of the hosts')
  const received = new Set<string>()
  const refusals: Refusal[] = []
  const released = yield* Deferred.make<void>()
  const holding = yield* Deferred.make<void>()

  const run = yield* FiberSet.makeRuntime()

  const served = (host: string) =>
    Effect.flatMap(
      listening(
        createServer(signedFor(hostsAuthority, host), ({ headers, url }, response) => {
          received.add(`${host} ${headers.authorization ?? 'nothing'}`)

          if (url !== '/held') {
            response.end(`${host} answers\n`)

            return
          }

          run(
            Effect.gen(function* () {
              yield* Deferred.succeed(holding, undefined)
              yield* Deferred.await(released)
              response.end('released\n')
            })
          )
        })
      ),
      portOf
    )

  const secretHost = `secret.test:${yield* served('secret.test')}`
  const otherHost = `other.test:${yield* served('other.test')}`
  const egressFiles = egressFilesIn(`${directory}/egress`)
  yield* fs.makeDirectory(egressFiles.directory)

  yield* startEgress({
    files: egressFiles,
    port: yield* freePort(`egress-${runnerId}`),
    authorities: authorityDirectory,
    upstreamCA: hostsAuthority.certPem,
    lookup: host =>
      ['secret.test', 'other.test'].includes(host) ? Effect.succeed(['127.0.0.1']) : machineLookup(host),
    // The servers listen on this machine's loopback, which Egress otherwise never reaches.
    addressGuard: { allowedDomains: ['127.0.0.1'] },
    report: refusal => Effect.sync(() => void refusals.push(refusal))
  })

  const engine = Context.get(yield* Layer.build(engineLayer(files.socket, egressControl(egressFiles.socket))), Engine)
  /** Of each Environment, which of the two the files it left had. */
  const held: { readonly value: boolean; readonly reference: boolean }[] = []

  const holds = (environment: string, text: string) =>
    machines
      .shell(
        environment,
        `if grep -rqsF --exclude-dir=proc --exclude-dir=sys --devices=skip -e '${text}' /; then echo held; fi`,
        '0'
      )
      .pipe(
        Effect.map(said => said !== ''),
        Effect.orDie
      )

  const watched: EngineValue = {
    ...engine,
    remove: environment =>
      Effect.gen(function* () {
        held.push({ value: yield* holds(environment, planted), reference: yield* holds(environment, reference) })
        yield* engine.remove(environment)
      })
  }

  const { verify } = yield* verifyingOn(watched, {
    files,
    image: yield* kitmanImage,
    runnerId,
    hosts: [secretHost, otherHost],
    authorityDirectory
  })

  const origin = yield* checkedOrigin({ main: {}, feature: {} })

  return {
    authorityDirectory,
    received,
    refusals,
    held,
    secretHost,
    otherHost,
    holding: Deferred.await(holding),
    release: Deferred.succeed(released, undefined),
    /** Runs `checks` at the head, with `name`'s Secret for `secret.test`. */
    verified: (
      checks: readonly RepositoryCheck[],
      secret: { readonly name: string; readonly value: string },
      options: Parameters<typeof verify>[1] = {}
    ) =>
      Effect.map(
        verify(checkedWork(origin, []), {
          ...options,
          resolveChecks: () =>
            Effect.succeed({
              checks,
              secretValues: { [secret.name]: secret.value },
              secretDestinations: { [secret.name]: { scope: 'team', hosts: [secretHost], version: 'v1' } }
            })
        }),
        outcome => outcome.evidence?.head.checks
      )
  }
})

/** The Secret `reference` names. */
export const token = { name: 'API_TOKEN', value: planted }

export const sending = (host: string, carried: string, path = '/') =>
  `curl --silent --show-error --fail --header "Authorization: Bearer ${carried}" https://${host}${path}`
