import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { runCommand } from '@kitman/agent-runtime/command'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { signedFor, testAuthority } from '@kitman/agent-runtime/egress/signed-for.test-support'
import { machineLookup } from '@kitman/agent-runtime/egress/upstream'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import { engineFiles } from '@kitman/agent-runtime/environment/engine-files'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import { HerdrCore, herdrCoreLayer } from '@kitman/agent-runtime/herdr-core-connection'
import { runnerAuthorityDirectory } from '@kitman/agent-runtime/runner-authority'
import { mintStepCredential } from '@kitman/core/step-brief'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Kitman and a Secret's host are real TLS servers
import { createServer } from 'node:https'
import { agentWork, edits, fakeStepKitman, holding, runsInShell, submitsOutput } from './agent-steps.test-support'
import { herdrRunnerRootDir, OpenRunnerRpc, runEffect, SandboxHostProbe } from './commands'
import { downloads } from './engine-downloads.test-support'
import {
  dockerObstacle,
  EngineFilesUnderTest,
  images,
  kitmanImage,
  Machines,
  realEngineTests
} from './environments.test-support'
import { type ClaudeCall, fakeClaudeModel } from './fake-claude-model.test-support'
import { compiledKitman, keptDownloads } from './harnesses.test-support'
import { RunnerEgressProblem } from './runner-egress'
import { OpenRunnerEngine } from './runner-engine'
import { fakeKitman, idleRunnerRpc, srtHost, storeRunnerCredentialAt, withSettings } from './runner-start.test-support'
import { OpenHerdrCore } from './runner-startup'
import { pullImage } from './shared-images.test-support'
import { cliTest, withFetch } from './test-support'
import { freePort } from './user-unit'

const noFiles = Effect.fail(new RunnerRpcError({ code: 'refused', message: 'no files', status: 409 }))

const runnerId = 'runner-1'

const modelHost = 'api.anthropic.com'

const key = 'sk-ant-api03-planted-key-of-the-runner'

const token = 'planted-token-of-the-team-91c4'

