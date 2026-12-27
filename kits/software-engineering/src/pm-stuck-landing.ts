import {
  type CapabilityDenied,
  type DiagnosisGrounds,
  diagnosisGrounds,
  type DuplicateStep,
  type LandingGrounds,
  landingGrounds,
  type LoopServices,
  type RecordedEvent,
  startRun,
  type StepFailed
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { pm } from './agents'
import type { PmQuestionKind } from './pm-ask'
import {
  diagnosisNeededOf,
  groundsSections,
  journal,
  listOf,
  park,
  rebuildNarrowed,
  settledStatuses,
  steerOf,
  type Stuck,
  takeOver,
  unchanged,
  withheldWhy
} from './pm-nonconvergence'
import { Reason } from './pm-reason'
import { conductorLoop, pmConductorPurpose } from './pm-stalled-work'
import { settledWords, standingOf } from './pm-standing'

const causeChars = 200

export const LandingCause = Schema.Struct({
  kind: Schema.Literals([
    'time_budget',
    'failing_check',
    'commit_sign_off',
    'merge_conflict',
    'review_findings',
    'runner_kitman',
    'red_base',
    'approval',
    'other'
  ]).annotate({ description: 'The same kind each time the same cause stops it.' }),
  words: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(causeChars)).annotate({
    description: 'What stopped it, in one sentence that names the check, key, commit or change.'
  })
})

export type LandingCause = typeof LandingCause.Type

const Steer = { steer: Schema.optional(Reason).annotate({ description: 'What the next Run must do differently.' }) }

export const LandingMove = Schema.Union([
  Schema.TaggedStruct('Again', Steer),
  Schema.TaggedStruct('FreshMerge', Steer),
  Schema.TaggedStruct('Rebuild', Steer),
  Schema.TaggedStruct('TakeOver', Steer),
  Schema.TaggedStruct('Wait', {
    on: Schema.Literals(['runner_update', 'task', 'base']),
    task: Schema.optional(Schema.String.check(Schema.isMaxLength(100))).annotate({
      description: 'With `task`, the key of the Task that fixes it.'
    })
  }),
  Schema.TaggedStruct('Park', {
    needed: Reason.annotate({ description: 'What has to change before anyone can land it.' })
  }),
  Schema.TaggedStruct('Ask', {
    because: Schema.Literals(['cannot_be_undone', 'changes_scope', 'spends_beyond']),
    decision: Reason.annotate({ description: 'The one decision that is theirs.' }),
    recommendation: Reason
  })
])

export type LandingMove = typeof LandingMove.Type

/** What the pm agent reads of a stopped landing: why it stopped, and the move that gets it on. */
export const LandingDecision = Schema.Struct({ cause: LandingCause, move: LandingMove })

export type LandingDecision = typeof LandingDecision.Type

/** A Run landing a Task's work that ended failed or partial. */
export type StuckLanding = {
  readonly missionId: string
  readonly taskId: string
  readonly runId: string
  readonly attempt: number
  /** The Run and its attempt. */
  readonly key: string
  readonly changeRequestId: string | undefined
  /** What the Run is, such as `Conductor`. */
  readonly what: string
  readonly ended: 'partial' | 'failed'
  readonly why: string
  readonly at: string
}

export type LandingQuestion = {
  readonly situation: string
  readonly kind: PmQuestionKind
  readonly recommendation?: string
}

/** How a PM asks a person about a landing. */
type Person = {
  readonly isAsked: (taskId: string) => boolean
  readonly ask: (
    landing: StuckLanding,
    question: LandingQuestion
  ) => Effect.Effect<void, CapabilityDenied | DuplicateStep | StepFailed, LoopServices>
}

/** What Kitman tells of a landing now; undefined when it refused to. */
type Facts = LandingGrounds | undefined

type Attempt = {
  readonly move: 'Again' | 'FreshMerge'
  readonly cause: LandingCause
  readonly why: string
  readonly facts: Facts
  /** What a wait saw change before it. */
  readonly since: string | undefined
  readonly idempotencyKey: string
  readonly runId: string
}

type Awaited =
  | { readonly on: 'runner_update' }
  | { readonly on: 'base' }
  | { readonly on: 'task'; readonly taskId: string; readonly named: string }

