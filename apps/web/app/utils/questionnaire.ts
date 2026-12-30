import type { DeployFilesQuestion, Question, QuestionSplit, RunShow } from '@kitman/core'
import { answerAccepts } from '@kitman/core/question-answer'
import { questionChoices } from '@kitman/core/question-choices'
import { taskPath } from '~~/shared/types/canonical-routes'

export type QuestionOptionView = {
  /** What picking it sends. */
  readonly answer: string
  readonly label: string
  readonly description?: string
  readonly recommended: boolean
  /** The digit that answers it; options past the ninth have none. */
  readonly key?: number
}

/** Where a Question comes from, so a person can see what they are deciding for. */
export type QuestionSource = {
  readonly loop: string
  readonly runTo: string
  readonly task?: { readonly key?: string; readonly title: string; readonly to: string }
  readonly stepKey: string
  /** The Step's view on the Run page, with its Transcript; absent where the Step's node is not known. */
  readonly stepTo?: string
}

/** An agent's ask for a host, answered at one of the levels `answers` offers or refused. */
export type NetworkHostRequestView = {
  readonly workspaceId: string
  readonly teamId?: string
  readonly stepKey: string
  readonly host: string
  readonly reason: string
  readonly answers: readonly string[]
  readonly responders: Question['responderPolicy']
}

export type QuestionView = {
  readonly id: string
  readonly runId: string
  readonly stepKey: string
  readonly prompt: string
  readonly options: readonly QuestionOptionView[]
  readonly freeText: boolean
  /** What a structured answer accepts, the answer being JSON; none for a Question answered in words or options. */
  readonly accepts?: string
  readonly reason?: string
  readonly informationOnly: boolean
  /** The answer of the option chosen before the person touches anything: the recommended one, but none for a deploy. */
  readonly preselected?: string
  /** A recommended typed answer, when no option is recommended. */
  readonly suggestion?: string
  readonly split?: QuestionSplit
  /** The deploy files it asks to approve, shown in place of its prompt; only an owner or admin of the Workspace may. */
  readonly deploy?: { readonly workspaceId: string; readonly files: DeployFilesQuestion }
  /** The host it asks to allow, shown in place of its prompt and options. */
  readonly networkHost?: NetworkHostRequestView
  /** Only a person may answer it. */
  readonly humanOnly?: true
  /** What Kitman refused the asking agent, which made it human-only. */
  readonly refusedOperation?: string
  /** A PM asked it: the kind of decision, and the PM Run that asked. */
  readonly pm?: { readonly kind: string; readonly askedByRunId: string }
  /** Why the Mission's PM handed this Question to a person: handed on with advice, passed, lapsed, or stopped. */
  readonly pmHandedToPerson?: string
  readonly source?: QuestionSource
}

const pmKindLabels: Record<NonNullable<Question['pm']>['kind'], string> = {
  mission_scope: "A Mission's scope",
  irreversible: 'An irreversible step',
  person_approval: "A person's approval",
  deadline: 'A deadline',
  taste: 'A matter of taste',
  direction: 'A direction'
}

/** None for a Question whose reason was never stored, which its prompt alone gives. */
const networkHostRequestView = (question: Question): NetworkHostRequestView | undefined =>
  question.networkHost?.reason === undefined
    ? undefined
    : {
        workspaceId: question.workspaceId,
        ...(question.teamId === undefined ? undefined : { teamId: question.teamId }),
        stepKey: question.stepKey,
        host: question.networkHost.host,
        reason: question.networkHost.reason,
        answers: question.options ?? [],
        responders: question.responderPolicy
      }

