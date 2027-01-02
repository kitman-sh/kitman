import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { NotificationProjectSubject, NotificationProjectUpdateSubject } from './mission-persisted-values'
import { repoTokenSetCommand } from './repo-binding'
import type { WorkspaceNotificationPreferences } from './workspace'
import { RowSubject } from './row-subject'
import { cannotStartWords } from './start-needs'
import { TaskStateCategories } from './task'

export const NotificationKinds = [
  'question_waiting',
  'run_failed',
  'review_ready',
  'no_runner',
  'proposal_waiting',
  'memory_proposed',
  'approval_waiting',
  'assigned',
  'mentioned',
  'commented',
  'state_changed',
  'run_finished',
  'drift_unresolved',
  'run_progress',
  'change_request_update',
  'start_blocked',
  'update_drafted',
  'runner_problem',
  'delivery_conflicted',
  'idea_drafted',
  'gate_ready',
  'forge_tokens_needed',
  'question_rating',
  'agent_rule_flagged',
  'experiment_vetoed'
] as const

export type NotificationKind = (typeof NotificationKinds)[number]

const NotificationTextLength = 500

const NotificationText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(NotificationTextLength))

const clipText = (text: string) =>
  text.length > NotificationTextLength ? `${text.slice(0, NotificationTextLength - 1)}…` : text

const notificationTextKeys = [
  'taskKey',
  'taskTitle',
  'loopTitle',
  'proposalTitle',
  'toolName',
  'workspaceName',
  'cause',
  'state',
  'projectName',
  'runnerName',
  'problem',
  'fix',
  'branch',
  'base',
  'reason',
  'host',
  'requestedHost'
] as const

/** The most files a delivery conflict's Notification names; `moreFiles` counts the rest. */
export const NotificationFilesLength = 100

/** The most repositories a Notification names; `moreRepositories` counts the rest. */
export const NotificationRepositoriesLength = 100

const NotificationFile = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))

/** The facts a Notification's fixed templates render; never Outputs, transcripts, source or secrets. */
export const NotificationPayload = Schema.Struct({
  taskKey: Schema.optionalKey(NotificationText),
  taskTitle: Schema.optionalKey(NotificationText),
  loopTitle: Schema.optionalKey(NotificationText),
  proposalTitle: Schema.optionalKey(NotificationText),
  /** The Code Mode operation a hosted MCP approval waits on. */
  toolName: Schema.optionalKey(NotificationText),
  workspaceName: Schema.optionalKey(NotificationText),
  /** The Question's name, the Run's status, the drifted constraint, or why agents could not start a Task's Run. */
  cause: Schema.optionalKey(NotificationText),
  /** The state a Task moved to, and its category. */
  state: Schema.optionalKey(NotificationText),
  stateCategory: Schema.optionalKey(Schema.Literals(TaskStateCategories)),
  changeRequestUrl: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048))),
  /** What a Run needs that Kitman could not choose, such as its Loop or repository. */
  missing: Schema.optionalKey(Schema.Array(NotificationText).check(Schema.isMaxLength(20))),
  /** The ChangeRequests a person can choose between for a missing `changeRequestId`, as links. */
  choices: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048))).check(Schema.isMaxLength(20))
  ),
  projectId: Schema.optionalKey(Id),
  projectName: Schema.optionalKey(NotificationText),
  /** What a drafted Project Update was written from, since the Update before it. */
  writtenFrom: Schema.optionalKey(
    Schema.Struct({ runs: Schema.Int, taskChanges: Schema.Int, since: Schema.optionalKey(Timestamp) })
  ),
  runnerName: Schema.optionalKey(NotificationText),
  /** A Runner Problem and the one command or action that fixes it. */
  problem: Schema.optionalKey(NotificationText),
  fix: Schema.optionalKey(NotificationText),
  /** A Project's or Milestone's target branch, and the branch it delivers into. */
  branch: Schema.optionalKey(NotificationText),
  base: Schema.optionalKey(NotificationText),
  /** The files a delivery conflict is on, each whole, and how many more it is on than these. */
  files: Schema.optionalKey(Schema.Array(NotificationFile).check(Schema.isMaxLength(NotificationFilesLength))),
  moreFiles: Schema.optionalKey(Schema.Int),
  /** A forge's host, the repositories there that need tokens and how many more, and when Runners stop without them. */
  host: Schema.optionalKey(NotificationText),
  repositories: Schema.optionalKey(
    Schema.Array(NotificationText).check(Schema.isMaxLength(NotificationRepositoriesLength))
  ),
  moreRepositories: Schema.optionalKey(Schema.Int),
  endsAt: Schema.optionalKey(Timestamp),
  /** Why a Mission's PM passed a Question on to its person, or which Runners a Run waits for. */
  reason: Schema.optionalKey(NotificationText),
  /** The network host an agent asks for, while its Run works on. */
  requestedHost: Schema.optionalKey(NotificationText),
  /** The Run a Notification about another subject came from, for a recipient who may read it. */
  runId: Schema.optionalKey(Id)
})

