import { agentWork, alertTask, artifact, ask, call, defineLoop, note } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import build from './build'
import { OneSentence } from './text-limits'

const Input = Schema.Struct({
  /** The alert as the monitoring Connection received it. */
  alert: Schema.Record(Schema.String, Schema.Json),
  /** Where a fix is built; the Team's default repository when left out. */
  repoBindingId: Schema.optional(Schema.String),
  /** How long a conclusion stands: a repeat within it is folded in, not investigated again; 6 when left out. */
  windowHours: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(720))),
  /**
   * Starts a fix unasked when the cause is in code and the conclusion is confident. A Team opts in with `values` on the
   * When Clause of the Kit that declares Firewatch for it.
   */
  autoFix: Schema.optional(Schema.Boolean)
})

type Alert = (typeof Input.Type)['alert']

const Conclusion = Schema.Struct({
  summary: OneSentence,
  cause: Schema.String,
  /** high: the evidence shows it; medium: it fits but something is unchecked; low: a best guess. */
  confidence: Schema.Literals(['high', 'medium', 'low']),
  /** Logs, metrics, commits or code that support the conclusion. */
  sources: Schema.NonEmptyArray(Schema.String),
  /** Each telemetry source tried, and whether it could be read. */
  telemetry: Schema.Array(
    Schema.Struct({ source: Schema.String, reached: Schema.Boolean, tried: Schema.optional(Schema.String) })
  ),
  /** Whether the cause is in code Kitman can change. */
  inCode: Schema.Boolean,
  /** The fix, when the cause is in code. */
  fix: Schema.optional(Schema.String)
})

type Conclusion = typeof Conclusion.Type

const FixRequest = Schema.Struct({ words: Schema.String, outcome: Schema.Literal('bug') })

const Output = Schema.Struct({
  /** folded: a repeat joined earlier work; resolved: it resolved with nothing to investigate; concluded. */
  status: Schema.Literals(['folded', 'resolved', 'concluded']),
  taskId: Schema.optional(Schema.String),
  /** The Run this alert was folded into. */
  joinedRunId: Schema.optional(Schema.String),
  conclusionArtifactId: Schema.optional(Schema.String),
  /** It resolved on its own while it was being investigated. */
  resolvedDuring: Schema.Boolean,
  fix: Schema.Literals(['none', 'declined', 'started', 'failed']),
  changeRequestUrl: Schema.optional(Schema.String),
  /** The fix a person can still start from the Run's offer. */
  fixRequest: Schema.optional(FixRequest)
})

type Output = typeof Output.Type

const firstText = (alert: Alert, ...keys: readonly string[]) =>
  keys.flatMap(key => {
    const value = alert[key]

    return Predicate.isString(value) && value.trim() !== '' ? [value] : []
  })[0]

const alertTitle = (alert: Alert) => firstText(alert, 'title', 'name', 'summary') ?? 'Alert'

/** Names the alert across repeats: its fingerprint, else its title. */
const fingerprintOf = (alert: Alert) => firstText(alert, 'fingerprint', 'groupKey') ?? alertTitle(alert)

const isResolved = (alert: Alert) => firstText(alert, 'status', 'state')?.toLowerCase() === 'resolved'

const priorities = new Map(
  Object.entries({
    critical: 'urgent',
    p1: 'urgent',
    urgent: 'urgent',
    high: 'high',
    error: 'high',
    p2: 'high',
    warning: 'medium',
    medium: 'medium',
    p3: 'medium',
    low: 'low',
    info: 'low',
    p4: 'low'
  } as const)
)

/** The alert's severity as a Task priority; high when it gives none Kitman knows. */
const priorityOf = (alert: Alert) => {
  const severity = firstText(alert, 'severity', 'priority', 'level')?.toLowerCase()

  return (severity === undefined ? undefined : priorities.get(severity)) ?? 'high'
}

const investigatePrompt = (alert: Alert) =>
  [
    'Investigate this alert and conclude what happened and why.',
    '```json',
    JSON.stringify(alert, null, 2),
    '```',
    'Cite as sources the logs, metrics, commits or code that support your conclusion. List every telemetry source you tried and whether you could read it, with what you tried for one you could not; say how confident you are, lower when a source was out of reach.',
    'Say whether the cause is in code Kitman can change, and propose a fix only then.'
  ].join('\n\n')

const conclusionText = (conclusion: Conclusion, resolvedDuring: boolean) =>
  [
    conclusion.summary,
    ...(resolvedDuring ? ['It resolved on its own while it was being investigated.'] : []),
    `Cause: ${conclusion.cause} (confidence ${conclusion.confidence})`,
    'Sources:',
    ...conclusion.sources.map(source => `- ${source}`),
    ...(conclusion.telemetry.some(source => !source.reached)
      ? [
          'Out of reach:',
          ...conclusion.telemetry
            .filter(source => !source.reached)
            .map(source => `- ${source.source}${source.tried === undefined ? '' : `: ${source.tried}`}`)
        ]
      : []),
    ...(conclusion.fix === undefined ? [] : [`Fix: ${conclusion.fix}`])
  ].join('\n')

