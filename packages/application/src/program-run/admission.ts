import {
  type BaseBranchLayer,
  type CallableLoop,
  isTargetLayer,
  layeredTarget,
  createId,
  manifestCapabilities,
  type Event,
  type LoopLayer,
  type ActorType,
  type LoopCheckout,
  PinnedHarnessIds,
  type Run,
  type RunContext,
  type RunResourceRef,
  type RunSandbox,
  ReleaseTriggerProjectValue,
  releasesOn,
  SettingLayerProjectValue,
  runActorId,
  runBranch,
  safeFailureSummary,
  windowsRunRefusal
} from '@kitman/core'
import { type LoopRole, LoopRoles } from '@kitman/core/kit-declarations'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { retriedChildStep, retriesFollowed } from '@kitman/core/run-journal'
import { currentDate } from '@kitman/core/time'
import { waitingOnFrom, waitingOnWords } from '@kitman/core/waiting-on'
import { emitReworkSignalIfNeededIn } from '../signal-producers'
import {
  auditEvents,
  changeRequests,
  changeRequestTasks,
  members,
  kitBundles,
  repoBindings,
  runJournalActivities,
  runJournalDeferreds,
  runs,
  taskKeys,
  tasks,
  teamDeliverySettings
} from '@kitman/db'
import { openBlockers } from '@kitman/db/task-blockers'
import { readableRun, readableTeam, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { buildLoopId } from '@kitman/tasks/domain'
import { and, asc, desc, eq, inArray, isNull, ne, notInArray, or, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { allowHostLoop, callableLoops, declaresReleaseScope, retiredInputFields } from '../callable-loops'
import { linked } from '../change-request-tasks'
import { actsForOf } from '../cited-proposals'
import { attachedWork } from '../runner-eligibility'
import { runContextIn } from '../run-context'
import { recordRunDisplays } from '../run-display-record'
import { branchToSync, isBranchSync, settlesBranch, syncsBranch } from '../branch-sync-records'
import { keptBranchChain } from '../kept-branches'
import { declares, landsEpic, reverts, withDelivery } from '../delivery-target'
import { branchDeliversInto, missionTargetBranch, taskBranchLayers } from '../target-branch'
import { withPlanReviewed } from '../plan-reviewed'
import { withTaskCriteria } from '../task-criteria'
import { withTaskOutOfScope } from '../task-out-of-scope'
import { withTaskSplit } from '../task-split'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { refuseUnreadyGateIn } from '../gate-standing'
import { isPersonStartedRun } from '../mission-delivery-grant'
import { notifyIfNoRunner, resolveTakenOn, resolveTask } from '../notifications'
import { declaredSecrets, devLoop, kitPins, resolveChildLoop, resolveProgramLoop } from '../loop-catalog'
import { refuseNewRunIn } from '../admission-hold'
import { insertOrchestration, type Transaction } from '../program-journal'
import { requireRunnableLoop } from '../kit-compatibility'
import { resolveCarriedInstalls } from '../kit.store'
import { triggerRunClassificationsIn } from '../run-classifications'
import { taskSimilarIn } from '../similar-task'
import { runFromRow } from '../run.service'
import { secretsWithoutValue } from '../secret.store'
import { seedIntentIn } from '../oversight'
import { sendSteer } from '../steering'
import { defaultedInput, loopInputProblem } from '../input-defaults'
import { releaseSetChildStart } from '../release-set-child'
import { type ProgramLease, type StoreContext, requireGranted, unsettledStatuses } from './shared'
import { closeReplacedQuestionsIn } from './close-questions'

export interface AdmissionStore {
  /**
   * A bundle or Kit setup archive one of the Workspace's Runs pins, which a Runner there may fetch; for `attachedFor`,
   * only a Run that personal Runner serves there as `attachedWork` of its owner.
   */
  readonly bundle: (input: {
    readonly workspaceId: string
    readonly digest: string
    readonly attachedFor?: { readonly runnerId: string; readonly ownerUserId: string }
  }) => Effect.Effect<string | undefined, Error>
  readonly admit: (input: {
    readonly workspaceId: string
    /** None for a Run that works in no Team's repository. */
    readonly teamId?: string
    readonly loop: string
    readonly input: JsonValue
    readonly actor: { readonly actorType: ActorType; readonly actorId: string }
    /** Who may answer the Run's Questions, besides workspace admins. */
    readonly requestedByUserId: string
    readonly taskId?: string
    /** The Mission or Vision a Run with no Task works for; the caller has checked the requester can see it. */
    readonly missionId?: string
    readonly visionId?: string
    /** Why the Run was launched, such as `pm:retry`. */
    readonly purpose?: string
    /** The id the Run gets, when it was chosen before it was admitted. */
    readonly runId?: string
    /** The requester's dev version to run the Loop from, instead of resolving it. */
    readonly devVersionId?: string
    /** What the requester asked for in words; the Intent's goal. */
    readonly launchWords?: string
    /** Constraints given at start, spelled as `parseConstraint` reads them. */
    readonly constraints?: readonly string[]
    /** What the requester started the Run about, such as the ChangeRequestReview it answers. */
    readonly subject?: RunResourceRef
    /** Start on a new branch even when the Task has an open ChangeRequest to continue, which this Run then replaces. */
    readonly fresh?: boolean
    /** Starts this one Run though the Task's blockers are open; the caller has checked the actor may ask. */
    readonly overrideBlockers?: boolean
    /**
     * The failed Child Run this one retries: while its parent awaits a retry of it with `childRetried`, this one is
     * that parent's Child Run too.
     */
    readonly retries?: string
    /** For a Build start, the Runs in its own ancestry that may still be active. */
    readonly buildExcept?: readonly string[]
    /** Its Input is one an agent or a program gave another Run, so a person who starts it did not choose what it says. */
    readonly inputNotTheirs?: boolean
    /** It retries a Run a person started with Release now, for a person. */
    readonly releaseNowByHuman?: boolean
    /** Where the Run's agents and checks run; refused from anyone but a person. */
    readonly sandbox?: RunSandbox
  }) => Effect.Effect<Run, Error>
  /** Admits a Child Run whose result resolves `deferredName`; a replay gets back the child it already admitted. */
  readonly admitChild: (
    lease: ProgramLease,
    child: {
      readonly step: string
      readonly loop: string
      readonly input: JsonValue
      readonly deferredName: string
      /** Constraints its Intent starts with besides its parent's, spelled as `parseConstraint` reads them. */
      readonly constraints?: readonly string[]
      /** Why the child was started, such as `pm:takeover`. */
      readonly purpose?: string
      /** What the child's first agent Step reads as a steer from its parent. */
      readonly steer?: string
      /** Where the agents and checks of the child and the Runs below it run; its parent's choice when left out. */
      readonly sandbox?: RunSandbox
      /** Optional Harness override shared by the child and its descendants. */
      readonly harness?: string
      /** Optional model override shared by the child and its descendants. */
      readonly model?: string
      /**
       * The caller named the Loop by id alone, with none of its schemas: admission checks the Input against the Loop's
       * Input schema, and refuses a Loop that needs a capability the parent was not granted.
       */
      readonly byId?: boolean
    }
  ) => Effect.Effect<{ readonly runId: string; readonly parentRunId: string }, Error>
  /** The Loops the lease's Run may start by id, as they resolve in its Team, or in the Team of `taskId` when given. */
  readonly callableLoops: (
    lease: ProgramLease,
    request: { readonly taskId?: string }
  ) => Effect.Effect<readonly CallableLoop[], Error>
}

const callPrefix = 'call/'

/**
 * The parent a retry of the failed Child Run `runId` is admitted under, awaiting it as `call/<step>/retry:<runId>`:
 * none unless that parent, unsettled and in the child's Team, follows retries of its `call` or awaits this one with
 * `childRetried`, and has neither let it go nor a retry of that Run under it yet.
 */
const retryParentIn = (tx: Transaction, runId: string) =>
  Effect.gen(function* () {
    const [failed] = yield* tx.select().from(runs).where(eq(runs.id, runId)).limit(1)

    if (
      failed?.parentRunId == null ||
      failed.parentDeferredName?.startsWith(callPrefix) !== true ||
      failed.status === 'completed' ||
      unsettledStatuses.includes(failed.status)
    )
      return undefined

    const [parent] = yield* tx.select().from(runs).where(eq(runs.id, failed.parentRunId)).for('no key update').limit(1)

    if (parent === undefined || !unsettledStatuses.includes(parent.status) || parent.teamId !== failed.teamId)
      return undefined
    const step = failed.parentDeferredName.slice(callPrefix.length)
    const deferredName = `${callPrefix}${retriedChildStep(step, failed.id)}`

    // The parent awaits it from its `call` with `followsRetries`, or from `childRetried`'s launch, until a stop resolves it.
    const [awaiting] = yield* tx
      .select({ name: runJournalActivities.name })
      .from(runJournalActivities)
      .where(
        and(
          eq(runJournalActivities.runId, parent.id),
          inArray(runJournalActivities.name, [retriesFollowed(step), deferredName])
        )
      )
      .limit(1)

    const [resolved] = yield* tx
      .select({ name: runJournalDeferreds.name })
      .from(runJournalDeferreds)
      .where(and(eq(runJournalDeferreds.runId, parent.id), eq(runJournalDeferreds.name, deferredName)))
      .limit(1)

    if (awaiting === undefined || resolved !== undefined) return undefined

    const [retried] = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.parentRunId, parent.id), eq(runs.parentDeferredName, deferredName)))
      .limit(1)

    if (retried !== undefined) return undefined

    return {
      runId: parent.id,
      deferredName,
      granted: parent.grantedCapabilities ?? [],
      ...(parent.repoBindingId === null ? undefined : { repoBindingId: parent.repoBindingId })
    }
  })

