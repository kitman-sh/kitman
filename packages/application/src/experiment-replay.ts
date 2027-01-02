import {
  buildStepBriefFromLaunch,
  createId,
  evaluate,
  experimentMatches,
  firstChoice,
  mergeAgentInstructions,
  programStepContext,
  ReplaySkipReasons,
  resolveAgent,
  resolveWithArm,
  validateReplayExperimentSample,
  type AgentChoice,
  type AgentListing,
  type ExperimentArm,
  type ExperimentOwner,
  type ExperimentSideAttemptCheckout,
  type ReplayProgress,
  type ReplaySample,
  type ReplaySkipCount,
  type ReplaySkipReason,
  type ResolvedRuleCandidate,
  type ResolveWithArmStep,
  type StepBrief
} from '@kitman/core'
import { SetupArchive } from '@kitman/core/kit-setup'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { currentDate, toDate } from '@kitman/core/time'
import {
  contextPacks,
  experimentReplaySkips,
  experiments,
  experimentSideAttempts,
  kitBundles,
  kits,
  kitVersions,
  missions,
  repoBindings,
  runs,
  stepAttempts,
  teams,
  visions,
  type ProgramStepLaunch
} from '@kitman/db'
import { experimentSideAttempt } from '@kitman/db/runs-below'
import { readableRun, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, gte, inArray, isNull, lte, ne, not, or, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { KitmanDbValue } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { enqueueExperimentSideAttemptIn } from './experiment-side-attempts'
import { evaluateExperimentAutoStop } from './experiment-verdicts'
import type { Transaction } from './program-run/agent-step-unit'

type Reader = KitmanDbValue | Transaction

const fullCommitShaPattern = /^[0-9a-f]{40}$/iu

const decodeSetupArchive = Schema.decodeUnknownOption(Schema.fromJsonString(SetupArchive))

const nonEmptyString = (value: string | null | undefined): string | undefined =>
  value !== null && value !== undefined && value.trim().length > 0 ? value : undefined

const ownerWhere = (
  table: { readonly workspaceId: AnyPgColumn; readonly teamId: AnyPgColumn },
  owner: ExperimentOwner
) =>
  and(
    eq(table.workspaceId, owner.workspaceId),
    owner.teamId === undefined ? isNull(table.teamId) : eq(table.teamId, owner.teamId)
  )

/** Returns true when `value` is a full 40-hex commit SHA (not a moving ref such as `origin/<branch>`). */
export const isFullCommitSha = (value: string | null | undefined): value is string =>
  value !== null && value !== undefined && fullCommitShaPattern.test(value)

/**
 * Resolves the pinned commit SHA for a Replay candidate attempt:
 * `attempt.baseRevision` when it is a 40-hex SHA, else `run.headRevision` when it is a 40-hex SHA.
 * Moving refs such as `origin/<branch>` with no recorded SHA return `undefined`.
 */
export const resolveReplayPinnedCommitSha = (
  attempt: { readonly baseRevision: string | null },
  run: { readonly headRevision: string | null }
): string | undefined => {
  if (isFullCommitSha(attempt.baseRevision)) return attempt.baseRevision.toLowerCase()

  if (isFullCommitSha(run.headRevision)) return run.headRevision.toLowerCase()

  return undefined
}

const contextScopeId = (
  contextJson:
    | { readonly mission?: { readonly id: string }; readonly vision?: { readonly id: string } }
    | null
    | undefined,
  field: 'mission' | 'vision'
): string | undefined => {
  const id = contextJson?.[field]?.id

  return id !== undefined && id.length > 0 ? id : undefined
}

/**
 * Checks whether an Experiment's Owner (and the current `TeamReader`, when present) may read `runId` (ADR-0076).
 * Checked both when drawing a Replay sample and again when creating each side attempt.
 */
export const canExperimentOwnerReadRunIn = (
  tx: Reader,
  owner: ExperimentOwner,
  runId: string
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const [run] = yield* tx
      .select({
        id: runs.id,
        workspaceId: runs.workspaceId,
        teamId: runs.teamId,
        taskId: runs.taskId,
        contextJson: runs.contextJson
      })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, owner.workspaceId)))
      .limit(1)

    if (run === undefined) return false

    if (owner.teamId !== undefined) {
      if (run.teamId !== owner.teamId) return false
    } else if (run.teamId !== null) {
      const [team] = yield* tx
        .select({ visibility: teams.visibility })
        .from(teams)
        .where(eq(teams.id, run.teamId))
        .limit(1)

      if (team === undefined || team.visibility === 'private') return false
    }

    if (run.taskId === null) {
      const missionId = contextScopeId(run.contextJson, 'mission')

      if (missionId !== undefined) {
        const [mission] = yield* tx
          .select({ visibility: missions.visibility })
          .from(missions)
          .where(eq(missions.id, missionId))
          .limit(1)

        if (mission === undefined || mission.visibility === 'private') return false
      }

      const visionId = contextScopeId(run.contextJson, 'vision')

      if (visionId !== undefined) {
        const [vision] = yield* tx
          .select({ visibility: visions.visibility })
          .from(visions)
          .where(eq(visions.id, visionId))
          .limit(1)

        if (vision === undefined || vision.visibility === 'private') return false
      }
    }

    const reader = yield* TeamReader

    if (reader !== undefined) {
      const [readable] = yield* tx
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.id, run.id), eq(runs.workspaceId, owner.workspaceId), readableRun(reader)))
        .limit(1)

      if (readable === undefined) return false
    }

    return true
  })

