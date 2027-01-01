import {
  claimCapabilities,
  ClassifierNeeds,
  defaultWorkspaceModelRoutingPolicy,
  JudgementNeeds,
  type ResolvedAgent,
  type RunnerCapabilities,
  type RunnerHarnessHold,
  type WorkspaceModelRoutingPolicy
} from '@kitman/core'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import type { ProgramStepLaunch } from '@kitman/db'
import * as Effect from 'effect/Effect'
import { describe, expect, test } from 'vitest'
import { platformJudge } from '../judge-agent'
import type { OnlineRunner, Reach } from '../runner-fit'
import { workspaceModelRouting } from '../workspace-preferences'
import {
  canClaimAttemptAtFleetBest,
  collectChangedPaths,
  detectAuthoringProvider,
  NoHarnessForStepError,
  resolveStepRouting,
  routedThatCanRun,
  type PriorStepAttempt
} from './model-routing'
import { stepNeeds } from './quota-wait'

const baseLaunch = (more: Partial<ProgramStepLaunch> = {}): ProgramStepLaunch => ({
  role: 'implementer',
  agentId: 'implementer',
  prompt: 'Do the work',
  outputSchema: {},
  ...more
})

const priorAttempt = (more: Partial<PriorStepAttempt> = {}): PriorStepAttempt => ({
  id: 'att-1',
  runId: 'run-1',
  status: 'completed',
  checkout: 'write',
  deferredName: 'step/implement',
  launchJson: baseLaunch({ harness: 'claude', model: 'opus' }),
  ...more
})

const capabilities = (more: Partial<RunnerCapabilities> = {}): RunnerCapabilities => ({
  harnesses: ['claude'],
  configWriters: [],
  sandboxBackends: ['host'],
  deliveryTools: [],
  bun: { available: true },
  secretProviderTypes: [],
  ...more
})

const workspaceReach: Reach = { teams: 'every', teamless: 'any', ownRunsOnly: false }

const onlineRunner = (
  id: string,
  more: {
    readonly capabilities?: Partial<RunnerCapabilities>
    readonly preferredHarness?: string | null
    readonly disabledHarnesses?: readonly string[]
    readonly disabledModels?: readonly string[]
    readonly takesWork?: boolean
    readonly reach?: Reach
  } = {}
): OnlineRunner => ({
  id,
  workspaceId: 'ws-1',
  name: id,
  capabilities: claimCapabilities(
    capabilities(more.capabilities),
    more.preferredHarness ?? null,
    more.disabledHarnesses
  ),
  ...(more.disabledHarnesses === undefined ? undefined : { disabledHarnesses: more.disabledHarnesses }),
  ...(more.disabledModels === undefined ? undefined : { disabledModels: more.disabledModels }),
  reach: more.reach ?? workspaceReach,
  takesWork: more.takesWork ?? true,
  takesCompute: true,
  takesNamedDeploys: true
})

