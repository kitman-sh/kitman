import { checkedWork } from '@kitman/agent-runtime/checked-origin.test-support'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { Engine, EnvironmentImage, type EngineValue } from '@kitman/agent-runtime/environment/engine'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { EnvironmentImageRelease } from '@kitman/agent-runtime/environment/environment-image'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import { OpenRunnerRpc, runEffect, SandboxHostProbe } from './commands'
import { storedHerdrRunnerCredential } from './herdr-runner-credential'
import { RunnerEgressProblem } from './runner-egress'
import { OpenRunnerEngine } from './runner-engine'
import {
  apiUrl,
  fakeKitman,
  idleRunnerRpc,
  srtHost,
  storeRunnerCredential,
  withSettings
} from './runner-start.test-support'
import { cliTest, withFetch } from './test-support'

const [home, socket, egressSocket, image, repository, revision, workUnitId, command, created, completion] =
  process.argv.slice(2)

if (
  home === undefined ||
  socket === undefined ||
  egressSocket === undefined ||
  image === undefined ||
  repository === undefined ||
  revision === undefined ||
  workUnitId === undefined ||
  command === undefined ||
  created === undefined ||
  completion === undefined
)
  throw new Error(
    'Usage: <home> <socket> <egress socket> <image> <repository> <revision> <work unit id> <command> <created> <completion>'
  )

const checks = [{ name: 'counts', command }]

const work = { ...checkedWork({ url: repository, feature: revision }, checks), id: workUnitId }

/**
 * `kitman runner start` on a real Engine, given one Verification, whose completion it writes to a file. It adds the id of
 * each check Environment it makes to `created`. Started again in the same `home`, it is the same Runner.
 */
const running = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const real = Context.get(yield* Layer.build(engineLayer(socket, egressControl(egressSocket))), Engine)

  const engine: EngineValue = {
    ...real,
    create: spec =>
      real
        .create({ ...spec, image: EnvironmentImage.make(image) })
        .pipe(
          Effect.tap(({ id }) =>
            spec.work.kind === 'check'
              ? fs.writeFileString(created, `${id}\n`, { flag: 'a' }).pipe(Effect.orDie)
              : Effect.void
          )
        )
  }

  let claimed = false

  if ((yield* storedHerdrRunnerCredential(apiUrl, 'runner-1')) === undefined) yield* storeRunnerCredential

  yield* runEffect(['runner', 'start', 'runner-1', '--api-url', apiUrl]).pipe(
    withFetch(fakeKitman(withSettings(() => ({ checkSandbox: 'vm' }))).fetch),
    Effect.provideService(OpenRunnerEngine, () => Effect.succeed(engine)),
    Effect.provideService(RunnerEgressProblem, () => Effect.undefined),
    // Stands for `image`, which was built here.
    Effect.provideService(EnvironmentImageRelease, `registry.test/environment@sha256:${'0'.repeat(64)}`),
    Effect.provideService(SandboxHostProbe, Effect.succeed(srtHost)),
    Effect.provideService(OpenRunnerRpc, () =>
      Effect.succeed({
        ...idleRunnerRpc,
        claim: ({ capacitySlot }) =>
          Effect.suspend(() => {
            if (claimed || !capacitySlot.startsWith('compute')) return Effect.never
            claimed = true

            return Effect.succeed({ workUnit: { ...work, lease: { ...work.lease, capacitySlot } } })
          }),
        workUnitHolds: workUnitIds =>
          Effect.succeed(
            workUnitIds.map(workUnitId =>
              claimed
                ? { workUnitId, state: 'held' as const }
                : { workUnitId, state: 'unclaimed' as const, unclaimedMillis: 1000 }
            )
          ),
        holdConstraints: () => Effect.succeed({ added: [] }),
        knownEvidence: () => Effect.succeed([]),
        resolveChecks: () => Effect.succeed({ checks }),
        createRunFile: () => Effect.fail(new RunnerRpcError({ code: 'refused', message: 'no files', status: 409 })),
        complete: completed =>
          // Renamed, so its reader never sees half of it.
          fs
            .writeFileString(`${completion}.part`, encodeUnknownJsonStringSync(completed))
            .pipe(Effect.andThen(fs.rename(`${completion}.part`, completion)), Effect.orDie)
      })
    )
  )
})

await Effect.runPromise(cliTest(() => running, { HOME: home, XDG_CONFIG_HOME: home }))
