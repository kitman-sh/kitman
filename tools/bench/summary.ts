// oxlint-disable-next-line no-control-regex -- ANSI colour codes start with the ESC control character.
const ansi = /\u001b\[[0-9;]*m/g

const states = new Map([
  ['passed', 'passed'],
  ['failed', 'failed'],
  ['skipped', 'skipped'],
  ['todo', 'skipped'],
  ['pass', 'passed'],
  ['fail', 'failed'],
  ['skip', 'skipped']
])

const toMs = (value = '0', unit = 'ms') => Math.round(Number(value) * (unit === 's' ? 1000 : 1))

/** Totals from `bun run test` output: vitest's summary and every package's `bun test` summary. */
export const parseTestSummary = (output: string) => {
  const summary = new Map<string, number>()
  const add = (key: string, value: number) => summary.set(key, (summary.get(key) ?? 0) + value)

  const addCounts = (prefix: string) => {
    for (const state of ['passed', 'failed', 'skipped']) add(`${prefix}_${state}`, 0)
  }

  for (const line of output.replace(ansi, '').split('\n')) {
    const vitest = /\b(Test Files|Tests)\s+(\d+ (?:passed|failed|skipped|todo).*)$/.exec(line)

    if (vitest !== null) {
      const prefix = vitest[1] === 'Tests' ? 'vitest_tests' : 'vitest_files'

      addCounts(prefix)

      for (const [, count, state] of (vitest[2] ?? '').matchAll(/(\d+) (passed|failed|skipped|todo)/g))
        add(`${prefix}_${states.get(state ?? '') ?? state}`, Number(count))

      continue
    }

    const duration = /\bDuration\s+([\d.]+)(ms|s)\b/.exec(line)

    if (duration !== null) {
      summary.set('vitest_duration_ms', toMs(duration[1], duration[2]))
      continue
    }

    const count = /\btest(?::|:(?:ci-job|runners)\s*\|)\s+(\d+) (pass|fail|skip|todo)$/.exec(line)

    if (count !== null) {
      addCounts('bun_tests')
      add(`bun_tests_${states.get(count[2] ?? '') ?? count[2]}`, Number(count[1]))
      continue
    }

    const ran = /(?:@[\w-]+\/)?([\w-]+) test: Ran \d+ tests? across \d+ files?\. \[([\d.]+)(ms|s)\]/.exec(line)

    if (ran !== null) summary.set(`${(ran[1] ?? '').replaceAll('-', '_')}_test_ms`, toMs(ran[2], ran[3]))
  }

  return Object.fromEntries(summary)
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const ending = /^(?:Done in |Exited with code (\d+)$)/

const failing = /(?:^|: )\s*(?:Tests\s+[1-9]\d* failed|[1-9]\d* fail$)/

const broken = /(?:^|: )\s*(?:Errors\s+)?[1-9]\d* errors?$|Failed Suites [1-9]/

/**
 * Why `bun run test`'s output is not a whole run whose nonzero exits all come from failing tests: each command the
 * `script` runs in parallel, and each package a `--filter` command tests, must finish without a failed suite or an
 * unhandled error, and exit 0 or report a failing test.
 */
export const testRunProblems = (output: string, script: string) => {
  const lines = output.replace(ansi, '').split('\n')

  const runners = [...script.matchAll(/'([^']+)'/g)].flatMap(([, command = '']) => {
    const own = new RegExp(`^${escape(command)}\\s*\\| (.*)$`)
    const texts = lines.flatMap(line => own.exec(line)?.slice(1, 2) ?? [])
    const scriptName = command.split(' ').at(-1)

    const packages = [...command.matchAll(/--filter (\S+)/g)].map(([, name = '']) => {
      const prefix = `${name} ${scriptName}: `

      return {
        name: `${name} ${scriptName}`,
        texts: texts.filter(text => text.startsWith(prefix)).map(text => text.slice(prefix.length))
      }
    })

    return [...packages, { name: command, texts }]
  })

  return runners.flatMap(({ name, texts }) => {
    const end = texts.findLast(text => ending.test(text))

    if (end === undefined) return [`${name} did not finish`]

    if (texts.some(text => broken.test(text))) return [`${name} reported a failed suite or an unhandled error`]

    const exitCode = Number(ending.exec(end)?.[1] ?? 0)

    return exitCode === 0 || texts.some(text => failing.test(text))
      ? []
      : [`${name} exited ${exitCode} without a failing test`]
  })
}
