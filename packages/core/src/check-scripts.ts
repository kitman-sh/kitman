import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { decodeJsonStringOption } from './json'
import { isJsonObject } from './runtime-type'
import type { ApprovedCheck } from './work-unit'

const verificationScripts = ['typecheck', 'type-check', 'lint', 'test', 'check']

/** The check scripts a package.json declares, run with the package manager the repository's root lockfile names. */
export function declaredChecks(manifest: string | undefined, rootFiles: readonly string[]): ApprovedCheck[] {
  const value = manifest === undefined ? undefined : Option.getOrUndefined(decodeJsonStringOption(manifest))
  const scripts = isJsonObject(value) && isJsonObject(value.scripts) ? value.scripts : {}
  const has = (file: string) => rootFiles.includes(file)

  const runner =
    has('bun.lock') || has('bun.lockb')
      ? 'bun run'
      : has('pnpm-lock.yaml')
        ? 'pnpm run'
        : has('yarn.lock')
          ? 'yarn'
          : 'npm run'

  return verificationScripts.flatMap(name => (name in scripts ? [{ name, command: `${runner} ${name}` }] : []))
}

/** What installs a repository's dependencies from its root lockfile, so its checks can run; none without a manifest. */
export function installCommand(rootFiles: readonly string[]): string | undefined {
  const has = (file: string) => rootFiles.includes(file)

  if (has('bun.lock') || has('bun.lockb')) return 'bun install --frozen-lockfile'

  if (has('pnpm-lock.yaml')) return 'pnpm install --frozen-lockfile'

  if (has('yarn.lock')) return 'yarn install'

  if (has('package-lock.json')) return 'npm ci'

  return has('package.json') ? 'npm install' : undefined
}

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
