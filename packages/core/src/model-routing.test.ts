import { describe, expect, test } from 'vitest'
import * as Schema from 'effect/Schema'
import { AgentEfforts, type AgentEffort } from './loop-layers'
import {
  buildRoutingPreview,
  CatalogModel,
  CuratedModelCatalogue,
  defaultWorkspaceModelRoutingPolicy,
  extractTaskPaths,
  inferWorkDomain,
  providerAcceptance,
  providerOfChoice,
  resolveRoutingRole,
  routeModelChoices,
  RoutingRoles,
  StepRoutingProvenance,
  WorkDomains,
  WorkspaceModelRoutingPolicy,
  familyOfChoice,
  RoutingPostures,
  ModelTiers,
  type BuildRoutingPreviewInput,
  type CustomModelEntry,
  type ModelRoutingChoice,
  type RouteModelChoicesInput,
  type ModelProvider,
  type RoutingPosture,
  type RoutingRole
} from './model-routing'
import { JudgementNeeds } from './runner-eligibility'
import { RunnerSettingsUpdate } from './runner'
import { recordedOrders } from './model-routing.recorded-orders'

const shortNames = new Map([
  ['antigravity/gemini-4-neon', 'neon'],
  ['claude/opus', 'opus'],
  ['antigravity/claude-opus-5-5', 'opus55'],
  ['codex/gpt-6.3-astra', 'astra'],
  ['pi/openai-codex/gpt-6.3-astra', 'astraPi'],
  ['claude/sonnet', 'sonnet'],
  ['opencode/deepseek-v4.1-flash', 'deepseek'],
  ['claude/haiku', 'haiku']
])

const orderOf = (input: RouteModelChoicesInput) =>
  routeModelChoices(input)
    .choices.map(({ harness, model }) => shortNames.get(`${harness}/${model}`) ?? model)
    .join(' ')

const customModel = (model: string, more: Partial<CustomModelEntry> = {}): CustomModelEntry => ({
  id: `pi/${model}`,
  harness: 'pi',
  model,
  provider: 'other',
  tier: 'flagship',
  ...more
})

const familyRankedRoles = [
  'planner',
  'pm',
  'designer',
  'implementer',
  'releaser',
  'reviewer',
  'plan-reviewer'
] as const satisfies readonly RoutingRole[]

describe('model-routing schemas & catalogue', () => {
  test('curated catalogue entries all satisfy CatalogModel schema and cover canonical harnesses', () => {
    const isCatalogModel = Schema.is(CatalogModel)

    for (const entry of CuratedModelCatalogue) {
      expect(isCatalogModel(entry)).toBe(true)
    }

    const ids = CuratedModelCatalogue.map(entry => entry.id)

    expect(ids).toEqual(
      expect.arrayContaining([
        'antigravity/gemini-4-neon',
        'claude/opus',
        'claude/sonnet',
        'claude/haiku',
        'codex/gpt-6.3-astra',
        'pi/openai-codex/gpt-6.3-astra',
        'antigravity/claude-opus-5-5',
        'opencode/deepseek-v4.1-flash'
      ])
    )
  })

  test('WorkspaceModelRoutingPolicy validates defaults, overrides, and custom models', () => {
    const isPolicy = Schema.is(WorkspaceModelRoutingPolicy)

    expect(isPolicy({})).toBe(true)
    expect(isPolicy(defaultWorkspaceModelRoutingPolicy)).toBe(true)
    expect(
      isPolicy({
        posture: 'balanced',
        disabledHarnesses: ['opencode'],
        disabledModels: ['claude/haiku'],
        crossVendorReview: false,
        customModels: [
          {
            id: 'pi/openrouter/my-model',
            harness: 'pi',
            model: 'openrouter/my-model',
            provider: 'other',
            tier: 'flagship',
            roles: ['implementer'],
            domains: ['backend']
          }
        ],
        overrides: {
          reviewer: [{ harness: 'codex', model: 'gpt-6.3-astra', effort: 'high' }],
          'implementer:frontend': [{ harness: 'claude', model: 'opus' }]
        }
      })
    ).toBe(true)
    expect(isPolicy({ posture: 'turbo' })).toBe(false)
    expect(isPolicy({ overrides: { reviewer: [] } })).toBe(false)
  })

  test('RunnerSettingsUpdate accepts optional disabledHarnesses and disabledModels', () => {
    const isUpdate = Schema.is(RunnerSettingsUpdate)

    expect(isUpdate({ disabledHarnesses: ['antigravity', 'codex'], disabledModels: ['claude/haiku', 'opus'] })).toBe(
      true
    )
    expect(isUpdate({ disabledHarnesses: ['INVALID HARNESS'] })).toBe(false)
    expect(isUpdate({ disabledModels: [''] })).toBe(false)
  })
})

describe('providerOfChoice', () => {
  test.each([
    [{ harness: 'claude', model: 'opus' }, 'anthropic'],
    [{ harness: 'claude' }, 'anthropic'],
    [{ harness: 'antigravity', model: 'claude-opus-5-5' }, 'anthropic'],
    [{ harness: 'antigravity', model: 'gemini-4-neon' }, 'google'],
    [{ harness: 'codex', model: 'gpt-6.3-astra' }, 'openai'],
    [{ harness: 'codex' }, 'openai'],
    [{ harness: 'pi', model: 'openai-codex/gpt-6.3-astra' }, 'openai'],
    [{ harness: 'pi', model: 'anthropic/claude-sonnet-4' }, 'anthropic'],
    [{ harness: 'pi', model: 'google/gemini-2.5-pro' }, 'google'],
    [{ harness: 'opencode', model: 'deepseek-v4.1-flash' }, 'deepseek'],
    [{ harness: 'custom', model: 'llama-4' }, 'other'],
    [{}, 'other']
  ] as const)('resolves %j to %s', (choice, expected) => {
    expect(providerOfChoice(choice)).toBe(expected)
  })

  test('resolves provider from custom models before heuristics', () => {
    const customModels: readonly CustomModelEntry[] = [
      {
        id: 'pi/acme/internal-1',
        harness: 'pi',
        model: 'acme/internal-1',
        provider: 'google',
        tier: 'flagship'
      }
    ]

    expect(providerOfChoice({ harness: 'pi', model: 'acme/internal-1' }, customModels)).toBe('google')
  })
})

