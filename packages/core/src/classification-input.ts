import { ClassifierModelInputs, sortUniqueStrings, type ClassifierModelInput } from './classifier'
import { redactCredentialText } from './redaction'
import type { RunDiffPatchFile, RunDiffStatFile } from './run-diff-stat'

/** Whether the diff excerpt was included in `promptText`, omitted, or not declared by the model stage. */
export type ClassifierModelExcerptStatus = 'included' | 'left_out' | 'none'

/** Heading used for the few-shot tagged-neighbour examples section (KIT-890). */
export const ClassificationExamplesHeading = '## Examples'

/** Labelled neighbour Task passed as a few-shot example to a Classifier's model stage (KIT-890). */
export interface ClassificationExample {
  readonly taskId: string
  readonly title: string
  readonly tags: readonly string[]
}

/** Fixed section headings rendered in canonical `ClassifierModelInputs` order. */
export const ClassifierModelInputHeadings: Readonly<Record<ClassifierModelInput, string>> = {
  'task.title': '## Task Title',
  'task.description': '## Task Description',
  'plan.ticket': '## Plan Ticket',
  'work.paths': '## Work Paths',
  'work.diff.stat': '## Diff Stat',
  'work.diff.excerpt': '## Diff Excerpt'
}

/** Resolved context window and optional max-output tokens for one `classifier` Agent candidate. */
export interface ClassifierCandidateWindow {
  readonly harness?: string | undefined
  readonly model?: string | undefined
  readonly contextWindow?: number | undefined
  readonly maxOutputTokens?: number | undefined
}

/** Token budget computed before hashing using the `bytes / 4` estimator. */
export interface ClassifierInputBudget {
  /** Smallest known context window across resolved `classifier` Agent candidates; undefined when none is known. */
  readonly contextWindow?: number | undefined
  /** Smallest known max-output tokens across resolved candidates (0 when none is known). */
  readonly maxOutputTokens: number
  /** Estimated tokens for the rendered text without the diff excerpt (`Math.ceil(bytes / 4)`). */
  readonly baseTokens: number
  /** Remaining token budget available for the diff excerpt; undefined when no context window is known. */
  readonly excerptBudgetTokens?: number | undefined
  /** Estimated tokens used by the text added for the diff excerpt (0 when omitted or none). */
  readonly excerptTokens: number
}

/** Raw (unredacted) source inputs collected for a Classifier model stage snapshot. */
export interface ClassificationInputSources {
  readonly taskTitle?: string | undefined
  readonly taskDescription?: string | undefined
  readonly planTicket?: string | undefined
  readonly workPaths?: readonly string[] | undefined
  readonly diffStat?: readonly RunDiffStatFile[] | undefined
  readonly diffFiles?: readonly RunDiffPatchFile[] | undefined
  /** Few-shot labelled neighbour examples in rank order (included in `baseText` so both hashes cover ids and tags). */
  readonly examples?: readonly ClassificationExample[] | undefined
}

/** Redacted, budgeted input text for a Classifier model stage (before hashing). */
export interface BuiltClassificationInput {
  readonly promptText: string
  readonly excerpt: ClassifierModelExcerptStatus
  readonly budget: ClassifierInputBudget
}

const utf8Encoder = new TextEncoder()

/**
 * Estimates tokens from UTF-8 byte length as `bytes / 4`, rounded up (`Math.ceil(bytes / 4)`)
 * so budgeting never exceeds the remaining context window.
 */
export const estimateClassificationTokens = (text: string): number =>
  text.length === 0 ? 0 : Math.ceil(utf8Encoder.encode(text).byteLength / 4)

const compareCodePoints = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const redactText = (text: string, customRedactor?: (value: string) => string): string =>
  redactCredentialText(customRedactor === undefined ? text : customRedactor(text))

/** Formats one redacted few-shot neighbour line with task id, title, and canonical sorted tags. */
export const formatClassificationExampleLine = (
  example: ClassificationExample,
  redact?: (value: string) => string
): string => {
  const tags = sortUniqueStrings(example.tags)
  const title = redactText(example.title, redact).replace(/\s+/gu, ' ').trim()

  return `- [${example.taskId}] ${title} => ${tags.join(', ')}`
}

