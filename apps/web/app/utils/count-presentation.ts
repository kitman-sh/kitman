export type CountConfidence = 'unknown' | 'bounded' | 'exact'

type CountOptions = {
  readonly confidence: CountConfidence
  readonly noun: string
}

type RatioOptions = {
  readonly adjective: string
  readonly confidence: CountConfidence
}

export function presentCount(count: number, options: CountOptions): string {
  if (options.confidence === 'unknown') return '—'

  if (options.confidence === 'bounded') return `${count} ${options.noun} shown`

  return `${count} ${options.noun}`
}

export function presentRatio(numerator: number, denominator: number, options: RatioOptions): string {
  if (options.confidence === 'unknown') return '—'

  if (options.confidence === 'bounded') return `${numerator} of ${denominator} shown ${options.adjective}`

  return `${numerator} of ${denominator} ${options.adjective}`
}
