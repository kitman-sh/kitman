import type { RepoBinding } from '@kitman/core'

type Repository = Pick<RepoBinding, 'provider' | 'host' | 'owner' | 'name' | 'repositoryUrl' | 'defaultTargetBranch'>

const repositoryPage = ({ provider, host, owner, name, repositoryUrl }: Repository) => {
  if (repositoryUrl !== undefined && /^https?:\/\//u.test(repositoryUrl))
    return repositoryUrl.replace(/(?:\.git)?\/?$/u, '')

  return provider === 'generic_git' ? undefined : `https://${host}/${owner}/${name}`
}

const urlPath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

/**
 * Where a person reads a repository's config: `file` on its default target branch, or the repository's page where
 * Kitman does not know the file or the address its forge gives files; none for a remote without a page.
 */
export const repositoryConfigLink = (repository: Repository, file: string | undefined) => {
  const page = repositoryPage(repository)

  if (page === undefined || file === undefined) return page

  const at = `${urlPath(repository.defaultTargetBranch)}/${urlPath(file)}`

  if (repository.provider === 'gitlab') return `${page}/-/blob/${at}`

  // The API reports forges besides GitLab as GitHub, so only the host tells which this is.
  return repository.host === 'github.com' ? `${page}/blob/${at}` : page
}
