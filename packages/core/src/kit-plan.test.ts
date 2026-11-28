import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { describe, expect, test } from 'vitest'
import type { JsonObject } from './runtime-type'
import {
  KitDeclarations,
  planKitDeploy,
  scheduleRecord,
  type LoopManifest,
  type OwnedRecord,
  type ScheduleDeclaration,
  type ScheduleRecord
} from './kit-declarations'

const loop = (id: string, title = id): LoopManifest => ({
  id,
  title,
  input: {},
  output: {},
  agents: {},
  checkout: 'none',
  when: [],
  offers: [],
  capabilities: []
})

const declarations = (loops: readonly LoopManifest[], agents: KitDeclarations['agents'] = {}): KitDeclarations => ({
  loops,
  agents
})

const none = { created: [], changed: [], removed: [] }

const workspace = { layer: 'workspace' as const, teams: new Map([['web', 'team-web']]) }

const team = { layer: 'team' as const, teamId: 'team-web' }

const current = declarations([loop('triage'), loop('release')], { reviewer: { harness: 'pi' } })

describe('planKitDeploy', () => {
  test.each([
    {
      name: 'a first deploy creates every Loop and Agent',
      input: { scope: workspace, next: current },
      plan: { loops: { ...none, created: ['release', 'triage'] }, agents: { ...none, created: ['reviewer'] } }
    },
    {
      name: 'an unchanged redeploy plans nothing',
      input: {
        scope: workspace,
        current,
        next: declarations([loop('release'), loop('triage')], current.agents)
      },
      plan: { loops: none, agents: none }
    },
    {
      name: 'a changed Loop and Agent are changed, a new one created, a missing one removed',
      input: {
        scope: team,
        current,
        next: declarations([loop('triage', 'Triage'), loop('deploy')], {
          reviewer: { harness: 'codex' },
          planner: { harness: 'pi' }
        })
      },
      plan: {
        loops: { created: ['deploy'], changed: ['triage'], removed: ['release'] },
        agents: { created: ['planner'], changed: ['reviewer'], removed: [] }
      }
    },
    {
      name: 'dropping every Agent removes them',
      input: { scope: workspace, current, next: declarations(current.loops) },
      plan: { loops: none, agents: { ...none, removed: ['reviewer'] } }
    }
  ])('$name', ({ input, plan }) => {
    expect(planKitDeploy({ others: [], ...input })).toEqual({
      ...plan,
      schedules: { ...none, adopted: [] },
      drift: [],
      conflicts: [],
      warnings: []
    })
  })

  test('an id another Kit in the layer declares conflicts', () => {
    expect(
      planKitDeploy({
        scope: workspace,
        next: current,
        others: [
          { name: 'library', loops: ['release'], agents: [] },
          { name: 'agents', loops: [], agents: ['reviewer'] }
        ]
      }).conflicts
    ).toEqual([
      { kind: 'id_taken', resource: 'loop', id: 'release', kit: 'library' },
      { kind: 'id_taken', resource: 'agent', id: 'reviewer', kit: 'agents' }
    ])
  })

  test('a Team Kit declaring anything but Loops and Agents conflicts', () => {
    expect(
      planKitDeploy({ scope: team, next: current, others: [], otherDeclarations: ['taskTypes'] }).conflicts
    ).toEqual([{ kind: 'not_for_team', declaration: 'taskTypes' }])
    expect(
      planKitDeploy({ scope: workspace, next: current, others: [], otherDeclarations: ['taskTypes'] }).conflicts
    ).toEqual([])
  })
})

const nightly: ScheduleDeclaration = {
  name: 'Nightly triage',
  loop: 'triage',
  rule: { frequency: 'daily', hour: 2, minute: 0 },
  timezone: 'UTC'
}

const withSchedules = (schedules: NonNullable<KitDeclarations['schedules']>) => ({ ...current, schedules })

const deployed = scheduleRecord(nightly, 'team-web')

const by = (actorId: string) => ({ actorType: 'human', actorId })

/** A Schedule the Kit deployed, then edited in the web as `edits` say. */
const owned = (key: string, edits: readonly Partial<ScheduleRecord>[] = []): OwnedRecord<ScheduleRecord> => ({
  key,
  id: `schedule-${key}`,
  deployed,
  history: [
    { value: deployed, by: by('deployer'), at: '2026-10-01T00:00:00.000Z' },
    ...edits.map((edit, index) => ({
      value: Object.assign({}, deployed, ...edits.slice(0, index + 1)),
      by: by(`editor-${index}`),
      at: `2026-10-0${index + 2}T00:00:00.000Z`
    }))
  ]
})

const unowned = (id: string, name: string, teamId = 'team-web') => ({
  id,
  value: { ...deployed, name, teamId }
})

