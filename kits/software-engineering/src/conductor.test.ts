import { describe, expect, it } from 'bun:test'
import {
  agent,
  type ApproveChangeRequestRequest,
  defineLoop,
  type ApproveChangeRequestResult,
  scriptedFailure,
  scriptedOverrun,
  testLoop,
  unansweredQuestionReason,
  type CommentRequest,
  type followUp,
  type LiveBranches,
  type MergeResult,
  type PipelineStatus,
  type ReviewThreads,
  StepFailed,
  type VerifyResult
} from '@kitman-sh/sdk/loop'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import type * as Schema from 'effect/Schema'
import { TestClock } from 'effect/testing'
import conductor, { ciFixed, stopLeftToPerson } from './conductor'
import { timedOutAt } from './overload.test-support'

/** Advances `TestClock` hour by hour until `effect` finishes so `unanswered` rules apply. */
const timed = <A, E>(effect: Effect.Effect<A, E>, hours = 5) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(effect)

    for (let hour = 0; hour < hours && running.pollUnsafe() === undefined; hour++) {
      yield* Effect.provideService(Effect.sleep(1), Clock.Clock, Clock.Clock.defaultValue())
      yield* TestClock.adjust('1 hour')
    }

    const done = running.pollUnsafe()

    if (done !== undefined) return yield* done

    return yield* Fiber.interrupt(running).pipe(
      Effect.andThen(Effect.die(new Error(`Conductor test did not settle within ${hours} hours`)))
    )
  }).pipe(Effect.provide(TestClock.layer()))

const green = (head: string): PipelineStatus => ({ head, status: 'success', source: 'forge', jobs: [] })

/** A read the forge worked out neither conflicts nor needs a rebase. */
const mergeableAt = (head: string): PipelineStatus => ({ ...green(head), conflicts: false, needsRebase: false })

const red = (head: string): PipelineStatus => ({
  head,
  status: 'failed',
  source: 'forge',
  jobs: [{ name: 'test', status: 'failed', logTail: 'FAIL a.test.ts' }]
})

type ApprovalRequest = typeof ApproveChangeRequestRequest.Type

type FollowUpRequest = Parameters<typeof followUp>[1]

const passedAgainAt = (revision: string, passed: readonly string[]) => ({
  verdict: 'flaky',
  summary: 'Passed here',
  reran: { revision, passed }
})

const before = 'a'.repeat(40)

const after = 'b'.repeat(40)

const fixed = 'c'.repeat(40)

/** A base sync that merged, with the Runner's report of what it did to the branch's own change. */
const caughtUp = (report: {
  readonly conflicted?: string[]
  readonly rewritten?: string[]
  readonly changed?: string[]
  readonly from?: string
  readonly head?: string
}) => ({
  status: 'merged',
  settled: report.conflicted ?? [],
  catchUp: {
    from: report.from ?? before,
    head: report.head ?? after,
    conflicted: report.conflicted ?? [],
    rewritten: report.rewritten ?? [],
    changed: report.changed ?? [],
    truncated: false
  }
})

const reviewed = (
  findings: readonly { readonly severity: 'blocker' | 'major' | 'minor'; readonly file: string }[]
) => ({
  summary: findings.length === 0 ? 'No findings: nothing stands in the way of merging.' : 'Fix it.',
  findings: findings.map(finding => ({
    id: `${finding.file}:1`,
    severity: finding.severity,
    file: finding.file,
    line: 1,
    detail: 'Both sides of the conflict were dropped',
    seats: ['code-review']
  })),
  followUps: [],
  verdicts: [],
  blocking: findings.some(finding => finding.severity !== 'minor'),
  artifactId: 'findings'
})

/** The forge ran no pipeline and none is reported, but the repository runs one on a Runner. */
const onRunner = (head: string): PipelineStatus => ({
  head,
  status: 'none',
  source: 'forge',
  jobs: [],
  runnerChecks: ['platform-quality']
})

const event = (type: string, payload: Record<string, string | boolean>) => ({ type, payload })

const unmergeable = event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: false })

const approvedAt = (head: string) => event('change_request.approval', { changeRequestId: 'cr-1', approved: true, head })

const kitmanApprovedAt = (head: string) =>
  event('change_request.approval', { ...approvedAt(head).payload, source: 'kitman' })

/** The forge refuses the merge until the target is merged in. */
const refusedBehind = { status: 'conflict', reason: 'behind' } as const

const mergesOnceLevel = [refusedBehind, { status: 'merged', revision: 'merged-1' }] as const

const landed = {
  'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
  'looked/approved': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
}

const epic = {
  taskId: 'task-epic',
  key: 'KIT-1',
  branch: 'feature/KIT-1',
  defaultBranch: 'master',
  subTasksDone: false,
  done: false
}

/** Release runs after each merge, as a Workspace says when nobody sets a trigger. */
const mergeTrigger = { trigger: 'merge', layer: 'workspace' } as const

/** Runs Conductor with pipelines and threads read in turn, the last one repeating. */
const conductorOn = (
  pipelines: readonly PipelineStatus[],
  script: Omit<Parameters<typeof testLoop>[1], 'input' | 'activities'> & {
    readonly input?: {
      readonly changeRequestId?: string
      readonly changeRequestNumber?: string
      readonly builtHead?: string
      readonly look?: readonly Schema.Json[]
      readonly findings?: readonly Schema.Json[]
      readonly taskId?: string
      readonly merge?: boolean
      readonly hold?: boolean
      readonly level?: boolean
      readonly freshMerge?: boolean
      readonly head?: string
      readonly maxCycles?: number
      readonly notRun?: readonly string[]
      readonly notRunAccepted?: boolean
      readonly unattended?: boolean
      readonly branch?: string
      readonly releaseTrigger?: 'merge' | 'milestone' | 'mission' | 'manual'
      readonly deliveryTarget?: 'default_branch' | 'epic_branch'
      readonly deliversTo?: { readonly target: 'default_branch' | 'epic_branch'; readonly layer: string }
      readonly epic?: typeof epic & { readonly own?: boolean }
      readonly backportTo?: readonly string[]
      readonly offersBackports?: boolean
    }
    /** The live branches each read finds after the merge. */
    readonly live?: LiveBranches['branches']
    readonly liveRefused?: string
    readonly threads?: readonly ReviewThreads['threads'][]
    readonly mergeResults?: readonly (MergeResult | StepFailed)[]
    readonly approve?: (request: ApprovalRequest) => typeof ApproveChangeRequestResult.Type
    readonly onMerge?: () => void
    /** Fails each note, as on a Run with no Task. */
    readonly noteRefused?: boolean
    /** Fails each followUp, as on a Run with no Task above it. */
    readonly followUpRefused?: boolean
    /** Leaves `behind` out of each read that does not ask for it, as the forge does. */
    readonly behindWhenAsked?: boolean
    /** A fork of Conductor to run instead. */
    readonly loop?: typeof conductor
    /** Whether a PM drives the Task: unless this says, only while no person attends the Run. */
    readonly pmDrives?: boolean
  } = {}
) => {
  const approvals: ApprovalRequest[] = []
  const comments: (typeof CommentRequest.Type)[] = []
  const merges: { readonly changeRequestId: string; readonly head?: string | undefined }[] = []
  const writeBacks: string[] = []
  const reruns: string[] = []
  const reports: { readonly changeRequestId: string; readonly verification: string }[] = []
  const notes: string[] = []
  const followUps: FollowUpRequest[] = []
  const pipelineReads: { readonly changeRequestId: string; readonly behind?: true }[] = []
  let read = 0
  let threadRead = 0

  const {
    loop = conductor,
    noteRefused: _,
    followUpRefused: __,
    pmDrives = script.attended !== true,
    ...scripted
  } = script

  return testLoop(loop, {
    ...scripted,
    ...(scripted.fullAuto !== true && scripted.answers?.['released/ship'] === undefined
      ? { answers: { 'released/ship': 'not_now', ...scripted.answers } }
      : undefined),
    ...(pmDrives ? { steps: { stopLeftToPerson: stopLeftToPerson.succeeded(false), ...script.steps } } : undefined),
    input: { changeRequestId: 'cr-1', ...script.input },
    context: { continuing: undefined, team: undefined, releaseTrigger: mergeTrigger, ...script.context },
    activities: {
      changeRequestRead: {
        pipeline: request =>
          Effect.sync(() => {
            const at = (index: number) => pipelines[Math.min(index, pipelines.length - 1)] ?? green('h')

            // Asks only what the forge requires, of the ChangeRequest as it was last read.
            if (request.forgeChecksRequired === true) return at(Math.max(read - 1, 0))

            pipelineReads.push(request)

            const { forgeChecksRequired: _required, ...pipeline } = at(read++)

            if (!script.behindWhenAsked || request.behind === true) return pipeline

            const { behind: _, ...unasked } = pipeline

            return unasked
          }),
        reviewThreads: () =>
          Effect.sync(() => ({ threads: script.threads?.[Math.min(threadRead++, script.threads.length - 1)] ?? [] })),
        liveBranches: () =>
          script.liveRefused === undefined
            ? Effect.succeed({ branches: script.live ?? [] })
            : Effect.fail(new StepFailed({ step: 'live-branches', reason: script.liveRefused }))
      },
      comment: { run: request => Effect.sync(() => void comments.push(request)) },
      mergeChangeRequest: {
        run: request =>
          Effect.suspend((): Effect.Effect<MergeResult, StepFailed> => {
            merges.push(request)
            script.onMerge?.()

            const results = script.mergeResults ?? [{ status: 'merged', revision: 'merged-1' }]
            const result = results[Math.min(merges.length - 1, results.length - 1)] ?? { status: 'conflict' }

            return result instanceof StepFailed ? Effect.fail(result) : Effect.succeed(result)
          }),
        approve: request =>
          Effect.sync(() => {
            approvals.push(request)

            return script.approve?.(request) ?? { approved: true as const, reviewId: `approval-${approvals.length}` }
          }),
        rerun: request =>
          Effect.sync(() => {
            reruns.push('changeRequestId' in request ? request.changeRequestId : request.ref)

            return { head: 'h1', pipelines: 1 }
          }),
        report: request =>
          Effect.sync(() => {
            reports.push(request)

            return { head: 'h1', status: 'success' as const }
          })
      },
      writeBack: { run: request => Effect.sync(() => void writeBacks.push(request.milestone ?? '')) },
      note: {
        run: request =>
          script.noteRefused === true
            ? Effect.fail(new StepFailed({ step: 'note', reason: 'The Run has no Task' }))
            : Effect.sync(() => void notes.push(request.text))
      },
      followUp: {
        run: request =>
          script.followUpRefused === true
            ? Effect.fail(new StepFailed({ step: 'red-target', reason: 'No Task', code: 'follow_up_needs_task' }))
            : Effect.sync(() => {
                followUps.push(request)

                return {
                  taskId: `task-${followUps.length}`,
                  taskKey: `KIT-${followUps.length}`,
                  created: true,
                  added: 0
                }
              })
      }
    }
  }).pipe(
    Effect.map(run => ({
      ...run,
      comments,
      merges,
      writeBacks,
      reruns,
      approvals,
      reports,
      notes,
      followUps,
      pipelineReads
    }))
  )
}

const passedAgainOn = (head: string): VerifyResult => ({
  revision: head,
  tree: head,
  passed: true,
  checks: [
    {
      name: 'platform-quality',
      command: 'bun run platform-quality',
      status: 'passed',
      preExisting: false,
      durationMs: 1,
      evidenceId: 'evidence-alone'
    }
  ]
})

/** Kitman's run of a pipeline's failing Runner checks at `head` before a ci-fix, which fails them again. */
const failsAgainAt = (head: string, ...names: readonly string[]) => ({
  revision: head,
  tree: head,
  passed: false,
  checks: (names.length === 0 ? ['platform-quality'] : names).map(name => ({
    name,
    command: `bun run ${name}`,
    status: 'failed' as const,
    preExisting: false,
    durationMs: 1,
    evidenceId: `evidence-${name}`,
    failedTests: ['a.test.ts > parses']
  }))
})