export type NotificationPayload = (typeof NotificationPayload)['Type']

/**
 * A stored payload with its text clipped to what NotificationPayload admits. Writers never checked the length, so one
 * long cause, such as a drifted constraint's, would otherwise fail the whole Inbox.
 */
export const readableNotificationPayload = (payload: NotificationPayload): NotificationPayload => {
  const clipped = { ...payload }

  for (const key of notificationTextKeys) {
    const text = payload[key]

    if (text !== undefined) clipped[key] = clipText(text)
  }

  if (payload.missing !== undefined) clipped.missing = payload.missing.map(clipText)

  if (payload.repositories !== undefined) clipped.repositories = payload.repositories.map(clipText)

  if (payload.files !== undefined) {
    const named = payload.files.filter(file => file.length > 0)
    const files = named.slice(0, NotificationFilesLength).map(file => file.slice(0, 1024))

    clipped.files = files
    const more = (payload.moreFiles ?? 0) + named.length - files.length

    if (more > 0) clipped.moreFiles = more
  }

  return clipped
}

export const NotificationSubject = Schema.Struct({
  kind: Schema.Union([
    Schema.Literal('task'),
    Schema.Literal('run'),
    Schema.Literal('proposal'),
    Schema.Literal('memory'),
    Schema.Literal('mcp_approval'),
    NotificationProjectUpdateSubject,
    Schema.Literal('runner'),
    NotificationProjectSubject,
    Schema.Literal('forge_connection'),
    Schema.Literal('agent_rule'),
    Schema.Literal('experiment')
  ]),
  id: Id
})

export const Notification = Schema.Struct({
  id: Id,
  workspaceId: Id,
  recipientUserId: Id,
  kind: Schema.Literals(NotificationKinds),
  subject: NotificationSubject,
  /** Empty when Kitman acted. */
  actorId: Schema.optionalKey(Id),
  actorName: Schema.optionalKey(Schema.String),
  payload: NotificationPayload,
  title: Schema.String,
  body: Schema.String,
  link: Schema.String,
  createdAt: Timestamp,
  readAt: Schema.optionalKey(Timestamp)
})

export type Notification = (typeof Notification)['Type']

export const InboxActions = ['answer', 'review', 'decide', 'retry', 'runner_offline', 'start'] as const

export const InboxFilters = ['inbox', 'unread', 'snoozed', 'done'] as const

export type InboxFilter = (typeof InboxFilters)[number]

/** One subject's Notifications for its recipient, newest first; the item a person works in their Inbox. */
export const InboxItem = Schema.Struct({
  /** The subject with its status now; one that is no Run, Task or Runner, or that its reader may not see, has none. */
  subject: Schema.Struct({ ...NotificationSubject.fields, ...RowSubject.fields }),
  /** What the item asks of its recipient, until it is done. */
  action: Schema.optionalKey(Schema.Literals(InboxActions)),
  unread: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  latestAt: Timestamp,
  doneAt: Schema.optionalKey(Timestamp),
  snoozedUntil: Schema.optionalKey(Timestamp),
  notifications: Schema.Array(Notification).check(Schema.isMinLength(1))
})

export type InboxItem = (typeof InboxItem)['Type']

export const InboxList = Schema.Struct({ items: Schema.Array(InboxItem) })

export type InboxList = (typeof InboxList)['Type']

/** How many items the Inbox shows, and how many of them have something unread. */
export const InboxCounts = Schema.Struct({
  items: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  unread: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})