const agentListingFromObject = (id: string, item: JsonObject): AgentListing => ({
  id,
  ...(RuntimeType.isString(item.extends) ? { extends: item.extends } : undefined),
  ...(RuntimeType.isString(item.instructions) ? { instructions: item.instructions } : undefined),
  ...(RuntimeType.isString(item.harness) ? { harness: item.harness } : undefined),
  ...(RuntimeType.isString(item.model) ? { model: item.model } : undefined)
})

const agentListingsFromDeclarations = (declarationsJson: JsonValue | null | undefined): readonly AgentListing[] => {
  if (declarationsJson === null || declarationsJson === undefined || !RuntimeType.isJsonObject(declarationsJson))
    return []

  const rawAgents = declarationsJson.agents

  if (Array.isArray(rawAgents)) {
    const listings: AgentListing[] = []

    for (const item of rawAgents) {
      if (!RuntimeType.isJsonObject(item) || !RuntimeType.isString(item.id) || item.id.length === 0) continue
      listings.push(agentListingFromObject(item.id, item))
    }

    return listings
  }

  if (RuntimeType.isJsonObject(rawAgents)) {
    const listings: AgentListing[] = []

    for (const [id, item] of Object.entries(rawAgents)) {
      if (id.length === 0 || !RuntimeType.isJsonObject(item)) continue
      listings.push(agentListingFromObject(id, item))
    }

    return listings
  }

  return []
}

type LayeredAgentListings = {
  readonly team: readonly AgentListing[]
  readonly workspace: readonly AgentListing[]
}

const findLayeredAgent = (
  id: string,
  layered: LayeredAgentListings,
  below?: 'team' | 'workspace'
): { readonly layer: 'team' | 'workspace'; readonly entry: AgentListing } | undefined => {
  if (below === undefined) {
    const teamHit = layered.team.find(entry => entry.id === id)

    if (teamHit !== undefined) return { layer: 'team', entry: teamHit }
  }

  const wsHit = layered.workspace.find(entry => entry.id === id)

  return wsHit === undefined ? undefined : { layer: 'workspace', entry: wsHit }
}

const resolveAgentInstructionsCycleSafe = (id: string, layered: LayeredAgentListings): string | undefined => {
  const chain: AgentListing[] = []
  const seen = new Set<string>()
  let nextId: string | undefined = id
  let below: 'team' | 'workspace' | undefined

  while (nextId !== undefined) {
    const found = findLayeredAgent(nextId, layered, below)

    if (found === undefined) break
    const key = `${found.layer}:${found.entry.id}`

    if (seen.has(key)) break
    seen.add(key)
    chain.push(found.entry)
    below = found.entry.extends === found.entry.id ? found.layer : undefined
    nextId = found.entry.extends
  }

  let merged: string | undefined

  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const instructions = chain[index]?.instructions

    if (instructions === undefined) continue
    merged = merged === undefined ? instructions : mergeAgentInstructions(merged, instructions)
  }

  return merged
}

export const skillFileFromArchives = (archives: readonly SetupArchive[], name: string): string | undefined => {
  for (const archive of archives) {
    const source = archive.setup.skills?.find(candidate => candidate.name === name)?.source

    if (source === undefined || source.kind !== 'local_path') continue
    const file = archive.files[`${source.path}/SKILL.md`]

    if (file !== undefined && 'utf8' in file) return file.utf8
  }

  return undefined
}

type RunKitContext = {
  readonly kits?: StepBrief['kits']
  readonly installedSkills: ReadonlySet<string>
  readonly archives: readonly SetupArchive[]
  readonly agentInstructions?: string | undefined
}

export const loadRunKitContextIn = (
  tx: Reader,
  run: Pick<typeof runs.$inferSelect, 'workspaceId' | 'teamId' | 'kitVersionId' | 'kitPinsJson'>,
  agentId: string
): Effect.Effect<
  { readonly ok: true; readonly context: RunKitContext } | { readonly ok: false; readonly reason: 'kit_version_gone' },
  Error
