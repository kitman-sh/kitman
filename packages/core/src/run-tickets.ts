import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { Run, RunDisplayState, RunGraph, RunGraphNode, RunGraphTicket } from './loop'
import { ticketWaves } from './plan-waves'

/** What the journal keeps of a defined Step's visit: how it ended, and with what. */
export const RunVisitRecord = Schema.Struct({
  payload: Schema.Json,
  outcome: Schema.String,
  result: Schema.optionalKey(Schema.Json),
  /** In place of a result, when it failed. */
  error: Schema.optionalKey(Schema.Json)
})

/** A defined Step's visit, such as `ticketBuilt[api]`, and when it ended. */
export type RunVisit = typeof RunVisitRecord.Type & { readonly name: string; readonly at: string }

const FiledTickets = Schema.Struct({
  tickets: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      title: Schema.String,
      blockedBy: Schema.Array(Schema.String),
      repoBindingId: Schema.optional(Schema.NullOr(Schema.String))
    })
  )
})

type FiledTicket = (typeof FiledTickets.Type)['tickets'][number]

type Outcome = NonNullable<RunGraphTicket['outcome']>

const decodeFiled = Schema.decodeUnknownOption(FiledTickets)

const decodeText = Schema.decodeOption(Schema.fromJsonString(Schema.Json))

const decodePartCount = Schema.decodeUnknownOption(Schema.Struct({ ticketsParts: Schema.Int }))

const choseUnfiled = Schema.is(Schema.Struct({ filed: Schema.Literal(false) }))

const isFailedSkip = Schema.is(Schema.Struct({ failed: Schema.Literal(true) }))

const isVisitOf = (called: string, name: string) => name === called || name.startsWith(`${called}#`)

const partPrefix = 'step//'

const partName = (visit: string, index: number) => `${partPrefix}${visit}/${index}`

/** Whether this journal Activity holds a part of the tickets a visit's own entry was too small for. */
export const isRunTicketsPart = (activity: string) => activity.startsWith(partPrefix)

/** At most 4 bytes each, so a part always fits a journal entry. */
const codePointsPerPart = /.{1,60000}/gsu

/**
 * What `runTickets` reads of a visit whose payload is left out of its journal entry: what the entry keeps in the
 * payload's place, and the Activities that hold its tickets.
 */
export const runTicketsPayload = (visit: string, payload: Schema.Json) => {
  const filed = isVisitOf('filed', visit) ? Option.getOrUndefined(decodeFiled(payload)) : undefined
  const texts = filed === undefined ? [] : (JSON.stringify(filed).match(codePointsPerPart) ?? [])

  return {
    kept: {
      ...(choseUnfiled(payload) ? { filed: false } : undefined),
      ...(texts.length === 0 ? undefined : { ticketsParts: texts.length })
    },
    parts: texts.map((text, index) => ({ name: partName(visit, index + 1), text }))
  }
}

/** What `runTickets` reads of a visit's result left out of its journal entry. */
export const runTicketResult = (result: Schema.Json) => (isFailedSkip(result) ? { failed: true } : {})

/** The visit with the tickets its entry was too small for, when the journal holds every part of them. */
export const withRunTickets = (visit: RunVisit, parts: ReadonlyMap<string, string>): RunVisit => {
  const count = Option.getOrUndefined(decodePartCount(visit.payload))?.ticketsParts ?? 0
  let text = ''

  for (let index = 1; index <= count; index += 1) {
    const part = parts.get(partName(visit.name, index))

    if (part === undefined) return visit
    text += part
  }

  return Option.match(decodeText(text), {
    onNone: () => visit,
    onSome: payload => ({ ...visit, payload })
  })
}

const outcomeStates: Record<Outcome, RunDisplayState> = { merged: 'succeeded', failed: 'failed', skipped: 'stopped' }

export const ticketOutcomeLabels: Record<Outcome, string> = { merged: 'Merged', failed: 'Failed', skipped: 'Skipped' }

const settled: readonly Run['status'][] = ['completed', 'failed', 'expired', 'canceled']

const visitPrefix = 'step/'

/** A host Activity's node is named with a prefix before its Step, as `merge_change_request/<step>`. */
const isInVisitOf = (called: string, { kind, name }: RunGraphNode) =>
  [name, ...(kind === 'activity' ? [name.slice(name.indexOf('/') + 1)] : [])].some(
    step => isVisitOf(called, step) || step.startsWith(`${called}/`)
  )

const endOf = (visit: RunVisit): Outcome => {
  if (visit.outcome === 'Merged') return 'merged'

  return visit.outcome === 'Skipped' && !isFailedSkip(visit.result) ? 'skipped' : 'failed'
}

const openState = (nodes: readonly RunGraphNode[]): RunDisplayState => {
  const open = nodes.flatMap(node => (node.endedAt === undefined ? [node.status] : []))
  const waiting = (['needs_you', 'blocked', 'paused'] as const).find(state => open.includes(state))

  return waiting ?? (open.length > 0 && open.every(state => state === 'queued') ? 'queued' : 'running')
}