/** Renders the canonical `## Examples` section for non-empty few-shot neighbour examples. */
export const formatClassificationExamples = (
  examples: readonly ClassificationExample[],
  redact?: (value: string) => string
): string | undefined => {
  if (examples.length === 0) return undefined

  return `${ClassificationExamplesHeading}\n${examples.map(example => formatClassificationExampleLine(example, redact)).join('\n')}`
}

/**
 * Splits a single file's unified diff patch into whole hunks starting at `@@ `.
 * Binary markers and patches without any `@@ ` hunk return an empty list.
 */
export const splitPatchHunks = (patch: string): readonly string[] => {
  const normalized = patch.replace(/\r\n/gu, '\n')

  if (normalized.length === 0 || normalized.startsWith('Binary files ')) return []

  const lines = normalized.split('\n')
  const hunks: string[] = []
  let current: string[] | undefined

  for (const line of lines) {
    if (line.startsWith('@@ ')) {
      if (current !== undefined) hunks.push(current.join('\n'))
      current = [line]
      continue
    }

    if (current !== undefined) current.push(line)
  }

  if (current !== undefined) hunks.push(current.join('\n'))

  return hunks
}

const formatCount = (count: number | null): string => (count === null ? '?' : String(count))

const formatFileHeading = (path: string, previousPath: string | undefined): string =>
  previousPath !== undefined && previousPath !== path ? `### ${previousPath} -> ${path}` : `### ${path}`

/**
 * Deterministically redacts, orders, budgets, and renders a Classifier model stage's input snapshot.
 *
 * - Declared sources are emitted in canonical `ClassifierModelInputs` order with fixed headings.
 * - `work.paths` are redacted, deduplicated, and sorted in code-point order.
 * - `work.diff.stat` entries are redacted and sorted by path in code-point order.
 * - Secrets are redacted (optional Run secret-value redactor followed by built-in credential/URL rules)
 *   BEFORE rendering, hunk budgeting, and token counting.
 * - The diff excerpt takes whole hunks only in sorted path order while the full prompt text fits
 *   within `min(contextWindow) - min(maxOutputTokens)`. When no candidate has a known context window,
 *   or when no whole hunk fits (or no diff is available), the excerpt is omitted as `left_out`.
 */
