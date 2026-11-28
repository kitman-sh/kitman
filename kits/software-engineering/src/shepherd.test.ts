import { describe, expect, it } from 'bun:test'
import {
  type ApproveChangeRequestRequest,
  type ApproveChangeRequestResult,
  scriptedFailure,
  testLoop,
  unansweredQuestionReason,
  type CommentRequest,
  type MergeResult,
  type PipelineStatus,
  type ReviewThreads
} from '@kitman-sh/sdk/loop'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import shepherd from './shepherd'

const green = (head: string): PipelineStatus => ({ head, status: 'success', source: 'forge', jobs: [] })

const red = (head: string): PipelineStatus => ({
  head,
  status: 'failed',
  source: 'forge',
  jobs: [{ name: 'test', status: 'failed', logTail: 'FAIL a.test.ts' }]
})

type ApprovalRequest = typeof ApproveChangeRequestRequest.Type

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

const landed = {
  'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
  'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
}

const epic = {
  taskId: 'task-epic',
  key: 'KIT-1',
  branch: 'feature/KIT-1',
  defaultBranch: 'master',
  subTasksDone: false,
  done: false
}

/** Runs Shepherd with pipelines and threads read in turn, the last one repeating. */
const shepherdOn = (
  pipelines: readonly PipelineStatus[],
  script: Omit<Parameters<typeof testLoop>[1], 'input' | 'activities'> & {
    readonly input?: {
      readonly changeRequestId?: string
      readonly taskId?: string
      readonly merge?: boolean
      readonly maxCycles?: number
      readonly notRun?: readonly string[]
      readonly branch?: string
      readonly continuing?: {
        readonly changeRequestId: string
        readonly number: string
        readonly url: string
        readonly branch: string
        readonly targetBranch: string
        readonly defaultBranch?: string
      }
      readonly releaseTrigger?: 'merge' | 'milestone' | 'project'
      readonly releaseWhen?: { readonly trigger: 'merge' | 'milestone' | 'project'; readonly layer: string }
      readonly deliveryTarget?: 'default_branch' | 'epic_branch'
      readonly deliversTo?: { readonly target: 'default_branch' | 'epic_branch'; readonly layer: string }
      readonly epic?: typeof epic & { readonly own?: boolean }
    }
    readonly threads?: readonly ReviewThreads['threads'][]
    readonly mergeResults?: readonly MergeResult[]
    readonly approve?: (request: ApprovalRequest) => typeof ApproveChangeRequestResult.Type
    readonly onMerge?: () => void
  } = {}
) => {
  const approvals: ApprovalRequest[] = []
  const comments: (typeof CommentRequest.Type)[] = []
  const merges: { readonly changeRequestId: string; readonly head?: string | undefined }[] = []
  const writeBacks: string[] = []
  const reruns: string[] = []
  const reports: { readonly changeRequestId: string; readonly verification: string }[] = []
  const notes: string[] = []
  let read = 0
  let threadRead = 0

  return testLoop(shepherd, {
    ...script,
    input: { changeRequestId: 'cr-1', ...script.input },
    activities: {
      changeRequestRead: {
        pipeline: () => Effect.sync(() => pipelines[Math.min(read++, pipelines.length - 1)] ?? green('h')),
        reviewThreads: () =>
          Effect.sync(() => ({ threads: script.threads?.[Math.min(threadRead++, script.threads.length - 1)] ?? [] }))
      },
      comment: { run: request => Effect.sync(() => void comments.push(request)) },
      mergeChangeRequest: {
        run: request =>
          Effect.sync((): MergeResult => {
            merges.push(request)
            script.onMerge?.()

            const results = script.mergeResults ?? [{ status: 'merged', revision: 'merged-1' }]

            return results[Math.min(merges.length - 1, results.length - 1)] ?? { status: 'conflict' }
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
      note: { run: request => Effect.sync(() => void notes.push(request.text)) }
    }
  }).pipe(Effect.map(run => ({ ...run, comments, merges, writeBacks, reruns, approvals, reports, notes })))
}

const output = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Shepherd failed: ${String(result.cause)}`)

  return result.value
}

describe('shepherd', () => {
  it("starts on a linked ChangeRequest's failed forge pipeline only in a Team that opts in", () => {
    expect(shepherd.when).toEqual([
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
      shepherdOn([{ head: 'h1', status: 'running', source: 'forge', jobs: [] }, green('h1')], {
        input: { merge: true },
        events: {
          'wait:1': event('change_request.pipeline', { changeRequestId: 'cr-1', head: 'h1', status: 'success' }),
          'mergeable:2': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:2': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        }
      })
    )

    expect(output(run.result)).toEqual({ status: 'merged', reason: 'Merged at merged-1', fixRounds: 0, replies: 0 })
    expect(run.agentLaunches).toEqual([])
    expect(run.steps.map(step => step.name)).toEqual([
      'pipeline:1',
      'wait:1',
      'pipeline:2',
      'threads:2',
      'mergeable:2',
      'approved:2',
      'turn:1',
      'merge-change-request:2',
      'pass-turn:1',
      'write-back',
      'ship'
    ])
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
    expect(run.writeBacks).toEqual(['merged'])
  })

  it('asks a person when the Release it started did not deploy, and still reports the merge', async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        },
        children: { release: { status: 'rolled_back', reason: 'Rolled back to v1.3.2', tag: 'v1.4.0' } },
        answers: { 'release-failed': 'Taken over' }
      })
    )

    // Still merged, as Sweep reads it, and a person is asked about the Release.
    expect(output(run.result)).toMatchObject({ status: 'merged', release: { runStatus: 'rolled_back' } })
    expect(run.steps.map(step => step.name)).toContain('release-failed')

    // Nobody answers it by default, so an unattended full-auto Run waits for a person.
    const unanswered = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        },
        children: { release: { status: 'rolled_back', reason: 'Rolled back to v1.3.2', tag: 'v1.4.0' } }
      })
    )

    expect(Exit.isFailure(unanswered.result)).toBe(true)
  })

  it('asks nobody when a person rejected the Release it started', async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        },
        children: { release: { status: 'rejected', reason: 'Wait for the billing fix', tag: 'v1.4.0' } }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      reason: 'Merged at merged-1; Release: Wait for the billing fix',
      release: { runStatus: 'rejected', tag: 'v1.4.0' }
    })
    expect(run.steps.map(step => step.name)).not.toContain('release-failed')
  })

  it('asks nobody when the Release it started was left undeployed in its own recover Question', async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        },
        children: {
          release: {
            status: 'deploy_failed',
            reason: 'v1.4.0 at merged-1 was left undeployed',
            tag: 'v1.4.0',
            leftUndeployed: true
          }
        }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', release: { runStatus: 'deploy_failed' } })
    expect(run.steps.map(step => step.name)).not.toContain('release-failed')
  })

  it('asks nobody when the Release it started found the revision released already', async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        },
        children: {
          release: { status: 'nothing_to_release', reason: 'merged-1 is already released in v1.4.0', tag: 'v1.4.0' }
        }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      release: { runStatus: 'nothing_to_release', tag: 'v1.4.0' }
    })
    expect(run.steps.map(step => step.name)).not.toContain('release-failed')
  })

  it('asks nobody when the Release it started published a release candidate and did not deploy it', async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        },
        children: {
          release: {
            status: 'published',
            reason: 'v1.4.0-rc.1 at merged-1 was published, not deployed',
            tag: 'v1.4.0-rc.1'
          }
        }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', release: { runStatus: 'published' } })
    expect(run.steps.map(step => step.name)).not.toContain('release-failed')
  })

  it('hands a revision whose Release gate failed to the next Release in full auto, with nobody asked', async () => {
    const gateFailed = (fullAuto: boolean) =>
      Effect.runPromise(
        shepherdOn([green('h1')], {
          fullAuto,
          input: { merge: true },
          answers: { ship: 'Release' },
          events: {
            'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
            'approved:1': event('change_request.approval', {
              changeRequestId: 'cr-1',
              approved: true,
              source: 'kitman'
            })
          },
          children: {
            release: {
              status: 'gate_failed',
              reason: 'The checks fail at merged-1, and again in a fresh checkout: test',
              revision: 'merged-1'
            }
          }
        })
      )

    const run = await gateFailed(true)

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      reason: 'Merged at merged-1; its Release gate failed, so the next Release ships it',
      release: { runStatus: 'gate_failed' }
    })
    expect(run.steps.map(step => step.name)).toContain('release-gate-failed')
    expect(run.steps.map(step => step.name)).not.toContain('release-failed')

    // Outside full auto it waits for a person, as before.
    const attended = await gateFailed(false)

    expect(Exit.isFailure(attended.result)).toBe(true)
    expect(attended.steps.map(step => step.name).at(-1)).toBe('release-gate-failed')
  })

  it('asks nobody when an earlier tag already shipped the merge it released', async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        input: { merge: true },
        answers: { ship: 'Release' },
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        },
        children: {
          release: {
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
    expect(run.steps.map(step => step.name)).not.toContain('release-failed')
  })

  it('merges and starts Release with nobody asked when the Team delivers in full auto', async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman',
            head: 'h1',
            reviewId: 'review-9'
          })
        },
        children: { release: { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' } }
      })
    )

    expect(output(run.result)).toEqual({
      status: 'merged',
      reason: 'Merged at merged-1; Release: v1.4.0 deployed',
      fixRounds: 0,
      replies: 0,
      release: { runStatus: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' }
    })
    expect(run.steps.map(step => step.name)).toContain('merge:1')
    expect(run.childLaunches).toEqual([
      { step: 'release', loop: 'release', input: { revision: 'merged-1', review: 'review-9' } }
    ])
    // Full auto's merge and release record the Kitman review that approved the head, and the head each relied on.
    expect(run.answers).toEqual([
      { step: 'merge:1', value: 'Merge', byAuto: true, evidence: { review: 'review-9', head: 'h1' } },
      { step: 'ship', value: 'Release', byAuto: true, evidence: { review: 'review-9', head: 'merged-1' } }
    ])
  })

  it('merges without starting Release while its Project releases per Milestone, and says so', async () => {
    const releaseWhen = { trigger: 'milestone', layer: 'project' } as const

    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        input: { releaseWhen },
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        }
      })
    )

    expect(output(run.result)).toEqual({
      status: 'merged',
      reason: 'Merged at merged-1; Release runs when its Milestone is done, as its Project says',
      fixRounds: 0,
      replies: 0,
      releaseWhen
    })
    expect(run.steps.map(step => step.name)).not.toContain('ship')
    expect(run.childLaunches).toEqual([])
  })

  it('releases on the merge when the Run overrides its Project, and passes the override to Release', async () => {
    const releaseWhen = { trigger: 'merge', layer: 'run' } as const

    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        input: { releaseTrigger: 'merge', releaseWhen },
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        },
        children: { release: { status: 'deployed', reason: 'v1.4.1 deployed', tag: 'v1.4.1' } }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', releaseWhen, release: { runStatus: 'deployed' } })
    expect(run.childLaunches).toEqual([
      { step: 'release', loop: 'release', input: { revision: 'merged-1', releaseTrigger: 'merge' } }
    ])
  })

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
      shepherdOn([green('h1')], {
        fullAuto: true,
        input: { continuing: onTarget('feature/KIT-2') },
        events: {
          'mergeable:1': event('change_request.mergeable', {
            changeRequestId: 'cr-1',
            mergeable: true
          }),
          'approved:1': event('change_request.approval', {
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
    expect(run.steps.map(step => step.name)).not.toContain('ship')
    expect(run.childLaunches).toEqual([])
  })

  it('starts Release on a merge into the default branch', async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        input: { continuing: onTarget('master') },
        events: {
          'mergeable:1': event('change_request.mergeable', {
            changeRequestId: 'cr-1',
            mergeable: true
          }),
          'approved:1': event('change_request.approval', {
            changeRequestId: 'cr-1',
            approved: true,
            source: 'kitman'
          })
        },
        children: {
          release: {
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
    expect(run.childLaunches).toMatchObject([{ step: 'release', loop: 'release' }])
  })

  it('merges a sub-task into its epic branch and hands the epic to Land epic instead of Release', async () => {
    const deliversTo = { target: 'epic_branch', layer: 'project' } as const

    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        input: {
          deliversTo,
          epic,
          continuing: {
            changeRequestId: 'cr-1',
            number: '12',
            url: 'https://forge.test/mr/12',
            branch: 'feature/KIT-1-KIT-2',
            targetBranch: 'feature/KIT-1'
          }
        },
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        },
        children: { 'land-epic': { status: 'synced', reason: 'feature/KIT-1 is up to date with master' } }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      reason: 'Merged into feature/KIT-1 at merged-1; Release waits for epic KIT-1 to land on master',
      deliversTo,
      epicLanding: { status: 'synced' }
    })
    expect(run.steps.map(step => step.name)).not.toContain('ship')
    expect(run.childLaunches).toEqual([{ step: 'land-epic', loop: 'land-epic', input: { taskId: 'task-epic' } }])
  })

  const subTaskMerge = {
    deliversTo: { target: 'epic_branch', layer: 'project' } as const,
    epic,
    continuing: {
      changeRequestId: 'cr-1',
      number: '12',
      url: 'https://forge.test/mr/12',
      branch: 'feature/KIT-1-KIT-2',
      targetBranch: 'feature/KIT-1'
    }
  }

  const mergeable = {
    'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
    'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
  }

  it('calls Land epic again once the Run that worked the epic branch can have ended', async () => {
    const busy = {
      code: 'task_branch_busy',
      reason: 'Run r-1 is still working on the branch feature/KIT-1; wait for it, or stop it first'
    }

    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        input: subTaskMerge,
        events: mergeable,
        refusedChildren: { 'land-epic': busy },
        children: { 'land-epic:2': { status: 'opened', reason: 'https://forge.test/mr/40 lands KIT-1' } }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      epicLanding: { status: 'opened', reason: 'https://forge.test/mr/40 lands KIT-1' }
    })
    expect(run.waits.find(wait => wait.step === 'land-epic-busy:1')).toMatchObject({
      event: 'change_request.closed',
      filter: { merged: true, targetBranch: 'feature/KIT-1' }
    })
    expect(run.childLaunches).toEqual([{ step: 'land-epic:2', loop: 'land-epic', input: { taskId: 'task-epic' } }])
  })

  it('says so when the epic branch stays busy through every call', async () => {
    const busy = {
      code: 'task_branch_busy',
      reason: 'Run r-1 is still working on the branch feature/KIT-1; wait for it, or stop it first'
    }

    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        input: subTaskMerge,
        events: mergeable,
        refusedChildren: Object.fromEntries(
          ['land-epic', ...[2, 3, 4, 5, 6].map(attempt => `land-epic:${attempt}`)].map(step => [step, busy])
        )
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      epicLanding: { status: 'refused', reason: busy.reason }
    })
    expect(run.waits.filter(wait => wait.step.startsWith('land-epic-busy:'))).toHaveLength(5)
  })

  it('leaves the epic to the landing that saw every sub-task done, without calling again', async () => {
    const landing = { code: 'epic_landing', reason: 'Run r-1 is landing the epic on feature/KIT-1 already' }

    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        input: subTaskMerge,
        events: mergeable,
        refusedChildren: { 'land-epic': landing }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'merged',
      epicLanding: { status: 'landing', reason: landing.reason }
    })
    expect(run.waits.filter(wait => wait.step.startsWith('land-epic-busy:'))).toEqual([])
  })

  it('says so at once when Kitman refuses Land epic for another reason than a busy branch', async () => {
    const refusal = 'Loop "land-epic" is not published'

    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        input: subTaskMerge,
        events: mergeable,
        refusedChildren: { 'land-epic': refusal }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', epicLanding: { status: 'refused', reason: refusal } })
    expect(run.waits.filter(wait => wait.step.startsWith('land-epic-busy:'))).toEqual([])
  })

  it("releases the epic's own merge by the layers it resolved, as no Run overrode them", async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        input: {
          deliversTo: { target: 'epic_branch', layer: 'project' },
          epic: { ...epic, subTasksDone: true, own: true },
          taskId: 'task-epic'
        },
        events: mergeable,
        children: { release: { status: 'deployed', reason: '0.11.0 deployed', tag: '0.11.0' } }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', release: { runStatus: 'deployed' } })
    expect(run.childLaunches).toEqual([{ step: 'release', loop: 'release', input: { revision: 'merged-1' } }])
  })

  it('releases a sub-task that a Run sent straight to the default branch, past its unlanded epic', async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        input: { deliversTo: { target: 'epic_branch', layer: 'project' }, epic, branch: 'master' },
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        },
        children: { release: { status: 'deployed', reason: 'v1.4.1 deployed', tag: 'v1.4.1' } }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', release: { runStatus: 'deployed' } })
    expect(run.childLaunches).toEqual([
      { step: 'release', loop: 'release', input: { revision: 'merged-1', deliveryTarget: 'default_branch' } }
    ])
  })

  it('passes its own delivery target on to Release, as for a hotfix', async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        input: { deliveryTarget: 'default_branch', deliversTo: { target: 'default_branch', layer: 'run' } },
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        },
        children: { release: { status: 'deployed', reason: 'v1.4.1 deployed', tag: 'v1.4.1' } }
      })
    )

    expect(output(run.result)).toMatchObject({ deliversTo: { target: 'default_branch', layer: 'run' } })
    expect(run.childLaunches).toEqual([
      { step: 'release', loop: 'release', input: { revision: 'merged-1', deliveryTarget: 'default_branch' } }
    ])
  })

  it('leaves the merge to a person when the Team is gated and nobody answers', async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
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
      shepherdOn([green('h1')], {
        fullAuto: true,
        input: { merge: true, notRun },
        events: landed
      })
    )

    // Full auto does not answer it, so unanswered it falls back to Wait.
    expect(output(run.result)).toMatchObject({ status: 'ready' })
    expect(run.steps.map(step => step.name)).toContain('merge:1')
    expect(run.merges).toEqual([])

    const answered = await Effect.runPromise(
      shepherdOn([green('h1')], {
        fullAuto: true,
        input: { notRun },
        events: landed,
        answers: { 'merge:1': 'Merge' },
        children: { release: { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' } }
      })
    )

    expect(answered.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
  })

  // KIT-206: a check that reads the target runs again whenever Shepherd verifies, so it sees the target as it is then.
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
        shepherdOn(
          [
            readsTarget(green(before)),
            readsTarget(green(before)),
            readsTarget(green(after)),
            { ...readsTarget(green(after)), approved: after }
          ],
          {
            input: { branch: 'main' },
            outputs: { 'sync:1': caughtUp({ rewritten: [migration], changed: [migration] }) },
            verifications: { 'target-verify:1:1': history(before, 'failed') },
            children: { 'review:2': reviewed([]) },
            events: {
              ...landed,
              'watch:1:1': mergedIntoMain,
              'mergeable:3': landed['mergeable:1'],
              // The person merges the head the catch-up pushed in GitLab.
              'watch:3:1': event('change_request.closed', { changeRequestId: 'cr-1', merged: true })
            }
          }
        )
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged', reason: 'A person merged the ChangeRequest' })
      expect(run.verifyLaunches).toContainEqual(
        expect.objectContaining({ step: 'target-verify:1:1', revision: before, checks: ['migration-history'] })
      )
      // Left to a person first, then checked against the target that moved, then caught up.
      expect(names.indexOf('merge:1')).toBeLessThan(names.indexOf('watch:1:1'))
      expect(names.indexOf('target-verify:1:1')).toBeLessThan(names.indexOf('sync:1'))
      expect(run.childLaunches).toEqual([
        {
          step: 'review:2',
          loop: 'review',
          input: { base: 'origin/main', deliveredBy: 'cr-1', head: after, files: [migration] }
        }
      ])
      expect(run.approvals).toEqual([expect.objectContaining({ head: after, review: 'review:2', carries: 'sync:1' })])
      // The head the catch-up pushed is asked about again, not merged by Shepherd.
      expect(names).toContain('merge:3')
      expect(run.merges).toEqual([])
    })

    it('runs the history test as the watch starts, against a target that moved before Shepherd read it', async () => {
      const run = await Effect.runPromise(
        shepherdOn([readsTarget(green(before), 't1'), readsTarget(green(after), 't1')], {
          input: { branch: 'main' },
          // A clean merge carries the approval, so nothing reviews the new head.
          outputs: { 'sync:1': caughtUp({}) },
          verifications: { 'target-verify:1:0': history(before, 'failed') },
          events: {
            ...landed,
            'mergeable:2': landed['mergeable:1'],
            'approved:2': kitmanApprovedAt(after),
            'watch:2:1': event('change_request.closed', { changeRequestId: 'cr-1', merged: true })
          }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      // No merge Event and no later move: the first read's target is checked, fails and is caught up.
      expect(names.indexOf('target-verify:1:0')).toBeLessThan(names.indexOf('sync:1'))
      expect(names).not.toContain('watch:1:1')
      expect(run.approvals).toEqual([expect.objectContaining({ head: after, carries: 'sync:1' })])
      // Left for a person again, it lets go of the target's turn the catch-up took before it watches.
      expect(names.indexOf('turn:1')).toBeLessThan(names.indexOf('merge:2'))
      expect(names.slice(names.indexOf('merge:2'), names.indexOf('watch:2:1'))).toContain('pass-turn:1')
      // The new head is checked against the same target once, for it is a different head.
      expect(run.verifyLaunches).toContainEqual(
        expect.objectContaining({ step: 'target-verify:2:0', revision: after, checks: ['migration-history'] })
      )
    })

    it('goes round again on a head a person pushes while Shepherd watches, and checks that head instead', async () => {
      const run = await Effect.runPromise(
        shepherdOn([readsTarget(green(before)), readsTarget(green(after), 't1')], {
          input: { branch: 'main' },
          events: {
            ...landed,
            'mergeable:2': landed['mergeable:1'],
            'approved:2': kitmanApprovedAt(after),
            'watch:2:1': event('change_request.closed', { changeRequestId: 'cr-1', merged: true })
          }
        })
      )

      const checked = run.verifyLaunches.filter(verification => verification.step.startsWith('target-verify:'))

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      // The read that showed the new head checks nothing at the old one, even though the target moved too.
      expect(checked.map(verification => [verification.step, verification.revision])).toEqual([
        ['target-verify:1:0', before],
        ['target-verify:2:0', after]
      ])
    })

    it('leaves it to a person, merging nothing in, while the history test passes against the moved target', async () => {
      const run = await Effect.runPromise(
        shepherdOn([readsTarget(green(before))], {
          input: { branch: 'main' },
          verifications: { 'target-verify:1:1': history(before, 'passed') },
          events: { ...landed, 'watch:1:1': mergedIntoMain }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({
        status: 'ready',
        reason: 'Approved, green and mergeable; left for a person to merge'
      })
      // Once against the target as the watch found it, once after the merge into it.
      expect(run.verifyLaunches.map(verification => verification.step)).toEqual([
        'target-verify:1:0',
        'target-verify:1:1'
      ])
      expect(run.agentLaunches).toEqual([])
      // Looks that find nothing moved run nothing.
      expect(names).toContain('watch:1:2')
    })

    it('checks again when a read shows the target head moved with no merge Event, as a push straight to it does', async () => {
      const run = await Effect.runPromise(
        shepherdOn(
          [
            readsTarget(green(before)),
            readsTarget(green(before), 't1'),
            readsTarget(green(before), 't1'),
            readsTarget(green(before), 't2')
          ],
          {
            input: { branch: 'main' },
            verifications: {
              'target-verify:1:1': history(before, 'passed'),
              'target-verify:1:3': history(before, 'passed')
            },
            events: landed
          }
        )
      )

      const verified = run.verifyLaunches.map(verification => verification.step)

      expect(output(run.result)).toMatchObject({ status: 'ready' })
      // Once for each target head a read showed, and not again for the same one.
      expect(verified).toEqual(['target-verify:1:0', 'target-verify:1:1', 'target-verify:1:3'])
    })

    it('asks a person when the history test fails against the target and the target has nothing new to merge in', async () => {
      const run = await Effect.runPromise(
        shepherdOn([readsTarget(green(before))], {
          input: { branch: 'main' },
          outputs: { 'sync:1': { status: 'up_to_date' } },
          verifications: { 'target-verify:1:1': history(before, 'failed') },
          events: { ...landed, 'watch:1:1': mergedIntoMain }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: `migration-history failed at ${before} against main, which has nothing new to merge in`
      })
    })

    it('stops as merged when a person merges it while Shepherd watches the target', async () => {
      const run = await Effect.runPromise(
        shepherdOn([readsTarget(green(before))], {
          input: { branch: 'main' },
          events: { ...landed, 'watch:1:1': event('change_request.closed', { changeRequestId: 'cr-1', merged: true }) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', reason: 'A person merged the ChangeRequest' })
      expect(run.verifyLaunches.map(verification => verification.step)).toEqual(['target-verify:1:0'])
    })

    it('catches up, re-verifies and merges after GitLab refuses its merge as behind a target that gained a migration', async () => {
      const behind = { ...readsTarget(green(before)), needsRebase: true }

      const needRebase = event('change_request.mergeable', {
        changeRequestId: 'cr-1',
        mergeable: false,
        mergeState: 'need_rebase'
      })

      const run = await Effect.runPromise(
        shepherdOn([behind, behind, readsTarget(green(after)), { ...readsTarget(green(after)), approved: after }], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:2': caughtUp({ rewritten: [migration], changed: [migration] }) },
          children: { 'review:3': reviewed([]), release: { status: 'deployed', reason: 'v1.4.0 deployed' } },
          mergeResults: [
            { status: 'conflict', reason: 'behind' },
            { status: 'merged', revision: 'merged-1' }
          ],
          events: {
            'mergeable:1': needRebase,
            'approved:1': kitmanApprovedAt(before),
            'mergeable:2': needRebase,
            'mergeable:4': landed['mergeable:1']
          }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(names.indexOf('merge-change-request:1')).toBeLessThan(names.indexOf('sync:2'))
      // The migration db:rebase regenerated is reviewed at the new head, whose own pipeline passed, before it merges.
      expect(run.childLaunches[0]).toEqual({
        step: 'review:3',
        loop: 'review',
        input: { base: 'origin/main', deliveredBy: 'cr-1', head: after, files: [migration] }
      })
      expect(run.approvals).toEqual([expect.objectContaining({ head: after, review: 'review:3', carries: 'sync:2' })])
      expect(run.merges).toEqual([
        { changeRequestId: 'cr-1', head: before },
        { changeRequestId: 'cr-1', head: after }
      ])
    })
  })

  describe('a head with no approval', () => {
    const released = { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' }

    const skippedNew = (head: string) => ({
      revision: head,
      tree: 't',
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
        shepherdOn([green(before)], {
          fullAuto: true,
          verifications: { 'head-verify:1': skippedNew(before) },
          events: { 'mergeable:1': landed['mergeable:1'] },
          children: { 'head-review:1': reviewed([]), release: released }
        })
      )

      const notRun = ['test skipped 1 new test on the tree t, so verify never ran them: docker.test.ts > waits']

      expect(unattended.childLaunches[0]).toEqual({
        step: 'head-review:1',
        loop: 'review',
        input: { base: 'origin/HEAD', deliveredBy: 'cr-1', head: before, notRun }
      })
      expect(output(unattended.result)).toMatchObject({
        status: 'ready',
        reason: expect.stringContaining('verify never ran some of its tests')
      })
      expect(unattended.steps.map(step => step.name)).toContain('merge:1')
      expect(unattended.approvals).toEqual([])
      expect(unattended.merges).toEqual([])

      const merged = await Effect.runPromise(
        shepherdOn([green(before)], {
          fullAuto: true,
          verifications: { 'head-verify:1': skippedNew(before) },
          answers: { 'merge:1': 'Merge' },
          events: { 'mergeable:1': landed['mergeable:1'] },
          children: { 'head-review:1': reviewed([]), release: released }
        })
      )

      expect(output(merged.result)).toMatchObject({ status: 'merged' })
      expect(merged.approvals).toEqual([
        {
          changeRequestId: 'cr-1',
          head: before,
          summary: expect.stringContaining('a person chose to merge it though verify never ran some of its tests'),
          review: 'head-review:1'
        }
      ])
      expect(merged.merges).toEqual([{ changeRequestId: 'cr-1', head: before }])
    })

    it('reviews a head it pushed itself in full auto, approves it and merges with nobody asked', async () => {
      const run = await Effect.runPromise(
        shepherdOn([red(before), green(fixed)], {
          fullAuto: true,
          outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Fixed a.test.ts' } },
          events: { 'mergeable:2': landed['mergeable:1'] },
          children: { 'head-review:2': reviewed([]), release: released }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.childLaunches[0]).toEqual({
        step: 'head-review:2',
        loop: 'review',
        input: { base: 'origin/HEAD', deliveredBy: 'cr-1', head: fixed }
      })
      expect(run.approvals).toEqual([
        {
          changeRequestId: 'cr-1',
          head: fixed,
          summary: expect.stringContaining('nothing blocking'),
          review: 'head-review:2'
        }
      ])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
      expect(run.steps.map(step => step.name)).not.toContain('approval:2')
    })

    it('approves and merges in full auto when the repository has only pipeline checks for verify to run', async () => {
      const run = await Effect.runPromise(
        shepherdOn([red(before), green(fixed)], {
          fullAuto: true,
          outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Fixed a.test.ts' } },
          events: { 'mergeable:2': landed['mergeable:1'] },
          verifications: {
            'head-verify:2': scriptedFailure(
              "The repository's approved verifications are all pipeline checks, which a verify that names no checks leaves out; name them, or approve other checks with kitman verify add"
            )
          },
          children: { 'head-review:2': reviewed([]), release: released }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.childLaunches[0]).toEqual({
        step: 'head-review:2',
        loop: 'review',
        input: { base: 'origin/HEAD', deliveredBy: 'cr-1', head: fixed }
      })
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it('reviews an open ChangeRequest whose head nobody approved before it started, in full auto, and merges it', async () => {
      const run = await Effect.runPromise(
        shepherdOn([green(before)], {
          fullAuto: true,
          events: { 'mergeable:1': landed['mergeable:1'] },
          children: { 'head-review:1': reviewed([]), release: released }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      expect(run.approvals.map(approval => approval.review)).toEqual(['head-review:1'])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: before }])
      // Each of full auto's answers records the head it relied on, and the merge and release the approval its review made.
      expect(run.answers).toEqual([
        { step: 'unapproved:1', value: 'Review', byAuto: true, evidence: { head: before } },
        { step: 'merge:1', value: 'Merge', byAuto: true, evidence: { review: 'approval-1', head: before } },
        { step: 'ship', value: 'Release', byAuto: true, evidence: { review: 'approval-1', head: 'merged-1' } }
      ])
      expect(run.childLaunches[1]).toEqual({
        step: 'release',
        loop: 'release',
        input: { revision: 'merged-1', review: 'approval-1' }
      })
    })

    it("approves a head with another Run's passed Review of it instead of reviewing it again, and says which", async () => {
      const run = await Effect.runPromise(
        shepherdOn(
          [
            { ...green(before), reviewed: { review: 'review-run-1' } },
            { ...green(before), approved: before }
          ],
          {
            fullAuto: true,
            events: { 'mergeable:2': landed['mergeable:1'] },
            children: { release: released }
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
          summary: `Review review-run-1 passed the whole change at ${before}, so Shepherd approves it without reviewing it again.`,
          reuses: 'review-run-1'
        }
      ])
      expect(run.childLaunches.map(launch => launch.step)).toEqual(['release'])
      expect(run.steps.map(step => step.name)).not.toContain('unapproved:1')
      expect(run.answers).toContainEqual({
        step: 'merge:2',
        value: 'Merge',
        byAuto: true,
        evidence: { review: 'approval-1', head: before }
      })
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: before }])
    })

    it('reviews only what changed after a reused Review once a fix moves the head past it', async () => {
      const run = await Effect.runPromise(
        shepherdOn(
          [
            { ...red(before), reviewed: { review: 'review-run-1' } },
            { ...red(before), approved: before },
            { ...green(fixed), approved: before }
          ],
          {
            fullAuto: true,
            outputs: { 'ci-fix:2': { verdict: 'fixed', summary: 'Fixed a.test.ts' } },
            events: { 'mergeable:3': landed['mergeable:1'] },
            children: { 'head-review:3': reviewed([]), release: released }
          }
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', reused: [{ review: 'review-run-1', head: before }] })
      expect(run.childLaunches[0]).toEqual({
        step: 'head-review:3',
        loop: 'review',
        input: { base: 'origin/HEAD', deliveredBy: 'cr-1', head: fixed, approved: before }
      })
      expect(run.approvals.map(approval => [approval.head, approval.reuses ?? approval.review])).toEqual([
        [before, 'review-run-1'],
        [fixed, 'head-review:3']
      ])
    })

    it('reviews the head in full when Kitman refuses to approve it with the Review another Run recorded', async () => {
      const run = await Effect.runPromise(
        shepherdOn([{ ...green(before), reviewed: { review: 'review-run-1' } }], {
          fullAuto: true,
          approve: request =>
            request.reuses === undefined
              ? { approved: true, reviewId: 'approval-own' }
              : { approved: false, reason: 'Changes were requested' },
          events: { 'mergeable:1': landed['mergeable:1'] },
          children: { 'head-review:1': reviewed([]), release: released }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(output(run.result)).not.toHaveProperty('reused')
      expect(run.childLaunches[0]).toMatchObject({ step: 'head-review:1', input: { head: before } })
      expect(run.childLaunches[0]?.input).not.toHaveProperty('approved')
      expect(run.approvals.map(approval => approval.reuses ?? approval.review)).toEqual([
        'review-run-1',
        'head-review:1'
      ])
    })

    it('leaves a head whose reused Review was told verify never ran some tests unapproved, for a person to merge', async () => {
      const unran = { ...green(before), reviewed: { review: 'review-run-1', notRun: ['e2e: not configured'] } }

      const run = await Effect.runPromise(
        shepherdOn([unran, unran], {
          input: { merge: true },
          fullAuto: true,
          events: { 'mergeable:2': landed['mergeable:1'] },
          answers: { 'merge:2': 'Wait' }
        })
      )

      const asked = run.questions.find(question => question.step === 'merge:2')
      expect(asked?.prompt).toContain('reviewed with nothing blocking but not approved')
      expect(asked?.prompt).toContain('e2e: not configured')
      expect(run.childLaunches.map(launch => launch.step)).not.toContain('head-review:1')
      expect(run.approvals).toEqual([])
      expect(run.merges).toEqual([])
      expect(output(run.result)).toMatchObject({ reused: [{ review: 'review-run-1', head: before }] })
    })

    it('approves a head with a reused Review that verify never ran some tests for once a person chooses to merge it', async () => {
      const unran = { ...green(before), reviewed: { review: 'review-run-1', notRun: ['e2e: not configured'] } }

      const run = await Effect.runPromise(
        shepherdOn([unran, unran], {
          input: { merge: true },
          events: { 'mergeable:2': landed['mergeable:1'] },
          answers: { 'merge:2': 'Merge' }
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
        shepherdOn([green(before)], {
          fullAuto: true,
          events: { 'mergeable:1': landed['mergeable:1'] },
          children: { 'head-review:1': reviewed([]), release: released }
        })
      )

      const filter = run.waits.find(wait => wait.step === 'approved:1')?.filter ?? {}

      // The forge's approval Event does not settle the wait for Kitman's.
      expect(Object.entries(filter).every(([key, value]) => forgeApproval[key] === value)).toBe(false)
      expect(filter).toMatchObject({ head: before, source: 'kitman' })
      expect(run.childLaunches[0]).toMatchObject({ step: 'head-review:1', input: { head: before } })
      expect(run.approvals.map(approval => approval.review)).toEqual(['head-review:1'])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: before }])
    })

    it('fixes what a blocking review of the head finds, then reviews the fix with those findings', async () => {
      const findings = reviewed([{ severity: 'major', file: 'src/a.ts' }])

      const run = await Effect.runPromise(
        shepherdOn([green(before), green(fixed)], {
          fullAuto: true,
          outputs: { 'head-fix:1': { summary: 'Fixed src/a.ts', changed: true } },
          events: { 'mergeable:1': landed['mergeable:1'], 'mergeable:2': landed['mergeable:1'] },
          children: { 'head-review:1': findings, 'head-review:2': reviewed([]), release: released }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.agentLaunches[0]?.prompt).toContain('src/a.ts:1 (major)')
      expect(run.childLaunches[1]).toMatchObject({
        step: 'head-review:2',
        input: { head: fixed, earlier: findings.findings, reviewed: before }
      })
      expect(run.approvals.map(approval => approval.head)).toEqual([fixed])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it('stops as needs you when Kitman refuses the approval its review of the head passed', async () => {
      const run = await Effect.runPromise(
        shepherdOn([green(before)], {
          fullAuto: true,
          approve: () => ({ approved: false, reason: 'The Review judged unmet scope' }),
          events: { 'mergeable:1': landed['mergeable:1'] },
          children: { 'head-review:1': reviewed([]) }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: `The review of ${before} passed, but did not approve it: The Review judged unmet scope`
      })
      expect(run.merges).toEqual([])
    })

    it("waits for a person's approval of a head it pushed itself in a gated Team, reviewing nothing", async () => {
      const run = await Effect.runPromise(
        shepherdOn([red(before), green(fixed)], {
          input: { merge: true },
          outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Fixed a.test.ts' } },
          events: { 'mergeable:2': landed['mergeable:1'], 'approval:2': approvedAt(fixed) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.childLaunches).toEqual([])
      expect(run.approvals).toEqual([])
      expect(run.steps.map(step => step.name)).toEqual(expect.arrayContaining(['unapproved:2', 'approval:2']))
      expect(run.waits.find(wait => wait.step === 'approval:2')).toMatchObject({
        filter: { changeRequestId: 'cr-1', approved: true, head: fixed }
      })

      const unanswered = await Effect.runPromise(
        shepherdOn([green(before)], { events: { 'mergeable:1': landed['mergeable:1'] } })
      )

      expect(output(unanswered.result)).toMatchObject({
        status: 'needs_you',
        reason: 'Nothing happened on the ChangeRequest while waiting for change_request.approval'
      })
      expect(unanswered.childLaunches).toEqual([])
    })

    it("reviews the head in a gated Team only on a person's answer", async () => {
      const run = await Effect.runPromise(
        shepherdOn([green(before)], {
          input: { merge: true },
          answers: { 'unapproved:1': 'Review' },
          events: { 'mergeable:1': landed['mergeable:1'] },
          children: { 'head-review:1': reviewed([]) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.approvals.map(approval => approval.review)).toEqual(['head-review:1'])
    })

    it('asks once per head, and then only waits for its approval', async () => {
      const readAt = '2026-11-02T10:00:00.000Z'

      const run = await Effect.runPromise(
        shepherdOn([{ ...green(before), readAt }], {
          input: { merge: true },
          events: {
            'mergeable:1': landed['mergeable:1'],
            'approval:1': event('change_request.comment', { changeRequestId: 'cr-1', state: 'commented' }),
            'mergeable:2': landed['mergeable:1'],
            'approval:2': approvedAt(before)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.steps.map(step => step.name).filter(name => name.startsWith('unapproved'))).toEqual(['unapproved:1'])
      expect(run.steps.map(step => step.name)).not.toContain('approved:2')
    })
  })

  it("reviews a reported head in full auto when only the forge's approval of it wakes the wait", async () => {
    const run = await Effect.runPromise(
      shepherdOn([onRunner('h1'), { ...green('h1'), source: 'reported' }], {
        fullAuto: true,
        events: { 'mergeable:2': landed['mergeable:1'], 'approved:2': approvedAt('h1') },
        children: {
          'head-review:2': reviewed([]),
          release: { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' }
        }
      })
    )

    for (const alternative of run.waits.find(wait => wait.step === 'approved:2')?.or ?? [])
      if (alternative.event === 'change_request.approval')
        expect(alternative.filter).toMatchObject({ source: 'kitman' })
    expect(run.childLaunches[0]).toMatchObject({ step: 'head-review:2', input: { head: 'h1' } })
    expect(run.approvals.map(approval => approval.review)).toEqual(['head-review:2'])
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
  })

  it('runs the pipeline on the Runner where the forge runs none, reports it, and merges after the reported pass', async () => {
    const run = await Effect.runPromise(
      shepherdOn([onRunner('h1'), { ...green('h1'), source: 'reported' }], {
        input: { merge: true },
        events: { 'mergeable:2': landed['mergeable:1'], 'approved:2': kitmanApprovedAt('h1') }
      })
    )

    expect(output(run.result)).toEqual({ status: 'merged', reason: 'Merged at merged-1', fixRounds: 0, replies: 0 })
    expect(run.steps.map(step => step.name)).toEqual([
      'pipeline:1',
      'pipeline-run:1',
      'pipeline-report:1',
      'pipeline:2',
      'threads:2',
      'mergeable:2',
      'approved:2',
      'turn:1',
      'merge-change-request:2',
      'pass-turn:1',
      'write-back',
      'ship'
    ])
    expect(run.steps.find(step => step.name === 'pipeline-run:1')).toMatchObject({
      kind: 'verify',
      status: 'succeeded',
      result: { revision: 'h1' }
    })
    expect(run.reports).toEqual([{ changeRequestId: 'cr-1', verification: 'pipeline-run:1' }])
    expect(run.agentLaunches).toEqual([])
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
  })

  it("fixes a failure the Runner reported from its job's output, then runs the pipeline again on the new head", async () => {
    const run = await Effect.runPromise(
      shepherdOn(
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
          outputs: { 'ci-fix:2': { verdict: 'fixed', summary: 'Fixed the partial banner' } },
          events: { 'mergeable:4': landed['mergeable:1'], 'approved:4': kitmanApprovedAt('h2') }
        }
      )
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
    expect(run.agentLaunches[0]?.prompt).toContain('### platform-quality\n\nFAIL run-list.test.ts > shows partial')
    expect(run.reports.map(report => report.verification)).toEqual(['pipeline-run:1', 'pipeline-run:3'])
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
      shepherdOn([failed, { ...green('h1'), source: 'reported', runnerChecks: ['platform-quality'] }], {
        input: { merge: true },
        outputs: { 'ci-fix:1': { verdict: 'flaky', summary: 'Passed here' } },
        events: { 'mergeable:2': landed['mergeable:1'], 'approved:2': kitmanApprovedAt('h1') }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
    expect(run.steps.find(step => step.name === 'pipeline-rerun:1')).toMatchObject({
      kind: 'verify',
      result: { revision: 'h1' }
    })
    expect(run.reports).toEqual([{ changeRequestId: 'cr-1', verification: 'pipeline-rerun:1' }])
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
      shepherdOn([failed], {
        answers: { 'rounds:2': 'One more round' },
        outputs: {
          'ci-fix:1': { verdict: 'flaky', summary: 'Passed here' },
          'ci-fix:2': { verdict: 'flaky', summary: 'Passed here again' }
        }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason: 'The failing job failed again when run again on the Runner: Passed here again'
    })
    expect(run.reports.map(report => report.verification)).toEqual(['pipeline-rerun:1'])
  })

  it('runs the pipeline on a newer head whose approval woke the wait for the reported head', async () => {
    const run = await Effect.runPromise(
      shepherdOn(
        [
          onRunner('h1'),
          { ...green('h1'), source: 'reported' },
          onRunner('h2'),
          { ...green('h2'), source: 'reported' }
        ],
        {
          input: { merge: true },
          events: {
            'mergeable:2': landed['mergeable:1'],
            'approved:2': kitmanApprovedAt('h2'),
            'mergeable:4': landed['mergeable:1'],
            'approved:4': kitmanApprovedAt('h2')
          }
        }
      )
    )

    expect(output(run.result)).toMatchObject({ status: 'merged' })
    expect(run.reports.map(report => report.verification)).toEqual(['pipeline-run:1', 'pipeline-run:3'])
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h2' }])
  })

  it('leaves a job that passed when run again to a person, since nothing on the forge can run a reported pipeline', async () => {
    const run = await Effect.runPromise(
      shepherdOn(
        [{ head: 'h1', status: 'failed', source: 'reported', jobs: [{ name: 'platform-quality', status: 'failed' }] }],
        { outputs: { 'ci-fix:1': { verdict: 'flaky', summary: 'Passed here' } } }
      )
    )

    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason: 'The failing job passed when run again, outside the forge: Passed here'
    })
    expect(run.reruns).toEqual([])
  })

  it('stops as needs you when the pipeline cannot run on the Runner', async () => {
    const run = await Effect.runPromise(
      shepherdOn([onRunner('h1')], {
        verifications: { 'pipeline-run:1': scriptedFailure('The checks could not reach the Postgres') }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason: 'The pipeline could not run on the Runner: The checks could not reach the Postgres'
    })
    expect(run.reports).toEqual([])
  })

  it('stops as needs you when nothing happens on the ChangeRequest', async () => {
    const run = await Effect.runPromise(shepherdOn([{ head: 'h1', status: 'running', source: 'forge', jobs: [] }]))

    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason: 'Nothing happened on the ChangeRequest while waiting for change_request.pipeline'
    })
  })

  it('stops at once when the ChangeRequest is closed or merged elsewhere while it waits', async () => {
    const running = { head: 'h1', status: 'running', source: 'forge', jobs: [] } as const

    const closed = await Effect.runPromise(
      shepherdOn([running], {
        events: { 'wait:1': event('change_request.closed', { changeRequestId: 'cr-1', merged: false }) }
      })
    )

    const merged = await Effect.runPromise(
      shepherdOn([green('h1')], {
        events: {
          'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:1': event('change_request.closed', { changeRequestId: 'cr-1', merged: true })
        }
      })
    )

    expect(output(closed.result)).toMatchObject({ status: 'needs_you', reason: 'The ChangeRequest was closed' })
    expect(output(merged.result)).toMatchObject({ status: 'merged', reason: 'Someone else merged the ChangeRequest' })
    expect(merged.merges).toEqual([])
  })

  it("fixes a failed job only when it is the branch's own, after a rerun and the target branch", async () => {
    const run = await Effect.runPromise(
      shepherdOn([red('h1'), green('h2')], {
        input: { merge: true, branch: 'main' },
        outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Fixed the off-by-one' } },
        events: {
          'mergeable:2': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:2': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
    const prompt = run.agentLaunches[0]?.prompt ?? ''

    expect(prompt).toContain('FAIL a.test.ts')
    expect(prompt).toContain('Run the failing job once more')
    expect(prompt).toContain('a worktree of `origin/main`')
    expect(prompt).toContain('write or fix a test that shows it first')
  })

  it('runs a flaky job again on the forge, and merges once the same head goes green', async () => {
    const run = await Effect.runPromise(
      shepherdOn([{ ...red('h1'), readAt: '2026-11-02T10:00:00.000Z' }, green('h1')], {
        input: { merge: true },
        outputs: { 'ci-fix:1': { verdict: 'flaky', summary: 'Passed locally twice' } },
        events: { 'mergeable:2': landed['mergeable:1'], 'approved:2': landed['approved:1'] }
      })
    )

    expect(run.reruns).toEqual(['cr-1'])
    // It waits for news of the rerun, never taking the failure it reran as that news, and wakes for a new head too.
    expect(run.waits).toContainEqual({
      step: 'rerun-wait:1',
      event: 'change_request.pipeline',
      filter: { changeRequestId: 'cr-1' },
      since: '2026-11-02T10:00:00.000Z',
      timeoutMillis: 6 * 60 * 60_000
    })
    // Only an approval of the head whose pipeline passed lets it merge, never one of an earlier commit.
    expect(run.waits.find(wait => wait.step === 'approved:2')?.filter).toEqual({
      changeRequestId: 'cr-1',
      approved: true,
      head: 'h1',
      source: 'kitman'
    })
    expect(output(run.result)).toMatchObject({ status: 'merged' })
  })

  it('leaves a job that fails again after its rerun and one more round to a person', async () => {
    const run = await Effect.runPromise(
      shepherdOn([red('h1')], {
        answers: { 'rounds:2': 'One more round' },
        outputs: {
          'ci-fix:1': { verdict: 'flaky', summary: 'Passed locally' },
          'ci-fix:2': { verdict: 'flaky', summary: 'Passed locally again' }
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
      shepherdOn([red('h1')], { outputs: { 'ci-fix:1': scriptedFailure('The Step ran past its time budget') } })
    )

    expect(output(run.result)).toMatchObject({
      status: 'needs_you',
      reason: 'Step "ci-fix:1" ran past its 45 minutes budget'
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
      shepherdOn([failed], {
        answers: { 'rounds:2': 'One more round' },
        outputs: {
          'ci-fix:1': { verdict: 'fixed', summary: 'Tried' },
          'ci-fix:2': { verdict: 'fixed', summary: 'Tried again' }
        },
        verifications: {
          'pipeline-fix:2': { revision: 'h1', tree: 'h1', passed: false, checks: [] },
          'pipeline-fix:3': { revision: 'h1', tree: 'h1', passed: false, checks: [] }
        }
      })
    )

    expect(output(run.result)).toEqual({
      status: 'needs_you',
      reason: 'Two fixes pushed nothing new; the pipeline at h1 still fails',
      fixRounds: 2,
      replies: 0,
      unsettled: ['Two fixes pushed nothing new; the pipeline at h1 still fails']
    })
  })

  it('replies on each new thread, never resolves one, and answers a thread again only when someone adds to it', async () => {
    const asked = { id: 't-1', comments: [{ author: 'ana', body: 'Why a Set here?' }] }
    const change = { id: 't-2', path: 'a.ts', line: 3, comments: [{ author: 'ana', body: 'Rename this' }] }

    const run = await Effect.runPromise(
      shepherdOn([green('h1'), green('h2')], {
        input: { merge: true },
        threads: [
          [asked, change],
          // The replies Shepherd posted; nobody has added to either thread.
          [
            { ...asked, comments: [...asked.comments, { body: 'Lookups are O(1)' }] },
            { ...change, comments: [...change.comments, { body: 'Renamed' }] }
          ]
        ],
        outputs: {
          'comments:1': {
            replies: [
              { threadId: 't-1', reply: 'Lookups are O(1)', changed: false },
              { threadId: 't-2', reply: 'Renamed', changed: true }
            ]
          }
        },
        events: {
          'mergeable:2': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:2': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', replies: 2 })
    expect(run.comments).toEqual([
      { changeRequestId: 'cr-1', threadId: 't-1', body: 'Lookups are O(1)' },
      { changeRequestId: 'cr-1', threadId: 't-2', body: 'Renamed' }
    ])
    expect(run.agentLaunches.map(launch => launch.step)).toEqual(['comments:1'])
    expect(run.agentLaunches[0]?.prompt).toContain('Never mark a thread resolved')
    expect(run.agentLaunches[0]?.prompt).toContain('asks a question gets an answer and no change')
  })

  it('answers a review comment posted while it waits for approval, rather than waiting on the reviewer', async () => {
    const readAt = '2026-11-02T10:00:00.000Z'
    const fixIt = { id: 't-1', path: 'a.ts', line: 1, comments: [{ author: 'ana', body: 'Handle the empty list' }] }

    const run = await Effect.runPromise(
      shepherdOn([{ ...green('h1'), readAt }], {
        input: { merge: true },
        threads: [[], [fixIt], [{ ...fixIt, comments: [...fixIt.comments, { body: 'Handled' }] }]],
        outputs: { 'comments:2': { replies: [{ threadId: 't-1', reply: 'Handled', changed: false }] } },
        events: {
          'mergeable:1': landed['mergeable:1'],
          'approved:1': event('change_request.comment', { changeRequestId: 'cr-1', state: 'changes_requested' }),
          'mergeable:2': landed['mergeable:1'],
          'approved:2': landed['approved:1']
        }
      })
    )

    expect(output(run.result)).toMatchObject({ status: 'merged', replies: 1 })
    expect(run.comments).toEqual([{ changeRequestId: 'cr-1', threadId: 't-1', body: 'Handled' }])
    expect(run.waits.find(wait => wait.step === 'approved:1')?.or).toEqual([
      { event: 'change_request.comment', filter: { changeRequestId: 'cr-1' }, since: readAt },
      { event: 'change_request.pipeline', filter: { changeRequestId: 'cr-1' }, since: readAt }
    ])
  })

  it("wakes while waiting for approval when a newer head's pipeline finishes, and lands that head on its own approval", async () => {
    const readAt = '2026-11-02T10:00:00.000Z'

    const run = await Effect.runPromise(
      shepherdOn(
        [
          { ...green('h1'), readAt },
          { ...green('h2'), readAt: '2026-11-02T11:00:00.000Z' }
        ],
        {
          input: { merge: true },
          events: {
            'mergeable:1': landed['mergeable:1'],
            'approved:1': event('change_request.pipeline', { changeRequestId: 'cr-1', head: 'h2', status: 'success' }),
            'mergeable:2': landed['mergeable:1'],
            'approved:2': landed['approved:1']
          }
        }
      )
    )

    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h2' }])
    expect(run.waits.find(wait => wait.step === 'approved:2')?.filter).toMatchObject({ head: 'h2' })
    expect(output(run.result)).toMatchObject({ status: 'merged' })
  })

  it('merges the target branch in when the ChangeRequest is not mergeable, and hands a conflict it cannot settle back to Build', async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        input: { branch: 'main' },
        events: { 'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: false }) },
        outputs: { 'sync:1': { status: 'conflict', files: ['a.ts'], reason: 'Both sides rewrote parse' } }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'handed_back',
      reason: 'Merging main in conflicts on a.ts: Both sides rewrote parse',
      handBack: { changeRequestId: 'cr-1', branch: 'main' }
    })
  })

  it("merges in the ChangeRequest's own target, not the branch an offer passed on, which is its own", async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1')], {
        input: {
          branch: 'kitman/KIT-7/run-1',
          continuing: {
            changeRequestId: 'cr-1',
            number: '7',
            url: 'https://code.example/acme/app/pull/7',
            branch: 'kitman/KIT-7/run-1',
            targetBranch: 'release/2.x'
          }
        },
        events: { 'mergeable:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: false }) },
        outputs: { 'sync:1': { status: 'conflict', files: ['a.ts'], reason: 'Both sides rewrote parse' } }
      })
    )

    expect(output(run.result)).toMatchObject({ reason: expect.stringContaining('Merging release/2.x in') })
  })

  it('asks before merging, and leaves it to a person by default', async () => {
    const run = await Effect.runPromise(shepherdOn([green('h1')], { events: landed }))

    expect(output(run.result)).toMatchObject({ status: 'ready' })
    expect(run.steps.map(step => step.name)).toContain('merge:1')
    expect(run.merges).toEqual([])
    expect(run.writeBacks).toEqual([])
  })

  it("merges on a person's answer and writes back merged", async () => {
    const run = await Effect.runPromise(shepherdOn([green('h1')], { events: landed, answers: { 'merge:1': 'Merge' } }))

    expect(output(run.result)).toMatchObject({ status: 'merged' })
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: 'h1' }])
    expect(run.writeBacks).toEqual(['merged'])
  })

  it('goes round again for a head pushed while it waited, asking afresh, and merges only the head it saw green', async () => {
    const run = await Effect.runPromise(
      shepherdOn([green('h1'), green('h2')], {
        events: {
          ...landed,
          'mergeable:2': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true }),
          'approved:2': event('change_request.approval', { changeRequestId: 'cr-1', approved: true, source: 'kitman' })
        },
        answers: { 'merge:1': 'Merge', 'merge:2': 'Merge' },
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
        shepherdOn([conflicting(red(before)), green(after)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({}) },
          events: { 'mergeable:2': landed['mergeable:1'], 'approved:2': kitmanApprovedAt(after) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:1'])
      expect(run.steps.map(step => step.name).slice(0, 3)).toEqual(['pipeline:1', 'turn:1', 'sync:1'])
    })

    it('leaves a branch that is only behind to catch up when its merge finds it behind, on its turn', async () => {
      const behind = (pipeline: PipelineStatus): PipelineStatus => ({ ...pipeline, needsRebase: true })

      const needRebase = event('change_request.mergeable', {
        changeRequestId: 'cr-1',
        mergeable: false,
        mergeState: 'need_rebase'
      })

      const run = await Effect.runPromise(
        shepherdOn(
          [
            behind({ head: before, status: 'running', source: 'forge', jobs: [] }),
            behind(green(before)),
            behind(green(before)),
            green(after)
          ],
          {
            input: { merge: true, branch: 'main' },
            outputs: { 'sync:3': caughtUp({}) },
            mergeResults: [{ status: 'conflict' }, { status: 'merged', revision: 'merged-1' }],
            events: {
              'wait:1': event('change_request.pipeline', { changeRequestId: 'cr-1', head: before }),
              'mergeable:2': needRebase,
              'approved:2': kitmanApprovedAt(before),
              'mergeable:3': needRebase,
              'mergeable:4': landed['mergeable:1'],
              'approved:4': kitmanApprovedAt(after)
            }
          }
        )
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      // Its pipeline and approval come first; the one catch-up follows the merge that found it behind.
      expect(names).toContain('wait:1')
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:3'])
      expect(names.indexOf('merge-change-request:2')).toBeLessThan(names.indexOf('sync:3'))
      expect(run.merges).toEqual([
        { changeRequestId: 'cr-1', head: before },
        { changeRequestId: 'cr-1', head: after }
      ])
    })

    // KIT-379: GitLab refuses a merge request that needs a rebase with a 422, which the merge returns as behind.
    it('catches up a merge GitLab refused as needing a rebase, carries its approval, checks the new head and merges', async () => {
      const behind = { ...green(before), needsRebase: true }

      const needRebase = event('change_request.mergeable', {
        changeRequestId: 'cr-1',
        mergeable: false,
        mergeState: 'need_rebase'
      })

      const run = await Effect.runPromise(
        shepherdOn([behind, behind, { head: after, status: 'running', source: 'forge', jobs: [] }, green(after)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:2': caughtUp({}) },
          mergeResults: [
            { status: 'conflict', reason: 'behind' },
            { status: 'merged', revision: 'merged-1' }
          ],
          events: {
            'mergeable:1': needRebase,
            'approved:1': kitmanApprovedAt(before),
            'mergeable:2': needRebase,
            'wait:3': event('change_request.pipeline', { changeRequestId: 'cr-1', head: after }),
            'mergeable:4': landed['mergeable:1'],
            'approved:4': kitmanApprovedAt(after)
          }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged', reason: 'Merged at merged-1' })
      expect(names.indexOf('merge-change-request:1')).toBeLessThan(names.indexOf('sync:2'))
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:2'])
      expect(run.approvals).toEqual([expect.objectContaining({ head: after, carries: 'sync:2' })])
      // The head the catch-up pushed merges only once its own pipeline passed.
      expect(names.indexOf('wait:3')).toBeGreaterThan(names.indexOf('sync:2'))
      expect(names.indexOf('wait:3')).toBeLessThan(names.indexOf('merge-change-request:4'))
      expect(run.merges).toEqual([
        { changeRequestId: 'cr-1', head: before },
        { changeRequestId: 'cr-1', head: after }
      ])
    })

    it('hands the ChangeRequest back to Build when the sync cannot settle the conflict', async () => {
      const run = await Effect.runPromise(
        shepherdOn([conflicting(red(before))], {
          input: { branch: 'main', taskId: 'task-1' },
          outputs: { 'sync:1': { status: 'conflict', files: ['a.ts', 'b.ts'], reason: 'Both sides rewrote parse' } }
        })
      )

      expect(output(run.result)).toEqual({
        status: 'handed_back',
        reason: 'Merging main in conflicts on a.ts, b.ts: Both sides rewrote parse',
        fixRounds: 0,
        replies: 0,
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
        shepherdOn([onTarget(conflicting(red(before))), onTarget(conflicting(red(after)))], {
          input: { branch: 'main' },
          outputs: { 'sync:1': caughtUp({}) }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'handed_back',
        reason: `The forge still says ${after} conflicts with main after merging it in, and three more looks said the same`
      })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:1'])
      expect(run.waits.filter(wait => wait.step.startsWith('recheck:'))).toHaveLength(3)
    })

    it("lands the ChangeRequest when the forge's conflict at the head the sync pushed was of the head before", async () => {
      const onTarget = (pipeline: PipelineStatus): PipelineStatus => ({
        ...pipeline,
        target: { branch: 'main', head: 't1', jobs: [] }
      })

      const run = await Effect.runPromise(
        shepherdOn([onTarget(conflicting(red(before))), onTarget(conflicting(red(after))), onTarget(green(after))], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({}) },
          events: { 'mergeable:3': landed['mergeable:1'], 'approved:3': kitmanApprovedAt(after) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(output(run.result)).not.toHaveProperty('unsettled')
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:1'])
      expect(run.waits.find(wait => wait.step === 'recheck:2')).toMatchObject({
        filter: { changeRequestId: 'cr-1', head: after }
      })
    })

    it('hands the ChangeRequest back to Build after one sync that finds nothing to merge in', async () => {
      const run = await Effect.runPromise(
        shepherdOn([conflicting(red(before))], {
          input: { branch: 'main' },
          outputs: { 'sync:1': { status: 'up_to_date' } }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'handed_back',
        reason: `The forge still says ${before} conflicts with main after merging it in, and three more looks said the same`
      })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:1'])
    })

    it('merges the target in again when the target moved since the sync', async () => {
      const onTarget = (pipeline: PipelineStatus, head: string): PipelineStatus => ({
        ...pipeline,
        target: { branch: 'main', head, jobs: [] }
      })

      const run = await Effect.runPromise(
        shepherdOn(
          [
            onTarget(conflicting(red(before)), 't1'),
            onTarget({ ...red(after), needsRebase: true }, 't2'),
            green(fixed)
          ],
          {
            input: { merge: true, branch: 'main' },
            outputs: { 'sync:1': caughtUp({}), 'sync:2': caughtUp({ from: after, head: fixed }) },
            events: { 'mergeable:3': landed['mergeable:1'], 'approved:3': kitmanApprovedAt(fixed) }
          }
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:1', 'sync:2'])
    })

    it('merges the target in at a head an earlier catch-up pushed once the forge says the moved target needs it', async () => {
      const run = await Effect.runPromise(
        shepherdOn(
          [
            green(before),
            green(after),
            { ...green(after), needsRebase: true, target: { branch: 'main', head: 't2', jobs: [] } },
            green(fixed)
          ],
          {
            input: { merge: true, branch: 'main' },
            outputs: { 'sync:1': caughtUp({}), 'sync:3': caughtUp({ from: after, head: fixed }) },
            mergeResults: [{ status: 'conflict' }, { status: 'merged', revision: 'merged-1' }],
            events: {
              'mergeable:1': unmergeable,
              'mergeable:2': landed['mergeable:1'],
              'approved:2': kitmanApprovedAt(after),
              'mergeable:3': landed['mergeable:1'],
              'mergeable:4': landed['mergeable:1'],
              'approved:4': kitmanApprovedAt(fixed)
            }
          }
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:1', 'sync:3'])
    })

    it("merges the target in at a head an earlier catch-up pushed when the forge says it needs it but the target's head is unknown", async () => {
      const run = await Effect.runPromise(
        shepherdOn([green(before), green(after), { ...green(after), needsRebase: true }, green(fixed)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({}), 'sync:3': caughtUp({ from: after, head: fixed }) },
          mergeResults: [{ status: 'conflict' }, { status: 'merged', revision: 'merged-1' }],
          events: {
            'mergeable:1': unmergeable,
            'mergeable:2': landed['mergeable:1'],
            'approved:2': kitmanApprovedAt(after),
            'mergeable:3': landed['mergeable:1'],
            'mergeable:4': landed['mergeable:1'],
            'approved:4': kitmanApprovedAt(fixed)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:1', 'sync:3'])
    })
  })

  it("hands the ChangeRequest back to Build, with the agent's Question, even when it mentions a time budget", async () => {
    const asked = 'Should I go past the time budget?'

    const run = await Effect.runPromise(
      shepherdOn([red('h1')], {
        input: { branch: 'main' },
        outputs: { 'ci-fix:1': scriptedFailure(unansweredQuestionReason(asked)) }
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
      shepherdOn([red('h1')], {
        input: { branch: 'main' },
        outputs: { 'ci-fix:1': scriptedFailure(unansweredQuestionReason(asked)) }
      })
    )

    expect(output(run.result)).toMatchObject({
      status: 'handed_back',
      reason: 'Step "ci-fix:1" stopped on a Question nobody answers in full auto',
      handBack: { words: expect.stringContaining(asked) }
    })
  })

  describe('after a catch-up merge', () => {
    it("carries the approval to the new head when the merge was clean and left the branch's own diff as it was, and merges with no Review", async () => {
      const run = await Effect.runPromise(
        shepherdOn([green(before), green(after)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({}) },
          events: {
            'mergeable:1': unmergeable,
            'mergeable:2': landed['mergeable:1'],
            'approved:2': landed['approved:1']
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.approvals).toEqual([
        {
          changeRequestId: 'cr-1',
          head: after,
          summary: "Merging main in left the branch's own diff as it was approved.",
          carries: 'sync:1'
        }
      ])
      expect(run.childLaunches).toEqual([])
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:1'])
      // It reads the ChangeRequest again only once the forge shows the head the sync pushed.
      expect(run.waits.find(wait => wait.step === 'pushed:1')?.filter).toMatchObject({ head: after })
      // The carried approval is of the head the sync pushed, which is what it waits for and merges.
      expect(run.waits.find(wait => wait.step === 'approved:2')?.filter).toMatchObject({ head: after })
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it('reads again, gating nothing, while the forge still shows a head from before the push', async () => {
      const read = '2026-11-12T12:00:00.000Z'

      const run = await Effect.runPromise(
        // The stale head is not where the Runner's merge started, as after a fix it pushed earlier.
        shepherdOn([green(before), { ...green(before), readAt: read }, green(after)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({ from: fixed }) },
          events: {
            'mergeable:1': unmergeable,
            'pushed:1': event('change_request.mergeable', { changeRequestId: 'cr-1', mergeable: true, head: after }),
            'mergeable:3': landed['mergeable:1'],
            'approved:3': landed['approved:1']
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      // Only an Event since the stale read ends the pause: the one that ended pushed:1 does not.
      expect(run.waits.find(wait => wait.step === 'pushed-again:2')).toMatchObject({
        filter: { head: after },
        since: read
      })
      expect(run.waits.some(wait => wait.step === 'approved:2')).toBe(false)
      expect(run.waits.find(wait => wait.step === 'approved:3')?.filter).toMatchObject({ head: after })
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it('stops for a person when the forge keeps showing the head from before the push', async () => {
      const run = await Effect.runPromise(
        shepherdOn([green(before)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({}) },
          events: { 'mergeable:1': unmergeable }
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
        shepherdOn([green(before), green(before), green(after)], {
          input: { merge: true, branch: 'main' },
          mergeResults: [{ status: 'conflict' }, { status: 'merged', revision: 'merged-1' }],
          outputs: { 'sync:2': caughtUp({}) },
          events: {
            ...landed,
            'mergeable:2': landed['mergeable:1'],
            'mergeable:3': landed['mergeable:1'],
            'approved:3': landed['approved:1']
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:2'])
      expect(run.merges.map(merge => merge.head)).toEqual([before, after])
    })

    it('reviews only the files whose conflicts it settled, at the new head, and approves that head on a clean review', async () => {
      const run = await Effect.runPromise(
        // The read after its review shows the approval it recorded.
        shepherdOn([green(before), green(after), { ...green(after), approved: after }], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'] }) },
          children: { 'review:2': reviewed([]) },
          events: { 'mergeable:1': unmergeable, 'mergeable:3': landed['mergeable:1'] }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.childLaunches).toEqual([
        {
          step: 'review:2',
          loop: 'review',
          input: { base: 'origin/main', deliveredBy: 'cr-1', head: after, files: ['src/a.ts'] }
        }
      ])
      expect(run.approvals).toEqual([
        expect.objectContaining({ changeRequestId: 'cr-1', head: after, review: 'review:2', carries: 'sync:1' })
      ])
      // Its own approval is the one it needs, so it waits for no other.
      expect(run.waits.map(wait => wait.step)).not.toContain('approved:3')
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it('reviews a migration the sync rewrote, sends findings through its fix path, and reviews again with what the fix changed', async () => {
      const migration = 'packages/db/migrations/0042_sessions/migration.sql'
      const major = reviewed([{ severity: 'major', file: 'src/saml.ts' }]).findings
      const outOfScopeFindings = major.map(finding => ({ ...finding, item: 'SAML' }))

      const run = await Effect.runPromise(
        shepherdOn([green(before), green(after), green(fixed)], {
          input: { merge: true, branch: 'main' },
          outputs: {
            'sync:1': caughtUp({ rewritten: [migration], changed: [migration] }),
            'review-fix:2': { summary: 'Put the backfill back', changed: true }
          },
          children: {
            'review:2': { ...reviewed([{ severity: 'blocker', file: migration }]), outOfScopeFindings },
            'review:3': reviewed([])
          },
          events: {
            'mergeable:1': unmergeable,
            'mergeable:2': landed['mergeable:1'],
            'mergeable:3': landed['mergeable:1']
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.agentLaunches.find(launch => launch.step === 'review-fix:2')?.prompt).toContain(
        `${migration}:1 (blocker): Both sides of the conflict were dropped`
      )
      expect(run.childLaunches.find(child => child.step === 'review:3')?.input).toMatchObject({
        head: fixed,
        files: [migration],
        since: after,
        earlier: [expect.objectContaining({ id: `${migration}:1` })],
        outOfScopeFindings
      })
      expect(run.approvals).toEqual([expect.objectContaining({ head: fixed, review: 'review:3', carries: 'sync:1' })])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it('reviews a green head its catch-up pushed at once, before any mergeability Event, and merges it', async () => {
      const run = await Effect.runPromise(
        shepherdOn([{ ...green(before), conflicts: true }, green(after), { ...green(after), approved: after }], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'] }) },
          children: { 'review:2': reviewed([]) },
          events: { 'mergeable:3': landed['mergeable:1'] }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.childLaunches.map(launch => launch.step)).toEqual(['review:2'])
      // No wait on mergeability comes between the push and its review.
      expect(names.filter(name => name.startsWith('mergeable:'))).toEqual(['mergeable:3'])
      expect(names.indexOf('review:2')).toBeLessThan(names.indexOf('mergeable:3'))
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it('reviews both the conflicts it settled and a migration regenerated while the merge was open', async () => {
      const migration = 'packages/db/migrations/0042_sessions/migration.sql'
      const old = 'packages/db/migrations/0041_sessions/migration.sql'

      const run = await Effect.runPromise(
        shepherdOn([green(before), green(after), { ...green(after), approved: after }], {
          input: { merge: true, branch: 'main' },
          outputs: {
            'sync:1': caughtUp({
              conflicted: ['packages/db/src/schema.ts'],
              rewritten: [old, migration],
              changed: [old, migration, 'packages/db/src/schema.ts']
            })
          },
          children: { 'review:2': reviewed([]) },
          events: { 'mergeable:1': unmergeable, 'mergeable:3': landed['mergeable:1'] }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.childLaunches.map(child => child.input)).toEqual([
        { base: 'origin/main', deliveredBy: 'cr-1', head: after, files: ['packages/db/src/schema.ts', old, migration] }
      ])
    })

    it('waits for a person when Kitman refuses the review of the files, as when nobody approved the head it merged from', async () => {
      const run = await Effect.runPromise(
        shepherdOn([green(before), green(after)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'] }) },
          children: { 'review:2': reviewed([]) },
          approve: () => ({ approved: false, reason: `Nobody approved ${before}` }),
          events: { 'mergeable:1': unmergeable, 'mergeable:2': landed['mergeable:1'] }
        })
      )

      expect(run.waits.find(wait => wait.step === 'approved:2')?.filter).toMatchObject({ head: after })
      expect(run.merges).toEqual([])
      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: `Nobody approved the head after merging main in, whose files' review passed but did not approve it: Nobody approved ${before}`
      })
    })

    it('reviews the files each catch-up settled at the head it pushed, before the next catch-up', async () => {
      const later = 'd'.repeat(40)
      const approvedAt = (head: string): PipelineStatus => ({ ...green(head), approved: head })

      const run = await Effect.runPromise(
        shepherdOn([green(before), green(after), approvedAt(after), green(later), approvedAt(later)], {
          input: { merge: true, branch: 'main' },
          outputs: {
            'sync:1': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'] }),
            'sync:3': caughtUp({ from: after, head: later, conflicted: ['src/b.ts'], changed: ['src/b.ts'] })
          },
          children: { 'review:2': reviewed([]), 'review:4': reviewed([]) },
          events: { 'mergeable:1': unmergeable, 'mergeable:3': unmergeable, 'mergeable:5': landed['mergeable:1'] }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.childLaunches.map(child => child.input)).toEqual([
        { base: 'origin/main', deliveredBy: 'cr-1', head: after, files: ['src/a.ts'] },
        { base: 'origin/main', deliveredBy: 'cr-1', head: later, files: ['src/b.ts'] }
      ])
      expect(run.approvals).toEqual([
        expect.objectContaining({ head: after, review: 'review:2', carries: 'sync:1' }),
        expect.objectContaining({ head: later, review: 'review:4', carries: 'sync:3' })
      ])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: later }])
    })

    /** The files a catch-up merge settled still block after two head-fix rounds; `approved` is the last approved head. */
    const stillBlocking = (approved: string | undefined) => {
      const blocked = reviewed([{ severity: 'major', file: 'src/a.ts' }])
      const at = (head: string) => ({ ...green(head), ...(approved === undefined ? undefined : { approved }) })

      return Effect.runPromise(
        shepherdOn([at(before), at(after), at(fixed)], {
          input: { merge: true, branch: 'main' },
          fullAuto: true,
          outputs: {
            'sync:1': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'] }),
            'review-fix:2': { summary: 'Tried', changed: false },
            'review-fix:3': { summary: 'Tried again', changed: false }
          },
          children: { 'review:2': blocked, 'review:3': blocked, 'review:4': blocked },
          events: {
            'mergeable:1': unmergeable,
            'mergeable:2': landed['mergeable:1'],
            'mergeable:3': landed['mergeable:1'],
            'mergeable:4': landed['mergeable:1']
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
      expect(run.steps.map(step => step.name)).toContain('rounds:4')
      // Each review after a fix follows the findings up and reviews the fix since the head the last one read.
      expect(run.childLaunches.find(launch => launch.step === 'review:3')?.input).toMatchObject({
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
        shepherdOn([green(before), green(after)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({ changed: ['src/b.ts'] }) },
          events: { 'mergeable:1': unmergeable, 'mergeable:2': landed['mergeable:1'] }
        })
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
        shepherdOn([green(before), running, { ...green(after), approved: after }], {
          fullAuto: true,
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({ changed: ['src/b.ts'] }) },
          children: { 'head-review:2': reviewed([]), release: { status: 'deployed', reason: 'deployed' } },
          events: {
            'mergeable:1': unmergeable,
            'wait:2': event('change_request.pipeline', { changeRequestId: 'cr-1', head: after }),
            'mergeable:3': landed['mergeable:1']
          }
        })
      )

      const order = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(order.indexOf('head-review:2')).toBeLessThan(order.indexOf('wait:2'))
      expect(run.approvals).toEqual([expect.objectContaining({ head: after, review: 'head-review:2' })])
      // Its own approval of the head is the one it needs, so it neither waits for another nor reviews again.
      expect(run.waits.map(wait => wait.step)).not.toContain('approved:3')
      expect(run.childLaunches.map(launch => launch.step)).toEqual(['head-review:2', 'release'])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it('runs the pipeline on the Runner at the head a merge that changed its diff pushed before it asks whether to review it', async () => {
      const run = await Effect.runPromise(
        shepherdOn([green(before), onRunner(after), { ...green(after), source: 'reported' }], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({ changed: ['src/b.ts'] }) },
          events: { 'mergeable:1': unmergeable, 'mergeable:3': landed['mergeable:1'], 'approval:3': approvedAt(after) }
        })
      )

      const order = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(order.indexOf('pipeline-run:2')).toBeGreaterThan(order.indexOf('sync:1'))
      expect(order.indexOf('pipeline-run:2')).toBeLessThan(order.indexOf('unapproved:3'))
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it('reviews the head again when its own approval was taken back before its pipeline passed, in full auto', async () => {
      const running: PipelineStatus = { head: after, status: 'running', source: 'forge', jobs: [] }

      const run = await Effect.runPromise(
        shepherdOn([green(before), running, green(after)], {
          fullAuto: true,
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({ changed: ['src/b.ts'] }) },
          children: {
            'head-review:2': reviewed([]),
            'head-review:3': reviewed([]),
            release: { status: 'deployed', reason: 'deployed' }
          },
          events: {
            'mergeable:1': unmergeable,
            'wait:2': event('change_request.pipeline', { changeRequestId: 'cr-1', head: after }),
            'mergeable:3': landed['mergeable:1']
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      // The read after its review shows no approval of the head, as a request for changes leaves it.
      expect(run.waits.map(wait => wait.step)).toContain('approved:3')
      expect(run.childLaunches.map(launch => launch.step)).toEqual(['head-review:2', 'head-review:3', 'release'])
      expect(run.approvals.map(approval => approval.review)).toEqual(['head-review:2', 'head-review:3'])
    })

    it('waits for an approval when Kitman refuses to carry one, and says why', async () => {
      const run = await Effect.runPromise(
        shepherdOn([green(before), green(after)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({}) },
          approve: () => ({ approved: false, reason: `Nobody approved ${before}` }),
          events: { 'mergeable:1': unmergeable, 'mergeable:2': landed['mergeable:1'] }
        })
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
        shepherdOn([red(before), red(fixed)], {
          fullAuto: true,
          // Kitman puts the Run on the ChangeRequest's branch, so its own branch is not the target.
          input: {
            taskId: 'task-1',
            branch: 'fix/cache-key',
            continuing: {
              changeRequestId: 'cr-1',
              number: '7',
              url: 'https://gitlab.com/acme/platform/-/merge_requests/7',
              branch: 'fix/cache-key',
              targetBranch: 'main'
            }
          },
          outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Tried' } }
        })
      )

      // Build gets the Task back, and the ChangeRequest's target to merge into, not its branch.
      expect(output(run.result)).toEqual({
        status: 'handed_back',
        reason: `The pipeline at ${fixed} still fails after 1 ci-fix rounds`,
        fixRounds: 1,
        replies: 0,
        unsettled: [`The pipeline at ${fixed} still fails after 1 ci-fix rounds`],
        handBack: {
          changeRequestId: 'cr-1',
          words: expect.stringContaining('FAIL a.test.ts'),
          taskId: 'task-1',
          branch: 'main'
        }
      })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['ci-fix:1'])
      expect(run.steps.find(step => step.name === 'rounds:2')).toMatchObject({ kind: 'ask' })
      // The offer starts Build on the ChangeRequest with what is still open.
      expect(shepherd.offers).toContainEqual({
        id: 'build',
        title: 'Hand back to Build',
        loop: 'build',
        from: 'handBack'
      })
    })

    it('hands back by default in a gated Team too, and runs another round only when a person says so', async () => {
      const gated = await Effect.runPromise(
        shepherdOn([red(before), red(fixed)], { outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Tried' } } })
      )

      expect(output(gated.result)).toMatchObject({ status: 'handed_back' })

      const another = await Effect.runPromise(
        shepherdOn([red(before), red(fixed), green(after)], {
          input: { merge: true },
          answers: { 'rounds:2': 'One more round' },
          outputs: {
            'ci-fix:1': { verdict: 'fixed', summary: 'Tried' },
            'ci-fix:2': { verdict: 'fixed', summary: 'Fixed' }
          },
          events: { 'mergeable:3': landed['mergeable:1'], 'approved:3': kitmanApprovedAt(after) }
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
        shepherdOn([failed, failed, { ...green(fixed), source: 'reported', runnerChecks: ['platform-quality'] }], {
          fullAuto: true,
          input: { merge: true },
          answers: { ship: 'Not now' },
          outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Removed the unused imports' } },
          verifications: {
            'pipeline-fix:2': { revision: fixed, tree: fixed, passed: true, checks: [] }
          },
          events: {
            'pushed-again:3': event('change_request.mergeable', { changeRequestId: 'cr-1', head: fixed }),
            'mergeable:3': landed['mergeable:1'],
            'approved:3': kitmanApprovedAt(fixed)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.steps.some(step => step.name.startsWith('rounds:'))).toBe(false)
      // The pipeline runs at the Run's own head, which is what the fix pushed, not at the head the forge showed.
      expect(run.verifyLaunches.find(launch => launch.step === 'pipeline-fix:2')).toEqual({
        step: 'pipeline-fix:2',
        checks: ['platform-quality']
      })
      expect(run.reports.map(report => report.verification)).toEqual(['pipeline-fix:2'])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it("waits for the forge's pipeline on a ci-fix's push before judging the round limit, and merges the green head", async () => {
      const read = '2026-11-13T09:00:00.000Z'

      const run = await Effect.runPromise(
        shepherdOn([red(before), { ...red(before), readAt: read }, green(fixed)], {
          input: { merge: true },
          outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Removed the unused imports' } },
          events: {
            'fix-pushed:2': event('change_request.pipeline', {
              changeRequestId: 'cr-1',
              head: fixed,
              status: 'running'
            }),
            'mergeable:3': landed['mergeable:1'],
            'approved:3': kitmanApprovedAt(fixed)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.waits.find(wait => wait.step === 'fix-pushed:2')).toMatchObject({
        event: 'change_request.pipeline',
        since: read
      })
      expect(run.steps.some(step => step.name.startsWith('rounds:'))).toBe(false)
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it("keeps waiting for the forge's pipeline on a ci-fix's push when the forge still shows the head before it after the Event", async () => {
      const read = '2026-11-13T09:00:00.000Z'
      const stale = { ...red(before), readAt: read }

      const run = await Effect.runPromise(
        shepherdOn([red(before), stale, stale, green(fixed)], {
          fullAuto: true,
          input: { merge: true },
          answers: { ship: 'Not now' },
          outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Removed the unused imports' } },
          events: {
            'fix-pushed:2': event('change_request.pipeline', {
              changeRequestId: 'cr-1',
              head: fixed,
              status: 'success'
            }),
            'mergeable:4': landed['mergeable:1'],
            'approved:4': kitmanApprovedAt(fixed)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.steps.some(step => step.name.startsWith('rounds:'))).toBe(false)
      expect(run.waits.find(wait => wait.step === 'pushed-again:3')).toMatchObject({ filter: { head: fixed } })
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it('looks again rather than judging the head before a ci-fix when no pipeline on its push comes in time', async () => {
      const read = '2026-11-13T09:00:00.000Z'
      const stale = { ...red(before), readAt: read }

      const run = await Effect.runPromise(
        shepherdOn([red(before), stale, stale, green(fixed)], {
          fullAuto: true,
          input: { merge: true },
          answers: { ship: 'Not now' },
          outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Removed the unused imports' } },
          events: {
            'mergeable:4': landed['mergeable:1'],
            'approved:4': kitmanApprovedAt(fixed)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.steps.some(step => step.name.startsWith('rounds:'))).toBe(false)
      expect(run.waits.map(wait => wait.step).filter(step => step.startsWith('fix-pushed:'))).toEqual([
        'fix-pushed:2',
        'fix-pushed:3'
      ])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it('stops as needs you rather than judging the head before a ci-fix when three looks find no pipeline on its push', async () => {
      const run = await Effect.runPromise(
        shepherdOn([red(before), { ...red(before), readAt: '2026-11-13T09:00:00.000Z' }], {
          fullAuto: true,
          outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Removed the unused imports' } }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'needs_you',
        reason: `The fix from ${before} left a change, but the forge showed no pipeline on a new head after three looks`,
        fixRounds: 1
      })
      expect(run.waits.map(wait => wait.step).filter(step => step.startsWith('fix-pushed:'))).toEqual([
        'fix-pushed:2',
        'fix-pushed:3',
        'fix-pushed:4'
      ])
      expect(run.steps.some(step => step.name.startsWith('rounds:'))).toBe(false)
    })

    it("keeps looking at the head a ci-fix pushed while the forge still shows the one before after its pipeline's Event, never judging the old head", async () => {
      const read = '2026-11-13T09:00:00.000Z'
      const stale = { ...red(before), readAt: read }

      const run = await Effect.runPromise(
        shepherdOn([red(before), stale], {
          fullAuto: true,
          outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Removed the unused imports' } },
          events: {
            'fix-pushed:2': event('change_request.pipeline', {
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
      expect(run.steps.some(step => step.name.startsWith('rounds:'))).toBe(false)
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['ci-fix:1'])
    })

    it('counts a head-fix that left nothing to push without waiting on the forge, and asks at the limit', async () => {
      const blocked = reviewed([{ severity: 'blocker', file: 'src/a.ts' }])

      const run = await Effect.runPromise(
        shepherdOn([green(before)], {
          fullAuto: true,
          input: { merge: true },
          outputs: {
            'head-fix:1': { summary: 'Rebutted it', changed: false },
            'head-fix:2': { summary: 'Rebutted it again', changed: false }
          },
          events: {
            'mergeable:1': landed['mergeable:1'],
            'mergeable:2': landed['mergeable:1'],
            'mergeable:3': landed['mergeable:1']
          },
          children: { 'head-review:1': blocked, 'head-review:2': blocked, 'head-review:3': blocked }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'handed_back', fixRounds: 2 })
      expect(run.waits.some(wait => wait.step.startsWith('fix-pushed:'))).toBe(false)
      expect(run.steps.find(step => step.name === 'rounds:3')).toMatchObject({ kind: 'ask' })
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
        shepherdOn([failed], {
          fullAuto: true,
          outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Tried' } },
          verifications: {
            'pipeline-fix:2': { revision: before, tree: before, passed: false, checks: [] }
          }
        })
      )

      expect(output(run.result)).toMatchObject({
        status: 'handed_back',
        reason: `The pipeline at ${before} still fails after 1 ci-fix rounds`,
        fixRounds: 1
      })
      expect(run.steps.find(step => step.name === 'rounds:2')).toMatchObject({ kind: 'ask' })
    })

    it('reads the head its last head-fix pushed before reviewing again, and merges it once the review passes', async () => {
      const blocked = reviewed([{ severity: 'blocker', file: 'src/a.ts' }])
      const read = '2026-11-13T09:00:00.000Z'

      const run = await Effect.runPromise(
        shepherdOn([green(before), { ...green(before), readAt: read }, green(fixed)], {
          fullAuto: true,
          input: { merge: true },
          answers: { ship: 'Not now' },
          outputs: { 'head-fix:1': { summary: 'Fixed it', changed: true } },
          events: {
            'mergeable:1': landed['mergeable:1'],
            'fix-pushed:2': event('change_request.pipeline', {
              changeRequestId: 'cr-1',
              head: fixed,
              status: 'success'
            }),
            'mergeable:3': landed['mergeable:1']
          },
          children: { 'head-review:1': blocked, 'head-review:3': reviewed([]) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.childLaunches.map(launch => launch.step)).toEqual(['head-review:1', 'head-review:3'])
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
        shepherdOn([green(before), green(fixed), green(later)], {
          fullAuto: true,
          outputs: {
            'head-fix:1': { summary: 'Tried', changed: true },
            'head-fix:2': { summary: 'Tried again', changed: true }
          },
          events: {
            'mergeable:1': landed['mergeable:1'],
            'mergeable:2': landed['mergeable:1'],
            'mergeable:3': landed['mergeable:1']
          },
          children: {
            'head-review:1': { ...apart, scope },
            'head-review:2': { ...blocked, scope },
            'head-review:3': { ...apart, scope }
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
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['head-fix:1', 'head-fix:2'])
      expect(run.merges).toEqual([])
    })
  })

  describe('a head review', () => {
    it('reviews only what changed since the last approved head, and approves the head on a pass', async () => {
      const run = await Effect.runPromise(
        shepherdOn([{ ...green(fixed), approved: before }], {
          fullAuto: true,
          events: { 'mergeable:1': landed['mergeable:1'] },
          children: {
            // The review found a blocker in code that was approved before, which does not block.
            'head-review:1': {
              ...reviewed([]),
              approvedFindings: reviewed([{ severity: 'blocker', file: 'src/old.ts' }]).findings
            },
            release: { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' }
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      expect(run.childLaunches[0]).toEqual({
        step: 'head-review:1',
        loop: 'review',
        input: { base: 'origin/HEAD', deliveredBy: 'cr-1', head: fixed, approved: before }
      })
      expect(run.approvals).toEqual([
        expect.objectContaining({
          head: fixed,
          review: 'head-review:1',
          summary: `A review of what changed between ${before}, the last approved head, and ${fixed} passed with nothing blocking.`
        })
      ])
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: fixed }])
    })

    it('fixes only the blocking findings about what changed, and reviews the fix against the same approved head', async () => {
      const findings = reviewed([{ severity: 'major', file: 'src/new.ts' }])
      const later = 'd'.repeat(40)

      const run = await Effect.runPromise(
        shepherdOn(
          [
            { ...green(fixed), approved: before },
            { ...green(later), approved: before }
          ],
          {
            fullAuto: true,
            outputs: { 'head-fix:1': { summary: 'Fixed src/new.ts', changed: true } },
            events: { 'mergeable:1': landed['mergeable:1'], 'mergeable:2': landed['mergeable:1'] },
            children: {
              'head-review:1': findings,
              'head-review:2': reviewed([]),
              release: { status: 'deployed', reason: 'v1.4.0 deployed', tag: 'v1.4.0' }
            }
          }
        )
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.agentLaunches[0]?.prompt).toContain(`A review of what changed between ${before} and ${fixed}`)
      expect(run.childLaunches[1]).toMatchObject({
        step: 'head-review:2',
        input: { head: later, approved: before, earlier: findings.findings }
      })
    })
  })

  describe('a failure the target branch shares', () => {
    const failedOnRunner = (head: string): PipelineStatus => ({
      head,
      status: 'failed',
      source: 'reported',
      jobs: [{ name: 'platform-quality', status: 'failed', logTail: 'git worktree: not a repository' }],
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
        shepherdOn([failedOnRunner(before), failedOnRunner(before), green(after)], {
          input: { merge: true, branch: 'main' },
          verifications: { 'target-check:1': atTarget('failed') },
          outputs: { 'sync:2': caughtUp({}) },
          events: {
            'target-moved:1': otherMerged,
            'mergeable:3': landed['mergeable:1'],
            'approved:3': kitmanApprovedAt(after)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      expect(run.steps.find(step => step.name === 'target-check:1')).toMatchObject({
        kind: 'verify',
        status: 'succeeded'
      })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:2'])
      expect(run.notes).toEqual([
        `Shepherd is waiting for main to change instead of fixing ${before}: main fails platform-quality at its own head too, so no fix here can mend it`
      ])
      // Only a merge into this target wakes it.
      expect(run.waits.find(wait => wait.step === 'target-moved:1')).toMatchObject({
        event: 'change_request.closed',
        filter: { merged: true, targetBranch: 'main' }
      })
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: after }])
    })

    it('looks at the target again after a quiet wait, and merges it in once it passes', async () => {
      const run = await Effect.runPromise(
        shepherdOn([failedOnRunner(before), failedOnRunner(before), failedOnRunner(before), green(after)], {
          input: { merge: true, branch: 'main' },
          verifications: {
            'target-check:1': atTarget('failed'),
            'target-check:2': atTarget('failed'),
            'target-check:3': atTarget('passed')
          },
          outputs: { 'sync:3': caughtUp({}) },
          events: { 'mergeable:4': landed['mergeable:1'], 'approved:4': kitmanApprovedAt(after) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      expect(run.steps.map(step => step.name).filter(name => name.startsWith('target-moved'))).toEqual([
        'target-moved:1',
        'target-moved:2'
      ])
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:3'])
    })

    it("fixes the branch's own failure when the target passes the check, saying so to the implementer", async () => {
      const run = await Effect.runPromise(
        shepherdOn([failedOnRunner(before), { ...green(fixed), source: 'reported' }], {
          input: { merge: true, branch: 'main' },
          verifications: { 'target-check:1': atTarget('passed') },
          outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Fixed it' } },
          events: { 'mergeable:2': landed['mergeable:1'], 'approved:2': kitmanApprovedAt(fixed) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.agentLaunches[0]?.prompt).toContain(
        'Kitman ran platform-quality at the head of `origin/main` and they passed there'
      )
      expect(run.agentLaunches[0]?.prompt).not.toContain('answer pre_existing')
    })

    it('waits rather than stopping when a ci-fix finds a failure the forge runs is pre-existing', async () => {
      const run = await Effect.runPromise(
        shepherdOn([red(before)], {
          input: { branch: 'main' },
          outputs: {
            'ci-fix:1': { verdict: 'pre_existing', summary: 'also red on main' },
            'sync:3': { status: 'conflict', files: ['a.ts'], reason: 'Both sides rewrote parse' }
          },
          events: { 'target-moved:2': otherMerged }
        })
      )

      // It fixes nothing more while it waits, and merges the target in once something lands there.
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['ci-fix:1', 'sync:3'])
      expect(run.notes[0]).toContain('the failure is pre-existing on the target branch: also red on main')
      expect(output(run.result)).toMatchObject({
        status: 'handed_back',
        reason: 'Merging main in conflicts on a.ts: Both sides rewrote parse',
        fixRounds: 0
      })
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
        shepherdOn([sharedAt(first), sharedAt(first), sharedAt(second), green(after)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:3': caughtUp({}) },
          events: {
            // A merge that left the target's head as it was, then one that moved it.
            'target-moved:1': otherMerged,
            'target-moved:2': otherMerged,
            'mergeable:4': landed['mergeable:1'],
            'approved:4': kitmanApprovedAt(after)
          }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      // No model time and no Runner proves it is the target's: the forge's own checks on the target say so.
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:3'])
      expect(run.steps.filter(step => step.kind === 'verify')).toEqual([])
      expect(run.notes).toEqual([
        `Shepherd is waiting for main to change instead of fixing ${before}: main fails test at its own head too, so no fix here can mend it`,
        `Shepherd is waiting for main to change instead of fixing ${before}: main fails test at its own head too, so no fix here can mend it`
      ])
      expect(run.waits.find(wait => wait.step === 'target-moved:1')).toMatchObject({
        filter: { merged: true, targetBranch: 'main', repository: 'repo-1' }
      })
    })

    it('fixes only the failures the target passes, and tells the implementer which ones the target fails too', async () => {
      const run = await Effect.runPromise(
        shepherdOn([redOnForge(before, ['lint', 'test'], { head: 'e'.repeat(40), failed: ['lint'] }), green(fixed)], {
          input: { merge: true, branch: 'main' },
          outputs: { 'ci-fix:1': { verdict: 'fixed', summary: 'Fixed test' } },
          events: { 'mergeable:2': landed['mergeable:1'], 'approved:2': kitmanApprovedAt(fixed) }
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
        shepherdOn([red(before), red(before), red(after), green(fixed)], {
          fullAuto: true,
          input: { merge: true, branch: 'main' },
          outputs: {
            'ci-fix:1': { verdict: 'pre_existing', summary: 'also red on main' },
            'sync:2': caughtUp({}),
            'ci-fix:3': { verdict: 'fixed', summary: 'Fixed its own failure' }
          },
          events: {
            'target-moved:1': otherMerged,
            'mergeable:4': landed['mergeable:1'],
            'approved:4': kitmanApprovedAt(fixed)
          },
          children: { release: { status: 'deployed', reason: 'deployed', tag: 'v1.0.0' } }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 1 })
      expect(run.agentLaunches.map(launch => launch.step)).toEqual(['ci-fix:1', 'sync:2', 'ci-fix:3'])
      expect(run.steps.filter(step => step.name.startsWith('rounds:'))).toEqual([])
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
        shepherdOn(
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
              'sync:1': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'], head: synced }),
              'sync:3': caughtUp({ from: synced, head: fixed }),
              'sync:6': caughtUp({ from: fixed, head: landing })
            },
            children: { 'review:3': reviewed([]) },
            verifications: { 'target-check:5': atTarget('failed') },
            events: { 'mergeable:8': landed['mergeable:1'], 'approved:8': kitmanApprovedAt(landing) }
          }
        )
      )

      const order = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
      // At the head the first catch-up pushed, its pipeline starts at once, then the review of the files it settled,
      // and only then is the target that moved again merged in.
      expect(order.indexOf('pipeline-run:2')).toBeLessThan(order.indexOf('review:3'))
      expect(order.indexOf('review:3')).toBeLessThan(order.indexOf('sync:3'))
      expect(order.some(name => name.startsWith('unapproved:'))).toBe(false)
      expect(run.approvals).toEqual([
        expect.objectContaining({ head: synced, review: 'review:3', carries: 'sync:1' }),
        expect.objectContaining({ head: fixed, carries: 'sync:3' }),
        expect.objectContaining({ head: landing, carries: 'sync:6' })
      ])
      // Each head a catch-up pushed gets its pipeline run on the Runner straight away.
      expect(run.verifyLaunches.map(launch => [launch.step, launch.revision])).toEqual([
        ['pipeline-run:2', synced],
        ['pipeline-run:4', fixed],
        ['target-check:5', 'origin/main'],
        ['pipeline-run:7', landing]
      ])
      // A red target is read again after one pipeline run, within the same look.
      expect(run.waits.find(wait => wait.step === 'target-moved:5')?.timeoutMillis).toBe(10 * 60_000)
      expect(order).toContain('target-read:5:2')
      expect(order.filter(name => name.startsWith('target-moved:'))).toEqual(['target-moved:5'])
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
        shepherdOn(
          [
            behindAt(green(before), first),
            behindAt({ head: after, status: 'running', source: 'forge', jobs: [] }, second),
            behindAt({ ...green(after), approved: after }, second),
            { ...green(landing), approved: landing }
          ],
          {
            input: { merge: true, branch: 'main' },
            outputs: {
              'sync:1': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'] }),
              'sync:3': caughtUp({ from: after, head: landing })
            },
            children: { 'review:2': reviewed([]) },
            events: {
              'wait:2': event('change_request.pipeline', { changeRequestId: 'cr-1', head: after }),
              'mergeable:4': landed['mergeable:1'],
              'approved:4': kitmanApprovedAt(landing)
            }
          }
        )
      )

      const order = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(order).not.toContain('sync:2')
      expect(order.indexOf('review:2')).toBeLessThan(order.indexOf('wait:2'))
      expect(order.indexOf('wait:2')).toBeLessThan(order.indexOf('sync:3'))
      expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: landing }])
    })

    it('reads a red target again each pipeline run within one look, so a target that stays red does not use up the looks', async () => {
      const redAt: PipelineStatus = {
        ...failedOnRunner(before),
        target: { branch: 'main', head: 'e'.repeat(40), jobs: [] }
      }

      const run = await Effect.runPromise(
        shepherdOn([redAt], {
          input: { merge: true, branch: 'main', maxCycles: 2 },
          verifications: { 'target-check:1': atTarget('failed'), 'target-check:2': atTarget('failed') }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(names.filter(name => name.startsWith('target-moved:1'))).toEqual([
        'target-moved:1',
        'target-moved:1:2',
        'target-moved:1:3',
        'target-moved:1:4',
        'target-moved:1:5',
        'target-moved:1:6'
      ])
      expect(names.filter(name => name.startsWith('target-red:'))).toEqual(['target-red:1', 'target-red:2'])
      expect(run.verifyLaunches.map(launch => launch.step)).toEqual(['target-check:1', 'target-check:2'])
    })

    it('stops as merged when its own ChangeRequest is merged while it waits on the target', async () => {
      const run = await Effect.runPromise(
        shepherdOn([failedOnRunner(before)], {
          verifications: { 'target-check:1': atTarget('failed') },
          events: { 'target-moved:1': event('change_request.closed', { changeRequestId: 'cr-1', merged: true }) }
        })
      )

      expect(output(run.result)).toMatchObject({ status: 'merged', reason: 'Someone else merged the ChangeRequest' })
    })
  })

  describe("the target's turn", () => {
    it('holds the turn from its sync to its merge, and passes it on once merged', async () => {
      const run = await Effect.runPromise(
        shepherdOn([{ ...green(before), repository: 'repo-1' }, green(after)], {
          input: { merge: true, branch: 'Release/2.x' },
          outputs: { 'sync:1': caughtUp({}) },
          events: {
            'mergeable:1': unmergeable,
            'mergeable:2': landed['mergeable:1'],
            'approved:2': landed['approved:1']
          }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(run.steps.find(step => step.name === 'turn:1')).toMatchObject({
        kind: 'claim',
        result: { status: 'granted', resource: 'merge:repo-1:release-2.x' }
      })
      expect(names.indexOf('turn:1')).toBeLessThan(names.indexOf('sync:1'))
      expect(names.indexOf('merge-change-request:2')).toBeLessThan(names.indexOf('pass-turn:1'))
      expect(names.filter(name => name.startsWith('turn:'))).toEqual(['turn:1'])
    })

    it('passes the turn on before work that takes a while, such as a review of the files a sync settled', async () => {
      const run = await Effect.runPromise(
        shepherdOn([green(before), green(after), { ...green(after), approved: after }], {
          input: { merge: true, branch: 'main' },
          outputs: { 'sync:1': caughtUp({ conflicted: ['src/a.ts'], changed: ['src/a.ts'] }) },
          children: { 'review:2': reviewed([]) },
          events: { 'mergeable:1': unmergeable, 'mergeable:3': landed['mergeable:1'] }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(output(run.result)).toMatchObject({ status: 'merged' })
      expect(names.indexOf('pass-turn:1')).toBeLessThan(names.indexOf('review:2'))
      expect(names.indexOf('turn:3')).toBeLessThan(names.indexOf('merge-change-request:3'))
    })

    const thread = { id: 't-1', path: 'src/a.ts', line: 3, comments: [{ author: 'ana', body: 'Why?' }] }

    const redOnTarget: PipelineStatus = {
      ...red(after),
      target: { branch: 'main', head: 'e'.repeat(40), jobs: [{ name: 'test', status: 'failed' }] }
    }

    type TurnCase = {
      readonly before: string
      readonly pipelines: readonly PipelineStatus[]
      readonly script: Parameters<typeof shepherdOn>[1]
    }

    const changedSync = caughtUp({ changed: ['src/b.ts'] })

    // Each holds the turn from its sync, and lets it go before work or a wait that takes a while.
    it.each<TurnCase>([
      {
        before: 'ci-fix:2',
        pipelines: [green(before), red(after)],
        script: { outputs: { 'sync:1': caughtUp({}), 'ci-fix:2': { verdict: 'fixed', summary: 'Fixed' } } }
      },
      {
        before: 'target-moved:2',
        pipelines: [green(before), redOnTarget],
        script: { outputs: { 'sync:1': caughtUp({}) } }
      },
      {
        before: 'comments:2',
        pipelines: [green(before), green(after)],
        script: { threads: [[], [thread]], outputs: { 'sync:1': caughtUp({}), 'comments:2': { replies: [] } } }
      },
      {
        before: 'head-review:2',
        pipelines: [green(before), green(after)],
        script: { fullAuto: true, outputs: { 'sync:1': changedSync }, children: { 'head-review:2': reviewed([]) } }
      },
      { before: 'approval:2', pipelines: [green(before), green(after)], script: { outputs: { 'sync:1': changedSync } } }
    ])('lets the turn go before $before', async ({ before: site, pipelines, script }) => {
      const run = await Effect.runPromise(
        shepherdOn(pipelines, {
          ...script,
          input: { merge: true, branch: 'main' },
          events: { 'mergeable:1': unmergeable, 'mergeable:2': landed['mergeable:1'] }
        })
      )

      const names = run.steps.map(step => step.name)

      expect(names.indexOf('turn:1')).toBeLessThan(names.indexOf('sync:1'))
      expect(names.indexOf('sync:1')).toBeLessThan(names.indexOf('pass-turn:1'))
      expect(names.indexOf('pass-turn:1')).toBeLessThan(names.indexOf(site))
      expect(names.indexOf(site)).toBeGreaterThan(-1)
    })

    it('stops as needs you when the turn is left to a Run that kept it', async () => {
      const run = await Effect.runPromise(
        shepherdOn([green(before)], {
          input: { merge: true, branch: 'main' },
          events: { 'mergeable:1': unmergeable },
          claims: {
            'turn:1': {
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

    it('lands three ChangeRequests for one target one after another in full auto, with one sync each and no head review', async () => {
      // One queue for the target's turn that the three Runs share; a merge ahead of them all holds it at first.
      const timeline: string[] = []
      const waiting: { readonly run: string; readonly granted: Deferred.Deferred<void> }[] = []
      let holder: string | undefined = 'cr-0'

      const handOn = Effect.gen(function* () {
        const next = waiting.shift()

        holder = next?.run

        if (next !== undefined) yield* Deferred.succeed(next.granted, undefined)
      })

      const turnFor = (run: string) => (request: { readonly resource: string; readonly action: string }) =>
        Effect.gen(function* () {
          if (request.action === 'let_go') {
            timeline.push(`${run} lets go`)
            yield* handOn

            return undefined
          }

          if (holder !== undefined && holder !== run) {
            timeline.push(`${run} waits for ${holder}`)
            const granted = yield* Deferred.make<void>()

            waiting.push({ run, granted })
            yield* Deferred.await(granted)
          } else holder = run
          timeline.push(`${run} holds`)

          return { status: 'granted' as const, resource: request.resource }
        })

      const shepherded = ['cr-1', 'cr-2', 'cr-3'].map((changeRequestId, index) => {
        const from = String(index + 1).repeat(40)
        const synced = String(index + 4).repeat(40)

        const own = (type: string, payload: Record<string, string | boolean>) =>
          event(type, { changeRequestId, ...payload })

        return shepherdOn(
          [
            { ...green(from), approved: from, repository: 'repo-1' },
            { ...green(synced), approved: synced }
          ],
          {
            fullAuto: true,
            input: { changeRequestId, branch: 'main' },
            // The merge ahead of it moved the target, so it is behind when it looks.
            outputs: { 'sync:1': caughtUp({ from, head: synced }) },
            events: {
              'mergeable:1': own('change_request.mergeable', { mergeable: false }),
              'mergeable:2': own('change_request.mergeable', { mergeable: true }),
              // The approval the clean sync carried to the head it pushed.
              'approved:2': own('change_request.approval', { approved: true, head: synced, source: 'kitman' })
            },
            mergeResults: [{ status: 'merged', revision: `merged-${changeRequestId}` }],
            children: { release: { status: 'deployed', reason: 'deployed', tag: `v1.${index}.0` } },
            claimed: turnFor(changeRequestId),
            onMerge: () => void timeline.push(`${changeRequestId} merges`)
          }
        )
      })

      const aheadLetsGo = Effect.gen(function* () {
        while (waiting.length < 3) yield* Effect.yieldNow
        timeline.push('cr-0 lets go')
        yield* handOn
      })

      const [runs] = await Effect.runPromise(
        Effect.all([Effect.all(shepherded, { concurrency: 'unbounded' }), aheadLetsGo], { concurrency: 'unbounded' })
      )

      for (const run of runs) {
        expect(output(run.result)).toMatchObject({ status: 'merged', fixRounds: 0 })
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['sync:1'])
        expect(run.childLaunches.map(child => child.step)).toEqual(['release'])
        expect(run.approvals).toEqual([expect.objectContaining({ carries: 'sync:1' })])
        expect(run.steps.find(step => step.name === 'turn:1')).toMatchObject({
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
        'cr-1 merges',
        'cr-1 lets go',
        'cr-2 holds',
        'cr-2 merges',
        'cr-2 lets go',
        'cr-3 holds',
        'cr-3 merges',
        'cr-3 lets go'
      ])
    })
  })
})
