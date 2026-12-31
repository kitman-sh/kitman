import { alertTask, artifact, ask, call, defineLoop, note, step } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { investigator } from './agents'
import build from './build'
import { isNothingToDo } from './build-schemas'
import { decisionTable } from './decision-table'
import { OneSentence } from './text-limits'

const Input = Schema.Struct({
  alert: Schema.Record(Schema.String, Schema.Json).annotate({
    description: 'The alert as the monitoring Connection received it.'
  }),
  repoBindingId: Schema.optional(Schema.String).annotate({
    description: "Where a fix is built; the Team's default repository when left out."
  }),
  windowHours: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(720))
  ).annotate({
    description:
      'How long a conclusion stands: a repeat within it is folded in, not investigated again; 6 when left out.'
  }),
  autoFix: Schema.optional(Schema.Boolean).annotate({
    description:
      'Starts a fix when nobody answers within an hour, if the cause is in code and the conclusion is confident. A Team opts in with `values` on the When Clause of the Kit that declares Firewatch for it.'
  })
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
  status: Schema.Literals(['folded', 'resolved', 'concluded']).annotate({
    description: 'folded: a repeat joined earlier work; resolved: it resolved with nothing to investigate; concluded.'
  }),
  taskId: Schema.optional(Schema.String).annotate({
    description: 'The Task that tracks the alert, when there is one.'
  }),
  joinedRunId: Schema.optional(Schema.String).annotate({ description: 'The Run this alert was folded into.' }),
  conclusionArtifactId: Schema.optional(Schema.String).annotate({
    description: "The Artifact holding the investigation's conclusion."
  }),
  resolvedDuring: Schema.Boolean.annotate({ description: 'It resolved on its own while it was being investigated.' }),
  fix: Schema.Literals(['none', 'declined', 'started', 'failed', 'unneeded']).annotate({
    description:
      'Whether a fix was started: none was offered, a person declined it, it started, starting it failed, or its Build found nothing needed changing.'
  }),
  changeRequestUrl: Schema.optional(Schema.String).annotate({
    description:
      "The fix's ChangeRequest, when a fix opened one; with an unneeded fix, the one left open for a person to close."
  }),
  fixRequest: Schema.optional(FixRequest).annotate({
    description: "The fix a person can still start from the Run's offer."
  })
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

const AlertRequest = {
  fingerprint: Schema.String,
  title: Schema.String,
  windowHours: Schema.Int,
  priority: Schema.Literals(['urgent', 'high', 'medium', 'low'])
}

/** A repeat joined earlier work on the alert's Task. */
export class Folded extends Schema.TaggedClass<Folded>()('Folded', {
  taskId: Schema.optional(Schema.String),
  joinedRunId: Schema.String
}) {}

/** It resolved with nothing open to investigate. */
export class AlertResolved extends Schema.TaggedClass<AlertResolved>()('AlertResolved', {
  taskId: Schema.optional(Schema.String)
}) {}

/** The alert's Task, found or made, for an investigation. */
export class Placed extends Schema.TaggedClass<Placed>()('Placed', { taskId: Schema.optional(Schema.String) }) {}

/** Finds the alert's Task by fingerprint or makes one, and folds a repeat into the Run already on it. */
export const folded = step('folded', {
  payload: { ...AlertRequest, resolved: Schema.Boolean },
  success: Schema.Union([Folded, AlertResolved, Placed]),
  run: ({ resolved, ...request }) =>
    Effect.gen(function* () {
      const placed = yield* alertTask('task', { ...request, ...(resolved ? { resolved } : undefined) })
      const taskId = placed.taskId === undefined ? undefined : { taskId: placed.taskId }

      if (placed.joined !== undefined) return new Folded({ ...taskId, joinedRunId: placed.joined.runId })

      return resolved ? new AlertResolved({ ...taskId }) : new Placed({ ...taskId })
    })
})

