import type { ForgeKind } from '@kitman/core'
import { BadRequestError } from '../http-error'

/** The path segment before a ChangeRequest's number on each forge's web URL; Azure DevOps nests it differently. */
const changeRequestMarker: Record<ForgeKind, string | undefined> = {
  github: 'pull',
  gitlab: 'merge_requests',
  forgejo: 'pulls',
  gitea: 'pulls',
  gitee: 'pulls',
  bitbucket: 'pull-requests',
  'azure-devops': undefined
}

interface ChangeRequestProviderPathInput {
  readonly provider: ForgeKind
  readonly owner: string
  readonly repositoryName: string
  readonly pathname: string
  readonly externalId: string
  readonly errorSubject: 'ChangeRequest' | 'Provider ChangeRequest'
}

function normalizedRepositoryName(value: string) {
  return value.endsWith('.git') ? value.slice(0, -4) : value
}

function decodedPathSegments(pathname: string, errorSubject: ChangeRequestProviderPathInput['errorSubject']) {
  try {
    return pathname
      .split('/')
      .filter(segment => segment.length > 0)
      .map(decodeURIComponent)
  } catch {
    throw new BadRequestError(`${errorSubject} URL path must be valid percent-encoding`)
  }
}

export function assertChangeRequestProviderPath(input: ChangeRequestProviderPathInput) {
  const ownerSegments = input.owner.split('/').filter(segment => segment.length > 0)
  const pathSegments = decodedPathSegments(input.pathname, input.errorSubject)
  const repositoryIndex = ownerSegments.length
  const repositoryName = pathSegments[repositoryIndex]
  const expectedPrefix = [...ownerSegments, input.repositoryName]
  const prefixMatches = expectedPrefix.every((segment, index) => pathSegments[index] === segment)

  if (
    !prefixMatches ||
    normalizedRepositoryName(repositoryName ?? '') !== normalizedRepositoryName(input.repositoryName)
  ) {
    throw new BadRequestError(`${input.errorSubject} URL path must match provider owner and repository`)
  }

  let markerIndex = repositoryIndex + 1

  if (input.provider === 'gitlab' && pathSegments[markerIndex] === '-') markerIndex += 1
  const expectedMarker = changeRequestMarker[input.provider]

  if (expectedMarker === undefined || pathSegments[markerIndex] !== expectedMarker) {
    throw new BadRequestError(`${input.errorSubject} URL path must be a provider change request URL`)
  }

  if (pathSegments[markerIndex + 1] !== input.externalId) {
    throw new BadRequestError(`${input.errorSubject} URL path must match provider external ID`)
  }
}
