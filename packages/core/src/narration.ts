import { actorEntity, actorOfRunEvent, type EntityKind, type EntityRef } from './entity-ref'
import type { ReadableEventTypeName } from './event-reads'
import type { PmCause, PmFact, PmPlanFailure, PmRunEnding, ReadPmFact } from './pm-fact'
import type { RunEventType } from './run-event'
import type { RunnerHostCause } from './runner-host-cause'
import * as RuntimeType from './runtime-type'
import type { JsonObject, JsonValue } from './runtime-type'

/** One item or more of one kind, told as one sentence. */
type Group<Item> = readonly [Item, ...Item[]]

export type NarratedEvent = {
  readonly type: string
  readonly data: JsonObject
  readonly refs: readonly EntityRef[]
}

export type NarratedPmFact = { readonly fact: ReadPmFact; readonly refs: readonly EntityRef[] }

type NarratedActor = NonNullable<Parameters<typeof actorEntity>[0]>

export type NarratedTaskChange = {
  readonly change: JsonObject & { readonly event: string }
  readonly actor: NarratedActor
  readonly cause: JsonObject & { readonly kind: string; readonly milestone?: string }
  readonly refs: readonly EntityRef[]
}

export type NarratedRunEvent = {
  readonly type: string
  readonly actor?: Parameters<typeof actorOfRunEvent>[0] | undefined
  readonly refs: readonly EntityRef[]
}

/** What an id is called when its reader may not see it, or nothing names it. */
const unnamed: Record<EntityKind, string> = {
  person: 'someone',
  agent: 'an agent',
  task: 'a Task',
  mission: 'a Mission',
  vision: 'a Vision',
  workflow_state: 'another state',
  runner: 'a Runner',
  run: 'a Run',
  release: 'a Release'
}

const nameOf = (ref: EntityRef) => {
  if (ref.name === null) return unnamed[ref.kind]

  switch (ref.kind) {
    case 'task':
      return `${ref.key} ${ref.name}`
    case 'run':
      return `the ${ref.name} Run${ref.taskKey === undefined ? '' : ` on ${ref.taskKey}`}`
    case 'mission':
      return `the Mission ${ref.name}`
    case 'vision':
      return `the Vision ${ref.name}`
    case 'release':
      return `Release ${ref.name}`
    default:
      return ref.name
  }
}

type Wording = (ref: EntityRef) => string

const naming =
  (refs: readonly EntityRef[], worded: Wording = nameOf) =>
  (kind: EntityKind, id: JsonValue | undefined) => {
    const ref = refs.find(found => found.kind === kind && found.id === id)

    return ref === undefined ? unnamed[kind] : worded(ref)
  }

type Name = ReturnType<typeof naming>

const sentence = (words: string) => `${words.slice(0, 1).toUpperCase()}${words.slice(1)}`

const listed = (names: readonly string[]) =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

const entryOf = <Entry>(table: { readonly [kind: string]: Entry }, kind: string) =>
  Object.hasOwn(table, kind) ? table[kind] : undefined

/** The value every item gives, or nothing when they differ. */
const shared = <Item>(items: Group<Item>, valueOf: (item: Item) => string) => {
  const value = valueOf(items[0])

  return items.every(item => valueOf(item) === value) ? value : undefined
}

const generic = (refs: readonly EntityRef[]) =>
  refs.length === 0 ? 'Something happened' : `Something happened to ${listed(refs.map(nameOf))}`

type Move = { readonly fromStateId?: JsonValue | undefined; readonly toStateId?: JsonValue | undefined }

/** ` from Backlog to Ready`, leaving out a state nothing recorded. */
const moveWords = (move: Move, name: Name) =>
  [
    move.fromStateId === undefined ? '' : ` from ${name('workflow_state', move.fromStateId)}`,
    move.toStateId === undefined ? '' : ` to ${name('workflow_state', move.toStateId)}`
  ].join('')

const word = (value: JsonValue | undefined) => (RuntimeType.isString(value) ? value.replaceAll('_', ' ') : undefined)

const statusWords = (data: JsonObject) => {
  const to = word(data.to)
  const from = word(data.from)

  return to === undefined ? 'changed status' : `went${from === undefined ? '' : ` from ${from}`} to ${to}`
}

const leadWords = (data: JsonObject, name: Name, leads: string, subject: string) =>
  RuntimeType.isString(data.to)
    ? `${name('person', data.to)} now ${leads} ${subject}`
    : `nobody ${leads} ${subject} any more`

const settledRun = (status: JsonValue | undefined) => {
  switch (status) {
    case 'completed':
      return 'finished'
    case 'failed':
      return 'failed'
    case 'canceled':
      return 'was stopped'
    default:
      return 'ended'
  }
}

const settledQuestion = (data: JsonObject, run: string) => {
  if (data.status === 'no_longer_needed') {
    if (data.closedBecause === 'run_replaced') return `a question of ${run} closed because a newer Run replaced it`

    if (data.closedBecause === 'run_ended') return `a question of ${run} closed because its Run ended`

    return `a question of ${run} was withdrawn`
  }

  if (data.status === 'defaulted') return `${run} went on with a question's default answer`

  return `${data.by === 'person' ? 'a person' : data.by === 'pm' ? 'PM' : 'Kitman'} answered a question of ${run}`
}

const releaseWords = (data: JsonObject, name: Name) => {
  const of = data.missionId === undefined ? '' : ` of ${name('mission', data.missionId)}`

  switch (data.outcome) {
    case 'published':
      return `a Release${of} published ${word(data.tag) ?? 'a version'}`
    case 'not_released':
      return `a Release${of} had nothing to publish`
    default:
      return `a Release${of} failed`
  }
}

const deployWords = (data: JsonObject) => {
  switch (data.status) {
    case 'succeeded':
      return 'succeeded'
    case 'canceled':
      return 'was canceled'
    case 'failed':
      return 'failed'
    default:
      return 'ended'
  }
}

type EventEntry = {
  readonly one: (data: JsonObject, name: Name) => string
  /** What it counts as when several are told at once, after their number. */
  readonly many: string
  /** What a PM that read it read. */
  readonly read: string
  /** What every one of several did, when they all did it. */
  readonly together?: (data: JsonObject, name: Name) => string
}

const runEntry = (words: string, many: string, read: string): EventEntry => ({
  one: (data, name) => `${name('run', data.runId)} ${words}`,
  many: `Runs ${many}`,
  read
})

