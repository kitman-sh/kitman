import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { settingsSection } from '../../app/utils/settings-sections'
import { appDefaultPath, navigationFor, sectionTabsAt } from './route-contract'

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

  test('gives each of my Teams its Triage, with its count, its Tasks and its Board', () => {
    const { teams: groups } = at('/inbox')

    expect(groups.map(group => [group.key, group.name])).toEqual([
      ['PLA', 'Platform'],
      ['WEB', 'Web']
    ])
    expect(groups[1]?.entries.map(({ label, to, count }) => ({ label, to, count }))).toEqual([
      { label: 'Triage', to: '/work/teams/WEB?tab=triage', count: 'triage' },
      { label: 'Tasks', to: '/work/teams/WEB', count: undefined },
      { label: 'Board', to: expect.stringMatching(new RegExp(`^/work/teams/WEB\\?q=.*${board}`)), count: undefined }
    ])
    expect(at('/inbox', {}).teams).toHaveLength(2)
    expect(navigationFor({ path: '/inbox', query: {}, teams: [] }).teams).toEqual([])
  })

  test('lists the Workspace in order', () => {
    expect(at('/inbox').workspace.map(({ label, to }) => [label, to])).toEqual([
      ['Initiatives', '/initiatives'],
      ['Projects', '/projects'],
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
    ['/work/teams/WEB/settings', {}, []],
    ['/work/tasks/WEB-1', {}, []],
    ['/initiatives', {}, ['Initiatives']],
    ['/projects/launch', {}, ['Projects']],
    ['/work/views', {}, ['Views']],
    ['/work/views/view-1', {}, ['Views']],
    ['/loops', {}, ['Loops']],
    ['/loops/build', {}, ['Loops']],
    ['/loops/agents/reviewer', {}, ['Loops']],
    ['/schedules', {}, ['Loops']],
    ['/knowledge', { tab: 'kits' }, ['Knowledge']],
    ['/marketplace', { kind: 'kit' }, ['Marketplace']],
    ['/runners', {}, ['Runners']],
    ['/settings', {}, ['Settings']],
    ['/settings/forges', {}, ['Settings']]
  ])('%s %o marks %o as the current page', (path, query, marked) => {
    expect(current(at(path, query))).toEqual(marked)
  })

  test("marks a Team's Board as current on the page its Board entry opens", () => {
    const boardEntry = at('/inbox').teams[1]?.entries.find(entry => entry.label === 'Board')
    const opened = new URL(boardEntry?.to ?? '/', 'https://kitman.local')

    expect(current(at(opened.pathname, Object.fromEntries(opened.searchParams)))).toEqual(['WEB Board'])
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
  test('shows Inbox, My work and Runs, and puts the rest in More, ending with Settings', () => {
    const { mobile } = at('/runs')

    expect(mobile.primary.map(entry => [entry.label, entry.active])).toEqual([
      ['Inbox', false],
      ['My work', false],
      ['Runs', true]
    ])
    expect(labels(mobile.more)).toEqual([
      'Review queue',
      'Platform triage',
      'Platform tasks',
      'Platform board',
      'Web triage',
      'Web tasks',
      'Web board',
      'Initiatives',
      'Projects',
      'Views',
      'Loops',
      'Knowledge',
      'Marketplace',
      'Runners',
      'Settings'
    ])
  })
})

describe('section tabs', () => {
  test('puts Agents and Schedules on Loops', () => {
    expect(tabsAt('/loops').map(tab => [tab.label, tab.to])).toEqual([
      ['Loops', '/loops'],
      ['Agents', '/loops?tab=agents'],
      ['Schedules', '/schedules']
    ])
    expect(page('loops/agents/[agentId].vue')).toBe(true)
  })

  test('opens Knowledge on Memory, with Decisions, Proposals, Kits and Transcripts beside it', () => {
    expect(tabsAt('/knowledge').map(tab => [tab.label, tab.to])).toEqual([
      ['Memory', '/knowledge'],
      ['Decisions', '/knowledge?tab=decisions'],
      ['Proposals', '/knowledge?tab=proposals'],
      ['Kits', '/knowledge?tab=kits'],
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
        { label: 'Agents', to: '/loops?tab=agents', active: false },
        { label: 'Schedules', to: '/schedules', active: true }
      ]
    })
  })

  test('sends /decisions to the Decisions tab of Knowledge, so it is no destination of its own', () => {
    const nuxtConfig = readFileSync(new URL('../../nuxt.config.ts', import.meta.url), 'utf8')

    expect(page('decisions/index.vue')).toBe(false)
    expect(nuxtConfig).toContain("'/decisions': { redirect: '/knowledge?tab=decisions' }")
  })

  test.each([
    ['/loops', {}, ['Loops']],
    ['/loops', { tab: 'agents' }, ['Agents']],
    ['/loops/build', {}, ['Loops']],
    ['/loops/agents/reviewer', {}, ['Agents']],
    ['/schedules', {}, ['Schedules']],
    ['/knowledge', {}, ['Memory']],
    ['/knowledge', { tab: 'memory' }, ['Memory']],
    ['/knowledge', { tab: 'transcripts', q: 'flaky' }, ['Transcripts']],
    ['/knowledge', { tab: 'kits' }, ['Kits']],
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
