import {
  agentRuleClassifierNames,
  agentRuleProfileNames,
  agentRuleSkillNames,
  computeAgentRuleFlags,
  createId,
  effectiveClassifiers,
  formatAgentRuleFlags,
  formatAgentRuleMatch,
  isKnownHarness,
  normalizeAgentRuleMatch,
  notificationPreferenceOf,
  PinnedHarnessIds,
  validateAgentRuleFactsAgainstClassifiers,
  type AgentRule,
  type AgentRuleCandidate,
  type AgentRuleDeleted,
  type AgentRuleFlag,
  type AgentRuleHistory,
  type AgentRuleInlineChoiceInput,
  type AgentRuleInstructionPatch,
  type AgentRuleList,
  type AgentRuleMatch,
  type AgentRuleOwner,
  type AgentRuleRevision,
  type AgentRuleSet,
  type AgentRuleSetInput,
  type AgentRuleSetUpdate,
  type AgentRuleSkillsPatch,
  type Classifier,
  type ModelProfileDeletedRuleRef,
  type ModelProfileHarness
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import {
  agentRuleRevisions,
  agentRules,
  classifiers,
  members,
  modelProfiles,
  notifications as notificationRecords,
  organizations,
  teamMembers,
  teams
} from '@kitman/db'
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { agentListings, ownerKitSkillNames } from './loop-catalog'
import type { Transaction } from './program-journal'
import { workspaceNotificationPreferences } from './workspace-preferences'

type Reader = KitmanDbValue | Transaction

/**
 * Workspace-scoped advisory transaction lock shared by all Model Profile and Agent Rule mutations.
 * Acquiring this single lock first guarantees deadlock freedom and zero TOCTOU between rule edits
 * and Profile deletions (e.g., concurrent Workspace Profile delete vs Team rule create).
 */
export const lockModelChoiceConfig = (tx: Transaction, workspaceId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`model_choice_config:${workspaceId}`}, 0))`)

const ownerOfRow = (row: { readonly workspaceId: string; readonly teamId: string | null }): AgentRuleOwner => ({
  workspaceId: row.workspaceId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId })
})

const ownerWhere = (owner: AgentRuleOwner) =>
  and(
    eq(agentRules.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(agentRules.teamId) : eq(agentRules.teamId, owner.teamId)
  )

const assertKnownHarness = (harness: string): Effect.Effect<ModelProfileHarness, ApplicationError> =>
  isKnownHarness(harness)
    ? Effect.succeed(harness)
    : Effect.fail(
        new ApplicationError(
          'unknown_harness',
          `Unknown Harness "${harness}". Known Harnesses: ${PinnedHarnessIds.join(', ')}.`
        )
      )

const validateInlineChoice = (
  choice: AgentRuleInlineChoiceInput
): Effect.Effect<AgentRuleCandidate, ApplicationError> =>
  Effect.map(assertKnownHarness(choice.harness), harness => ({
    harness,
    ...(choice.model === undefined ? undefined : { model: choice.model }),
    ...(choice.effort === undefined ? undefined : { effort: choice.effort })
  }))

const normalizeSkillsPatch = (patch: AgentRuleSkillsPatch): AgentRuleSkillsPatch => {
  const add = patch.add === undefined ? undefined : [...new Set(patch.add)]
  const remove = patch.remove === undefined ? undefined : [...new Set(patch.remove)]

  return {
    ...(add === undefined ? undefined : { add }),
    ...(remove === undefined ? undefined : { remove })
  }
}

const normalizeInstructionPatches = (
  patches: readonly AgentRuleInstructionPatch[]
): readonly AgentRuleInstructionPatch[] =>
  patches.map(patch => ({
    section: patch.section.trim(),
    mode: patch.mode,
    text: patch.text
  }))

const toClassifierRef = (row: typeof classifiers.$inferSelect): Classifier => ({
  id: row.id,
  owner: ownerOfRow(row),
  name: row.name,
  description: row.description,
  cardinality: row.cardinality,
  tags: [...row.tagsJson],
  stages: [...row.stagesJson],
  revision: row.revision,
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString()
})

export const validateAgentRuleMatchIn = (
  db: Reader,
  owner: AgentRuleOwner,
  match: AgentRuleMatch
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (match.facts === undefined) return

    const referencedNames = agentRuleClassifierNames(match)

    let effective: readonly Classifier[] = []

    if (referencedNames.length > 0) {
      const ownerCondition =
        owner.teamId === undefined
          ? isNull(classifiers.teamId)
          : or(isNull(classifiers.teamId), eq(classifiers.teamId, owner.teamId))

      const foundRows = yield* db
        .select()
        .from(classifiers)
        .where(
          and(
            eq(classifiers.workspaceId, owner.workspaceId),
            ownerCondition,
            inArray(classifiers.name, referencedNames),
            isNull(classifiers.deletedAt)
          )
        )

      const workspace = foundRows.filter(row => row.teamId === null).map(toClassifierRef)
      const team = foundRows.filter(row => row.teamId !== null).map(toClassifierRef)

      effective = effectiveClassifiers({ workspace, ...(owner.teamId === undefined ? undefined : { team }) })

      const found = new Set(effective.map(classifier => classifier.name))
      const missing = referencedNames.filter(name => !found.has(name))

      if (missing.length > 0) {
        const scope = owner.teamId === undefined ? 'Workspace' : `Team "${owner.teamId}" or its Workspace`

        return yield* new ApplicationError(
          'classifier_missing',
          `Classifier(s) not found for ${scope}: ${missing.join(', ')}.`
        )
      }
    }

    const predicateError = validateAgentRuleFactsAgainstClassifiers(match.facts, effective)

    if (predicateError !== undefined) return yield* new ApplicationError('agent_rule_invalid', predicateError)
  })

export const validateAgentRuleSetIn = (
  db: Reader,
  owner: AgentRuleOwner,
  input: AgentRuleSetInput | AgentRuleSet
): Effect.Effect<AgentRuleSet, Error> =>
  Effect.gen(function* () {
    const candidates =
      input.candidates === undefined
        ? undefined
        : yield* Effect.forEach(input.candidates, candidate =>
            RuntimeType.isString(candidate) ? Effect.succeed(candidate) : validateInlineChoice(candidate)
          )

    const skills = input.skills === undefined ? undefined : normalizeSkillsPatch(input.skills)

    const instructions = input.instructions === undefined ? undefined : normalizeInstructionPatches(input.instructions)

    const set: AgentRuleSet = {
      ...(candidates === undefined ? undefined : { candidates }),
      ...(input.effort === undefined ? undefined : { effort: input.effort }),
      ...(skills === undefined ? undefined : { skills }),
      ...(instructions === undefined ? undefined : { instructions })
    }

    const profileNames = agentRuleProfileNames(set)

    if (profileNames.length > 0) {
      const ownerCondition =
        owner.teamId === undefined
          ? isNull(modelProfiles.teamId)
          : or(isNull(modelProfiles.teamId), eq(modelProfiles.teamId, owner.teamId))

      const foundRows = yield* db
        .select({ name: modelProfiles.name })
        .from(modelProfiles)
        .where(
          and(
            eq(modelProfiles.workspaceId, owner.workspaceId),
            ownerCondition,
            inArray(modelProfiles.name, profileNames),
            isNull(modelProfiles.deletedAt)
          )
        )

      const found = new Set(foundRows.map(row => row.name))
      const missing = profileNames.filter(name => !found.has(name))

      if (missing.length > 0) {
        const scope = owner.teamId === undefined ? 'Workspace' : `Team "${owner.teamId}" or its Workspace`

        return yield* new ApplicationError(
          'model_profile_missing',
          `Model Profile(s) not found for ${scope}: ${missing.join(', ')}.`
        )
      }
    }

    const skillNames = agentRuleSkillNames(set)

    if (skillNames.length > 0) {
      const knownSkills = yield* ownerKitSkillNames(db, owner)
      const knownSet = new Set(knownSkills)
      const unknown = skillNames.filter(name => !knownSet.has(name))

      if (unknown.length > 0) {
        const scope = owner.teamId === undefined ? 'Workspace' : `Team "${owner.teamId}"`
        const available = knownSkills.length === 0 ? 'none' : knownSkills.join(', ')

        return yield* new ApplicationError(
          'unknown_kit_skill',
          `Unknown skill(s) for ${scope}: ${unknown.join(', ')}. Skills provided by the Owner's Kits: ${available}.`
        )
      }
    }

    return set
  })