const eventSentences: Record<ReadableEventTypeName, EventEntry> = {
  'task.state_changed': {
    one: (data, name) => `${name('task', data.taskId)} moved${moveWords(data, name)}`,
    many: 'Tasks moved',
    read: 'Task change',
    together: moveWords
  },
  'milestone.closed': {
    one: (data, name) => `a Milestone of ${name('mission', data.missionId)} closed`,
    many: 'Milestones closed',
    read: 'Milestone closing'
  },
  'release.finished': { one: releaseWords, many: 'Releases finished', read: 'Release result' },
  'mission.deploy_finished': {
    one: (data, name) =>
      `a deploy of ${word(data.tag) ?? name('mission', data.missionId)}${RuntimeType.isString(data.environment) ? ` to ${data.environment}` : ''} ${deployWords(data)}`,
    many: 'deploys finished',
    read: 'deploy result'
  },
  'feedback.fixed': {
    one: (data, name) => `${name('task', data.blockerTaskId)} fixed reported feedback`,
    many: 'pieces of feedback were fixed',
    read: 'feedback fix'
  },
  'mission.status_changed': {
    one: (data, name) => `${name('mission', data.missionId)} ${statusWords(data)}`,
    many: 'Missions changed status',
    read: 'Mission status change'
  },
  'mission.vision_changed': {
    one: (data, name) => {
      const subject = name('mission', data.missionId)

      if (RuntimeType.isString(data.to)) return `${subject} joined ${name('vision', data.to)}`

      return RuntimeType.isString(data.from)
        ? `${subject} left ${name('vision', data.from)}`
        : `${subject} changed the Vision it serves`
    },
    many: 'Missions changed Vision',
    read: 'Vision change'
  },
  'mission.lead_changed': {
    one: (data, name) => leadWords(data, name, 'leads', name('mission', data.missionId)),
    many: 'Missions changed lead',
    read: 'change of lead'
  },
  'mission.target_date_changed': {
    one: (data, name) =>
      RuntimeType.isString(data.to)
        ? `${name('mission', data.missionId)} is now due on ${data.to}`
        : `${name('mission', data.missionId)} has no target date any more`,
    many: 'Missions changed target date',
    read: 'change of target date'
  },
  'mission.completed': {
    one: (data, name) =>
      data.personId === undefined
        ? `${name('mission', data.missionId)} completed`
        : `${name('person', data.personId)} completed ${name('mission', data.missionId)}`,
    many: 'Missions completed',
    read: 'Mission completion'
  },
  'mission.gate_ready': {
    one: (data, name) => `${name('task', data.gateTaskId)} can start: the rest of its Mission is done`,
    many: 'gate Tasks can start',
    read: 'gate Task becoming ready'
  },
  'mission.land_merged': {
    one: (data, name) => `work of ${name('mission', data.missionId)} landed on the default branch`,
    many: 'landings on the default branch',
    read: 'landing on the default branch'
  },
  'vision.status_changed': {
    one: (data, name) => `${name('vision', data.visionId)} ${statusWords(data)}`,
    many: 'Visions changed status',
    read: 'Vision status change'
  },
  'vision.owner_changed': {
    one: (data, name) => leadWords(data, name, 'owns', name('vision', data.visionId)),
    many: 'Visions changed owner',
    read: 'change of owner'
  },
  'vision.measure_moved': {
    one: (data, name) =>
      `a measure of ${name('vision', data.visionId)} moved${data.moved === 'away' ? ' away from its target' : data.moved === 'toward' ? ' toward its target' : ''}`,
    many: 'measures moved',
    read: 'measure change'
  },
  'vision.shape_requested': {
    one: (data, name) =>
      `${name('person', data.requestedBy)} asked the PM to propose Missions for ${name('vision', data.visionId)}`,
    many: 'requests for Mission proposals',
    read: 'request for Mission proposals'
  },
  'vision.mission_accepted': {
    one: (data, name) => `${name('mission', data.missionId)} was accepted into ${name('vision', data.visionId)}`,
    many: 'Missions were accepted',
    read: 'accepted Mission'
  },
  'run.failed': runEntry('failed', 'failed', 'Run failure'),
  'run.partial': runEntry('finished with work left to do', 'finished with work left to do', 'Run left unfinished'),
  'run.question_asked': runEntry('asked a question', 'asked a question', 'question'),
  'run.idle': runEntry('is waiting with nothing to move it on', 'are waiting with nothing to move them on', 'idle Run'),
  'run.settled': {
    one: (data, name) => `${name('run', data.runId)} ${settledRun(data.status)}`,
    many: 'Runs ended',
    read: 'Run result'
  },
  'question.settled': {
    one: (data, name) => settledQuestion(data, name('run', data.runId)),
    many: 'questions were settled',
    read: 'settled question'
  },
  'question.replied': {
    one: (data, name) => `a person replied to a question of ${name('run', data.runId)}`,
    many: 'questions got replies',
    read: 'reply to a question'
  },
  'proposal.replied': {
    one: (data, name) => `a person replied to a proposal of ${name('run', data.runId)}`,
    many: 'proposals got replies',
    read: 'reply to a proposal'
  },
  'decision.recorded': {
    one: (data, name) =>
      `a person's Decision ${RuntimeType.isString(data.decisionId) ? data.decisionId : ''} was recorded on ${data.scopeType === 'vision' ? name('vision', data.visionId) : name('mission', data.missionId)}`,
    many: 'Decisions were recorded',
    read: 'recorded Decision'
  }
}

/** Several Events of one type in a row, or one, as a sentence. A type without an entry is told by what it names. */
export const narrateEvents = (events: Group<NarratedEvent>) => {
  const [first] = events
  const entry = entryOf(eventSentences, first.type)

  if (events.length === 1)
    return entry === undefined ? generic(first.refs) : sentence(entry.one(first.data, naming(first.refs)))

  if (entry === undefined) return `${events.length} things happened`

  const { together } = entry

  const same = together === undefined ? undefined : shared(events, ({ data, refs }) => together(data, naming(refs)))

  return `${events.length} ${entry.many}${same ?? ''}`
}

const withArticle = (words: string) => `${/^[aeiou]/iu.test(words) ? 'an' : 'a'} ${words}`

type CauseWords<Cause> = (cause: Cause, about: { readonly many: boolean; readonly name: Name }) => string | undefined

const agreeing =
  (one: string, several: string): CauseWords<unknown> =>
  (_, { many }) =>
    many ? several : one

const hostTroubles: Record<RunnerHostCause, string> = {
  disk_full: 'disk is full',
  docker: 'docker daemon is unavailable',
  sandbox: 'sandbox is unavailable',
  credentials: 'Harness login was refused'
}

type Host = { readonly hostCause: RunnerHostCause; readonly runnerId?: string }

const hostWords = ({ hostCause, runnerId }: Host, name: Name) =>
  `${name('runner', runnerId)}'s ${hostTroubles[hostCause]}`

type CauseSentences = { readonly [Kind in PmCause['kind']]: CauseWords<Extract<PmCause, { kind: Kind }>> }

