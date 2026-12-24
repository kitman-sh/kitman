import { describe, expect, test } from 'vitest'
import * as Schema from 'effect/Schema'
import {
  buildRoutingPreview,
  CatalogModel,
  CuratedModelCatalogue,
  defaultWorkspaceModelRoutingPolicy,
  extractTaskPaths,
  inferWorkDomain,
  providerOfChoice,
  resolveRoutingRole,
  routeModelChoices,
  RoutingRoles,
  StepRoutingProvenance,
  WorkDomains,
  WorkspaceModelRoutingPolicy,
  type CustomModelEntry
} from './model-routing'
import { JudgementNeeds } from './runner-eligibility'
import { RunnerSettingsUpdate } from './runner'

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
    ['plan-reviewer', undefined, 'reviewer'],
    ['planner', undefined, 'planner'],
    ['pm', undefined, 'planner'],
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
  test('routes domain-matched flagships under default best posture', () => {
    const backend = routeModelChoices({ role: 'implementer', domain: 'backend', effort: 'high' })

    expect(backend.choices[0]).toEqual({ harness: 'antigravity', model: 'gemini-4-neon', effort: 'high' })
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

    expect(devops.choices[0]).toEqual({ harness: 'antigravity', model: 'gemini-4-neon', effort: 'medium' })

    const performance = routeModelChoices({ role: 'investigator', domain: 'performance', effort: 'high' })

    expect(performance.choices[0]).toEqual({ harness: 'antigravity', model: 'gemini-4-neon', effort: 'high' })

    const frontend = routeModelChoices({ role: 'implementer', domain: 'frontend', effort: 'high' })

    expect(frontend.choices[0]).toEqual({ harness: 'claude', model: 'opus', effort: 'high' })

    const design = routeModelChoices({ role: 'implementer', domain: 'design', effort: 'high' })

    expect(design.choices[0]).toEqual({ harness: 'claude', model: 'opus', effort: 'high' })

    const planner = routeModelChoices({ role: 'planner', domain: 'general', effort: 'high' })

    expect(planner.choices[0]).toEqual({ harness: 'claude', model: 'opus', effort: 'high' })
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

  test('honors best, balanced, and budget postures across effort levels', () => {
    // Best keeps flagship even for low effort
    expect(
      routeModelChoices({
        policy: { posture: 'best' },
        role: 'implementer',
        domain: 'frontend',
        effort: 'low'
      }).choices[0]
    ).toEqual({ harness: 'claude', model: 'opus', effort: 'low' })

    // Balanced uses standard/fast for low effort, flagship for medium+
    expect(
      routeModelChoices({
        policy: { posture: 'balanced' },
        role: 'implementer',
        domain: 'frontend',
        effort: 'low'
      }).choices[0]
    ).toEqual({ harness: 'claude', model: 'sonnet', effort: 'low' })
    expect(
      routeModelChoices({
        policy: { posture: 'balanced' },
        role: 'implementer',
        domain: 'frontend',
        effort: 'medium'
      }).choices[0]
    ).toEqual({ harness: 'claude', model: 'opus', effort: 'medium' })

    // Budget uses fast for low effort (backend -> deepseek), standard for medium, flagship for high/xhigh
    expect(
      routeModelChoices({
        policy: { posture: 'budget' },
        role: 'implementer',
        domain: 'backend',
        effort: 'low'
      }).choices[0]
    ).toEqual({ harness: 'opencode', model: 'deepseek-v4.1-flash' })
    expect(
      routeModelChoices({
        policy: { posture: 'budget' },
        role: 'implementer',
        domain: 'frontend',
        effort: 'medium'
      }).choices[0]
    ).toEqual({ harness: 'claude', model: 'sonnet', effort: 'medium' })
    expect(
      routeModelChoices({
        policy: { posture: 'budget' },
        role: 'implementer',
        domain: 'frontend',
        effort: 'high'
      }).choices[0]
    ).toEqual({ harness: 'claude', model: 'opus', effort: 'high' })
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
    expect(filtered.choices[0]).toEqual({
      harness: 'pi',
      model: 'openai-codex/gpt-6.3-astra',
      effort: 'high'
    })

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
    // Backend authored by google -> reviewer avoids google, picks openai (codex) first, keeps google after
    const review = routeModelChoices({
      role: 'reviewer',
      domain: 'backend',
      effort: 'high',
      avoidProvider: 'google'
    })

    expect(review.choices[0]).toEqual({ harness: 'codex', model: 'gpt-6.3-astra', effort: 'high' })
    expect(review.provenance.crossVendorAvoided).toBe('google')
    expect(review.choices.some(choice => choice.harness === 'antigravity' && choice.model === 'gemini-4-neon')).toBe(
      true
    )
    const firstGoogleIdx = review.choices.findIndex(choice => providerOfChoice(choice) === 'google')
    const lastNonGoogleIdx = review.choices.findLastIndex(choice => providerOfChoice(choice) !== 'google')

    expect(firstGoogleIdx).toBeGreaterThan(lastNonGoogleIdx)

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
      role: 'reviewer',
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

    expect(implementer.choices[0]).toEqual({ harness: 'antigravity', model: 'gemini-4-neon' })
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
        fleetHarnesses: ['antigravity', 'pi']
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
      fleetHarnesses: ['claude'],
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
      fleetHarnesses: ['claude'],
      fleetHolds: [{ harness: 'claude', model: '', reason: 'out_of_quota' }]
    })

    expect(allHeld.cells).toHaveLength(1)
    expect(allHeld.cells[0]?.availability).toBe('held')

    // Empty fleet -> unavailable
    const noFleet = buildRoutingPreview({
      domain: 'backend',
      roles: ['implementer'],
      fleetHarnesses: []
    })

    expect(noFleet.cells[0]?.availability).toBe('unavailable')
  })

  test('skips a judge override Harness that cannot run a tool-less Judgement and falls back to the next', () => {
    const [cell] = buildRoutingPreview({
      policy: { overrides: { judge: [{ harness: 'antigravity' }, { harness: 'claude', model: 'opus' }] } },
      roles: ['judge'],
      domain: 'backend',
      fleetHarnesses: ['antigravity', 'claude']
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
      fleetHarnesses: ['antigravity', 'claude']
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
      fleetHarnesses: ['antigravity', 'codex']
    }).cells

    expect(cell?.provenance.source).toBe('default')
    expect(cell?.availability).toBe('unavailable')
  })

  test('keeps other roles on any fleet Harness', () => {
    const [cell] = buildRoutingPreview({
      policy: { overrides: { implementer: [{ harness: 'antigravity' }] } },
      roles: ['implementer'],
      domain: 'backend',
      fleetHarnesses: ['antigravity']
    }).cells

    expect(cell?.activeChoice).toEqual({ harness: 'antigravity' })
    expect(cell?.availability).toBe('available')
  })
})
