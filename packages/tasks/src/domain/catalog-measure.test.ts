import { describe, expect, it } from 'vitest'
import * as Schema from 'effect/Schema'
import {
  catalogMeasures,
  catalogOverdueReason,
  catalogValue,
  catalogValueDue,
  MeasureWindow,
  taskAt,
  type CatalogPopulation,
  type TaskMove
} from './catalog-measure'

const day = (n: number, hour = 0) => new Date(Date.UTC(2026, 10, n, hour))

const at = day(20)

const lastActivatedAt = day(10)

const week: MeasureWindow = { seconds: 7 * 24 * 60 * 60 }

const empty: CatalogPopulation = { builds: [], tasks: [], releases: [] }

const value = (
  key: Parameters<typeof catalogValue>[0],
  population: Partial<CatalogPopulation>,
  window: MeasureWindow
) => catalogValue(key, { ...empty, ...population }, { window, lastActivatedAt, at })

describe('build_finish_rate', () => {
  const builds = [
    { outcome: 'succeeded', endedAt: day(5) },
    { outcome: 'failed', endedAt: day(11) },
    { outcome: 'succeeded', endedAt: day(12) },
    { outcome: 'succeeded', endedAt: day(15) },
    { outcome: 'stopped', endedAt: day(16) },
    { outcome: 'partial', endedAt: day(17) },
    { outcome: 'failed', endedAt: day(18) }
  ] as const

  it('is succeeded over ended Builds since the Vision last became active, stopped and partial left out', () => {
    expect(value('build_finish_rate', { builds }, 'auto')).toBe(50)
  })

  it('counts only the Builds within a set duration before the value', () => {
    expect(value('build_finish_rate', { builds }, week)).toBe(50)
    expect(value('build_finish_rate', { builds: builds.slice(0, 4) }, week)).toBe(100)
  })

  it('has nothing to record without an ended Build', () => {
    expect(value('build_finish_rate', {}, 'auto')).toBeUndefined()
    expect(value('build_finish_rate', { builds: [{ outcome: 'stopped', endedAt: day(15) }] }, 'auto')).toBeUndefined()
    expect(value('build_finish_rate', { builds: [{ outcome: 'partial', endedAt: day(15) }] }, 'auto')).toBeUndefined()
    expect(value('build_finish_rate', { builds: [{ outcome: 'succeeded', endedAt: day(1) }] }, week)).toBeUndefined()
  })
})

describe('task_lead_time', () => {
  const done = (pickedUp: Date | undefined, completed: Date) => ({
    isBug: false,
    stateCategory: 'completed',
    completedAt: completed,
    pickedUpAt: pickedUp
  })

  it('is the median of pickup to completion over Tasks completed in the window, in hours', () => {
    const tasks = [
      done(day(11), day(11, 2)),
      done(day(12), day(12, 4)),
      done(day(14), day(14, 9)),
      done(day(1), day(2))
    ]

    expect(value('task_lead_time', { tasks }, 'auto')).toBe(4)
    expect(value('task_lead_time', { tasks: [...tasks, done(day(15), day(15, 6))] }, 'auto')).toBe(5)
    expect(value('task_lead_time', { tasks }, week)).toBe(9)
  })

  it('leaves out a Task with no recorded pickup move', () => {
    expect(value('task_lead_time', { tasks: [done(undefined, day(15)), done(day(15), day(15, 3))] }, 'auto')).toBe(3)
  })

  it('has nothing to record without a sample', () => {
    expect(value('task_lead_time', { tasks: [done(undefined, day(15))] }, 'auto')).toBeUndefined()
    expect(value('task_lead_time', {}, week)).toBeUndefined()
  })
})

describe('open_bugs', () => {
  it('counts the Bug Tasks not completed, canceled or duplicate, whatever the window', () => {
    const tasks = ['backlog', 'started', 'completed', 'canceled', 'duplicate', 'triage'].map(stateCategory => ({
      isBug: true,
      stateCategory
    }))

    expect(value('open_bugs', { tasks: [...tasks, { isBug: false, stateCategory: 'started' }] }, 'auto')).toBe(3)
    expect(value('open_bugs', { tasks }, week)).toBe(3)
  })

  it('records zero with no open bug', () => {
    expect(value('open_bugs', { tasks: [{ isBug: true, stateCategory: 'completed' }] }, 'auto')).toBe(0)
  })
})