const mergeRuleSet = (current: AgentRuleSet, patch: AgentRuleSetUpdate | undefined): AgentRuleSetInput => {
  if (patch === undefined) return current

  const candidates = patch.candidates === undefined ? current.candidates : (patch.candidates ?? undefined)
  const effort = patch.effort === undefined ? current.effort : (patch.effort ?? undefined)
  const skills = patch.skills === undefined ? current.skills : (patch.skills ?? undefined)
  const instructions = patch.instructions === undefined ? current.instructions : (patch.instructions ?? undefined)

  return {
    ...(candidates === undefined ? undefined : { candidates }),
    ...(effort === undefined ? undefined : { effort }),
    ...(skills === undefined ? undefined : { skills }),
    ...(instructions === undefined ? undefined : { instructions })
  }
}

const toAgentRule = (row: typeof agentRules.$inferSelect): AgentRule => ({
  id: row.id,
  owner: ownerOfRow(row),
  match: row.matchJson,
  set: row.setJson,
  position: row.position,
  revision: row.revision,
  flags: row.flagsJson,
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString()
})

const toAgentRuleRevision = (row: typeof agentRuleRevisions.$inferSelect): AgentRuleRevision => ({
  id: row.id,
  ruleId: row.ruleId,
  owner: ownerOfRow(row),
  revision: row.revision,
  action: row.action,
  match: row.matchJson,
  set: row.setJson,
  position: row.position,
  ...(row.restoredFromRevision === null ? undefined : { restoredFromRevision: row.restoredFromRevision }),
  createdBy: row.createdBy,
  createdAt: row.createdAt.toISOString()
})

