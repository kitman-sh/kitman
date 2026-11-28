import type { AgentEvent, AttemptTokens, RunShow, TokenUsage } from '@kitman/core'
import type { DateRange } from './token-report-runs'

/** KIT-273's measure: the Kitman MCP server's share of a week of Claude Code usage. */
export const kit273KitmanShare = 0.08

/** One agent Step attempt whose Harness reported its tokens. */
export type SpentAttempt = {
  readonly runId: string
  readonly loop: string
  readonly step: string
  readonly agent: string
  readonly stepAttemptId: string
  readonly tokens: TokenUsage
  readonly harness?: string
  /** What the launch named; missing when it left the Harness its default. */
  readonly model?: string
  readonly tasks: readonly string[]
  /** What the last reported attempt before it spent, when this one's tokens can include it. */
  readonly mayRepeat?: TokenUsage
}

export const totalOf = (tokens: TokenUsage) => tokens.input + tokens.output + tokens.cached

const added = (left: TokenUsage, right: TokenUsage): TokenUsage => ({
  input: left.input + right.input,
  output: left.output + right.output,
  cached: left.cached + right.cached
})

const nothing: TokenUsage = { input: 0, output: 0, cached: 0 }

/** What of a shown Run the report reads. */
export type ShownSpend = {
  readonly run: { readonly id: string }
  readonly graph: {
    readonly columns: ReadonlyArray<
      ReadonlyArray<{
        readonly attempts: ReadonlyArray<{ readonly id: string }>
        readonly agent?: { readonly id: string }
      }>
    >
  }
  readonly steps: RunShow['steps']
}

const includes = (tokens: TokenUsage, part: AttemptTokens | undefined): part is TokenUsage =>
  part !== undefined &&
  part !== 'none' &&
  totalOf(part) > 0 &&
  tokens.input >= part.input &&
  tokens.output >= part.output &&
  tokens.cached >= part.cached

/** The attempts of a shown Run that reported tokens, each with its Loop, Step, Agent, Harness, model and Tasks. */
export const spentAttempts = (loop: string, shown: ShownSpend, tasks: readonly string[] = []): SpentAttempt[] => {
  const agentOf = new Map(
    shown.graph.columns.flat().flatMap(node => node.attempts.map(attempt => [attempt.id, node.agent?.id] as const))
  )

  return shown.steps.flatMap(step =>
    step.attempts.flatMap((attempt, index) => {
      const { tokens } = attempt

      if (tokens === undefined || tokens === 'none') return []
      const before = step.attempts.slice(0, index).findLast(earlier => earlier.tokens !== undefined)?.tokens

      return [
        {
          runId: shown.run.id,
          loop,
          step: step.name,
          agent: agentOf.get(attempt.id) ?? 'unknown',
          stepAttemptId: attempt.id,
          tokens,
          ...(attempt.harness === undefined ? undefined : { harness: attempt.harness }),
          ...(attempt.model === undefined ? undefined : { model: attempt.model }),
          ...(includes(tokens, before) ? { mayRepeat: before } : undefined),
          tasks
        }
      ]
    })
  )
}

export type Ranked = { readonly key: string; readonly tokens: TokenUsage; readonly attempts: number }

/** The attempts' tokens added up by `key`, most first. */
export const rankBy = (attempts: readonly SpentAttempt[], key: (attempt: SpentAttempt) => string): Ranked[] => {
  const ranked = new Map<string, { tokens: TokenUsage; attempts: number }>()

  for (const attempt of attempts) {
    const held = ranked.get(key(attempt)) ?? { tokens: nothing, attempts: 0 }
    ranked.set(key(attempt), { tokens: added(held.tokens, attempt.tokens), attempts: held.attempts + 1 })
  }

  return [...ranked]
    .map(([name, held]) => ({ key: name, ...held }))
    .sort((left, right) => totalOf(right.tokens) - totalOf(left.tokens) || left.key.localeCompare(right.key))
}

const isKitmanTool = (name: string) => /kitman/i.test(name)

const charactersOf = (event: AgentEvent) => {
  switch (event.kind) {
    case 'tool_call':
      return event.name.length + JSON.stringify(event.arguments).length
    case 'tool_result':
      return event.output.length
    case 'message':
      return event.text.length
    default:
      return 0
  }
}

