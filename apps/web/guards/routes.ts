import type { JsonValue } from '@kitman/core/runtime-type'
import { presetQuery } from '@kitman/tasks/domain'
import { settingsGroups } from '../app/utils/settings-sections'

export type GuardLayout = 'dashboard' | 'auth'

export type GuardRole = 'owner' | 'member'

export type GuardFixtureResponse = {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  readonly pathSuffix: string
  readonly body: JsonValue
}

export type GuardProviderFixture = {
  readonly kind: 'github' | 'gitlab'
  readonly state: string
}

export type GuardFixture = {
  readonly workspaceId: string
  readonly responses?: readonly GuardFixtureResponse[]
  readonly provider?: GuardProviderFixture
}

type GuardCaseBase = {
  readonly id: string
  readonly route: string
  readonly page: string
  readonly layout: GuardLayout
  readonly params: Readonly<Record<string, string>>
  readonly query: Readonly<Record<string, string>>
  readonly signedInAs: GuardRole
  readonly fixture: GuardFixture
  readonly ready: string
}

export type GuardPageCase = GuardCaseBase & { readonly kind: 'page' }

export type GuardRedirectCase = GuardCaseBase & {
  readonly kind: 'redirect'
  readonly redirectTo: string
}

export type GuardCallbackCase = GuardCaseBase & { readonly kind: 'callback' }

export type GuardCase = GuardPageCase | GuardRedirectCase | GuardCallbackCase

/** Deterministic IDs from `packages/db/src/qa-fixtures.ts` and the QA seed (verified by `routes.test.ts`). */
export const qaIds = {
  workspaceId: 'd9fed817-9cf9-5fe4-91ae-bca97cac91d7',
  owner: 'c86b7280-696e-51d2-b762-944965f8eefd',
  member: '147e0fa8-7e6b-5922-9e77-dc43af56d709',
  platform: '8a2a210b-9d23-59c6-b0b2-9250935c1836',
  quiet: '501356fa-e504-50a3-a32e-750f97f0e414',
  visionId: '08f1a35e-6c30-5c0a-8183-78798aed56ef',
  repoSearch: '0294d815-a500-5edb-abfe-fe1b7bf80e49',
  repoDocs: '0f045c55-307f-5bb1-ae2b-eb0c705f9d64',
  repoStorefront: 'e72c7567-d1d6-5ae1-95ba-a0a195b45dab',
  missionSpeedUpSearch: 'c2a8be31-dbf6-53dd-8efb-40248365334a',
  viewPlatformPriorities: '6bf29c42-3b2a-5952-abaf-69a06c60abce',
  runRunning: 'f5ae5247-57f5-5c44-9c92-6d803c226c3e',
  runSucceeded: '78b06d04-8fa0-5b4a-99ed-14b758ad4115',
  teamKey: 'PLAT',
  taskKey: 'PLAT-1000',
  loopId: 'build',
  agentId: 'implementer',
  guidePath: 'start/what-is-kitman',
  experimentFixtureId: 'exp-qa-fixture'
} as const

const workspaceFixture: GuardFixture = { workspaceId: qaIds.workspaceId }

const fixtureTime = '2026-12-01T00:00:00.000Z'

const readyStateFixture = {
  id: 'qa-state-ready',
  name: 'Ready for agents',
  category: 'unstarted',
  color: '#2563eb',
  position: 0,
  agentPickup: true
} as const

const platformTeamFixture = {
  id: qaIds.platform,
  workspaceId: qaIds.workspaceId,
  name: 'Platform',
  key: qaIds.teamKey,
  visibility: 'workspace',
  isMember: true,
  memberCount: 2,
  openTaskCount: 1,
  revision: 1
} as const