const ruleRefOf = (row: typeof agentRules.$inferSelect): ModelProfileDeletedRuleRef => ({
  id: row.id,
  owner: ownerOfRow(row),
  summary: formatAgentRuleMatch(row.matchJson)
})

/** Formats a list of rule references for refusal messages. */
export const formatRuleRefs = (refs: readonly ModelProfileDeletedRuleRef[]): string =>
  refs
    .map(ref => {
      const scope = ref.owner.teamId === undefined ? 'workspace' : `team ${ref.owner.teamId}`

      return `rule ${ref.id} (${scope}, ${ref.summary})`
    })
    .join('; ')

/**
 * Checks whether deleting a Model Profile is allowed given active Agent Rules.
 * Must be called inside the transaction holding `lockModelChoiceConfig(tx, owner.workspaceId)`.
 *
 * - Workspace Profile: refused while any Workspace rule names it, OR any Team rule names it in a Team
 *   without its own active shadow Profile of that name.
 * - Team Profile shadowing a Workspace Profile: allowed; returns the Team rules that now resolve to
 *   the Workspace Profile.
 * - Team Profile with no Workspace Profile of that name: refused while a Team rule names it.
 */
export const checkModelProfileDeleteAgainstRules = (
  tx: Transaction,
  owner: AgentRuleOwner,
  profileName: string
): Effect.Effect<{ readonly shadowedRules?: readonly ModelProfileDeletedRuleRef[] }, Error> =>
  Effect.gen(function* () {
    if (owner.teamId === undefined) {
      const activeRules = yield* tx
        .select()
        .from(agentRules)
        .where(and(eq(agentRules.workspaceId, owner.workspaceId), isNull(agentRules.deletedAt)))
        .orderBy(asc(agentRules.position), asc(agentRules.createdAt), asc(agentRules.id))
        .for('update')

      const shadowRows = yield* tx
        .select({ teamId: modelProfiles.teamId })
        .from(modelProfiles)
        .where(
          and(
            eq(modelProfiles.workspaceId, owner.workspaceId),
            eq(modelProfiles.name, profileName),
            isNull(modelProfiles.deletedAt)
          )
        )

      const teamsWithShadow = new Set(shadowRows.flatMap(row => (row.teamId === null ? [] : [row.teamId])))

      const blocking = activeRules
        .filter(rule => {
          if (!agentRuleProfileNames(rule.setJson).includes(profileName)) return false

          if (rule.teamId === null) return true

          return !teamsWithShadow.has(rule.teamId)
        })
        .map(ruleRefOf)

      if (blocking.length > 0)
        return yield* new ApplicationError(
          'model_profile_in_use',
          `Cannot delete Workspace Model Profile "${profileName}" because it is referenced by: ${formatRuleRefs(blocking)}.`
        )

      return {}
    }

    const [workspaceProfile] = yield* tx
      .select({ id: modelProfiles.id })
      .from(modelProfiles)
      .where(
        and(
          eq(modelProfiles.workspaceId, owner.workspaceId),
          isNull(modelProfiles.teamId),
          eq(modelProfiles.name, profileName),
          isNull(modelProfiles.deletedAt)
        )
      )
      .limit(1)

    const teamRules = yield* tx
      .select()
      .from(agentRules)
      .where(
        and(
          eq(agentRules.workspaceId, owner.workspaceId),
          eq(agentRules.teamId, owner.teamId),
          isNull(agentRules.deletedAt)
        )
      )
      .orderBy(asc(agentRules.position), asc(agentRules.createdAt), asc(agentRules.id))
      .for('update')

    const referencing = teamRules
      .filter(rule => agentRuleProfileNames(rule.setJson).includes(profileName))
      .map(ruleRefOf)

    if (workspaceProfile === undefined) {
      if (referencing.length > 0)
        return yield* new ApplicationError(
          'model_profile_in_use',
          `Cannot delete Team Model Profile "${profileName}" because it is referenced by: ${formatRuleRefs(referencing)}.`
        )

      return {}
    }

    return referencing.length > 0 ? { shadowedRules: referencing } : {}
  })

