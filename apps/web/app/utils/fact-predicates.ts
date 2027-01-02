import type { Classifier, FactCatalogue, FactDefinition, FactOperator, FactPredicate, FactType } from '@kitman/core'
import { FactOperators, factPredicateWords, operatorsForFactType } from '@kitman/core/browser'
import * as RuntimeType from '@kitman/core/runtime-type'

export type PredicateCombinator = 'all' | 'any'

export type PredicateLeafDraft = {
  readonly key: string
  readonly kind: 'leaf'
  negated: boolean
  fact: string
  operator: FactOperator
  valueText: string
  selectedValues: string[]
}

export type PredicateGroupDraft = {
  readonly key: string
  readonly kind: 'group'
  negated: boolean
  combinator: PredicateCombinator
  items: PredicateNodeDraft[]
}

export type PredicateNodeDraft = PredicateLeafDraft | PredicateGroupDraft

/** Top-level draft for a structured FactPredicate builder (zero free-text regex). */
export type PredicateDraft = {
  combinator: PredicateCombinator
  items: PredicateNodeDraft[]
}

let nextPredicateKey = 0

export const createPredicateKey = (prefix = 'pred'): string => {
  nextPredicateKey += 1

  return `${prefix}-${nextPredicateKey}`
}

export const catalogueFactNames = (catalogue: FactCatalogue): readonly string[] =>
  Object.keys(catalogue).toSorted((left, right) => {
    const rank = (name: string) => (name.startsWith('tag.') ? 0 : name.startsWith('work.') ? 1 : 2)
    const diff = rank(left) - rank(right)

    return diff !== 0 ? diff : left.localeCompare(right)
  })

export const factDefinitionFor = (catalogue: FactCatalogue, factName: string): FactDefinition | undefined =>
  Object.hasOwn(catalogue, factName) ? catalogue[factName] : undefined

export const defaultOperatorForFact = (catalogue: FactCatalogue, factName: string): FactOperator => {
  const definition = factDefinitionFor(catalogue, factName)

  if (definition === undefined) return 'is'

  return operatorsForFactType(definition.type)[0] ?? 'is'
}

export const operatorsForFact = (catalogue: FactCatalogue, factName: string): readonly FactOperator[] => {
  const definition = factDefinitionFor(catalogue, factName)

  return definition === undefined ? [] : operatorsForFactType(definition.type)
}

export const factOperatorLabel = (operator: FactOperator): string => {
  switch (operator) {
    case 'is':
      return 'is'
    case 'in':
      return 'is one of'
    case 'has':
      return 'has'
    case 'hasAny':
      return 'has any of'
    case 'matchesAny':
      return 'matches path glob'
    case 'lt':
      return '<'
    case 'lte':
      return '<='
    case 'gt':
      return '>'
    case 'gte':
      return '>='
    case 'unknown':
      return 'is unknown'
  }
}

export const isNumericFactType = (type: FactType): boolean => type === 'int' || type === 'number'

export const isMultiValueOperator = (operator: FactOperator): boolean =>
  operator === 'in' || operator === 'hasAny' || operator === 'matchesAny'

/** Builds a lookup map of Classifier tag names for closed `tag.<name>` pickers (`one` and `many`). */
export const classifierTagOptionsMap = (classifiers: readonly Classifier[]): ReadonlyMap<string, readonly string[]> =>
  new Map(classifiers.map(classifier => [`tag.${classifier.name}`, classifier.tags.map(tag => tag.name)]))

/** Returns closed value choices for a Fact when its type is `enum` or it is a known `tag.*` Fact. */
export const allowedValuesForFact = (
  catalogue: FactCatalogue,
  factName: string,
  tagOptions?: ReadonlyMap<string, readonly string[]>
): readonly string[] | undefined => {
  const definition = factDefinitionFor(catalogue, factName)

  if (definition?.type === 'enum') return definition.values

  return tagOptions?.get(factName)
}

