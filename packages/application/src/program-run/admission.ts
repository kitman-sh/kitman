import {
  createId,
  type Event,
  type LoopLayer,
  type ActorType,
  type LoopCheckout,
  type Run,
  type RunResourceRef,
  safeFailureSummary
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { waitingOnFrom, waitingOnWords } from '@kitman/core/waiting-on'
import {
  auditEvents,
  changeRequests,
  changeRequestTasks,
  members,
  kitBundles,
  repoBindings,
  runs,
  taskKeys,
  tasks,
  teamDeliverySettings
} from '@kitman/db'
import { openBlockers } from '@kitman/db/task-blockers'
import { and, asc, desc, eq, inArray, isNull, ne, notInArray, or, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { linked } from '../change-request-tasks'
import { attachedWork } from '../runner-eligibility'
import { withReleaseWhen } from '../release-trigger'
import { landsEpic, withDelivery } from '../delivery-target'
import { withPlanReviewed } from '../plan-reviewed'
import { withTaskOutOfScope } from '../task-out-of-scope'
import { ApplicationError } from '../errors'
import { notifyIfNoRunner, resolveTask } from '../notifications'
import { declaredSecrets, devLoop, kitPins, queueStaleChecks, resolveProgramLoop } from '../loop-catalog'
import { insertOrchestration, type Transaction } from '../program-journal'
import { resolveCarriedInstalls } from '../kit.store'
import { runFromRow } from '../run.service'
import { secretsWithoutValue } from '../secret.store'
import { seedIntentIn } from '../oversight'
import { type ProgramLease, type StoreContext, requireGranted, unsettledStatuses } from './shared'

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
    }
  ) => Effect.Effect<{ readonly runId: string }, Error>
}

export const admissionStore = ({ db, noticed }: StoreContext): AdmissionStore => ({
  bundle: input =>
    db
      .select({ bundle: kitBundles.bundle })
      .from(kitBundles)
      .innerJoin(
        runs,
        or(
          eq(runs.kitBundleDigest, kitBundles.digest),
          sql`${runs.kitPinsJson} @> ${JSON.stringify([{ setupDigest: input.digest }])}::jsonb`
        )
      )
      .where(
        and(
          eq(kitBundles.digest, input.digest),
          eq(runs.workspaceId, input.workspaceId),
          input.attachedFor === undefined
            ? undefined
            : attachedWork(input.attachedFor.runnerId, input.attachedFor.ownerUserId, {
                workspaceId: runs.workspaceId,
                teamId: runs.teamId,
                runId: runs.id
              })
        )
      )
      .limit(1)
      .pipe(Effect.map(([row]) => (row === undefined ? undefined : new TextDecoder().decode(row.bundle)))),
  admit: input => db.transaction(tx => admitIn(tx, input)).pipe(noticed),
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

          if (admitted !== undefined) return { runId: admitted.id }
          const requestedBy = parent.triggerJson.metadata.requestedByUserId

          if (!RuntimeType.isString(requestedBy))
            return yield* new ApplicationError('run_requester_missing', 'The parent Run has no requester')

          const named = yield* namedTask(tx, parent.workspaceId, child.input)

          if (named !== undefined) yield* refuseSecondRun(tx, named, parent)

          const taskId = named ?? parent.taskId

          const run = yield* admitIn(tx, {
            workspaceId: parent.workspaceId,
            ...(parent.teamId === null ? undefined : { teamId: parent.teamId }),
            loop: child.loop,
            input: child.input,
            actor: { actorType: 'human', actorId: requestedBy },
            requestedByUserId: requestedBy,
            ...(taskId === null ? undefined : { taskId }),
            ...(child.constraints === undefined ? undefined : { constraints: child.constraints }),
            parent: {
              runId: parent.id,
              deferredName: child.deferredName,
              granted: parent.grantedCapabilities ?? [],
              ...(parent.repoBindingId === null ? undefined : { repoBindingId: parent.repoBindingId })
            }
          })

          return { runId: run.id }
        })
      )
      .pipe(noticed)
})

/**
 * Refuses a Child Run on a Task that has an unsettled Run outside the child's own ancestry, such as one pickup
 * started, so no Task gets a second Run. The Task's row lock orders it with pickup's launch.
 */
