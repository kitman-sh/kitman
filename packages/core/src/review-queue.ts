import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { ReadQuestion } from './loop'
import { Memory } from './memory'
import type { RunProjectedStatus, TaskProjectedStatus } from './projected-status'
import { RowSubject } from './row-subject'

export const ReviewQueueKinds = ['change_request', 'plan', 'question', 'memory'] as const

export type ReviewQueueKind = (typeof ReviewQueueKinds)[number]

const ReviewQueueTask = Schema.Struct({ id: Id, key: Schema.String, title: Schema.String })

const ReviewQueueRun = Schema.Struct({ id: Id, loopId: Schema.String, loopTitle: Schema.String })

/** Who waits on the answer: a Run, for the person who started it, or whoever proposed a Memory. */
const ReviewQueueAsker = Schema.Struct({
  kind: Schema.Literals(['run', 'person', 'agent']),
  name: Schema.String,
  onBehalfOf: Schema.optionalKey(Schema.String)
})

const ReviewQueueChangeRequest = Schema.Struct({
  id: Id,
  title: Schema.String,
  url: Schema.String,
  status: Schema.Literals(['draft', 'open']),
  /** The head the waiting Run asks a person to approve. */
  head: Schema.optionalKey(Schema.String)
})

/** One thing waiting on a person: a ChangeRequest to approve, a plan to review, a Question or a proposed Memory. */
export const ReviewQueueItem = Schema.Struct({
  /** `change_request:<id>`, `question:<id>` or `memory:<id>`. */
  key: Schema.String,
  kind: Schema.Literals(ReviewQueueKinds),
  title: Schema.String,
  /** Empty for a Memory, which is about itself, whatever Run proposed it or Task it is for. */
  subject: RowSubject,
  task: Schema.optionalKey(ReviewQueueTask),
  run: Schema.optionalKey(ReviewQueueRun),
  askedBy: ReviewQueueAsker,
  askedAt: Timestamp,
  changeRequest: Schema.optionalKey(ReviewQueueChangeRequest),
  /** A plan's or a Run's open Question. */
  question: Schema.optionalKey(ReadQuestion),
  memory: Schema.optionalKey(Memory)
})

/** Everything waiting on a person across their Teams, oldest first. */
export const ReviewQueue = Schema.Struct({ items: Schema.Array(ReviewQueueItem) })

export type ReviewQueueItem = (typeof ReviewQueueItem)['Type']

export type ReviewQueue = (typeof ReviewQueue)['Type']

type QueueRun = (typeof ReviewQueueRun)['Type'] & { readonly taskId?: string; readonly requestedByUserId?: string }

export type ReviewQueueSnapshot = {
  readonly tasks: readonly (typeof ReviewQueueTask)['Type'][]
  readonly runs: readonly QueueRun[]
  /** The projected statuses of `tasks` and `runs`, by id. */
  readonly statuses: {
    readonly tasks: ReadonlyMap<string, TaskProjectedStatus>
    readonly runs: ReadonlyMap<string, RunProjectedStatus>
  }
  readonly people: readonly { readonly id: string; readonly name: string }[]
  /** Open Questions. */
  readonly questions: readonly ReadQuestion[]
  /** Runs that stored a plan, whose Questions review it. */
  readonly planRunIds: readonly string[]
  /** Open ChangeRequests, each with the Run that asks a person to approve it, or opened it. */
  readonly changeRequests: readonly {
    readonly runId?: string
    readonly taskId?: string
    /** The person who opened it, when no Run did. */
    readonly openedByUserId?: string
    /** When a Run began waiting on its approval, else when it was opened. */
    readonly askedAt: string
    /** The head the waiting Run asks a person to approve. */
    readonly head?: string
    /** The ChangeRequest's own head, the one under review when known. */
    readonly currentHead?: string
    readonly changeRequest: Omit<(typeof ReviewQueueChangeRequest)['Type'], 'head'>
    readonly reviews: readonly PersonReview[]
  }[]
  /** Proposed Memory the person may review. */
  readonly memories: readonly Memory[]
}

type PersonReview = {
  readonly outcome: string
  readonly headCommitSha?: string
  readonly createdAt: string
}

const someone = 'A person'

/**
 * A person approving or requesting changes settles a ChangeRequest's review until its head moves; with no head known,
 * any such review since it was asked does.
 */