/** Why the PM did it, or nothing where the sentence says it already. */
const causeSentences: CauseSentences = {
  'nothing-blocks': agreeing('nothing blocks it', 'nothing blocks them'),
  'gate-ready': agreeing('the rest of its Mission is done', 'the rest of their Missions is done'),
  failed: agreeing('it failed', 'they failed'),
  infrastructure: agreeing(
    'it failed on the infrastructure it ran on',
    'they failed on the infrastructure they ran on'
  ),
  again: agreeing('it ended the same way again after the PM acted', 'they ended the same way again after the PM acted'),
  'conductor-failed': agreeing(
    'the Conductor the PM started for it failed',
    'the Conductors the PM started for them failed'
  ),
  'person-only': agreeing('only a person can resolve why it failed', 'only a person can resolve why they failed'),
  'not-automatic': agreeing('the PM does not act on this on its own', 'the PM does not act on these on its own'),
  'no-change-request': agreeing('it left no open ChangeRequest to land', 'they left no open ChangeRequests to land'),
  'needs-approval': agreeing('it needs a person to approve it', 'they need a person to approve them'),
  'task-done': agreeing('its Task is done', 'their Tasks are done'),
  'task-canceled': agreeing('its Task was canceled', 'their Tasks were canceled'),
  'before-version': agreeing(
    'the PM had handled it before it was updated',
    'the PM had handled them before it was updated'
  ),
  'nothing-needed': agreeing('it needs nothing', 'they need nothing'),
  'no-measures': agreeing(
    'its Vision has no measures to rank Missions by',
    'there were no measures to rank Missions by'
  ),
  'mission-active': agreeing('its Mission is active', 'the Missions are active'),
  'mission-joined': agreeing('its Mission joined the Vision', 'the Missions joined the Vision'),
  'mission-resumed': agreeing('its Mission was resumed', 'the Missions were resumed'),
  'mission-paused': agreeing('its Mission was paused', 'the Missions were paused'),
  'mission-canceled': agreeing('its Mission was canceled', 'the Missions were canceled'),
  'mission-left': agreeing('its Mission left the Vision', 'the Missions left the Vision'),
  'vision-canceled': agreeing('its Vision was canceled', 'their Vision was canceled'),
  'release-failed': agreeing('it published nothing', 'they published nothing'),
  'taken-up': agreeing('its ChangeRequest is already taken up', 'their ChangeRequests are already taken up'),
  'run-moving': ({ runId }, { name }) => `${name('run', runId)} moves again`,
  'task-closed': agreeing('it is closed', 'they are closed'),
  'task-parked': agreeing('the PM parked it', 'the PM parked them'),
  'no-pickup-state': agreeing('its Team has no pickup state', 'their Teams have no pickup state'),
  'no-repository': agreeing(
    'no repository it may see has their work left to deliver',
    'no repository it may see has their work left to deliver'
  ),
  'no-evidence': agreeing('none of its Runs ended failed', 'none of their Runs ended failed'),
  'feedback-off': agreeing('this Kitman sends no Kitman Feedback', 'this Kitman sends no Kitman Feedback'),
  'question-canceled': agreeing('its question was canceled', 'their questions were canceled'),
  declined: agreeing('a person chose not to', 'a person chose not to'),
  'no-delivery-grant': agreeing(
    'no live delivery grant covers tagging it',
    'no live delivery grant covers tagging them'
  ),
  'merge-only-grant': agreeing(
    "the Mission's delivery grant goes up to merge, not tag",
    "their Missions' delivery grants go up to merge, not tag"
  ),
  'host-failed': (cause, { name }) => hostWords(cause, name),
  'host-fixed': ({ runnerId }, { name }) => `a person fixed ${name('runner', runnerId)}'s host`,
  'host-not-fixed': ({ runnerId }, { name }) => `nobody said ${name('runner', runnerId)}'s host is fixed`,
  'not-retryable': agreeing('it cannot be started again as it was', 'they cannot be started again as they were'),
  'already-delivered': ({ byRunId }, { name }) =>
    `${byRunId === undefined ? 'another Land' : name('run', byRunId)} already delivers it`,
  event: ({ eventType }) => {
    const entry = entryOf(eventSentences, eventType)

    return entry === undefined ? undefined : `it read ${withArticle(entry.read)}`
  },
  answer: agreeing('a person asked for it', 'a person asked for them'),
  superseded: ({ byRunId }, { many, name }) =>
    `${byRunId === undefined ? 'a later Run' : name('run', byRunId)} took ${many ? 'their' : 'its'} work on`,
  'child-failed': ({ runId }, { many, name }) =>
    many ? 'the Runs that drove them failed' : `${name('run', runId)}, which drove it, failed`,
  'newer-version': agreeing(
    'the Run that drove it failed, and the PM has a newer version since',
    'the Runs that drove them failed, and the PM has a newer version since'
  ),
  'deploy-failed': ({ deployIds }, { many }) => {
    if (many) return 'their deploys failed'

    return deployIds.length > 1 ? 'its deploys failed' : 'its deploy failed'
  },
  refused: agreeing('Kitman refused its own attempt', 'Kitman refused its own attempts'),
  'not-carried-out': agreeing('the PM could not carry out the answer', 'the PM could not carry out the answers'),
  'step-failed': agreeing("the PM's own work on it failed", "the PM's own work on them failed")
}

const causeWords = (cause: PmCause, about: { readonly many: boolean; readonly name: Name }) => {
  // SAFETY: the entry under a cause's kind takes that kind of cause.
  const words = causeSentences[cause.kind] as CauseWords<PmCause>

  return words(cause, about)
}

const endedWords = (ended: PmRunEnding) => (ended.kind === 'failed' ? 'failed' : 'left work unfinished')

type PmEntry<Fact> = {
  /** What the PM did, after its name. */
  readonly one: (fact: Fact, name: Name) => string
  /** What it did to several, after its name, given their number. */
  readonly many: (count: number) => string
  /** Added to what it did to several, when it is the same for all of them. */
  readonly together?: (fact: Fact, name: Name) => string
  readonly why?: (fact: Fact, about: { readonly many: boolean; readonly name: Name }) => string | undefined
}

type Caused = { readonly cause?: PmCause }

const why = (fact: Caused, about: { readonly many: boolean; readonly name: Name }) =>
  fact.cause === undefined ? undefined : causeWords(fact.cause, about)

type AboutRun = { readonly runId: string } | { readonly missionId: string }

/** The Run it is about, by its Mission alone when some reader may not open it. */
const run = (fact: AboutRun, name: Name) =>
  'runId' in fact ? name('run', fact.runId) : `a Run of ${name('mission', fact.missionId)}`

type Outage = Extract<PmFact, { kind: 'host_asked' | 'host_not_asked' }>

const stoppedRuns = ({ runIds, unnamedRuns }: Outage, name: Name) =>
  listed([
    ...runIds.map(runId => name('run', runId)),
    ...unnamedRuns.map(
      ({ missionId, count }) => `${count === 1 ? 'a Run' : `${count} Runs`} of ${name('mission', missionId)}`
    )
  ])