describe('dynamic step routing and domain inference', () => {
  test('routes backend vs frontend vs devops steps from prior changedPaths and records provenance', () => {
    const reviewer: ResolvedAgent = { id: 'reviewer', role: 'reviewer', effort: 'medium' }

    const frontendResult = resolveStepRouting({
      policy: defaultWorkspaceModelRoutingPolicy,
      agent: reviewer,
      runId: 'run-1',
      priorAttempts: [
        priorAttempt({
          launchJson: baseLaunch({
            harness: 'codex',
            model: 'gpt-6.3-astra',
            changedPaths: ['apps/web/src/components/Button.vue', 'apps/web/src/pages/index.vue']
          })
        })
      ]
    })

    expect(frontendResult.provenance).toMatchObject({
      role: 'reviewer',
      domain: 'frontend',
      domainSource: 'paths',
      posture: 'best',
      source: 'auto',
      crossVendorAvoided: 'openai'
    })
    expect(frontendResult.choices.slice(0, 2)).toMatchObject([{ model: 'sonnet' }, { model: 'opus' }])

    const backendResult = resolveStepRouting({
      policy: defaultWorkspaceModelRoutingPolicy,
      agent: { id: 'implementer', role: 'implementer', effort: 'high' },
      runId: 'run-1',
      priorAttempts: [
        priorAttempt({
          launchJson: baseLaunch({
            changedPaths: ['apps/api/src/routes/users.ts', 'packages/db/src/schema/users.ts']
          })
        })
      ]
    })

    expect(backendResult.provenance).toMatchObject({
      role: 'implementer',
      domain: 'backend',
      domainSource: 'paths',
      source: 'auto'
    })
    expect(backendResult.choices[0]).toMatchObject({ harness: 'claude', model: 'opus', effort: 'high' })

    const devopsResult = resolveStepRouting({
      policy: defaultWorkspaceModelRoutingPolicy,
      agent: { id: 'implementer', role: 'implementer' },
      runId: 'run-1',
      priorAttempts: [
        priorAttempt({
          launchJson: baseLaunch({
            changedPaths: ['deploy/terraform/main.tf', '.github/workflows/ci.yml']
          })
        })
      ]
    })

    expect(devopsResult.provenance).toMatchObject({
      role: 'implementer',
      domain: 'devops',
      domainSource: 'paths'
    })
    expect(devopsResult.choices[0]).toMatchObject({ harness: 'claude', model: 'opus' })
  })

  test('collects changedPaths from the current Run first and falls back to parent/continued Runs', () => {
    const parent = priorAttempt({
      id: 'att-parent',
      runId: 'run-parent',
      launchJson: baseLaunch({ changedPaths: ['deploy/k8s/app.yaml'] })
    })

    const own = priorAttempt({
      id: 'att-own',
      runId: 'run-child',
      launchJson: baseLaunch({ changedPaths: ['apps/web/App.vue'] })
    })

    expect(collectChangedPaths([parent], 'run-child')).toEqual(['deploy/k8s/app.yaml'])
    expect(collectChangedPaths([own, parent], 'run-child')).toEqual(['apps/web/App.vue'])
  })

  test('respects domain precedence: explicit > agent > paths > repo > default', () => {
    const paths = [priorAttempt({ launchJson: baseLaunch({ changedPaths: ['apps/api/src/index.ts'] }) })]

    const explicit = resolveStepRouting({
      policy: defaultWorkspaceModelRoutingPolicy,
      agent: { id: 'implementer', role: 'implementer', domain: 'devops' },
      explicitDomain: 'design',
      runId: 'run-1',
      priorAttempts: paths,
      repo: { name: 'infra', pathPrefix: 'deploy/terraform' }
    })

    expect(explicit.provenance.domain).toBe('design')
    expect(explicit.provenance.domainSource).toBe('explicit')

    const fromRepo = resolveStepRouting({
      policy: defaultWorkspaceModelRoutingPolicy,
      agent: { id: 'implementer', role: 'implementer' },
      runId: 'run-1',
      priorAttempts: [],
      repo: { name: 'monorepo', pathPrefix: 'apps/web' }
    })

    expect(fromRepo.provenance.domain).toBe('frontend')
    expect(fromRepo.provenance.domainSource).toBe('repo')
  })

  test('routes Step 1 from Task domain, Task labels, and Task text paths without prior changedPaths', () => {
    // Task explicit domain routes immediately on Step 1
    const fromTaskDomain = resolveStepRouting({
      policy: defaultWorkspaceModelRoutingPolicy,
      agent: { id: 'implementer', role: 'implementer' },
      task: {
        domain: 'backend',
        title: 'Add routing column',
        labels: ['frontend']
      },
      runId: 'run-1',
      priorAttempts: []
    })

    expect(fromTaskDomain.provenance).toMatchObject({
      domain: 'backend',
      domainSource: 'explicit'
    })
    expect(fromTaskDomain.choices[0]).toMatchObject({ harness: 'claude', model: 'opus' })

    // Step explicitDomain overrides task.domain
    const stepOverridesTask = resolveStepRouting({
      policy: defaultWorkspaceModelRoutingPolicy,
      agent: { id: 'implementer', role: 'implementer' },
      explicitDomain: 'frontend',
      task: { domain: 'backend' },
      runId: 'run-1',
      priorAttempts: []
    })

    expect(stepOverridesTask.provenance).toMatchObject({
      domain: 'frontend',
      domainSource: 'explicit'
    })

    // Existing Task without domain infers from labels
    const fromTaskLabels = resolveStepRouting({
      policy: defaultWorkspaceModelRoutingPolicy,
      agent: { id: 'implementer', role: 'implementer' },
      task: {
        domain: null,
        title: 'Fix button alignment',
        labels: ['p1', 'frontend']
      },
      runId: 'run-1',
      priorAttempts: []
    })

    expect(fromTaskLabels.provenance).toMatchObject({
      domain: 'frontend',
      domainSource: 'task-label'
    })

    // Existing Task without domain or domain labels infers from paths mentioned in title/description/criteria
    const fromTaskPaths = resolveStepRouting({
      policy: defaultWorkspaceModelRoutingPolicy,
      agent: { id: 'implementer', role: 'implementer' },
      task: {
        domain: null,
        title: 'Update migration in packages/db/src/schema/kitman.ts',
        description: 'Expose field in apps/api/src/routes/tasks.ts',
        acceptanceCriteria: ['Add SQL migration under packages/db/migrations/001.sql'],
        labels: ['bug']
      },
      runId: 'run-1',
      priorAttempts: []
    })

    expect(fromTaskPaths.provenance).toMatchObject({
      domain: 'backend',
      domainSource: 'task-paths'
    })
  })

  test('applies workspace policy posture, disabled harnesses, and role overrides', () => {
    const lowEffort = resolveStepRouting({
      policy: { ...defaultWorkspaceModelRoutingPolicy, posture: 'balanced' },
      agent: { id: 'planner', role: 'planner', effort: 'low' },
      runId: 'run-1',
      priorAttempts: []
    })

    expect(lowEffort.choices[0]).toMatchObject({ harness: 'claude', model: 'sonnet', effort: 'low' })
    expect(lowEffort.provenance.posture).toBe('balanced')

    const overridden = resolveStepRouting({
      policy: {
        ...defaultWorkspaceModelRoutingPolicy,
        overrides: { 'implementer:backend': [{ harness: 'codex', model: 'gpt-6.3-astra' }] }
      },
      agent: { id: 'implementer', role: 'implementer', effort: 'high' },
      explicitDomain: 'backend',
      runId: 'run-1',
      priorAttempts: []
    })

    expect(overridden.provenance.source).toBe('workspace-override')
    expect(overridden.choices).toEqual([{ harness: 'codex', model: 'gpt-6.3-astra', effort: 'high' }])
  })
})

