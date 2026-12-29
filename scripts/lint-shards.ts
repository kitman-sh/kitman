import { shardPlan, threadEnv, withThreads } from './thread-budget'

const shared = ['--report-unused-disable-directives', '--format=agent']

const separate = [
  ['packages/application'],
  ['apps/api'],
  ['packages/tasks', 'apps/cli', 'apps/worker'],
  ['apps/web', 'apps/site', 'apps/mcp'],
  ['packages/agent-runtime']
]

const others = [
  'apps',
  'kits',
  'packages',
  'scripts',
  'vitest.config.ts',
  ...separate.flat().map(dir => `--ignore-pattern=${dir}`)
]

/** Small enough that two at once hold no more memory than one of the three before them did. The longest start first. */
const defaultShards = [...separate.slice(0, 2), others, ...separate.slice(2)]

/** Each at once holds more memory: two held 3.8 GB, three up to 5.1. */
const mostAtOnce = 3

/**
 * The oxlint runs lint:code starts, and how many at once. A budget is split across the shards that run together,
 * both as oxlint's --threads and as the variables its type-aware helper sizes its own pool from. oxlint lints first
 * and its tsrs helper checks after, so a shard's share bounds both. oxlint runs our JS rules on a thread beside its
 * --threads, and they take most of its time, so a shard needs 2 of the budget: 1 thread and that one. Its helper gets
 * 1 too while others run, which takes 40% less processor time in all than one shard at a time with every thread.
 */
export const lintPlan = (requested: readonly string[], budget: number | undefined) => {
  const shards = requested.length > 0 ? [requested] : defaultShards
  const plan = shardPlan(Math.min(shards.length, mostAtOnce), budget, 2)
  const concurrency = plan.concurrency === 'unbounded' ? mostAtOnce : plan.concurrency
  const share = plan.threadsPerShard
  const tight = share !== undefined && share < 3
  const helperThreads = tight && concurrency > 1 ? 1 : share
  const oxlintThreads = tight ? 1 : share

  return {
    concurrency,
    runs: shards.map(shard => ({
      shard,
      args: ['--tsrs-lint', 'oxlint', '--type-aware', ...withThreads([...shard, ...shared], oxlintThreads)],
      env: threadEnv(helperThreads)
    }))
  }
}
