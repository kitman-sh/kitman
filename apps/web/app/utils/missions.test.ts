import { AtomRegistry } from '@effect/atom-vue'
import { shownMissionStatus } from '@kitman/core/mission-status.test-support'
import { describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from './kitman-atoms'
import {
  deliveryCeilingLabel,
  draftCard,
  endOfLocalDay,
  isMissionReleaseRunChange,
  latestUpdateCard,
  localDay,
  missionDeliveryGrantActsAtom,
  missionDeliveryGrantAtom,
  missionFilterChips,
  missionRows,
  missionStatuses,
  revokeMissionDeliveryGrantAtom,
  setMissionDeliveryGrantAtom,
  tasksDone,
  moveMilestone,
  progressPercent,
  tasksByMilestone
} from './missions'

const alpha = { id: 'alpha', name: 'Alpha', position: 0 }

const beta = { id: 'beta', name: 'Beta', position: 1 }

const task = (id: string, teamId: string, milestoneId?: string) => ({
  id,
  team: { id: teamId },
  ...(milestoneId === undefined ? undefined : { milestoneId })
})

describe('Missions', () => {
  test('progress is a whole percentage, and none of none is nothing done', () => {
    expect(progressPercent({ completed: 1, total: 3 })).toBe(33)
    expect(progressPercent({ completed: 2, total: 2 })).toBe(100)
    expect(progressPercent({ completed: 0, total: 0 })).toBe(0)
  })

  test('groups Tasks under their Milestones in order, then those in none, for the chosen Team only', () => {
    const tasks = [
      task('t1', 'eng', 'beta'),
      task('t2', 'design', 'alpha'),
      task('t3', 'eng'),
      task('t4', 'eng', 'alpha')
    ]

    expect(
      tasksByMilestone(tasks, [alpha, beta]).map(group => [group.milestone?.id ?? 'none', group.tasks.map(t => t.id)])
    ).toEqual([
      ['alpha', ['t2', 't4']],
      ['beta', ['t1']],
      ['none', ['t3']]
    ])
    expect(
      tasksByMilestone(tasks, [alpha, beta], 'eng').map(group => [group.milestone?.id ?? 'none', group.tasks.length])
    ).toEqual([
      ['alpha', 1],
      ['beta', 1],
      ['none', 1]
    ])
    expect(tasksByMilestone([task('t1', 'eng', 'alpha')], [alpha, beta]).map(group => group.milestone?.id)).toEqual([
      'alpha',
      'beta'
    ])
  })

  test('moves a Milestone one place up or down, staying put at either end', () => {
    expect(moveMilestone([alpha, beta], 'beta', -1)).toEqual(['beta', 'alpha'])
    expect(moveMilestone([alpha, beta], 'alpha', -1)).toEqual(['alpha', 'beta'])
    expect(moveMilestone([alpha, beta], 'beta', 1)).toEqual(['alpha', 'beta'])
  })

  test('says what its progress counts, in Tasks done of all its Tasks', () => {
    expect(tasksDone({ completed: 29, total: 30 })).toBe('29 of 30 Tasks done')
    expect(tasksDone({ completed: 0, total: 1 })).toBe('0 of 1 Task done')
  })

  test('names every status', () => {
    expect(missionStatuses.map(status => status.value)).toEqual([
      'planned',
      'active',
      'paused',
      'completed',
      'canceled'
    ])
  })
})

const project = (id: string, status: 'planned' | 'active' | 'completed', leadId?: string) => ({
  id,
  name: id,
  status,
  ...(leadId === undefined ? undefined : { leadId }),
  milestones: [],
  progress: { completed: 1, total: 4 },
  projectedStatus: shownMissionStatus(status, { completed: 1, total: 4 }),
  teams: [{ id: 'eng', key: 'ENG', name: 'Engineering' }],
  removedVisionLinks: [],
  visibility: 'workspace' as const,
  memberIds: [],
  revision: 1
})

const projects = [
  { ...project('launch', 'active', 'ada'), visionId: 'growth' },
  project('billing', 'planned', 'ben'),
  project('beta', 'completed', 'ada'),
  { ...project('docs', 'active'), health: 'at_risk' as const }
]

const visions = [
  { id: 'growth', name: 'Growth' },
  { id: 'quality', name: 'Quality' }
]

describe('Missions list', () => {
  test('filters to Active, Planned, the Missions the person leads, or All', () => {
    const shown = (filter: 'active' | 'planned' | 'mine' | 'all', me?: string) =>
      missionRows(projects, visions, filter, me).map(row => row.id)

    expect(shown('active', 'ada')).toEqual(['launch', 'docs'])
    expect(shown('planned', 'ada')).toEqual(['billing'])
    expect(shown('mine', 'ada')).toEqual(['launch', 'beta'])
    expect(shown('mine', 'ben')).toEqual(['billing'])
    expect(shown('mine')).toEqual([])
    expect(shown('all', 'ada')).toEqual(['launch', 'billing', 'beta', 'docs'])
  })

  test('counts the Missions each filter shows, so planned ones are seen from Active', () => {
    expect(missionFilterChips(projects, 'ada')).toEqual([
      { value: 'active', label: 'Active', count: 2 },
      { value: 'planned', label: 'Planned', count: 1 },
      { value: 'mine', label: 'I lead', count: 2 },
      { value: 'all', label: 'All', count: 4 }
    ])
    expect(missionFilterChips(projects, undefined).find(chip => chip.value === 'mine')?.count).toBe(0)
  })

  test('gives each row its Vision, health in words, Teams and meter', () => {
    const [launch, docs] = missionRows(projects, visions, 'active', 'ada')

    expect(launch).toMatchObject({
      to: '/missions/launch',
      vision: 'Growth',
      health: { label: 'No update' },
      teams: ['ENG'],
      meter: { value: 25, label: '25%' }
    })
    expect(docs?.health).toEqual({ label: 'At risk', color: 'warning' })
    expect(docs?.vision).toBeUndefined()
  })
})

describe('Latest update card', () => {
  const nameOf = (id: string) => ({ ada: 'Ada Lovelace' })[id] ?? 'Someone'

  test('shows the newest Update with its author, health in words, note and posting time', () => {
    const card = latestUpdateCard(
      [
        {
          id: 'u2',
          projectId: 'launch',
          authorId: 'ada',
          draftedBy: { kind: 'agent', agent: 'PM', runId: 'run-1' },
          approvedBy: 'ada',
          health: 'off_track',
          note: 'Slipped a week.',
          postedAt: '2026-10-23T16:00:00.000Z'
        },
        {
          id: 'u1',
          projectId: 'launch',
          authorId: 'ben',
          draftedBy: { kind: 'person', userId: 'ben' },
          approvedBy: 'ben',
          health: 'on_track',
          note: 'Fine.',
          postedAt: '2026-10-16T16:00:00.000Z'
        }
      ],
      nameOf
    )

    expect(card).toEqual({
      latest: {
        author: 'Ada Lovelace',
        byline: 'Drafted by PM, approved by Ada Lovelace',
        health: { label: 'Off track', color: 'error' },
        note: 'Slipped a week.',
        postedAt: '2026-10-23T16:00:00.000Z'
      }
    })
  })

  test("shows an auto-posted Update as the PM's, naming who allowed auto-post", () => {
    const card = latestUpdateCard(
      [
        {
          id: 'u3',
          projectId: 'launch',
          authorId: 'ada',
          draftedBy: { kind: 'agent', agent: 'PM', runId: 'run-1' },
          autoPosted: { grantId: 'grant-1', grantedBy: 'ada' },
          health: 'on_track',
          note: 'Back on track.',
          postedAt: '2026-10-30T16:00:00.000Z'
        }
      ],
      nameOf
    )

    expect(card.latest).toMatchObject({ author: 'PM', byline: 'Posted by the PM (auto-post allowed by Ada Lovelace)' })
  })

  test('says how Updates work while there is none', () => {
    expect(latestUpdateCard([], nameOf)).toEqual({
      empty: 'No update yet. Leads post one a week; Visions show the latest.'
    })
  })
})

describe('Draft with an agent', () => {
  const draft = {
    id: 'draft-1',
    projectId: 'launch',
    addresseeId: 'ada',
    draftedBy: { kind: 'agent' as const, agent: 'PM', runId: 'run-1' },
    draftKey: 'run:run-1:draft',
    health: 'at_risk' as const,
    note: 'Rate limiting failed on staging.',
    writtenFrom: { runs: 6, taskChanges: 9, since: '2026-10-20T08:00:00.000Z' },
    draftedAt: '2026-10-26T09:00:00.000Z'
  }

  test('offers the button, enabled, while no draft waits', () => {
    expect(draftCard([], { projectName: 'Launch', starting: false })).toEqual({
      button: { label: 'Draft with an agent', disabled: false }
    })
  })

  test('says a draft is ready for you, what it was written from, and names the Mission on Review draft', () => {
    expect(draftCard([draft], { projectName: 'Launch', starting: false })).toEqual({
      button: { label: 'Draft with an agent', disabled: false },
      ready: {
        title: 'Draft ready for you',
        detail: 'Written from 6 Runs and 9 Task changes since Oct 20. Check it, set the health and post it.',
        review: { label: 'Review draft', ariaLabel: 'Review draft for Launch', draft }
      }
    })
  })

  test('holds the button while the Loop is being started', () => {
    expect(draftCard([], { projectName: 'Launch', starting: true }).button.disabled).toBe(true)
  })
})

describe('isMissionReleaseRunChange', () => {
  const status = 'dev.kitman.run.status.changed.v1'

  test.each([
    ['a shown Release Run changing', { type: status, data: { runId: 'run-7' }, taskid: 'task-1' }, true],
    ['a Run of no Task changing, as a new Release Run does', { type: status, data: { runId: 'run-9' } }, true],
    ["another Task's Run changing", { type: status, data: { runId: 'run-9' }, taskid: 'task-1' }, false],
    ['a step of a shown Run', { type: 'dev.kitman.run.step.changed.v1', data: { runId: 'run-7' } }, false]
  ])('%s: %s', (_, event, changes) => {
    expect(isMissionReleaseRunChange(event, ['run-7'])).toBe(changes)
  })
})

describe('the Mission delivery grant', () => {
  const grantPath = '/v1/workspaces/ws-1/missions/mission-1/delivery-grant'

  test('names each ceiling with what it includes', () => {
    expect(deliveryCeilingLabel('merge')).toBe('Merge only')
    expect(deliveryCeilingLabel('tag')).toBe('Merge and tag')
    expect(deliveryCeilingLabel('deploy')).toBe('Merge, tag, and deploy')
  })

  test('ends with the chosen day where the viewer is, and shows that day again', () => {
    expect(endOfLocalDay('2027-03-04')).toBe(new Date(2027, 2, 4, 23, 59, 59, 999).toISOString())
    expect(localDay(endOfLocalDay('2027-03-04'))).toBe('2027-03-04')
  })

  test('reads the grant and its acts again after it is given and after it is ended', async () => {
    const requests = new Array<string>()

    const registry = AtomRegistry.make({
      initialValues: [
        [
          kitmanRuntime.layer,
          kitmanRuntimeLayer(
            kitmanApiLayer('http://api.test', async (input, init) => {
              const request = new Request(input, init)
              const path = new URL(request.url).pathname

              requests.push(`${request.method} ${path}`)

              return Response.json(path.endsWith('/acts') ? { items: [] } : { active: false })
            })
          )
        ]
      ]
    })

    const grant = missionDeliveryGrantAtom('ws-1')('mission-1')
    const acts = missionDeliveryGrantActsAtom('ws-1')('mission-1')

    const settled = () =>
      vi.waitFor(() => {
        expect(registry.get(grant)).toMatchObject({ _tag: 'Success', waiting: false })
        expect(registry.get(acts)).toMatchObject({ _tag: 'Success', waiting: false })
      })

    const reads = [`GET ${grantPath}`, `GET ${grantPath}/acts`]
    const mission = { workspaceId: 'ws-1', projectId: 'mission-1' }

    registry.mount(grant)
    registry.mount(acts)
    registry.mount(setMissionDeliveryGrantAtom)
    registry.mount(revokeMissionDeliveryGrantAtom)
    await settled()
    requests.length = 0

    registry.set(setMissionDeliveryGrantAtom, { ...mission, grant: { ceiling: 'merge' } })
    await vi.waitFor(() => expect(requests.toSorted()).toEqual([...reads, `PUT ${grantPath}`]))
    await settled()
    requests.length = 0

    registry.set(revokeMissionDeliveryGrantAtom, mission)
    await vi.waitFor(() => expect(requests.toSorted()).toEqual([`DELETE ${grantPath}`, ...reads]))
  })
})