const sampleTaskFixture = {
  id: '189cffd5-ffce-5d72-8739-d15f8f3e8a8d',
  key: qaIds.taskKey,
  workspaceId: qaIds.workspaceId,
  team: { id: qaIds.platform, key: qaIds.teamKey, name: 'Platform' },
  number: 1000,
  title: 'Verify search results keep the full title beside a long repository name',
  acceptanceCriteria: [],
  type: { id: 'qa-type-feature', name: 'Feature', color: '#2563eb' },
  state: readyStateFixture,
  projectedStatus: {
    entity: 'task',
    kind: 'unstarted',
    role: 'stopped',
    word: 'Ready for agents',
    since: null,
    facts: { openQuestions: 0 }
  },
  priority: 'medium',
  creator: { type: 'human', id: qaIds.owner },
  origin: { kind: 'manual' },
  labels: [],
  sortKey: '1000V',
  createdAt: fixtureTime,
  updatedAt: fixtureTime,
  revision: 1
} as const

const teamDetailFixture = {
  ...platformTeamFixture,
  states: [readyStateFixture],
  members: [{ id: qaIds.owner, name: 'QA Owner', email: 'qa@kitman.test' }],
  nonMembers: [],
  triageResponsibility: { memberIds: [], index: 0 }
} as const

const teamTasksFixture: GuardFixture = {
  workspaceId: qaIds.workspaceId,
  responses: [
    { pathSuffix: `/workspaces/${qaIds.workspaceId}/teams`, body: { items: [platformTeamFixture] } },
    { pathSuffix: `/workspaces/${qaIds.workspaceId}/teams/${qaIds.platform}`, body: teamDetailFixture },
    {
      pathSuffix: `/workspaces/${qaIds.workspaceId}/teams/${qaIds.platform}/tasks`,
      body: { items: [sampleTaskFixture] }
    },
    {
      pathSuffix: `/workspaces/${qaIds.workspaceId}/teams/${qaIds.platform}/board`,
      body: { columns: [{ state: readyStateFixture, items: [sampleTaskFixture] }] }
    }
  ]
}

const teamBoardQuery = JSON.stringify({ ...presetQuery('active'), layout: 'board' })

const settingsReadySelectors = new Map<string, string>([
  ['profile', '#profile'],
  ['notifications', '#notifications'],
  ['preferences', 'main.kitman-settings-content .kitman-settings-section [role="switch"]'],
  ['harness-sync', 'dl.kitman-settings-commands'],
  ['general', '#workspace'],
  ['members', '#people'],
  ['teams', 'ol[aria-label="Team settings"]'],
  ['task-types', '#task-types'],
  ['labels', '#labels ul[aria-label="Labels"]'],
  ['forges', '#connections ul[aria-label="Forges"]'],
  ['connections', '.kitman-settings-empty-state'],
  ['secrets', '#secrets ul[aria-label="Workspace"]'],
  ['claims', '#claims ul[aria-label="Held resources"]'],
  ['storage', '#storage .kitman-storage-card'],
  ['kits', '#kits #kits-heading'],
  ['model-routing', '#routing-posture'],
  ['finding-related-work', '#finding-related-work'],
  ['releases', '#delivery-target-heading'],
  ['boundaries', '#policies'],
  ['transcripts', '#transcript-retention-heading'],
  ['feedback', '#feedback .kitman-feedback-list'],
  ['audit', 'section[aria-label="Filter audit history"]']
])

const settingsCases: readonly GuardPageCase[] = settingsGroups.flatMap(group =>
  group.sections.map(section => ({
    id: `settings-${section.id}`,
    route: '/settings/[[section]]',
    page: 'apps/web/app/pages/settings/[[section]].vue',
    layout: 'dashboard',
    kind: 'page',
    params: { section: section.id },
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: settingsReadySelectors.get(section.id) ?? `#${section.id}`
  }))
)

