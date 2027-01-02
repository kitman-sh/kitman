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

/** What a git transfer of a Runner does. */
export const ForgeTransferPurpose = Schema.Literals(['fetch', 'push'])

export type ForgeTransferPurpose = (typeof ForgeTransferPurpose)['Type']

/** What a token a person enters for a repository is for: a Runner's git transfers, or an agent's use of its forge. */
export const RepoTokenPurposes = ['fetch', 'push', 'agent'] as const

/**
 * What a Runner asks a forge credential for: `push` only for a Work Unit with a write checkout, and `agent`, to read
 * the repository and comment there, only for an agent Step.
 */
export const ForgeAccessPurpose = Schema.Literals(RepoTokenPurposes)

export type ForgeAccessPurpose = (typeof ForgeAccessPurpose)['Type']

export const RepoTokenPurpose = Schema.Literals(RepoTokenPurposes)

export type RepoTokenPurpose = (typeof RepoTokenPurpose)['Type']

/** Each permission of a fine-grained GitLab token that a purpose needs, as GitLab's token page names it. */
export const gitlabPermissionLabels = {
  download_code: 'Code: Download',
  push_code: 'Code: Push',
  read_project: 'Project: Read',
  read_merge_request: 'Merge Request: Read',
  create_work_item: 'Work Item: Create'
} as const

/** The one permission on its person's account a fine-grained token needs, for GitLab to tell it what it may do. */
export const gitlabTokenReadsItself = {
  permission: 'read_personal_access_token',
  label: 'Personal Access Token: Read'
} as const

/** The permission of a fine-grained token, made or entered, that each git transfer needs. */
export const gitlabTransferPermissions = {
  fetch: 'download_code',
  push: 'push_code'
} as const satisfies Record<ForgeTransferPurpose, keyof typeof gitlabPermissionLabels>

/**
 * What an entered token must hold for each purpose: the `permissions` of a fine-grained token, from GitLab 19.2, or the
 * `scope` of a project access token on an older one, which limits no token to what an agent may do.
 */
export const enteredTokenNeeds = {
  fetch: { permissions: [gitlabTransferPermissions.fetch], scope: 'read_repository' },
  push: { permissions: [gitlabTransferPermissions.push], scope: 'write_repository' },
  agent: {
    permissions: ['read_project', gitlabTransferPermissions.fetch, 'read_merge_request', 'create_work_item'],
    scope: undefined
  }
} as const satisfies Record<
  RepoTokenPurpose,
  { permissions: readonly (keyof typeof gitlabPermissionLabels)[]; scope: string | undefined }
>

/** What a GitHub installation token for an agent may do. A pull request's comments are an issue's there. */
export const githubAgentPermissions = {
  contents: 'read',
  issues: 'write',
  pull_requests: 'read',
  checks: 'read',
  actions: 'read'
} as const

/** The command that enters a repository's token, as a person runs it. */
export const repoTokenSetCommand = (repository: string, purpose: string) =>
  `<command> | kitman repo token set ${repository} --purpose ${purpose}`

export const repoTokenPurposeRefused = 'A token is for fetch, push or agent'

/**
 * What a Runner's transfers of a GitLab repository use: a token Kitman makes for each, one a person `entered` for each
 * purpose, or the `connection`'s own until `endsAt`. `missing`: those for `purposes` fail until a person enters one.
 */
export const RunnerAccess = Schema.Union([
  Schema.Struct({ state: Schema.Literals(['made', 'entered']) }),
  Schema.Struct({ state: Schema.Literal('missing'), purposes: Schema.Array(ForgeTransferPurpose) }),
  Schema.Struct({ state: Schema.Literal('connection'), endsAt: Timestamp })
])

export type RunnerAccess = (typeof RunnerAccess)['Type']

/** A token entered for a repository, as anyone who may enter one sees it: never the token. */
export const RepoTokenSummary = Schema.Struct({
  purpose: RepoTokenPurpose,
  enteredByUserId: Id,
  enteredAt: Timestamp,
  /** Absent for a token that has no end. */
  endsAt: Schema.optionalKey(Timestamp)
})

export type RepoTokenSummary = (typeof RepoTokenSummary)['Type']

