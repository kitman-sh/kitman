import { canonicalSha256, type AgentEnvironment, type AgentHarnessId, type SyncKit } from '@kitman/core'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { trustCodexPluginHooks } from './codex-hook-trust'
import { CommandRunner } from './command'
import {
  applyAgentEnvironmentConfigSync,
  previewAgentEnvironmentConfigSync,
  type AgentEnvironmentConfigSyncPlan
} from './config-writer'
import {
  applyAgentEnvironmentMaterialization,
  gitCheckouts,
  previewAgentEnvironmentMaterialization,
  type AgentEnvironmentMaterializationPlan
} from './skill-materializer'

type AgentEnvironmentPlan = {
  readonly harness: AgentEnvironment['harness']
  readonly syncKitHash?: string
  readonly skills: AgentEnvironmentMaterializationPlan
  readonly harnessConfig: AgentEnvironmentConfigSyncPlan
  readonly harnessUpdater?: readonly [string, ...string[]]
  readonly operationCount: number
  readonly warnings: readonly string[]
}

export type AgentEnvironmentSyncPlan = {
  readonly version: 1
  readonly planId: string
  readonly targets: readonly AgentEnvironmentPlan[]
}

type PreviewAgentEnvironmentPlanInput = {
  readonly environment: AgentEnvironment
  readonly syncKit?: SyncKit
  readonly rootDir?: string
  readonly scope?: 'project' | 'user'
  readonly cacheRoot?: string
  readonly noInstall?: boolean
  readonly approvedSkillSources?: readonly string[]
  readonly requireReviewedSources?: boolean
  readonly versions?: 'declared' | 'latest'
  readonly mcpCredentialName?: string
}

const HarnessUpdaters: Readonly<Record<AgentHarnessId, readonly [string, ...string[]]>> = {
  'claude-code': ['claude', 'update'],
  codex: ['codex', 'update'],
  opencode: ['opencode', 'upgrade'],
  pi: ['pi', 'update', '--self']
}

/** Applying a previewed plan failed; `phase` says which step, `cause` why. */
export class AgentEnvironmentPlanApplyError extends Data.TaggedError('AgentEnvironmentPlanApplyError')<{
  readonly phase: 'skills' | 'harness_config'
  readonly cause: Error
}> {
  override get message() {
    return `AgentEnvironment plan apply failed during ${this.phase}: ${this.cause.message}`
  }
}

/** Previews one harness: the skills it materializes and the config files it writes. */
export const previewAgentEnvironmentPlan = Effect.fnUntraced(function* (input: PreviewAgentEnvironmentPlanInput) {
  const skills = yield* previewAgentEnvironmentMaterialization({
    environment: input.environment,
    ...(input.rootDir === undefined ? undefined : { rootDir: input.rootDir }),
    ...(input.scope === undefined ? undefined : { scope: input.scope }),
    ...(input.cacheRoot === undefined ? undefined : { cacheRoot: input.cacheRoot }),
    ...(input.noInstall === undefined ? undefined : { noInstall: input.noInstall }),
    ...(input.approvedSkillSources === undefined ? undefined : { approvedSkillSources: input.approvedSkillSources }),
    ...(input.requireReviewedSources === undefined
      ? undefined
      : { requireReviewedSources: input.requireReviewedSources }),
    ...(input.versions === undefined ? undefined : { versions: input.versions })
  })

  const harnessConfig = yield* previewAgentEnvironmentConfigSync({
    environment: input.environment,
    materializedSkills: skills.materializedSkills,
    materializedPlugins: skills.materializedPlugins,
    skippedPlugins: skills.skippedPlugins,
    ...(input.noInstall === undefined ? undefined : { noInstall: input.noInstall }),
    ...(input.versions === undefined ? undefined : { versions: input.versions }),
    ...(input.syncKit === undefined ? undefined : { syncKit: input.syncKit }),
    ...(input.rootDir === undefined ? undefined : { rootDir: input.rootDir }),
    ...(input.scope === undefined ? undefined : { scope: input.scope }),
    ...(input.mcpCredentialName === undefined ? undefined : { mcpCredentialName: input.mcpCredentialName })
  })

  return {
    harness: input.environment.harness,
    ...(input.syncKit === undefined ? undefined : { syncKitHash: input.syncKit.syncKitHash }),
    skills,
    harnessConfig,
    ...(input.versions === 'latest' && input.noInstall !== true
      ? { harnessUpdater: HarnessUpdaters[input.environment.harness] }
      : undefined),
    operationCount: skills.operations.length + harnessConfig.operations.length,
    warnings: [...skills.warnings, ...harnessConfig.warnings].map(item => item.message)
  } satisfies AgentEnvironmentPlan
})

