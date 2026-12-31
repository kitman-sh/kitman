import { type BranchChangeRequest, type Comparison, testLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { describe, expect, it } from 'bun:test'
import land from './land'

const repository = (provider: string) => ({
  repoBinding: { id: 'repo-1', provider, host: `${provider}.test`, owner: 'team', name: 'app' },
  defaultBranch: 'master'
})

const byPerson = { kind: 'person', userId: 'user-1', attended: true } as const

const context = { repository: repository('gitlab'), startedBy: byPerson }

const change = (number: string) => ({
  id: `cr-${number}`,
  number,
  title: `KIT-${number} Secret plans`,
  url: `https://gitlab.test/team/app/-/merge_requests/${number}`,
  mergedAt: '2026-11-23T00:00:00.000Z',
  tasks: [{ id: `task-${number}`, key: `KIT-${number}`, title: `Task ${number}` }]
})

const sha = (char: string) => char.repeat(40)

const delivering = (changes: readonly string[], unlinked = 0): Comparison => ({
  base: sha('a'),
  head: sha('b'),
  mergeBase: sha('a'),
  ahead: { commits: changes.length + unlinked, changeRequests: changes.map(change), unlinked },
  behind: { commits: 0, changeRequests: [], unlinked: 0 }
})

const conducted = (status: 'merged' | 'ready' | 'needs_you' | 'handed_back', reason: string, revision?: string) => ({
  status,
  reason,
  fixRounds: 0,
  replies: 0,
  ...(revision === undefined ? undefined : { revision })
})

type Between = { readonly title: string; readonly body: string; readonly source: string; readonly target?: string }

/** A forge that answers each ChangeRequest between two branches with `answer`, recording what was asked. */
const forge = (answer: (request: Between) => BranchChangeRequest) => {
  const asked: Between[] = []

  return {
    asked,
    activities: {
      changeRequest: {
        between: (request: Between) => Effect.sync(() => (asked.push(request), answer(request)))
      }
    }
  }
}

const open = { status: 'open', id: 'cr-9', number: '9', url: 'https://gitlab.test/mr/9', opened: true } as const

const deliveryStart = (type: string) =>
  ({ kind: 'event', eventId: 'event-1', type, payload: {}, attended: false }) as const

const conflictInput = {
  source: 'release/next-beta',
  target: 'release/next',
  repoBindingId: 'repo-1',
  changeRequestId: 'cr-5',
  hold: true
}

/** A read of the ChangeRequest Land was given, between these branches. */
const read = (sourceBranch: string, targetBranch: string) => ({
  head: sha('c'),
  status: 'success',
  source: 'forge',
  jobs: [],
  sourceBranch,
  targetBranch
})

const output = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Land failed: ${String(result.cause)}`)

  return result.value
}

const notPublished = { code: 'loop_not_published', reason: 'Loop "conductor" is not published' }

const leftOpen = [expect.stringContaining('is open for a person to merge')]

describe('land', () => {
  it('opens the ChangeRequest into the default branch, listing what it delivers, and lands it with Conductor', async () => {
    const { asked, activities } = forge(() => open)

    const run = await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'release/next' },
        comparisons: { delivers: delivering(['12', '14'], 1) },
        children: { conductor: conducted('merged', 'Merged at m1', 'm1') },
        activities
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'landed',
      revision: 'm1',
      changeRequest: { id: 'cr-9', number: '9', url: 'https://gitlab.test/mr/9' }
    })
    expect(run.compareLaunches).toEqual([{ step: 'delivers', base: 'origin/master', head: 'origin/release/next' }])
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ source: 'release/next', target: 'master', title: 'Land release/next into master' })
    expect(asked[0]?.body).toContain('- !12\n- !14')
    expect(asked[0]?.body).toContain('1 commit')
    expect(asked[0]?.body).not.toMatch(/KIT-|Secret|Task/)
    // Conductor asks before the merge as for any ChangeRequest, so Land never tells it to merge unasked.
    expect(run.childLaunches).toEqual([{ step: 'conductor', loop: 'conductor', input: { changeRequestId: 'cr-9' } }])
  })

  it.each(['mission', 'drain', 'manual'] as const)(
    'passes its %s release trigger to Conductor, so the merge starts no Release of its own',
    async releaseTrigger => {
      const run = await Effect.runPromise(
        testLoop(land, {
          context,
          input: { source: 'integration/checkout-qa', releaseTrigger },
          children: { conductor: conducted('merged', 'Merged at m1', 'm1') },
          activities: forge(() => open).activities
        })
      )

      expect(run.childLaunches).toEqual([
        { step: 'conductor', loop: 'conductor', input: { changeRequestId: 'cr-9', releaseTrigger } }
      ])
    }
  )

  it('opens into the given target, else the branch the source delivers into, with a title of its own', async () => {
    const { asked, activities } = forge(() => open)
    const children = { conductor: conducted('merged', 'Merged at m2', 'm2') }

    await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'release/next-m1', deliversInto: 'release/next' },
        children,
        activities
      })
    )
    await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'develop', target: 'main', deliversInto: 'release/next', title: 'Ship develop' },
        children,
        activities
      })
    )

    expect(asked.map(({ source, target, title }) => ({ source, target, title }))).toEqual([
      { source: 'release/next-m1', target: 'release/next', title: 'Land release/next-m1 into release/next' },
      { source: 'develop', target: 'main', title: 'Ship develop' }
    ])
  })

  it('with merge and an approved head merges only that head, level with its target, or ends moved at another', async () => {
    const { activities } = forge(() => open)
    const children = { conductor: conducted('merged', 'Merged at m1', 'm1') }

    const approved = await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'release/next', merge: true, head: sha('C') },
        hostSteps: { head: read('release/next', 'master') },
        children,
        activities
      })
    )

    const moved = await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'release/next', merge: true, head: sha('d') },
        hostSteps: { head: read('release/next', 'master') },
        children,
        activities
      })
    )

    expect(output(approved.result)).toMatchObject({ status: 'landed', revision: 'm1' })
    expect(approved.childLaunches).toEqual([
      {
        step: 'conductor',
        loop: 'conductor',
        input: { changeRequestId: 'cr-9', merge: true, level: true, head: sha('c') }
      }
    ])
    expect(output(moved.result)).toMatchObject({ status: 'moved', changeRequest: { id: 'cr-9' } })
    expect(output(moved.result).reason).toContain(`moved to ${sha('c')}`)
    expect(moved.childLaunches).toEqual([])
  })

  it('with hold gets it level, green and approved, and ends ready', async () => {
    const { activities } = forge(() => open)

    const run = await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'release/next', hold: true },
        children: { conductor: conducted('ready', 'Level with master, green and approved at h1; held, not merged') },
        activities
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'ready',
      reason: 'Level with master, green and approved at h1; held, not merged'
    })
    expect(output(run.result)).not.toHaveProperty('revision')
    expect(run.childLaunches).toEqual([
      { step: 'conductor', loop: 'conductor', input: { changeRequestId: 'cr-9', hold: true } }
    ])
  })

  it('starts held from each delivery Event, in the repository and between the branches it names', () => {
    const between = { source: 'branch', target: 'base', repoBindingId: 'repository' }

    expect(land.when).toEqual([
      { name: 'open-delivery', event: 'delivery.missing', input: between, values: { hold: true } },
      {
        name: 'level-delivery',
        event: 'delivery.conflicted',
        input: { ...between, changeRequestId: 'changeRequestId' },
        values: { hold: true }
      }
    ])
  })

  it('holds when a delivery Event started it, whatever an Input Default made of hold', async () => {
    const run = await Effect.runPromise(
      testLoop(land, {
        context: { ...context, startedBy: deliveryStart('delivery.missing') },
        input: { source: 'release/next', target: 'master', hold: false },
        children: { conductor: conducted('ready', 'Held, not merged') },
        ...forge(() => open)
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'ready' })
    expect(run.childLaunches).toEqual([
      { step: 'conductor', loop: 'conductor', input: { changeRequestId: 'cr-9', hold: true } }
    ])
  })

  it('works on the conflicting ChangeRequest it was given, opening none, while it still delivers the branch', async () => {
    const { asked, activities } = forge(() => open)

    const run = await Effect.runPromise(
      testLoop(land, {
        context: { ...context, startedBy: deliveryStart('delivery.conflicted') },
        input: conflictInput,
        hostSteps: { delivering: read('release/next-beta', 'release/next') },
        children: { conductor: conducted('ready', 'Level, green and approved; held, not merged') },
        activities
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'ready' })
    expect(asked).toEqual([])
    expect(run.childLaunches).toEqual([
      { step: 'conductor', loop: 'conductor', input: { changeRequestId: 'cr-5', hold: true } }
    ])

    const moved = await Effect.runPromise(
      testLoop(land, {
        context: { ...context, startedBy: deliveryStart('delivery.conflicted') },
        input: conflictInput,
        hostSteps: { delivering: read('release/next-beta', 'master') },
        activities
      })
    )

    expect(output(moved.result)).toMatchObject({ status: 'nothing' })
    expect([...asked, ...moved.childLaunches]).toEqual([])

    const closed = await Effect.runPromise(
      testLoop(land, {
        context: { ...context, startedBy: deliveryStart('delivery.conflicted') },
        input: conflictInput,
        hostSteps: { delivering: read('release/next-beta', 'release/next') },
        refusedChildren: { conductor: { code: 'change_request_not_open', reason: 'ChangeRequest cr-5 is closed' } },
        activities
      })
    )

    expect(output(closed.result)).toMatchObject({ status: 'nothing' })
  })

  it('waits for the Run on the branch when its Input says so, as a PM landing a finished Mission does', async () => {
    const landed = await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'release/next-beta', target: 'release/next', waitForBranch: true },
        refusedChildren: {
          conductor: { code: 'task_branch_busy', reason: 'Run run-7 is still working on the branch release/next-beta' }
        },
        children: { 'conductor:1': conducted('ready', 'Level, green and approved') },
        ...forge(() => open)
      })
    )

    expect(output(landed.result)).toMatchObject({ status: 'ready' })
    expect(landed.waits.map(wait => wait.step)).toEqual(['branch-free:1'])
  })

  it('waits for the Run on the branch to leave it before settling a conflict, and tells the lead once it never did', async () => {
    const busy = { code: 'task_branch_busy', reason: 'Run run-7 is still working on the branch release/next-beta' }
    const startedBy = deliveryStart('delivery.conflicted')
    const hostSteps = { delivering: read('release/next-beta', 'release/next') }

    const freed = await Effect.runPromise(
      testLoop(land, {
        context: { ...context, startedBy },
        input: conflictInput,
        hostSteps,
        refusedChildren: { conductor: busy },
        children: { 'conductor:1': conducted('ready', 'Level, green and approved; held, not merged') },
        ...forge(() => open)
      })
    )

    expect(output(freed.result)).toMatchObject({ status: 'ready' })
    expect(freed.waits.map(wait => wait.step)).toEqual(['branch-free:1'])

    const refusedChildren = Object.fromEntries(
      ['conductor', ...Array.from({ length: 14 }, (_, index) => `conductor:${index + 1}`)].map(step => [step, busy])
    )

    const never = await Effect.runPromise(
      testLoop(land, {
        context: { ...context, startedBy },
        input: conflictInput,
        hostSteps,
        refusedChildren,
        ...forge(() => open)
      })
    )

    expect(output(never.result)).toMatchObject({
      status: 'needs_you',
      conflicts: [],
      unsettled: [expect.stringContaining('Another Run still worked the branch after eight days')]
    })
    expect(never.waits).toHaveLength(14)

    const gone = await Effect.runPromise(
      testLoop(land, {
        context: { ...context, startedBy },
        input: conflictInput,
        hostSteps,
        refusedChildren: { conductor: busy },
        events: { 'branch-free:1': { type: 'change_request.closed', payload: { changeRequestId: 'cr-5' } } },
        ...forge(() => open)
      })
    )

    expect(output(gone.result)).toMatchObject({ status: 'nothing' })
  })

  it('names the files of a held conflict Conductor could not settle', async () => {
    const reason = 'Merging master in conflicts on src/a.ts, src/b.ts: both changed the same lines'

    const run = await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'release/next', target: 'master', hold: true },
        children: { conductor: { ...conducted('needs_you', reason), conflicts: ['src/a.ts', 'src/b.ts'] } },
        ...forge(() => ({ ...open, opened: false }))
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'needs_you', reason, conflicts: ['src/a.ts', 'src/b.ts'] })
  })

  it('continues on the ChangeRequest an earlier Run opened for the same branches', async () => {
    const { activities } = forge(() => ({ ...open, opened: false }))

    const run = await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'release/next' },
        children: { conductor: conducted('merged', 'Merged at m3', 'm3') },
        activities
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'landed', changeRequest: { id: 'cr-9' } })
    expect(run.childLaunches.map(launch => launch.input)).toEqual([{ changeRequestId: 'cr-9' }])
  })

  it('ends nothing when the branches do not differ, and elsewhere when another Team holds the ChangeRequest', async () => {
    const nothing = await Effect.runPromise(
      testLoop(land, { context, input: { source: 'release/next' }, ...forge(() => ({ status: 'nothing' })) })
    )

    const elsewhere = await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'release/next' },
        ...forge(() => ({ status: 'elsewhere', team: 'Payments' }))
      })
    )

    expect(output(nothing.result)).toEqual({
      status: 'nothing',
      reason: 'master already has every commit of release/next'
    })
    expect(output(elsewhere.result)).toEqual({
      status: 'elsewhere',
      reason: 'Payments holds the ChangeRequest from release/next into master',
      team: 'Payments'
    })
    expect([...nothing.childLaunches, ...elsewhere.childLaunches]).toEqual([])
  })

  it('reads partial when it must deliver the branch and another Team holds the ChangeRequest', async () => {
    const run = await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'integration/checkout-qa', waitForBranch: true },
        ...forge(() => ({ status: 'elsewhere', team: 'a private Team' }))
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'elsewhere',
      unsettled: ['a private Team holds the ChangeRequest from integration/checkout-qa into master, so nothing merged']
    })
  })

  it('reads the merge revision when a person or another Run merged the ChangeRequest Conductor waited on', async () => {
    const run = await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'release/next' },
        children: { conductor: conducted('merged', 'A person merged the ChangeRequest') },
        ...forge(() => open)
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'landed',
      reason: 'A person merged the ChangeRequest',
      // The step double answers the revision Kitman recorded for the ChangeRequest.
      revision: 'merged-cr-9'
    })
  })

  it('ends busy, naming the Run, while another Run works the source branch, such as an earlier Land', async () => {
    const reason = 'Run run-7 is still working on the branch release/next; wait for it, or stop it first'

    const run = await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'release/next' },
        refusedChildren: { conductor: { code: 'task_branch_busy', reason } },
        ...forge(() => ({ ...open, opened: false }))
      })
    )

    expect(output(run.result)).toEqual({
      status: 'busy',
      reason,
      changeRequest: { id: 'cr-9', number: '9', url: 'https://gitlab.test/mr/9' }
    })
  })

  it('fails on any other refusal of Conductor', async () => {
    const run = await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'release/next' },
        refusedChildren: { conductor: { code: 'loop_input_invalid', reason: 'Loop "conductor" refuses the Input' } },
        ...forge(() => open)
      })
    )

    expect(Exit.isSuccess(run.result)).toBe(false)
  })

  it("ends with Conductor's reason when the ChangeRequest needs a person", async () => {
    const needsYou = await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'release/next' },
        children: { conductor: conducted('needs_you', 'The ChangeRequest was closed') },
        ...forge(() => open)
      })
    )

    const handedBack = await Effect.runPromise(
      testLoop(land, {
        context,
        input: { source: 'release/next' },
        children: { conductor: conducted('handed_back', 'Its fix rounds ran out') },
        ...forge(() => open)
      })
    )

    expect(output(needsYou.result)).toMatchObject({ status: 'needs_you', reason: 'The ChangeRequest was closed' })
    expect(output(handedBack.result)).toMatchObject({ status: 'needs_you', reason: 'Its fix rounds ran out' })
  })

  it('names each delivered ChangeRequest as the forge does, and says when the list stops short', async () => {
    const { asked, activities } = forge(() => ({ status: 'nothing' }))

    await Effect.runPromise(
      testLoop(land, {
        context: { repository: repository('github'), startedBy: byPerson },
        input: { source: 'develop' },
        comparisons: { delivers: { ...delivering(['3']), truncated: true } },
        activities
      })
    )
    await Effect.runPromise(
      testLoop(land, {
        context: { repository: repository('git'), startedBy: byPerson },
        input: { source: 'develop' },
        comparisons: { delivers: delivering(['4']) },
        activities
      })
    )
    await Effect.runPromise(
      testLoop(land, { context, input: { source: 'develop' }, comparisons: { delivers: delivering([]) }, activities })
    )

    expect(asked[0]?.body).toContain('- #3')
    expect(asked[0]?.body).toContain('more than these')
    expect(asked[1]?.body).toContain(`- ${change('4').url}`)
    expect(asked[2]?.body).toContain('no merged ChangeRequest')
  })

  it('asks what to do with its ChangeRequest while Kitman finds no Conductor', async () => {
    const landing = (answer: string, refused = {}) =>
      Effect.runPromise(
        testLoop(land, {
          context,
          input: { source: 'release/next', hold: true },
          refusedChildren: { conductor: notPublished, ...refused },
          answers: { 'relanded/unpublished': answer },
          children: { 'relanded/land': conducted('ready', 'Level, green and approved') },
          ...forge(() => open)
        })
      )

    const takenOver = await landing('taken_over')
    const again = await landing('try_again')
    const busy = await landing('try_again', { 'relanded/land': { code: 'task_branch_busy', reason: 'Run run-7' } })

    expect(output(takenOver.result)).toMatchObject({ status: 'needs_you', unsettled: leftOpen })
    expect(output(again.result)).toMatchObject({ status: 'ready' })
    expect(again.childLaunches).toMatchObject([{ input: { changeRequestId: 'cr-9', hold: true } }])
    expect(output(busy.result)).toMatchObject({ status: 'busy', reason: 'Run run-7' })
  })
})