const release = ({ runId, tag }: { readonly runId: string; readonly tag?: string }, name: Name) =>
  `${name('run', runId)}${tag === undefined ? '' : ` that published ${tag}`}`

const planFailureWords = (failure: PmPlanFailure, name: Name) => {
  const plan = 'runId' in failure ? name('run', failure.runId) : ''

  switch (failure.kind) {
    case 'not-a-plan':
      return `${plan} plans nothing`
    case 'run-ended':
      return `${plan} ${settledRun(failure.status)}`
    case 'run-gone':
      return `${plan} is gone`
    case 'no-gate':
      return `${plan} filed no gate Task`
    case 'no-tasks':
      return `${plan} filed no Tasks besides the gate Task`
    case 'activation-refused':
      return `${plan} filed its Tasks, but Kitman refused to set it active`
    case 'proposal-unread':
      return 'Kitman could not read the Proposal it was accepted from'
    case 'start-refused':
      return 'Kitman refused to start its Plan Run'
  }
}

const planWhy = (
  { failure }: { readonly failure: PmPlanFailure },
  { name, many }: { readonly many: boolean; readonly name: Name }
) => (many ? undefined : planFailureWords(failure, name))

const healthWords = { on_track: 'on track', at_risk: 'at risk', off_track: 'off track' }

type Lesson = { readonly missionId: string; readonly about: 'mission' | 'vision' }

const lessonSubject = ({ missionId, about }: Lesson, name: Name) =>
  `${about === 'vision' ? 'the Vision of ' : ''}${name('mission', missionId)}`

const targetDateOf = (
  { missionId, targetDate }: { readonly missionId: string; readonly targetDate: string },
  name: Name
) => `the target date ${targetDate} of ${name('mission', missionId)}`

const onMission = (did: string): PmEntry<{ readonly missionId: string; readonly cause: PmCause }> => ({
  one: ({ missionId }, name) => `${did} ${name('mission', missionId)}`,
  many: count => `${did} ${count} Missions`,
  why
})

const questionOf = (fact: { readonly runId?: string }, name: Name) =>
  fact.runId === undefined ? 'a question' : `a question of ${name('run', fact.runId)}`

type ReadFact = Extract<PmFact, { kind: 'read' }>

const readSubject = (fact: ReadFact, name: Name) => {
  if (fact.taskId !== undefined) return ` on ${name('task', fact.taskId)}`

  if (fact.runId !== undefined) return ` on ${name('run', fact.runId)}`

  return fact.missionId === undefined ? '' : ` on ${name('mission', fact.missionId)}`
}

const readWord = (fact: ReadFact) => entryOf(eventSentences, fact.cause.eventType)?.read ?? 'update'

type PmSentences = { readonly [Kind in PmFact['kind']]: PmEntry<Extract<PmFact, { kind: Kind }>> }