> =>
  Effect.gen(function* () {
    let agentInstructions: string | undefined

    if (run.kitVersionId !== null) {
      const [pinnedVersion] = yield* tx
        .select({
          id: kitVersions.id,
          kitId: kitVersions.kitId,
          declarationsJson: kitVersions.declarationsJson,
          layer: kits.layer
        })
        .from(kitVersions)
        .leftJoin(kits, eq(kits.id, kitVersions.kitId))
        .where(eq(kitVersions.id, run.kitVersionId))
        .limit(1)

      if (pinnedVersion === undefined) return { ok: false as const, reason: 'kit_version_gone' as const }

      const currentRows = yield* tx
        .select({
          kitId: kits.id,
          layer: kits.layer,
          declarationsJson: kitVersions.declarationsJson
        })
        .from(kits)
        .innerJoin(kitVersions, and(eq(kitVersions.kitId, kits.id), sql`${kitVersions.status} = 'current'`))
        .where(
          and(
            eq(kits.workspaceId, run.workspaceId),
            ne(kits.layer, 'personal'),
            run.teamId === null ? isNull(kits.teamId) : or(isNull(kits.teamId), eq(kits.teamId, run.teamId))
          )
        )
        .orderBy(kits.source, kits.name)

      const teamListings: AgentListing[] = []
      const workspaceListings: AgentListing[] = []
      const pinnedListings = agentListingsFromDeclarations(pinnedVersion.declarationsJson)

      if (pinnedVersion.layer === 'workspace') workspaceListings.push(...pinnedListings)
      else teamListings.push(...pinnedListings)

      for (const row of currentRows) {
        if (pinnedVersion.kitId !== null && row.kitId === pinnedVersion.kitId) continue
        const entries = agentListingsFromDeclarations(row.declarationsJson)

        if (row.layer === 'workspace') workspaceListings.push(...entries)
        else if (row.layer === 'team') teamListings.push(...entries)
      }

      if (teamListings.length > 0 || workspaceListings.length > 0) {
        const layered: LayeredAgentListings = { team: teamListings, workspace: workspaceListings }

        agentInstructions = yield* Effect.try({
          try: () => resolveAgent(agentId, layered)?.agent.instructions,
          catch: () => undefined
        }).pipe(Effect.orElseSucceed(() => resolveAgentInstructionsCycleSafe(agentId, layered)))
      }
    }

    const pins = run.kitPinsJson ?? []

    const briefKits: StepBrief['kits'] =
      pins.length === 0 ? undefined : pins.map(({ name, version, setupDigest }) => ({ name, version, setupDigest }))

    const digests = [...new Set(pins.map(pin => pin.setupDigest))]

    if (digests.length === 0) {
      return {
        ok: true as const,
        context: {
          ...(briefKits === undefined ? undefined : { kits: briefKits }),
          installedSkills: new Set<string>(),
          archives: [],
          ...(agentInstructions === undefined ? undefined : { agentInstructions })
        }
      }
    }

    const bundleRows = yield* tx
      .select({ digest: kitBundles.digest, bundle: kitBundles.bundle })
      .from(kitBundles)
      .where(inArray(kitBundles.digest, digests))

    const byDigest = new Map(bundleRows.map(row => [row.digest, row.bundle]))

    for (const digest of digests) {
      if (!byDigest.has(digest)) return { ok: false as const, reason: 'kit_version_gone' as const }
    }

    const archives: SetupArchive[] = []

    for (const pin of pins) {
      const bytes = byDigest.get(pin.setupDigest)

      if (bytes === undefined) continue
      const decoded = Option.getOrUndefined(decodeSetupArchive(new TextDecoder().decode(bytes)))

      if (decoded !== undefined) archives.push(decoded)
    }

    const installedSkills = new Set(archives.flatMap(archive => (archive.setup.skills ?? []).map(skill => skill.name)))

    return {
      ok: true as const,
      context: {
        kits: briefKits,
        installedSkills,
        archives,
        ...(agentInstructions === undefined ? undefined : { agentInstructions })
      }
    }
  })

export const loadActiveRepoBindingIn = (tx: Reader, workspaceId: string, repoBindingId: string | null) =>
  repoBindingId === null
    ? Effect.undefined
    : Effect.map(
        tx
          .select()
          .from(repoBindings)
          .where(
            and(
              eq(repoBindings.id, repoBindingId),
              eq(repoBindings.workspaceId, workspaceId),
              eq(repoBindings.status, 'active')
            )
          )
          .limit(1),
        ([row]) => row
      )

interface ExtractedReplayInstructions {
  readonly baseInstructions: string | undefined
  readonly rawPrompt: string
}

export const extractReplayBaseInstructionsAndPrompt = (
  launch: ProgramStepLaunch,
  kitAgentInstructions: string | undefined
): ExtractedReplayInstructions => {
  if (launch.instructions !== undefined) {
    const prefix = `${launch.instructions}\n\n`

    return {
      baseInstructions: launch.instructions,
      rawPrompt: launch.prompt.startsWith(prefix) ? launch.prompt.slice(prefix.length) : launch.prompt
    }
  }

  if (kitAgentInstructions !== undefined) {
    const prefix = `${kitAgentInstructions}\n\n`

    if (launch.prompt.startsWith(prefix)) {
      return {
        baseInstructions: kitAgentInstructions,
        rawPrompt: launch.prompt.slice(prefix.length)
      }
    }
  }

  return {
    baseInstructions: undefined,
    rawPrompt: launch.prompt
  }
}