describe('inferWorkDomain', () => {
  test('follows strict precedence: explicit > agent > paths > repo > default', () => {
    expect(
      inferWorkDomain({
        explicit: 'design',
        agentDomain: 'performance',
        changedPaths: ['apps/api/src/index.ts'],
        repoDomain: 'devops',
        repoMarkers: ['Dockerfile']
      })
    ).toEqual({ domain: 'design', source: 'explicit' })

    expect(
      inferWorkDomain({
        agentDomain: 'performance',
        changedPaths: ['apps/api/src/index.ts'],
        repoDomain: 'devops'
      })
    ).toEqual({ domain: 'performance', source: 'agent' })

    expect(
      inferWorkDomain({
        changedPaths: ['apps/api/src/index.ts'],
        repoDomain: 'devops'
      })
    ).toEqual({ domain: 'backend', source: 'paths' })

    expect(inferWorkDomain({ repoDomain: 'devops', repoMarkers: ['apps/web/a.vue'] })).toEqual({
      domain: 'devops',
      source: 'repo'
    })

    expect(inferWorkDomain({ repoMarkers: ['Dockerfile', '.gitlab-ci.yml'] })).toEqual({
      domain: 'devops',
      source: 'repo'
    })

    expect(inferWorkDomain({})).toEqual({ domain: 'general', source: 'default' })
  })

  test('classifies monorepo paths cleanly across domains and mixed diffs', () => {
    expect(
      inferWorkDomain({ changedPaths: ['apps/web/src/App.vue', 'components/Button.tsx', 'ui/theme.css'] })
    ).toEqual({ domain: 'frontend', source: 'paths' })
    expect(inferWorkDomain({ changedPaths: ['design/tokens.json', 'assets/logo.svg'] })).toEqual({
      domain: 'design',
      source: 'paths'
    })
    expect(
      inferWorkDomain({ changedPaths: ['Dockerfile', 'deploy/helm/values.yaml', '.github/workflows/ci.yml'] })
    ).toEqual({ domain: 'devops', source: 'paths' })
    expect(inferWorkDomain({ changedPaths: ['benchmarks/router.bench.ts', 'perf/profile.ts'] })).toEqual({
      domain: 'performance',
      source: 'paths'
    })
    expect(inferWorkDomain({ changedPaths: ['apps/api/src/router.ts', 'packages/db/migrations/001.sql'] })).toEqual({
      domain: 'backend',
      source: 'paths'
    })
    // Balanced mixed frontend + backend -> general
    expect(inferWorkDomain({ changedPaths: ['apps/web/src/App.vue', 'apps/api/src/router.ts'] })).toEqual({
      domain: 'general',
      source: 'paths'
    })
    // >= 75% dominant domain wins
    expect(
      inferWorkDomain({
        changedPaths: ['apps/web/a.vue', 'apps/web/b.vue', 'apps/web/c.vue', 'apps/api/d.ts']
      })
    ).toEqual({ domain: 'frontend', source: 'paths' })
    // Unclassified paths fall through to repo/default
    expect(inferWorkDomain({ changedPaths: ['README.md', 'package.json'], repoDomain: 'backend' })).toEqual({
      domain: 'backend',
      source: 'repo'
    })
  })

  test('supports deterministic taskLabels and taskPaths in strict precedence order', () => {
    // changedPaths outranks taskLabels and taskPaths
    expect(
      inferWorkDomain({
        changedPaths: ['apps/api/src/index.ts'],
        taskLabels: ['frontend'],
        taskPaths: ['apps/web/src/App.vue'],
        repoDomain: 'devops'
      })
    ).toEqual({ domain: 'backend', source: 'paths' })

    // taskLabels outranks taskPaths and repo
    expect(
      inferWorkDomain({
        taskLabels: ['bug', 'domain:frontend'],
        taskPaths: ['apps/api/src/index.ts'],
        repoDomain: 'devops'
      })
    ).toEqual({ domain: 'frontend', source: 'task-label' })

    // Non-domain labels fall through to taskPaths
    expect(
      inferWorkDomain({
        taskLabels: ['bug', 'p1', 'needs-review'],
        taskPaths: ['packages/db/src/schema/kitman.ts', 'apps/api/src/routes/tasks.ts'],
        repoDomain: 'devops'
      })
    ).toEqual({ domain: 'backend', source: 'task-paths' })

    // Mixed domain labels yield general
    expect(inferWorkDomain({ taskLabels: ['frontend', 'backend'] })).toEqual({
      domain: 'general',
      source: 'task-label'
    })

    // taskPaths outranks repoDomain/repoMarkers
    expect(
      inferWorkDomain({
        taskPaths: ['deploy/helm/values.yaml'],
        repoDomain: 'frontend',
        repoMarkers: ['apps/web/App.vue']
      })
    ).toEqual({ domain: 'devops', source: 'task-paths' })

    // Unclassified taskPaths fall through to repo
    expect(
      inferWorkDomain({
        taskPaths: ['README.md'],
        repoDomain: 'performance'
      })
    ).toEqual({ domain: 'performance', source: 'repo' })
  })
})

describe('extractTaskPaths', () => {
  test('extracts classified file/module paths from task text while ignoring URLs and prose', () => {
    const paths = extractTaskPaths([
      'Fix modal focus in `apps/web/app/components/TaskModal.vue`',
      'See https://example.com/apps/api/v1 and update components/Button.tsx + styles/modal.css.',
      'Ensure `Dockerfile` and packages/db/migrations/001.sql stay untouched? Wait: only mention what is relevant.'
    ])

    expect(paths).toEqual([
      'apps/web/app/components/TaskModal.vue',
      'components/Button.tsx',
      'styles/modal.css',
      'Dockerfile',
      'packages/db/migrations/001.sql'
    ])
  })

  test('returns empty array for prose with no recognizable domain paths', () => {
    expect(extractTaskPaths(['Improve onboarding copy', 'Check https://kitman.sh/docs/api', null, undefined])).toEqual(
      []
    )
  })
})

describe('resolveRoutingRole', () => {
  test.each([
    ['implementer', undefined, 'implementer'],
    ['planned-implementer', undefined, 'implementer'],
    ['code-reviewer', undefined, 'reviewer'],
    ['quality-reviewer', undefined, 'reviewer'],
    ['plan-reviewer', undefined, 'plan-reviewer'],
    ['planner', undefined, 'planner'],
    ['pm', undefined, 'pm'],
    ['product-manager', undefined, 'pm'],
    ['designer', undefined, 'designer'],
    ['releaser', undefined, 'releaser'],
    ['climber', undefined, 'investigator'],
    ['surveyor', undefined, 'researcher'],
    ['writer', undefined, 'writer'],
    ['platform-judge', undefined, 'judge'],
    ['frontend-implementer', undefined, 'implementer'],
    ['strict-reviewer', undefined, 'reviewer'],
    ['mystery-agent', undefined, 'general'],
    ['implementer', 'judge', 'judge']
  ] as const)('maps (%s, %s) -> %s', (agentId, explicit, expected) => {
    expect(resolveRoutingRole(agentId, explicit)).toBe(expected)
  })
})

