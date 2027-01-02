import { existsSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import {
  id as qaId,
  missionId,
  platform,
  quiet,
  runId,
  visionId,
  workspaceId,
  owner,
  member
} from '../../../packages/db/src/qa-fixtures'
import { settingsGroups } from '../app/utils/settings-sections'
import { readQueryParam } from '../app/utils/task-query'
import { guardRoutes, qaIds, resolveGuardPath, routeParamsOf, validateGuardInventory, type GuardCase } from './routes'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))

const pagesDir = join(repoRoot, 'apps/web/app/pages')

const listPageFiles = (directory: string): string[] => {
  const files: string[] = []

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name)

    if (entry.isDirectory()) {
      files.push(...listPageFiles(fullPath))
    } else if (entry.name.endsWith('.vue')) {
      files.push(relative(repoRoot, fullPath).replaceAll('\\', '/'))
    }
  }

  return files.toSorted()
}

const allPageFiles = listPageFiles(pagesDir)

const existingPageFiles = new Set(allPageFiles.filter(file => existsSync(join(repoRoot, file))))

const allSettingsSectionIds = settingsGroups.flatMap(group => group.sections.map(section => section.id))

describe('guard route inventory', () => {
  test('covers every page file, route param, and Settings section with unique IDs', () => {
    const errors = validateGuardInventory({
      cases: guardRoutes,
      pageFiles: allPageFiles,
      existingFiles: existingPageFiles,
      settingsSectionIds: allSettingsSectionIds
    })

    expect(errors).toEqual([])
  })

  test('matches the deterministic IDs from packages/db/src/qa-fixtures.ts', () => {
    expect(qaIds.workspaceId).toBe(workspaceId)
    expect(qaIds.owner).toBe(owner)
    expect(qaIds.member).toBe(member)
    expect(qaIds.platform).toBe(platform)
    expect(qaIds.quiet).toBe(quiet)
    expect(qaIds.visionId).toBe(visionId)
    expect(qaIds.repoSearch).toBe(qaId('repo/search'))
    expect(qaIds.repoDocs).toBe(qaId('repo/docs'))
    expect(qaIds.repoStorefront).toBe(qaId('repo/storefront'))
    expect(qaIds.missionSpeedUpSearch).toBe(missionId('Speed up search'))
    expect(qaIds.viewPlatformPriorities).toBe(qaId('view/Platform priorities'))
    expect(qaIds.runRunning).toBe(runId('running'))
    expect(qaIds.runSucceeded).toBe(runId('succeeded'))
  })

  test('declares separate list and board cases for Team Tasks with the board layout query', () => {
    const listCase = guardRoutes.find(entry => entry.id === 'team-tasks-list')
    const boardCase = guardRoutes.find(entry => entry.id === 'team-tasks-board')

    expect(listCase).toBeDefined()
    expect(boardCase).toBeDefined()
    expect(readQueryParam(boardCase?.query.q)?.layout).toBe('board')
    expect(listCase?.ready).not.toBe(boardCase?.ready)
  })

  test('declares home as a redirect to /inbox and connect routes as callbacks', () => {
    const home = guardRoutes.find(entry => entry.id === 'home-redirect')
    const github = guardRoutes.find(entry => entry.id === 'connect-github')
    const gitlab = guardRoutes.find(entry => entry.id === 'connect-gitlab')

    expect(home?.kind).toBe('redirect')
    expect(home?.kind === 'redirect' ? home.redirectTo : undefined).toBe('/inbox')
    expect(github?.kind).toBe('callback')
    expect(github?.fixture.provider?.kind).toBe('github')
    expect(gitlab?.kind).toBe('callback')
    expect(gitlab?.fixture.provider?.kind).toBe('gitlab')
  })

  test('never uses a skeleton as a ready selector', () => {
    for (const entry of guardRoutes) {
      expect(entry.ready).not.toMatch(/skeleton/i)
      expect(entry.ready).not.toMatch(/aria-busy\s*=\s*["']true["']/)
    }
  })

  test('extracts route params and resolves concrete URLs', () => {
    expect(routeParamsOf('/work/teams/[key]')).toEqual(['key'])
    expect(routeParamsOf('/settings/[[section]]')).toEqual(['section'])
    expect(routeParamsOf('/knowledge/docs/[...path]')).toEqual(['path'])

    const guide = guardRoutes.find(entry => entry.id === 'knowledge-guide')
    const board = guardRoutes.find(entry => entry.id === 'team-tasks-board')

    expect(guide && resolveGuardPath(guide)).toBe('/knowledge/docs/start/what-is-kitman')
    expect(board && resolveGuardPath(board)).toMatch(/^\/work\/teams\/PLAT\?q=/)
  })
})

describe('validateGuardInventory catches broken inventories', () => {
  const baseCase: GuardCase = {
    id: 'settings-profile',
    route: '/settings/[[section]]',
    page: 'apps/web/app/pages/settings/[[section]].vue',
    layout: 'dashboard',
    kind: 'page',
    params: { section: 'profile' },
    query: {},
    signedInAs: 'owner',
    fixture: { workspaceId: qaIds.workspaceId },
    ready: '#profile'
  }

  test('fails for a page file missing from the inventory', () => {
    const errors = validateGuardInventory({
      cases: [baseCase],
      pageFiles: [baseCase.page, 'apps/web/app/pages/new-page.vue'],
      existingFiles: new Set([baseCase.page, 'apps/web/app/pages/new-page.vue']),
      settingsSectionIds: ['profile']
    })

    expect(errors).toContain('Page file is missing from the guard inventory: apps/web/app/pages/new-page.vue')
  })

  test('fails for a case whose page file is gone', () => {
    const errors = validateGuardInventory({
      cases: [baseCase],
      pageFiles: [],
      existingFiles: new Set(),
      settingsSectionIds: ['profile']
    })

    expect(errors).toContain(
      'Guard case "settings-profile" points to missing page file: apps/web/app/pages/settings/[[section]].vue'
    )
  })

  test('fails for a route param with no fixture value', () => {
    const missingParam: GuardCase = {
      ...baseCase,
      id: 'task-detail',
      route: '/work/tasks/[key]',
      page: 'apps/web/app/pages/work/tasks/[key].vue',
      params: {}
    }

    const errors = validateGuardInventory({
      cases: [missingParam],
      pageFiles: [missingParam.page],
      existingFiles: new Set([missingParam.page]),
      settingsSectionIds: []
    })

    expect(errors).toContain('Guard case "task-detail" is missing a fixture value for route param "key"')
  })

  test('fails for a Settings section of settingsGroups with no case', () => {
    const errors = validateGuardInventory({
      cases: [baseCase],
      pageFiles: [baseCase.page],
      existingFiles: new Set([baseCase.page]),
      settingsSectionIds: ['profile', 'notifications']
    })

    expect(errors).toContain('Settings section "notifications" has no guard case')
  })

  test('fails for two cases sharing an id', () => {
    const duplicate: GuardCase = { ...baseCase }

    const errors = validateGuardInventory({
      cases: [baseCase, duplicate],
      pageFiles: [baseCase.page],
      existingFiles: new Set([baseCase.page]),
      settingsSectionIds: ['profile']
    })

    expect(errors).toContain('Duplicate guard case id: settings-profile')
  })
})
