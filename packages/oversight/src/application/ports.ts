import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import type { Alignment } from '../domain/alignment'
import type { AgentRouting } from '../domain/correction'
import type { DriftReport, Evidence } from '../domain/drift'
import type { Intent, LoopIntent } from '../domain/intent'
import type { JsonSchema, JudgementReading } from '../domain/judgement'
import type { IntentChanged, JudgeUnlaunchable, RunNotFound } from './errors'

/** What Oversight knows about a Run, read through Orchestration. */
export type RunFact = {
  readonly id: string
  readonly workspaceId: string
  readonly teamId?: string
  /** The Run's Team shows to its members alone. */
  readonly privateTeam?: boolean
  readonly repoBindingId?: string
  readonly loop: string
  readonly taskId?: string
  readonly parentRunId?: string
  readonly deliveryOwnerUserId?: string
  /** Completed, failed, stopped or expired. */
  readonly settled: boolean
  readonly completed: boolean
  readonly closed: boolean
  /** How the Run's agent StepAttempts are routed. */
  readonly routing: AgentRouting
  /** The out-of-scope list of the plan the Run's Task came from. */
  readonly planOutOfScope: readonly string[]
  /** What the Run was launched or called with. */
  readonly input?: unknown
  /** A completed Run's own Output. */
  readonly output?: unknown
  /** The criteria its own review recorded judging on the head the Run delivered; only for a Loop that declares `reviewsScope`. */
  readonly reviewedCriteria?: readonly string[]
  /** What the Run's stored Loop manifest declares; absent for a Kit built before Loops declared one. */
  readonly intent?: LoopIntent
  /** The Task as its ContextPack reads it. */
  readonly task?: {
    readonly title: string
    readonly description?: string
    readonly acceptanceCriteria: readonly string[]
    readonly promise?: string
    readonly outOfScope?: readonly string[]
  }
}

export class RunFacts extends Context.Service<
  RunFacts,
  {
    readonly run: (runId: string) => Effect.Effect<RunFact, RunNotFound | Error>
    /** The top-level Runs on the Task that have not settled, by id. */
    readonly goingOnTask: (taskId: string) => Effect.Effect<readonly string[], Error>
  }
>()('oversight/RunFacts') {}

export type IntentAuthor = { readonly actorType: string; readonly actorId: string }

export type IntentRecord = {
  readonly runId: string
  readonly intent: Intent
  readonly change: string
  readonly author: IntentAuthor
  readonly at: Date
}

export class IntentStore extends Context.Service<
  IntentStore,
  {
    readonly latest: (runId: string) => Effect.Effect<IntentRecord | undefined, Error>
    /** Oldest first. */
    readonly history: (runId: string) => Effect.Effect<readonly IntentRecord[], Error>
    /** Fails when the version is already taken: someone amended the Intent first. */
    readonly append: (record: IntentRecord) => Effect.Effect<void, IntentChanged | Error>
    /** Holds the Run's Intent until the transaction ends, so no other writer appends meanwhile. */
    readonly lock: (runId: string) => Effect.Effect<void, Error>
    /**
     * In one transaction, under the Run's Intent lock: hands `next` the latest version and appends what it returns,
     * if anything. On a transaction the lock is held until it ends.
     */
    readonly appendNext: <E, R>(
      runId: string,
      next: (latest: IntentRecord | undefined) => Effect.Effect<IntentRecord | undefined, E, R>
    ) => Effect.Effect<IntentRecord | undefined, E | Error, R>
  }
>()('oversight/IntentStore') {}

/** A constraint every Run on a repository starts with, as a person spelled it. */
export type StandingConstraint = {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string | null
  readonly repoBindingId: string
  readonly text: string
  readonly addedByUserId: string
  readonly createdAt: Date
}

export class StandingConstraintStore extends Context.Service<
  StandingConstraintStore,
  {
    readonly list: (repoBindingId: string) => Effect.Effect<readonly StandingConstraint[], Error>
    /** Adding the same text again keeps the one already there. */
    readonly add: (constraint: Omit<StandingConstraint, 'id' | 'createdAt'>) => Effect.Effect<StandingConstraint, Error>
    /** False when the repository has no such constraint. */
    readonly remove: (repoBindingId: string, id: string) => Effect.Effect<boolean, Error>
  }
>()('oversight/StandingConstraintStore') {}