/**
 * Checks whether deleting a Classifier is allowed given active Agent Rules.
 * Must be called inside the transaction holding `lockModelChoiceConfig(tx, owner.workspaceId)`.
 *
 * - Workspace Classifier: refused while any Workspace rule references it by name, OR any Team rule
 *   references it in a Team without its own active shadow Classifier of that name.
 * - Team Classifier shadowing a Workspace Classifier: allowed; returns the Team rules that now read
 *   the Workspace's Classifier.
 * - Team Classifier with no Workspace Classifier of that name: refused while a Team rule references it.
 */
export const checkClassifierDeleteAgainstRules = (
  tx: Transaction,
  owner: AgentRuleOwner,
  classifierName: string
): Effect.Effect<{ readonly shadowedRules?: readonly ModelProfileDeletedRuleRef[] }, Error> =>
  Effect.gen(function* () {
    if (owner.teamId === undefined) {
      const activeRules = yield* tx
        .select()
        .from(agentRules)
        .where(and(eq(agentRules.workspaceId, owner.workspaceId), isNull(agentRules.deletedAt)))
        .orderBy(asc(agentRules.position), asc(agentRules.createdAt), asc(agentRules.id))
        .for('update')

      const shadowRows = yield* tx
        .select({ teamId: classifiers.teamId })
        .from(classifiers)
        .where(
          and(
            eq(classifiers.workspaceId, owner.workspaceId),
            eq(classifiers.name, classifierName),
            isNull(classifiers.deletedAt)
          )
        )

      const teamsWithShadow = new Set(shadowRows.flatMap(row => (row.teamId === null ? [] : [row.teamId])))

      const blocking = activeRules
        .filter(rule => {
          if (!agentRuleClassifierNames(rule.matchJson).includes(classifierName)) return false

          if (rule.teamId === null) return true

          return !teamsWithShadow.has(rule.teamId)
        })
        .map(ruleRefOf)

      if (blocking.length > 0)
        return yield* new ApplicationError(
          'classifier_in_use',
          `Cannot delete Workspace Classifier "${classifierName}" because it is referenced by: ${formatRuleRefs(blocking)}.`
        )

      return {}
    }

    const [workspaceClassifier] = yield* tx
      .select({ id: classifiers.id })
      .from(classifiers)
      .where(
        and(
          eq(classifiers.workspaceId, owner.workspaceId),
          isNull(classifiers.teamId),
          eq(classifiers.name, classifierName),
          isNull(classifiers.deletedAt)
        )
      )
      .limit(1)

    const teamRules = yield* tx
      .select()
      .from(agentRules)
      .where(
        and(
          eq(agentRules.workspaceId, owner.workspaceId),
          eq(agentRules.teamId, owner.teamId),
          isNull(agentRules.deletedAt)
        )
      )
      .orderBy(asc(agentRules.position), asc(agentRules.createdAt), asc(agentRules.id))
      .for('update')

    const referencing = teamRules
      .filter(rule => agentRuleClassifierNames(rule.matchJson).includes(classifierName))
      .map(ruleRefOf)

    if (workspaceClassifier === undefined) {
      if (referencing.length > 0)
        return yield* new ApplicationError(
          'classifier_in_use',
          `Cannot delete Team Classifier "${classifierName}" because it is referenced by: ${formatRuleRefs(referencing)}.`
        )

      return {}
    }

    return referencing.length > 0 ? { shadowedRules: referencing } : {}
  })

/** Lists active unconditional Agent Rules for an Owner in position order. */
export const listAgentRules = (db: Reader, owner: AgentRuleOwner): Effect.Effect<AgentRuleList, Error> =>
  Effect.gen(function* () {
    const rows = yield* db
      .select()
      .from(agentRules)
      .where(and(ownerWhere(owner), isNull(agentRules.deletedAt)))
      .orderBy(asc(agentRules.position), asc(agentRules.createdAt), asc(agentRules.id))

    return {
      workspaceId: owner.workspaceId,
      ...(owner.teamId === undefined ? undefined : { teamId: owner.teamId }),
      items: rows.map(toAgentRule)
    }
  })

/** Shows an active Agent Rule by id for an Owner. */
export const showAgentRule = (db: Reader, owner: AgentRuleOwner, id: string): Effect.Effect<AgentRule, Error> =>
  Effect.gen(function* () {
    const [row] = yield* db
      .select()
      .from(agentRules)
      .where(and(ownerWhere(owner), eq(agentRules.id, id), isNull(agentRules.deletedAt)))
      .limit(1)

    if (row === undefined) return yield* new ApplicationNotFoundError(`Agent Rule "${id}" not found`)

    return toAgentRule(row)
  })