export type InboxCounts = (typeof InboxCounts)['Type']

const InboxSubjectList = Schema.Array(NotificationSubject).check(Schema.isMinLength(1), Schema.isMaxLength(100))

export const InboxSubjects = Schema.Struct({ subjects: InboxSubjectList })

export type InboxSubjects = (typeof InboxSubjects)['Type']

export const InboxSnooze = Schema.Struct({ subjects: InboxSubjectList, until: Timestamp })

export type InboxSnooze = (typeof InboxSnooze)['Type']

export const InboxUnsubscribe = Schema.Struct({
  taskIds: Schema.Array(Id).check(Schema.isMinLength(1), Schema.isMaxLength(100))
})

export type InboxUnsubscribe = (typeof InboxUnsubscribe)['Type']

export const notificationPreferenceOf = (kind: NotificationKind): keyof WorkspaceNotificationPreferences =>
  kind === 'run_finished' || kind === 'review_ready' ? 'workReadyForReview' : 'decisionsRequiringAttention'

export type RenderedNotification = Pick<Notification, 'title' | 'body' | 'link'>

const failedWord = (cause: string | undefined) =>
  cause === 'expired' ? 'expired' : cause === 'canceled' ? 'canceled' : 'failed'

/**
 * The `cause` a `review_ready` shows when a Run waits on a person's approval of a ChangeRequest's head, and a
 * Runner's `no_runner` when a deploy to it waits on one of its deploy files.
 */
export const awaitingApproval = 'approval'

/** The `cause` a `review_ready` shows when a Run ended with work left and its Task's ChangeRequest still open. */
export const workLeftOpen = 'partial'

/** The `cause` a `run_finished` has when the Run dropped its change, for the `reason` it gives. */
export const changeDiscarded = 'discarded'

const deliveryConflictWords = (loop: string, payload: NotificationPayload) => {
  if (payload.files === undefined)
    return `${loop} could not settle it. It ran in a Team you are not in; ask that Team which files conflict.`

  const more = payload.moreFiles === undefined ? '' : `, and ${payload.moreFiles} more the Run names`

  return payload.files.length === 0
    ? `${loop} could not settle it, and merging it in named no files.`
    : `${loop} could not settle it. It conflicts on ${payload.files.join(', ')}${more}.`
}

const forgeTokensNeededWords = (payload: NotificationPayload) => {
  const named = payload.repositories ?? []
  const more = payload.moreRepositories ?? 0

  const repositories = [
    ...named,
    ...(more === 0 ? [] : [`${more} ${named.length === 0 ? '' : 'more '}you may not see here`])
  ].join(', ')

  const day =
    payload.endsAt === undefined
      ? '30 days from now'
      : new Date(payload.endsAt).toLocaleDateString('en-US', {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
          timeZone: 'UTC'
        })

  return `Kitman cannot make tokens there, so each repository needs one for fetch and one for push: ${repositories}. Until ${day} Runners still get the connection's own token; after that a transfer without one fails. Enter each with ${repoTokenSetCommand('<repository>', 'fetch|push')}.`
}

