import * as Schema from 'effect/Schema'

/** 2 to 7 characters: an uppercase letter, then uppercase letters or digits. */
export const TeamKey = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9]{1,6}$/)).pipe(Schema.brand('TeamKey'))

export type TeamKey = typeof TeamKey.Type

const maxLength = 7

/**
 * A key for a Team named `name`: its initials, or the first letters of a one-word name, made unique against `taken`
 * with digits. The Teams migration derives keys the same way in SQL.
 */
export const deriveTeamKey = (name: string, taken: ReadonlySet<string>): TeamKey => {
  const words = name
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(word => word.length > 0)

  const initials = (words.length >= 2 ? words.map(word => word[0]).join('') : (words[0] ?? '').slice(0, 3))
    .replace(/^[0-9]+/, '')
    .slice(0, maxLength)

  const base = initials.length >= 2 ? initials : `${words.join('').replace(/^[0-9]+/, '')}TEAM`.slice(0, 3)

  let key = base

  for (let suffix = 2; taken.has(key); suffix++) key = `${base.slice(0, maxLength - String(suffix).length)}${suffix}`

  return TeamKey.make(key)
}