/**
 * Turns an alert into a cited cause on its Bug Task, found by fingerprint or made. A repeat while the alert is being
 * investigated, or soon after, is folded into that Run as another occurrence. A resolve during the investigation is
 * stated in the report. A fix in code is offered with a default, so the Run never waits on it: started unasked only
 * when the Team opted in and the conclusion is confident, else left as an offer on the Run.
 */
export default defineLoop({
  id: 'firewatch',
  version: '1.0.0',
  title: 'Firewatch',
  input: Input,
  output: Output,
  outcome: 'investigation',
  agents: { investigator: 'investigator' },
  checkout: 'read',
  when: [{ event: 'monitoring.alert', input: { alert: 'alert' } }],
  offers: [{ id: 'build-fix', title: 'Build the fix', loop: 'build', from: 'fixRequest' }],
  capabilities: ['agent_work', 'ask', 'create_tasks'],
  calls: () => [build],
  run: input =>
    Effect.gen(function* () {
      const fingerprint = fingerprintOf(input.alert)
      const resolved = isResolved(input.alert)
      const windowHours = input.windowHours ?? 6
      const request = { fingerprint, title: alertTitle(input.alert), windowHours, priority: priorityOf(input.alert) }

      const placed = yield* alertTask('task', { ...request, ...(resolved ? { resolved } : undefined) })
      const taskId = placed.taskId === undefined ? undefined : { taskId: placed.taskId }

      if (placed.joined !== undefined)
        return {
          status: 'folded',
          ...taskId,
          joinedRunId: placed.joined.runId,
          resolvedDuring: false,
          fix: 'none'
        } satisfies Output

      if (resolved) return { status: 'resolved', ...taskId, resolvedDuring: false, fix: 'none' } satisfies Output

      const conclusion = yield* agentWork('investigate', {
        agent: 'investigator',
        prompt: investigatePrompt(input.alert),
        output: Conclusion
      })

      // A resolve that arrived while investigating was folded into this Run's Task.
      const resolvedDuring = (yield* alertTask('task:check', request)).resolved === true

      const stored = yield* artifact('conclusion', {
        kind: 'investigation_conclusion',
        title: request.title,
        text: conclusionText(conclusion, resolvedDuring),
        data: { alert: input.alert, sources: conclusion.sources, confidence: conclusion.confidence }
      })

      yield* note('summary', { text: conclusion.summary, artifactId: stored.artifactId })

      const concluded = {
        status: 'concluded',
        ...taskId,
        conclusionArtifactId: stored.artifactId,
        resolvedDuring
      } as const

      if (conclusion.fix === undefined || !conclusion.inCode) return { ...concluded, fix: 'none' } satisfies Output

      const fixRequest = {
        words: `${conclusion.fix}\n\n${conclusionText(conclusion, resolvedDuring)}`,
        outcome: 'bug' as const
      }

      const confident = conclusion.confidence === 'high' && !resolvedDuring

      const answer = yield* ask('start-fix', {
        prompt: `${conclusion.summary}\n\nStart a Build that fixes it as a bug: ${conclusion.fix}?`,
        options: [
          { value: 'Start a fix', description: 'A Build fixes it as a bug and opens a ChangeRequest.' },
          { value: 'Not now', description: 'Keeps the finding on the Task.' }
        ],
        recommended: confident ? 'Start a fix' : 'Not now',
        recommendationReason: confident
          ? 'Firewatch is confident of the cause and the alert is still firing.'
          : resolvedDuring
            ? 'The alert resolved while Firewatch looked, so a fix can wait for a person to judge.'
            : 'Firewatch is not confident of the cause, so a fix could aim at the wrong thing.',
        default: input.autoFix === true && confident ? 'Start a fix' : 'Not now',
        timeout: '1 hour'
      })

      if (answer === 'Not now') return { ...concluded, fix: 'declined', fixRequest } satisfies Output

      return yield* call('fix', build, {
        ...fixRequest,
        ...taskId,
        ...(input.repoBindingId === undefined ? undefined : { repoBindingId: input.repoBindingId })
      }).pipe(
        Effect.map(
          fixed => ({ ...concluded, fix: 'started', changeRequestUrl: fixed.changeRequest.url }) satisfies Output
        ),
        Effect.catchTag('ChildFailed', () =>
          Effect.succeed({ ...concluded, fix: 'failed', fixRequest } satisfies Output)
        )
      )
    })
})
