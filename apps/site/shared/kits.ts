import * as Schema from 'effect/Schema'

/** A Kit on the Kits page. Add yours to `content/kits.json` in a pull request. */
export const Kit = Schema.Struct({
  /** Its name on npm, which `kitman kit add` takes. */
  name: Schema.String.check(Schema.isPattern(/^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/u)),
  title: Schema.NonEmptyString,
  /** Who makes it. */
  by: Schema.NonEmptyString,
  /** What it holds, in a line or two. */
  says: Schema.NonEmptyString,
  /** Where to read its source. */
  source: Schema.String.check(Schema.isPattern(/^https:\/\/\S+$/u)),
  /** It comes with Kitman, so nobody has to add it. */
  included: Schema.optionalKey(Schema.Literal(true))
})

export type Kit = typeof Kit.Type
