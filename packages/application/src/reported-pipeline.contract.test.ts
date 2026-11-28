import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { storeEventIn, validateTriggerIngress } from './event.service'
import { latestReportedPipeline, reportedPipelineIngress } from './reported-pipeline'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = `reported-pipeline-${process.pid}-${wallClockMillis()}-${createId()}`

const head = 'abcdef1234567890abcdef1234567890abcdef12'

const reporter = { actorType: 'human' as const, actorId: 'user-1' }

contract('the pipeline reported for a ChangeRequest head', () => {
  const runtime = ManagedRuntime.make(
    KitmanDbLive.pipe(
      Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb>) => Effect.promise(() => runtime.runPromise(effect))

  afterAll(() => runtime.dispose())

  const report = (changeRequestId: string, reportedHead: string, status: 'success' | 'failed', at: number) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        storeEventIn(
          db,
          validateTriggerIngress({
            ingress: reportedPipelineIngress({
              workspaceId,
              changeRequestId,
              head: reportedHead,
              result: { status, jobs: [{ name: 'platform:quality', status }] },
              actor: reporter,
              now: toDate(at)
            }),
            authorization: { workspaceId, actor: reporter, canWrite: true }
          })
        )
      )
    )

  const latest = (changeRequestId: string, forHead = head) =>
    run(Effect.flatMap(KitmanDb, db => latestReportedPipeline(db, { workspaceId, changeRequestId, head: forHead })))

  it.live("reads only the latest report for this ChangeRequest's head, with who reported it", () =>
    Effect.gen(function* () {
      const start = wallClockMillis()

      yield* report('cr-1', head, 'failed', start)
      yield* report('cr-1', head, 'success', start + 1_000)
      yield* report('cr-1', '1111111234567890abcdef1234567890abcdef12', 'failed', start + 2_000)
      yield* report('cr-2', head, 'failed', start + 3_000)

      expect(yield* latest('cr-1')).toEqual({
        status: 'success',
        reportedBy: reporter,
        jobs: [{ name: 'platform:quality', status: 'success' }]
      })
      expect(yield* latest('cr-1', head.toUpperCase())).toMatchObject({ status: 'success' })
      expect(yield* latest('cr-3')).toBeUndefined()
      expect(yield* latest('cr-1', '2222222234567890abcdef1234567890abcdef12')).toBeUndefined()
    })
  )
})
