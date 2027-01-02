import {
  agentRuleClassifierNames,
  agentRuleMatches,
  antigravityRejectsEffort,
  classify,
  classifierResultToFactValue,
  collectPredicateFactNames,
  isWorkPathFact,
  knownPathSetFact,
  knownSetFact,
  knownStringFact,
  PlatformFactNames,
  readFact,
  resolveAgentRules,
  resolveAgentWithProvenance,
  resolveLayered,
  unknownFact,
  validateGivenFacts,
  WorkFactNames,
  type AgentResolveClassifier,
  type AgentResolveFactEntry,
  type AgentResolveFactOrigin,
  type AgentResolveFactValue,
  type AgentResolveResponse,
  type AgentResolveRule,
  type AgentRuleOwner,
  type ChoiceRecordCandidate,
  type Classifier,
  type FactSnapshot,
  type FactValue
} from '@kitman/core'
import type * as RuntimeType from '@kitman/core/runtime-type'
import { taskKeys, tasks, taskTypes } from '@kitman/db'
import { readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { priorityFromValue } from '@kitman/tasks/domain'
import { and, eq, or } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { listClassifiers } from './classifier'
import { readLatestTaskCorrections, toClassifyTaskInput } from './task-classifier-corrections'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { readTaskFactInputs } from './facts'
import {
  agentListings,
  buildProgramAgent,
  buildResolvedAgentSources,
  loadAgentRuleContext,
  loopListings,
  programLoop,
  type LoopScope
} from './loop-catalog'
import type { Transaction } from './program-journal'
import { kitCandidatesOf } from './program-run/choice-record'

type Reader = KitmanDbValue | Transaction

export interface AgentResolveTaskRow {
  readonly id: string
  readonly taskKey: string
  readonly teamId: string
  readonly priority: number
  readonly missionId: string | null
  readonly plannedPathsJson: readonly string[]
  readonly typeName: string | null
  readonly repoBindingId: string | null
}

/**
 * Loads a Task (by id or key) within `workspaceId` under ADR-0076 Team visibility.
 * Returns `undefined` when the Task does not exist or its Team is unreadable to `reader`.
 */
export const readAgentResolveTask = (
  db: Reader,
  workspaceId: string,
  taskRef: string,
  reader: TeamReaderValue | undefined
): Effect.Effect<AgentResolveTaskRow | undefined, Error> =>
  Effect.gen(function* () {
    const normalizedKey = taskRef.trim().toUpperCase()

    const [keyMatch] = yield* db
      .select({ taskId: taskKeys.taskId })
      .from(taskKeys)
      .where(and(eq(taskKeys.workspaceId, workspaceId), eq(taskKeys.key, normalizedKey)))
      .limit(1)

    const matchCondition =
      keyMatch !== undefined ? or(eq(tasks.id, taskRef), eq(tasks.id, keyMatch.taskId)) : eq(tasks.id, taskRef)

    const [row] = yield* db
      .select({
        id: tasks.id,
        taskKey: tasks.taskKey,
        teamId: tasks.teamId,
        priority: tasks.priority,
        missionId: tasks.missionId,
        plannedPathsJson: tasks.plannedPathsJson,
        typeName: taskTypes.name,
        repoBindingId: tasks.repoBindingId
      })
      .from(tasks)
      .leftJoin(taskTypes, eq(taskTypes.id, tasks.typeId))
      .where(and(eq(tasks.workspaceId, workspaceId), matchCondition, readableTeam(tasks.teamId, reader)))
      .limit(1)

    return row
  })

export interface ResolveAgentDryRunInput {
  readonly workspaceId: string
  readonly teamId?: string | undefined
  readonly agent: string
  readonly loop?: string | undefined
  readonly role?: string | undefined
  readonly task?: AgentResolveTaskRow | undefined
  readonly facts?: Readonly<Record<string, RuntimeType.JsonValue>> | undefined
  /** Whether the caller holds ForgeContentAccess for Task-derived path Facts. Fail-closed when omitted. */
  readonly canReadTaskPaths?: boolean | undefined
}

const staticStageFactNames = (classifier: Classifier): string[] => {
  const names = new Set<string>()

  for (const stage of classifier.stages) {
    if (stage.kind !== 'static') continue

    for (const entry of stage.entries) {
      if (entry.repoBinding !== undefined) names.add('repo.binding')

      // SAFETY: FactPredicate is a closed JSON object structure.
      for (const name of collectPredicateFactNames(entry.when as RuntimeType.JsonObject)) {
        names.add(name)
      }
    }
  }

  return [...names]
}

const buildUnknownBaseline = (): FactSnapshot => {
  const baseline: Record<string, FactValue> = {}

  for (const name of PlatformFactNames) baseline[name] = unknownFact

  for (const name of WorkFactNames) baseline[name] = unknownFact

  return baseline
}

/**
 * Dry-run resolves an Agent for an Owner, optional Loop/role, optional Task, and optional explicit Facts.
 * Strictly read-only: performs only SELECT queries and writes nothing.
 */
export const resolveAgentDryRun = (
  db: Reader,
  input: ResolveAgentDryRunInput
): Effect.Effect<AgentResolveResponse, Error> =>
  Effect.gen(function* () {
    const owner: AgentRuleOwner = {
      workspaceId: input.workspaceId,
      ...(input.teamId === undefined ? undefined : { teamId: input.teamId })
    }

    const scope: LoopScope = {
      workspaceId: input.workspaceId,
      ...(input.teamId === undefined ? undefined : { teamId: input.teamId })
    }

    const listings = yield* agentListings(db, scope)
    const { workspaceRules, teamRules, profiles, providedSkills } = yield* loadAgentRuleContext(db, scope)

    const merged = yield* Effect.try({
      try: () => resolveAgentWithProvenance(input.agent, listings),
      catch: error => new ApplicationError('agent_unresolved', error instanceof Error ? error.message : String(error))
    })

    const entry = resolveLayered(input.agent, listings)?.entry

    if (merged === undefined || entry === undefined)
      return yield* new ApplicationNotFoundError(`Agent "${input.agent}" not found`)

    let role = input.role

    if (role === undefined && input.loop !== undefined) {
      const requestedLoop = input.loop
      const loopListing = yield* loopListings(db, scope)
      const resolvedLoop = resolveLayered(requestedLoop, loopListing)

      if (resolvedLoop === undefined) return yield* new ApplicationNotFoundError(`Loop "${requestedLoop}" not found`)

      const { loop } = programLoop(requestedLoop, resolvedLoop)

      const matchingRoles = Object.entries(loop.agents ?? {})
        .filter(([, id]) => id === input.agent)
        .map(([candidateRole]) => candidateRole)
        .toSorted((left, right) => left.localeCompare(right))

      role = matchingRoles[0]
    }

    const availableClassifiers = (yield* listClassifiers(db, owner)).items
    const classifierByName = new Map(availableClassifiers.map(classifier => [classifier.name, classifier]))

    const validation = validateGivenFacts(input.facts ?? {}, availableClassifiers)

    if (!validation.ok) return yield* new ApplicationError('fact_invalid', validation.error)

    const baseFacts = new Map<string, FactValue>(Object.entries(buildUnknownBaseline()))
    const factOrigins = new Map<string, AgentResolveFactOrigin>()

    for (const name of baseFacts.keys()) factOrigins.set(name, 'unknown')

    if (input.task !== undefined) {
      const taskInputs = yield* readTaskFactInputs(db, input.task)

      const setTaskFact = (name: string, value: FactValue) => {
        baseFacts.set(name, value)
        factOrigins.set(name, value.status === 'known' ? 'task' : 'unknown')
      }

      setTaskFact('task.type', input.task.typeName == null ? unknownFact : knownStringFact(input.task.typeName))
      setTaskFact('task.labels', knownSetFact(taskInputs.labels))
      setTaskFact('task.team', knownStringFact(input.task.teamId))
      setTaskFact('task.priority', knownStringFact(priorityFromValue(input.task.priority)))
      setTaskFact('task.mission', input.task.missionId == null ? unknownFact : knownStringFact(input.task.missionId))
      setTaskFact(
        'work.paths.planned',
        input.task.plannedPathsJson.length === 0 ? unknownFact : knownPathSetFact(input.task.plannedPathsJson)
      )

      if (taskInputs.repo !== undefined) {
        setTaskFact('repo.binding', knownStringFact(taskInputs.repo.id))
        setTaskFact('repo.path', knownStringFact(`${taskInputs.repo.owner}/${taskInputs.repo.name}`))
      }
    }

    // Explicit non-tag Facts override Task-derived values by name.
    for (const [name, value] of Object.entries(validation.facts)) {
      if (name.startsWith('tag.')) continue

      baseFacts.set(name, value)
      factOrigins.set(name, 'given')
    }

    const target = {
      agent: { id: input.agent, extendsChain: merged.extendsChain },
      ...(role === undefined ? undefined : { role }),
      ...(input.loop === undefined ? undefined : { loop: input.loop })
    }

    const orderedMatchingRules = [
      ...workspaceRules.filter(rule => rule.match.facts === undefined),
      ...workspaceRules.filter(rule => rule.match.facts !== undefined),
      ...teamRules.filter(rule => rule.match.facts === undefined),
      ...teamRules.filter(rule => rule.match.facts !== undefined)
    ].filter(rule => agentRuleMatches(rule.match, target))

    const referencedClassifiers = new Set<string>()

    for (const rule of orderedMatchingRules) {
      if (rule.match.facts === undefined) continue

      for (const name of agentRuleClassifierNames(rule.match)) referencedClassifiers.add(name)
    }

    const classifierNamesToReport = [...new Set([...referencedClassifiers, ...validation.givenTagValues.keys()])].sort(
      (left, right) => left.localeCompare(right)
    )

    const labelsEntry = baseFacts.get('task.labels')

    const baseLabels =
      labelsEntry !== undefined && labelsEntry.status === 'known' && Array.isArray(labelsEntry.value)
        ? labelsEntry.value
        : undefined

    const taskCorrections = input.task === undefined ? undefined : yield* readLatestTaskCorrections(db, input.task.id)

    const baseFactSnapshot: FactSnapshot = Object.fromEntries(baseFacts.entries())
    const evalFacts = new Map<string, FactValue>(baseFacts.entries())
    const classifierResults: AgentResolveClassifier[] = []
    const classifierReadFacts = new Set<string>()

    for (const name of classifierNamesToReport) {
      const classifier = classifierByName.get(name)

      if (classifier === undefined) continue

      const tagFactName = `tag.${name}`

      if (validation.givenTagValues.has(name)) {
        const givenValue = validation.givenTagValues.get(name)
        const givenFact = validation.facts[tagFactName]

        if (givenFact !== undefined) evalFacts.set(tagFactName, givenFact)
        factOrigins.set(tagFactName, 'given')

        classifierResults.push({
          name: classifier.name,
          classifierId: classifier.id,
          revision: classifier.revision,
          cardinality: classifier.cardinality,
          stage: 'given',
          tags: Array.isArray(givenValue) ? [...givenValue] : givenValue === undefined ? [] : [givenValue],
          reasons: []
        })
        continue
      }

      const correction = taskCorrections?.get(classifier.id)

      const taskInput =
        baseLabels === undefined && correction === undefined
          ? undefined
          : toClassifyTaskInput(baseLabels ?? [], correction)

      const result = classify(classifier, baseFactSnapshot, taskInput)

      evalFacts.set(tagFactName, classifierResultToFactValue(result))

      const ranHuman = result.reasons.some(reason => reason.stage === 'human' && reason.code !== 'no_task')

      if (ranHuman) classifierReadFacts.add('task.labels')

      const ranStatic = result.reasons.some(reason => reason.stage === 'static')

      if (ranStatic) {
        for (const factName of staticStageFactNames(classifier)) classifierReadFacts.add(factName)
      }

      if (result.value.status === 'unknown') {
        factOrigins.set(tagFactName, 'unknown')
      } else if (result.stage === 'human') {
        factOrigins.set(tagFactName, factOrigins.get('task.labels') ?? 'unknown')
      } else if (result.stage === 'static') {
        const matchedFactOrigins = result.reasons.flatMap(reason =>
          reason.stage === 'static' && reason.code === 'entry_matched'
            ? reason.facts.map(factName => factOrigins.get(factName) ?? 'unknown')
            : []
        )

        const derivedOrigin: AgentResolveFactOrigin = matchedFactOrigins.includes('task')
          ? 'task'
          : matchedFactOrigins.includes('given')
            ? 'given'
            : 'unknown'

        factOrigins.set(tagFactName, derivedOrigin)
      } else {
        factOrigins.set(tagFactName, 'unknown')
      }

      classifierResults.push({
        name: classifier.name,
        classifierId: classifier.id,
        revision: classifier.revision,
        cardinality: classifier.cardinality,
        ...(result.stage === undefined ? undefined : { stage: result.stage }),
        tags:
          result.value.status === 'unknown'
            ? ('unknown' as const)
            : Array.isArray(result.value.value)
              ? [...result.value.value]
              : [result.value.value],
        reasons: result.reasons.map(reason => ({ ...reason }))
      })
    }

    const evalFactSnapshot: FactSnapshot = Object.fromEntries(evalFacts.entries())

    const ruleResolution = resolveAgentRules({
      target,
      workspaceRules,
      teamRules,
      profiles,
      facts: evalFactSnapshot,
      baseEffort: merged.agent.effort,
      baseSkills: merged.agent.skills,
      baseInstructions: merged.agent.instructions,
      ...(providedSkills === undefined ? undefined : { providedSkills })
    })

    if (ruleResolution.missingProfiles.length > 0)
      return yield* new ApplicationError(
        'model_profile_missing',
        `Model Profile(s) not found for Agent "${input.agent}": ${ruleResolution.missingProfiles.join(', ')}.`
      )

    const resolvedAgentFields = {
      ...buildProgramAgent(merged, entry, ruleResolution, {
        ...(role === undefined ? undefined : { role }),
        ...(input.loop === undefined ? undefined : { loop: input.loop })
      }),
      sources: buildResolvedAgentSources(merged, ruleResolution)
    }

    const candidates: readonly ChoiceRecordCandidate[] =
      ruleResolution.candidates !== undefined && ruleResolution.candidates.length > 0
        ? ruleResolution.candidates.map(candidate => ({
            ...(candidate.choice.harness === undefined ? undefined : { harness: candidate.choice.harness }),
            ...(candidate.choice.model === undefined ? undefined : { model: candidate.choice.model }),
            ...(candidate.choice.effort === undefined ? undefined : { effort: candidate.choice.effort }),
            source: candidate.source
          }))
        : kitCandidatesOf(merged).map((candidate, index) => {
            if (ruleResolution.effort === undefined) return candidate

            if (index === 0) {
              const rejectsEffort = antigravityRejectsEffort(merged.agent.harness, merged.agent.model)

              if (rejectsEffort) return candidate

              const source =
                candidate.source.kind === 'kit_agent'
                  ? {
                      ...candidate.source,
                      fields: {
                        ...(candidate.source.fields.harness === undefined
                          ? undefined
                          : { harness: candidate.source.fields.harness }),
                        ...(candidate.source.fields.model === undefined
                          ? undefined
                          : { model: candidate.source.fields.model })
                      }
                    }
                  : candidate.source

              return {
                ...candidate,
                effort: ruleResolution.effort,
                source
              }
            }

            if (candidate.effort !== undefined || antigravityRejectsEffort(candidate.harness, candidate.model))
              return candidate

            return {
              ...candidate,
              effort: ruleResolution.effort
            }
          })

    const evaluatedByRuleId = new Map(ruleResolution.evaluatedRules.map(ref => [ref.ruleId, ref]))

    const rules: AgentResolveRule[] = orderedMatchingRules.map(rule => {
      const evaluated = evaluatedByRuleId.get(rule.id)
      const conditional = rule.match.facts !== undefined

      return {
        ruleId: rule.id,
        revision: rule.revision,
        owner: rule.owner,
        match: rule.match,
        matched: evaluated?.matched ?? !conditional,
        conditional,
        fields: evaluated === undefined ? [] : [...evaluated.fields],
        ...(evaluated?.skippedSkills === undefined ? undefined : { skippedSkills: [...evaluated.skippedSkills] })
      }
    })

    const readFactNames = [
      ...new Set([...Object.keys(ruleResolution.readFacts), ...classifierReadFacts, ...Object.keys(validation.facts)])
    ].sort((left, right) => left.localeCompare(right))

    const canReadTaskPaths = input.canReadTaskPaths === true

    const facts: AgentResolveFactEntry[] = readFactNames.map(name => {
      const rawValue = readFact(evalFactSnapshot, name)
      const origin: AgentResolveFactOrigin = factOrigins.get(name) ?? (rawValue.status === 'known' ? 'task' : 'unknown')

      const value: AgentResolveFactValue =
        isWorkPathFact(name) && origin === 'task' && !canReadTaskPaths && rawValue.status === 'known'
          ? { status: 'redacted', count: Array.isArray(rawValue.value) ? rawValue.value.length : 1 }
          : rawValue

      return { name, value, origin }
    })

    return {
      owner,
      agent: resolvedAgentFields,
      ...(input.task === undefined ? undefined : { task: { id: input.task.id, key: input.task.taskKey } }),
      candidates: [...candidates],
      rules,
      classifiers: classifierResults,
      facts
    }
  })
