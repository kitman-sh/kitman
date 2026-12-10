import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'

/** Where a repository declares the services its checks need, relative to its root. */
export const checkServicesFile = '.kitman/checks.json'

const CheckServices = Schema.Struct({
  services: Schema.Array(Schema.Literal('postgres')),
  /** The approved checks, by name, that use the services, so a failure of theirs may be the service's. */
  checks: Schema.optionalKey(Schema.Array(Schema.String))
})

const decodeCheckServices = (declaration: string) =>
  Option.getOrUndefined(Schema.decodeOption(Schema.fromJsonString(CheckServices))(declaration))

/** The services `checkServicesFile` asks for: none without the file, `undefined` when it says something else. */
export function checkServices(declaration: string | undefined): readonly 'postgres'[] | undefined {
  if (declaration === undefined) return []
  const decoded = decodeCheckServices(declaration)

  return decoded === undefined ? undefined : [...new Set(decoded.services)]
}

/** The checks `checkServicesFile` names as using the services it asks for; none when it asks for none. */
export function serviceChecks(declaration: string | undefined): readonly string[] {
  const decoded = declaration === undefined ? undefined : decodeCheckServices(declaration)

  return decoded === undefined || decoded.services.length === 0 ? [] : [...new Set(decoded.checks ?? [])]
}
