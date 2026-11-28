import { describe, expect, test } from 'vitest'
import {
  chosenTeamId,
  linkKeepingRouteTeam,
  routeAfterWorkspaceSwitch,
  routeTeam,
  routeTeamPending,
  routeTeamQuery,
  routeWorkTeam,
  searchResultTo,
  searchTeam
} from './route-team'

const teams = [
  { id: 'team-kit', key: 'KIT', name: 'Kitman', workspaceId: 'workspace-1' },
  { id: 'team-ops', key: 'OPS', name: 'Operations', workspaceId: 'workspace-1' }
]

describe('routeTeam', () => {
  test('a page without a team in its route is workspace-wide', () => {
    expect(routeTeam({ query: {}, teams })).toBeUndefined()
  })

  test('the `team` query names a Team of the workspace by its key', () => {
    expect(routeTeam({ query: { team: 'OPS' }, teams })?.id).toBe('team-ops')
  })

  test('a key outside the selected workspace leaves the page workspace-wide', () => {
    expect(routeTeam({ query: { team: 'GONE' }, teams })).toBeUndefined()
    expect(routeTeam({ query: { team: 'OPS' }, teams: [] })).toBeUndefined()
  })

  test('only a single string names a Team', () => {
    expect(routeTeam({ query: { team: ['KIT', 'OPS'] }, teams })).toBeUndefined()
    expect(routeTeam({ query: { team: '' }, teams })).toBeUndefined()
  })
})

describe('routeTeamQuery', () => {
  test('choosing a Team keeps the rest of the query', () => {
    expect(routeTeamQuery({ tab: 'agents' }, 'KIT')).toEqual({ tab: 'agents', team: 'KIT' })
  })

  test('choosing the workspace drops the Team', () => {
    expect(routeTeamQuery({ tab: 'agents', team: 'KIT' }, undefined)).toEqual({ tab: 'agents' })
  })
})

describe('routeWorkTeam', () => {
  const accessible = [...teams, { id: 'team-pub', key: 'PUB', name: 'Public', workspaceId: 'workspace-1' }]

  test('new work starts in the Team whose page is open, member or not', () => {
    expect(routeWorkTeam({ path: '/work/teams/PUB', query: {}, teams: accessible })?.id).toBe('team-pub')
    expect(routeWorkTeam({ path: '/work/teams/OPS/settings', query: {}, teams: accessible })?.id).toBe('team-ops')
  })

  test('a workspace page with an explicit `team` query starts new work in that Team', () => {
    expect(routeWorkTeam({ path: '/loops', query: { team: 'OPS' }, teams: accessible })?.id).toBe('team-ops')
    expect(routeWorkTeam({ path: '/loops/build', query: { team: 'OPS' }, teams: accessible })?.id).toBe('team-ops')
  })

  test('elsewhere new work leaves the Team to its form', () => {
    expect(routeWorkTeam({ path: '/loops', query: {}, teams: accessible })).toBeUndefined()
    expect(routeWorkTeam({ path: '/work/teams', query: {}, teams: accessible })).toBeUndefined()
    expect(routeWorkTeam({ path: '/work/teams/GONE', query: {}, teams: accessible })).toBeUndefined()
  })
})

describe('searchTeam', () => {
  const kit = { id: 'team-kit', key: 'KIT' }
  const ops = { id: 'team-ops', key: 'OPS' }

  test('searches through the route’s Team, else a member Team', () => {
    expect(searchTeam({ routeTeam: ops, memberTeams: [kit], accessibleTeams: [kit, ops] })).toBe(ops)
    expect(searchTeam({ routeTeam: undefined, memberTeams: [kit], accessibleTeams: [ops, kit] })).toBe(kit)
  })

  test('someone in no Team still searches through a Team they can read', () => {
    expect(searchTeam({ routeTeam: undefined, memberTeams: [], accessibleTeams: [ops] })).toBe(ops)
  })

  test('without an accessible Team there is nothing to search through', () => {
    expect(searchTeam({ routeTeam: undefined, memberTeams: [], accessibleTeams: [] })).toBeUndefined()
    expect(searchTeam({ routeTeam: { key: 'KIT' }, memberTeams: [], accessibleTeams: [] })).toBeUndefined()
  })
})

describe('searchResultTo', () => {
  test('a Loop result opens in the layer of the Team it was searched through', () => {
    expect(searchResultTo({ kind: 'loop', to: '/loops/build' }, 'OPS')).toBe('/loops/build?team=OPS')
  })

  test('other results and searches without a Team open as they are', () => {
    expect(searchResultTo({ kind: 'task', to: '/work/tasks/KIT-1' }, 'OPS')).toBe('/work/tasks/KIT-1')
    expect(searchResultTo({ kind: 'loop', to: '/loops/build' }, undefined)).toBe('/loops/build')
  })
})

describe('linkKeepingRouteTeam', () => {
  test('a drill-down link keeps the page’s Team', () => {
    expect(linkKeepingRouteTeam('/loops/agents/coder', { team: 'OPS', tab: 'agents' })).toEqual({
      path: '/loops/agents/coder',
      query: { team: 'OPS' }
    })
  })

  test('on a workspace page it stays workspace-wide', () => {
    expect(linkKeepingRouteTeam('/loops/agents/coder', { tab: 'agents' })).toEqual({
      path: '/loops/agents/coder',
      query: {}
    })
  })
})

describe('chosenTeamId', () => {
  test('a Team chosen in another workspace is no choice in this one', () => {
    expect(chosenTeamId('team-old', [{ id: 'team-kit' }])).toBe('')
    expect(chosenTeamId('team-kit', [{ id: 'team-kit' }])).toBe('team-kit')
  })
})

describe('routeTeamPending', () => {
  test('a cold Team deep link waits for the Teams instead of reading as workspace-wide', () => {
    expect(routeTeamPending({ team: 'OPS' }, false)).toBe(true)
    expect(routeTeamPending({ team: 'OPS' }, true)).toBe(false)
  })

  test('a workspace-wide page never waits', () => {
    expect(routeTeamPending({}, false)).toBe(false)
    expect(routeTeamPending({ team: '' }, false)).toBe(false)
  })
})

describe('routeAfterWorkspaceSwitch', () => {
  test('a workspace page stays open without the old workspace’s Team', () => {
    expect(routeAfterWorkspaceSwitch('/loops', { team: 'KIT', tab: 'agents' })).toEqual({
      path: '/loops',
      query: { tab: 'agents' }
    })
  })

  test('a Team page moves to the new workspace’s Teams instead of a Team with the same key', () => {
    expect(routeAfterWorkspaceSwitch('/work/teams/KIT', { tab: 'triage' })).toEqual({ path: '/work/teams', query: {} })
    expect(routeAfterWorkspaceSwitch('/work/teams/KIT/settings', {})).toEqual({ path: '/work/teams', query: {} })
  })

  test('a Task page moves to the new workspace’s Teams instead of a Task with the same key', () => {
    expect(routeAfterWorkspaceSwitch('/work/tasks/KIT-1', { tab: 'activity' })).toEqual({
      path: '/work/teams',
      query: {}
    })
  })

  test('a page with no Team context stays as it is', () => {
    expect(routeAfterWorkspaceSwitch('/work/teams', {})).toBeUndefined()
    expect(routeAfterWorkspaceSwitch('/inbox', { view: 'my-teams' })).toBeUndefined()
  })
})
