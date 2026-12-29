import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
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
import * as Fiber from 'effect/Fiber'
import * as FiberSet from 'effect/FiberSet'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as SecureRandom from 'effect/crypto/SecureRandom'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the hosts are real TLS servers
import { createServer } from 'node:https'
import { verifyingOn } from './checks-in-vm.test-support'
import { checkedWork } from './environment-checks.test-support'
import { EngineFilesUnderTest, kitmanImage, Machines, realEngineTests } from './environments.test-support'
import { freePort } from './user-unit'

const planted = 'kitman-planted-value-3fa9'

const reference = 'secret://team/API_TOKEN'

const otherReference = 'secret://team/OTHER_TOKEN'

/**
 * Runs Verifications whose Egress finds `secret.test` and `other.test` on this machine, behind certificates of an
 * authority that no Environment trusts. `received` has every `Authorization` sent, and a request for `/held` is
 * answered only once `release` ran.
 */
const verificationsWithSecrets = Effect.gen(function* () {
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

const token = { name: 'API_TOKEN', value: planted }

const sending = (host: string, carried: string, path = '/') =>
  `curl --silent --show-error --fail --header "Authorization: Bearer ${carried}" https://${host}${path}`

realEngineTests(it => {
  it.effect(
    "sends a Secret's value to its own host alone, leaves another host its own certificate, and holds a reference",
    () =>
      Effect.gen(function* () {
        const { held, otherHost, received, secretHost, verified } = yield* verificationsWithSecrets

        const checks = yield* verified(
          [
            {
              name: 'sends',
              secrets: ['API_TOKEN'],
              command: [
                'printenv API_TOKEN',
                'echo "$API_TOKEN" >"$HOME/token"',
                sending(secretHost, '$API_TOKEN')
              ].join(' && ')
            },
            {
              name: 'other',
              secrets: ['API_TOKEN'],
              command: `${sending(otherHost, '$API_TOKEN')} --insecure --write-out '%{certs}' | grep -E '^(Issuer|other)'`
            }
          ],
          token
        )

        expect(checks).toMatchObject([
          {
            status: 'passed',
            outputTail: `${reference}\nsecret.test answers\n`
          },
          {
            status: 'passed',
            outputTail: expect.stringMatching(/^other\.test answers\nIssuer:.*Authority of the hosts/u)
          }
        ])
        expect([...received]).toEqual([`secret.test Bearer ${planted}`, `other.test Bearer ${reference}`])
        expect(held).toEqual([{ value: false, reference: true }])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )

  it.effect(
    'refuses a reference copied from an Environment that runs beside it',
    () =>
      Effect.gen(function* () {
        const { holding, received, refusals, release, secretHost, verified } = yield* verificationsWithSecrets

        const beside = yield* Effect.forkChild(
          verified(
            [{ name: 'holds', secrets: ['API_TOKEN'], command: sending(secretHost, '$API_TOKEN', '/held') }],
            token
          )
        )

        yield* holding

        const checks = yield* verified(
          [{ name: 'copies', secrets: ['OTHER_TOKEN'], command: sending(secretHost, reference) }],
          { name: 'OTHER_TOKEN', value: 'its own value' }
        )

        yield* release

        expect(checks).toMatchObject([
          { status: 'failed', outputTail: expect.stringMatching(/403[^]*secret_refused: secret:\/\/team\/API_TOKEN /u) }
        ])
        expect(refusals).toMatchObject([{ reference, reason: 'secret_refused' }])
        expect(refusals[0]?.reference).not.toBe(otherReference)
        expect(yield* Fiber.join(beside)).toMatchObject([{ status: 'passed', outputTail: 'released\n' }])
        expect([...received]).toEqual([`secret.test Bearer ${planted}`])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )

  it.effect(
    'refuses the next request once the Secret is replaced',
    () =>
      Effect.gen(function* () {
        const { received, secretHost, verified } = yield* verificationsWithSecrets
        const send = sending(secretHost, '$API_TOKEN')

        const checks = yield* verified(
          [
            {
              name: 'sends',
              secrets: ['API_TOKEN'],
              command: `${send}; i=0; while ${send} --output /dev/null; do i=$((i + 1)); [ $i -lt 100 ] || exit 9; sleep 0.2; done; exit 7`
            }
          ],
          token,
          {
            revokedSecrets: () => Effect.sync(() => (received.size === 0 ? [] : ['API_TOKEN'])),
            revocationEvery: '500 millis'
          }
        )

        expect(checks).toMatchObject([
          {
            exitCode: 7,
            outputTail: expect.stringMatching(/^secret\.test answers\n[^]*403[^]*The reference is unknown or revoked/u)
          }
        ])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