/** The visit that filed the tickets a Run implements, once it has. */
const implementedFiling = (visits: readonly RunVisit[]) => {
  const at = visits.findLastIndex(visit => isVisitOf('chosen', visit.name) && visit.outcome === 'ImplementNow')
  const implement = visits[at]

  if (implement === undefined) return undefined

  return visits.slice(choseUnfiled(implement.payload) ? at : 0).findLast(visit => isVisitOf('filed', visit.name))
}

/** When a ticket's last Step ended. A resume writes its visits again, so their own time is only a fallback. */
const endedAtOf = (nodes: readonly RunGraphNode[], last: RunVisit) =>
  nodes
    .flatMap(({ id, endedAt }) => (endedAt === undefined || id.startsWith(visitPrefix) ? [] : [endedAt]))
    .toSorted((left, right) => Date.parse(left) - Date.parse(right))
    .at(-1) ?? last.at

/** A ticket's outcome so far, and whether nothing more can change it. */
const reachedOf = (key: string, nodes: readonly RunGraphNode[], visits: readonly RunVisit[]) => {
  const built = visits.findLast(visit => isVisitOf(`ticketBuilt[${key}]`, visit.name))
  const retried = visits.findLast(visit => isVisitOf(`retried[${key}]`, visit.name) && visit.outcome !== 'RetryBehind')
  const retrying = nodes.some(node => isInVisitOf(`retried[${key}]`, node))
  const last = retried ?? (retrying ? undefined : built)

  return last === undefined
    ? undefined
    : {
        outcome: endOf(last),
        endedAt: endedAtOf(nodes, last),
        final: retried !== undefined || last.outcome !== 'Failed'
      }
}

/**
 * A Plan Run's tickets in their waves, each with its state, once it implements them: the tickets are those its `filed`
 * visit took, and a ticket's state is its `ticketBuilt` and `retried` visits' and their Steps', and `ticketBased`'s
 * while it waits for its blockers. None for another Run.
 */
export const runTickets = (
  run: Pick<Run, 'status'>,
  nodes: readonly RunGraphNode[],
  visits: readonly RunVisit[]
): RunGraph['waves'] => {
  const filed = implementedFiling(visits)
  const tickets = filed === undefined ? undefined : Option.getOrUndefined(decodeFiled(filed.payload))

  if (tickets === undefined) return undefined

  const isSettled = settled.includes(run.status)
  const isStopped = visits.some(visit => visit.name.startsWith('retried[') && visit.outcome === 'Stopped')
  const lost = new Set<string>()

  const ticketOf = ({ key, title, blockedBy }: FiledTicket): RunGraphTicket => {
    const own = nodes
      .filter(node => ['ticketBased', 'ticketBuilt', 'retried'].some(step => isInVisitOf(`${step}[${key}]`, node)))
      .toSorted((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt))

    const reached = reachedOf(key, own, visits)
    const startedAt = own[0]?.startedAt ?? reached?.endedAt

    const ticket = {
      key,
      title,
      steps: own.map(node => node.id),
      ...(startedAt === undefined ? undefined : { startedAt })
    }

    if (reached !== undefined) {
      if (reached.final && reached.outcome !== 'merged') lost.add(key)

      return {
        ...ticket,
        status: outcomeStates[reached.outcome],
        outcome: reached.outcome,
        endedAt: reached.endedAt
      }
    }

    if (own.length > 0) return { ...ticket, status: isSettled ? 'stopped' : openState(own) }

    if (isStopped || blockedBy.some(blocker => lost.has(blocker))) {
      lost.add(key)

      return { ...ticket, status: outcomeStates.skipped, outcome: 'skipped' }
    }

    return { ...ticket, status: isSettled ? 'stopped' : 'queued' }
  }

  return ticketWaves(tickets.tickets).waves.map(wave => wave.map(ticketOf))
}

/** What a Run is drawn as: the Steps it reached together, and, for a Plan Run's tickets, one column per wave. */
export type RunGraphColumn =
  | { readonly kind: 'steps'; readonly nodes: readonly RunGraphNode[] }
  | { readonly kind: 'wave'; readonly wave: number; readonly tickets: readonly RunGraphTicket[] }

const startOf = (entries: readonly { readonly startedAt?: string }[]) =>
  Math.min(
    ...entries.map(entry => (entry.startedAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(entry.startedAt)))
  )

/** The graph's columns as drawn, a ticket's Steps folded into its entry in its wave's column. */
export const runGraphLayout = (graph: Pick<RunGraph, 'columns' | 'waves'>): readonly RunGraphColumn[] => {
  const { columns, waves = [] } = graph
  const folded = new Set(waves.flat().flatMap(ticket => ticket.steps))

  const placed = columns.flatMap(column => {
    const nodes = column.filter(node => !folded.has(node.id))

    return nodes.length === 0 ? [] : [{ at: startOf(nodes), column: { kind: 'steps', nodes } as const }]
  })

  let reachedAt = Number.POSITIVE_INFINITY

  const inWaves = waves.map((tickets, index) => {
    const start = startOf(tickets)

    if (Number.isFinite(start)) reachedAt = start

    return { at: reachedAt, column: { kind: 'wave', wave: index + 1, tickets } as const }
  })

  return [...placed, ...inWaves]
    .toSorted((left, right) => (left.at === right.at ? 0 : left.at - right.at))
    .map(entry => entry.column)
}