export const sourceMetadataSeatAndRound = (executionJson: { readonly metadata?: Record<string, JsonValue> }) => {
  const metadata = executionJson.metadata

  if (metadata === undefined) return {}
  const seat = RuntimeType.isString(metadata.seat) && metadata.seat.trim().length > 0 ? metadata.seat.trim() : undefined

  const round =
    RuntimeType.isNumber(metadata.round) && Number.isInteger(metadata.round) && metadata.round >= 1
      ? metadata.round
      : undefined

  return {
    ...(seat === undefined ? undefined : { seat }),
    ...(round === undefined ? undefined : { round })
  }
}

interface ReplayBaseChoices {
  readonly candidates: readonly ResolvedRuleCandidate[]
  readonly fallbackChoices: readonly AgentChoice[]
}

export const baseChoicesOf = (
  attempt: typeof stepAttempts.$inferSelect,
  launch: ProgramStepLaunch
): ReplayBaseChoices => {
  const candidates: ResolvedRuleCandidate[] = []
  const fallbackChoices: AgentChoice[] = []

  for (const candidate of attempt.choiceRecordJson?.candidates ?? []) {
    if (candidate.harness === undefined) continue

    const choice: AgentChoice & { readonly harness: string } = {
      harness: candidate.harness,
      ...(candidate.model === undefined ? undefined : { model: candidate.model }),
      ...(candidate.effort === undefined ? undefined : { effort: candidate.effort })
    }

    fallbackChoices.push(choice)

    if (
      candidate.source.kind === 'agent_rule' ||
      candidate.source.kind === 'profile' ||
      candidate.source.kind === 'experiment_arm'
    ) {
      candidates.push({ choice, source: candidate.source })
    }
  }

  if (fallbackChoices.length > 0) {
    return {
      candidates,
      fallbackChoices
    }
  }

  const fromLaunch: AgentChoice[] =
    launch.choices !== undefined && launch.choices.length > 0
      ? [...launch.choices]
      : launch.harness !== undefined
        ? [
            {
              harness: launch.harness,
              ...(launch.model === undefined ? undefined : { model: launch.model }),
              ...(launch.effort === undefined ? undefined : { effort: launch.effort })
            }
          ]
        : []

  return {
    candidates: [],
    fallbackChoices: fromLaunch
  }
}

const recordReplaySkipIn = (
  tx: Transaction,
  input: {
    readonly experimentId: string
    readonly workspaceId: string
    readonly teamId: string | null
    readonly runId: string
    readonly sourceStepAttemptId: string
    readonly arm: string | null
    readonly stage: 'sample' | 'enqueue'
    readonly reason: ReplaySkipReason
    readonly now: Date
  }
) =>
  tx
    .insert(experimentReplaySkips)
    .values({
      id: createId(),
      experimentId: input.experimentId,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      runId: input.runId,
      sourceStepAttemptId: input.sourceStepAttemptId,
      arm: input.arm,
      stage: input.stage,
      reason: input.reason,
      createdAt: input.now
    })
    .onConflictDoNothing()
    .returning({ id: experimentReplaySkips.id })

export const loadContextPackIn = (tx: Reader, workspaceId: string, contextPackId: string) =>
  Effect.map(
    tx
      .select({
        id: contextPacks.id,
        mode: contextPacks.mode,
        contentMarkdown: contextPacks.contentMarkdown
      })
      .from(contextPacks)
      .where(and(eq(contextPacks.id, contextPackId), eq(contextPacks.workspaceId, workspaceId)))
      .limit(1),
    ([row]) => row
  )

export type ReplayCommitChecker = (input: {
  readonly repoBinding: typeof repoBindings.$inferSelect
  readonly commitSha: string
}) => Effect.Effect<boolean, Error>

export interface DrawReplaySampleOptions {
  readonly sample?: ReplaySample | undefined
  /**
   * Optional forge commit-reachability checker invoked at both sample draw and enqueue.
   * Left optional so callers without forge access (such as the HTTP start route and DB-only tests)
   * can still draw replay samples without blocking on forge integration.
   */
  readonly isCommitReachable?: ReplayCommitChecker | undefined
  readonly now?: Date | undefined
}

export interface DrawReplaySampleResult {
  readonly experimentId: string
  readonly sample: ReplaySample
  readonly qualifiedCount: number
  readonly createdSideAttemptIds: readonly string[]
  readonly skips: readonly ReplaySkipCount[]
}

export const launchContextPackIdOf = (attempt: typeof stepAttempts.$inferSelect): string | undefined =>
  nonEmptyString(attempt.launchJson?.contextPackId) ?? nonEmptyString(attempt.briefJson?.contextPack?.contextPackId)

const hasCompleteStoredLaunch = (
  attempt: typeof stepAttempts.$inferSelect
): attempt is typeof stepAttempts.$inferSelect & {
  readonly launchJson: ProgramStepLaunch & { readonly outputSchema: JsonObject }
} =>
  attempt.launchJson !== null &&
  nonEmptyString(attempt.launchJson.prompt) !== undefined &&
  RuntimeType.isJsonObject(attempt.launchJson.outputSchema) &&
  launchContextPackIdOf(attempt) !== undefined