const pmSentences: PmSentences = {
  read: {
    one: (fact, name) => `read ${withArticle(readWord(fact))}${readSubject(fact, name)}`,
    many: count => `read ${count} updates`
  },
  released: {
    one: (fact, name) => `released ${name('task', fact.taskId)}${moveWords(fact, name)}`,
    many: count => `released ${count} Tasks`,
    together: moveWords,
    why
  },
  moved: {
    one: (fact, name) => `moved ${name('task', fact.taskId)}${moveWords(fact, name)}`,
    many: count => `moved ${count} Tasks`,
    together: moveWords,
    why
  },
  not_released: {
    one: ({ missionId }, name) => `could not release the Backlog of ${name('mission', missionId)}`,
    many: count => `could not release a Backlog ${count} times`
  },
  gate_not_started: {
    one: ({ missionId }, name) => `could not start the gate Task of ${name('mission', missionId)}`,
    many: count => `could not start a gate Task ${count} times`
  },
  asked: {
    one: (fact, name) => `asked a person how ${run(fact, name)} goes on`,
    many: count => `asked a person about ${count} Runs`,
    why
  },
  not_asked: {
    one: (fact, name) => `could not ask a person about ${run(fact, name)}`,
    many: count => `could not ask a person about ${count} Runs`
  },
  left_to_parent: {
    one: (fact, name) => `left ${run(fact, name)} to ${name('run', fact.parentRunId)}, which started it`,
    many: count => `left ${count} Runs to the Runs that started them`
  },
  left_to_release: {
    one: (fact, name) => `left ${run(fact, name)} until its Release result, which it asks a person about`,
    many: count => `left ${count} Runs until their Release results`
  },
  not_needed: {
    one: (fact, name) => `had nothing to do about ${run(fact, name)}`,
    many: count => `had nothing to do about ${count} Runs`,
    why
  },
  retried: {
    one: (fact, name) => `retried ${run(fact, name)}`,
    many: count => `retried ${count} Runs`,
    why
  },
  not_retried: {
    one: (fact, name) => `did not retry ${run(fact, name)}`,
    many: count => `did not retry ${count} Runs`,
    why
  },
  recovered: {
    one: (fact, name) => `recovered ${run(fact, name)}`,
    many: count => `recovered ${count} Runs`,
    why: (_, { many }) => `nothing was moving ${many ? 'them' : 'it'}`
  },
  not_recovered: {
    one: (fact, name) => `could not recover ${run(fact, name)}`,
    many: count => `could not recover ${count} Runs`,
    why
  },
  host_asked: {
    one: (fact, name) =>
      `asked a person to fix ${name('runner', fact.runnerId)}, which stopped ${stoppedRuns(fact, name)}`,
    many: count => `asked a person to fix a Runner ${count} times`,
    why: (fact, { name }) => hostWords(fact, name)
  },
  host_not_asked: {
    one: (fact, name) =>
      `could not ask a person to fix ${name('runner', fact.runnerId)}, which stopped ${stoppedRuns(fact, name)}`,
    many: count => `could not ask a person to fix a Runner ${count} times`,
    why: (fact, { name }) => hostWords(fact, name)
  },
  host_joined: {
    one: (fact, name) => `added ${run(fact, name)} to its question about ${name('runner', fact.runnerId)}`,
    many: count => `added ${count} Runs to its questions about Runners`,
    why: (fact, { name }) => hostWords(fact, name)
  },
  not_followed: {
    one: () => 'read an update that names no Run',
    many: count => `read ${count} updates that name no Run`
  },
  run_started: {
    one: (fact, name) =>
      'startedRunId' in fact ? `started ${name('run', fact.startedRunId)}` : `took up the work of ${run(fact, name)}`,
    many: count => `started ${count} Runs`,
    why: (fact, about) => {
      if (!('ended' in fact) || fact.ended === undefined) return why(fact, about)

      return about.many ? undefined : `${run(fact, about.name)} ${endedWords(fact.ended)}`
    }
  },
  finding: {
    one: (fact, name) => {
      switch (fact.outcome) {
        case 'parked':
          return `noted why the work of ${run(fact, name)} is parked`
        case 'already-closed':
          return `found the Task of ${run(fact, name)} already closed`
        case 'not-carried-out':
          return `could not carry out a person's answer about ${run(fact, name)}`
      }
    },
    many: count => `noted what it found on ${count} Runs`,
    why: ({ settled }, about) => (settled === undefined ? undefined : causeWords(settled, about))
  },
  answered: {
    one: (fact, name) => `answered ${questionOf(fact, name)}`,
    many: count => `answered ${count} questions`
  },
  handed_on: {
    one: (fact, name) =>
      fact.to === 'person'
        ? `handed ${questionOf(fact, name)} on to a person`
        : `handed ${fact.taskId === undefined ? run(fact, name) : name('task', fact.taskId)} on for diagnosis`,
    many: count => `handed ${count} things on`,
    why: (fact, about) => (fact.to === 'person' ? undefined : causeWords(fact.cause, about))
  },
  skipped: {
    one: () => "left a question alone: it was no longer the PM's to answer",
    many: count => `left ${count} questions alone: they were no longer the PM's to answer`
  },
  passed: {
    one: () => 'passed a question on to a person',
    many: count => `passed ${count} questions on to a person`,
    why
  },
  steered: {
    one: () => "read a person's note",
    many: count => `read ${count} notes from people`,
    why
  },
  release_checked: {
    one: ({ tag, deploys }) =>
      `checked Release ${tag}: ${deploys === 0 ? 'it has no deploys' : 'every deploy succeeded'}`,
    many: count => `checked ${count} Releases`
  },
  release_asked: {
    one: (fact, name) => `asked a person how ${release(fact, name)} goes on`,
    many: count => `asked a person about ${count} Releases`
  },
  release_not_asked: {
    one: (fact, name) => `could not ask a person about ${release(fact, name)}`,
    many: count => `could not ask a person about ${count} Releases`
  },
  release_left: {
    one: (fact, name) => `left ${release(fact, name)} to a person`,
    many: count => `left ${count} Releases to people`,
    why
  },
  release_retried: {
    one: (fact, name) =>
      `started ${name('run', fact.startedRunId)} to ${fact.tag === undefined ? `release again what ${name('run', fact.runId)} did not` : `deploy ${fact.tag} again`}`,
    many: count => `started ${count} Releases again`,
    why
  },
  plan_failed: {
    one: ({ missionId }, name) => `could not get ${name('mission', missionId)} planned`,
    many: count => `could not get ${count} Missions planned`,
    why: planWhy
  },
  plan_not_asked: {
    one: ({ missionId }, name) => `could not ask a person how to plan ${name('mission', missionId)}`,
    many: count => `could not ask a person how to plan ${count} Missions`,
    why: planWhy
  },
  planned_again: {
    one: ({ startedRunId, missionId, goesOn }, name) =>
      `started ${name('run', startedRunId)} to plan ${name('mission', missionId)} again${goesOn === true ? ' from the last plan it kept' : ''}`,
    many: count => `started planning ${count} Missions again`,
    why: planWhy
  },
  mission_activated: {
    one: ({ missionId }, name) => `set ${name('mission', missionId)} active`,
    many: count => `set ${count} Missions active`,
    why: ({ runId }, { name, many }) =>
      many ? 'their Tasks and gate Tasks are filed' : `${name('run', runId)} filed its Tasks and gate Task`
  },
  release_started: {
    one: ({ startedRunId, revision, missionId }, name) =>
      `started ${name('run', startedRunId)} to release ${revision} of ${name('mission', missionId)}`,
    many: count => `started ${count} Releases`
  },
  release_not_started: {
    one: ({ revision, missionId }, name) => `did not start a Release of ${revision} of ${name('mission', missionId)}`,
    many: count => `did not start ${count} Releases`,
    why
  },
  not_caught_up: {
    one: ({ missionId, failedRuns, openQuestions }, name) => {
      const skipped = [
        failedRuns > 0 ? `${failedRuns} failed Runs` : undefined,
        openQuestions > 0 ? `${openQuestions} open Questions` : undefined
      ].filter((part): part is string => part !== undefined)

      return `could not catch up on the oldest items of ${name('mission', missionId)}${skipped.length === 0 ? '' : ` (${skipped.join(' and ')})`}`
    },
    many: count => `could not catch up on the oldest items of ${count} Missions`
  },
  land_started: {
    one: ({ startedRunId, branch, missionId, withoutRelease }, name) =>
      `started ${name('run', startedRunId)} to land ${branch} of ${name('mission', missionId)}${withoutRelease === true ? ', with no Release as its release trigger is manual' : ''}`,
    many: count => `started ${count} Lands`,
    why: () => 'every Task of the Mission is done'
  },
  land_not_started: {
    one: ({ branch, missionId }, name) => `did not start landing ${branch} of ${name('mission', missionId)}`,
    many: count => `did not start ${count} Lands`,
    why
  },
  deadline_asked: {
    one: (fact, name) => `asked a person about ${targetDateOf(fact, name)}`,
    many: count => `asked a person about ${count} target dates`,
    why: (_, { many }) => (many ? 'they are at risk' : 'it is at risk')
  },
  deadline_not_asked: {
    one: (fact, name) => `could not ask a person about ${targetDateOf(fact, name)}`,
    many: count => `could not ask a person about ${count} target dates`
  },
  deadline_answered: {
    one: (fact, name) =>
      fact.answer === 'cut-scope'
        ? `left it to a person to cut scope and keep ${targetDateOf(fact, name)}`
        : `keeps going past ${targetDateOf(fact, name)}`,
    many: count => `read ${count} answers about target dates`,
    why: () => 'a person chose it'
  },
  target_date_moved: {
    one: ({ missionId, targetDate }, name) => `moved the target date of ${name('mission', missionId)} to ${targetDate}`,
    many: count => `moved ${count} target dates`,
    why: () => 'a person asked for it'
  },
  target_date_not_moved: {
    one: ({ missionId }, name) => `could not move the target date of ${name('mission', missionId)}`,
    many: count => `could not move ${count} target dates`,
    why
  },
  task_left: {
    one: ({ taskId }, name) => `had nothing to do about ${name('task', taskId)}`,
    many: count => `had nothing to do about ${count} Tasks`,
    why
  },
  diagnosis_asked: {
    one: ({ taskId }, name) => `asked a person how ${name('task', taskId)} goes on`,
    many: count => `asked a person about ${count} Tasks`
  },
  diagnosis_not_asked: {
    one: ({ taskId }, name) => `could not ask a person how ${name('task', taskId)} goes on`,
    many: count => `could not ask a person about ${count} Tasks`
  },
  parked: {
    one: ({ taskId }, name) => `parked ${name('task', taskId)} in Backlog`,
    many: count => `parked ${count} Tasks in Backlog`
  },
  not_parked: {
    one: ({ taskId }, name) => `could not park ${name('task', taskId)}`,
    many: count => `could not park ${count} Tasks`,
    why
  },
  narrowed: {
    one: ({ taskId, startedRunId, splitOffTaskId }, name) =>
      `started ${name('run', startedRunId)} to build ${name('task', taskId)} once more${splitOffTaskId === undefined ? '' : `, and moved some of its criteria to ${name('task', splitOffTaskId)}`}`,
    many: count => `started building ${count} Tasks once more`
  },
  waiting: {
    one: ({ taskId }, name) => `waits on ${name('task', taskId)}`,
    many: count => `waits on ${count} Tasks`
  },
  took_over: {
    one: ({ taskId, startedRunId }, name) => `took ${name('task', taskId)} over in ${name('run', startedRunId)}`,
    many: count => `took ${count} Tasks over`
  },
  lesson_proposed: {
    one: (fact, name) => `proposed a lesson about ${lessonSubject(fact, name)} for its reviewers`,
    many: count => `proposed ${count} lessons`
  },
  lesson_already_proposed: {
    one: (fact, name) =>
      `did not propose a lesson about ${lessonSubject(fact, name)} again: it waits for its reviewers`,
    many: count => `did not propose ${count} lessons again: they wait for their reviewers`
  },
  lesson_not_proposed: {
    one: (fact, name) => `could not propose a lesson about ${lessonSubject(fact, name)}`,
    many: count => `could not propose ${count} lessons`,
    why
  },
  blocker_filed: {
    one: ({ taskId, blockerTaskId, created }, name) =>
      `${created ? 'filed' : 'found'} ${name('task', blockerTaskId)}, which blocks ${name('task', taskId)}`,
    many: count => `blocked ${count} Tasks`,
    why: (_, { many }) => `Kitman itself failed ${many ? 'their' : 'its'} Runs`
  },
  blocker_not_filed: {
    one: ({ taskId }, name) => `could not file the Kitman bug that stops ${name('task', taskId)}`,
    many: count => `could not file ${count} Kitman bugs`,
    why
  },
  kitman_bug_asked: {
    one: ({ blockerTaskId }, name) => `asked a person to send ${name('task', blockerTaskId)} as Kitman Feedback`,
    many: count => `asked a person to send ${count} Kitman bugs`
  },
  kitman_bug_not_asked: {
    one: ({ blockerTaskId }, name) =>
      `could not ask a person to send ${name('task', blockerTaskId)} as Kitman Feedback`,
    many: count => `could not ask a person to send ${count} Kitman bugs`
  },
  feedback_sent: {
    one: ({ blockerTaskId }, name) => `sent ${name('task', blockerTaskId)} as Kitman Feedback, and waits for its fix`,
    many: count => `sent ${count} Kitman bugs as Kitman Feedback`,
    why
  },
  feedback_not_sent: {
    one: ({ blockerTaskId }, name) =>
      `did not send ${name('task', blockerTaskId)} as Kitman Feedback, so what it blocks waits for a person`,
    many: count => `did not send ${count} Kitman bugs as Kitman Feedback`,
    why
  },
  feedback_not_linked: {
    one: ({ blockerTaskId }, name) => `could not link ${name('task', blockerTaskId)} to its Kitman Feedback`,
    many: count => `could not link ${count} Kitman bugs to their Kitman Feedback`,
    why
  },
  unparked: {
    one: ({ taskId, toStateId }, name) =>
      `moved ${name('task', taskId)} out of Backlog to ${name('workflow_state', toStateId)}`,
    many: count => `moved ${count} Tasks out of Backlog`,
    why: ({ tag, blockerTaskId }, { name }) => `Kitman ${tag} fixes ${name('task', blockerTaskId)}`
  },
  not_unparked: {
    one: ({ taskId, blockerTaskId, tag }, name) =>
      taskId === undefined
        ? `could not move what ${name('task', blockerTaskId)} blocks out of Backlog, though Kitman ${tag} fixes it`
        : `left ${name('task', taskId)} in Backlog, though Kitman ${tag} fixes ${name('task', blockerTaskId)}`,
    many: count => `left Tasks in Backlog ${count} times, though Kitman fixes what blocked them`,
    why
  },
  update_drafted: {
    one: ({ missionId, health }, name) =>
      `drafted a Mission Update: ${name('mission', missionId)} is ${healthWords[health]}`,
    many: count => `drafted ${count} Mission Updates`
  },
  update_not_drafted: {
    one: ({ missionId, health }, name) =>
      health === undefined
        ? `could not draft a Mission Update for ${name('mission', missionId)}`
        : `could not draft a Mission Update that ${name('mission', missionId)} is ${healthWords[health]}`,
    many: count => `could not draft ${count} Mission Updates`,
    why
  },
  child_started: onMission('started driving'),
  child_stopped: onMission('stopped driving'),
  child_paused: onMission('paused its work on'),
  child_resumed: onMission('resumed its work on'),
  child_failed: {
    one: ({ missionId, runId }, name) => `lost ${name('run', runId)}, which drove ${name('mission', missionId)}`,
    many: count => `lost ${count} Child Runs driving Missions`
  },
  child_given_up: {
    one: ({ missionId, runId }, name) =>
      `stopped starting ${name('run', runId)} again for ${name('mission', missionId)} until a newer version of its Loop is released`,
    many: count => `stopped starting ${count} Missions' Child Runs again until a newer version is released`
  },
  child_not_asked: {
    one: ({ missionId }, name) => `could not ask a person about ${name('mission', missionId)} having no PM`,
    many: count => `could not ask a person about ${count} Missions having no PM`
  },
  child_not_started: {
    one: ({ missionId, version }, name) =>
      `did not start driving ${name('mission', missionId)} on version ${version} of its Loop`,
    many: count => `did not start driving ${count} Missions on newer versions of their Loop`,
    why
  },
  loop_moved: {
    one: ({ version }) => (version === undefined ? 'moved to a newer version' : `moved to version ${version}`),
    many: count => `moved to a newer version ${count} times`
  },
  proposals_skipped: {
    one: ({ visionId }, name) => `proposed no Missions for ${name('vision', visionId)}`,
    many: count => `skipped proposing Missions ${count} times`,
    why
  },
  proposals_failed: {
    one: ({ visionId }, name) => `could not propose Missions for ${name('vision', visionId)}`,
    many: count => `could not propose Missions ${count} times`,
    why
  },
  proposed_nothing: {
    one: ({ visionId }, name) => `proposed no Missions for ${name('vision', visionId)}: none would serve its measures`,
    many: count => `found no Mission to propose ${count} times`
  },
  proposed: {
    one: fact => `proposed the Mission ${fact.name}`,
    many: count => `proposed ${count} Missions`
  },
  revised: {
    one: fact => `revised its proposal for the Mission ${fact.name}`,
    many: count => `revised ${count} Mission proposals`
  },
  withdrawn: {
    one: () => 'withdrew a Mission proposal',
    many: count => `withdrew ${count} Mission proposals`
  },
  refused: {
    one: ({ visionId }, name) => `could not file its proposals for ${name('vision', visionId)}`,
    many: count => `could not file its proposals ${count} times`
  },
  write_back_applied: {
    one: (fact, name) => {
      const target =
        fact.taskId !== undefined
          ? name('task', fact.taskId)
          : fact.memoryId !== undefined
            ? `Taste Memory ${fact.memoryId}`
            : fact.visionId !== undefined
              ? name('vision', fact.visionId)
              : fact.missionId !== undefined
                ? name('mission', fact.missionId)
                : 'the record'

      switch (fact.writeBackKind) {
        case 'mission':
          return `wrote Decision ${fact.decisionId} back to ${target}${fact.fields === undefined || fact.fields.length === 0 ? '' : ` (${fact.fields.join(', ')})`}`
        case 'vision':
          return `wrote Decision ${fact.decisionId} back to ${target}`
        case 'task_replanned':
          return `replanned ${target} from Decision ${fact.decisionId}`
        case 'task_filed':
          return `filed ${target} in Backlog from Decision ${fact.decisionId}`
        case 'taste_memory_proposed':
          return `proposed ${target} from Decision ${fact.decisionId}`
      }
    },
    many: count => `wrote back ${count} Decision changes`
  },
  write_back_refused: {
    one: ({ decisionId, writeBackKind, taskId, missionId, visionId }, name) => {
      const target =
        taskId !== undefined
          ? name('task', taskId)
          : visionId !== undefined
            ? name('vision', visionId)
            : missionId !== undefined
              ? name('mission', missionId)
              : writeBackKind

      return `could not write back ${writeBackKind} (${target}) from Decision ${decisionId}`
    },
    many: count => `could not write back ${count} Decision changes`,
    why
  },
  write_back_skipped: {
    one: ({ decisionId }) => `wrote nothing back for Decision ${decisionId}`,
    many: count => `wrote nothing back for ${count} Decisions`
  }
}

