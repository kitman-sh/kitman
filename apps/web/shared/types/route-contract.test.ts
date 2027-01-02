import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { settingsSection } from '../../app/utils/settings-sections'
import {
  agentDetailTabs,
  agentListTabs,
  experimentPath,
  appDefaultPath,
  movedDestination,
  navigationFor,
  publicSitePath,
  sectionTabsAt
} from './route-contract'

const page = (path: string) => existsSync(new URL(`../../app/pages/${path}`, import.meta.url))

const teams = [
  { key: 'PLA', name: 'Platform' },
  { key: 'WEB', name: 'Web' }
]

const at = (path: string, query: Record<string, string> = {}) => navigationFor({ path, query, teams })

const tabsAt = (path: string, query: Record<string, string> = {}) => sectionTabsAt(path, query).tabs

const labels = (entries: readonly { readonly label: string }[]) => entries.map(entry => entry.label)

const current = (navigation: ReturnType<typeof navigationFor>) =>
  [
    ...navigation.top,
    ...navigation.teams.flatMap(team => team.entries.map(entry => ({ ...entry, label: `${team.key} ${entry.label}` }))),
    ...navigation.workspace,
    ...navigation.footer
  ].flatMap(entry => (entry.active ? [entry.label] : []))

const board = encodeURIComponent('"layout":"board"')

describe('the sidebar', () => {
  test('opens on the Inbox, which the error page leads to', () => {
    const errorPage = readFileSync(new URL('../../app/error.vue', import.meta.url), 'utf8')

    expect(appDefaultPath).toBe('/inbox')
    expect(errorPage).toContain('to="/inbox"')
  })

  test('leads with the Inbox and its unread count, the review queue, My work and Runs', () => {
    expect(at('/inbox').top.map(({ label, to, count }) => ({ label, to, count }))).toEqual([
      { label: 'Inbox', to: '/inbox', count: 'inbox' },
      { label: 'Review queue', to: '/review', count: undefined },
      { label: 'My work', to: '/work/my-tasks', count: undefined },
      { label: 'Runs', to: '/runs', count: undefined }
    ])
  })

  test('gives each of my Teams its Triage, with its count, its Tasks, whose page switches to the Board, and its settings', () => {
    const { teams: groups } = at('/inbox')

    expect(groups.map(group => [group.key, group.name])).toEqual([
      ['PLA', 'Platform'],
      ['WEB', 'Web']
    ])
    expect(groups[1]?.entries.map(({ label, to, count }) => ({ label, to, count }))).toEqual([
      { label: 'Triage', to: '/work/teams/WEB?tab=triage', count: 'triage' },
      { label: 'Tasks', to: '/work/teams/WEB', count: undefined },
      { label: 'Settings', to: '/work/teams/WEB/settings', count: undefined }
    ])
    expect(at('/inbox', {}).teams).toHaveLength(2)
    expect(navigationFor({ path: '/inbox', query: {}, teams: [] }).teams).toEqual([])
  })

  test('lists the Workspace in order', () => {
    expect(at('/inbox').workspace.map(({ label, to }) => [label, to])).toEqual([
      ['Visions', '/visions'],
      ['Missions', '/missions'],
      ['Releases', '/releases'],
      ['Views', '/work/views'],
      ['Loops', '/loops'],
      ['Knowledge', '/knowledge'],
      ['Marketplace', '/marketplace']
    ])
  })

  test('ends with Runners and Settings', () => {
    expect(at('/inbox').footer.map(({ label, to }) => [label, to])).toEqual([
      ['Runners', '/runners'],
      ['Settings', '/settings']
    ])
  })

  test('has no Agents or Decisions entry, and no Agents pages', () => {
    const navigation = at('/inbox')

    const every = [
      ...navigation.top,
      ...navigation.teams.flatMap(team => team.entries),
      ...navigation.workspace,
      ...navigation.footer,
      ...navigation.mobile.primary,
      ...navigation.mobile.more
    ]

    expect(every.filter(entry => entry.to.startsWith('/agents') || entry.to.startsWith('/decisions'))).toEqual([])
    expect(labels(every)).not.toContain('Agents')
    expect(page('agents')).toBe(false)
  })

  test('has no Decisions pages: the approval history is the Audit log section of Settings', () => {
    expect(page('decisions/approvals')).toBe(false)
    expect(page('decisions/audit')).toBe(false)
    expect(page('settings/[[section]].vue')).toBe(true)
    expect(settingsSection('audit')).toMatchObject({ label: 'Audit log', to: '/settings/audit' })
    expect(current(at('/settings/audit'))).toEqual(['Settings'])
    expect(tabsAt('/settings/audit')).toEqual([])
  })

  test('has no New run page: a Run starts from words in a dialog', () => {
    expect(page('runs/new.vue')).toBe(false)
  })

  test.each([
    ['/inbox', {}, ['Inbox']],
    ['/review', {}, ['Review queue']],
    ['/work/my-tasks', {}, ['My work']],
    ['/runs', {}, ['Runs']],
    ['/runs/run-1', {}, ['Runs']],
    ['/work/teams/WEB', {}, ['WEB Tasks']],
    ['/work/teams/WEB', { view: 'view-1' }, ['WEB Tasks']],
    ['/work/teams/WEB', { tab: 'triage' }, ['WEB Triage']],
    ['/work/teams/WEB/settings', {}, ['WEB Settings']],
    ['/work/teams/WEB/settings', { section: 'triage' }, ['WEB Settings']],
    ['/work/tasks/WEB-1', {}, []],
    ['/visions', {}, ['Visions']],
    ['/missions/launch', {}, ['Missions']],
    ['/work/views', {}, ['Views']],
    ['/work/views/view-1', {}, ['Views']],
    ['/loops', {}, ['Loops']],
    ['/loops/build', {}, ['Loops']],
    ['/loops/-/agents/reviewer', {}, ['Loops']],
    ['/schedules', {}, ['Loops']],
    ['/marketplace', { kind: 'kit' }, ['Marketplace']],
    ['/runners', {}, ['Runners']],
    ['/releases/repo-1', {}, ['Releases']],
    ['/deploy-targets/repo-1', {}, ['Releases']],
    ['/settings', {}, ['Settings']],
    ['/settings/forges', {}, ['Settings']]
  ])('%s %o marks %o as the current page', (path, query, marked) => {
    expect(current(at(path, query))).toEqual(marked)
  })

  test("marks a Team's Tasks as current when its page shows the Board", () => {
    expect(current(at('/work/teams/WEB', { q: `{${decodeURIComponent(board)}}` }))).toEqual(['WEB Tasks'])
    expect(current(at('/work/teams/WEB', { q: 'not a query' }))).toEqual(['WEB Tasks'])
  })

  test('opens the current Team and keeps the others closed', () => {
    expect(at('/work/teams/WEB').teams.map(team => [team.key, team.open])).toEqual([
      ['PLA', false],
      ['WEB', true]
    ])
    expect(at('/inbox').teams.every(team => !team.open)).toBe(true)
  })
})

