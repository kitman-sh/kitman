import {
  agentChoices,
  choiceLaunch,
  type AgentChoice,
  type ChoiceRecord,
  type ChoiceRecordArm,
  type ChoiceRecordCandidate,
  type ChoiceRecordClaim,
  type ChoiceRecordClassifier,
  type ChoiceRecordProfile,
  type ChoiceRecordRule,
  type FactSnapshot,
  type KitAgentChoiceFields,
  type ResolvedAgentWithProvenance,
  type ResolvedRuleCandidate,
  type SkippedChoice,
  type StepRoutingProvenance
} from '@kitman/core'
import { stepAttempts } from '@kitman/db'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import type { Transaction } from '../program-journal'

const platformKit = 'platform'

const builtinKitVersion = 'builtin'

const choiceFieldsOf = (choice: AgentChoice) => ({
  ...(choice.harness === undefined ? undefined : { harness: choice.harness }),
  ...(choice.model === undefined ? undefined : { model: choice.model }),
  ...(choice.effort === undefined ? undefined : { effort: choice.effort })
})

const sameChoice = (left: AgentChoice, right: AgentChoice) =>
  left.harness === right.harness && left.model === right.model && left.effort === right.effort

/**
 * Builds the full Kit-declared candidates for a resolved Agent in launch order:
 * index 0 is `kit_agent` naming which Agent in the extends chain set each field;
 * each fallback is `kit_fallback` naming the Kit, Agent, and fallback index.
 */
export const kitCandidatesOf = (resolved: ResolvedAgentWithProvenance): readonly ChoiceRecordCandidate[] => {
  const { agent, fieldOrigins, origin } = resolved
  const kit = origin.kit ?? platformKit
  const kitChoices = agentChoices(agent)
  const own = kitChoices[0] ?? {}

  const fields: KitAgentChoiceFields = {
    ...(agent.harness === undefined || fieldOrigins.harness === undefined
      ? undefined
      : { harness: fieldOrigins.harness.id }),
    ...(agent.model === undefined || fieldOrigins.model === undefined ? undefined : { model: fieldOrigins.model.id }),
    ...(agent.effort === undefined || fieldOrigins.effort === undefined
      ? undefined
      : { effort: fieldOrigins.effort.id })
  }

  const fallbacksOrigin = fieldOrigins.fallbacks ?? origin
  const fallbacksKit = fallbacksOrigin.kit ?? kit

  const fallbackCandidates: ChoiceRecordCandidate[] = kitChoices.slice(1).map((choice, index) => ({
    ...choiceFieldsOf(choice),
    source: {
      kind: 'kit_fallback',
      kit: fallbacksKit,
      agent: fallbacksOrigin.id,
      index
    }
  }))

  return [
    {
      ...choiceFieldsOf(own),
      source: {
        kind: 'kit_agent',
        kit,
        agent: origin.id,
        fields
      }
    },
    ...fallbackCandidates
  ]
}

export interface BuildChoiceRecordInput {
  readonly agentId: string
  readonly resolved?: ResolvedAgentWithProvenance | undefined
  readonly choices: readonly AgentChoice[]
  readonly routing?: StepRoutingProvenance | undefined
  /** True when `run.triggerJson.metadata.{harness,model}Override` rewrote `choices[0]`. */
  readonly hasRunOverride?: boolean
  /** Applied Agent Rules (and evaluated conditional rules) in resolution order, when any existed. */
  readonly rules?: readonly ChoiceRecordRule[] | undefined
  /** Model Profiles expanded into the Step's final candidates. */
  readonly profiles?: readonly ChoiceRecordProfile[] | undefined
  /** Facts read by conditional Agent Rule predicates at Step start. */
  readonly facts?: FactSnapshot | undefined
  /** Classifiers evaluated at Step start because a considered rule referenced them. */
  readonly classifiers?: readonly ChoiceRecordClassifier[] | undefined
  /** Parallel rule/Profile candidate provenance when an Agent Rule's `candidates` won. */
  readonly ruleCandidates?: readonly ResolvedRuleCandidate[] | undefined
  /** Experiment arm treatment recorded on matched live attempts (or side/live arms). */
  readonly arm?: ChoiceRecordArm | undefined
  /** True when an Agent Rule set `effort` (without replacing `candidates`). */
  readonly ruleEffortApplied?: boolean
}

/**
 * Builds an unclaimed version-1 `ChoiceRecord` from a resolved Agent, its layer
 * provenance, and the Step's ordered launch choices.
 */
