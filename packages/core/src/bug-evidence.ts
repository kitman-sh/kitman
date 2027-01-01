import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { AgentHarnessIds } from './agent-environment'
import { agentRoundName, agentRoundOf, refusedRoundOf } from './agent-round'
import { kitmanErrorClasses } from './kitman-error-classes'
import type { Run } from './loop'
import type { LoopOutline } from './loop-outline'
import { takesLentStep } from './run-outline'
import { DetectedHarnessIds } from './runner'
import { guard } from './schema'

/** ADR-0111: the only facts an agent's bug carries. */
export const BugStepKinds = ['agent', 'ask', 'call', 'waitFor', 'verify', 'command', 'none'] as const

export type BugStepKind = (typeof BugStepKinds)[number]

export const BugHarnessKinds = [...new Set([...AgentHarnessIds, ...DetectedHarnessIds]), 'none'] as const

export type BugHarnessKind = (typeof BugHarnessKinds)[number]

export const BugErrorClasses = [...kitmanErrorClasses, 'unknown'] as const

/** A released Kitman version, in full semver. */
export const KitmanVersion = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/))

/** A Run's id as Kitman creates it. */
export const BugRunId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
)

export const BugFailure = Schema.Struct({
  runId: BugRunId,
  stepKind: Schema.Literals(BugStepKinds),
  harnessKind: Schema.Literals(BugHarnessKinds),
  errorClass: Schema.Literals(BugErrorClasses)
})

export type BugFailure = (typeof BugFailure)['Type']

export const BugEvidence = Schema.Struct({
  kitmanVersion: KitmanVersion,
  failures: Schema.Array(BugFailure).check(Schema.isMinLength(1))
})

export type BugEvidence = (typeof BugEvidence)['Type']

/** Intake's check: an exact BugEvidence, refusing any field it does not declare at any level. */
export const isBugEvidence = guard(BugEvidence)

const evidenceStatuses: readonly Run['status'][] = ['failed', 'expired']

/** A journal entry whose Exit is a failure, in the order the journal recorded them. */
export type FailedJournalEntry = {
  readonly name: string
  readonly exit: Schema.Json
  /** Only lent Steps settle deferreds; an Activity can be an author's own named like a Step. */
  readonly source: 'deferred' | 'activity'
}

/** An agent Step's attempt: the deferred it resolves and the Harness its claim launched, if it was claimed. */
export type AgentAttemptLaunch = {
  readonly deferredName: string
  readonly launchedHarness?: string
}

/** What Kitman holds of a Run; free text in it is never read. */
export type RunFailureRecord = {
  readonly run: Pick<Run, 'id' | 'workspaceId' | 'status'> & { readonly teamId?: string | undefined }
  /** The outline of the Run's Loop, which tells a Step it takes from an author's Activity named like one. */
  readonly outline?: LoopOutline | undefined
  readonly failedEntries: readonly FailedJournalEntry[]
  readonly agentAttempts: readonly AgentAttemptLaunch[]
  /** The Run's `RunResult` failure code; no platform writer sets one yet. */
  readonly failureCode?: string
  /** When the Run failed, in epoch milliseconds; evidence lists its Runs' failures earliest first. */
  readonly failedAt?: number
}

const stepKindOfPrefix: ReadonlyMap<string, Exclude<BugStepKind, 'none'>> = new Map(
  Object.entries({
    agent_work: 'agent',
    sync: 'agent',
    apply: 'agent',
    ask: 'ask',
    call: 'call',
    wait_for: 'waitFor',
    verify: 'verify',
    compare: 'verify',
    surfaces: 'verify',
    changed_surfaces: 'verify',
    deleted_files: 'verify',
    capture: 'verify',
    deploy: 'verify',
    profile: 'verify',
    profile_change: 'verify',
    release_build: 'verify',
    resolve: 'verify',
    versions: 'verify',
    measure: 'verify',
    command: 'command'
  } as const)
)

/** The Step of `outline` a journal entry settled and the agent deferred it belongs to; `undefined` for any other entry. */
const stepOf = (outline: LoopOutline, { name, source }: FailedJournalEntry) => {
  const refused = refusedRoundOf(name)
  const deferredName = refused ?? name
  const round = agentRoundOf(deferredName)

  if (refused !== undefined && round === undefined) return undefined
  const launched = round === undefined ? deferredName : agentRoundName(round.step, 1)

  if (source === 'activity' && !takesLentStep(outline, launched)) return undefined
  const kind = stepKindOfPrefix.get(launched.slice(0, launched.indexOf('/')))

  return kind === undefined ? undefined : { kind, deferredName }
}

const isErrorClass = Schema.is(Schema.Literals(kitmanErrorClasses))

/** An error class the catalog no longer names, as stored or sent by an older Kitman, reads as unknown. */
export const cataloguedErrorClass = (errorClass: string): BugFailure['errorClass'] =>
  isErrorClass(errorClass) ? errorClass : 'unknown'

const isHarnessKind = Schema.is(Schema.Literals(BugHarnessKinds))

const isRunId = Schema.is(BugRunId)

/** Only the `_tag` of a failed journal Exit's error, and the error class a failed Step names, is decoded into evidence. */
const FailedReason = Schema.TaggedStruct('Fail', {
  error: Schema.Struct({ _tag: Schema.String, code: Schema.optionalKey(Schema.Unknown) })
})

