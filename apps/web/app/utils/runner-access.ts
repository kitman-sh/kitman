import type { ForgeConnection, RepoBinding, RepoTokenPurpose, RepoTokenSummary, RunnerAccess } from '@kitman/core'
import {
  enteredTokenNeeds,
  gitlabPermissionLabels,
  gitlabRepositoryTokenPageUrl,
  gitlabTokenReadsItself,
  RepoTokenPurposes
} from '@kitman/core/browser'
import { formatKitmanDate } from '~~/shared/types/date-format'

export interface EnteredToken extends RepoTokenSummary {
  readonly ended: boolean
}

export interface RepositoryAccess {
  readonly binding: RepoBinding
  readonly repository: string
  /** Absent until Kitman has read the GitLab's version, and while no connection to it works. */
  readonly access: RunnerAccess | undefined
  /** Absent when they could not be read. */
  readonly tokens: readonly EnteredToken[] | undefined
  /** The purposes that take a token here and have none that still works. */
  readonly enterable: readonly RepoTokenPurpose[]
  readonly replaceable: readonly RepoTokenPurpose[]
}

const sameHost = (one: string, other: string) => one.toLowerCase() === other.toLowerCase()

/**
 * The active repositories Runners reach through `connection`: a repository takes the first made one at its host.
 * Undefined when that is `connection` and `bindings` is not read.
 */
export const repositoriesOf = (
  connection: ForgeConnection,
  connections: readonly ForgeConnection[],
  bindings: readonly RepoBinding[] | undefined
) => {
  const [first] = connections
    .filter(
      item => item.provider === 'gitlab' && item.status !== 'disconnected' && sameHost(item.host, connection.host)
    )
    .toSorted(
      (one, other) =>
        Number(other.status === 'connected') - Number(one.status === 'connected') ||
        one.createdAt.localeCompare(other.createdAt) ||
        one.id.localeCompare(other.id)
    )

  return first?.id === connection.id
    ? bindings?.filter(
        binding =>
          binding.provider === 'gitlab' && binding.status === 'active' && sameHost(binding.host, connection.host)
      )
    : []
}

/** What the API takes a token for: a GitLab that makes no fine-grained tokens limits none to what an agent may do. */
const purposesAt = ({ status, makesRunnerTokens }: ForgeConnection) =>
  status !== 'connected' || makesRunnerTokens === undefined
    ? []
    : RepoTokenPurposes.filter(purpose => makesRunnerTokens || enteredTokenNeeds[purpose].scope !== undefined)

/** When what Runners use ends: at once where it is missing, never where nothing says so. */
const endOf = ({ access, tokens }: RepositoryAccess) => {
  if (access?.state === 'missing') return Number.NEGATIVE_INFINITY

  if (access?.state === 'connection') return Date.parse(access.endsAt)

  if (access?.state !== 'entered') return Number.POSITIVE_INFINITY

  return Math.min(
    ...(tokens ?? []).flatMap(token =>
      token.purpose === 'agent' || token.endsAt === undefined ? [] : [Date.parse(token.endsAt)]
    )
  )
}

const byEnd = (one: RepositoryAccess, other: RepositoryAccess) => {
  const [first, second] = [endOf(one), endOf(other)]

  return first === second ? one.repository.localeCompare(other.repository) : first < second ? -1 : 1
}

/** Those that lack a token first, then those whose access ends soonest. */
export const repositoryAccessRows = (
  bindings: readonly RepoBinding[],
  tokensOf: ReadonlyMap<string, readonly RepoTokenSummary[] | undefined>,
  connection: ForgeConnection,
  now: number
): readonly RepositoryAccess[] =>
  bindings
    .map(binding => {
      const tokens = tokensOf
        .get(binding.id)
        ?.map(token => ({ ...token, ended: token.endsAt !== undefined && Date.parse(token.endsAt) <= now }))

      const works = (purpose: RepoTokenPurpose) =>
        tokens?.some(token => token.purpose === purpose && !token.ended) === true

      const purposes = purposesAt(connection)

      return {
        binding,
        repository: `${binding.owner}/${binding.name}`,
        access: binding.runnerAccess,
        tokens,
        enterable: purposes.filter(purpose => !works(purpose)),
        replaceable: purposes.filter(works)
      }
    })
    .toSorted(byEnd)

export const purposeDescriptions: Readonly<Record<RepoTokenPurpose, string>> = {
  fetch: 'Runners clone and fetch the code with it',
  push: 'Runners push their branches with it',
  agent: 'Agents in virtual machines read the project and create work items with it'
}

interface TokenInstructions {
  readonly fineGrained: boolean
  /** Each as GitLab's API names it, with its label on the fine-grained token page and whether it is on the person's own account. */
  readonly permissions: readonly { readonly id: string; readonly label?: string; readonly onAccount?: true }[]
  readonly page: string
}

export const tokenInstructions = (
  connection: ForgeConnection,
  binding: RepoBinding,
  purpose: RepoTokenPurpose
): TokenInstructions => {
  const fineGrained = connection.makesRunnerTokens === true
  const { permissions, scope } = enteredTokenNeeds[purpose]

  return {
    fineGrained,
    permissions: fineGrained
      ? [
          ...permissions.map(id => ({ id, label: gitlabPermissionLabels[id] })),
          { id: gitlabTokenReadsItself.permission, label: gitlabTokenReadsItself.label, onAccount: true }
        ]
      : scope === undefined
        ? []
        : [{ id: scope }],
    page: gitlabRepositoryTokenPageUrl(connection.host, binding, fineGrained)
  }
}

export const removalConsequence = (
  { repository, access }: Pick<RepositoryAccess, 'repository' | 'access'>,
  token: EnteredToken,
  fineGrained: boolean | undefined
) => {
  if (token.ended) return 'This token has ended already, so nothing more stops.'

  if (token.purpose === 'agent')
    return `Kitman makes a token for agents instead. If this GitLab refuses to, agents can no longer read ${repository} at its forge.`

  const transfer = `${token.purpose === 'push' ? 'push to' : 'fetch'} ${repository} until someone enters another`

  if (fineGrained === true)
    return `Kitman makes a token for each ${token.purpose} instead. If this GitLab refuses to, Runners can no longer ${transfer}.`

  if (access?.state === 'connection')
    return `Runners use the connection's own token until ${formatKitmanDate(access.endsAt, 'date')}. After that they can no longer ${transfer}.`

  if (access?.state === 'missing') return `Runners can no longer ${transfer}.`

  return `Runners can no longer ${transfer}, unless the connection's own token still stands in.`
}
