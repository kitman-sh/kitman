import { threadBudget } from './thread-budget'

/** More of them at once, beside a machine's other work, take 15 GB and starve the test Postgres into timeouts. */
const mostWorkers = 8

/** A third of the tests' time is spent waiting, so a processor has room for more than one worker. */
const workersPerProcessor = 1.5

/**
 * How many workers Vitest starts when `argv` runs it with `asked` as its `VITEST_MAX_WORKERS`. Undefined when `argv`
 * says how many itself: that variable would win over it.
 */
export const workersToStart = (argv: readonly string[], asked: string | undefined, processors: number) =>
  argv.some(argument => /^--max-?workers(?:=|$)/iu.test(argument))
    ? undefined
    : (threadBudget(asked) ?? Math.min(mostWorkers, Math.ceil(processors * workersPerProcessor)))