type Wait = {
  readonly landing: StuckLanding
  readonly stuck: Stuck
  readonly cause: LandingCause
  readonly awaited: Awaited
  /** As they were when it began to wait. */
  facts: LandingGrounds
  checks: number
  /** When it is checked next, in epoch ms. */
  next: number
}

/** How long a wait goes unchecked when no Event tells that its cause may be gone. */
const checkEveryMillis = 60 * 60 * 1000

const questionKinds = {
  cannot_be_undone: 'irreversible',
  changes_scope: 'mission_scope',
  spends_beyond: 'person_approval'
} as const satisfies Record<Extract<LandingMove, { _tag: 'Ask' }>['because'], PmQuestionKind>

/** Whether two reads show no change; one Kitman could not read shows none. */
const same = (before: string | undefined, now: string | undefined) =>
  before === undefined || now === undefined || before === now

const unmoved = (before: Facts, now: Facts) => same(before?.head, now?.head) && same(before?.baseHead, now?.baseHead)

const isNewer = (version: string, than: string) => version.localeCompare(than, 'en', { numeric: true }) > 0

const stuckAt = (landing: StuckLanding, key: string, why: string): Stuck => ({
  missionId: landing.missionId,
  needed: diagnosisNeededOf(landing),
  runId: landing.runId,
  key,
  at: landing.at,
  why,
  changeRequestId: landing.changeRequestId
})

const causeWords = (cause: LandingCause, why: string) => (cause.words === why ? why : `${cause.words}: ${why}`)

/** The cause of a landing no agent could read. */
const unread = (why: string, changeRequestId: string | undefined): LandingDecision => ({
  cause: { kind: 'other', words: why.length <= causeChars ? why : `${why.slice(0, causeChars - 1)}…` },
  move:
    changeRequestId === undefined
      ? {
          _tag: 'Park',
          needed: 'a person to read why, as the PM could not and it left no open ChangeRequest to try again on.'
        }
      : { _tag: 'Again' }
})

const factsOf = (name: string, { missionId, taskId, changeRequestId }: StuckLanding, blocker?: string) =>
  landingGrounds(name, {
    missionId,
    taskId,
    ...(changeRequestId === undefined ? undefined : { changeRequestId }),
    ...(blocker === undefined ? undefined : { blocker })
  }).pipe(Effect.catchTag('StepFailed', () => Effect.succeed<Facts>(undefined)))

/**
 * What Kitman records of the landing's Task before the PM acts on it, none when it refused to tell; undefined, journaled
 * `not_needed`, once the Task is closed, parked, or going on in its rebuild or take-over.
 */
const openLanding = (landing: StuckLanding, key: string) =>
  Effect.gen(function* () {
    const grounds = yield* diagnosisGrounds(`diagnosis_grounds:${key}`, landing.taskId, landing.missionId).pipe(
      Effect.catchTag('StepFailed', () => Effect.succeed<DiagnosisGrounds | undefined>(undefined))
    )

    const withheld =
      grounds === undefined ||
      grounds.task.withheld === true ||
      grounds.runs.some(run => run.id === landing.runId && run.withheld === true)

    const stuck = stuckAt(landing, key, withheld ? withheldWhy : landing.why)

    const working = [grounds?.narrowed, grounds?.takeover].find(
      run => run !== undefined && run.runId !== landing.runId && !settledStatuses.has(run.status)
    )

    const needless =
      grounds?.task.closed === true
        ? 'its Task is closed'
        : grounds?.task.parked === true
          ? 'the PM parked its Task'
          : working === undefined
            ? undefined
            : `Run ${working.runId} works on it`

    if (needless === undefined) return { stuck, grounds, withheld }

    yield* journal(stuck, 'not_needed', `Nothing to do: ${needless}: ${stuck.why}`)

    return undefined
  })

type OpenLanding = NonNullable<Effect.Success<ReturnType<typeof openLanding>>>

const attemptWords = ({ move, cause, facts, runId }: Attempt) =>
  `${move} on head ${facts?.head ?? 'unknown'} and base ${facts?.baseHead ?? 'unknown'}, for ${cause.kind}: ${cause.words} It started Run ${runId}.`

