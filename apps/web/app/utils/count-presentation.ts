export type CountConfidence = 'unknown' | 'bounded' | 'exact'

type CountOptions = {
  readonly confidence: CountConfidence
  readonly noun: string
}

export function presentCount(count: number, options: CountOptions): string {
  if (options.confidence === 'unknown') return '—'

  if (options.confidence === 'bounded') return `${count} ${options.noun} shown`

  return `${count} ${options.noun}`
}
