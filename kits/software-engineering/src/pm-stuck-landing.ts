import {
  type CapabilityDenied,
  type DiagnosisGrounds,
  diagnosisGrounds,
  type DuplicateStep,
  type LandingGrounds,
  landingGrounds,
  type LoopServices,
  narrowTask,
  type QuestionSettled,
  type RecordedEvent,
  startRun,
  type StepFailed
} from '@kitman-sh/sdk/loop'
import type { PmCause, PmRunEnding } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { pm } from './agents'
import { clipDecisionText, decisionTable, maxDecisionActionLength } from './decision-table'
import { action } from './pm-action'
import { pmAsk, type PmQuestionKind } from './pm-ask'
import {
  diagnosisNeededOf,
  groundsSections,
  journal,
  leave,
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
import { clipped, Reason } from './pm-reason'
import { conductorLoop, pmConductorPurpose } from './pm-stalled-work'
import { settledCause, standingOf } from './pm-standing'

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

/** What the PM does once a person agrees to its Question. */
const AgreedMove = Schema.Union([
  Schema.TaggedStruct('Merge', {}),
  Schema.TaggedStruct('DropCriteria', {
    criteria: Schema.Array(Schema.String).check(Schema.isMinLength(1)).annotate({
      description: 'The acceptance criteria the Task no longer has to meet, word for word.'
    }),
    ...Steer
  }),
  Schema.TaggedStruct('GoOn', Steer)
])

export const LandingMove = Schema.Union([
  Schema.TaggedStruct('Again', Steer),
  Schema.TaggedStruct('FreshMerge', Steer),
  Schema.TaggedStruct('Rebuild', Steer),
  Schema.TaggedStruct('TakeOver', Steer),
  Schema.TaggedStruct('Wait', {
    on: Schema.Literals(['runner_update', 'task', 'base']),
    task: Schema.optional(Schema.String.check(Schema.isMaxLength(100))).annotate({
      description: 'With `task`, the key of the Task that fixes it.'
    }),
    version: Schema.optional(Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/))).annotate({
      description:
        'With `runner_update`, the first Kitman version without the cause, such as 0.188.0, when you can tell.'
    })
  }),
  Schema.TaggedStruct('Park', {
    needed: Reason.annotate({ description: 'What has to change before anyone can land it.' })
  }),
  Schema.TaggedStruct('Ask', {
    because: Schema.Literals(['cannot_be_undone', 'changes_scope', 'spends_beyond']),
    decision: Reason.annotate({ description: 'The one decision that is theirs, which they agree to or not.' }),
    agreed: AgreedMove,
    recommendation: Schema.Literals(['agree', 'park']),
    reason: Reason.annotate({ description: 'Why you recommend it.' })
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
  readonly ended: PmRunEnding
  readonly why: string
  readonly at: string
}

/** How a PM asks a person how a landing goes on when it has no move left. */
type Person = {
  /** Whether a Question about the Task is open. */
  readonly isAsked: (taskId: string) => boolean
  readonly ask: (
    landing: StuckLanding,
    situation: string,
    refused: StepFailed
  ) => Effect.Effect<void, CapabilityDenied | DuplicateStep | StepFailed, LoopServices>
}

/** What Kitman tells of a landing now; undefined when it refused to. */
type Facts = LandingGrounds | undefined

type Attempt = {
  /** `FreshMerge` only when its base had something to merge in, as it is `Again` otherwise. */
  readonly counted: 'Again' | 'FreshMerge'
  readonly cause: LandingCause
  readonly why: string
  readonly facts: Facts
  /** What changed before it besides its head and base. */
  readonly since: string | undefined
  /** What a person agreed to before it. */
  readonly agreed: AskMove['agreed']['_tag'] | undefined
  readonly idempotencyKey: string
  readonly runId: string
}

type NextAttempt = {
  readonly move: 'Again' | 'FreshMerge'
  readonly facts: Facts
  readonly since: string | undefined
  readonly steer?: string | undefined
  /** A person agreed to merge it at this head. */
  readonly merge?: { readonly head: string }
  readonly agreed?: AskMove['agreed']['_tag']
}

type Awaited =
  /** Every Runner online has `version`, or, when that is not known, one newer than any had. */
  | { readonly on: 'runner_update'; readonly version: string; readonly known: boolean }
  | { readonly on: 'base'; readonly from: string }
  | { readonly on: 'task'; readonly taskId: string; readonly named: string }

type Wait = {
  readonly landing: StuckLanding
  readonly stuck: Stuck
  readonly cause: LandingCause
  readonly awaited: Awaited
  /** As they were when it began to wait. */
  readonly facts: LandingGrounds
  checks: number
  /** When it is checked next, in epoch ms. */
  next: number
}

type AskMove = Extract<LandingMove, { _tag: 'Ask' }>

/** What a person agrees to: a merge is of the ChangeRequest and head they were shown, whatever stops or is pushed later. */
type Agreed =
  | { readonly _tag: 'Merge'; readonly changeRequestId: string; readonly head: string }
  | Exclude<AskMove['agreed'], { _tag: 'Merge' }>

/** A Question whose answer the PM carries out. */
type Agreement = {
  readonly landing: StuckLanding
  readonly cause: LandingCause
  readonly move: AskMove
  readonly agreed: Agreed
}

/** How long a wait goes unchecked when no Event tells that its cause may be gone. */
const checkEveryMillis = 60 * 60 * 1000

/** How long it waits before a person has to look why nothing changed. */
const waitLimitMillis = 7 * 24 * checkEveryMillis

const questionKinds = {
  cannot_be_undone: 'irreversible',
  changes_scope: 'mission_scope',
  spends_beyond: 'person_approval'
} as const satisfies Record<AskMove['because'], PmQuestionKind>

const agreeOptions = {
  Merge: {
    id: 'merge',
    label: 'Merge it',
    consequence: 'Conductor merges it once it is approved, green and mergeable.'
  },
  DropCriteria: {
    id: 'drop_criteria',
    label: 'Drop the criteria',
    action: 'Drop criteria',
    consequence: 'The Task no longer has to meet them, and its landing goes on.'
  },
  GoOn: {
    id: 'go_on',
    label: 'Go ahead',
    action: 'Go ahead',
    consequence: 'The PM goes on with its landing as it says here.'
  }
} as const

const parkOption = {
  id: 'park',
  label: 'Park it',
  action: 'Park Task',
  consequence: 'Moves its Task to Backlog with a note that says what is needed.'
} as const

/** Whether two reads show no change; one Kitman could not read shows none. */
const same = (before: string | undefined, now: string | undefined) =>
  before === undefined || now === undefined || before === now

const unmoved = (before: Facts, now: Facts) => same(before?.head, now?.head) && same(before?.baseHead, now?.baseHead)

/** A version's numbers, a release candidate's before its release; undefined for one that is no semver. */
const versionParts = (version: string) => {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)(-(?!\d+-g))?/u.exec(version)

  return parts === null ? undefined : [...parts.slice(1, 4).map(Number), parts[4] === undefined ? 1 : 0]
}

/** How far `version` is past `than`: positive when newer, 0 when level; undefined when it cannot tell. */
const versionOrder = (version: string, than: string) => {
  const [a, b] = [versionParts(version), versionParts(than)]

  if (a === undefined || b === undefined) return undefined

  return a.map((part, index) => part - (b[index] ?? 0)).find(difference => difference !== 0) ?? 0
}

/** What changed once the awaited came true; undefined until then. */
const goneSince = (awaited: Awaited, now: LandingGrounds) => {
  switch (awaited.on) {
    case 'runner_update': {
      const oldest = now.runnerVersions?.oldest
      const order = oldest === undefined ? undefined : versionOrder(oldest, awaited.version)

      return order !== undefined && (awaited.known ? order >= 0 : order > 0)
        ? `its Runners run Kitman ${oldest}`
        : undefined
    }

    case 'base':
      return same(awaited.from, now.baseHead) ? undefined : `its base branch moved to ${now.baseHead}`
    case 'task':
      return now.blocker?.done === true ? `Task ${awaited.named} is Done` : undefined
  }
}

const awaitedWords = (awaited: Awaited) => {
  switch (awaited.on) {
    case 'runner_update':
      return `its Runners to run ${awaited.known ? `Kitman ${awaited.version} or newer` : `a Kitman newer than ${awaited.version}`}`
    case 'base':
      return `its base branch to move on from ${awaited.from}`
    case 'task':
      return `Task ${awaited.named} to be Done`
  }
}

/** What the Task keeps when `criteria` are dropped; undefined unless it lists them all and keeps one. */
const keptWithout = (grounds: DiagnosisGrounds, criteria: readonly string[]) => {
  const { keep: listed } = unchanged(grounds, '')
  const dropped = criteria.map(criterion => criterion.trim())
  const keep = listed.filter(criterion => !dropped.includes(criterion))

  return keep.length > 0 && dropped.every(criterion => listed.includes(criterion)) ? { keep, dropped } : undefined
}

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

    const needlessCause: PmCause | undefined =
      grounds?.task.closed === true
        ? { kind: 'task-closed' }
        : grounds?.task.parked === true
          ? { kind: 'task-parked' }
          : working === undefined
            ? undefined
            : { kind: 'superseded', byRunId: working.runId }

    if (needlessCause === undefined) return { stuck, grounds, withheld }

    yield* leave(stuck, needlessCause, stuck.why)

    return undefined
  })