export const admissionStore = ({ db, noticed, redactorForIn, similarService }: StoreContext): AdmissionStore => ({
  bundle: input => {
    const runScope = and(
      eq(runs.workspaceId, input.workspaceId),
      input.attachedFor === undefined
        ? undefined
        : attachedWork(input.attachedFor.runnerId, input.attachedFor.ownerUserId, {
            workspaceId: runs.workspaceId,
            teamId: runs.teamId,
            runId: runs.id
          })
    )

    const fetchBundle = (runMatch: ReturnType<typeof eq>) =>
      db
        .select({ bundle: kitBundles.bundle })
        .from(kitBundles)
        .innerJoin(runs, runMatch)
        .where(and(eq(kitBundles.digest, input.digest), runScope))
        .limit(1)

    return Effect.gen(function* () {
      const [byDigest] = yield* fetchBundle(eq(runs.kitBundleDigest, kitBundles.digest))

      if (byDigest !== undefined) return new TextDecoder().decode(byDigest.bundle)

      const [byPin] = yield* fetchBundle(
        sql`${runs.kitPinsJson} @> jsonb_build_array(jsonb_build_object('setupDigest', ${input.digest}::text))`
      )

      return byPin === undefined ? undefined : new TextDecoder().decode(byPin.bundle)
    })
  },
  admit: input =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          yield* refuseSandboxNotByPerson(input)

          const parent = input.retries === undefined ? undefined : yield* retryParentIn(tx, input.retries)
          const sandbox = input.sandbox ?? (yield* retriedSandbox(tx, input.retries))
          const byPerson = input.actor.actorType === 'human'

          const requested: AdmitInput = {
            ...input,
            ...(sandbox === undefined ? undefined : { sandbox }),
            ...(byPerson ? { startedByPerson: true } : undefined),
            ...(byPerson && input.inputNotTheirs !== true ? { inputGivenBy: input.requestedByUserId } : undefined)
          }

          if (parent === undefined) return yield* admitIn(tx, requested, { redactorForIn, similar: similarService })

          // A person starts it, so admissions held refuse it as they refuse any new Run.
          yield* refuseNewRunIn(tx)

          const run = yield* admitIn(tx, { ...requested, parent }, { redactorForIn, similar: similarService })

          // The parent may hold no lease, so no write of its own would record that it now waits on this Child Run.
          yield* recordRunDisplays(tx, [parent.runId], yield* currentDate)

          return run
        })
      )
      .pipe(noticed),
  admitChild: (lease, child) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const parent = yield* requireGranted(tx, lease, 'call')

          const [admitted] = yield* tx
            .select({ id: runs.id })
            .from(runs)
            .where(and(eq(runs.parentRunId, parent.id), eq(runs.parentDeferredName, child.deferredName)))
            .limit(1)

          if (admitted !== undefined) return { runId: admitted.id, parentRunId: parent.id }
          const requestedBy = parent.triggerJson.metadata.requestedByUserId

          if (!RuntimeType.isString(requestedBy))
            return yield* new ApplicationError('run_requester_missing', 'The parent Run has no requester')

          const named = yield* namedTask(
            tx,
            parent.workspaceId,
            child.input,
            child.byId === true ? { person: requestedBy, teamId: parent.teamId } : undefined
          )

          if (named !== undefined) yield* refuseSecondRun(tx, named, parent)

          const taskId = named ?? parent.taskId
          const sandbox = yield* childSandbox(tx, parent, child.sandbox)

          const { harnessOverride, modelOverride } = yield* childHarnessAndModel(tx, parent, {
            harness: child.harness,
            model: child.model
          })

          const run = yield* admitIn(
            tx,
            {
              workspaceId: parent.workspaceId,
              ...(parent.teamId === null ? undefined : { teamId: parent.teamId }),
              loop: child.loop,
              input: child.input,
              actor: { actorType: 'human', actorId: requestedBy },
              requestedByUserId: requestedBy,
              ...(taskId === null ? undefined : { taskId }),
              ...(child.constraints === undefined ? undefined : { constraints: child.constraints }),
              ...(child.purpose === undefined ? undefined : { purpose: child.purpose }),
              ...(sandbox === undefined ? undefined : { sandbox }),
              ...(harnessOverride === undefined ? undefined : { harnessOverride }),
              ...(modelOverride === undefined ? undefined : { modelOverride }),
              parent: {
                runId: parent.id,
                deferredName: child.deferredName,
                granted: parent.grantedCapabilities ?? [],
                ...(parent.repoBindingId === null ? undefined : { repoBindingId: parent.repoBindingId }),
                ...(child.byId === true ? { byId: true } : undefined)
              }
            },
            { redactorForIn, similar: similarService }
          )

          if (child.steer !== undefined) yield* steerStarted(tx, run.id, parent.id, child.steer)

          return { runId: run.id, parentRunId: parent.id }
        })
      )
      .pipe(noticed),
  callableLoops: (lease, request) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requireGranted(tx, lease, 'call')

        const teamId =
          request.taskId === undefined
            ? run.teamId
            : (yield* workspaceTask(tx, run.workspaceId, request.taskId, {
                person: yield* actsForOf(run),
                teamId: run.teamId
              })).teamId

        return yield* callableLoops(tx, {
          workspaceId: run.workspaceId,
          teamId: teamId ?? undefined,
          granted: run.grantedCapabilities ?? []
        })
      })
    )
})

/** Refuses a chosen `sandbox` from an agent, even one acting for a person. */
export const refuseSandboxNotByPerson = (input: {
  readonly actor: { readonly actorType: ActorType }
  readonly sandbox?: RunSandbox | undefined
}) =>
  input.sandbox === undefined || input.actor.actorType === 'human'
    ? Effect.void
    : Effect.fail(new ApplicationError('forbidden', 'Only a person may choose the sandbox a Run works in'))

/** A Run started again keeps the choice of the one it retries. */
const retriedSandbox = (tx: Transaction, retries: string | undefined) =>
  Effect.gen(function* () {
    if (retries === undefined) return undefined
    const [retried] = yield* tx.select({ sandbox: runs.sandbox }).from(runs).where(eq(runs.id, retries)).limit(1)

    return retried?.sandbox ?? undefined
  })

/** Where a Child Run works: as its parent does, or as its parent's program chose in a family a person started. */
const childSandbox = (tx: Transaction, parent: typeof runs.$inferSelect, chosen: RunSandbox | undefined) =>
  Effect.gen(function* () {
    if (chosen === undefined || chosen === parent.sandbox) return parent.sandbox ?? undefined

    if (parent.sandbox !== null)
      return yield* new ApplicationError(
        'step_refused',
        `This Run was started in \`${parent.sandbox}\`, so its Child Run cannot work in \`${chosen}\``
      )

    const topId = (yield* ancestryOf(tx, parent)).at(-1) ?? parent.id
    const [top] = yield* tx.select().from(runs).where(eq(runs.id, topId)).limit(1)

    if (top === undefined || !isPersonStartedRun(top))
      return yield* new ApplicationError(
        'step_refused',
        `A Loop may choose \`${chosen}\` for a Child Run only in a Run a person started, and none started this one's`
      )

    return chosen
  })

const knownPinnedHarnesses = new Set<string>(PinnedHarnessIds)

const maxOverrideLength = 128

/** Harness and model overrides inherited by a Child Run, or chosen by its parent in a family a person started. */
const childHarnessAndModel = (
  tx: Transaction,
  parent: typeof runs.$inferSelect,
  chosen: { readonly harness?: string | undefined; readonly model?: string | undefined }
) =>
  Effect.gen(function* () {
    const parentHarness = RuntimeType.isString(parent.triggerJson.metadata.harnessOverride)
      ? parent.triggerJson.metadata.harnessOverride
      : undefined

    const parentModel = RuntimeType.isString(parent.triggerJson.metadata.modelOverride)
      ? parent.triggerJson.metadata.modelOverride
      : undefined

    const harness = chosen.harness === undefined ? undefined : chosen.harness.trim()
    const model = chosen.model === undefined ? undefined : chosen.model.trim()

    if (
      harness !== undefined &&
      (harness.length === 0 || harness.length > maxOverrideLength || !knownPinnedHarnesses.has(harness))
    )
      return yield* new ApplicationError(
        'step_refused',
        `Harness override \`${chosen.harness}\` is not a supported Harness (${PinnedHarnessIds.join(', ')})`
      )

    if (model !== undefined && (model.length === 0 || model.length > maxOverrideLength))
      return yield* new ApplicationError(
        'step_refused',
        `Model override must be a non-empty string of at most ${maxOverrideLength} characters`
      )

    const overridesParent =
      (harness !== undefined && harness !== parentHarness) || (model !== undefined && model !== parentModel)

    if (overridesParent) {
      const topId = (yield* ancestryOf(tx, parent)).at(-1) ?? parent.id
      const [top] = yield* tx.select().from(runs).where(eq(runs.id, topId)).limit(1)

      if (top === undefined || !isPersonStartedRun(top))
        return yield* new ApplicationError(
          'step_refused',
          "A Loop may override `harness` or `model` for a Child Run only in a Run a person started, and none started this one's"
        )
    }

    return {
      harnessOverride: harness ?? parentHarness,
      modelOverride: model ?? parentModel
    }
  })