const refuseSecondRun = (tx: Transaction, taskId: string, parent: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    const [task] = yield* tx.select({ key: tasks.taskKey }).from(tasks).where(eq(tasks.id, taskId)).for('no key update')

    const ancestors = [parent.id]

    for (let current = parent.parentRunId; current !== null;) {
      ancestors.push(current)
      const [up] = yield* tx.select({ parentRunId: runs.parentRunId }).from(runs).where(eq(runs.id, current)).limit(1)
      current = up?.parentRunId ?? null
    }

    const [other] = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.taskId, taskId), inArray(runs.status, [...unsettledStatuses]), notInArray(runs.id, ancestors)))
      .limit(1)

    if (other !== undefined)
      return yield* new ApplicationError(
        'task_run_unsettled',
        `${task?.key ?? taskId} already has Run ${other.id}, which has not settled; wait for it, or stop it first`
      )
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
  readonly parent?: {
    readonly runId: string
    readonly deferredName: string
    readonly granted: readonly string[]
    /** The parent's repository, where a Child Run its Input names none for works. */
    readonly repoBindingId?: string
  }
  /** An automatic start: the Event that started it. */
  readonly automatic?: { readonly event: Event }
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
}

export const manifestOf = (json: JsonValue): ManifestDeclarations => {
  const capabilities = RuntimeType.isJsonObject(json) ? json.capabilities : undefined
  const own = RuntimeType.isJsonObject(json) ? json.ownCapabilities : undefined
  const checkout = RuntimeType.isJsonObject(json) ? json.checkout : undefined
  const version = RuntimeType.isJsonObject(json) ? json.version : undefined

  return {
    capabilities: Array.isArray(capabilities) ? capabilities.filter(RuntimeType.isString) : [],
    ownCapabilities: Array.isArray(own)
      ? own.filter(RuntimeType.isString)
      : Array.isArray(capabilities)
        ? capabilities.filter(RuntimeType.isString)
        : [],
    checkout: checkout === 'read' || checkout === 'write' ? checkout : 'none',
    ...(RuntimeType.isString(version) ? { version } : undefined)
  }
}