export const RepoTokenList = Schema.Struct({ items: Schema.Array(RepoTokenSummary) })

export type RepoTokenList = (typeof RepoTokenList)['Type']

export const repoTokenSetRefused = 'A token is 1 to 4096 characters without spaces'

/** Enters a repository's token for one purpose; a refusal never quotes the token. */
export const RepoTokenSet = Schema.Struct({
  token: Schema.String.check(Schema.isPattern(new RegExp('^[\\x21-\\x7e]+$', 'u')), Schema.isMaxLength(4096))
})

export type RepoTokenSet = (typeof RepoTokenSet)['Type']

/** Recorded when someone declines the Surface onboarding offer for a RepoBinding. */
export const SurfaceOffer = Schema.Struct({
  declined: Schema.Literal(true),
  /** The person who answered. */
  by: Schema.String.check(Schema.isMinLength(1)),
  at: Timestamp
})

export type SurfaceOffer = (typeof SurfaceOffer)['Type']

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
  /** Absent for other forges, a repository no connection reaches, and until Kitman has read its GitLab's version. */
  runnerAccess: Schema.optionalKey(RunnerAccess),
  /** Set when someone declined Kitman's offer to add a Surface for this repository; null when not declined. */
  surfaceOffer: Schema.optionalKey(Schema.NullOr(SurfaceOffer)),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

/** Frontend frameworks and desktop shells Kitman detects to offer adding a Surface during onboarding. */
export const RepositoryFrontendKinds = ['nuxt', 'next', 'vite', 'sveltekit', 'astro', 'tauri', 'electron'] as const

export const RepositoryFrontendKind = Schema.Literals(RepositoryFrontendKinds)

export type RepositoryFrontendKind = (typeof RepositoryFrontendKind)['Type']

export const RepositoryFrontend = Schema.Struct({
  /** Repository-relative directory holding the app; empty string for the repository root. */
  directory: Schema.String,
  kind: RepositoryFrontendKind
})

export type RepositoryFrontend = (typeof RepositoryFrontend)['Type']

/** The last forge reading stored on a RepoBinding, used when the forge cannot be reached. */
export const RepositoryReadinessReading = Schema.Struct({
  frontends: Schema.Array(RepositoryFrontend),
  hasSurface: Schema.Boolean,
  checks: Schema.optionalKey(Schema.Literals(['resolved', 'none'])),
  sources: Schema.optionalKey(Schema.Array(Schema.String)),
  readAt: Timestamp
})

export type RepositoryReadinessReading = (typeof RepositoryReadinessReading)['Type']

/** Whether to offer adding a Surface given detected frontends, profile surface presence, and any recorded refusal. */
export const shouldOfferSurface = (input: {
  readonly frontends: readonly RepositoryFrontend[]
  readonly hasSurface: boolean
  readonly surfaceOffer?: SurfaceOffer | null | undefined
}) => input.frontends.length > 0 && !input.hasSurface && input.surfaceOffer?.declined !== true

/**
 * Whether a repository resolves checks at its default target branch: `none` when it has no `kitman.config.ts` and no
 * conventional task, so Kitman offers to file a Task that makes it ready for agents; `unknown`
 * when its forge could not be read. Also reports detected frontends and whether to offer adding a Surface.
 */
export const RepositoryReadiness = Schema.Struct({
  checks: Schema.Literals(['resolved', 'none', 'unknown']),
  /** Where the resolved checks come from, such as `kitman.config.ts` or `mise.toml`. */
  sources: Schema.Array(Schema.String),
  /** Frontend apps found in the repository tree (excluding dependencies and build output). */
  frontends: Schema.optionalKey(Schema.Array(RepositoryFrontend)),
  /** Whether the resolved Repository Profile (with `extends`) declares at least one Surface. */
  hasSurface: Schema.optionalKey(Schema.Boolean),
  /** True when a frontend was found, no Surface is declared, and the offer has not been declined on the RepoBinding. */
  offerSurface: Schema.optionalKey(Schema.Boolean),
  /** When the forge reading behind this answer was taken. */
  readAt: Schema.optionalKey(Timestamp)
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