export const emptyPredicateLeafDraft = (catalogue: FactCatalogue, preferredFact?: string): PredicateLeafDraft => {
  const names = catalogueFactNames(catalogue)
  const fact = preferredFact && Object.hasOwn(catalogue, preferredFact) ? preferredFact : (names[0] ?? 'task.type')

  return {
    key: createPredicateKey('leaf'),
    kind: 'leaf',
    negated: false,
    fact,
    operator: defaultOperatorForFact(catalogue, fact),
    valueText: '',
    selectedValues: []
  }
}

export const emptyPredicateDraft = (): PredicateDraft => ({
  combinator: 'all',
  items: []
})

export const splitCommaValues = (raw: string): string[] => {
  const seen = new Set<string>()
  const result: string[] = []

  for (const part of raw.split(',')) {
    const trimmed = part.trim()

    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }

  return result
}

const parseStrictNumber = (raw: string | number, integer: boolean): number | undefined => {
  if (RuntimeType.isNumber(raw)) {
    if (!Number.isFinite(raw)) return undefined

    if (integer && !Number.isSafeInteger(raw)) return undefined

    return raw
  }

  const trimmed = raw.trim()

  if (trimmed.length === 0) return undefined

  const parsed = Number(trimmed)

  if (!Number.isFinite(parsed)) return undefined

  if (integer && !Number.isSafeInteger(parsed)) return undefined

  return parsed
}

const leafDraftFromPredicate = (
  node: Exclude<
    FactPredicate,
    | { readonly all: readonly FactPredicate[] }
    | { readonly any: readonly FactPredicate[] }
    | { readonly not: FactPredicate }
  >,
  negated = false
): PredicateLeafDraft => {
  const operator = FactOperators.find(candidate => Object.hasOwn(node, candidate)) ?? 'unknown'

  let valueText = ''
  let selectedValues: string[] = []

  if ('is' in node) {
    valueText = String(node.is)
  } else if ('in' in node) {
    selectedValues = node.in.map(String)
    valueText = selectedValues.join(', ')
  } else if ('has' in node) {
    valueText = node.has
  } else if ('hasAny' in node) {
    selectedValues = [...node.hasAny]
    valueText = selectedValues.join(', ')
  } else if ('matchesAny' in node) {
    selectedValues = [...node.matchesAny]
    valueText = selectedValues.join(', ')
  } else if ('lt' in node) {
    valueText = String(node.lt)
  } else if ('lte' in node) {
    valueText = String(node.lte)
  } else if ('gt' in node) {
    valueText = String(node.gt)
  } else if ('gte' in node) {
    valueText = String(node.gte)
  }

  return {
    key: createPredicateKey('leaf'),
    kind: 'leaf',
    negated,
    fact: node.fact,
    operator,
    valueText,
    selectedValues
  }
}

const nodeDraftFromPredicate = (predicate: FactPredicate, negated = false): PredicateNodeDraft => {
  if ('not' in predicate) return nodeDraftFromPredicate(predicate.not, !negated)

  if ('all' in predicate) {
    return {
      key: createPredicateKey('group'),
      kind: 'group',
      negated,
      combinator: 'all',
      items: predicate.all.map(child => nodeDraftFromPredicate(child))
    }
  }

  if ('any' in predicate) {
    return {
      key: createPredicateKey('group'),
      kind: 'group',
      negated,
      combinator: 'any',
      items: predicate.any.map(child => nodeDraftFromPredicate(child))
    }
  }

  return leafDraftFromPredicate(predicate, negated)
}

/** Converts an existing `FactPredicate` into a structured editor draft without losing nesting. */
export const predicateToDraft = (predicate: FactPredicate | undefined): PredicateDraft => {
  if (predicate === undefined) return emptyPredicateDraft()

  if ('all' in predicate) {
    return {
      combinator: 'all',
      items: predicate.all.map(child => nodeDraftFromPredicate(child))
    }
  }

  if ('any' in predicate) {
    return {
      combinator: 'any',
      items: predicate.any.map(child => nodeDraftFromPredicate(child))
    }
  }

  return {
    combinator: 'all',
    items: [nodeDraftFromPredicate(predicate)]
  }
}