const output = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Conductor failed: ${String(result.cause)}`)

  return result.value
}

describe('conductor', () => {
  it("starts on a linked ChangeRequest's failed forge pipeline only in a Team that opts in", () => {
    expect(conductor.when).toEqual([
      {
        event: 'change_request.pipeline',
        filter: { status: 'failed', source: 'forge', linked: true },
        input: { changeRequestId: 'changeRequestId', taskId: 'taskId' },
        optIn: true
      }
    ])
  })

  it('waits on the pipeline Event for the head with no agent between, then merges when told to', async () => {
    const run = await Effect.runPromise(
      conductorOn([{ head: 'h1', status: 'running', source: 'forge', jobs: [] }, green('h1')], {
        input: { merge: true },
        events: {
          'looked/green/moved:1': event('change_request.pipeline', {
            changeRequestId: 'cr-1',
            head: 'h1',
            status: 'success'
          }),
          'looked#2/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked#2/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        }
      })
    )

    expect(output(run.result)).toEqual({
      status: 'merged',
      reason: 'Merged at merged-1',
      fixRounds: 0,
      replies: 0,
      passes: 2,
      revision: 'merged-1',
      releaseWhen: mergeTrigger
    })
    expect(run.agentLaunches).toEqual([])
    expect(run.steps.map(step => step.name)).toEqual([
      'looked/pipeline',
      'looked/outOfQueue/queue',
      'looked/green/moved:1',
      'looked/green/pipeline:1',
      'looked#2/outOfQueue/queue',
      'looked#2/answered/threads',
      'looked#2/mergeable-now',
      'looked#2/mergeable',
      'looked#2/approved',
      'looked#2/mergedOnTurn/turn',
      'looked#2/mergedOnTurn/queue',
      'looked#2/mergedOnTurn/draft',
      'looked#2/mergedOnTurn/landed/turn',
      'looked#2/mergedOnTurn/landed/merge',
      'looked#2/mergedOnTurn/pass-turn',
      'write-back',
      'released/ship',
      'backported/live-branches'
    ])
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
    expect(run.writeBacks).toEqual(['merged'])
    expect(run.pipelineReads.filter(request => request.behind !== undefined)).toEqual([])
  })

  it('reads the pipeline again after a person says to keep going past its looks', async () => {
    const running: PipelineStatus = { head: 'h1', status: 'running', source: 'forge', jobs: [] }
    const pipelineEvent = event('change_request.pipeline', { changeRequestId: 'cr-1', head: 'h1' })

    const run = await Effect.runPromise(
      conductorOn([running], {
        input: { maxCycles: 1 },
        answers: { 'looked#2/continue': 'keep_going', 'looked#3/continue': 'stop' },
        events: { 'looked/green/moved:1': pipelineEvent, 'looked#2/green/moved:1': pipelineEvent }
      })
    )

    // The look a person stopped read nothing, so it is no pass.
    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason: 'Stopped after 2 looks without landing it',
      passes: 2
    })
    expect(run.steps.map(step => step.name).slice(0, 6)).toEqual([
      'looked/pipeline',
      'looked/outOfQueue/queue',
      'looked/green/moved:1',
      'looked/green/pipeline:1',
      'looked#2/continue',
      'looked#2/pipeline'
    ])
  })

  it('asks a person, with the export error, when the Release it started deployed but its export failed', async () => {
    const reason =
      'v1.4.0 at merged-1 deployed, but its public export failed: export: private terms left in the public copy: src/a.ts:1: Acme'

    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: { 'released/release': { status: 'export_failed', reason, tag: 'v1.4.0' } },
        answers: { 'released/release-failed': 'taken_over' }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', release: { runStatus: 'export_failed', reason } })
    expect(run.questions.find(question => question.step === 'released/release-failed')?.prompt).toBe(
      `Merged at merged-1, but its Release ended export_failed: ${reason}`
    )
  })

  it('names a later Release and its tag in release-failed when it already deployed the merge to the same target', async () => {
    const reason = 'The deploy script exited 1'

    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: { 'released/release': { status: 'deploy_failed', reason, tag: 'v1.4.0' } },
        hostSteps: {
          'released/release-failed-target': {
            target: 'production',
            deployedBy: { runId: 'rel-2', tag: 'v1.4.1', target: 'production' }
          }
        },
        answers: { 'released/release-failed': 'taken_over' }
      })
    )

    const asked = run.questions.find(question => question.step === 'released/release-failed')

    expect(asked?.prompt).toContain('A later Release Run rel-2 (v1.4.1) already deployed this merge to production.')
    expect(run.steps.map(step => step.name)).toContain('released/release-failed-target')
  })

  it('names the tag without a Run id when a forge-discovered Release deployed via CI event', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: { 'released/release': { status: 'deploy_failed', reason: 'Deploy exited 1', tag: 'v1.4.0' } },
        hostSteps: {
          'released/release-failed-target': {
            target: 'production',
            deployedBy: { tag: 'v1.4.1', target: 'production' }
          }
        },
        answers: { 'released/release-failed': 'taken_over' }
      })
    )

    const asked = run.questions.find(question => question.step === 'released/release-failed')

    expect(asked?.prompt).toContain('A later Release (v1.4.1) already deployed this merge to production.')
    expect(asked?.prompt).not.toContain('undefined')
  })

  it('asks a person when the Release it started did not deploy, and still reports the merge', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: { 'released/release': { status: 'rolled_back', reason: 'Rolled back to v1.3.2', tag: 'v1.4.0' } },
        answers: { 'released/release-failed': 'taken_over' }
      })
    )

    // Still merged, as Sweep reads it, and a person is asked about the Release.
    expect(output(run.result)).toMatchObject({ status: 'merged', release: { runStatus: 'rolled_back' } })
    expect(run.steps.map(step => step.name)).toContain('released/release-failed')

    // Nobody answers it by default, so an unattended full-auto Run waits for a person.
    const unanswered = await Effect.runPromiseExit(
      timed(
        conductorOn([green('h1')], {
          fullAuto: true,
          events: {
            'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
            'looked/approved': event('change_request.approval', {
              changeRequestId: 'cr-1',
              approved: true,
              source: 'kitman'
            })
          },
          children: { 'released/release': { status: 'rolled_back', reason: 'Rolled back to v1.3.2', tag: 'v1.4.0' } }
        }),
        2
      )
    )

    expect(Exit.isFailure(unanswered)).toBe(true)
  })

  it('asks nobody when a person rejected the Release it started', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: { 'released/release': { status: 'rejected', reason: 'Wait for the billing fix', tag: 'v1.4.0' } }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      reason: 'Merged at merged-1; Release: Wait for the billing fix',
      release: { runStatus: 'rejected', tag: 'v1.4.0' }
    })
    expect(run.steps.map(step => step.name)).not.toContain('released/release-failed')
  })

  it('asks nobody when the Release it started was left undeployed in its own recover Question', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: {
          'released/release': {
            status: 'deploy_failed',
            reason: 'v1.4.0 at merged-1 was left undeployed',
            tag: 'v1.4.0',
            leftUndeployed: true
          }
        }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', release: { runStatus: 'deploy_failed' } })
    expect(run.steps.map(step => step.name)).not.toContain('released/release-failed')
  })

  it('asks nobody when the Release it started found the revision released already', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: {
          'released/release': {
            status: 'nothing_to_release',
            reason: 'merged-1 is already released in v1.4.0',
            tag: 'v1.4.0'
          }
        }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      release: { runStatus: 'nothing_to_release', tag: 'v1.4.0' }
    })
    expect(run.steps.map(step => step.name)).not.toContain('released/release-failed')
  })

  it('asks nobody when the Release it started published a release candidate and did not deploy it', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: {
          'released/release': {
            status: 'published',
            reason: 'v1.4.0-rc.1 at merged-1 was published, not deployed',
            tag: 'v1.4.0-rc.1'
          }
        }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', release: { runStatus: 'published' } })
    expect(run.steps.map(step => step.name)).not.toContain('released/release-failed')
  })

  it('hands a revision whose Release gate failed to the next Release in full auto, with nobody asked', async () => {
    const gateFailed = (fullAuto: boolean) =>
      conductorOn([green('h1')], {
        fullAuto,
        input: { merge: true },
        answers: { 'released/ship': 'release' },
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: {
          'released/release': {
            status: 'gate_failed',
            reason: 'The checks fail at merged-1, and again in a fresh checkout: test',
            revision: 'merged-1'
          }
        }
      })

    const run = await Effect.runPromise(gateFailed(true))

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      reason: 'Merged at merged-1; its Release gate failed, so the next Release ships it',
      release: { runStatus: 'gate_failed' }
    })
    expect(run.steps.map(step => step.name)).toContain('released/release-gate-failed')
    expect(run.steps.map(step => step.name)).not.toContain('released/release-failed')

    // Outside full auto it waits for a person, as before.
    const attended = await Effect.runPromiseExit(timed(gateFailed(false), 2))

    expect(Exit.isFailure(attended)).toBe(true)
  })

  it.each([true, false])(
    'asks a person about a Release whose services did not start, saying so, with full auto %p',
    async fullAuto => {
      const reason =
        'The services the checks need did not start in 3 tries, so the code at merged-1 was not tested: docker is not running'

      const run = await Effect.runPromiseExit(
        timed(
          conductorOn([green('h1')], {
            fullAuto,
            input: { merge: true },
            answers: { 'released/ship': 'release' },
            events: {
              'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
              'looked/approved': event('change_request.approval', {
                changeRequestId: 'cr-1',
                approved: true,
                source: 'kitman'
              })
            },
            children: { 'released/release': { status: 'services_not_started', reason, revision: 'merged-1' } }
          }),
          2
        )
      )

      // Nobody answered it, full auto included.
      expect(Exit.isFailure(run)).toBe(true)

      const asked = await Effect.runPromise(
        conductorOn([green('h1')], {
          fullAuto,
          input: { merge: true },
          answers: { 'released/ship': 'release', 'released/release-failed': 'taken_over' },
          events: {
            'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
            'looked/approved': event('change_request.approval', {
              changeRequestId: 'cr-1',
              approved: true,
              source: 'kitman'
            })
          },
          children: { 'released/release': { status: 'services_not_started', reason, revision: 'merged-1' } }
        })
      )

      expect(asked.steps.map(step => step.name)).toContain('released/release-failed')
      expect(asked.steps.map(step => step.name)).not.toContain('released/release-gate-failed')
      expect(asked.questions.find(question => question.step === 'released/release-failed')?.prompt).toBe(
        `Merged at merged-1, but its Release ended services_not_started: ${reason}`
      )
    }
  )

  it('merges only the head it was told was approved, or a catch-up of it, and stops for a person at any other', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        input: { merge: true, head: 'h0' },
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'needs_you' })
    expect(output(run.result).reason).toContain('The head moved to h1 from h0')
    expect(run.merges).toEqual([])
  })

  it('told to merge only level, reads behind again on its turn and catches up before it merges', async () => {
    const run = await Effect.runPromise(
      conductorOn(
        [green(before), { ...green(before), behind: true }, green(before), { ...green(after), behind: false }],
        {
          input: { merge: true, level: true, head: before },
          outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}) },
          events: Object.fromEntries(
            ['looked', 'looked#2', 'looked#3'].flatMap(look => [
              [`${look}/mergeable`, event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true })],
              [
                `${look}/approved`,
                event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
              ]
            ])
          )
        }
      )
    )

    const names = run.steps.map(step => step.name)

    expect(output(run.result)).toMatchObject({ status: 'merged' })
    // The forge would merge the behind head; the read on the turn catches it up first, and the catch-up merges.
    expect(run.merges.map(merge => merge.head)).toEqual([after])
    expect(names.indexOf('looked/mergedOnTurn/level')).toBeLessThan(names.indexOf('looked#2/caughtUp/level/sync'))
    expect(run.pipelineReads.every(request => request.behind === true)).toBe(true)
  })

  it('asks nobody when an earlier tag already shipped the merge it released', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        input: { merge: true },
        answers: { 'released/ship': 'release' },
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: {
          'released/release': {
            status: 'nothing_to_release',
            reason: 'v1.4.0 already contains merged-1',
            tag: 'v1.4.0',
            revision: 'merged-1'
          }
        }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      release: { runStatus: 'nothing_to_release', tag: 'v1.4.0' }
    })
    expect(run.steps.map(step => step.name)).not.toContain('released/release-failed')
  })

  it('merges and starts Release with nobody asked when the Team delivers in full auto', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman',
            head: 'h1',
            reviewId: 'review-9'
          })
        },
        children: { 'released/release': { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' } }
      })
    )

    expect(output(run.result)).toEqual({
      status: 'merged',
      reason: 'Merged at merged-1; Release: v1.4.0 deployed',
      fixRounds: 0,
      replies: 0,
      passes: 1,
      revision: 'merged-1',
      releaseWhen: mergeTrigger,
      release: { runStatus: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' }
    })
    expect(run.steps.map(step => step.name)).toContain('looked/merge')
    expect(run.childLaunches).toEqual([
      { step: 'released/release', loop: 'release', input: { revision: 'merged-1', review: 'review-9' } }
    ])
    // Full auto's merge and release record the Kitman review that approved the head, and the head each relied on, in blocks.
    expect(run.answers).toEqual([
      { step: 'looked/merge', value: 'merge', byAuto: true },
      { step: 'released/ship', value: 'release', byAuto: true }
    ])
    expect(run.questions.find(q => q.step === 'looked/merge')?.decision?.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'table',
          rows: expect.arrayContaining([['Head', 'h1']])
        }),
        expect.objectContaining({
          kind: 'table',
          rows: expect.arrayContaining([
            ['Approval', 'review-9'],
            ['Head', 'h1']
          ])
        })
      ])
    )
    expect(run.questions.find(q => q.step === 'released/ship')?.decision?.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'table',
          rows: expect.arrayContaining([
            ['Revision', 'merged-1'],
            ['Approval', 'review-9']
          ])
        })
      ])
    )
  })

  it('starts Release on the merge of a Task in no Project under a milestone trigger, keeping what was set', async () => {
    const releaseWhen = {
      trigger: 'milestone',
      layer: 'workspace',
      fallback: { trigger: 'merge', reason: 'no_mission' }
    } as const

    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        context: { releaseTrigger: releaseWhen },
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: { 'released/release': { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' } }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', releaseWhen, release: { runStatus: 'deployed' } })
    // Release resolves the same fallback for the same Task, so no trigger of the Run's own is passed on.
    expect(run.childLaunches).toEqual([{ step: 'released/release', loop: 'release', input: { revision: 'merged-1' } }])
  })

  it('merges without starting Release while its Mission releases per Milestone, and says so', async () => {
    const releaseWhen = { trigger: 'milestone', layer: 'mission' } as const

    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        context: { releaseTrigger: releaseWhen },
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        }
      })
    )

    expect(output(run.result)).toEqual({
      status: 'merged',
      reason: 'Merged at merged-1; Release runs when its Milestone is done, as its Mission says',
      fixRounds: 0,
      replies: 0,
      passes: 1,
      revision: 'merged-1',
      releaseWhen
    })
    expect(run.steps.map(step => step.name)).not.toContain('released/ship')
    expect(run.childLaunches).toEqual([])
  })

  it('merges a Task in no Project without starting Release while its Team releases by hand, and says so', async () => {
    const releaseWhen = { trigger: 'manual', layer: 'team' } as const

    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        context: { releaseTrigger: releaseWhen },
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        }
      })
    )

    expect(output(run.result)).toEqual({
      status: 'merged',
      reason: 'Merged at merged-1; Release runs when a person, a Schedule or a Loop starts it, as its Team says',
      fixRounds: 0,
      replies: 0,
      passes: 1,
      revision: 'merged-1',
      releaseWhen
    })
    expect(run.steps.map(step => step.name)).not.toContain('released/ship')
    expect(run.childLaunches).toEqual([])
  })

  it('starts no Release under a drain trigger, whose Release takes the whole line', async () => {
    const releaseWhen = { trigger: 'drain', layer: 'team' } as const

    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        context: { releaseTrigger: releaseWhen },
        events: { 'looked/mergeable': landed['looked/mergeable'], 'looked/approved': landed['looked/approved'] }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      reason:
        'Merged at merged-1; Release runs once for all that merges, when no Run is landing work here any more, as its Team says',
      releaseWhen
    })
    expect(run.childLaunches).toEqual([])
  })

  it('releases on the merge when the Run overrides its Mission, and passes the override to Release', async () => {
    const releaseWhen = { trigger: 'merge', layer: 'run' } as const

    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        input: { releaseTrigger: 'merge' },
        context: { releaseTrigger: releaseWhen },
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: { 'released/release': { status: 'deployed', reason: 'v1.4.1 deployed', tag: 'v1.4.1' } }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', releaseWhen, release: { runStatus: 'deployed' } })
    expect(run.childLaunches).toEqual([
      { step: 'released/release', loop: 'release', input: { revision: 'merged-1', releaseTrigger: 'merge' } }
    ])
  })

  const onEpicBranch = {
    changeRequestId: 'cr-1',
    number: '12',
    url: 'https://forge.test/mr/12',
    branch: 'feature/KIT-1-KIT-2',
    targetBranch: 'feature/KIT-1'
  }

  const onTarget = (targetBranch: string) => ({
    changeRequestId: 'cr-1',
    number: '12',
    url: 'https://forge.test/mr/12',
    branch: 'feature/KIT-2-2',
    targetBranch,
    defaultBranch: 'master'
  })

  it("merges into an earlier Run's branch without starting Release, since nothing reached the default branch", async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        context: { continuing: onTarget('feature/KIT-2') },
        events: {
          'looked/mergeable': event('change_request.mergeable', {
            changeRequestId: 'cr-1',
            mergeable: true
          }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      reason: 'Merged into feature/KIT-2 at merged-1, not into master: nothing is released until it reaches master'
    })
    expect(run.steps.map(step => step.name)).not.toContain('released/ship')
    expect(run.childLaunches).toEqual([])
  })

  it('starts Release on a merge into the default branch', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        context: { continuing: onTarget('master') },
        events: {
          'looked/mergeable': event('change_request.mergeable', {
            changeRequestId: 'cr-1',
            mergeable: true
          }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: {
          'released/release': {
            status: 'deployed',
            reason: 'v1.4.2 deployed',
            tag: 'v1.4.2'
          }
        }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      release: { runStatus: 'deployed' }
    })
    expect(run.childLaunches).toMatchObject([{ step: 'released/release', loop: 'release' }])
  })

  it('merges a sub-task into its epic branch and hands the epic to Land epic instead of Release', async () => {
    const deliversTo = { target: 'epic_branch', layer: 'mission' } as const

    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        input: { deliversTo, epic },
        context: { continuing: onEpicBranch },
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: {
          'epicLanded/landingTried/land-epic': { status: 'synced', reason: 'feature/KIT-1 is up to date with master' }
        }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      reason: 'Merged into feature/KIT-1 at merged-1; Release waits for epic KIT-1 to land on master',
      deliversTo,
      epicLanding: { status: 'synced' }
    })
    expect(run.steps.map(step => step.name)).not.toContain('released/ship')
    expect(run.childLaunches).toEqual([
      { step: 'epicLanded/landingTried/land-epic', loop: 'land-epic', input: { taskId: 'task-epic' } }
    ])
  })

  const subTaskMerge = { deliversTo: { target: 'epic_branch', layer: 'mission' } as const, epic }

  const mergeable = {
    'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
    'looked/approved': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
  }

  it('calls Land epic again once the Run that worked the epic branch can have ended', async () => {
    const busy = {
      code: 'task_branch_busy',
      reason: 'Run r-1 is still working on the branch feature/KIT-1; wait for it, or stop it first'
    }

    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        input: subTaskMerge,
        context: { continuing: onEpicBranch },
        events: mergeable,
        refusedChildren: { 'epicLanded/landingTried/land-epic': busy },
        children: {
          'epicLanded/landingTried#2/land-epic': { status: 'opened', reason: 'https://forge.test/mr/40 lands KIT-1' }
        }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      epicLanding: { status: 'opened', reason: 'https://forge.test/mr/40 lands KIT-1' }
    })
    expect(run.waits.find(wait => wait.step === 'epicLanded/landingTried/busy')).toMatchObject({
      event: 'change_request.closed',
      filter: { merged: true, targetBranch: 'feature/KIT-1' }
    })
    expect(run.childLaunches).toEqual([
      { step: 'epicLanded/landingTried#2/land-epic', loop: 'land-epic', input: { taskId: 'task-epic' } }
    ])
  })

  it('says so when the epic branch stays busy through every call', async () => {
    const busy = {
      code: 'task_branch_busy',
      reason: 'Run r-1 is still working on the branch feature/KIT-1; wait for it, or stop it first'
    }

    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        input: subTaskMerge,
        context: { continuing: onEpicBranch },
        events: mergeable,
        refusedChildren: Object.fromEntries(
          [
            'epicLanded/landingTried/land-epic',
            ...[2, 3, 4, 5, 6].map(attempt => `epicLanded/landingTried#${attempt}/land-epic`)
          ].map(step => [step, busy])
        )
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      epicLanding: { status: 'refused', reason: busy.reason }
    })
    expect(run.waits.filter(wait => /^epicLanded\/landingTried(#\d+)?\/busy$/u.test(wait.step))).toHaveLength(5)
  })

  it('leaves the epic to the landing that saw every sub-task done, without calling again', async () => {
    const landing = { code: 'epic_landing', reason: 'Run r-1 is landing the epic on feature/KIT-1 already' }

    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        input: subTaskMerge,
        context: { continuing: onEpicBranch },
        events: mergeable,
        refusedChildren: { 'epicLanded/landingTried/land-epic': landing }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      epicLanding: { status: 'landing', reason: landing.reason }
    })
    expect(run.waits.filter(wait => /^epicLanded\/landingTried(#\d+)?\/busy$/u.test(wait.step))).toEqual([])
  })

  it('says so at once when Kitman refuses Land epic for another reason than a busy branch', async () => {
    const refusal = 'Loop "epicLanded/landingTried/land-epic" is not published'

    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        input: subTaskMerge,
        context: { continuing: onEpicBranch },
        events: mergeable,
        refusedChildren: { 'epicLanded/landingTried/land-epic': refusal }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', epicLanding: { status: 'refused', reason: refusal } })
    expect(run.waits.filter(wait => /^epicLanded\/landingTried(#\d+)?\/busy$/u.test(wait.step))).toEqual([])
  })

  it("releases the epic's own merge by the layers it resolved, as no Run overrode them", async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        input: {
          deliversTo: { target: 'epic_branch', layer: 'mission' },
          epic: { ...epic, subTasksDone: true, own: true },
          taskId: 'task-epic'
        },
        events: mergeable,
        children: { 'released/release': { status: 'deployed', reason: '0.11.0 deployed', tag: '0.11.0' } }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', release: { runStatus: 'deployed' } })
    expect(run.childLaunches).toEqual([{ step: 'released/release', loop: 'release', input: { revision: 'merged-1' } }])
  })

  it('releases a sub-task that a Run sent straight to the default branch, past its unlanded epic', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        input: { deliversTo: { target: 'epic_branch', layer: 'mission' }, epic, branch: 'master' },
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: { 'released/release': { status: 'deployed', reason: 'v1.4.1 deployed', tag: 'v1.4.1' } }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', release: { runStatus: 'deployed' } })
    expect(run.childLaunches).toEqual([
      { step: 'released/release', loop: 'release', input: { revision: 'merged-1', deliveryTarget: 'default_branch' } }
    ])
  })

  it('passes its own delivery target on to Release, as for a hotfix', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        input: { deliveryTarget: 'default_branch', deliversTo: { target: 'default_branch', layer: 'run' } },
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: { 'released/release': { status: 'deployed', reason: 'v1.4.1 deployed', tag: 'v1.4.1' } }
      })
    )

    expect(output(run.result)).toMatchObject({ deliversTo: { target: 'default_branch', layer: 'run' } })
    expect(run.childLaunches).toEqual([
      { step: 'released/release', loop: 'release', input: { revision: 'merged-1', deliveryTarget: 'default_branch' } }
    ])
  })

  describe('backports after a merge', () => {
    const releaseWhen = { trigger: 'milestone', layer: 'mission' } as const

    const live = [
      { branch: 'project/next', source: 'mission', name: '0.15.0 - Release flows' },
      { branch: 'release/1.x', source: 'release', name: '1.4.2' }
    ] as const

    const offers = [
      { mergedChangeRequestId: 'cr-1', branch: 'project/next', title: 'Backport to project/next', source: 'mission' },
      { mergedChangeRequestId: 'cr-1', branch: 'release/1.x', title: 'Backport to release/1.x', source: 'release' }
    ]

    const mergedByPerson = event('change_request.closed', { changeRequestId: 'cr-1', merged: true })

    const mergedOnce = (script: Parameters<typeof conductorOn>[1]) =>
      Effect.runPromise(
        conductorOn([green('h1')], {
          events: landed,
          ...script,
          context: { releaseTrigger: releaseWhen, ...script?.context }
        })
      )

    for (const [delivery, script] of [
      ['a gated Team told to merge', { input: { merge: true } }],
      ['a full-auto Team', { fullAuto: true }]
    ] as const)
      it(`offers a Backport for each other live branch and starts none, in ${delivery}`, async () => {
        const run = await mergedOnce({ ...script, live })

        expect(output(run.result)).toMatchObject({ status: 'merged', backports: offers })
        expect(output(run.result)).not.toHaveProperty('backported')
        expect(run.childLaunches).toEqual([])
      })

    it('offers them after the Release it started, too', async () => {
      const run = await mergedOnce({
        fullAuto: true,
        live,
        context: { releaseTrigger: mergeTrigger },
        children: { 'released/release': { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' } }
      })

      expect(output(run.result)).toMatchObject({ release: { runStatus: 'deployed' }, backports: offers })
      expect(run.childLaunches.map(launch => launch.loop)).toEqual(['release'])
    })

    const automatic = { status: 'opened', reason: 'https://forge.test/mr/9 backports it' } as const

    for (const [delivery, script, landing] of [
      ['a full-auto Team', { fullAuto: true, context: { team: { id: 'team-1', key: 'KIT', delivery: 'auto' } } }, {}],
      ['a gated Team told to merge', { input: { merge: true } }, { merge: true }],
      // Its own Conductor stops once the backport is ready, so this Run does not wait on a person.
      [
        'a gated Team, once a person merged',
        { answers: { 'looked/merge': 'merge' }, context: { team: { id: 'team-1', key: 'KIT', delivery: 'gated' } } },
        { hold: true }
      ]
    ] as const)
      it(`starts a Backport itself for each live branch its backportTo names, and offers the rest, in ${delivery}`, async () => {
        const run = await mergedOnce({
          ...script,
          live,
          input: { ...('input' in script ? script.input : undefined), backportTo: ['release/1.x', 'release/0.9'] },
          children: { 'backported/backportStarted[release/1.x]/backport': automatic }
        })

        expect(output(run.result)).toMatchObject({
          backports: [offers[0]],
          backported: [{ branch: 'release/1.x', ...automatic }]
        })
        expect(run.childLaunches).toEqual([
          {
            step: 'backported/backportStarted[release/1.x]/backport',
            loop: 'backport',
            input: { mergedChangeRequestId: 'cr-1', branch: 'release/1.x', ...landing }
          }
        ])
      })

    it('names each Backport it starts apart, however alike their branches', async () => {
      const run = await mergedOnce({
        live: [
          { branch: 'release-1.x', source: 'release', name: '1.4.1' },
          { branch: 'release/1.x', source: 'release', name: '1.4.2' }
        ],
        input: { merge: true, backportTo: ['release-1.x', 'release/1.x'] },
        children: {
          'backported/backportStarted[release-1.x]/backport': automatic,
          'backported/backportStarted[release/1.x]/backport': automatic
        }
      })

      expect(run.childLaunches.map(launch => launch.step)).toEqual([
        'backported/backportStarted[release-1.x]/backport',
        'backported/backportStarted[release/1.x]/backport'
      ])
    })

    // Left for a person to merge, it watches the target only while checks read it.
    const watched: PipelineStatus = {
      ...green('h1'),
      targetChecks: ['migration-history'],
      target: { branch: 'main', head: 't0', jobs: [] }
    }

    for (const [how, pipeline, events] of [
      [
        'a person merges it on the forge',
        watched,
        { ...landed, 'looked/targetWatched/targetLooked/watch': mergedByPerson }
      ],
      [
        'it is merged elsewhere while it waits',
        green('h1'),
        { 'looked/mergeable': landed['looked/mergeable'], 'looked/approved': mergedByPerson }
      ]
    ] as const)
      it(`offers them when ${how}`, async () => {
        const run = await Effect.runPromise(conductorOn([pipeline], { live, events }))

        expect(output(run.result)).toMatchObject({ status: 'merged', backports: offers })
        expect(run.merges).toEqual([])
      })

    it("offers none for a sub-task's merge into its epic branch", async () => {
      const run = await mergedOnce({
        fullAuto: true,
        live,
        input: { ...subTaskMerge, branch: 'feature/KIT-1' },
        children: {
          'epicLanded/landingTried/land-epic': { status: 'synced', reason: 'feature/KIT-1 is up to date with master' }
        }
      })

      expect(output(run.result)).not.toHaveProperty('backports')
      expect(run.steps.map(step => step.name)).not.toContain('backported/live-branches')
    })

    for (const [merge, input] of [
      [
        "the epic's own merge",
        { ...subTaskMerge, epic: { ...epic, subTasksDone: true, own: true }, taskId: 'task-epic' }
      ],
      ['a sub-task merged straight into the default branch', { ...subTaskMerge, branch: 'master' }]
    ] as const)
      it(`offers them after ${merge}`, async () => {
        const run = await mergedOnce({
          fullAuto: true,
          live,
          input,
          children: { 'released/release': { status: 'deployed', reason: 'v1.4.1 deployed', tag: 'v1.4.1' } }
        })

        expect(output(run.result)).toMatchObject({ status: 'merged', backports: offers })
      })

    it('lets the turn go before backporting a merge it sees while it holds the turn', async () => {
      const run = await Effect.runPromise(
        conductorOn([green(before)], {
          live,
          mergeResults: [refusedBehind],
          input: { merge: true, branch: 'main', backportTo: ['release/1.x'] },
          outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}) },
          children: { 'backported/backportStarted[release/1.x]/backport': automatic },
          events: { ...landed, 'looked#2/caughtUp/pushed': mergedByPerson }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged', backports: [offers[0]] })
      expect(names.indexOf('looked/mergedOnTurn/turn')).toBeLessThan(names.indexOf('looked#2/caughtUp/pushed'))
      expect(names.indexOf('pass-turn')).toBeGreaterThan(-1)
      expect(names.indexOf('pass-turn')).toBeLessThan(names.indexOf('backported/backportStarted[release/1.x]/backport'))
    })

    it('says why it offers none when Kitman refuses to read the live branches', async () => {
      const run = await mergedOnce({ fullAuto: true, live, liveRefused: "ChangeRequest cr-1 is not of the Run's Team" })

      expect(output(run.result)).toMatchObject({
        status: 'merged',
        backportsUnread: "ChangeRequest cr-1 is not of the Run's Team"
      })
      expect(output(run.result)).not.toHaveProperty('backports')
    })

    it("reads no live branch for a Backport's own ChangeRequest", async () => {
      const run = await mergedOnce({ fullAuto: true, live, input: { offersBackports: false } })

      expect(output(run.result)).not.toHaveProperty('backports')
      expect(run.steps.map(step => step.name)).not.toContain('backported/live-branches')
    })

    it('offers nothing when the repository has no other live branch', async () => {
      const run = await mergedOnce({ fullAuto: true })

      expect(output(run.result)).not.toHaveProperty('backports')
    })

    it('offers the Backport Loop from its Output', () => {
      expect(conductor.offers).toContainEqual({
        id: 'backport',
        title: 'Backport',
        loop: 'backport',
        from: 'backports'
      })
    })
  })

  it('leaves the merge to a person when the Team is gated and nobody answers', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'ready' })
    expect(run.merges).toEqual([])
    expect(run.childLaunches).toEqual([])
  })

  it('asks a person before merging a head the caller says has unrun tests, even in full auto and told to merge', async () => {
    const notRun = ['test skipped 1 new test on the tree t, so verify never ran them: docker.test.ts > waits']

    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        input: { merge: true, notRun },
        events: landed
      })
    )

    // Full auto does not answer it, so unanswered it falls back to Wait.
    expect(output(run.result)).toMatchObject({ status: 'ready' })
    expect(run.questions.map(question => question.step)).toContain('looked/merge')
    expect(run.merges).toEqual([])

    const answered = await Effect.runPromise(
      conductorOn([green('h1')], {
        fullAuto: true,
        input: { notRun },
        events: landed,
        answers: { 'looked/merge': 'merge' },
        children: { 'released/release': { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' } }
      })
    )

    expect(answered.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
  })

  // KIT-1491: nothing sends a pipeline Event where the forge runs none.
  it('runs a pipeline check merged into the target while it waits for a forge that shows no pipeline', async () => {
    const silent: PipelineStatus = {
      ...green('h1'),
      status: 'none',
      jobs: [],
      readAt: '2026-12-25T10:00:00Z',
      targetBranch: 'main'
    }

    const checked: PipelineStatus = {
      ...silent,
      readAt: '2026-12-25T10:05:00Z',
      runnerChecks: ['platform-quality']
    }

    const run = await Effect.runPromise(
      conductorOn([silent, checked, { ...checked, status: 'success', source: 'reported' }], {
        events: {
          'looked/green/moved:1': event('change_request.closed', {
            changeRequestId: 'cr-2',
            merged: true,
            targetBranch: 'main'
          })
        }
      })
    )

    expect(run.verifyLaunches).toContainEqual(expect.objectContaining({ revision: 'h1', checks: ['platform-quality'] }))
    expect(run.reports).toHaveLength(1)
  })

  // KIT-206: a check that reads the target runs again whenever Conductor verifies, so it sees the target as it is then.
  describe('a target that gains a migration after approval', () => {
    const migration = 'packages/db/drizzle/20261116000000_sessions/migration.sql'

    // With target checks approved, every read names the target's head.
    const readsTarget = (pipeline: PipelineStatus, targetHead = 't0'): PipelineStatus => ({
      ...pipeline,
      targetChecks: ['migration-history'],
      target: { branch: 'main', head: targetHead, jobs: [] }
    })

    const history = (head: string, status: 'passed' | 'failed') => ({
      revision: head,
      tree: 't',
      passed: status === 'passed',
      checks: [
        {
          name: 'migration-history',
          command: 'bun run test:vitest packages/db/src/migration-history.test.ts',
          status,
          preExisting: false,
          durationMs: 1,
          evidenceId: 'e-history',
          ...(status === 'failed' ? { outputTail: 'the newest snapshot does not build on origin/main' } : undefined)
        }
      ]
    })

    const mergedIntoMain = event('change_request.closed', {
      changeRequestId: 'cr-2',
      merged: true,
      targetBranch: 'main'
    })

    it('catches up a ChangeRequest left for a person to merge once the history test fails against the moved target', async () => {
      const run = await Effect.runPromise(
        conductorOn(
          [
            readsTarget(green(before)),
            readsTarget(green(before)),
            readsTarget(green(after)),
            { ...readsTarget(green(after)), approved: after }
          ],
          {
            input: { branch: 'main' },
            outputs: {
              'looked/targetWatched/targetLooked/targetVerified/caughtUp/level/sync': caughtUp({
                rewritten: [migration],
                changed: [migration]
              })
            },
            verifications: {
              'looked/targetWatched/targetLooked/targetVerified/target-verify': history(before, 'failed')
            },
            children: { 'looked#2/filesReviewed/approved/review': reviewed([]) },
            events: {
              ...landed,
              'looked/targetWatched/targetLooked/watch': mergedIntoMain,
              'looked#2/mergeable': landed['looked/mergeable'],
              // The person merges the head the catch-up pushed in GitLab.
              'looked#2/targetWatched/targetLooked/watch': event('change_request.closed', {
                changeRequestId: 'cr-1',
                merged: true
              })
            }
          }
        )
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged', reason: 'A person merged the ChangeRequest' })
      expect(run.verifyLaunches).toContainEqual(
        expect.objectContaining({
          step: 'looked/targetWatched/targetLooked/targetVerified/target-verify',
          revision: before,
          checks: ['migration-history']
        })
      )
      // Left to a person first, then checked against the target that moved, then caught up.
      expect(names.indexOf('looked/merge')).toBeLessThan(names.indexOf('looked/targetWatched/targetLooked/watch'))
      expect(names.indexOf('looked/targetWatched/targetLooked/targetVerified/target-verify')).toBeLessThan(
        names.indexOf('looked/targetWatched/targetLooked/targetVerified/caughtUp/level/sync')
      )
      expect(run.childLaunches).toEqual([
        {
          step: 'looked#2/filesReviewed/approved/review',
          loop: 'review',
          input: { base: 'origin/main', deliveredBy: 'cr-1', head: after, files: [migration] }
        }
      ])
      expect(run.approvals).toEqual([
        expect.objectContaining({
          head: after,
          review: 'looked#2/filesReviewed/approved/review',
          carries: 'looked/targetWatched/targetLooked/targetVerified/caughtUp/level/sync'
        })
      ])
      // The head the catch-up pushed is asked about again, not merged by Conductor.
      expect(run.questions.map(question => question.step)).toContain('looked#2/merge')
      expect(run.merges).toEqual([])
    })

    it('runs the checks that read the target as the merge that moved it left them', async () => {
      const renamed = { ...readsTarget(green(before), 't1'), targetChecks: ['schema-history'] }

      const run = await Effect.runPromise(
        conductorOn([readsTarget(green(before)), renamed], {
          input: { branch: 'main' },
          events: {
            ...landed,
            'looked/targetWatched/targetLooked/watch': mergedIntoMain,
            'looked/targetWatched/targetLooked#2/watch': event('change_request.closed', {
              changeRequestId: 'cr-1',
              merged: true
            })
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.verifyLaunches.map(launch => [launch.step, launch.checks])).toEqual([
        ['looked/targetWatched/targetVerified/target-verify', ['migration-history']],
        ['looked/targetWatched/targetLooked/targetVerified/target-verify', ['schema-history']]
      ])
    })

    it('runs the history test as the watch starts, against a target that moved before Conductor read it', async () => {
      const run = await Effect.runPromise(
        conductorOn([readsTarget(green(before), 't1'), readsTarget(green(after), 't1')], {
          input: { branch: 'main' },
          // A clean merge carries the approval, so nothing reviews the new head.
          outputs: { 'looked/targetWatched/targetVerified/caughtUp/level/sync': caughtUp({}) },
          verifications: { 'looked/targetWatched/targetVerified/target-verify': history(before, 'failed') },
          events: {
            ...landed,
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#2/approved': kitmanApprovedAt(after),
            'looked#2/targetWatched/targetLooked/watch': event('change_request.closed', {
              changeRequestId: 'cr-1',
              merged: true
            })
          }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      // No merge Event and no later move: the first read's target is checked, fails and is caught up.
      expect(names.indexOf('looked/targetWatched/targetVerified/target-verify')).toBeLessThan(
        names.indexOf('looked/targetWatched/targetVerified/caughtUp/level/sync')
      )
      expect(names).not.toContain('looked/targetWatched/targetLooked/watch')
      expect(run.approvals).toEqual([
        expect.objectContaining({ head: after, carries: 'looked/targetWatched/targetVerified/caughtUp/level/sync' })
      ])
      // It catches up beside whichever Run is landing, on no turn of its own.
      expect(names.filter(name => name.endsWith('/turn'))).toEqual([])
      // The new head is checked against the same target once, for it is a different head.
      expect(run.verifyLaunches).toContainEqual(
        expect.objectContaining({
          step: 'looked#2/targetWatched/targetVerified/target-verify',
          revision: after,
          checks: ['migration-history']
        })
      )
    })

    it('goes round again on a head a person pushes while Conductor watches, and checks that head instead', async () => {
      const run = await Effect.runPromise(
        conductorOn([readsTarget(green(before)), readsTarget(green(after), 't1')], {
          input: { branch: 'main' },
          events: {
            ...landed,
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#2/approved': kitmanApprovedAt(after),
            'looked#2/targetWatched/targetLooked/watch': event('change_request.closed', {
              changeRequestId: 'cr-1',
              merged: true
            })
          }
        })
      )

      const checked = run.verifyLaunches.filter(verification => verification.step.endsWith('/target-verify'))

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      // The read that showed the new head checks nothing at the old one, even though the target moved too.
      expect(checked.map(verification => [verification.step, verification.revision])).toEqual([
        ['looked/targetWatched/targetVerified/target-verify', before],
        ['looked#2/targetWatched/targetVerified/target-verify', after]
      ])
    })

    it('leaves it to a person, merging nothing in, while the history test passes against the moved target', async () => {
      const run = await Effect.runPromise(
        conductorOn([readsTarget(green(before))], {
          input: { branch: 'main' },
          verifications: {
            'looked/targetWatched/targetLooked/targetVerified/target-verify': history(before, 'passed')
          },
          events: { ...landed, 'looked/targetWatched/targetLooked/watch': mergedIntoMain }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({
        status: 'ready',
        reason: 'Approved, green and mergeable; left for a person to merge'
      })
      // Once against the target as the watch found it, once after the merge into it.
      expect(run.verifyLaunches.map(verification => verification.step)).toEqual([
        'looked/targetWatched/targetVerified/target-verify',
        'looked/targetWatched/targetLooked/targetVerified/target-verify'
      ])
      expect(run.agentLaunches).toEqual([])
      // Looks that find nothing moved run nothing.
      expect(names).toContain('looked/targetWatched/targetLooked#2/watch')
    })

    it('checks again when a read shows the target head moved with no merge Event, as a push straight to it does', async () => {
      const run = await Effect.runPromise(
        conductorOn(
          [
            readsTarget(green(before)),
            readsTarget(green(before), 't1'),
            readsTarget(green(before), 't1'),
            readsTarget(green(before), 't2')
          ],
          {
            input: { branch: 'main' },
            verifications: {
              'looked/targetWatched/targetLooked/targetVerified/target-verify': history(before, 'passed'),
              'looked/targetWatched/targetLooked#3/targetVerified/target-verify': history(before, 'passed')
            },
            events: landed
          }
        )
      )

      const verified = run.verifyLaunches.map(verification => verification.step)

      expect(output(run.result)).toMatchObject({ status: 'ready' })
      // Once for each target head a read showed, and not again for the same one.
      expect(verified).toEqual([
        'looked/targetWatched/targetVerified/target-verify',
        'looked/targetWatched/targetLooked/targetVerified/target-verify',
        'looked/targetWatched/targetLooked#3/targetVerified/target-verify'
      ])
    })

    it('stops for a person, merging nothing in, when the Runner stopped the check against the target', async () => {
      const step = 'looked/targetWatched/targetLooked/targetVerified'
      const failed = history(before, 'failed')
      const summary = "The Runner's Docker removed the job's containers"

      const run = await Effect.runPromise(
        conductorOn([readsTarget(green(before))], {
          input: { branch: 'main' },
          outputs: {
            [`${step}/runnerStopped/runner-stopped`]: { stopped: failed.checks.map(check => check.name), summary }
          },
          verifications: {
            [`${step}/target-verify`]: {
              ...failed,
              checks: failed.checks.map(check => ({ ...check, outputTail: 'No such container: 4f1c' }))
            }
          },
          events: { ...landed, 'looked/targetWatched/targetLooked/watch': mergedIntoMain }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason:
          'The Runner kept the failing job from judging the code, an infrastructure failure: Docker failed to start or keep the job container running'
      })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual([])
    })

    it('asks a person when the history test fails against the target and the target has nothing new to merge in', async () => {
      const run = await Effect.runPromise(
        conductorOn([readsTarget(green(before))], {
          input: { branch: 'main' },
          outputs: { 'looked/targetWatched/targetLooked/targetVerified/caughtUp/level/sync': { status: 'up_to_date' } },
          verifications: {
            'looked/targetWatched/targetLooked/targetVerified/target-verify': history(before, 'failed')
          },
          events: { ...landed, 'looked/targetWatched/targetLooked/watch': mergedIntoMain }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: `migration-history failed at ${before} against main, which has nothing new to merge in`
      })
    })

    it('stops as merged when a person merges it while Conductor watches the target', async () => {
      const run = await Effect.runPromise(
        conductorOn([readsTarget(green(before))], {
          input: { branch: 'main' },
          events: {
            ...landed,
            'looked/targetWatched/targetLooked/watch': event('change_request.closed', {
              changeRequestId: 'cr-1',
              merged: true
            })
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', reason: 'A person merged the ChangeRequest' })
      expect(run.verifyLaunches.map(verification => verification.step)).toEqual([
        'looked/targetWatched/targetVerified/target-verify'
      ])
    })

    it('catches up, re-verifies and merges after GitLab refuses its merge as behind a target that gained a migration', async () => {
      const behind = { ...readsTarget(green(before)), needsRebase: true }

      const run = await Effect.runPromise(
        // The target gained the migration after the forge read the ChangeRequest as mergeable.
        conductorOn(
          [
            { ...readsTarget(green(before)), conflicts: false, needsRebase: false },
            behind,
            readsTarget(green(after)),
            { ...readsTarget(green(after)), approved: after }
          ],
          {
            input: { merge: true, branch: 'main' },
            outputs: { 'looked#2/caughtUp/level/sync': caughtUp({ rewritten: [migration], changed: [migration] }) },
            children: {
              'looked#3/filesReviewed/approved/review': reviewed([]),
              'released/release': { status: 'deployed', reason: 'v1.4.0 deployed' }
            },
            mergeResults: [
              { status: 'conflict', reason: 'behind' },
              { status: 'merged', revision: 'merged-1' }
            ],
            events: {
              'looked/approved': kitmanApprovedAt(before),
              'looked#3/mergeable': landed['looked/mergeable']
            }
          }
        )
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(names.indexOf('looked/mergedOnTurn/landed/merge')).toBeLessThan(
        names.indexOf('looked#2/caughtUp/level/sync')
      )
      // The migration db:rebase regenerated is reviewed at the new head, whose own pipeline passed, before it merges.
      expect(run.childLaunches[0]).toEqual({
        step: 'looked#3/filesReviewed/approved/review',
        loop: 'review',
        input: { base: 'origin/main', deliveredBy: 'cr-1', head: after, files: [migration] }
      })
      expect(run.approvals).toEqual([
        expect.objectContaining({
          head: after,
          review: 'looked#3/filesReviewed/approved/review',
          carries: 'looked#2/caughtUp/level/sync'
        })
      ])
      expect(run.merges).toEqual([
        { changeRequestId: 'cr-1', head: before },
        { changeRequestId: 'cr-1', head: after }
      ])
    })
  })

  describe('a head with no approval', () => {
    const released = { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' }

    const skippedNew = (head: string, tree = 't') => ({
      revision: head,
      tree,
      passed: true,
      checks: [
        {
          name: 'test',
          command: 'bun run test',
          status: 'passed' as const,
          preExisting: false,
          durationMs: 1,
          evidenceId: 'e-1',
          newNotRun: ['docker.test.ts > waits']
        }
      ]
    })

    it("verifies a head it reviews, and approves and merges it only on a person's say when verify skipped new tests", async () => {
      const unattended = await Effect.runPromise(
        conductorOn([green(before)], {
          fullAuto: true,
          verifications: { 'looked/headReviewed/approved/verify': skippedNew(before) },
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]), 'released/release': released }
        })
      )

      const notRun = ['test skipped 1 new test on the tree t, so verify never ran them: docker.test.ts > waits']

      expect(unattended.childLaunches[0]).toEqual({
        step: 'looked/headReviewed/approved/review',
        loop: 'review',
        input: { base: 'origin/HEAD', deliveredBy: 'cr-1', head: before, notRun }
      })
      expect(output(unattended.result)).toMatchObject({
        status: 'ready',
        reason: expect.stringContaining('verify never ran some of its tests')
      })
      expect(unattended.questions.map(question => question.step)).toContain('looked/merge')
      expect(unattended.approvals).toEqual([])
      expect(unattended.merges).toEqual([])

      const merged = await Effect.runPromise(
        conductorOn([green(before)], {
          fullAuto: true,
          verifications: { 'looked/headReviewed/approved/verify': skippedNew(before) },
          answers: { 'looked/merge': 'merge' },
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]), 'released/release': released }
        })
      )

      expect(output(merged.result)).toMatchObject({ status: 'merged' })
      expect(merged.approvals).toEqual([
        {
          changeRequestId: 'cr-1',
          head: before,
          summary: expect.stringContaining('a person chose to merge it though verify never ran some of its tests'),
          review: 'looked/headReviewed/approved/review'
        }
      ])
      expect(merged.merges).toEqual([{ changeRequestId: 'cr-1', head: before }])
    })

    it('merges without asking when verify reran skipped baseline tests and they passed, and asks with what the rerun found when it still skips or fails them', async () => {
      const checkAt = (
        extra: {
          readonly skippedSinceBaseline?: readonly string[]
          readonly skippedRerun?: {
            readonly skippedTests?: readonly string[]
            readonly failedTests?: readonly string[]
            readonly rerunFailed?: boolean
          }
        },
        status: 'passed' | 'failed' = 'passed'
      ) => ({
        revision: before,
        tree: 't',
        passed: true,
        checks: [
          {
            name: 'test',
            command: 'bun run test',
            status,
            preExisting: status === 'failed',
            durationMs: 1,
            evidenceId: 'e-1',
            ...extra
          }
        ]
      })

      const cleared = await Effect.runPromise(
        conductorOn([green(before)], {
          fullAuto: true,
          verifications: { 'looked/headReviewed/approved/verify': checkAt({}) },
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]), 'released/release': released }
        })
      )

      expect(output(cleared.result)).toMatchObject({ status: 'merged' })
      expect(cleared.merges).toEqual([{ changeRequestId: 'cr-1', head: before }])
      expect(cleared.answers).toContainEqual(
        expect.objectContaining({ step: 'looked/merge', value: 'merge', byAuto: true })
      )

      const stillSkipped = await Effect.runPromise(
        conductorOn([green(before)], {
          fullAuto: true,
          answers: { 'looked/merge': 'wait' },
          verifications: {
            'looked/headReviewed/approved/verify': checkAt({
              skippedSinceBaseline: ['db > my-teams > reads', 'db > runner-eligibility > claims'],
              skippedRerun: { skippedTests: ['db > my-teams > reads', 'db > runner-eligibility > claims'] }
            })
          },
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]), 'released/release': released }
        })
      )

      const skippedQuestion = stillSkipped.questions.find(question => question.step === 'looked/merge')

      expect(output(stillSkipped.result)).toMatchObject({ status: 'ready' })
      expect(stillSkipped.merges).toEqual([])
      expect(stillSkipped.answers.find(answer => answer.step === 'looked/merge')).toEqual({
        step: 'looked/merge',
        value: 'wait'
      })
      expect(skippedQuestion?.decision?.auto).toBeUndefined()
      expect(skippedQuestion?.decision?.blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([
              [
                'Not verified',
                expect.stringContaining(
                  'test skipped 2 tests on the tree t that ran on the baseline, and the rerun still skipped them: db > my-teams > reads; db > runner-eligibility > claims'
                )
              ]
            ])
          })
        ])
      )

      const rerunFailed = await Effect.runPromise(
        conductorOn([green(before)], {
          fullAuto: true,
          answers: { 'looked/merge': 'wait' },
          verifications: {
            'looked/headReviewed/approved/verify': checkAt(
              {
                skippedRerun: { failedTests: ['db > my-teams > reads', 'db > runner-eligibility > claims'] }
              },
              'failed'
            )
          },
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]), 'released/release': released }
        })
      )

      const failedQuestion = rerunFailed.questions.find(question => question.step === 'looked/merge')

      expect(output(rerunFailed.result)).toMatchObject({ status: 'ready' })
      expect(rerunFailed.merges).toEqual([])
      expect(rerunFailed.answers.find(answer => answer.step === 'looked/merge')).toEqual({
        step: 'looked/merge',
        value: 'wait'
      })
      expect(failedQuestion?.decision?.recommendation).toMatchObject({
        option: 'wait',
        why: expect.stringContaining('The rerun failed tests')
      })
      expect(failedQuestion?.decision?.blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([
              [
                'Not verified',
                expect.stringContaining(
                  'test skipped 2 tests on the tree t that ran on the baseline, and the rerun failed them: db > my-teams > reads; db > runner-eligibility > claims'
                )
              ]
            ])
          })
        ])
      )

      const couldNotRerun = await Effect.runPromise(
        conductorOn([green(before)], {
          fullAuto: true,
          answers: { 'looked/merge': 'wait' },
          verifications: {
            'looked/headReviewed/approved/verify': checkAt({
              skippedSinceBaseline: ['db > my-teams > reads'],
              skippedRerun: { rerunFailed: true }
            })
          },
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]), 'released/release': released }
        })
      )

      const couldNotRerunQuestion = couldNotRerun.questions.find(question => question.step === 'looked/merge')

      expect(output(couldNotRerun.result)).toMatchObject({ status: 'ready' })
      expect(couldNotRerunQuestion?.decision?.blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([
              [
                'Not verified',
                expect.stringContaining(
                  'test skipped 1 test on the tree t that ran on the baseline, and the rerun could not run it: db > my-teams > reads'
                )
              ]
            ])
          })
        ])
      )

      const partialMixed = await Effect.runPromise(
        conductorOn([green(before)], {
          fullAuto: true,
          answers: { 'looked/merge': 'wait' },
          verifications: {
            'looked/headReviewed/approved/verify': checkAt(
              {
                skippedSinceBaseline: ['db > a', 'db > c'],
                skippedRerun: {
                  skippedTests: ['db > a'],
                  failedTests: ['db > b'],
                  rerunFailed: true
                }
              },
              'failed'
            )
          },
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]), 'released/release': released }
        })
      )

      const partialMixedQuestion = partialMixed.questions.find(question => question.step === 'looked/merge')

      expect(output(partialMixed.result)).toMatchObject({ status: 'ready' })
      expect(partialMixedQuestion?.decision?.blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([
              [
                'Not verified',
                expect.stringContaining(
                  'test skipped tests on the tree t that ran on the baseline; the rerun still skipped 1 (db > a), failed 1 (db > b) and could not run 1 (db > c)'
                )
              ]
            ])
          })
        ])
      )
    })

    describe('unattended, in a gated Team', () => {
      const unattended = { merge: true, level: true, unattended: true, branch: 'main' }
      const notRun = ['test skipped 1 new test on the tree t, so verify never ran them: docker.test.ts > waits']

      const mergeable = Object.fromEntries(
        ['looked', 'looked#2', 'looked#3', 'looked#4'].map(look => [`${look}/mergeable`, landed['looked/mergeable']])
      )

      it('reviews a head nobody approved, catches it up and merges it, asking nothing', async () => {
        const run = await Effect.runPromise(
          conductorOn(
            [
              green(before),
              { ...green(before), behind: true },
              { ...green(before), approved: before },
              { ...green(after), approved: after, behind: false }
            ],
            {
              input: unattended,
              outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}) },
              children: { 'looked/headReviewed/approved/review': reviewed([]), 'released/release': released },
              events: mergeable
            }
          )
        )

        expect(output(run.result)).toMatchObject({ status: 'merged' })
        expect(run.questions.filter(asked => asked.step.startsWith('looked'))).toEqual([])
        expect(run.merges.map(merge => merge.head)).toEqual([after])
      })

      it('merges a caught-up head whose unrun tests a person accepted already, asking nothing', async () => {
        const run = await Effect.runPromise(
          conductorOn(
            [
              { ...green(before), approved: before },
              { ...green(after), approved: before, behind: false }
            ],
            {
              input: { ...unattended, notRun, notRunAccepted: true },
              outputs: { 'looked/caughtUp/level/sync': caughtUp({ changed: ['src/b.ts'] }) },
              verifications: { 'looked#2/headReviewed/approved/verify': skippedNew(after, 't2') },
              children: { 'looked#2/headReviewed/approved/review': reviewed([]), 'released/release': released },
              events: { ...mergeable, 'looked/mergeable': unmergeable }
            }
          )
        )

        expect(output(run.result)).toMatchObject({ status: 'merged' })
        expect(run.questions.filter(asked => asked.step.startsWith('looked'))).toEqual([])
        expect(run.approvals.map(approval => approval.head)).toEqual([after])
        expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
      })

      it.each([
        ['none', {}],
        ['others', { notRun: ['e2e: not configured'], notRunAccepted: true }]
      ])(
        'stops as needs you, asking and waiting on nobody, at unrun tests when a person accepted %s',
        async (_, input) => {
          const run = await Effect.runPromise(
            conductorOn([green(before)], {
              input: { ...unattended, ...input },
              verifications: { 'looked/headReviewed/approved/verify': skippedNew(before) },
              children: { 'looked/headReviewed/approved/review': reviewed([]) },
              events: mergeable
            })
          )

          expect(output(run.result)).toMatchObject({
            status: 'needs_you',
            reason: expect.stringContaining(`verify never ran some of its tests: ${notRun[0]}`)
          })
          expect(run.questions).toEqual([])
          expect(run.merges).toEqual([])
        }
      )

      it.each([
        ['is a draft', { available: false, queued: false, draft: true }, 'The ChangeRequest is a draft'],
        ['cannot be read', scriptedFailure('GitHub answered 502'), 'verify never ran some of its tests']
      ])('stops as needs you at unrun tests when the draft state %s', async (_, draft, reason) => {
        const run = await Effect.runPromise(
          conductorOn([green(before)], {
            input: unattended,
            hostSteps: { 'looked/draft': draft },
            verifications: { 'looked/headReviewed/approved/verify': skippedNew(before) },
            children: { 'looked/headReviewed/approved/review': reviewed([]) },
            events: mergeable
          })
        )

        expect(run.steps.map(step => step.name)).toContain('looked/draft')
        expect(output(run.result)).toMatchObject({ status: 'needs_you', reason: expect.stringContaining(reason) })
        expect(run.questions).toEqual([])
        expect(run.merges).toEqual([])
      })
    })

    it('reviews a head it pushed itself in full auto, approves it and merges with nobody asked', async () => {
      const run = await Effect.runPromise(
        conductorOn([red(before), green(fixed)], {
          fullAuto: true,
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed a.test.ts' } },
          events: { 'looked#2/mergeable': landed['looked/mergeable'] },
          children: { 'looked#2/headReviewed/approved/review': reviewed([]), 'released/release': released }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.childLaunches[0]).toEqual({
        step: 'looked#2/headReviewed/approved/review',
        loop: 'review',
        input: { base: 'origin/HEAD', deliveredBy: 'cr-1', head: fixed }
      })
      expect(run.approvals).toEqual([
        {
          changeRequestId: 'cr-1',
          head: fixed,
          summary: expect.stringContaining('nothing blocking'),
          review: 'looked#2/headReviewed/approved/review'
        }
      ])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
      expect(run.steps.map(step => step.name)).not.toContain('looked#2/approval')
    })

    it('approves and merges in full auto when the repository has no checks for verify to run', async () => {
      const run = await Effect.runPromise(
        conductorOn([red(before), green(fixed)], {
          fullAuto: true,
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed a.test.ts' } },
          events: { 'looked#2/mergeable': landed['looked/mergeable'] },
          verifications: {
            'looked#2/headReviewed/approved/verify': scriptedFailure(
              'kitman.config.ts declares no checks; add some to its checks'
            )
          },
          children: { 'looked#2/headReviewed/approved/review': reviewed([]), 'released/release': released }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.childLaunches[0]).toEqual({
        step: 'looked#2/headReviewed/approved/review',
        loop: 'review',
        input: { base: 'origin/HEAD', deliveredBy: 'cr-1', head: fixed }
      })
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it('reviews an open ChangeRequest whose head nobody approved before it started, in full auto, and merges it', async () => {
      const run = await Effect.runPromise(
        conductorOn([green(before)], {
          fullAuto: true,
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]), 'released/release': released }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      expect(run.approvals.map(approval => approval.review)).toEqual(['looked/headReviewed/approved/review'])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: before }])
      // Each of full auto's answers records the head it relied on in its body, and the merge and release the approval its review made.
      expect(run.answers).toEqual([
        { step: 'looked/headReviewed/approved/unapproved', value: 'review', byAuto: true },
        { step: 'looked/merge', value: 'merge', byAuto: true },
        { step: 'released/ship', value: 'release', byAuto: true }
      ])
      expect(run.questions.find(q => q.step === 'looked/merge')?.decision?.blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([
              ['Approval', 'approval-1'],
              ['Head', before]
            ])
          })
        ])
      )
      expect(run.questions.find(q => q.step === 'released/ship')?.decision?.blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([
              ['Revision', 'merged-1'],
              ['Approval', 'approval-1']
            ])
          })
        ])
      )
      expect(run.childLaunches[1]).toEqual({
        step: 'released/release',
        loop: 'release',
        input: { revision: 'merged-1', review: 'approval-1' }
      })
    })

    it('verifies the head as a Build round does when the forge must pass its checks before the merge', async () => {
      const forgeRequiresChecks = { forgeChecksRequired: true }

      const run = await Effect.runPromise(
        conductorOn([{ ...green(before), ...forgeRequiresChecks }], {
          fullAuto: true,
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]), 'released/release': released }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.verifyLaunches.map(({ revision, tier }) => ({ revision, tier }))).toEqual([
        { revision: before, tier: 'landing' }
      ])
    })

    it.each([
      ['requires no checks', { forgeChecksRequired: false }],
      ['does not say whether it requires checks', {}]
    ])('verifies the head with every whole check when the forge %s', async (_, forge) => {
      const run = await Effect.runPromise(
        conductorOn([{ ...green(before), ...forge }], {
          fullAuto: true,
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]), 'released/release': released }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.verifyLaunches).toEqual([{ step: 'looked/headReviewed/approved/verify', revision: before }])
    })

    it('merges nothing while a check the forge requires is pending or failing', async () => {
      const required = { forgeChecksRequired: true, approved: before }
      const running: PipelineStatus = { ...green(before), status: 'running', ...required }

      const pending = await Effect.runPromise(
        conductorOn([running], { fullAuto: true, input: { merge: true, maxCycles: 2 } })
      )

      const failing = await Effect.runPromise(
        conductorOn([{ ...red(before), ...required }], {
          fullAuto: true,
          input: { merge: true },
          outputs: {
            'ciFixed/ci-fix': { verdict: 'infrastructure', summary: 'The runner stopped the job before its tests' }
          }
        })
      )

      expect(pending.merges).toEqual([])
      expect(output(pending.result).status).toBe('needs_you')
      expect(failing.merges).toEqual([])
      expect(output(failing.result).status).toBe('needs_you')
    })

    it("approves a head with another Run's passed Review of it instead of reviewing it again, and says which", async () => {
      const run = await Effect.runPromise(
        conductorOn(
          [
            { ...green(before), reviewed: { review: 'review-run-1' } },
            { ...green(before), approved: before }
          ],
          {
            fullAuto: true,
            events: { 'looked/mergeable': landed['looked/mergeable'] },
            children: { 'released/release': released }
          }
        )
      )

      expect(output(run.result)).toMatchObject({
        status: 'merged',
        fixRounds: 0,
        reused: [{ review: 'review-run-1', head: before }]
      })
      expect(run.approvals).toEqual([
        {
          changeRequestId: 'cr-1',
          head: before,
          summary: `Review review-run-1 passed the whole change at ${before}, so Conductor approves it without reviewing it again.`,
          reuses: 'review-run-1'
        }
      ])
      expect(run.childLaunches.map(launch => launch.step)).toEqual(['released/release'])
      expect(run.steps.some(step => step.name.endsWith('/approved/unapproved'))).toBe(false)
      expect(run.answers).toContainEqual({
        step: 'looked/merge',
        value: 'merge',
        byAuto: true
      })
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: before }])
    })

    it('reviews only what changed after a reused Review once a fix moves the head past it', async () => {
      const run = await Effect.runPromise(
        conductorOn(
          [
            { ...red(before), reviewed: { review: 'review-run-1' } },
            { ...red(before), approved: before },
            { ...green(fixed), approved: before }
          ],
          {
            fullAuto: true,
            outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed a.test.ts' } },
            events: { 'looked#3/mergeable': landed['looked/mergeable'] },
            children: { 'looked#3/headReviewed/approved/review': reviewed([]), 'released/release': released }
          }
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', reused: [{ review: 'review-run-1', head: before }] })
      expect(run.childLaunches[0]).toEqual({
        step: 'looked#3/headReviewed/approved/review',
        loop: 'review',
        input: { base: 'origin/HEAD', deliveredBy: 'cr-1', head: fixed, approved: before }
      })
      expect(run.approvals.map(approval => [approval.head, approval.reuses ?? approval.review])).toEqual([
        [before, 'review-run-1'],
        [fixed, 'looked#3/headReviewed/approved/review']
      ])
    })

    it('reviews the head in full when Kitman refuses to approve it with the Review another Run recorded', async () => {
      const run = await Effect.runPromise(
        conductorOn([{ ...green(before), reviewed: { review: 'review-run-1' } }], {
          fullAuto: true,
          approve: request =>
            request.reuses === undefined
              ? { approved: true, reviewId: 'approval-own' }
              : { approved: false, reason: 'Changes were requested' },
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]), 'released/release': released }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(output(run.result)).not.toHaveProperty('reused')
      expect(run.childLaunches[0]).toMatchObject({
        step: 'looked/headReviewed/approved/review',
        input: { head: before }
      })
      expect(run.childLaunches[0]?.input).not.toHaveProperty('approved')
      expect(run.approvals.map(approval => approval.reuses ?? approval.review)).toEqual([
        'review-run-1',
        'looked/headReviewed/approved/review'
      ])
    })

    it('leaves a head whose reused Review was told verify never ran some tests unapproved, for a person to merge', async () => {
      const unran = { ...green(before), reviewed: { review: 'review-run-1', notRun: ['e2e: not configured'] } }

      const run = await Effect.runPromise(
        conductorOn([unran, unran], {
          input: { merge: true },
          fullAuto: true,
          events: { 'looked#2/mergeable': landed['looked/mergeable'] },
          answers: { 'looked#2/merge': 'wait' }
        })
      )

      const asked = run.questions.find(question => question.step === 'looked#2/merge')
      expect(asked?.decision?.blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([['Verdict', 'Reviewed with nothing blocking, not approved']])
          }),
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([['Not verified', expect.stringContaining('e2e: not configured')]])
          })
        ])
      )
      expect(run.childLaunches.some(launch => launch.step.endsWith('/approved/review'))).toBe(false)
      expect(run.approvals).toEqual([])
      expect(run.merges).toEqual([])
      expect(output(run.result)).toMatchObject({ reused: [{ review: 'review-run-1', head: before }] })
    })

    it('approves a head with a reused Review that verify never ran some tests for once a person chooses to merge it', async () => {
      const unran = { ...green(before), reviewed: { review: 'review-run-1', notRun: ['e2e: not configured'] } }

      const run = await Effect.runPromise(
        conductorOn([unran, unran], {
          input: { merge: true },
          events: { 'looked#2/mergeable': landed['looked/mergeable'] },
          answers: { 'looked#2/merge': 'merge' }
        })
      )

      expect(run.approvals.map(approval => [approval.head, approval.reuses, approval.review])).toEqual([
        [before, 'review-run-1', undefined]
      ])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: before }])
    })

    it('reviews a head the forge approved but Kitman did not, in full auto, before it merges', async () => {
      const forgeApproval = approvedAt(before).payload

      const run = await Effect.runPromise(
        conductorOn([green(before)], {
          fullAuto: true,
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]), 'released/release': released }
        })
      )

      const filter = run.waits.find(wait => wait.step === 'looked/approved')?.filter ?? {}

      // The forge's approval Event does not settle the wait for Kitman's.
      expect(Object.entries(filter).every(([key, value]) => forgeApproval[key] === value)).toBe(false)
      expect(filter).toMatchObject({ head: before, source: 'kitman' })
      expect(run.childLaunches[0]).toMatchObject({
        step: 'looked/headReviewed/approved/review',
        input: { head: before }
      })
      expect(run.approvals.map(approval => approval.review)).toEqual(['looked/headReviewed/approved/review'])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: before }])
    })

    it('fixes what a blocking review of the head finds, then reviews the fix with those findings', async () => {
      const findings = reviewed([{ severity: 'major', file: 'src/a.ts' }])

      const run = await Effect.runPromise(
        conductorOn([green(before), green(fixed)], {
          fullAuto: true,
          outputs: { 'headFixed/head-fix': { summary: 'Fixed src/a.ts', changed: true } },
          events: { 'looked/mergeable': landed['looked/mergeable'], 'looked#2/mergeable': landed['looked/mergeable'] },
          children: {
            'looked/headReviewed/approved/review': findings,
            'looked#2/headReviewed/approved/review': reviewed([]),
            'released/release': released
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.agentLaunches[0]?.prompt).toContain('src/a.ts:1 (major)')
      expect(run.childLaunches[1]).toMatchObject({
        step: 'looked#2/headReviewed/approved/review',
        input: { head: fixed, earlier: findings.findings, reviewed: before }
      })
      expect(run.approvals.map(approval => approval.head)).toEqual([fixed])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it('stops as needs you when Kitman refuses the approval its review of the head passed', async () => {
      const run = await Effect.runPromise(
        conductorOn([green(before)], {
          fullAuto: true,
          approve: () => ({ approved: false, reason: 'The Review judged unmet scope' }),
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]) }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: `The review of ${before} passed, but did not approve it: The Review judged unmet scope`
      })
      expect(run.merges).toEqual([])
    })

    it('leaves a change to kitman.config.ts for a person in full auto, saying why, and merges nothing', async () => {
      const gate =
        "It changes kitman.config.ts, the repository's gate in kitman.config.ts, which can give checks Secrets, widen the network and let commands use further repositories: only a person approves it, even in full auto"

      const run = await Effect.runPromise(
        conductorOn([green(before)], {
          fullAuto: true,
          approve: () => ({ approved: false, reason: gate }),
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]) }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: `The review of ${before} passed, but did not approve it: ${gate}`
      })
      expect(run.merges).toEqual([])
      expect(run.answers.filter(answer => answer.step.endsWith('/merge'))).toEqual([])
    })

    it("waits for a person's approval of a head it pushed itself in a gated Team, reviewing nothing", async () => {
      const run = await Effect.runPromise(
        timed(
          conductorOn([red(before), green(fixed)], {
            input: { merge: true },
            outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed a.test.ts' } },
            events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approval': approvedAt(fixed) }
          })
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.childLaunches).toEqual([])
      expect(run.approvals).toEqual([])
      expect(run.steps.map(step => step.name)).toEqual(
        expect.arrayContaining(['looked#2/headReviewed/approved/unapproved', 'looked#2/approval'])
      )
      expect(run.waits.find(wait => wait.step === 'looked#2/approval')).toMatchObject({
        filter: { changeRequestId: 'cr-1', approved: true, head: fixed }
      })

      const unanswered = await Effect.runPromise(
        timed(conductorOn([green(before)], { events: { 'looked/mergeable': landed['looked/mergeable'] } }))
      )

      expect(output(unanswered.result)).toMatchObject({
        status: 'needs_you',
        reason: 'Nothing happened on the ChangeRequest while waiting for change_request.approval'
      })
      expect(unanswered.childLaunches).toEqual([])
    })

    it('reviews the head its catch-up merge pushed without asking when told to merge, in a gated Team', async () => {
      const run = await Effect.runPromise(
        conductorOn(
          [
            { ...green(before), approved: before },
            { ...green(after), approved: before },
            { ...green(after), approved: after }
          ],
          {
            input: { merge: true, branch: 'main' },
            outputs: { 'looked/caughtUp/level/sync': caughtUp({ changed: ['src/b.ts'] }) },
            children: {
              'looked#2/headReviewed/approved/review': reviewed([]),
              'released/release': { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' }
            },
            events: { 'looked/mergeable': unmergeable, 'looked#2/mergeable': landed['looked/mergeable'] }
          }
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.questions.map(asked => asked.step)).not.toContain('looked#2/headReviewed/approved/unapproved')
      expect(run.childLaunches[0]).toMatchObject({
        step: 'looked#2/headReviewed/approved/review',
        input: { head: after, approved: before }
      })
      expect(run.approvals.map(approval => approval.review)).toEqual(['looked#2/headReviewed/approved/review'])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it("reviews the head in a gated Team only on a person's answer", async () => {
      const run = await Effect.runPromise(
        conductorOn([green(before)], {
          input: { merge: true },
          answers: { 'looked/headReviewed/approved/unapproved': 'review' },
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: { 'looked/headReviewed/approved/review': reviewed([]) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.approvals.map(approval => approval.review)).toEqual(['looked/headReviewed/approved/review'])
    })

    it('asks once per head, and then only waits for its approval', async () => {
      const readAt = '2026-11-02T10:00:00.000Z'

      const run = await Effect.runPromise(
        timed(
          conductorOn([{ ...green(before), readAt }], {
            input: { merge: true },
            events: {
              'looked/mergeable': landed['looked/mergeable'],
              'looked/approval': event('change_request.comment', { changeRequestId: 'cr-1', state: 'commented' }),
              'looked#2/mergeable': landed['looked/mergeable'],
              'looked#2/approval': approvedAt(before)
            }
          })
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.steps.map(step => step.name).filter(name => name.endsWith('/unapproved'))).toEqual([
        'looked/headReviewed/approved/unapproved'
      ])
      expect(run.steps.map(step => step.name)).not.toContain('looked#2/approved')
    })

    it('keeps the review of a head left to a person that Kitman approved since, in its merge and Release', async () => {
      const readAt = '2026-11-02T10:00:00.000Z'

      const run = await Effect.runPromise(
        timed(
          conductorOn(
            [
              { ...green(before), readAt },
              { ...green(before), readAt, approved: before }
            ],
            {
              answers: { 'looked#2/merge': 'merge', 'released/ship': 'release' },
              events: {
                'looked/mergeable': landed['looked/mergeable'],
                'looked/approval': event('change_request.comment', { changeRequestId: 'cr-1', state: 'commented' }),
                'looked#2/mergeable': landed['looked/mergeable'],
                'looked#2/approved': event('change_request.approval', {
                  ...kitmanApprovedAt(before).payload,
                  reviewId: 'review-7'
                })
              },
              children: { 'released/release': { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' } }
            }
          )
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.steps.map(step => step.name).filter(name => name.endsWith('/unapproved'))).toEqual([
        'looked/headReviewed/approved/unapproved'
      ])
      expect(run.childLaunches.map(launch => launch.step)).toEqual(['released/release'])
      expect(run.childLaunches[0]).toMatchObject({ input: { revision: 'merged-1', review: 'review-7' } })
    })
  })

  it("reviews a reported head in full auto when only the forge's approval of it wakes the wait", async () => {
    const run = await Effect.runPromise(
      conductorOn([onRunner('h1'), { ...green('h1'), source: 'reported' }], {
        fullAuto: true,
        events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': approvedAt('h1') },
        children: {
          'looked#2/headReviewed/approved/review': reviewed([]),
          'released/release': { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' }
        }
      })
    )

    for (const alternative of run.waits.find(wait => wait.step === 'looked#2/approved')?.or ?? [])
      if (alternative.event === 'change_request.approval')
        expect(alternative.filter).toMatchObject({ source: 'kitman' })
    expect(run.childLaunches[0]).toMatchObject({ step: 'looked#2/headReviewed/approved/review', input: { head: 'h1' } })
    expect(run.approvals.map(approval => approval.review)).toEqual(['looked#2/headReviewed/approved/review'])
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
  })

  it('runs the pipeline on the Runner where the forge runs none, reports it, and merges after the reported pass', async () => {
    const run = await Effect.runPromise(
      conductorOn([onRunner('h1'), { ...green('h1'), source: 'reported' }], {
        input: { merge: true },
        events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': kitmanApprovedAt('h1') }
      })
    )

    expect(output(run.result)).toEqual({
      status: 'merged',
      reason: 'Merged at merged-1',
      fixRounds: 0,
      replies: 0,
      passes: 2,
      revision: 'merged-1',
      releaseWhen: mergeTrigger
    })
    expect(run.steps.map(step => step.name)).toEqual([
      'looked/pipeline',
      'looked/outOfQueue/queue',
      'looked/green/runner:1',
      'looked/green/report:1',
      'looked/green/pipeline:1',
      'looked#2/outOfQueue/queue',
      'looked#2/answered/threads',
      'looked#2/mergeable-now',
      'looked#2/mergeable',
      'looked#2/approved',
      'looked#2/mergedOnTurn/turn',
      'looked#2/mergedOnTurn/queue',
      'looked#2/mergedOnTurn/draft',
      'looked#2/mergedOnTurn/landed/turn',
      'looked#2/mergedOnTurn/landed/merge',
      'looked#2/mergedOnTurn/pass-turn',
      'write-back',
      'released/ship',
      'backported/live-branches'
    ])
    expect(run.steps.find(step => step.name === 'looked/green/runner:1')).toMatchObject({
      kind: 'verify',
      status: 'succeeded',
      result: { revision: 'h1' }
    })
    expect(run.reports).toEqual([{ changeRequestId: 'cr-1', verification: 'looked/green/runner:1' }])
    expect(run.agentLaunches).toEqual([])
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
  })

  it('merges a ChangeRequest the forge already reads as mergeable, though no mergeable Event comes after the wait starts', async () => {
    // GitLab's detailed_merge_status=mergeable reads as no conflicts and no rebase needed.
    const mergeable = { conflicts: false, needsRebase: false } as const

    const run = await Effect.runPromise(
      conductorOn(
        [
          { ...onRunner('h1'), ...mergeable },
          { ...green('h1'), source: 'reported', ...mergeable }
        ],
        {
          input: { merge: true },
          events: { 'looked#2/approved': kitmanApprovedAt('h1') }
        }
      )
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', revision: 'merged-1' })
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
  })

  it('stops for a person when the forge still does not read as mergeable after the mergeable wait times out', async () => {
    const run = await Effect.runPromise(
      conductorOn([onRunner('h1'), { ...green('h1'), source: 'reported' }], {
        input: { merge: true },
        events: { 'looked#2/approved': kitmanApprovedAt('h1') }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason: 'Nothing happened on the ChangeRequest while waiting for change_request.mergeable'
    })
    expect(run.steps.map(step => step.name)).toContain('looked#2/mergeable-read')
    expect(run.merges).toEqual([])
  })

  it('merges a ChangeRequest that is mergeable by the time it reaches the mergeable wait, without waiting for an Event', async () => {
    // GitLab worked mergeability out while the look ran: the look's own read was undecided, the read at the wait is not.
    const run = await Effect.runPromise(
      conductorOn(
        [
          onRunner('h1'),
          { ...green('h1'), source: 'reported' },
          { ...green('h1'), source: 'reported', conflicts: false, needsRebase: false }
        ],
        {
          input: { merge: true },
          events: { 'looked#2/approved': kitmanApprovedAt('h1') }
        }
      )
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', revision: 'merged-1' })
    expect(run.waits.filter(wait => wait.event === 'change_request.mergeable')).toEqual([])
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
  })

  it('reads the ChangeRequest again on a short poll while it waits for change_request.mergeable, and merges once it reads as mergeable', async () => {
    const undecided = { ...green('h1'), source: 'reported' } as const

    const run = await Effect.runPromise(
      conductorOn(
        [onRunner('h1'), undecided, undecided, undecided, { ...undecided, conflicts: false, needsRebase: false }],
        {
          input: { merge: true },
          events: { 'looked#2/approved': kitmanApprovedAt('h1') }
        }
      )
    )

    const mergeableWaits = run.waits.filter(wait => wait.event === 'change_request.mergeable')

    expect(output(run.result)).toMatchObject({ status: 'merged', revision: 'merged-1' })
    expect(mergeableWaits.map(wait => [wait.step, wait.timeoutMillis])).toEqual([
      ['looked#2/mergeable', 15_000],
      ['looked#2/forgeRechecked/mergeable', 30_000]
    ])
    expect(run.steps.map(step => step.name)).toContain('looked#2/forgeRechecked/mergeable-read')
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
  })

  it("fixes a failure the Runner reported from its job's output, then runs the pipeline again on the new head", async () => {
    const run = await Effect.runPromise(
      conductorOn(
        [
          onRunner('h1'),
          {
            head: 'h1',
            status: 'failed',
            source: 'reported',
            jobs: [{ name: 'platform-quality', status: 'failed', logTail: 'FAIL run-list.test.ts > shows partial' }]
          },
          onRunner('h2'),
          { ...green('h2'), source: 'reported' }
        ],
        {
          input: { merge: true },
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed the partial banner' } },
          events: { 'looked#4/mergeable': landed['looked/mergeable'], 'looked#4/approved': kitmanApprovedAt('h2') }
        }
      )
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
    expect(run.agentLaunches[0]?.prompt).toContain('### platform-quality\n\nFAIL run-list.test.ts > shows partial')
    expect(run.reports.map(report => report.verification)).toEqual(['looked/green/runner:1', 'looked#3/green/runner:1'])
  })

  it('runs the pipeline on the Runner again once when the failing job passed when run again', async () => {
    const failed: PipelineStatus = {
      head: 'h1',
      status: 'failed',
      source: 'reported',
      jobs: [{ name: 'platform-quality', status: 'failed', logTail: 'ECONNRESET' }],
      runnerChecks: ['platform-quality']
    }

    const run = await Effect.runPromise(
      conductorOn([failed, { ...green('h1'), source: 'reported', runnerChecks: ['platform-quality'] }], {
        input: { merge: true },
        outputs: { 'ciFixed/ci-fix': { verdict: 'flaky', summary: 'Passed here' } },
        verifications: { 'looked/failureRechecked/failing-again': failsAgainAt('h1') },
        events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': kitmanApprovedAt('h1') }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
    expect(run.steps.find(step => step.name === 'reran/pipeline-rerun')).toMatchObject({
      kind: 'verify',
      result: { revision: 'h1' }
    })
    expect(run.reports).toEqual([{ changeRequestId: 'cr-1', verification: 'reran/pipeline-rerun' }])
    expect(run.reruns).toEqual([])
  })

  it('stops as needs you when the pipeline run again on the Runner fails again after a flaky verdict and one more round', async () => {
    const failed: PipelineStatus = {
      head: 'h1',
      status: 'failed',
      source: 'reported',
      jobs: [{ name: 'platform-quality', status: 'failed' }],
      runnerChecks: ['platform-quality']
    }

    const run = await Effect.runPromise(
      conductorOn([failed], {
        answers: { 'roundAllowed#2/rounds': 'one_more_round' },
        outputs: {
          'ciFixed/ci-fix': { verdict: 'flaky', summary: 'Passed here' },
          'ciFixed#2/ci-fix': { verdict: 'flaky', summary: 'Passed here again' }
        },
        verifications: {
          'looked/failureRechecked/failing-again': failsAgainAt('h1')
        }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason: 'The failing job failed again when run again on the Runner: Passed here again'
    })
    expect(run.reports.map(report => report.verification)).toEqual(['reran/pipeline-rerun'])
  })

  it('runs the pipeline on a newer head whose approval woke the wait for the reported head', async () => {
    const run = await Effect.runPromise(
      conductorOn(
        [
          onRunner('h1'),
          { ...green('h1'), source: 'reported' },
          onRunner('h2'),
          { ...green('h2'), source: 'reported' }
        ],
        {
          input: { merge: true },
          events: {
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#2/approved': kitmanApprovedAt('h2'),
            'looked#4/mergeable': landed['looked/mergeable'],
            'looked#4/approved': kitmanApprovedAt('h2')
          }
        }
      )
    )

    expect(output(run.result)).toMatchObject({ status: 'merged' })
    expect(run.reports.map(report => report.verification)).toEqual(['looked/green/runner:1', 'looked#3/green/runner:1'])
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h2' }])
  })

  it('goes on past a reported job that passed when run again, running nothing on the forge, which cannot run it', async () => {
    const run = await Effect.runPromise(
      conductorOn(
        [{ head: 'h1', status: 'failed', source: 'reported', jobs: [{ name: 'platform-quality', status: 'failed' }] }],
        { outputs: { 'ciFixed/ci-fix': passedAgainAt('h1', ['platform-quality']) } }
      )
    )

    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason: 'Nothing happened on the ChangeRequest while waiting for change_request.mergeable'
    })
    expect(run.reruns).toEqual([])
  })

  it('stops as needs you when the pipeline cannot run on the Runner', async () => {
    const run = await Effect.runPromise(
      conductorOn([onRunner('h1')], {
        verifications: { 'looked/green/runner:1': scriptedFailure('The checks could not reach the Postgres') }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason: 'The pipeline could not run on the Runner: The checks could not reach the Postgres'
    })
    expect(run.reports).toEqual([])
  })

  it('stops as needs you when nothing happens on the ChangeRequest', async () => {
    const run = await Effect.runPromise(conductorOn([{ head: 'h1', status: 'running', source: 'forge', jobs: [] }]))

    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason: 'Nothing happened on the ChangeRequest while waiting for change_request.pipeline'
    })
  })

  it('stops at once when the ChangeRequest is closed or merged elsewhere while it waits', async () => {
    const running = { head: 'h1', status: 'running', source: 'forge', jobs: [] } as const

    const closed = await Effect.runPromise(
      conductorOn([running], {
        events: { 'looked/green/moved:1': event('change_request.closed', { changeRequestId: 'cr-1', merged: false }) }
      })
    )

    const merged = await Effect.runPromise(
      conductorOn([green('h1')], {
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked/approved': event('change_request.closed', { changeRequestId: 'cr-1', merged: true })
        }
      })
    )

    expect(output(closed.result)).toMatchObject({ status: 'needs_you', reason: 'The ChangeRequest was closed' })
    expect(output(merged.result)).toMatchObject({ status: 'merged', reason: 'Someone else merged the ChangeRequest' })
    expect(merged.merges).toEqual([])
  })

  it("fixes a failed job only when it is the branch's own, after a rerun and the target branch", async () => {
    const run = await Effect.runPromise(
      conductorOn([red('h1'), green('h2')], {
        input: { merge: true, branch: 'main' },
        outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed the off-by-one' } },
        events: {
          'looked#2/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked#2/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
    const prompt = run.agentLaunches[0]?.prompt ?? ''

    expect(prompt).toContain('FAIL a.test.ts')
    expect(prompt).toContain('Run each failing job once more')
    expect(prompt).toContain('a worktree of `origin/main`')
    expect(prompt).toContain('write or fix a test that shows it first')
  })

  it('runs a flaky job again on the forge, and merges once the same head goes green', async () => {
    const redAt = (time: string) => ({ ...red('h1'), readAt: `2026-11-02T${time}:00.000Z` })

    const run = await Effect.runPromise(
      conductorOn([redAt('10:00'), redAt('10:30'), green('h1')], {
        input: { merge: true },
        outputs: { 'ciFixed/ci-fix': { verdict: 'flaky', summary: 'Passed locally twice' } },
        events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': landed['looked/approved'] }
      })
    )

    expect(run.reruns).toEqual(['cr-1'])
    // It waits for news of the rerun, never taking as that news the failure it reran or another job that ended before
    // the rerun, and wakes for a new head too.
    expect(run.waits).toContainEqual({
      step: 'reran/rerun-wait',
      event: 'change_request.pipeline',
      filter: { changeRequestId: 'cr-1' },
      since: '2026-11-02T10:30:00.000Z',
      timeoutMillis: 6 * 60 * 60_000
    })
    // Only an approval of the head whose pipeline passed lets it merge, never one of an earlier commit.
    expect(run.waits.find(wait => wait.step === 'looked#2/approved')?.filter).toEqual({
      changeRequestId: 'cr-1',
      approved: true,
      head: 'h1',
      source: 'kitman'
    })
    expect(output(run.result)).toMatchObject({ status: 'merged' })
  })

  it('waits for no news of a rerun the forge shows already', async () => {
    const run = await Effect.runPromise(
      conductorOn([red('h1'), green('h1')], {
        input: { merge: true },
        outputs: { 'ciFixed/ci-fix': { verdict: 'flaky', summary: 'Passed locally twice' } },
        events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': landed['looked/approved'] }
      })
    )

    expect(run.reruns).toEqual(['cr-1'])
    expect(run.waits.map(({ step }) => step)).not.toContain('reran/rerun-wait')
    expect(output(run.result)).toMatchObject({ status: 'merged' })
  })

  it('waits for no news of a rerun that left only a check the target does not require failing', async () => {
    const unrequired = {
      ...red('h1'),
      unrequired: { checks: red('h1').jobs.map(({ name }) => name), status: 'success' as const }
    }

    const run = await Effect.runPromise(
      conductorOn([red('h1'), unrequired], {
        input: { merge: true },
        outputs: { 'ciFixed/ci-fix': { verdict: 'flaky', summary: 'Passed locally twice' } },
        events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': landed['looked/approved'] }
      })
    )

    expect(run.waits.map(({ step }) => step)).not.toContain('reran/rerun-wait')
    expect(output(run.result)).toMatchObject({ status: 'merged' })
  })

  it('leaves a flaky job the forge refuses to run again to a person, asking the forge once', async () => {
    const refusal = 'The forge did not run the failed jobs of ChangeRequest 136 again: no permission actions=write'

    const run = await Effect.runPromise(
      conductorOn([red('h1')], {
        outputs: { 'ciFixed/ci-fix': { verdict: 'flaky', summary: 'Passed locally twice' } },
        hostSteps: { 'reran/rerun': scriptedFailure(refusal, 'step_refused') }
      })
    )

    expect(output(run.result)).toEqual(
      expect.objectContaining({ status: 'needs_you', reason: expect.stringContaining(refusal) })
    )
    expect(output(run.result).reason).toContain('Passed locally twice')
    expect(run.steps.filter(({ name }) => name.endsWith('/rerun'))).toHaveLength(1)
    expect(run.waits.map(({ step }) => step)).not.toContain('reran/rerun-wait')
  })

  it('leaves a job that fails again after its rerun and one more round to a person', async () => {
    const run = await Effect.runPromise(
      conductorOn([red('h1')], {
        answers: { 'roundAllowed#2/rounds': 'one_more_round' },
        outputs: {
          'ciFixed/ci-fix': { verdict: 'flaky', summary: 'Passed locally' },
          'ciFixed#2/ci-fix': { verdict: 'flaky', summary: 'Passed locally again' }
        }
      })
    )

    expect(run.reruns).toEqual(['cr-1'])
    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason: 'The failing job failed again when run again on the forge: Passed locally again'
    })
  })

  it('leaves a fix that runs past its time budget to a person', async () => {
    const run = await Effect.runPromise(
      conductorOn([red('h1')], {
        outputs: { 'ciFixed/ci-fix': scriptedFailure('The Step ran past its time budget') }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason:
        'Step "ciFixed/ci-fix" ran past its 45 minutes budget after an agent fixing it for 45 minutes, which pushed nothing; still failing at h1: test (a.test.ts)'
    })
    expect(run.notes).toEqual([
      "Conductor's ci-fix at h1 fixes test (a.test.ts)",
      "Conductor's ci-fix at h1 ran past its 45 minutes budget. It tried an agent fixing it for 45 minutes, which pushed nothing. Still failing at h1: test (a.test.ts)"
    ])
  })

  it('tells what a fix past its time budget waited on a person from what its agent worked', async () => {
    const run = await Effect.runPromise(
      conductorOn([red('h1')], {
        outputs: {
          'ciFixed/ci-fix': scriptedOverrun({ workedMillis: 3 * 60_000, waitedMillis: 42 * 60_000 })
        }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason:
        'Step "ciFixed/ci-fix" ran past its 45 minutes budget after an agent fixing it for 3 minutes and waiting on a person for 42 minutes, which pushed nothing; still failing at h1: test (a.test.ts)'
    })
    expect(run.notes[1]).toBe(
      "Conductor's ci-fix at h1 ran past its 45 minutes budget. It tried an agent fixing it for 3 minutes and waiting on a person for 42 minutes, which pushed nothing. Still failing at h1: test (a.test.ts)"
    )
  })

  it("tells a fix's waits on other answers on their own, and names no person it never waited on", async () => {
    const run = await Effect.runPromise(
      conductorOn([red('h1')], {
        outputs: {
          'ciFixed/ci-fix': scriptedOverrun({ workedMillis: 5 * 60_000, waitedMillis: 0, otherWaitMillis: 40 * 60_000 })
        }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason:
        'Step "ciFixed/ci-fix" ran past its 45 minutes budget after an agent fixing it for 5 minutes and waiting on other answers for 40 minutes, which pushed nothing; still failing at h1: test (a.test.ts)'
    })
  })

  it('stops as needs you when two fixes push no new commit', async () => {
    const failed: PipelineStatus = {
      head: 'h1',
      status: 'failed',
      source: 'reported',
      jobs: [{ name: 'platform-quality', status: 'failed' }],
      runnerChecks: ['platform-quality']
    }

    const run = await Effect.runPromise(
      conductorOn([failed], {
        answers: { 'roundAllowed#2/rounds': 'one_more_round' },
        outputs: {
          'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Tried' },
          'ciFixed#2/ci-fix': { verdict: 'fixed', summary: 'Tried again' }
        },
        verifications: {
          'looked/failureRechecked/failing-again': failsAgainAt('h1'),
          'looked#2/pushSeen/pipeline-fix': { revision: 'h1', tree: 'h1', passed: false, checks: [] },
          'looked#3/pushSeen/pipeline-fix': { revision: 'h1', tree: 'h1', passed: false, checks: [] }
        }
      })
    )

    expect(output(run.result)).toEqual({
      status: 'needs_you',
      reason: 'Two fixes pushed nothing new; the pipeline at h1 still fails',
      fixRounds: 2,
      replies: 0,
      passes: 3,
      releaseWhen: mergeTrigger,
      unsettled: ['Two fixes pushed nothing new; the pipeline at h1 still fails']
    })
  })

  it('replies on each new thread, never resolves one, and answers a thread again only when someone adds to it', async () => {
    const asked = { id: 't-1', comments: [{ author: 'ana', body: 'Why a Set here?' }] }
    const change = { id: 't-2', path: 'a.ts', line: 3, comments: [{ author: 'ana', body: 'Rename this' }] }

    const run = await Effect.runPromise(
      conductorOn([green('h1'), green('h2')], {
        input: { merge: true },
        threads: [
          [asked, change],
          // The replies Conductor posted; nobody has added to either thread.
          [
            { ...asked, comments: [...asked.comments, { body: 'Lookups are O(1)' }] },
            { ...change, comments: [...change.comments, { body: 'Renamed' }] }
          ]
        ],
        outputs: {
          'looked/answered/comments': {
            replies: [
              { threadId: 't-1', reply: 'Lookups are O(1)', changed: false },
              { threadId: 't-2', reply: 'Renamed', changed: true }
            ]
          }
        },
        events: {
          'looked#2/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked#2/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', replies: 2 })
    expect(run.comments).toEqual([
      { changeRequestId: 'cr-1', threadId: 't-1', body: 'Lookups are O(1)' },
      { changeRequestId: 'cr-1', threadId: 't-2', body: 'Renamed' }
    ])
    expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked/answered/comments'])
    expect(run.agentLaunches[0]?.prompt).toContain('Never mark a thread resolved')
    expect(run.agentLaunches[0]?.prompt).toContain('asks a question gets an answer and no change')
  })

  it('answers a review comment posted while it waits for approval, rather than waiting on the reviewer', async () => {
    const readAt = '2026-11-02T10:00:00.000Z'
    const fixIt = { id: 't-1', path: 'a.ts', line: 1, comments: [{ author: 'ana', body: 'Handle the empty list' }] }

    const run = await Effect.runPromise(
      conductorOn([{ ...green('h1'), readAt }], {
        input: { merge: true },
        threads: [[], [fixIt], [{ ...fixIt, comments: [...fixIt.comments, { body: 'Handled' }] }]],
        outputs: { 'looked#2/answered/comments': { replies: [{ threadId: 't-1', reply: 'Handled', changed: false }] } },
        events: {
          'looked/mergeable': landed['looked/mergeable'],
          'looked/approved': event('change_request.comment', { changeRequestId: 'cr-1', state: 'changes_requested' }),
          'looked#2/mergeable': landed['looked/mergeable'],
          'looked#2/approved': landed['looked/approved']
        }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', replies: 1 })
    expect(run.comments).toEqual([{ changeRequestId: 'cr-1', threadId: 't-1', body: 'Handled' }])
    expect(run.waits.find(wait => wait.step === 'looked/approved')?.or).toEqual([
      { event: 'change_request.comment', filter: { changeRequestId: 'cr-1' }, since: readAt },
      { event: 'change_request.pipeline', filter: { changeRequestId: 'cr-1' }, since: readAt }
    ])
  })

  it("wakes while waiting for approval when a newer head's pipeline finishes, and lands that head on its own approval", async () => {
    const readAt = '2026-11-02T10:00:00.000Z'

    const run = await Effect.runPromise(
      conductorOn(
        [
          { ...green('h1'), readAt },
          { ...green('h2'), readAt: '2026-11-02T11:00:00.000Z' }
        ],
        {
          input: { merge: true },
          events: {
            'looked/mergeable': landed['looked/mergeable'],
            'looked/approved': event('change_request.pipeline', {
              changeRequestId: 'cr-1',
              head: 'h2',
              status: 'success'
            }),
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#2/approved': landed['looked/approved']
          }
        }
      )
    )

    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h2' }])
    expect(run.waits.find(wait => wait.step === 'looked#2/approved')?.filter).toMatchObject({ head: 'h2' })
    expect(output(run.result)).toMatchObject({ status: 'merged' })
  })

  it('merges the target branch in when the ChangeRequest is not mergeable, and hands a conflict it cannot settle back to Build', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        input: { branch: 'main' },
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: false })
        },
        outputs: {
          'looked/caughtUp/level/sync': { status: 'conflict', files: ['a.ts'], reason: 'Both sides rewrote parse' }
        }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'handed_back',
      reason: 'Merging main in conflicts on a.ts: Both sides rewrote parse',
      handBack: { changeRequestId: 'cr-1', branch: 'main' }
    })
  })

  it('asks a person, naming the reason, when it stops for good on the ChangeRequest of a Task no PM drives', async () => {
    const stopped = {
      input: { branch: 'main', taskId: 'task-1' },
      attended: true,
      answers: { 'stopAsked/stopped': 'stop' }
    }

    const handedBack = await Effect.runPromise(
      conductorOn([{ ...green('h1'), conflicts: true }], {
        ...stopped,
        outputs: {
          'looked/caughtUp/level/sync': {
            status: 'conflict',
            files: ['a.ts', 'b.ts'],
            reason: 'Both sides rewrote parse'
          }
        }
      })
    )

    const needsYou = await Effect.runPromise(
      conductorOn([onRunner('h1')], {
        ...stopped,
        verifications: { 'looked/green/runner:1': scriptedFailure('The checks could not reach the Postgres') }
      })
    )

    const asked = [handedBack, needsYou].map(run =>
      [...run.questions, ...run.openedQuestions.map(question => question.request)]
        .map(question => question.prompt)
        .join('\n')
    )

    expect(asked).toEqual([
      expect.stringContaining('conflicts on a.ts, b.ts'),
      expect.stringContaining('The checks could not reach the Postgres')
    ])
  })

  describe('once it stops for good on a landing no PM drives', () => {
    const conflicting = { ...green('h1'), conflicts: true }

    const unsettled = {
      status: 'conflict' as const,
      files: ['a.ts', 'b.ts'],
      reason: 'Both sides rewrote parse'
    }

    const stoppingOn = (
      script: Parameters<typeof conductorOn>[1],
      pipelines: readonly PipelineStatus[] = [conflicting]
    ) =>
      Effect.runPromise(
        conductorOn(pipelines, {
          pmDrives: false,
          ...script,
          input: { branch: 'main', taskId: 'task-1', ...script?.input },
          outputs: { 'looked/caughtUp/level/sync': unsettled, ...script?.outputs }
        })
      )

    it('waits for a person in a Run nobody attends, in full auto too, and ends as it stopped when they leave it', async () => {
      const run = await stoppingOn({ fullAuto: true, answers: { 'stopAsked/stopped': 'stop' } })

      expect(run.questions).toEqual([
        expect.objectContaining({
          step: 'stopAsked/stopped',
          prompt: expect.stringContaining('conflicts on a.ts, b.ts')
        })
      ])
      expect(output(run.result)).toMatchObject({
        status: 'handed_back',
        reason: 'Merging main in conflicts on a.ts, b.ts: Both sides rewrote parse',
        handBack: { changeRequestId: 'cr-1' }
      })
    })

    it('looks at the ChangeRequest afresh when a person says to try again, and counts every look', async () => {
      const run = await stoppingOn(
        {
          input: { merge: true },
          answers: { 'stopAsked/stopped': 'try_again' },
          events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': kitmanApprovedAt('h1') }
        },
        [conflicting, green('h1')]
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', passes: 2 })
    })

    it('asks again when it stops again', async () => {
      const run = await stoppingOn({
        answers: { 'stopAsked/stopped': 'try_again', 'stopAsked#2/stopped': 'stop' },
        outputs: { 'looked#2/caughtUp/level/sync': unsettled }
      })

      expect(run.questions.map(question => question.step)).toEqual(['stopAsked/stopped', 'stopAsked#2/stopped'])
      expect(output(run.result)).toMatchObject({ status: 'handed_back', passes: 2 })
    })

    it.each([
      [{ merged: true }, { status: 'merged', reason: 'Someone else merged the ChangeRequest' }],
      [{ merged: false }, { status: 'needs_you', reason: 'The ChangeRequest was closed' }]
    ])('stops asking once the ChangeRequest closes with %o', async (closing, ended) => {
      const run = await stoppingOn({
        first: { 'stopAsked/answeredOrClosed': 'closed' },
        events: {
          'stopAsked/closed': { type: 'change_request.closed', payload: { changeRequestId: 'cr-1', ...closing } }
        }
      })

      expect(output(run.result)).toMatchObject(ended)
      expect(new Set(run.stopped.map(launch => launch.step))).toEqual(new Set(['stopAsked/stopped']))
      expect(run.questions).toHaveLength(1)
    })

    it.each([
      ['a PM drives its Task', { hostSteps: { 'stopLeftToPerson/pm': { driven: true } } }, 'handed_back'],
      ['it is held', { input: { hold: true } }, 'needs_you'],
      ['a Loop runs it unattended', { input: { merge: true, unattended: true } }, 'handed_back']
    ] as const)('asks nobody when %s', async (_, script, status) => {
      const run = await stoppingOn(script)

      expect(output(run.result).status).toBe(status)
      expect(run.questions).toEqual([])
    })

    it('asks a person when Kitman cannot tell whether a PM drives its Task', async () => {
      const run = await stoppingOn({
        hostSteps: { 'stopLeftToPerson/pm': scriptedFailure('Kitman could not be reached') },
        answers: { 'stopAsked/stopped': 'stop' }
      })

      expect(run.questions.map(question => question.step)).toEqual(['stopAsked/stopped'])
    })

    it('waits for a person once its rounds run out, in full auto too, and hands back on their word without asking twice', async () => {
      const run = await stoppingOn(
        {
          fullAuto: true,
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Tried' } },
          answers: { 'roundAllowed#2/rounds': 'hand_back' }
        },
        [red('h1'), red('h2')]
      )

      expect(run.questions).toEqual([
        expect.objectContaining({
          step: 'roundAllowed#2/rounds',
          prompt: expect.stringContaining('the failing pipeline at h2 still stands')
        })
      ])
      expect(output(run.result)).toMatchObject({ status: 'handed_back', fixRounds: 1 })
    })

    describe.each([
      [{ merged: true }, { status: 'merged', reason: 'Someone else merged the ChangeRequest' }],
      [{ merged: false }, { status: 'needs_you', reason: 'The ChangeRequest was closed' }]
    ])('when the ChangeRequest closes with %o during a Question that waits for a person', (closing, ended) => {
      const closed = event('change_request.closed', { changeRequestId: 'cr-1', ...closing })

      it('stops asking for another round', async () => {
        const run = await stoppingOn(
          {
            outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Tried' } },
            first: { 'roundAllowed#2/answeredOrClosed': 'closed' },
            events: { 'roundAllowed#2/closed': closed }
          },
          [red('h1'), red('h2')]
        )

        expect(output(run.result)).toMatchObject({ ...ended, fixRounds: 1, passes: 2 })
        expect(new Set(run.stopped.map(launch => launch.step))).toEqual(new Set(['roundAllowed#2/rounds']))
        expect(run.questions).toHaveLength(1)
      })

      it('stops asking whether to keep going, and counts no look for it', async () => {
        const run = await stoppingOn({
          input: { maxCycles: 1 },
          outputs: { 'looked/caughtUp/level/sync': { status: 'up_to_date' } },
          first: { 'looked#2/answeredOrClosed': 'closed' },
          events: { 'looked#2/closed': closed }
        })

        expect(output(run.result)).toMatchObject({ ...ended, passes: 1 })
        expect(new Set(run.stopped.map(launch => launch.step))).toEqual(new Set(['looked#2/continue']))
        expect(run.questions).toHaveLength(1)
      })
    })

    it('asks how the stop goes on when nobody answers whether another round may run', async () => {
      const run = await stoppingOn(
        {
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Tried' } },
          first: { 'roundAllowed#2/answeredOrClosed': 'closed' },
          answers: { 'stopAsked/stopped': 'stop' }
        },
        [red('h1'), red('h2')]
      )

      expect(run.questions.map(question => question.step)).toEqual(['roundAllowed#2/rounds', 'stopAsked/stopped'])
      expect(output(run.result)).toMatchObject({ status: 'handed_back', fixRounds: 1 })
    })

    it('asks how the stop goes on when nobody answers whether to keep going', async () => {
      const run = await stoppingOn({
        input: { maxCycles: 1 },
        outputs: { 'looked/caughtUp/level/sync': { status: 'up_to_date' } },
        first: { 'looked#2/answeredOrClosed': 'closed' },
        answers: { 'stopAsked/stopped': 'stop' }
      })

      expect(run.questions.map(question => question.step)).toEqual(['looked#2/continue', 'stopAsked/stopped'])
      expect(output(run.result)).toMatchObject({ status: 'needs_you', passes: 1 })
    })

    it('gives a person who has it try again new fix rounds, and counts those it ran before', async () => {
      const fixed = { verdict: 'fixed', summary: 'Fixed the parser' }

      const run = await stoppingOn(
        {
          outputs: {
            'ciFixed/ci-fix': fixed,
            'ciFixed#2/ci-fix': { verdict: 'infrastructure', summary: 'Docker removed the containers' },
            'ciFixed#3/ci-fix': fixed
          },
          answers: {
            'roundAllowed#2/rounds': 'one_more_round',
            'stopAsked/stopped': 'try_again',
            'roundAllowed#4/rounds': 'hand_back'
          }
        },
        [red('h1'), red('h2'), red('h2'), red('h3')]
      )

      expect(run.questions.map(question => question.step)).toEqual([
        'roundAllowed#2/rounds',
        'stopAsked/stopped',
        'roundAllowed#4/rounds'
      ])
      expect(output(run.result)).toMatchObject({ status: 'handed_back', fixRounds: 2, passes: 4 })
    })

    it('waits for a person at its last look, and does not ask them twice about one stop', async () => {
      const run = await stoppingOn({
        input: { maxCycles: 1 },
        outputs: { 'looked/caughtUp/level/sync': { status: 'up_to_date' } },
        answers: { 'looked#2/continue': 'stop' }
      })

      expect(run.questions).toEqual([
        expect.objectContaining({
          step: 'looked#2/continue',
          prompt: expect.stringContaining('looked at this ChangeRequest 1 times')
        })
      ])
      expect(output(run.result)).toMatchObject({ status: 'needs_you', passes: 1 })
    })
  })

  it("merges in the ChangeRequest's own target, not the branch an offer passed on, which is its own", async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], {
        input: { branch: 'kitman/KIT-7/run-1' },
        context: {
          continuing: {
            changeRequestId: 'cr-1',
            number: '7',
            url: 'https://code.example/acme/app/pull/7',
            branch: 'kitman/KIT-7/run-1',
            targetBranch: 'release/2.x'
          }
        },
        events: {
          'looked/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: false })
        },
        outputs: {
          'looked/caughtUp/level/sync': { status: 'conflict', files: ['a.ts'], reason: 'Both sides rewrote parse' }
        }
      })
    )

    expect(output(run.result)).toMatchObject({ reason: expect.stringContaining('Merging release/2.x in') })
  })

  it('asks before merging, and leaves it to a person by default', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], { events: landed, answers: { 'looked/merge': 'wait' } })
    )

    expect(output(run.result)).toMatchObject({ status: 'ready' })
    expect(run.steps.map(step => step.name)).toContain('looked/merge')
    expect(run.merges).toEqual([])
    expect(run.writeBacks).toEqual([])
  })

  it("merges on a person's answer and writes back merged", async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1')], { events: landed, answers: { 'looked/merge': 'merge' } })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged' })
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
    expect(run.writeBacks).toEqual(['merged'])
  })

  it('goes round again for a head pushed while it waited, asking afresh, and merges only the head it saw green', async () => {
    const run = await Effect.runPromise(
      conductorOn([green('h1'), green('h2')], {
        events: {
          ...landed,
          'looked#2/mergeable': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'looked#2/approved': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        answers: { 'looked/merge': 'merge', 'looked#2/merge': 'merge' },
        mergeResults: [
          { status: 'moved', head: 'h2' },
          { status: 'merged', revision: 'merged-2' }
        ]
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', reason: 'Merged at merged-2' })
    expect(run.merges).toEqual([
      { changeRequestId: 'cr-1', head: 'h1' },
      { changeRequestId: 'cr-1', head: 'h2' }
    ])
  })

  describe('when the forge says the ChangeRequest conflicts or is behind', () => {
    const conflicting = (pipeline: PipelineStatus): PipelineStatus => ({ ...pipeline, conflicts: true })

    it('merges the target in before it runs a fix, so a conflicting branch never reaches ci-fix', async () => {
      const run = await Effect.runPromise(
        conductorOn([conflicting(red(before)), green(after)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'looked/caughtUp/level/sync': caughtUp({}) },
          events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': kitmanApprovedAt(after) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked/caughtUp/level/sync'])
      expect(run.steps.map(step => step.name).slice(0, 3)).toEqual([
        'looked/pipeline',
        'looked/outOfQueue/queue',
        'looked/caughtUp/level/sync'
      ])
    })

    it.each([
      ['fails', red(before)],
      ['passed', green(before)]
    ])(
      'told to merge its target in first, does so though the branch only lacks commits and its pipeline %s',
      async (_what, first) => {
        const run = await Effect.runPromise(
          conductorOn([first, green(after)], {
            input: { merge: true, branch: 'main', freshMerge: true },
            outputs: { 'looked/caughtUp/level/sync': caughtUp({}) },
            events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': kitmanApprovedAt(after) }
          })
        )

        expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked/caughtUp/level/sync'])
        expect(run.steps.map(step => step.name).slice(0, 3)).toEqual([
          'looked/pipeline',
          'looked/outOfQueue/queue',
          'looked/caughtUp/level/sync'
        ])
        expect(run.merges.map(merge => merge.head)).toEqual([after])
      }
    )

    it('waits out the pipeline of a branch that is only behind, then catches up at once and merges on the turn it holds', async () => {
      const behind = (pipeline: PipelineStatus): PipelineStatus => ({ ...pipeline, needsRebase: true })

      const run = await Effect.runPromise(
        conductorOn(
          [
            behind({ head: before, status: 'running', source: 'forge', jobs: [] }),
            behind(green(before)),
            behind(green(before)),
            green(after)
          ],
          {
            input: { merge: true, branch: 'main' },
            outputs: { 'looked#3/caughtUp/level/sync': caughtUp({}) },
            events: {
              'looked/green/moved:1': event('change_request.pipeline', { changeRequestId: 'cr-1', head: before }),
              'looked#2/approved': kitmanApprovedAt(before),
              'looked#4/approved': kitmanApprovedAt(after)
            }
          }
        )
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      // Its pipeline and approval come first; the catch-up, on its turn, needs no Event, and its head, unread by the forge, merges on the held turn.
      expect(names).toContain('looked/green/moved:1')
      expect(names.filter(name => name.endsWith('/mergeable'))).toEqual([])
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked#3/caughtUp/level/sync'])
      expect(names.indexOf('looked#2/mergedOnTurn/turn')).toBeLessThan(names.indexOf('looked#3/caughtUp/level/sync'))
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    // KIT-950: a sibling's merge leaves the branch need_rebase, and nothing on the ChangeRequest changes after that.
    describe('with no Event to come', () => {
      const looks = ['looked', 'looked#2', 'looked#3', 'looked#4', 'looked#5']

      const approvedEachLook = Object.fromEntries(looks.map(look => [`${look}/approved`, landed['looked/approved']]))

      // The forge's read once it worked out the ChangeRequest neither conflicts nor needs a rebase.
      const mergeable = (pipeline: PipelineStatus): PipelineStatus => ({
        ...pipeline,
        conflicts: false,
        needsRebase: false
      })

      const waitedOnTheForge = (names: readonly string[]) =>
        names.filter(name => name.endsWith('/mergeable') || name.endsWith('/mergeable-read'))

      it('catches up and merges a ChangeRequest the forge already reads as need_rebase', async () => {
        const needRebase = { ...green(before), needsRebase: true, behind: true }

        const run = await Effect.runPromise(
          conductorOn([needRebase, needRebase, mergeable(green(after))], {
            input: { merge: true, branch: 'main' },
            outputs: Object.fromEntries(looks.map(look => [`${look}/caughtUp/level/sync`, caughtUp({})])),
            events: approvedEachLook
          })
        )

        expect(output(run.result)).toMatchObject({ status: 'merged', revision: 'merged-1' })
        expect(waitedOnTheForge(run.steps.map(step => step.name))).toEqual([])
        expect(run.agentLaunches.map(launch => launch.step)).toEqual([
          expect.stringMatching(/\/caughtUp\/level\/sync$/)
        ])
        expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
      })

      it('settles a ChangeRequest the forge already reads as conflicting at once, then merges', async () => {
        const run = await Effect.runPromise(
          conductorOn([conflicting(green(before)), mergeable(green(after))], {
            input: { merge: true, branch: 'main' },
            outputs: Object.fromEntries(
              looks.map(look => [`${look}/caughtUp/level/sync`, caughtUp({ conflicted: ['a.ts'] })])
            ),
            events: approvedEachLook,
            children: Object.fromEntries(looks.map(look => [`${look}/filesReviewed/approved/review`, reviewed([])]))
          })
        )

        const names = run.steps.map(step => step.name)

        expect(output(run.result)).toMatchObject({ status: 'merged', revision: 'merged-1' })
        expect(names.slice(0, 3)).toEqual(['looked/pipeline', 'looked/outOfQueue/queue', 'looked/caughtUp/level/sync'])
        expect(waitedOnTheForge(names)).toEqual([])
        expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
      })

      it('catches up within 5 minutes when the forge decides a ChangeRequest it was still checking conflicts', async () => {
        const run = await Effect.runPromise(
          conductorOn([green(before), conflicting(green(before)), mergeable(green(after))], {
            input: { merge: true, branch: 'main' },
            outputs: Object.fromEntries(
              looks.map(look => [`${look}/caughtUp/level/sync`, caughtUp({ conflicted: ['a.ts'] })])
            ),
            events: approvedEachLook,
            children: Object.fromEntries(looks.map(look => [`${look}/filesReviewed/approved/review`, reviewed([])]))
          })
        )

        const names = run.steps.map(step => step.name)
        const sync = names.findIndex(name => name.endsWith('/caughtUp/level/sync'))

        const waitedBeforeSync = run.waits
          .filter(wait => names.indexOf(wait.step) < sync)
          .reduce((total, wait) => total + (wait.timeoutMillis ?? 0), 0)

        expect(sync).toBeGreaterThanOrEqual(0)
        expect(waitedBeforeSync).toBeLessThan(5 * 60 * 1000)
        expect(output(run.result)).toMatchObject({ status: 'merged', revision: 'merged-1' })
      })

      it('reads the forge again after each short wait until it decides, then catches up on need_rebase', async () => {
        const needRebase = { ...green(before), needsRebase: true, behind: true }

        const run = await Effect.runPromise(
          conductorOn([green(before), green(before), needRebase, needRebase, mergeable(green(after))], {
            input: { merge: true, branch: 'main' },
            outputs: Object.fromEntries(looks.map(look => [`${look}/caughtUp/level/sync`, caughtUp({})])),
            events: approvedEachLook
          })
        )

        const names = run.steps.map(step => step.name)

        expect(names).toContain('looked/forgeRechecked/mergeable-read')
        expect(names.filter(name => name.endsWith('/caughtUp/level/sync'))).toHaveLength(1)
        expect(output(run.result)).toMatchObject({ status: 'merged', revision: 'merged-1' })
        expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
      })

      it('catches up again at once when a sibling merges into the target after its first catch-up', async () => {
        const movedOn = { ...green(after), needsRebase: true }

        const run = await Effect.runPromise(
          conductorOn([conflicting(green(before)), movedOn, movedOn, movedOn, mergeable(green(fixed))], {
            input: { merge: true, branch: 'main' },
            outputs: Object.fromEntries(
              looks.map(look => [
                `${look}/caughtUp/level/sync`,
                look === 'looked' ? caughtUp({ conflicted: ['a.ts'] }) : caughtUp({ from: after, head: fixed })
              ])
            ),
            events: approvedEachLook,
            children: Object.fromEntries(looks.map(look => [`${look}/filesReviewed/approved/review`, reviewed([])]))
          })
        )

        expect(output(run.result)).toMatchObject({ status: 'merged', revision: 'merged-1' })
        expect(waitedOnTheForge(run.steps.map(step => step.name))).toEqual([])
        expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
      })
    })

    // KIT-379: GitLab refuses a merge request that needs a rebase with a 422, which the merge returns as behind.
    it('catches up a merge GitLab refused as needing a rebase, carries its approval, checks the new head and merges', async () => {
      const behind = { ...green(before), needsRebase: true }

      const run = await Effect.runPromise(
        // The target moved after the forge read it as mergeable.
        conductorOn(
          [mergeableAt(before), behind, { head: after, status: 'running', source: 'forge', jobs: [] }, green(after)],
          {
            input: { merge: true, branch: 'main' },
            outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}) },
            mergeResults: [
              { status: 'conflict', reason: 'behind' },
              { status: 'merged', revision: 'merged-1' }
            ],
            events: {
              'looked/approved': kitmanApprovedAt(before),
              'looked#3/green/moved:1': event('change_request.pipeline', { changeRequestId: 'cr-1', head: after }),
              'looked#4/mergeable': landed['looked/mergeable'],
              'looked#4/approved': kitmanApprovedAt(after)
            }
          }
        )
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged', reason: 'Merged at merged-1' })
      expect(names.indexOf('looked/mergedOnTurn/landed/merge')).toBeLessThan(
        names.indexOf('looked#2/caughtUp/level/sync')
      )
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked#2/caughtUp/level/sync'])
      expect(run.approvals).toEqual([expect.objectContaining({ head: after, carries: 'looked#2/caughtUp/level/sync' })])
      // The head the catch-up pushed merges only once its own pipeline passed.
      expect(names.indexOf('looked#3/green/moved:1')).toBeGreaterThan(names.indexOf('looked#2/caughtUp/level/sync'))
      expect(names.indexOf('looked#3/green/moved:1')).toBeLessThan(names.indexOf('looked#4/mergedOnTurn/landed/merge'))
      expect(run.merges).toEqual([
        { changeRequestId: 'cr-1', head: before },
        { changeRequestId: 'cr-1', head: after }
      ])
    })

    it('hands the ChangeRequest back to Build when the sync cannot settle the conflict', async () => {
      const run = await Effect.runPromise(
        conductorOn([conflicting(red(before))], {
          input: { branch: 'main', taskId: 'task-1' },
          outputs: {
            'looked/caughtUp/level/sync': {
              status: 'conflict',
              files: ['a.ts', 'b.ts'],
              reason: 'Both sides rewrote parse'
            }
          }
        })
      )

      expect(output(run.result)).toEqual({
        status: 'handed_back',
        reason: 'Merging main in conflicts on a.ts, b.ts: Both sides rewrote parse',
        fixRounds: 0,
        replies: 0,
        passes: 1,
        releaseWhen: mergeTrigger,
        unsettled: ['Merging main in conflicts on a.ts, b.ts: Both sides rewrote parse'],
        handBack: {
          changeRequestId: 'cr-1',
          words: expect.stringContaining('- a.ts\n- b.ts'),
          taskId: 'task-1',
          branch: 'main'
        }
      })
    })

    it('hands the ChangeRequest back to Build when the forge still says it conflicts at the head the sync pushed', async () => {
      const onTarget = (pipeline: PipelineStatus): PipelineStatus => ({
        ...pipeline,
        target: { branch: 'main', head: 't1', jobs: [] }
      })

      const run = await Effect.runPromise(
        conductorOn([onTarget(conflicting(red(before))), onTarget(conflicting(red(after)))], {
          input: { branch: 'main' },
          outputs: { 'looked/caughtUp/level/sync': caughtUp({}) }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'handed_back',
        reason: `The forge still says ${after} conflicts with main after merging it in, and three more looks said the same`
      })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked/caughtUp/level/sync'])
      expect(run.waits.filter(wait => wait.step.endsWith('/recheck'))).toHaveLength(3)
    })

    it("lands the ChangeRequest when the forge's conflict at the head the sync pushed was of the head before", async () => {
      const onTarget = (pipeline: PipelineStatus): PipelineStatus => ({
        ...pipeline,
        target: { branch: 'main', head: 't1', jobs: [] }
      })

      const run = await Effect.runPromise(
        conductorOn([onTarget(conflicting(red(before))), onTarget(conflicting(red(after))), onTarget(green(after))], {
          input: { merge: true, branch: 'main' },
          outputs: { 'looked/caughtUp/level/sync': caughtUp({}) },
          events: { 'looked#3/mergeable': landed['looked/mergeable'], 'looked#3/approved': kitmanApprovedAt(after) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(output(run.result)).not.toHaveProperty('unsettled')
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked/caughtUp/level/sync'])
      expect(run.waits.find(wait => wait.step === 'looked#2/blockerRechecked/recheck')).toMatchObject({
        filter: { changeRequestId: 'cr-1', head: after }
      })
    })

    it('hands the ChangeRequest back to Build after one sync that finds nothing to merge in', async () => {
      const run = await Effect.runPromise(
        conductorOn([conflicting(red(before))], {
          input: { branch: 'main' },
          outputs: { 'looked/caughtUp/level/sync': { status: 'up_to_date' } }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'handed_back',
        reason: `The forge still says ${before} conflicts with main after merging it in, and three more looks said the same`
      })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked/caughtUp/level/sync'])
    })

    it('merges the target in again when the target moved since the sync', async () => {
      const onTarget = (pipeline: PipelineStatus, head: string): PipelineStatus => ({
        ...pipeline,
        target: { branch: 'main', head, jobs: [] }
      })

      const run = await Effect.runPromise(
        conductorOn(
          [
            onTarget(conflicting(red(before)), 't1'),
            onTarget({ ...red(after), needsRebase: true }, 't2'),
            green(fixed)
          ],
          {
            input: { merge: true, branch: 'main' },
            outputs: {
              'looked/caughtUp/level/sync': caughtUp({}),
              'looked#2/caughtUp/level/sync': caughtUp({ from: after, head: fixed })
            },
            events: { 'looked#3/mergeable': landed['looked/mergeable'], 'looked#3/approved': kitmanApprovedAt(fixed) }
          }
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual([
        'looked/caughtUp/level/sync',
        'looked#2/caughtUp/level/sync'
      ])
    })

    it('merges the target in at a head an earlier catch-up pushed once the forge says the moved target needs it', async () => {
      const run = await Effect.runPromise(
        conductorOn(
          [
            green(before),
            green(after),
            { ...green(after), needsRebase: true, target: { branch: 'main', head: 't2', jobs: [] } },
            green(fixed)
          ],
          {
            input: { merge: true, branch: 'main' },
            outputs: {
              'looked/caughtUp/level/sync': caughtUp({}),
              'looked#3/caughtUp/level/sync': caughtUp({ from: after, head: fixed })
            },
            mergeResults: [{ status: 'conflict' }, { status: 'merged', revision: 'merged-1' }],
            events: {
              'looked/mergeable': unmergeable,
              'looked#2/mergeable': landed['looked/mergeable'],
              'looked#2/approved': kitmanApprovedAt(after),
              'looked#3/mergeable': landed['looked/mergeable'],
              'looked#4/mergeable': landed['looked/mergeable'],
              'looked#4/approved': kitmanApprovedAt(fixed)
            }
          }
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual([
        'looked/caughtUp/level/sync',
        'looked#3/caughtUp/level/sync'
      ])
    })

    it("merges the target in at a head an earlier catch-up pushed when the forge says it needs it but the target's head is unknown", async () => {
      const run = await Effect.runPromise(
        conductorOn([green(before), green(after), { ...green(after), needsRebase: true }, green(fixed)], {
          input: { merge: true, branch: 'main' },
          outputs: {
            'looked/caughtUp/level/sync': caughtUp({}),
            'looked#3/caughtUp/level/sync': caughtUp({ from: after, head: fixed })
          },
          mergeResults: [{ status: 'conflict' }, { status: 'merged', revision: 'merged-1' }],
          events: {
            'looked/mergeable': unmergeable,
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#2/approved': kitmanApprovedAt(after),
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#4/mergeable': landed['looked/mergeable'],
            'looked#4/approved': kitmanApprovedAt(fixed)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual([
        'looked/caughtUp/level/sync',
        'looked#3/caughtUp/level/sync'
      ])
    })
  })

  it("hands the ChangeRequest back to Build, with the agent's Question, even when it mentions a time budget", async () => {
    const asked = 'Should I go past the time budget?'

    const run = await Effect.runPromise(
      conductorOn([red('h1')], {
        input: { branch: 'main' },
        outputs: { 'ciFixed/ci-fix': scriptedFailure(unansweredQuestionReason(asked)) }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'handed_back',
      handBack: { words: expect.stringContaining(asked) }
    })
  })

  it("hands the ChangeRequest back to Build, with the agent's Question, when a fix stops on a Question nobody answers in full auto", async () => {
    const asked =
      'The branch is 100 commits behind with 10 conflicting files. Merge and resolve here, or leave it for a base sync?'

    const run = await Effect.runPromise(
      conductorOn([red('h1')], {
        input: { branch: 'main' },
        outputs: { 'ciFixed/ci-fix': scriptedFailure(unansweredQuestionReason(asked)) }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'handed_back',
      reason: 'Step "ciFixed/ci-fix" stopped on a Question nobody answers in full auto',
      handBack: { words: expect.stringContaining(asked) }
    })
  })

  describe('after a catch-up merge', () => {
    it("carries the approval to the new head when the merge was clean and left the branch's own diff as it was, and merges with no Review", async () => {
      const run = await Effect.runPromise(
        conductorOn([green(before), green(after)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'looked/caughtUp/level/sync': caughtUp({}) },
          events: {
            'looked/mergeable': unmergeable,
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#2/approved': landed['looked/approved']
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.approvals).toEqual([
        {
          changeRequestId: 'cr-1',
          head: after,
          summary: "Merging main in left the branch's own diff as it was approved.",
          carries: 'looked/caughtUp/level/sync'
        }
      ])
      expect(run.childLaunches).toEqual([])
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked/caughtUp/level/sync'])
      // It reads the ChangeRequest again only once the forge shows the head the sync pushed.
      expect(run.waits.find(wait => wait.step === 'looked/caughtUp/pushed')?.filter).toMatchObject({ head: after })
      // The carried approval is of the head the sync pushed, which is what it waits for and merges.
      expect(run.waits.find(wait => wait.step === 'looked#2/approved')?.filter).toMatchObject({ head: after })
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it('lands a green, approved ChangeRequest whose target moves twice during its land in bounded passes, re-running only checks, never the review', async () => {
      // A clean catch-up carries the approval, which the read shows; no approval Event of the new head comes.
      const approvedAt = (head: string): PipelineStatus => ({
        ...mergeableAt(head),
        approved: head
      })

      // The catch-up's pipeline runs before the checks pass again.
      const running: PipelineStatus = { ...approvedAt(after), status: 'running' }
      const pipelineEvent = event('change_request.pipeline', { changeRequestId: 'cr-1', head: after })

      const run = await Effect.runPromise(
        conductorOn(
          [approvedAt(before), approvedAt(before), running, approvedAt(after), approvedAt(after), approvedAt(fixed)],
          {
            fullAuto: true,
            input: { branch: 'main' },
            // The target moved before each of the first two merges.
            mergeResults: [{ status: 'conflict' }, { status: 'conflict' }, { status: 'merged', revision: 'merged-1' }],
            outputs: {
              'looked#2/caughtUp/level/sync': caughtUp({
                from: before,
                head: after
              }),
              'looked#5/caughtUp/level/sync': caughtUp({
                from: after,
                head: fixed
              })
            },
            events: {
              'looked#3/green/moved:1': pipelineEvent,
              'looked/approved': {
                ...kitmanApprovedAt(before),
                payload: {
                  ...kitmanApprovedAt(before).payload,
                  reviewId: 'review-9'
                }
              }
            },
            children: {
              'released/release': {
                status: 'deployed',
                reason: 'v1.4.0 deployed',
                tag: 'v1.4.0'
              }
            }
          }
        )
      )

      const result = output(run.result)

      expect(result).toMatchObject({ status: 'merged' })
      expect(run.merges.map(merge => merge.head)).toEqual([before, after, fixed])
      // Only the target moved: the change's own diff did not, so nothing reviews it again.
      expect(run.childLaunches.map(launch => launch.step)).toEqual(['released/release'])
      expect(run.agentLaunches.map(launch => launch.step)).toEqual([
        'looked#2/caughtUp/level/sync',
        'looked#5/caughtUp/level/sync'
      ])
      // Each merge and the Release name the approval that stood for the head they relied on in their body: the carried one after a
      // catch-up.
      expect(
        run.questions.filter(question => question.step.endsWith('/merge')).map(question => question.decision?.blocks)
      ).toEqual([
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([
              ['Approval', 'review-9'],
              ['Head', before]
            ])
          })
        ]),
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([
              ['Approval', 'approval-1'],
              ['Head', after]
            ])
          })
        ]),
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([
              ['Approval', 'approval-2'],
              ['Head', fixed]
            ])
          })
        ])
      ])
      expect(run.childLaunches[0]).toMatchObject({
        input: { revision: 'merged-1', review: 'approval-2' }
      })
      // It records the passes the land took: a sync and a merge per move of the target, and one while checks ran again.
      expect(result.passes).toBe(6)
    })

    it('merges a head Kitman approved before the Run with no review, though a newer forge Event hides its approval Event', async () => {
      const run = await Effect.runPromise(
        conductorOn([{ ...mergeableAt(before), approved: before }], {
          fullAuto: true,
          children: {
            'released/release': {
              status: 'deployed',
              reason: 'v1.4.0 deployed',
              tag: 'v1.4.0'
            }
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.childLaunches.map(launch => launch.step)).toEqual(['released/release'])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: before }])
    })

    it('reads again, gating nothing, while the forge still shows a head from before the push', async () => {
      const read = '2026-11-12T12:00:00.000Z'

      const run = await Effect.runPromise(
        // The stale head is not where the Runner's merge started, as after a fix it pushed earlier.
        conductorOn([green(before), { ...green(before), readAt: read }, green(after)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'looked/caughtUp/level/sync': caughtUp({ from: fixed }) },
          events: {
            'looked/mergeable': unmergeable,
            'looked/caughtUp/pushed': event('change_request.mergeable', {
              changeRequestId: 'cr-1',
              mergeable: true,
              head: after
            }),
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#3/approved': landed['looked/approved']
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      // Only an Event since the stale read ends the pause: the one that ended pushed:1 does not.
      expect(run.waits.find(wait => wait.step === 'looked#2/pushShown/pushed-again')).toMatchObject({
        filter: { head: after },
        since: read
      })
      expect(run.waits.some(wait => wait.step === 'looked#2/approved')).toBe(false)
      expect(run.waits.find(wait => wait.step === 'looked#3/approved')?.filter).toMatchObject({ head: after })
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it('stops for a person when the forge keeps showing the head from before the push', async () => {
      const run = await Effect.runPromise(
        conductorOn([green(before)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'looked/caughtUp/level/sync': caughtUp({}) },
          events: { 'looked/mergeable': unmergeable }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: `The forge still shows ${before}, not ${after} that the catch-up pushed`
      })
      expect(run.merges).toEqual([])
    })

    it('catches up and merges when the merge does not go in, as when the target moved on with no Event to say so', async () => {
      const run = await Effect.runPromise(
        conductorOn([green(before), green(before), green(after)], {
          input: { merge: true, branch: 'main' },
          mergeResults: [{ status: 'conflict' }, { status: 'merged', revision: 'merged-1' }],
          outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}) },
          events: {
            ...landed,
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#3/approved': landed['looked/approved']
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked#2/caughtUp/level/sync'])
      expect(run.merges.map(merge => merge.head)).toEqual([before, after])
    })

    it('asks again before it merges the head a catch-up pushed after a merge refused as behind', async () => {
      const run = await Effect.runPromise(
        conductorOn([green(before), green(before), green(after)], {
          input: { branch: 'main' },
          answers: { 'looked/merge': 'merge', 'looked#3/merge': 'merge' },
          mergeResults: [{ status: 'conflict' }, { status: 'merged', revision: 'merged-1' }],
          outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}) },
          events: {
            ...landed,
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#3/approved': landed['looked/approved']
          }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(names.indexOf('looked#2/caughtUp/level/sync')).toBeLessThan(names.indexOf('looked#3/merge'))
      expect(names.indexOf('looked#3/merge')).toBeLessThan(names.indexOf('looked#3/mergedOnTurn/landed/merge'))
      expect(run.merges.map(merge => merge.head)).toEqual([before, after])
    })

    it('reviews only the files whose conflicts it settled, at the new head, and approves that head on a clean review', async () => {
      const run = await Effect.runPromise(
        // The read after its review shows the approval it recorded.
        conductorOn([green(before), green(after), { ...green(after), approved: after }], {
          input: { merge: true, branch: 'main' },
          outputs: { 'looked/caughtUp/level/sync': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'] }) },
          children: { 'looked#2/filesReviewed/approved/review': reviewed([]) },
          events: { 'looked/mergeable': unmergeable, 'looked#2/mergeable': landed['looked/mergeable'] }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.childLaunches).toEqual([
        {
          step: 'looked#2/filesReviewed/approved/review',
          loop: 'review',
          input: { base: 'origin/main', deliveredBy: 'cr-1', head: after, files: ['src/a.ts'] }
        }
      ])
      expect(run.approvals).toEqual([
        expect.objectContaining({
          changeRequestId: 'cr-1',
          head: after,
          review: 'looked#2/filesReviewed/approved/review',
          carries: 'looked/caughtUp/level/sync'
        })
      ])
      // Its own approval is the one it needs, so it waits for no other.
      expect(run.waits.map(wait => wait.step)).not.toContain('looked#3/approved')
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it('reviews a migration the sync rewrote, sends findings through its fix path, and reviews again with what the fix changed', async () => {
      const migration = 'packages/db/migrations/0042_sessions/migration.sql'
      const major = reviewed([{ severity: 'major', file: 'src/saml.ts' }]).findings
      const outOfScopeFindings = major.map(finding => ({ ...finding, item: 'SAML' }))

      const run = await Effect.runPromise(
        conductorOn([green(before), green(after), green(fixed)], {
          input: { merge: true, branch: 'main' },
          outputs: {
            'looked/caughtUp/level/sync': caughtUp({ rewritten: [migration], changed: [migration] }),
            'headFixed/review-fix': { summary: 'Put the backfill back', changed: true }
          },
          children: {
            'looked#2/filesReviewed/approved/review': {
              ...reviewed([{ severity: 'blocker', file: migration }]),
              outOfScopeFindings
            },
            'looked#3/filesReviewed/approved/review': reviewed([])
          },
          events: {
            'looked/mergeable': unmergeable,
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#3/mergeable': landed['looked/mergeable']
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.agentLaunches.find(launch => launch.step === 'headFixed/review-fix')?.prompt).toContain(
        `${migration}:1 (blocker): Both sides of the conflict were dropped`
      )
      expect(
        run.childLaunches.find(child => child.step === 'looked#3/filesReviewed/approved/review')?.input
      ).toMatchObject({
        head: fixed,
        files: [migration],
        since: after,
        earlier: [expect.objectContaining({ id: `${migration}:1` })],
        outOfScopeFindings
      })
      expect(run.approvals).toEqual([
        expect.objectContaining({
          head: fixed,
          review: 'looked#3/filesReviewed/approved/review',
          carries: 'looked/caughtUp/level/sync'
        })
      ])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it('reviews a green head its catch-up pushed at once, before any mergeability Event, and merges it', async () => {
      const run = await Effect.runPromise(
        conductorOn([{ ...green(before), conflicts: true }, green(after), { ...green(after), approved: after }], {
          input: { merge: true, branch: 'main' },
          outputs: { 'looked/caughtUp/level/sync': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'] }) },
          children: { 'looked#2/filesReviewed/approved/review': reviewed([]) },
          events: { 'looked#2/mergeable': landed['looked/mergeable'] }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.childLaunches.map(launch => launch.step)).toEqual(['looked#2/filesReviewed/approved/review'])
      // No wait on mergeability comes between the push and its review.
      expect(names.filter(name => name.endsWith('/mergeable'))).toEqual(['looked#2/mergeable'])
      expect(names.indexOf('looked#2/filesReviewed/approved/review')).toBeLessThan(names.indexOf('looked#2/mergeable'))
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it('reviews both the conflicts it settled and a migration regenerated while the merge was open', async () => {
      const migration = 'packages/db/migrations/0042_sessions/migration.sql'
      const old = 'packages/db/migrations/0041_sessions/migration.sql'

      const run = await Effect.runPromise(
        conductorOn([green(before), green(after), { ...green(after), approved: after }], {
          input: { merge: true, branch: 'main' },
          outputs: {
            'looked/caughtUp/level/sync': caughtUp({
              conflicted: ['packages/db/src/schema.ts'],
              rewritten: [old, migration],
              changed: [old, migration, 'packages/db/src/schema.ts']
            })
          },
          children: { 'looked#2/filesReviewed/approved/review': reviewed([]) },
          events: { 'looked/mergeable': unmergeable, 'looked#2/mergeable': landed['looked/mergeable'] }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.childLaunches.map(child => child.input)).toEqual([
        { base: 'origin/main', deliveredBy: 'cr-1', head: after, files: ['packages/db/src/schema.ts', old, migration] }
      ])
    })

    it('waits for a person when Kitman refuses the review of the files, as when nobody approved the head it merged from', async () => {
      const run = await Effect.runPromise(
        timed(
          conductorOn([green(before), green(after)], {
            input: { merge: true, branch: 'main' },
            outputs: { 'looked/caughtUp/level/sync': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'] }) },
            children: { 'looked#2/filesReviewed/approved/review': reviewed([]) },
            approve: () => ({ approved: false, reason: `Nobody approved ${before}` }),
            events: { 'looked/mergeable': unmergeable, 'looked#2/mergeable': landed['looked/mergeable'] }
          })
        )
      )

      expect(run.waits.find(wait => wait.step === 'looked#2/approved')?.filter).toMatchObject({ head: after })
      expect(run.merges).toEqual([])
      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: `Nobody approved the head after merging main in, whose files' review passed but did not approve it: Nobody approved ${before}`
      })
    })

    it('reviews the files each catch-up settled at the head it pushed, before the next catch-up', async () => {
      const later = 'd'.repeat(40)

      const run = await Effect.runPromise(
        conductorOn([green(before), green(after), green(later)], {
          input: { merge: true, branch: 'main' },
          outputs: {
            'looked/caughtUp/level/sync': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'] }),
            'looked#2/caughtUp/level/sync': caughtUp({
              from: after,
              head: later,
              conflicted: ['src/b.ts'],
              changed: ['src/b.ts']
            })
          },
          children: {
            'looked#2/filesReviewed/approved/review': reviewed([]),
            'looked#3/filesReviewed/approved/review': reviewed([])
          },
          events: {
            'looked/mergeable': unmergeable,
            'looked#2/mergeable': unmergeable,
            'looked#3/mergeable': landed['looked/mergeable']
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.childLaunches.map(child => child.input)).toEqual([
        { base: 'origin/main', deliveredBy: 'cr-1', head: after, files: ['src/a.ts'] },
        { base: 'origin/main', deliveredBy: 'cr-1', head: later, files: ['src/b.ts'] }
      ])
      expect(run.approvals).toEqual([
        expect.objectContaining({
          head: after,
          review: 'looked#2/filesReviewed/approved/review',
          carries: 'looked/caughtUp/level/sync'
        }),
        expect.objectContaining({
          head: later,
          review: 'looked#3/filesReviewed/approved/review',
          carries: 'looked#2/caughtUp/level/sync'
        })
      ])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: later }])
    })

    /** The files a catch-up merge settled still block after two head-fix rounds; `approved` is the last approved head. */
    const stillBlocking = (approved: string | undefined) => {
      const blocked = reviewed([{ severity: 'major', file: 'src/a.ts' }])
      const at = (head: string) => ({ ...green(head), ...(approved === undefined ? undefined : { approved }) })

      return Effect.runPromise(
        conductorOn([at(before), at(after), at(fixed)], {
          input: { merge: true, branch: 'main' },
          fullAuto: true,
          outputs: {
            'looked/caughtUp/level/sync': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'] }),
            'headFixed/review-fix': { summary: 'Tried', changed: false },
            'headFixed#2/review-fix': { summary: 'Tried again', changed: false }
          },
          children: {
            'looked#2/filesReviewed/approved/review': blocked,
            'looked#3/filesReviewed/approved/review': blocked,
            'looked#4/filesReviewed/approved/review': blocked
          },
          events: {
            'looked/mergeable': unmergeable,
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#4/mergeable': landed['looked/mergeable']
          }
        })
      )
    }

    it('hands the ChangeRequest back to Build when the review of the files it changed still blocks after two head-fix rounds', async () => {
      const run = await stillBlocking(before)

      expect(output(run.result)).toMatchObject({
        status: 'handed_back',
        reason: "The review of the catch-up merge's files still finds src/a.ts:1 after 2 head-fix rounds",
        fixRounds: 2,
        // Build's first review reviews the fix of what the last review read.
        handBack: {
          changeRequestId: 'cr-1',
          words: expect.stringContaining('src/a.ts:1 (major)'),
          reviewed: fixed,
          earlier: [{ id: 'src/a.ts:1' }]
        }
      })
      expect(run.steps.map(step => step.name)).toContain('roundAllowed#3/rounds')
      // Each review after a fix follows the findings up and reviews the fix since the head the last one read.
      expect(
        run.childLaunches.find(launch => launch.step === 'looked#3/filesReviewed/approved/review')?.input
      ).toMatchObject({
        earlier: [{ id: 'src/a.ts:1' }],
        reviewed: after
      })
      expect(run.approvals).toEqual([])
      expect(run.merges).toEqual([])
    })

    it('hands back only the findings of the files a merge changed when nobody approved the head it merged from', async () => {
      // Build's first review must read the whole change, as nobody read the rest of it.
      for (const approved of [undefined, fixed]) {
        const { handBack } = output((await stillBlocking(approved)).result)

        expect(handBack).toMatchObject({ words: expect.stringContaining('src/a.ts:1 (major)') })
        expect(handBack).not.toHaveProperty('reviewed')
        expect(handBack).not.toHaveProperty('earlier')
      }
    })

    it("never carries the approval when the merge changed the branch's own diff elsewhere, and says so when nobody approves", async () => {
      const run = await Effect.runPromise(
        timed(
          conductorOn([green(before), green(after)], {
            input: { merge: true, branch: 'main' },
            outputs: { 'looked/caughtUp/level/sync': caughtUp({ changed: ['src/b.ts'] }) },
            events: { 'looked/mergeable': unmergeable, 'looked#2/mergeable': landed['looked/mergeable'] }
          })
        )
      )

      expect(run.approvals).toEqual([])
      expect(run.childLaunches).toEqual([])
      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: "Nobody approved the head after merging main in changed it: the branch's own diff changed in src/b.ts"
      })
    })

    it('reviews the head a merge that changed its diff pushed while that head’s pipeline still runs, in full auto', async () => {
      const running: PipelineStatus = { head: after, status: 'running', source: 'forge', jobs: [] }

      const run = await Effect.runPromise(
        conductorOn([green(before), running, { ...green(after), approved: after }], {
          fullAuto: true,
          input: { merge: true, branch: 'main' },
          outputs: { 'looked/caughtUp/level/sync': caughtUp({ changed: ['src/b.ts'] }) },
          children: {
            'looked#2/headReviewed/approved/review': reviewed([]),
            'released/release': { status: 'deployed', reason: 'deployed' }
          },
          events: {
            'looked/mergeable': unmergeable,
            'looked#2/green/moved:1': event('change_request.pipeline', { changeRequestId: 'cr-1', head: after }),
            'looked#3/mergeable': landed['looked/mergeable']
          }
        })
      )

      const order = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(order.indexOf('looked#2/headReviewed/approved/review')).toBeLessThan(
        order.indexOf('looked#2/green/moved:1')
      )
      expect(run.approvals).toEqual([
        expect.objectContaining({ head: after, review: 'looked#2/headReviewed/approved/review' })
      ])
      // Its own approval of the head is the one it needs, so it neither waits for another nor reviews again.
      expect(run.waits.map(wait => wait.step)).not.toContain('looked#3/approved')
      expect(run.childLaunches.map(launch => launch.step)).toEqual([
        'looked#2/headReviewed/approved/review',
        'released/release'
      ])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it('runs the pipeline on the Runner at the head a merge that changed its diff pushed before it asks whether to review it', async () => {
      const run = await Effect.runPromise(
        timed(
          conductorOn([green(before), onRunner(after), { ...green(after), source: 'reported' }], {
            input: { merge: true, branch: 'main' },
            outputs: { 'looked/caughtUp/level/sync': caughtUp({ changed: ['src/b.ts'] }) },
            events: {
              'looked/mergeable': unmergeable,
              'looked#3/mergeable': landed['looked/mergeable'],
              'looked#3/approval': approvedAt(after)
            }
          })
        )
      )

      const order = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(order.indexOf('looked#2/green/runner:1')).toBeGreaterThan(order.indexOf('looked/caughtUp/level/sync'))
      expect(order.indexOf('looked#2/green/runner:1')).toBeLessThan(
        order.indexOf('looked#3/headReviewed/approved/unapproved')
      )
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it('reviews the head again when its own approval was taken back before its pipeline passed, in full auto', async () => {
      const running: PipelineStatus = { head: after, status: 'running', source: 'forge', jobs: [] }

      const run = await Effect.runPromise(
        conductorOn([green(before), running, green(after)], {
          fullAuto: true,
          input: { merge: true, branch: 'main' },
          outputs: { 'looked/caughtUp/level/sync': caughtUp({ changed: ['src/b.ts'] }) },
          children: {
            'looked#2/headReviewed/approved/review': reviewed([]),
            'looked#3/headReviewed/approved/review': reviewed([]),
            'released/release': { status: 'deployed', reason: 'deployed' }
          },
          events: {
            'looked/mergeable': unmergeable,
            'looked#2/green/moved:1': event('change_request.pipeline', { changeRequestId: 'cr-1', head: after }),
            'looked#3/mergeable': landed['looked/mergeable']
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      // The read after its review shows no approval of the head, as a request for changes leaves it.
      expect(run.waits.map(wait => wait.step)).toContain('looked#3/approved')
      expect(run.childLaunches.map(launch => launch.step)).toEqual([
        'looked#2/headReviewed/approved/review',
        'looked#3/headReviewed/approved/review',
        'released/release'
      ])
      expect(run.approvals.map(approval => approval.review)).toEqual([
        'looked#2/headReviewed/approved/review',
        'looked#3/headReviewed/approved/review'
      ])
    })

    it('waits for an approval when Kitman refuses to carry one, and says why', async () => {
      const run = await Effect.runPromise(
        timed(
          conductorOn([green(before), green(after)], {
            input: { merge: true, branch: 'main' },
            outputs: { 'looked/caughtUp/level/sync': caughtUp({}) },
            approve: () => ({ approved: false, reason: `Nobody approved ${before}` }),
            events: { 'looked/mergeable': unmergeable, 'looked#2/mergeable': landed['looked/mergeable'] }
          })
        )
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: `Nobody approved the head after the approval was not carried: Nobody approved ${before}`
      })
    })
  })

  describe('its rounds', () => {
    it('runs one ci-fix round, then hands the ChangeRequest back to Build in full auto with what still fails', async () => {
      const run = await Effect.runPromise(
        conductorOn([red(before), red(fixed)], {
          fullAuto: true,
          // Kitman puts the Run on the ChangeRequest's branch, so its own branch is not the target.
          input: { taskId: 'task-1', branch: 'fix/cache-key' },
          context: {
            continuing: {
              changeRequestId: 'cr-1',
              number: '7',
              url: 'https://gitlab.com/acme/platform/-/merge_requests/7',
              branch: 'fix/cache-key',
              targetBranch: 'main'
            }
          },
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Tried' } }
        })
      )

      // Build gets the Task back, and the ChangeRequest's target to merge into, not its branch.
      expect(output(run.result)).toEqual({
        status: 'handed_back',
        reason: `The pipeline at ${fixed} still fails after 1 ci-fix rounds`,
        fixRounds: 1,
        replies: 0,
        passes: 2,
        releaseWhen: mergeTrigger,
        unsettled: [`The pipeline at ${fixed} still fails after 1 ci-fix rounds`],
        handBack: {
          changeRequestId: 'cr-1',
          words: expect.stringContaining('FAIL a.test.ts'),
          taskId: 'task-1',
          branch: 'main'
        }
      })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['ciFixed/ci-fix'])
      expect(run.steps.find(step => step.name === 'roundAllowed#2/rounds')).toMatchObject({ kind: 'ask' })
      // The offer starts Build on the ChangeRequest with what is still open.
      expect(conductor.offers).toContainEqual({
        id: 'build',
        title: 'Hand back to Build',
        loop: 'build',
        from: 'handBack'
      })
    })

    it('hands back by default in a gated Team too, and runs another round only when a person says so', async () => {
      const gated = await Effect.runPromise(
        timed(
          conductorOn([red(before), red(fixed)], {
            outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Tried' } }
          })
        )
      )

      expect(output(gated.result)).toMatchObject({ status: 'handed_back' })

      const another = await Effect.runPromise(
        conductorOn([red(before), red(fixed), green(after)], {
          input: { merge: true },
          answers: { 'roundAllowed#2/rounds': 'one_more_round' },
          outputs: {
            'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Tried' },
            'ciFixed#2/ci-fix': { verdict: 'fixed', summary: 'Fixed' }
          },
          events: { 'looked#3/mergeable': landed['looked/mergeable'], 'looked#3/approved': kitmanApprovedAt(after) }
        })
      )

      expect(output(another.result)).toMatchObject({ status: 'merged', fixRounds: 2 })
    })

    it('runs the pipeline on the head its last ci-fix pushed while the forge still shows the one before, and merges it green without handing back', async () => {
      const failed: PipelineStatus = {
        head: before,
        status: 'failed',
        source: 'reported',
        jobs: [{ name: 'platform-quality', status: 'failed', logTail: 'lint: unused import' }],
        runnerChecks: ['platform-quality']
      }

      const run = await Effect.runPromise(
        conductorOn([failed, failed, { ...green(fixed), source: 'reported', runnerChecks: ['platform-quality'] }], {
          fullAuto: true,
          input: { merge: true },
          answers: { 'released/ship': 'not_now' },
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Removed the unused imports' } },
          verifications: {
            'looked/failureRechecked/failing-again': failsAgainAt(before),
            'looked#2/pushSeen/pipeline-fix': { revision: fixed, tree: fixed, passed: true, checks: [] }
          },
          events: {
            'looked#3/pushShown/pushed-again': event('change_request.mergeable', {
              changeRequestId: 'cr-1',
              head: fixed
            }),
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#3/approved': kitmanApprovedAt(fixed)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.steps.some(step => step.name.endsWith('/rounds'))).toBe(false)
      // The pipeline runs at the Run's own head, which is what the fix pushed, not at the head the forge showed.
      expect(run.verifyLaunches.find(launch => launch.step === 'looked#2/pushSeen/pipeline-fix')).toEqual({
        step: 'looked#2/pushSeen/pipeline-fix',
        checks: ['platform-quality']
      })
      expect(run.reports.map(report => report.verification)).toEqual(['looked#2/pushSeen/pipeline-fix'])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it("waits for the forge's pipeline on a ci-fix's push before judging the round limit, and merges the green head", async () => {
      const read = '2026-11-13T09:00:00.000Z'

      const run = await Effect.runPromise(
        conductorOn([red(before), { ...red(before), readAt: read }, green(fixed)], {
          input: { merge: true },
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Removed the unused imports' } },
          events: {
            'looked#2/pushSeen/fix-pushed': event('change_request.pipeline', {
              changeRequestId: 'cr-1',
              head: fixed,
              status: 'running'
            }),
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#3/approved': kitmanApprovedAt(fixed)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.waits.find(wait => wait.step === 'looked#2/pushSeen/fix-pushed')).toMatchObject({
        event: 'change_request.pipeline',
        since: read
      })
      expect(run.steps.some(step => step.name.endsWith('/rounds'))).toBe(false)
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it("keeps waiting for the forge's pipeline on a ci-fix's push when the forge still shows the head before it after the Event", async () => {
      const read = '2026-11-13T09:00:00.000Z'
      const stale = { ...red(before), readAt: read }

      const run = await Effect.runPromise(
        conductorOn([red(before), stale, stale, green(fixed)], {
          fullAuto: true,
          input: { merge: true },
          answers: { 'released/ship': 'not_now' },
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Removed the unused imports' } },
          events: {
            'looked#2/pushSeen/fix-pushed': event('change_request.pipeline', {
              changeRequestId: 'cr-1',
              head: fixed,
              status: 'success'
            }),
            'looked#4/mergeable': landed['looked/mergeable'],
            'looked#4/approved': kitmanApprovedAt(fixed)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.steps.some(step => step.name.endsWith('/rounds'))).toBe(false)
      expect(run.waits.find(wait => wait.step === 'looked#3/pushShown/pushed-again')).toMatchObject({
        filter: { head: fixed }
      })
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it('looks again rather than judging the head before a ci-fix when no pipeline on its push comes in time', async () => {
      const read = '2026-11-13T09:00:00.000Z'
      const stale = { ...red(before), readAt: read }

      const run = await Effect.runPromise(
        conductorOn([red(before), stale, stale, green(fixed)], {
          fullAuto: true,
          input: { merge: true },
          answers: { 'released/ship': 'not_now' },
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Removed the unused imports' } },
          events: {
            'looked#4/mergeable': landed['looked/mergeable'],
            'looked#4/approved': kitmanApprovedAt(fixed)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.steps.some(step => step.name.endsWith('/rounds'))).toBe(false)
      expect(run.waits.map(wait => wait.step).filter(step => step.endsWith('/fix-pushed'))).toEqual([
        'looked#2/pushSeen/fix-pushed',
        'looked#3/pushSeen/fix-pushed'
      ])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it('stops as needs you rather than judging the head before a ci-fix when three looks find no pipeline on its push', async () => {
      const run = await Effect.runPromise(
        conductorOn([red(before), { ...red(before), readAt: '2026-11-13T09:00:00.000Z' }], {
          fullAuto: true,
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Removed the unused imports' } }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: `The fix from ${before} left a change, but the forge showed no pipeline on a new head after three looks`,
        fixRounds: 1
      })
      expect(run.waits.map(wait => wait.step).filter(step => step.endsWith('/fix-pushed'))).toEqual([
        'looked#2/pushSeen/fix-pushed',
        'looked#3/pushSeen/fix-pushed',
        'looked#4/pushSeen/fix-pushed'
      ])
      expect(run.steps.some(step => step.name.endsWith('/rounds'))).toBe(false)
    })

    it("keeps looking at the head a ci-fix pushed while the forge still shows the one before after its pipeline's Event, never judging the old head", async () => {
      const read = '2026-11-13T09:00:00.000Z'
      const stale = { ...red(before), readAt: read }

      const run = await Effect.runPromise(
        conductorOn([red(before), stale], {
          fullAuto: true,
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Removed the unused imports' } },
          events: {
            'looked#2/pushSeen/fix-pushed': event('change_request.pipeline', {
              changeRequestId: 'cr-1',
              head: fixed,
              status: 'success'
            })
          }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: `The forge still shows ${before}, not ${fixed} that the fix pushed`,
        fixRounds: 1
      })
      expect(run.steps.some(step => step.name.endsWith('/rounds'))).toBe(false)
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['ciFixed/ci-fix'])
    })

    it('counts a head-fix that left nothing to push without waiting on the forge, and asks at the limit', async () => {
      const blocked = reviewed([{ severity: 'blocker', file: 'src/a.ts' }])

      const run = await Effect.runPromise(
        conductorOn([green(before)], {
          fullAuto: true,
          input: { merge: true },
          outputs: {
            'headFixed/head-fix': { summary: 'Rebutted it', changed: false },
            'headFixed#2/head-fix': { summary: 'Rebutted it again', changed: false }
          },
          events: {
            'looked/mergeable': landed['looked/mergeable'],
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#3/mergeable': landed['looked/mergeable']
          },
          children: {
            'looked/headReviewed/approved/review': blocked,
            'looked#2/headReviewed/approved/review': blocked,
            'looked#3/headReviewed/approved/review': blocked
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'handed_back', fixRounds: 2 })
      expect(run.waits.some(wait => wait.step.endsWith('/fix-pushed'))).toBe(false)
      expect(run.steps.find(step => step.name === 'roundAllowed#3/rounds')).toMatchObject({ kind: 'ask' })
    })

    it('counts a ci-fix round that pushed nothing, and asks at the limit about the head that still fails', async () => {
      const failed: PipelineStatus = {
        head: before,
        status: 'failed',
        source: 'reported',
        jobs: [{ name: 'platform-quality', status: 'failed' }],
        runnerChecks: ['platform-quality']
      }

      const run = await Effect.runPromise(
        conductorOn([failed], {
          fullAuto: true,
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Tried' } },
          verifications: {
            'looked/failureRechecked/failing-again': failsAgainAt(before),
            'looked#2/pushSeen/pipeline-fix': { revision: before, tree: before, passed: false, checks: [] }
          }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'handed_back',
        reason: `The pipeline at ${before} still fails after 1 ci-fix rounds`,
        fixRounds: 1
      })
      expect(run.steps.find(step => step.name === 'roundAllowed#2/rounds')).toMatchObject({ kind: 'ask' })
    })

    it('reads the head its last head-fix pushed before reviewing again, and merges it once the review passes', async () => {
      const blocked = reviewed([{ severity: 'blocker', file: 'src/a.ts' }])
      const read = '2026-11-13T09:00:00.000Z'

      const run = await Effect.runPromise(
        conductorOn([green(before), { ...green(before), readAt: read }, green(fixed)], {
          fullAuto: true,
          input: { merge: true },
          answers: { 'released/ship': 'not_now' },
          outputs: { 'headFixed/head-fix': { summary: 'Fixed it', changed: true } },
          events: {
            'looked/mergeable': landed['looked/mergeable'],
            'looked#2/pushSeen/fix-pushed': event('change_request.pipeline', {
              changeRequestId: 'cr-1',
              head: fixed,
              status: 'success'
            }),
            'looked#3/mergeable': landed['looked/mergeable']
          },
          children: {
            'looked/headReviewed/approved/review': blocked,
            'looked#3/headReviewed/approved/review': reviewed([])
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.childLaunches.map(launch => launch.step)).toEqual([
        'looked/headReviewed/approved/review',
        'looked#3/headReviewed/approved/review'
      ])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it('runs two head-fix rounds, then hands the ChangeRequest back to Build in full auto', async () => {
      const blocked = reviewed([{ severity: 'blocker', file: 'src/a.ts' }])
      const major = reviewed([{ severity: 'major', file: 'src/saml.ts' }]).findings

      const apart = {
        ...blocked,
        outOfScopeFindings: major.map(finding => ({ ...finding, item: 'SAML' }))
      }

      const later = 'd'.repeat(40)
      const scope = { met: false, unmet: ['Users can pick a locale'] }

      const run = await Effect.runPromise(
        conductorOn([green(before), green(fixed), green(later)], {
          fullAuto: true,
          outputs: {
            'headFixed/head-fix': { summary: 'Tried', changed: true },
            'headFixed#2/head-fix': { summary: 'Tried again', changed: true }
          },
          events: {
            'looked/mergeable': landed['looked/mergeable'],
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#3/mergeable': landed['looked/mergeable']
          },
          children: {
            'looked/headReviewed/approved/review': { ...apart, scope },
            'looked#2/headReviewed/approved/review': { ...blocked, scope },
            'looked#3/headReviewed/approved/review': { ...apart, scope }
          }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'handed_back',
        reason: `The review of ${later} still finds src/a.ts:1 after 2 head-fix rounds`,
        fixRounds: 2,
        handBack: {
          words: expect.stringMatching(/src\/a\.ts:1 \(blocker\)[^]*- Not done: Users can pick a locale/),
          reviewed: later,
          earlier: [{ id: 'src/a.ts:1' }],
          outOfScopeFindings: [{ id: 'src/saml.ts:1', item: 'SAML' }],
          scope
        }
      })
      expect(run.childLaunches.map(launch => launch.input)).toMatchObject([
        { head: before },
        { scope, outOfScopeFindings: apart.outOfScopeFindings },
        { scope }
      ])
      expect(run.childLaunches[0]?.input).not.toHaveProperty('outOfScopeFindings')
      expect(run.childLaunches[2]?.input).not.toHaveProperty('outOfScopeFindings')
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['headFixed/head-fix', 'headFixed#2/head-fix'])
      expect(run.merges).toEqual([])
    })
    it('shows each head-fix round it took, and the hand-back it ended in, on the Run', async () => {
      const blocked = reviewed([{ severity: 'blocker', file: 'src/a.ts' }])
      const later = 'd'.repeat(40)

      const run = await Effect.runPromise(
        conductorOn([green(before), green(fixed), green(later)], {
          fullAuto: true,
          outputs: {
            'headFixed/head-fix': { summary: 'Tried', changed: true },
            'headFixed#2/head-fix': { summary: 'Tried again', changed: true }
          },
          events: {
            'looked/mergeable': landed['looked/mergeable'],
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#3/mergeable': landed['looked/mergeable']
          },
          children: {
            'looked/headReviewed/approved/review': blocked,
            'looked#2/headReviewed/approved/review': blocked,
            'looked#3/headReviewed/approved/review': blocked
          }
        })
      )

      const visitsOf = (step: string) => run.visits.filter(visit => visit.step === step)

      expect(output(run.result)).toMatchObject({ status: 'handed_back', fixRounds: 2 })
      expect(visitsOf('headFixed').map(visit => visit.name)).toEqual(['headFixed', 'headFixed#2'])
      expect(visitsOf('roundAllowed').map(visit => [visit.name, visit.payload, visit.outcome])).toEqual([
        ['roundAllowed', expect.objectContaining({ kind: 'head-fix', taken: 0, limit: 2 }), 'RoundTaken'],
        ['roundAllowed#2', expect.objectContaining({ kind: 'head-fix', taken: 1, limit: 2 }), 'RoundTaken'],
        ['roundAllowed#3', expect.objectContaining({ kind: 'head-fix', taken: 2, limit: 2 }), 'RoundsSpent']
      ])
      expect(visitsOf('handedBack')).toMatchObject([
        {
          name: 'handedBack',
          payload: { reason: `The review of ${later} still finds src/a.ts:1 after 2 head-fix rounds` }
        }
      ])
      expect(visitsOf('ciFixed')).toEqual([])
    })
  })

  describe('in a fork that replaces `ciFixed` with a Layer', () => {
    const careful = agent('implementer')

    const fork = defineLoop({
      ...conductor,
      provide: ciFixed.layer(({ pipeline }) =>
        careful('careful-fix', { prompt: `Fix ${pipeline.head} with care.`, output: ciFixed.successSchema })
      )
    })

    it("runs the fork's fix in the ci-fix's place, and keeps its rounds, review and merge", async () => {
      const run = await Effect.runPromise(
        conductorOn([red(before), green(fixed)], {
          loop: fork,
          fullAuto: true,
          input: { merge: true, releaseTrigger: 'manual' },
          context: { releaseTrigger: { trigger: 'manual', layer: 'workspace' } },
          outputs: { 'ciFixed/careful-fix': { verdict: 'fixed', summary: 'Fixed with care' } },
          events: { 'looked#2/mergeable': landed['looked/mergeable'] },
          children: { 'looked#2/headReviewed/approved/review': reviewed([]) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.agentLaunches.map(launch => [launch.step, launch.prompt])).toEqual([
        ['ciFixed/careful-fix', `Fix ${before} with care.`]
      ])
      expect(run.visits.filter(visit => visit.step === 'ciFixed')).toMatchObject([
        { name: 'ciFixed', result: { verdict: 'fixed', summary: 'Fixed with care' } }
      ])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })
  })

  describe('a head review', () => {
    it('reviews only what changed since the last approved head, and approves the head on a pass', async () => {
      const run = await Effect.runPromise(
        conductorOn([{ ...green(fixed), approved: before }], {
          fullAuto: true,
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          children: {
            // The review found a blocker in code that was approved before, which does not block.
            'looked/headReviewed/approved/review': {
              ...reviewed([]),
              approvedFindings: reviewed([{ severity: 'blocker', file: 'src/old.ts' }]).findings
            },
            'released/release': { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' }
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      expect(run.childLaunches[0]).toEqual({
        step: 'looked/headReviewed/approved/review',
        loop: 'review',
        input: { base: 'origin/HEAD', deliveredBy: 'cr-1', head: fixed, approved: before }
      })
      expect(run.approvals).toEqual([
        expect.objectContaining({
          head: fixed,
          review: 'looked/headReviewed/approved/review',
          summary: `A review of what changed between ${before}, the last approved head, and ${fixed} passed with nothing blocking.`
        })
      ])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it('fixes only the blocking findings about what changed, and reviews the fix against the same approved head', async () => {
      const findings = reviewed([{ severity: 'major', file: 'src/new.ts' }])
      const later = 'd'.repeat(40)

      const run = await Effect.runPromise(
        conductorOn(
          [
            { ...green(fixed), approved: before },
            { ...green(later), approved: before }
          ],
          {
            fullAuto: true,
            outputs: { 'headFixed/head-fix': { summary: 'Fixed src/new.ts', changed: true } },
            events: {
              'looked/mergeable': landed['looked/mergeable'],
              'looked#2/mergeable': landed['looked/mergeable']
            },
            children: {
              'looked/headReviewed/approved/review': findings,
              'looked#2/headReviewed/approved/review': reviewed([]),
              'released/release': { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' }
            }
          }
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.agentLaunches[0]?.prompt).toContain(`A review of what changed between ${before} and ${fixed}`)
      expect(run.childLaunches[1]).toMatchObject({
        step: 'looked#2/headReviewed/approved/review',
        input: { head: later, approved: before, earlier: findings.findings }
      })
    })
  })

  describe('a failure the target branch shares', () => {
    const failedOnRunner = (head: string): PipelineStatus => ({
      head,
      status: 'failed',
      source: 'reported',
      jobs: [{ name: 'platform-quality', status: 'failed', logTail: 'FAIL a.test.ts > parses' }],
      runnerChecks: ['platform-quality']
    })

    const atTarget = (status: 'passed' | 'failed') => ({
      revision: 'e'.repeat(40),
      tree: 'tree-target',
      passed: status === 'passed',
      unchanged: true,
      checks: [
        {
          name: 'platform-quality',
          command: 'scripts/check.sh',
          status,
          preExisting: false,
          durationMs: 1,
          evidenceId: 'evidence-target'
        }
      ]
    })

    const otherMerged = event('change_request.closed', { changeRequestId: 'cr-2', merged: true })

    it('checks the target before a ci-fix, waits for the target to change instead of fixing, and records why', async () => {
      const run = await Effect.runPromise(
        conductorOn([failedOnRunner(before), failedOnRunner(before), green(after)], {
          input: { merge: true, branch: 'main' },
          verifications: {
            'looked/targetChecked/target-check': atTarget('failed'),
            'looked/waitedOut/redTargetRaised/redTargetTraced/belowChecked/below': atTarget('failed')
          },
          outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}) },
          events: {
            'looked/waitedOut/target-moved': otherMerged,
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#3/approved': kitmanApprovedAt(after)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      expect(run.steps.find(step => step.name === 'looked/targetChecked/target-check')).toMatchObject({
        kind: 'verify',
        status: 'succeeded'
      })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked#2/caughtUp/level/sync'])
      expect(run.notes).toEqual([
        expect.stringMatching(
          /: main fails platform-quality at its own head too, so no fix here can mend it\. platform-quality fails at [0-9a-f]{40}; Kitman could not run it below that to find the commit that turned main red\. Raised as KIT-1\.$/u
        )
      ])
      // Only a merge into this target wakes it.
      expect(run.waits.find(wait => wait.step === 'looked/waitedOut/target-moved')).toMatchObject({
        event: 'change_request.closed',
        filter: { merged: true, targetBranch: 'main' }
      })
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it('runs the check again at a target whose head no read names, after the same waits, and merges it in once it passes', async () => {
      const run = await Effect.runPromise(
        conductorOn([...Array.from({ length: 7 }, () => failedOnRunner(before)), green(after)], {
          input: { merge: true, branch: 'main' },
          verifications: {
            'looked/targetChecked/target-check': atTarget('failed'),
            'looked/waitedOut/targetReread/targetChecked/target-check': atTarget('failed'),
            'looked/waitedOut/targetReread#2/targetChecked/target-check': atTarget('failed'),
            'looked/waitedOut/targetReread#4/targetChecked/target-check': atTarget('failed'),
            'looked#2/targetChecked/target-check': atTarget('passed')
          },
          outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}) },
          events: { 'looked#3/mergeable': landed['looked/mergeable'], 'looked#3/approved': kitmanApprovedAt(after) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      expect(run.waits.find(wait => wait.step === 'looked/waitedOut/target-moved')?.timeoutMillis).toBe(10 * 60_000)
      expect(run.verifyLaunches.map(launch => launch.step)).toEqual([
        'looked/targetChecked/target-check',
        'looked/failureRechecked/failing-again',
        'looked/waitedOut/redTargetRaised/redTargetTraced/belowChecked/below',
        'looked/waitedOut/targetReread/targetChecked/target-check',
        'looked/waitedOut/targetReread#2/targetChecked/target-check',
        'looked/waitedOut/targetReread#4/targetChecked/target-check',
        'looked#2/targetChecked/target-check'
      ])
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked#2/caughtUp/level/sync'])
    })

    it("fixes the branch's own failure when the target passes the check, saying so to the implementer", async () => {
      const run = await Effect.runPromise(
        conductorOn([failedOnRunner(before), { ...green(fixed), source: 'reported' }], {
          input: { merge: true, branch: 'main' },
          verifications: {
            'looked/targetChecked/target-check': atTarget('passed'),
            'looked/failureRechecked/failing-again': failsAgainAt(before)
          },
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed it' } },
          events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': kitmanApprovedAt(fixed) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.agentLaunches[0]?.prompt).toContain(
        'Kitman ran platform-quality at the head of `origin/main` and they passed there'
      )
      expect(run.agentLaunches[0]?.prompt).not.toContain('answer pre_existing')
      expect(run.agentLaunches[0]?.prompt).toContain('failed again, so this is no flake')
      expect(run.agentLaunches[0]?.prompt).not.toContain('Run each failing job once more')

      const steps = run.steps.map(step => step.name)

      expect(run.notes).toContain(`Conductor's ci-fix at ${before} fixes platform-quality (a.test.ts > parses)`)
      expect(steps.indexOf('ciFixAimed/ci-fix-target')).toBeGreaterThan(
        steps.indexOf('looked/failureRechecked/failing-again')
      )
      expect(steps.indexOf('ciFixAimed/ci-fix-target')).toBeLessThan(steps.indexOf('ciFixed/ci-fix'))
    })

    it('waits rather than stopping when a ci-fix finds a failure the forge runs is pre-existing', async () => {
      const run = await Effect.runPromise(
        conductorOn([red(before)], {
          input: { branch: 'main' },
          outputs: {
            'ciFixed/ci-fix': { verdict: 'pre_existing', summary: 'also red on main' },
            'looked#3/caughtUp/level/sync': { status: 'conflict', files: ['a.ts'], reason: 'Both sides rewrote parse' }
          },
          events: { 'looked#2/waitedOut/target-moved': otherMerged }
        })
      )

      // It fixes nothing more while it waits, and merges the target in once something lands there.
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['ciFixed/ci-fix', 'looked#3/caughtUp/level/sync'])
      expect(run.notes).toContainEqual(
        expect.stringContaining('the failure is pre-existing on the target branch: also red on main')
      )
      expect(output(run.result)).toMatchObject({
        status: 'handed_back',
        reason: 'Merging main in conflicts on a.ts: Both sides rewrote parse',
        fixRounds: 0
      })
    })

    it('hands back an infrastructure failure, saying why, instead of rerunning a job the Runner cannot run', async () => {
      const run = await Effect.runPromise(
        conductorOn([red(before)], {
          input: { branch: 'main' },
          outputs: {
            'ciFixed/ci-fix': {
              verdict: 'infrastructure',
              summary: "The Runner's Docker removed the job's containers before its tests"
            }
          }
        })
      )

      expect(run.agentLaunches[0]?.prompt).toContain('answer infrastructure')
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['ciFixed/ci-fix'])
      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason:
          "The Runner kept the failing job from judging the code, an infrastructure failure: The Runner's Docker removed the job's containers before its tests",
        fixRounds: 0
      })
    })

    /** What gitlab-ci-local prints when the Runner's Docker removes the job's container before its script. */
    const removedLog = 'Error response from daemon: No such container: 4f1c\n FAIL  platform-quality'

    const removedOnRunner = (head: string): PipelineStatus => ({
      ...failedOnRunner(head),
      jobs: [{ name: 'platform-quality', status: 'failed', logTail: removedLog }]
    })

    const stoppedByRunner = {
      stopped: ['platform-quality'],
      summary: "The Runner's Docker removed the job's containers before its tests"
    }

    const infrastructureReason = `The Runner kept the failing job from judging the code, an infrastructure failure: ${stoppedByRunner.summary}`

    it('stops for a person when the Runner stopped the check, rather than calling the target red', async () => {
      const run = await Effect.runPromise(
        conductorOn([removedOnRunner(before)], {
          input: { merge: true, branch: 'main' },
          verifications: { 'looked/targetChecked/target-check': atTarget('failed') },
          outputs: { 'looked/runnerStopped/runner-stopped': stoppedByRunner }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'needs_you', reason: infrastructureReason, fixRounds: 0 })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked/runnerStopped/runner-stopped'])
      expect(run.agentLaunches[0]?.prompt).toContain('No such container: 4f1c')
      expect(run.verifyLaunches).toEqual([])
      expect(run.followUps).toEqual([])
      expect(run.notes).toEqual([])
    })

    it('names the infrastructure failure once the ci-fix round is spent, rather than handing back to Build', async () => {
      const run = await Effect.runPromise(
        conductorOn([red(before), removedOnRunner(fixed)], {
          input: { merge: true, branch: 'main' },
          outputs: {
            'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed it' },
            'looked#2/runnerStopped/runner-stopped': stoppedByRunner
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'needs_you', reason: infrastructureReason, fixRounds: 1 })
      expect(run.questions).toEqual([])
    })

    it('goes on as before when the check failed on its own account', async () => {
      const run = await Effect.runPromise(
        conductorOn([removedOnRunner(before), { ...green(fixed), source: 'reported' }], {
          input: { merge: true, branch: 'main' },
          verifications: {
            'looked/targetChecked/target-check': atTarget('passed'),
            'looked/failureRechecked/failing-again': failsAgainAt(before)
          },
          outputs: {
            'looked/runnerStopped/runner-stopped': { stopped: [], summary: 'Type check failed' },
            'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed it' }
          },
          events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': kitmanApprovedAt(fixed) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
    })

    it('fixes the failure one check shows when the Runner stopped only the other', async () => {
      const run = await Effect.runPromise(
        conductorOn(
          [
            {
              ...removedOnRunner(before),
              jobs: [
                { name: 'platform-quality', status: 'failed', logTail: removedLog },
                { name: 'test', status: 'failed', logTail: 'FAIL a.test.ts > parses' }
              ],
              runnerChecks: ['platform-quality', 'test']
            },
            { ...green(fixed), source: 'reported' }
          ],
          {
            input: { merge: true, branch: 'main' },
            verifications: {
              'looked/targetChecked/target-check': atTarget('passed'),
              'looked/failureRechecked/failing-again': failsAgainAt(before, 'test')
            },
            outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed it' } },
            events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': kitmanApprovedAt(fixed) }
          }
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.agentLaunches[0]?.step).toBe('ciFixed/ci-fix')
      expect(run.agentLaunches[0]?.prompt).toContain('If the Runner stopped only some, leave those')
    })

    /** The same result with each failure the Runner's, naming no test. */
    const stoppedOnRunner = (result: VerifyResult): VerifyResult => ({
      ...result,
      checks: result.checks.map(check =>
        check.status === 'failed' ? { ...check, failedTests: [], outputTail: removedLog } : check
      )
    })

    it('does not call the target red when the Runner stopped the check there', async () => {
      const run = await Effect.runPromise(
        conductorOn([failedOnRunner(before), { ...green(fixed), source: 'reported' }], {
          input: { merge: true, branch: 'main' },
          verifications: {
            'looked/targetChecked/target-check': stoppedOnRunner(atTarget('failed')),
            'looked/failureRechecked/failing-again': failsAgainAt(before)
          },
          outputs: {
            'looked/targetChecked/runnerStopped/runner-stopped': stoppedByRunner,
            'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed it' }
          },
          events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': kitmanApprovedAt(fixed) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.followUps).toEqual([])

      const prompt = run.agentLaunches.find(launch => launch.step === 'ciFixed/ci-fix')?.prompt

      expect(prompt).toContain(
        `The Runner itself stopped platform-quality at the head of \`origin/main\` (${stoppedByRunner.summary})`
      )
      expect(prompt).not.toContain('Run platform-quality on the target branch')
      expect(prompt).not.toContain('answer pre_existing.')
    })

    it('stops for a person when the Runner stops the check run again at the head, spending no round', async () => {
      const run = await Effect.runPromise(
        conductorOn([failedOnRunner(before)], {
          input: { merge: true, branch: 'main' },
          verifications: {
            'looked/targetChecked/target-check': stoppedOnRunner(atTarget('failed')),
            'looked/failureRechecked/failing-again': stoppedOnRunner(failsAgainAt(before))
          },
          outputs: {
            'looked/targetChecked/runnerStopped/runner-stopped': stoppedByRunner,
            'looked/failureRechecked/runnerStopped/runner-stopped': stoppedByRunner
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'needs_you', reason: infrastructureReason, fixRounds: 0 })
      expect(run.agentLaunches.map(launch => launch.step)).not.toContain('ciFixed/ci-fix')
    })

    it('names what stopped the check run again once the ci-fix round is spent, rather than handing back', async () => {
      const run = await Effect.runPromise(
        conductorOn([red(before), failedOnRunner(fixed)], {
          input: { merge: true, branch: 'main' },
          verifications: {
            'looked#2/targetChecked/target-check': atTarget('passed'),
            'looked#2/failureRechecked/failing-again': stoppedOnRunner(failsAgainAt(fixed))
          },
          outputs: {
            'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed it' },
            'looked#2/failureRechecked/runnerStopped/runner-stopped': stoppedByRunner
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'needs_you', reason: infrastructureReason, fixRounds: 1 })
    })

    it('has the ci-fix leave a job the Runner stopped when run again, and fix the one that failed', async () => {
      const again = failsAgainAt(before, 'platform-quality', 'test')

      const run = await Effect.runPromise(
        conductorOn(
          [
            {
              ...failedOnRunner(before),
              jobs: ['platform-quality', 'test'].map(name => ({
                name,
                status: 'failed',
                logTail: 'FAIL a.test.ts > parses'
              })),
              runnerChecks: ['platform-quality', 'test']
            },
            { ...green(fixed), source: 'reported' }
          ],
          {
            input: { merge: true, branch: 'main' },
            verifications: {
              'looked/targetChecked/target-check': atTarget('passed'),
              'looked/failureRechecked/failing-again': {
                ...again,
                checks: again.checks.map(check =>
                  check.name === 'test' ? check : { ...check, failedTests: [], outputTail: removedLog }
                )
              }
            },
            outputs: {
              'looked/failureRechecked/runnerStopped/runner-stopped': stoppedByRunner,
              'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed it' }
            },
            events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': kitmanApprovedAt(fixed) }
          }
        )
      )

      const prompt = run.agentLaunches.find(launch => launch.step === 'ciFixed/ci-fix')?.prompt

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(prompt).toContain('so this is no flake: test (a.test.ts > parses)')
      expect(prompt).toContain('The Runner itself stopped platform-quality when Kitman ran the jobs again')
    })

    it('raises no red-target Task when the Runner stopped the check traced at the target, and says why', async () => {
      const run = await Effect.runPromise(
        conductorOn([failedOnRunner(before)], {
          input: { merge: true, branch: 'main' },
          verifications: {
            'looked/targetChecked/target-check': atTarget('failed'),
            'looked/waitedOut/redTargetRaised/redTargetTraced/belowChecked/below': stoppedOnRunner(atTarget('failed')),
            'looked#2/targetChecked/target-check': stoppedOnRunner(atTarget('failed'))
          },
          outputs: {
            'looked/waitedOut/redTargetRaised/redTargetTraced/belowChecked/runnerStopped/runner-stopped':
              stoppedByRunner,
            'looked#2/targetChecked/runnerStopped/runner-stopped': stoppedByRunner
          }
        })
      )

      expect(run.followUps).toEqual([])
      expect(run.notes[0]).toContain(infrastructureReason)
      // Its next look cannot run the check at the target either, so it no longer says the target still fails.
      expect(output(run.result)).toMatchObject({ status: 'needs_you', reason: infrastructureReason })
    })

    const redOnForge = (
      head: string,
      jobs: readonly string[],
      target?: { readonly head: string; readonly failed: readonly string[] }
    ): PipelineStatus => ({
      head,
      status: 'failed',
      source: 'forge',
      repository: 'repo-1',
      jobs: jobs.map(name => ({ name, status: 'failed', logTail: `FAIL ${name}` })),
      ...(target === undefined
        ? undefined
        : {
            target: {
              branch: 'main',
              head: target.head,
              jobs: jobs.map(name => ({ name, status: target.failed.includes(name) ? 'failed' : 'success' }))
            }
          })
    })

    it("reads the forge's checks at the target's head for a job the forge runs, and waits until that head moves", async () => {
      const [first, second] = ['e'.repeat(40), 'f'.repeat(40)]
      const sharedAt = (targetHead: string) => redOnForge(before, ['test'], { head: targetHead, failed: ['test'] })

      const run = await Effect.runPromise(
        conductorOn([sharedAt(first), sharedAt(first), sharedAt(second), green(after)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'looked#3/caughtUp/level/sync': caughtUp({}) },
          events: {
            // A merge that left the target's head as it was, then one that moved it.
            'looked/waitedOut/target-moved': otherMerged,
            'looked#2/waitedOut/target-moved': otherMerged,
            'looked#4/mergeable': landed['looked/mergeable'],
            'looked#4/approved': kitmanApprovedAt(after)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      // No model time and no Runner proves it is the target's: the forge's own checks on the target say so.
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked#3/caughtUp/level/sync'])
      expect(run.steps.filter(step => step.kind === 'verify')).toEqual([])
      // The forge reads its checks at the target's head alone, so it raises the failure as seen there, once while open.
      expect(run.notes).toEqual([
        `Conductor is waiting for main to change instead of fixing ${before}: main fails test at its own head too, so no fix here can mend it. test fails at ${first}, where the forge ran it; Kitman runs the forge's checks at the target's head alone, so it names no earlier commit. Raised as KIT-1.`,
        `Conductor is waiting for main to change instead of fixing ${before}: main fails test at its own head too, so no fix here can mend it`
      ])
      expect(run.followUps).toMatchObject([{ kind: 'red-target', subject: ['main', 'test'], outcome: 'bug' }])
      expect(run.waits.find(wait => wait.step === 'looked/waitedOut/target-moved')).toMatchObject({
        filter: { merged: true, targetBranch: 'main', repository: 'repo-1' }
      })
    })

    it('fixes only the failures the target passes, and tells the implementer which ones the target fails too', async () => {
      const run = await Effect.runPromise(
        conductorOn([redOnForge(before, ['lint', 'test'], { head: 'e'.repeat(40), failed: ['lint'] }), green(fixed)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed test' } },
          events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': kitmanApprovedAt(fixed) }
        })
      )

      const prompt = run.agentLaunches[0]?.prompt ?? ''

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(prompt).toContain('Kitman ran test at the head of `origin/main` and they passed there')
      expect(prompt).toContain("lint fail at the head of `origin/main` too: they are the target's to fix")
      expect(prompt).not.toContain('Kitman ran lint')
      expect(prompt).not.toContain('answer pre_existing')
    })

    it('counts no ci-fix round that found the failure pre-existing, so a later head still gets its fix', async () => {
      const run = await Effect.runPromise(
        conductorOn([red(before), red(before), red(after), green(fixed)], {
          fullAuto: true,
          input: { merge: true, branch: 'main' },
          outputs: {
            'ciFixed/ci-fix': { verdict: 'pre_existing', summary: 'also red on main' },
            'looked#2/caughtUp/level/sync': caughtUp({}),
            'ciFixed#2/ci-fix': { verdict: 'fixed', summary: 'Fixed its own failure' }
          },
          events: {
            'waitedOut/target-moved': otherMerged,
            'looked#4/mergeable': landed['looked/mergeable'],
            'looked#4/approved': kitmanApprovedAt(fixed)
          },
          children: { 'released/release': { status: 'deployed', reason: 'deployed', tag: 'v1.0.0' } }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual([
        'ciFixed/ci-fix',
        'looked#2/caughtUp/level/sync',
        'ciFixed#2/ci-fix'
      ])
      expect(run.steps.filter(step => step.name.endsWith('/rounds'))).toEqual([])
    })

    it('runs the pipeline and the review at each head its catch-up pushed at once, then lands it through a target that keeps moving, as on !627', async () => {
      const [synced, landing] = [after, 'd'.repeat(40)]
      const [first, second, pushedStraight] = ['e'.repeat(40), 'f'.repeat(40), '1'.repeat(40)]

      const behindAt = (pipeline: PipelineStatus, targetHead: string): PipelineStatus => ({
        ...pipeline,
        conflicts: true,
        target: { branch: 'main', head: targetHead, jobs: [] }
      })

      const redWith = (targetHead: string): PipelineStatus => ({
        ...failedOnRunner(fixed),
        target: { branch: 'main', head: targetHead, jobs: [] }
      })

      const run = await Effect.runPromise(
        conductorOn(
          [
            behindAt(onRunner(before), first),
            // The target moved again while the first catch-up was being pushed.
            behindAt(onRunner(synced), second),
            behindAt({ ...green(synced), source: 'reported' }, second),
            onRunner(fixed),
            redWith(second),
            // Read again after a quiet wait: the target was pushed to straight, which makes no Event.
            redWith(pushedStraight),
            redWith(pushedStraight),
            onRunner(landing),
            { ...green(landing), source: 'reported' }
          ],
          {
            input: { merge: true, branch: 'main' },
            outputs: {
              'looked/caughtUp/level/sync': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'], head: synced }),
              'looked#3/caughtUp/level/sync': caughtUp({ from: synced, head: fixed }),
              'looked#6/caughtUp/level/sync': caughtUp({ from: fixed, head: landing })
            },
            children: { 'looked#3/filesReviewed/approved/review': reviewed([]) },
            verifications: { 'looked#5/targetChecked/target-check': atTarget('failed') },
            events: { 'looked#8/mergeable': landed['looked/mergeable'], 'looked#8/approved': kitmanApprovedAt(landing) }
          }
        )
      )

      const order = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      // At the head the first catch-up pushed, its pipeline starts at once, then the review of the files it settled,
      // and only then is the target that moved again merged in.
      expect(order.indexOf('looked#2/green/runner:1')).toBeLessThan(
        order.indexOf('looked#3/filesReviewed/approved/review')
      )
      expect(order.indexOf('looked#3/filesReviewed/approved/review')).toBeLessThan(
        order.indexOf('looked#3/caughtUp/level/sync')
      )
      expect(order.some(name => name.endsWith('/unapproved'))).toBe(false)
      expect(run.approvals).toEqual([
        expect.objectContaining({
          head: synced,
          review: 'looked#3/filesReviewed/approved/review',
          carries: 'looked/caughtUp/level/sync'
        }),
        expect.objectContaining({ head: fixed, carries: 'looked#3/caughtUp/level/sync' }),
        expect.objectContaining({ head: landing, carries: 'looked#6/caughtUp/level/sync' })
      ])
      // Each head a catch-up pushed gets its pipeline run on the Runner straight away.
      expect(run.verifyLaunches.map(launch => [launch.step, launch.revision])).toEqual([
        ['looked#2/green/runner:1', synced],
        ['looked#4/green/runner:1', fixed],
        ['looked#5/targetChecked/target-check', 'origin/main'],
        ['looked#5/failureRechecked/failing-again', fixed],
        [
          'looked#5/waitedOut/redTargetRaised/redTargetTraced/belowChecked/below',
          expect.stringMatching(/^[0-9a-f]{40}$/u)
        ],
        // The read before its first check again finds the target pushed to, so it merges that in instead.
        ['looked#7/green/runner:1', landing]
      ])
      // A red target is read again after one pipeline run, within the same look.
      expect(run.waits.find(wait => wait.step === 'looked#5/waitedOut/target-moved')?.timeoutMillis).toBe(10 * 60_000)
      expect(order).toContain('looked#5/waitedOut/targetReread/target-read')
      expect(order.filter(name => /^looked(#\d+)?\/waitedOut\/target-moved$/u.test(name))).toEqual([
        'looked#5/waitedOut/target-moved'
      ])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: landing }])
    })

    it('waits for the forge pipeline running at the head its catch-up pushed before it catches up with a target that moved again', async () => {
      const landing = 'd'.repeat(40)
      const [first, second] = ['e'.repeat(40), 'f'.repeat(40)]

      const behindAt = (pipeline: PipelineStatus, targetHead: string): PipelineStatus => ({
        ...pipeline,
        conflicts: true,
        target: { branch: 'main', head: targetHead, jobs: [] }
      })

      const run = await Effect.runPromise(
        conductorOn(
          [
            behindAt(green(before), first),
            behindAt({ head: after, status: 'running', source: 'forge', jobs: [] }, second),
            behindAt({ ...green(after), approved: after }, second),
            { ...green(landing), approved: landing }
          ],
          {
            input: { merge: true, branch: 'main' },
            outputs: {
              'looked/caughtUp/level/sync': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'] }),
              'looked#3/caughtUp/level/sync': caughtUp({ from: after, head: landing })
            },
            children: { 'looked#2/filesReviewed/approved/review': reviewed([]) },
            events: {
              'looked#2/green/moved:1': event('change_request.pipeline', { changeRequestId: 'cr-1', head: after }),
              'looked#4/mergeable': landed['looked/mergeable'],
              'looked#4/approved': kitmanApprovedAt(landing)
            }
          }
        )
      )

      const order = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(order.filter(name => name.endsWith('/sync'))).toEqual([
        'looked/caughtUp/level/sync',
        'looked#3/caughtUp/level/sync'
      ])
      expect(order.indexOf('looked#2/filesReviewed/approved/review')).toBeLessThan(
        order.indexOf('looked#2/green/moved:1')
      )
      expect(order.indexOf('looked#2/green/moved:1')).toBeLessThan(order.indexOf('looked#3/caughtUp/level/sync'))
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: landing }])
    })

    it('reads a red target again each pipeline run within one look, so a target that stays red does not use up the looks', async () => {
      const redAt: PipelineStatus = {
        ...failedOnRunner(before),
        target: { branch: 'main', head: 'e'.repeat(40), jobs: [] }
      }

      const run = await Effect.runPromise(
        timed(
          conductorOn([redAt], {
            input: { merge: true, branch: 'main', maxCycles: 2 },
            verifications: {
              'looked/targetChecked/target-check': atTarget('failed'),
              'looked#2/targetChecked/target-check': atTarget('failed')
            }
          })
        )
      )

      const names = run.steps.map(step => step.name)

      expect(names.filter(name => name.startsWith('looked/waitedOut/') && name.endsWith('/target-moved'))).toEqual([
        'looked/waitedOut/target-moved',
        'looked/waitedOut/targetReread/target-moved',
        'looked/waitedOut/targetReread#2/target-moved',
        'looked/waitedOut/targetReread#3/target-moved',
        'looked/waitedOut/targetReread#4/target-moved',
        'looked/waitedOut/targetReread#5/target-moved'
      ])
      expect(names.filter(name => name.endsWith('/target-red'))).toEqual([
        'looked/waitedOut/target-red',
        'looked#2/waitedOut/target-red'
      ])
      // Each look runs the failing check at the target again after about 10, 20 and 40 minutes, though it never moved,
      // rather than reusing the failure its tree already has.
      expect(run.verifyLaunches.map(launch => [launch.step, launch.rerunFailed])).toEqual([
        ['looked/targetChecked/target-check', true],
        ['looked/failureRechecked/failing-again', true],
        // It traces the red target once, not again on the next look at the same heads.
        ['looked/waitedOut/redTargetRaised/redTargetTraced/belowChecked/below', undefined],
        ['looked/waitedOut/targetReread/targetChecked/target-check', true],
        ['looked/waitedOut/targetReread#2/targetChecked/target-check', true],
        ['looked/waitedOut/targetReread#4/targetChecked/target-check', true],
        ['looked#2/targetChecked/target-check', true],
        ['looked#2/waitedOut/targetReread/targetChecked/target-check', true],
        ['looked#2/waitedOut/targetReread#2/targetChecked/target-check', true],
        ['looked#2/waitedOut/targetReread#4/targetChecked/target-check', true]
      ])
      // Each check again follows a fresh read that found nothing moved.
      expect(names.indexOf('looked/waitedOut/targetReread/targetChecked/target-check')).toBeGreaterThan(
        names.indexOf('looked/waitedOut/targetReread/target-read')
      )
      expect(names.indexOf('looked/waitedOut/targetReread#4/targetChecked/target-check')).toBeGreaterThan(
        names.indexOf('looked/waitedOut/targetReread#4/target-read')
      )
    })

    const redAtTarget: PipelineStatus = {
      ...failedOnRunner(before),
      target: { branch: 'main', head: 'e'.repeat(40), jobs: [] }
    }

    it('stops waiting when the failing check passes at a target that never moved, and has the failure fixed', async () => {
      const run = await Effect.runPromise(
        conductorOn([redAtTarget, redAtTarget, redAtTarget, { ...green(fixed), source: 'reported' }], {
          input: { merge: true, branch: 'main' },
          verifications: {
            'looked/targetChecked/target-check': atTarget('failed'),
            'looked/failureRechecked/failing-again': failsAgainAt(before),
            'looked/waitedOut/targetReread/targetChecked/target-check': atTarget('passed'),
            'looked#2/targetChecked/target-check': atTarget('passed'),
            'looked#2/failureRechecked/failing-again': failsAgainAt(before)
          },
          outputs: { 'ciFixed/ci-fix': { verdict: 'flaky', summary: 'Passed when run again' } }
        })
      )

      expect(run.notes).toContain(
        'main passes platform-quality now, run again at the same head: Conductor stops waiting and weighs the failure at ' +
          before +
          ' again'
      )
      expect(run.steps.map(step => step.name)).not.toContain('looked/waitedOut/targetReread/target-moved')
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['ciFixed/ci-fix'])
      expect(run.agentLaunches[0]?.prompt).toContain('Kitman ran platform-quality at the head of `origin/main`')
    })

    /** A target check's output naming tests that timed out, as Vitest under `bun run --parallel` prints them. */
    const timedOutAtTarget = {
      ...atTarget('failed'),
      checks: atTarget('failed').checks.map(check => ({
        ...check,
        failedTests: ['src/store.test.ts > store > migrates'],
        outputTail: [
          'Failed in parallel: `bun run test:vitest` exited with code 1.',
          'bun run test:vitest   |  FAIL  src/store.test.ts > store > migrates',
          'bun run test:vitest   | Error: Test timed out in 60000ms.'
        ].join('\n')
      }))
    }

    it("reads a target check that failed as a failure the target shares, whatever its tool's output says", async () => {
      const run = await Effect.runPromise(
        timed(
          conductorOn([redAtTarget], {
            input: { merge: true, branch: 'main', maxCycles: 1 },
            verifications: { 'looked/targetChecked/target-check': timedOutAtTarget }
          })
        )
      )

      expect(run.notes[0]).toMatch(
        /^Conductor is waiting for main to change instead of fixing a{40}: main fails platform-quality at its own head too, so no fix here can mend it\. /u
      )
    })

    it('traces a red target down its first-parent line to the commit that turned it red, and raises it as a Task (KIT-942)', async () => {
      const [targetHead, introducing] = ['7'.repeat(40), '8'.repeat(40)]
      const traced = 'looked/waitedOut/redTargetRaised/redTargetTraced'
      const url = 'https://code.example/acme/app/-/merge_requests/864'

      const run = await Effect.runPromise(
        conductorOn([failedOnRunner(before), failedOnRunner(before), green(after)], {
          input: { merge: true, branch: 'main' },
          commits: { 'origin/main': targetHead },
          verifications: {
            'looked/targetChecked/target-check': atTarget('failed'),
            [`${traced}/belowChecked/below`]: atTarget('failed'),
            [`${traced}/belowChecked#2/below`]: atTarget('failed'),
            [`${traced}/belowChecked#3/below`]: atTarget('passed')
          },
          comparisons: {
            [`${traced}/introduced`]: {
              base: '6'.repeat(40),
              head: introducing,
              mergeBase: '6'.repeat(40),
              ahead: {
                commits: 2,
                changeRequests: [
                  { id: 'cr-864', number: '864', title: 'View entry', url, mergedAt: '2026-12-16T04:30:00Z', tasks: [] }
                ],
                unlinked: 0,
                messages: ["Merge branch 'view-entry' into 'main'\n\nSee merge request !864"]
              },
              behind: { commits: 0, changeRequests: [], unlinked: 0 }
            }
          },
          outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}) },
          events: {
            'looked/waitedOut/target-moved': otherMerged,
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#3/approved': kitmanApprovedAt(after)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      // Pinned to the head it resolved, it confirms the failure there, then runs it one commit further down until it passes.
      expect(run.verifyLaunches.map(launch => [launch.step, launch.revision, launch.checks])).toEqual([
        ['looked/targetChecked/target-check', 'origin/main', ['platform-quality']],
        ['looked/failureRechecked/failing-again', before, ['platform-quality']],
        [`${traced}/belowChecked/below`, targetHead, ['platform-quality']],
        [`${traced}/belowChecked#2/below`, `${targetHead}~1`, ['platform-quality']],
        [`${traced}/belowChecked#3/below`, `${targetHead}~2`, ['platform-quality']]
      ])
      expect(run.compareLaunches).toEqual([
        { step: `${traced}/introduced`, base: `${targetHead}~2`, head: `${targetHead}~1` }
      ])
      // Where the PM and people see it: a Task filed for the failing check and the commit, and the Task's note.
      expect(run.followUps).toEqual([
        expect.objectContaining({
          kind: 'red-target',
          subject: ['main', introducing, 'platform-quality'],
          title: 'main fails platform-quality since 888888888888',
          acceptanceCriteria: ['platform-quality passes at the head of main'],
          outcome: 'bug',
          existing: 'keep'
        })
      ])
      expect(run.followUps[0]?.body).toContain(
        `platform-quality first fails on main at ${introducing} (View entry, ${url})`
      )
      expect(run.notes).toEqual([
        `Conductor is waiting for main to change instead of fixing ${before}: main fails platform-quality at its own head too, so no fix here can mend it. platform-quality first fails on main at ${introducing} (View entry, ${url}); its parent passes. Raised as KIT-1.`
      ])
    })

    it('blames no commit, and files no Task, for a failure its pinned head of the target does not show (KIT-942)', async () => {
      const targetHead = '7'.repeat(40)
      const traced = 'looked/waitedOut/redTargetRaised/redTargetTraced'

      // The target moved on since it was checked, or a ci-fix called the failure pre-existing: its head passes now.
      const run = await Effect.runPromise(
        timed(
          conductorOn([redAtTarget], {
            input: { merge: true, branch: 'main', maxCycles: 1 },
            commits: { 'origin/main': targetHead },
            verifications: {
              'looked/targetChecked/target-check': atTarget('failed'),
              [`${traced}/belowChecked/below`]: atTarget('passed')
            }
          })
        )
      )

      expect(run.verifyLaunches.map(launch => [launch.step, launch.revision])).toContainEqual([
        `${traced}/belowChecked/below`,
        targetHead
      ])
      expect(run.verifyLaunches.map(launch => launch.step)).not.toContain(`${traced}/belowChecked#2/below`)
      expect(run.compareLaunches).toEqual([])
      expect(run.followUps).toEqual([])
      expect(run.notes[0]).toBe(
        `Conductor is waiting for main to change instead of fixing ${before}: main fails platform-quality at its own head too, so no fix here can mend it. platform-quality was not seen failing at ${targetHead}, so Conductor names no commit that turned main red.`
      )
    })

    it('says how far down a red target still fails, and still notes it where no Task can be filed', async () => {
      const targetHead = '7'.repeat(40)
      const traced = 'looked/waitedOut/redTargetRaised/redTargetTraced'

      const run = await Effect.runPromise(
        timed(
          conductorOn([redAtTarget], {
            input: { merge: true, branch: 'main', maxCycles: 1 },
            commits: { 'origin/main': targetHead },
            followUpRefused: true,
            verifications: {
              'looked/targetChecked/target-check': atTarget('failed'),
              [`${traced}/belowChecked/below`]: atTarget('failed'),
              [`${traced}/belowChecked#2/below`]: atTarget('failed'),
              [`${traced}/belowChecked#3/below`]: atTarget('failed'),
              [`${traced}/belowChecked#4/below`]: atTarget('failed')
            }
          })
        )
      )

      expect(run.verifyLaunches.map(launch => launch.step)).toContain(`${traced}/belowChecked#4/below`)
      expect(run.verifyLaunches.map(launch => launch.step)).not.toContain(`${traced}/belowChecked#5/below`)
      expect(run.compareLaunches).toEqual([])
      expect(run.notes[0]).toBe(
        `Conductor is waiting for main to change instead of fixing ${before}: main fails platform-quality at its own head too, so no fix here can mend it. platform-quality fails at ${targetHead} and the 3 commits below it, so what turned main red is older.`
      )
    })

    it('tells the implementer a check that failed at the target fails there, whatever its output says', async () => {
      const twoFailing: PipelineStatus = {
        ...redAtTarget,
        jobs: [...redAtTarget.jobs, { name: 'lint', status: 'failed', logTail: 'lint failed' }],
        runnerChecks: ['platform-quality', 'lint']
      }

      const lintPassed = {
        ...timedOutAtTarget,
        checks: [...timedOutAtTarget.checks, ...atTarget('passed').checks.map(check => ({ ...check, name: 'lint' }))]
      }

      const run = await Effect.runPromise(
        conductorOn([twoFailing, { ...green(fixed), source: 'reported' }], {
          input: { merge: true, branch: 'main' },
          verifications: {
            'looked/targetChecked/target-check': lintPassed,
            'looked/failureRechecked/failing-again': failsAgainAt(before, 'platform-quality', 'lint')
          },
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed lint' } }
        })
      )

      const prompt = run.agentLaunches[0]?.prompt ?? ''

      expect(prompt).toContain('platform-quality fail at the head of `origin/main` too')
      expect(prompt).not.toContain('only timed out')
    })

    it('acts on a steer sent while it waits on the target: it says so and checks the target again at once', async () => {
      const steer = event('run.steered', { steerId: 'steer-1' })

      const run = await Effect.runPromise(
        timed(
          conductorOn([redAtTarget], {
            input: { merge: true, branch: 'main', maxCycles: 2 },
            verifications: {
              'looked/targetChecked/target-check': atTarget('failed'),
              'looked#2/targetChecked/target-check': atTarget('failed')
            },
            events: { 'looked/waitedOut/targetReread/target-moved': steer }
          })
        )
      )

      const names = run.steps.map(step => step.name)

      expect(run.waits.find(wait => wait.step === 'looked/waitedOut/target-moved')?.or).toContainEqual({
        event: 'run.steered'
      })
      expect(run.waits.find(wait => wait.step === 'looked/waitedOut/targetReread/target-moved')?.or).toContainEqual({
        event: 'run.steered'
      })
      expect(run.notes[1]).toBe(
        `Conductor read a steer while it waited for main: it weighs the failure at ${before} again now, merging in main if it moved, else running platform-quality there once more. An agent Step reads the steer's words when one runs; while main still fails as ${before} does, none does.`
      )
      // The steer ends the look at once, rather than leaving it to the hour's end.
      expect(names).not.toContain('looked/waitedOut/targetReread#2/target-read')
      expect(names.indexOf('looked#2/targetChecked/target-check')).toBeGreaterThan(
        names.indexOf('looked/waitedOut/targetReread/target-moved')
      )
    })

    it('merges in a target pushed to straight once a steer wakes it, rather than having the failure fixed', async () => {
      const pushedStraight: PipelineStatus = {
        ...redAtTarget,
        target: { branch: 'main', head: '1'.repeat(40), jobs: [] }
      }

      const run = await Effect.runPromise(
        conductorOn([redAtTarget, pushedStraight, green(after)], {
          input: { merge: true, branch: 'main' },
          verifications: { 'looked/targetChecked/target-check': atTarget('failed') },
          outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}) },
          events: {
            'looked/waitedOut/target-moved': event('run.steered', { steerId: 'steer-1' }),
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#3/approved': kitmanApprovedAt(after)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked#2/caughtUp/level/sync'])
    })

    it('stops as merged when its own ChangeRequest is merged while it waits on the target', async () => {
      const run = await Effect.runPromise(
        conductorOn([failedOnRunner(before)], {
          verifications: { 'looked/targetChecked/target-check': atTarget('failed') },
          events: {
            'looked/waitedOut/target-moved': event('change_request.closed', { changeRequestId: 'cr-1', merged: true })
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', reason: 'Someone else merged the ChangeRequest' })
    })
  })

  describe("a merge the Mission's delivery grant does not cover", () => {
    const why =
      "This merge needs a person's approval or a live delivery grant: the Mission's delivery grant has expired"

    const ungranted = new StepFailed({ step: 'merge', reason: why, code: 'DeliveryGrantRequired' })
    const merged = { status: 'merged', revision: 'merged-1' } as const
    const fallback = 'looked/mergedOnTurn/merge-grant-fallback'
    const ready = { ...mergeableAt(before), approved: before }

    const refusedThen = (
      answer: 'merge' | 'wait',
      script: Parameters<typeof conductorOn>[1] = {},
      pipelines: readonly PipelineStatus[] = [ready]
    ) =>
      Effect.runPromise(
        conductorOn(pipelines, {
          mergeResults: [ungranted, merged],
          input: { merge: true, branch: 'main', releaseTrigger: 'manual' },
          answers: { [fallback]: answer },
          ...script
        })
      )

    const fallbacksOf = (run: Awaited<ReturnType<typeof refusedThen>>) =>
      run.questions.filter(({ step }) => step.endsWith('/merge-grant-fallback'))

    it('passes the turn, then asks a person alone about the exact head, saying why', async () => {
      const run = await refusedThen('merge')
      const names = run.steps.map(({ name }) => name)

      expect(fallbacksOf(run)).toEqual([
        expect.objectContaining({
          step: fallback,
          prompt: expect.stringContaining(why),
          humanOnly: true
        })
      ])
      expect(fallbacksOf(run)[0]?.decision?.blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([['Head', before]])
          })
        ])
      )
      expect(names.indexOf('looked/mergedOnTurn/pass-turn')).toBeGreaterThan(-1)
      expect(names.indexOf('looked/mergedOnTurn/pass-turn')).toBeLessThan(names.indexOf(fallback))
    })

    it('merges the same head on a new turn once the person says Merge', async () => {
      const run = await refusedThen('merge')

      expect(output(run.result)).toMatchObject({ status: 'merged', revision: 'merged-1' })
      expect(run.merges.map(({ head }) => head)).toEqual([before, before])
      expect(run.steps.map(({ name }) => name)).toContain('looked#2/mergedOnTurn/turn')
    })

    it('asks nothing more about that head, even where it asks before each merge', async () => {
      const run = await refusedThen('merge', {
        input: { branch: 'main', releaseTrigger: 'manual' },
        answers: { 'looked/merge': 'merge', [fallback]: 'merge' }
      })

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.questions.map(({ step }) => step).filter(step => step.includes('merge'))).toEqual([
        'looked/merge',
        fallback
      ])
    })

    it('leaves it to a person on Wait, and merges nothing', async () => {
      const run = await refusedThen('wait')

      expect(output(run.result)).toMatchObject({
        status: 'ready',
        reason:
          "Ready to merge, but the Mission's delivery grant no longer covers the merge; left for a person to merge"
      })
      expect(run.merges).toHaveLength(1)
      expect(run.visits.map(({ name }) => name)).toContain('looked/mergedOnTurn/targetWatched')
    })

    describe('when the merge brings work outside this Mission', () => {
      const crossMissionWhy =
        'This merge needs a person\'s approval or a live delivery grant: it also merges work outside this Mission (Tasks: 1 in the Mission "Other")'

      const crossMissionUngranted = new StepFailed({
        step: 'merge',
        reason: crossMissionWhy,
        code: 'DeliveryGrantRequired'
      })

      it('explains the cross-Mission work instead of claiming the grant lapsed, and leaves it on Wait', async () => {
        const run = await refusedThen('wait', { mergeResults: [crossMissionUngranted] })

        expect(fallbacksOf(run)).toEqual([
          expect.objectContaining({
            step: fallback,
            prompt: expect.stringContaining('this merge brings work outside this Mission'),
            humanOnly: true
          })
        ])
        expect(fallbacksOf(run)[0]?.prompt).toContain(crossMissionWhy)
        expect(fallbacksOf(run)[0]?.prompt).not.toContain('no longer covers the merge')
        expect(output(run.result)).toMatchObject({
          status: 'ready',
          reason: 'Ready to merge, but this merge brings work outside this Mission; left for a person to merge'
        })
        expect(run.merges).toHaveLength(1)
        expect(run.visits.map(({ name }) => name)).toContain('looked/mergedOnTurn/targetWatched')
      })

      it('still merges the same head on a new turn when a person chooses Merge', async () => {
        const run = await refusedThen('merge', { mergeResults: [crossMissionUngranted, merged] })

        expect(output(run.result)).toMatchObject({ status: 'merged', revision: 'merged-1' })
        expect(run.merges.map(({ head }) => head)).toEqual([before, before])
      })
    })

    it('stops for a person when the merge they agreed to is refused again', async () => {
      const run = await refusedThen('merge', { mergeResults: [ungranted] })

      expect(output(run.result)).toMatchObject({ status: 'needs_you', reason: expect.stringContaining(why) })
      expect(run.merges).toHaveLength(2)
      expect(fallbacksOf(run)).toHaveLength(1)
      expect(run.steps.map(({ name }) => name)).toContain('looked#2/mergedOnTurn/pass-turn')
    })

    it('asks again about a head pushed while it waited for the answer', async () => {
      const again = 'looked#2/mergedOnTurn/merge-grant-fallback'

      const run = await refusedThen(
        'merge',
        { mergeResults: [ungranted, ungranted, merged], answers: { [fallback]: 'merge', [again]: 'merge' } },
        [ready, { ...mergeableAt(after), approved: after }]
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(fallbacksOf(run).map(({ decision }) => decision?.blocks)).toEqual([
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([['Head', before]])
          })
        ]),
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([['Head', after]])
          })
        ])
      ])
    })

    it('fails, asking nobody, on a merge refused for anything else', async () => {
      const run = await refusedThen('merge', {
        mergeResults: [new StepFailed({ step: 'merge', reason: 'The forge is down' })]
      })

      expect(Exit.isFailure(run.result)).toBe(true)
      expect(fallbacksOf(run)).toEqual([])
    })

    it.each([
      {
        why: 'every test ran',
        notRun: [],
        reviewRows: [
          ['Approval', 'review-9'],
          ['Head', before]
        ]
      },
      { why: 'verify never ran some', notRun: ['billing: skipped'], reviewRows: [['Head', before]] }
    ])('records the head on its merge Question when $why', async ({ notRun, reviewRows }) => {
      const run = await Effect.runPromise(
        conductorOn([mergeableAt(before)], {
          input: { branch: 'main', releaseTrigger: 'manual', notRun },
          events: {
            'looked/approved': event('change_request.approval', {
              ...kitmanApprovedAt(before).payload,
              reviewId: 'review-9'
            })
          },
          answers: { 'looked/merge': 'wait' }
        })
      )

      expect(run.questions.find(({ step }) => step === 'looked/merge')?.decision?.blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining(reviewRows)
          })
        ])
      )
    })
  })

  describe("the target's turn", () => {
    it('holds the turn from its sync to its merge, and passes it on once merged', async () => {
      const run = await Effect.runPromise(
        conductorOn([{ ...green(before), repository: 'repo-1' }, green(before), green(after)], {
          input: { merge: true, branch: 'Release/2.x' },
          mergeResults: mergesOnceLevel,
          outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}) },
          events: {
            ...landed,
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#3/approved': landed['looked/approved']
          }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.steps.find(step => step.name === 'looked/mergedOnTurn/turn')).toMatchObject({
        kind: 'claim',
        result: { status: 'granted', resource: 'merge:repo-1:release-2.x' }
      })
      expect(names.indexOf('looked/mergedOnTurn/turn')).toBeLessThan(names.indexOf('looked#2/caughtUp/level/sync'))
      expect(names.indexOf('looked#3/mergedOnTurn/landed/merge')).toBeLessThan(
        names.indexOf('looked#3/mergedOnTurn/pass-turn')
      )
      expect(names.filter(name => name.endsWith('/turn') && !name.includes('/landed/'))).toEqual([
        'looked/mergedOnTurn/turn'
      ])
    })

    it('passes the turn on before work that takes a while, such as a review of the files a sync settled', async () => {
      const run = await Effect.runPromise(
        conductorOn([green(before), green(before), green(after), { ...green(after), approved: after }], {
          input: { merge: true, branch: 'main' },
          mergeResults: mergesOnceLevel,
          outputs: { 'looked#2/caughtUp/level/sync': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'] }) },
          children: { 'looked#3/filesReviewed/approved/review': reviewed([]) },
          events: { ...landed, 'looked#3/mergeable': landed['looked/mergeable'] }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(names.indexOf('looked#3/filesReviewed/pass-turn')).toBeLessThan(
        names.indexOf('looked#3/filesReviewed/approved/review')
      )
      expect(names.indexOf('looked#3/mergedOnTurn/turn')).toBeLessThan(
        names.indexOf('looked#3/mergedOnTurn/landed/merge')
      )
    })

    const thread = { id: 't-1', path: 'src/a.ts', line: 3, comments: [{ author: 'ana', body: 'Why?' }] }

    const redOnTarget: PipelineStatus = {
      ...red(after),
      target: { branch: 'main', head: 'e'.repeat(40), jobs: [{ name: 'test', status: 'failed' }] }
    }

    type TurnCase = {
      readonly before: string
      readonly passed: string
      readonly pipelines: readonly PipelineStatus[]
      readonly script: Parameters<typeof conductorOn>[1]
    }

    const changedSync = caughtUp({ changed: ['src/b.ts'] })

    // Each holds the turn from its sync, and lets it go before work or a wait that takes a while.
    it.each<TurnCase>([
      {
        before: 'ciFixed/ci-fix',
        passed: 'looked#3/pass-turn',
        pipelines: [green(before), green(before), red(after)],
        script: {
          outputs: {
            'looked#2/caughtUp/level/sync': caughtUp({}),
            'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed' }
          }
        }
      },
      {
        before: 'looked#3/waitedOut/target-moved',
        passed: 'looked#3/waitedOut/pass-turn',
        pipelines: [green(before), green(before), redOnTarget],
        script: { outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}) } }
      },
      {
        before: 'looked#3/answered/comments',
        passed: 'looked#3/answered/pass-turn',
        pipelines: [green(before), green(before), green(after)],
        script: {
          threads: [[], [], [thread]],
          outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}), 'looked#3/answered/comments': { replies: [] } }
        }
      },
      {
        before: 'looked#3/headReviewed/approved/review',
        passed: 'looked#3/headReviewed/pass-turn',
        pipelines: [green(before), green(before), green(after)],
        script: {
          fullAuto: true,
          outputs: { 'looked#2/caughtUp/level/sync': changedSync },
          children: { 'looked#3/headReviewed/approved/review': reviewed([]) }
        }
      },
      {
        before: 'looked#3/approval',
        passed: 'looked#3/headReviewed/pass-turn',
        pipelines: [green(before), green(before), green(after)],
        script: { outputs: { 'looked#2/caughtUp/level/sync': changedSync } }
      }
    ])('lets the turn go before $before', async ({ before: site, passed, pipelines, script }) => {
      const effect = conductorOn(pipelines, {
        ...script,
        input: { merge: true, branch: 'main' },
        mergeResults: mergesOnceLevel,
        events: { ...landed, 'looked#3/mergeable': landed['looked/mergeable'] }
      })

      const run = await Effect.runPromise(
        site === 'looked#3/answered/comments' || site === 'looked#3/approval'
          ? timed(effect)
          : site === 'looked#3/waitedOut/target-moved'
            ? timed(effect, 24)
            : effect
      )

      const names = run.steps.map(step => step.name)

      expect(names.indexOf('looked/mergedOnTurn/turn')).toBeLessThan(names.indexOf('looked#2/caughtUp/level/sync'))
      expect(names.indexOf('looked#2/caughtUp/level/sync')).toBeLessThan(names.indexOf(passed))
      expect(names.indexOf(passed)).toBeLessThan(names.indexOf(site))
      expect(names.indexOf(site)).toBeGreaterThan(-1)
    })

    /** The turn claims the Run still holds when it asks `question`, as Kitman ends those a let-go names. */
    const turnHeldAsking = (
      steps: readonly { readonly name: string }[],
      letGos: ReadonlyMap<string, readonly string[] | undefined>,
      question: string
    ) => {
      const held = new Set<string>()

      const stepName = question.endsWith('/merge') ? question.replace(/\/merge$/, '/answeredOrClosed') : question

      for (const { name } of steps) {
        if (name === stepName) return [...held]

        if (name.endsWith('/turn')) held.add(name)

        if (letGos.has(name)) for (const ended of letGos.get(name) ?? [...held]) held.delete(ended)
      }

      throw new Error(`${question} was never asked`)
    }

    it.each([
      {
        question: 'looked#3/headReviewed/approved/unapproved',
        input: { branch: 'main' },
        pipelines: [
          { ...green(before), approved: before },
          { ...green(before), approved: before },
          { ...green(after), approved: before }
        ],
        sync: caughtUp({ changed: ['src/b.ts'] })
      },
      {
        question: 'looked#3/merge',
        input: { branch: 'main' },
        pipelines: [
          { ...green(before), approved: before },
          { ...green(before), approved: before },
          { ...green(after), approved: after }
        ],
        sync: caughtUp({})
      },
      {
        question: 'looked#3/merge',
        input: { branch: 'main', merge: true, notRun: ['e2e'] },
        fullAuto: true,
        pipelines: [
          { ...green(before), approved: before },
          { ...green(before), approved: before },
          { ...green(after), approved: after }
        ],
        sync: caughtUp({})
      },
      {
        question: 'looked#3/continue',
        input: { branch: 'main', merge: true, maxCycles: 2 },
        pipelines: [
          { ...green(before), approved: before },
          { ...green(before), approved: before },
          { ...green(after), approved: after }
        ],
        sync: caughtUp({})
      }
    ])('lets the turn go before it asks a person $question', async ({ question, input, pipelines, sync, fullAuto }) => {
      const letGos = new Map<string, readonly string[] | undefined>()

      const run = await Effect.runPromise(
        timed(
          conductorOn(pipelines, {
            input,
            mergeResults: mergesOnceLevel,
            answers: { 'looked/merge': 'merge' },
            ...(fullAuto === undefined
              ? undefined
              : { fullAuto, context: { team: { id: 'team-1', key: 'KIT', delivery: 'auto' as const } } }),
            outputs: { 'looked#2/caughtUp/level/sync': sync },
            events: { ...landed, 'looked#3/approved': kitmanApprovedAt(after) },
            claimed: request =>
              Effect.sync(() => {
                if (request.action === 'let_go') letGos.set(request.step, request.claims)

                return undefined
              })
          })
        )
      )

      expect(run.questions.map(asked => asked.step)).toContain(question)
      expect(run.steps.map(step => step.name)).toContain('looked/mergedOnTurn/turn')
      expect(turnHeldAsking(run.steps, letGos, question)).toEqual([])
    })

    it('stops as needs you when the turn is left to a Run that kept it', async () => {
      const run = await Effect.runPromise(
        conductorOn([green(before)], {
          input: { merge: true, branch: 'main' },
          events: { ...landed },
          claims: {
            'looked/mergedOnTurn/turn': {
              status: 'kept',
              resource: 'merge:main',
              holder: { runId: 'run-9', loopId: 'release', status: 'failed', sameLoop: false }
            }
          }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: 'The turn to merge into main was refused: merge:main was left to Run run-9 of release'
      })
      expect(run.agentLaunches).toEqual([])
    })

    it.each([
      ['in full auto', { fullAuto: true }],
      ["in a gated Team on a person's say", { answers: { 'looked/merge': 'merge' } }]
    ])(
      'waits, ready to merge, for a turn a person holds, claiming it for its ChangeRequest so it can be let through, %s',
      async (_, gate) => {
        const requests: {
          readonly step: string
          readonly resource: string
          readonly action: string
          readonly changeRequestId?: string
          readonly offer?: unknown
        }[] = []

        const letGo = Deferred.makeUnsafe<void>()
        let merged = false

        const fiber = Effect.runFork(
          conductorOn([{ ...green('h1'), repository: 'repo-1' }], {
            ...gate,
            input: { branch: 'main' },
            events: landed,
            children: { 'released/release': { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' } },
            onMerge: () => void (merged = true),
            claimed: request =>
              Effect.gen(function* () {
                requests.push(request)

                if (request.action === 'claim') yield* Deferred.await(letGo)

                return undefined
              })
          })
        )

        while (requests.length === 0) await Effect.runPromise(Effect.yieldNow)

        expect(requests).toEqual([
          {
            step: 'looked/mergedOnTurn/turn',
            resource: 'merge:repo-1:main',
            action: 'claim',
            changeRequestId: 'cr-1',
            offer: { head: 'h1' }
          }
        ])
        expect(merged).toBe(false)

        Effect.runSync(Deferred.succeed(letGo, undefined))

        const run = await Effect.runPromise(Fiber.join(fiber))

        expect(output(run.result)).toMatchObject({ status: 'merged' })
        expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
      }
    )

    it('lands three ChangeRequests for one target one after another in full auto, each caught up on its turn, where the forge merges only a level branch and no train can be checked', async () => {
      // One queue for the target's turn that the three Runs share; a merge ahead of them all holds it at first.
      const timeline: string[] = []
      const waiting: { readonly run: string; readonly granted: Deferred.Deferred<void> }[] = []
      let holder: string | undefined = 'cr-0'

      const handOn = Effect.gen(function* () {
        const next = waiting.shift()

        holder = next?.run

        if (next !== undefined) yield* Deferred.succeed(next.granted, undefined)
      })

      // As Kitman does, a Run's claim on a turn it holds is granted at once, and the turn is free once it ends its last.
      const claimsHeld = new Map<string, number>()

      const turnFor = (run: string) => (request: { readonly resource: string; readonly action: string }) =>
        Effect.gen(function* () {
          const held = claimsHeld.get(run) ?? 0

          if (request.action === 'let_go') {
            claimsHeld.set(run, held - 1)

            if (held > 1) return undefined
            timeline.push(`${run} lets go`)
            yield* handOn

            return undefined
          }

          claimsHeld.set(run, held + 1)

          if (holder === run) return { status: 'granted' as const, resource: request.resource }

          if (holder !== undefined) {
            timeline.push(`${run} waits for ${holder}`)
            const granted = yield* Deferred.make<void>()

            waiting.push({ run, granted })
            yield* Deferred.await(granted)
          } else holder = run
          timeline.push(`${run} holds`)

          return { status: 'granted' as const, resource: request.resource }
        })

      const conducted = ['cr-1', 'cr-2', 'cr-3'].map((changeRequestId, index) => {
        const from = String(index + 1).repeat(40)
        const synced = String(index + 4).repeat(40)

        const own = (type: string, payload: Record<string, string | boolean>) =>
          event(type, { changeRequestId, ...payload })

        return conductorOn(
          [
            { ...green(from), approved: from, repository: 'repo-1' },
            { ...green(from), approved: from, repository: 'repo-1' },
            { ...green(synced), approved: synced }
          ],
          {
            fullAuto: true,
            context: { team: { id: 'team-1', key: 'KIT', delivery: 'auto' } },
            input: { changeRequestId, branch: 'main' },
            // The merge ahead of it moved the target, so the forge refuses it until it catches up.
            outputs: { 'looked#2/caughtUp/level/sync': caughtUp({ from, head: synced }) },
            events: {
              'looked/mergeable': own('change_request.mergeable', { mergeable: true }),
              'looked/approved': own('change_request.approval', { approved: true, head: from, source: 'kitman' }),
              // The approval the clean sync carried to the head it pushed.
              'looked#3/approved': own('change_request.approval', { approved: true, head: synced, source: 'kitman' })
            },
            mergeResults: [refusedBehind, { status: 'merged', revision: `merged-${changeRequestId}` }],
            children: { 'released/release': { status: 'deployed', reason: 'deployed', tag: `v1.${index}.0` } },
            claimed: turnFor(changeRequestId),
            onMerge: () => void timeline.push(`${changeRequestId} asks to merge`)
          }
        )
      })

      const aheadLetsGo = Effect.gen(function* () {
        while (waiting.length < 3) yield* Effect.yieldNow
        timeline.push('cr-0 lets go')
        yield* handOn
      })

      const [runs] = await Effect.runPromise(
        Effect.all([Effect.all(conducted, { concurrency: 'unbounded' }), aheadLetsGo], { concurrency: 'unbounded' })
      )

      for (const run of runs) {
        expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked#2/caughtUp/level/sync'])
        expect(run.childLaunches.map(child => child.step)).toEqual(['released/release'])
        expect(run.approvals).toEqual([expect.objectContaining({ carries: 'looked#2/caughtUp/level/sync' })])
        expect(run.steps.find(step => step.name === 'looked/mergedOnTurn/turn')).toMatchObject({
          result: { status: 'granted', resource: 'merge:repo-1:main' }
        })
      }

      // Each waits its turn, then syncs and merges while it holds it, and the next one goes only once it lets go.
      expect(timeline).toEqual([
        'cr-1 waits for cr-0',
        'cr-2 waits for cr-0',
        'cr-3 waits for cr-0',
        'cr-0 lets go',
        'cr-1 holds',
        'cr-1 asks to merge',
        'cr-1 asks to merge',
        'cr-1 lets go',
        'cr-2 holds',
        'cr-2 asks to merge',
        'cr-2 asks to merge',
        'cr-2 lets go',
        'cr-3 holds',
        'cr-3 asks to merge',
        'cr-3 asks to merge',
        'cr-3 lets go'
      ])
    })
  })

  describe('held, not merged', () => {
    const behind = (pipeline: PipelineStatus): PipelineStatus => ({ ...pipeline, needsRebase: true })
    const level = (pipeline: PipelineStatus): PipelineStatus => ({ ...pipeline, behind: false })

    const needRebase = event('change_request.mergeable', {
      changeRequestId: 'cr-1',
      mergeable: false,
      mergeState: 'need_rebase'
    })

    it.each([{ fullAuto: false }, { fullAuto: true }])(
      'ends ready at once on a level, green and approved ChangeRequest, asking nothing and merging nothing (full auto: $fullAuto)',
      async ({ fullAuto }) => {
        const run = await Effect.runPromise(
          conductorOn([level({ ...green('h1'), approved: 'h1' })], {
            fullAuto,
            input: { hold: true },
            events: { 'looked/mergeable': landed['looked/mergeable'], 'looked/approved': kitmanApprovedAt('h1') }
          })
        )

        expect(output(run.result)).toMatchObject({ status: 'ready' })
        expect(run.agentLaunches).toEqual([])
        // Read once more after the wait for its approval, in case the target moved meanwhile.
        expect(run.steps.map(step => step.name)).toEqual([
          'looked/pipeline',
          'looked/outOfQueue/queue',
          'looked/answered/threads',
          'looked/mergeable',
          'looked/approved',
          'looked/heldReady/held'
        ])
        expect(run.pipelineReads).toEqual([
          { changeRequestId: 'cr-1', behind: true },
          { changeRequestId: 'cr-1', behind: true }
        ])
        expect(run.questions).toEqual([])
        expect(run.merges).toEqual([])
        expect(run.childLaunches).toEqual([])
        // Holding the branch while it waits, it wakes on a conflict Kitman records, to settle that itself.
        expect(run.waits.find(wait => wait.step === 'looked/approved')?.or).toContainEqual({
          event: 'delivery.conflicted',
          filter: { changeRequestId: 'cr-1' }
        })
      }
    )

    it.each([
      { why: 'the read says it is behind', first: behind(green(before)), events: {} },
      {
        why: 'its branch lacks the head of a target the forge would merge it into as it is',
        first: { ...green(before), behind: true },
        events: {}
      },
      { why: 'the forge says it needs a rebase', first: green(before), events: { 'looked/mergeable': needRebase } }
    ])(
      'merges the target in when $why, on no turn, and ends ready once the new head is green and approved',
      async ({ first, events }) => {
        const run = await Effect.runPromise(
          conductorOn([first, { head: after, status: 'running', source: 'forge', jobs: [] }, level(green(after))], {
            fullAuto: true,
            input: { hold: true, branch: 'main' },
            outputs: { 'looked/caughtUp/level/sync': caughtUp({}) },
            events: {
              'looked/approved': kitmanApprovedAt(before),
              ...events,
              'looked#2/green/moved:1': event('change_request.pipeline', { changeRequestId: 'cr-1', head: after }),
              'looked#3/mergeable': landed['looked/mergeable'],
              'looked#3/approved': kitmanApprovedAt(after)
            }
          })
        )

        const names = run.steps.map(step => step.name)

        expect(output(run.result)).toMatchObject({ status: 'ready' })
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked/caughtUp/level/sync'])
        expect(names.filter(name => /\/(?:turn|pass-turn)$/u.test(name))).toEqual([])
        expect(names.filter(name => /^looked(#\d+)?\/merge(able)?$/u.test(name))).toEqual(
          names.filter(name => name.endsWith('/mergeable'))
        )
        expect(run.merges).toEqual([])
      }
    )

    it.each([
      { why: 'fails', status: 'failed' as const, jobs: [{ name: 'test', status: 'failed' as const }] },
      { why: 'passes', status: 'success' as const, jobs: [] }
    ])(
      'catches up first when the pipeline it waited for $why on a head that fell behind meanwhile',
      async ({ status, jobs }) => {
        const run = await Effect.runPromise(
          conductorOn(
            [
              level({ head: before, status: 'running', source: 'forge', jobs: [] }),
              { head: before, status, source: 'forge', jobs, behind: true },
              { head: after, status: 'running', source: 'forge', jobs: [] },
              level(green(after))
            ],
            {
              fullAuto: true,
              behindWhenAsked: true,
              input: { hold: true, branch: 'main' },
              outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}) },
              events: {
                'looked/green/moved:1': event('change_request.pipeline', { changeRequestId: 'cr-1', head: before }),
                'looked#3/green/moved:1': event('change_request.pipeline', { changeRequestId: 'cr-1', head: after }),
                'looked#4/mergeable': landed['looked/mergeable'],
                'looked#4/approved': kitmanApprovedAt(after)
              }
            }
          )
        )

        expect(run.agentLaunches.map(launch => launch.step)[0]).toBe('looked#2/caughtUp/level/sync')
        expect(run.pipelineReads.every(request => request.behind === true)).toBe(true)
        expect(run.merges).toEqual([])
      }
    )

    it('names the tests verify never ran, not an approval, when the forge cannot say whether an unapproved head is level', async () => {
      const unran = { ...green(before), reviewed: { review: 'review-run-1', notRun: ['e2e: not configured'] } }

      const run = await Effect.runPromise(
        conductorOn([unran, unran], {
          fullAuto: true,
          input: { hold: true, branch: 'main' },
          events: { 'looked#2/mergeable': landed['looked/mergeable'] }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: `Not known to be level with main and green at ${before}, reviewed with nothing blocking, but not approved: verify never ran e2e: not configured`
      })
      expect(run.merges).toEqual([])
    })

    it('ends as needs you, asking nothing, when a head is reviewed but unapproved as verify never ran some tests', async () => {
      const unran = level({ ...green(before), reviewed: { review: 'review-run-1', notRun: ['e2e: not configured'] } })

      const run = await Effect.runPromise(
        conductorOn([unran, unran], {
          fullAuto: true,
          input: { hold: true },
          events: { 'looked#2/mergeable': landed['looked/mergeable'] }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: expect.stringContaining('e2e: not configured')
      })
      expect(run.questions).toEqual([])
      expect(run.approvals).toEqual([])
      expect(run.merges).toEqual([])
    })

    it('catches up when the target moved while it waited for the approval, instead of ending ready', async () => {
      const run = await Effect.runPromise(
        conductorOn(
          [
            green(before),
            { ...green(before), behind: true },
            { head: after, status: 'running', source: 'forge', jobs: [] },
            level(green(after))
          ],
          {
            fullAuto: true,
            input: { hold: true, branch: 'main' },
            outputs: { 'looked#2/caughtUp/level/sync': caughtUp({}) },
            events: {
              'looked/mergeable': landed['looked/mergeable'],
              'looked/approved': kitmanApprovedAt(before),
              'looked#3/green/moved:1': event('change_request.pipeline', { changeRequestId: 'cr-1', head: after }),
              'looked#4/mergeable': landed['looked/mergeable'],
              'looked#4/approved': kitmanApprovedAt(after)
            }
          }
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'ready', reason: expect.stringContaining(after) })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['looked#2/caughtUp/level/sync'])
      expect(run.merges).toEqual([])
    })

    it('ends as needs you, asking nothing, when the forge cannot say whether a green and approved head is level', async () => {
      const run = await Effect.runPromise(
        conductorOn([{ ...green('h1'), approved: 'h1' }], {
          fullAuto: true,
          input: { hold: true, branch: 'main' },
          events: { 'looked/mergeable': landed['looked/mergeable'], 'looked/approved': kitmanApprovedAt('h1') }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: 'Green and approved at h1, but the forge could not say whether it is level with main'
      })
      expect(run.questions).toEqual([])
      expect(run.merges).toEqual([])
    })

    it('ends as needs you, not back to Build, when the forge still says it is behind at a head the sync merged into', async () => {
      const run = await Effect.runPromise(
        conductorOn([behind(green(before))], {
          input: { hold: true, branch: 'main', taskId: 'task-1' },
          outputs: { 'looked/caughtUp/level/sync': { status: 'up_to_date' } }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: expect.stringContaining(`The forge still says ${before} needs main merged in`)
      })
      expect(output(run.result)).not.toHaveProperty('handBack')
      expect(output(run.result)).not.toHaveProperty('conflicts')
      expect(run.merges).toEqual([])
    })

    it('ends as needs you, naming the files, when merging the target in conflicts', async () => {
      const run = await Effect.runPromise(
        conductorOn([behind(green(before))], {
          input: { hold: true, branch: 'main' },
          outputs: {
            'looked/caughtUp/level/sync': {
              status: 'conflict',
              files: ['a.ts', 'b.ts'],
              reason: 'Both sides rewrote parse'
            }
          }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: 'Merging main in conflicts on a.ts, b.ts: Both sides rewrote parse',
        conflicts: ['a.ts', 'b.ts']
      })
      expect(output(run.result)).not.toHaveProperty('handBack')
      expect(run.merges).toEqual([])
    })
  })
  describe('a failing check no change to the code turns green', () => {
    const unsigned = ['c0c0f63d5', 'd6a3c4f08']
    const dco = { name: 'DCO', status: 'failed' } as const
    const platform = { name: 'platform', status: 'success' } as const
    const missingSignOff = { checks: ['DCO'], commits: unsigned }

    const failing = (head: string, more: Partial<PipelineStatus>): PipelineStatus => ({
      ...mergeableAt(head),
      status: 'failed',
      ...more
    })

    it('starts no ci-fix for a missing sign-off alone, and names the check and the commits', async () => {
      const run = await Effect.runPromise(
        conductorOn([failing('h1', { jobs: [platform, dco], missingSignOff })], {
          fullAuto: true,
          input: { merge: true, branch: 'main' }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason:
          'DCO fails at h1: c0c0f63d5, d6a3c4f08 have no sign-off, and no change to the code adds one. Sign them off, as `git rebase --signoff` does, and push',
        fixRounds: 0
      })
      expect(output(run.result)).not.toHaveProperty('handBack')
      expect(run.agentLaunches).toEqual([])
      expect(run.merges).toEqual([])
    })

    it('names the check when the commits could not be read', async () => {
      const run = await Effect.runPromise(
        conductorOn([failing('h1', { jobs: [dco], missingSignOff: { checks: ['DCO'] } })])
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: expect.stringContaining('DCO fails at h1: a commit has no sign-off')
      })
      expect(run.agentLaunches).toEqual([])
    })

    it('leaves a missing sign-off out of the ci-fix of another failure, and stops at it once that is fixed', async () => {
      const run = await Effect.runPromise(
        conductorOn(
          [
            failing(before, {
              jobs: [{ name: 'test', status: 'failed', logTail: 'FAIL a.test.ts' }, dco],
              missingSignOff
            }),
            failing(fixed, { jobs: [{ name: 'test', status: 'success' }, dco], missingSignOff })
          ],
          { fullAuto: true, outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed the test' } } }
        )
      )

      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['ciFixed/ci-fix'])
      expect(run.agentLaunches[0]?.prompt).toContain('### test')
      expect(run.agentLaunches[0]?.prompt).not.toContain('DCO')
      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: expect.stringContaining(`DCO fails at ${fixed}`),
        fixRounds: 1
      })
    })

    it('lands past a failing check the target does not require, and names it with the commits in its result', async () => {
      const read = failing('h1', {
        jobs: [platform, dco],
        unrequired: { checks: ['DCO'], status: 'success' },
        missingSignOff
      })

      const run = await Effect.runPromise(
        conductorOn([read], {
          input: { merge: true, branch: 'main' },
          events: { 'looked/approved': kitmanApprovedAt('h1') }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'merged',
        reason:
          'Merged at merged-1. DCO failed at h1, which main does not require; c0c0f63d5, d6a3c4f08 have no sign-off',
        fixRounds: 0,
        unrequired: [{ head: 'h1', checks: ['DCO'], unsigned }]
      })
      expect(output(run.result)).not.toHaveProperty('handBack')
      expect(run.agentLaunches).toEqual([])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
    })

    it('tells the person it asks to merge what fails that the target does not require', async () => {
      const read = failing('h1', { jobs: [platform, dco], unrequired: { checks: ['DCO'], status: 'success' } })

      const run = await Effect.runPromise(
        conductorOn([read], {
          input: { branch: 'main' },
          events: { 'looked/approved': kitmanApprovedAt('h1') },
          answers: { 'looked/merge': 'wait' }
        })
      )

      expect(run.questions.find(question => question.step === 'looked/merge')?.prompt).toBe('Merge cr-1 into main?')
      expect(run.questions.find(question => question.step === 'looked/merge')?.decision?.blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'table',
            rows: expect.arrayContaining([['Unrequired failures', 'DCO failed at h1, which main does not require']])
          })
        ])
      )
    })

    it('does not hand back for a check the target does not require, whatever fails in it', async () => {
      const e2e = { name: 'e2e', status: 'failed', logTail: 'FAIL e2e.test.ts' } as const

      const run = await Effect.runPromise(
        conductorOn([failing('h1', { jobs: [platform, e2e], unrequired: { checks: ['e2e'], status: 'success' } })], {
          input: { merge: true, branch: 'main' },
          events: { 'looked/approved': kitmanApprovedAt('h1') }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'merged',
        reason: 'Merged at merged-1. e2e failed at h1, which main does not require',
        unrequired: [{ head: 'h1', checks: ['e2e'] }]
      })
      expect(run.agentLaunches).toEqual([])
    })

    it('waits for the required checks before it lands past one that is not', async () => {
      const unrequired = { checks: ['DCO'], status: 'running' } as const

      const run = await Effect.runPromise(
        conductorOn(
          [
            failing('h1', { jobs: [dco], unrequired, missingSignOff }),
            failing('h1', { jobs: [platform, dco], unrequired: { ...unrequired, status: 'success' }, missingSignOff })
          ],
          {
            input: { merge: true, branch: 'main' },
            events: {
              'looked/green/moved:1': event('change_request.pipeline', { changeRequestId: 'cr-1', head: 'h1' }),
              'looked#2/approved': kitmanApprovedAt('h1')
            }
          }
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', passes: 2 })
      expect(run.steps.map(step => step.name).slice(0, 3)).toEqual([
        'looked/pipeline',
        'looked/outOfQueue/queue',
        'looked/green/moved:1'
      ])
    })

    it('fixes only the required failure beside one the target does not require', async () => {
      const e2e = { name: 'e2e', status: 'failed', logTail: 'FAIL e2e.test.ts' } as const
      const broken = { name: 'platform', status: 'failed', logTail: 'FAIL a.test.ts' } as const
      const unrequired = { checks: ['e2e'], status: 'failed' } as const

      const run = await Effect.runPromise(
        conductorOn(
          [failing(before, { jobs: [broken, e2e], unrequired }), failing(fixed, { jobs: [broken, e2e], unrequired })],
          {
            fullAuto: true,
            input: { branch: 'main' },
            outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Tried' } }
          }
        )
      )

      expect(run.agentLaunches[0]?.prompt).not.toContain('e2e')
      expect(output(run.result)).toMatchObject({
        status: 'handed_back',
        unrequired: [{ head: fixed, checks: ['e2e'] }],
        handBack: { words: expect.not.stringContaining('e2e') }
      })
    })
  })

  describe('a Run that would end partial with its ChangeRequest open', () => {
    it('stops its ci-fix loop after a bounded number of rounds, whatever each round answered, and says why', async () => {
      const heads = Array.from({ length: 20 }, (_, index) => `h${index + 1}`)

      const run = await Effect.runPromise(
        conductorOn(heads.map(red), {
          fullAuto: true,
          outputs: Object.fromEntries(
            heads.map((_, index) => [
              index === 0 ? 'ciFixed/ci-fix' : `ciFixed#${index + 1}/ci-fix`,
              { verdict: 'flaky', summary: 'Passed when run again' }
            ])
          )
        })
      )

      const ciFixes = run.agentLaunches.filter(launch => launch.step.endsWith('/ci-fix'))

      expect(output(run.result)).toMatchObject({
        status: 'handed_back',
        reason: expect.stringContaining('after 3 ci-fix rounds')
      })
      expect(ciFixes).toHaveLength(3)
    })

    it('goes on to land when the failing job passed when the ci-fix re-ran it and nothing changed', async () => {
      const failed: PipelineStatus = {
        head: 'h1',
        status: 'failed',
        source: 'reported',
        jobs: [{ name: 'platform-quality', status: 'failed' }]
      }

      const run = await Effect.runPromise(
        conductorOn([failed], {
          input: { merge: true },
          outputs: { 'ciFixed/ci-fix': passedAgainAt('h1', ['platform-quality']) },
          events: {
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#2/approved': kitmanApprovedAt('h1'),
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#3/approved': kitmanApprovedAt('h1')
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
    })

    const failingAgain = 'looked/failureRechecked/failing-again'

    const slowOnRunner: PipelineStatus = {
      head: 'h1',
      status: 'failed',
      source: 'reported',
      jobs: [{ name: 'platform-quality', status: 'failed', logTail: 'FAIL a.test.ts' }],
      runnerChecks: ['platform-quality']
    }

    it('lands on its turn, with no ci-fix, a head whose check passes alone after it only timed out under overload', async () => {
      const run = await Effect.runPromise(
        conductorOn([slowOnRunner, { ...green('h1'), source: 'reported', runnerChecks: ['platform-quality'] }], {
          input: { merge: true },
          verifications: {
            [failingAgain]: timedOutAt(60, failsAgainAt('h1')),
            [`${failingAgain}-alone`]: passedAgainOn('h1')
          },
          events: {
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#2/approved': kitmanApprovedAt('h1'),
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#3/approved': kitmanApprovedAt('h1')
          }
        })
      )

      expect(run.verifyLaunches).toContainEqual(
        expect.objectContaining({ step: `${failingAgain}-alone`, revision: 'h1', resourceClass: 'exclusive' })
      )
      expect(run.reports).toEqual([{ changeRequestId: 'cr-1', verification: `${failingAgain}-alone` }])
      expect(run.agentLaunches).toEqual([])
      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
    })

    it('stops for a person, naming the overload, when the check times out alone on a Runner still overloaded', async () => {
      const slow = timedOutAt(60, failsAgainAt('h1'))

      const run = await Effect.runPromise(
        conductorOn([slowOnRunner], {
          input: { merge: true },
          verifications: { [failingAgain]: slow, [`${failingAgain}-alone`]: slow }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: expect.stringContaining('the Runner was overloaded, at a load of 60 on 24 cores'),
        fixRounds: 0
      })
      expect(run.agentLaunches).toEqual([])
    })

    it('runs what only timed out alone when a check the pipeline does not call failing fails beside it', async () => {
      const both = { ...slowOnRunner, runnerChecks: ['platform-quality', 'lint'] }
      const slow = timedOutAt(60, failsAgainAt('h1'))
      const beside = { ...slow, checks: [...slow.checks, ...failsAgainAt('h1', 'lint').checks] }

      const run = await Effect.runPromise(
        conductorOn([both], {
          input: { merge: true },
          verifications: { [failingAgain]: beside, [`${failingAgain}-alone`]: beside }
        })
      )

      expect(run.verifyLaunches.map(({ step }) => step)).toContain(`${failingAgain}-alone`)
      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: expect.stringContaining('the Runner was overloaded')
      })
    })

    const withLint = ['platform-quality', 'lint']
    const besideLint: PipelineStatus = { ...slowOnRunner, runnerChecks: withLint }

    /** The pipeline's failing check passes there, and `lint`, which it does not call failing, only timed out. */
    const onlyLintTimedOut = timedOutAt(60, {
      ...failsAgainAt('h1', 'lint'),
      checks: [...passedAgainOn('h1').checks, ...failsAgainAt('h1', 'lint').checks]
    })

    it('fixes nothing when only a check the pipeline does not call failing timed out under overload, and passes alone', async () => {
      const run = await Effect.runPromise(
        conductorOn([besideLint, { ...green('h1'), source: 'reported', runnerChecks: withLint }], {
          input: { merge: true },
          verifications: { [failingAgain]: onlyLintTimedOut, [`${failingAgain}-alone`]: passedAgainOn('h1') },
          events: {
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#2/approved': kitmanApprovedAt('h1'),
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#3/approved': kitmanApprovedAt('h1')
          }
        })
      )

      expect(run.reports).toEqual([{ changeRequestId: 'cr-1', verification: `${failingAgain}-alone` }])
      expect(run.agentLaunches).toEqual([])
      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
    })

    it('names the overload when only a check the pipeline does not call failing times out alone too', async () => {
      const run = await Effect.runPromise(
        conductorOn([besideLint], {
          input: { merge: true },
          verifications: { [failingAgain]: onlyLintTimedOut, [`${failingAgain}-alone`]: onlyLintTimedOut }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: expect.stringContaining('the Runner was overloaded, at a load of 60 on 24 cores'),
        fixRounds: 0
      })
      expect(run.agentLaunches).toEqual([])
    })

    it('calls no target red for a check that only timed out there under overload', async () => {
      const run = await Effect.runPromise(
        conductorOn([{ ...slowOnRunner, target: { branch: 'main', head: 'e'.repeat(40), jobs: [] } }, green('h1')], {
          input: { merge: true, branch: 'main' },
          verifications: {
            'looked/targetChecked/target-check': timedOutAt(60, failsAgainAt('e'.repeat(40))),
            [failingAgain]: passedAgainOn('h1')
          },
          events: {
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#2/approved': kitmanApprovedAt('h1')
          }
        })
      )

      expect(run.steps.some(({ name }) => name.endsWith('/below') || name.endsWith('/target-red'))).toBe(false)
      expect(run.followUps).toEqual([])
      expect(output(run.result)).toMatchObject({ status: 'merged' })
    })

    it('ends a ci-fix Onward without agent work when the failing check passes at the current head', async () => {
      const staleFailure: PipelineStatus = {
        head: 'h1',
        status: 'failed',
        source: 'reported',
        jobs: [{ name: 'platform-quality', status: 'failed', logTail: 'FAIL a.test.ts' }],
        runnerChecks: ['platform-quality']
      }

      const run = await Effect.runPromise(
        conductorOn([staleFailure, { ...green('h1'), source: 'reported', runnerChecks: ['platform-quality'] }], {
          input: { merge: true },
          events: {
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#2/approved': kitmanApprovedAt('h1'),
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#3/approved': kitmanApprovedAt('h1')
          }
        })
      )

      expect(run.agentLaunches.filter(launch => launch.step.endsWith('/ci-fix'))).toEqual([])
      expect(run.verifyLaunches.some(launch => launch.step.endsWith('failureRechecked/failing-again'))).toBe(true)
      expect(run.verifyLaunches).toContainEqual({
        step: 'looked/failureRechecked/failing-again',
        revision: 'h1',
        checks: ['platform-quality'],
        rerunFailed: true
      })
      expect(run.reports).toContainEqual({
        changeRequestId: 'cr-1',
        verification: 'looked/failureRechecked/failing-again'
      })
      expect(run.notes).toEqual([
        'Conductor ran no ci-fix: platform-quality passed at h1 when Kitman ran them again there, so the failure was stale'
      ])
      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
    })

    const failingOnRunnerAt = (head: string): PipelineStatus => ({
      head,
      status: 'failed',
      source: 'reported',
      jobs: [{ name: 'platform-quality', status: 'failed', logTail: 'FAIL a.test.ts' }],
      runnerChecks: ['platform-quality']
    })

    it('checks a failure is stale before the round limit, so a spent ci-fix round hands nothing back', async () => {
      const run = await Effect.runPromise(
        conductorOn(
          [
            failingOnRunnerAt(before),
            failingOnRunnerAt(fixed),
            { ...green(fixed), source: 'reported', runnerChecks: ['platform-quality'] }
          ],
          {
            input: { merge: true },
            outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Fixed a.test.ts' } },
            verifications: { 'looked/failureRechecked/failing-again': failsAgainAt(before) },
            events: Object.fromEntries(
              ['looked#2', 'looked#3', 'looked#4'].flatMap(look => [
                [`${look}/mergeable`, landed['looked/mergeable']],
                [`${look}/approved`, kitmanApprovedAt(fixed)]
              ])
            )
          }
        )
      )

      const steps = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(steps).not.toContain('roundAllowed#2/rounds')
      expect(run.agentLaunches.filter(launch => launch.step.endsWith('/ci-fix')).map(launch => launch.step)).toEqual([
        'ciFixed/ci-fix'
      ])
      expect(run.reports).toContainEqual({
        changeRequestId: 'cr-1',
        verification: 'looked/failureRechecked/failing-again'
      })
    })

    it('records what it tried and what still fails when a ci-fix of a failure the Runner confirmed runs past its budget', async () => {
      const run = await Effect.runPromise(
        conductorOn([failingOnRunnerAt('h1')], {
          verifications: { 'looked/failureRechecked/failing-again': failsAgainAt('h1') },
          outputs: { 'ciFixed/ci-fix': scriptedFailure('The Step ran past its time budget') }
        })
      )

      const tried =
        'running platform-quality again on the Runner, which failed again, then an agent fixing it for 45 minutes, which pushed nothing'

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: `Step "ciFixed/ci-fix" ran past its 45 minutes budget after ${tried}; still failing at h1: platform-quality (a.test.ts > parses)`
      })
      expect(run.notes).toEqual([
        "Conductor's ci-fix at h1 fixes platform-quality (a.test.ts > parses)",
        `Conductor's ci-fix at h1 ran past its 45 minutes budget. It tried ${tried}. Still failing at h1: platform-quality (a.test.ts > parses)`
      ])
    })

    it("keeps the flake check in the ci-fix's prompt when the Runner's rerun fails none of the pipeline's failing checks", async () => {
      const run = await Effect.runPromise(
        conductorOn([failingOnRunnerAt('h1')], {
          verifications: { 'looked/failureRechecked/failing-again': failsAgainAt('h1', 'lint') },
          outputs: { 'ciFixed/ci-fix': scriptedFailure('The Step ran past its time budget') }
        })
      )

      expect(run.agentLaunches[0]?.prompt).toContain('Run each failing job once more')
      expect(run.agentLaunches[0]?.prompt).not.toContain('failed again, so this is no flake')
      expect(run.notes[0]).toBe("Conductor's ci-fix at h1 fixes platform-quality (a.test.ts)")
    })

    it('comments on the ChangeRequest what a ci-fix fixes and why it stopped when the Task note fails', async () => {
      const run = await Effect.runPromise(
        conductorOn([red('h1')], {
          noteRefused: true,
          outputs: { 'ciFixed/ci-fix': scriptedFailure('The Step ran past its time budget') }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'needs_you' })
      expect(run.comments.map(comment => comment.body)).toEqual([
        "Conductor's ci-fix at h1 fixes test (a.test.ts)",
        "Conductor's ci-fix at h1 ran past its 45 minutes budget. It tried an agent fixing it for 45 minutes, which pushed nothing. Still failing at h1: test (a.test.ts)"
      ])
    })

    const reportedFailure = (jobs: readonly string[]): PipelineStatus => ({
      head: 'h1',
      status: 'failed',
      source: 'reported',
      jobs: jobs.map(name => ({ name, status: 'failed' as const }))
    })

    it.each([
      [
        'passed only one of two failing jobs',
        reportedFailure(['platform-quality', 'lint']),
        passedAgainAt('h1', ['platform-quality'])
      ],
      [
        'ran them at another revision',
        reportedFailure(['platform-quality']),
        passedAgainAt('h0', ['platform-quality'])
      ],
      ['named no rerun', reportedFailure(['platform-quality']), { verdict: 'flaky', summary: 'Passed here' }],
      [
        'answered for a canceled report that names no job',
        { ...reportedFailure([]), status: 'canceled' as const },
        passedAgainAt('h1', [])
      ]
    ])('does not land when the ci-fix %s', async (_, failed, flaky) => {
      const run = await Effect.runPromise(
        conductorOn([failed], {
          input: { merge: true },
          outputs: { 'ciFixed/ci-fix': flaky },
          events: { 'looked#2/mergeable': landed['looked/mergeable'], 'looked#2/approved': kitmanApprovedAt('h1') }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'needs_you' })
      expect(run.merges).toEqual([])
    })

    it.each([
      ['the forge fails a check at that head', { ...red('h1') }],
      ['a newer report fails another job', reportedFailure(['lint'])],
      ['a newer report is canceled', { ...reportedFailure([]), status: 'canceled' as const }]
    ])('does not land a head a rerun cleared once %s', async (_, newer) => {
      const run = await Effect.runPromise(
        conductorOn([reportedFailure(['platform-quality']), newer], {
          input: { merge: true },
          outputs: {
            'ciFixed/ci-fix': passedAgainAt('h1', ['platform-quality']),
            'ciFixed#2/ci-fix': passedAgainAt('h1', ['platform-quality'])
          },
          events: {
            'looked#2/mergeable': landed['looked/mergeable'],
            'looked#2/approved': kitmanApprovedAt('h1'),
            'looked#3/mergeable': landed['looked/mergeable'],
            'looked#3/approved': kitmanApprovedAt('h1')
          }
        })
      )

      expect(run.merges).toEqual([])
    })
  })

  describe('merge decision schema, Look pairs and withdrawal', () => {
    const look = [
      {
        surface: 'web',
        commit: 'h1',
        outcome: 'looked' as const,
        pairs: [
          {
            target: 'inbox-empty',
            variant: 'desktop',
            before: 'file-before-1',
            after: 'file-after-1'
          },
          {
            target: 'header',
            variant: 'mobile',
            after: 'file-after-2',
            cause: 'expected_absent' as const
          }
        ],
        findings: []
      }
    ]

    const findings = [
      {
        id: 'look:inbox-empty',
        severity: 'minor',
        source: 'look' as const,
        detail: 'Padding is tight on mobile',
        settlement: 'filed in KIT-999'
      },
      {
        id: 'src/a.ts:12',
        severity: 'major',
        source: 'review' as const,
        detail: 'Missing null guard',
        settlement: 'withdrawn'
      }
    ]

    const jobs = [
      { name: 'test', status: 'success' as const },
      { name: 'lint', status: 'success' as const }
    ]

    it('asks "Merge !N into <branch>?" with checks, review verdict, Look before-after pairs and findings', async () => {
      const run = await Effect.runPromise(
        conductorOn([{ ...green('h1'), jobs, approved: 'h1' }], {
          input: {
            branch: 'main',
            changeRequestNumber: '42',
            builtHead: 'h1',
            look,
            findings
          },
          events: {
            'looked/mergeable': landed['looked/mergeable'],
            'looked/approved': event('change_request.approval', {
              changeRequestId: 'cr-1',
              approved: true,
              source: 'kitman',
              head: 'h1',
              reviewId: 'review-42'
            })
          },
          answers: { 'looked/merge': 'wait' }
        })
      )

      const asked = run.questions.find(question => question.step === 'looked/merge')

      expect(asked?.prompt).toBe('Merge !42 into main?')
      expect(asked?.decision?.options).toEqual([
        expect.objectContaining({ id: 'merge', action: 'Merge !42' }),
        expect.objectContaining({ id: 'wait' })
      ])
      expect(asked?.decision?.recommendation).toMatchObject({ option: 'merge' })
      expect(asked?.decision?.unanswered).toEqual({ waits: true })
      expect(asked?.decision?.blocks).toEqual([
        {
          kind: 'table',
          columns: ['Check', 'Result'],
          rows: [
            ['test', 'success'],
            ['lint', 'success'],
            ['Head', 'h1']
          ]
        },
        {
          kind: 'table',
          columns: ['Field', 'Value'],
          rows: [
            ['Verdict', 'Approved'],
            ['Approval', 'review-42'],
            ['Head', 'h1'],
            ['Target', 'main']
          ]
        },
        {
          kind: 'before-after',
          pairs: [
            { target: 'inbox-empty', variant: 'desktop', before: 'file-before-1', after: 'file-after-1' },
            { target: 'header', variant: 'mobile', after: 'file-after-2', note: 'expected_absent' }
          ]
        },
        {
          kind: 'table',
          columns: ['Finding', 'Source', 'Severity', 'Settlement'],
          rows: [
            ['look:inbox-empty: Padding is tight on mobile', 'look', 'minor', 'filed in KIT-999'],
            ['src/a.ts:12: Missing null guard', 'review', 'major', 'withdrawn']
          ]
        }
      ])
    })

    it('omits the before-after block and Build findings when the head moved past builtHead or no Look pairs exist', async () => {
      const stale = await Effect.runPromise(
        conductorOn([{ ...green('h2'), jobs, approved: 'h2' }], {
          input: { branch: 'main', changeRequestNumber: '42', builtHead: 'h1', look, findings },
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          answers: { 'looked/merge': 'wait' }
        })
      )

      const staleBlocks = stale.questions.find(question => question.step === 'looked/merge')?.decision?.blocks ?? []

      expect(staleBlocks.some(block => block.kind === 'before-after')).toBe(false)
      expect(staleBlocks.some(block => block.kind === 'table' && block.columns[0] === 'Finding')).toBe(false)

      const noLook = await Effect.runPromise(
        conductorOn([{ ...green('h1'), jobs, approved: 'h1' }], {
          input: { branch: 'main', changeRequestNumber: '42', builtHead: 'h1' },
          events: { 'looked/mergeable': landed['looked/mergeable'] },
          answers: { 'looked/merge': 'wait' }
        })
      )

      const noLookBlocks = noLook.questions.find(question => question.step === 'looked/merge')?.decision?.blocks ?? []

      expect(noLookBlocks.some(block => block.kind === 'before-after')).toBe(false)
    })

    it.each([
      [{ merged: true }, { status: 'merged', reason: 'Someone else merged the ChangeRequest' }],
      [{ merged: false }, { status: 'needs_you', reason: 'The ChangeRequest was closed' }]
    ])('withdraws the merge Question when the ChangeRequest closes with %o', async (closing, ended) => {
      const run = await Effect.runPromise(
        conductorOn([green('h1')], {
          input: { branch: 'main', changeRequestNumber: '42' },
          first: { 'looked/answeredOrClosed': 'closed' },
          events: {
            'looked/mergeable': landed['looked/mergeable'],
            'looked/approved': kitmanApprovedAt('h1'),
            'looked/closed': event('change_request.closed', { changeRequestId: 'cr-1', ...closing })
          }
        })
      )

      expect(output(run.result)).toMatchObject(ended)
      expect(new Set(run.stopped.map(launch => launch.step))).toEqual(new Set(['looked/merge']))
      expect(run.questions.map(question => question.step)).toEqual(['looked/merge'])
    })
  })
})