const actedOn = (refs: readonly EntityRef[], worded: Wording) =>
  refs.length === 0 ? 'PM took an action' : `PM acted on ${listed(refs.map(worded))}`

const readTogether = (facts: Group<NarratedPmFact>) => {
  const read = shared(facts, ({ fact }) => (fact.kind === 'read' ? readWord(fact) : ''))

  return read === undefined || read === '' ? undefined : `PM read ${facts.length} ${pluralOf(read)}`
}

/** `Task change` as `Task changes`; `countable` holds the plurals an added s gets wrong. */
const pluralOf = (words: string) => countable.get(words) ?? `${words}s`

const countable: ReadonlyMap<string, string> = new Map([
  ['Run left unfinished', 'Runs left unfinished'],
  ['change of lead', 'changes of lead'],
  ['change of owner', 'changes of owner'],
  ['feedback fix', 'feedback fixes'],
  ['gate Task becoming ready', 'gate Tasks becoming ready'],
  ['landing on the default branch', 'landings on the default branch'],
  ['request for Mission proposals', 'requests for Mission proposals']
])

const tellPmFacts = (facts: Group<NarratedPmFact>, worded: Wording): string => {
  const [{ fact, refs }] = facts

  if (fact.kind === 'legacy') return facts.length === 1 ? actedOn(refs, worded) : `PM took ${facts.length} actions`

  if (facts.length > 1) {
    const read = readTogether(facts)

    if (read !== undefined) return read
  }

  // SAFETY: the entry under a fact's kind takes that kind of fact.
  const entry = pmSentences[fact.kind] as PmEntry<PmFact>
  const many = facts.length > 1

  const told = (tell: ((fact: PmFact, name: Name) => string | undefined) | undefined) =>
    tell === undefined
      ? undefined
      : shared(facts, item =>
          item.fact.kind === 'legacy' ? '' : (tell(item.fact, naming(item.refs, worded)) ?? '')
        ) || undefined

  const did = many ? `${entry.many(facts.length)}${told(entry.together) ?? ''}` : entry.one(fact, naming(refs, worded))
  const because = told((each, name) => entry.why?.(each, { many, name }))

  return `PM ${did}${because === undefined ? '' : `: ${because}`}`
}