/** Builds a leaf `FactPredicate` from a leaf draft, or returns an error string describing what is missing/invalid. */
const buildLeafPredicate = (
  leaf: PredicateLeafDraft,
  catalogue: FactCatalogue,
  tagOptions?: ReadonlyMap<string, readonly string[]>,
  classifiersUnavailable = false
): { readonly ok: true; readonly predicate: FactPredicate } | { readonly ok: false; readonly error: string } => {
  const fact = leaf.fact.trim()
  const definition = factDefinitionFor(catalogue, fact)

  if (definition === undefined) {
    if (classifiersUnavailable && fact.startsWith('tag.'))
      return {
        ok: false,
        error: `Cannot validate "${fact}" because Classifiers failed to load. Retry loading Classifiers before saving.`
      }

    return { ok: false, error: `Choose a valid Fact instead of "${fact || '(blank)'}".` }
  }

  const allowed = operatorsForFactType(definition.type)

  if (!allowed.includes(leaf.operator))
    return {
      ok: false,
      error: `Operator "${factOperatorLabel(leaf.operator)}" is not supported for Fact "${fact}" (${definition.type}).`
    }

  const closedValues = allowedValuesForFact(catalogue, fact, tagOptions)
  let raw: FactPredicate

  switch (leaf.operator) {
    case 'unknown':
      raw = { fact, unknown: true }
      break

    case 'is': {
      if (definition.type === 'boolean') {
        const trimmed = leaf.valueText.trim().toLowerCase()

        if (trimmed !== 'true' && trimmed !== 'false')
          return { ok: false, error: `Fact "${fact}" expects true or false.` }

        raw = { fact, is: trimmed === 'true' }
        break
      }

      if (isNumericFactType(definition.type)) {
        const parsed = parseStrictNumber(leaf.valueText, definition.type === 'int')

        if (parsed === undefined)
          return {
            ok: false,
            error: `Fact "${fact}" expects ${definition.type === 'int' ? 'a whole number' : 'a finite number'}.`
          }

        raw = { fact, is: parsed }
      } else {
        const trimmed = leaf.valueText.trim()

        if (trimmed.length === 0) return { ok: false, error: `Enter a value for "${fact}".` }

        if (closedValues && !closedValues.includes(trimmed))
          return { ok: false, error: `Choose a valid value for "${fact}" (${closedValues.join(', ')}).` }

        raw = { fact, is: trimmed }
      }

      break
    }

    case 'in': {
      if (closedValues) {
        if (leaf.selectedValues.length === 0) return { ok: false, error: `Select at least one value for "${fact}".` }

        for (const val of leaf.selectedValues) {
          if (!closedValues.includes(val)) return { ok: false, error: `Value "${val}" is not allowed for "${fact}".` }
        }

        raw = { fact, in: [...leaf.selectedValues] }
      } else if (isNumericFactType(definition.type)) {
        const parts = splitCommaValues(leaf.valueText)

        if (parts.length === 0) return { ok: false, error: `Enter at least one number for "${fact}".` }

        const numbers: number[] = []

        for (const part of parts) {
          const parsed = parseStrictNumber(part, definition.type === 'int')

          if (parsed === undefined)
            return {
              ok: false,
              error: `Fact "${fact}" expects ${definition.type === 'int' ? 'whole numbers' : 'finite numbers'}.`
            }

          numbers.push(parsed)
        }

        raw = { fact, in: numbers }
      } else {
        const parts = splitCommaValues(leaf.valueText)

        if (parts.length === 0) return { ok: false, error: `Enter at least one value for "${fact}".` }

        raw = { fact, in: parts }
      }

      break
    }

    case 'has': {
      const trimmed = leaf.valueText.trim()

      if (trimmed.length === 0) return { ok: false, error: `Enter a value for "${fact}".` }

      if (closedValues && !closedValues.includes(trimmed))
        return { ok: false, error: `Choose a valid tag for "${fact}" (${closedValues.join(', ')}).` }

      raw = { fact, has: trimmed }
      break
    }

    case 'hasAny': {
      const items = closedValues ? [...leaf.selectedValues] : splitCommaValues(leaf.valueText)

      if (items.length === 0) return { ok: false, error: `Provide at least one value for "${fact}".` }

      if (closedValues) {
        for (const item of items) {
          if (!closedValues.includes(item)) return { ok: false, error: `Tag "${item}" is not allowed for "${fact}".` }
        }
      }

      raw = { fact, hasAny: items }
      break
    }

    case 'matchesAny': {
      const globs = splitCommaValues(leaf.valueText)

      if (globs.length === 0) return { ok: false, error: `Enter at least one path glob for "${fact}".` }

      raw = { fact, matchesAny: globs }
      break
    }

    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte': {
      const parsed = parseStrictNumber(leaf.valueText, false)

      if (parsed === undefined) return { ok: false, error: `Fact "${fact}" expects a finite number.` }

      raw =
        leaf.operator === 'lt'
          ? { fact, lt: parsed }
          : leaf.operator === 'lte'
            ? { fact, lte: parsed }
            : leaf.operator === 'gt'
              ? { fact, gt: parsed }
              : { fact, gte: parsed }
      break
    }
  }

  return { ok: true, predicate: leaf.negated ? { not: raw } : raw }
}