/** Steers a Run just admitted, as an agent of the Run that started it. */
export const steerStarted = (tx: Transaction, runId: string, startedByRunId: string, text: string) =>
  Effect.gen(function* () {
    yield* sendSteer(tx, {
      runId,
      text,
      sender: { actorType: 'agent', actorId: runActorId(startedByRunId) },
      idempotencyKey: `started:${runId}`,
      now: yield* currentDate
    })
  })

/**
 * Refuses a Child Run on a Task that has an unsettled Run outside the child's own ancestry, such as one pickup
 * started, so no Task gets a second Run. The Task's row lock orders it with pickup's launch.
 */
export const refuseSecondRun = (tx: Transaction, taskId: string, parent: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    const [task] = yield* tx.select({ key: tasks.taskKey }).from(tasks).where(eq(tasks.id, taskId)).for('no key update')
    const ancestors = yield* ancestryOf(tx, parent)

    const [other] = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.taskId, taskId), inArray(runs.status, [...unsettledStatuses]), notInArray(runs.id, ancestors)))
      .limit(1)

    if (other !== undefined) return yield* unsettledRunRefusal(task?.key ?? taskId, other.id)
  })

/** The Run and the Runs above it, from its parent up. */
export const ancestryOf = (tx: Transaction, run: { readonly id: string; readonly parentRunId: string | null }) =>
  Effect.gen(function* () {
    const ancestry = [run.id]

    for (let current = run.parentRunId; current !== null;) {
      ancestry.push(current)
      const [up] = yield* tx.select({ parentRunId: runs.parentRunId }).from(runs).where(eq(runs.id, current)).limit(1)
      current = up?.parentRunId ?? null
    }

    return ancestry
  })

const unsettledRunRefusal = (task: string, runId: string) =>
  new ApplicationError(
    'task_run_unsettled',
    `${task} already has Run ${runId}, which has not settled; wait for it, or stop it first`
  )

export const lockBuildTask = (tx: Transaction, taskId: string) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const [task] = yield* tx
      .select({
        id: tasks.id,
        key: tasks.taskKey,
        readable: sql<boolean>`${readableTeam(tasks.teamId, reader) ?? sql`true`}`
      })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .for('no key update')

    return task ?? (yield* new ApplicationNotFoundError('Task not found'))
  })

export const refuseSecondBuild = (
  tx: Transaction,
  task: { readonly id: string; readonly key: string; readonly readable: boolean },
  except: readonly string[]
) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    const [other] = yield* tx
      .select({ id: runs.id, readable: sql<boolean>`${readableRun(reader) ?? sql`true`}` })
      .from(runs)
      .where(
        and(
          eq(runs.taskId, task.id),
          eq(runs.loopId, buildLoopId),
          inArray(runs.status, [...unsettledStatuses]),
          except.length === 0 ? undefined : notInArray(runs.id, [...except])
        )
      )
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .limit(1)

    if (other === undefined) return

    if (!task.readable || !other.readable)
      return yield* new ApplicationError('task_run_unsettled', 'The Task has an unsettled Build')

    return yield* unsettledRunRefusal(task.key, other.id)
  })

/** A Run's bundle digest: its Kit version's. */
export const programDigest = (run: typeof runs.$inferSelect) => run.kitBundleDigest

/** A Run of a Task is in the Task's Team, whatever Team the request named. */
const withTaskTeam = (tx: Transaction, input: AdmitInput) =>
  Effect.gen(function* () {
    if (input.taskId === undefined) return input

    const [task] = yield* tx.select({ teamId: tasks.teamId }).from(tasks).where(eq(tasks.id, input.taskId)).limit(1)

    return task === undefined ? input : { ...input, teamId: task.teamId }
  })

type AdmitInput = Parameters<AdmissionStore['admit']>[0] & {
  /** Optional Harness override inherited by Child Runs and applied to agent Steps. */
  readonly harnessOverride?: string
  /** Optional model override inherited by Child Runs and applied to agent Steps. */
  readonly modelOverride?: string
  readonly parent?: {
    readonly runId: string
    readonly deferredName: string
    readonly granted: readonly string[]
    /** The parent's repository, where a Child Run its Input names none for works. */
    readonly repoBindingId?: string
    readonly byId?: boolean
  }
  /** The repository a Schedule turned on for one Team and repository starts its Runs in. */
  readonly scheduledRepoBindingId?: string
  /** An automatic start: the Event that started it, and the When Clause that matched it, with its Kit's values. */
  readonly automatic?: {
    readonly event: Event
    readonly when?: { readonly name: string; readonly values: JsonObject; readonly formerly?: string }
  }
  /**
   * A top-level Run another Run's program starts: its Input is checked against the Loop's Input schema, and it never
   * exceeds the starting Run's grant.
   */
  readonly startedBy?: { readonly runId: string; readonly startKey: string; readonly granted: readonly string[] }
  /** The person who chose the Input; absent when an agent, a program or an Event gave it. */
  readonly inputGivenBy?: string
  /** A person asked for the Run themselves, whoever gave its Input. */
  readonly startedByPerson?: boolean
  /** A person pressed Release now, which the Event that then starts the Run does not say. */
  readonly releaseNowByHuman?: boolean
  /** Kitman itself proposes a host a person allowed for a repository, the only start `allow-host` takes. */
  readonly proposesHost?: true
  /** The Loop as the caller already resolved it in this transaction. */
  readonly resolved?: NonNullable<Effect.Success<ReturnType<typeof resolveProgramLoop>>>
}

/** What admission reads from a manifest; the control plane never runs the Loop. */
type ManifestDeclarations = {
  readonly capabilities: readonly string[]
  /** The Loop's own, without those of the Loops it calls. */
  readonly ownCapabilities: readonly string[]
  readonly checkout: LoopCheckout
  readonly version?: string
  readonly role?: LoopRole
}

export const manifestOf = (json: JsonValue): ManifestDeclarations => {
  const capabilities = RuntimeType.isJsonObject(json) ? manifestCapabilities(json) : []
  const own = RuntimeType.isJsonObject(json) ? json.ownCapabilities : undefined
  const checkout = RuntimeType.isJsonObject(json) ? json.checkout : undefined
  const version = RuntimeType.isJsonObject(json) ? json.version : undefined
  const declared = RuntimeType.isJsonObject(json) ? json.role : undefined
  const role = LoopRoles.find(known => known === declared)

  return {
    capabilities,
    ownCapabilities: Array.isArray(own) ? own.filter(RuntimeType.isString) : capabilities,
    checkout: checkout === 'read' || checkout === 'write' ? checkout : 'none',
    ...(RuntimeType.isString(version) ? { version } : undefined),
    ...(role === undefined ? undefined : { role })
  }
}

/** What a Loop's Run would be granted that `granted` lacks. */
const capabilitiesLacking = (manifest: ManifestDeclarations, granted: readonly string[]) =>
  manifest.capabilities.filter(capability => !granted.includes(capability))

/** The roles Kitman's Loops of the same id played before Loops declared roles. */
const formerRoles: ReadonlyMap<string, LoopRole> = new Map([
  ['review', 'review'],
  ['release', 'release']
])

/** The role a Run of `loop` plays: its manifest's, or Review's or Release's for one built before Loops declared roles. */
export const roleOf = (manifest: JsonValue, loop: string): LoopRole | undefined => {
  const declared = manifestOf(manifest).role

  if (declared !== undefined) return declared

  return RuntimeType.isJsonObject(manifest) && 'role' in manifest ? undefined : formerRoles.get(loop)
}

const repositoryCapabilities: readonly string[] = [
  'verify',
  'change_request',
  'post_comment',
  'create_branch',
  'merge_change_request',
  'publish_release',
  'run_command'
]

/**
 * A Loop works on a repository when it writes a checkout or may itself ask for something that needs a RepoBinding or
 * ChangeRequest. The Loops it calls do not count: each Child Run finds its own repository.
 */
export const worksOnRepository = (manifest: JsonValue) => {
  const declared = manifestOf(manifest)

  return (
    declared.checkout === 'write' ||
    declared.ownCapabilities.some(capability => repositoryCapabilities.includes(capability))
  )
}

/** The one active repository the Runs that `scope` selects worked in; none when they used several. */
const onlyRunRepoBinding = (tx: Transaction, workspaceId: string, scope: SQL | undefined) =>
  tx
    .select()
    .from(repoBindings)
    .where(
      and(
        eq(repoBindings.workspaceId, workspaceId),
        eq(repoBindings.status, 'active'),
        inArray(
          repoBindings.id,
          tx
            .select({ id: runs.repoBindingId })
            .from(runs)
            .where(and(eq(runs.workspaceId, workspaceId), scope))
        )
      )
    )
    .limit(2)
    .pipe(Effect.map(found => (found.length === 1 ? found[0] : undefined)))

/**
 * The active repository a Task's or Team's earlier Runs suggest when nothing names one: the one the Task's Runs used,
 * else one the Team owns, else the one the Team's Runs used. Runs in several repositories suggest none. The same rule
 * decides whether a preview misses a repository.
 */