const reviewedByPerson = (
  asked: { readonly head?: string; readonly askedAt: string },
  reviews: readonly PersonReview[]
) =>
  reviews.some(
    review =>
      (review.outcome === 'approved' || review.outcome === 'changes_requested') &&
      (asked.head === undefined
        ? review.createdAt >= asked.askedAt
        : review.headCommitSha?.toLowerCase() === asked.head.toLowerCase())
  )

/** Builds the review queue from what waits on a person; it stores nothing, so an item leaves once it is resolved. */
export const buildReviewQueue = (snapshot: ReviewQueueSnapshot): ReviewQueue => {
  const tasks = new Map(snapshot.tasks.map(task => [task.id, task]))
  const runs = new Map(snapshot.runs.map(run => [run.id, run]))
  const people = new Map(snapshot.people.map(person => [person.id, person.name]))
  const plans = new Set(snapshot.planRunIds)

  const personName = (userId: string) => people.get(userId) ?? someone

  const ofRun = (runId: string | undefined) => {
    const run = runId === undefined ? undefined : runs.get(runId)

    if (run === undefined) return undefined

    const task = run.taskId === undefined ? undefined : tasks.get(run.taskId)

    return {
      run: { id: run.id, loopId: run.loopId, loopTitle: run.loopTitle },
      ...(task === undefined ? undefined : { task }),
      askedBy: {
        kind: 'run' as const,
        name: run.loopTitle,
        ...(run.requestedByUserId === undefined ? undefined : { onBehalfOf: personName(run.requestedByUserId) })
      }
    }
  }

  const subjectOf = (runId: string | undefined, taskId: string | undefined): RowSubject => {
    const run = runId === undefined ? undefined : snapshot.statuses.runs.get(runId)
    const task = taskId === undefined ? undefined : snapshot.statuses.tasks.get(taskId)

    return { ...(run === undefined ? undefined : { run }), ...(task === undefined ? undefined : { task }) }
  }

  const items: ReviewQueueItem[] = []

  for (const question of snapshot.questions) {
    const about = ofRun(question.runId)
    const task = question.taskId === undefined ? about?.task : (tasks.get(question.taskId) ?? about?.task)

    items.push({
      key: `question:${question.id}`,
      kind: plans.has(question.runId) ? 'plan' : 'question',
      title: question.prompt,
      subject: subjectOf(about?.run.id, task?.id),
      ...(about === undefined ? undefined : { run: about.run }),
      ...(task === undefined ? undefined : { task }),
      askedBy: about?.askedBy ?? { kind: 'run', name: 'A Run' },
      askedAt: question.createdAt,
      question
    })
  }

  for (const waiting of snapshot.changeRequests) {
    // A push moves the review on, whatever head a Run still awaits.
    const head = waiting.currentHead ?? waiting.head

    if (reviewedByPerson({ askedAt: waiting.askedAt, ...(head === undefined ? undefined : { head }) }, waiting.reviews))
      continue

    const about = ofRun(waiting.runId)
    const task = (waiting.taskId === undefined ? undefined : tasks.get(waiting.taskId)) ?? about?.task

    items.push({
      key: `change_request:${waiting.changeRequest.id}`,
      kind: 'change_request',
      title: waiting.changeRequest.title,
      subject: subjectOf(about?.run.id, task?.id),
      ...(task === undefined ? undefined : { task }),
      ...(about === undefined ? undefined : { run: about.run }),
      askedBy:
        about?.askedBy ??
        (waiting.openedByUserId === undefined
          ? { kind: 'run', name: 'A Run' }
          : { kind: 'person', name: personName(waiting.openedByUserId) }),
      askedAt: waiting.askedAt,
      changeRequest: { ...waiting.changeRequest, ...(waiting.head === undefined ? undefined : { head: waiting.head }) }
    })
  }

  for (const memory of snapshot.memories) {
    const about = memory.sourceType === 'run' ? ofRun(memory.sourceId) : undefined
    const task = memory.scopeType === 'task' ? tasks.get(memory.scopeId) : about?.task

    const proposer =
      about?.askedBy ??
      (memory.createdByActorType === 'agent'
        ? { kind: 'agent' as const, name: 'An agent' }
        : { kind: 'person' as const, name: personName(memory.createdByActorId) })

    items.push({
      key: `memory:${memory.id}`,
      kind: 'memory',
      title: memory.content,
      subject: {},
      ...(task === undefined ? undefined : { task }),
      ...(about === undefined ? undefined : { run: about.run }),
      askedBy: proposer,
      askedAt: memory.createdAt,
      memory
    })
  }

  return {
    items: items.sort((left, right) => left.askedAt.localeCompare(right.askedAt) || left.key.localeCompare(right.key))
  }
}
