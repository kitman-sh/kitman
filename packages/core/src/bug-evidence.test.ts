import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { catalogPath, renderErrorClasses, scanErrorClasses } from '../scripts/error-classes'
import { agentRoundName, refusedRoundName } from './agent-round'
import {
  buildBugEvidence,
  isBugEvidence,
  runFailureStep,
  type RunFailureReader,
  type RunFailureRecord
} from './bug-evidence'
import { createId } from './id'
import { kitmanErrorClasses } from './kitman-error-classes'
import type { LoopOutline, OutlineStep } from './loop-outline'
import { encodeJournalExit, journalSuccess } from './run-journal'

const workspaceId = 'ws_1'

const failedExit = (error: { readonly _tag: string } & Readonly<Record<string, string>>) =>
  Effect.runSync(encodeJournalExit(Exit.fail(error)))

const reader = (records: readonly RunFailureRecord[], hidden: readonly string[] = []): RunFailureReader => ({
  read: runId => Effect.succeed(records.find(record => record.run.id === runId)),
  canSee: run => Effect.succeed(!hidden.includes(run.id))
})

const build = (runIds: readonly string[], source: RunFailureReader) =>
  Effect.runSync(Effect.exit(buildBugEvidence({ kitmanVersion: '0.12.3', workspaceId, runIds }, source)))

const failuresOf = (exit: ReturnType<typeof build>) =>
  Exit.match(exit, { onFailure: () => [], onSuccess: evidence => evidence.failures })

const failureOf = (record: RunFailureRecord) => failuresOf(build([record.run.id], reader([record])))[0]

const fixRound = agentRoundName('fix', 2)

const lent = (step: string, name: string): OutlineStep => ({ kind: 'step', step, names: [name], at: 'src/loop.ts:1' })

/** A Loop that takes every lent Step these tests fail, and a defined Step `deploy` of the author's. */
const outline: LoopOutline = [
  lent('agentWork', 'fix'),
  lent('ask', 'approve'),
  { kind: 'call', names: ['review'], loop: 'review', at: 'src/loop.ts:2' },
  lent('waitFor', 'pipeline'),
  lent('verify', 'checks'),
  lent('compare', 'revisions'),
  lent('profileChange', 'checked'),
  lent('runDeploy', 'release'),
  lent('resolveRevisions', 'revisions'),
  lent('versions', 'tags'),
  lent('command', 'release'),
  lent('syncBase', 'base'),
  lent('measure', 'bench'),
  lent('agentWorkOnce', 'plan'),
  { kind: 'step', step: 'deploy', names: ['deploy'], defined: true, outline: [], at: 'src/loop.ts:3' }
]

const runId = createId()

const settled = (name: string, error: { readonly _tag: string } & Readonly<Record<string, string>>) => ({
  name,
  exit: failedExit(error),
  source: 'deferred' as const
})

const ran = (name: string, error: { readonly _tag: string } & Readonly<Record<string, string>>) => ({
  name,
  exit: failedExit(error),
  source: 'activity' as const
})

const agentFailure: RunFailureRecord = {
  run: { id: runId, workspaceId, status: 'failed' },
  outline,
  failedEntries: [settled(fixRound, { _tag: 'StepFailed', step: 'fix', reason: 'boom' })],
  agentAttempts: [
    { deferredName: agentRoundName('fix', 1), launchedHarness: 'claude' },
    { deferredName: fixRound, launchedHarness: 'codex' }
  ]
}

const failedRun = (failedEntries: RunFailureRecord['failedEntries'], more: Partial<RunFailureRecord> = {}) => ({
  run: { id: createId(), workspaceId, status: 'failed' as const },
  outline,
  failedEntries,
  agentAttempts: [],
  ...more
})

