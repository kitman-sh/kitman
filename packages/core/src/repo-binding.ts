import * as Schema from 'effect/Schema'
import * as RuntimeType from './runtime-type'
import { Id, Timestamp } from './common'

/** The forges Kitman reaches through `forges`. */
export const ForgeKinds = ['github', 'gitlab', 'forgejo', 'gitea', 'gitee', 'bitbucket', 'azure-devops'] as const

export const ForgeKind = Schema.Literals(ForgeKinds)

export const ForgeLabels: Readonly<Record<(typeof ForgeKinds)[number], string>> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  forgejo: 'Forgejo',
  gitea: 'Gitea',
  gitee: 'Gitee',
  bitbucket: 'Bitbucket',
  'azure-devops': 'Azure DevOps'
}

export const RepoBindingProviders = [...ForgeKinds, 'generic_git'] as const

export const RepoBindingCredentialProviderTypes = ['env', 'file', 'exec'] as const

export const RepoBindingPathPrefixPattern = '^(?!/)(?!.*\\\\)(?!.*(?:^|/)\\.\\.?(?:/|$))(?!.*//)\\S+$'

export const RepoBindingProvider = Schema.Literals(RepoBindingProviders)

const RepoBindingStatus = Schema.Union([Schema.Literal('active'), Schema.Literal('disabled')])

export const RepoBindingCredentialProviderType = Schema.Union([
  Schema.Literal('env'),
  Schema.Literal('file'),
  Schema.Literal('exec')
])

const RepoBindingAccessMode = Schema.Union([
  Schema.Literal('local_checkout'),
  Schema.Literal('managed_clone'),
  Schema.Literal('runner_secret_provider')
])

export const RepoBindingCredentialRef = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('none') }),
  Schema.Struct({ kind: Schema.Literal('local_env'), envName: Schema.String.check(Schema.isMinLength(1)) }),
  Schema.Struct({
    kind: Schema.Literal('runner_secret'),
    runnerSecretName: Schema.String.check(Schema.isMinLength(1)),
    providerType: RepoBindingCredentialProviderType
  }),
  Schema.Struct({ kind: Schema.Literal('ssh_agent') })
])

export const RepoBinding = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  provider: RepoBindingProvider,
  host: Schema.String.check(Schema.isMinLength(1)),
  owner: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String.check(Schema.isMinLength(1)),
  repositoryUrl: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  pathPrefix: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isPattern(new RegExp(RepoBindingPathPrefixPattern, 'u')))
  ),
  defaultTargetBranch: Schema.String.check(Schema.isMinLength(1)),
  expectedBranch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  expectedCommitSha: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  credentialRefs: Schema.Array(RepoBindingCredentialRef),
  status: RepoBindingStatus,
  webhook: Schema.optionalKey(
    Schema.Struct({
      /** `unavailable`: the forge makes no webhooks Kitman can use, so no Task automation follows its events. */
      status: Schema.Literals(['active', 'missing', 'unavailable']),
      message: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240)))
    })
  ),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

/**
 * Whether a repository resolves checks at its default target branch: `none` when it has no `kitman.config.ts`, no
 * conventional task and no approved check, so Kitman offers to file a Task that makes it ready for agents; `unknown`
 * when its forge could not be read.
 */
export const RepositoryReadiness = Schema.Struct({
  checks: Schema.Literals(['resolved', 'none', 'unknown']),
  /** Where the resolved checks come from, such as `kitman.config.ts` or `mise.toml`. */
  sources: Schema.Array(Schema.String)
})

export type RepositoryReadiness = (typeof RepositoryReadiness)['Type']

export const RepoBindingCreate = Schema.Struct({
  /** The owning Team; the Workspace owns the repository when absent. */
  teamId: Schema.optionalKey(Id),
  provider: RepoBindingProvider,
  host: Schema.String.check(Schema.isMinLength(1)),
  owner: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String.check(Schema.isMinLength(1)),
  repositoryUrl: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  pathPrefix: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isPattern(new RegExp(RepoBindingPathPrefixPattern, 'u')))
  ),
  defaultTargetBranch: Schema.String.check(Schema.isMinLength(1)),
  expectedBranch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  expectedCommitSha: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  credentialRefs: Schema.optionalKey(Schema.Array(RepoBindingCredentialRef))
})

