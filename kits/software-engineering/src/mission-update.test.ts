import { describe, expect, it } from 'bun:test'
import { testLoop, type DraftUpdateRequest, type ProjectActivityResult } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import missionUpdate from './mission-update'

const since = '2026-10-20T08:00:00.000Z'

/** Two Runs and three Task changes on Launch since its Update of Oct 20, which said it was on track. */
const week: ProjectActivityResult = {
  mission: { id: 'project-1', name: 'Launch' },
  health: 'on_track',
  since,
  runs: [
    {
      runId: 'run-1',
      loopId: 'build',
      status: 'failed',
      taskKey: 'ENG-1',
      taskTitle: 'Rate-limit the API',
      summary: 'verify failed',
      entries: [{ stepAttemptId: 'run-1-implement', sequence: 4, kind: 'tool_result', text: '429 from staging' }]
    },
    {
      runId: 'run-2',
      loopId: 'build',
      status: 'succeeded',
      taskKey: 'ENG-2',
      taskTitle: 'Add a status page',
      entries: []
    }
  ],
  taskChanges: [
    { taskKey: 'ENG-2', title: 'Add a status page', change: 'Moved to Done', at: '2026-10-22T10:00:00.000Z' },
    { taskKey: 'ENG-3', title: 'Write the launch post', change: 'Created', at: '2026-10-23T10:00:00.000Z' },
    { taskKey: 'ENG-1', title: 'Rate-limit the API', change: 'Moved to In Progress', at: '2026-10-24T10:00:00.000Z' }
  ]
}

const quiet: ProjectActivityResult = { ...week, runs: [], taskChanges: [] }

/** Records each read and draft the host was asked for. */
const host = (read: ProjectActivityResult = week) => {
  const reads: { readonly missionId: string }[] = []
  const drafts: DraftUpdateRequest[] = []

  return {
    reads,
    drafts,
    activities: {
      projectActivity: {
        run: (request: { readonly missionId: string }) =>
          Effect.sync(() => {
            reads.push(request)

            return read
          })
      },
      draftUpdate: {
        run: (request: DraftUpdateRequest) =>
          Effect.sync(() => {
            drafts.push(request)

            return { id: `draft-${drafts.length}` }
          })
      }
    }
  }
}

const written = { health: 'at_risk', note: 'Rate limiting failed on staging; the status page shipped.' } as const

describe('mission-update', () => {
  it("drafts one Update from the Project's Runs and Task changes, with the agent's health and what it was written from", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { reads, drafts, activities } = host()

        const run = yield* testLoop(missionUpdate, {
          input: { missionId: 'project-1' },
          outputs: { 'written/write': written },
          activities
        })

        expect(reads).toEqual([{ missionId: 'project-1' }])
        expect(drafts).toEqual([
          {
            missionId: 'project-1',
            health: 'at_risk',
            note: `Health moved from on track to at risk.\n\n${written.note}`,
            writtenFrom: { runs: 2, taskChanges: 3, since }
          }
        ])
        expect(run.agentLaunches.map(launch => launch.prompt).join('\n')).toContain('429 from staging')
        expect(run.result).toEqual(Exit.succeed({ draftId: 'draft-1', health: 'at_risk' }))
      })
    ))

  it('makes no call that posts an Update: it reads, asks its agent and drafts, and holds no other capability', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(missionUpdate, {
          input: { missionId: 'project-1' },
          outputs: { 'written/write': written },
          activities: host().activities
        })

        expect(run.steps.map(step => step.kind)).toEqual(['project_activity', 'agent_work', 'draft_update'])
        expect([...missionUpdate.capabilities].toSorted()).toEqual(['agent_work', 'draft_update', 'read_mission'])
      })
    ))

  it('with no Runs or Task changes since the last Update, drafts nothing and asks no agent', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { drafts, activities } = host(quiet)

        const run = yield* testLoop(missionUpdate, { input: { missionId: 'project-1' }, activities })

        expect(run.agentLaunches).toEqual([])
        expect(drafts).toEqual([])
        expect(run.result).toEqual(Exit.succeed({}))
      })
    ))

  it('opens the note with why the health moved from the last Update', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { drafts, activities } = host()

        const run = yield* testLoop(missionUpdate, {
          input: { missionId: 'project-1' },
          outputs: { 'written/write': { ...written, healthReason: 'ENG-1 failed verify twice on staging.' } },
          activities
        })

        expect(drafts[0]?.note).toBe(
          `Health moved from on track to at risk: ENG-1 failed verify twice on staging.\n\n${written.note}`
        )
        expect(run.agentLaunches[0]?.prompt).toContain('The last Update said on_track')
      })
    ))

  it('still says the health moved when the agent gave no reason, and says nothing when it held', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const moved = host()
        const held = host()

        yield* testLoop(missionUpdate, {
          input: { missionId: 'project-1' },
          outputs: { 'written/write': written },
          activities: moved.activities
        })
        yield* testLoop(missionUpdate, {
          input: { missionId: 'project-1' },
          outputs: { 'written/write': { ...written, health: 'on_track' } },
          activities: held.activities
        })

        expect(moved.drafts[0]?.note).toBe(`Health moved from on track to at risk.\n\n${written.note}`)
        expect(held.drafts[0]?.note).toBe(written.note)
      })
    ))
})