describe('the phone tab bar', () => {
  test('shows Inbox, Review queue, My work and Runs, and puts the rest in More, ending with Settings', () => {
    const { mobile } = at('/runs')

    expect(mobile.primary.map(entry => [entry.label, entry.active])).toEqual([
      ['Inbox', false],
      ['Review queue', false],
      ['My work', false],
      ['Runs', true]
    ])
    expect(labels(mobile.more)).toEqual([
      'Platform triage',
      'Platform tasks',
      'Platform settings',
      'Web triage',
      'Web tasks',
      'Web settings',
      'Visions',
      'Missions',
      'Releases',
      'Views',
      'Loops',
      'Knowledge',
      'Marketplace',
      'Runners',
      'Settings'
    ])
  })
})

describe('destinations with one home', () => {
  test.each([
    ['/settings/runners', {}, { path: '/runners', query: {} }],
    ['/knowledge', { tab: 'kits' }, { path: '/settings/kits', query: {} }],
    ['/knowledge', { tab: 'kits', team: 'WEB' }, { path: '/settings/kits', query: { team: 'WEB' } }],
    ['/loops/agents/reviewer', { team: 'WEB' }, { path: '/loops/-/agents/reviewer', query: { team: 'WEB' } }],
    ['/decisions', { team: 'WEB' }, { path: '/knowledge', query: { team: 'WEB', tab: 'decisions' } }]
  ])('sends %s %o to its home', (path, query, home) => {
    expect(movedDestination(path, query)).toEqual(home)
  })

  test.each([
    ['/runners', {}],
    ['/settings/kits', {}],
    ['/settings/teams', {}],
    ['/knowledge', {}],
    ['/knowledge', { tab: 'decisions' }],
    ['/work/teams', {}],
    ['/loops/agents', {}],
    ['/loops/build', {}]
  ])('keeps %s %o where it is', (path, query) => {
    expect(movedDestination(path, query)).toBeUndefined()
  })
})