/** Of a Transcript's characters, how many its Kitman MCP calls and their results take, and how many there are. */
export const kitmanCharacters = (events: readonly AgentEvent[]) => {
  const kitmanCalls = new Set<string>()
  let kitman = 0
  let all = 0

  for (const event of events) {
    const chars = charactersOf(event)

    all += chars

    if (event.kind === 'tool_call' && isKitmanTool(event.name)) kitmanCalls.add(event.callId)

    if (
      (event.kind === 'tool_call' && isKitmanTool(event.name)) ||
      (event.kind === 'tool_result' && kitmanCalls.has(event.callId))
    )
      kitman += chars
  }

  return { kitman, all }
}

/**
 * The Kitman MCP share of the attempts' tokens: each attempt's tokens weighted by the share of its Transcript's
 * characters that Kitman calls and results take. Tool definitions are not in a Transcript, so it leaves them out.
 */
export const kitmanShare = (
  attempts: ReadonlyArray<{ readonly tokens: TokenUsage; readonly kitman: number; readonly all: number }>
) => {
  const total = attempts.reduce((sum, attempt) => sum + totalOf(attempt.tokens), 0)

  if (total === 0) return undefined

  const kitman = attempts.reduce(
    (sum, attempt) => sum + (attempt.all === 0 ? 0 : (totalOf(attempt.tokens) * attempt.kitman) / attempt.all),
    0
  )

  return kitman / total
}

export const number = (value: number) => value.toLocaleString('en-US')

const percent = (share: number) => `${(share * 100).toFixed(1)}%`

const table = (title: string, rows: readonly Ranked[], total: number, limit: number) => [
  `## ${title}`,
  '',
  '| Rank | Name | Total | Input | Output | Cached | Attempts | Share |',
  '| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ...rows
    .slice(0, limit)
    .map(
      (row, index) =>
        `| ${index + 1} | ${row.key} | ${number(totalOf(row.tokens))} | ${number(row.tokens.input)} | ${number(row.tokens.output)} | ${number(row.tokens.cached)} | ${row.attempts} | ${total === 0 ? '-' : percent(totalOf(row.tokens) / total)} |`
    ),
  ''
]

/** The report, as Markdown. */
export const reportLines = (input: {
  readonly range: Pick<DateRange, 'start' | 'end'>
  readonly cost: readonly string[]
  readonly runs: number
  readonly unreported: number
  readonly attempts: readonly SpentAttempt[]
  readonly kitmanShare: number | undefined
  readonly limit: number
}) => {
  const total = input.attempts.reduce((sum, attempt) => sum + totalOf(attempt.tokens), 0)

  return [
    `# Token use from ${input.range.start} to ${input.range.end}`,
    '',
    `${input.runs} Runs, ${input.attempts.length} attempts reporting ${number(total)} tokens; ${input.unreported} attempts reported none or were never reported on.`,
    '',
    ...input.cost,
    table(
      'By Loop',
      rankBy(input.attempts, attempt => attempt.loop),
      total,
      input.limit
    ),
    table(
      'By Step',
      rankBy(input.attempts, attempt => `${attempt.loop} / ${attempt.step}`),
      total,
      input.limit
    ),
    table(
      'By Agent',
      rankBy(input.attempts, attempt => attempt.agent),
      total,
      input.limit
    ),
    table(
      'By Run',
      rankBy(input.attempts, attempt => `${attempt.runId} (${attempt.loop})`),
      total,
      input.limit
    ),
    '## Kitman MCP share',
    '',
    input.kitmanShare === undefined
      ? 'No attempt reported tokens, so there is no share to compare.'
      : `${percent(input.kitmanShare)} of these tokens, estimated from Transcript characters, against ${percent(kit273KitmanShare)} in KIT-273 (${input.kitmanShare > kit273KitmanShare ? 'up' : 'down'} ${(Math.abs(input.kitmanShare - kit273KitmanShare) * 100).toFixed(1)} percentage points). It leaves out tool definitions, which no Transcript holds.`,
    ''
  ].flat()
}