export const buildChoiceRecord = (input: BuildChoiceRecordInput): ChoiceRecord => {
  const agent =
    input.resolved === undefined
      ? {
          id: input.agentId,
          kit: platformKit,
          kitVersion: builtinKitVersion,
          extendsChain: [input.agentId]
        }
      : {
          id: input.resolved.origin.id,
          kit: input.resolved.origin.kit ?? platformKit,
          kitVersion: input.resolved.origin.kitVersion ?? builtinKitVersion,
          extendsChain: [...input.resolved.extendsChain]
        }

  const buildCandidates = (): readonly ChoiceRecordCandidate[] => {
    if (input.hasRunOverride === true)
      return input.choices.map(choice => ({
        ...choiceFieldsOf(choice),
        source: { kind: 'run_override' }
      }))

    if (input.ruleCandidates !== undefined) {
      const remaining = [...input.ruleCandidates]

      return input.choices.map(choice => {
        const matchedIndex = remaining.findIndex(candidate => sameChoice(candidate.choice, choice))
        const matched = matchedIndex === -1 ? undefined : remaining.splice(matchedIndex, 1)[0]

        return {
          ...choiceFieldsOf(choice),
          source: matched === undefined ? { kind: 'unknown' } : matched.source
        }
      })
    }

    if (input.routing !== undefined && input.routing.source !== 'kit-pin') {
      const source = {
        kind: 'model_routing' as const,
        source: input.routing.source,
        role: input.routing.role,
        domain: input.routing.domain,
        posture: input.routing.posture
      }

      return input.choices.map(choice => ({
        ...choiceFieldsOf(choice),
        source
      }))
    }

    if (input.resolved === undefined)
      return input.choices.map(choice => ({
        ...choiceFieldsOf(choice),
        source: {
          kind: 'kit_agent',
          kit: platformKit,
          agent: input.agentId,
          fields: {}
        }
      }))

    const declared = kitCandidatesOf(input.resolved)
    const remaining = [...declared]

    return input.choices.map(choice => {
      const matchedIndex = remaining.findIndex(candidate => sameChoice(candidate, choice))

      if (matchedIndex !== -1) {
        const [matched] = remaining.splice(matchedIndex, 1)

        if (matched !== undefined) {
          if (input.ruleEffortApplied === true && matched.source.kind === 'kit_agent') {
            const { effort: _effort, ...fieldsWithoutEffort } = matched.source.fields

            return {
              ...matched,
              source: {
                ...matched.source,
                fields: fieldsWithoutEffort
              }
            }
          }

          return matched
        }
      }

      // Fallback when routing added or transformed a choice that does not match a declared Kit entry verbatim.
      return {
        ...choiceFieldsOf(choice),
        source:
          input.routing === undefined
            ? {
                kind: 'kit_agent',
                kit: agent.kit,
                agent: agent.id,
                fields: {}
              }
            : {
                kind: 'model_routing',
                source: input.routing.source,
                role: input.routing.role,
                domain: input.routing.domain,
                posture: input.routing.posture
              }
      }
    })
  }

  const rules = input.rules !== undefined && input.rules.length > 0 ? [...input.rules] : undefined

  const profiles =
    input.hasRunOverride !== true && input.profiles !== undefined && input.profiles.length > 0
      ? [...input.profiles]
      : undefined

  const facts = input.facts !== undefined && Object.keys(input.facts).length > 0 ? { ...input.facts } : undefined

  const classifiers =
    input.classifiers !== undefined && input.classifiers.length > 0 ? [...input.classifiers] : undefined

  return {
    version: 1,
    agent,
    candidates: buildCandidates(),
    ...(rules === undefined ? undefined : { rules }),
    ...(profiles === undefined ? undefined : { profiles }),
    ...(facts === undefined ? undefined : { facts }),
    ...(classifiers === undefined ? undefined : { classifiers }),
    ...(input.arm === undefined ? undefined : { arm: input.arm })
  }
}

/**
 * Strips any prior `claim` while keeping the Step's `agent`, `candidates`, `rules`, `profiles`,
 * `facts`, `classifiers`, and `arm` intact, for retry and send-back attempts. Returns `null` for
 * pre-KIT-799 attempts with no record.
 */
export const freshChoiceRecord = (record: ChoiceRecord | null): ChoiceRecord | null => {
  if (record === null) return null

  const arm =
    record.arm === undefined
      ? undefined
      : (() => {
          const { unavailableReason: _unavailable, ...rest } = record.arm

          return rest
        })()

  return {
    version: record.version,
    agent: record.agent,
    candidates: record.candidates,
    ...(record.rules === undefined ? undefined : { rules: record.rules }),
    ...(record.profiles === undefined ? undefined : { profiles: record.profiles }),
    ...(record.facts === undefined ? undefined : { facts: record.facts }),
    ...(record.classifiers === undefined ? undefined : { classifiers: record.classifiers }),
    ...(arm === undefined ? undefined : { arm })
  }
}

/** Builds the immutable claim receipt from the chosen offer at claim time. */
export const buildChoiceClaim = (input: {
  readonly chosenIndex: number
  readonly choice: AgentChoice & { readonly harness: string }
  readonly skipped: readonly SkippedChoice[]
  readonly runnerId: string
  readonly claimedAt: Date
  /** Only set when the launched model id differs from `choice.model`. */
  readonly launchedModelId?: string
}): ChoiceRecordClaim => {
  const launched = choiceLaunch(input.choice)

  return {
    chosenIndex: input.chosenIndex,
    chosen: {
      harness: input.choice.harness,
      ...(launched.model === undefined ? undefined : { model: launched.model }),
      ...(launched.effort === undefined ? undefined : { effort: launched.effort }),
      ...(launched.effortIgnored === undefined ? undefined : { effortIgnored: launched.effortIgnored }),
      ...(input.launchedModelId === undefined || input.launchedModelId === launched.model
        ? undefined
        : { launchedModelId: input.launchedModelId })
    },
    skipped: [...input.skipped],
    runnerId: input.runnerId,
    claimedAt: input.claimedAt.toISOString()
  }
}