const FailedExit = Schema.TaggedStruct('Failure', { cause: Schema.Array(Schema.Json) })

const failedTag = (exit: Schema.Json): string | undefined =>
  Option.match(Schema.decodeUnknownOption(FailedExit)(exit), {
    onNone: () => undefined,
    onSome: ({ cause }) =>
      cause.flatMap(reason => {
        if (!Schema.is(FailedReason)(reason)) return []
        const { _tag, code } = reason.error

        return [_tag === 'StepFailed' && isErrorClass(code) ? code : _tag]
      })[0]
  })

const failedStepOf = ({ outline = [], failedEntries }: RunFailureRecord) =>
  failedEntries
    .flatMap(entry => {
      const step = stepOf(outline, entry)

      return step === undefined ? [] : [{ ...step, exit: entry.exit }]
    })
    .at(-1)

const errorClassOf = (failed: ReturnType<typeof failedStepOf>, failureCode: string | undefined) => {
  const chosen = failed === undefined ? failureCode : failedTag(failed.exit)

  return isErrorClass(chosen) ? chosen : 'unknown'
}

/** The journal name of the Step that failed the Run, if one did. */
export const failedDeferredName = (record: RunFailureRecord) => failedStepOf(record)?.deferredName

/** The Step that failed the Run, by its name in the Loop, with its kind and error class; no step when none did. */
export const runFailureStep = (record: RunFailureRecord) => {
  const failed = failedStepOf(record)
  const name = failed?.deferredName

  return {
    ...(name === undefined ? undefined : { step: agentRoundOf(name)?.step ?? name.slice(name.indexOf('/') + 1) }),
    stepKind: failed?.kind ?? 'none',
    errorClass: errorClassOf(failed, record.failureCode)
  }
}

/** One Run's failure reduced to ADR-0111's structured facts; the newest failed Step is the one that failed the Run. */
export const bugFailure = (record: RunFailureRecord): BugFailure => {
  const { run, agentAttempts, failureCode } = record
  const failed = failedStepOf(record)

  const harness =
    failed?.kind === 'agent'
      ? agentAttempts.findLast(attempt => attempt.deferredName === failed.deferredName)?.launchedHarness
      : undefined

  return {
    runId: run.id,
    stepKind: failed?.kind ?? 'none',
    harnessKind: isHarnessKind(harness) ? harness : 'none',
    errorClass: errorClassOf(failed, failureCode)
  }
}

export type BugEvidenceRefusalReason = 'no_runs' | 'other_workspace' | 'not_visible' | 'not_failed'

export class BugEvidenceRefused extends Schema.TaggedError<BugEvidenceRefused>()('BugEvidenceRefused', {
  reason: Schema.Literals(['no_runs', 'other_workspace', 'not_visible', 'not_failed']),
  runId: Schema.optionalKey(Schema.String)
}) {
  override get message() {
    switch (this.reason) {
      case 'no_runs':
        return 'Bug evidence needs at least one Run'
      case 'other_workspace':
        return `Run ${this.runId} is not in the sender's Workspace`
      case 'not_visible':
        return `Run ${this.runId} is not one the sender can see`
      case 'not_failed':
        return `Run ${this.runId} did not end failed or expired`
    }
  }
}

export type RunFailureReader<R = never, E = never> = {
  readonly read: (runId: string) => Effect.Effect<RunFailureRecord | undefined, E, R>
  readonly canSee: (run: RunFailureRecord['run']) => Effect.Effect<boolean, E, R>
}

/** Each Run's failure, the earliest first. */
export const bugFailures = <R, E>(
  input: { readonly workspaceId: string; readonly runIds: readonly string[] },
  reader: RunFailureReader<R, E>
): Effect.Effect<readonly BugFailure[], BugEvidenceRefused | E, R> =>
  Effect.gen(function* () {
    if (input.runIds.length === 0) return yield* new BugEvidenceRefused({ reason: 'no_runs' })
    const failures: { readonly failure: BugFailure; readonly failedAt: number }[] = []

    for (const runId of new Set(input.runIds)) {
      const record = isRunId(runId) ? yield* reader.read(runId) : undefined

      if (record === undefined) return yield* new BugEvidenceRefused({ reason: 'not_visible', runId })

      if (record.run.workspaceId !== input.workspaceId)
        return yield* new BugEvidenceRefused({ reason: 'other_workspace', runId })

      if (!(yield* reader.canSee(record.run))) return yield* new BugEvidenceRefused({ reason: 'not_visible', runId })

      if (!evidenceStatuses.includes(record.run.status))
        return yield* new BugEvidenceRefused({ reason: 'not_failed', runId })
      failures.push({ failure: bugFailure(record), failedAt: record.failedAt ?? Number.POSITIVE_INFINITY })
    }

    // A stable sort: Runs failed at one time keep the order of runIds.
    return failures
      .toSorted((a, b) => (a.failedAt === b.failedAt ? 0 : a.failedAt - b.failedAt))
      .map(({ failure }) => failure)
  })

export const buildBugEvidence = <R, E>(
  input: {
    readonly kitmanVersion: typeof KitmanVersion.Type
    readonly workspaceId: string
    readonly runIds: readonly string[]
  },
  reader: RunFailureReader<R, E>
): Effect.Effect<BugEvidence, BugEvidenceRefused | E, R> =>
  Effect.map(bugFailures(input, reader), failures => ({ kitmanVersion: input.kitmanVersion, failures }))