export const RepoBindingTargetOverride = Schema.Struct({
  targetBranch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

export const RepoBindingList = Schema.Struct({ items: Schema.Array(RepoBinding) })

export const RunnerRepoBindingCapability = Schema.Struct({
  repoBindingId: Id,
  provider: RepoBindingProvider,
  host: Schema.String.check(Schema.isMinLength(1)),
  accessModes: Schema.Array(RepoBindingAccessMode),
  credentialProviderTypes: Schema.Array(RepoBindingCredentialProviderType),
  authenticated: Schema.Boolean,
  canPush: Schema.optionalKey(Schema.Boolean)
})

export type RepoBindingProvider = (typeof RepoBindingProvider)['Type']

export type ForgeKind = (typeof ForgeKind)['Type']

type RepoBindingStatus = (typeof RepoBindingStatus)['Type']

export type RepoBindingCredentialProviderType = (typeof RepoBindingCredentialProviderType)['Type']

type RepoBindingAccessMode = (typeof RepoBindingAccessMode)['Type']

export type RepoBindingCredentialRef = (typeof RepoBindingCredentialRef)['Type']

export type RepoBinding = (typeof RepoBinding)['Type']

export type RepoBindingCreate = (typeof RepoBindingCreate)['Type']

export type RepoBindingTargetOverride = (typeof RepoBindingTargetOverride)['Type']

export type RepoBindingList = (typeof RepoBindingList)['Type']

export type RunnerRepoBindingCapability = (typeof RunnerRepoBindingCapability)['Type']

export function normalizeRepoBindingPathPrefix(value: string): string | undefined {
  if (value.length === 0 || value.trim() !== value) return undefined

  if (value.startsWith('/') || value.includes('\\') || value.includes('//') || /\s/.test(value)) return undefined
  const segments = value.split('/')

  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return undefined

  return value
}

export function findForbiddenRepoBindingSecretPath<ValueType>(value: ValueType): string | undefined {
  return findForbiddenRepoBindingValuePath(value, [])
}

function findForbiddenRepoBindingValuePath<ValueType>(value: ValueType, path: readonly string[]): string | undefined {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findForbiddenRepoBindingValuePath(item, [...path, String(index)])

      if (found !== undefined) return found
    }

    return undefined
  }

  if (!RuntimeType.isObject(value) || value === null) return forbiddenRepoBindingStringPath(value, path)

  for (const key of Object.keys(value)) {
    const nextPath = [...path, key]
    const item = Object.getOwnPropertyDescriptor(value, key)?.value

    if (isForbiddenSecretKey(key)) return nextPath.join('.')

    if (key === 'repositoryUrl' && RuntimeType.isString(item) && repositoryUrlContainsCredentials(item))
      return nextPath.join('.')
    const found = findForbiddenRepoBindingValuePath(item, nextPath)

    if (found !== undefined) return found
  }

  return undefined
}

function forbiddenRepoBindingStringPath<ValueType>(value: ValueType, path: readonly string[]) {
  if (!RuntimeType.isString(value)) return
  const key = path[path.length - 1] ?? ''

  if (isSecretValueKey(key) && /secret|token|password|private|ghp_|glpat-|sk-[A-Za-z0-9_-]{8,}/i.test(value))
    return path.join('.')

  if (/ghp_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{8,}/.test(value)) return path.join('.')
}

function repositoryUrlContainsCredentials(value: string) {
  try {
    const url = new URL(value)

    return url.username.length > 0 || url.password.length > 0
  } catch {
    return false
  }
}

function isForbiddenSecretKey(key: string) {
  return /^(password|token|privateKey|secretValue|apiKey|accessKey|credentialValue|sourceSnapshot|rawSource)$/i.test(
    key
  )
}

function isSecretValueKey(key: string) {
  return /^(value|secretValue)$/i.test(key)
}