export const questionView = (question: Question, source?: QuestionSource): QuestionView => {
  const { options, takesOther, recommended, suggestion, reason, informationOnly } = questionChoices(question)
  const networkHost = networkHostRequestView(question)

  return {
    id: question.id,
    runId: question.runId,
    stepKey: question.stepKey,
    prompt: question.prompt,
    options: options.map((option, index) => ({
      ...option,
      recommended: option === recommended,
      ...(index < 9 ? { key: index + 1 } : undefined)
    })),
    freeText: takesOther,
    ...(question.answerSchema === undefined ? undefined : { accepts: answerAccepts(question.answerSchema) }),
    ...(reason === undefined ? undefined : { reason }),
    informationOnly,
    ...(recommended === undefined || question.deployFiles !== undefined
      ? undefined
      : { preselected: recommended.answer }),
    ...(suggestion === undefined ? undefined : { suggestion }),
    ...(question.split === undefined ? undefined : { split: question.split }),
    ...(question.deployFiles === undefined
      ? undefined
      : { deploy: { workspaceId: question.workspaceId, files: question.deployFiles } }),
    ...(networkHost === undefined ? undefined : { networkHost }),
    ...(question.humanOnly === true ? { humanOnly: true } : undefined),
    ...(question.refusedOperation === undefined ? undefined : { refusedOperation: question.refusedOperation }),
    ...(question.pm?.askedByRunId === undefined
      ? undefined
      : { pm: { kind: pmKindLabels[question.pm.kind], askedByRunId: question.pm.askedByRunId } }),
    ...(question.pm?.handedOnByRunId !== undefined
      ? {
          pmHandedToPerson: `Handed on by the PM (${pmKindLabels[question.pm.kind]}), recommending ${question.pm.recommendation}: ${question.pm.reason}`
        }
      : question.pmPassed !== undefined
        ? { pmHandedToPerson: `Handed to a person: ${question.pmPassed.reason}` }
        : undefined),
    ...(source === undefined ? undefined : { source })
  }
}

/** Where each of a Run's Questions comes from: its Loop, Task and the Step that asked. */
export const questionSource = (
  shown: Pick<RunShow, 'run' | 'header' | 'graph'>,
  stepKey: string,
  task?: { readonly taskKey?: string | undefined; readonly title: string }
): QuestionSource => {
  const runTo = `/runs/${encodeURIComponent(shown.run.id)}`
  const node = shown.graph.columns.flat().findLast(candidate => candidate.name === stepKey)

  return {
    loop: shown.header.loopTitle,
    runTo,
    ...(task === undefined
      ? undefined
      : {
          task: {
            ...(task.taskKey === undefined ? undefined : { key: task.taskKey }),
            title: task.title,
            to: taskPath(task.taskKey ?? shown.run.taskId ?? '')
          }
        }),
    stepKey,
    stepTo: node === undefined ? runTo : `${runTo}?step=${encodeURIComponent(node.id)}`
  }
}

/** A Question the Run's page asks: its own, or one of a Run below it, which it names and links to. */
export const runQuestionView = (
  shown: Pick<RunShow, 'run' | 'header' | 'graph' | 'questionsBelow'>,
  question: Question,
  task?: Parameters<typeof questionSource>[2]
): QuestionView => {
  const below = shown.questionsBelow?.find(asked => asked.question.id === question.id)

  return questionView(
    question,
    below === undefined
      ? questionSource(shown, question.stepKey, task)
      : { loop: below.name, runTo: `/runs/${encodeURIComponent(question.runId)}`, stepKey: question.stepKey }
  )
}

/**
 * What a key press answers: a digit its option, Enter the selected option, else nothing. Keys typed into a field
 * are the field's own, so the caller passes only the rest.
 */
export const keyAnswer = (view: QuestionView, key: string, selected: string | undefined) => {
  if (key === 'Enter') return selected

  return view.options.find(option => option.key !== undefined && String(option.key) === key)?.answer
}

/** The answer of the option an arrow key moves the selection to, wrapping at either end. */
export const moveSelection = (view: QuestionView, selected: string | undefined, by: 1 | -1) => {
  const answers = view.options.map(option => option.answer)

  const at = selected === undefined ? -1 : answers.indexOf(selected)

  if (at === -1) return by === 1 ? answers[0] : answers.at(-1)

  return answers[(at + by + answers.length) % answers.length]
}

/**
 * The Question a questionnaire shows: `current` while it is still open, else the first open one. Progress counts
 * the ones answered here, so it does not go back to 1 of 1 after each answer.
 */
export const questionnaireStep = (
  open: readonly string[],
  answered: ReadonlySet<string>,
  current: string | undefined
) => {
  const remaining = open.filter(id => !answered.has(id))
  const shown = current !== undefined && remaining.includes(current) ? current : remaining[0]
  const done = answered.size

  return {
    current: shown,
    position: shown === undefined ? done : done + remaining.indexOf(shown) + 1,
    total: done + remaining.length,
    remaining
  }
}