/** Creates an unconditional Agent Rule at the end of the Owner's rule list and writes revision 1. */
export const createAgentRule = (
  db: KitmanDbValue,
  owner: AgentRuleOwner,
  input: {
    readonly match: AgentRuleMatch
    readonly set: AgentRuleSetInput
    readonly userId: string
    readonly now?: Date
  }
): Effect.Effect<AgentRule, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)
    const match = normalizeAgentRuleMatch(input.match)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockModelChoiceConfig(tx, owner.workspaceId)
        yield* validateAgentRuleMatchIn(tx, owner, match)
        const set = yield* validateAgentRuleSetIn(tx, owner, input.set)

        const existing = yield* tx
          .select({ position: agentRules.position })
          .from(agentRules)
          .where(and(ownerWhere(owner), isNull(agentRules.deletedAt)))
          .orderBy(asc(agentRules.position))

        const maxPos = existing.at(-1)?.position
        const position = maxPos === undefined ? 0 : maxPos + 1
        const id = createId()

        const [row] = yield* tx
          .insert(agentRules)
          .values({
            id,
            workspaceId: owner.workspaceId,
            teamId: owner.teamId ?? null,
            matchJson: match,
            setJson: set,
            position,
            revision: 1,
            createdBy: input.userId,
            createdAt: now,
            deletedAt: null
          })
          .returning()

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to persist Agent Rule')

        yield* tx.insert(agentRuleRevisions).values({
          id: createId(),
          ruleId: row.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          revision: 1,
          action: 'created',
          matchJson: match,
          setJson: set,
          position,
          restoredFromRevision: null,
          createdBy: input.userId,
          createdAt: now
        })

        return toAgentRule(row)
      })
    )
  })

const providedAgentNames = (db: Reader, owner: AgentRuleOwner): Effect.Effect<ReadonlySet<string>, Error> =>
  Effect.map(agentListings(db, owner), listings => {
    const names = new Set<string>()

    for (const agent of listings.workspace) names.add(agent.id)

    for (const agent of listings.team) names.add(agent.id)

    return names
  })

export const evaluateAgentRuleFlagsIn = (
  db: Reader,
  owner: AgentRuleOwner,
  match: AgentRuleMatch,
  set: AgentRuleSet,
  existing: readonly AgentRuleFlag[],
  now: Date
) =>
  Effect.gen(function* () {
    const providedAgents = match.agent === undefined ? new Set<string>() : yield* providedAgentNames(db, owner)

    const providedSkills = set.skills === undefined ? new Set<string>() : new Set(yield* ownerKitSkillNames(db, owner))

    return computeAgentRuleFlags({
      match,
      set,
      existing,
      providedAgents,
      providedSkills,
      now
    })
  })

export const resolveAgentRuleFlagNotificationsIn = (tx: Transaction, ruleId: string, now: Date) =>
  tx
    .update(notificationRecords)
    .set({ resolvedAt: now })
    .where(
      and(
        eq(notificationRecords.subjectKind, 'agent_rule'),
        eq(notificationRecords.subjectId, ruleId),
        eq(notificationRecords.kind, 'agent_rule_flagged'),
        isNull(notificationRecords.resolvedAt)
      )
    )

const ruleEditorUserIds = (tx: Transaction, owner: AgentRuleOwner): Effect.Effect<readonly string[], Error> =>
  Effect.gen(function* () {
    if (owner.teamId === undefined) {
      const rows = yield* tx
        .select({ userId: members.userId })
        .from(members)
        .where(and(eq(members.organizationId, owner.workspaceId), inArray(members.role, ['owner', 'admin'])))

      return [...new Set(rows.map(row => row.userId))]
    }

    const [team] = yield* tx
      .select({ visibility: teams.visibility })
      .from(teams)
      .where(and(eq(teams.id, owner.teamId), eq(teams.organizationId, owner.workspaceId)))
      .limit(1)

    if (team === undefined) return []

    const rows =
      team.visibility === 'private'
        ? yield* tx
            .select({ userId: teamMembers.userId })
            .from(teamMembers)
            .innerJoin(
              members,
              and(eq(members.userId, teamMembers.userId), eq(members.organizationId, owner.workspaceId))
            )
            .where(eq(teamMembers.teamId, owner.teamId))
        : yield* tx
            .select({ userId: members.userId })
            .from(members)
            .where(eq(members.organizationId, owner.workspaceId))

    return [...new Set(rows.map(row => row.userId))]
  })