export const usualRepoBinding = (
  tx: Transaction,
  input: { readonly workspaceId: string; readonly teamId?: string | undefined; readonly taskId?: string | undefined }
) =>
  Effect.gen(function* () {
    const ofTask =
      input.taskId === undefined
        ? undefined
        : yield* onlyRunRepoBinding(tx, input.workspaceId, eq(runs.taskId, input.taskId))

    if (ofTask !== undefined || input.teamId === undefined) return ofTask

    const [owned] = yield* tx
      .select()
      .from(repoBindings)
      .where(
        and(
          eq(repoBindings.workspaceId, input.workspaceId),
          eq(repoBindings.status, 'active'),
          eq(repoBindings.teamId, input.teamId)
        )
      )
      .orderBy(asc(repoBindings.id))
      .limit(1)

    return (
      owned ??
      (yield* onlyRunRepoBinding(
        tx,
        input.workspaceId,
        // A child Run works in its parent's repository; top-level Runs alone fit runs_team_created_idx.
        and(eq(runs.teamId, input.teamId), isNull(runs.parentRunId))
      ))
    )
  })

export const repoBindingNotFound = (repoBindingId: string) =>
  new ApplicationError('repo_binding_not_found', `RepoBinding "${repoBindingId}" is not active in the Workspace`)

export const changeRequestNotFound = (changeRequestId: string) =>
  new ApplicationError('change_request_not_found', `ChangeRequest ${changeRequestId} is not in this Workspace`)

/**
 * The repository its Schedule was turned on for, which must still be an active one of the Team; else the active
 * repository the Input names, else the parent's, else that of the ChangeRequest it names, else the Task's, else the
 * Team's default, else the one the Task's or Team's earlier Runs suggest.
 */
export const repoBindingFor = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly taskId?: string | undefined
    readonly input: JsonValue
    readonly parent?: { readonly repoBindingId?: string } | undefined
    readonly scheduledRepoBindingId?: string | undefined
  }
) =>
  Effect.gen(function* () {
    const named = RuntimeType.isJsonObject(input.input) ? input.input.repoBindingId : undefined

    const active = (condition: SQL) =>
      tx
        .select()
        .from(repoBindings)
        .where(and(eq(repoBindings.workspaceId, input.workspaceId), eq(repoBindings.status, 'active'), condition))
        .orderBy(asc(repoBindings.id))
        .limit(1)

    if (input.scheduledRepoBindingId !== undefined) {
      const [binding] =
        input.teamId === undefined
          ? []
          : yield* active(
              and(eq(repoBindings.id, input.scheduledRepoBindingId), eq(repoBindings.teamId, input.teamId)) ??
                sql`false`
            )

      if (binding === undefined)
        return yield* new ApplicationError(
          'repo_binding_not_in_team',
          `RepoBinding "${input.scheduledRepoBindingId}" its Schedule was turned on for is no longer an active repository of the Team`
        )

      return binding
    }

    if (RuntimeType.isString(named)) {
      const [binding] = yield* active(eq(repoBindings.id, named))

      if (binding === undefined) return yield* repoBindingNotFound(named)

      return binding
    }

    const [task] =
      input.taskId === undefined
        ? []
        : yield* tx
            .select({ repoBindingId: tasks.repoBindingId })
            .from(tasks)
            .where(eq(tasks.id, input.taskId))
            .limit(1)

    // A Run given a merged ChangeRequest to apply, as a backport is, works in its repository.
    const changeRequestId = namedChangeRequest(input.input) ?? namedChangeRequest(input.input, 'mergedChangeRequestId')

    const [ofChangeRequest] =
      changeRequestId === undefined
        ? []
        : yield* tx
            .select({ repoBindingId: changeRequests.repoBindingId })
            .from(changeRequests)
            .innerJoin(
              repoBindings,
              and(eq(repoBindings.id, changeRequests.repoBindingId), eq(repoBindings.status, 'active'))
            )
            .where(and(eq(changeRequests.id, changeRequestId), eq(changeRequests.workspaceId, input.workspaceId)))
            .limit(1)

    const [settings] =
      input.teamId === undefined
        ? []
        : yield* tx
            .select({ defaultRepoBindingId: teamDeliverySettings.defaultRepoBindingId })
            .from(teamDeliverySettings)
            .where(eq(teamDeliverySettings.teamId, input.teamId))
            .limit(1)

    const preferred =
      input.parent?.repoBindingId ??
      ofChangeRequest?.repoBindingId ??
      task?.repoBindingId ??
      settings?.defaultRepoBindingId

    const [chosen] = preferred == null ? [] : yield* active(eq(repoBindings.id, preferred))

    return chosen ?? (yield* usualRepoBinding(tx, input))
  })

/** The person a Run acts for, and the Run's own Team. */
type RunReader = TeamReaderValue & { readonly teamId: string | null }

/** The Workspace's Task `taskId`, refused as not found in a private Team neither `reader`'s person nor its Run is in. */
export const workspaceTask = (tx: Transaction, workspaceId: string, taskId: string, reader?: RunReader) =>
  Effect.gen(function* () {
    const [task] = yield* tx
      .select({ id: tasks.id, teamId: tasks.teamId })
      .from(tasks)
      .where(
        and(
          eq(tasks.id, taskId),
          eq(tasks.workspaceId, workspaceId),
          reader === undefined
            ? undefined
            : or(
                reader.teamId === null ? undefined : eq(tasks.teamId, reader.teamId),
                readableTeam(tasks.teamId, reader)
              )
        )
      )
      .limit(1)

    return task ?? (yield* new ApplicationError('task_not_found', `Task "${taskId}" is not in the Run's Workspace`))
  })

/** The Task a Loop Input's `taskId` names in the Workspace, which `reader` may read; a failure for any other. */
export const namedTask = (tx: Transaction, workspaceId: string, input: JsonValue, reader?: RunReader) =>
  Effect.gen(function* () {
    const taskId = RuntimeType.isJsonObject(input) ? input.taskId : undefined

    if (!RuntimeType.isString(taskId)) return undefined

    return (yield* workspaceTask(tx, workspaceId, taskId, reader)).id
  })

/**
 * The first of `branch`, `branch-2`, `branch-3`... that no active Run works on and no open ChangeRequest comes from in
 * the repository: a branch a finished Run left behind is the new Run's to force-push over.
 */
const freeBranch = (tx: Transaction, repoBindingId: string, branch: string) =>
  Effect.gen(function* () {
    for (let attempt = 1; ; attempt++) {
      const name = attempt === 1 ? branch : `${branch}-${attempt}`

      const [busy] = yield* tx
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(eq(runs.repoBindingId, repoBindingId), eq(runs.branch, name), inArray(runs.status, [...activeStatuses]))
        )
        .limit(1)

      const [open] =
        busy === undefined
          ? yield* tx
              .select({ id: changeRequests.id })
              .from(changeRequests)
              .where(
                and(
                  eq(changeRequests.repoBindingId, repoBindingId),
                  eq(changeRequests.sourceBranch, name),
                  eq(changeRequests.status, 'open')
                )
              )
              .limit(1)
          : []

      if (busy === undefined && open === undefined) return name
    }
  })

/** Whether a Run on this branch was admitted on its epic once every sub-task was done, and so lands it. */
const landingEpic = (input: JsonValue | null, branch: string) => {
  const epic = RuntimeType.isJsonObject(input) ? input.epic : undefined

  return RuntimeType.isJsonObject(epic) && epic.subTasksDone === true && epic.branch === branch
}

/**
 * An epic branch a Run lands, refused while another Run works on it: one writer per branch, under the epic's row lock.
 * A Run there that saw every sub-task done is landing the epic already.
 */
const sharedBranch = (tx: Transaction, repoBindingId: string, branch: string, parentRunId: string | undefined) =>
  Effect.gen(function* () {
    const [busy] = yield* tx
      .select({ id: runs.id, input: runs.inputJson })
      .from(runs)
      .where(
        and(
          eq(runs.repoBindingId, repoBindingId),
          eq(runs.branch, branch),
          inArray(runs.status, [...activeStatuses]),
          sql`NOT ${isBranchSync}`,
          parentRunId === undefined ? undefined : ne(runs.id, parentRunId)
        )
      )
      .limit(1)

    if (busy !== undefined) return yield* branchHeldBy(busy, branch)

    return branch
  })

/** The refusal of a Run on a branch another Run works; one that saw every sub-task done is landing the epic already. */
const branchHeldBy = (busy: { readonly id: string; readonly input: JsonValue | null }, branch: string) =>
  landingEpic(busy.input, branch)
    ? new ApplicationError('epic_landing', `Run ${busy.id} is landing the epic on ${branch} already`)
    : new ApplicationError(
        'task_branch_busy',
        `Run ${busy.id} is still working on the branch ${branch}; wait for it, or stop it first`
      )

const branchFor = (tx: Transaction, runId: string, taskId: string | undefined) =>
  Effect.gen(function* () {
    if (taskId === undefined) return runBranch(runId)

    const [task] = yield* tx.select({ taskKey: tasks.taskKey }).from(tasks).where(eq(tasks.id, taskId)).limit(1)

    return task?.taskKey === undefined || task.taskKey === null ? runBranch(runId) : `kitman/${task.taskKey}/${runId}`
  })