describe('planKitDeploy for Schedules', () => {
  test.each([
    {
      name: 'a first deploy adopts the unowned Schedule of the same name in its Team',
      input: {
        next: withSchedules({ nightly }),
        schedules: { owned: [], unowned: [unowned('web-made', 'Nightly triage')] }
      },
      schedules: { ...none, adopted: [{ key: 'nightly', id: 'web-made' }] }
    },
    {
      name: 'a first deploy creates what no unowned Schedule in the Team is named',
      input: {
        next: withSchedules({ nightly }),
        schedules: {
          owned: [],
          unowned: [unowned('other-name', 'Weekly'), unowned('other-team', 'Nightly triage', 'team-api')]
        }
      },
      schedules: { ...none, created: ['nightly'], adopted: [] }
    },
    {
      name: 'a later deploy adopts nothing',
      input: {
        current,
        next: withSchedules({ nightly }),
        schedules: { owned: [], unowned: [unowned('web-made', 'Nightly triage')] }
      },
      schedules: { ...none, created: ['nightly'], adopted: [] }
    },
    {
      name: 'a changed declaration changes its Schedule',
      input: {
        current,
        next: withSchedules({ nightly: { ...nightly, rule: { frequency: 'daily' as const, hour: 3, minute: 0 } } }),
        schedules: { owned: [owned('nightly')], unowned: [] }
      },
      schedules: { ...none, changed: ['nightly'], adopted: [] }
    },
    {
      name: 'a dropped declaration removes its Schedule',
      input: { current, next: withSchedules({}), schedules: { owned: [owned('nightly')], unowned: [] } },
      schedules: { ...none, removed: ['nightly'], adopted: [] }
    }
  ])('$name', ({ input, schedules }) => {
    const plan = planKitDeploy({ scope: workspace, others: [], ...input, next: withTeam(input.next) })

    expect(plan.schedules).toEqual(schedules)
    expect(plan.conflicts).toEqual([])
  })

  test('drift names each field edited since the deploy, with who last changed it and when', () => {
    const plan = planKitDeploy({
      scope: team,
      current,
      next: withSchedules({ nightly }),
      others: [],
      schedules: {
        owned: [owned('nightly', [{ name: 'Renamed' }, { timezone: 'Europe/Copenhagen' }, { name: 'Renamed again' }])],
        unowned: []
      }
    })

    expect(plan.schedules).toEqual({ ...none, adopted: [] })
    expect(plan.drift).toEqual([
      {
        kind: 'schedule',
        key: 'nightly',
        field: 'name',
        declared: 'Nightly triage',
        live: 'Renamed again',
        changedBy: by('editor-2'),
        changedAt: '2026-10-04T00:00:00.000Z'
      },
      {
        kind: 'schedule',
        key: 'nightly',
        field: 'timezone',
        declared: 'UTC',
        live: 'Europe/Copenhagen',
        changedBy: by('editor-1'),
        changedAt: '2026-10-03T00:00:00.000Z'
      }
    ])
  })

  test('a Schedule naming a Loop that will not resolve after the deploy conflicts', () => {
    expect(
      planKitDeploy({
        scope: team,
        next: withSchedules({
          gone: { ...nightly, loop: 'release' },
          shipped: { ...nightly, loop: 'build' },
          sibling: { ...nightly, loop: 'sync' }
        }),
        others: [{ name: 'tools', loops: ['sync'], agents: [] }],
        elsewhere: { loops: ['build'], agents: [] }
      }).conflicts
    ).toEqual([])
    expect(
      planKitDeploy({
        scope: team,
        current,
        next: withSchedules({ nightly: { ...nightly, loop: 'missing' } }),
        others: []
      }).conflicts
    ).toEqual([{ kind: 'loop_unresolved', record: 'schedule', key: 'nightly', loop: 'missing' }])
  })

  test('a Workspace Kit names each Schedule’s Team, and a Team Kit names none', () => {
    const conflicts = (scope: typeof workspace | typeof team, declared: ScheduleDeclaration) =>
      planKitDeploy({ scope, next: withSchedules({ nightly: declared }), others: [] }).conflicts

    expect(conflicts(workspace, nightly)).toEqual([{ kind: 'schedule_team', key: 'nightly', problem: 'missing' }])
    expect(conflicts(workspace, { ...nightly, team: 'nope' })).toEqual([
      { kind: 'schedule_team', key: 'nightly', problem: 'unknown' }
    ])
    expect(conflicts(workspace, { ...nightly, team: 'web' })).toEqual([])
    expect(conflicts(team, { ...nightly, team: 'web' })).toEqual([
      { kind: 'schedule_team', key: 'nightly', problem: 'not_allowed' }
    ])
    expect(conflicts(team, nightly)).toEqual([])
  })

  test('removing a Loop that a record outside the Kit still names warns, unless it resolves elsewhere', () => {
    const plan = (elsewhere: readonly string[]) =>
      planKitDeploy({
        scope: team,
        current,
        next: declarations([loop('triage')], current.agents),
        others: [],
        elsewhere: { loops: elsewhere, agents: [] },
        outside: [
          { record: 'Schedule "Weekly release"', loop: 'release' },
          { record: 'Schedule "Daily triage"', loop: 'triage' }
        ]
      }).warnings

    expect(plan([])).toEqual([
      { kind: 'still_named', resource: 'loop', id: 'release', record: 'Schedule "Weekly release"' }
    ])
    expect(plan(['release'])).toEqual([])
  })
})

/** Places every declared Schedule in the Workspace fixture's Team. */
function withTeam(next: KitDeclarations): KitDeclarations {
  return {
    ...next,
    schedules: Object.fromEntries(
      Object.entries(next.schedules ?? {}).map(([key, schedule]) => [key, { ...schedule, team: 'web' }])
    )
  }
}

describe('KitDeclarations Schedules', () => {
  const decode = Schema.decodeUnknownExit(KitDeclarations)

  const declaring = (schedule: JsonObject) => ({
    loops: [],
    agents: {},
    schedules: { triage: { name: 'Triage', loop: 'triage', timezone: 'UTC', ...schedule } }
  })

  test('takes a cron Schedule and records it as a cron rule', () => {
    const triage = Exit.match(decode(declaring({ cron: '*/15 * * * *' })), {
      onSuccess: declarations => declarations.schedules?.triage,
      onFailure: () => undefined
    })

    expect(triage === undefined ? undefined : scheduleRecord(triage, 'team-web').rule).toEqual({
      cron: '*/15 * * * *'
    })
  })

  test.each([
    ['an out-of-range cron', { cron: '0 25 * * *' }],
    ['neither cron nor rule', {}]
  ])('rejects %s', (_, schedule) => {
    expect(Exit.isFailure(decode(declaring(schedule)))).toBe(true)
  })
})
