import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Match from 'effect/Match'
import * as Schema from 'effect/Schema'
import type { ApproveChangeRequestRequest } from './activities'
import { defineLoop } from './define'
import { type CaughtUp, type Level, level } from './level'
import { testLoop } from './test-loop'

const before = 'a'.repeat(40)

const after = 'b'.repeat(40)

const Outcome = Schema.Struct({
  tag: Schema.String,
  head: Schema.optional(Schema.String),
  carried: Schema.optional(Schema.Boolean),
  unreviewed: Schema.optional(Schema.Array(Schema.String)),
  why: Schema.optional(Schema.String),
  sync: Schema.optional(Schema.String),
  files: Schema.optional(Schema.Array(Schema.String))
})

/** Brings cr-1 level with main, and says how it ended. */
const leveling = (unreviewed?: readonly string[]) =>
  defineLoop({
    id: 'leveling',
    title: 'Leveling',
    input: Schema.Struct({}),
    output: Outcome,
    agents: { implementer: 'implementer' },
    checkout: 'write',
    capabilities: ['agent_work', 'approve_change_request'],
    run: () =>
      level({
        changeRequestId: 'cr-1',
        head: before,
        agent: 'implementer',
        target: 'main',
        ...(unreviewed === undefined ? undefined : { unreviewed })
      }).pipe(
        Effect.map(
          Match.type<Level | CaughtUp>().pipe(
            Match.tag('Level', (result): typeof Outcome.Type => ({ tag: result._tag, head: result.head })),
            Match.tag('CaughtUp', (result): typeof Outcome.Type => ({
              tag: result._tag,
              carried: result.carried,
              unreviewed: result.unreviewed,
              sync: result.sync,
              ...(result.head === undefined ? undefined : { head: result.head }),
              ...(result.why === undefined ? undefined : { why: result.why })
            })),
            Match.exhaustive
          )
        ),
        Effect.catchTag('Conflict', conflict => Effect.succeed({ tag: conflict._tag, files: conflict.files }))
      )
  })

const merged = (report: {
  readonly conflicted?: string[]
  readonly rewritten?: string[]
  readonly changed?: string[]
}) => ({
  status: 'merged',
  settled: report.conflicted ?? [],
  catchUp: {
    from: before,
    head: after,
    conflicted: report.conflicted ?? [],
    rewritten: report.rewritten ?? [],
    changed: report.changed ?? [],
    truncated: false
  }
})

const levelOn = (
  sync: Schema.Json,
  options: { readonly unreviewed?: readonly string[]; readonly refuse?: string } = {}
) => {
  const approvals: (typeof ApproveChangeRequestRequest.Type)[] = []

  return testLoop(leveling(options.unreviewed), {
    input: {},
    outputs: { 'level/sync': sync },
    activities: {
      mergeChangeRequest: {
        approve: request =>
          Effect.sync(() => {
            approvals.push(request)

            return options.refuse === undefined
              ? { approved: true as const, reviewId: 'approval-1' }
              : { approved: false as const, reason: options.refuse }
          })
      }
    }
  }).pipe(Effect.map(run => ({ ...run, approvals })))
}

const outcome = <A>(exit: Exit.Exit<A, unknown>) => (Exit.isSuccess(exit) ? exit.value : Cause.squash(exit.cause))

describe('level', () => {
  it.effect('gives Level at the head it was read at when the target has nothing to take', () =>
    Effect.gen(function* () {
      const run = yield* levelOn({ status: 'up_to_date' })

      expect(outcome(run.result)).toEqual({ tag: 'Level', head: before })
      expect(run.agentLaunches.map(launch => [launch.step, launch.mergeTarget])).toEqual([['level/sync', 'main']])
      expect(run.approvals).toEqual([])
      expect(run.visits).toMatchObject([{ name: 'level', outcome: 'Level' }])
    })
  )

  it.effect('merges the target in and carries the approval when the merge was clean', () =>
    Effect.gen(function* () {
      const run = yield* levelOn(merged({}))

      expect(outcome(run.result)).toEqual({
        tag: 'CaughtUp',
        head: after,
        carried: true,
        unreviewed: [],
        sync: 'level/sync'
      })
      expect(run.approvals).toEqual([
        {
          changeRequestId: 'cr-1',
          head: after,
          summary: "Merging main in left the branch's own diff as it was approved.",
          carries: 'level/sync'
        }
      ])
    })
  )

  it.effect('names the files it settled or rewrote as unreviewed, and carries nothing', () =>
    Effect.gen(function* () {
      const run = yield* levelOn(
        merged({ conflicted: ['src/a.ts'], rewritten: ['migration.sql'], changed: ['src/a.ts', 'migration.sql'] })
      )

      expect(outcome(run.result)).toEqual({
        tag: 'CaughtUp',
        head: after,
        carried: false,
        unreviewed: ['src/a.ts', 'migration.sql'],
        sync: 'level/sync'
      })
      expect(run.approvals).toEqual([])
    })
  )

  it.effect('keeps the files an earlier catch-up left unreviewed, and carries nothing over them', () =>
    Effect.gen(function* () {
      const run = yield* levelOn(merged({}), { unreviewed: ['src/a.ts'] })

      expect(outcome(run.result)).toMatchObject({ tag: 'CaughtUp', carried: false, unreviewed: ['src/a.ts'] })
      expect(run.approvals).toEqual([])
    })
  )

  it.effect("says why when the merge changed the branch's own diff elsewhere, which only a fresh approval covers", () =>
    Effect.gen(function* () {
      const run = yield* levelOn(merged({ conflicted: ['src/a.ts'], changed: ['src/a.ts', 'src/b.ts'] }), {
        unreviewed: ['src/c.ts']
      })

      expect(outcome(run.result)).toMatchObject({
        tag: 'CaughtUp',
        carried: false,
        unreviewed: [],
        why: "merging main in changed it: the branch's own diff changed in src/b.ts"
      })
      expect(run.approvals).toEqual([])
    })
  )

  it.effect('says why when Kitman refuses to carry the approval', () =>
    Effect.gen(function* () {
      const run = yield* levelOn(merged({}), { refuse: 'nobody approved the head it merged from' })

      expect(outcome(run.result)).toMatchObject({
        tag: 'CaughtUp',
        carried: false,
        unreviewed: [],
        why: 'the approval was not carried: nobody approved the head it merged from'
      })
    })
  )

  it.effect('fails with Conflict and the files it could not settle, which a Loop handles with catchTag', () =>
    Effect.gen(function* () {
      const run = yield* levelOn({ status: 'conflict', files: ['src/a.ts'], reason: 'both sides rewrote it' })

      expect(outcome(run.result)).toEqual({ tag: 'Conflict', files: ['src/a.ts'] })
      expect(run.approvals).toEqual([])
      expect(run.visits).toMatchObject([
        { name: 'level', outcome: 'Conflict', error: { files: ['src/a.ts'], reason: 'both sides rewrote it' } }
      ])
    })
  )
})