const repositoryCapabilities: readonly string[] = [
  'verify',
  'change_request',
  'post_comment',
  'merge_change_request',
  'publish_release'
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

/**
 * The active repository the Input names, else the parent's, else that of the ChangeRequest it names, else the Task's,
 * else the Team's default, else the one the Task's or Team's earlier Runs suggest.
 */
export const repoBindingFor = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly taskId?: string | undefined
    readonly input: JsonValue
    readonly parent?: { readonly repoBindingId?: string } | undefined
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

    if (RuntimeType.isString(named)) {
      const [binding] = yield* active(eq(repoBindings.id, named))

      if (binding === undefined)
        return yield* new ApplicationError(
          'repo_binding_not_found',
          `RepoBinding "${named}" is not active in the Workspace`
        )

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

    const changeRequestId = namedChangeRequest(input.input)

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

/** The Task a Loop Input's `taskId` names in the Workspace; a failure for a Task outside it. */
export const namedTask = (tx: Transaction, workspaceId: string, input: JsonValue) =>
  Effect.gen(function* () {
    const taskId = RuntimeType.isJsonObject(input) ? input.taskId : undefined

    if (!RuntimeType.isString(taskId)) return undefined

    const [task] = yield* tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
      .limit(1)

    if (task === undefined)
      return yield* new ApplicationError('task_not_found', `Task "${taskId}" is not in the Run's Workspace`)

    return task.id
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
    if (taskId === undefined) return `kitman/run/${runId}`

    const [task] = yield* tx.select({ taskKey: tasks.taskKey }).from(tasks).where(eq(tasks.id, taskId)).limit(1)

    return task?.taskKey === undefined || task.taskKey === null
      ? `kitman/run/${runId}`
      : `kitman/${task.taskKey}/${runId}`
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

export const admitIn = (tx: Transaction, requested: AdmitInput) =>
  Effect.gen(function* () {
    const now = yield* currentDate
    const overridden = yield* holdForBlockers(tx, requested)
    const input = yield* withTaskTeam(tx, requested)

    const requester = {
      requestedByUserId: input.requestedByUserId,
      ...(overridden.length === 0
        ? undefined
        : {
            blockersOverridden: {
              actorType: input.actor.actorType,
              actorId: input.actor.actorId,
              blockers: overridden.map(blocker => (blocker.readable ? blocker.key : blocker.id))
            }
          })
    }

    const resolved =
      input.resolved ??
      (input.devVersionId === undefined
        ? yield* resolveProgramLoop(tx, input)
        : {
            layer: yield* devSecretLayer(tx, input.workspaceId, input.requestedByUserId),
            entry: yield* devLoop(tx, { ...input, versionId: input.devVersionId, userId: input.requestedByUserId })
          })

    if (resolved === undefined)
      return yield* new ApplicationError('loop_not_published', `Loop "${input.loop}" is not published`)
    const bundle = resolved.entry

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

    const manifest = manifestOf(bundle.manifest)
    const runId = input.runId ?? createId()

    // A requester running a Loop by hand grants what it declares; a Child Run never exceeds its parent's grant.
    const granted = manifest.capabilities.filter(
      capability => input.parent === undefined || input.parent.granted.includes(capability)
    )

    const repoBinding = yield* repoBindingFor(tx, input)

    const named = namedChangeRequest(input.input)

    const continuation =
      repoBinding === undefined || manifest.checkout !== 'write'
        ? undefined
        : named !== undefined
          ? yield* changeRequestContinuation(tx, input.workspaceId, named, repoBinding.id, input.parent?.runId)
          : (input.parent === undefined || landsEpic(bundle.manifest)) && input.taskId !== undefined
            ? yield* continuationFor(tx, input.taskId, repoBinding.id, input.loop)
            : undefined

    const continued = continuation !== undefined && input.fresh !== true ? continuation : undefined

    const reviewedTarget =
      repoBinding === undefined || manifest.checkout === 'write' || named === undefined
        ? undefined
        : (yield* changeRequestOn(tx, input.workspaceId, named, repoBinding.id))?.targetBranch

    yield* resolveCarriedInstalls(tx, input)
    yield* queueStaleChecks(tx, input)

    const runInput = yield* withReleaseWhen(
      tx,
      {
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        taskId: input.taskId,
        manifest: bundle.manifest,
        event: input.automatic?.event
      },
      input.input
    )

    // A Child Run takes no Task lock above; this one orders two landings of one epic, so the later sees the earlier.
    if (landsEpic(bundle.manifest) && input.taskId !== undefined)
      yield* tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), eq(tasks.workspaceId, input.workspaceId)))
        .for('no key update')

    const delivery = yield* withDelivery(
      tx,
      {
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        taskId: input.taskId,
        manifest: bundle.manifest,
        defaultBranch: repoBinding?.defaultTargetBranch
      },
      yield* withTaskOutOfScope(
        tx,
        { workspaceId: input.workspaceId, taskId: input.taskId, manifest: bundle.manifest },
        runInput
      )
    )

    const writes = repoBinding !== undefined && manifest.checkout === 'write'
    const branches = writes ? delivery.branches : undefined

    const workBranch =
      writes && repoBinding !== undefined && continued === undefined
        ? yield* workBranchOf(tx, input.input, repoBinding.id, {
            base: branches?.base,
            defaultBranch: repoBinding.defaultTargetBranch
          })
        : undefined

    const delivered = yield* withPlanReviewed(
      tx,
      {
        workspaceId: input.workspaceId,
        taskId: input.taskId,
        manifest: bundle.manifest,
        isChild: input.parent !== undefined,
        startsFromWork: named !== undefined || continuation !== undefined || workBranch !== undefined
      },
      delivery.input
    )

    const ownBranch =
      continued?.continuing.branch ??
      (branches === undefined || repoBinding === undefined
        ? yield* branchFor(tx, runId, input.taskId)
        : branches.shared
          ? yield* sharedBranch(tx, repoBinding.id, branches.branch, input.parent?.runId)
          : yield* freeBranch(tx, repoBinding.id, branches.branch))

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
                metadata: { requestedByUserId: input.requestedByUserId }
              },
        stateJson: { stepStates: [], resultMetadata: {} },
        kitVersionId: bundle.kitVersion.id,
        kitBundleDigest: bundle.digest,
        kitPinsJson: yield* kitPins(tx, input),
        loopLayer: resolved.layer,
        ...(manifest.version === undefined ? undefined : { loopVersion: manifest.version }),
        inputJson:
          continued !== undefined && RuntimeType.isJsonObject(delivered)
            ? {
                ...delivered,
                continuing: {
                  ...continued.continuing,
                  ...(repoBinding === undefined ? undefined : { defaultBranch: repoBinding.defaultTargetBranch })
                }
              }
            : workBranch === undefined
              ? delivered
              : startingFrom(delivered, workBranch.target, branches?.base),
        grantedCapabilities: granted,
        ...(input.parent === undefined
          ? undefined
          : { parentRunId: input.parent.runId, parentDeferredName: input.parent.deferredName }),
        ...(repoBinding === undefined ? undefined : { repoBindingId: repoBinding.id }),
        branch: ownBranch,
        // A Run on a ChangeRequest's branch starts from, and merges into, that ChangeRequest's target; one reading a
        // ChangeRequest compares its checks with that target; a sub-task's Build under epic delivery, its epic branch.
        // One given an earlier Run's branch starts from its head and merges into the target that Run had.
        ...(continued === undefined
          ? ((workBranch === undefined
              ? baseBranchOf(input.input)
              : workBranch.target === undefined
                ? undefined
                : { baseBranch: workBranch.target }) ??
            (reviewedTarget === undefined
              ? branches?.base === undefined
                ? undefined
                : { baseBranch: branches.base }
              : { baseBranch: reviewedTarget }))
          : { baseBranch: continued.continuing.targetBranch }),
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
        createdAt: now,
        updatedAt: now
      })
      .returning()

    if (run === undefined) return yield* new ApplicationError('run_not_admitted', 'Run was not admitted')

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

    yield* insertOrchestration(tx, run, now)
    yield* notifyIfNoRunner(tx, run, now)

    if (input.taskId !== undefined) yield* resolveTask(input.taskId, ['start_blocked'])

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
 * The Task's open ChangeRequest a Run of the same Loop opened, which a new write Run continues on its branch. A Run of
 * another Loop on the Task, such as Tidy offered by a Build, opens its own. Refused while a Run still works that
 * branch: one writer per branch.
 */