describe('cross-vendor authoring provider detection', () => {
  test('prefers write/implementer attempts, ignores reviewer/judge/sync attempts, and uses ranModel when present', () => {
    const attempts: readonly PriorStepAttempt[] = [
      priorAttempt({
        id: 'att-sync',
        deferredName: 'sync/base',
        launchJson: baseLaunch({ role: 'implementer', harness: 'codex', model: 'gpt-6.3-astra' })
      }),
      priorAttempt({
        id: 'att-review',
        checkout: 'read',
        deferredName: 'step/review',
        launchJson: baseLaunch({ role: 'reviewer', agentId: 'reviewer', harness: 'codex', model: 'gpt-6.3-astra' })
      }),
      priorAttempt({
        id: 'att-impl',
        checkout: 'write',
        deferredName: 'step/implement',
        launchJson: baseLaunch({
          role: 'implementer',
          agentId: 'implementer',
          harness: 'antigravity',
          model: 'gemini-4-neon',
          ranModel: 'claude-opus-5-5'
        })
      })
    ]

    expect(detectAuthoringProvider(attempts, 'run-1')).toBe('anthropic')
  })

  test('platformJudge declares role judge without hardcoded fallbacks and routes cross-vendor dynamically', () => {
    expect(platformJudge.role).toBe('judge')
    expect(platformJudge.fallbacks).toBeUndefined()

    const afterClaude = resolveStepRouting({
      policy: defaultWorkspaceModelRoutingPolicy,
      agent: platformJudge,
      agentId: 'judge',
      role: 'judge',
      runId: 'run-1',
      priorAttempts: [
        priorAttempt({
          launchJson: baseLaunch({
            harness: 'claude',
            model: 'opus',
            changedPaths: ['apps/web/src/components/Card.vue']
          })
        })
      ]
    })

    expect(afterClaude.provenance).toMatchObject({
      role: 'judge',
      domain: 'frontend',
      domainSource: 'paths',
      source: 'auto',
      crossVendorAvoided: 'anthropic'
    })
    expect(afterClaude.choices[0]?.harness).not.toBe('claude')

    const afterGoogle = resolveStepRouting({
      policy: defaultWorkspaceModelRoutingPolicy,
      agent: platformJudge,
      agentId: 'judge',
      role: 'judge',
      runId: 'run-1',
      priorAttempts: [
        priorAttempt({
          launchJson: baseLaunch({
            harness: 'antigravity',
            model: 'gemini-4-neon',
            changedPaths: ['apps/api/src/server.ts']
          })
        })
      ]
    })

    expect(afterGoogle.provenance).toMatchObject({
      role: 'judge',
      domain: 'backend',
      crossVendorAvoided: 'google'
    })
    expect(afterGoogle.choices[0]).toMatchObject({ harness: 'codex', model: 'gpt-6.3-astra' })

    const crossVendorOff = resolveStepRouting({
      policy: { ...defaultWorkspaceModelRoutingPolicy, crossVendorReview: false },
      agent: platformJudge,
      agentId: 'judge',
      role: 'judge',
      runId: 'run-1',
      priorAttempts: [
        priorAttempt({
          launchJson: baseLaunch({
            harness: 'antigravity',
            model: 'gemini-4-neon',
            changedPaths: ['apps/api/src/server.ts']
          })
        })
      ]
    })

    expect(crossVendorOff.provenance.crossVendorAvoided).toBeUndefined()
    expect(crossVendorOff.choices[0]).toMatchObject({ harness: 'antigravity', model: 'gemini-4-neon' })
  })

  test('routes a tool-less judge after a Gemini author to no Harness that cannot run it tool-less', () => {
    const judge = resolveStepRouting({
      policy: defaultWorkspaceModelRoutingPolicy,
      agent: platformJudge,
      agentId: 'judge',
      role: 'judge',
      needs: JudgementNeeds,
      runId: 'run-1',
      priorAttempts: [
        priorAttempt({
          launchJson: baseLaunch({
            harness: 'antigravity',
            model: 'gemini-4-neon',
            changedPaths: ['apps/api/src/server.ts']
          })
        })
      ]
    })

    expect(judge.choices[0]).toMatchObject({ harness: 'pi', model: 'openai-codex/gpt-6.3-astra' })
    expect(judge.choices.filter(choice => choice.harness !== 'claude' && choice.harness !== 'pi')).toEqual([])
  })
})

