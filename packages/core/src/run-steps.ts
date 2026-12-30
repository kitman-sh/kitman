import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { DisplayStep, LoopDisplayStep, LoopStepsSource, RunStepsSource, StepSubline } from './display-step'
import type { Run, RunGraphNode } from './loop'
import type { LoopOutline, OutlineNode } from './loop-outline'
import type { RunGraphStep } from './run-graph'
import { activityKeyIn, launchOf, launchPrefixes, type RunOutlineNode } from './run-outline'
import { sequencesOf } from './run-outline-align'
import type { RunPhase, PhaseRounds } from './run-phases'
import type { RunVisit } from './run-tickets'

const groupedBy = <Item, Key>(items: readonly Item[], keyOf: (item: Item) => Key) => {
  const groups = new Map<Key, Item[]>()

  for (const item of items) {
    const key = keyOf(item)
    const group = groups.get(key)

    if (group === undefined) groups.set(key, [item])
    else group.push(item)
  }

  return groups
}

const settled: readonly Run['status'][] = ['completed', 'failed', 'expired', 'canceled']

const spaced = (words: string) => {
  const text = words
    .replace(/([a-z])([A-Z])/gu, '$1 $2')
    .replace(/[_-]+/gu, ' ')
    .toLowerCase()
    .replace('change request', 'ChangeRequest')
    .replace(/\bpm\b/gu, 'PM')

  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`
}

/** The titles of the lent Steps whose kind does not read as one. */
const registeredTitles: ReadonlyMap<string, string> = new Map(
  Object.entries({
    agent_work: 'Agent',
    ask: 'Question',
    open_question: 'Question',
    call: 'Child Run',
    converse: 'Conversation',
    open_conversation: 'Conversation',
    wait_for: 'Wait',
    verify: 'Checks',
    sync: 'Sync with the target branch',
    apply: 'Apply a change',
    resolve: 'Resolve revisions',
    compare: 'Compare revisions',
    next_events: 'Next Events',
    next_events_again: 'Next Events',
    write_back: 'Update the Task'
  })
)

/** The title of a Step Kitman lends, by the kind its journal entries are named under. */
export const lentStepTitle = (kind: string) => registeredTitles.get(kind) ?? spaced(kind)

const titlesByFunction = new Map(
  [...launchPrefixes].toReversed().flatMap(([kind, steps]) => steps.map(step => [step, lentStepTitle(kind)] as const))
)

/** The titles of the phases a Loop's own code declares, once each, in outline order; a shared Step's own count then too. */
export const phaseTitles = (outline: LoopOutline): readonly string[] => {
  const titles = (nodes: LoopOutline, inSteps: boolean): readonly string[] =>
    nodes.flatMap(node => {
      if (node.kind === 'phase') return [node.title]

      if (node.kind === 'step') return inSteps ? titles(node.outline ?? [], inSteps) : []

      return sequencesOf(node).flatMap(inner => titles(inner, inSteps))
    })

  return titles(outline, false).length === 0 ? [] : [...new Set(titles(outline, true))]
}

const outlineStepTitles = (node: OutlineNode): readonly string[] => {
  switch (node.kind) {
    case 'step':
      return [node.defined === true ? node.step : (node.agent ?? titlesByFunction.get(node.step) ?? spaced(node.step))]
    case 'call':
      return [node.loop === undefined ? lentStepTitle('call') : spaced(node.loop)]
    default:
      return sequencesOf(node).flatMap(inner => inner.flatMap(outlineStepTitles))
  }
}

export type LoopSteps = {
  readonly steps: readonly LoopDisplayStep[]
  readonly stepsSource: LoopStepsSource
}

/** A Loop's Steps: its phases, or without any its outline's top-level Steps by declared name, each title once. */
export const loopSteps = (outline: LoopOutline): LoopSteps => {
  const phases = phaseTitles(outline)
  const titles = phases.length === 0 ? [...new Set(outline.flatMap(outlineStepTitles))] : phases

  return { steps: titles.map(title => ({ title })), stepsSource: phases.length === 0 ? 'outline' : 'phases' }
}

/** A Step the journal holds, with how the Run graph shows it. */
export type ReachedStep = { readonly step: RunGraphStep; readonly node: RunGraphNode }

export type RunStepsInput = {
  readonly status: Run['status']
  /** In the order they started. */
  readonly reached: readonly ReachedStep[]
  readonly phases: readonly RunPhase[]
  readonly visits: readonly RunVisit[]
  /** The most Review rounds the Run's Input allows, for a Run of a Loop without phases. */
  readonly maxRounds?: number | undefined
  readonly outline?: LoopOutline | undefined
  readonly runOutline?: readonly RunOutlineNode[] | undefined
}

export type RunSteps = { readonly steps: readonly DisplayStep[]; readonly stepsSource: RunStepsSource }

/** A Run's Steps as every surface shows them (ADR-0118). */
export const runSteps = (input: RunStepsInput): RunSteps => {
  const titles = input.outline === undefined ? [] : phaseTitles(input.outline)

  return input.phases.length === 0 && (titles.length === 0 || input.reached.length > 0)
    ? { steps: journaledSteps(input), stepsSource: 'journal' }
    : { steps: phasedSteps(input, titles), stepsSource: 'phases' }
}

/** The title of the Step a Run is in, or last left while nothing runs; none once it settled or before its first Step. */
export const currentStepTitle = (status: Run['status'], steps: readonly DisplayStep[]) => {
  if (settled.includes(status)) return undefined

  const latest = (among: readonly DisplayStep[], at: 'start' | 'end') =>
    among.reduce<DisplayStep | undefined>(
      (last, step) => (last === undefined || (step[at] ?? '') >= (last[at] ?? '') ? step : last),
      undefined
    )

  const reached = steps.filter(step => step.start !== undefined)
  const running = reached.filter(step => step.state === 'running')

  return (running.length > 0 ? latest(running, 'start') : latest(reached, 'end'))?.title
}

const phasedSteps = (input: RunStepsInput, titles: readonly string[]): readonly DisplayStep[] => {
  const entered = groupedBy(input.phases, phase => phase.title)
  const heldBy = groupedBy(input.reached, ({ node }) => phaseAt(input.phases, node.startedAt)?.name)
  const possible = settled.includes(input.status) ? new Set<string>() : possiblePhases(input.runOutline ?? [])
  let waits = false

  return [...new Set([...titles, ...entered.keys()])].flatMap((title): readonly DisplayStep[] => {
    const times = entered.get(title) ?? []
    const [first] = times
    const last = times.at(-1)

    if (first === undefined || last === undefined) {
      if (!possible.has(title)) return []
      const state = waits ? 'upcoming' : 'waiting'

      waits = true

      return [{ title, state, attempts: 0, subline: { kind: 'none' } }]
    }

    const retries = times.flatMap(({ name }) => heldBy.get(name) ?? []).reduce((sum, held) => sum + retriesOf(held), 0)

    return [
      {
        title,
        state: stateOf(input.status, last.ended?.ok),
        start: first.enteredAt,
        ...(last.ended === undefined ? undefined : { end: last.ended.at }),
        attempts: times.length + retries,
        subline: sublineOf(heldBy.get(last.name) ?? [], last.rounds)
      }
    ]
  })
}

/** How a span of a Run ended, or without `ok`, how the Run left it when it settled. */
const stateOf = (status: Run['status'], ok: boolean | undefined) => {
  if (ok !== undefined) return ok ? 'done' : 'failed'

  if (!settled.includes(status)) return 'running'

  return status === 'completed' ? 'done' : 'failed'
}

/** The phase the Run entered last of those it was in at `time`. */
const phaseAt = (phases: readonly RunPhase[], time: string) => {
  const at = Date.parse(time)

  return phases.findLast(
    ({ enteredAt, ended }) => Date.parse(enteredAt) <= at && (ended === undefined || at <= Date.parse(ended.at))
  )
}

/** The titles of the phases a Run may still enter, or did, as the journal laid over its Loop's outline says. */
const possiblePhases = (nodes: readonly RunOutlineNode[]): ReadonlySet<string> =>
  new Set(
    nodes.flatMap((node): readonly string[] => {
      if (node.state === 'not_taken') return []

      if (node.kind === 'phase') return [node.label.slice('phase '.length)]

      return [node.tried ?? [], ...(node.paths ?? []).map(path => path.nodes), node.nodes ?? []].flatMap(inner => [
        ...possiblePhases(inner)
      ])
    })
  )

const retriesOf = ({ step, node }: ReachedStep) =>
  step.kind === 'agent'
    ? Math.max(0, node.attempts.length - 1)
    : step.kind === 'check'
      ? (step.verification?.attempt ?? 1) - 1
      : 0

const isEnded = ({ node }: ReachedStep) =>
  node.status === 'succeeded' || node.status === 'partial' || node.status === 'failed' || node.status === 'stopped'

const reviewLoop = 'review'

/** Which figures a Step it holds gives; a base sync's agent is no work of the Run's own. */
const figuresOf = ({ step }: Pick<ReachedStep, 'step'>) => {
  if (step.kind === 'agent') return launchOf(step.id)?.prefix === 'agent_work' ? 'agent' : undefined

  if (step.kind === 'check') return 'checks'

  return step.kind === 'child' ? 'children' : undefined
}

const sublineOf = (held: readonly ReachedStep[], rounds: PhaseRounds | undefined): StepSubline => {
  if (rounds !== undefined) return { kind: 'review', ...rounds }

  switch (held.map(figuresOf).find(figures => figures !== undefined)) {
    case 'agent': {
      const agents = held.flatMap(({ step }) =>
        step.kind === 'agent' && figuresOf({ step }) === 'agent' ? [step] : []
      )

      const latest = agents.at(-1)
      const agent = latest?.agent?.id ?? latest?.role

      return agent === undefined
        ? { kind: 'none' }
        : {
            kind: 'agent',
            agent,
            filesChanged: agents.findLast(({ filesChanged }) => filesChanged !== undefined)?.filesChanged ?? 0
          }
    }

    case 'checks': {
      const checks = held.findLast(({ step }) => step.kind === 'check')?.step

      return checks?.kind === 'check' && checks.checks !== undefined
        ? { kind: 'checks', ...checks.checks }
        : { kind: 'none' }
    }

    case 'children': {
      const children = held.filter(({ step }) => step.kind === 'child')

      return { kind: 'children', done: children.filter(isEnded).length, total: children.length }
    }

    default:
      return { kind: 'none' }
  }
}

/** Journal entries that settle another Step rather than being one. */
const bookkeeping = new Set(['claim_end', 'stop', 'retries'])

/** The first part of a journaled Step's key and what follows it, past a visit's own key, as in `built[a/b]#2/verify`. */
const splitKey = (key: string) => {
  const head = /^(?:\[[^\]]*\]|[^/[])+/u.exec(key)?.[0] ?? key

  return { head, isInside: key.length > head.length }
}

const visitNumber = /#(\d+)$/u

type Journaled = ReachedStep & { readonly key: string; readonly isRecord: boolean }

const journaledAs =
  (activityKey: ReturnType<typeof activityKeyIn>) =>
  ({ step, node }: ReachedStep): readonly Journaled[] => {
    if (step.kind !== 'activity') return [{ step, node, key: step.name, isRecord: false }]
    const [prefix = ''] = step.name.split('/')

    if (bookkeeping.has(prefix)) return []
    const isRecord = prefix === 'step'

    return [{ step, node, key: isRecord ? step.name.slice('step/'.length) : activityKey(step.name), isRecord }]
  }

const decodeRounds = Schema.decodeUnknownOption(Schema.Struct({ maxRounds: Schema.Int }))

const journaledSteps = (input: RunStepsInput): readonly DisplayStep[] => {
  const entries = input.reached.flatMap(journaledAs(activityKeyIn(input.outline ?? [])))

  const defined = new Set(
    entries.flatMap(({ key, isRecord }) => {
      const { head, isInside } = splitKey(key)

      return isRecord || isInside ? [head] : []
    })
  )

  const rows = groupedBy(entries, ({ key }) => {
    const { head } = splitKey(key)

    return defined.has(head) ? `${stepOfVisit(head)}/` : key
  })

  return [...rows.values()]
    .map(row => {
      const { head } = splitKey(row[0]?.key ?? '')

      return defined.has(head) ? definedRow(input, stepOfVisit(head), row) : lentRow(row)
    })
    .toSorted((a, b) => Date.parse(a.start) - Date.parse(b.start))
}

const stepOfVisit = (visit: string) => visit.replace(visitNumber, '').replace(/\[.*$/u, '')

type JournaledStep = DisplayStep & { readonly start: string }

const startOf = (row: readonly Journaled[]) =>
  row.map(({ node }) => node.startedAt).reduce((first, at) => (Date.parse(at) < Date.parse(first) ? at : first))

/** Every visit of one defined Step the Run's own code calls. */
const definedRow = (
  { status, visits, maxRounds }: RunStepsInput,
  title: string,
  row: readonly Journaled[]
): JournaledStep => {
  const byVisit = groupedBy(row, ({ key }) => splitKey(key).head)
  const record = (visit: string) => byVisit.get(visit)?.find(({ key, isRecord }) => isRecord && key === visit)?.node
  const isOpen = [...byVisit.keys()].some(visit => record(visit) === undefined)
  const latest = record([...byVisit.keys()].at(-1) ?? '')
  const end = isOpen && !settled.includes(status) ? undefined : latest?.endedAt
  const reviews = row.filter(({ step }) => step.kind === 'child' && step.loop === reviewLoop).length

  const given = Option.getOrUndefined(decodeRounds(visits.findLast(({ name }) => byVisit.has(name))?.payload))
  const allowed = given?.maxRounds ?? maxRounds

  return {
    title,
    state: stateOf(status, isOpen ? undefined : latest?.status !== 'failed'),
    start: startOf(row),
    ...(end === undefined ? undefined : { end }),
    attempts:
      Math.max(...[...byVisit.keys()].map(visit => Number(visitNumber.exec(visit)?.[1] ?? 1))) +
      row.reduce((sum, entry) => sum + retriesOf(entry), 0),
    subline: sublineOf(row, reviews === 0 || allowed === undefined ? undefined : { round: reviews, maxRounds: allowed })
  }
}

/** One Step Kitman lends, or an author's own Activity, that the Run's own code asked for. */
const lentRow = (row: readonly Journaled[]): JournaledStep => {
  const latest = row.at(-1)
  const end = row.some(entry => !isEnded(entry)) ? undefined : latest?.node.endedAt
  const failed = latest?.node.status === 'failed' || latest?.node.status === 'stopped'

  return {
    title: lentTitle(row[0]),
    state: row.some(entry => !isEnded(entry)) ? 'running' : failed ? 'failed' : 'done',
    start: startOf(row),
    ...(end === undefined ? undefined : { end }),
    attempts: 1 + row.reduce((sum, entry) => sum + retriesOf(entry), 0),
    subline: sublineOf(row, undefined)
  }
}

const lentTitle = (entry: Journaled | undefined) => {
  if (entry === undefined) return lentStepTitle('agent_work')
  const { step, key } = entry
  const kind = launchOf(step.id)?.prefix

  if (step.kind === 'agent' && kind === 'agent_work') return step.role ?? lentStepTitle('agent_work')

  if (step.kind === 'child') return step.child?.loopTitle ?? lentStepTitle('call')

  if (step.kind === 'wait') return lentStepTitle('wait_for')

  return kind === undefined ? stepOfVisit(splitKey(key).head) : lentStepTitle(kind)
}
