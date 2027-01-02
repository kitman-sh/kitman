import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { ProjectedRun, ReadQuestion, Run, RunDisplay, RunDisplayStates, RunStatus } from './loop'
import { RunProjectedStatus } from './projected-status'

const MyTeamsTask = Schema.Struct({
  id: Id,
  teamId: Schema.optionalKey(Id),
  title: Schema.String,
  key: Schema.String,
  team: Schema.Struct({ id: Id, key: Schema.String, name: Schema.String }),
  state: Schema.Struct({ name: Schema.String, category: Schema.String })
})

/** A ChangeRequest on a card: once per Task it delivers, or on the card of the Run that opened it when it has none. */
const TaskChangeRequest = Schema.Struct({
  id: Id,
  taskId: Schema.optionalKey(Id),
  runId: Schema.optionalKey(Id),
  title: Schema.String,
  url: Schema.String,
  status: Schema.Union([
    Schema.Literal('draft'),
    Schema.Literal('open'),
    Schema.Literal('closed'),
    Schema.Literal('merged')
  ])
})

const MyTeamsProposal = Schema.Struct({ id: Id, taskId: Id, title: Schema.String })

const MyTeamsRun = ProjectedRun.mapFields(fields => ({ ...fields, display: RunDisplay }))

export const MyTeamsCard = Schema.Struct({
  /** The Task's id, or `run:<id>` for a Run with no Task. */
  id: Schema.String,
  teamId: Schema.optionalKey(Id),
  task: Schema.optionalKey(MyTeamsTask),
  /** Newest first. */
  runs: Schema.Array(MyTeamsRun),
  questions: Schema.Array(ReadQuestion),
  changeRequests: Schema.Array(TaskChangeRequest),
  proposals: Schema.Array(MyTeamsProposal),
  updatedAt: Timestamp
})

/** The Inbox's My Teams view: what needs a human and what is moving, across a person's Teams. */
export const MyTeams = Schema.Struct({
  needsYou: Schema.Array(MyTeamsCard),
  waitingOnYou: Schema.Array(MyTeamsCard),
  working: Schema.Array(MyTeamsCard),
  finished: Schema.Array(MyTeamsCard)
})

/** A Task's Runs, newest first, with what each one waits on and made; the Task's ChangeRequests beside them. */
export const TaskRuns = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      run: Run,
      display: RunDisplay,
      projectedStatus: RunProjectedStatus,
      /** The worst node status of each Run graph column, as the Runs list draws it. */
      miniGraph: Schema.Array(Schema.Literals(RunDisplayStates)),
      loop: Schema.Struct({ id: Schema.String, title: Schema.String, outcome: Schema.optionalKey(Schema.String) }),
      /** Open, oldest first. */
      questions: Schema.Array(ReadQuestion),
      artifacts: Schema.Array(Schema.Struct({ id: Id, kind: Schema.String, title: Schema.String })),
      /** How many verifications the Run recorded. */
      evidence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
    })
  ),
  changeRequests: Schema.Array(TaskChangeRequest)
})

export type TaskRuns = (typeof TaskRuns)['Type']

/** The Loop working on a Task: its most recently started unsettled top-level Run. */
export const TaskAgent = Schema.Struct({
  runId: Id,
  loop: Schema.Struct({ id: Schema.String, title: Schema.String }),
  display: RunDisplay,
  projectedStatus: RunProjectedStatus
})

export type TaskAgent = (typeof TaskAgent)['Type']

/** Hands a Task to a Loop: starts a Run of it on the Task, owned by the person who assigns it. */
export const TaskLoopAssignment = Schema.Struct({
  loop: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  /** As on `RunStart`. */
  overrideBlockers: Schema.optionalKey(Schema.Boolean)
})

export type TaskLoopAssignment = (typeof TaskLoopAssignment)['Type']

/** The newest Run of each Task that has one, and the Task's agent while it has one. */
export const LatestTaskRuns = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      taskId: Id,
      runId: Id,
      status: RunStatus,
      display: RunDisplay,
      projectedStatus: RunProjectedStatus,
      agent: Schema.optionalKey(TaskAgent)
    })
  )
})

export type LatestTaskRuns = (typeof LatestTaskRuns)['Type']

export type MyTeamsCard = (typeof MyTeamsCard)['Type']

export type MyTeams = (typeof MyTeams)['Type']

export type MyTeamsSnapshot = {
  readonly now: string
  /** How long a settled Run stays in Finished; a week when left out. */
  readonly finishedWithinMillis?: number
  readonly tasks: readonly (typeof MyTeamsTask)['Type'][]
  /** Top-level Runs, with what each waits on. */
  readonly runs: readonly (typeof MyTeamsRun)['Type'][]
  readonly questions: readonly ReadQuestion[]
  /** With when each last changed. */
  readonly changeRequests: readonly ((typeof TaskChangeRequest)['Type'] & { readonly updatedAt: string })[]
  /** Proposals still waiting on a decision. */
  readonly proposals: readonly (typeof MyTeamsProposal)['Type'][]
  /** Top-level Runs with an escalated Drift Report, their own or a Child Run's. */
  readonly escalatedRunIds: readonly string[]
}

const week = 7 * 24 * 60 * 60 * 1000

const needsYou: readonly Run['status'][] = ['failed', 'canceled', 'expired']

const unsettled: readonly Run['status'][] = ['pending', 'running', 'blocked']

/** A Task in these leaves Working even while a Run of it is still unsettled. */
const settledTaskStates: readonly string[] = ['completed', 'canceled']