describe('reviewing a plan', () => {
  const planReviewer: ResolvedAgent = { id: 'plan-reviewer', role: 'plan-reviewer', effort: 'high' }

  const planned = (launch: Partial<ProgramStepLaunch>, more: Partial<PriorStepAttempt> = {}) =>
    priorAttempt({
      id: 'att-plan',
      checkout: 'read',
      deferredName: 'agent_work/plan',
      launchJson: baseLaunch({ role: 'planner', agentId: 'planner', ...launch }),
      ...more
    })

  const reviewers = (priorAttempts: readonly PriorStepAttempt[], policy: WorkspaceModelRoutingPolicy = {}) =>
    resolveStepRouting({ policy, agent: planReviewer, runId: 'run-1', priorAttempts }).choices.map(
      ({ harness, model }) => `${harness}/${model}`
    )

  const opus = ['claude/opus', 'antigravity/claude-opus-5-5']
  const astra = ['codex/gpt-6.3-astra', 'pi/openai-codex/gpt-6.3-astra']

  test.each([true, false])(
    'puts another family first than the plan’s, with cross-vendor review %s',
    crossVendorReview => {
      const policy = { crossVendorReview }

      const flagshipsAfter = (launch: Partial<ProgramStepLaunch>) => reviewers([planned(launch)], policy).slice(0, 4)

      expect(flagshipsAfter({ harness: 'antigravity', model: 'gemini-4-neon' })).toEqual([...opus, ...astra])
      expect(flagshipsAfter({ harness: 'claude', model: 'opus' })).toEqual([...astra, ...opus])
      expect(flagshipsAfter({ harness: 'codex', model: 'gpt-6.3-astra' })).toEqual([...opus, ...astra])
    }
  )

  test('reads the family the planner ran, and what it launched on when that names none', () => {
    const launched = { harness: 'antigravity', model: 'gemini-4-neon' }

    expect(reviewers([planned({ ...launched, ranModel: 'claude-opus-5-5' })])[0]).toBe('codex/gpt-6.3-astra')
    expect(reviewers([planned({ harness: 'claude', model: 'opus', ranModel: 'unnamed' })])[0]).toBe(
      'codex/gpt-6.3-astra'
    )
  })

  test('follows the Run’s latest completed planner Step only', () => {
    const byAstra = { harness: 'codex', model: 'gpt-6.3-astra' }
    const byOpus = { harness: 'claude', model: 'opus' }

    expect(reviewers([planned(byOpus), planned(byAstra)]).slice(0, 4)).toEqual([...astra, ...opus])
    expect(reviewers([planned(byOpus, { status: 'failed' }), planned(byAstra)])[0]).toBe('claude/opus')
    expect(reviewers([planned(byOpus, { deferredName: 'sync/base' })])[0]).toBe('claude/opus')
    expect(reviewers([planned(byOpus, { runId: 'run-parent' })])[0]).toBe('claude/opus')
    expect(reviewers([priorAttempt({ launchJson: baseLaunch(byOpus) })])[0]).toBe('claude/opus')
  })

  test('a plan-reviewer Step is no author, even with a write checkout', () => {
    const reviewed = priorAttempt({
      launchJson: baseLaunch({
        role: 'plan-reviewer',
        agentId: 'plan-reviewer',
        harness: 'codex',
        model: 'gpt-6.3-astra'
      })
    })

    expect(detectAuthoringProvider([reviewed], 'run-1')).toBeUndefined()
    expect(
      detectAuthoringProvider([reviewed, planned({ harness: 'antigravity', model: 'gemini-4-neon' })], 'run-1')
    ).toBe('google')
  })
})

