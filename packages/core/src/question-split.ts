import { storableText } from './json'
import { optionValue, type QuestionOption } from './question-recommendation'
import { redactCredentials, redactCredentialText } from './redaction'

/** The answer that approves a split; only a person gives it. */
export const splitAnswer = 'Split'

/** The other answer, and the default of every Question with a split. */
export const buildWholeAnswer = 'Build it whole'

/** The most a split-off Task's title holds, as a Task's title does. */
export const splitTitleMaxLength = 240

export type SplitEntry = {
  readonly title: string
  readonly promise: string
  readonly criteria: readonly string[]
}

export const trimmedSplitEntries = (entries: readonly SplitEntry[]): readonly SplitEntry[] =>
  entries.map(entry => ({
    title: entry.title.trim(),
    promise: entry.promise.trim(),
    criteria: entry.criteria.map(criterion => criterion.trim())
  }))

/** A Task's acceptance criteria as a split matches them: trimmed, without blank ones. */
export const substantiveCriteria = (criteria: readonly string[]) =>
  criteria.flatMap(criterion => (criterion.trim() === '' ? [] : [criterion.trim()]))

/** A sentence's end followed by the start of another. */
const sentenceBreak = /[.!?][)"'\u2019\u201D\]]*\s+["'\u2018\u201C(]*\p{Lu}/u

/** Why a field's text cannot be recorded exactly as a person would approve it; undefined when it can. */
const textProblem = (text: string) =>
  storableText(text) !== text
    ? 'holds a NUL character or an unpaired surrogate, which Kitman cannot store: remove it'
    : redactCredentials(text) !== text || redactCredentialText(text) !== text
      ? 'holds text that reads as a credential or a URL carrying one, which Kitman would hide from the person: remove it'
      : undefined

const offersExactly = (values: readonly string[]) =>
  values.length === 2 && values.includes(splitAnswer) && values.includes(buildWholeAnswer)

/** Why a split's entries cannot be asked as they are, before the Task is read; undefined when they can. */
export const splitEntriesProblem = (
  entries: readonly SplitEntry[],
  options: readonly QuestionOption[] | undefined,
  freeText = false
): string | undefined => {
  if (!offersExactly(options?.map(optionValue) ?? []))
    return `A Question with \`split\` has exactly the options "${splitAnswer}" and "${buildWholeAnswer}".`

  if (freeText) return 'A Question with `split` takes no answer in words: leave out `freeText`.'

  if (entries.length === 0) return 'Give `split` at least one entry, or leave it out.'

  for (const [index, entry] of trimmedSplitEntries(entries).entries()) {
    const named = `Entry ${index + 1} of \`split\``

    if (entry.title === '') return `${named} has no title: give the new Task's title.`

    if (entry.title.length > splitTitleMaxLength)
      return `${named} has a title of ${entry.title.length} characters; a Task's title holds at most ${splitTitleMaxLength}. Shorten it and ask again.`

    const titleProblem = textProblem(entry.title)

    if (titleProblem !== undefined) return `${named}: its title ${titleProblem}.`

    if (entry.promise === '') return `${named} has no Promise: give the new Task's Promise in one sentence.`

    if (sentenceBreak.test(entry.promise))
      return `${named}: its Promise is more than one sentence. Give the new Task's Promise in one sentence.`

    const promiseProblem = textProblem(entry.promise)

    if (promiseProblem !== undefined) return `${named}: its Promise ${promiseProblem}.`

    if (entry.criteria.length === 0)
      return `${named} names no acceptance criterion: give the ones that would move to the new Task.`

    for (const [at, criterion] of entry.criteria.entries()) {
      const problem = textProblem(criterion)

      if (problem !== undefined) return `${named}, criterion ${at + 1}: it ${problem}.`
    }
  }

  return undefined
}

/** Why a split cannot be asked of a Task with these acceptance criteria; undefined when it can. */
export const splitCriteriaProblem = (entries: readonly SplitEntry[], taskCriteria: readonly string[]) => {
  const criteria = substantiveCriteria(taskCriteria)
  const known = new Set(criteria)
  const moved = new Map<string, { readonly entry: number; readonly at: number }>()

  for (const [index, entry] of trimmedSplitEntries(entries).entries())
    for (const [at, criterion] of entry.criteria.entries()) {
      const named = `Entry ${index + 1} of \`split\`, criterion ${at + 1}`

      if (!known.has(criterion))
        return `${named}: not one of the Task's acceptance criteria. Copy each criterion in the Task's exact words.`

      const earlier = moved.get(criterion)

      if (earlier !== undefined)
        return earlier.entry === index
          ? `${named}: repeats criterion ${earlier.at + 1} of the same entry. Name each criterion once.`
          : `${named}: already in entry ${earlier.entry + 1}, as its criterion ${earlier.at + 1}. Each criterion moves to one new Task at most.`
      moved.set(criterion, { entry: index, at })
    }

  return criteria.every(criterion => moved.has(criterion))
    ? 'The entries of `split` hold every acceptance criterion of the Task: leave at least one with the Task, so it keeps a promise of its own.'
    : undefined
}