/**
 * Re-checks active Agent Rules after a Kit Deploy, Install, or Remove for an Owner (ADR-0145).
 * When `teamId` is omitted (Workspace change), checks the Workspace's rules and every Team's rules
 * that has active rules in that Workspace. When `teamId` is set, checks that Team's rules.
 *
 * Never deletes a rule, never bumps rule revision, preserves existing `since` timestamps for flags
 * that remain present, resolves open flag notifications when flags clear, and writes one Inbox
 * Notification per newly flagged rule for the people who may edit it.
 */
export const checkAgentRulesAfterKitChange = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly now?: Date
  }
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    yield* lockModelChoiceConfig(tx, input.workspaceId)

    const owners: AgentRuleOwner[] =
      input.teamId !== undefined
        ? [{ workspaceId: input.workspaceId, teamId: input.teamId }]
        : [
            { workspaceId: input.workspaceId },
            ...(yield* tx
              .selectDistinct({ teamId: agentRules.teamId })
              .from(agentRules)
              .where(
                and(
                  eq(agentRules.workspaceId, input.workspaceId),
                  isNotNull(agentRules.teamId),
                  isNull(agentRules.deletedAt)
                )
              )).flatMap(row => (row.teamId === null ? [] : [{ workspaceId: input.workspaceId, teamId: row.teamId }]))
          ]

    let notificationsEnabled: boolean | undefined

    for (const owner of owners) {
      const rules = yield* tx
        .select()
        .from(agentRules)
        .where(and(ownerWhere(owner), isNull(agentRules.deletedAt)))
        .orderBy(asc(agentRules.position), asc(agentRules.createdAt), asc(agentRules.id))
        .for('update')

      if (rules.length === 0) continue

      const needsAgents = rules.some(rule => rule.matchJson.agent !== undefined)
      const needsSkills = rules.some(rule => rule.setJson.skills !== undefined)

      const providedAgents = needsAgents ? yield* providedAgentNames(tx, owner) : new Set<string>()
      const providedSkills = needsSkills ? new Set(yield* ownerKitSkillNames(tx, owner)) : new Set<string>()

      let editors: readonly string[] | undefined

      for (const rule of rules) {
        const result = computeAgentRuleFlags({
          match: rule.matchJson,
          set: rule.setJson,
          existing: rule.flagsJson,
          providedAgents,
          providedSkills,
          now
        })

        if (!result.changed) continue

        yield* tx.update(agentRules).set({ flagsJson: result.flags }).where(eq(agentRules.id, rule.id))

        if (result.flags.length === 0) {
          yield* resolveAgentRuleFlagNotificationsIn(tx, rule.id, now)
          continue
        }

        if (!result.newlyFlagged) continue

        if (notificationsEnabled === undefined) {
          const [workspace] = yield* tx
            .select({ metadata: organizations.metadata })
            .from(organizations)
            .where(eq(organizations.id, owner.workspaceId))
            .limit(1)

          notificationsEnabled = workspaceNotificationPreferences(workspace?.metadata)[
            notificationPreferenceOf('agent_rule_flagged')
          ]
        }

        if (!notificationsEnabled) continue

        editors ??= yield* ruleEditorUserIds(tx, owner)

        if (editors.length === 0) continue

        const earliestSince = result.flags.map(flag => flag.since).toSorted()[0] ?? now.toISOString()

        yield* tx
          .insert(notificationRecords)
          .values(
            editors.map(recipientUserId => ({
              id: createId(),
              recipientUserId,
              workspaceId: owner.workspaceId,
              kind: 'agent_rule_flagged' as const,
              subjectKind: 'agent_rule' as const,
              subjectId: rule.id,
              actorId: null,
              cause: `flagged:${earliestSince}`,
              payloadJson: {
                cause: formatAgentRuleMatch(rule.matchJson),
                reason: formatAgentRuleFlags(result.flags)
              },
              createdAt: now
            }))
          )
          .onConflictDoNothing()
      }
    }
  })