type OpenLanding = NonNullable<Effect.Success<ReturnType<typeof openLanding>>>

const attemptWords = ({ counted, cause, facts, since, runId }: Attempt) =>
  `${counted} on head ${facts?.head ?? 'unknown'} and base ${facts?.baseHead ?? 'unknown'}, ${since === undefined ? '' : `as ${since}, `}for ${cause.kind}: ${cause.words} It started Run ${runId}.`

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
    `The landing of Task ${task.key} of the Mission ${mission.name} (${mission.id}) stopped: ${what} ${runId} ended ${ended.kind}: ${why}. Read why, and pick the move that gets it on. You never edit code.`,
    ...groundsSections(grounds),
    '## Its landing',
    listOf(
      [
        changeRequestId === undefined ? 'It left no open ChangeRequest' : `ChangeRequest ${changeRequestId}`,
        `Head: ${facts?.head ?? 'unknown'}`,
        `Head of its base branch: ${facts?.baseHead ?? 'unknown'}`,
        `Behind its base branch: ${facts?.behind === undefined ? 'unknown' : facts.behind ? 'yes' : 'no'}`,
        `Kitman versions of the Runners online: ${facts?.runnerVersions === undefined ? 'unknown' : `${facts.runnerVersions.oldest} to ${facts.runnerVersions.newest}`}`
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
            ...(facts?.behind === false
              ? []
              : [
                  '- FreshMerge: a new Conductor that merges the base branch in before anything else, when its branch is behind or was settled another way since. Steer it to which side holds.'
                ])
          ]),
      ...(left === 'Rebuild'
        ? ['- Rebuild: one new Build of the whole Task, ever, when what is on its branch no longer fits its base.']
        : []),
      ...(left === 'TakeOver'
        ? ['- TakeOver: build it yourself as your Child Run, once, now that its rebuild did not land.']
        : []),
      `- Wait: its cause is outside its own code, and it is tried again once that is gone. On runner_update, when the Kitman of its Runner is too old, as for a kitman.config.ts key it does not know: name in \`version\` the first Kitman that knows it, and it is tried at once if its Runners run that by now. On task, when another Task fixes it.${facts?.baseHead === undefined ? '' : ' On base, when its base branch must move first.'}`,
      '- Park: none of these can remove the cause; say what is needed.',
      `- Ask: only when the next move cannot be undone, as a merge you may not make, changes the scope the Task or Mission agreed, or spends beyond what you may. Never ask how to go on. A person agrees to your decision or parks the Task, and once they agree you do what \`agreed\` says: ${changeRequestId === undefined ? '' : 'Merge, to have Conductor merge it; '}DropCriteria, to drop those criteria from the Task; or GoOn, to go on with its landing as you steer it.`,
      'You may not repeat a move for the same cause on the same head and base, and a FreshMerge with nothing to merge in repeats Again: Kitman parks the Task instead. A head that moved only by a merge of its base is no progress on the cause, so pick another move then.',
      'Follow the standing orders in your brief over these defaults.'
    ].join('\n')
  ].join('\n\n')
}

