const needWords = new Map([
  ['loop', 'a Loop'],
  ['repository', 'a repository'],
  ['owner', 'who owns its Run'],
  ['changeRequestId', 'a ChangeRequest']
])

const needsWords = (missing: readonly string[]) => {
  const named = missing.map(field => needWords.get(field) ?? field)

  return named.length === 0
    ? 'what its Run needs'
    : named.length < 2
      ? named.join('')
      : `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`
}

/** Why agents could not start a Task's Run, such as `choose who owns its Run and a repository`. */
export const cannotStartWords = (cannotStart: { readonly missing: readonly string[]; readonly reason?: string }) =>
  cannotStart.reason === undefined ? `choose ${needsWords(cannotStart.missing)}` : cannotStart.reason.replace(/\.$/, '')
