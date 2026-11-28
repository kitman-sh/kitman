import type { TokenUsage } from '@kitman/core'
import { number, totalOf, type SpentAttempt } from './token-report-ranking'

/** US dollars per million tokens. */
export type Price = {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  /** The provider's dearest cache write: one hour at Anthropic, twelve at OpenAI. */
  readonly cacheWrite: number
}

const opus55: Price = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8 }

const fable52: Price = { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 16 }

const sonnet55: Price = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 4 }

/**
 * List prices on 2026-11-25, from Anthropic's and OpenAI's pricing pages. Claude Haiku 5.5 is left out because its
 * price depends on each prompt's length, which is not recorded. OpenAI's are for short context.
 */
const listPrices = new Map<string, Price>([
  ['claude-fable-5-2', fable52],
  ['claude-opus-5-5', opus55],
  ['claude-opus-5', { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 10 }],
  ['claude-sonnet-5-5', sonnet55],
  ['claude-haiku-4-5', { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 2 }],
  // Claude Code's aliases, at the model each names on that date.
  ['fable', fable52],
  ['opus', opus55],
  ['sonnet', sonnet55],
  ['gpt-6.2-sol', { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 5 }],
  ['gpt-6.1-sol', { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 5 }]
])

/** The list price of a model as a launch names it, such as Pi's `openai-codex/gpt-6.2-sol`. */
export const priceOf = (model: string | undefined) =>
  model === undefined
    ? undefined
    : listPrices.get(
        model
          .replace(/^.*\//, '')
          .replace(/\[1m\]$/, '')
          .replace(/-\d{8}$/, '')
      )

const perMillion = 1_000_000

/** `input` is fresh or written to cache and nothing says which, so the cost is a range over the two prices. */
export const costOf = (tokens: TokenUsage, price: Price) => {
  const settled = tokens.output * price.output + tokens.cached * price.cacheRead

  return {
    low: (settled + tokens.input * price.input) / perMillion,
    high: (settled + tokens.input * price.cacheWrite) / perMillion
  }
}

/** What each Harness's unnamed model is assumed to be, by Harness. */
export type AssumedModels = ReadonlyMap<string, string>

/** The `<harness>=<model>` pairs; undefined when one is not such a pair. */
export const assumedModels = (pairs: readonly string[]): AssumedModels | undefined => {
  const split = pairs.map(pair => /^([^=]+)=(.+)$/.exec(pair))

  return split.includes(null)
    ? undefined
    : new Map(split.flatMap(match => (match?.[1] && match[2] ? [[match[1], match[2]] as const] : [])))
}

const harnessOf = (attempt: SpentAttempt) => attempt.harness ?? 'not recorded'

const assumedFor = (attempt: SpentAttempt, assumed: AssumedModels) =>
  attempt.model === undefined && attempt.harness !== undefined ? assumed.get(attempt.harness) : undefined

const modelOf = (attempt: SpentAttempt, assumed: AssumedModels) => {
  const assumedModel = assumedFor(attempt, assumed)

  return assumedModel === undefined ? (attempt.model ?? 'not recorded') : `${assumedModel} (assumed)`
}

export type Cost = {
  readonly low: number
  readonly high: number
  readonly pricedAttempts: number
  readonly unpricedAttempts: number
  readonly unpricedTokens: number
}

export const totalCost = (attempts: readonly SpentAttempt[], assumed: AssumedModels): Cost => {
  const total = { low: 0, high: 0, pricedAttempts: 0, unpricedAttempts: 0, unpricedTokens: 0 }

  for (const attempt of attempts) {
    const price = priceOf(attempt.model ?? assumedFor(attempt, assumed))

    if (price === undefined) {
      total.unpricedAttempts += 1
      total.unpricedTokens += totalOf(attempt.tokens)
    } else {
      const cost = costOf(attempt.tokens, price)
      total.low += cost.low
      total.high += cost.high
      total.pricedAttempts += 1
    }
  }

  return total
}

const dollars = (value: number) =>
  `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

const dollarRange = (cost: Cost) => {
  const [low, high] = [dollars(cost.low), dollars(cost.high)]

  return low === high ? low : `${low}–${high}`
}

/** A cost in words; unpriced tokens are named, never counted as zero. */
export const costWords = (cost: Cost) => {
  if (cost.pricedAttempts === 0 && cost.unpricedAttempts === 0) return '-'

  if (cost.pricedAttempts === 0) return `unpriced (${number(cost.unpricedTokens)} tokens)`

  return cost.unpricedAttempts === 0
    ? dollarRange(cost)
    : `${dollarRange(cost)} + unpriced (${number(cost.unpricedTokens)} tokens)`
}

type Group = { readonly key: string; readonly attempts: readonly SpentAttempt[]; readonly cost: Cost }

/** The attempts under each of their keys, dearest first; an attempt with several keys is in each one's group. */
const groupsBy = (
  attempts: readonly SpentAttempt[],
  assumed: AssumedModels,
  keys: (attempt: SpentAttempt) => readonly string[]
): Group[] => {
  const held = new Map<string, SpentAttempt[]>()

  for (const attempt of attempts)
    for (const key of keys(attempt)) {
      const group = held.get(key)

      if (group === undefined) held.set(key, [attempt])
      else group.push(attempt)
    }

  return [...held]
    .map(([key, members]) => ({ key, attempts: members, cost: totalCost(members, assumed) }))
    .sort(
      (left, right) =>
        right.cost.high - left.cost.high ||
        right.cost.unpricedTokens - left.cost.unpricedTokens ||
        left.key.localeCompare(right.key)
    )
}

const row = (cells: readonly string[]) => `| ${cells.join(' | ')} |`

const harnessModelTable = (attempts: readonly SpentAttempt[], assumed: AssumedModels) => [
  '## Cost by Harness and model',
  '',
  row(['Harness', 'Model', 'Input', 'Output', 'Cached', 'Attempts', 'Cost']),
  row(['---', '---', '---:', '---:', '---:', '---:', '---:']),
  ...groupsBy(attempts, assumed, attempt => [`${harnessOf(attempt)} | ${modelOf(attempt, assumed)}`]).map(group => {
    const sum = (count: (tokens: TokenUsage) => number) =>
      number(group.attempts.reduce((total, attempt) => total + count(attempt.tokens), 0))

    return row([
      group.key,
      sum(tokens => tokens.input),
      sum(tokens => tokens.output),
      sum(tokens => tokens.cached),
      `${group.attempts.length}`,
      costWords(group.cost)
    ])
  }),
  ''
]

const perHarnessTable = (
  title: string,
  name: string,
  attempts: readonly SpentAttempt[],
  assumed: AssumedModels,
  keys: (attempt: SpentAttempt) => readonly string[]
) => {
  const harnesses = [...new Set(attempts.map(harnessOf))].sort((left, right) => left.localeCompare(right))

  return [
    `## ${title}`,
    '',
    row([name, ...harnesses, 'Total']),
    row(['---', ...harnesses.map(() => '---:'), '---:']),
    ...groupsBy(attempts, assumed, keys).map(group =>
      row([
        group.key,
        ...harnesses.map(harness =>
          costWords(
            totalCost(
              group.attempts.filter(attempt => harnessOf(attempt) === harness),
              assumed
            )
          )
        ),
        costWords(group.cost)
      ])
    ),
    ''
  ]
}

