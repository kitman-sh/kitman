export type GitlabAgentRequest = {
  readonly method: string
  /** The path and query as the client sent them. */
  readonly target: string
  readonly headers: readonly (readonly [string, string])[]
  /** Left out where it was not read whole. */
  readonly body?: Uint8Array
}

const commentPath = /^\/api\/v4\/projects\/(?:\d+|[\w.-]+(?:%2f[\w.-]+)+)\/(?:issues|merge_requests)\/\d+\/notes$/i

const fetchPath = /^\/[\w.~/-]+\.git\/git-upload-pack$/

/** GitLab answers a Git LFS batch, and a read of `/jwt/auth`, with a new credential that is not held to these rules. */
const readPath = /^\/(?:api\/v4\/.+|[\w.~/-]+\/info\/refs\?service=git-upload-pack)$/

/** Whether a server could resolve the path of `target` to another one. */
const isAmbiguousPath = (target: string) => {
  const [path = ''] = target.split('?', 1)
  const decoded = path.replaceAll(/%2e/gi, '.').replaceAll(/%2f|%5c|\\/gi, '/')

  return /\/\/|\/\.{1,2}(?:\/|$)/.test(decoded)
}

const only =
  'The reference works at GitLab only to read, to fetch with git, and to comment on an issue or merge request. Kitman pushes, and opens, edits, approves and merges'

const plainComment =
  'A comment is sent as JSON with a body and nothing else, up to 1 MiB, to the notes of an issue or merge request'

/** One member, so that no parser can take another body than the one read here. */
const bodyAlone = /^[ \t\r\n]*\{[ \t\r\n]*"body"[ \t\r\n]*:[ \t\r\n]*("[^"\\]*(?:\\.[^"\\]*)*")[ \t\r\n]*\}[ \t\r\n]*$/u

const lineBreak = /[\n\v\f\r\u0085\u2028\u2029]/u

/** GitLab drops some characters before it looks for quick actions, so any that shows nothing counts as dropped. */
const quickAction = /^[\s\p{C}]*\//u

export const isGitlabComment = ({ method, target }: Pick<GitlabAgentRequest, 'method' | 'target'>) =>
  method === 'POST' && commentPath.test(target)

const commentOf = (body: Uint8Array) => {
  try {
    const [, text] = bodyAlone.exec(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body)) ?? []

    return text === undefined ? undefined : String(JSON.parse(text))
  } catch {
    return undefined
  }
}

/**
 * Why an agent's reference is not swapped in a request to GitLab, or undefined where it only reads, fetches or comments.
 * GitLab runs the quick actions of a comment, such as `/approve` and `/merge`, with the rights of the token's user, whatever
 * the token itself may do.
 */
export const gitlabAgentRefusal = (request: GitlabAgentRequest) => {
  const values = (name: RegExp) => request.headers.flatMap(([header, value]) => (name.test(header) ? [value] : []))

  if (values(/method[-_.]?override/i).length > 0) return `${only}.`

  if (request.method === 'GET' || request.method === 'HEAD') {
    const hasBody =
      values(/^transfer-encoding$/i).length > 0 || values(/^content-length$/i).some(length => length.trim() !== '0')

    if (hasBody) return `${only}. A read has no body.`

    return readPath.test(request.target) && !isAmbiguousPath(request.target)
      ? undefined
      : `${only}. A read is of the REST API or of git's refs.`
  }

  if (request.method === 'POST' && fetchPath.test(request.target)) return undefined

  if (!isGitlabComment(request)) return `${only}. ${plainComment}.`

  const types = values(/^content-type$/i)

  const isJson = types.length === 1 && /^application\/json(?:; *charset=utf-8)?$/i.test(types[0] ?? '')
  const isEncoded = values(/^content-encoding$/i).length > 0
  const comment = isJson && !isEncoded && request.body !== undefined ? commentOf(request.body) : undefined

  if (comment === undefined) return `${plainComment}.`

  return comment.split(lineBreak).some(line => quickAction.test(line))
    ? 'No line of a comment may start with a slash: GitLab would run it as a quick action, such as an approval or a merge.'
    : undefined
}