export const guardRoutes: readonly GuardCase[] = [
  {
    id: 'home-redirect',
    route: '/',
    page: 'apps/web/app/pages/index.vue',
    layout: 'auth',
    kind: 'redirect',
    redirectTo: '/inbox',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: '[role="status"]'
  },
  {
    id: 'login',
    route: '/login',
    page: 'apps/web/app/pages/login.vue',
    layout: 'auth',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: {
      workspaceId: qaIds.workspaceId,
      responses: [{ pathSuffix: '/v1/sign-in-providers', body: { providers: ['github'] } }]
    },
    ready: 'section.kitman-sign-in'
  },
  {
    id: 'onboarding',
    route: '/onboarding',
    page: 'apps/web/app/pages/onboarding.vue',
    layout: 'auth',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: '.kitman-onboarding'
  },
  {
    id: 'connect-github',
    route: '/connect/github',
    page: 'apps/web/app/pages/connect/github.vue',
    layout: 'dashboard',
    kind: 'callback',
    params: {},
    query: { setup_action: 'request' },
    signedInAs: 'owner',
    fixture: {
      workspaceId: qaIds.workspaceId,
      provider: { kind: 'github', state: 'approval-requested' }
    },
    ready: 'main.kitman-page > p:not([role="status"])'
  },
  {
    id: 'connect-gitlab',
    route: '/connect/gitlab',
    page: 'apps/web/app/pages/connect/gitlab.vue',
    layout: 'dashboard',
    kind: 'callback',
    params: {},
    query: { error: 'access_denied' },
    signedInAs: 'owner',
    fixture: {
      workspaceId: qaIds.workspaceId,
      provider: { kind: 'gitlab', state: 'authorization-declined' }
    },
    ready: 'main.kitman-page [role="alert"]'
  },
  {
    id: 'inbox',
    route: '/inbox',
    page: 'apps/web/app/pages/inbox/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'section[aria-label="Inbox items"] ol.kitman-inbox-list'
  },
  {
    id: 'review',
    route: '/review',
    page: 'apps/web/app/pages/review/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'section[aria-label="Review queue"] ol.kitman-inbox-list'
  },
  {
    id: 'my-tasks',
    route: '/work/my-tasks',
    page: 'apps/web/app/pages/work/my-tasks.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: '.kitman-my-work-list'
  },
  {
    id: 'triage',
    route: '/work/triage',
    page: 'apps/web/app/pages/work/triage.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'section[aria-labelledby="triage-waiting"]'
  },
  {
    id: 'task-detail',
    route: '/work/tasks/[key]',
    page: 'apps/web/app/pages/work/tasks/[key].vue',
    layout: 'dashboard',
    kind: 'page',
    params: { key: qaIds.taskKey },
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'article.kitman-task-page'
  },
  {
    id: 'teams',
    route: '/work/teams',
    page: 'apps/web/app/pages/work/teams/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'ol.kitman-resource-ledger[aria-label="Teams"]'
  },
  {
    id: 'team-tasks-list',
    route: '/work/teams/[key]',
    page: 'apps/web/app/pages/work/teams/[key]/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: { key: qaIds.teamKey },
    query: {},
    signedInAs: 'owner',
    fixture: teamTasksFixture,
    ready: '.kitman-task-list'
  },
  {
    id: 'team-tasks-board',
    route: '/work/teams/[key]',
    page: 'apps/web/app/pages/work/teams/[key]/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: { key: qaIds.teamKey },
    query: { q: teamBoardQuery },
    signedInAs: 'owner',
    fixture: teamTasksFixture,
    ready: '.kitman-task-board[role="list"]'
  },
  {
    id: 'team-settings',
    route: '/work/teams/[key]/settings',
    page: 'apps/web/app/pages/work/teams/[key]/settings.vue',
    layout: 'dashboard',
    kind: 'page',
    params: { key: qaIds.teamKey },
    query: {},
    signedInAs: 'owner',
    fixture: teamTasksFixture,
    ready: 'form[aria-label="General"]'
  },
  {
    id: 'views',
    route: '/work/views',
    page: 'apps/web/app/pages/work/views/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'ul.kitman-view-tiles'
  },
  {
    id: 'view-detail',
    route: '/work/views/[id]',
    page: 'apps/web/app/pages/work/views/[id].vue',
    layout: 'dashboard',
    kind: 'page',
    params: { id: qaIds.viewPlatformPriorities },
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: '.kitman-task-list'
  },
  {
    id: 'runs',
    route: '/runs',
    page: 'apps/web/app/pages/runs/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'table.kitman-runs'
  },
  {
    id: 'run-detail',
    route: '/runs/[runId]',
    page: 'apps/web/app/pages/runs/[runId]/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: { runId: qaIds.runSucceeded },
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: '.kitman-run-frame'
  },
  {
    id: 'run-review',
    route: '/runs/[runId]/review',
    page: 'apps/web/app/pages/runs/[runId]/review.vue',
    layout: 'dashboard',
    kind: 'page',
    params: { runId: qaIds.runSucceeded },
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: '.kitman-review-page'
  },
  {
    id: 'visions',
    route: '/visions',
    page: 'apps/web/app/pages/visions/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'section.kitman-vision-card'
  },
  {
    id: 'vision-detail',
    route: '/visions/[id]',
    page: 'apps/web/app/pages/visions/[id].vue',
    layout: 'dashboard',
    kind: 'page',
    params: { id: qaIds.visionId },
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'article.kitman-project-page'
  },
  {
    id: 'missions',
    route: '/missions',
    page: 'apps/web/app/pages/missions/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'table.kitman-plan-table'
  },
  {
    id: 'mission-detail',
    route: '/missions/[id]',
    page: 'apps/web/app/pages/missions/[id].vue',
    layout: 'dashboard',
    kind: 'page',
    params: { id: qaIds.missionSpeedUpSearch },
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'article.kitman-project-page'
  },
  {
    id: 'releases',
    route: '/releases',
    page: 'apps/web/app/pages/releases/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'ol.kitman-resource-ledger[aria-label="Repositories"]'
  },
  {
    id: 'repository-releases',
    route: '/releases/[repository]',
    page: 'apps/web/app/pages/releases/[repository].vue',
    layout: 'dashboard',
    kind: 'page',
    params: { repository: qaIds.repoSearch },
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: '#waiting-heading'
  },
  {
    id: 'deploy-targets',
    route: '/deploy-targets/[repository]',
    page: 'apps/web/app/pages/deploy-targets/[repository].vue',
    layout: 'dashboard',
    kind: 'page',
    params: { repository: qaIds.repoSearch },
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: '#deploy-targets-heading'
  },
  {
    id: 'schedules',
    route: '/schedules',
    page: 'apps/web/app/pages/schedules/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'ol.kitman-resource-ledger'
  },
  {
    id: 'loops',
    route: '/loops',
    page: 'apps/web/app/pages/loops/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'ol.kitman-resource-ledger'
  },
  {
    id: 'loop-detail',
    route: '/loops/[loop]',
    page: 'apps/web/app/pages/loops/[loop].vue',
    layout: 'dashboard',
    kind: 'page',
    params: { loop: qaIds.loopId },
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: '.kitman-loop-grid'
  },
  {
    id: 'agents',
    route: '/loops/-/agents',
    page: 'apps/web/app/pages/loops/-/agents/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: '#agent-catalog-results'
  },
  {
    id: 'agent-detail',
    route: '/loops/-/agents/[agentId]',
    page: 'apps/web/app/pages/loops/-/agents/[agentId].vue',
    layout: 'dashboard',
    kind: 'page',
    params: { agentId: qaIds.agentId },
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'dl.kitman-loop-facts'
  },
  {
    id: 'experiment-detail',
    route: '/loops/-/agents/experiments/[id]',
    page: 'apps/web/app/pages/loops/-/agents/experiments/[id].vue',
    layout: 'dashboard',
    kind: 'page',
    params: { id: qaIds.experimentFixtureId },
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: '[data-experiment-config]'
  },
  {
    id: 'knowledge',
    route: '/knowledge',
    page: 'apps/web/app/pages/knowledge/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'ul.kitman-knowledge-list[aria-label="Memory"]'
  },
  {
    id: 'knowledge-docs',
    route: '/knowledge/docs',
    page: 'apps/web/app/pages/knowledge/docs/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'section.kitman-docs-group'
  },
  {
    id: 'knowledge-guide',
    route: '/knowledge/docs/[...path]',
    page: 'apps/web/app/pages/knowledge/docs/[...path].vue',
    layout: 'dashboard',
    kind: 'page',
    params: { path: qaIds.guidePath },
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'article.kitman-guide'
  },
  {
    id: 'marketplace',
    route: '/marketplace',
    page: 'apps/web/app/pages/marketplace/index.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'ul.kitman-marketplace-tiles[aria-label="Items"]'
  },
  {
    id: 'runners',
    route: '/runners',
    page: 'apps/web/app/pages/runners.vue',
    layout: 'dashboard',
    kind: 'page',
    params: {},
    query: {},
    signedInAs: 'owner',
    fixture: workspaceFixture,
    ready: 'table.kitman-runner-table'
  },
  ...settingsCases
]