export const targetOfCandidate = (attempt: typeof stepAttempts.$inferSelect, run: typeof runs.$inferSelect) => {
  const agentId =
    attempt.choiceRecordJson?.agent.id ?? attempt.launchJson?.agentId ?? attempt.executionJson.agent?.id ?? ''

  const extendsChain =
    attempt.choiceRecordJson?.agent.extendsChain !== undefined && attempt.choiceRecordJson.agent.extendsChain.length > 0
      ? attempt.choiceRecordJson.agent.extendsChain
      : agentId.length > 0
        ? [agentId]
        : []

  const rawRole = attempt.launchJson?.role ?? attempt.executionJson.metadata?.role
  const role = RuntimeType.isString(rawRole) && rawRole.length > 0 ? rawRole : undefined

  return {
    agent: { id: agentId, extendsChain },
    ...(role === undefined ? undefined : { role }),
    loop: run.loopId
  }
}

/**
 * Draws a Replay Experiment's sample from recorded attempts matching the Experiment within `[since, until]`,
 * checking qualification and authorization both during sampling and again at each side attempt's creation.
 * Rebuilds every arm's brief (including the baseline arm) from the stored launch, pinned Kit versions, and
 * `resolveWithArm`, creating one isolated read-only-grant side attempt per arm per qualifying attempt.
 */
