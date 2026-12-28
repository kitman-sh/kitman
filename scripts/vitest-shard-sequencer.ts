import { BaseSequencer, type TestSpecification } from 'vitest/node'

/** Fallback weight (in seconds) for test files without a measured CI duration. */
export const DEFAULT_FILE_WEIGHT = 1

/**
 * Measured CI durations (seconds) for test files >= 5s from Round 4 merge_group run 52313266032.
 * Keys are repo-relative POSIX paths matching `toRelativePosixPath(config.root, spec.moduleId)`.
 * Split files share their parent's measured weight proportionally; sped-up files use their measured runtime.
 */
export const FILE_DURATION_SECONDS = {
  'apps/cli/src/runner-start.environments.test.ts': 39.492,
  'apps/cli/src/runner-start.herdr-core.test.ts': 38.612,
  'apps/cli/src/runner-start.deploys-and-pressure.test.ts': 38.43,
  'packages/agent-runtime/src/agent-step-executor.profile.test.ts': 35.698,
  'packages/agent-runtime/src/agent-step-executor.runtime.test.ts': 35.201,
  'apps/cli/src/runner-supervisor.test.ts': 31.69,
  'packages/agent-runtime/src/check-environment.lifecycle.test.ts': 31.389,
  'apps/cli/src/services-update.lifecycle.test.ts': 31.23,
  'packages/agent-runtime/src/verification-executor.checks.test.ts': 29.996,
  'apps/cli/src/runner-start.startup.test.ts': 28.469,
  'packages/application/src/kit-install.core.contract.test.ts': 27.07,
  'packages/application/src/program-run.store.runs.contract.test.ts': 26.248,
  'packages/agent-runtime/src/check-environment.test.ts': 24.469,
  'packages/agent-runtime/src/agent-step-executor.transcript.test.ts': 24.13,
  'apps/cli/src/runner-start.updates.test.ts': 23.836,
  'packages/application/src/kit-install.follow.contract.test.ts': 22.684,
  'packages/agent-runtime/src/verification-executor.runs.test.ts': 22.373,
  'packages/application/src/program-run.store.steps-choices.contract.test.ts': 22.12,
  'apps/api/src/live/runner-rpc.real-postgres.test.ts': 22.052,
  'packages/agent-runtime/src/agent-step-executor.apply-change.test.ts': 21.77,
  'packages/agent-runtime/src/agent-step-executor.transcript-outcomes.test.ts': 21.67,
  'packages/application/src/program-run.store.missions.contract.test.ts': 21.241,
  'packages/application/src/host-effect.contract.test.ts': 20.773,
  'packages/agent-runtime/src/environment/engine-http.test.ts': 20.608,
  'packages/agent-runtime/src/agent-step-executor.core.test.ts': 20.532,
  'packages/application/src/claim-order.contract.test.ts': 20.272,
  'packages/application/src/program-run.store.steps.contract.test.ts': 19.93,
  'apps/cli/src/runner-update-busy.test.ts': 19.304,
  'packages/application/src/verification.store.contract.test.ts': 19.098,
  'packages/agent-runtime/src/herdr-core-agent-backend.test.ts': 18.458,
  'packages/agent-runtime/src/agent-step-executor.apply-change-reverts.test.ts': 18.09,
  'apps/mcp/src/code-mode.test.ts': 16.796,
  'packages/agent-runtime/src/project-image.test.ts': 16.373,
  'apps/api/src/routes/hosted-mcp.test.ts': 16.361,
  'packages/agent-runtime/src/transcript-relay.test.ts': 16.297,
  'packages/agent-runtime/src/environment-work.test.ts': 16.134,
  'packages/agent-runtime/src/runner-replica.test.ts': 15.387,
  'apps/mcp/src/http.test.ts': 14.605,
  'apps/cli/src/runner-engine.test.ts': 14.129,
  'packages/application/src/program-run.store.events.contract.test.ts': 14.014,
  'apps/cli/src/runner-update.test.ts': 13.837,
  'apps/cli/src/runner-start.herdr-core-systemd.test.ts': 13.108,
  'packages/agent-runtime/src/command.test.ts': 12.148,
  'packages/db/src/mission-cutover.test.ts': 11.994,
  'packages/agent-runtime/src/verification-executor.postgres.test.ts': 10.9,
  'packages/application/src/claims.contract.test.ts': 10.722,
  'apps/web/app/components/missions/MissionPage.nuxt.test.ts': 9.56,
  'packages/sdk/src/repository/evaluate.test.ts': 9.525,
  'apps/mcp/src/server.test.ts': 9.509,
  'packages/application/src/release-records.contract.test.ts': 8.761,
  'packages/db/src/task-teams-migration.test.ts': 8.555,
  'apps/web/app/components/runs/ProgramRunView.nuxt.test.ts': 8.193,
  'packages/application/src/program-events.contract.test.ts': 7.932,
  'packages/application/src/run-list.contract.test.ts': 7.722,
  'apps/web/app/components/runs/PlanReview.nuxt.test.ts': 7.669,
  'apps/cli/src/runner-start.operations.test.ts': 7.43,
  'apps/cli/src/commands.test.ts': 7.233,
  'apps/web/app/components/runs/RunFileViewer.nuxt.test.ts': 7.201,
  'packages/sdk/src/build/build.test.ts': 7.201,
  'packages/application/src/task-events.contract.test.ts': 6.627,
  'packages/agent-runtime/src/command-repositories.test.ts': 6.463,
  'packages/sdk/src/build/kit.test.ts': 6.439,
  'apps/api/src/index.test.ts': 6.381,
  'apps/cli/src/auth-lock.test.ts': 6.194,
  'packages/agent-runtime/src/herdr-core-connection.test.ts': 6.062,
  'apps/cli/src/verify.test.ts': 6.055,
  'packages/application/src/packages-only-loops.migration.contract.test.ts': 6.033,
  'apps/web/app/components/tasks/TaskPage.nuxt.test.ts': 5.931,
  'apps/web/app/components/visions/VisionPage.nuxt.test.ts': 5.897,
  'packages/agent-runtime/src/network-host-watch.test.ts': 5.626,
  'apps/web/app/components/inbox/InboxItems.nuxt.test.ts': 5.624,
  'packages/application/src/admission-hold.contract.test.ts': 5.351,
  'packages/live/src/client-connection.test.ts': 5.243,
  'packages/application/src/npm-registry.test.ts': 5.212,
  'packages/db/src/runs-without-a-project-migration.test.ts': 5,
  'apps/cli/src/services-update.repair.test.ts': 3.66
} satisfies Record<string, number>