const buildNodePredicate = (
  node: PredicateNodeDraft,
  catalogue: FactCatalogue,
  tagOptions?: ReadonlyMap<string, readonly string[]>,
  classifiersUnavailable = false
): { readonly ok: true; readonly predicate: FactPredicate } | { readonly ok: false; readonly error: string } => {
  if (node.kind === 'leaf') return buildLeafPredicate(node, catalogue, tagOptions, classifiersUnavailable)

  if (node.items.length === 0) return { ok: false, error: 'Add at least one condition to each group.' }

  const children: FactPredicate[] = []

  for (const child of node.items) {
    const built = buildNodePredicate(child, catalogue, tagOptions, classifiersUnavailable)

    if (!built.ok) return built
    children.push(built.predicate)
  }

  const combined: FactPredicate = node.combinator === 'all' ? { all: children } : { any: children }

  return { ok: true, predicate: node.negated ? { not: combined } : combined }
}

/** Validates a `PredicateDraft` against `catalogue` and returns an error message or `undefined`. */
export const validatePredicateDraft = (
  draft: PredicateDraft,
  catalogue: FactCatalogue,
  options: {
    readonly required?: boolean
    readonly tagOptions?: ReadonlyMap<string, readonly string[]>
    readonly classifiersUnavailable?: boolean
  } = {}
): string | undefined => {
  if (draft.items.length === 0) return options.required ? 'Add at least one condition.' : undefined

  for (const item of draft.items) {
    const built = buildNodePredicate(item, catalogue, options.tagOptions, options.classifiersUnavailable)

    if (!built.ok) return built.error
  }

  return undefined
}

/** Converts a valid `PredicateDraft` to a closed `FactPredicate`, or `undefined` when empty. */
export const draftToPredicate = (
  draft: PredicateDraft,
  catalogue: FactCatalogue,
  tagOptions?: ReadonlyMap<string, readonly string[]>
): FactPredicate | undefined => {
  if (draft.items.length === 0) return undefined

  const predicates: FactPredicate[] = []

  for (const item of draft.items) {
    const built = buildNodePredicate(item, catalogue, tagOptions)

    if (!built.ok) return undefined
    predicates.push(built.predicate)
  }

  if (predicates.length === 1) return predicates[0]

  return draft.combinator === 'all' ? { all: predicates } : { any: predicates }
}