/** A dev Run reads Workspace Secrets only when its author could deploy them in a Workspace Kit. */
const devSecretLayer = (tx: Transaction, workspaceId: string, userId: string) =>
  Effect.map(
    tx
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.organizationId, workspaceId), eq(members.userId, userId)))
      .limit(1),
    ([member]): LoopLayer | null => (member?.role === 'owner' || member?.role === 'admin' ? null : 'team')
  )

/** The Task a Loop Input's `taskId` names, by its id or any key it has had, spelled as `TaskKeys` reads a key. */
const inputTaskId = (tx: Transaction, workspaceId: string, input: JsonValue | undefined) =>
  Effect.gen(function* () {
    const ref = RuntimeType.isJsonObject(input) ? input.taskId : undefined

    if (!RuntimeType.isString(ref)) return undefined

    const [keyed] = yield* tx
      .select({ taskId: taskKeys.taskId })
      .from(taskKeys)
      .where(and(eq(taskKeys.workspaceId, workspaceId), eq(taskKeys.key, ref.trim().toUpperCase())))
      .limit(1)

    return keyed?.taskId ?? ref
  })

/**
 * Refuses a top-level start on a Task whose blockers are open, or gives what the start overrides. Child Runs pass:
 * Plan's waves build on an integration branch, ahead of their blockers' Tasks. The Task's row lock orders this start
 * against a release, so one sees the other's Run.
 */
export const holdForBlockers = (
  tx: Transaction,
  input: Pick<AdmitInput, 'workspaceId' | 'requestedByUserId' | 'parent'> & {
    readonly taskId?: string | undefined
    readonly input?: JsonValue
    readonly overrideBlockers?: boolean | undefined
  }
) =>
  Effect.gen(function* () {
    if (input.parent !== undefined) return []

    const taskId = input.taskId ?? (yield* inputTaskId(tx, input.workspaceId, input.input))

    if (taskId === undefined) return []

    const [task] = yield* tx
      .select({ key: tasks.taskKey })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, input.workspaceId)))
      .for('no key update')

    if (task === undefined) return []

    const open = yield* openBlockers(tx, [taskId], { person: input.requestedByUserId })

    if (open.length === 0 || input.overrideBlockers === true) return open

    return yield* new ApplicationError(
      'task_blocked',
      `${task.key} is waiting on ${waitingOnWords(waitingOnFrom(open))}`
    )
  })

/**
 * Admits a Run in the caller's transaction. A closed admission gate refuses every new top-level Run, but not a Child
 * Run: an admitted Run is let call its children, so that a hold drains it to settlement.
 */
