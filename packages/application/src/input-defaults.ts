import {
  LoopManifest,
  type LoopInputDefaults,
  loopInputFields,
  type InputDefaultLayer,
  type InputDefaultProblem,
  type InputDefaultSet,
  inputDefaultProblems,
  InputLayerProjectValue,
  inputSourceLayerWords,
  launchInputSchema,
  releaseDueEvent,
  ReleaseScopeProjectFields,
  resolveInputDefaults,
  withFormerWhenClause
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { formerWhenClauseName, whenClauseName } from '@kitman/core/kit-declarations'
import { loopInputDefaults, missions, type runs, tasks, teams } from '@kitman/db'
import { readableMission, readableTeam, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, isNull, or, sql } from 'drizzle-orm'
import { Compile } from 'typebox/schema'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { resolveProgramLoop } from './loop-catalog'
import { teamWhenClauseSwitches } from './when-clause-switches'
import type { KitmanDbValue } from './db'
import { ApplicationError } from './errors'
import type { Transaction } from './program-journal'

type Reader = KitmanDbValue | Transaction

/** Where an Input Default is set: the Workspace, or one of its Teams or Projects. */
export type InputDefaultScope = {
  readonly workspaceId: string
  readonly teamId?: string | undefined
  readonly projectId?: string | undefined
}

export const inputDefaultLayerOf = (scope: InputDefaultScope): InputDefaultLayer =>
  scope.projectId !== undefined ? InputLayerProjectValue.literal : scope.teamId !== undefined ? 'team' : 'workspace'

/** One layer's Input Default for a Loop, as stored. */
export type StoredInputDefault = InputDefaultSet & { readonly off: boolean }

const scopeIs = (scope: InputDefaultScope) =>
  and(
    eq(loopInputDefaults.workspaceId, scope.workspaceId),
    scope.teamId === undefined ? isNull(loopInputDefaults.teamId) : eq(loopInputDefaults.teamId, scope.teamId),
    scope.projectId === undefined
      ? isNull(loopInputDefaults.missionId)
      : eq(loopInputDefaults.missionId, scope.projectId)
  )

const fromRow = (row: typeof loopInputDefaults.$inferSelect): StoredInputDefault => ({
  layer: row.missionId !== null ? InputLayerProjectValue.literal : row.teamId !== null ? 'team' : 'workspace',
  ...(row.whenClause === null ? undefined : { when: row.whenClause }),
  values: row.valuesJson,
  off: row.off
})

/** The Input Defaults a Run of `loop` in this Workspace, Team and Project takes, from every layer. */
export const inputDefaultsFor = (
  db: Reader,
  run: { readonly workspaceId: string; readonly teamId?: string | undefined; readonly projectId?: string | undefined },
  loop: string
) =>
  Effect.map(
    db
      .select()
      .from(loopInputDefaults)
      .where(
        and(
          eq(loopInputDefaults.workspaceId, run.workspaceId),
          eq(loopInputDefaults.loopSlug, loop),
          or(
            and(isNull(loopInputDefaults.teamId), isNull(loopInputDefaults.missionId)),
            run.teamId === undefined ? sql`false` : eq(loopInputDefaults.teamId, run.teamId),
            run.projectId === undefined ? sql`false` : eq(loopInputDefaults.missionId, run.projectId)
          )
        )
      ),
    rows => rows.map(fromRow)
  )

/** One layer's own Input Defaults for a Loop: the Loop-wide one and each When Clause's. */
export const ownInputDefaults = (db: Reader, scope: InputDefaultScope, loop: string) =>
  Effect.map(
    db
      .select()
      .from(loopInputDefaults)
      .where(and(scopeIs(scope), eq(loopInputDefaults.loopSlug, loop))),
    rows => rows.map(fromRow)
  )

const inputSchemaOf = (manifest: JsonValue): JsonObject | undefined => {
  const schema = RuntimeType.isJsonObject(manifest) ? manifest.input : undefined

  return RuntimeType.isJsonObject(schema) ? schema : undefined
}

/** Why the Loop's Input schema refuses a whole Input, or nothing when it accepts it. */
export const loopInputProblem = (manifest: JsonValue, input: JsonValue) => {
  const schema = inputSchemaOf(manifest)

  if (schema === undefined) return undefined
  const [valid, errors] = Compile(schema).Errors(input)

  return valid
    ? undefined
    : errors
        .slice(0, 5)
        .map(error => `${error.instancePath || '/'}: ${error.message}`)
        .join('; ')
}

/** Why the Loop's Input schema refuses each field of these values. */
export const inputDefaultProblemsFor = (manifest: JsonValue, values: JsonObject): readonly InputDefaultProblem[] => {
  const schema = inputSchemaOf(manifest)

  return schema === undefined ? [] : inputDefaultProblems(schema, values)
}

const ReleaseScopeMission = Schema.Struct({ missionId: ReleaseScopeProjectFields.missionId })

/** The Project and Milestone a Release Run's scope ships, for a Run that names no Task. Trust it only from an Event Kitman recorded. */
export const releaseScopeOf = (input: JsonObject) => {
  const scope = input.releaseScope
  const mission = Option.getOrUndefined(Schema.decodeUnknownOption(ReleaseScopeMission)(scope))

  if (!RuntimeType.isJsonObject(scope) || mission === undefined) return undefined

  return {
    projectId: mission.missionId,
    milestoneId: RuntimeType.isString(scope.milestoneId) ? scope.milestoneId : undefined
  }
}

/** Whether Kitman itself recorded this `release.due` Event, so the Release scope its Run's Input names is its own. */
export const recordedReleaseDue = (event: { readonly eventType: string; readonly sourceKind: string } | undefined) =>
  event?.eventType === releaseDueEvent && event.sourceKind === 'domain'

/** What names a Run's Mission: its own Input before any default, its Task, and the Event that started it. */
type MissionSource = {
  readonly workspaceId: string
  readonly taskId?: string | undefined
  readonly requestedByUserId: string | undefined
  readonly event?: { readonly eventType: string; readonly sourceKind: string } | undefined
}

/** The Mission a Run's own Input names in a `missionId` its Loop declares; a `release.due` Event's Run names none. */
const namedMission = (run: MissionSource, schema: JsonObject, own: JsonObject) =>
  run.event?.eventType !== releaseDueEvent &&
  'missionId' in launchInputSchema(schema).properties &&
  RuntimeType.isString(own.missionId)
    ? own.missionId
    : undefined

/**
 * A Run's Project: the one its own Input names, or none when its requester may not see that one; else its Task's; else,
 * for a `release.due` Event Kitman recorded, the one its Release scope ships.
 */
const missionOf = (tx: Reader, run: MissionSource, schema: JsonObject, own: JsonObject) =>
  Effect.gen(function* () {
    const named = namedMission(run, schema, own)

    if (named !== undefined) {
      const [mission] = yield* tx
        .select({ id: missions.id })
        .from(missions)
        .where(
          and(
            eq(missions.id, named),
            eq(missions.workspaceId, run.workspaceId),
            readableMission(missions.id, { person: run.requestedByUserId })
          )
        )
        .limit(1)

      return mission?.id
    }

    if (run.taskId === undefined) return recordedReleaseDue(run.event) ? releaseScopeOf(own)?.projectId : undefined

    const [task] = yield* tx
      .select({ projectId: tasks.missionId })
      .from(tasks)
      .where(and(eq(tasks.id, run.taskId), eq(tasks.workspaceId, run.workspaceId)))
      .limit(1)

    return task?.projectId ?? undefined
  })

/**
 * A Run's Input with every layer's Input Default under its own, and the layer each field came from. Refuses a start
 * from a When Clause its Project turned off, and one that would take a default the Loop's Input schema now refuses.
 */
export const defaultedInput = (
  tx: Reader,
  run: MissionSource & {
    readonly teamId?: string | undefined
    readonly loop: string
    readonly manifest: JsonValue
    readonly input: JsonValue
    /** The When Clause that started the Run, the values the Kit gives its Runs, and the name it once went by. */
    readonly when?: { readonly name: string; readonly values: JsonObject; readonly formerly?: string } | undefined
  }
) =>
  Effect.gen(function* () {
    const schema = inputSchemaOf(run.manifest)

    if (!RuntimeType.isJsonObject(run.input) || schema === undefined) return { input: run.input, sources: [] }

    const projectId = yield* missionOf(tx, run, schema, run.input)
    const when = run.when?.name

    const defaults = withFormerWhenClause(
      yield* inputDefaultsFor(tx, { ...run, projectId }, run.loop),
      when,
      run.when?.formerly
    )

    // The Event's Team and the Workspace were read before admission; the Run's Task may name another Team.
    const off = defaults.find(set => set.off && set.when === when)

    if (off !== undefined && run.when !== undefined)
      return yield* new ApplicationError(
        'when_clause_off',
        `When Clause ${run.when.name} is off for ${inputSourceLayerWords[off.layer]}`
      )

    const resolved = resolveInputDefaults({
      schema,
      own: run.input,
      when,
      defaults,
      kitValues: run.when?.values
    })

    for (const used of resolved.used) {
      const [problem] = inputDefaultProblems(schema, { [used.field]: used.value })

      if (problem !== undefined)
        return yield* new ApplicationError(
          'input_default_invalid',
          `${inputSourceLayerWords[used.layer]}'s Input Default for ${used.field} is invalid: ${problem.problem}; change or clear it with kitman loop input ${run.loop}`
        )
    }

    return { input: resolved.input, sources: resolved.sources }
  })

/** The Loop-wide Input Default for each field of `loop` a Child Run of `run` takes where its call gives none. */
export const childInputDefaults = (tx: Reader, run: typeof runs.$inferSelect, loop: string) =>
  Effect.gen(function* () {
    const { workspaceId } = run

    const projectId = yield* missionOf(
      tx,
      { workspaceId, taskId: run.taskId ?? undefined, requestedByUserId: undefined },
      {},
      {}
    )

    const defaults = yield* inputDefaultsFor(tx, { workspaceId, teamId: run.teamId ?? undefined, projectId }, loop)

    return resolveInputDefaults({ schema: {}, own: {}, defaults }).input
  })

/** The Input fields a Loop-wide Input Default sets for a Run a person starts here, so it need not give them. */
export const defaultedFields = (
  db: Reader,
  run: Omit<MissionSource, 'event'> & {
    readonly teamId?: string | undefined
    readonly loop: string
    readonly schema: JsonObject
    /** The Run's own Input, before any default. */
    readonly input: JsonObject
  }
) =>
  Effect.gen(function* () {
    const projectId = yield* missionOf(db, run, run.schema, run.input)
    const defaults = yield* inputDefaultsFor(db, { ...run, projectId }, run.loop)

    return new Set(defaults.flatMap(set => (set.when === undefined ? Object.keys(set.values) : [])))
  })

/** Sets one layer's Input Default for a Loop, or for one of its When Clauses, recording who did. */
export const setInputDefault = (
  tx: Transaction,
  input: InputDefaultScope & {
    readonly loop: string
    readonly when?: string | undefined
    readonly values: JsonObject
    readonly off: boolean
    readonly userId: string
  }
) =>
  Effect.gen(function* () {
    const where = and(
      scopeIs(input),
      eq(loopInputDefaults.loopSlug, input.loop),
      input.when === undefined ? isNull(loopInputDefaults.whenClause) : eq(loopInputDefaults.whenClause, input.when)
    )

    if (Object.keys(input.values).length === 0 && !input.off) {
      yield* tx.delete(loopInputDefaults).where(where)

      return
    }

    yield* tx
      .insert(loopInputDefaults)
      .values({
        workspaceId: input.workspaceId,
        teamId: input.teamId ?? null,
        missionId: input.projectId ?? null,
        loopSlug: input.loop,
        whenClause: input.when ?? null,
        valuesJson: input.values,
        off: input.off,
        changedByUserId: input.userId
      })
      .onConflictDoUpdate({
        target: [
          loopInputDefaults.workspaceId,
          loopInputDefaults.teamId,
          loopInputDefaults.missionId,
          loopInputDefaults.loopSlug,
          loopInputDefaults.whenClause
        ],
        set: { valuesJson: input.values, off: input.off, changedByUserId: input.userId, updatedAt: sql`now()` }
      })
  })

type Resolution = { readonly manifest: JsonObject }

/**
 * The Loop an Input Default at this scope is checked against: as it resolves for the Team, else for the Workspace,
 * else, for a Loop only Teams deploy, for the first of the Workspace's Teams the reader may read that resolves it.
 */
const resolutionFor = (db: Reader, scope: InputDefaultScope, loop: string) =>
  Effect.gen(function* () {
    const own = yield* resolveProgramLoop(db, { workspaceId: scope.workspaceId, teamId: scope.teamId, loop })

    if (own !== undefined || scope.teamId !== undefined) return manifestOf(own)

    const reader = yield* TeamReader

    const inWorkspace = yield* db
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.organizationId, scope.workspaceId), readableTeam(teams.id, reader)))
      .orderBy(asc(teams.createdAt), asc(teams.id))

    for (const team of inWorkspace) {
      const found = yield* resolveProgramLoop(db, { workspaceId: scope.workspaceId, teamId: team.id, loop })

      if (found !== undefined) return manifestOf(found)
    }

    return undefined
  })

