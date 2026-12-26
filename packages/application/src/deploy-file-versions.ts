import type { DeployFile, DeployFileVersion, ForgeKind, ReleasedTag } from '@kitman/core'
import { redactCredentials } from '@kitman/core/redaction'
import type { repoBindings } from '@kitman/db'

type ForgeRepository = Pick<typeof repoBindings.$inferSelect, 'provider' | 'host' | 'owner' | 'name'>

/** A path segment, also in a Markdown link, where a parenthesis would end it. */
const linkSegment = (segment: string) => encodeURIComponent(segment).replaceAll('(', '%28').replaceAll(')', '%29')

/** A forge's page for a file or directory at a commit; undefined where Kitman does not know its addresses. */
const forgePage = (
  { provider, host, owner, name }: ForgeRepository,
  revision: string,
  { path, kind }: Extract<DeployFile, { status: 'read' }>
) => {
  const page = `https://${host}/${owner}/${name}`
  const view = kind === 'directory' ? 'tree' : 'blob'
  const at = `${revision}/${path.split('/').map(linkSegment).join('/')}`

  return new Map<string, string>([
    ['github', `${page}/${view}/${at}`],
    ['gitlab', `${page}/-/${view}/${at}`],
    ['gitee', `${page}/${view}/${at}`],
    ['forgejo', `${page}/src/commit/${at}`],
    ['gitea', `${page}/src/commit/${at}`],
    ['bitbucket', `${page}/src/${at}`]
  ] satisfies [ForgeKind, string][]).get(provider)
}

/** Text a repository controls, on one line and with nothing that cannot be seen. */
export const visibleText = (text: string) => text.replace(/[\s\p{C}]+/gu, ' ').slice(0, 300)

/** A deploy file at a tag, as a person may be shown it. */
export const shownDeployFile = (repository: ForgeRepository, at: ReleasedTag, file: DeployFile): DeployFileVersion => {
  const tag = visibleText(at.tag)

  if (file.status === 'absent') return { tag, status: 'absent' }

  if (file.status === 'unread') return { tag, status: 'unread', reason: visibleText(redactCredentials(file.reason)) }
  const url = forgePage(repository, at.revision, file)

  return { tag, status: 'read', hash: file.hash, ...(url === undefined ? undefined : { url }) }
}