/** Forwards `address`:443 to `port` of this machine; Docker's root may listen there, and this process may not. */
const onHttpsPort = (address: string, port: number) =>
  Effect.gen(function* () {
    const name = `kitman-test-https-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
    yield* pullImage(images.alpine)
    yield* Effect.acquireRelease(
      runCommand('docker', [
        'run',
        '--detach',
        '--rm',
        '--network',
        'host',
        '--name',
        name,
        images.alpine,
        'nc',
        '-lk',
        '-s',
        address,
        '-p',
        '443',
        '-e',
        'nc',
        '127.0.0.1',
        String(port)
      ]),
      () => Effect.ignore(runCommand('docker', ['rm', '--force', name]))
    )
  })

/**
 * Has `kitman runner start`, set to `vm` and with `ANTHROPIC_API_KEY`, claim one Claude Code Step from a Kitman that is
 * fake and work on it to its end. Egress finds a model that asks for the key at its maker's own host name.
 */
const claimedStep = Effect.fnUntraced(function* (
  callsWith: (secretHost: string) => readonly ClaudeCall[],
  /** Runs before the model makes the call of this number, with the Environment the Step is in. */
  before: (call: number, environment: string) => Effect.Effect<void> = () => Effect.void
) {
  const fs = yield* FileSystem.FileSystem
  const files = yield* EngineFilesUnderTest
  yield* kitmanImage
  yield* compiledKitman(files)
  const kept = yield* keptDownloads(`${yield* downloads}/harnesses`)
  const origin = yield* checkedOrigin({ main: {}, feature: {} })
  const authority = testAuthority('Authority of the hosts')
  const session = `kitman-test-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`

  yield* Effect.addFinalizer(() =>
    Effect.ignore(runCommand('herdr-core', ['server', 'stop'], { env: { HC_SESSION: session, HC_SOCKET: '' } }))
  )

  const work = agentWork(origin)

  const stepCredential = mintStepCredential('secret-of-the-test', {
    stepAttemptId: work.id,
    leaseId: work.lease.leaseId,
    fencingToken: work.lease.fencingToken
  })

  const stepKitman = fakeStepKitman(stepCredential)
  const tokens: (string | undefined)[] = []

  const kitmanPort = yield* Effect.flatMap(
    listening(createServer(signedFor(authority, 'kitman.test'), stepKitman.answer)),
    portOf
  )

  const secretPort = yield* Effect.flatMap(
    listening(
      createServer(signedFor(authority, 'secret.test'), ({ headers }, response) => {
        tokens.push(headers.authorization)
        response.end('let in')
      })
    ),
    portOf
  )

  const secretHost = `secret.test:${secretPort}`

  const { completion, kitman, ranIn } = yield* cliTest(
    () =>
      Effect.gen(function* () {
        const dataDir = yield* herdrRunnerRootDir
        const own = engineFiles(dataDir, runnerId)
        yield* fs.makeDirectory(own.directory, { recursive: true })

        // The Runner finds the Engine under test where its own would be.
        for (const part of ['versions', 'state', 'images', 'snapshots', 'harnesses', 'programs', 'socket'] as const)
          yield* fs.symlink(files[part], own[part])

        const egressFiles = egressFilesIn(`${dataDir}/egress`)
        yield* fs.makeDirectory(egressFiles.directory, { recursive: true })
        // Not this machine's usual one, where something else may listen on 443.
        const modelAddress = `127.${[...SecureRandom.randomBytesUnsafe(3)].map(byte => 1 + (byte % 254)).join('.')}`

        yield* startEgress({
          files: egressFiles,
          port: yield* freePort(`egress-${session}`),
          authorities: runnerAuthorityDirectory(dataDir, runnerId),
          upstreamCA: authority.certPem,
          lookup: host => {
            if (host === modelHost) return Effect.succeed([modelAddress])

            return ['kitman.test', 'secret.test'].includes(host) ? Effect.succeed(['127.0.0.1']) : machineLookup(host)
          },
          // The servers listen on this machine's loopback, which Egress otherwise never reaches.
          addressGuard: { allowedDomains: ['127.0.0.1', modelAddress] },
          report: () => Effect.void
        })

        const engine = Context.get(
          yield* Layer.build(engineLayer(files.socket, egressControl(egressFiles.socket))),
          Engine
        )

        const model = yield* fakeClaudeModel(callsWith(secretHost), {
          key,
          tls: signedFor(authority, modelHost),
          before: call =>
            engine.list({ runnerId, kind: 'agent' }).pipe(
              Effect.orDie,
              Effect.flatMap(([environment]) => before(call, environment?.id ?? ''))
            )
        })

        yield* onHttpsPort(modelAddress, model.port)

        const apiUrl = `https://kitman.test:${kitmanPort}`
        const kitman = fakeKitman(withSettings(() => ({ sandbox: 'vm' })))
        yield* storeRunnerCredentialAt(apiUrl)

        const completed = yield* Deferred.make<Parameters<RunnerRpcClient['complete']>[0]>()
        const ranIn: unknown[] = []
        let isClaimed = false

        const runner = yield* Effect.forkChild(
          runEffect(['runner', 'start', runnerId, '--api-url', apiUrl]).pipe(
            withFetch(
              Object.assign(
                (input: RequestInfo | URL, init?: RequestInit) =>
                  (new Request(input, init).url.startsWith(apiUrl) ? kitman.fetch : kept)(input, init),
                { preconnect: () => {} }
              )
            ),
            Effect.provideService(OpenRunnerEngine, () => Effect.succeed(engine)),
            Effect.provideService(RunnerEgressProblem, () => Effect.undefined),
            Effect.provideService(SandboxHostProbe, Effect.succeed(srtHost)),
            Effect.provideService(OpenHerdrCore, () =>
              Effect.provide(Effect.service(HerdrCore), herdrCoreLayer({ session }))
            ),
            Effect.provideService(OpenRunnerRpc, () =>
              Effect.succeed({
                ...idleRunnerRpc,
                claim: ({ capacitySlot }) =>
                  Effect.suspend(() => {
                    if (isClaimed || !capacitySlot.startsWith('io')) return Effect.never
                    isClaimed = true

                    return Effect.succeed({
                      workUnit: {
                        ...work,
                        stepCredential,
                        lease: { ...work.lease, capacitySlot },
                        hosts: [secretHost],
                        secrets: { API_TOKEN: token },
                        secretDestinations: { API_TOKEN: { scope: 'team', hosts: [secretHost], version: 'v1' } }
                      }
                    })
                  }),
                heartbeat: ({ harnessStarted, ranIn: backend }) =>
                  Effect.sync(() => {
                    if (harnessStarted === true) ranIn.push(backend)

                    return { settled: false, outputSubmitted: stepKitman.outputs.length > 0 }
                  }),
                holdConstraints: () => Effect.succeed({ added: [] }),
                createCheckpointFile: () => noFiles,
                createRunFile: () => noFiles,
                complete: completion => Effect.asVoid(Deferred.succeed(completed, completion))
              } satisfies RunnerRpcClient)
            )
          )
        )

        const completion = yield* Effect.raceFirst(
          Deferred.await(completed),
          Effect.flatMap(Effect.exit(Fiber.join(runner)), ended => Effect.die(`the Runner ended: ${String(ended)}`))
        ).pipe(Effect.timeout('8 minutes'))

        yield* Fiber.interrupt(runner)

        return { completion, kitman, ranIn }
      }),
    { ANTHROPIC_API_KEY: key, PATH: yield* Config.String('PATH') }
  )

  return { completion, kitman, ranIn, origin, outputs: stepKitman.outputs, tokens }
})

