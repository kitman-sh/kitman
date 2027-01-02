import * as Schema from 'effect/Schema'
import { budgetFactDefinition, parseBudgetFactName } from './budget'
import { buildAgentRuleFactCatalogue, AgentRuleMatch, AgentRuleOwner, type AgentRuleClassifierRef } from './agent-rule'
import { ChoiceRecordCandidate, ChoiceRecordClassifierReason, ChoiceRecordRuleField } from './choice-record'
import { ClassifierCardinality, ClassifierStageKind } from './classifier'
import {
  FactValue,
  knownBooleanFact,
  knownIntFact,
  knownNumberFact,
  knownSetFact,
  knownStringFact,
  type FactSnapshot
} from './facts'
import { ResolvedProgramAgent } from './loop'
import * as RuntimeType from './runtime-type'

/** Where a Fact read during dry-run resolution came from. */
export const AgentResolveFactOrigins = ['given', 'task', 'unknown'] as const

export const AgentResolveFactOrigin = Schema.Literals(AgentResolveFactOrigins)

export type AgentResolveFactOrigin = (typeof AgentResolveFactOrigin)['Type']

/** Placeholder for a Task-derived path Fact hidden when the caller lacks ForgeContentAccess. */
export const RedactedFactValue = Schema.Struct({
  status: Schema.Literal('redacted'),
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type RedactedFactValue = (typeof RedactedFactValue)['Type']

export const AgentResolveFactValue = Schema.Union([FactValue, RedactedFactValue])

export type AgentResolveFactValue = (typeof AgentResolveFactValue)['Type']

/** A Fact read during dry-run resolution, with its value (or redaction) and origin. */
export const AgentResolveFactEntry = Schema.Struct({
  name: Schema.String,
  value: AgentResolveFactValue,
  origin: AgentResolveFactOrigin
})

export type AgentResolveFactEntry = (typeof AgentResolveFactEntry)['Type']

/** Which stage decided a Classifier result (`given` when overridden by an explicit `tag.<classifier>` Fact). */
export const AgentResolveClassifierStage = Schema.Union([ClassifierStageKind, Schema.Literal('given')])

export type AgentResolveClassifierStage = (typeof AgentResolveClassifierStage)['Type']

/** Result and stage for a Classifier evaluated (or overridden via `tag.*`) during dry-run resolution. */
export const AgentResolveClassifier = Schema.Struct({
  name: Schema.String,
  classifierId: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  cardinality: ClassifierCardinality,
  stage: Schema.optionalKey(AgentResolveClassifierStage),
  tags: Schema.Union([Schema.Literal('unknown'), Schema.Array(Schema.String)]),
  reasons: Schema.Array(ChoiceRecordClassifierReason)
})

export type AgentResolveClassifier = (typeof AgentResolveClassifier)['Type']

/** An Agent Rule considered during dry-run resolution, whether it matched, and which fields it applied. */
export const AgentResolveRule = Schema.Struct({
  ruleId: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  owner: AgentRuleOwner,
  match: AgentRuleMatch,
  matched: Schema.Boolean,
  conditional: Schema.Boolean,
  fields: Schema.Array(ChoiceRecordRuleField),
  skippedSkills: Schema.optionalKey(Schema.Array(Schema.String))
})

export type AgentResolveRule = (typeof AgentResolveRule)['Type']

/** Reference to the Task whose Facts fed dry-run resolution. */
export const AgentResolveTaskRef = Schema.Struct({
  id: Schema.String,
  key: Schema.String
})

export type AgentResolveTaskRef = (typeof AgentResolveTaskRef)['Type']

/** Input body for `POST /workspaces/:workspaceId/agents/resolve` (`agents.resolve`). */
export const AgentResolveRequest = Schema.Struct({
  teamId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  agent: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  loop: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  role: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  taskId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  facts: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json))
})

export type AgentResolveRequest = (typeof AgentResolveRequest)['Type']

/** Read-only dry-run resolution output for an Agent under given Facts and/or a Task. */
export const AgentResolveResponse = Schema.Struct({
  owner: AgentRuleOwner,
  agent: ResolvedProgramAgent,
  task: Schema.optionalKey(AgentResolveTaskRef),
  candidates: Schema.Array(ChoiceRecordCandidate),
  rules: Schema.Array(AgentResolveRule),
  classifiers: Schema.Array(AgentResolveClassifier),
  facts: Schema.Array(AgentResolveFactEntry)
})

export type AgentResolveResponse = (typeof AgentResolveResponse)['Type']

export type ValidateGivenFactsResult =
  | {
      readonly ok: true
      readonly facts: FactSnapshot
      readonly givenTagValues: ReadonlyMap<string, string | readonly string[]>
    }
  | {
      readonly ok: false
      readonly error: string
    }

const sortUniqueStrings = (values: readonly string[]): string[] =>
  [...new Set(values)].sort((left, right) => left.localeCompare(right))

/**
 * Validates explicit `facts` supplied to `agents.resolve` against the Owner's full Fact catalogue
 * (platform Facts, `work.*`, and `tag.<classifier>` for every effective Classifier).
 *
 * Refuses unknown Facts, type mismatches, out-of-enum values, unknown `tag.*` Classifiers,
 * cardinality mismatches on `tag.*`, and tags outside a Classifier's closed tag set.
 * Every error message names the offending Fact.
 */
