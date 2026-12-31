import { testLoop, type WriteBackRequest } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { describe, expect, it } from 'bun:test'
import landEpic from './land-epic'
import conductor from './conductor'

const epic = {
  taskId: 'task-epic',
  key: 'KIT-1',
  branch: 'feature/KIT-1',
  defaultBranch: 'master',
  subTasksDone: false,
  done: false
}

const deliversTo = { target: 'epic_branch', layer: 'mission' } as const

/** A Land epic Run that continues no earlier Run's ChangeRequest. */
const landEpicContext = { continuing: undefined }

const merged = { status: 'merged', settled: [] } as const

const host = () => {
  const opened: { readonly title: string; readonly body: string }[] = []
  const written: (typeof WriteBackRequest.Type)[] = []

  return {
    opened,
    written,
    activities: {
      changeRequest: {
        run: (request: (typeof opened)[number]) =>
          Effect.sync(() => void opened.push(request)).pipe(
            Effect.as({ id: 'cr-epic', number: '40', url: 'https://forge.test/mr/40' })
          )
      },
      writeBack: { run: (request: (typeof written)[number]) => Effect.sync(() => void written.push(request)) }
    }
  }
}

const output = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Land epic failed: ${String(result.cause)}`)

  return result.value
}

const notPublished = { code: 'loop_not_published', reason: 'Loop "conductor" is not published' }

const leftOpen = [expect.stringContaining('is open for a person to merge')]

describe('land-epic', () => {
  it('keeps the epic branch up with the default branch and waits while a sub-task is open', async () => {
    const { opened, activities } = host()

    const run = await Effect.runPromise(
      testLoop(landEpic, {
        context: landEpicContext,
        input: { taskId: 'task-epic', deliversTo, epic },
        outputs: { 'sync-default': merged },
        activities
      })
    )

    expect(output(run.result)).toEqual({
      status: 'synced',
      reason: 'feature/KIT-1 is up to date with master; KIT-1 lands once every sub-task is done',
      deliversTo
    })
    expect(run.agentLaunches.find(launch => launch.step === 'sync-default')?.prompt).toContain('origin/master')
    expect(opened).toEqual([])
    expect(run.childLaunches).toEqual([])
  })

  it("opens the epic's ChangeRequest once every sub-task is done, and Conductor takes it to merge and Release", async () => {
    const { opened, written, activities } = host()

    const run = await Effect.runPromise(
      testLoop(landEpic, {
        context: landEpicContext,
        input: { taskId: 'task-epic', deliversTo, epic: { ...epic, subTasksDone: true } },
        outputs: { 'sync-default': merged },
        children: {
          conductor: {
            status: 'merged',
            reason: 'Merged at m1',
            fixRounds: 0,
            replies: 0,
            release: { runStatus: 'deployed', reason: '0.11.0 deployed', tag: '0.11.0' }
          }
        },
        activities
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'opened',
      changeRequest: { id: 'cr-epic' },
      landed: { status: 'merged', release: { tag: '0.11.0' } },
      deliversTo
    })
    expect(opened.map(request => request.title)).toEqual(['KIT-1 Land the epic'])
    expect(written).toEqual([{ milestone: 'change_request_opened', changeRequestUrl: 'https://forge.test/mr/40' }])
    expect(run.childLaunches).toEqual([
      { step: 'conductor', loop: 'conductor', input: { changeRequestId: 'cr-epic', taskId: 'task-epic' } }
    ])
  })

  it('lands nothing more once the epic is done', async () => {
    const { opened, activities } = host()

    const run = await Effect.runPromise(
      testLoop(landEpic, {
        context: landEpicContext,
        input: { taskId: 'task-epic', deliversTo, epic: { ...epic, subTasksDone: true, done: true } },
        activities
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'landed' })
    expect(run.steps).toEqual([])
    expect(opened).toEqual([])
  })

  it("chains the last sub-task's merge into the epic branch through Land epic to the epic's merge and Release", async () => {
    const subTask = await Effect.runPromise(
      testLoop(conductor, {
        context: {
          releaseTrigger: { trigger: 'merge', layer: 'workspace' },
          team: { id: 'team-1', key: 'KIT', delivery: 'auto' },
          continuing: {
            changeRequestId: 'cr-2',
            number: '13',
            url: 'https://forge.test/mr/13',
            branch: 'feature/KIT-1-KIT-3',
            targetBranch: 'feature/KIT-1'
          }
        },
        fullAuto: true,
        input: {
          changeRequestId: 'cr-2',
          deliversTo,
          epic
        },
        events: {
          'looked/mergeable': {
            type: 'change_request.mergeable',
            payload: { changeRequestId: 'cr-2', mergeable: true }
          },
          'looked/approved': {
            type: 'change_request.approval',
            payload: { changeRequestId: 'cr-2', approved: true, source: 'kitman' }
          }
        },
        children: { 'epicLanded/landingTried/land-epic': { status: 'opened', reason: 'opened' } },
        activities: {
          changeRequestRead: {
            pipeline: () => Effect.succeed({ head: 'h1', status: 'success', source: 'forge', jobs: [] }),
            reviewThreads: () => Effect.succeed({ threads: [] })
          },
          mergeChangeRequest: {
            run: () => Effect.succeed({ status: 'merged', revision: 'sub-merged' }),
            approve: () => Effect.succeed({ approved: true, reviewId: 'approval-1' })
          }
        }
      })
    )

    const [called] = subTask.childLaunches

    expect(output(subTask.result)).toMatchObject({ status: 'merged' })
    expect(called).toEqual({
      step: 'epicLanded/landingTried/land-epic',
      loop: 'land-epic',
      input: { taskId: 'task-epic' }
    })

    // Kitman recorded that merge before admitting Land epic, so it starts with every sub-task done.
    const { opened, activities } = host()

    const landing = await Effect.runPromise(
      testLoop(landEpic, {
        context: landEpicContext,
        input: { ...Object(called?.input), deliversTo, epic: { ...epic, subTasksDone: true, own: true } },
        outputs: { 'sync-default': merged },
        children: {
          conductor: {
            status: 'merged',
            reason: 'Merged at epic-merged',
            fixRounds: 0,
            replies: 0,
            release: { runStatus: 'deployed', reason: '0.11.0 deployed', tag: '0.11.0' }
          }
        },
        activities
      })
    )

    expect(output(landing.result)).toMatchObject({ status: 'opened', landed: { release: { tag: '0.11.0' } } })
    expect(opened.map(request => request.title)).toEqual(['KIT-1 Land the epic'])
  })

  it('stops on a conflict it could not settle, before opening anything', async () => {
    const { opened, activities } = host()

    const run = await Effect.runPromise(
      testLoop(landEpic, {
        context: landEpicContext,
        input: { taskId: 'task-epic', deliversTo, epic: { ...epic, subTasksDone: true } },
        outputs: { 'sync-default': { status: 'conflict', files: ['a.ts'], reason: 'both rewrote it' } },
        activities
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'conflict' })
    expect(opened).toEqual([])
  })

  it('has no epic branch to land when the Task delivers to the default branch', async () => {
    const run = await Effect.runPromise(
      testLoop(landEpic, {
        context: landEpicContext,
        input: {
          taskId: 'task-epic',
          deliveryTarget: 'default_branch',
          deliversTo: { target: 'default_branch', layer: 'run' }
        }
      })
    )

    expect(output(run.result)).toEqual({
      status: 'not_epic',
      reason: 'The Task lands on the default branch, as this Run says',
      deliversTo: { target: 'default_branch', layer: 'run' }
    })
    expect(run.steps).toEqual([])
  })

  it("asks what to do with the epic's ChangeRequest while Kitman finds no Conductor", async () => {
    const run = await Effect.runPromise(
      testLoop(landEpic, {
        context: landEpicContext,
        input: { taskId: 'task-epic', deliversTo, epic: { ...epic, subTasksDone: true } },
        outputs: { 'sync-default': merged },
        refusedChildren: { conductor: notPublished },
        answers: { 'relanded/unpublished': 'taken_over' },
        activities: host().activities
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'opened',
      changeRequest: { id: 'cr-epic' },
      unsettled: leftOpen
    })
  })
})