test('a review Step fails naming Google when the policy leaves only its models', () => {
  const none = resolveStepRouting({
    policy: {
      disabledHarnesses: ['claude', 'codex', 'pi', 'opencode'],
      disabledModels: ['antigravity/claude-opus-5-5']
    },
    agent: { id: 'reviewer' },
    runId: 'run-1',
    priorAttempts: []
  })

  expect(Effect.runSync(Effect.flip(routedThatCanRun('reviewer', none, {})))).toMatchObject({
    code: 'no_harness_for_step',
    message: expect.stringContaining('runs on no Google model')
  })
})

describe('a designer Step', () => {
  const designer: ResolvedAgent = { id: 'designer' }

  const routed = (policy: WorkspaceModelRoutingPolicy = {}) =>
    resolveStepRouting({ policy, agent: designer, runId: 'run-1', priorAttempts: [] })

  test('waits while its every flagship is held, though the Runner has a cheaper model and a default Harness', () => {
    const { choices } = routed()

    const runner = onlineRunner('host-1', {
      capabilities: { harnesses: ['claude', 'antigravity', 'codex', 'pi', 'opencode'] },
      preferredHarness: 'claude'
    })

    const holds = choices.map(({ harness = '', model = '' }) => ({ harness, model, reason: 'out_of_quota' as const }))

    const claims = (held: readonly RunnerHarnessHold[]) =>
      canClaimAttemptAtFleetBest({
        runner: { id: runner.id, capabilities: runner.capabilities, holds: held },
        onlineRunners: [runner],
        repoBindingId: null,
        projectPlatform: null,
        runSandbox: null,
        holdsByRunner: new Map(),
        work: { teamId: 'team-1', requestedByUserId: 'user-1', heldFor: null, heldIn: null },
        launch: baseLaunch({ role: 'designer', agentId: 'designer', choices }),
        now: toDate('2026-12-17T18:00:00.000Z')
      })

    expect(choices).toHaveLength(5)
    expect(claims(holds)).toBe(false)
    expect(claims(holds.slice(1))).toBe(true)
  })

  test('fails naming the missing flagship when the policy disables every one', () => {
    const none = routed({ disabledHarnesses: ['antigravity', 'codex', 'pi'], disabledModels: ['claude/opus'] })

    expect(none.choices).toEqual([])

    const failure = Effect.runSync(Effect.flip(routedThatCanRun('designer', none, {})))

    expect(failure).toBeInstanceOf(NoHarnessForStepError)
    expect(failure).toMatchObject({
      code: 'no_harness_for_step',
      message: expect.stringContaining('no flagship is enabled')
    })
  })
})