const manifestOf = (resolved: Effect.Success<ReturnType<typeof resolveProgramLoop>>): Resolution | undefined =>
  resolved === undefined || !RuntimeType.isJsonObject(resolved.entry.manifest)
    ? undefined
    : { manifest: resolved.entry.manifest }

const declaredWhen = (manifest: JsonObject) => {
  const declared = Option.getOrElse(Schema.decodeUnknownOption(LoopManifest.fields.when)(manifest.when), () => [])

  return declared.map(clause => ({
    name: whenClauseName(clause),
    formerly: formerWhenClauseName(clause, declared),
    event: clause.event,
    ...(clause.description === undefined ? undefined : { description: clause.description }),
    values: RuntimeType.isJsonObject(clause.values) ? clause.values : {},
    optIn: clause.optIn === true
  }))
}

/** The layers below this one, whose defaults it inherits; a Project's Team is the one it is read in, if any. */
const lowerScopes = (scope: InputDefaultScope): readonly InputDefaultScope[] => {
  const workspace = { workspaceId: scope.workspaceId }

  if (scope.projectId !== undefined)
    return scope.teamId === undefined ? [workspace] : [{ ...workspace, teamId: scope.teamId }, workspace]

  return scope.teamId === undefined ? [] : [workspace]
}

/** One layer's Input Defaults for a Loop, each with what it inherits and why the Loop's Input schema refuses it. */
export const inputDefaultSettings = (db: Reader, scope: InputDefaultScope, loop: string) =>
  Effect.gen(function* () {
    const layer = inputDefaultLayerOf(scope)
    const resolution = yield* resolutionFor(db, scope, loop)
    const own = yield* ownInputDefaults(db, ownScope(scope), loop)

    const lower = (yield* Effect.forEach(lowerScopes(scope), lowerScope =>
      ownInputDefaults(db, lowerScope, loop)
    )).flat()

    const manifest = resolution?.manifest ?? {}
    const schema = inputSchemaOf(manifest) ?? {}
    const fields = loopInputFields(schema)
    const when = declaredWhen(manifest)
    const ownLoopWide = own.filter(set => set.when === undefined)
    const isOn = yield* teamWhenClauseSwitches(db, scope.teamId)

    /** Whether the clause starts Runs here, and what else stops it: a lower layer's off, or the Team's switch. */
    const startsFor = (clause: (typeof when)[number], stored: StoredInputDefault | undefined) => {
      const offBelow = withFormerWhenClause(lower, clause.name, clause.formerly).find(
        set => set.off && set.when === clause.name
      )

      const why = [
        ...(stored?.off === true ? ['it is off here'] : []),
        ...(offBelow === undefined ? [] : [`it is off for ${inputSourceLayerWords[offBelow.layer]}`]),
        ...(isOn({ loop, event: clause.event, optIn: clause.optIn })
          ? []
          : [
              scope.teamId === undefined
                ? 'it is opt-in, so only a Team that turns it on under Starts when gets Runs from it'
                : clause.optIn
                  ? 'it is opt-in, and its Team has not turned it on under Starts when'
                  : 'its Team turned it off under Starts when'
            ])
      ]

      return why.length === 0 ? { on: true } : { on: false, why: why.join('; ') }
    }

    const entryFor = (name: string | undefined) => {
      const clause = when.find(candidate => candidate.name === name)
      const stored = withFormerWhenClause(own, name, clause?.formerly).find(set => set.when === name)
      const lowerOf = withFormerWhenClause(lower, name, clause?.formerly)
      // A layer's own Loop-wide default outranks a lower layer's default for one When Clause.
      const defaults = name === undefined ? lowerOf : [...lowerOf, ...ownLoopWide]
      const below = resolveInputDefaults({ schema, own: {}, when: name, defaults, kitValues: clause?.values })

      const inherited = below.sources.flatMap(source => {
        const value = below.input[source.field] ?? fields.find(field => field.name === source.field)?.default

        return value === undefined ? [] : [{ ...source, value }]
      })

      const values = stored?.values ?? {}

      const problems = [
        ...(name === undefined || when.some(clause => clause.name === name || clause.formerly === name)
          ? []
          : [{ field: '', problem: `the Loop has no When Clause named ${name}` }]),
        ...(resolution === undefined ? [] : inputDefaultProblems(schema, values))
      ]

      return {
        ...(name === undefined ? undefined : { when: name }),
        values,
        off: stored?.off ?? false,
        ...(clause === undefined ? undefined : { starts: startsFor(clause, stored) }),
        problems,
        inherited
      }
    }

    const names = [
      ...new Set([
        ...when.map(clause => clause.name),
        ...own.flatMap(set => (set.when === undefined ? [] : [set.when]))
      ])
    ]

    return {
      loop,
      layer,
      ...(scope.teamId === undefined ? undefined : { teamId: scope.teamId }),
      ...(scope.projectId === undefined ? undefined : { missionId: scope.projectId }),
      resolved: resolution !== undefined,
      inputSchema: schema,
      fields,
      when: when.map(({ values: _values, optIn: _optIn, formerly: _formerly, ...clause }) => clause),
      defaults: [entryFor(undefined), ...names.map(entryFor)]
    } satisfies LoopInputDefaults
  })