/** Several PM facts of one kind in a row, or one, as a sentence. Raw words a fact carries are never in it. */
export const narratePmFacts = (facts: Group<NarratedPmFact>) => tellPmFacts(facts, nameOf)

/** A part of a sentence: words, or what an entity is called there, for a surface to link. */
export type NarratedPart = string | { readonly ref: EntityRef; readonly name: string }

// Private-use characters, which no name or sentence holds.
const [nameStart, nameEnd] = ['\uE000', '\uE001']

const markedName = new RegExp(`${nameStart}(\\d+)${nameEnd}`, 'u')

/** One PM fact as narratePmFacts tells it, in parts that keep which words name which entity. */
export const narratedPmFactParts = (item: NarratedPmFact): readonly NarratedPart[] =>
  tellPmFacts([item], ref => `${nameStart}${item.refs.indexOf(ref)}${nameEnd}`)
    .split(markedName)
    .flatMap((part, index): readonly NarratedPart[] => {
      if (index % 2 === 0) return part === '' ? [] : [part]

      const ref = item.refs[Number(part)]

      return ref === undefined ? [] : [{ ref, name: nameOf(ref) }]
    })

const endedDetails = (ended: PmRunEnding) => {
  if (ended.kind === 'partial') return [ended.summary]

  const where = ended.step === undefined ? '' : ` in ${ended.step}`
  const child = ended.childErrorClass === undefined ? '' : ` (its Child Run failed with ${ended.childErrorClass})`

  return [`Failed with ${ended.errorClass}${where}${child}`, ended.summary]
}

const causeDetail = (cause: PmCause | undefined) =>
  cause !== undefined && 'detail' in cause ? cause.detail : undefined