describe('a provider that needs acceptance', () => {
  const pinned: ResolvedAgent = { id: 'implementer', harness: 'opencode', model: 'google-ai-plan/gemini-4-neon' }

  const routed = (agent: ResolvedAgent, metadata?: JsonObject) =>
    resolveStepRouting({ policy: workspaceModelRouting(metadata), agent, runId: 'run-1', priorAttempts: [] })

  const acceptedMetadata = { modelRouting: { acceptedProviders: ['opencode/google-ai-plan'] } }

  test('a Kit pin of it runs through the router until the stored policy accepts it', () => {
    const refused = routed(pinned)

    expect(refused.provenance.source).toBe('auto')
    expect(refused.choices.map(({ model }) => model)).not.toContain(pinned.model)

    expect(routed(pinned, acceptedMetadata)).toMatchObject({
      choices: [{ harness: 'opencode', model: pinned.model }],
      provenance: { source: 'kit-pin' }
    })
  })

  test('a Step it leaves with no model fails naming the acceptance it lacks', () => {
    const none = routed(
      { ...pinned, id: 'designer' },
      {
        modelRouting: { disabledHarnesses: ['antigravity', 'codex', 'pi'], disabledModels: ['claude/opus'] }
      }
    )

    const failure = Effect.runSync(Effect.flip(routedThatCanRun('designer', none, {})))

    expect(failure.message).toContain('opencode/google-ai-plan/gemini-4-neon')
    expect(failure.message).toContain('until a Workspace admin accepts')
  })
})