/** The row a scope's Input Default is stored under: a Project's names no Team. */
const ownScope = (scope: InputDefaultScope): InputDefaultScope =>
  scope.projectId === undefined ? scope : { workspaceId: scope.workspaceId, projectId: scope.projectId }

/**
 * Changes a layer's Input Default for a Loop or one of its When Clauses: sets `values`, removes `unset`, and turns the
 * clause off or on; clears it with `clear`. Refuses a field or value the Loop's Input schema refuses and a When Clause
 * the Loop does not declare, but removes a default a Kit deploy left stale.
 */
export const updateInputDefault = (
  db: KitmanDbValue,
  scope: InputDefaultScope,
  input: {
    readonly loop: string
    readonly when?: string | undefined
    readonly values?: JsonObject | undefined
    readonly unset?: readonly string[] | undefined
    readonly off?: boolean | undefined
    readonly clear?: boolean | undefined
    readonly userId: string
  }
) =>
  Effect.gen(function* () {
    if (input.off === true && input.when === undefined)
      return yield* new ApplicationError('when_clause_required', 'Only a When Clause turns off; name it with when')

    const removesOnly = input.clear === true || (Object.keys(input.values ?? {}).length === 0 && input.off !== true)
    const resolution = input.when === undefined && removesOnly ? undefined : yield* resolutionFor(db, scope, input.loop)
    const declared = resolution === undefined ? [] : declaredWhen(resolution.manifest)
    const formerly = declared.find(clause => clause.name === input.when)?.formerly

    if (!removesOnly) {
      if (resolution === undefined)
        return yield* new ApplicationError('loop_not_published', `Loop "${input.loop}" resolves to nothing here`)

      if (input.when !== undefined && !declared.some(clause => clause.name === input.when))
        return yield* new ApplicationError(
          'when_clause_not_found',
          `Loop "${input.loop}" has no When Clause named ${input.when}`
        )

      const problems = inputDefaultProblemsFor(resolution.manifest, input.values ?? {})

      if (problems.length > 0)
        return yield* new ApplicationError(
          'input_default_invalid',
          `The Loop's Input refuses ${problems.map(problem => `${problem.field}: ${problem.problem}`).join('; ')}`
        )
    }

    const stored = ownScope(scope)

    const lockKey = (when: string | undefined) =>
      ['input_default', stored.workspaceId, stored.teamId, stored.projectId, input.loop, when]
        .map(part => part ?? '')
        .join('\n')

    yield* db.transaction(tx =>
      Effect.gen(function* () {
        // Two changes to one entry merge with each other instead of the later dropping the earlier's fields.
        yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey(input.when)}, 0))`)

        if (formerly !== undefined)
          yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey(formerly)}, 0))`)

        const own = yield* ownInputDefaults(tx, stored, input.loop)

        const former =
          formerly === undefined || own.some(set => set.when === input.when)
            ? undefined
            : own.find(set => set.when === formerly)

        // The entry kept under the former name moves to each clause that went by it and has none of its own here.
        if (former !== undefined) {
          for (const clause of declared)
            if (clause.formerly === formerly && !own.some(set => set.when === clause.name))
              yield* setInputDefault(tx, {
                ...stored,
                loop: input.loop,
                when: clause.name,
                values: former.values,
                off: former.off,
                userId: input.userId
              })

          yield* setInputDefault(tx, {
            ...stored,
            loop: input.loop,
            when: formerly,
            values: {},
            off: false,
            userId: input.userId
          })
        }

        const current = former ?? own.find(set => set.when === input.when)
        const kept = input.clear === true ? {} : (current?.values ?? {})

        yield* setInputDefault(tx, {
          ...stored,
          loop: input.loop,
          when: input.when,
          values: {
            ...Object.fromEntries(Object.entries(kept).filter(([field]) => input.unset?.includes(field) !== true)),
            ...input.values
          },
          off: input.off ?? (input.clear === true ? false : (current?.off ?? false)),
          userId: input.userId
        })
      })
    )

    return yield* inputDefaultSettings(db, scope, input.loop)
  })