/** An agent Step's accepted Output or a command's push, with its evidence, or why its rules went unchecked. */
export type Boundary = {
  readonly runId: string
  readonly stepAttemptId: string
  readonly stepKey: string
  readonly intentVersion?: number
  readonly evidence?: Evidence
  readonly uncheckedReason?: string
  readonly at: Date
}

export class DriftStore extends Context.Service<
  DriftStore,
  {
    /** False when the StepAttempt's or command's boundary is already recorded. */
    readonly recordBoundary: (boundary: Boundary) => Effect.Effect<boolean, Error>
    /** Oldest first. */
    readonly boundaries: (runId: string) => Effect.Effect<readonly Boundary[], Error>
    /** Oldest first. */
    readonly reports: (runId: string) => Effect.Effect<readonly DriftReport[], Error>
    /** Writes the report as it now stands, appending the resolutions not yet stored. */
    readonly save: (runId: string, report: DriftReport) => Effect.Effect<void, Error>
  }
>()('oversight/DriftStore') {}

export type JudgementStatus = 'queued' | 'running' | 'judged' | 'skipped'

export type JudgementRecord = {
  readonly id: string
  readonly runId: string
  readonly final: boolean
  readonly status: JudgementStatus
  readonly stepAttemptId?: string
  /** The boundary whose evidence the judge was shown. */
  readonly boundaryStepAttemptId?: string
  readonly intentVersion?: number
  readonly reading?: JudgementReading
  readonly skipReason?: string
  readonly createdAt: Date
  readonly settledAt?: Date
}

export class JudgementStore extends Context.Service<
  JudgementStore,
  {
    /** Oldest first. */
    readonly list: (runId: string) => Effect.Effect<readonly JudgementRecord[], Error>
    /** Undefined when the Run already has a Judgement of that status: one runs and one waits at most. */
    readonly insert: (
      judgement: Pick<JudgementRecord, 'runId' | 'final' | 'status' | 'createdAt'>
    ) => Effect.Effect<JudgementRecord | undefined, Error>
    readonly save: (judgement: JudgementRecord) => Effect.Effect<void, Error>
    readonly saveAlignment: (runId: string, alignment: Alignment) => Effect.Effect<void, Error>
  }
>()('oversight/JudgementStore') {}

/** A Run's `judge` Agent routed once, so one start checks and launches the same choices. */
export interface JudgeRoute {
  /** Whether a Runner online now could take the judge on one of its choices. */
  readonly eligibleRunnerOnline: Effect.Effect<boolean, Error>
  readonly launch: (input: {
    readonly judgementId: string
    readonly instruction: string
    readonly untrustedEvidence: string
    readonly outputSchema: JsonSchema
  }) => Effect.Effect<{ readonly stepAttemptId: string }, Error>
}

/** Runs Judgements as StepAttempts of the shipped `judge` Agent on the Workspace's Runners. */
export class JudgeLauncher extends Context.Service<
  JudgeLauncher,
  {
    /** Fails with JudgeUnlaunchable when no Harness the judge Agent's routing chose can run a Judgement. */
    readonly route: (runId: string) => Effect.Effect<JudgeRoute, JudgeUnlaunchable | Error>
    /** Withdraws a Judgement's StepAttempt unless a Runner holds it; false when one does. */
    readonly withdraw: (stepAttemptId: string, reason: string) => Effect.Effect<boolean, Error>
  }
>()('oversight/JudgeLauncher') {}

/** Tells a Run's Delivery Owner, once per cause. */
export class OwnerNotifications extends Context.Service<
  OwnerNotifications,
  {
    /** `shown` is the cause as the owner reads it, when the cause is an id. */
    readonly driftUnresolved: (input: {
      readonly runId: string
      readonly cause: string
      readonly shown?: string
    }) => Effect.Effect<void, Error>
  }
>()('oversight/OwnerNotifications') {}

/** The Run's existing steering, as Kitman's oversight Actor: into a live Session, or queued for the next agent Step. */
export class RunSteering extends Context.Service<
  RunSteering,
  {
    /** False when the Run cannot be steered now. A replay with the same key steers once. */
    readonly steer: (input: {
      readonly runId: string
      readonly text: string
      readonly idempotencyKey: string
    }) => Effect.Effect<boolean, Error>
  }
>()('oversight/RunSteering') {}