describe('best-available-in-fleet claiming', () => {
  const now = toDate('2026-12-17T18:00:00.000Z')
  const work = { teamId: 'team-1', requestedByUserId: 'user-1', heldFor: null, heldIn: null }

  const backendLaunch = baseLaunch({
    harness: 'antigravity',
    model: 'gemini-4-neon',
    choices: [
      { harness: 'antigravity', model: 'gemini-4-neon', effort: 'high' },
      { harness: 'claude', model: 'opus', effort: 'high' }
    ]
  })

  test('prevents a Docker runner (#1) from stealing a Step while an online unheld host runner can serve #0', () => {
    const host = onlineRunner('host-1', { capabilities: { harnesses: ['antigravity', 'claude'] } })

    const docker = onlineRunner('docker-1', {
      capabilities: { harnesses: ['claude'], sandboxBackends: ['docker'] }
    })

    expect(
      canClaimAttemptAtFleetBest({
        runner: { id: docker.id, capabilities: docker.capabilities, holds: [] },
        onlineRunners: [host, docker],
        repoBindingId: null,
        projectPlatform: null,
        runSandbox: null,
        holdsByRunner: new Map(),
        work,
        launch: backendLaunch,
        now
      })
    ).toBe(false)

    expect(
      canClaimAttemptAtFleetBest({
        runner: { id: host.id, capabilities: host.capabilities, holds: [] },
        onlineRunners: [host, docker],
        repoBindingId: null,
        projectPlatform: null,
        runSandbox: null,
        holdsByRunner: new Map(),
        work,
        launch: backendLaunch,
        now
      })
    ).toBe(true)
  })

  test('allows the Docker runner to claim #1 immediately when the host runner is held, draining, or opted out of #0', () => {
    const host = onlineRunner('host-1', { capabilities: { harnesses: ['antigravity', 'claude'] } })

    const docker = onlineRunner('docker-1', {
      capabilities: { harnesses: ['claude'], sandboxBackends: ['docker'] }
    })

    const hold: RunnerHarnessHold = {
      harness: 'antigravity',
      model: 'gemini-4-neon',
      reason: 'out_of_quota',
      until: '2026-12-17T19:00:00.000Z'
    }

    // Host runner has a live hold on #0 -> Docker runner claims #1 immediately.
    expect(
      canClaimAttemptAtFleetBest({
        runner: { id: docker.id, capabilities: docker.capabilities, holds: [] },
        onlineRunners: [host, docker],
        repoBindingId: null,
        projectPlatform: null,
        runSandbox: null,
        holdsByRunner: new Map([[host.id, [hold]]]),
        work,
        launch: backendLaunch,
        now
      })
    ).toBe(true)

    // Host runner is draining (takesWork: false) -> Docker runner claims #1 immediately.
    expect(
      canClaimAttemptAtFleetBest({
        runner: { id: docker.id, capabilities: docker.capabilities, holds: [] },
        onlineRunners: [{ ...host, takesWork: false }, docker],
        repoBindingId: null,
        projectPlatform: null,
        runSandbox: null,
        holdsByRunner: new Map(),
        work,
        launch: backendLaunch,
        now
      })
    ).toBe(true)

    // Host runner opted out of gemini-4-neon via disabledModels -> Docker runner claims #1 immediately.
    const hostOptedOut = onlineRunner('host-1', {
      capabilities: { harnesses: ['antigravity', 'claude'] },
      disabledModels: ['antigravity/gemini-4-neon']
    })

    expect(
      canClaimAttemptAtFleetBest({
        runner: { id: docker.id, capabilities: docker.capabilities, holds: [] },
        onlineRunners: [hostOptedOut, docker],
        repoBindingId: null,
        projectPlatform: null,
        runSandbox: null,
        holdsByRunner: new Map(),
        work,
        launch: backendLaunch,
        now
      })
    ).toBe(true)

    // Step requires docker sandbox which host lacks -> Docker runner claims #1 immediately.
    expect(
      canClaimAttemptAtFleetBest({
        runner: { id: docker.id, capabilities: docker.capabilities, holds: [] },
        onlineRunners: [host, docker],
        repoBindingId: null,
        projectPlatform: null,
        runSandbox: null,
        holdsByRunner: new Map(),
        work,
        launch: { ...backendLaunch, sandbox: 'docker' },
        now
      })
    ).toBe(true)
  })

  test('counts for a Step in a repository only the Runners that read its Repository Profile', () => {
    const older = onlineRunner('host-1', { capabilities: { harnesses: ['antigravity', 'claude'] } })
    const current = onlineRunner('docker-1', { capabilities: { harnesses: ['claude'], profile: true } })

    const claims = (repoBindingId: string | null) =>
      canClaimAttemptAtFleetBest({
        runner: { id: current.id, capabilities: current.capabilities, holds: [] },
        onlineRunners: [older, current],
        repoBindingId,
        projectPlatform: null,
        runSandbox: null,
        holdsByRunner: new Map(),
        work,
        launch: backendLaunch,
        now
      })

    expect(claims('repo-1')).toBe(true)
    expect(claims(null)).toBe(false)
  })

  test('respects the claiming runner disabledModels and step-level cannotServe pass-overs', () => {
    const docker = onlineRunner('docker-1', {
      capabilities: { harnesses: ['claude'], sandboxBackends: ['docker'] },
      disabledModels: ['claude/opus']
    })

    expect(
      canClaimAttemptAtFleetBest({
        runner: {
          id: docker.id,
          capabilities: docker.capabilities,
          holds: [],
          disabledModels: ['claude/opus']
        },
        onlineRunners: [docker],
        repoBindingId: null,
        projectPlatform: null,
        runSandbox: null,
        holdsByRunner: new Map(),
        work,
        launch: backendLaunch,
        now
      })
    ).toBe(false)

    const host = onlineRunner('host-1', { capabilities: { harnesses: ['antigravity', 'claude'] } })
    const dockerEnabled = onlineRunner('docker-2', { capabilities: { harnesses: ['claude'] } })

    const passedOverLaunch: ProgramStepLaunch = {
      ...backendLaunch,
      cannotServe: [
        {
          harness: 'antigravity',
          model: 'gemini-4-neon',
          reason: 'out_of_quota',
          until: '2026-12-17T19:00:00.000Z'
        }
      ]
    }

    expect(
      canClaimAttemptAtFleetBest({
        runner: { id: dockerEnabled.id, capabilities: dockerEnabled.capabilities, holds: [] },
        onlineRunners: [host, dockerEnabled],
        repoBindingId: null,
        projectPlatform: null,
        runSandbox: null,
        holdsByRunner: new Map(),
        work,
        launch: passedOverLaunch,
        now
      })
    ).toBe(true)
  })

  test('waits for a Runner signed in to #0’s provider, and lets another take #1 at once when none is', () => {
    const google = { harness: 'opencode', model: 'google-ai-plan/gemini-4-neon' }
    const go = { harness: 'opencode', model: 'opencode-go/deepseek-v4.1-flash' }

    const signedIn = (id: string, ...providers: readonly string[]) =>
      onlineRunner(id, { capabilities: { harnesses: ['opencode'], harnessProviders: { opencode: providers } } })

    const withGoogle = signedIn('google-1', 'google-ai-plan')
    const withGo = signedIn('go-1', 'opencode-go')
    const silent = onlineRunner('silent-1', { capabilities: { harnesses: ['opencode'] } })

    const claims = (runner: OnlineRunner, onlineRunners: readonly OnlineRunner[]) =>
      canClaimAttemptAtFleetBest({
        runner: { id: runner.id, capabilities: runner.capabilities, holds: [] },
        onlineRunners,
        repoBindingId: null,
        projectPlatform: null,
        runSandbox: null,
        holdsByRunner: new Map(),
        work,
        launch: baseLaunch({ ...google, choices: [google, go] }),
        now
      })

    expect(claims(withGoogle, [withGoogle, withGo])).toBe(true)
    expect(claims(withGo, [withGoogle, withGo])).toBe(false)
    expect(claims(withGo, [withGo, silent])).toBe(true)
    expect(claims(silent, [withGo, silent])).toBe(false)
  })
})