describe('released_tasks', () => {
  const releases = [
    { releasedAt: day(5) },
    { releasedAt: day(11) },
    { releasedAt: day(15) },
    { releasedAt: day(16), revertedAt: day(17) }
  ]

  it('counts the Tasks released in the window and not reverted', () => {
    expect(value('released_tasks', { releases }, 'auto')).toBe(2)
    expect(value('released_tasks', { releases }, week)).toBe(1)
  })

  it('counts a release reverted only after the value’s time', () => {
    expect(value('released_tasks', { releases: [{ releasedAt: day(15), revertedAt: day(21) }] }, 'auto')).toBe(1)
  })

  it('records zero with no released Task', () => {
    expect(value('released_tasks', {}, 'auto')).toBe(0)
    expect(value('released_tasks', { releases: [{ releasedAt: day(1) }] }, week)).toBe(0)
  })
})

describe('taskAt', () => {
  const move = (at: Date, toCategory: string, more: Partial<TaskMove> = {}): TaskMove => ({
    at,
    created: false,
    toCategory,
    toPickup: false,
    ...more
  })

  const created = move(day(11), 'backlog', { created: true, toPickup: true })
  const pickedUp = move(day(12), 'unstarted', { fromCategory: 'backlog', toPickup: true })
  const completed = move(day(13), 'completed', { fromCategory: 'unstarted' })
  const reopened = move(day(14), 'started', { fromCategory: 'completed' })

  it('is the Task as it is now when nothing moved it after the time', () => {
    const now = { isBug: true, stateCategory: 'completed', completedAt: day(13) }

    expect(taskAt(now, [created, pickedUp, completed], day(20))).toEqual({
      isBug: true,
      stateCategory: 'completed',
      completedAt: day(13),
      pickedUpAt: day(12)
    })
  })

  it('reads its state, completion and pickup at the time from the moves up to it', () => {
    const now = { isBug: true, stateCategory: 'started' }

    expect(taskAt(now, [created, pickedUp, completed, reopened], day(13, 1))).toEqual({
      isBug: true,
      stateCategory: 'completed',
      completedAt: day(13),
      pickedUpAt: day(12)
    })
    expect(taskAt(now, [created, pickedUp, completed, reopened], day(12, 1))).toMatchObject({
      stateCategory: 'unstarted',
      completedAt: undefined
    })
  })

  it('has no Task before it was created, and no pickup from its creation alone', () => {
    const now = { isBug: false, stateCategory: 'completed', completedAt: day(13) }

    expect(taskAt(now, [created, completed], day(10))).toBeUndefined()
    expect(taskAt(now, [created, completed], day(20))?.pickedUpAt).toBeUndefined()
  })
})

describe('settings', () => {
  const fits = Schema.is(MeasureWindow)

  it('takes a duration that fits its column', () => {
    expect(fits({ seconds: 2_147_483_647 })).toBe(true)
    expect(fits({ seconds: 2_147_483_648 })).toBe(false)
    expect(fits({ seconds: 0 })).toBe(false)
  })
})

describe('what a catalog measure counts', () => {
  it('is said in the catalog for every measure', () => {
    expect(Object.fromEntries(Object.entries(catalogMeasures).map(([key, { counts }]) => [key, counts]))).toEqual({
      build_finish_rate:
        "Succeeded vs failed Builds of Tasks in this Vision's visible Missions in window (excluding partial and stopped Builds).",
      task_lead_time:
        "Median hours from latest pickup move to completion for Tasks in this Vision's visible Missions completed in window.",
      open_bugs: "Open Bug Tasks in this Vision's visible Missions (ignores window).",
      released_tasks:
        "Tasks in this Vision's visible Missions shipped in a full Release in window (excluding prereleases) once every linked merged ChangeRequest is released."
    })
  })
})