/** The investigator's conclusion on the alert. The Loop that uses it names an `investigator` agent. */
export const investigated = step('investigated', {
  payload: { alert: Input.fields.alert },
  success: Conclusion,
  run: ({ alert }) => investigator('investigate', { prompt: investigatePrompt(alert), output: Conclusion })
})

export class Concluded extends Schema.TaggedClass<Concluded>()('Concluded', {
  artifactId: Schema.String,
  resolvedDuring: Schema.Boolean
}) {}

/** Stores the conclusion and notes it on the Task, saying when the alert resolved meanwhile. */
export const concluded = step('concluded', {
  payload: { alert: Input.fields.alert, request: Schema.Struct(AlertRequest), conclusion: Conclusion },
  success: Concluded,
  run: ({ alert, request, conclusion }) =>
    Effect.gen(function* () {
      // A resolve that arrived while investigating was folded into this Run's Task.
      const resolvedDuring = (yield* alertTask('task', request)).resolved === true

      const stored = yield* artifact('conclusion', {
        kind: 'investigation_conclusion',
        title: request.title,
        text: conclusionText(conclusion, resolvedDuring),
        data: { alert, sources: conclusion.sources, confidence: conclusion.confidence }
      })

      yield* note('summary', { text: conclusion.summary, artifactId: stored.artifactId })

      return new Concluded({ artifactId: stored.artifactId, resolvedDuring })
    })
})

export class FixDeclined extends Schema.TaggedClass<FixDeclined>()('FixDeclined', {}) {}

export class FixStarted extends Schema.TaggedClass<FixStarted>()('FixStarted', { changeRequestUrl: Schema.String }) {}

/** The Build it started failed. */
export class FixFailed extends Schema.TaggedClass<FixFailed>()('FixFailed', {}) {}

/** The Build it started changed nothing, as nothing needed changing. */
export class FixUnneeded extends Schema.TaggedClass<FixUnneeded>()('FixUnneeded', {
  changeRequestUrl: Schema.optionalKey(Schema.String)
}) {}

/** Asks whether to start a Build that fixes the cause as a bug, and starts it when the answer says so. */
export const fixOffered = step('fixOffered', {
  payload: {
    summary: Schema.String,
    fix: Schema.String,
    fixRequest: FixRequest,
    confident: Schema.Boolean,
    resolvedDuring: Schema.Boolean,
    autoFix: Schema.Boolean,
    taskId: Schema.optional(Schema.String),
    repoBindingId: Schema.optional(Schema.String)
  },
  success: Schema.Union([FixDeclined, FixStarted, FixFailed, FixUnneeded]),
  run: ({ summary, fix, fixRequest, confident, resolvedDuring, autoFix, taskId, repoBindingId }) =>
    Effect.gen(function* () {
      const answer = yield* ask('start-fix', {
        question: `${summary}\n\nStart a Build that fixes it as a bug: ${fix}?`,
        body: [
          decisionTable(
            ['Field', 'Value'],
            [
              ['Summary', summary],
              ['Proposed fix', fix],
              ['Confident', confident ? 'Yes' : 'No'],
              ['Resolved during investigation', resolvedDuring ? 'Yes' : 'No']
            ]
          )
        ],
        options: [
          {
            id: 'start_fix',
            label: 'Start a fix',
            action: 'Start fix',
            consequence: 'A Build fixes it as a bug and opens a ChangeRequest.'
          },
          {
            id: 'not_now',
            label: 'Not now',
            consequence: 'Keeps the finding on the Task.'
          }
        ],
        recommendation: {
          option: confident ? 'start_fix' : 'not_now',
          why: confident
            ? 'Firewatch is confident of the cause and the alert is still firing.'
            : resolvedDuring
              ? 'The alert resolved while Firewatch looked, so a fix can wait for a person to judge.'
              : 'Firewatch is not confident of the cause, so a fix could aim at the wrong thing.'
        },
        unanswered: { applies: autoFix && confident ? 'start_fix' : 'not_now', on: '1 hour' }
      })

      switch (answer) {
        case 'not_now':
          return new FixDeclined()
        case 'start_fix':
          break
      }

      return yield* call('fix', build, {
        ...fixRequest,
        ...(taskId === undefined ? undefined : { taskId }),
        ...(repoBindingId === undefined ? undefined : { repoBindingId })
      }).pipe(
        Effect.map(fixed =>
          isNothingToDo(fixed)
            ? new FixUnneeded(fixed.changeRequest === undefined ? {} : { changeRequestUrl: fixed.changeRequest.url })
            : new FixStarted({ changeRequestUrl: fixed.changeRequest.url })
        ),
        Effect.catchTag('ChildFailed', () => Effect.succeed(new FixFailed()))
      )
    })
})

