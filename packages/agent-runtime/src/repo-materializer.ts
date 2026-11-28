import type { RepoBinding } from '@kitman/core'
import * as Data from 'effect/Data'

export class RepoMaterializationError extends Data.TaggedError('RepoMaterializationError')<{
  readonly message: string
}> {}

export function repositoryUrl(repoBinding: Pick<RepoBinding, 'repositoryUrl' | 'host' | 'owner' | 'name'>) {
  return repoBinding.repositoryUrl ?? `https://${repoBinding.host}/${repoBinding.owner}/${repoBinding.name}.git`
}