export const admitIn = (
  tx: Transaction,
  requested: AdmitInput,
  options?: {
    readonly redactorForIn?: StoreContext['redactorForIn']
    readonly similar?: StoreContext['similarService']
  }
) =>
  Effect.gen(function* () {
    if (requested.loop === allowHostLoop && requested.proposesHost !== true)
      return yield* new ApplicationError(
        'loop_not_startable',
        'Only Kitman starts "allow-host", when a person allows a host an agent asked for with "This repository"'
      )

    if (requested.parent === undefined) yield* refuseNewRunIn(tx)

    const now = yield* currentDate

    const buildTask =
      requested.buildExcept !== undefined && requested.taskId !== undefined
        ? yield* lockBuildTask(tx, requested.taskId)
        : undefined

    if (buildTask?.readable === false) return yield* new ApplicationNotFoundError('Task not found')
    const overridden = yield* holdForBlockers(tx, requested)

    if (requested.parent === undefined)
      yield* refuseUnreadyGateIn(
        tx,
        requested,
        requested.taskId ?? (yield* inputTaskId(tx, requested.workspaceId, requested.input))
      )

    const scoped = yield* withTaskTeam(tx, requested)

    const releaseNow =
      scoped.releaseNowByHuman === true && scoped.parent === undefined && scoped.startedBy === undefined
        ? { releaseNowByHuman: true }
        : undefined

    const requester = {
      requestedByUserId: scoped.requestedByUserId,
      ...(scoped.inputGivenBy === undefined ? undefined : { inputGivenBy: scoped.inputGivenBy }),
      ...(scoped.startedByPerson === true ? { startedByPerson: true } : undefined),
      ...(scoped.harnessOverride === undefined ? undefined : { harnessOverride: scoped.harnessOverride }),
      ...(scoped.modelOverride === undefined ? undefined : { modelOverride: scoped.modelOverride }),
      ...releaseNow,
      ...(overridden.length === 0
        ? undefined
        : {
            blockersOverridden: {
              actorType: scoped.actor.actorType,
              actorId: scoped.actor.actorId,
              blockers: overridden.map(blocker => (blocker.readable ? blocker.key : blocker.id))
            }
          })
    }

    const resolved =
      scoped.resolved ??
      (scoped.devVersionId === undefined
        ? scoped.parent === undefined
          ? yield* resolveProgramLoop(tx, scoped)
          : yield* resolveChildLoop(tx, { ...scoped, parentRunId: scoped.parent.runId })
        : {
            layer: yield* devSecretLayer(tx, scoped.workspaceId, scoped.requestedByUserId),
            entry: yield* devLoop(tx, { ...scoped, versionId: scoped.devVersionId, userId: scoped.requestedByUserId })
          })

    if (resolved === undefined)
      return yield* new ApplicationError(
        'loop_not_published',
        scoped.parent === undefined
          ? `Loop "${scoped.loop}" is not published`
          : `Loop "${scoped.loop}" is not published. Install or deploy a Kit that has it to start it`
      )
    const bundle = resolved.entry

    const manifest = manifestOf(bundle.manifest)

    if (buildTask !== undefined && manifest.checkout === 'write')
      yield* refuseSecondBuild(tx, buildTask, requested.buildExcept ?? [])

    // A legacy call's Task may move the Child Run into a Team its requester cannot read.
    const unreadTeam = scoped.parent !== undefined && scoped.parent.byId !== true && scoped.teamId !== requested.teamId

    yield* requireRunnableLoop(tx, bundle.manifest, bundle.kitVersion.id, unreadTeam ? { loop: scoped.loop } : {})

    const releaseSetChild =
      scoped.automatic === undefined && scoped.parent !== undefined
        ? yield* releaseSetChildStart(tx, {
            workspaceId: scoped.workspaceId,
            parentRunId: scoped.parent.runId,
            manifest: bundle.manifest,
            input: scoped.input ?? null
          })
        : undefined

    const defaulted = yield* defaultedInput(tx, {
      ...scoped,
      manifest: bundle.manifest,
      when: scoped.automatic?.when ?? releaseSetChild?.when,
      event: scoped.automatic?.event ?? releaseSetChild?.event
    })

    const input = {
      ...scoped,
      input: yield* withTaskCriteria(
        tx,
        { workspaceId: scoped.workspaceId, taskId: scoped.taskId, loop: scoped.loop, manifest: bundle.manifest },
        defaulted.input
      )
    }

    if (input.automatic !== undefined || input.parent?.byId === true || input.startedBy !== undefined) {
      const problem = loopInputProblem(bundle.manifest, input.input)

      if (problem !== undefined)
        return yield* new ApplicationError(
          'loop_input_invalid',
          input.parent?.byId === true || input.startedBy !== undefined
            ? `Loop "${input.loop}" refuses the Input: ${problem}`
            : `Loop Input is invalid: ${problem}`
        )
    }

    const missing = yield* secretsWithoutValue(
      tx,
      { workspaceId: input.workspaceId, teamId: input.teamId, layer: resolved.layer },
      declaredSecrets(bundle.manifest)
    )

    if (missing.length > 0)
      return yield* new ApplicationError(
        'secret_missing',
        `Loop "${input.loop}" reads Secrets with no value in this Team or its Workspace: ${missing.join(', ')}; set them with kitman secret set`
      )

    const runId = input.runId ?? createId()

    const lacking =
      input.parent?.byId === true
        ? capabilitiesLacking(manifest, input.parent.granted)
        : input.startedBy === undefined
          ? []
          : capabilitiesLacking(manifest, input.startedBy.granted)

    if (lacking.length > 0)
      return yield* new ApplicationError(
        'loop_capability_missing',
        `Loop "${input.loop}" needs ${lacking.map(capability => `\`${capability}\``).join(', ')}, which this Run was not granted; declare ${lacking.length === 1 ? 'it' : 'them'} in the calling Loop's \`lends\``
      )

    // A requester running a Loop by hand grants what it declares; a Run another Run starts never exceeds its grant.
    const bound = input.parent?.granted ?? input.startedBy?.granted
    const granted = manifest.capabilities.filter(capability => bound === undefined || bound.includes(capability))

    const repoBinding = yield* repoBindingFor(tx, input)

    // A Run that checks nothing out only names its repository, so any Runner takes its Steps.
    const projectPlatform = manifest.checkout === 'none' ? null : (repoBinding?.projectPlatform ?? null)

    if (projectPlatform === 'windows')
      return yield* new ApplicationError('project_platform_unsupported', windowsRunRefusal)

    const named = namedChangeRequest(input.input)

    const revertedTarget =
      repoBinding === undefined || manifest.checkout !== 'write' || named === undefined || !reverts(bundle.manifest)
        ? undefined
        : yield* mergedTargetOf(tx, input.workspaceId, input.teamId, named, repoBinding.id)

    const continuation =
      repoBinding === undefined || manifest.checkout !== 'write' || revertedTarget !== undefined
        ? undefined
        : named !== undefined
          ? yield* changeRequestContinuation(tx, input.workspaceId, named, repoBinding.id, input.parent?.runId)
          : (input.parent === undefined || landsEpic(bundle.manifest)) && input.taskId !== undefined
            ? yield* continuationFor(tx, {
                taskId: input.taskId,
                teamId: input.teamId,
                repoBindingId: repoBinding.id,
                loop: input.loop,
                onto: appliedOnto(input.input)
              })
            : undefined

    const continued = continuation !== undefined && input.fresh !== true ? continuation : undefined

    const reviewedTarget =
      revertedTarget ??
      (repoBinding === undefined || manifest.checkout === 'write' || named === undefined
        ? undefined
        : (yield* changeRequestOn(tx, input.workspaceId, named, repoBinding.id))?.targetBranch)

    yield* resolveCarriedInstalls(tx, input, { npm: false })

    // A Child Run takes no Task lock above; this one orders two landings of one epic, so the later sees the earlier.
    if (landsEpic(bundle.manifest) && input.taskId !== undefined)
      yield* tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.workspaceId, input.workspaceId)))
        .for('no key update')

    // Kitman cannot make a branch on a plain git remote; a Run's own `default_branch` is a hotfix to the default branch.
    const takesLayers = repoBinding !== undefined && repoBinding.provider !== 'generic_git' && !shipsHotfix(input.input)

    const ofTask =
      takesLayers && input.taskId !== undefined
        ? yield* taskBranchLayers(tx, input.workspaceId, input.taskId)
        : undefined

    const plannedFor =
      manifest.checkout === 'write' && declares(bundle.manifest, 'missionId')
        ? (missionOf(input.input) ?? input.missionId)
        : undefined

    const missionBranch =
      plannedFor === undefined
        ? undefined
        : yield* missionTargetBranch(tx, input.workspaceId, plannedFor, input.requestedByUserId)

    const layers =
      takesLayers && missionBranch !== undefined && layeredTarget(ofTask ?? {}) === undefined
        ? { [SettingLayerProjectValue.literal]: missionBranch }
        : ofTask

    const layered = layeredTarget(layers ?? {})

    const delivery = yield* withDelivery(
      tx,
      {
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        taskId: input.taskId,
        manifest: bundle.manifest,
        defaultBranch: repoBinding?.defaultTargetBranch,
        layers
      },
      yield* withTaskSplit(
        tx,
        { workspaceId: input.workspaceId, taskId: input.taskId, manifest: bundle.manifest },
        yield* withTaskOutOfScope(
          tx,
          { workspaceId: input.workspaceId, taskId: input.taskId, manifest: bundle.manifest },
          withoutKitmanBranches(input.input)
        )
      )
    )

    const writes = repoBinding !== undefined && manifest.checkout === 'write'

    const syncing =
      writes && repoBinding !== undefined && syncsBranch(bundle.manifest)
        ? yield* branchToSync(tx, repoBinding.id, input.input)
        : undefined

    const branches = !writes
      ? undefined
      : syncing === undefined
        ? delivery.branches
        : { branch: syncing.branch, base: undefined, shared: true }

    // One that settles a kept branch starts from it as it is, whoever worked there before.
    const settling = settlesBranch(bundle.manifest)

    const givenBranch =
      writes && continued === undefined && syncing === undefined && !settling ? baseBranchOf(input.input) : undefined

    const givenKept =
      givenBranch !== undefined &&
      repoBinding !== undefined &&
      (yield* keptBranchChain(tx, repoBinding, givenBranch.baseBranch)).length > 0

    // A kept branch is what work starts from and merges into, also where a Run such as Land epic had it as its own.
    const workBranch =
      givenBranch !== undefined && repoBinding !== undefined && !givenKept
        ? yield* workBranchOf(tx, input.input, repoBinding.id, {
            base: branches?.base !== undefined ? { branch: branches.base, layer: 'epic' } : layered,
            defaultBranch: repoBinding.defaultTargetBranch
          })
        : undefined

    // A Run on a ChangeRequest's branch starts from, and merges into, that ChangeRequest's target; one reading a
    // ChangeRequest compares its checks with that target; a sub-task's Build under epic delivery, its epic branch.
    // One given an earlier Run's branch starts from its head and merges into the target that Run had.
    const ownBase =
      syncing !== undefined
        ? { baseBranch: syncing.baseBranch }
        : workBranch === undefined
          ? baseBranchOf(input.input)
          : undefined

    const base: RunBase =
      continued !== undefined
        ? { baseBranch: continued.continuing.targetBranch, layer: 'change_request' }
        : workBranch?.target !== undefined
          ? { baseBranch: workBranch.target, layer: workBranch.layer }
          : ownBase !== undefined
            ? { baseBranch: ownBase.baseBranch, layer: 'input' }
            : reviewedTarget !== undefined
              ? { baseBranch: reviewedTarget, layer: 'change_request' }
              : branches?.base !== undefined
                ? { baseBranch: branches.base, layer: 'epic' }
                : layered !== undefined
                  ? { baseBranch: layered.branch, layer: layered.layer }
                  : { baseBranch: undefined, layer: 'default' }

    // The branch the Run is told the delivery of: its own `branch`, else the `source` a landing Run delivers, else the
    // Milestone's or Project's branch it starts from.
    const delivering =
      ownBase?.baseBranch ??
      (workBranch === undefined
        ? (sourceBranchOf(input.input) ?? (isTargetLayer(base.layer) ? base.baseBranch : undefined))
        : undefined)

    const delivered = yield* withPlanReviewed(
      tx,
      {
        workspaceId: input.workspaceId,
        taskId: input.taskId,
        manifest: bundle.manifest,
        isChild: input.parent !== undefined,
        startsFromWork: named !== undefined || continuation !== undefined || workBranch !== undefined
      },
      syncing === undefined ? delivery.input : toldWhatToSync(delivery.input, syncing)
    )

    const ownBranch =
      continued?.continuing.branch ??
      (branches === undefined || repoBinding === undefined
        ? yield* branchFor(tx, runId, input.taskId)
        : syncing !== undefined
          ? syncing.branch
          : branches.shared
            ? yield* sharedBranch(tx, repoBinding.id, branches.branch, input.parent?.runId)
            : yield* freeBranch(tx, repoBinding.id, branches.branch))

    const context = yield* runContextIn(tx, {
      runId,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      taskId: input.taskId,
      missionId: input.missionId ?? syncing?.missionId,
      visionId: input.visionId,
      input: input.input,
      requestedByUserId: input.requestedByUserId,
      automatic: input.automatic,
      parentRunId: input.parent?.runId,
      startedByRunId: input.startedBy?.runId,
      releaseSetDue: releaseSetChild?.event,
      repoBinding,
      branch: ownBranch,
      base,
      continuing:
        continued === undefined
          ? undefined
          : {
              ...continued.continuing,
              ...(repoBinding === undefined ? undefined : { defaultBranch: repoBinding.defaultTargetBranch })
            }
    })

    const [run] = yield* tx
      .insert(runs)
      .values({
        id: runId,
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        ...(input.taskId === undefined ? undefined : { taskId: input.taskId }),
        loopId: input.loop,
        resourceVersion: 1,
        status: 'running',
        claimable: false,
        triggerJson:
          input.automatic === undefined
            ? {
                event: 'manual.requested',
                eventId: createId(),
                ...(input.subject === undefined ? undefined : { subject: input.subject }),
                occurredAt: now.toISOString(),
                metadata: requester
              }
            : {
                event: input.automatic.event.eventType,
                eventId: input.automatic.event.id,
                occurredAt: input.automatic.event.occurredAt,
                metadata: { requestedByUserId: input.requestedByUserId, ...releaseNow }
              },
        stateJson: { stepStates: [], resultMetadata: {} },
        kitVersionId: bundle.kitVersion.id,
        kitBundleDigest: bundle.digest,
        kitPinsJson: yield* kitPins(tx, input),
        loopLayer: resolved.layer,
        ...(manifest.version === undefined ? undefined : { loopVersion: manifest.version }),
        role: roleOf(bundle.manifest, input.loop) ?? null,
        ...(defaulted.sources.length === 0 ? undefined : { inputSourcesJson: defaulted.sources }),
        inputJson: withRetiredFields(
          withTargetBranch(
            continued !== undefined || workBranch === undefined
              ? delivered
              : startingFrom(delivered, workBranch.target, branches?.base ?? layered?.branch),
            (isTargetLayer(base.layer) || givenKept) &&
              manifest.checkout !== 'none' &&
              base.baseBranch !== repoBinding?.defaultTargetBranch
              ? base.baseBranch
              : undefined,
            delivering === undefined || repoBinding === undefined
              ? undefined
              : yield* branchDeliversInto(tx, input.workspaceId, repoBinding, delivering, layers),
            missionBranch === undefined ||
              repoBinding === undefined ||
              missionBranch === (base.baseBranch ?? repoBinding.defaultTargetBranch)
              ? undefined
              : { branch: missionBranch, layer: base.layer }
          ),
          {
            declared: retiredInputFields(bundle.manifest),
            releases: declaresReleaseScope(bundle.manifest),
            startedByReadyChangeRequest: input.automatic?.event.eventType === 'change_request.ready'
          },
          context
        ),
        contextJson: context,
        grantedCapabilities: granted,
        ...(input.purpose === undefined ? undefined : { purpose: input.purpose }),
        ...(input.sandbox === undefined ? undefined : { sandbox: input.sandbox }),
        ...(input.parent === undefined
          ? undefined
          : { parentRunId: input.parent.runId, parentDeferredName: input.parent.deferredName }),
        ...(input.startedBy === undefined
          ? undefined
          : { startedByRunId: input.startedBy.runId, startKey: input.startedBy.startKey }),
        ...(repoBinding === undefined ? undefined : { repoBindingId: repoBinding.id }),
        branch: ownBranch,
        ...(base.baseBranch === undefined ? undefined : { baseBranch: base.baseBranch }),
        ...(repoBinding === undefined ? undefined : { baseBranchLayer: base.layer, projectPlatform }),
        ...(workBranch === undefined ? undefined : { headRevision: `origin/${workBranch.branch}` }),
        ...startRevisionOf(input.input),
        // A Run landing an epic works on the epic branch as it is on the forge, and never force-pushes it.
        ...(continued === undefined && branches?.shared === true
          ? { headRevision: `origin/${branches.branch}` }
          : undefined),
        // The branch's head as the forge has it now, which may have moved since the earlier Run.
        ...(continued === undefined
          ? undefined
          : {
              ...(continued.openedBy === undefined ? undefined : { continuesRunId: continued.openedBy }),
              headRevision: `origin/${continued.continuing.branch}`
            }),
        ...(continuation !== undefined && input.fresh === true
          ? { supersedesChangeRequestId: continuation.continuing.changeRequestId }
          : undefined),
        admittedAt: now,
        startedAt: now,
        displaySince: now,
        displaySinceKind: 'queued',
        createdAt: now,
        updatedAt: now
      })
      .returning()

    if (run === undefined) return yield* new ApplicationError('run_not_admitted', 'Run was not admitted')

    yield* emitReworkSignalIfNeededIn(tx, run)

    if (overridden.length > 0)
      yield* tx.insert(auditEvents).values({
        id: createId(),
        workspaceId: input.workspaceId,
        actorType: input.actor.actorType,
        actorId: input.actor.actorId,
        action: 'run.blockers_overridden',
        entityType: 'run',
        entityId: run.id,
        metadataJson: {
          taskId: overridden[0]?.dependantId ?? null,
          requestedByUserId: input.requestedByUserId,
          blockers: overridden.map(({ id, key }) => ({ id, key }))
        }
      })

    const redactorForIn = options?.redactorForIn
    const similar = options?.similar ?? taskSimilarIn(tx)

    yield* insertOrchestration(tx, run, now)

    if (input.parent === undefined && input.taskId !== undefined)
      yield* closeReplacedQuestionsIn(tx, run, input.taskId, now)

    yield* triggerRunClassificationsIn(tx, run, {
      now,
      similar,
      ...(redactorForIn === undefined ? undefined : { resolveRedact: () => redactorForIn(tx, run.id) })
    })
    yield* notifyIfNoRunner(tx, run, now)

    if (input.taskId !== undefined) yield* resolveTask(input.taskId, ['start_blocked'])

    yield* resolveTakenOn(tx, run)

    yield* seedIntentIn(tx, {
      runId: run.id,
      ...(input.launchWords === undefined ? undefined : { launchWords: input.launchWords }),
      launchConstraints: input.constraints ?? [],
      author: input.actor
    })

    return runFromRow(run)
  })