/** The builds the Task has left: one rebuild ever, then a take-over of a Task a person asked for. */
const buildLeft = (grounds: DiagnosisGrounds | undefined) =>
  grounds === undefined
    ? undefined
    : grounds.narrowed === undefined
      ? 'Rebuild'
      : grounds.task.requestedByPerson && grounds.takeover === undefined
        ? 'TakeOver'
        : undefined

const movePrompt = (landing: StuckLanding, grounds: DiagnosisGrounds, facts: Facts, attempts: readonly Attempt[]) => {
  const { what, runId, ended, why, changeRequestId } = landing
  const { task, mission } = grounds
  const left = buildLeft(grounds)

  return [
    `The landing of Task ${task.key} of the Mission ${mission.name} (${mission.id}) stopped: ${what} ${runId} ended ${ended}: ${why}. Read why, and pick the move that gets it on. You never edit code.`,
    ...groundsSections(grounds),
    '## Its landing',
    listOf(
      [
        changeRequestId === undefined ? 'It left no open ChangeRequest' : `ChangeRequest ${changeRequestId}`,
        `Head: ${facts?.head ?? 'unknown'}`,
        `Head of its base branch: ${facts?.baseHead ?? 'unknown'}`,
        `Oldest Kitman version of the Runners online: ${facts?.runnerVersion ?? 'unknown'}`
      ],
      ''
    ),
    '## What you tried on it',
    listOf(attempts.map(attemptWords), '- nothing yet'),
    `Read with the Kitman MCP the journal, summary and failed checks of Run ${runId} and its Child Runs.`,
    '## Decide',
    [
      'Name the cause, then the first of these moves that can remove it:',
      ...(changeRequestId === undefined
        ? []
        : [
            '- Again: a new Conductor on its ChangeRequest. Steer it to the smallest fix, such as only signing off one commit or pushing after each fixed job.',
            '- FreshMerge: a new Conductor that first merges the base branch in, when that is behind or was settled another way since. Steer it to which side holds.'
          ]),
      ...(left === 'Rebuild'
        ? ['- Rebuild: one new Build of the whole Task, ever, when what is on its branch no longer fits its base.']
        : []),
      ...(left === 'TakeOver'
        ? ['- TakeOver: build it yourself as your Child Run, once, now that its rebuild did not land.']
        : []),
      '- Wait: its cause is outside its own code, and it is tried again once that is gone. On runner_update, when the Kitman of its Runner is too old, as for a kitman.config.ts key it does not know; on task, when another Task fixes it; on base, when its base branch must move first.',
      '- Park: none of these can remove the cause; say what is needed.',
      '- Ask: only when the next move cannot be undone, as a merge you may not make, changes the scope the Task or Mission agreed, or spends beyond what you may. Never ask how to go on.',
      'You may not repeat a move for the same cause on the same head and base: Kitman parks the Task instead. A head that moved only by a merge of its base is no progress on the cause, so pick another move then.',
      'Follow the standing orders in your brief over these defaults.'
    ].join('\n')
  ].join('\n\n')
}

/**
 * A PM's hold on the landings of one Mission that stopped. It reads why each stopped and takes the next move itself,
 * journaling it with its cause, and asks a person only what is theirs to decide or when Kitman refuses to park the Task.
 * It tries no cause again on an unchanged head and base, and a landing that waits only once its cause is gone.
 */
