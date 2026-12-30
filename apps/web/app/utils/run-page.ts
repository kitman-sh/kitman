import { missionCopy } from '~~/shared/types/mission-copy'
import { baseBranchLayerWords, inputSourceWords } from '@kitman/core/browser'
import { releaseWhenWords } from './release-trigger'
import { deliveryLayerLabels, deliversToWords } from './delivery-target'
import type {
  Question,
  Run,
  RunActionSummary,
  RunArtifact,
  RunDisplayState,
  RunGraph,
  RunGraphNode,
  RunGraphTicket,
  RunQueuePlace,
  RunShow,
  TokenUsage
} from '@kitman/core'
import { runSandboxLabels } from '@kitman/core/execution-backend'
import { isReleaseRun, releaseShortfall } from '@kitman/core/release-outcome'
import { forgeWaitWords, holdsRun, turnWords, unsettledItems } from '@kitman/core/run-display'
import { queueWords } from '@kitman/core/run-queue'
import { runGraphLayout, ticketOutcomeLabels } from '@kitman/core/run-tickets'
import { stepFallbackWords } from '@kitman/core/step-fallback'
import { tokenCountWords, type TokenTotal } from '@kitman/core/tokens'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { outlineStateWords, runOutlineNodeText, type OutlineState, type RunOutlineNode } from '@kitman/core/run-outline'
import type { GraphLines } from './run-needs'
import { runStatus, type RunStatusGlyph, type RunStatusRole } from './run-status'

/** "9m 12s", "34m", "1h 5m". */
export const elapsed = (milliseconds: number) => {
  const seconds = Math.max(0, Math.round(milliseconds / 1_000))
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)

  if (seconds < 60) return `${seconds}s`

  if (minutes < 60) return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`

  return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`
}

const between = (from: string, to: string | Date) => elapsed(new Date(to).getTime() - Date.parse(from))

const unsettledStates: readonly RunDisplayState[] = ['queued', 'running', 'paused', 'needs_you', 'blocked']

const settledStatuses: readonly Run['status'][] = ['completed', 'failed', 'expired', 'canceled']

type AskingRun = Pick<RunShow, 'questions' | 'questionsBelow'>

/** What the Run asks a person, then what the Runs below it ask. */
const askedOf = ({ questions, questionsBelow = [] }: AskingRun) => [
  ...questions.filter(question => question.status === 'open'),
  ...questionsBelow.map(below => below.question)
]

/** The open Questions the Run waits for. */
const openQuestions = (shown: AskingRun) => askedOf(shown).filter(holdsRun)

/** The open Questions about a host, which the Run works on beside. */
const hostRequests = (shown: AskingRun) => askedOf(shown).filter(question => !holdsRun(question))

const linkedFirst = (questions: readonly Question[], questionId: string | undefined) => {
  const linked = questions.find(question => question.id === questionId)

  return linked === undefined ? questions : [linked, ...questions.filter(question => question !== linked)]
}

const durationOf = (shown: RunShow, now: Date) => {
  const { run } = shown
  const since = run.startedAt ?? run.createdAt
  const until = run.completedAt ?? now

  switch (shown.display.state) {
    case 'queued':
      // A started Run that waits for its next claim has no queue start to time from.
      return run.startedAt === undefined
        ? `Queued for ${between(since, until)}`
        : `${between(since, until)} since start, waiting for a Runner`
    case 'running':
      return `Running for ${between(since, until)}`
    case 'paused':
      return `Paused for ${between(run.pausedAt ?? since, now)}`
    case 'needs_you': {
      const [asked] = openQuestions(shown)

      return `Waiting on you for ${between(asked?.createdAt ?? since, now)}`
    }

    case 'blocked':
      return `Blocked for ${between(since, until)}`
    case 'failed':
      return `Failed after ${between(since, until)}`
    case 'stopped':
      return `Stopped after ${between(since, until)}`
    case 'succeeded':
    case 'partial':
      return `Took ${between(since, until)}`
  }
}

const startedByOf = ({ startedBy }: RunShow['header']) => {
  if (startedBy === undefined) return undefined

  if (startedBy.kind === 'person')
    return `Started by ${startedBy.name}${startedBy.through === undefined ? '' : `, through ${startedBy.through}`}`

  return startedBy.event === 'manual.requested' ? 'Started by hand' : `Started by ${startedBy.event}`
}