const paramPattern = /\[\[(\.\.\.)?([^\]]+)\]\]|\[(\.\.\.)?([^\]]+)\]/g

/** Parameter names declared by a Nuxt route pattern (`[key]`, `[[section]]`, `[...path]`). */
export const routeParamsOf = (route: string): readonly string[] =>
  Array.from(route.matchAll(paramPattern), match => match[2] ?? match[4] ?? '').filter(name => name.length > 0)

/** Concrete path and query string for a guard case. */
export const resolveGuardPath = (entry: GuardCase): string => {
  const pathname = entry.route.replace(paramPattern, (_, _optRest, optName: string, rest: string, name: string) => {
    const paramName = optName || name
    const value = entry.params[paramName] ?? ''

    if (value.length === 0) return ''

    return rest ? value.split('/').map(encodeURIComponent).join('/') : encodeURIComponent(value)
  })

  const normalizedPath = pathname.length > 1 ? pathname.replace(/\/+/g, '/').replace(/\/$/, '') : pathname || '/'
  const search = new URLSearchParams(entry.query).toString()

  return search.length > 0 ? `${normalizedPath}?${search}` : normalizedPath
}

export type GuardInventoryValidationInput = {
  readonly cases: readonly GuardCase[]
  readonly pageFiles: readonly string[]
  readonly existingFiles: ReadonlySet<string>
  readonly settingsSectionIds: readonly string[]
}

