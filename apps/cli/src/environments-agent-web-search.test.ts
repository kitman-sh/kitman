import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { agentStepsOn, agentWork, runsInShell, submitsOutput } from './agent-steps.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const completed = Exit.succeed(expect.objectContaining({ status: 'completed' }))

const repositoryConfig = (body: string) =>
  `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository(${body})\n`

// Antigravity is intentionally left out of `vm` web-search tests and wiring:
// KIT-1409 recorded Antigravity as not verified / staying on host (docs/research/environments/antigravity.md).
realEngineTests(it => {
  it.effect(
    'sends no WebSearch tool when a policy blocks it for a Claude Code Step in an Environment, and sends it when unblocked',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, environments } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const runIds: string[] = []

        yield* Effect.addFinalizer(() =>
          Effect.ignore(
            environments.sweep(
              () => Effect.succeed([]),
              () => Effect.succeed(runIds)
            )
          )
        )

        const unblockedRun = 'run-web-search-unblocked'
        runIds.push(unblockedRun)

        const unblocked = agentWork(origin, { runId: unblockedRun, branch: 'unblocked' })

        const unblockedResult = yield* run(
          { ...unblocked, brief: { ...unblocked.brief, tools: ['web'] } },
          { calls: [submitsOutput] }
        )

        expect(unblockedResult.outcome).toEqual(completed)
        expect(unblockedResult.toolNamesSeen).toContain('WebSearch')
        expect(unblockedResult.toolNamesSeen).toContain('WebFetch')

        const blockedRun = 'run-web-search-blocked'
        runIds.push(blockedRun)

        const blocked = agentWork(origin, {
          runId: blockedRun,
          branch: 'blocked',
          policies: { webSearch: { level: 'workspace' } }
        })

        const blockedResult = yield* run(
          { ...blocked, brief: { ...blocked.brief, tools: ['web'] } },
          { calls: [submitsOutput] }
        )

        expect(blockedResult.outcome).toEqual(completed)
        expect(blockedResult.toolNamesSeen).not.toContain('WebSearch')
        expect(blockedResult.toolNamesSeen).toContain('WebFetch')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    "applies a repository's blocked webSearch from the base branch while the checkout says otherwise",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, environments } = yield* agentStepsOn

        const origin = yield* checkedOrigin({
          main: { 'kitman.config.ts': repositoryConfig("{ sandbox: { webSearch: 'blocked' } }") },
          feature: { 'kitman.config.ts': repositoryConfig('{}') }
        })

        const runId = 'run-web-search-repo'

        yield* Effect.addFinalizer(() =>
          Effect.ignore(
            environments.sweep(
              () => Effect.succeed([]),
              () => Effect.succeed([runId])
            )
          )
        )

        const work = agentWork(origin, {
          runId,
          branch: 'from-base',
          baseline: 'origin/main'
        })

        const result = yield* run(
          { ...work, brief: { ...work.brief, tools: ['web'] } },
          { calls: [runsInShell('cat kitman.config.ts'), submitsOutput] }
        )

        expect(result.outcome).toEqual(completed)
        expect(result.toolOutputs[0]).toContain('defineRepository({})')
        expect(result.toolOutputs[0]).not.toContain('blocked')
        expect(result.toolNamesSeen).not.toContain('WebSearch')
        expect(result.toolNamesSeen).toContain('WebFetch')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'turns web search off in the second Step of a Run reusing the same Environment when blocked between Steps',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, environments } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const runId = 'run-web-search-reuse'

        yield* Effect.addFinalizer(() =>
          Effect.ignore(
            environments.sweep(
              () => Effect.succeed([]),
              () => Effect.succeed([runId])
            )
          )
        )

        let env1 = ''
        let env2 = ''

        const step1 = agentWork(origin, { runId, branch: 'step-1' })

        const first = yield* run(
          { ...step1, brief: { ...step1.brief, tools: ['web'] } },
          {
            calls: [submitsOutput],
            before: (call, environment) => (call === 0 ? Effect.sync(() => void (env1 = environment)) : Effect.void)
          }
        )

        expect(first.outcome).toEqual(completed)
        expect(env1).not.toBe('')
        expect(first.toolNamesSeen).toContain('WebSearch')
        expect(first.toolNamesSeen).toContain('WebFetch')

        const step2 = agentWork(origin, {
          runId,
          branch: 'step-2',
          policies: { webSearch: { level: 'run' } }
        })

        const second = yield* run(
          { ...step2, brief: { ...step2.brief, tools: ['web'] } },
          {
            calls: [submitsOutput],
            before: (call, environment) => (call === 0 ? Effect.sync(() => void (env2 = environment)) : Effect.void)
          }
        )

        expect(second.outcome).toEqual(completed)
        expect(env2).toBe(env1)
        expect(second.toolNamesSeen).not.toContain('WebSearch')
        expect(second.toolNamesSeen).toContain('WebFetch')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