/**
 * Turns an alert into a cited cause on its Bug Task, found by fingerprint or made. A repeat while the alert is being
 * investigated, or soon after, is folded into that Run as another occurrence. A resolve during the investigation is
 * stated in the report. A fix in code is offered with a default, so the Run never waits on it: started unasked only
 * when the Team opted in and the conclusion is confident, else left as an offer on the Run.
 */
export default defineLoop({
  id: 'firewatch',
  version: '2.2.0',
  intent: {
    goal: "Investigate the alert it was started for and write its cited cause on the alert's Bug Task, unless the alert repeats earlier work or resolved first.",
    doneWhen: ["The Output's `status` is one of `folded`, `resolved` and `concluded`."]
  },
  title: 'Firewatch',
  description: 'Investigates an alert and writes its cited cause on a Bug Task, offering a fix.',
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
      const request = {
        fingerprint: fingerprintOf(input.alert),
        title: alertTitle(input.alert),
        windowHours: input.windowHours ?? 6,
        priority: priorityOf(input.alert)
      }

      const placed = yield* folded({ ...request, resolved: isResolved(input.alert) })
      const taskId = placed.taskId === undefined ? undefined : { taskId: placed.taskId }

      if (placed._tag === 'Folded')
        return {
          status: 'folded',
          ...taskId,
          joinedRunId: placed.joinedRunId,
          resolvedDuring: false,
          fix: 'none'
        } satisfies Output

      if (placed._tag === 'AlertResolved')
        return { status: 'resolved', ...taskId, resolvedDuring: false, fix: 'none' } satisfies Output

      const conclusion = yield* investigated({ alert: input.alert })
      const { artifactId, resolvedDuring } = yield* concluded({ alert: input.alert, request, conclusion })

      const ended = {
        status: 'concluded',
        ...taskId,
        conclusionArtifactId: artifactId,
        resolvedDuring
      } as const

      if (conclusion.fix === undefined || !conclusion.inCode) return { ...ended, fix: 'none' } satisfies Output

      const fixRequest = {
        words: `${conclusion.fix}\n\n${conclusionText(conclusion, resolvedDuring)}`,
        outcome: 'bug' as const
      }

      const offered = yield* fixOffered({
        summary: conclusion.summary,
        fix: conclusion.fix,
        fixRequest,
        confident: conclusion.confidence === 'high' && !resolvedDuring,
        resolvedDuring,
        autoFix: input.autoFix === true,
        ...taskId,
        ...(input.repoBindingId === undefined ? undefined : { repoBindingId: input.repoBindingId })
      })

      if (offered._tag === 'FixStarted')
        return { ...ended, fix: 'started', changeRequestUrl: offered.changeRequestUrl } satisfies Output

      if (offered._tag === 'FixFailed') return { ...ended, fix: 'failed', fixRequest } satisfies Output

      if (offered._tag === 'FixUnneeded')
        return {
          ...ended,
          fix: 'unneeded',
          ...(offered.changeRequestUrl === undefined ? undefined : { changeRequestUrl: offered.changeRequestUrl })
        } satisfies Output

      return { ...ended, fix: 'declined', fixRequest } satisfies Output
    })
})