describe('bug evidence', () => {
  it('holds exactly the version, Step kind, Harness kind, error class and Run id', () => {
    const exit = build([runId], reader([agentFailure]))
    expect(exit).toStrictEqual(
      Exit.succeed({
        kitmanVersion: '0.12.3',
        failures: [{ runId, stepKind: 'agent', harnessKind: 'codex', errorClass: 'StepFailed' }]
      })
    )
    expect(Exit.match(exit, { onFailure: () => false, onSuccess: isBugEvidence })).toBe(true)
  })

  it('lists its Runs earliest failed first, keeping the order of runIds for Runs failed at one time', () => {
    const later = failedRun([settled('verify/checks', { _tag: 'StepFailed' })], { failedAt: 2_000 })
    const earliest = failedRun([settled('ask/approve', { _tag: 'StepFailed' })], { failedAt: 1_000 })
    const alsoLater = failedRun([settled('command/release', { _tag: 'StepFailed' })], { failedAt: 2_000 })
    const runIds = [later, alsoLater, earliest].map(record => record.run.id)

    expect(failuresOf(build(runIds, reader([later, earliest, alsoLater]))).map(failure => failure.runId)).toEqual([
      earliest.run.id,
      later.run.id,
      alsoLater.run.id
    ])
  })

  it('names a Run the platform failed before any Step none and unknown, and never carries its summary', () => {
    const summary = 'Admission refused: quota for ws_1 at /srv/secret'
    const id = createId()
    const run = { id, workspaceId, status: 'expired' as const, failureSummary: summary }
    const exit = build([id], reader([{ run, failedEntries: [], agentAttempts: [] }]))
    expect(exit).toStrictEqual(
      Exit.succeed({
        kitmanVersion: '0.12.3',
        failures: [{ runId: id, stepKind: 'none', harnessKind: 'none', errorClass: 'unknown' }]
      })
    )
    expect(JSON.stringify(exit)).not.toContain('Admission')
  })

  it('takes the Step kind from the journal name of the newest failed Step', () => {
    const kinds = [
      ['ask/approve', 'ask'],
      ['call/review', 'call'],
      ['wait_for/pipeline', 'waitFor'],
      ['verify/checks', 'verify'],
      ['compare/revisions', 'verify'],
      ['deploy/release', 'verify'],
      ['resolve/revisions', 'verify'],
      ['profile_change/checked', 'verify'],
      ['versions/tags', 'verify'],
      ['measure/bench', 'verify'],
      ['command/release', 'command'],
      ['sync/base', 'agent'],
      ['agent_work/plan:again', 'agent'],
      [refusedRoundName(fixRound), 'agent']
    ] as const

    for (const [name, stepKind] of kinds) {
      expect(failureOf(failedRun([settled(name, { _tag: 'StepFailed' })]))).toMatchObject({ stepKind })
      expect(failureOf(failedRun([ran(name, { _tag: 'StepFailed' })]))).toMatchObject({ stepKind })
    }

    const caughtThenFailed = failedRun([
      settled('verify/checks', { _tag: 'StepFailed' }),
      ran('Activity/own', { _tag: 'StepFailed' }),
      settled('ask/approve', { _tag: 'WaitTimedOut' }),
      ran('claim/lock', { _tag: 'StepFailed' })
    ])

    expect(failureOf(caughtThenFailed)).toMatchObject({ stepKind: 'ask', errorClass: 'WaitTimedOut' })
  })

  it("takes a Step kind only from a Step the Loop takes, never from an author's Activity named like one", () => {
    const failed = (name: string) => ran(name, { _tag: 'StepFailed' })
    const none = { stepKind: 'none', harnessKind: 'none', errorClass: 'unknown' }

    for (const name of ['compare/read-cache', 'deploy/count', 'resolve/cache', 'versions/cache', 'ask/approve'])
      expect(failureOf(failedRun([failed(name)], { outline: [] }))).toMatchObject(none)

    expect(failureOf(failedRun([failed('compare/read-cache')])), 'not a Step the Loop names').toMatchObject(none)
    expect(failureOf(failedRun([failed('deploy/count')])), "an Activity in the author's Step deploy").toMatchObject(
      none
    )
    expect(failureOf(failedRun([failed('verify/checks')], { outline: undefined }))).toMatchObject(none)
    expect(failureOf(failedRun([failed('output_invalid/ask/approve')])), 'not a refused agent round').toMatchObject(
      none
    )

    const displaced = failedRun([failed('wait_for/pipeline'), failed('compare/read-cache'), failed('deploy/count')])
    expect(failureOf(displaced)).toMatchObject({ stepKind: 'waitFor', errorClass: 'StepFailed' })

    expect(failureOf(failedRun([failed('compare/revisions')]))).toMatchObject({ stepKind: 'verify' })
    expect(failureOf(failedRun([failed('call/review')]))).toMatchObject({ stepKind: 'call' })
  })

  it("takes a settled deferred's Step kind even when the Loop's outline does not name the Step", () => {
    const settledAtRuntime = failedRun([settled('verify/checks', { _tag: 'StepFailed' })], { outline: undefined })

    expect(failureOf(settledAtRuntime)).toMatchObject({ stepKind: 'verify', errorClass: 'StepFailed' })
  })

  it("takes the Harness from the launch of the failing round's attempt, and none for an attempt never claimed", () => {
    const refused = failedRun([ran(refusedRoundName(fixRound), { _tag: 'OutputInvalid' })], {
      agentAttempts: [{ deferredName: fixRound, launchedHarness: 'opencode' }]
    })

    expect(failureOf(refused)).toMatchObject({ harnessKind: 'opencode', errorClass: 'OutputInvalid' })

    const unclaimed = failedRun([settled(fixRound, { _tag: 'StepFailed' })], {
      agentAttempts: [{ deferredName: fixRound }]
    })

    expect(failureOf(unclaimed)).toMatchObject({ stepKind: 'agent', harnessKind: 'none' })

    const verify = failedRun([settled('verify/checks', { _tag: 'StepFailed' })], {
      agentAttempts: [{ deferredName: 'verify/checks', launchedHarness: 'codex' }]
    })

    expect(failureOf(verify)).toMatchObject({ stepKind: 'verify', harnessKind: 'none' })
  })

  it('takes the error class a failed Step names as its code, and StepFailed for a code outside the catalog', () => {
    const conflicted = failedRun([
      settled(fixRound, { _tag: 'StepFailed', step: 'fix', reason: 'conflicts', code: 'BranchConflict' })
    ])

    expect(failureOf(conflicted)).toMatchObject({ stepKind: 'agent', errorClass: 'BranchConflict' })

    const stalled = failedRun([
      settled('verify/checks', { _tag: 'StepFailed', step: 'checks', reason: 'stalled', code: 'CheckStalled' })
    ])

    expect(failureOf(stalled)).toMatchObject({ stepKind: 'verify', errorClass: 'CheckStalled' })
    expect(runFailureStep(stalled)).toEqual({ step: 'checks', stepKind: 'verify', errorClass: 'CheckStalled' })

    const refused = failedRun([
      settled(fixRound, { _tag: 'StepFailed', step: 'fix', reason: 'no', code: 'gate_not_ready' })
    ])

    expect(failureOf(refused)?.errorClass).toBe('StepFailed')
  })

  it("uses the Run's failure code only when no Step failed", () => {
    expect(failureOf(failedRun([], { failureCode: 'StepFailed' }))?.errorClass).toBe('StepFailed')
  })

  it("maps a tagged error outside the catalog to unknown, even when the Run's code is in it", () => {
    const record = failedRun([settled('verify/checks', { _tag: 'ApiKeyIs_sk-live-123' })], {
      failureCode: 'StepFailed'
    })

    expect(failureOf(record)).toStrictEqual({
      runId: record.run.id,
      stepKind: 'verify',
      harnessKind: 'none',
      errorClass: 'unknown'
    })
    expect(failureOf(failedRun([], { failureCode: 'run expired at 3am' }))?.errorClass).toBe('unknown')
  })

  it('carries none of a Secret, code, a file path or a Loop name the Run holds', () => {
    const leaks = ['sk-live-SECRET', 'const x = eval(input)', 'apps/api/src/secret.ts', 'build-loop-private'] as const

    const run = {
      id: createId(),
      workspaceId,
      status: 'failed' as const,
      loopId: leaks[3],
      loopVersion: '9.9.9',
      output: { text: leaks[0] },
      failureSummary: leaks[2]
    }

    const attempt = {
      deferredName: fixRound,
      launchedHarness: leaks[2],
      brief: { prompt: leaks.join(' ') },
      output: { summary: leaks[1] },
      transcript: leaks.join('\n'),
      launch: { model: leaks[0], prompt: leaks[1], secrets: [leaks[0]] }
    }

    const record: RunFailureRecord = {
      run,
      outline: [{ ...lent('agentWork', 'fix'), at: leaks[2], agent: leaks[3] }],
      failedEntries: [
        { name: 'verify/checks', exit: journalSuccess({ log: leaks[1] }), source: 'deferred' },
        settled(fixRound, { _tag: 'OutputInvalid', step: leaks[3], message: leaks[1] })
      ],
      agentAttempts: [attempt],
      failureCode: leaks[0]
    }

    const exit = build([run.id], reader([record]))
    const shown = JSON.stringify(exit)

    for (const leak of [...leaks, '9.9.9']) expect(shown).not.toContain(leak)
    expect(failuresOf(exit)[0]).toStrictEqual({
      runId: run.id,
      stepKind: 'agent',
      harnessKind: 'none',
      errorClass: 'OutputInvalid'
    })
  })

  describe('refuses, naming why', () => {
    const [other, hidden, done, live] = [createId(), createId(), createId(), createId()]

    const others: RunFailureRecord[] = [
      agentFailure,
      { run: { id: other, workspaceId: 'ws_2', status: 'failed' }, failedEntries: [], agentAttempts: [] },
      { run: { id: hidden, workspaceId, status: 'failed' }, failedEntries: [], agentAttempts: [] },
      { run: { id: done, workspaceId, status: 'completed' }, failedEntries: [], agentAttempts: [] },
      { run: { id: live, workspaceId, status: 'running' }, failedEntries: [], agentAttempts: [] }
    ]

    const source = reader(others, [hidden])

    const refusal = (runIds: readonly string[]) => {
      const exit = build(runIds, source)

      if (Exit.isSuccess(exit)) throw new Error('expected a refusal')
      const error = exit.cause.reasons.find(reason => reason._tag === 'Fail')?.error

      return { reason: error?.reason, runId: error?.runId, message: error?.message }
    }

    it.each([
      [[runId, other], 'other_workspace', other, "not in the sender's Workspace"],
      [[hidden], 'not_visible', hidden, 'not one the sender can see'],
      [[createId()], 'not_visible', undefined, 'not one the sender can see'],
      [['not a run id'], 'not_visible', 'not a run id', 'not one the sender can see'],
      [[done], 'not_failed', done, 'did not end failed or expired'],
      [[live], 'not_failed', live, 'did not end failed or expired']
    ] as const)('%j as %s', (runIds, reason, named, says) => {
      const expected = named ?? runIds[0]
      const refused = refusal(runIds)
      expect(refused).toMatchObject({ reason, runId: expected })
      expect(refused.message).toContain(expected)
      expect(refused.message).toContain(says)
    })

    it('an empty list', () => {
      expect(refusal([])).toMatchObject({ reason: 'no_runs', message: 'Bug evidence needs at least one Run' })
    })
  })
})