const settingsPage = 'apps/web/app/pages/settings/[[section]].vue'

/** Checks the inventory against discovered page files, route params, Settings sections, and ID uniqueness. */
export const validateGuardInventory = (input: GuardInventoryValidationInput): readonly string[] => {
  const errors: string[] = []
  const seenIds = new Set<string>()
  const coveredPages = new Set<string>()
  const coveredSettings = new Set<string>()

  for (const entry of input.cases) {
    if (seenIds.has(entry.id)) {
      errors.push(`Duplicate guard case id: ${entry.id}`)
    } else {
      seenIds.add(entry.id)
    }

    if (!input.existingFiles.has(entry.page)) {
      errors.push(`Guard case "${entry.id}" points to missing page file: ${entry.page}`)
    }

    coveredPages.add(entry.page)

    for (const param of routeParamsOf(entry.route)) {
      const value = entry.params[param]

      if (value === undefined || value.trim().length === 0) {
        errors.push(`Guard case "${entry.id}" is missing a fixture value for route param "${param}"`)
      }
    }

    if (entry.page === settingsPage && entry.params.section) {
      coveredSettings.add(entry.params.section)
    }

    if (entry.kind === 'redirect' && entry.redirectTo.trim().length === 0) {
      errors.push(`Redirect guard case "${entry.id}" must declare a non-empty redirectTo route`)
    }

    if (entry.kind === 'callback' && entry.fixture.provider === undefined) {
      errors.push(`Callback guard case "${entry.id}" must declare a safe fixture.provider`)
    }

    if (entry.ready.trim().length === 0) {
      errors.push(`Guard case "${entry.id}" must declare a non-empty ready selector`)
    }
  }

  for (const pageFile of input.pageFiles) {
    if (!coveredPages.has(pageFile)) {
      errors.push(`Page file is missing from the guard inventory: ${pageFile}`)
    }
  }

  for (const sectionId of input.settingsSectionIds) {
    if (!coveredSettings.has(sectionId)) {
      errors.push(`Settings section "${sectionId}" has no guard case`)
    }
  }

  return errors
}