/** The raw words a PM fact carries, which its sentence leaves out: for a reader's Details, without what `shown` says. */
export const pmFactDetails = (fact: ReadPmFact, shown: readonly (string | undefined)[] = []): readonly string[] => {
  if (fact.kind === 'legacy') return [fact.text]

  const details = [
    'cause' in fact ? causeDetail(fact.cause) : undefined,
    'detail' in fact ? fact.detail : undefined,
    ...(fact.kind === 'finding' ? [causeDetail(fact.settled)] : []),
    ...('ended' in fact && fact.ended !== undefined ? endedDetails(fact.ended) : []),
    'failure' in fact && 'code' in fact.failure ? `Code: ${fact.failure.code}` : undefined,
    'errorClass' in fact ? `Failed with ${fact.errorClass}` : undefined,
    'dropped' in fact && fact.dropped !== undefined ? `Dropped: ${fact.dropped.join('; ')}` : undefined,
    'decision' in fact ? `Kind of decision: ${word(fact.decision)}` : undefined,
    'recommendation' in fact ? `Recommended: ${fact.recommendation}` : undefined
  ]

  return [...new Set(present(details))].filter(detail => detail !== '' && !shown.includes(detail))
}

const actorName = (actor: NarratedActor | undefined, name: Name) => {
  const entity = actor === undefined ? undefined : actorEntity(actor)

  return entity === undefined ? 'Kitman' : name(entity.kind, entity.id)
}

const runEventSentences: Record<RunEventType, string> = {
  'run.paused': 'paused the Run',
  'run.resumed': 'resumed the Run',
  'run.recovered': 'recovered the Run',
  'run.closed': 'closed the Run',
  'run.update_draft_discarded': "discarded the Run's draft Update: nobody who can approve it may see its Mission"
}

/** Something a Run recorded of itself, as a sentence on that Run's own page. */
export const narrateRunEvent = ({ type, actor, refs }: NarratedRunEvent) => {
  const did = entryOf(runEventSentences, type)
  const by = actor === undefined ? undefined : actorOfRunEvent(actor)

  return did === undefined ? 'Something happened to the Run' : sentence(`${actorName(by, naming(refs))} ${did}`)
}

const milestoneWords = {
  started: 'as its Run started',
  completed: 'as its Run finished',
  failed: 'as its Run failed',
  blocked: 'as its Run was blocked',
  change_request_opened: 'as its ChangeRequest opened',
  merged: 'as its ChangeRequest merged',
  released: 'as a Release shipped it'
}

const editedFields = {
  title: 'its title',
  description: 'its description',
  acceptanceCriteria: 'its Acceptance Criteria',
  promise: 'its Promise',
  outOfScope: 'what is out of scope',
  domain: 'its domain'
}

const counted = (value: JsonValue | undefined, noun: string) => {
  const count = Array.isArray(value) ? value.length : 0

  return count === 0 ? undefined : `${count} ${noun}${count === 1 ? '' : 's'}`
}

const present = (parts: readonly (string | undefined)[]) => parts.filter(part => part !== undefined)

/** By kind and seen from which end, what the Task now is, or no longer is, to the other. */
const relationWords = {
  blocks: 'blocking',
  'blocks inverse': 'blocked by',
  related: 'related to',
  'related inverse': 'related to',
  duplicate: 'a duplicate of',
  'duplicate inverse': 'duplicated by'
}

const relation = ({ otherTask, kind, inverse }: JsonObject, name: Name) => {
  const other = name('task', RuntimeType.isJsonObject(otherTask) ? otherTask.id : undefined)
  const end = `${RuntimeType.isString(kind) ? kind : 'related'}${inverse === true ? ' inverse' : ''}`

  return `${entryOf(relationWords, end) ?? 'related to'} ${other}`
}

type TaskChangeEvent =
  | 'TaskCreated'
  | 'TaskEdited'
  | 'TaskStateChanged'
  | 'TaskPrioritySet'
  | 'TaskAssigned'
  | 'TaskUnassigned'
  | 'TaskRepositorySet'
  | 'TaskLabelsChanged'
  | 'TaskTypeChanged'
  | 'TaskPlanned'
  | 'TaskParentSet'
  | 'TaskReordered'
  | 'TaskRelated'
  | 'TaskUnrelated'
  | 'TaskSnoozed'
  | 'TaskUnsnoozed'
  | 'TaskMovedTeam'
  | 'TriageRuleApplied'

const taskSentences: Record<TaskChangeEvent, (change: JsonObject, name: Name) => string> = {
  TaskCreated: () => 'created the Task',
  TaskEdited: change =>
    `edited ${listed(Object.entries(editedFields).flatMap(([field, words]) => (change[field] === undefined ? [] : [words]))) || 'it'}`,
  TaskStateChanged: (change, name) => `moved it${moveWords(change, name)}`,
  TaskPrioritySet: change =>
    change.to === 'none' ? 'removed its Priority' : `set its Priority to ${word(change.to) ?? 'another'}`,
  TaskAssigned: (change, name) => `assigned it to ${name('person', change.assigneeId)}`,
  TaskUnassigned: (change, name) => `unassigned ${name('person', change.previousAssigneeId)}`,
  TaskRepositorySet: change =>
    change.repoBindingId === undefined ? 'took it out of its repository' : 'put it in a repository',
  TaskLabelsChanged: change => {
    const added = counted(change.added, 'Label')
    const removed = counted(change.removed, 'Label')

    return (
      listed(
        present([
          added === undefined ? undefined : `added ${added}`,
          removed === undefined ? undefined : `removed ${removed}`
        ])
      ) || 'changed its Labels'
    )
  },
  TaskTypeChanged: () => 'changed its Type',
  TaskPlanned: (change, name) => {
    if (change.projectId === undefined) return `took it out of ${name('mission', change.previousProjectId)}`

    if (change.projectId !== change.previousProjectId) return `put it in ${name('mission', change.projectId)}`

    return change.milestoneId === undefined ? 'took it out of its Milestone' : 'put it in a Milestone'
  },
  TaskParentSet: (change, name) =>
    change.parentId === undefined
      ? `took it out of ${name('task', change.previousParentId)}`
      : `made it a sub-task of ${name('task', change.parentId)}`,
  TaskReordered: () => 'reordered it',
  TaskRelated: (change, name) => `marked it as ${relation(change, name)}`,
  TaskUnrelated: (change, name) => `removed that it is ${relation(change, name)}`,
  TaskSnoozed: () => 'snoozed it',
  TaskUnsnoozed: () => 'woke it from its snooze',
  TaskMovedTeam: change => `moved it to another Team, as ${word(change.toKey) ?? 'a new key'}`,
  TriageRuleApplied: () => 'applied a Triage Rule to it'
}

/** A change in a Task's history, as a sentence on that Task's own page. */
export const narrateTaskChange = ({ change, actor, cause, refs }: NarratedTaskChange) => {
  const name = naming(refs)
  const tell = entryOf(taskSentences, change.event)
  const milestone = cause.milestone === undefined ? undefined : entryOf(milestoneWords, cause.milestone)
  const did = tell === undefined ? 'changed the Task' : tell(RuntimeType.toJsonObject(change), name)

  return sentence(`${actorName(actor, name)} ${did}${milestone === undefined ? '' : ` ${milestone}`}`)
}
