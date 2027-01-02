import type { ReviewQueueItem } from '@kitman/core'
import { LiveEventTypes } from '@kitman/core/browser'
import { answerLabel } from '@kitman/core/question-choices'
import { reviewedRevision } from './plan-review'
import { questionView } from './questionnaire'

export const reviewQueueShortcuts = [
  { key: 'j', label: 'J', command: 'next', does: 'Show the next item', control: 'Click an item in the queue' },
  { key: 'k', label: 'K', command: 'previous', does: 'Show the previous item', control: 'Click an item in the queue' },
  {
    key: 'a',
    label: 'A',
    command: 'approve',
    does: 'Approve the shown item: approve the ChangeRequest, take the recommended answer or accept the Memory',
    control: 'The Approve button on the item'
  },
  {
    key: 'r',
    label: 'R',
    command: 'changes',
    does: 'Request changes: to the ChangeRequest, refine the plan, answer in your own words or reject the Memory',
    control: 'The Request changes button on the item'
  },
  {
    key: 'o',
    label: 'O',
    command: 'open',
    does: 'Open the item on its own page',
    control: 'The Open button on the item'
  },
  {
    key: 'enter',
    label: 'Enter',
    command: 'open',
    does: 'Open the item: in place of the queue on a narrow screen, else on its own page',
    control: 'The Open button'
  },
  {
    key: 's',
    label: 'S',
    command: 'skip',
    does: 'Skip the item to the end of the queue for now',
    control: 'The Skip button on the item'
  },
  {
    key: 'escape',
    label: 'Esc',
    command: 'close',
    does: 'Leave the item shown; on a narrow screen, back to the queue',
    control: 'The Back to the queue button'
  },
  { key: '?', label: '?', command: 'help', does: 'Show these shortcuts', control: 'The Keyboard shortcuts button' }
] as const

export type ReviewCommand = (typeof reviewQueueShortcuts)[number]['command']

export const reviewCommandFor = (key: string): ReviewCommand | undefined =>
  reviewQueueShortcuts.find(shortcut => shortcut.key === key)?.command

type Action =
  | { readonly label: string; readonly enabled: true; readonly answer?: string }
  | { readonly label: string; readonly enabled: false; readonly reason: string }

export type ReviewActions = {
  readonly approve: Action
  readonly changes: Action
  readonly open: { readonly to: string; readonly external: boolean }
}

/** The Plan Loop's answer that sends its plan back to the planner. */
const refine = 'Refine'

const runPage = (runId: string) => `/runs/${encodeURIComponent(runId)}`

const questionActions = (item: ReviewQueueItem): Pick<ReviewActions, 'approve' | 'changes'> => {
  if (item.question === undefined)
    return {
      approve: { label: 'Approve', enabled: false, reason: 'The Question could not be read' },
      changes: { label: 'Request changes', enabled: false, reason: 'The Question could not be read' }
    }

  const view = questionView(item.question)
  const recommended = view.preselected ?? view.suggestion

  const refineOption =
    item.kind === 'plan'
      ? view.options.find(option => option.answer === 'refine' || option.answer === refine)
      : undefined

  const reviewsPlan =
    item.kind === 'plan' &&
    reviewedRevision(item.question.stepKey) !== undefined &&
    (item.question.decision !== undefined || item.question.answerSchema !== undefined)

  return {
    approve:
      recommended === undefined
        ? {
            label: 'Approve',
            enabled: false,
            reason: view.options.length
              ? 'This Question recommends no answer; pick one'
              : 'This Question recommends no answer; answer it in your own words'
          }
        : {
            label: reviewsPlan ? 'Approve plan' : answerLabel(item.question, recommended),
            enabled: true,
            answer: recommended
          },
    changes:
      refineOption !== undefined
        ? { label: refine, enabled: true, answer: refineOption.answer }
        : reviewsPlan
          ? { label: 'Request changes', enabled: false, reason: 'Comment on the plan on its Run page' }
          : view.freeText
            ? { label: view.accepts === undefined ? 'Answer in your own words' : 'Answer in JSON', enabled: true }
            : { label: 'Request changes', enabled: false, reason: 'This Question takes only its options' }
  }
}

/** What A, R and O do to an item. */
export const reviewActions = (item: ReviewQueueItem): ReviewActions => {
  switch (item.kind) {
    case 'change_request':
      return {
        approve: { label: 'Approve', enabled: true },
        changes: { label: 'Request changes', enabled: true },
        open:
          item.run === undefined
            ? { to: item.changeRequest?.url ?? '/runs', external: item.changeRequest !== undefined }
            : { to: `${runPage(item.run.id)}/review`, external: false }
      }
    case 'memory':
      return {
        approve: { label: 'Accept', enabled: true },
        changes: { label: 'Reject', enabled: true },
        open: { to: '/knowledge', external: false }
      }
    case 'plan':
    case 'question':
      return {
        ...questionActions(item),
        open: {
          to:
            item.run === undefined
              ? '/runs'
              : `${runPage(item.run.id)}${item.kind === 'plan' && reviewedRevision(item.question?.stepKey ?? '') !== undefined ? '?tab=plan' : ''}`,
          external: false
        }
      }
  }
}

/** The queue's keys, oldest first, with the skipped ones at the end in the order they were skipped. */
export const queueOrder = (keys: readonly string[], skipped: readonly string[]) => {
  const listed = new Set(keys)
  const later = skipped.filter(key => listed.has(key))
  const skips = new Set(later)

  return [...keys.filter(key => !skips.has(key)), ...later]
}

const queueChangeTypes: readonly string[] = [
  LiveEventTypes.RunStatusChanged,
  LiveEventTypes.RunStepChanged,
  LiveEventTypes.ChangeRequestOpened,
  LiveEventTypes.ChangeRequestUpdated,
  LiveEventTypes.ChangeRequestReadyForReview,
  LiveEventTypes.ChangeRequestReviewSubmitted,
  LiveEventTypes.ChangeRequestReviewRecorded,
  LiveEventTypes.ChangeRequestMerged,
  LiveEventTypes.MemoryProposed,
  LiveEventTypes.MemoryAccepted,
  LiveEventTypes.MemoryRejected,
  LiveEventTypes.MemoryDeprecated
]

/** Whether a live event can add an item to the queue or resolve one, wherever that happened. */
export const isReviewQueueChange = (event: { readonly type: string }) => queueChangeTypes.includes(event.type)