const activeStatuses = ['pending', 'running', 'blocked'] as const

/**
 * The Task's open ChangeRequest of the Run's Team a Run of the same Loop opened, which a new write Run continues on its
 * branch. A Run of another Loop on the Task, such as Tidy offered by a Build, opens its own, and so does a Run of a
 * Task that moved to another Team. Refused while a Run still works that branch: one writer per branch. A Run applying
 * a merged change `onto` a branch, as a backport does, continues only one into that branch, so a backport to another
 * branch starts its own.
 */
const continuationFor = (
  tx: Transaction,
  {
    taskId,
    teamId,
    repoBindingId,
    loop,
    onto
  }: {
    readonly taskId: string
    readonly teamId: string | undefined
    readonly repoBindingId: string
    readonly loop: string
    readonly onto: { readonly branch: string; readonly original: string } | undefined
  }
) =>
  Effect.gen(function* () {
    const [found] = yield* tx
      .select({ open: changeRequests })
      .from(changeRequests)
      .innerJoin(runs, eq(changeRequests.createdByActorId, sql`'run:' || ${runs.id}`))
      .innerJoin(
        changeRequestTasks,
        and(eq(changeRequestTasks.changeRequestId, changeRequests.id), eq(changeRequestTasks.taskId, taskId), linked)
      )
      .where(
        and(
          eq(changeRequests.repoBindingId, repoBindingId),
          teamId === undefined ? isNull(changeRequests.teamId) : eq(changeRequests.teamId, teamId),
          eq(changeRequests.status, 'open'),
          eq(changeRequests.createdByActorType, 'agent'),
          eq(runs.loopId, loop),
          eq(runs.taskId, taskId),
          onto === undefined ? undefined : eq(changeRequests.targetBranch, onto.branch),
          // A backport of another merged change onto the same branch opens its own.
          onto === undefined ? undefined : sql`${runs.inputJson}->>'mergedChangeRequestId' = ${onto.original}`
        )
      )
      .orderBy(desc(changeRequests.updatedAt))
      .limit(1)

    return found === undefined ? undefined : yield* continueOn(tx, found.open)
  })

/** The `branch` a Run given a merged ChangeRequest to apply applies it onto. */
const appliedOnto = (input: JsonValue) => {
  const original = namedChangeRequest(input, 'mergedChangeRequestId')
  const branch = original === undefined ? undefined : baseBranchOf(input)?.baseBranch

  return original === undefined || branch === undefined ? undefined : { branch, original }
}

/** A Loop Input's `changeRequestId` names the ChangeRequest a write Run works on. */
export const namedChangeRequest = (
  input: JsonValue,
  field: 'changeRequestId' | 'mergedChangeRequestId' = 'changeRequestId'
) => {
  const named = RuntimeType.isJsonObject(input) ? input[field] : undefined

  return RuntimeType.isString(named) && named !== '' ? named : undefined
}

/** The Workspace's ChangeRequest the Input names; a refusal when it is on another repository than the Run's. */
const changeRequestOn = (tx: Transaction, workspaceId: string, changeRequestId: string, repoBindingId: string) =>
  Effect.gen(function* () {
    const [named] = yield* tx
      .select()
      .from(changeRequests)
      .where(and(eq(changeRequests.id, changeRequestId), eq(changeRequests.workspaceId, workspaceId)))
      .limit(1)

    if (named !== undefined && named.repoBindingId !== repoBindingId)
      return yield* new ApplicationError(
        'change_request_repository_mismatch',
        `ChangeRequest ${changeRequestId} is on RepoBinding ${named.repoBindingId ?? 'none'}, not on RepoBinding ${repoBindingId} the Run works in`
      )

    return named
  })

/**
 * A write Run whose Input names an open ChangeRequest on its repository works on that ChangeRequest's branch, whoever
 * opened it. Its parent Run, which waits on it, does not count as working the branch.
 */
const changeRequestContinuation = (
  tx: Transaction,
  workspaceId: string,
  changeRequestId: string,
  repoBindingId: string,
  parentRunId: string | undefined
) =>
  Effect.gen(function* () {
    const open = yield* changeRequestOn(tx, workspaceId, changeRequestId, repoBindingId)

    if (open === undefined) return yield* changeRequestNotFound(changeRequestId)

    if (open.status !== 'open')
      return yield* new ApplicationError(
        'change_request_not_open',
        `ChangeRequest ${changeRequestId} is ${open.status}; there is no open branch to work on`
      )

    return yield* continueOn(tx, open, parentRunId)
  })

const continueOn = (tx: Transaction, open: typeof changeRequests.$inferSelect, parentRunId?: string) =>
  Effect.gen(function* () {
    // Two admissions onto one branch at once take turns here, so the second sees the first as busy.
    yield* tx.select({ id: changeRequests.id }).from(changeRequests).where(eq(changeRequests.id, open.id)).for('update')

    const [last] = yield* tx
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.branch, open.sourceBranch),
          sql`NOT ${isBranchSync}`,
          open.repoBindingId === null ? undefined : eq(runs.repoBindingId, open.repoBindingId)
        )
      )
      .orderBy(desc(runs.createdAt))
      .limit(1)

    const [busy] = yield* tx
      .select({ id: runs.id, input: runs.inputJson })
      .from(runs)
      .where(
        and(
          eq(runs.branch, open.sourceBranch),
          open.repoBindingId === null ? undefined : eq(runs.repoBindingId, open.repoBindingId),
          inArray(runs.status, [...activeStatuses]),
          sql`NOT ${isBranchSync}`,
          parentRunId === undefined ? undefined : ne(runs.id, parentRunId)
        )
      )
      .limit(1)

    if (busy !== undefined) return yield* branchHeldBy(busy, open.sourceBranch)

    return {
      openedBy:
        open.createdByActorType === 'agent' && open.createdByActorId.startsWith('run:')
          ? open.createdByActorId.slice('run:'.length)
          : undefined,
      continuing: {
        changeRequestId: open.id,
        number: open.externalId,
        url: open.url,
        branch: open.sourceBranch,
        targetBranch: open.targetBranch,
        ...(last?.headRevision === null || last?.headRevision === undefined
          ? undefined
          : { revision: last.headRevision }),
        ...(last === undefined
          ? undefined
          : {
              lastRunId: last.id,
              lastRunStatus: last.status,
              ...(last.failureSummary === null
                ? undefined
                : { lastRunSummary: safeFailureSummary(last.failureSummary) })
            })
      }
    }
  })

