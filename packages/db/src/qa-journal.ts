import {
  canonicalSha256,
  journalFailure,
  journalSuccess,
  phaseEnded,
  phaseEntered,
  type PhaseRounds
} from '@kitman/core'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'

/** One try of an agent Step. */
export type AttemptFixture = {
  readonly status: 'completed' | 'failed' | 'canceled' | 'waiting'
  readonly failure?: string
  /** A Runner holds it now. */
  readonly leased?: true
}

/** One journal Activity, with what it launched. */
export type StepFixture = {
  /** Its Activity's name, which is its deferred's too. */
  readonly name: string
  /** How long it took; a Step still open takes none. */
  readonly minutes: number
  readonly exit: JsonValue
  /** What its deferred resolved to; left out while it is open, or when it launched nothing. */
  readonly resolved?: JsonValue
  readonly attempts?: readonly AttemptFixture[]
  readonly verification?: { readonly status: 'waiting' | 'completed'; readonly leased?: true }
  readonly question?: { readonly prompt: string; readonly recommended: string; readonly options: readonly string[] }
  /** The Child Run it called, which waits for a Runner until it has an Output. */
  readonly calls?: { readonly loop: string; readonly output?: JsonValue }
}

export const revisionOf = (name: string) => canonicalSha256(name).slice(0, 40)

export const recorded = (name: string, value: JsonValue): StepFixture => ({
  name,
  minutes: 0,
  exit: journalSuccess(value)
})

const entered = (title: string, rounds?: PhaseRounds) =>
  recorded(phaseEntered(title), { title, ...(rounds === undefined ? undefined : { rounds: { ...rounds } }) })

const left = (title: string, ok = true) => recorded(phaseEnded(title), { ok })

/** A Step that launched work and waits on its deferred. */
const launched = (name: string, minutes: number, value?: JsonValue): StepFixture => ({
  name,
  minutes,
  exit: journalSuccess(null),
  ...(value === undefined ? undefined : { resolved: journalSuccess(value) })
})

const tagged = (tag: string, fields: JsonObject) => ({ _tag: tag, ...fields })

const visit = (name: string, payload: JsonObject, outcome: string, result: JsonObject = {}) =>
  recorded('step/' + name, { payload, outcome, result: tagged(outcome, result) })

const stepFailed = (step: string, reason: string) => tagged('StepFailed', { step, reason })

const failedVisit = (name: string, payload: JsonObject, step: string, reason: string) =>
  recorded('step/' + name, { payload, outcome: 'StepFailed', error: stepFailed(step, reason) })

/** What the seeded Build made: its words, and the revision and report it ends with. */
export type BuildFixture = { readonly words: string; readonly summary: string }

const implementing = ({ words }: BuildFixture) => ({ words, taskId: null, outcome: 'feature', continuing: null })

/** Every Build here is a feature's, so `reproduced` finds nothing to prove and none enters Reproduce. */
const started = ({ words }: BuildFixture) => [
  entered('Prepare'),
  recorded('write_back/write-back:started', null),
  recorded('task_criteria/criteria:start', {}),
  left('Prepare'),
  visit('reproduced', { words, outcome: 'feature', continuing: null }, 'NotNeeded'),
  entered('Implement')
]

const implementStep = 'agent_work/implemented/implement'

/** A Build whose agent still implements, or holds no Runner to do so. */
export const implementingBuild = (build: BuildFixture, attempt: AttemptFixture): StepFixture[] => [
  ...started(build),
  { ...launched(implementStep, 0), attempts: [attempt] }
]

/** A Build whose implementing agent failed for good. */
export const failedBuild = (build: BuildFixture, reason: string): StepFixture[] => [
  ...started(build),
  {
    ...launched(implementStep, 18),
    resolved: journalFailure(stepFailed('implemented/implement', reason)),
    attempts: [
      { status: 'failed', failure: 'The Runner stopped responding' },
      { status: 'failed', failure: reason }
    ]
  },
  failedVisit('implemented', implementing(build), 'implemented/implement', reason),
  left('Implement', false),
  recorded('write_back/write-back:failed', null)
]

const claims = ['The search suite passes']

const implemented = (build: BuildFixture, attempts: readonly AttemptFixture[]): StepFixture[] => {
  const output = { title: build.words, summary: build.summary, claims }

  return [
    ...started(build),
    { ...launched(implementStep, 24, output), attempts },
    visit('implemented', implementing(build), 'Implemented', { ...output, criteria: [] }),
    left('Implement')
  ]
}

const verifiedHead = (build: BuildFixture) => ({
  revision: revisionOf(build.words),
  tree: revisionOf('tree of ' + build.words),
  passed: true,
  checks: [
    {
      name: 'test',
      command: 'bun run test',
      status: 'passed',
      preExisting: false,
      durationMs: 41_200,
      evidenceId: 'evidence-test-passed'
    }
  ]
})