describe('the BugEvidence contract', () => {
  const evidence = {
    kitmanVersion: '0.12.3',
    failures: [{ runId, stepKind: 'agent', harnessKind: 'codex', errorClass: 'StepFailed' }]
  }

  it('takes exact evidence', () => {
    expect(isBugEvidence(evidence)).toBe(true)
  })

  it.each([
    ['a field on the evidence', { ...evidence, cause: 'I think the lockfile is stale' }],
    ['a field on a failure', { ...evidence, failures: [{ ...evidence.failures[0], cause: 'stale lockfile' }] }],
    ['prose as the version', { ...evidence, kitmanVersion: 'latest, built from my branch' }],
    ['a shortened version', { ...evidence, kitmanVersion: '0.12' }],
    ['prose as a Run id', { ...evidence, failures: [{ ...evidence.failures[0], runId: 'the build run' }] }],
    [
      'an error class outside the catalog',
      { ...evidence, failures: [{ ...evidence.failures[0], errorClass: 'Oops' }] }
    ],
    ['no failures', { ...evidence, failures: [] }]
  ])('refuses %s', (_, input) => {
    expect(isBugEvidence(input)).toBe(false)
  })
})

describe('kitman_error_classes', () => {
  const root = join(import.meta.dirname, '..', '..', '..')

  it("is the generated list of every tagged error in Kitman's shipped sources", () => {
    expect(
      readFileSync(catalogPath(root), 'utf8'),
      'The catalog is stale; regenerate it with bun --filter @kitman/core generate:error-classes'
    ).toBe(renderErrorClasses(scanErrorClasses(root)))
  })

  it('lists the tagged errors of the SDK, the API, core, the scripts and the shipped Kit', () => {
    const shippedKit = [
      'ApprovalRefused',
      'BaseUnpinned',
      'BuildBlocked',
      'BuildOutcomeRefused',
      'BuildTargetMissing',
      'ChangesWanted',
      'DeployFailed',
      'GateFailed',
      'Halted',
      'LeftToPerson',
      'NotDeployed',
      'NotLanded',
      'NothingToRelease',
      'Rejected',
      'ResearchQuestionMissing',
      'ReviewBaseUnpinned',
      'ReviewDiffEmpty',
      'ReviewTargetMissing',
      'TagTaken',
      'VersionTaken'
    ]

    for (const name of [
      'StepFailed',
      'WaitTimedOut',
      'ChildFailed',
      'RunFileRefused',
      'TaskNotFound',
      'ScriptError',
      ...shippedKit
    ])
      expect(kitmanErrorClasses).toContain(name)
  })
})