/** Formats a `FactPredicate` in plain words for display cards and summaries. */
export const formatPredicateWords = (predicate: FactPredicate): string => factPredicateWords(predicate)

/** Resets a leaf row's operator and values when the user picks a different Fact. */
export const applyFactChangeToLeaf = (
  leaf: PredicateLeafDraft,
  nextFact: string,
  catalogue: FactCatalogue,
  tagOptions?: ReadonlyMap<string, readonly string[]>
): void => {
  leaf.fact = nextFact
  const allowed = operatorsForFact(catalogue, nextFact)

  if (!allowed.includes(leaf.operator)) {
    leaf.operator = allowed[0] ?? 'unknown'
  }

  const closedValues = allowedValuesForFact(catalogue, nextFact, tagOptions)

  if (closedValues) {
    leaf.selectedValues = leaf.selectedValues.filter(value => closedValues.includes(value))

    if (leaf.operator === 'is' || leaf.operator === 'has') {
      leaf.valueText = closedValues.includes(leaf.valueText) ? leaf.valueText : (closedValues[0] ?? '')
    } else {
      leaf.valueText = ''
    }
  } else {
    leaf.selectedValues = []
    leaf.valueText = ''
  }
}

/** Resets a leaf row's values when the user picks a different operator on the same Fact. */
export const applyOperatorChangeToLeaf = (
  leaf: PredicateLeafDraft,
  nextOperator: FactOperator,
  catalogue: FactCatalogue,
  tagOptions?: ReadonlyMap<string, readonly string[]>
): void => {
  leaf.operator = nextOperator
  const closedValues = allowedValuesForFact(catalogue, leaf.fact, tagOptions)

  if (nextOperator === 'unknown') {
    leaf.valueText = ''
    leaf.selectedValues = []

    return
  }

  if (closedValues && (nextOperator === 'is' || nextOperator === 'has')) {
    if (!closedValues.includes(leaf.valueText)) leaf.valueText = closedValues[0] ?? ''

    leaf.selectedValues = []

    return
  }

  if (closedValues && (nextOperator === 'in' || nextOperator === 'hasAny')) {
    leaf.valueText = ''
    leaf.selectedValues = leaf.selectedValues.filter(value => closedValues.includes(value))
  }
}

/** Parses a single Fact value row (for Try it panel) into typed JSON according to the Fact's type. */
export const parseFactRowValue = (
  factName: string,
  definition: FactDefinition,
  rawText: string | number,
  selectedValues: readonly string[]
): { readonly ok: true; readonly value: RuntimeType.JsonValue } | { readonly ok: false; readonly error: string } => {
  switch (definition.type) {
    case 'string':
    case 'id':
    case 'path':
      return { ok: true, value: String(rawText).trim() }

    case 'enum': {
      const value = String(rawText).trim()

      if (!definition.values.includes(value))
        return {
          ok: false,
          error: `Fact "${factName}" expects one of: ${definition.values.join(', ')}.`
        }

      return { ok: true, value }
    }

    case 'int': {
      const parsed = parseStrictNumber(rawText, true)

      if (parsed === undefined) return { ok: false, error: `Fact "${factName}" expects a whole number.` }

      return { ok: true, value: parsed }
    }

    case 'number': {
      const parsed = parseStrictNumber(rawText, false)

      if (parsed === undefined) return { ok: false, error: `Fact "${factName}" expects a finite number.` }

      return { ok: true, value: parsed }
    }

    case 'boolean': {
      const trimmed = String(rawText).trim().toLowerCase()

      if (trimmed === 'true') return { ok: true, value: true }

      if (trimmed === 'false') return { ok: true, value: false }

      return { ok: false, error: `Fact "${factName}" expects true or false.` }
    }

    case 'string_set':
    case 'path_set': {
      const items = selectedValues.length > 0 ? [...selectedValues] : splitCommaValues(String(rawText))

      return { ok: true, value: items }
    }
  }
}