const synced = launched('sync/rallied/reviewed/sync', 1, { status: 'up_to_date', base: revisionOf('main') })

const verified = (build: BuildFixture): StepFixture[] => [
  entered('Verify'),
  synced,
  { ...launched('verify/rallied/reviewed/verify', 4, verifiedHead(build)), verification: { status: 'completed' } },
  left('Verify')
]

const maxRounds = 3

const reviewStep = 'rallied/reviewed/review'

/** A Build in its first review round, whose Review waits for a Runner. */
export const reviewingBuild = (build: BuildFixture): StepFixture[] => [
  ...implemented(build, [{ status: 'completed' }]),
  ...verified(build),
  entered('Review', { round: 1, maxRounds }),
  { ...launched('call/' + reviewStep, 0), calls: { loop: 'review' } }
]

const rallyStart = { target: null, outcome: 'feature', claims, suggested: [], fixer: 'implementer', scope: null }

const scopeMet = { met: true, unmet: [] }

/** A Build whose review rally ended, leaving `open` findings standing. */
const rallied = (build: BuildFixture, attempts: readonly AttemptFixture[], open: readonly string[]): StepFixture[] => {
  const head = verifiedHead(build)

  const findings = open.map((detail, index) => ({
    id: 'f' + (index + 1),
    severity: 'major',
    file: 'src/search.ts',
    line: 40 + index,
    detail,
    seats: ['code-review']
  }))

  const report = {
    summary: open.length === 0 ? 'No findings: nothing stands in the way of merging.' : open.join(' '),
    findings,
    dropped: [],
    followUps: [],
    verdicts: [],
    blocking: open.length > 0,
    artifactId: 'findings',
    scope: scopeMet
  }

  return [
    ...implemented(build, attempts),
    ...verified(build),
    entered('Review', { round: 1, maxRounds }),
    { ...launched('call/' + reviewStep, 9, report), calls: { loop: 'review', output: report } },
    left('Review'),
    visit('rallied/reviewed', { ...rallyStart, round: 1, maxRounds, rebuttals: [] }, 'Reviewed', {
      head,
      findings,
      verdicts: [],
      scope: scopeMet,
      review: reviewStep
    }),
    visit('rallied', { ...rallyStart, maxRounds }, 'Settled', {
      head,
      round: 1,
      settled: { open: findings, withdrawn: [], standing: [] },
      scope: scopeMet,
      outOfScope: [],
      blockingCounts: [open.length],
      review: reviewStep,
      claims,
      conflicts: []
    })
  ]
}

/** A Build that asks a person about the finding its rally left standing. */
export const askingBuild = (
  build: BuildFixture,
  finding: string,
  question: NonNullable<StepFixture['question']>
): StepFixture[] => [
  ...rallied(build, [{ status: 'completed' }], [finding]),
  entered('Land'),
  { ...launched('ask/standing/unsettled', 0), question }
]

export type OpenedChangeRequest = { readonly id: string; readonly number: string; readonly url: string }

/** A Build that opened its ChangeRequest. */
export const openedBuild = (
  build: BuildFixture,
  changeRequest: OpenedChangeRequest,
  attempts: readonly AttemptFixture[],
  unsettled: readonly string[]
): StepFixture[] => [
  ...rallied(build, attempts, unsettled),
  recorded('change_request/opened/change-request', changeRequest),
  recorded('write_back/opened/write-back', null),
  visit('opened', { title: build.words, body: build.summary, continues: null, report: 'kitman-build' }, 'Opened', {
    changeRequest
  })
]

export const buildOutput = (
  build: BuildFixture,
  changeRequest: OpenedChangeRequest,
  unsettled: readonly string[]
): JsonObject => {
  const { revision, tree } = verifiedHead(build)

  return {
    changeRequest,
    revision,
    tree,
    settled: unsettled.length === 0,
    unsettled,
    rounds: 1,
    stopped: unsettled.length === 0 ? 'settled' : 'max_rounds',
    criteria: [],
    scope: scopeMet,
    blockingCounts: [unsettled.length]
  }
}

/** A Shepherd that found its ChangeRequest's pipeline green and its threads answered. */
export const shepherded = (changeRequest: OpenedChangeRequest, head: string): StepFixture[] => {
  const pipeline = { head, status: 'success', source: 'forge', jobs: [] }

  return [
    recorded('pipeline_status/looked/pipeline', pipeline),
    recorded('review_threads/looked/answered/threads', { threads: [] }),
    visit('looked/answered', { charge: { changeRequestId: changeRequest.id, target: 'main', merge: false } }, 'Onward'),
    launched('wait_for/looked/mergeable', 6, {
      type: 'change_request.mergeable',
      payload: { changeRequestId: changeRequest.id, mergeable: true }
    }),
    recorded('write_back/write-back', null)
  ]
}