/** Harnesses can share a skills directory, so each keeps every link this sync exposes there; untargeted ones keep theirs through their manifests. */
export function composeAgentEnvironmentSyncPlan(targets: readonly AgentEnvironmentPlan[]): AgentEnvironmentSyncPlan {
  const unlinks = targets.flatMap(target =>
    target.skills.operations.flatMap(operation => (operation.kind === 'unlink_stale_links' ? [operation] : []))
  )

  const composed = targets.map(target => ({
    ...target,
    skills: {
      ...target.skills,
      operations: target.skills.operations.map(operation =>
        operation.kind === 'unlink_stale_links'
          ? {
              ...operation,
              keepPaths: unlinks.flatMap(unlink => (unlink.path === operation.path ? unlink.keepPaths : [])),
              sharedWith: operation.sharedWith.filter(
                shared => !targets.some(other => other.harness === shared.harness)
              )
            }
          : operation
      )
    }
  }))

  return { version: 1, planId: canonicalSha256(composed), targets: composed }
}

/** Runs a Harness's own updater; a failure is a warning, since the Harness still runs at its current version. */
const updateHarness = (argv: readonly [string, ...string[]]) =>
  Effect.gen(function* () {
    const run = yield* CommandRunner

    const failure = yield* run(argv).pipe(
      Effect.map(result =>
        result.exitCode === 0 ? undefined : (result.output.trim().split('\n').at(-1) ?? `exit code ${result.exitCode}`)
      ),
      Effect.catch(error => Effect.succeed(error.message))
    )

    return failure === undefined ? [] : [`Kitman could not update ${argv[0]} with \`${argv.join(' ')}\`: ${failure}`]
  })

export const applyAgentEnvironmentPlans = Effect.fnUntraced(function* (plan: AgentEnvironmentSyncPlan) {
  yield* Effect.gen(function* () {
    const checkout = yield* gitCheckouts

    for (const target of plan.targets)
      yield* applyAgentEnvironmentMaterialization(target.skills, checkout).pipe(
        Effect.mapError(cause => new AgentEnvironmentPlanApplyError({ phase: 'skills', cause }))
      )
  }).pipe(Effect.scoped)

  const updateWarnings = yield* Effect.forEach(plan.targets, target =>
    target.harnessUpdater === undefined ? Effect.succeed([]) : updateHarness(target.harnessUpdater)
  )

  for (const target of plan.targets)
    yield* applyAgentEnvironmentConfigSync(target.harnessConfig).pipe(
      Effect.mapError(cause => new AgentEnvironmentPlanApplyError({ phase: 'harness_config', cause }))
    )

  const targets = yield* Effect.forEach(plan.targets, (target, index) =>
    Effect.map(
      target.skills.codexHookTrust === undefined
        ? Effect.succeed([])
        : trustCodexPluginHooks({
            ...target.skills.codexHookTrust,
            plugins: target.skills.materializedPlugins.map(plugin => plugin.name)
          }),
      trustWarnings => [...(updateWarnings[index] ?? []), ...trustWarnings]
    ).pipe(
      Effect.map(warnings => ({
        ...target,
        skills: { ...target.skills, warnings: [...target.skills.warnings, ...warnings.map(message => ({ message }))] },
        warnings: [...target.warnings, ...warnings]
      }))
    )
  )

  return { ...plan, targets }
})