/** Updates an active Agent Rule (keeping omitted `set` fields, clearing `null` fields) and writes a new revision. */
export const updateAgentRule = (
  db: KitmanDbValue,
  owner: AgentRuleOwner,
  id: string,
  input: {
    readonly match?: AgentRuleMatch | undefined
    readonly set?: AgentRuleSetUpdate | undefined
    readonly userId: string
    readonly now?: Date
  }
): Effect.Effect<AgentRule, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockModelChoiceConfig(tx, owner.workspaceId)

        const [current] = yield* tx
          .select()
          .from(agentRules)
          .where(and(ownerWhere(owner), eq(agentRules.id, id), isNull(agentRules.deletedAt)))
          .limit(1)
          .for('update')

        if (current === undefined) return yield* new ApplicationNotFoundError(`Agent Rule "${id}" not found`)

        const match = input.match === undefined ? current.matchJson : normalizeAgentRuleMatch(input.match)

        if (input.match !== undefined) yield* validateAgentRuleMatchIn(tx, owner, match)
        const set = yield* validateAgentRuleSetIn(tx, owner, mergeRuleSet(current.setJson, input.set))
        const revision = current.revision + 1
        const flags = yield* evaluateAgentRuleFlagsIn(tx, owner, match, set, current.flagsJson, now)

        const [row] = yield* tx
          .update(agentRules)
          .set({
            matchJson: match,
            setJson: set,
            flagsJson: flags.flags,
            revision,
            createdBy: input.userId,
            createdAt: now
          })
          .where(eq(agentRules.id, current.id))
          .returning()

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to update Agent Rule')

        if (flags.flags.length === 0 && current.flagsJson.length > 0)
          yield* resolveAgentRuleFlagNotificationsIn(tx, current.id, now)

        yield* tx.insert(agentRuleRevisions).values({
          id: createId(),
          ruleId: current.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          revision,
          action: 'updated',
          matchJson: match,
          setJson: set,
          position: current.position,
          restoredFromRevision: null,
          createdBy: input.userId,
          createdAt: now
        })

        return toAgentRule(row)
      })
    )
  })

/**
 * Reorders an Owner's active Agent Rules. `ruleIds` must be an exact permutation of active rule IDs.
 * Writes one `reordered` revision for each rule whose position actually changed.
 */
export const reorderAgentRules = (
  db: KitmanDbValue,
  owner: AgentRuleOwner,
  input: { readonly ruleIds: readonly string[]; readonly userId: string; readonly now?: Date }
): Effect.Effect<AgentRuleList, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockModelChoiceConfig(tx, owner.workspaceId)

        const current = yield* tx
          .select()
          .from(agentRules)
          .where(and(ownerWhere(owner), isNull(agentRules.deletedAt)))
          .orderBy(asc(agentRules.position), asc(agentRules.createdAt), asc(agentRules.id))
          .for('update')

        const byId = new Map(current.map(row => [row.id, row]))
        const seen = new Set<string>()

        for (const ruleId of input.ruleIds) {
          if (seen.has(ruleId))
            return yield* new ApplicationError(
              'agent_rule_reorder_invalid',
              `Duplicate rule id "${ruleId}" in reorder.`
            )

          if (!byId.has(ruleId))
            return yield* new ApplicationError(
              'agent_rule_reorder_invalid',
              `Rule "${ruleId}" is not an active Agent Rule for this Owner.`
            )

          seen.add(ruleId)
        }

        if (seen.size !== byId.size) {
          const missing = current.filter(row => !seen.has(row.id)).map(row => row.id)

          return yield* new ApplicationError(
            'agent_rule_reorder_invalid',
            `Reorder must include every active Agent Rule for this Owner. Missing: ${missing.join(', ')}.`
          )
        }

        const result: AgentRule[] = []

        for (const [newPosition, ruleId] of input.ruleIds.entries()) {
          const row = byId.get(ruleId)

          if (row === undefined) continue

          if (row.position === newPosition) {
            result.push(toAgentRule(row))
            continue
          }

          const revision = row.revision + 1

          const [updated] = yield* tx
            .update(agentRules)
            .set({
              position: newPosition,
              revision,
              createdBy: input.userId,
              createdAt: now
            })
            .where(eq(agentRules.id, row.id))
            .returning()

          if (updated === undefined) return yield* new ApplicationError('internal', 'Failed to reorder Agent Rule')

          yield* tx.insert(agentRuleRevisions).values({
            id: createId(),
            ruleId: row.id,
            workspaceId: owner.workspaceId,
            teamId: owner.teamId ?? null,
            revision,
            action: 'reordered',
            matchJson: row.matchJson,
            setJson: row.setJson,
            position: newPosition,
            restoredFromRevision: null,
            createdBy: input.userId,
            createdAt: now
          })

          result.push(toAgentRule(updated))
        }

        return {
          workspaceId: owner.workspaceId,
          ...(owner.teamId === undefined ? undefined : { teamId: owner.teamId }),
          items: result
        }
      })
    )
  })