const normalizeSlashes = (value: string) => value.replaceAll('\\', '/').replace(/\/+$/u, '')

/** Normalizes a Vitest `moduleId` to a repo-relative POSIX path matching `FILE_DURATION_SECONDS`. */
export const toRelativePosixPath = (root: string, moduleId: string): string => {
  const normalizedRoot = normalizeSlashes(root)
  const normalizedModule = normalizeSlashes(moduleId)

  if (normalizedRoot !== '' && normalizedModule.startsWith(`${normalizedRoot}/`))
    return normalizedModule.slice(normalizedRoot.length + 1)

  return normalizedModule.replace(/^\.\//u, '').replace(/^\/+/u, '')
}

/** Weight (in seconds) for `filePath`; unknown files get `DEFAULT_FILE_WEIGHT`, explicit zero stays `0`. */
export const weightOf = (
  filePath: string,
  weights: Readonly<Record<string, number>> = FILE_DURATION_SECONDS
): number => {
  const raw = Object.hasOwn(weights, filePath) ? weights[filePath] : undefined

  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_FILE_WEIGHT

  return Math.max(0, raw)
}

const compareByWeightThenPath = (
  left: { readonly path: string; readonly weight: number },
  right: { readonly path: string; readonly weight: number }
) => {
  if (right.weight !== left.weight) return right.weight - left.weight

  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0
}

/** Deterministic longest-processing-time-first (LPT) greedy bin-packing across `count` shards. */
export const assignShards = <T>(
  items: readonly T[],
  count: number,
  getPath: (item: T) => string,
  weights: Readonly<Record<string, number>> = FILE_DURATION_SECONDS
): T[][] => {
  if (count <= 0) return []

  const ranked = items
    .map(item => {
      const path = getPath(item)

      return { item, path, weight: weightOf(path, weights) }
    })
    .toSorted(compareByWeightThenPath)

  const bins = Array.from({ length: count }, () => {
    const bucketItems: T[] = []

    return { total: 0, items: bucketItems }
  })

  for (const entry of ranked) {
    let lightest = bins[0]

    if (lightest === undefined) break

    for (let index = 1; index < bins.length; index += 1) {
      const candidate = bins[index]

      if (candidate !== undefined && candidate.total < lightest.total) lightest = candidate
    }

    lightest.items.push(entry.item)
    lightest.total += entry.weight
  }

  return bins.map(bin => bin.items)
}

/** Sorts items longest-first (with deterministic relative-path tie-breaking) so heavy files start immediately. */
export const sortByWeight = <T>(
  items: readonly T[],
  getPath: (item: T) => string,
  weights: Readonly<Record<string, number>> = FILE_DURATION_SECONDS
): T[] =>
  items
    .map(item => {
      const path = getPath(item)

      return { item, path, weight: weightOf(path, weights) }
    })
    .toSorted(compareByWeightThenPath)
    .map(({ item }) => item)

/** Vitest sequencer that balances `--shard=index/count` by measured CI duration and starts heaviest files first. */
export class WeightedShardSequencer extends BaseSequencer {
  private specPath(spec: TestSpecification): string {
    return toRelativePosixPath(this.ctx.config.root, spec.moduleId)
  }

  override shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard

    if (shard === undefined) return Promise.resolve(sortByWeight(files, spec => this.specPath(spec)))

    const { index, count } = shard
    const buckets = assignShards(files, count, spec => this.specPath(spec))

    return Promise.resolve(buckets[index - 1] ?? [])
  }

  override sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return Promise.resolve(
      [...files].toSorted((left, right) => {
        const groupDiff = left.project.config.sequence.groupOrder - right.project.config.sequence.groupOrder

        if (groupDiff !== 0) return groupDiff

        const leftPath = this.specPath(left)
        const rightPath = this.specPath(right)

        return compareByWeightThenPath(
          { path: leftPath, weight: weightOf(leftPath) },
          { path: rightPath, weight: weightOf(rightPath) }
        )
      })
    )
  }
}