export const stuckLandings = (person: Person) => {
  const attempts = new Map<string, Attempt[]>()
  const waits = new Map<string, Wait>()

  const triedOn = (taskId: string) => attempts.get(taskId) ?? []

  const parkOrAsk = (landing: StuckLanding, stuck: Stuck, cause: LandingCause, needed: string) =>
    Effect.gen(function* () {
      const refused = yield* park(
        stuck,
        `Its landing stopped. Needed: ${needed} Cause: ${causeWords(cause, stuck.why)}`
      )

      if (refused === undefined) return

      yield* person.ask(
        { ...landing, why: stuck.why },
        {
          kind: 'person_approval',
          situation: `${cause.words} The PM has no move left, and Kitman refused to park its Task: ${refused.reason}`
        }
      )
    })

  /** Builds the Task anew: its one rebuild, else its take-over, else parks it. */
  const buildAnew = (
    landing: StuckLanding,
    { stuck, grounds }: OpenLanding,
    cause: LandingCause,
    steer: string | undefined
  ) => {
    const stopped = `Its landing stopped: ${causeWords(cause, stuck.why)}`
    const told = steer === undefined ? stopped : `${stopped}\n\n${steer}`
    const left = buildLeft(grounds)

    if (grounds === undefined || left === undefined)
      return parkOrAsk(landing, stuck, cause, 'a person to say how to build it, as the PM has no Build of it left.')

    return left === 'Rebuild'
      ? Effect.asVoid(rebuildNarrowed(stuck, { _tag: 'Narrow', narrowing: unchanged(grounds, told) }))
      : Effect.asVoid(
          takeOver(stuck, {
            _tag: 'TakeOver',
            steer: steerOf(told),
            because: `a person asked for it, and its rebuild did not land: ${causeWords(cause, stuck.why)}`
          })
        )
  }

  /** Starts a Conductor on its ChangeRequest, unless one was for the same cause on the same head and base. */
  const tryAgain = (
    landing: StuckLanding,
    open: OpenLanding,
    cause: LandingCause,
    attempt: Pick<Attempt, 'move' | 'facts' | 'since'> & { readonly steer?: string | undefined }
  ) =>
    Effect.gen(function* () {
      const { taskId, changeRequestId, what } = landing
      const { stuck } = open
      const { move, facts, since } = attempt

      if (changeRequestId === undefined) return yield* buildAnew(landing, open, cause, attempt.steer)

      const earlier = triedOn(taskId).find(
        tried =>
          tried.move === move &&
          tried.since === since &&
          unmoved(tried.facts, facts) &&
          (tried.cause.kind === cause.kind || tried.why === landing.why)
      )

      const idempotencyKey =
        earlier?.idempotencyKey ??
        [
          'pm-landing',
          move,
          taskId,
          cause.kind,
          ...[facts?.head, facts?.baseHead].map(revision => revision?.slice(0, 12) ?? ''),
          since?.slice(0, 80) ?? ''
        ].join(':')

      const steer = steerOf(attempt.steer)

      const started = yield* startRun(
        `conductor:${stuck.key}`,
        conductorLoop,
        { changeRequestId, taskId, ...(move === 'FreshMerge' ? { level: true } : undefined) },
        { purpose: pmConductorPurpose, idempotencyKey, taskId, ...(steer === undefined ? undefined : { steer }) }
      ).pipe(
        Effect.map(({ runId, status }) => ({ runId, status })),
        Effect.catchTag('StepFailed', ({ code, reason }) => Effect.succeed({ refused: reason, code }))
      )

      if ('refused' in started)
        return started.code === 'task_run_unsettled'
          ? yield* journal(stuck, 'not_needed', `Conductor not started: ${started.refused}`)
          : yield* parkOrAsk(landing, stuck, cause, `Kitman to take a Conductor it refused: ${started.refused}.`)

      if (settledStatuses.has(started.status))
        return yield* parkOrAsk(
          landing,
          stuck,
          cause,
          `a change to its head, its base or its cause, as Conductor ${started.runId} tried the same.`
        )

      if (earlier !== undefined)
        return yield* journal(
          stuck,
          'not_needed',
          `Nothing to do: Conductor ${started.runId} works on it: ${stuck.why}`
        )

      attempts.set(taskId, [
        ...triedOn(taskId),
        { move, cause, why: landing.why, facts, since, idempotencyKey, runId: started.runId }
      ])

      yield* journal(
        stuck,
        'conductor_started',
        [
          `Started Conductor ${started.runId} on ChangeRequest ${changeRequestId}`,
          move === 'FreshMerge' ? ' from a fresh merge of its base branch' : '',
          since === undefined ? '' : `, as ${since}`,
          ` after the ${what} ended ${landing.ended}: ${causeWords(cause, stuck.why)}`
        ].join('')
      )
    })

  const awaitedWords = (awaited: Awaited, facts: LandingGrounds) => {
    switch (awaited.on) {
      case 'runner_update':
        return `a Runner on a Kitman newer than ${facts.runnerVersion ?? 'the one that ran it'}`
      case 'base':
        return `its base branch to move on from ${facts.baseHead ?? 'its head'}`
      case 'task':
        return `Task ${awaited.named} to be Done`
    }
  }

  /** What changed once the awaited came true; undefined until then. */
  const goneSince = ({ awaited, facts: before }: Wait, now: LandingGrounds) => {
    switch (awaited.on) {
      case 'runner_update':
        return before.runnerVersion !== undefined &&
          now.runnerVersion !== undefined &&
          isNewer(now.runnerVersion, before.runnerVersion)
          ? `its Runners run Kitman ${now.runnerVersion}`
          : undefined
      case 'base':
        return same(before.baseHead, now.baseHead) ? undefined : `its base branch moved to ${now.baseHead}`
      case 'task':
        return now.blocker?.done === true ? `Task ${awaited.named} is Done` : undefined
    }
  }

  const waitFor = (
    landing: StuckLanding,
    open: OpenLanding,
    cause: LandingCause,
    facts: Facts,
    move: Omit<Extract<LandingMove, { _tag: 'Wait' }>, '_tag'>
  ) =>
    Effect.gen(function* () {
      const { stuck } = open
      const parked = (needed: string) => parkOrAsk(landing, stuck, cause, needed)

      const begin = (awaited: Awaited, read: LandingGrounds) => {
        waits.set(landing.taskId, {
          landing,
          stuck,
          cause,
          awaited,
          facts: read,
          checks: 0,
          next: Date.parse(read.readAt) + checkEveryMillis
        })

        return journal(stuck, 'waiting', `Waits for ${awaitedWords(awaited, read)}: ${causeWords(cause, stuck.why)}`)
      }

      if (move.on !== 'task') {
        if (facts === undefined)
          return yield* parked(
            move.on === 'base' ? 'its base branch to move.' : 'a Runner on a newer Kitman, which the PM cannot see.'
          )

        return yield* begin({ on: move.on }, facts)
      }

      const named = move.task ?? ''
      const read = named === '' ? undefined : yield* factsOf(`landing_blocker:${stuck.key}`, landing, named)
      const blocker = read?.blocker

      if (read === undefined || blocker === undefined)
        return yield* parked(`${named === '' ? 'the Task that fixes it' : `Task ${named}`}, which the PM cannot read.`)

      if (blocker.done)
        return yield* tryAgain(landing, open, cause, { move: 'Again', facts, since: `Task ${named} is Done` })

      if (blocker.closed) return yield* parked(`another fix, as Task ${named} was canceled.`)

      yield* begin({ on: 'task', taskId: blocker.taskId, named }, read)
    })

  const carryOut = (landing: StuckLanding, open: OpenLanding, facts: Facts, { cause, move }: LandingDecision) => {
    const { stuck } = open

    // Every attempt meets the same Kitman until its Runner is updated.
    if (cause.kind === 'runner_kitman' && move._tag !== 'Wait' && move._tag !== 'Park' && move._tag !== 'Ask')
      return waitFor(landing, open, cause, facts, { on: 'runner_update' })

    switch (move._tag) {
      case 'Again':
      case 'FreshMerge':
        return tryAgain(landing, open, cause, { move: move._tag, facts, since: undefined, steer: move.steer })
      case 'Rebuild':
      case 'TakeOver':
        return buildAnew(landing, open, cause, move.steer)
      case 'Wait':
        return waitFor(landing, open, cause, facts, move)
      case 'Park':
        return parkOrAsk(landing, stuck, cause, move.needed)
      case 'Ask':
        return Effect.asVoid(
          person.ask(landing, {
            kind: questionKinds[move.because],
            situation: `${cause.words} ${move.decision}`,
            recommendation: move.recommendation
          })
        )
    }
  }

  /**
   * Takes the next move on a landing that stopped, once per Task: `later` is a Run of its Task that stopped after it and
   * was read with it. Succeeds with false when the Loop version before read the Run, so its Steps are taken again.
   */
  const follow = (landing: StuckLanding, later: string | undefined) =>
    Effect.gen(function* () {
      const { taskId, runId, attempt, at, missionId, ended } = landing
      const key = `landing:${ended}:${landing.key}`

      const notNeeded = (reason: string) =>
        journal(stuckAt(landing, key, landing.why), 'not_needed', `Nothing to do: ${reason}: ${landing.why}`)

      const standing = yield* standingOf(`landing_standing:${key}`, { runId, attempt, failedAt: at, missionId })

      if (!standing.needed) {
        if (standing.why === 'before_version') return false

        if (standing.why === 'superseded') {
          const step = `${ended}:${landing.key}`

          const dealtWith = yield* standingOf(`landing_dealt_with:${key}`, {
            runId,
            attempt,
            failedAt: at,
            missionId,
            askedAs: `ask_${step}`,
            actedAs: [`asked_${step}`, `conductor_started:${landing.key}`]
          })

          if (dealtWith.needed) return false
        }

        yield* notNeeded(settledWords(standing) ?? 'it needs nothing')

        return true
      }

      if (later !== undefined) {
        yield* notNeeded(`Run ${later} stopped on its Task after it, and is followed for both`)

        return true
      }

      if (person.isAsked(taskId)) {
        yield* notNeeded('a Question about its Task is open')

        return true
      }

      const facts = yield* factsOf(`landing_grounds:${key}`, landing)
      const waiting = waits.get(taskId)

      if (waiting !== undefined && unmoved(waiting.facts, facts)) {
        yield* notNeeded(`its Task waits for ${awaitedWords(waiting.awaited, waiting.facts)}`)

        return true
      }

      waits.delete(taskId)

      const open = yield* openLanding(landing, key)

      if (open === undefined) return true

      const { stuck, grounds, withheld } = open

      const decision =
        withheld || grounds === undefined
          ? unread(stuck.why, landing.changeRequestId)
          : yield* pm(`landing_move:${key}`, {
              prompt: movePrompt(landing, grounds, facts, triedOn(taskId)),
              output: LandingDecision
            }).pipe(
              Effect.catchTags({
                StepFailed: () => Effect.succeed(unread(stuck.why, landing.changeRequestId)),
                OutputInvalid: () => Effect.succeed(unread(stuck.why, landing.changeRequestId))
              })
            )

      yield* carryOut(landing, open, facts, decision)

      return true
    })

  const check = (wait: Wait) =>
    Effect.gen(function* () {
      const { landing, cause, awaited } = wait
      const { taskId, runId, attempt, at, missionId } = landing

      wait.checks += 1

      const key = `${wait.stuck.key}:${wait.checks}`
      const standing = yield* standingOf(`landing_standing:${key}`, { runId, attempt, failedAt: at, missionId })

      // A wait outlives the Loop version it began on.
      if (!standing.needed && standing.why !== 'before_version') {
        waits.delete(taskId)

        return yield* journal(
          { ...wait.stuck, key },
          'not_needed',
          `Waits no longer: ${settledWords(standing)}: ${cause.words}`
        )
      }

      const now = yield* factsOf(`landing_wait:${key}`, landing, awaited.on === 'task' ? awaited.taskId : undefined)

      if (now === undefined) {
        wait.next += checkEveryMillis

        return
      }

      wait.next = Date.parse(now.readAt) + checkEveryMillis

      const since = goneSince(wait, now)
      const canceled = now.blocker?.closed === true && !now.blocker.done

      if (since === undefined && !canceled) {
        // The first version or base it could read is the one it waits to change.
        wait.facts = { ...now, ...wait.facts }

        return
      }

      waits.delete(taskId)

      const open = yield* openLanding(landing, key)

      if (open === undefined) return

      return since === undefined
        ? yield* parkOrAsk(landing, open.stuck, cause, 'another fix, as the Task it waited for was canceled.')
        : yield* tryAgain(landing, open, cause, { move: 'Again', facts: now, since })
    })

  /** When, as an ISO time, a wait is checked next, so a wait on Events ends to check it. */
  const due = () =>
    waits.size === 0 ? undefined : new Date(Math.min(...[...waits.values()].map(({ next }) => next))).toISOString()

  /** Checks each wait due by `now`, an ISO time. */
  const checkDue = (now: string) =>
    Effect.gen(function* () {
      for (const wait of waits.values()) if (wait.next <= Date.parse(now)) yield* check(wait)
    })

  /** Checks the waits a `task.state_changed` may end: those for its Task, and that Task's own. */
  const taskMoved = ({ data }: RecordedEvent) =>
    Effect.gen(function* () {
      for (const wait of waits.values())
        if (data.taskId === wait.landing.taskId || (wait.awaited.on === 'task' && data.taskId === wait.awaited.taskId))
          yield* check(wait)
    })

  return { follow, due, checkDue, taskMoved }
}