export const renderNotification = (notification: {
  readonly kind: NotificationKind
  readonly subject: (typeof NotificationSubject)['Type']
  readonly payload: NotificationPayload
}): RenderedNotification => {
  const { payload, subject } = notification

  const task = [payload.taskKey, payload.taskTitle].filter(part => part !== undefined).join(' ')

  const about = (sentence: string) =>
    task === '' ? sentence : `${task}: ${sentence[0]?.toLowerCase()}${sentence.slice(1)}`

  const loop = payload.loopTitle ?? 'The Run'

  const runLink = `/runs/${subject.id}`
  const runnerLink = `/runners?runner=${encodeURIComponent(subject.id)}`

  const taskNews = (body: string) => ({
    title: task === '' ? 'A Task' : task,
    body,
    link: `/work/tasks/${encodeURIComponent(payload.taskKey ?? subject.id)}`
  })

  switch (notification.kind) {
    case 'question_waiting':
      if (payload.requestedHost !== undefined)
        return {
          title: `${loop} asks to reach a host`,
          body: about(
            `The Step "${payload.cause ?? 'a Step'}" asks to reach ${payload.requestedHost}, and works on meanwhile.`
          ),
          link: runLink
        }

      return {
        title: `${loop} is waiting on your answer`,
        body: about(
          `The Question "${payload.cause ?? 'a question'}" is open.${payload.reason === undefined ? '' : ` The PM passed it to you: ${payload.reason}`}`
        ),
        link: runLink
      }
    case 'run_failed':
      return {
        title: `${loop} ${failedWord(payload.cause)}`,
        body: about(`The Run ${failedWord(payload.cause)}.`),
        link: runLink
      }
    case 'review_ready':
      if (payload.cause === awaitingApproval)
        return {
          title: `${loop} is waiting on your approval`,
          body: about('The ChangeRequest waits on a person to approve its head.'),
          link: runLink
        }

      if (payload.cause === workLeftOpen)
        return {
          title: `${loop} stopped with work left`,
          body: about('Its ChangeRequest is still open and waits on you to take it on.'),
          link: runLink
        }

      return {
        title: `${loop} is ready for review`,
        body: about('The ChangeRequest is ready for review.'),
        link: payload.changeRequestUrl ?? runLink
      }
    case 'no_runner':
      // Its recipient may not read the Run.
      if (subject.kind === 'runner')
        return {
          title: `A deploy is waiting for ${payload.cause === awaitingApproval ? 'approval' : 'a Runner'}`,
          body: payload.reason ?? 'No eligible Runner is online.',
          link: runnerLink
        }

      return {
        title: `${loop} is waiting for a Runner`,
        body: about(payload.reason ?? 'No eligible Runner is online.'),
        link: runLink
      }
    case 'run_finished':
      if (payload.cause === changeDiscarded)
        return {
          title: `${loop} left no change`,
          body: about(payload.reason ?? 'The Run dropped its change.'),
          link: runLink
        }

      return { title: `${loop} finished`, body: about('The Run completed.'), link: runLink }
    case 'drift_unresolved':
      if (payload.cause === 'alignment')
        return {
          title: `${loop} finished not aligned`,
          body: about('The Run did not do what its Intent asked.'),
          link: runLink
        }

      return {
        title: `${loop} drifted`,
        body: about(`"${payload.cause ?? 'a constraint'}" is unresolved.`),
        link: runLink
      }
    case 'proposal_waiting':
      if (subject.kind === 'memory')
        return {
          title: payload.proposalTitle ?? 'Proposed Memory',
          body: 'Proposed Memory is waiting on your review.',
          link: `/knowledge?memory=${encodeURIComponent(subject.id)}`
        }

      return {
        title: payload.proposalTitle ?? 'A Proposal',
        body: 'A Proposal is waiting on your decision.',
        link: '/knowledge?tab=proposals'
      }
    case 'memory_proposed':
      return {
        title:
          payload.proposalTitle === undefined ? 'Proposed Memory' : `Proposed Memory about ${payload.proposalTitle}`,
        body: 'Proposed Memory is waiting on your review.',
        link: `/inbox?item=${encodeURIComponent(`memory:${subject.id}`)}`
      }
    case 'approval_waiting':
      return {
        title: `${payload.toolName ?? 'An MCP tool'} is waiting on your approval`,
        body: `An agent's call in ${payload.workspaceName ?? 'this Workspace'} runs once someone approves it.`,
        link: `/inbox?item=${encodeURIComponent(`mcp_approval:${subject.id}`)}`
      }
    case 'assigned':
      return taskNews('Assigned to you.')
    case 'mentioned':
      return taskNews('You were mentioned.')
    case 'commented':
      return taskNews('New comment.')
    case 'state_changed':
      return taskNews(payload.state === undefined ? 'Its state changed.' : `Moved to ${payload.state}.`)
    case 'run_progress':
      return taskNews(`${loop} ${runProgress.get(payload.cause ?? '') ?? 'moved on'}.`)
    case 'change_request_update':
      return taskNews(changeRequestUpdates.get(payload.cause ?? '') ?? 'Its ChangeRequest changed.')
    case 'runner_problem':
      return {
        title: `${payload.runnerName ?? 'A Runner'} needs attention`,
        body: [payload.problem, payload.fix].filter(part => part !== undefined).join(' '),
        link: runnerLink
      }
    case 'start_blocked':
      return taskNews(
        `Agents could not pick it up: ${cannotStartWords({ missing: payload.missing ?? [], ...(payload.cause === undefined ? undefined : { reason: payload.cause }) })}${payload.choices === undefined ? '' : `, one of ${payload.choices.join(', ')}`}.`
      )
    case 'delivery_conflicted':
      return {
        title: `${payload.projectName ?? 'A Mission'}: ${payload.branch ?? 'its branch'} conflicts with ${payload.base ?? 'the branch it delivers into'}`,
        body: deliveryConflictWords(loop, payload),
        link:
          payload.changeRequestUrl ??
          (payload.runId === undefined
            ? `/missions/${encodeURIComponent(payload.projectId ?? subject.id)}`
            : `/runs/${payload.runId}`)
      }
    case 'idea_drafted':
      return {
        title: 'An agent drafted an idea for Kitman',
        body: about(`${loop} drafted it; read, edit and send it as your own, or discard it.`),
        link: '/settings/feedback'
      }
    case 'gate_ready':
      return {
        title: `Gate ready: ${payload.projectName ?? 'a Mission'}`,
        body: 'Every other Task of the Mission is released, so its gate Task can start.',
        link: `/missions/${encodeURIComponent(payload.projectId ?? subject.id)}`
      }
    case 'forge_tokens_needed':
      return {
        title: `Runners need tokens for ${payload.host ?? 'a GitLab connection'}`,
        body: forgeTokensNeededWords(payload),
        link: '/settings/forges'
      }
    case 'question_rating':
      return {
        title: `${loop}: was this yours to decide?`,
        body: about(
          `The PM put the Question "${payload.cause ?? 'a question'}" to you, and it is answered. Rate whether it was yours to decide.`
        ),
        link: runLink
      }
    case 'update_drafted':
      return {
        title: `${payload.projectName ?? 'A Mission'}: a draft Update is ready for you`,
        body: writtenFromText(payload.writtenFrom),
        link: `/missions/${encodeURIComponent(payload.projectId ?? '')}`
      }
    case 'agent_rule_flagged':
      return {
        title: `Agent Rule flagged: ${payload.cause ?? subject.id}`,
        body:
          payload.reason === undefined
            ? 'An Agent Rule names an Agent or skill your Kits no longer provide.'
            : agentRuleFlagReasonText(payload.reason),
        link: '/loops/-/agents'
      }
    case 'experiment_vetoed':
      return {
        title: `Experiment vetoed: ${payload.cause ?? subject.id}`,
        body:
          payload.reason ??
          'A guardrail showed the challenger arm worse than baseline by more than its margin; units now route to baseline.',
        link: `/loops/-/agents/experiments/${encodeURIComponent(subject.id)}`
      }
  }
}

