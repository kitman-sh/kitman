export const threadBudget = (value: string | undefined) => {
  const budget = value !== undefined && /^[1-9]\d*$/.test(value) ? Number(value) : undefined

  return budget !== undefined && Number.isSafeInteger(budget) ? budget : undefined
}

/** A caller's own --threads is kept when it fits the budget and lowered to the budget when it does not. */
export const withThreads = (args: readonly string[], budget: number | undefined) => {
  if (budget === undefined) return [...args]

  const separator = args.indexOf('--')
  const options = separator === -1 ? [...args] : args.slice(0, separator)
  const rest = separator === -1 ? [] : args.slice(separator)
  const fits = (value: string | undefined) => (threadBudget(value) ?? Number.POSITIVE_INFINITY) <= budget
  const capped = `--threads=${budget}`
  const flag = options.findIndex(arg => arg === '--threads' || arg.startsWith('--threads='))

  if (flag === -1) return [...options, capped, ...rest]

  const joined = options[flag] !== '--threads'
  const value = joined ? options[flag]?.slice('--threads='.length) : options[flag + 1]

  if (fits(value)) return [...args]

  return [...options.slice(0, flag), capped, ...options.slice(flag + (joined ? 1 : 2)), ...rest]
}

/**
 * Shards run side by side share the budget, so their thread pools together stay within it. Each gets at least
 * minThreads, as a shard's own helper threads make a smaller share cost more than it is given.
 */
export const shardPlan = (shards: number, budget: number | undefined, minThreads = 1) => {
  if (budget === undefined) return { concurrency: 'unbounded' as const, threadsPerShard: undefined }

  const concurrency = Math.max(1, Math.min(Math.floor(budget / minThreads), shards))

  return { concurrency, threadsPerShard: Math.floor(budget / concurrency) }
}

/** The variables Go (GOMAXPROCS) and Rayon (RAYON_NUM_THREADS) pools size themselves from. */
export const threadEnv = (threads: number | undefined): Record<string, string> =>
  threads === undefined ? {} : { GOMAXPROCS: String(threads), RAYON_NUM_THREADS: String(threads) }