export const validateGivenFacts = (
  rawFacts: Readonly<Record<string, RuntimeType.JsonValue>>,
  classifiers: readonly AgentRuleClassifierRef[]
): ValidateGivenFactsResult => {
  const catalogue = buildAgentRuleFactCatalogue(classifiers)
  const classifierByName = new Map(classifiers.map(classifier => [classifier.name, classifier]))
  const facts = new Map<string, FactSnapshot[string]>()
  const givenTagValues = new Map<string, string | readonly string[]>()

  for (const [factName, rawValue] of Object.entries(rawFacts)) {
    const parsedBudget = factName.startsWith('budget.') ? parseBudgetFactName(factName) : undefined

    if (factName.startsWith('budget.') && parsedBudget === undefined) {
      return {
        ok: false,
        error: `Invalid budget Fact "${factName}"; expected "budget.<budget-slug>.(spent|remaining|spent_share|complete|unpriced)".`
      }
    }

    if (parsedBudget === undefined && !Object.hasOwn(catalogue, factName)) {
      if (factName.startsWith('tag.')) {
        const classifierName = factName.slice('tag.'.length)

        return {
          ok: false,
          error: `Unknown tag Fact "${factName}": Classifier "${classifierName}" does not exist for this Owner.`
        }
      }

      return {
        ok: false,
        error: `Unknown Fact "${factName}" is not in the Fact catalogue.`
      }
    }

    const definition = parsedBudget !== undefined ? budgetFactDefinition(parsedBudget.field) : catalogue[factName]

    if (definition === undefined) {
      return {
        ok: false,
        error: `Unknown Fact "${factName}" is not in the Fact catalogue.`
      }
    }

    const classifier = factName.startsWith('tag.') ? classifierByName.get(factName.slice('tag.'.length)) : undefined

    switch (definition.type) {
      case 'string':
      case 'id':
      case 'path': {
        if (!RuntimeType.isString(rawValue)) {
          return {
            ok: false,
            error: `Invalid value for Fact "${factName}": expected a string.`
          }
        }

        facts.set(factName, knownStringFact(rawValue))
        break
      }

      case 'enum': {
        if (!RuntimeType.isString(rawValue)) {
          if (classifier !== undefined) {
            return {
              ok: false,
              error: `Invalid value for Fact "${factName}": Classifier "${classifier.name}" has cardinality "one" and requires a single tag string.`
            }
          }

          return {
            ok: false,
            error: `Invalid value for Fact "${factName}": expected a string (${definition.values.join(', ')}).`
          }
        }

        if (!definition.values.includes(rawValue)) {
          if (classifier !== undefined) {
            return {
              ok: false,
              error: `Invalid value for Fact "${factName}": tag "${rawValue}" is not in Classifier "${classifier.name}"'s tag set (${definition.values.join(', ')}).`
            }
          }

          return {
            ok: false,
            error: `Invalid value for Fact "${factName}": expected one of ${definition.values.join(', ')}.`
          }
        }

        facts.set(factName, knownStringFact(rawValue))

        if (classifier !== undefined) givenTagValues.set(classifier.name, rawValue)
        break
      }

      case 'int': {
        if (!RuntimeType.isNumber(rawValue) || !Number.isInteger(rawValue) || !Number.isSafeInteger(rawValue)) {
          return {
            ok: false,
            error: `Invalid value for Fact "${factName}": expected an integer.`
          }
        }

        facts.set(factName, knownIntFact(rawValue))
        break
      }

      case 'number': {
        if (!RuntimeType.isNumber(rawValue) || !Number.isFinite(rawValue)) {
          return {
            ok: false,
            error: `Invalid value for Fact "${factName}": expected a finite number.`
          }
        }

        facts.set(factName, knownNumberFact(rawValue))
        break
      }

      case 'boolean': {
        if (!RuntimeType.isBoolean(rawValue)) {
          return {
            ok: false,
            error: `Invalid value for Fact "${factName}": expected a boolean.`
          }
        }

        facts.set(factName, knownBooleanFact(rawValue))
        break
      }

      case 'string_set':
      case 'path_set': {
        if (!Array.isArray(rawValue) || !rawValue.every(item => RuntimeType.isString(item))) {
          if (classifier !== undefined) {
            return {
              ok: false,
              error: `Invalid value for Fact "${factName}": Classifier "${classifier.name}" has cardinality "many" and requires an array of tag strings.`
            }
          }

          return {
            ok: false,
            error: `Invalid value for Fact "${factName}": expected an array of strings.`
          }
        }

        if (classifier !== undefined) {
          const allowed = new Set(classifier.tags.map(tag => tag.name))

          for (const tag of rawValue) {
            if (!allowed.has(tag)) {
              return {
                ok: false,
                error: `Invalid value for Fact "${factName}": tag "${tag}" is not in Classifier "${classifier.name}"'s tag set (${[...allowed].join(', ')}).`
              }
            }
          }

          const normalized = sortUniqueStrings(rawValue)

          facts.set(factName, knownSetFact(normalized))
          givenTagValues.set(classifier.name, normalized)
          break
        }

        facts.set(factName, knownSetFact(rawValue))
        break
      }
    }
  }

  return { ok: true, facts: Object.fromEntries(facts.entries()), givenTagValues }
}