describe('why a measure without a value is overdue', () => {
  const handled = 'Kitman handled a change or Schedule fire for this measure, but recorded no value.'
  const openBug = { isBug: true, stateCategory: 'started' }
  const built = { outcome: 'succeeded', endedAt: day(12) } as const
  const completed = { isBug: false, stateCategory: 'completed', completedAt: day(12), pickedUpAt: day(11) }

  const reason = (
    key: Parameters<typeof catalogOverdueReason>[0],
    population: Partial<CatalogPopulation>,
    recomputed: boolean,
    addedAt = day(1)
  ) =>
    catalogOverdueReason(key, { ...empty, ...population }, { window: 'auto', lastActivatedAt, addedAt, at, recomputed })

  it('names the finished Build in the window, whether or not Kitman recomputed the measure', () => {
    const text =
      "A finished Build of a Task in this Vision's visible Missions fell in the window, so a value should have been recorded."

    for (const recomputed of [false, true]) {
      expect(reason('build_finish_rate', { builds: [built] }, recomputed)).toBe(text)
      expect(reason('build_finish_rate', {}, recomputed)).toBeUndefined()
      expect(reason('build_finish_rate', { builds: [built] }, recomputed, day(13))).toBeUndefined()
      expect(
        reason('build_finish_rate', { builds: [{ outcome: 'stopped', endedAt: day(12) }] }, recomputed)
      ).toBeUndefined()
    }
  })

  it('names the Task with a pickup move completed in the window', () => {
    const text =
      "A Task in this Vision's visible Missions with a pickup move completed in the window, so a value should have been recorded."

    for (const recomputed of [false, true]) {
      expect(reason('task_lead_time', { tasks: [completed] }, recomputed)).toBe(text)
      expect(reason('task_lead_time', { tasks: [{ ...completed, pickedUpAt: undefined }] }, recomputed)).toBeUndefined()
      expect(reason('task_lead_time', { tasks: [completed] }, recomputed, day(13))).toBeUndefined()
    }
  })

  it('names the full Release in the window, and only the handled trigger when there is none', () => {
    const text =
      "A full Release of a Task in this Vision's visible Missions fell in the window, so a value should have been recorded."

    const releases = [{ releasedAt: day(12) }]

    expect(reason('released_tasks', { releases }, false)).toBe(text)
    expect(reason('released_tasks', { releases }, true)).toBe(text)
    expect(reason('released_tasks', {}, true)).toBe(handled)
    expect(reason('released_tasks', { releases }, true, day(13))).toBe(handled)
    expect(reason('released_tasks', {}, false)).toBeUndefined()
  })

  it('names only the handled trigger for open bugs, however many are open now', () => {
    expect(reason('open_bugs', {}, true)).toBe(handled)
    expect(reason('open_bugs', { tasks: [openBug] }, true)).toBe(handled)
    expect(reason('open_bugs', {}, false)).toBeUndefined()
    expect(reason('open_bugs', { tasks: [openBug] }, false)).toBeUndefined()
  })
})

describe('a measure without a value', () => {
  const due = (
    key: Parameters<typeof catalogValueDue>[0],
    population: Partial<CatalogPopulation>,
    input: { readonly addedAt?: Date; readonly recomputed?: boolean } = {}
  ) =>
    catalogValueDue(
      key,
      { ...empty, ...population },
      {
        window: 'auto',
        lastActivatedAt,
        addedAt: input.addedAt ?? day(1),
        at,
        recomputed: input.recomputed ?? false
      }
    )

  const ended = (n: number) => ({ builds: [{ outcome: 'succeeded' as const, endedAt: day(n) }] })

  it('is due once a change it counts happened since its Vision became active and it was added', () => {
    expect(due('build_finish_rate', ended(12))).toBe(true)
    expect(due('build_finish_rate', ended(9))).toBe(false)
    expect(due('build_finish_rate', ended(12), { addedAt: day(13) })).toBe(false)
    expect(due('build_finish_rate', {})).toBe(false)
  })

  it('is due for a count, which may be of nothing, only once Kitman recomputed it', () => {
    expect(due('open_bugs', {})).toBe(false)
    expect(due('open_bugs', {}, { recomputed: true })).toBe(true)
    expect(due('released_tasks', {})).toBe(false)
    expect(due('released_tasks', {}, { recomputed: true })).toBe(true)
  })
})
