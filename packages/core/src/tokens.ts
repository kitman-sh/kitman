import * as Schema from 'effect/Schema'

const TokenCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** The tokens a Harness's session reported its model spent: `input` read fresh or written to cache, `cached` read from cache. */
export const TokenUsage = Schema.Struct({ input: TokenCount, output: TokenCount, cached: TokenCount })

export type TokenUsage = (typeof TokenUsage)['Type']

/** What an agent Step's attempt spent, or `none` when its Harness's session reported no usage. */
export const AttemptTokens = Schema.Union([TokenUsage, Schema.Literal('none')])

export type AttemptTokens = (typeof AttemptTokens)['Type']

const sum = (usages: readonly TokenUsage[]): TokenUsage | undefined =>
  usages.length === 0
    ? undefined
    : usages.reduce((total, usage) => ({
        input: total.input + usage.input,
        output: total.output + usage.output,
        cached: total.cached + usage.cached
      }))

/** The tokens these attempts' Harnesses reported, added up; undefined when none reported any. */
export const tokensSpent = (attempts: ReadonlyArray<AttemptTokens | undefined>) =>
  sum(attempts.filter((tokens): tokens is TokenUsage => tokens !== undefined && tokens !== 'none'))

const TokenTotalCount = Schema.String.check(Schema.isPattern(/^(?:0|[1-9][0-9]*)$/))

/**
 * Tokens added up across a Run and its Child Runs, each count in decimal digits: such a total can pass what a JSON
 * number holds exactly.
 */
export const TokenTotal = Schema.Struct({ input: TokenTotalCount, output: TokenTotalCount, cached: TokenTotalCount })

export type TokenTotal = (typeof TokenTotal)['Type']

type Counted = { readonly [Count in keyof TokenUsage]: number | string }

/** These counts added up exactly; undefined when none are given. */
export const tokenTotal = (usages: ReadonlyArray<Counted | undefined>): TokenTotal | undefined => {
  const given = usages.filter(usage => usage !== undefined)

  if (given.length === 0) return undefined
  const added = (count: keyof TokenUsage) => given.reduce((total, usage) => total + BigInt(usage[count]), 0n).toString()

  return { input: added('input'), output: added('output'), cached: added('cached') }
}

/** A count of tokens, or a total's, as `1,234,567`. */
export const tokenCountWords = (count: number | string) => BigInt(count).toLocaleString('en-US')
