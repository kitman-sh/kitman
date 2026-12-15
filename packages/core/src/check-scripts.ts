import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'

/** Where a repository declares the services and changed-mode rules its checks use, relative to its root. */
export const checkServicesFile = '.kitman/checks.json'

/** Per-check changed-mode configuration in `.kitman/checks.json`. */
export const CheckRule = Schema.Struct({
  changedCommand: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  paths: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1))))
})

export type CheckRule = typeof CheckRule.Type

const CheckServices = Schema.Struct({
  services: Schema.optionalKey(Schema.Array(Schema.Literal('postgres'))),
  /** The approved checks, by name, that use the services, so a failure of theirs may be the service's. */
  checks: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Per-check changed-mode rules (`changedCommand`, `paths` globs), keyed by check name. */
  rules: Schema.optionalKey(Schema.Record(Schema.String, CheckRule))
})

const decodeCheckServices = (declaration: string) =>
  Option.getOrUndefined(Schema.decodeOption(Schema.fromJsonString(CheckServices))(declaration))

/** The services `checkServicesFile` asks for: none without the file, `undefined` when it says something else. */
export function checkServices(declaration: string | undefined): readonly 'postgres'[] | undefined {
  if (declaration === undefined) return []
  const decoded = decodeCheckServices(declaration)

  return decoded === undefined ? undefined : [...new Set(decoded.services ?? [])]
}

/** The checks `checkServicesFile` names as using the services it asks for; none when it asks for none. */
export function serviceChecks(declaration: string | undefined): readonly string[] {
  const decoded = declaration === undefined ? undefined : decodeCheckServices(declaration)
  const services = decoded?.services ?? []

  return decoded === undefined || services.length === 0 ? [] : [...new Set(decoded.checks ?? [])]
}

/** Per-check changed-mode rules from `checkServicesFile`, keyed by check name. */
export function checkRules(declaration: string | undefined): Readonly<Record<string, CheckRule>> {
  const decoded = declaration === undefined ? undefined : decodeCheckServices(declaration)

  return decoded?.rules ?? {}
}
