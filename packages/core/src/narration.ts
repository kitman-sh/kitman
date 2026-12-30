import { actorEntity, actorOfRunEvent, type EntityKind, type EntityRef } from './entity-ref'
import type { ReadableEventTypeName } from './event-reads'
import type { PmCause, PmFact, PmRunEnding, ReadPmFact } from './pm-fact'
import type { RunEventType } from './run-event'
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

const naming = (refs: readonly EntityRef[]) => (kind: EntityKind, id: JsonValue | undefined) => {
  const ref = refs.find(found => found.kind === kind && found.id === id)

  return ref === undefined ? unnamed[kind] : nameOf(ref)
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

const run = (fact: { readonly runId: string }, name: Name) => name('run', fact.runId)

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
  not_followed: {
    one: () => 'read an update that names no Run',
    many: count => `read ${count} updates that name no Run`
  },
  run_started: {
    one: (fact, name) => `started ${name('run', fact.startedRunId)}`,
    many: count => `started ${count} Runs`,
    why: (fact, { name, many }) => (many ? undefined : `${run(fact, name)} ${endedWords(fact.ended)}`)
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
  child_started: onMission('started driving'),
  child_stopped: onMission('stopped driving'),
  child_paused: onMission('paused its work on'),
  child_resumed: onMission('resumed its work on'),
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
  }
}

const actedOn = (refs: readonly EntityRef[]) =>
  refs.length === 0 ? 'PM took an action' : `PM acted on ${listed(refs.map(nameOf))}`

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

/** Several PM facts of one kind in a row, or one, as a sentence. Raw words a fact carries are never in it. */
export const narratePmFacts = (facts: Group<NarratedPmFact>): string => {
  const [{ fact, refs }] = facts

  if (fact.kind === 'legacy') return facts.length === 1 ? actedOn(refs) : `PM took ${facts.length} actions`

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
      : shared(facts, item => (item.fact.kind === 'legacy' ? '' : (tell(item.fact, naming(item.refs)) ?? ''))) ||
        undefined

  const did = many ? `${entry.many(facts.length)}${told(entry.together) ?? ''}` : entry.one(fact, naming(refs))
  const because = told((each, name) => entry.why?.(each, { many, name }))

  return `PM ${did}${because === undefined ? '' : `: ${because}`}`
}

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
    ...('ended' in fact ? endedDetails(fact.ended) : []),
    ...(fact.kind === 'handed_on' && fact.to === 'person'
      ? [`Kind of decision: ${word(fact.decision)}`, `Recommended: ${fact.recommendation}`]
      : [])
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