/**
 * Single store write path for creating an agent `StepAttempt` with its initial `ChoiceRecord`.
 * Refuses creating an attempt that already carries a `claim`.
 */
export const createAgentStepAttempt = (
  tx: Transaction,
  values: Omit<typeof stepAttempts.$inferInsert, 'choiceRecordJson'>,
  choiceRecord: ChoiceRecord | null
) => {
  if (choiceRecord !== null && choiceRecord.claim !== undefined)
    return Effect.fail(
      new ApplicationError('choice_record_invalid', 'A newly created StepAttempt cannot already have a claim')
    )

  return tx
    .insert(stepAttempts)
    .values({
      ...values,
      choiceRecordJson: choiceRecord
    })
    .returning()
}

const sameCandidates = (left: readonly ChoiceRecordCandidate[], right: readonly ChoiceRecordCandidate[]) =>
  JSON.stringify(left) === JSON.stringify(right)

/**
 * Writes `claim` onto a `StepAttempt`'s `ChoiceRecord` exactly once.
 * Refuses a second claim write and refuses any change to `candidates`.
 * Pre-KIT-799 attempts with a `null` record remain `null`.
 */
export const recordChoiceClaim = (
  tx: Transaction,
  input: {
    readonly stepAttemptId: string
    readonly claim: ChoiceRecordClaim
    readonly expectedCandidates?: readonly ChoiceRecordCandidate[]
    /** Marks `record.arm.unavailableReason = 'arm_unavailable'` when a matched paired/shadow live attempt fell back. */
    readonly markArmUnavailable?: boolean
  }
): Effect.Effect<ChoiceRecord | null, Error> =>
  Effect.gen(function* () {
    const [existing] = yield* tx
      .select({ choiceRecordJson: stepAttempts.choiceRecordJson })
      .from(stepAttempts)
      .where(eq(stepAttempts.id, input.stepAttemptId))
      .for('update')
      .limit(1)

    if (existing === undefined) return yield* new ApplicationNotFoundError('StepAttempt not found')

    const record = existing.choiceRecordJson

    if (record === null) return null

    if (input.expectedCandidates !== undefined && !sameCandidates(record.candidates, input.expectedCandidates))
      return yield* new ApplicationError('choice_record_immutable', 'Choice Record candidates cannot be changed')

    if (record.claim !== undefined)
      return yield* new ApplicationError(
        'choice_record_immutable',
        'Choice Record claim has already been written for this StepAttempt'
      )

    const nextArm =
      input.markArmUnavailable === true &&
      record.arm !== undefined &&
      (record.arm.design === 'paired' ||
        record.arm.design === 'shadow' ||
        record.arm.design === 'split' ||
        record.arm.design === 'canary')
        ? { ...record.arm, unavailableReason: 'arm_unavailable' as const }
        : record.arm

    const next: ChoiceRecord = {
      ...record,
      ...(nextArm === undefined ? undefined : { arm: nextArm }),
      claim: input.claim
    }

    const [updated] = yield* tx
      .update(stepAttempts)
      .set({ choiceRecordJson: next })
      .where(
        and(
          eq(stepAttempts.id, input.stepAttemptId),
          sql`${stepAttempts.choiceRecordJson} IS NOT NULL`,
          sql`NOT (${stepAttempts.choiceRecordJson} ? 'claim')`
        )
      )
      .returning({ choiceRecordJson: stepAttempts.choiceRecordJson })

    if (updated === undefined)
      return yield* new ApplicationError(
        'choice_record_immutable',
        'Choice Record claim has already been written for this StepAttempt'
      )

    return updated.choiceRecordJson
  })

/**
 * Guarded update helper for `ChoiceRecord.candidates`. Always refuses mutating
 * candidates once a record has been written on a `StepAttempt`.
 */
export const updateChoiceCandidates = (
  tx: Transaction,
  stepAttemptId: string,
  candidates: readonly ChoiceRecordCandidate[]
): Effect.Effect<never, Error> =>
  Effect.gen(function* () {
    const [existing] = yield* tx
      .select({ choiceRecordJson: stepAttempts.choiceRecordJson })
      .from(stepAttempts)
      .where(eq(stepAttempts.id, stepAttemptId))
      .for('update')
      .limit(1)

    if (existing === undefined) return yield* new ApplicationNotFoundError('StepAttempt not found')

    if (existing.choiceRecordJson !== null && !sameCandidates(existing.choiceRecordJson.candidates, candidates))
      return yield* new ApplicationError('choice_record_immutable', 'Choice Record candidates cannot be changed')

    return yield* new ApplicationError('choice_record_immutable', 'Choice Record candidates are immutable')
  })