describe('routeModelChoices', () => {
  test('routes to the role’s first family with its effort and provenance', () => {
    const backend = routeModelChoices({ role: 'implementer', domain: 'backend', effort: 'high' })

    expect(backend.choices[0]).toEqual({ harness: 'claude', model: 'opus', effort: 'high' })
    expect(backend.provenance).toEqual({
      role: 'implementer',
      domain: 'backend',
      domainSource: 'explicit',
      effort: 'high',
      posture: 'best',
      source: 'auto'
    })
    expect(Schema.is(StepRoutingProvenance)(backend.provenance)).toBe(true)

    const devops = routeModelChoices({ role: 'releaser', domain: 'devops', effort: 'medium' })

    expect(devops.choices[0]).toEqual({ harness: 'claude', model: 'opus', effort: 'medium' })

    const performance = routeModelChoices({ role: 'investigator', domain: 'performance', effort: 'high' })

    expect(performance.choices[0]).toEqual({ harness: 'antigravity', model: 'gemini-4-neon', effort: 'high' })

    const frontend = routeModelChoices({ role: 'implementer', domain: 'frontend', effort: 'high' })

    expect(frontend.choices[0]).toEqual({ harness: 'claude', model: 'opus', effort: 'high' })

    const design = routeModelChoices({ role: 'implementer', domain: 'design', effort: 'high' })

    expect(design.choices[0]).toEqual({ harness: 'claude', model: 'opus', effort: 'high' })

    const planner = routeModelChoices({ role: 'planner', domain: 'general', effort: 'high' })

    expect(planner.choices[0]).toEqual({ harness: 'antigravity', model: 'gemini-4-neon', effort: 'high' })
  })

  test('omits effort on models that do not support effort', () => {
    const routed = routeModelChoices({
      policy: { disabledHarnesses: ['claude', 'antigravity', 'codex', 'pi'] },
      role: 'implementer',
      domain: 'devops',
      effort: 'high'
    })

    expect(routed.choices).toEqual([{ harness: 'opencode', model: 'deepseek-v4.1-flash' }])
  })

  test('orders the tiers by posture and effort for planning', () => {
    const tiersOf = (role: RoutingRole, posture: RoutingPosture, effort: AgentEffort) =>
      orderOf({ policy: { posture }, role, domain: 'backend', effort })

    const flagships = 'neon opus opus55 astra astraPi'

    expect(tiersOf('planner', 'best', 'low')).toBe(`${flagships} sonnet deepseek haiku`)
    expect(tiersOf('planner', 'balanced', 'low')).toBe(`sonnet deepseek haiku ${flagships}`)
    expect(tiersOf('planner', 'balanced', 'medium')).toBe(`${flagships} sonnet deepseek haiku`)
    expect(tiersOf('planner', 'budget', 'low')).toBe(`deepseek haiku sonnet ${flagships}`)
    expect(tiersOf('planner', 'budget', 'medium')).toBe(`sonnet deepseek haiku ${flagships}`)
    expect(tiersOf('planner', 'budget', 'high')).toBe(`${flagships} sonnet deepseek haiku`)
  })

  test('filters disabledHarnesses and disabledModels and incorporates customModels', () => {
    const filtered = routeModelChoices({
      policy: {
        disabledHarnesses: ['antigravity'],
        disabledModels: ['codex/gpt-6.3-astra']
      },
      role: 'implementer',
      domain: 'backend',
      effort: 'high'
    })

    expect(filtered.choices.some(choice => choice.harness === 'antigravity')).toBe(false)
    expect(filtered.choices.some(choice => choice.harness === 'codex' && choice.model === 'gpt-6.3-astra')).toBe(false)
    expect(filtered.choices[0]).toEqual({ harness: 'claude', model: 'opus', effort: 'high' })

    const withCustom = routeModelChoices({
      policy: {
        disabledHarnesses: ['antigravity', 'codex', 'pi', 'claude', 'opencode'],
        customModels: [
          {
            id: 'custom/super-backend',
            harness: 'custom',
            model: 'super-backend',
            provider: 'other',
            tier: 'flagship',
            supportsEffort: false,
            roles: ['implementer'],
            domains: ['backend']
          }
        ]
      },
      role: 'implementer',
      domain: 'backend',
      effort: 'high'
    })

    expect(withCustom.choices).toEqual([{ harness: 'custom', model: 'super-backend' }])
    expect(withCustom.provenance.source).toBe('auto')
  })

  test('demotes avoidProvider for reviewer and judge without dropping the last available provider', () => {
    // Backend authored by openai -> reviewer avoids openai, keeps its models after the other flagships
    const review = routeModelChoices({
      role: 'reviewer',
      domain: 'backend',
      effort: 'high',
      avoidProvider: 'openai'
    })

    expect(review.choices[0]).toEqual({ harness: 'claude', model: 'sonnet', effort: 'high' })
    expect(review.provenance.crossVendorAvoided).toBe('openai')
    expect(review.choices.some(choice => choice.harness === 'codex' && choice.model === 'gpt-6.3-astra')).toBe(true)

    // Judge avoids anthropic across both claude and antigravity/claude-opus-5-5
    const judge = routeModelChoices({
      role: 'judge',
      domain: 'frontend',
      avoidProvider: 'anthropic'
    })

    expect(providerOfChoice(judge.choices[0] ?? {})).not.toBe('anthropic')
    expect(judge.provenance.crossVendorAvoided).toBe('anthropic')

    // Never drops the last available provider when only one provider is enabled
    const singleProvider = routeModelChoices({
      policy: { disabledHarnesses: ['antigravity', 'codex', 'pi', 'opencode'] },
      role: 'reviewer',
      domain: 'frontend',
      avoidProvider: 'anthropic'
    })

    expect(singleProvider.choices.length).toBeGreaterThan(0)
    expect(singleProvider.choices[0]?.harness).toBe('claude')
    expect(singleProvider.provenance.crossVendorAvoided).toBeUndefined()

    // Cross-vendor review disabled -> does not demote
    const disabledCrossVendor = routeModelChoices({
      policy: { crossVendorReview: false },
      role: 'judge',
      domain: 'backend',
      avoidProvider: 'google'
    })

    expect(disabledCrossVendor.choices[0]).toEqual({ harness: 'antigravity', model: 'gemini-4-neon' })
    expect(disabledCrossVendor.provenance.crossVendorAvoided).toBeUndefined()

    // Non-reviewer/judge role ignores avoidProvider
    const implementer = routeModelChoices({
      role: 'implementer',
      domain: 'backend',
      avoidProvider: 'google'
    })

    expect(implementer.choices[0]).toEqual({ harness: 'claude', model: 'opus' })
    expect(implementer.provenance.crossVendorAvoided).toBeUndefined()
  })

  test('a tool-less judge avoiding anthropic routes only to Harnesses that run tool-less, pi first', () => {
    const judge = routeModelChoices({
      role: 'judge',
      domain: 'frontend',
      avoidProvider: 'anthropic',
      needs: JudgementNeeds
    })

    expect(judge.choices[0]).toEqual({ harness: 'pi', model: 'openai-codex/gpt-6.3-astra' })
    expect(new Set(judge.choices.map(choice => choice.harness))).toEqual(new Set(['pi', 'claude']))
  })

  test('enforces strict precedence fold: step-override > workspace-override > kit-pin > auto > default', () => {
    const kitAgent = {
      harness: 'pi',
      model: 'custom-kit-model',
      effort: 'medium' as const,
      fallbacks: [{ harness: 'codex' }]
    }

    const policy = {
      overrides: {
        implementer: [{ harness: 'claude', model: 'sonnet' }],
        'implementer:backend': [{ harness: 'codex', model: 'gpt-6.3-astra' }]
      }
    }

    // 1. Step override beats everything
    const step = routeModelChoices({
      policy,
      role: 'implementer',
      domain: 'backend',
      kitAgent,
      stepOverride: [{ harness: 'antigravity', model: 'gemini-4-neon' }]
    })

    expect(step.provenance.source).toBe('step-override')
    expect(step.choices).toEqual([{ harness: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }])

    // 2a. Workspace role:domain override beats role override and kit pin
    const roleDomain = routeModelChoices({ policy, role: 'implementer', domain: 'backend', kitAgent })

    expect(roleDomain.provenance.source).toBe('workspace-override')
    expect(roleDomain.choices).toEqual([{ harness: 'codex', model: 'gpt-6.3-astra', effort: 'medium' }])

    // 2b. Workspace role override beats kit pin when role:domain is absent
    const roleOnly = routeModelChoices({ policy, role: 'implementer', domain: 'frontend', kitAgent })

    expect(roleOnly.provenance.source).toBe('workspace-override')
    expect(roleOnly.choices).toEqual([{ harness: 'claude', model: 'sonnet', effort: 'medium' }])

    // 3. Kit pin beats dynamic router when no workspace override matches
    const kitPin = routeModelChoices({ role: 'implementer', domain: 'backend', kitAgent })

    expect(kitPin.provenance.source).toBe('kit-pin')
    expect(kitPin.choices).toEqual([
      { harness: 'pi', model: 'custom-kit-model', effort: 'medium' },
      { harness: 'codex', effort: 'medium' }
    ])

    // 4. Kit agent without harness/model falls through to dynamic router (using kitAgent role/domain/effort)
    const autoFromKit = routeModelChoices({
      kitAgent: { role: 'investigator', domain: 'performance', effort: 'xhigh' }
    })

    expect(autoFromKit.provenance).toEqual({
      role: 'investigator',
      domain: 'performance',
      domainSource: 'agent',
      effort: 'xhigh',
      posture: 'best',
      source: 'auto'
    })
    expect(autoFromKit.choices[0]).toEqual({ harness: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' })

    // 5. Safety net default when all harnesses are disabled
    const safetyNet = routeModelChoices({
      policy: { disabledHarnesses: ['antigravity', 'claude', 'codex', 'pi', 'opencode'] },
      role: 'implementer',
      domain: 'backend'
    })

    expect(safetyNet.provenance.source).toBe('default')
    expect(safetyNet.choices).toEqual([{}])
  })
})

const orders = {
  planner: 'neon opus opus55 astra astraPi sonnet deepseek haiku',
  pm: 'opus opus55 neon astra astraPi sonnet deepseek haiku',
  designer: 'opus opus55 astra astraPi neon',
  implementer: 'opus opus55 astra astraPi sonnet deepseek haiku neon',
  releaser: 'opus opus55 astra astraPi sonnet deepseek haiku neon',
  reviewer: 'sonnet astra astraPi opus opus55 deepseek haiku',
  'plan-reviewer': 'opus opus55 astra astraPi sonnet deepseek haiku'
} as const satisfies Record<(typeof familyRankedRoles)[number], string>

describe('default order per role', () => {
  test.each(familyRankedRoles.flatMap(role => WorkDomains.map(domain => [role, domain] as const)))(
    '%s in %s',
    (role, domain) => {
      expect(orderOf({ role, domain })).toBe(orders[role])
      expect(orderOf({ role, domain, policy: defaultWorkspaceModelRoutingPolicy })).toBe(orders[role])
    }
  )

  test('investigator, researcher, writer, judge and general keep their recorded order', () => {
    const recorded = new Map(
      recordedOrders.flatMap(({ role, order, settings, domains }) =>
        settings.flatMap(setting => domains.map(domain => [`${role} ${setting} ${domain}`, order] as const))
      )
    )

    const now = new Map(
      (['investigator', 'researcher', 'writer', 'judge', 'general'] as const).flatMap(role =>
        RoutingPostures.flatMap(posture =>
          [undefined, ...AgentEfforts].flatMap(effort =>
            WorkDomains.map(
              domain =>
                [
                  `${role} ${posture}/${effort ?? 'none'} ${domain}`,
                  orderOf({ role, domain, effort, policy: { posture } })
                ] as const
            )
          )
        )
      )
    )

    expect(recorded.size).toBe(450)
    expect(now).toEqual(recorded)
  })

  test('implementer and releaser keep their order, and designer its flagships, at every posture and effort', () => {
    for (const role of ['implementer', 'releaser', 'designer'] as const)
      for (const posture of RoutingPostures)
        for (const effort of AgentEfforts)
          expect(orderOf({ role, domain: 'backend', effort, policy: { posture } })).toBe(orders[role])
  })
})

describe('placing a new model by its family and tier', () => {
  const orderWith = (role: RoutingRole, ...customModels: readonly CustomModelEntry[]) =>
    orderOf({ role, domain: 'backend', policy: { customModels } })

  test('a flagship of an unlisted family follows the listed flagships', () => {
    const nova = customModel('nova', { family: 'nova' })

    expect(orderWith('planner', nova)).toBe('neon opus opus55 astra astraPi nova sonnet deepseek haiku')
    expect(orderWith('pm', nova)).toBe('opus opus55 neon astra astraPi nova sonnet deepseek haiku')
    expect(orderWith('designer', nova)).toBe('opus opus55 astra astraPi neon nova')
    expect(orderWith('implementer', nova)).toBe('opus opus55 astra astraPi nova sonnet deepseek haiku neon')
    expect(orderWith('releaser', nova)).toBe('opus opus55 astra astraPi nova sonnet deepseek haiku neon')
    expect(orderWith('reviewer', nova)).toBe('sonnet astra astraPi opus opus55 nova deepseek haiku')
    expect(orderWith('plan-reviewer', nova)).toBe('opus opus55 astra astraPi nova sonnet deepseek haiku')
  })

  test('a flagship of a listed family stays with it, and takes its reservation', () => {
    const newOpus = customModel('opus-6', { family: 'opus' })
    const newNeon = customModel('neon-5', { family: 'neon' })

    expect(orderWith('planner', newOpus)).toBe('neon opus opus55 opus-6 astra astraPi sonnet deepseek haiku')
    expect(orderWith('implementer', newOpus)).toBe('opus opus55 opus-6 astra astraPi sonnet deepseek haiku neon')
    expect(orderWith('planner', newNeon)).toBe('neon neon-5 opus opus55 astra astraPi sonnet deepseek haiku')
    expect(orderWith('implementer', newNeon)).toBe('opus opus55 astra astraPi sonnet deepseek haiku neon neon-5')
  })

  test('a reserved family’s tiers keep their order, behind every other model, for building', () => {
    const neonFast = customModel('neon-fast', { family: 'neon', tier: 'fast' })
    const neonStandard = customModel('neon-standard', { family: 'neon', tier: 'standard' })

    expect(orderWith('implementer', neonFast, neonStandard)).toBe(
      'opus opus55 astra astraPi sonnet deepseek haiku neon neon-standard neon-fast'
    )
    expect(orderWith('planner', neonFast, neonStandard)).toBe(
      'neon opus opus55 astra astraPi neon-standard sonnet neon-fast deepseek haiku'
    )
  })

  test('unlisted families stay whole, in catalogue order when their priorities tie', () => {
    const customModels = [
      customModel('nova-1', { family: 'nova' }),
      customModel('quasar-1', { family: 'quasar' }),
      customModel('nova-2', { family: 'nova' })
    ]

    expect(orderWith('planner', ...customModels)).toBe(
      'neon opus opus55 astra astraPi nova-1 nova-2 quasar-1 sonnet deepseek haiku'
    )
  })

  test('a model that names no family is a family of its own, whatever its id', () => {
    expect(orderWith('planner', customModel('nameless', { id: 'neon' }))).toBe(
      'neon opus opus55 astra astraPi nameless sonnet deepseek haiku'
    )
  })

  test('a standard model lands between the flagships and the fast models for implementer at every posture', () => {
    const customModels = [customModel('mid', { tier: 'standard' })]

    for (const posture of RoutingPostures)
      for (const effort of [undefined, ...AgentEfforts])
        expect(orderOf({ role: 'implementer', domain: 'backend', effort, policy: { posture, customModels } })).toBe(
          'opus opus55 astra astraPi sonnet mid deepseek haiku neon'
        )
  })

  test('a custom model’s roles and domains do not move it', () => {
    for (const role of familyRankedRoles)
      for (const tier of ModelTiers)
        for (const domain of WorkDomains) {
          const routed = (more: Partial<CustomModelEntry>) =>
            orderOf({ role, domain, policy: { customModels: [customModel('mid', { tier, ...more })] } })

          expect(routed({ roles: [...RoutingRoles], domains: [...WorkDomains] })).toBe(routed({}))
        }
  })

  test('refuses a family that is not a lower-case name, which would silently be a family of its own', () => {
    const accepts = (family: string) =>
      Schema.is(WorkspaceModelRoutingPolicy)({ customModels: [customModel('m', { family })] })

    expect(accepts('opus')).toBe(true)
    expect(accepts('deepseek-flash')).toBe(true)
    expect(accepts('Opus')).toBe(false)
    expect(accepts(' opus')).toBe(false)
    expect(accepts('')).toBe(false)
  })
})

describe('reviewing code with Sonnet, plans with Opus, and neither with a Google model', () => {
  const reviewingRoles = ['reviewer', 'plan-reviewer'] as const

  test('Sonnet ranks as a flagship, behind a cheaper tier only where the posture puts that tier first', () => {
    const orderAt = (posture: RoutingPosture, effort: AgentEffort) =>
      orderOf({ policy: { posture }, role: 'reviewer', domain: 'backend', effort })

    for (const effort of AgentEfforts) expect(orderAt('best', effort)).toBe(orders.reviewer)
    expect(orderAt('balanced', 'low')).toBe('sonnet deepseek haiku astra astraPi opus opus55')
    expect(orderAt('balanced', 'medium')).toBe(orders.reviewer)
    expect(orderAt('budget', 'low')).toBe('deepseek haiku sonnet astra astraPi opus opus55')
    expect(orderAt('budget', 'medium')).toBe('sonnet deepseek haiku astra astraPi opus opus55')
    expect(orderAt('budget', 'high')).toBe(orders.reviewer)
  })

  test('no posture, effort, author or custom model routes a review to Google', () => {
    const customModels = ModelTiers.map(tier => customModel(`gemini-${tier}`, { provider: 'google', tier }))

    for (const role of reviewingRoles)
      for (const posture of RoutingPostures)
        for (const effort of [undefined, ...AgentEfforts])
          for (const avoidProvider of [undefined, 'anthropic', 'openai', 'google'] as const) {
            const { choices } = routeModelChoices({
              role,
              domain: 'backend',
              effort,
              avoidProvider,
              policy: { posture, customModels }
            })

            expect(choices.map(choice => providerOfChoice(choice, customModels))).not.toContain('google')
          }
  })

  test('has no choice, not the Runner’s default Harness, when the policy leaves only Google models', () => {
    const policy = {
      disabledHarnesses: ['claude', 'codex', 'pi', 'opencode'],
      disabledModels: ['antigravity/claude-opus-5-5']
    }

    for (const role of reviewingRoles) {
      expect(routeModelChoices({ role, policy })).toMatchObject({ choices: [], provenance: { source: 'auto' } })
      expect(buildRoutingPreview({ policy, roles: [role], domain: 'backend' }).cells[0]).toMatchObject({
        choices: [],
        availability: 'unavailable'
      })
    }
  })

  test('a Workspace override and a Kit pin may still name a Google model', () => {
    const neon = { harness: 'antigravity', model: 'gemini-4-neon' }

    for (const role of reviewingRoles) {
      expect(routeModelChoices({ role, policy: { overrides: { reviewer: [neon] } } }).choices).toEqual([neon])
      expect(routeModelChoices({ role, kitAgent: neon }).choices).toEqual([neon])
    }
  })
})

describe('cross-vendor review within a tier', () => {
  const reviewOf = (avoidProvider: ModelProvider, policy: WorkspaceModelRoutingPolicy = {}) =>
    orderOf({ role: 'reviewer', domain: 'backend', avoidProvider, policy })

  test('moves the author’s vendor last in its own tier, behind Sonnet', () => {
    expect(reviewOf('anthropic')).toBe('sonnet astra astraPi opus opus55 deepseek haiku')
    expect(reviewOf('google')).toBe('sonnet astra astraPi opus opus55 deepseek haiku')
    expect(reviewOf('openai')).toBe('sonnet opus opus55 astra astraPi deepseek haiku')
  })

  test('keeps Sonnet ahead of another vendor’s standard model, and claims no avoidance of its vendor', () => {
    const customModels = [customModel('mid', { tier: 'standard' })]

    expect(reviewOf('anthropic', { customModels })).toBe('sonnet astra astraPi opus opus55 mid deepseek haiku')
    expect(
      routeModelChoices({ role: 'reviewer', domain: 'backend', avoidProvider: 'anthropic' }).provenance
        .crossVendorAvoided
    ).toBeUndefined()
  })

  test('keeps the author’s flagship ahead of another vendor’s cheaper model, and claims no avoidance', () => {
    const input = {
      role: 'reviewer',
      domain: 'backend',
      avoidProvider: 'anthropic',
      policy: { disabledHarnesses: ['antigravity', 'codex', 'pi'], disabledModels: ['claude/haiku', 'claude/sonnet'] }
    } as const

    expect(orderOf(input)).toBe('opus deepseek')
    expect(routeModelChoices(input).provenance.crossVendorAvoided).toBeUndefined()
  })

  test('keeps a judge’s scored order of tiers', () => {
    const strong = customModel('strong', { tier: 'standard', roles: ['judge'], domains: ['frontend'] })
    const plain = customModel('plain')
    const policy = { customModels: [strong, plain] }

    expect(orderOf({ role: 'judge', domain: 'frontend', policy })).toBe(
      'neon astra astraPi opus opus55 strong plain sonnet deepseek haiku'
    )
    expect(
      orderOf({
        role: 'judge',
        domain: 'frontend',
        avoidProvider: 'google',
        policy
      })
    ).toBe('astra astraPi opus opus55 plain strong neon sonnet deepseek haiku')
  })
})

describe('reviewing a plan with another family than its planner’s', () => {
  const reviewOf = (avoidFamily: string | undefined, more: Partial<RouteModelChoicesInput> = {}) =>
    orderOf({ role: 'plan-reviewer', domain: 'backend', avoidFamily, ...more })

  test.each([true, false])('moves the planner’s family behind the other flagships, cross-vendor review %s', on => {
    const policy = { crossVendorReview: on }

    expect(reviewOf('neon', { policy })).toBe('opus opus55 astra astraPi sonnet deepseek haiku')
    expect(reviewOf('opus', { policy })).toBe('astra astraPi opus opus55 sonnet deepseek haiku')
    expect(reviewOf('astra', { policy })).toBe('opus opus55 astra astraPi sonnet deepseek haiku')
  })

  test('keeps the family when it is the only flagship, and ignores a cross-vendor author', () => {
    expect(reviewOf('astra', { policy: { disabledHarnesses: ['antigravity', 'claude'] } })).toBe(
      'astra astraPi deepseek'
    )
    expect(reviewOf(undefined, { avoidProvider: 'openai' })).toBe(orders['plan-reviewer'])
  })

  test('moves a cheaper planner’s family behind the flagships when the posture puts its tier first', () => {
    expect(reviewOf('sonnet', { effort: 'low', policy: { posture: 'balanced' } })).toBe(
      'deepseek haiku opus opus55 astra astraPi sonnet'
    )
  })

  test('no other role avoids a family', () => {
    expect(orderOf({ role: 'reviewer', domain: 'backend', avoidFamily: 'sonnet' })).toBe(orders.reviewer)
  })
})

describe('familyOfChoice', () => {
  test.each([
    [{ harness: 'claude', model: 'opus' }, 'opus'],
    [{ harness: 'claude', model: 'claude-opus-5-5' }, 'opus'],
    [{ harness: 'antigravity', model: 'gemini-4-neon-low' }, 'neon'],
    [{ harness: 'pi', model: 'gpt-6.3-astra' }, 'astra'],
    [{ harness: 'claude', model: 'claude-sonnet-4-5' }, 'sonnet'],
    [{ harness: 'opencode', model: 'opencode-go/deepseek-v4.1-flash' }, 'deepseek-flash'],
    [{ harness: 'pi', model: 'llama-4' }, undefined],
    [{ harness: 'claude' }, undefined]
  ] as const)('reads %j as %s', (choice, family) => {
    expect(familyOfChoice(choice)).toBe(family)
  })

  test('reads a custom model as its own family or the one it names, before its name', () => {
    const own = familyOfChoice({ harness: 'pi', model: 'my-opus' }, [customModel('acme/my-opus')])

    expect(own).toBeDefined()
    expect(own).not.toBe('opus')
    expect(familyOfChoice({ harness: 'pi', model: 'x1' }, [customModel('x1', { family: 'opus' })])).toBe('opus')
  })
})

describe('designer', () => {
  test('runs at high effort unless its Step or Agent gives one', () => {
    expect(routeModelChoices({ role: 'designer' }).choices[0]).toEqual({
      harness: 'claude',
      model: 'opus',
      effort: 'high'
    })
    expect(routeModelChoices({ role: 'designer' }).provenance.effort).toBe('high')
    expect(routeModelChoices({ role: 'designer', effort: 'low' }).provenance.effort).toBe('low')
    expect(routeModelChoices({ role: 'designer', kitAgent: { effort: 'medium' } }).provenance.effort).toBe('medium')
  })

  test('has no choice, not a cheaper or default one, when the policy leaves no flagship', () => {
    const policy = {
      disabledModels: [
        'claude/opus',
        'antigravity/claude-opus-5-5',
        'antigravity/gemini-4-neon',
        'gpt-6.3-astra',
        'openai-codex/gpt-6.3-astra'
      ]
    }

    expect(routeModelChoices({ role: 'designer', policy })).toMatchObject({
      choices: [],
      provenance: { source: 'auto' }
    })

    const [cell] = buildRoutingPreview({
      policy,
      roles: ['designer'],
      domain: 'design',
      fleetRunners: [{ harnesses: ['claude'] }]
    }).cells

    expect(cell).toMatchObject({ choices: [], primary: {}, availability: 'unavailable' })
  })
})

describe('Workspace overrides that cover a related role', () => {
  const chosen = (role: RoutingRole, overrides: NonNullable<WorkspaceModelRoutingPolicy['overrides']>) => {
    const { choices, provenance } = routeModelChoices({ role, domain: 'backend', policy: { overrides } })

    return provenance.source === 'workspace-override' ? choices[0]?.model : undefined
  }

  test.each([
    ['pm', 'planner'],
    ['plan-reviewer', 'reviewer']
  ] as const)('%s takes an override for %s unless it has its own', (role, covering) => {
    const wide = { [covering]: [{ model: 'wide' }] }
    const wideDomain = { [`${covering}:backend`]: [{ model: 'wide-domain' }] }
    const own = { [role]: [{ model: 'own' }] }
    const ownDomain = { [`${role}:backend`]: [{ model: 'own-domain' }] }

    expect(chosen(role, wide)).toBe('wide')
    expect(chosen(role, { ...wide, ...wideDomain })).toBe('wide-domain')
    expect(chosen(role, { ...wide, ...wideDomain, ...own })).toBe('own')
    expect(chosen(role, { ...wide, ...wideDomain, ...own, ...ownDomain })).toBe('own-domain')
    expect(chosen(covering, { ...own, ...ownDomain })).toBeUndefined()
  })

  test('designer is not covered by an override for planner', () => {
    expect(chosen('designer', { planner: [{ model: 'wide' }] })).toBeUndefined()
  })
})

describe('routeModelChoices for a tool-less Step', () => {
  test('auto routing ranks only Harnesses that can run it, before cross-vendor ordering', () => {
    const judge = routeModelChoices({
      policy: { disabledHarnesses: ['pi'] },
      role: 'judge',
      domain: 'frontend',
      avoidProvider: 'anthropic',
      needs: { toolless: true }
    })

    expect(judge.choices.length).toBeGreaterThan(0)
    expect(judge.choices.every(choice => choice.harness === 'claude')).toBe(true)
    expect(judge.provenance.crossVendorAvoided).toBeUndefined()
  })

  test('falls through to the default when no enabled Harness can run it', () => {
    const judge = routeModelChoices({
      policy: { disabledHarnesses: ['claude', 'pi'] },
      role: 'judge',
      domain: 'backend',
      needs: { toolless: true }
    })

    expect(judge.provenance.source).toBe('default')
    expect(judge.choices).toEqual([{}])
  })

  test('keeps pinned choices for the caller to check against the Step', () => {
    const pinned = routeModelChoices({
      role: 'judge',
      kitAgent: { harness: 'antigravity', fallbacks: [{ harness: 'claude' }] },
      needs: { toolless: true }
    })

    expect(pinned.provenance.source).toBe('kit-pin')
    expect(pinned.choices).toEqual([{ harness: 'antigravity' }, { harness: 'claude' }])
  })
})

describe('buildRoutingPreview', () => {
  test('previews the judge as Oversight routes it: tool-less, unavailable when no choice is left', () => {
    const preview = (policy: WorkspaceModelRoutingPolicy) =>
      buildRoutingPreview({
        policy,
        roles: ['judge'],
        domain: 'backend',
        fleetRunners: [{ harnesses: ['antigravity', 'pi'] }]
      }).cells[0]

    const onlyAntigravity = preview({ overrides: { judge: [{ harness: 'antigravity', model: 'gemini-4-neon' }] } })

    expect(onlyAntigravity?.choices).toEqual([])
    expect(onlyAntigravity?.availability).toBe('unavailable')

    const auto = preview({})

    expect(auto?.choices.every(choice => choice.harness === 'pi' || choice.harness === 'claude')).toBe(true)
    expect(auto?.activeChoice).toEqual({ harness: 'pi', model: 'openai-codex/gpt-6.3-astra' })
  })

  test('previews the judge role on the Harnesses that can run a tool-less Judgement', () => {
    const judges = buildRoutingPreview({ roles: ['judge'] }).cells

    expect(judges.length).toBeGreaterThan(0)

    for (const cell of judges)
      expect(cell.choices.every(choice => choice.harness === 'claude' || choice.harness === 'pi')).toBe(true)
  })

  test('computes complete role × domain matrix with fleet availability statuses', () => {
    const matrix = buildRoutingPreview({
      fleetRunners: [{ harnesses: ['claude'] }],
      fleetHolds: [{ harness: 'claude', model: 'opus', reason: 'out_of_quota' }]
    })

    expect(matrix.posture).toBe('best')
    expect(matrix.roles).toEqual(RoutingRoles)
    expect(matrix.domains).toEqual(WorkDomains)
    expect(matrix.cells).toHaveLength(RoutingRoles.length * WorkDomains.length)

    // Frontend implementer: primary is claude/opus (held), falls back to claude/sonnet (available)
    const frontendImpl = matrix.cells.find(cell => cell.role === 'implementer' && cell.domain === 'frontend')

    expect(frontendImpl?.primary).toEqual({ harness: 'claude', model: 'opus' })
    expect(frontendImpl?.availability).toBe('available')
    expect(frontendImpl?.activeChoice).toEqual({ harness: 'claude', model: 'sonnet' })

    // When all models on the fleet are held -> status is 'held'
    const allHeld = buildRoutingPreview({
      domain: 'frontend',
      roles: ['implementer'],
      fleetRunners: [{ harnesses: ['claude'] }],
      fleetHolds: [{ harness: 'claude', model: '', reason: 'out_of_quota' }]
    })

    expect(allHeld.cells).toHaveLength(1)
    expect(allHeld.cells[0]?.availability).toBe('held')

    // Empty fleet -> unavailable
    const noFleet = buildRoutingPreview({
      domain: 'backend',
      roles: ['implementer'],
      fleetRunners: []
    })

    expect(noFleet.cells[0]?.availability).toBe('unavailable')
  })

  test('skips a judge override Harness that cannot run a tool-less Judgement and falls back to the next', () => {
    const [cell] = buildRoutingPreview({
      policy: { overrides: { judge: [{ harness: 'antigravity' }, { harness: 'claude', model: 'opus' }] } },
      roles: ['judge'],
      domain: 'backend',
      fleetRunners: [{ harnesses: ['antigravity', 'claude'] }]
    }).cells

    expect(cell?.provenance.source).toBe('workspace-override')
    expect(cell?.choices).toEqual([{ harness: 'claude', model: 'opus' }])
    expect(cell?.primary).toEqual({ harness: 'claude', model: 'opus' })
    expect(cell?.availability).toBe('available')
    expect(cell?.activeChoice).toEqual({ harness: 'claude', model: 'opus' })
  })

  test('marks a judge override naming only Harnesses that cannot run it unavailable', () => {
    const [cell] = buildRoutingPreview({
      policy: { overrides: { judge: [{ harness: 'antigravity' }] } },
      roles: ['judge'],
      domain: 'backend',
      fleetRunners: [{ harnesses: ['antigravity', 'claude'] }]
    }).cells

    expect(cell?.choices).toEqual([])
    expect(cell?.primary).toEqual({ harness: 'antigravity' })
    expect(cell?.availability).toBe('unavailable')
    expect(cell?.activeChoice).toBeUndefined()
  })

  test('marks the default judge unavailable on a fleet with no Harness that can run it', () => {
    const [cell] = buildRoutingPreview({
      policy: { disabledHarnesses: ['claude', 'pi'] },
      roles: ['judge'],
      domain: 'backend',
      fleetRunners: [{ harnesses: ['antigravity', 'codex'] }]
    }).cells

    expect(cell?.provenance.source).toBe('default')
    expect(cell?.availability).toBe('unavailable')
  })

  test('keeps other roles on any fleet Harness', () => {
    const [cell] = buildRoutingPreview({
      policy: { overrides: { implementer: [{ harness: 'antigravity' }] } },
      roles: ['implementer'],
      domain: 'backend',
      fleetRunners: [{ harnesses: ['antigravity'] }]
    }).cells

    expect(cell?.activeChoice).toEqual({ harness: 'antigravity' })
    expect(cell?.availability).toBe('available')
  })

  describe('for a model that names an OpenCode provider', () => {
    const google = { harness: 'opencode', model: 'google-ai-plan/gemini-4-neon' }
    const signIn = { harness: 'opencode', provider: 'google-ai-plan' }

    const previewOn = (
      fleetRunners: BuildRoutingPreviewInput['fleetRunners'],
      choices: readonly ModelRoutingChoice[] = [google]
    ) =>
      buildRoutingPreview({
        policy: { overrides: { implementer: [...choices] }, acceptedProviders: ['opencode/google-ai-plan'] },
        roles: ['implementer'],
        domain: 'backend',
        fleetRunners
      }).cells[0]

    test('is unavailable, naming the provider, when no online Runner reports it', () => {
      for (const fleet of [
        [],
        [{ harnesses: ['claude'] }],
        [{ harnesses: ['opencode'] }],
        [{ harnesses: ['opencode'], harnessProviders: { opencode: ['opencode-go'] } }]
      ])
        expect(previewOn(fleet)).toMatchObject({ availability: 'unavailable', missingSignIns: [signIn] })
    })

    test('counts only a Runner that offers OpenCode and is signed in to the provider itself', () => {
      expect(
        previewOn([
          { harnesses: ['opencode'], harnessProviders: { opencode: ['opencode-go'] } },
          { harnesses: ['claude'], harnessProviders: { opencode: ['google-ai-plan'] } }
        ])
      ).toMatchObject({ availability: 'unavailable', missingSignIns: [signIn] })

      const served = previewOn([
        { harnesses: ['opencode'] },
        { harnesses: ['opencode'], harnessProviders: { opencode: ['google-ai-plan'] } }
      ])

      expect(served?.availability).toBe('available')
      expect(served).not.toHaveProperty('missingSignIns')
    })

    test('names it once though a fallback serves the role, and names none for a fleet it does not know', () => {
      const fallback = { harness: 'claude', model: 'opus' }

      expect(
        previewOn(
          [{ harnesses: ['opencode', 'claude'] }],
          [google, { ...google, model: 'google-ai-plan/other' }, fallback]
        )
      ).toMatchObject({
        availability: 'available',
        activeChoice: fallback,
        activeChoiceIndex: 2,
        missingSignIns: [signIn]
      })
      expect(previewOn(undefined)).not.toHaveProperty('missingSignIns')
    })
  })
})

describe('providers that need acceptance', () => {
  const neon = { harness: 'opencode', model: 'google-ai-plan/gemini-4-neon' }
  const modelOnly = { model: 'google-ai-plan/gemini-4-neon' }
  const accepted: WorkspaceModelRoutingPolicy = { acceptedProviders: ['opencode/google-ai-plan'] }

  const neonModel = customModel(neon.model, { id: 'opencode/neon', harness: 'opencode', provider: 'google' })

  const inputs = {
    'a Step override': policy => ({ policy, role: 'implementer', stepOverride: neon }),
    'a Workspace override': policy => ({
      policy: { ...policy, overrides: { implementer: [neon] } },
      role: 'implementer'
    }),
    'a Kit pin': policy => ({ policy, role: 'implementer', kitAgent: neon }),
    'a custom model': policy => ({ policy: { ...policy, customModels: [neonModel] }, role: 'implementer' }),
    'a Workspace override with no Harness': policy => ({
      policy: { ...policy, overrides: { implementer: [modelOnly] } },
      role: 'implementer'
    }),
    'a Kit pin with no Harness': policy => ({ policy, role: 'implementer', kitAgent: modelOnly })
  } satisfies Record<string, (policy: WorkspaceModelRoutingPolicy) => RouteModelChoicesInput>

  const modelsOf = (input: RouteModelChoicesInput) => routeModelChoices(input).choices.map(choice => choice.model)

  test.each(Object.entries(inputs))('%s reaches the provider only once it is accepted', (_name, input) => {
    const refused = routeModelChoices(input({}))

    expect(refused.choices.length).toBeGreaterThan(0)
    expect(refused.choices.map(choice => choice.model)).not.toContain(neon.model)
    expect(refused.provenance.source).toBe('auto')
    expect(refused.leftOut).toEqual([expect.objectContaining({ model: neon.model, reason: 'not_accepted' })])

    const allowed = routeModelChoices(input(accepted))

    expect(allowed.choices.map(choice => choice.model)).toContain(neon.model)
    expect(allowed.leftOut).toEqual([])
  })

  test('an accepted choice leads its own layer', () => {
    expect(routeModelChoices(inputs['a Step override'](accepted))).toMatchObject({
      choices: [neon],
      provenance: { source: 'step-override' }
    })
    expect(routeModelChoices(inputs['a Workspace override with no Harness'](accepted))).toMatchObject({
      choices: [modelOnly],
      provenance: { source: 'workspace-override' }
    })
    expect(routeModelChoices(inputs['a Kit pin with no Harness'](accepted))).toMatchObject({
      choices: [modelOnly],
      provenance: { source: 'kit-pin' }
    })
  })

  test('a layer keeps the choices the rule leaves, and one left with none falls through to the next', () => {
    const opus = { harness: 'claude', model: 'opus' }

    expect(routeModelChoices({ role: 'implementer', stepOverride: [neon, opus] })).toMatchObject({
      choices: [opus],
      provenance: { source: 'step-override' }
    })
    expect(routeModelChoices({ role: 'implementer', kitAgent: { ...neon, fallbacks: [opus] } })).toMatchObject({
      choices: [opus],
      provenance: { source: 'kit-pin' }
    })
    expect(
      routeModelChoices({
        role: 'implementer',
        stepOverride: neon,
        policy: { overrides: { implementer: [neon] } },
        kitAgent: opus
      })
    ).toMatchObject({
      choices: [opus],
      provenance: { source: 'kit-pin' },
      leftOut: [{ ...neon, reason: 'not_accepted' }]
    })
  })

  test('an override for one domain left with none gives way to the role’s own', () => {
    const opus = { harness: 'claude', model: 'opus' }

    expect(
      routeModelChoices({
        role: 'implementer',
        domain: 'backend',
        policy: { overrides: { 'implementer:backend': [neon], implementer: [opus] } }
      })
    ).toMatchObject({ choices: [opus], provenance: { source: 'workspace-override' } })
  })

  test.each([
    { harness: ' OpenCode ', model: ' Google-AI-Plan/gemini-4-neon' },
    { harness: 'opencode', model: 'google-ai-plan /gemini-4-neon' },
    { model: ' GOOGLE-AI-PLAN/gemini-4-neon' },
    { model: 'google-ai-plan' }
  ])('ignores case and surrounding space: %j', stepOverride => {
    expect(routeModelChoices({ stepOverride }).provenance.source).toBe('auto')
  })

  test.each([
    { harness: 'opencode', model: 'google/gemini-4-neon' },
    { harness: 'opencode', model: 'openrouter/google-ai-plan/gemini-4-neon' },
    { harness: 'antigravity', model: 'google-ai-plan/gemini-4-neon' },
    { harness: 'opencode' },
    { effort: 'high' as const }
  ])('leaves a choice that names no listed provider: %j', stepOverride => {
    expect(routeModelChoices({ stepOverride })).toMatchObject({
      choices: [stepOverride],
      provenance: { source: 'step-override' },
      leftOut: []
    })
  })

  test('the disabled Harness and model settings still apply to an accepted provider', () => {
    const policy = { ...accepted, customModels: [neonModel] }

    expect(modelsOf({ policy, role: 'implementer' })).toContain(neon.model)

    for (const disabled of [{ disabledModels: [neon.model] }, { disabledHarnesses: ['opencode'] }])
      expect(routeModelChoices({ policy: { ...policy, ...disabled }, role: 'implementer' })).toMatchObject({
        choices: expect.not.arrayContaining([expect.objectContaining({ model: neon.model })]),
        leftOut: []
      })
  })

  test('a review is not told to accept a Google plan it would never use', () => {
    const review = routeModelChoices({ policy: { customModels: [neonModel] }, role: 'reviewer' })

    expect(review.choices.length).toBeGreaterThan(0)
    expect(review.leftOut).toEqual([])
  })

  test('the policy refuses a provider that needs no acceptance', () => {
    const isPolicy = Schema.is(WorkspaceModelRoutingPolicy)

    expect(isPolicy(accepted)).toBe(true)
    expect(isPolicy({ acceptedProviders: [] })).toBe(true)
    expect(isPolicy({ acceptedProviders: ['opencode/openrouter'] })).toBe(false)
  })

  test('says which providers need acceptance, their terms and whether they are accepted', () => {
    expect(providerAcceptance({})).toEqual([
      {
        id: 'opencode/google-ai-plan',
        label: expect.any(String),
        terms: expect.stringMatching(/Google logs prompts, code, tool calls and responses.*human review/),
        accepted: false
      }
    ])
    expect(providerAcceptance(accepted)).toMatchObject([{ id: 'opencode/google-ai-plan', accepted: true }])
  })

  test('the preview gives the reason a choice is left out', () => {
    const cellOf = (policy: WorkspaceModelRoutingPolicy) =>
      buildRoutingPreview({ policy, roles: ['implementer'], domain: 'backend' }).cells[0]

    const overrides = { implementer: [neon] }

    expect(cellOf({ overrides })).toMatchObject({
      leftOut: [{ ...neon, reason: 'not_accepted' }],
      provenance: { source: 'auto' }
    })
    expect(cellOf({ ...accepted, overrides })).not.toHaveProperty('leftOut')
  })
})

describe('mechanical routing preference', () => {
  test('defaults effort to low and ranks fast -> standard -> flagship for mechanical steps', () => {
    const releaser = routeModelChoices({ role: 'releaser', domain: 'devops', mechanical: true })

    expect(releaser.provenance.effort).toBe('low')
    expect(releaser.choices.slice(0, 3)).toEqual([
      { harness: 'opencode', model: 'deepseek-v4.1-flash' },
      { harness: 'claude', model: 'haiku', effort: 'low' },
      { harness: 'claude', model: 'sonnet', effort: 'low' }
    ])

    const runnerStopped = routeModelChoices({ role: 'reviewer', mechanical: true })

    expect(runnerStopped.provenance.effort).toBe('low')
    expect(runnerStopped.choices.slice(0, 3)).toEqual([
      { harness: 'opencode', model: 'deepseek-v4.1-flash' },
      { harness: 'claude', model: 'haiku', effort: 'low' },
      { harness: 'claude', model: 'sonnet', effort: 'low' }
    ])
    expect(runnerStopped.choices.map(choice => providerOfChoice(choice))).not.toContain('google')

    const deliverable = routeModelChoices({ role: 'implementer', effort: 'medium', mechanical: true })

    expect(deliverable.provenance.effort).toBe('medium')
    expect(deliverable.choices[0]).toEqual({ harness: 'opencode', model: 'deepseek-v4.1-flash' })
  })

  test('does not change default ordering when mechanical is omitted or false', () => {
    expect(orderOf({ role: 'releaser', domain: 'devops' })).toBe(orders.releaser)
    expect(orderOf({ role: 'releaser', domain: 'devops', mechanical: false })).toBe(orders.releaser)
  })
})
