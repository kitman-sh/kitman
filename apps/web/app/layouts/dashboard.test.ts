import { existsSync, readFileSync } from 'node:fs'
import { navigationFor } from '~~/shared/types/route-contract'
import { describe, expect, test } from 'vitest'

const source = readFileSync(new URL('./dashboard.vue', import.meta.url), 'utf8')

describe('dashboard shell stability', () => {
  test('uses deterministic ids for dropdown triggers rendered across responsive layouts', () => {
    expect(source).toContain('id="kitman-account-menu-trigger"')
    expect(source).toContain('id="kitman-mobile-more-trigger"')
  })

  test('keeps one canonical search control and the compact context popover', () => {
    expect(source).not.toContain('kitman-sidebar-search')
    expect(source.match(/id="global-search-trigger"/g)).toHaveLength(1)
    expect(source).toContain('class="kitman-desktop-context-trigger hidden lg:block"')
    expect(source).toContain('<UPopover')
  })
})

describe('workspace and team navigation', () => {
  test('the switcher offers only the Workspace; no global Team selector or Team state remains', () => {
    expect(source.match(/aria-label="Workspace"/g)).toHaveLength(2)
    expect(source).not.toContain('aria-label="Team"')
    expect(source).not.toMatch(/useSelectedTeamId|switchTeam|clearTeam|useTeamDirectoryQuery/)
  })

  test('each sidebar Team opens its own page, and only the open one shows its entries', () => {
    const navigation = navigationFor({
      path: '/work/teams/OPS',
      query: {},
      teams: [
        { id: 'team-kit', key: 'KIT', name: 'Kitman' },
        { id: 'team-ops', key: 'OPS', name: 'Operations' }
      ]
    })

    expect(navigation.teams.map(team => [team.to, team.open])).toEqual([
      ['/work/teams/KIT', false],
      ['/work/teams/OPS', true]
    ])
    expect(navigation.workspace.every(entry => !entry.to.includes('team'))).toBe(true)
  })

  test('new work and search take their Team from the route over every accessible Team, not from a selection', () => {
    expect(source).toContain(
      'routeWorkTeam({ path: route.path, query: route.query, teams: directory.value.accessibleTeams })'
    )
    expect(source).toContain('const newWorkTeamId = computed(() => workTeam.value?.id);')
    expect(source).toContain('accessibleTeams: directory.value.accessibleTeams,')
    expect(source).toContain(':search-team-key="globalSearchTeam?.key"')
    expect(source).toContain('routeAfterWorkspaceSwitch(route.path, route.query)')
  })
})

describe('setup', () => {
  test('has no setup checklist on every page; onboarding is its own flow', () => {
    expect(source).not.toMatch(/OnboardingChecklist|aria-label="Setup checklist"/)
    expect(existsSync(new URL('../components/onboarding/Checklist.vue', import.meta.url))).toBe(false)
  })
})

describe('Favourites in the sidebar', () => {
  const view = (id: string, starredAt?: string) => ({
    id,
    name: `View ${id}`,
    ...(starredAt === undefined ? undefined : { starredAt })
  })

  test("lists only the person's starred Views, in the order they starred them", () => {
    const views = [
      view('a', '2026-10-03T00:00:00.000Z'),
      view('b'),
      view('c', '2026-10-01T00:00:00.000Z'),
      view('d', '2026-10-02T00:00:00.000Z')
    ]

    expect(
      navigationFor({ path: '/work/views/d', query: {}, teams: [], views }).favourites.map(entry => [
        entry.label,
        entry.to,
        entry.active
      ])
    ).toEqual([
      ['View c', '/work/views/c', false],
      ['View d', '/work/views/d', true],
      ['View a', '/work/views/a', false]
    ])
    expect(navigationFor({ path: '/inbox', query: {}, teams: [], views: [view('b')] }).favourites).toEqual([])
  })
})