const tokenWords = (tokens: TokenUsage | TokenTotal | undefined) =>
  tokens === undefined
    ? 'none reported'
    : `${tokenCountWords(tokens.input)} input, ${tokenCountWords(tokens.output)} output, ${tokenCountWords(tokens.cached)} cached`

const tokenFacts = ({ tokens, tokensWithChildRuns }: Pick<RunShow, 'tokens' | 'tokensWithChildRuns'>) => ({
  tokens: [`Tokens with Child Runs: ${tokenWords(tokensWithChildRuns)}`, `Tokens, the Run’s own: ${tokenWords(tokens)}`]
})

/** What the Run page's header says: the Task, or the Loop when there is none, and the facts beside the status. */
const uuid = /([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

/** A branch with each UUID in it cut to its first eight characters. */
const shortBranch = (branch: string) => branch.replace(uuid, '$1…')

export const runHeaderFacts = (
  shown: RunShow,
  task: { readonly taskKey?: string | undefined; readonly title: string } | undefined,
  now: Date
) => {
  const { header } = shown
  const startedBy = startedByOf(header)
  const loopTitle = readableLoopTitle({ id: shown.run.loopId, title: header.loopTitle })

  return {
    ...(task?.taskKey === undefined ? undefined : { key: task.taskKey }),
    title: task?.title ?? loopTitle,
    duration: durationOf(shown, now),
    loop: loopTitle,
    ...(startedBy === undefined ? undefined : { startedBy }),
    ...(header.branch === undefined
      ? undefined
      : { branch: { label: shortBranch(header.branch), name: header.branch } }),
    ...(header.changeRequest === undefined
      ? undefined
      : { changeRequest: { title: header.changeRequest.title, url: header.changeRequest.url } }),
    ...(header.releaseWhen === undefined
      ? undefined
      : { releaseWhen: `Release: ${releaseWhenWords(header.releaseWhen)}` }),
    ...(header.releaseScope === undefined ? undefined : { releaseScope: releaseScopeWords(header.releaseScope) }),
    ...(header.deliversTo === undefined ? undefined : { deliversTo: deliveryFact(header) }),
    ...(header.baseBranch === undefined
      ? undefined
      : { baseBranch: `Base: ${header.baseBranch.branch}, from ${baseBranchLayerWords[header.baseBranch.layer]}` }),
    ...(header.integrationBranches === undefined
      ? undefined
      : { integrationBranches: header.integrationBranches.map(integrationFact) }),
    ...(header.inputSources === undefined
      ? undefined
      : { inputSources: header.inputSources.map(source => `${source.field} from ${inputSourceWords(source)}`) }),
    ...(shown.run.sandbox === undefined
      ? undefined
      : { startedIn: `Started in: ${runSandboxLabels[shown.run.sandbox]}` }),
    ...(header.isolationNotice === undefined ? undefined : { isolationNotice: header.isolationNotice }),
    ...tokenFacts(shown)
  }
}

const integrationFact = (integration: NonNullable<RunShow['header']['integrationBranches']>[number]) => ({
  label: `Integration: ${shortBranch(integration.branch)} in ${integration.repository}, made from ${integration.baseBranch}${integration.baseRevision === undefined ? '' : ` at ${integration.baseRevision.slice(0, 9)}`}`,
  name: integration.branch
})

const deliveryFact = (header: RunShow['header']) => {
  const resolved = header.deliversTo

  if (resolved === undefined) return ''

  const epic = header.epic

  if (resolved.target === 'default_branch' && (header.baseBranch !== undefined || resolved.layer === 'run'))
    return `Lands: On ${header.baseBranch?.branch ?? 'the default branch'}, from ${deliveryLayerLabels[resolved.layer]}`

  return `Lands: ${deliversToWords(resolved)}${resolved.target === 'epic_branch' && epic !== undefined ? ` (${epic.key} on ${epic.branch})` : ''}`
}

export const releaseScopeWords = (scope: NonNullable<RunShow['header']['releaseScope']>) => {
  const project = scope.missionName === undefined ? `a ${missionCopy.noun}` : `${missionCopy.noun} ${scope.missionName}`

  const shipped =
    scope.kind === 'milestone'
      ? `${scope.milestoneName === undefined ? 'a Milestone' : `Milestone ${scope.milestoneName}`} of ${scope.missionName ?? `a ${missionCopy.noun}`}`
      : project

  return `Ships ${shipped}${scope.tasks.length === 0 ? '' : `: ${scope.tasks.map(task => task.key).join(', ')}`}`
}

export type QuestionBanner = {
  readonly kind: 'question'
  readonly title: string
  /** The open Questions, the one a link names first. */
  readonly questions: readonly Question[]
}

export type RunBanner =
  | QuestionBanner
  | {
      readonly kind: 'blocked'
      readonly title: string
      readonly text: string
      readonly link: { readonly label: string; readonly to: string }
    }
  | { readonly kind: 'failed'; readonly title: string; readonly text?: string; readonly detail?: string }
  | { readonly kind: 'paused'; readonly title: string; readonly text: string }
  | { readonly kind: 'partial'; readonly title: string; readonly items: readonly string[] }
  | { readonly kind: 'queued'; readonly title: string; readonly items: readonly string[] }
  | { readonly kind: 'turn'; readonly title: string; readonly items: readonly string[] }

/** The SDK's error tags; a forge name such as `GitLab:` stays. */
const failureTag =
  /^(?:[A-Z][A-Za-z]*(?:Failed|Error)|MergeRefused|OutputInvalid|QuestionRefused|WaitTimedOut|CapabilityDenied|ChangeRequestClosed|InputInvalid|Unapproved|PipelineCanceled|PipelineNotRun|DuplicateStep|ManifestInvalid|ReplayDiverged|StepNamedTwice|BlockingCycle):(?:\s+|$)/

const failedStepPrefix = /^Step "[^"]*" failed:\s+/

const quotedUuid = /\s*"?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"?/gi

/** A failure message without its error tag or ids a person cannot read. */
export const untaggedFailure = (raw: string) => raw.trim().replace(failureTag, '').replaceAll(quotedUuid, '').trim()

/** A failure message without its error tag, the Step the banner's title names, or ids a person cannot read. */
export const failureWords = (raw: string) => {
  const words = untaggedFailure(raw).replace(failedStepPrefix, '').trim()

  return words === '' ? undefined : words
}

const failedBanner = (title: string, raw: string | undefined): RunBanner => {
  const text = raw === undefined ? undefined : failureWords(raw)

  return {
    kind: 'failed',
    title,
    ...(text === undefined ? undefined : { text }),
    ...(raw === undefined || raw.trim() === text ? undefined : { detail: raw })
  }
}

const queueItem = (place: RunQueuePlace) => `${place.name}: ${queueWords(place)}`

const nodesOf = (graph: RunGraph) => graph.columns.flat()

/** Who asks the one Question, or `several` for more. */
const askingTitle = ({ questionsBelow }: AskingRun, [first, ...others]: readonly Question[], several: string) =>
  first === undefined || others.length > 0
    ? several
    : `${questionsBelow?.find(below => below.question === first)?.name ?? first.stepKey} asks`

/** The hosts agents of the Run, or of the Runs below it, ask for while they work on, the one a link names first. */
export const hostRequestBanner = (shown: AskingRun, questionId?: string): QuestionBanner | undefined => {
  const questions = linkedFirst(hostRequests(shown), questionId)

  if (questions.length === 0) return undefined

  return {
    kind: 'question',
    title: askingTitle(shown, questions, `Agents ask to reach ${questions.length} hosts`),
    questions
  }
}

/**
 * What the Run waits on, why it failed or what went missing; nothing for a Run the header already explains. It asks
 * every open Question, the Run's own and those of the Runs below it, starting with the one `questionId` names, such
 * as from a push notification.
 */
export const runBanner = (shown: RunShow, questionId?: string): RunBanner | undefined => {
  const turns = shown.waiting.flatMap(entry => (entry.kind === 'claim' ? [entry] : []))

  if (turns.length > 0 && (shown.display.state === 'queued' || shown.display.state === 'running'))
    return { kind: 'turn', title: 'Waiting for its turn', items: turns.map(turnWords) }

  const onForge = shown.waiting.flatMap(entry => forgeWaitWords(entry) ?? [])

  if (onForge.length > 0 && (shown.display.state === 'queued' || shown.display.state === 'running'))
    return {
      kind: 'queued',
      title: shown.waiting.some(entry => entry.kind === 'clock' && entry.behind !== undefined)
        ? 'Waiting for its branch'
        : 'Waiting for the forge',
      items: onForge
    }

  const places = [
    ...shown.waiting.flatMap(entry => (entry.kind === 'queue' ? [entry] : [])),
    ...(shown.queuedBelow ?? [])
  ].toSorted((a, b) => a.position - b.position)

  const onQuota = places.filter(place => place.quotaUntil !== undefined)

  if (onQuota.length > 0 && shown.display.state === 'running')
    return { kind: 'queued', title: 'Waiting on quota', items: onQuota.map(queueItem) }

  switch (shown.display.state) {
    case 'queued':
      return places.length === 0
        ? undefined
        : {
            kind: 'queued',
            title: places.some(place => place.unrunnable !== undefined)
              ? 'Waiting for a Runner that can run its work'
              : onQuota.length > 0
                ? 'Waiting on quota'
                : places.some(place => place.updating !== undefined)
                  ? 'Waiting for a Runner to update'
                  : places.some(place => place.diskLow !== undefined)
                    ? 'Waiting for disk space on a Runner'
                    : places.some(place => place.hostPressure !== undefined)
                      ? 'Waiting for host pressure on a Runner to subside'
                      : places.some(place => place.givenBack !== undefined)
                        ? 'Runners keep giving its check back'
                        : 'Waiting for a Runner slot',
            items: places.map(queueItem)
          }

    case 'needs_you': {
      const questions = linkedFirst(openQuestions(shown), questionId)

      if (questions.length === 0) return undefined

      return {
        kind: 'question',
        title: askingTitle(shown, questions, `${questions.length} Questions for you`),
        questions
      }
    }

    case 'paused':
      return {
        kind: 'paused',
        title: 'Paused',
        text: 'Runners take none of its work until you resume it. A Step already running finishes, and steers wait for the next agent Step.'
      }
    case 'blocked':
      return {
        kind: 'blocked',
        title: 'No eligible Runner is online',
        text: [
          ...onQuota.map(place => `${queueItem(place)}.`),
          'The Run carries on when a Runner for its Team is online.'
        ].join(' '),
        link: { label: 'Open Runners', to: '/runners' }
      }
    case 'failed': {
      const failed = nodesOf(shown.graph).findLast(node => node.status === 'failed')

      const raw =
        shown.run.failureSummary ??
        failed?.attempts.findLast(attempt => attempt.failureSummary)?.failureSummary ??
        shown.display.summary

      return failedBanner(failed === undefined ? 'The Run failed' : `${stepLabel(failed.name)} failed`, raw)
    }

    case 'partial': {
      const shortfall = isReleaseRun(shown.run) ? releaseShortfall(shown.run.output) : undefined

      return {
        kind: 'partial',
        title: 'Finished with parts missing',
        items: [
          ...(shortfall === undefined ? [] : [shortfall.summary]),
          ...unsettledItems(shown),
          ...nodesOf(shown.graph)
            .filter(node => node.status === 'failed' || node.status === 'stopped')
            .map(node => `${stepLabel(node.name)} ${runStatus(node.status).label.toLowerCase()}`)
        ]
      }
    }

    default:
      return undefined
  }
}

export type RunPrimaryAction =
  | { readonly kind: 'answer'; readonly label: 'Answer'; readonly operation: 'answerRun' }
  | { readonly kind: 'retry'; readonly label: 'Retry'; readonly operation: 'resumeRun' }
  | { readonly kind: 'resume'; readonly label: 'Resume'; readonly operation: 'resumeRun' }
  | { readonly kind: 'stop'; readonly label: 'Stop'; readonly operation: 'stopRun' }
  | { readonly kind: 'rerun'; readonly label: 'Run again'; readonly operation: 'startRun' }
  | {
      readonly kind: 'offer'
      readonly label: string
      readonly operation: 'takeRunAction'
      readonly action: RunActionSummary
    }

const allowed = (actions: readonly RunActionSummary[], kind: RunActionSummary['kind']) =>
  actions.some(action => action.kind === kind)

/**
 * The one action the header leads with, when the Run allows it now. A Partial Run cannot resume, so it leads with
 * its first offer, or else with a new Run of its Loop when `rerunnable` (it has a Task).
 */
export const runPrimaryAction = (
  state: RunDisplayState,
  actions: readonly RunActionSummary[],
  rerunnable = false
): RunPrimaryAction | undefined => {
  if (state === 'partial') {
    const offer = actions.find(action => action.kind === 'offer')

    if (offer !== undefined) return { kind: 'offer', label: offer.title, operation: 'takeRunAction', action: offer }

    return rerunnable ? { kind: 'rerun', label: 'Run again', operation: 'startRun' } : undefined
  }

  switch (runStatus(state).action) {
    case 'answer':
      return { kind: 'answer', label: 'Answer', operation: 'answerRun' }
    case 'retry':
      return allowed(actions, 'resume') ? { kind: 'retry', label: 'Retry', operation: 'resumeRun' } : undefined
    case 'resume':
      return allowed(actions, 'resume') ? { kind: 'resume', label: 'Resume', operation: 'resumeRun' } : undefined
    case 'stop':
      return allowed(actions, 'stop') ? { kind: 'stop', label: 'Stop', operation: 'stopRun' } : undefined
    case undefined:
      return undefined
  }
}

export const runOverflowActions = (state: RunDisplayState, actions: readonly RunActionSummary[]) => {
  const primary = runPrimaryAction(state, actions)

  const led = (action: RunActionSummary) =>
    primary?.kind === 'offer'
      ? action.id === primary.action.id
      : action.kind === (primary?.operation === 'resumeRun' ? 'resume' : primary?.kind)

  return actions.filter(action => !led(action) && action.kind !== 'pause')
}

/** Pause, shown as a button of its own while the Run offers it. */
export const runPauseAction = (actions: readonly RunActionSummary[]) => actions.find(action => action.kind === 'pause')

export const runGraphEnd = (state: RunDisplayState) =>
  state === 'paused'
    ? 'Next Steps appear once the Run resumes'
    : unsettledStates.includes(state)
      ? 'Next Steps appear as the Loop reaches them'
      : undefined

/** A settled Run's offers, drawn as an optional node after its Steps. */
export const graphOffers = (run: Pick<Run, 'status'>, actions: readonly RunActionSummary[]) =>
  settledStatuses.includes(run.status) ? actions.filter(action => action.kind === 'offer') : []

const severities = ['blocker', 'major', 'minor'] as const

const findingOf = (value: JsonValue) => {
  if (!RuntimeType.isJsonObject(value)) return undefined
  const { file, line, detail, seats } = value
  const severity = severities.find(level => level === value.severity)

  if (severity === undefined || !RuntimeType.isString(file) || !RuntimeType.isString(detail)) return undefined

  return {
    severity,
    detail,
    where: RuntimeType.isNumber(line) && line > 0 ? `${file}:${line}` : file,
    seats: Array.isArray(seats) ? seats.filter(RuntimeType.isString) : []
  }
}

type FindingsField = 'findings' | 'outOfScopeFindings' | 'approvedFindings'

const findingsIn = (artifacts: readonly RunArtifact[], fields: readonly FindingsField[]) =>
  artifacts
    .filter(artifact => artifact.kind === 'review-findings')
    .flatMap(artifact => fields.map(field => [artifact, field] as const))
    .flatMap(([artifact, field]) => {
      const data = RuntimeType.toJsonValue(artifact.data)
      const listed = RuntimeType.isJsonObject(data) ? data[field] : undefined

      const prefix = {
        findings: artifact.id,
        outOfScopeFindings: `${artifact.id}:out-of-scope`,
        approvedFindings: `${artifact.id}:approved`
      }[field]

      return (Array.isArray(listed) ? listed : []).flatMap((value, index) => {
        const finding = findingOf(value)
        const item = RuntimeType.isJsonObject(value) && RuntimeType.isString(value.item) ? value.item : undefined

        const problem =
          RuntimeType.isJsonObject(value) && RuntimeType.isString(value.problem) ? value.problem : undefined

        if (finding === undefined || (field === 'approvedFindings' && item === undefined)) return []

        return [
          {
            finding: { key: `${prefix}:${index}`, ...finding, runId: artifact.runId },
            item,
            problem: problem ?? finding.detail,
            approved: field === 'approvedFindings'
          }
        ]
      })
    })

type Listed = ReturnType<typeof findingsIn>[number]

/** Each problem in each case as the latest review that repeats it gave it, from whichever list, so a severity it raised shows. */
const saidOnce = (listed: readonly Listed[]) =>
  listed.filter(
    ({ finding, item, problem }, index) =>
      listed.findLastIndex(
        other => other.finding.where === finding.where && other.problem === problem && other.item === item
      ) === index
  )

/** The findings of `review-findings` artifacts, oldest first; those in the Task's out-of-scope cases come last, each once. */
export const runFindings = (artifacts: readonly RunArtifact[]) => [
  ...findingsIn(artifacts, ['findings']).map(({ finding }) => ({ ...finding, outOfScope: false })),
  ...saidOnce(findingsIn(artifacts, ['outOfScopeFindings', 'approvedFindings'])).map(({ finding, item, approved }) => ({
    ...finding,
    detail:
      item === undefined
        ? finding.detail
        : `${finding.detail} (Out of scope: ${item}${approved ? '; in code approved before' : ''})`,
    outOfScope: true
  }))
]

export type RunFinding = ReturnType<typeof runFindings>[number]

const kindNames: Record<RunGraphNode['kind'], { readonly name: string; readonly short: string }> = {
  agent: { name: 'agent Step', short: 'agent' },
  check: { name: 'check', short: 'check' },
  question: { name: 'Question', short: 'Question' },
  child: { name: 'Child Run', short: 'Child Run' },
  wait: { name: 'wait', short: 'wait' },
  activity: { name: 'Activity', short: 'Activity' }
}

const nodeDuration = (node: RunGraphNode, now: Date) => {
  if (node.kind === 'activity' && node.endedAt === node.startedAt) return undefined

  return node.endedAt === undefined ? `${between(node.startedAt, now)} so far` : between(node.startedAt, node.endedAt)
}

/** "verify:2" is the second attempt of the Step "verify". */
const attemptOf = (name: string) => {
  const match = /^(.*):(\d+)$/.exec(name)

  return match === null ? undefined : { step: match[1], attempt: Number(match[2]) }
}

/** A failed attempt of a Step the Run later tried again. */
const supersededFailures = (nodes: readonly RunGraphNode[]) =>
  new Set(
    nodes.flatMap(node => {
      const failed = node.status === 'failed' ? attemptOf(node.name) : undefined

      const retried =
        failed !== undefined &&
        nodes.some(other => {
          const later = attemptOf(other.name)

          return later !== undefined && later.step === failed.step && later.attempt > failed.attempt
        })

      return retried ? [node.id] : []
    })
  )

const isStepId = (name: string) => !/\s/.test(name) && /[_/:-]|^[a-z]/.test(name)

export const stepLabel = (name: string) => {
  if (!isStepId(name)) return name

  const parts = (name.split('/').at(-1) ?? name).split(':')

  if (parts.length > 1 && parts.at(-1) === '1') parts.pop()

  const words = parts.join(' ').replaceAll(/[_-]+/g, ' ').trim()

  return words === '' ? name : words.charAt(0).toUpperCase() + words.slice(1)
}

/** A Loop's title, or its id in words when its Kit version declared no title and the id stands in for one. */
export const readableLoopTitle = ({ id, title }: { readonly id: string; readonly title: string }) =>
  title === id ? stepLabel(id) : title

export const runGraphNodeView = (node: RunGraphNode, now: Date, retried = false) => {
  const reached = runStatus(node.status)
  const status = retried ? { ...reached, role: 'neutral' as const } : reached
  const kind = kindNames[node.kind]
  const label = stepLabel(node.name)

  return {
    node,
    status,
    retried,
    label,
    name: [label, kind.name, status.label.toLowerCase(), retried ? 'retried' : undefined, node.outcome, node.id]
      .filter(RuntimeType.isString)
      .join(', '),
    meta: [
      retried ? 'failed, retried' : undefined,
      node.child === undefined ? kind.short : `${node.child.loopTitle} Run`,
      node.agent?.id,
      node.outcome,
      nodeDuration(node, now)
    ]
      .filter(RuntimeType.isString)
      .join(' · '),
    ...(node.fallback === undefined ? undefined : { fallback: stepFallbackWords(node.fallback) })
  }
}

export type RunGraphNodeView = ReturnType<typeof runGraphNodeView>

/** One ticket of a wave: its state, and the Steps it took, which its visits' own records add nothing to. */
export const runTicketView = (ticket: RunGraphTicket, nodes: ReadonlyMap<string, RunGraphNode>, now: Date) => {
  const status = runStatus(ticket.status)
  const state = ticket.outcome === undefined ? status.label : ticketOutcomeLabels[ticket.outcome]

  return {
    ticket,
    status,
    name: `${ticket.key} ${ticket.title}, ticket, ${state.toLowerCase()}`,
    meta: [
      state,
      ticket.startedAt === undefined
        ? undefined
        : ticket.endedAt !== undefined
          ? between(ticket.startedAt, ticket.endedAt)
          : unsettledStates.includes(ticket.status)
            ? `${between(ticket.startedAt, now)} so far`
            : undefined
    ]
      .filter(RuntimeType.isString)
      .join(' · '),
    steps: ticket.steps.flatMap(id => {
      const node = nodes.get(id)

      return node === undefined || id.startsWith('step/') ? [] : [runGraphNodeView(node, now)]
    })
  }
}

export type RunTicketView = ReturnType<typeof runTicketView>

/**
 * The graph's columns as ordered lists, which a phone stacks into one vertical pipeline. A Plan Run's tickets are one
 * entry each in their wave's column, but not where lines are drawn between their Child Runs.
 */
export const runPipeline = (graph: Pick<RunGraph, 'columns' | 'waves'>, now: Date, lines?: GraphLines) => {
  const columns = runGraphLayout(lines === 'dependencies' ? { columns: graph.columns } : graph)
  const nodes = new Map(graph.columns.flat().map(node => [node.id, node]))
  const superseded = supersededFailures(graph.columns.flat())
  const waves = graph.waves?.length ?? 0

  return columns.map((column, index) => {
    const place = `Column ${index + 1} of ${columns.length}`

    if (column.kind === 'wave') {
      const label = `wave ${column.wave} of ${waves}`

      return {
        key: `wave ${column.wave}`,
        name: `${place}, ${label}`,
        label,
        nodes: [],
        tickets: column.tickets.map(ticket => runTicketView(ticket, nodes, now))
      }
    }

    return {
      key: `steps ${column.nodes[0]?.id ?? index}`,
      name: place,
      ...(column.nodes.length > 1 ? { label: 'in parallel' } : undefined),
      nodes: column.nodes.map(node => runGraphNodeView(node, now, superseded.has(node.id))),
      tickets: []
    }
  })
}

const outlineShown: Record<OutlineState, { readonly glyph: RunStatusGlyph; readonly role: RunStatusRole }> = {
  upcoming: { glyph: 'clock', role: 'neutral' },
  running: { glyph: 'spinner', role: 'live' },
  needs_you: { glyph: 'question', role: 'needs-you' },
  succeeded: { glyph: 'check', role: 'done' },
  failed: { glyph: 'cross', role: 'failed' },
  not_taken: { glyph: 'clock', role: 'neutral' }
}

const capitalized = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`

export const graphNodesById = (graph: Pick<RunGraph, 'columns'> | undefined) =>
  new Map((graph?.columns.flat() ?? []).map(node => [node.id, node]))

export const outlineStatus = (state: OutlineState) => ({
  ...outlineShown[state],
  label: capitalized(outlineStateWords(state))
})

/** How one outline node is drawn: its state, the newest Step the Run took there, and what it says beside its label. */
export const runOutlineNodeView = (node: RunOutlineNode, steps: ReadonlyMap<string, RunGraphNode>, now: Date) => {
  const step = node.steps?.map(id => steps.get(id)).findLast(found => found !== undefined)
  const words = outlineStateWords(node.state)
  const text = runOutlineNodeText(node)

  return {
    node,
    step,
    status: outlineStatus(node.state),
    name: `${text}, ${words}`,
    meta: step === undefined ? (node.at ?? '') : runGraphNodeView(step, now).meta,
    text
  }
}

export type RunOutlineNodeView = ReturnType<typeof runOutlineNodeView>
