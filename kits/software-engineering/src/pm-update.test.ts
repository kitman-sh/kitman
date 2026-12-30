import { describe, expect, it } from 'bun:test'
import {
  actionsOfJournal,
  type DraftUpdateRequest,
  type MissionHealth,
  type MissionStanding,
  type MissionWorkTask,
  type ProjectActivityResult,
  type RecordedEvent,
  StepFailed,
  testLoop
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import pmMission from './pm-mission'
import { doneReport, withReport } from './pm-update'

const missionId = 'mission-1'

const event = (sequence: number, type: string, data: RecordedEvent['data'] = {}): RecordedEvent => ({
  sequence,
  id: `${type}:${sequence}`,
  type,
  occurredAt: '2026-12-10T10:00:00.000Z',
  correlation: { missionId },
  data: { missionId, ...data }
})

const completed = event(900, 'mission.completed')

const leadChanged = (sequence: number) => event(sequence, 'mission.lead_changed', { to: 'user-2' })

const milestoneClosed = event(101, 'milestone.closed', { milestoneId: 'milestone-1' })

const parked = [{ id: 'task-1', key: 'KIT-1' }]

const task = (key: string, fields: Partial<MissionWorkTask> = {}): MissionWorkTask => ({
  id: key,
  key,
  title: `Title of ${key}`,
  stateCategory: 'completed',
  releaseTags: [],
  ...fields
})

/** The Mission as Kitman keeps it across the PM Runs of a test: its facts, and its drafts by key. */
const missionHost = (fields: Partial<MissionStanding> = {}) => {
  const facts: MissionStanding = {
    at: '2026-12-10T10:00:00.000Z',
    status: 'active',
    openTasks: 2,
    parked: [],
    leadTimes: {},
    ...fields
  }

  const drafts = new Map<string, DraftUpdateRequest & { readonly id: string }>()
  const refusals: string[] = []
  let latest = facts.reported

  return {
    facts,
    drafts,
    refusals,
    discard: () => {
      latest = undefined
    },
    activities: {
      missionStanding: {
        run: () => Effect.sync(() => ({ ...facts, ...(latest === undefined ? undefined : { reported: latest }) }))
      },
      missionWork: {
        run: () =>
          Effect.succeed({
            tasks: [task('KIT-1', { delivery: 'released', releaseTags: ['1.2.0'] })],
            milestones: [{ id: 'milestone-1', name: 'Beta' }]
          })
      },
      draftUpdate: {
        run: (request: DraftUpdateRequest, step: string) =>
          Effect.suspend(() => {
            const refusal = refusals.shift()

            if (refusal !== undefined) return Effect.fail(new StepFailed({ step, reason: refusal }))
            const key = request.draftKey ?? step
            const kept = drafts.get(key)

            if (kept !== undefined) return Effect.succeed({ id: kept.id })
            const id = `update-${drafts.size + 1}`

            drafts.set(key, { ...request, id })
            latest = { updateId: id, health: request.health }

            return Effect.succeed({ id })
          })
      }
    }
  }
}

type Script = Omit<Parameters<typeof testLoop>[1], 'input'>

const run = (host: ReturnType<typeof missionHost>, script: Script) =>
  Effect.runPromise(testLoop(pmMission, { input: { missionId }, activities: host.activities, ...script }))

const updates = (journal: Parameters<typeof actionsOfJournal>[0]) =>
  actionsOfJournal(journal).flatMap(({ entry }) =>
    entry.kind.startsWith('update_') ? [[entry.kind, entry.reason]] : []
  )

const drafted = (host: ReturnType<typeof missionHost>): [string, MissionHealth][] =>
  [...host.drafts].map(([key, { health }]) => [key, health])

const onTrack = { updateId: 'update-0', health: 'on_track' } as const

const writeAt = (cause: string) => `reported[${cause}]/written/write`

const prose = { note: 'KIT-1 waits on a licence.' }

describe('a Mission Update on a change of health', () => {
  it('is drafted once, and not again by later unrelated Events while it waits for approval', async () => {
    const host = missionHost({ reported: onTrack, parked })

    const script = {
      recordedEvents: [leadChanged(101), leadChanged(102), leadChanged(103), completed],
      outputs: { [writeAt('101:mission.lead_changed')]: prose }
    }

    const ran = await run(host, script)

    expect(drafted(host)).toEqual([
      ['101:mission.lead_changed', 'at_risk'],
      ['900:mission.completed', 'at_risk']
    ])
    expect(host.drafts.get('101:mission.lead_changed')?.note).toBe(prose.note)
    expect(updates(ran.journal.activities)[0]).toEqual([
      'update_drafted',
      'Health moved from on track to at risk: the PM parked KIT-1.'
    ])
    expect(ran.agentLaunches.filter(launch => launch.agent === 'writer').map(launch => launch.steers)).toEqual([
      'leave',
      'leave'
    ])

    const replayed = await run(host, { ...script, journal: ran.journal })

    expect(replayed.activities).toEqual([])
    expect(host.drafts.size).toBe(2)
  })

  it('is not drafted again by this Run once a person discards it', async () => {
    const host = missionHost({ reported: onTrack, parked })
    const { missionStanding } = host.activities

    await run(host, {
      recordedEvents: [leadChanged(101), leadChanged(102), completed],
      activities: {
        ...host.activities,
        missionStanding: {
          run: (_request, step) =>
            missionStanding
              .run()
              .pipe(Effect.tap(() => Effect.sync(() => (step.endsWith(':drafted') ? host.discard() : undefined))))
        }
      }
    })

    expect([...host.drafts.keys()]).toEqual(['101:mission.lead_changed', '900:mission.completed'])
  })

  it('is the first one after an Event when the PM reported none yet', async () => {
    const host = missionHost()
    const ran = await run(host, { recordedEvents: [leadChanged(101), leadChanged(102), completed] })

    expect(drafted(host)[0]).toEqual(['101:mission.lead_changed', 'on_track'])
    expect(host.drafts.get('101:mission.lead_changed')?.note).toBe('It is on track: no Task is parked.')
    expect(host.drafts.size).toBe(2)
    expect(updates(ran.journal.activities)[0]?.[1]).toBe('First health reported, on track: no Task is parked.')
  })

  it('is at risk and names a Task needing a person even when the Mission was already at risk for being parked', async () => {
    const host = missionHost({
      reported: { updateId: 'update-0', health: 'at_risk' },
      parked
    })

    const nextStanding = {
      ...host.facts,
      needingPerson: [{ id: 'task-1', key: 'KIT-1', reason: 'Feedback is not configured on this control plane' }]
    }

    const ran = await run(host, {
      recordedEvents: [leadChanged(101), leadChanged(102), completed],
      activities: {
        ...host.activities,
        missionStanding: {
          run: () => Effect.sync(() => ({ ...nextStanding, reported: { updateId: 'update-0', health: 'at_risk' } }))
        }
      }
    })

    const first = updates(ran.journal.activities)[0]

    expect(first?.[1]).toContain('KIT-1 needs a person: its Kitman Feedback could not be delivered')
    // Not drafted a second time for the same Task on leadChanged(102).
    expect([...host.drafts.keys()]).toEqual(['101:mission.lead_changed', '900:mission.completed'])
  })

  it('names a Task needing a person when the Mission is already off track past its target date', async () => {
    const host = missionHost({
      reported: { updateId: 'update-0', health: 'off_track' },
      targetDate: '2026-12-20',
      at: '2026-12-24T08:00:00.000Z'
    })

    const nextStanding = {
      ...host.facts,
      needingPerson: [{ id: 'task-1', key: 'KIT-1', reason: 'Feedback is not configured on this control plane' }]
    }

    const ran = await run(host, {
      recordedEvents: [leadChanged(101), leadChanged(102), completed],
      activities: {
        ...host.activities,
        missionStanding: {
          run: () => Effect.sync(() => ({ ...nextStanding, reported: { updateId: 'update-0', health: 'off_track' } }))
        }
      }
    })

    const first = updates(ran.journal.activities)[0]

    expect(first?.[1]).toContain('Health remains off track')
    expect(first?.[1]).toContain('KIT-1 needs a person: its Kitman Feedback could not be delivered')
    expect([...host.drafts.keys()]).toEqual(['101:mission.lead_changed', '900:mission.completed'])
  })

  it('is tried again at the next Event when Kitman refused it, journaling the refusal once and writing it once', async () => {
    const host = missionHost({ reported: onTrack, parked })

    host.refusals.push('Nobody can approve it', 'Nobody can approve it')

    const ran = await run(host, {
      recordedEvents: [leadChanged(101), leadChanged(102), leadChanged(103), completed],
      outputs: { [writeAt('101:mission.lead_changed')]: prose }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(updates(ran.journal.activities).map(([kind]) => kind)).toEqual([
      'update_not_drafted',
      'update_drafted',
      'update_drafted'
    ])
    expect(host.drafts.get('103:mission.lead_changed')?.note).toBe(prose.note)
  })
})

describe('what the writer of a Mission Update gets', () => {
  it('is the activity since the last Update, the newest first, with a note of what was left out', async () => {
    const busy = {
      mission: { id: missionId, name: 'Launch' },
      health: 'on_track',
      since: '2026-12-01T10:00:00.000Z',
      newestFirst: true,
      runs: [],
      taskChanges: Array.from({ length: 2000 }, (_, change) => ({
        taskKey: `KIT-${change}`,
        title: 'Rate-limit the API',
        change: 'Moved to Done',
        at: '2026-12-09T10:00:00.000Z'
      })),
      omitted: { runs: 1, taskChanges: 40, entries: 0 }
    } satisfies ProjectActivityResult

    const host = missionHost({ reported: onTrack, parked })

    const ran = await run(host, {
      recordedEvents: [leadChanged(101), completed],
      activities: { ...host.activities, projectActivity: { run: () => Effect.succeed(busy) } },
      outputs: { [writeAt('101:mission.lead_changed')]: prose }
    })

    const prompt = ran.agentLaunches.find(launch => launch.agent === 'writer')?.prompt ?? ''
    const shown = [...prompt.matchAll(/"KIT-(\d+)"/gu)].map(([, change]) => Number(change))

    expect(prompt).toContain('since its last Update on Dec 1')
    expect(prompt).toContain('the newest first')
    expect(shown.length).toBeGreaterThan(50)
    expect(shown).toEqual(shown.map((_, index) => index))
    expect(prompt).toContain(
      `Left out, all older: 1 Run, ${2040 - shown.length} Task changes and 0 Transcript entries of the Runs above.`
    )
    expect(host.drafts.get('101:mission.lead_changed')?.writtenFrom.taskChanges).toBe(shown.length)
  })
})

describe('what the writer gets from a Control Plane that reads oldest first', () => {
  it('is the newest of it, the newest first', async () => {
    const host = missionHost({ reported: onTrack, parked })

    const oldestFirst: ProjectActivityResult = {
      mission: { id: missionId, name: 'Launch' },
      runs: [],
      taskChanges: Array.from({ length: 2000 }, (_, change) => ({
        taskKey: `KIT-${change}`,
        title: 'Rate-limit the API',
        change: 'Moved to Done',
        at: '2026-12-09T10:00:00.000Z'
      }))
    }

    const ran = await run(host, {
      recordedEvents: [leadChanged(101), completed],
      activities: { ...host.activities, projectActivity: { run: () => Effect.succeed(oldestFirst) } }
    })

    const prompt = ran.agentLaunches.find(launch => launch.agent === 'writer')?.prompt ?? ''
    const shown = [...prompt.matchAll(/"KIT-(\d+)"/gu)].map(([, change]) => Number(change))

    expect(shown.length).toBeGreaterThan(50)
    expect(shown).toEqual(shown.map((_, index) => 1999 - index))
  })
})

describe('a Mission Update whose Mission cannot be read', () => {
  /** Fails the first read, as Kitman refusing it does. */
  const failingOnce = <A>(then: () => Effect.Effect<A>) => {
    let failed = false

    return {
      run: (_request: { readonly missionId: string }, step: string) =>
        Effect.suspend((): Effect.Effect<A, StepFailed> => {
          if (failed) return then()
          failed = true

          return Effect.fail(new StepFailed({ step, reason: 'Project not found' }))
        })
    }
  }

  const refusedRead = (_request: { readonly missionId: string }, step: string) =>
    Effect.fail(new StepFailed({ step, reason: 'Project not found' }))

  it('is journaled as not drafted when its activity cannot be read, and tried again at the next Event', async () => {
    const host = missionHost({ reported: onTrack, parked })

    const projectActivity = failingOnce(() =>
      Effect.succeed({ mission: { id: missionId, name: 'Launch' }, runs: [], taskChanges: [] })
    )

    const ran = await run(host, {
      recordedEvents: [leadChanged(101), leadChanged(102), completed],
      activities: { ...host.activities, projectActivity },
      outputs: { [writeAt('102:mission.lead_changed')]: prose }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(updates(ran.journal.activities).slice(0, 2)).toEqual([
      [
        'update_not_drafted',
        'Not drafted: its activity could not be read: Project not found: Health moved from on track to at risk: the PM parked KIT-1.'
      ],
      ['update_drafted', 'Health moved from on track to at risk: the PM parked KIT-1.']
    ])
    expect(host.drafts.get('102:mission.lead_changed')?.note).toBe(prose.note)
  })

  it('is still drafted on an occasion, in the words of Kitman, when its activity cannot be read', async () => {
    const host = missionHost({ reported: onTrack })

    const ran = await run(host, {
      recordedEvents: [milestoneClosed, completed],
      activities: { ...host.activities, projectActivity: { run: refusedRead } }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(host.drafts.get('101:milestone.closed')?.note).toBe(
      'Milestone Beta closed. It is on track: no Task is parked.'
    )
    expect(host.drafts.get('900:mission.completed')?.note).toBe(
      'Its Mission completed. It is on track: no Task is parked.\n\nReleased:\n- KIT-1 Title of KIT-1: released in 1.2.0'
    )
    expect(updates(ran.journal.activities)).toEqual([
      ['update_drafted', 'Milestone Beta closed. Its activity could not be read: Project not found'],
      ['update_drafted', 'Its Mission completed. Its activity could not be read: Project not found']
    ])
  })

  it('is still drafted on an occasion, without its Tasks, when they cannot be read', async () => {
    const host = missionHost({ reported: onTrack })

    const ran = await run(host, {
      recordedEvents: [milestoneClosed, completed],
      activities: { ...host.activities, missionWork: { run: refusedRead } }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(host.drafts.get('101:milestone.closed')?.note).toContain('A Milestone closed.')
    expect(host.drafts.get('900:mission.completed')?.note).toEndWith(
      '\n\nIts Tasks could not be read, so none is named here.'
    )
    expect(updates(ran.journal.activities)).toEqual([
      ['update_drafted', 'A Milestone closed. Its Tasks could not be read: Project not found'],
      ['update_drafted', 'Its Mission completed. Its Tasks could not be read: Project not found']
    ])
  })

  it('is journaled as not drafted when its standing cannot be read', async () => {
    const host = missionHost({ reported: onTrack, parked })
    const { run: read } = host.activities.missionStanding

    const missionStanding = {
      run: (_request: { readonly missionId: string }, step: string) =>
        Effect.suspend((): Effect.Effect<MissionStanding, StepFailed> =>
          step.includes(':101:') ? Effect.fail(new StepFailed({ step, reason: 'Project not found' })) : read()
        )
    }

    const ran = await run(host, {
      recordedEvents: [leadChanged(101), leadChanged(102), completed],
      activities: { ...host.activities, missionStanding }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(updates(ran.journal.activities).slice(0, 2)).toEqual([
      ['update_not_drafted', 'Not drafted: its standing could not be read: Project not found'],
      ['update_drafted', 'Health moved from on track to at risk: the PM parked KIT-1.']
    ])
  })

  /** The host's standing, refused at the Steps whose name `refuses` picks. */
  const standingRefusedAt = (host: ReturnType<typeof missionHost>, refuses: (step: string) => boolean) => ({
    run: (request: { readonly missionId: string }, step: string): Effect.Effect<MissionStanding, StepFailed> =>
      refuses(step) ? refusedRead(request, step) : host.activities.missionStanding.run()
  })

  it('is journaled once while its standing cannot be read, and then drafted for the Milestone that closed meanwhile', async () => {
    const host = missionHost({ reported: onTrack })
    const missionStanding = standingRefusedAt(host, step => /:(?:99|100|101|102):/u.test(step))

    const ran = await run(host, {
      recordedEvents: [
        leadChanged(99),
        leadChanged(100),
        milestoneClosed,
        leadChanged(102),
        leadChanged(103),
        completed
      ],
      activities: { ...host.activities, missionStanding }
    })

    expect(updates(ran.journal.activities)).toEqual([
      ['update_not_drafted', 'Not drafted: its standing could not be read: Project not found'],
      ['update_not_drafted', 'Not drafted: its standing could not be read: Project not found'],
      ['update_drafted', 'Milestone Beta closed.'],
      ['update_drafted', 'Its Mission completed.']
    ])
    expect(drafted(host)).toEqual([
      ['101:milestone.closed', 'on_track'],
      ['900:mission.completed', 'on_track']
    ])
  })

  it('leaves the PM running when Kitman also refuses the draft for a Milestone it could not read the standing for', async () => {
    const host = missionHost({ reported: onTrack })

    host.refusals.push('Nobody can see the Mission')

    const ran = await run(host, {
      recordedEvents: [milestoneClosed, leadChanged(102), completed],
      activities: { ...host.activities, missionStanding: standingRefusedAt(host, step => step.includes(':101:')) }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(updates(ran.journal.activities)).toEqual([
      ['update_not_drafted', 'Not drafted: its standing could not be read: Project not found'],
      ['update_not_drafted', 'Not drafted: Nobody can see the Mission: Milestone Beta closed.'],
      ['update_drafted', 'Its Mission completed.']
    ])
  })

  it('is drafted once, saying its health could not be checked, when the read after it fails', async () => {
    const host = missionHost({ reported: onTrack, parked })

    const ran = await run(host, {
      recordedEvents: [milestoneClosed, leadChanged(102), leadChanged(103), completed],
      activities: {
        ...host.activities,
        missionStanding: standingRefusedAt(host, step => step.includes(':101:') || step.endsWith(':drafted'))
      }
    })

    expect(updates(ran.journal.activities)).toEqual([
      ['update_not_drafted', 'Not drafted: its standing could not be read: Project not found'],
      [
        'update_drafted',
        'Milestone Beta closed; health moved from on track to at risk: the PM parked KIT-1. Whether it has this health could not be read: Project not found'
      ],
      ['update_drafted', 'Its Mission completed.']
    ])
    expect(drafted(host)).toEqual([
      ['101:milestone.closed', 'at_risk'],
      ['900:mission.completed', 'at_risk']
    ])
  })

  it("leaves a change of health to its own draft when the read after an earlier PM Run's draft fails", async () => {
    const host = missionHost({ reported: onTrack })
    const waits: (string | undefined)[] = []

    const nextEvents = {
      run: ({
        after,
        types,
        until
      }: {
        readonly after: number
        readonly types?: readonly string[]
        readonly until?: string | undefined
      }) =>
        Effect.sync(() => {
          if (types?.length === 1 && types[0] === 'mission.land_merged') return { events: [], cursor: after }

          if (after === 0) return { events: [milestoneClosed], cursor: 101 }
          waits.push(until)

          return until === undefined ? { events: [completed], cursor: 900 } : { events: [], cursor: after }
        })
    }

    await run(host, { recordedEvents: [], activities: { ...host.activities, nextEvents } })
    Object.assign(host.facts, { parked, at: '2026-12-11T10:00:00.000Z' })
    waits.length = 0

    await run(host, {
      recordedEvents: [],
      activities: {
        ...host.activities,
        nextEvents,
        missionStanding: standingRefusedAt(host, step => step === 'standing:101:milestone.closed:drafted')
      }
    })

    expect(waits).toEqual(['2026-12-11T11:00:00.000Z', undefined])
    expect(drafted(host)).toEqual([
      ['101:milestone.closed', 'on_track'],
      ['900:mission.completed', 'on_track'],
      ['time:2026-12-11T11:00:00.000Z', 'at_risk']
    ])
  })

  it('leaves the PM running when its standing cannot be read as it starts, and carries out an earlier answer later', async () => {
    const host = missionHost({ reported: onTrack, unappliedMove: 'question-1' })

    const ran = await run(host, {
      recordedEvents: [leadChanged(101), leadChanged(102), completed],
      activities: { ...host.activities, missionStanding: standingRefusedAt(host, step => step === 'standing:start') }
    })

    expect(Exit.isSuccess(ran.result)).toBe(true)
    expect(updates(ran.journal.activities)[0]).toEqual([
      'update_not_drafted',
      'Not drafted: its standing could not be read: Project not found'
    ])
    expect(ran.steps.filter(step => step.kind === 'move_target_date').map(step => step.name)).toEqual([
      'move_target_date:question-1'
    ])
  })
})

describe('a Mission Update on an occasion', () => {
  it('is drafted once when a Milestone closes and once when the Mission completes, and never again for the same Event', async () => {
    const host = missionHost({ reported: onTrack })

    const script = {
      recordedEvents: [milestoneClosed, completed],
      outputs: {
        [writeAt('101:milestone.closed')]: { note: 'Beta is out.' },
        [writeAt('900:mission.completed')]: { note: 'All of it shipped.' }
      }
    }

    const ran = await run(host, script)

    const both = [
      ['101:milestone.closed', 'on_track'],
      ['900:mission.completed', 'on_track']
    ] as const

    expect(drafted(host)).toEqual(both.map(pair => [...pair]))
    expect(updates(ran.journal.activities)).toEqual([
      ['update_drafted', 'Milestone Beta closed.'],
      ['update_drafted', 'Its Mission completed.']
    ])
    expect(host.drafts.get('900:mission.completed')?.note).toBe(
      'All of it shipped.\n\nReleased:\n- KIT-1 Title of KIT-1: released in 1.2.0'
    )

    expect((await run(host, { ...script, journal: ran.journal })).activities).toEqual([])
    // A PM Run started later, with no journal of the first, reads the same Events again.
    await run(host, script)

    expect(host.drafts.size).toBe(2)
  })

  it('leaves a change of health to a draft of its own when an earlier PM Run already drafted on that Event', async () => {
    const host = missionHost({ reported: onTrack })

    const events = {
      recordedEvents: [milestoneClosed, leadChanged(102), completed],
      activities: {
        ...host.activities,
        nextEvents: {
          run: ({ after, until }: { readonly after: number; readonly until?: string | undefined }) =>
            Effect.succeed(
              after === 0
                ? { events: [milestoneClosed], cursor: 101 }
                : until === undefined
                  ? { events: [completed], cursor: 900 }
                  : { events: [], cursor: after }
            )
        }
      }
    }

    await run(host, events)
    Object.assign(host.facts, { parked, at: '2026-12-11T10:00:00.000Z' })

    const again = await run(host, events)

    expect(drafted(host)).toEqual([
      ['101:milestone.closed', 'on_track'],
      ['900:mission.completed', 'on_track'],
      ['time:2026-12-11T10:00:00.000Z', 'at_risk']
    ])
    expect(updates(again.journal.activities)).toEqual([
      ['update_drafted', 'Health moved from on track to at risk: the PM parked KIT-1.'],
      ['update_drafted', 'Its Mission completed.']
    ])
  })

  it('is one draft when the health changed on that Event too', async () => {
    const host = missionHost({ reported: onTrack, parked })
    const ran = await run(host, { recordedEvents: [milestoneClosed, completed] })

    expect(drafted(host)[0]).toEqual(['101:milestone.closed', 'at_risk'])
    expect(host.drafts.size).toBe(2)
    expect(updates(ran.journal.activities)[0]?.[1]).toBe(
      'Milestone Beta closed; health moved from on track to at risk: the PM parked KIT-1.'
    )
  })
})

describe('a Mission Update when time alone changes health', () => {
  const deadline = '2026-12-21T00:00:00.000Z'

  /** Reads as Kitman does with no Event recorded: nothing until `until`, which the clock then stands at. */
  const quietReads = (host: ReturnType<typeof missionHost>, rounds: number) => {
    const untils: (string | undefined)[] = []

    return {
      untils,
      nextEvents: {
        run: ({
          after,
          types,
          until
        }: {
          readonly after: number
          readonly types?: readonly string[]
          readonly until?: string | undefined
        }) =>
          Effect.sync(() => {
            if (types?.length === 1 && types[0] === 'mission.land_merged') return { events: [], cursor: after }

            untils.push(until)

            if (untils.length > rounds) return { events: [completed], cursor: completed.sequence }

            if (until !== undefined) Object.assign(host.facts, { at: until })

            return { events: [], cursor: 0 }
          })
      }
    }
  }

  it('wakes when the target date passes, with no lead time to forecast by and no Events, and drafts off track once', async () => {
    const host = missionHost({ reported: onTrack, targetDate: '2026-12-20' })
    const { untils, nextEvents } = quietReads(host, 3)

    const ran = await run(host, { activities: { ...host.activities, nextEvents } })

    expect(untils).toEqual([deadline, undefined, undefined, undefined])
    expect(drafted(host)).toEqual([
      [`time:${deadline}`, 'off_track'],
      ['900:mission.completed', 'off_track']
    ])
    expect(updates(ran.journal.activities)[0]).toEqual([
      'update_drafted',
      'Health moved from on track to off track: its target date 2026-12-20 passed before it was completed.'
    ])
  })

  it('looks again within the hour, with no Events, when its Mission could not be read as the target date passed', async () => {
    for (const unread of ['missionStanding', 'projectActivity'] as const) {
      const host = missionHost({ reported: onTrack, targetDate: '2026-12-20' })
      const { untils, nextEvents } = quietReads(host, 2)
      let failed = false

      const failingAtDeadline =
        <Answer>(answer: () => Effect.Effect<Answer>) =>
        (_request: { readonly missionId: string }, step: string): Effect.Effect<Answer, StepFailed> => {
          if (failed || untils.length === 0) return answer()
          failed = true

          return Effect.fail(new StepFailed({ step, reason: 'Project not found' }))
        }

      const activity = () => Effect.succeed({ mission: { id: missionId, name: 'Launch' }, runs: [], taskChanges: [] })

      await run(host, {
        activities: {
          ...host.activities,
          nextEvents,
          ...(unread === 'missionStanding'
            ? { missionStanding: { run: failingAtDeadline(host.activities.missionStanding.run) } }
            : { projectActivity: { run: failingAtDeadline(activity) } })
        }
      })

      expect(untils[0]).toBe(deadline)
      expect(untils[1]).toBeDefined()
      expect(drafted(host)[0]).toEqual([`time:${untils[1]}`, 'off_track'])
    }
  })

  it('wakes first when the forecast passes the target date', async () => {
    const day = 24 * 60 * 60 * 1000
    const host = missionHost({ reported: onTrack, targetDate: '2026-12-20', leadTimes: { mission: 2 * day } })
    const { untils, nextEvents } = quietReads(host, 2)

    await run(host, { activities: { ...host.activities, nextEvents } })

    expect(untils).toEqual(['2026-12-17T00:00:00.000Z', deadline, undefined])
    expect(drafted(host).slice(0, 2)).toEqual([
      ['time:2026-12-17T00:00:00.000Z', 'at_risk'],
      [`time:${deadline}`, 'off_track']
    ])
  })

  it('reports at once a target date that passed while no PM ran', async () => {
    const at = '2026-12-24T08:00:00.000Z'
    const host = missionHost({ reported: onTrack, targetDate: '2026-12-20', at })
    const { untils, nextEvents } = quietReads(host, 1)

    await run(host, { activities: { ...host.activities, nextEvents } })

    expect(untils).toEqual([at, undefined])
    expect(drafted(host)[0]).toEqual([`time:${at}`, 'off_track'])
  })

  it('never wakes a Mission with no target date', async () => {
    const host = missionHost({ reported: onTrack })
    const { untils, nextEvents } = quietReads(host, 1)

    await run(host, { activities: { ...host.activities, nextEvents } })

    expect(untils).toEqual([undefined, undefined])
  })
})

describe('a Run moved to a newer version, which reads its Events again', () => {
  const beforeMove = ({ activities, deferreds }: Awaited<ReturnType<typeof run>>['journal']) => {
    const kept = ([name]: readonly [string, unknown]) => !name.startsWith('next_events')

    return {
      activities: Object.fromEntries(Object.entries(activities).filter(kept)),
      deferreds: Object.fromEntries(Object.entries(deferreds).filter(kept))
    }
  }

  it('drafts what it had not, whatever it drafted before in other batches', async () => {
    const host = missionHost({ reported: onTrack, targetDate: '2026-12-20' })
    let reads = 0

    const first = await run(host, {
      activities: {
        ...host.activities,
        nextEvents: {
          run: () =>
            Effect.suspend(() => {
              reads += 1

              if (reads > 1) return Effect.die('its Runner stopped')
              Object.assign(host.facts, { at: '2026-12-21T00:00:00.000Z' })

              return Effect.succeed({ events: [], cursor: 0 })
            })
        }
      }
    })

    expect(host.drafts.size).toBe(1)

    await run(host, { journal: beforeMove(first.journal), recordedEvents: [milestoneClosed, completed] })

    expect([...host.drafts.keys()]).toEqual([
      'time:2026-12-21T00:00:00.000Z',
      '101:milestone.closed',
      '900:mission.completed'
    ])
  })

  it('drafts nothing for a Milestone the version before already read the closing of', async () => {
    const host = missionHost({ reported: onTrack, handledUntil: '2026-12-10T10:00:00.001Z' })

    await run(host, { recordedEvents: [milestoneClosed, completed] })

    expect([...host.drafts.keys()]).toEqual(['900:mission.completed'])
  })
})

describe('the done report', () => {
  it('names every Task as released, done but not released, or not done with its reason', () => {
    expect(
      doneReport({
        milestones: [],
        tasks: [
          task('KIT-1', { delivery: 'released', releaseTags: ['1.2.0', '1.3.0'] }),
          task('KIT-2', { delivery: 'unreleased' }),
          task('KIT-3'),
          task('KIT-10', { delivery: 'unknown' }),
          task('KIT-11', { delivery: 'released' }),
          task('KIT-4', { stateCategory: 'canceled' }),
          task('KIT-5', { stateCategory: 'duplicate' }),
          task('KIT-6', { stateCategory: 'backlog', parked: { note: 'It waits\non a licence.' } }),
          task('KIT-7', { stateCategory: 'started' }),
          task('KIT-8', { delivery: 'reverted' }),
          task('task-9', { title: 'task-9', stateCategory: 'backlog', parked: {}, withheld: true })
        ]
      })
    ).toBe(
      [
        'Released:',
        '- KIT-1 Title of KIT-1: released in 1.2.0, 1.3.0',
        '- KIT-11 Title of KIT-11: released',
        '',
        'Done, not released:',
        '- KIT-2 Title of KIT-2: landed, unreleased',
        '- KIT-3 Title of KIT-3: completed with no change to release',
        '',
        'Done, release unknown:',
        '- KIT-10 Title of KIT-10: landed; Kitman cannot tell whether a Release has it',
        '',
        'Not done:',
        '- KIT-4 Title of KIT-4: canceled',
        '- KIT-5 Title of KIT-5: duplicate',
        '- KIT-6 Title of KIT-6: parked by the PM: It waits on a licence.',
        '- KIT-7 Title of KIT-7: still in started',
        '- KIT-8 Title of KIT-8: its change was reverted',
        '- task-9 (in a private Team): parked by the PM'
      ].join('\n')
    )
  })

  it('stays whole in a note at its longest, which gives way to it', () => {
    const tasks = Array.from({ length: 200 }, (_, at) => task(`KIT-${at}`, { title: 'Long '.repeat(30) }))
    const report = doneReport({ tasks, milestones: [] })
    const note = withReport('Prose. '.repeat(2000), report)

    expect(note.length).toBeLessThanOrEqual(10_000)

    expect(note.endsWith(`\n\n${report}`)).toBe(true)

    for (const { key } of tasks) expect(report).toMatch(new RegExp(`\\b${key}\\b`, 'u'))
  })

  it('names every Task by its reason when a line each would not fit, with the notes whole', () => {
    const why = `It waits on a licence${' and a signature'.repeat(20)}.`
    const landed = Array.from({ length: 700 }, (_, at) => task(`KIT-${at}`, { delivery: 'unreleased' }))
    const stuck = task('KIT-9001', { stateCategory: 'backlog', parked: { note: why } })
    const report = doneReport({ tasks: [...landed, stuck], milestones: [] })

    expect(report).toBe(
      [
        'Done, not released:',
        `- ${landed.map(({ key }) => key).join(', ')}: landed, unreleased`,
        '',
        'Not done:',
        `- KIT-9001: parked by the PM: ${why}`
      ].join('\n')
    )
    expect(withReport('Prose. '.repeat(2000), report).endsWith(report)).toBe(true)
  })

  it('cuts the notes, marked, before it leaves out a Task', () => {
    const tasks = Array.from({ length: 60 }, (_, at) =>
      task(`KIT-${at}`, { stateCategory: 'backlog', parked: { note: `Reason ${at} ${'x'.repeat(2000)}` } })
    )

    const report = doneReport({ tasks, milestones: [] })

    expect(report.length).toBeLessThanOrEqual(9_000)

    for (const [at, { key }] of tasks.entries()) expect(report).toContain(`${key}: parked by the PM: Reason ${at} x`)
    expect(report.match(/…$/gmu)).toHaveLength(60)
  })

  it('says so, and counts them, when a Mission has too many Tasks to name', () => {
    const tasks = Array.from({ length: 3000 }, (_, at) =>
      task(`KIT-${at}`, at < 2000 ? { delivery: 'released' } : { stateCategory: 'canceled' })
    )

    expect(doneReport({ tasks, milestones: [] })).toBe(
      'Its 3000 Tasks are too many to name here.\nReleased: 2000\nNot done: 1000'
    )
  })

  it('says how many Tasks a read left out, and names none of the others', () => {
    expect(doneReport({ tasks: [task('KIT-1', { delivery: 'released' })], milestones: [], omittedTasks: 4000 })).toBe(
      'Its 4001 Tasks are too many to name here.\nReleased: 1\nToo many to read: 4000'
    )
  })
})