const continuationFor = (tx: Transaction, taskId: string, repoBindingId: string, loop: string) =>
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
          eq(changeRequests.status, 'open'),
          eq(changeRequests.createdByActorType, 'agent'),
          eq(runs.loopId, loop),
          eq(runs.taskId, taskId)
        )
      )
      .orderBy(desc(changeRequests.updatedAt))
      .limit(1)

    return found === undefined ? undefined : yield* continueOn(tx, found.open)
  })

/** A Loop Input's `changeRequestId` names the ChangeRequest a write Run works on. */
const namedChangeRequest = (input: JsonValue) => {
  const named = RuntimeType.isJsonObject(input) ? input.changeRequestId : undefined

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

    if (open === undefined)
      return yield* new ApplicationError(
        'change_request_not_found',
        `ChangeRequest ${changeRequestId} is not in this Workspace`
      )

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

/** A Loop Input's `branch` names the branch a Run starts from, as launch inference fills it. */
const baseBranchOf = (input: JsonValue) => {
  const branch = RuntimeType.isJsonObject(input) ? input.branch : undefined

  return RuntimeType.isString(branch) && branch.trim() !== '' ? { baseBranch: branch.trim() } : undefined
}

/**
 * The `branch` a writing Run is given when Kitman made it for an earlier Run in the repository, whatever its name:
 * only where this Run starts. It merges where that Run did, unless that was a Run's branch too, else as delivery says.
 */
const workBranchOf = (
  tx: Transaction,
  input: JsonValue,
  repoBindingId: string,
  delivery: { readonly base: string | undefined; readonly defaultBranch: string }
) =>
  Effect.gen(function* () {
    const given = baseBranchOf(input)?.baseBranch

    if (given === undefined || given === (delivery.base ?? delivery.defaultBranch)) return undefined

    const earlier = yield* earliestRunOn(tx, repoBindingId, given)

    if (earlier === undefined) return undefined

    const inherited =
      earlier.baseBranch === null ||
      earlier.baseBranch === delivery.defaultBranch ||
      (yield* earliestRunOn(tx, repoBindingId, earlier.baseBranch)) !== undefined
        ? undefined
        : earlier.baseBranch

    return { branch: given, target: inherited ?? delivery.base }
  })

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
          sql`${runs.inputJson}->'continuing' IS NULL`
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