describe('stepNeeds and routedThatCanRun for tool-less classifiers', () => {
  const run = { requestedByUserId: null, subscriptionsBlockedBy: null, sandbox: null }

  test('gates ClassifierNeeds on launch.toolless === true regardless of agentId, keeping untrustedEvidence on JudgementNeeds', () => {
    expect(stepNeeds({ agentId: 'custom-area-classifier', toolless: true }, null, run)).toMatchObject(ClassifierNeeds)
    expect(stepNeeds({ agentId: 'classifier', toolless: true }, null, run)).toMatchObject(ClassifierNeeds)

    const judgement = stepNeeds({ agentId: 'judge', untrustedEvidence: 'evidence' }, null, run)

    expect(judgement).toMatchObject(JudgementNeeds)
    expect(judgement.toollessMode).toBeUndefined()
    expect(stepNeeds({ agentId: 'implementer' }, null, run)).toEqual({
      login: { requestedByUserId: null, secrets: [] }
    })
  })

  test('routedThatCanRun with ClassifierNeeds filters out codex and antigravity and fails fast when none remain', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fail = yield* Effect.flip(
          routedThatCanRun(
            'custom-area-classifier',
            {
              choices: [{ harness: 'codex' }, { harness: 'antigravity' }],
              provenance: {
                role: 'general',
                domain: 'general',
                domainSource: 'agent',
                posture: 'balanced',
                source: 'workspace-override'
              },
              leftOut: []
            },
            ClassifierNeeds
          )
        )

        expect(fail).toBeInstanceOf(NoHarnessForStepError)

        const ok = yield* routedThatCanRun(
          'custom-area-classifier',
          {
            choices: [{ harness: 'codex' }, { harness: 'claude', model: 'haiku' }],
            provenance: {
              role: 'general',
              domain: 'general',
              domainSource: 'agent',
              posture: 'balanced',
              source: 'workspace-override'
            },
            leftOut: []
          },
          ClassifierNeeds
        )

        expect(ok.choices).toEqual([{ harness: 'claude', model: 'haiku' }])
      })
    ))
})