const agentRuleFlagLabels = new Map([
  ['agent_missing', 'Agent'],
  ['skill_missing', 'skill']
])

const agentRuleFlagReasonText = (reason: string): string => {
  const parts = reason.split(', ').map(part => {
    const match = /^(agent_missing|skill_missing): (.+)$/.exec(part)

    if (match === null) return undefined

    const label = agentRuleFlagLabels.get(match[1] ?? '')

    return label === undefined ? undefined : `missing ${label} "${match[2]}"`
  })

  if (parts.length > 0 && parts.every(part => part !== undefined))
    return `Names ${parts.join(', ')}, which no Kit provides.`

  return `No Kit provides ${reason}.`
}

const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

export const writtenFromText = (from: NotificationPayload['writtenFrom']) => {
  if (from === undefined) return "Written from the Project's recent work."

  const since =
    from.since === undefined
      ? 'the Project began'
      : new Date(from.since).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })

  return `Written from ${counted(from.runs, 'Run')} and ${counted(from.taskChanges, 'Task change')} since ${since}.`
}

const runProgress = new Map([
  ['started', 'started'],
  ['completed', 'completed'],
  ['failed', 'failed'],
  ['canceled', 'was canceled'],
  ['expired', 'expired']
])

const changeRequestUpdates = new Map([
  ['opened', 'Its ChangeRequest opened.'],
  ['approved', 'Its ChangeRequest was approved.'],
  ['changes_requested', 'Changes were requested on its ChangeRequest.'],
  ['merged', 'Its ChangeRequest merged.'],
  ['closed', 'Its ChangeRequest closed.']
])