export const drawReplaySampleIn = (
  tx: Transaction,
  owner: ExperimentOwner,
  experimentId: string,
  options?: DrawReplaySampleOptions
): Effect.Effect<DrawReplaySampleResult, Error> =>
  Effect.gen(function* () {
    const now = options?.now ?? (yield* currentDate)

    const [experiment] = yield* tx
      .select()
      .from(experiments)
      .where(and(ownerWhere(experiments, owner), eq(experiments.id, experimentId), isNull(experiments.deletedAt)))
      .limit(1)
      .for('no key update')

    if (experiment === undefined) return yield* new ApplicationNotFoundError(`Experiment "${experimentId}" not found`)

    if (experiment.design !== 'replay')
      return yield* new ApplicationError(
        'experiment_invalid',
        `Experiment "${experiment.name}" is a ${experiment.design} Experiment; only replay Experiments draw replay samples.`
      )

    if (experiment.status !== 'running')
      return yield* new ApplicationError(
        'experiment_invalid_transition',
        `Cannot draw replay sample for Experiment "${experiment.name}" because it is ${experiment.status}; start the Experiment first.`
      )

    const effectiveSample = options?.sample ?? experiment.sampleJson ?? undefined

    if (effectiveSample === undefined)
      return yield* new ApplicationError(
        'experiment_invalid',
        `Replay Experiment "${experiment.name}" requires an explicit sample { since, until?, limit } with no default count.`
      )

    const sampleError = validateReplayExperimentSample('replay', effectiveSample)

    if (sampleError !== undefined) return yield* new ApplicationError('experiment_invalid', sampleError)

    const sinceDate = toDate(Date.parse(effectiveSample.since))
    const untilDate = effectiveSample.until === undefined ? undefined : toDate(Date.parse(effectiveSample.until))

    if (experiment.sampleJson === null && options?.sample !== undefined) {
      yield* tx
        .update(experiments)
        .set({ sampleJson: effectiveSample, updatedAt: now })
        .where(eq(experiments.id, experiment.id))
    }

    const candidates = yield* tx
      .select({ attempt: stepAttempts, run: runs })
      .from(stepAttempts)
      .innerJoin(runs, eq(runs.id, stepAttempts.runId))
      .where(
        and(
          eq(runs.workspaceId, owner.workspaceId),
          owner.teamId === undefined ? undefined : eq(runs.teamId, owner.teamId),
          or(isNull(stepAttempts.deferredName), not(experimentSideAttempt)),
          gte(stepAttempts.createdAt, sinceDate),
          untilDate === undefined ? undefined : lte(stepAttempts.createdAt, untilDate)
        )
      )
      .orderBy(asc(stepAttempts.createdAt), asc(stepAttempts.id))

    const existingSkips = yield* tx
      .select({
        sourceStepAttemptId: experimentReplaySkips.sourceStepAttemptId,
        arm: experimentReplaySkips.arm,
        stage: experimentReplaySkips.stage
      })
      .from(experimentReplaySkips)
      .where(and(ownerWhere(experimentReplaySkips, owner), eq(experimentReplaySkips.experimentId, experiment.id)))

    const existingSampleSkipIds = new Set(
      existingSkips.filter(row => row.stage === 'sample' || row.arm === null).map(row => row.sourceStepAttemptId)
    )

    const existingEnqueueSkipPairArms = new Set(
      existingSkips.flatMap(row =>
        row.stage === 'enqueue' && row.arm !== null ? [`${row.sourceStepAttemptId}\0${row.arm}`] : []
      )
    )

    const skipCounts = new Map<ReplaySkipReason, number>()

    const recordSkip = (
      runId: string,
      sourceStepAttemptId: string,
      arm: string | null,
      stage: 'sample' | 'enqueue',
      reason: ReplaySkipReason
    ) =>
      Effect.gen(function* () {
        const inserted = yield* recordReplaySkipIn(tx, {
          experimentId: experiment.id,
          workspaceId: experiment.workspaceId,
          teamId: experiment.teamId,
          runId,
          sourceStepAttemptId,
          arm,
          stage,
          reason,
          now
        })

        if (inserted.length > 0) skipCounts.set(reason, (skipCounts.get(reason) ?? 0) + 1)
      })

    type QualifyingCandidate = {
      readonly attempt: typeof stepAttempts.$inferSelect
      readonly run: typeof runs.$inferSelect
      readonly launch: ProgramStepLaunch & { readonly outputSchema: JsonObject }
      readonly contextPackId: string
      readonly pinnedCommitSha: string
      readonly repoBindingId: string
      readonly target: ReturnType<typeof targetOfCandidate>
    }

    const qualifying: QualifyingCandidate[] = []

    for (const { attempt, run } of candidates) {
      const target = targetOfCandidate(attempt, run)

      if (target.agent.id.length === 0 || !experimentMatches(experiment.matchJson, target)) continue

      if (experiment.matchJson.facts !== undefined) {
        const facts = attempt.launchJson?.facts ?? attempt.choiceRecordJson?.facts

        if (facts === undefined || !evaluate(experiment.matchJson.facts, facts).result) continue
      }

      if (existingSampleSkipIds.has(attempt.id)) continue

      if (!(yield* canExperimentOwnerReadRunIn(tx, owner, run.id))) {
        yield* recordSkip(run.id, attempt.id, null, 'sample', 'not_readable')
        continue
      }

      if (attempt.choiceRecordJson === null) {
        yield* recordSkip(run.id, attempt.id, null, 'sample', 'no_record')
        continue
      }

      if (attempt.submittedOutputJson === null && attempt.outputJson === null) {
        yield* recordSkip(run.id, attempt.id, null, 'sample', 'no_output')
        continue
      }

      if (!hasCompleteStoredLaunch(attempt)) {
        yield* recordSkip(run.id, attempt.id, null, 'sample', 'no_launch')
        continue
      }

      const contextPackId = launchContextPackIdOf(attempt)

      if (contextPackId === undefined) {
        yield* recordSkip(run.id, attempt.id, null, 'sample', 'no_launch')
        continue
      }

      const packRow = yield* loadContextPackIn(tx, run.workspaceId, contextPackId)

      if (packRow === undefined) {
        yield* recordSkip(run.id, attempt.id, null, 'sample', 'no_launch')
        continue
      }

      const kitCheck = yield* loadRunKitContextIn(tx, run, target.agent.id)

      if (!kitCheck.ok) {
        yield* recordSkip(run.id, attempt.id, null, 'sample', kitCheck.reason)
        continue
      }

      const pinnedCommitSha = resolveReplayPinnedCommitSha(attempt, run)

      if (pinnedCommitSha === undefined) {
        yield* recordSkip(run.id, attempt.id, null, 'sample', 'no_pinned_head')
        continue
      }

      const effectiveRepoBindingId = attempt.repoBindingId ?? run.repoBindingId
      const repoBinding = yield* loadActiveRepoBindingIn(tx, run.workspaceId, effectiveRepoBindingId)

      if (repoBinding === undefined) {
        yield* recordSkip(run.id, attempt.id, null, 'sample', 'repo_gone')
        continue
      }

      if (options?.isCommitReachable !== undefined) {
        const reachable = yield* options.isCommitReachable({ repoBinding, commitSha: pinnedCommitSha })

        if (!reachable) {
          yield* recordSkip(run.id, attempt.id, null, 'sample', 'commit_gone')
          continue
        }
      }

      qualifying.push({
        attempt,
        run,
        launch: attempt.launchJson,
        contextPackId,
        pinnedCommitSha,
        repoBindingId: repoBinding.id,
        target
      })

      if (qualifying.length >= effectiveSample.limit) break
    }

    const existingSides =
      qualifying.length === 0
        ? []
        : yield* tx
            .select({
              pairElementId: experimentSideAttempts.pairElementId,
              arm: experimentSideAttempts.arm
            })
            .from(experimentSideAttempts)
            .where(
              and(
                ownerWhere(experimentSideAttempts, owner),
                eq(experimentSideAttempts.experimentId, experiment.id),
                eq(experimentSideAttempts.overhead, false),
                inArray(
                  experimentSideAttempts.pairElementId,
                  qualifying.map(item => item.attempt.id)
                )
              )
            )

    const existingPairArms = new Set(existingSides.map(row => `${row.pairElementId}\0${row.arm}`))
    const createdSideAttemptIds: string[] = []

    for (const item of qualifying) {
      const { attempt, run, launch, contextPackId, pinnedCommitSha, repoBindingId, target } = item
      const { seat, round } = sourceMetadataSeatAndRound(attempt.executionJson)
      const checkout: ExperimentSideAttemptCheckout = attempt.checkout === 'write' ? 'write' : 'read'
      const { candidates: ruleCandidates, fallbackChoices } = baseChoicesOf(attempt, launch)

      const packRow = yield* loadContextPackIn(tx, run.workspaceId, contextPackId)

      if (packRow === undefined) {
        for (const arm of experiment.armsJson) {
          const pairArmKey = `${attempt.id}\0${arm.name}`

          if (existingPairArms.has(pairArmKey) || existingEnqueueSkipPairArms.has(pairArmKey)) continue
          yield* recordSkip(run.id, attempt.id, arm.name, 'enqueue', 'no_launch')
        }

        continue
      }

      const contextMarkdown = programStepContext({
        taskContext: packRow.contentMarkdown,
        runArtifacts: [],
        earlierArtifacts: [],
        handoff: []
      })

      const briefContextPack: NonNullable<StepBrief['contextPack']> = {
        contextPackId: packRow.id,
        mode: packRow.mode,
        contentMarkdown: packRow.contentMarkdown
      }

      for (const arm of experiment.armsJson) {
        const pairArmKey = `${attempt.id}\0${arm.name}`

        if (existingPairArms.has(pairArmKey) || existingEnqueueSkipPairArms.has(pairArmKey)) continue

        // Re-check authorization and reachability at every side attempt's creation.
        if (!(yield* canExperimentOwnerReadRunIn(tx, owner, run.id))) {
          yield* recordSkip(run.id, attempt.id, arm.name, 'enqueue', 'not_readable')
          continue
        }

        const kitCheck = yield* loadRunKitContextIn(tx, run, target.agent.id)

        if (!kitCheck.ok) {
          yield* recordSkip(run.id, attempt.id, arm.name, 'enqueue', kitCheck.reason)
          continue
        }

        const repoBinding = yield* loadActiveRepoBindingIn(tx, run.workspaceId, repoBindingId)

        if (repoBinding === undefined) {
          yield* recordSkip(run.id, attempt.id, arm.name, 'enqueue', 'repo_gone')
          continue
        }

        if (options?.isCommitReachable !== undefined) {
          const reachable = yield* options.isCommitReachable({ repoBinding, commitSha: pinnedCommitSha })

          if (!reachable) {
            yield* recordSkip(run.id, attempt.id, arm.name, 'enqueue', 'commit_gone')
            continue
          }
        }

        const { baseInstructions, rawPrompt } = extractReplayBaseInstructionsAndPrompt(
          launch,
          kitCheck.context.agentInstructions
        )

        const step: ResolveWithArmStep = {
          agent: target.agent,
          ...(target.role === undefined ? undefined : { role: target.role }),
          loop: target.loop,
          ...(ruleCandidates.length === 0 ? undefined : { candidates: ruleCandidates }),
          ...(launch.effort === undefined ? undefined : { effort: launch.effort }),
          ...(launch.skills === undefined ? undefined : { skills: launch.skills }),
          ...(baseInstructions === undefined ? undefined : { instructions: baseInstructions }),
          ...(kitCheck.context.installedSkills.size === 0
            ? undefined
            : { providedSkills: kitCheck.context.installedSkills })
        }

        const resolved = resolveWithArm(step, { id: experiment.id }, arm)

        const armChoices: readonly AgentChoice[] =
          resolved.candidates !== undefined && resolved.candidates.length > 0
            ? resolved.candidates.map(candidate => candidate.choice)
            : fallbackChoices

        const chosen = firstChoice(armChoices)

        if (chosen.harness === undefined)
          return yield* new ApplicationError(
            'experiment_invalid',
            `Arm "${arm.name}" produced no launchable model choices for Experiment "${experiment.name}".`
          )

        const effectiveEffort = resolved.effort ?? chosen.effort

        const rebuiltPrompt =
          resolved.instructions === undefined ? rawPrompt : `${resolved.instructions}\n\n${rawPrompt}`

        const runSkillFile =
          launch.skill === undefined ? undefined : skillFileFromArchives(kitCheck.context.archives, launch.skill)

        const provisionalBrief = buildStepBriefFromLaunch({
          stepAttemptId: 'pending',
          launch: {
            harness: chosen.harness,
            ...(chosen.model === undefined ? undefined : { model: chosen.model }),
            ...(effectiveEffort === undefined ? undefined : { effort: effectiveEffort }),
            prompt: rebuiltPrompt,
            outputSchema: launch.outputSchema,
            ...(launch.toolless === true ? { toolless: true } : undefined),
            ...(launch.untrustedEvidence === undefined ? undefined : { untrustedEvidence: launch.untrustedEvidence }),
            ...(launch.tools === undefined ? undefined : { tools: launch.tools }),
            ...(resolved.skills === undefined ? undefined : { skills: resolved.skills }),
            ...(launch.skill === undefined ? undefined : { skill: launch.skill })
          },
          ...(kitCheck.context.kits === undefined ? undefined : { kits: kitCheck.context.kits }),
          installedSkills: kitCheck.context.installedSkills,
          ...(runSkillFile === undefined ? undefined : { runSkillFile }),
          ...(contextMarkdown === undefined ? undefined : { contextMarkdown }),
          ...(briefContextPack === undefined ? undefined : { contextPack: briefContextPack })
        })

        const enqueued = yield* enqueueExperimentSideAttemptIn(tx, {
          owner,
          experimentId: experiment.id,
          runId: run.id,
          arm: arm.name,
          pairElementId: attempt.id,
          pinnedCommitSha,
          checkout,
          role: launch.role,
          ...(seat === undefined ? undefined : { seat }),
          ...(round === undefined ? undefined : { round }),
          prompt: rebuiltPrompt,
          contextPackId,
          ...(launch.skill === undefined ? undefined : { skill: launch.skill }),
          brief: provisionalBrief,
          outputSchema: launch.outputSchema,
          step,
          resolvedArm: { resolved, choices: armChoices },
          fallbackChoices,
          repoBindingId,
          ...(launch.tools === undefined ? undefined : { tools: launch.tools }),
          ...(launch.toolless === true ? { toolless: true } : undefined),
          ...(launch.resourceClass === undefined ? undefined : { resourceClass: launch.resourceClass }),
          ...(launch.timeoutMillis === undefined ? undefined : { timeoutMillis: launch.timeoutMillis }),
          now
        })

        createdSideAttemptIds.push(enqueued.sideAttempt.id)
      }
    }

    yield* tx.update(experiments).set({ sampleDrawnAt: now, updatedAt: now }).where(eq(experiments.id, experiment.id))

    const skips: ReplaySkipCount[] = ReplaySkipReasons.flatMap(reason => {
      const count = skipCounts.get(reason)

      return count === undefined || count === 0 ? [] : [{ reason, count }]
    })

    return {
      experimentId: experiment.id,
      sample: effectiveSample,
      qualifiedCount: qualifying.length,
      createdSideAttemptIds,
      skips
    }
  })

