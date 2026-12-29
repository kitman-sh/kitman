import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin, declaringCommands, syncWork } from '@kitman/agent-runtime/checked-origin.test-support'
import * as Effect from 'effect/Effect'
import { checkedWork, verifications } from './environment-checks.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const changesFiles = 'echo 2 >app/VERSION; echo added >added.txt; rm feature.txt'

const threeChanged = ['A\tadded.txt', 'M\tapp/VERSION', 'D\tfeature.txt']

realEngineTests(it => {
  it.effect(
    "pushes what a base sync's after-merge changed in an Environment, without what its setup left",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { sync, left } = yield* verifications

        const origin = yield* checkedOrigin({
          main: declaringCommands({
            setup: 'echo left >left.txt; echo by setup >>secret.txt',
            'after-merge': `grep -q left left.txt && test "$(cat secret.txt)" = "of another Run" || exit 9
${changesFiles}; true`
          }),
          feature: {}
        })

        expect(yield* sync(syncWork(origin))).toMatchObject({ status: 'completed', cleanSync: 'merged' })
        expect(yield* origin.changed('synced')).toEqual(threeChanged)
        expect(yield* origin.git('show', 'synced:app/VERSION', 'synced:added.txt')).toBe('2\nadded')
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  it.effect(
    'pushes what a command Step changed in an Environment, and nothing when it fails',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left } = yield* verifications

        const origin = yield* checkedOrigin({
          main: declaringCommands({ works: changesFiles, fails: `${changesFiles}; exit 3` }),
          feature: {}
        })

        const commanded = (run: string) =>
          verify({ ...checkedWork(origin, []), id: `command-${run}`, command: { run, branch: run } })

        const worked = yield* commanded('works')
        expect(worked.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 0 })
        expect(worked.evidence?.pushed).toBe(yield* origin.git('rev-parse', 'works'))
        expect(yield* origin.changed('works')).toEqual(threeChanged)

        const failed = yield* commanded('fails')
        expect(failed.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 3 })
        expect(failed.evidence?.pushed).toBeUndefined()
        expect(yield* origin.branches).not.toContain('fails')
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )
})