const newestFirst = <A>(items: readonly A[], at: (item: A) => string) =>
  [...items].sort((left, right) => at(right).localeCompare(at(left)))

const groupBy = <A>(items: readonly A[], key: (item: A) => string | undefined) => {
  const groups = new Map<string, A[]>()

  for (const item of items) {
    const group = key(item)

    if (group === undefined) continue
    const members = groups.get(group)

    if (members === undefined) groups.set(group, [item])
    else members.push(item)
  }

  return groups
}

type CardFacts = {
  readonly latest: Run | undefined
  readonly asks: boolean
  readonly decides: boolean
  readonly reviewable: boolean
  readonly escalated: boolean
  readonly finishedAfter: number
  readonly taskSettled: boolean
}

/** An open ChangeRequest keeps its card in view: nothing else may leave it waiting unseen. */
const sectionOf = (card: CardFacts): keyof MyTeams | undefined =>
  placedSectionOf(card) ?? (card.reviewable ? 'waitingOnYou' : undefined)

/** A closed latest Run settles the card whatever the engine left it waiting on. */
const placedSectionOf = (card: CardFacts): keyof MyTeams | undefined => {
  const { latest } = card

  if (card.asks) return 'needsYou'

  if (latest?.closure !== undefined) {
    if (card.decides) return 'waitingOnYou'

    return Date.parse(latest.closure.closedAt) >= card.finishedAfter ? 'finished' : undefined
  }

  if (card.escalated || (latest !== undefined && needsYou.includes(latest.status))) return 'needsYou'

  if (latest?.status === 'completed' && latest.alignment?.verdict === 'not_aligned') return 'needsYou'

  if (card.decides || (latest?.status === 'completed' && card.reviewable)) return 'waitingOnYou'

  if (latest === undefined) return undefined

  if (unsettled.includes(latest.status)) {
    if (!card.taskSettled) return 'working'

    return Date.parse(latest.updatedAt) >= card.finishedAfter ? 'finished' : undefined
  }

  return latest.status === 'completed' && Date.parse(latest.completedAt ?? latest.updatedAt) >= card.finishedAfter
    ? 'finished'
    : undefined
}

/** Derives the My Teams view from canonical state; it stores nothing, so nothing on it needs acknowledging. */
export const buildMyTeams = (snapshot: MyTeamsSnapshot): MyTeams => {
  const cardIdOf = (run: Run) => run.taskId ?? `run:${run.id}`
  const tasks = new Map(snapshot.tasks.map(task => [task.id, task]))
  const runs = groupBy(snapshot.runs, cardIdOf)

  const questions = groupBy(snapshot.questions, question => question.taskId ?? `run:${question.runId}`)

  const changeRequests = groupBy(
    snapshot.changeRequests,
    changeRequest => changeRequest.taskId ?? `run:${changeRequest.runId}`
  )

  const proposals = groupBy(snapshot.proposals, proposal => proposal.taskId)
  const escalated = new Set(snapshot.escalatedRunIds)
  const finishedAfter = Date.parse(snapshot.now) - (snapshot.finishedWithinMillis ?? week)
  const needsYouCards: MyTeamsCard[] = []
  const waitingOnYouCards: MyTeamsCard[] = []
  const workingCards: MyTeamsCard[] = []
  const finishedCards: MyTeamsCard[] = []

  const myTeams = {
    needsYou: needsYouCards,
    waitingOnYou: waitingOnYouCards,
    working: workingCards,
    finished: finishedCards
  }

  for (const id of new Set([...runs.keys(), ...questions.keys(), ...proposals.keys(), ...changeRequests.keys()])) {
    const task = tasks.get(id)
    const cardRuns = newestFirst(runs.get(id) ?? [], run => run.createdAt)
    const latest = cardRuns[0]

    const teamId = latest === undefined ? (task?.teamId ?? questions.get(id)?.[0]?.teamId) : latest.teamId

    const cardQuestions = questions.get(id) ?? []
    const changeRequestEntries = changeRequests.get(id) ?? []
    const cardChangeRequests = changeRequestEntries.map(({ updatedAt: _updatedAt, ...changeRequest }) => changeRequest)
    const cardProposals = proposals.get(id) ?? []

    const section = sectionOf({
      latest,
      asks: cardQuestions.length > 0,
      decides: cardProposals.length > 0,
      reviewable: cardChangeRequests.some(entry => entry.status === 'draft' || entry.status === 'open'),
      escalated: latest !== undefined && escalated.has(latest.id),
      finishedAfter,
      taskSettled: task !== undefined && settledTaskStates.includes(task.state.category)
    })

    if (section === undefined) continue

    myTeams[section].push({
      id,
      ...(teamId === undefined ? undefined : { teamId }),
      ...(task === undefined ? undefined : { task }),
      runs: cardRuns,
      questions: cardQuestions,
      changeRequests: cardChangeRequests,
      proposals: cardProposals,
      updatedAt:
        newestFirst(
          [...cardRuns.map(run => run.updatedAt), ...cardQuestions.map(entry => entry.updatedAt)],
          at => at
        )[0] ??
        newestFirst(
          (changeRequests.get(id) ?? []).map(entry => entry.updatedAt),
          at => at
        )[0] ??
        snapshot.now
    })
  }

  return {
    needsYou: newestFirst(myTeams.needsYou, card => card.updatedAt),
    waitingOnYou: newestFirst(myTeams.waitingOnYou, card => card.updatedAt),
    working: newestFirst(myTeams.working, card => card.updatedAt),
    finished: newestFirst(myTeams.finished, card => card.updatedAt)
  }
}
