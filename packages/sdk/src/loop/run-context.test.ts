import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { Activity } from 'effect/workflow'
import { defineLoop, runContext, testLoop } from './index'
import type { PartialRunContext } from './run-context'

const context = {
  task: { id: 'task-1', key: 'KIT-1', title: 'Read the context', type: { id: 'type-1', name: 'Feature' } },
  project: { id: 'project-1', name: '0.14.0 - Release flows' },
  milestone: { id: 'milestone-1' },
  team: { id: 'team-1', key: 'KIT', delivery: 'auto' },
  repository: {
    repoBinding: { id: 'repo-1', provider: 'gitlab', host: 'gitlab.com', owner: 'acme', name: 'platform' },
    defaultBranch: 'main'
  },
  branch: 'kitman/KIT-1/run-1',
  baseBranch: { branch: 'release/2.x', layer: 'project' },
  startedBy: {
    kind: 'event',
    eventId: 'event-1',
    type: 'task.moved',
    payload: {},
    whenClause: 'task.moved',
    attended: false
  },
  releaseTrigger: { trigger: 'milestone', layer: 'project' }
} as const

/** Says where the Run's work goes, from its context alone. */
const describing = defineLoop({
  id: 'describing',
  title: 'Describing',
  input: Schema.Struct({}),
  output: Schema.String,
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: () =>
    Effect.gen(function* () {
      const { task, project, milestone, team, baseBranch, startedBy, releaseTrigger } = yield* runContext

      const said = yield* Activity.make({
        name: 'say',
        success: Schema.String,
        execute: Effect.succeed(
          [
            task?.key,
            project?.name,
            milestone?.name ?? milestone?.id,
            team?.delivery,
            baseBranch?.layer,
            startedBy.kind === 'event' ? startedBy.whenClause : startedBy.kind,
            releaseTrigger.trigger
          ].join(' ')
        )
      })

      return said
    })
})

describe('runContext', () => {
  it.effect('gives a Loop the context testLoop scripts, and the same on a replay', () =>
    Effect.gen(function* () {
      const first = yield* testLoop(describing, { input: {}, context })

      expect(first.result).toEqual(
        Exit.succeed('KIT-1 0.14.0 - Release flows milestone-1 auto project task.moved milestone')
      )

      const replayed = yield* testLoop(describing, { input: {}, context, journal: first.journal })

      expect(replayed.result).toEqual(first.result)
      expect(replayed.activities).toEqual([])
    })
  )

  it.effect('fails a Loop that reads a field the script left out, naming it', () =>
    Effect.gen(function* () {
      const { team: _left, ...withoutTeam } = context
      const run = yield* testLoop(describing, { input: {}, context: withoutTeam })

      expect(Exit.isFailure(run.result)).toBe(true)
      expect(Exit.isFailure(run.result) ? Cause.pretty(run.result.cause) : '').toContain(
        `testLoop's context leaves out "team"`
      )
    })
  )

  it.effect('reads a field the script set to undefined as a Run without it', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(describing, {
        input: {},
        context: { ...context, task: undefined, project: undefined, milestone: undefined, team: undefined }
      })

      expect(run.result).toEqual(Exit.succeed('    project task.moved milestone'))
    })
  )

  it('takes `undefined` only for a field a Run may lack', () => {
    const lacking: PartialRunContext = { task: undefined, continuing: undefined }
    // @ts-expect-error A Run always has a release trigger.
    const triggerless: PartialRunContext = { releaseTrigger: undefined }
    // @ts-expect-error A Run always has a starter.
    const starterless: PartialRunContext = { startedBy: undefined }

    expect([lacking, triggerless, starterless]).toHaveLength(3)
  })
})