/** Draws a Replay Experiment's sample in its own transaction, then evaluates auto-stop. */
export const drawReplaySample = (
  db: KitmanDbValue,
  owner: ExperimentOwner,
  experimentId: string,
  options?: DrawReplaySampleOptions
): Effect.Effect<DrawReplaySampleResult, Error> =>
  Effect.gen(function* () {
    const result = yield* db.transaction(tx => drawReplaySampleIn(tx, owner, experimentId, options))

    yield* evaluateExperimentAutoStop(db, owner, experimentId, {
      ...(options?.now === undefined ? undefined : { now: options.now })
    })

    return result
  })

/**
 * Computes `experiments.show` progress for a Replay Experiment:
 * done and total non-overhead side attempts per arm, and skips grouped by reason.
 */
export const replayProgressIn = (
  db: Reader,
  owner: ExperimentOwner,
  experimentId: string,
  arms: readonly ExperimentArm[]
): Effect.Effect<ReplayProgress, Error> =>
  Effect.gen(function* () {
    const attemptRows = yield* db
      .select({
        arm: experimentSideAttempts.arm,
        status: experimentSideAttempts.status,
        total: sql<number>`count(*)::int`
      })
      .from(experimentSideAttempts)
      .where(
        and(
          ownerWhere(experimentSideAttempts, owner),
          eq(experimentSideAttempts.experimentId, experimentId),
          eq(experimentSideAttempts.overhead, false)
        )
      )
      .groupBy(experimentSideAttempts.arm, experimentSideAttempts.status)

    const countsByArm = new Map<string, { done: number; total: number }>()

    for (const arm of arms) countsByArm.set(arm.name, { done: 0, total: 0 })

    for (const row of attemptRows) {
      const entry = countsByArm.get(row.arm) ?? { done: 0, total: 0 }
      const n = Number(row.total)

      entry.total += n

      if (row.status === 'completed' || row.status === 'failed' || row.status === 'canceled') entry.done += n

      countsByArm.set(row.arm, entry)
    }

    const skipRows = yield* db
      .select({
        reason: experimentReplaySkips.reason,
        total: sql<number>`count(*)::int`
      })
      .from(experimentReplaySkips)
      .where(and(ownerWhere(experimentReplaySkips, owner), eq(experimentReplaySkips.experimentId, experimentId)))
      .groupBy(experimentReplaySkips.reason)

    const skipByReason = new Map<ReplaySkipReason, number>(skipRows.map(row => [row.reason, Number(row.total)]))

    const skips: ReplaySkipCount[] = ReplaySkipReasons.flatMap(reason => {
      const count = skipByReason.get(reason)

      return count === undefined || count === 0 ? [] : [{ reason, count }]
    })

    return {
      arms: arms.map(arm => {
        const entry = countsByArm.get(arm.name) ?? { done: 0, total: 0 }

        return { arm: arm.name, done: entry.done, total: entry.total }
      }),
      skips
    }
  })