describe("the public site's addresses", () => {
  test.each([
    ['/docs', '/knowledge/docs'],
    ['/docs/loops/build', '/knowledge/docs/loops/build'],
    ['/app', '/'],
    ['/app/', '/'],
    ['/app/login', '/login'],
    ['/app/work/tasks/PLA-1', '/work/tasks/PLA-1'],
    ['/app//example.com', '/example.com']
  ])('answers %s at %s while the app is at the root', (path, home) => {
    expect(publicSitePath(path, '/')).toBe(home)
  })

  test('answers only the docs once the app is below the root', () => {
    expect(publicSitePath('/docs/cli', '/app/')).toBe('/knowledge/docs/cli')
    expect(publicSitePath('/app/inbox', '/app/')).toBeUndefined()
  })

  test.each(['/', '/inbox', '/approvals', '/docsets', '/knowledge/docs/cli'])('leaves %s alone', path => {
    expect(publicSitePath(path, '/')).toBeUndefined()
  })
})

describe('section tabs', () => {
  test('puts Agents and Schedules on Loops', () => {
    expect(tabsAt('/loops').map(tab => [tab.label, tab.to])).toEqual([
      ['Loops', '/loops'],
      ['Agents', '/loops/-/agents'],
      ['Schedules', '/schedules']
    ])
    expect(page('loops/-/agents/index.vue')).toBe(true)
    expect(page('loops/-/agents/[agentId].vue')).toBe(true)
    expect(page('loops/-/agents/experiments/[id].vue')).toBe(true)
  })

  test('keeps Agents off the paths of Loops, where any slug can be a Loop', () => {
    expect(page('loops/agents')).toBe(false)
  })

  test('exports the Agents list and detail tab contracts', () => {
    expect(agentListTabs).toEqual([
      { value: 'agents', label: 'Agents' },
      { value: 'profiles', label: 'Profiles' },
      { value: 'classifiers', label: 'Classifiers' },
      { value: 'rules', label: 'Rules' },
      { value: 'experiments', label: 'Experiments' },
      { value: 'prices', label: 'Prices' },
      { value: 'budgets', label: 'Budgets' }
    ])
    expect(agentDetailTabs).toEqual([
      { value: 'overview', label: 'Overview' },
      { value: 'report', label: 'Report' }
    ])
    expect(experimentPath('exp-1')).toBe('/loops/-/agents/experiments/exp-1')
  })

  test('opens Knowledge on Memory, with Decisions, Proposals and Transcripts beside it', () => {
    expect(tabsAt('/knowledge').map(tab => [tab.label, tab.to])).toEqual([
      ['Memory', '/knowledge'],
      ['Decisions', '/knowledge?tab=decisions'],
      ['Proposals', '/knowledge?tab=proposals'],
      ['Transcripts', '/knowledge?tab=transcripts']
    ])
    expect(tabsAt('/inbox')).toEqual([])
    expect(tabsAt('/work/teams/WEB')).toEqual([])
  })

  test('gives a page below its title the tabs of its section, for it to draw', () => {
    expect(sectionTabsAt('/schedules', {})).toEqual({
      section: 'Loops',
      tabs: [
        { label: 'Loops', to: '/loops', active: false },
        { label: 'Agents', to: '/loops/-/agents', active: false },
        { label: 'Schedules', to: '/schedules', active: true }
      ]
    })
  })

  test('sends /decisions to the Decisions tab of Knowledge, so it is no destination of its own', () => {
    expect(page('decisions/index.vue')).toBe(false)
    expect(movedDestination('/decisions', {})).toEqual({ path: '/knowledge', query: { tab: 'decisions' } })
  })

  test.each([
    ['/loops', {}, ['Loops']],
    ['/loops/-/agents', {}, ['Agents']],
    ['/loops/build', {}, ['Loops']],
    ['/loops/agents', {}, ['Loops']],
    ['/loops/-/agents/reviewer', {}, ['Agents']],
    ['/loops/-/agents/experiments/exp-1', {}, ['Agents']],
    ['/schedules', {}, ['Schedules']],
    ['/knowledge', {}, ['Memory']],
    ['/knowledge', { tab: 'memory' }, ['Memory']],
    ['/knowledge', { tab: 'transcripts', q: 'flaky' }, ['Transcripts']],
    ['/knowledge/docs', {}, []],
    ['/marketplace', {}, []],
    ['/marketplace', { kind: 'kit', item: 'frontend' }, []]
  ])('%s %o selects the %o tab', (path, query, selected) => {
    expect(labels(tabsAt(path, query).filter(tab => tab.active))).toEqual(selected)
  })

  test.each([
    ['/settings', true],
    ['/settings/anything', true],
    ['/knowledge', true],
    ['/knowledge/docs', true],
    ['/inbox', false],
    ['/runners', false]
  ])('%s renders without a Team: %s', (path, scopeIndependent) => {
    expect(at(path).scopeIndependent).toBe(scopeIndependent)
  })
})