/**
 * The branch the merged ChangeRequest a reverting Run's Input names merged into, where the Run starts and opens its own
 * ChangeRequest; a refusal when it is not merged.
 */
const mergedTargetOf = (
  tx: Transaction,
  workspaceId: string,
  teamId: string | undefined,
  changeRequestId: string,
  repoBindingId: string
) =>
  Effect.gen(function* () {
    const merged = yield* changeRequestOn(tx, workspaceId, changeRequestId, repoBindingId)

    if (merged === undefined) return yield* changeRequestNotFound(changeRequestId)

    // The revert's Steps read only a ChangeRequest of the Run's Team.
    if (merged.teamId !== (teamId ?? null))
      return yield* new ApplicationError(
        'change_request_not_found',
        `ChangeRequest ${changeRequestId} is not in this Run's Team`
      )

    if (merged.status !== 'merged')
      return yield* new ApplicationError(
        'change_request_not_merged',
        `ChangeRequest ${changeRequestId} is ${merged.status}; only a merged change can be taken back out`
      )

    return merged.targetBranch
  })

/** A Loop Input's `branch` names the branch a Run starts from, as launch inference fills it. */
const baseBranchOf = (input: JsonValue) => {
  const branch = RuntimeType.isJsonObject(input) ? input.branch : undefined

  return RuntimeType.isString(branch) && branch.trim() !== '' ? { baseBranch: branch.trim() } : undefined
}

const missionOf = (input: JsonValue) => {
  const missionId = RuntimeType.isJsonObject(input) ? input.missionId : undefined

  return RuntimeType.isString(missionId) ? missionId : undefined
}

const sourceBranchOf = (input: JsonValue) => {
  const source = RuntimeType.isJsonObject(input) ? input.source : undefined

  return RuntimeType.isString(source) && source.trim() !== '' ? source.trim() : undefined
}

/**
 * The `branch` a writing Run is given when Kitman made it for an earlier Run in the repository, whatever its name:
 * only where this Run starts. It merges where that Run did, unless that was a Run's branch too, else as delivery says.
 */
const workBranchOf = (
  tx: Transaction,
  input: JsonValue,
  repoBindingId: string,
  delivery: {
    readonly base: { readonly branch: string; readonly layer: BaseBranchLayer } | undefined
    readonly defaultBranch: string
  }
) =>
  Effect.gen(function* () {
    const given = baseBranchOf(input)?.baseBranch

    if (given === undefined || given === (delivery.base?.branch ?? delivery.defaultBranch)) return undefined

    const earlier = yield* earliestRunOn(tx, repoBindingId, given)

    if (earlier === undefined) return undefined

    const inherited =
      earlier.baseBranch === null ||
      earlier.baseBranch === delivery.defaultBranch ||
      (yield* earliestRunOn(tx, repoBindingId, earlier.baseBranch)) !== undefined
        ? undefined
        : earlier.baseBranch

    return {
      branch: given,
      ...(inherited === undefined
        ? { target: delivery.base?.branch, layer: delivery.base?.layer ?? 'default' }
        : { target: inherited, layer: 'input' as const })
    }
  })

type RetiredFields = {
  readonly declared: readonly string[]
  readonly releases: boolean
  readonly startedByReadyChangeRequest: boolean
}

/**
 * The `releaseWhen` a Loop built before 0.15.0 understands: it knows no fallback, so it gets the trigger the Run
 * releases on, and it knows no `manual`. Under `manual` a Release not started by a ready ChangeRequest gets none and
 * releases, as one told no trigger did; every other Run gets `project`, so no merge releases.
 */
const releaseWhenBefore015 = (loop: RetiredFields, { releaseTrigger }: RunContext) => {
  const trigger = releasesOn(releaseTrigger)

  if (trigger !== 'manual') return { trigger, layer: releaseTrigger.layer }

  return loop.releases && !loop.startedByReadyChangeRequest
    ? undefined
    : { trigger: ReleaseTriggerProjectValue.literal, layer: releaseTrigger.layer }
}

/**
 * A Loop built before 0.15.0 reads `releaseWhen` and `continuing` from its Input, so it gets them there as 0.14.x
 * gave them, and the ChangeRequest only when the Run continues one.
 */
const withRetiredFields = (
  input: JsonValue | undefined,
  loop: RetiredFields,
  context: RunContext
): JsonValue | undefined => {
  if (loop.declared.length === 0 || !RuntimeType.isJsonObject(input)) return input

  const { releaseWhen: _given, ...rest } = input
  const releaseWhen = loop.declared.includes('releaseWhen') ? releaseWhenBefore015(loop, context) : undefined

  return {
    ...(loop.declared.includes('releaseWhen') ? rest : input),
    ...(releaseWhen === undefined ? undefined : { releaseWhen }),
    ...(loop.declared.includes('continuing') && context.continuing !== undefined
      ? { continuing: RuntimeType.toJsonObject(context.continuing) }
      : undefined)
  }
}

/** Where a Run starts and what its ChangeRequest targets; no branch is the repository's default. */
type RunBase = { readonly baseBranch: string | undefined; readonly layer: BaseBranchLayer }

const shipsHotfix = (input: JsonValue | undefined) =>
  RuntimeType.isJsonObject(input) && input.deliveryTarget === 'default_branch'

/** Kitman says what a syncing Run takes into which branch, and whose Mission it is; a caller's own never stands. */
const toldWhatToSync = (
  input: JsonValue | undefined,
  syncing: Effect.Success<ReturnType<typeof branchToSync>>
): JsonValue => ({
  ...(RuntimeType.isJsonObject(input) ? input : undefined),
  branch: syncing.branch,
  base: syncing.baseBranch,
  syncsBranch: true,
  ...(syncing.leadId === undefined ? undefined : { lead: syncing.leadId })
})

/**
 * Kitman sets `targetBranch`, `deliversInto`, `missionBranchUnused` and `syncsBranch`; a caller's own never stands.
 */
const withoutKitmanBranches = (input: JsonValue | undefined) => {
  if (!RuntimeType.isJsonObject(input)) return input

  const {
    targetBranch: _target,
    deliversInto: _into,
    missionBranchUnused: _unused,
    syncsBranch: _syncs,
    ...rest
  } = input

  return rest
}

/**
 * A Run that starts from its Task's, Milestone's or Project's target branch is told it, so Kitman makes the branch
 * before its first Step, and so is one that writes and is given a kept branch as `branch`; one given a Milestone's or
 * Project's branch as `branch`, or as the `source` it lands, is told where that branch delivers. One planned for a
 * Mission is told its target branch when another layer's took its place.
 */
const withTargetBranch = (
  input: JsonValue | undefined,
  targetBranch: string | undefined,
  deliversInto: string | undefined,
  missionBranchUnused: { readonly branch: string; readonly layer: BaseBranchLayer } | undefined
) =>
  !RuntimeType.isJsonObject(input)
    ? input
    : {
        ...input,
        ...(targetBranch === undefined ? undefined : { targetBranch }),
        ...(deliversInto === undefined ? undefined : { deliversInto }),
        ...(missionBranchUnused === undefined ? undefined : { missionBranchUnused })
      }

/** The first Run Kitman gave `branch` as its own; a Run on a ChangeRequest takes its source, which can be long-lived. */
const earliestRunOn = (tx: Transaction, repoBindingId: string, branch: string) =>
  Effect.map(
    tx
      .select({ baseBranch: runs.baseBranch })
      .from(runs)
      .where(
        and(
          eq(runs.repoBindingId, repoBindingId),
          eq(runs.branch, branch),
          sql`NOT ${isBranchSync}`,
          // A Run admitted before `context_json` holds `continuing` in its Input.
          sql`coalesce(${runs.contextJson}, ${runs.inputJson})->'continuing' IS NULL`
        )
      )
      .orderBy(asc(runs.createdAt))
      .limit(1),
    ([earliest]) => earliest
  )

/** The Input a Run given an earlier Run's branch reads: `branch` names only what it merges into, as for any other. */
const startingFrom = (
  input: JsonValue | undefined,
  target: string | undefined,
  deliveryBase: string | undefined
): JsonValue | undefined => {
  if (!RuntimeType.isJsonObject(input)) return input

  const { branch: _given, ...rest } = input

  return target === undefined || target === deliveryBase ? rest : { ...rest, branch: target }
}

/** A Loop Input's `revision` names the revision a Run's first Step starts from, instead of its base branch's head. */
const startRevisionOf = (input: JsonValue) => {
  const revision = RuntimeType.isJsonObject(input) ? input.revision : undefined

  return RuntimeType.isString(revision) && revision.trim() !== '' ? { headRevision: revision.trim() } : undefined
}