export const buildClassificationInput = (input: {
  readonly inputs: readonly ClassifierModelInput[]
  readonly sources: ClassificationInputSources
  readonly candidateWindows: readonly ClassifierCandidateWindow[]
  readonly redact?: ((text: string) => string) | undefined
}): BuiltClassificationInput => {
  const declared = new Set<ClassifierModelInput>(input.inputs)
  const orderedInputs = ClassifierModelInputs.filter(source => declared.has(source))
  const wantsExcerpt = declared.has('work.diff.excerpt')
  const sections: string[] = []

  for (const source of orderedInputs) {
    if (source === 'work.diff.excerpt') continue

    const heading = ClassifierModelInputHeadings[source]

    if (source === 'task.title') {
      const value = input.sources.taskTitle?.trim()

      if (value !== undefined && value.length > 0) sections.push(`${heading}\n${redactText(value, input.redact)}`)
      continue
    }

    if (source === 'task.description') {
      const value = input.sources.taskDescription?.trim()

      if (value !== undefined && value.length > 0) sections.push(`${heading}\n${redactText(value, input.redact)}`)
      continue
    }

    if (source === 'plan.ticket') {
      const value = input.sources.planTicket?.trim()

      if (value !== undefined && value.length > 0) sections.push(`${heading}\n${redactText(value, input.redact)}`)
      continue
    }

    if (source === 'work.paths') {
      const paths = [
        ...new Set((input.sources.workPaths ?? []).map(filePath => redactText(filePath, input.redact)))
      ].sort(compareCodePoints)

      if (paths.length > 0) sections.push(`${heading}\n${paths.map(filePath => `- ${filePath}`).join('\n')}`)
      continue
    }

    if (source === 'work.diff.stat') {
      const entries = (input.sources.diffStat ?? [])
        .map(file => ({
          path: redactText(file.path, input.redact),
          added: file.added,
          removed: file.removed
        }))
        .sort(
          (left, right) =>
            compareCodePoints(left.path, right.path) ||
            (left.added ?? -1) - (right.added ?? -1) ||
            (left.removed ?? -1) - (right.removed ?? -1)
        )

      if (entries.length > 0) {
        const lines = entries.map(
          entry => `- ${entry.path} (+${formatCount(entry.added)} / -${formatCount(entry.removed)})`
        )

        sections.push(`${heading}\n${lines.join('\n')}`)
      }
    }
  }

  const examplesSection =
    input.sources.examples === undefined
      ? undefined
      : formatClassificationExamples(input.sources.examples, input.redact)

  if (examplesSection !== undefined) sections.push(examplesSection)

  const baseText = sections.join('\n\n')
  const baseTokens = estimateClassificationTokens(baseText)

  const knownWindows = input.candidateWindows.flatMap(candidate =>
    candidate.contextWindow !== undefined && candidate.contextWindow > 0 ? [candidate.contextWindow] : []
  )

  const knownMaxOutputs = input.candidateWindows.flatMap(candidate =>
    candidate.maxOutputTokens !== undefined && candidate.maxOutputTokens > 0 ? [candidate.maxOutputTokens] : []
  )

  const contextWindow = knownWindows.length > 0 ? Math.min(...knownWindows) : undefined
  const maxOutputTokens = knownMaxOutputs.length > 0 ? Math.min(...knownMaxOutputs) : 0

  if (!wantsExcerpt) {
    const excerptBudgetTokens =
      contextWindow === undefined ? undefined : Math.max(0, contextWindow - baseTokens - maxOutputTokens)

    return {
      promptText: baseText,
      excerpt: 'none',
      budget: {
        ...(contextWindow === undefined ? undefined : { contextWindow }),
        maxOutputTokens,
        baseTokens,
        ...(excerptBudgetTokens === undefined ? undefined : { excerptBudgetTokens }),
        excerptTokens: 0
      }
    }
  }

  if (contextWindow === undefined) {
    return {
      promptText: baseText,
      excerpt: 'left_out',
      budget: {
        maxOutputTokens,
        baseTokens,
        excerptTokens: 0
      }
    }
  }

  const maxPromptTokens = contextWindow - maxOutputTokens
  const excerptBudgetTokens = Math.max(0, maxPromptTokens - baseTokens)
  const heading = ClassifierModelInputHeadings['work.diff.excerpt']
  const excerptPrefix = baseText.length > 0 ? `\n\n${heading}\n` : `${heading}\n`

  const sortedFiles = (input.sources.diffFiles ?? [])
    .filter(file => file.isBinary !== true && file.patch !== undefined && file.patch.length > 0)
    .map(file => ({
      path: redactText(file.path, input.redact),
      previousPath: file.previousPath === undefined ? undefined : redactText(file.previousPath, input.redact),
      // Redact full file patch before splitting hunks so multi-line secrets (e.g. private keys) stay intact.
      hunks: splitPatchHunks(redactText(file.patch ?? '', input.redact))
    }))
    .filter(file => file.hunks.length > 0)
    .sort(
      (left, right) =>
        compareCodePoints(left.path, right.path) || compareCodePoints(left.previousPath ?? '', right.previousPath ?? '')
    )

  const fileBlocks: string[] = []
  let stopped = false

  for (const file of sortedFiles) {
    if (stopped) break

    const fileHeading = formatFileHeading(file.path, file.previousPath)
    const includedHunks: string[] = []

    for (const hunk of file.hunks) {
      const candidateHunks = [...includedHunks, hunk]
      const candidateFileBlock = `${fileHeading}\n${candidateHunks.join('\n')}`
      const candidateBody = [...fileBlocks, candidateFileBlock].join('\n\n')
      const candidateText = `${baseText}${excerptPrefix}${candidateBody}`

      if (estimateClassificationTokens(candidateText) > maxPromptTokens) {
        stopped = true
        break
      }

      includedHunks.push(hunk)
    }

    if (includedHunks.length > 0) fileBlocks.push(`${fileHeading}\n${includedHunks.join('\n')}`)
  }

  if (fileBlocks.length === 0) {
    return {
      promptText: baseText,
      excerpt: 'left_out',
      budget: {
        contextWindow,
        maxOutputTokens,
        baseTokens,
        excerptBudgetTokens,
        excerptTokens: 0
      }
    }
  }

  const promptText = `${baseText}${excerptPrefix}${fileBlocks.join('\n\n')}`
  const totalTokens = estimateClassificationTokens(promptText)

  return {
    promptText,
    excerpt: 'included',
    budget: {
      contextWindow,
      maxOutputTokens,
      baseTokens,
      excerptBudgetTokens,
      excerptTokens: Math.max(0, totalTokens - baseTokens)
    }
  }
}