realEngineTests(it => {
  it.effect(
    'claims a Claude Code Step whose model asks for a key, and works on it with its own tools to its Output',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { completion, kitman, origin, outputs, ranIn } = yield* claimedStep(() => [
          ...edits('feature.txt', 'new', 'edited'),
          runsInShell('tr a-z A-Z <feature.txt >shell.txt'),
          submitsOutput
        ])

        expect(completion.outcome).toEqual(expect.objectContaining({ status: 'completed' }))
        expect(outputs).toEqual(['{"output":{"done":true}}'])
        expect(yield* origin.git('show', 'worked:feature.txt')).toBe('edited')
        expect(yield* origin.git('show', 'worked:shell.txt')).toBe('EDITED')
        expect(ranIn).toEqual(['vm'])
        expect(
          kitman.calls.findLast(({ route }) => route === `POST /v1/runners/${runnerId}/heartbeat`)?.body
        ).toMatchObject({
          appliedSettings: { sandbox: 'vm' }
        })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    "leaves neither the Runner's key nor a Secret's value in a file, variable or command line of the Environment",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const machines = yield* Machines
        const planted = { key, token }

        const references = {
          key: 'secret://runner/ANTHROPIC_API_KEY',
          token: 'secret://team/API_TOKEN',
          program: 'started-by-the-agent'
        }

        const found = new Map<'planted' | 'references', Readonly<Record<string, string>>>()

        const { completion, tokens } = yield* claimedStep(
          secretHost => [
            runsInShell(
              [
                'env >held.txt',
                `curl -sS -H "Authorization: Bearer $API_TOKEN" https://${secretHost}/`,
                `sh -c 'sleep 600; :' started-by-the-agent </dev/null >/dev/null 2>&1 &`
              ].join('\n')
            ),
            submitsOutput
          ],
          (call, environment) => {
            const holders = (texts: Readonly<Record<string, string>>) =>
              Effect.all(
                Object.fromEntries(
                  Object.entries(texts).map(([name, text]) => [name, machines.shell(environment, holding(text), '0')])
                )
              ).pipe(Effect.orDie)

            return call === 0
              ? Effect.void
              : Effect.gen(function* () {
                  found.set('references', yield* holders(references))
                  found.set('planted', yield* holders(planted))
                })
          }
        )

        expect(completion.outcome).toEqual(expect.objectContaining({ status: 'completed' }))
        // Both were swapped on the way: the model answered, and the Secret's host got its value.
        expect(tokens).toEqual([`Bearer ${token}`])
        const foundReferences = found.get('references')

        expect(found.get('planted')).toEqual({ key: '', token: '' })

        for (const reference of [foundReferences?.key, foundReferences?.token]) {
          expect(reference).toMatch(/^file .*held\.txt$/mu)
          expect(reference).toContain('process environ')
        }

        expect(foundReferences?.program).toContain('process cmdline')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
