import * as Schema from 'effect/Schema'

/** The CalVer formats a Release reads, such as `YYYY.MM.MICRO` or `YY.0M.MICRO`; MICRO ends the format. */
export const CalverFormat = Schema.String.check(
  Schema.isMaxLength(40),
  Schema.isPattern(/^(?:YYYY|YY|0Y|MM|0M|DD|0D|[.-])+MICRO$/u)
)

export const calverTokens = /YYYY|YY|0Y|MM|0M|DD|0D|MICRO/gu

type CalverToken = 'YYYY' | 'YY' | '0Y' | 'MM' | '0M' | 'DD' | '0D' | 'MICRO'

const tokenPatterns = {
  YYYY: '(\\d{4})',
  YY: '([1-9]?\\d)',
  '0Y': '(\\d{2})',
  MM: '([1-9]|1[0-2])',
  '0M': '(0[1-9]|1[0-2])',
  DD: '([1-9]|[12]\\d|3[01])',
  '0D': '(0[1-9]|[12]\\d|3[01])',
  MICRO: '(0|[1-9]\\d*)'
} satisfies Record<CalverToken, string>

const isCalverToken = (token: string): token is CalverToken => Object.hasOwn(tokenPatterns, token)

/** The numbers of `version` as a tag `format` gives, in the format's order; undefined when it is not one. */
export const calverNumbers = (format: string, version: string): readonly number[] | undefined => {
  const pattern = format
    .replaceAll('.', '\\.')
    .replaceAll(calverTokens, token => (isCalverToken(token) ? tokenPatterns[token] : token))

  const matched = new RegExp(`^${pattern}$`, 'u').exec(version)

  return matched === null ? undefined : matched.slice(1).map(Number)
}

/** Orders CalVer numbers read from one format: by each number in the format's order. */
export const compareCalver = (a: readonly number[], b: readonly number[]) => {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)

    if (difference !== 0) return difference
  }

  return 0
}