/** Deletes an active Agent Rule by writing a `deleted` revision and marking it deleted so prior revisions remain readable. */
export const deleteAgentRule = (
  db: KitmanDbValue,
  owner: AgentRuleOwner,
  id: string,
  input: { readonly userId: string; readonly now?: Date }
): Effect.Effect<AgentRuleDeleted, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockModelChoiceConfig(tx, owner.workspaceId)

        const [current] = yield* tx
          .select()
          .from(agentRules)
          .where(and(ownerWhere(owner), eq(agentRules.id, id), isNull(agentRules.deletedAt)))
          .limit(1)
          .for('update')

        if (current === undefined) return yield* new ApplicationNotFoundError(`Agent Rule "${id}" not found`)

        const revision = current.revision + 1

        yield* tx
          .update(agentRules)
          .set({
            revision,
            createdBy: input.userId,
            createdAt: now,
            deletedAt: now
          })
          .where(eq(agentRules.id, current.id))

        yield* tx.insert(agentRuleRevisions).values({
          id: createId(),
          ruleId: current.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          revision,
          action: 'deleted',
          matchJson: current.matchJson,
          setJson: current.setJson,
          position: current.position,
          restoredFromRevision: null,
          createdBy: input.userId,
          createdAt: now
        })

        yield* resolveAgentRuleFlagNotificationsIn(tx, current.id, now)

        return {
          id: current.id,
          owner: ownerOfRow(current),
          revision,
          deleted: true as const,
          createdBy: input.userId,
          createdAt: now.toISOString()
        }
      })
    )
  })

/** Returns the immutable revision history for an Owner's Agent Rule (including deleted rules). */
export const agentRuleHistory = (
  db: Reader,
  owner: AgentRuleOwner,
  id: string
): Effect.Effect<AgentRuleHistory, Error> =>
  Effect.gen(function* () {
    const [rule] = yield* db
      .select()
      .from(agentRules)
      .where(and(ownerWhere(owner), eq(agentRules.id, id)))
      .limit(1)

    if (rule === undefined) return yield* new ApplicationNotFoundError(`Agent Rule "${id}" not found`)

    const rows = yield* db
      .select()
      .from(agentRuleRevisions)
      .where(eq(agentRuleRevisions.ruleId, rule.id))
      .orderBy(asc(agentRuleRevisions.revision))

    return {
      ruleId: rule.id,
      owner: ownerOfRow(rule),
      deleted: rule.deletedAt !== null,
      items: rows.map(toAgentRuleRevision)
    }
  })

/** Restores a prior non-deleted revision of an Agent Rule (even if currently deleted) by writing a new `restored` revision. */
export const restoreAgentRule = (
  db: KitmanDbValue,
  owner: AgentRuleOwner,
  id: string,
  input: { readonly revision: number; readonly userId: string; readonly now?: Date }
): Effect.Effect<AgentRule, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)

    return yield* db.transaction(tx =>
      Effect.gen(function* () {
        yield* lockModelChoiceConfig(tx, owner.workspaceId)

        const [current] = yield* tx
          .select()
          .from(agentRules)
          .where(and(ownerWhere(owner), eq(agentRules.id, id)))
          .limit(1)
          .for('update')

        if (current === undefined) return yield* new ApplicationNotFoundError(`Agent Rule "${id}" not found`)

        const [target] = yield* tx
          .select()
          .from(agentRuleRevisions)
          .where(and(eq(agentRuleRevisions.ruleId, current.id), eq(agentRuleRevisions.revision, input.revision)))
          .limit(1)

        if (target === undefined)
          return yield* new ApplicationNotFoundError(`Revision ${input.revision} of Agent Rule "${id}" not found`)

        if (target.action === 'deleted')
          return yield* new ApplicationError(
            'agent_rule_revision_deleted',
            `Cannot restore deleted revision ${input.revision} of Agent Rule "${id}".`
          )

        const set = yield* validateAgentRuleSetIn(tx, owner, target.setJson)
        const match = normalizeAgentRuleMatch(target.matchJson)
        yield* validateAgentRuleMatchIn(tx, owner, match)
        const revision = current.revision + 1
        const flags = yield* evaluateAgentRuleFlagsIn(tx, owner, match, set, current.flagsJson, now)

        const [row] = yield* tx
          .update(agentRules)
          .set({
            matchJson: match,
            setJson: set,
            flagsJson: flags.flags,
            position: target.position,
            revision,
            createdBy: input.userId,
            createdAt: now,
            deletedAt: null
          })
          .where(eq(agentRules.id, current.id))
          .returning()

        if (row === undefined) return yield* new ApplicationError('internal', 'Failed to restore Agent Rule')

        if (flags.flags.length === 0 && current.flagsJson.length > 0)
          yield* resolveAgentRuleFlagNotificationsIn(tx, current.id, now)

        yield* tx.insert(agentRuleRevisions).values({
          id: createId(),
          ruleId: current.id,
          workspaceId: owner.workspaceId,
          teamId: owner.teamId ?? null,
          revision,
          action: 'restored',
          matchJson: match,
          setJson: set,
          position: target.position,
          restoredFromRevision: target.revision,
          createdBy: input.userId,
          createdAt: now
        })

        return toAgentRule(row)
      })
    )
  })
