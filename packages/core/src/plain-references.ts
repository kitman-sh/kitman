const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

const bareUuid = String.raw`${uuid}(?![\w-]|[./:]\w)`

const url = String.raw`https?://[^\s<>()"'\`]*[^\s<>()"'\`.,;:!?]`

const commit = String.raw`(?<![\w./:#-])(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{7,64}(?![\w-]|[./:]\w)`

const noun =
  '(?:ChangeRequest|merge request|pull request|Task|Run|Mission|Vision|Question|commit|revision|head|page|link|URL)'

const pattern = (source: string) => new RegExp(source, 'gi')

const markdownLink = pattern(String.raw`\[([^[\]\n]+)\]\(${url}\)`)

const startOfUrl = String.raw`(?<![^\s<>()"'\`])`

const reference = String.raw`["'\`]?(?:${startOfUrl}${url}|${bareUuid}|${commit})["'\`]?`

const nextReference = `(?:, (?:and |or )?| (?:and|or) )${reference}`

const inBrackets = pattern(String.raw` ?\(${reference}(?:${nextReference})*\)`)

const listAfterNoun = pattern(String.raw`(\b${noun}s?) ${reference}(?:${nextReference})+`)

const referenceList = pattern(`${reference}(?:${nextReference})+`)

const listWords = (list: string) => {
  if (/^\W?https?:/iu.test(list)) return 'the links'

  return new RegExp(String.raw`^\W?${uuid}`, 'iu').test(list) ? 'the items' : 'the commits'
}

/** A longer name with an id in it, such as a branch `kitman/<id>/integration` or a resource `merge:<id>:main`. */
const nameHoldingIdSource = String.raw`(?<![\w.@/:-])(?:[\w.@/:-]*[/:]${uuid}(?:[\w.@/:-]*\w)?|${uuid}[/:]\w(?:[\w.@/:-]*\w)?)`

const nameHoldingId = pattern(nameHoldingIdSource)

const nameAfterNoun = pattern(
  String.raw`(\b(?:branch|worktree|directory|folder|path|file|resource)) ${nameHoldingIdSource}`
)

const nameWords = (name: string) => {
  if (name.startsWith('kitman/')) return 'the branch'

  return name.includes('/') ? 'the path' : 'the resource'
}

const quoted = (source: string) => String.raw`(?<quote>["'\`]?)(?:${source})\k<quote>`

const forSubject = pattern(String.raw` (?:for|of) (?:Task|Run|Mission|Vision) ${quoted(bareUuid)}`)

const afterPreposition = pattern(String.raw` (?:for|of|at|in|on|from) ${quoted(`${url}|${bareUuid}|${commit}`)}`)

const afterNoun = pattern(String.raw`(\b${noun}) ${quoted(`${url}|${bareUuid}|${commit}`)}`)

/**
 * Text without the ids, commits and URLs a person cannot read, or with plain words where a sentence needs one. The text
 * may be of any length, so no pattern may rescan a run from each place in it, such as of spaces or within a URL.
 */
export const withoutReferences = (text: string) => {
  const plain = text
    .replace(markdownLink, '$1')
    .replace(/[ \t]+/g, ' ')
    .replace(inBrackets, '')
    .replace(listAfterNoun, '$1')
    .replace(referenceList, listWords)
    .replace(forSubject, '')
    .replace(afterPreposition, '')
    .replace(afterNoun, '$1')
    .replace(pattern(quoted(url)), 'the link')
    .replace(nameAfterNoun, '$1')
    .replace(nameHoldingId, nameWords)
    .replace(pattern(String.raw` ?${quoted(uuid)}`), '')
    .replace(pattern(quoted(commit)), 'the commit')
    .trim()

  return plain.startsWith('the ') && !text.trimStart().startsWith('the ') ? `T${plain.slice(1)}` : plain
}
