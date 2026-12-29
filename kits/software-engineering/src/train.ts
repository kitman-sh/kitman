import {
  branchPipeline,
  buildTrain,
  type PipelineStatus,
  rerunPipeline,
  step,
  trainBranchPrefix,
  VerifyTier,
  waitFor
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { failuresJudged, infrastructureReason, verifyPastOverload } from './runner-stopped'
import { requiredPart, Unrequired } from './unrequired'

/** The most ChangeRequests one train checks together. */
export const trainCap = 8

/** A ChangeRequest at the approved, green head it lands. */
export const Car = Schema.Struct({ changeRequestId: Schema.String, head: Schema.String })

export type Car = typeof Car.Type

/** What a Run waiting for a target's turn offers the Run holding it: the head it is ready to land. */
export const Offer = Schema.Struct({ head: Schema.String })

/** A ChangeRequest a train failed on at `head`, and the evidence, for its own Run to act on once it has the turn. */
export const EvictedCar = Schema.Struct({ ...Car.fields, why: Schema.String })

export type EvictedCar = typeof EvictedCar.Type

/** What the Run holding a target's turn hands the next with it. */
export const Baton = Schema.Struct({
  /** The ChangeRequests still to land of a train that passed, in the order it checked them. */
  riders: Schema.Array(Car),
  /** The target's head those were checked on; on any other the train says nothing about them. */
  targetHead: Schema.optionalKey(Schema.String),
  evicted: Schema.Array(EvictedCar),
  /** What failed on the train those riders passed in, though the target does not require it. */
  unrequired: Schema.optionalKey(Unrequired),
  /** The forge runs nothing on a train's branch, so building another tells nothing. */
  single: Schema.optionalKey(Schema.Boolean)
})

export type Baton = typeof Baton.Type

export const emptyBaton: Baton = { riders: [], evicted: [] }

/** The baton without its train, as once something it did not check changed the target or the line. */
export const withoutTrain = ({ evicted, single }: Baton): Baton => ({
  riders: [],
  evicted,
  ...(single === undefined ? undefined : { single })
})

/** Whether the baton says anything the next Run needs. */
export const batonSays = (baton: Baton) => baton.riders.length > 0 || baton.evicted.length > 0 || baton.single === true

export const sameCar = (left: Car, right: Car) =>
  left.changeRequestId === right.changeRequestId && left.head === right.head

const commit = /^[0-9a-f]{40}$/u

/** A train is built from commits, so only a full SHA can ride one. */
export const canRide = (car: Car) => commit.test(car.head)

/**
 * What checks a train: the forge's own pipeline on its branch, watched and never run again on a Runner, or the
 * repository's Runner checks. `checks` run on a Runner: all of them where the forge runs none, and otherwise only those
 * that read the target, less any the forge turns out to run under the same name. `tier` is the one they run in, each
 * whole when left out.
 */
export const TrainGate = Schema.Struct({
  forge: Schema.Boolean,
  checks: Schema.Array(Schema.String),
  tier: Schema.optionalKey(VerifyTier)
})

export type TrainGate = typeof TrainGate.Type

/** The gate for a train of ChangeRequests like the one `pipeline` read; none where Kitman can neither run nor watch it. */
export const trainGateOf = (pipeline: PipelineStatus): TrainGate | undefined => {
  const targetChecks = pipeline.targetChecks ?? []

  if (pipeline.runnerChecks !== undefined)
    return { forge: false, checks: [...new Set([...pipeline.runnerChecks, ...targetChecks])] }

  return pipeline.source === 'forge' && pipeline.jobs.length > 0 ? { forge: true, checks: targetChecks } : undefined
}

const FailedCheck = Schema.Struct({
  name: Schema.String,
  failedTests: Schema.Array(Schema.String),
  url: Schema.optional(Schema.String)
})

type FailedCheck = typeof FailedCheck.Type

/** Every check of the train that counts passed; `ran` names those the forge ran, `unrequired` what failed and does not count. */
export class TrainGreen extends Schema.TaggedClass<TrainGreen>()('TrainGreen', {
  ran: Schema.Array(Schema.String),
  unrequired: Schema.optional(Unrequired)
}) {}

export class TrainFailing extends Schema.TaggedClass<TrainFailing>()('TrainFailing', {
  checks: Schema.Array(FailedCheck),
  unrequired: Schema.optional(Unrequired)
}) {}

/**
 * The train could not be checked, for `reason`; `single` when no train on this target can be, and `rerunRefused` when
 * the forge did not run its failed checks again, which a person is told.
 */
export class TrainOff extends Schema.TaggedClass<TrainOff>()('TrainOff', {
  reason: Schema.String,
  single: Schema.optional(Schema.Boolean),
  rerunRefused: Schema.optional(Schema.Boolean)
}) {}

/** The checks failing on the train fail at the target's own head too, so no ChangeRequest in it is to blame. */
export class TrainTargetRed extends Schema.TaggedClass<TrainTargetRed>()('TrainTargetRed', {
  targetHead: Schema.String,
  checks: Schema.Array(Schema.String),
  readAt: Schema.optional(Schema.String)
}) {}

/** The train, or as much of it as passed, may land in order on `targetHead`; `evicted` is what broke the rest. */
export class TrainTested extends Schema.TaggedClass<TrainTested>()('TrainTested', {
  targetHead: Schema.String,
  riders: Schema.Array(Car),
  evicted: Schema.optional(EvictedCar),
  /** What failed on the riders' train though the target does not require it. */
  unrequired: Schema.optional(Unrequired)
}) {}

/** How long the forge has to start a pipeline on a train's branch before it counts as running none there. */
const pipelineStart = '5 minutes'

const pipelinePoll = '10 minutes'

/** Shorter grace once required forge checks already report success, before confirming no second workflow starts. */
const pipelineSettle = '60 seconds'

/** The reads of a train's pipeline, about six hours of them, before it lands without the train. */
const pipelineLooks = 36

/** Before any pipeline: no other build shares a train's revision, so an Event about it is news however old. */
const everSince = '1970-01-01T00:00:00.000Z'

/**
 * Watches the forge's pipeline on a train's branch at `revision`. A pass counts only once a pipeline ended there or a
 * whole poll went by, as a forge shows one workflow's checks before the next has started. After a `rerun`, so does a
 * failure, which the forge may still show from before. A failure `target` does not require counts for nothing.
 */
export const trainWatched = step('trainWatched', {
  payload: {
    branch: Schema.String,
    target: Schema.String,
    revision: Schema.String,
    rerun: Schema.optional(Schema.Boolean)
  },
  success: Schema.Union([TrainGreen, TrainFailing, TrainOff]),
  run: ({ branch, target, revision, rerun }) =>
    Effect.gen(function* () {
      let ended = false

      for (let look = 1; look <= pipelineLooks; look++) {
        const read = yield* branchPipeline(`read:${look}`, { branch, requiredBy: target })

        if (read.head !== revision) return new TrainOff({ reason: `${branch} no longer holds the train` })

        const { status, jobs } = requiredPart(read)
        const failed = jobs.filter(job => job.status === 'failed')
        const passed = jobs.filter(job => job.status === 'success')
        const unrequired = read.unrequired && { head: revision, checks: read.unrequired.checks }

        if (failed.length > 0 && (ended || rerun !== true))
          return new TrainFailing({
            checks: failed.map(job => ({ name: job.name, failedTests: [], url: job.url })),
            unrequired
          })

        if (status === 'success' && passed.length > 0 && ended)
          return new TrainGreen({ ran: passed.map(job => job.name), unrequired })

        const nothingRuns = status === 'none' || (status === 'success' && passed.length === 0)
        const since = look === 1 && rerun !== true ? everSince : read.readAt

        const timeout = nothingRuns
          ? pipelineStart
          : status === 'success' && passed.length > 0
            ? pipelineSettle
            : pipelinePoll

        const woke = yield* waitFor(`ended:${look}`, {
          event: 'branch.pipeline',
          filter: { branch, head: revision },
          timeout,
          ...(since === undefined ? undefined : { since })
        }).pipe(Effect.catchTag('WaitTimedOut', () => Effect.undefined))

        if (woke === undefined && nothingRuns)
          return new TrainOff({ reason: `The forge runs no pipeline on ${branch}`, single: true })
        ended = true
      }

      return new TrainOff({ reason: `The forge's pipeline on ${branch} did not end` })
    })
})

/** Runs `checks` on a Runner at `revision`; `TrainOff` when the Runner stopped any, as that one judged nothing. */
export const trainVerified = step('trainVerified', {
  payload: {
    revision: Schema.String,
    checks: Schema.Array(Schema.String),
    tier: Schema.optional(VerifyTier),
    again: Schema.optional(Schema.Boolean)
  },
  success: Schema.Union([TrainGreen, TrainFailing, TrainOff]),
  run: ({ revision, checks, tier, again }) =>
    Effect.gen(function* () {
      // A failure the baseline shares still fails the train; whether the target is to blame is asked at its own head.
      const result = yield* verifyPastOverload(
        'verify',
        {
          revision,
          checks,
          ...(tier === undefined ? undefined : { tier }),
          ...(again === true ? { rerunFailed: true } : undefined)
        },
        failed => failed
      )

      const failed = result.checks.filter(check => check.status === 'failed')
      const { stopped, summary } = yield* failuresJudged(result, failed)

      if (stopped.length > 0) return new TrainOff({ reason: infrastructureReason(summary) })

      if (failed.length > 0)
        return new TrainFailing({
          checks: failed.map(check => ({ name: check.name, failedTests: check.failedTests ?? [] }))
        })

      const missing = checks.filter(name => !result.checks.some(check => check.name === name))

      return missing.length > 0
        ? new TrainOff({ reason: `${missing.join(', ')} did not run on the train` })
        : new TrainGreen({ ran: [] })
    }).pipe(
      Effect.catchTag('StepFailed', error =>
        Effect.succeed(new TrainOff({ reason: `The train could not be checked on a Runner: ${error.reason}` }))
      )
    )
})

/** What a Runner said of a revision, with what the forge's checks there had failing that does not count. */
const besideForge = (outcome: TrainGreen | TrainFailing | TrainOff, unrequired: Unrequired | undefined) => {
  switch (outcome._tag) {
    case 'TrainGreen':
      return new TrainGreen({ ran: outcome.ran, unrequired })

    case 'TrainFailing':
      return new TrainFailing({ checks: outcome.checks, unrequired })

    case 'TrainOff':
      return outcome
  }
}

/** Checks a train at `revision`, the head of `branch`, once: on the forge where it runs CI, and the rest on a Runner. */
export const trainChecked = step('trainChecked', {
  payload: {
    branch: Schema.String,
    target: Schema.String,
    revision: Schema.String,
    gate: TrainGate,
    rerun: Schema.optional(Schema.Boolean)
  },
  success: Schema.Union([TrainGreen, TrainFailing, TrainOff]),
  run: ({ branch, target, revision, gate, rerun }) =>
    Effect.gen(function* () {
      if (!gate.forge) return yield* trainVerified({ revision, checks: gate.checks, tier: gate.tier, again: rerun })

      const watched = yield* trainWatched({ branch, target, revision, rerun })

      if (watched._tag !== 'TrainGreen') return watched
      const left = gate.checks.filter(name => !watched.ran.includes(name))

      return left.length === 0
        ? watched
        : besideForge(
            yield* trainVerified({ revision, checks: left, tier: gate.tier, again: rerun }),
            watched.unrequired
          )
    })
})

const namesOf = (checks: readonly FailedCheck[]) => checks.map(check => check.name)

/** Runs a failing train's failed checks once more, as a flake passes then. */
export const trainRechecked = step('trainRechecked', {
  payload: {
    branch: Schema.String,
    target: Schema.String,
    revision: Schema.String,
    gate: TrainGate,
    failing: TrainFailing
  },
  success: Schema.Union([TrainGreen, TrainFailing, TrainOff]),
  run: ({ branch, target, revision, gate, failing }) =>
    Effect.gen(function* () {
      const names = namesOf(failing.checks)

      // Only the checks that failed run again: the rest passed at this revision.
      if (!gate.forge || names.every(name => gate.checks.includes(name)))
        return besideForge(
          yield* trainVerified({ revision, checks: names, tier: gate.tier, again: true }),
          failing.unrequired
        )

      const reran = yield* rerunPipeline('rerun', { ref: branch }).pipe(
        Effect.catchTag('StepFailed', error =>
          Effect.succeed(
            new TrainOff({
              reason: `The train's failed checks could not run again: ${error.reason}`,
              rerunRefused: true
            })
          )
        )
      )

      if ('_tag' in reran) return reran

      return reran.pipelines === 0 ? failing : yield* trainChecked({ branch, target, revision, gate, rerun: true })
    })
})

/**
 * Which of a train's failing checks fail at the target's own head, `targetHead`: the forge's there, or a Runner's.
 * `TrainOff` when none is seen failing there and the Runner could not check it, so no ChangeRequest takes the blame.
 */
export const trainTargetChecked = step('trainTargetChecked', {
  payload: { target: Schema.String, targetHead: Schema.String, gate: TrainGate, failing: Schema.Array(Schema.String) },
  success: Schema.Union([
    Schema.Struct({ red: Schema.Array(Schema.String), readAt: Schema.optional(Schema.String) }),
    TrainOff
  ]),
  run: ({ target, targetHead, gate, failing }) =>
    Effect.gen(function* () {
      const read = yield* branchPipeline('target', { branch: target })

      const onForge = read.jobs.flatMap(job =>
        job.status === 'failed' && failing.includes(job.name) ? [job.name] : []
      )

      const checks = failing.filter(name => gate.checks.includes(name))

      // Whole whatever the gate's tier: nothing is affected at the target's own head.
      const onRunner =
        checks.length === 0 ? undefined : yield* trainVerified({ revision: targetHead, checks, again: true })

      if (onRunner?._tag === 'TrainOff' && onForge.length === 0) return onRunner

      return {
        red: [...onForge, ...(onRunner?._tag === 'TrainFailing' ? namesOf(onRunner.checks) : [])],
        readAt: read.readAt
      }
    })
})

/**
 * Checks the first `heads` of a failing train. What failed on a Runner runs again, alone, at the revision the train
 * already has there; the forge needs the branch to hold it, so the train is built that far again.
 */
export const prefixChecked = step('prefixChecked', {
  payload: {
    branch: Schema.String,
    target: Schema.String,
    targetHead: Schema.String,
    heads: Schema.Array(Schema.String),
    revision: Schema.String,
    gate: TrainGate,
    failing: Schema.Array(Schema.String)
  },
  success: Schema.Union([TrainGreen, TrainFailing, TrainOff]),
  run: ({ branch, target, targetHead, heads, revision, gate, failing }) =>
    Effect.gen(function* () {
      if (failing.every(name => gate.checks.includes(name)))
        return yield* trainVerified({ revision, checks: failing, tier: gate.tier })

      const built = yield* buildTrain('build', { branch, target, heads }).pipe(
        Effect.catchTag('StepFailed', error => Effect.succeed({ failed: error.reason }))
      )

      if ('failed' in built) return new TrainOff({ reason: built.failed })

      if (built.target !== targetHead || built.cars.length !== heads.length)
        return new TrainOff({ reason: `${target} moved while Conductor looked for what broke the train` })

      return yield* trainChecked({ branch, target, revision: built.revision, gate })
    })
})

const failedWords = (checks: readonly FailedCheck[]) =>
  checks
    .map(({ name, failedTests, url }) => {
      const tests = failedTests.length === 0 ? '' : `: ${failedTests.slice(0, 10).join('; ')}`

      return `- ${name}${url === undefined ? '' : ` (${url})`}${tests}`
    })
    .join('\n')

/**
 * Builds a train of `cars` on `target` and checks it once. When it fails it rules out a flake and a red target, then
 * halves the train until it finds the first ChangeRequest that breaks it: those before it passed together and may land,
 * and those after it are left for the next train.
 */
export const trainTested = step('trainTested', {
  payload: { target: Schema.String, cars: Schema.Array(Car), gate: TrainGate },
  success: Schema.Union([TrainTested, TrainTargetRed, TrainOff]),
  run: ({ target, cars: asked, gate }) =>
    Effect.gen(function* () {
      const branch = `${trainBranchPrefix}${target}`

      const built = yield* buildTrain('build', { branch, target, heads: asked.map(car => car.head) }).pipe(
        Effect.catchTag('StepFailed', error => Effect.succeed({ failed: error.reason }))
      )

      if ('failed' in built) return new TrainOff({ reason: `The train could not be built: ${built.failed}` })

      // One that conflicts with those before it stays in line, and catches up on its own once they landed.
      const cars = built.cars.flatMap(({ head, revision }) => {
        const car = asked.find(asking => asking.head === head)

        return car === undefined ? [] : [{ car, revision }]
      })

      const first = asked[0]

      if (first === undefined || cars[0] === undefined || !sameCar(cars[0].car, first) || cars.length < 2)
        return new TrainOff({ reason: 'No two of the ChangeRequests merge together' })

      const { target: targetHead, revision } = built
      const landing = (count: number) => cars.slice(0, count).map(({ car }) => car)
      const checked = yield* trainChecked({ branch, target, revision, gate })

      const again =
        checked._tag === 'TrainFailing'
          ? yield* trainRechecked({ branch, target, revision, gate, failing: checked })
          : checked

      if (again._tag === 'TrainOff') return again

      if (again._tag === 'TrainGreen')
        return new TrainTested({ targetHead, riders: landing(cars.length), unrequired: again.unrequired })

      const failing = namesOf(again.checks)
      const onTarget = yield* trainTargetChecked({ target, targetHead, gate, failing })

      if ('_tag' in onTarget) return onTarget

      if (onTarget.red.length > 0)
        return new TrainTargetRed({ targetHead, checks: onTarget.red, readAt: onTarget.readAt })

      // The first `passing` cars pass together and the first `broken` do not.
      let passing = 0
      let broken = cars.length
      let evidence = again.checks
      let unrequired: Unrequired | undefined

      while (broken - passing > 1) {
        const middle = Math.floor((passing + broken) / 2)
        const prefix = cars.slice(0, middle)

        const half = yield* prefixChecked({
          branch,
          target,
          targetHead,
          heads: prefix.map(({ car }) => car.head),
          revision: prefix.at(-1)?.revision ?? targetHead,
          gate,
          failing
        })

        if (half._tag === 'TrainOff') return half

        if (half._tag === 'TrainGreen') {
          passing = middle
          unrequired = half.unrequired
        } else {
          broken = middle
          evidence = half.checks
        }
      }

      const culprit = cars[broken - 1]

      if (culprit === undefined) return new TrainOff({ reason: 'The train is empty' })

      const before = landing(broken - 1).map(car => car.changeRequestId)

      return new TrainTested({
        targetHead,
        riders: landing(passing),
        unrequired,
        evicted: {
          ...culprit.car,
          why: [
            `Conductor took this ChangeRequest out of a train of ${cars.length} into ${target}: ${culprit.car.head} breaks these checks merged onto ${targetHead}${before.length === 0 ? '' : ` after ${before.join(', ')}`}, which pass${before.length === 0 ? 'es' : ''} without it.`,
            failedWords(evidence)
          ].join('\n\n')
        }
      })
    })
})