/** A Step's kind: its Loop and its name without the round or item after the colon. */
export const stepKindOf = (attempt: SpentAttempt) => `${attempt.loop} / ${attempt.step.replace(/:.*$/, '')}`

/** Empty when no retry can hold the tokens of the last reported attempt before it. */
const repeatLines = (attempts: readonly SpentAttempt[], assumed: AssumedModels) => {
  const repeats = attempts.flatMap(({ mayRepeat, ...attempt }) =>
    mayRepeat === undefined ? [] : [{ ...attempt, tokens: mayRepeat }]
  )

  return repeats.length === 0
    ? []
    : [
        `Attempts reporting at least what the last reported attempt before them did: ${repeats.length}. An attempt retried before KIT-522 was deployed left its tokens on its retry too, and a retry that reported its own still holds them, so up to ${costWords(totalCost(repeats, assumed))} of these costs may be counted twice.`,
        ''
      ]
}

export const costLines = (input: { readonly attempts: readonly SpentAttempt[]; readonly assumed: AssumedModels }) => {
  const { attempts, assumed } = input

  return [
    '## Cost at list prices',
    '',
    `Total: ${costWords(totalCost(attempts, assumed))}.`,
    '',
    'A cost is a range because recorded input is both fresh input and cache writes: the low end prices it all as fresh input, the high end as the dearest cache write. Tokens of a model with no list price, or of none recorded, are unpriced. Subagents’ tokens are priced at their attempt’s model. OpenAI prices are for short context.',
    '',
    repeatLines(attempts, assumed),
    harnessModelTable(attempts, assumed),
    perHarnessTable('Cost by Step kind', 'Step kind', attempts, assumed, attempt => [stepKindOf(attempt)]),
    perHarnessTable('Cost by Task', 'Task', attempts, assumed, attempt =>
      attempt.tasks.length === 0 ? ['No Task'] : attempt.tasks
    ),
    'A Task’s cost holds its Runs and their Child Runs at any depth, also those on another Task, so rows can overlap and need not add up to the total.',
    ''
  ].flat()
}