/**
 * A PM's hold on the landings of one Mission that stopped. It reads why each stopped and takes the next move itself,
 * journaling it with its cause, and asks a person only what is theirs to decide, whose answer it carries out, or when Kitman
 * refuses to park the Task.
 * It tries no cause again on an unchanged head and base, and a landing that waits only once its cause is gone.
 */
export const stuckLandings = (person: Person) => {
  const attempts = new Map<string, Attempt[]>()
  const waits = new Map<string, Wait>()
  const agreements = new Map<string, Agreement>()
  /** The last landing of each Task that stopped while a Question about it was open. */
  const held = new Map<string, StuckLanding>()

  const isAsked = (taskId: string) =>
    person.isAsked(taskId) || [...agreements.values()].some(({ landing }) => landing.taskId === taskId)

  /** Whether the Task is `target`, or waits for it, directly or through others. */
  const waitsOn = (taskId: string, target: string) => {
    const seen = new Set<string>()

    for (let next: string | undefined = taskId; next !== undefined && !seen.has(next);) {
      if (next === target) return true

      seen.add(next)
      const awaited: Awaited | undefined = waits.get(next)?.awaited
      next = awaited?.on === 'task' ? awaited.taskId : undefined
    }

    return false
  }

  const triedOn = (taskId: string) => attempts.get(taskId) ?? []

  /** Asks a person how it goes on once Kitman refused to park its Task. */
  const askUnparked = (landing: StuckLanding, stuck: Stuck, cause: LandingCause, refused: StepFailed | undefined) =>
    refused === undefined
      ? Effect.void
      : person.ask(
          { ...landing, why: stuck.why },
          `${cause.words} The PM has no move left, and Kitman refused to park its Task: ${refused.reason}`,
          refused
        )

  const parkOrAsk = (landing: StuckLanding, stuck: Stuck, cause: LandingCause, needed: string) =>
    Effect.gen(function* () {
      const refused = yield* park(
        stuck,
        `Its landing stopped. Needed: ${needed} Cause: ${causeWords(cause, stuck.why)}`
      )

      yield* askUnparked(landing, stuck, cause, refused)
    })

  /** Builds the Task anew: its one rebuild, else its take-over, else parks it. */
  const buildAnew = (
    landing: StuckLanding,
    { stuck, grounds }: OpenLanding,
    cause: LandingCause,
    steer: string | undefined
  ) => {
    const words = causeWords(cause, stuck.why)
    const caused = { ...stuck, cause: words }
    const stopped = `Its landing stopped: ${words}`
    const told = steer === undefined ? stopped : `${stopped}\n\n${steer}`
    const left = buildLeft(grounds)

    if (grounds === undefined || left === undefined)
      return parkOrAsk(landing, stuck, cause, 'a person to say how to build it, as the PM has no Build of it left.')

    return Effect.gen(function* () {
      const refused =
        left === 'Rebuild'
          ? yield* rebuildNarrowed(caused, { _tag: 'Narrow', narrowing: unchanged(grounds, told) })
          : yield* takeOver(caused, {
              _tag: 'TakeOver',
              steer: steerOf(told),
              because: `a person asked for it, and its rebuild did not land: ${words}`
            })

      yield* askUnparked(landing, stuck, cause, refused)
    })
  }

  /** Starts a Conductor on its ChangeRequest, unless one was for the same cause on the same head and base. */
  const tryAgain = (landing: StuckLanding, open: OpenLanding, cause: LandingCause, attempt: NextAttempt) =>
    Effect.gen(function* () {
      const { taskId, changeRequestId, runId, attempt: runAttempt } = landing
      const { stuck } = open
      const { move, facts, since, merge } = attempt
      const freshMerge = move === 'FreshMerge' && facts?.behind !== false
      const counted = freshMerge && facts?.behind === true ? 'FreshMerge' : 'Again'

      if (changeRequestId === undefined) return yield* buildAnew(landing, open, cause, attempt.steer)

      const earlier = triedOn(taskId).find(
        tried =>
          tried.counted === counted &&
          tried.since === since &&
          unmoved(tried.facts, facts) &&
          (tried.cause.kind === cause.kind || tried.why === landing.why)
      )

      const idempotencyKey =
        earlier?.idempotencyKey ??
        [
          'pm-landing',
          counted,
          taskId,
          cause.kind,
          ...[facts?.head, facts?.baseHead].map(revision => revision?.slice(0, 12) ?? ''),
          since?.slice(0, 80) ?? '',
          // Kitman finds the Run under a key for good, so a landing whose revisions it could not read has its own.
          ...(facts?.head === undefined || facts.baseHead === undefined ? [runId, runAttempt] : [])
        ].join(':')

      const steer = steerOf(attempt.steer)

      const started = yield* startRun(
        `conductor:${stuck.key}`,
        conductorLoop,
        {
          changeRequestId,
          taskId,
          ...(freshMerge ? { freshMerge: true } : undefined),
          ...(merge === undefined ? undefined : { merge: true, head: merge.head })
        },
        { purpose: pmConductorPurpose, idempotencyKey, taskId, ...(steer === undefined ? undefined : { steer }) }
      ).pipe(
        Effect.map(({ runId, status }) => ({ runId, status })),
        Effect.catchTag('StepFailed', ({ code, reason }) => Effect.succeed({ refused: reason, code }))
      )

      if ('refused' in started)
        return started.code === 'task_run_unsettled'
          ? yield* leave(stuck, { kind: 'superseded' }, started.refused)
          : yield* parkOrAsk(landing, stuck, cause, `Kitman to take a Conductor it refused: ${started.refused}.`)

      if (settledStatuses.has(started.status))
        return yield* parkOrAsk(
          landing,
          stuck,
          cause,
          `a change to its head, its base or its cause, as Conductor ${started.runId} tried the same.`
        )

      if (earlier !== undefined) return yield* leave(stuck, { kind: 'superseded', byRunId: started.runId }, stuck.why)

      attempts.set(taskId, [
        ...triedOn(taskId),
        { counted, cause, why: landing.why, facts, since, agreed: attempt.agreed, idempotencyKey, runId: started.runId }
      ])

      const endedFact: PmRunEnding =
        stuck.why === withheldWhy
          ? landing.ended.kind === 'partial'
            ? { kind: 'partial', summary: withheldWhy }
            : { kind: 'failed', errorClass: landing.ended.errorClass }
          : landing.ended

      yield* journal(
        stuck,
        {
          kind: 'run_started',
          runId,
          taskId,
          ended: endedFact,
          startedRunId: started.runId,
          loop: conductorLoop.id,
          changeRequestId,
          cause: { kind: 'event', eventType: `run.${landing.ended.kind}` }
        },
        'conductor_started'
      )
    })

  /** What is needed instead, when what it waits for will not come; undefined while it may. */
  const neverComes = ({ taskId }: StuckLanding, awaited: Awaited, { blocker }: LandingGrounds) => {
    if (awaited.on !== 'task') return undefined

    const { named } = awaited

    if (blocker === undefined) return `Task ${named}, which the PM cannot read.`

    if (blocker.closed) return `another fix, as Task ${named} was canceled.`

    if (blocker.parked) return `Task ${named}, which fixes it and is parked itself.`

    return waitsOn(blocker.taskId, taskId) ? `another fix, as Task ${named} waits for this one.` : undefined
  }

  /** Tries it again now that what it waited for came true; a base that moved is merged in first. */
  const tryAfterWait = (
    landing: StuckLanding,
    open: OpenLanding,
    {
      cause,
      awaited,
      facts,
      since
    }: Pick<Wait, 'cause' | 'awaited'> & { readonly facts: Facts; readonly since: string }
  ) => tryAgain(landing, open, cause, { move: awaited.on === 'runner_update' ? 'Again' : 'FreshMerge', facts, since })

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
        const since = goneSince(awaited, read)

        if (since !== undefined) return tryAfterWait(landing, open, { cause, awaited, facts: read, since })

        const instead = neverComes(landing, awaited, read)

        if (instead !== undefined) return parked(instead)

        waits.set(landing.taskId, {
          landing,
          stuck,
          cause,
          awaited,
          facts: read,
          checks: 0,
          next: Date.parse(read.readAt) + checkEveryMillis
        })

        return journal(stuck, {
          kind: 'waiting',
          taskId: landing.taskId,
          detail: clipped(`Waits for ${awaitedWords(awaited)}: ${causeWords(cause, stuck.why)}`)
        })
      }

      switch (move.on) {
        case 'runner_update': {
          const version = move.version ?? facts?.runnerVersions?.newest

          return yield* facts === undefined || version === undefined
            ? parked(
                `${move.version === undefined ? 'a Runner on a newer Kitman' : `Runners on Kitman ${move.version}`}, as the PM cannot see what they run now.`
              )
            : begin({ on: 'runner_update', version, known: move.version !== undefined }, facts)
        }

        case 'base':
          return yield* facts?.baseHead === undefined
            ? parked('its base branch to move, whose head the PM cannot read.')
            : begin({ on: 'base', from: facts.baseHead }, facts)

        case 'task': {
          const { task: named = '' } = move

          if (named === '') return yield* parked('the Task that fixes it, which the PM could not name.')

          const read = yield* factsOf(`landing_blocker:${stuck.key}`, landing, named)

          return yield* read === undefined
            ? parked(`Task ${named}, which the PM cannot read.`)
            : begin({ on: 'task', taskId: read.blocker?.taskId ?? named, named }, read)
        }
      }
    })

  /** What a person would agree to, or what is needed when the PM cannot show them all of it. */
  const agreedOf = (
    { changeRequestId }: StuckLanding,
    facts: Facts,
    { agreed, decision }: AskMove
  ): { readonly agreed: Agreed } | { readonly needed: string } => {
    if (agreed._tag !== 'Merge') return { agreed }

    if (changeRequestId === undefined) return { needed: `an open ChangeRequest to merge: ${decision}` }

    return facts?.head === undefined
      ? {
          needed: `a person to merge ChangeRequest ${changeRequestId}, whose head the PM cannot read to ask about: ${decision}`
        }
      : { agreed: { _tag: 'Merge', changeRequestId, head: facts.head } }
  }

  /** What keeps the PM from doing what a person would agree to; undefined when it can. */
  const unaskable = (
    landing: StuckLanding,
    { grounds }: OpenLanding,
    cause: LandingCause,
    facts: Facts,
    { agreed, decision }: AskMove
  ) => {
    const { changeRequestId } = landing

    const agreedBefore = triedOn(landing.taskId).find(
      tried => tried.agreed === agreed._tag && tried.cause.kind === cause.kind && unmoved(tried.facts, facts)
    )

    if (agreedBefore !== undefined)
      return `a change to its head, its base or its cause, as Conductor ${agreedBefore.runId} did not land it after a person agreed: ${decision}`

    if (
      agreed._tag === 'DropCriteria' &&
      (grounds === undefined || keptWithout(grounds, agreed.criteria) === undefined)
    )
      return `a person to change its criteria, as the PM can only drop some it lists: ${decision}`

    return changeRequestId === undefined && buildLeft(grounds) === undefined
      ? `a person to build it, as the PM has no Build of it left: ${decision}`
      : undefined
  }

  /** Asks a person for one decision, whose answer `answered` carries out; parks the Task when it cannot be asked. */
  const askToAgree = (landing: StuckLanding, open: OpenLanding, cause: LandingCause, facts: Facts, move: AskMove) =>
    Effect.gen(function* () {
      const { stuck } = open
      const { taskId, runId, missionId, what, ended, at } = landing
      const { because, decision, recommendation, reason } = move
      const shown = agreedOf(landing, facts, move)

      if ('needed' in shown) return yield* parkOrAsk(landing, stuck, cause, shown.needed)

      const { agreed } = shown
      const cannot = unaskable(landing, open, cause, facts, move)

      if (cannot !== undefined) return yield* parkOrAsk(landing, stuck, cause, cannot)

      const step = `${ended.kind}:${landing.key}`
      const subject = { type: 'task' as const, id: taskId }
      const kind = agreed._tag === 'DropCriteria' ? 'mission_scope' : questionKinds[because]

      const agree =
        agreed._tag === 'Merge'
          ? {
              ...agreeOptions.Merge,
              action: clipDecisionText(`Merge ${agreed.changeRequestId}`, maxDecisionActionLength)
            }
          : agreeOptions[agreed._tag]

      const about =
        agreed._tag === 'Merge'
          ? `\n\nIt merges ChangeRequest ${agreed.changeRequestId} at ${agreed.head}.`
          : agreed._tag === 'DropCriteria'
            ? `\n\nIt drops:\n${agreed.criteria.map(criterion => `- ${criterion}`).join('\n')}`
            : ''

      const opened = yield* pmAsk(`ask_${step}`, {
        kind,
        question: `${what} ${runId} for Task ${taskId} ended ${ended.kind}: ${stuck.why}. ${cause.words}\n\n${decision}${about}`,
        body: [
          decisionTable(
            ['Field', 'Value'],
            [
              ['Task', taskId],
              ['Run', `${what} ${runId}`],
              ['Ended', ended.kind],
              ['Cause', cause.words],
              ['Decision', decision],
              ...(agreed._tag === 'Merge'
                ? [
                    ['ChangeRequest', agreed.changeRequestId],
                    ['Head', agreed.head]
                  ]
                : []),
              ...(agreed._tag === 'DropCriteria' ? [['Criteria to drop', agreed.criteria.join('; ')]] : [])
            ]
          )
        ],
        options: [agree, parkOption],
        recommendation: { option: recommendation === 'agree' ? agree.id : parkOption.id, why: reason },
        unanswered: { waits: true },
        holds: [taskId],
        subject,
        missionId,
        ...(kind === 'mission_scope' || agreed._tag === 'Merge' ? { humanOnly: true as const } : undefined)
      }).pipe(
        Effect.tap(({ questionId }) => Effect.sync(() => agreements.set(questionId, { landing, cause, move, agreed }))),
        Effect.map(({ questionId }) => ({ questionId })),
        Effect.catchTags({
          StepFailed: failed => Effect.succeed({ refused: failed.reason }),
          PmQuestionRefused: failed => Effect.succeed({ refused: failed.message })
        })
      )

      if ('questionId' in opened)
        return yield* action(`asked_${step}`, {
          v: 1,
          at,
          kind: 'asked',
          subject,
          fact: {
            kind: 'diagnosis_asked',
            taskId,
            questionId: opened.questionId,
            decision: kind,
            recommendation: (recommendation === 'agree' ? agree : parkOption).label,
            detail: clipped(`${cause.words} ${decision}: ${stuck.why}`)
          }
        })

      yield* action(`asked_${step}`, {
        v: 1,
        at,
        kind: 'not_asked',
        subject,
        fact: {
          kind: 'diagnosis_not_asked',
          taskId,
          detail: clipped(`${opened.refused}: ${causeWords(cause, stuck.why)}`)
        }
      })
      yield* Effect.asVoid(
        park(stuck, `Its landing stopped. Needed: a person to decide: ${decision} Cause: ${cause.words}`)
      )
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
        return askToAgree(landing, open, cause, facts, move)
    }
  }

  /** Reads why the landing stopped, and takes the next move on it. */
  const decide = (landing: StuckLanding, key: string) =>
    Effect.gen(function* () {
      const { taskId } = landing
      const facts = yield* factsOf(`landing_grounds:${key}`, landing)
      const waiting = waits.get(taskId)

      if (waiting !== undefined && unmoved(waiting.facts, facts)) {
        const stuck = stuckAt(landing, key, waiting.stuck.why)

        // The later Run stands for the Task's landing now, as it took over the one that waited.
        waits.set(taskId, { ...waiting, landing, stuck })

        return yield* leave(
          stuck,
          { kind: 'nothing-needed' },
          clipped(`its Task waits for ${awaitedWords(waiting.awaited)}: ${landing.why}`)
        )
      }

      waits.delete(taskId)

      const open = yield* openLanding(landing, key)

      if (open === undefined) return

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
    })

  /** Whether the landing still needs the PM, journaled `not_needed` when not. A PM's own wait outlives its Loop version. */
  const stillNeeded = (landing: StuckLanding, key: string) =>
    Effect.gen(function* () {
      const { runId, attempt, at, missionId } = landing
      const standing = yield* standingOf(`landing_standing:${key}`, { runId, attempt, failedAt: at, missionId })

      if (standing.needed || standing.why === 'before_version') return true

      yield* leave(stuckAt(landing, key, landing.why), settledCause(standing), landing.why)

      return false
    })

  /**
   * Takes the next move on a landing that stopped, once per Task: `later` is a Run of its Task that stopped after it and
   * was read with it. Succeeds with false when the Loop version before read the Run, so its Steps are taken again.
   */
  const follow = (landing: StuckLanding, later: string | undefined) =>
    Effect.gen(function* () {
      const { taskId, runId, attempt, at, missionId, ended } = landing
      const key = `landing:${ended.kind}:${landing.key}`

      const notNeeded = (cause: PmCause) => leave(stuckAt(landing, key, landing.why), cause, landing.why)

      const standing = yield* standingOf(`landing_standing:${key}`, { runId, attempt, failedAt: at, missionId })

      if (!standing.needed) {
        if (standing.why === 'before_version') return false

        if (standing.why === 'superseded') {
          const step = `${ended.kind}:${landing.key}`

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

        yield* notNeeded(settledCause(standing))

        return true
      }

      if (later !== undefined) {
        yield* notNeeded({ kind: 'superseded', byRunId: later })

        return true
      }

      if (isAsked(taskId)) {
        held.set(taskId, landing)

        yield* journal(stuckAt(landing, key, landing.why), {
          kind: 'waiting',
          taskId,
          detail: clipped(`Waits for the answer to the open Question about its Task: ${landing.why}`)
        })

        return true
      }

      yield* decide(landing, key)

      return true
    })

  /** Follows the landings that stopped while a Question about their Task was open, once none is. */
  const resume = () =>
    Effect.gen(function* () {
      for (const [taskId, landing] of held) {
        if (isAsked(taskId)) continue

        held.delete(taskId)

        const key = `landing:${landing.ended.kind}:${landing.key}:resumed`

        if (yield* stillNeeded(landing, key)) yield* decide(landing, key)
      }
    })

  const doAgreed = (stopped: StuckLanding, open: OpenLanding, { cause, move, agreed }: Agreement, questionId: string) =>
    Effect.gen(function* () {
      const { stuck, grounds } = open
      const { decision } = move
      const landing = agreed._tag === 'Merge' ? { ...stopped, changeRequestId: agreed.changeRequestId } : stopped
      const facts = yield* factsOf(`landing_grounds:${stuck.key}`, landing)
      const since = `a person agreed on Question ${questionId}`

      if (agreed._tag === 'Merge')
        return yield* tryAgain(landing, open, cause, {
          move: 'Again',
          facts,
          since,
          agreed: agreed._tag,
          merge: { head: agreed.head }
        })

      if (agreed._tag === 'DropCriteria') {
        const kept = grounds === undefined ? undefined : keptWithout(grounds, agreed.criteria)

        const refused =
          kept === undefined
            ? 'the Task no longer lists them'
            : yield* narrowTask(`narrow:${stuck.key}`, {
                taskId: landing.taskId,
                missionId: landing.missionId,
                ...kept,
                approvedByQuestionId: questionId
              }).pipe(
                Effect.as<string | undefined>(undefined),
                Effect.catchTag('StepFailed', ({ reason }) => Effect.succeed(reason))
              )

        if (refused !== undefined)
          return yield* parkOrAsk(
            landing,
            stuck,
            cause,
            `a person to drop the criteria they agreed to drop, which the PM could not: ${refused}.`
          )
      }

      const steer = [`A person agreed: ${decision}`, agreed.steer].filter(part => part !== undefined).join('\n\n')

      yield* tryAgain(landing, open, cause, { move: 'Again', facts, since, agreed: agreed._tag, steer })
    })

  /**
   * Carries out a person's answer to a Question of its own, on the Task's last landing: what they agreed to, or parks the
   * Task. One nobody answered parks it too, unless a later landing is there to follow.
   */
  const answered = (settled: QuestionSettled, at: string) =>
    Effect.gen(function* () {
      const { questionId } = settled
      const agreement = agreements.get(questionId)

      if (agreement === undefined) return

      agreements.delete(questionId)

      const { move, cause } = agreement
      const { taskId } = agreement.landing
      const later = held.get(taskId)
      const answer = settled.status === 'answered' ? settled.answer : undefined

      if (answer === undefined && later !== undefined) return

      held.delete(taskId)

      const key = `answer:${questionId}`
      const landing = { ...(later ?? agreement.landing), key }

      if (!(yield* stillNeeded(landing, key))) return

      const open = yield* openLanding({ ...landing, at }, key)

      if (open === undefined) return

      switch (answer) {
        case agreeOptions[move.agreed._tag].id:
          return yield* doAgreed(landing, open, agreement, questionId)
        case parkOption.id:
        default:
          return yield* parkOrAsk(
            landing,
            open.stuck,
            cause,
            `${answer === undefined ? 'a decision nobody made' : `another way on, as a person chose "${answer}"`}: ${move.decision}`
          )
      }
    })

  const check = (wait: Wait) =>
    Effect.gen(function* () {
      const { landing, cause, awaited } = wait
      const { taskId } = landing

      if (isAsked(taskId)) {
        wait.next += checkEveryMillis

        return
      }

      wait.checks += 1

      const key = `${wait.stuck.key}:${wait.checks}`

      if (!(yield* stillNeeded(landing, key))) {
        waits.delete(taskId)

        return
      }

      const now = yield* factsOf(`landing_wait:${key}`, landing, awaited.on === 'task' ? awaited.taskId : undefined)

      if (now === undefined) {
        wait.next += checkEveryMillis

        return
      }

      wait.next = Date.parse(now.readAt) + checkEveryMillis

      const since = goneSince(awaited, now)

      const instead =
        neverComes(landing, awaited, now) ??
        (Date.parse(now.readAt) - Date.parse(wait.facts.readAt) >= waitLimitMillis
          ? `${awaitedWords(awaited)}, which a week of waiting did not bring.`
          : undefined)

      if (since === undefined && instead === undefined) return

      waits.delete(taskId)

      const open = yield* openLanding(landing, key)

      if (open === undefined) return

      if (since !== undefined) return yield* tryAfterWait(landing, open, { cause, awaited, facts: now, since })

      if (instead !== undefined) yield* parkOrAsk(landing, open.stuck, cause, instead)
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

  return { follow, answered, resume, due, checkDue, taskMoved }
}
