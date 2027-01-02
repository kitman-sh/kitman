import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { runs } from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { PgClient } from '@effect/sql-pg'
import { and, count, eq, isNull, ne } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schema from 'effect/Schema'
import { KitmanDb } from './db'
import {
  loopPageReads,
  loopRunsBenchmark,
  recordingKitmanDb,
  seedLoopRunsBenchmark,
  type Statement
} from './loop-runs-benchmark.test-support'
import { ProgramRunStoreLive } from './program-run.store'
import { RunOperations, RunOperationsLive } from './run-operations'

const contract = testPostgresUrl === undefined ? describe.skip : describe

type PlanNode = {
  readonly 'Node Type': string
  readonly 'Relation Name'?: string
  readonly 'Index Name'?: string
  readonly Plans?: readonly PlanNode[]
}

const PlanNode: Schema.Codec<PlanNode> = Schema.Struct({
  'Node Type': Schema.String,
  'Relation Name': Schema.optionalKey(Schema.String),
  'Index Name': Schema.optionalKey(Schema.String),
  Plans: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<PlanNode> => PlanNode)))
})

const decodePlans = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ 'QUERY PLAN': Schema.Array(Schema.Struct({ Plan: PlanNode })) }))
)

const nodesOf = (node: PlanNode): readonly PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)]

contract("The Loop page's Runs reads over the benchmark's data", () => {
  const statements: Statement[] = []
  const client = scratchDatabase('loop-runs-plan')

  const database = Layer.merge(
    recordingKitmanDb(statement => {
      statements.push(statement)
    }),
    TasksLive
  ).pipe(Layer.provideMerge(client))

  const runtime = ManagedRuntime.make(
    Layer.provideMerge(RunOperationsLive, Layer.provideMerge(ProgramRunStoreLive, database))
  )

  beforeAll(() => runtime.runPromise(seedLoopRunsBenchmark), 120_000)

  afterAll(() => runtime.dispose())

  const read = (name: keyof typeof loopPageReads) =>
    Effect.gen(function* () {
      statements.length = 0

      const listed = yield* Effect.flatMap(RunOperations, operations => operations.list(loopPageReads[name])).pipe(
        Effect.provideService(TeamReader, { person: 'ada' })
      )

      return { listed, sent: [...statements] }
    })

  const planOf = ({ query, params }: Statement) =>
    Effect.gen(function* () {
      const pg = yield* PgClient.PgClient
      const explained = yield* decodePlans(yield* pg.unsafe(`explain (format json) ${query}`, params))

      return explained.flatMap(row => row['QUERY PLAN'].flatMap(({ Plan }) => nodesOf(Plan)))
    })

  it('seeds the stated Runs, with Builds whose journals draw a typical Run', () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const topLevel = isNull(runs.parentRunId)

        const [ofLoop] = yield* db
          .select({ total: count() })
          .from(runs)
          .where(and(topLevel, eq(runs.loopId, loopRunsBenchmark.loop)))

        const [others] = yield* db
          .select({ total: count() })
          .from(runs)
          .where(and(topLevel, ne(runs.loopId, loopRunsBenchmark.loop)))

        const { listed } = yield* read('typical')

        expect([ofLoop?.total, others?.total]).toEqual([loopRunsBenchmark.loopRuns, loopRunsBenchmark.otherRuns])
        expect(listed.items).toHaveLength(10)

        for (const item of listed.items)
          expect('steps' in item && item.steps.length > 0 && item.steps.every(state => state === 'succeeded')).toBe(
            true
          )
      })
    ))

  it('reads the recent Runs through an index, without a sequential scan of runs', () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const { listed, sent } = yield* read('recent')
        const plans = yield* Effect.forEach(sent, planOf)

        expect(listed.items).toHaveLength(10)
        expect(plans.flat().map(node => node['Index Name'])).toContain('runs_workspace_loop_created_idx')
        expect(
          plans.flat().filter(node => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'runs')
        ).toEqual([])
      })
    ))

  it('sends the same number of queries on every recent read', () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const first = yield* read('recent')
        const second = yield* read('recent')

        expect(first.sent.length).toBeGreaterThan(0)
        expect(second.sent).toHaveLength(first.sent.length)
      })
    ))
})
