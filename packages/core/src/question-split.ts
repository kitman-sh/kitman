import { tableCellMaxLength, type DecisionOption, type QuestionBlock, type QuestionContract } from './decision-question'
import { storableText } from './json'
import type { AnswerSchemaJson } from './question-answer'
import { optionValue, type QuestionOption } from './question-recommendation'
import { redactCredentials, redactCredentialText } from './redaction'

/** The answer that approves a split; only a person gives it. */
export const splitAnswer = 'Split'

/** The other answer, and the default of every Question with a split. */
export const buildWholeAnswer = 'Build it whole'

/** The option ids a split asked in the decision schema has, by the label each keeps. */
export const splitOptionId = 'split'

export const buildWholeOptionId = 'whole'

/** Whether an answer approves the split of a Question asked in `contract`. */
export const approvesSplit = (contract: QuestionContract, answer: string) =>
  answer === (contract === 'decision' ? splitOptionId : splitAnswer)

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

  return entriesProblem(entries)
}

/** As `splitEntriesProblem`, for a split asked in the decision schema. */
export const splitDecisionProblem = (
  entries: readonly SplitEntry[],
  asked: { readonly options?: readonly DecisionOption[]; readonly answerSchema?: AnswerSchemaJson }
): string | undefined => {
  const options = asked.options ?? []

  const offers = (id: string, label: string) => options.some(option => option.id === id && option.label === label)

  if (
    options.length !== 2 ||
    !offers(splitOptionId, splitAnswer) ||
    !offers(buildWholeOptionId, buildWholeAnswer) ||
    asked.answerSchema !== undefined
  )
    return `A Question with \`split\` has exactly the options \`${splitOptionId}\`, labelled "${splitAnswer}", and \`${buildWholeOptionId}\`, labelled "${buildWholeAnswer}", and no \`answerSchema\`.`

  return entriesProblem(entries)
}

const entriesProblem = (entries: readonly SplitEntry[]): string | undefined => {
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

/** A text over as many table cells as it needs, no character cut in two. */
const cellsOf = (text: string): readonly string[] => {
  const cells: string[] = []
  let rest = text

  while (rest.length > tableCellMaxLength) {
    const splitsPair = /[\uD800-\uDBFF]$/u.test(rest.slice(0, tableCellMaxLength))
    const end = splitsPair ? tableCellMaxLength - 1 : tableCellMaxLength

    cells.push(rest.slice(0, end))
    rest = rest.slice(end)
  }

  return [...cells, rest]
}

/** The new Tasks a split proposes, as a person approves them: a criterion a row, under its Task's title and Promise. */
export const splitBlock = (entries: readonly SplitEntry[]): Extract<QuestionBlock, { readonly kind: 'table' }> => ({
  kind: 'table',
  columns: ['New Task', 'Promise', 'Criterion that moves'],
  rows: entries.flatMap(entry => {
    const columns = [cellsOf(entry.title), cellsOf(entry.promise), entry.criteria.flatMap(cellsOf)]

    return Array.from({ length: Math.max(...columns.map(cells => cells.length)) }, (_, row) =>
      columns.map(cells => cells[row] ?? '')
    )
  })
})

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
