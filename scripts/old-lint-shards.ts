import { shardPlan, threadEnv, withThreads } from './old-thread-budget'

const shared = ['--report-unused-disable-directives', '--format=agent']

const separate = [
  'apps/api',
  'packages/agent-runtime',
  'packages/application',
  'packages/tasks',
  'apps/cli',
  'apps/worker'
]

const defaultShards = [
  ['apps/api', 'packages/agent-runtime'],
  ['packages/application', 'packages/tasks', 'apps/cli', 'apps/worker'],
  ['apps', 'kits', 'packages', 'scripts', 'vitest.config.ts', ...separate.map(dir => `--ignore-pattern=${dir}`)]
]

/**
 * The oxlint runs lint:code starts, and how many at once. A budget is split across the shards that run together,
 * both as oxlint's --threads and as the variables its type-aware helper sizes its own pool from. oxlint lints first
 * and its tsrs helper checks after, so a shard's share bounds both. oxlint's JS plugin thread runs beside its
 * --threads, so a shard given 1 or 2 threads uses up to a core more: each shard gets at least 3, and a smaller
 * share keeps one back from oxlint for that thread.
 */
export const lintPlan = (requested: readonly string[], budget: number | undefined) => {
  const shards = requested.length > 0 ? [requested] : defaultShards
  const { concurrency, threadsPerShard } = shardPlan(shards.length, budget, 3)

  const oxlintThreads =
    threadsPerShard !== undefined && threadsPerShard < 3 ? Math.max(1, threadsPerShard - 1) : threadsPerShard

  return {
    concurrency,
    runs: shards.map(shard => ({
      shard,
      args: ['--tsrs-lint', 'oxlint', '--type-aware', ...withThreads([...shard, ...shared], oxlintThreads)],
      env: threadEnv(threadsPerShard)
    }))
  }
}
