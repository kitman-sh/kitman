import { describe, expect, it } from 'bun:test'
import {
  testLoop,
  type MergeResult,
  type PipelineStatus,
  type ReleaseResult,
  StepFailed,
  type VerifyResult
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import release from './release'

const drafted = {
  tag: 'v1.4.0',
  previousTag: 'v1.3.2',
  title: 'Release 1.4.0',
  notes: '- Faster order totals (!41)\n- Fix refund rounding (!42)',
  changeRequests: ['!41', '!42']
}

const deployEvent = (tag: string, status: string) => ({ type: 'deploy', payload: { tag, status } })

const green: PipelineStatus = { head: 'h1', status: 'success', source: 'forge', jobs: [] }

/** Records the releases, merges and artifacts the Activities were asked to make. */
const host = (
  pipelines: readonly PipelineStatus[] = [green],
  merges: readonly MergeResult[] = [{ status: 'merged', revision: 'merge-1' }]
) => {
  const released: {
    readonly tag: string
    readonly revision?: string | undefined
    readonly title: string
    readonly notes: string
  }[] = []

  const stored: {
    readonly kind: string
    readonly title: string
    readonly text: string
    readonly data?: unknown
  }[] = []

  const merged: { readonly changeRequestId: string; readonly head?: string | undefined }[] = []
  const reruns: { readonly ref?: string; readonly all?: boolean; readonly changeRequestId?: string }[] = []
  let read = 0

  return {
    released,
    stored,
    merged,
    reruns,
    activities: {
      release: {
        run: (request: (typeof released)[number]) =>
          Effect.sync((): ReleaseResult => {
            released.push(request)

            return {
              tag: request.tag,
              revision: request.revision ?? 'abc123',
              url: `https://code.example/acme/app/releases/${request.tag}`
            }
          })
      },
      artifact: {
        run: (request: (typeof stored)[number]) =>
          Effect.sync(() => {
            stored.push(request)

            return { artifactId: `artifact-${stored.length}` }
          })
      },
      changeRequestRead: {
        pipeline: () => Effect.sync(() => pipelines[Math.min(read++, pipelines.length - 1)] ?? green),
        reviewThreads: () => Effect.succeed({ threads: [] })
      },
      mergeChangeRequest: {
        run: (request: (typeof merged)[number]) =>
          Effect.sync((): MergeResult => {
            merged.push(request)

            return merges[Math.min(merged.length - 1, merges.length - 1)] ?? { status: 'conflict' }
          }),
        rerun: (request: (typeof reruns)[number]) =>
          Effect.sync(() => {
            reruns.push(request)

            return { head: 'abc123', pipelines: 1 }
          })
      }
    }
  }
}

const value = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Release failed: ${String(result.cause)}`)

  return result.value
}

const failing: VerifyResult = {
  revision: 'abc123',
  tree: 't1',
  passed: false,
  checks: [
    { name: 'test', command: 'bun test', status: 'failed', preExisting: false, durationMs: 900, evidenceId: 'e1' }
  ]
}

describe('release', () => {
  it('gates on the checks, asks with no default, tags the commit the gate proved under a deploy claim, and reports the deploy', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* testLoop(release, {
          input: {},
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          // The branch may move after the gate; the tag still goes on the commit the gate proved.
          verifications: { gate: { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          answers: { approve: 'Approve' },
          events: { deploy: deployEvent('v1.4.0', 'succeeded') },
          activities
        })

        expect(value(run.result)).toEqual({
          status: 'deployed',
          reason: 'v1.4.0 deployed',
          tag: 'v1.4.0',
          notesArtifactId: 'artifact-1',
          revision: 'gated-1',
          url: 'https://code.example/acme/app/releases/v1.4.0'
        })
        expect(run.steps.map(step => step.name)).toEqual([
          'gate',
          'draft-notes',
          'approve',
          'notes',
          'deploy-target',
          'pick-version',
          'tag',
          'run-deploy',
          'deploy',
          'report'
        ])
        expect(released).toEqual([{ tag: 'v1.4.0', revision: 'gated-1', title: 'Release 1.4.0', notes: drafted.notes }])
        expect(stored.map(artifact => artifact.kind)).toEqual(['release_notes', 'release_report'])
        // With no .kitman/deploy, the Runner finds none and no agent is started to say so.
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['draft-notes', 'pick-version'])
      })
    ))

  it('stops before asking anyone when the gate fails and fails again in a fresh checkout, naming the failing check', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* testLoop(release, {
          input: { revision: 'abc123' },
          verifications: { gate: failing, 'gate:retry': failing },
          activities
        })

        expect(value(run.result)).toEqual({
          status: 'gate_failed',
          reason: 'The checks fail at abc123, and again in a fresh checkout: test',
          revision: 'abc123'
        })
        expect(run.steps.map(step => step.name)).toEqual(['gate', 'gate:retry'])
        expect(stored).toEqual([])
        expect(released).toEqual([])
      })
    ))

  it('reruns a failure recorded at the revision, and retries only the failed checks at the commit the gate checked', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* testLoop(release, {
          input: { revision: 'master' },
          verifications: { gate: failing, 'gate:retry': failing },
          activities
        })

        expect(run.verifyLaunches).toEqual([
          { step: 'gate', revision: 'master', rerunFailed: true },
          { step: 'gate:retry', revision: 'abc123', checks: ['test'], rerunFailed: true }
        ])
      })
    ))

  it('fails the gate when the retry passes only because its failing check reads as pre-existing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* testLoop(release, {
          input: { revision: 'abc123' },
          verifications: {
            gate: failing,
            'gate:retry': {
              ...failing,
              passed: true,
              checks: failing.checks.map(check => ({ ...check, preExisting: true, evidenceId: 'e2' }))
            }
          },
          activities
        })

        expect(value(run.result)).toEqual({
          status: 'gate_failed',
          reason: 'The checks fail at abc123, and again in a fresh checkout: test',
          revision: 'abc123'
        })
        expect(run.steps.map(step => step.name)).toEqual(['gate', 'gate:retry'])
        expect(stored).toEqual([])
        expect(released).toEqual([])
      })
    ))

  it('records a check that passes in a fresh checkout as an environment failure, and releases', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* testLoop(release, {
          input: { revision: 'abc123' },
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          verifications: {
            gate: failing,
            'gate:retry': {
              ...failing,
              passed: true,
              checks: failing.checks.map(check => ({ ...check, status: 'passed' as const, evidenceId: 'e2' }))
            }
          },
          answers: { approve: 'Approve' },
          events: { deploy: deployEvent('v1.4.0', 'succeeded') },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', revision: 'abc123' })
        expect(run.steps.map(step => step.name).slice(0, 3)).toEqual(['gate', 'gate:retry', 'environment-failure'])
        expect(stored[0]).toMatchObject({
          kind: 'gate_environment_failure',
          data: { revision: 'abc123', checks: [{ name: 'test', failedEvidenceId: 'e1' }] }
        })
        expect(released).toEqual([{ tag: 'v1.4.0', revision: 'abc123', title: 'Release 1.4.0', notes: drafted.notes }])
      })
    ))

  it('waits for a release ChangeRequest to be green, approved and mergeable, then merges and tags the merge', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const readAt = '2026-11-02T10:00:00.000Z'
        const { released, merged, activities } = host([{ ...green, status: 'running', readAt }, green])

        const run = yield* testLoop(release, {
          input: { changeRequestId: 'cr-9' },
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          answers: { approve: 'Approve' },
          events: {
            'gate:pipeline': { type: 'change_request.pipeline', payload: { head: 'h1' } },
            approved: { type: 'change_request.approval', payload: { approved: true } },
            mergeable: { type: 'change_request.mergeable', payload: { mergeable: true } },
            deploy: deployEvent('v1.4.0', 'succeeded')
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', revision: 'merge-1' })
        expect(run.steps.map(step => step.name).slice(0, 7)).toEqual([
          'gate',
          'gate:pipeline',
          'gate:after',
          'approved',
          'mergeable',
          'draft-notes',
          'approve'
        ])
        expect(merged).toEqual([{ changeRequestId: 'cr-9', head: 'h1' }])
        expect(released[0]?.revision).toBe('merge-1')
        // A retried pipeline's old failure, received before the read, never passes for its result.
        // A head pushed while it waits wakes the wait too, rather than leaving it on the old head's pipeline.
        const wait = run.waits.find(each => each.step === 'gate:pipeline')
        expect(wait?.filter).toEqual({ changeRequestId: 'cr-9' })
        expect(wait?.since).toBe(readAt)
        // Only an approval of the head whose pipeline passed lets it merge, never one of an earlier commit.
        expect(run.waits.find(each => each.step === 'approved')?.filter).toEqual({
          changeRequestId: 'cr-9',
          approved: true,
          head: 'h1'
        })
      })
    ))

  it('gates a head pushed while waiting for approval before merging it, never merging what was not checked', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { merged, activities } = host(
          [green, { ...green, head: 'h2' }],
          [
            { status: 'moved', head: 'h2' },
            { status: 'merged', revision: 'merge-2' }
          ]
        )

        const run = yield* testLoop(release, {
          input: { changeRequestId: 'cr-9' },
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          answers: { approve: 'Approve', 'approve:merge:2': 'Approve' },
          events: {
            approved: { type: 'change_request.approval', payload: { approved: true } },
            mergeable: { type: 'change_request.mergeable', payload: { mergeable: true } },
            'approved:2': { type: 'change_request.approval', payload: { approved: true } },
            'mergeable:2': { type: 'change_request.mergeable', payload: { mergeable: true } },
            deploy: deployEvent('v1.4.0', 'succeeded')
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', revision: 'merge-2' })
        expect(merged).toEqual([
          { changeRequestId: 'cr-9', head: 'h1' },
          { changeRequestId: 'cr-9', head: 'h2' }
        ])
        expect(run.steps.map(step => step.name)).toContain('gate:2')
      })
    ))

  it("records the moved head's own approval and gate with the full-auto approval that merges it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { merged, activities } = host(
          [green, { ...green, head: 'h2' }],
          [
            { status: 'moved', head: 'h2' },
            { status: 'merged', revision: 'merge-2' }
          ]
        )

        const run = yield* testLoop(release, {
          input: { changeRequestId: 'cr-9' },
          fullAuto: true,
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          events: {
            approved: {
              type: 'change_request.approval',
              payload: { approved: true, head: 'h1', reviewId: 'review-1' }
            },
            mergeable: { type: 'change_request.mergeable', payload: { mergeable: true } },
            'approved:2': {
              type: 'change_request.approval',
              payload: { approved: true, head: 'h2', reviewId: 'review-2' }
            },
            'mergeable:2': { type: 'change_request.mergeable', payload: { mergeable: true } },
            deploy: deployEvent('v1.4.0', 'succeeded')
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', revision: 'merge-2' })
        expect(merged.map(each => each.head)).toEqual(['h1', 'h2'])
        expect(run.answers).toEqual([
          { step: 'approve', value: 'Approve', byAuto: true, evidence: { review: 'review-1', head: 'h1' } },
          { step: 'approve:merge:2', value: 'Approve', byAuto: true, evidence: { review: 'review-2', head: 'h2' } }
        ])
      })
    ))

  it('releases nothing when a person rejects the head a ChangeRequest moved to after approval', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { merged, released, activities } = host(
          [green, { ...green, head: 'h2' }],
          [{ status: 'moved', head: 'h2' }]
        )

        const run = yield* testLoop(release, {
          input: { changeRequestId: 'cr-9' },
          outputs: { 'draft-notes': drafted },
          answers: { approve: 'Approve', 'approve:merge:2': 'Reject' },
          events: {
            approved: { type: 'change_request.approval', payload: { approved: true } },
            mergeable: { type: 'change_request.mergeable', payload: { mergeable: true } },
            'approved:2': { type: 'change_request.approval', payload: { approved: true } },
            'mergeable:2': { type: 'change_request.mergeable', payload: { mergeable: true } }
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'rejected', tag: 'v1.4.0' })
        expect(merged.map(each => each.head)).toEqual(['h1'])
        expect(released).toEqual([])
      })
    ))

  it("wakes while waiting for approval when a newer head's pipeline finishes, and gates and merges that head", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const readAt = '2026-11-02T10:00:00.000Z'

        const { merged, activities } = host([
          { ...green, readAt },
          { ...green, head: 'h2', readAt: '2026-11-02T11:00:00.000Z' }
        ])

        const run = yield* testLoop(release, {
          input: { changeRequestId: 'cr-9' },
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          answers: { approve: 'Approve' },
          events: {
            approved: { type: 'change_request.pipeline', payload: { head: 'h2', status: 'success' } },
            'approved:moved:2': { type: 'change_request.approval', payload: { approved: true } },
            'mergeable:moved:2': { type: 'change_request.mergeable', payload: { mergeable: true } },
            deploy: deployEvent('v1.4.0', 'succeeded')
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed' })
        expect(merged).toEqual([{ changeRequestId: 'cr-9', head: 'h2' }])
        expect(run.waits.find(each => each.step === 'approved')?.or).toEqual([
          { event: 'change_request.pipeline', filter: { changeRequestId: 'cr-9' }, since: readAt }
        ])
      })
    ))

  it('stops before asking when the release ChangeRequest pipeline fails', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const red: PipelineStatus = {
          head: 'h1',
          status: 'failed',
          source: 'forge',
          jobs: [{ name: 'e2e', status: 'failed' }]
        }

        const run = yield* testLoop(release, { input: { changeRequestId: 'cr-9' }, activities: host([red]).activities })

        expect(value(run.result)).toMatchObject({ status: 'gate_failed', reason: 'The pipeline at h1 is failed: e2e' })
        expect(run.steps.map(step => step.name)).toEqual(['gate'])
      })
    ))

  it('redrafts the notes from an edit and asks again, with no extra approval round', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const run = yield* testLoop(release, {
          input: {},
          outputs: {
            'draft-notes': drafted,
            'redraft:1': { ...drafted, notes: '- Faster order totals' },
            'pick-version': { ...drafted, notes: '- Faster order totals' }
          },
          answers: { approve: 'Edit notes', 'edit:1': 'Drop the refund line', 'approve:2': 'Approve' },
          events: { deploy: deployEvent('v1.4.0', 'succeeded') },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed' })
        expect(run.agentLaunches.find(launch => launch.step === 'redraft:1')?.prompt).toContain('Drop the refund line')
        expect(released[0]?.notes).toBe('- Faster order totals')
      })
    ))

  it('asks why on Reject, keeps the draft and tags nothing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* testLoop(release, {
          input: {},
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          answers: { approve: 'Reject', 'reject-why': 'Wait for the billing fix' },
          activities
        })

        expect(value(run.result)).toEqual({
          status: 'rejected',
          reason: 'Wait for the billing fix',
          tag: 'v1.4.0',
          notesArtifactId: 'artifact-1'
        })
        expect(stored.map(artifact => artifact.text)).toEqual([drafted.notes])
        expect(released).toEqual([])
      })
    ))

  it('waits for a person when a deploy fails, rather than leave it undeployed by default', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(release, {
          input: {},
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          answers: { approve: 'Approve' },
          events: { deploy: deployEvent('v1.4.0', 'failed') },
          activities: host().activities
        })

        expect(Exit.isFailure(run.result)).toBe(true)
        expect(run.steps.map(step => step.name)).toContain('recover:1')
      })
    ))

  it('leaves a failed deploy when a person chooses to, after offering a retry or a roll back to the previous tag', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(release, {
          input: {},
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          answers: { approve: 'Approve', 'recover:1': 'Leave it' },
          events: { deploy: deployEvent('v1.4.0', 'failed') },
          activities: host().activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'deploy_failed',
          reason: expect.stringContaining('left'),
          leftUndeployed: true
        })
        expect(run.steps.map(step => step.name)).toContain('recover:1')
      })
    ))

  it("rolls back by running the previous tag's pipeline again, and retries by running the tag's failed jobs again", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const back = host()

        const rolledBack = yield* testLoop(release, {
          input: {},
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          answers: { approve: 'Approve', 'recover:1': 'Roll back to v1.3.2' },
          events: {
            deploy: deployEvent('v1.4.0', 'failed'),
            'deploy:rollback-1': deployEvent('v1.3.2', 'succeeded')
          },
          activities: back.activities
        })

        expect(value(rolledBack.result)).toMatchObject({ status: 'rolled_back', reason: 'Rolled back to v1.3.2' })
        expect(back.reruns).toEqual([{ ref: 'v1.3.2', all: true }])

        const forge = host()

        const retried = yield* testLoop(release, {
          input: {},
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          answers: { approve: 'Approve', 'recover:1': 'Retry the deploy' },
          events: { 'deploy:retry-1': deployEvent('v1.4.0', 'succeeded') },
          activities: forge.activities
        })

        expect(value(retried.result)).toMatchObject({ status: 'deployed' })
        expect(retried.steps.map(step => step.name)).toEqual(
          expect.arrayContaining(['recover:1', 'deploy:rerun-1', 'deploy:retry-1'])
        )
        expect(forge.reruns).toEqual([{ ref: 'v1.4.0' }])
      })
    ))

  it("deploys from the Runner with the repository's .kitman/deploy, approving at once in a full-auto Team", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* testLoop(release, {
          input: { review: 'review-9' },
          fullAuto: true,
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          deploys: {
            'run-deploy': { status: 'deployed', exitCode: 0, detail: 'v1.4.0 at gated-1; /v1/health reports v1.4.0' }
          },
          verifications: { gate: { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'deployed',
          reason: 'v1.4.0 at gated-1; /v1/health reports v1.4.0',
          tag: 'v1.4.0'
        })
        expect(run.steps.map(step => step.name)).toEqual([
          'gate',
          'draft-notes',
          'approve',
          'notes',
          'deploy-target',
          'pick-version',
          'tag',
          'run-deploy',
          'report'
        ])
        expect(run.deployLaunches).toEqual([{ step: 'run-deploy', tag: 'v1.4.0', previousTag: 'v1.3.2' }])
        expect(run.agentLaunches.map(launch => launch.step)).not.toContain('run-deploy')
        expect(released).toHaveLength(1)
        expect(stored.map(artifact => artifact.title)).toEqual(['Release 1.4.0', 'v1.4.0 deployed'])
        // Full auto's approval records the review it was given and the commit the gate proved.
        expect(run.answers).toEqual([
          { step: 'approve', value: 'Approve', byAuto: true, evidence: { review: 'review-9', head: 'gated-1' } }
        ])
      })
    ))

  it('records a forge approval of the release ChangeRequest by its approvalId with a full-auto approval', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host([green])

        const run = yield* testLoop(release, {
          input: { changeRequestId: 'cr-9' },
          fullAuto: true,
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          events: {
            approved: {
              type: 'change_request.approval',
              payload: { approved: true, head: 'h1', state: 'approved', approvalId: 'event-7:change_request.approval' }
            },
            mergeable: { type: 'change_request.mergeable', payload: { mergeable: true } },
            deploy: deployEvent('v1.4.0', 'succeeded')
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', revision: 'merge-1' })
        expect(run.answers).toEqual([
          {
            step: 'approve',
            value: 'Approve',
            byAuto: true,
            evidence: { review: 'event-7:change_request.approval', head: 'h1' }
          }
        ])
      })
    ))

  it("records the release ChangeRequest's approving review and its gated head with a full-auto approval", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host([green])

        const run = yield* testLoop(release, {
          input: { changeRequestId: 'cr-9' },
          fullAuto: true,
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          events: {
            approved: {
              type: 'change_request.approval',
              payload: { approved: true, head: 'h1', reviewId: 'review-3' }
            },
            mergeable: { type: 'change_request.mergeable', payload: { mergeable: true } },
            deploy: deployEvent('v1.4.0', 'succeeded')
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', revision: 'merge-1' })
        expect(run.answers).toEqual([
          { step: 'approve', value: 'Approve', byAuto: true, evidence: { review: 'review-3', head: 'h1' } }
        ])
      })
    ))

  it('reports a Runner deploy that rolled back, failed, or failed to roll back as itself, asking nothing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const outcome = (status: 'failed' | 'rolled_back' | 'rollback_failed', exitCode: number) =>
          Effect.flatMap(
            testLoop(release, {
              input: {},
              fullAuto: true,
              outputs: { 'draft-notes': drafted, 'pick-version': drafted },
              deploys: { 'run-deploy': { status, exitCode, detail: `deploy ${status}` } },
              verifications: { gate: { ...failing, revision: 'gated-1', passed: true, checks: [] } },
              activities: host().activities
            }),
            run => Effect.sync(() => value(run.result).status)
          )

        expect(yield* outcome('rolled_back', 2)).toBe('rolled_back')
        expect(yield* outcome('failed', 1)).toBe('deploy_failed')
        expect(yield* outcome('rollback_failed', 3)).toBe('rollback_failed')
      })
    ))

  it('ends a release candidate the deploy script published, not deployed, as published, saying so', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { stored, activities } = host()
        const detail = 'v1.4.0 at gated-1 to npm under next; a release candidate, so production was not deployed'

        const run = yield* testLoop(release, {
          input: {},
          fullAuto: true,
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          deploys: { 'run-deploy': { status: 'published', exitCode: 0, detail } },
          verifications: { gate: { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'published', reason: detail, tag: 'v1.4.0' })
        expect(run.steps.map(step => step.name)).not.toContain('recover:1')
        expect(stored.map(artifact => artifact.title)).toContain('v1.4.0 published, not deployed')
      })
    ))

  it('waits for a person to approve when the Team is gated, even with a deploy script', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(release, {
          input: {},
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          deploys: { 'run-deploy': { status: 'deployed', exitCode: 0, detail: 'deployed' } },
          verifications: { gate: { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          activities: host().activities
        })

        expect(Exit.isFailure(run.result)).toBe(true)
        expect(run.steps.map(step => step.name)).not.toContain('tag')
      })
    ))

  it('holds the deploy target before tagging, so a second Release waits its turn to deploy', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(release, {
          input: { deployTarget: 'production' },
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          answers: { approve: 'Approve' },
          events: { deploy: deployEvent('v1.4.0', 'succeeded') },
          activities: host().activities
        })

        const names = run.steps.map(step => step.name)

        expect(names.indexOf('deploy-target')).toBeLessThan(names.indexOf('tag'))
        expect(run.steps.find(step => step.name === 'deploy-target')?.kind).toBe('claim')
        expect(release.capabilities).toContain('claim')
      })
    ))

  it('picks its version again once it holds the deploy target, tagging the next free one with what is left to release', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()
        const repicked = { ...drafted, tag: 'v1.4.1', previousTag: 'v1.4.0', notes: '- Fix refund rounding (!42)' }

        const run = yield* testLoop(release, {
          input: {},
          outputs: { 'draft-notes': drafted, 'pick-version': repicked },
          verifications: { gate: { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          answers: { approve: 'Approve' },
          events: { deploy: deployEvent('v1.4.1', 'succeeded') },
          activities
        })

        const names = run.steps.map(step => step.name)

        expect(names.indexOf('deploy-target')).toBeLessThan(names.indexOf('pick-version'))
        expect(names.indexOf('pick-version')).toBeLessThan(names.indexOf('tag'))
        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.1', notesArtifactId: 'artifact-2' })
        expect(released).toEqual([
          { tag: 'v1.4.1', revision: 'gated-1', title: 'Release 1.4.0', notes: '- Fix refund rounding (!42)' }
        ])
        expect(stored.slice(0, 2).map(artifact => artifact.data)).toEqual([
          expect.objectContaining({ tag: 'v1.4.0' }),
          expect.objectContaining({ tag: 'v1.4.1', changeRequests: ['!41', '!42'] })
        ])

        const prompt = run.agentLaunches.find(launch => launch.step === 'pick-version')?.prompt ?? ''

        expect(prompt).toContain('git tag --contains gated-1')
        expect(prompt).toContain('v1.4.0')
      })
    ))

  it('ends as nothing to release, tagging nothing, when an existing tag already contains the revision', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const run = yield* testLoop(release, {
          input: {},
          outputs: { 'draft-notes': drafted, 'pick-version': { ...drafted, releasedIn: 'v1.4.0-other' } },
          verifications: { gate: { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          answers: { approve: 'Approve' },
          activities
        })

        expect(value(run.result)).toEqual({
          status: 'nothing_to_release',
          reason: 'gated-1 is already released in v1.4.0-other',
          tag: 'v1.4.0-other',
          notesArtifactId: 'artifact-1',
          revision: 'gated-1'
        })
        expect(run.steps.map(step => step.name)).not.toContain('tag')
        expect(released).toEqual([])
      })
    ))

  it('ends as nothing to release when the tag it drafted was taken by another Release at a commit that contains the revision', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const run = yield* testLoop(release, {
          input: {},
          outputs: { 'draft-notes': drafted, 'pick-version': { ...drafted, releasedIn: 'v1.4.0' } },
          verifications: { gate: { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          answers: { approve: 'Approve' },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'nothing_to_release', tag: 'v1.4.0', revision: 'gated-1' })
        expect(run.steps.map(step => step.name)).not.toContain('tag')
        expect(released).toEqual([])

        const prompt = run.agentLaunches.find(launch => launch.step === 'pick-version')?.prompt ?? ''

        expect(prompt).toContain('git rev-list -n 1 v1.4.0')
        expect(prompt).toContain('v1.4.0 at another commit included')
      })
    ))

  it('ends as nothing to release when a tag it was given already holds a later commit containing the revision', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const run = yield* testLoop(release, {
          input: { tag: '0.11.0' },
          outputs: { 'draft-notes': drafted, 'pick-version': { ...drafted, releasedIn: '0.11.0' } },
          verifications: { gate: { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          answers: { approve: 'Approve' },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'nothing_to_release', tag: '0.11.0' })
        expect(released).toEqual([])
      })
    ))

  it('keeps a tag it was given when it picks again, and goes on when that tag is its own at the revision', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const run = yield* testLoop(release, {
          input: { tag: '0.11.0' },
          outputs: {
            'draft-notes': drafted,
            'pick-version': { ...drafted, tag: 'v9.9.9' }
          },
          verifications: { gate: { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          answers: { approve: 'Approve' },
          events: { deploy: deployEvent('0.11.0', 'succeeded') },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: '0.11.0' })
        expect(released.map(entry => entry.tag)).toEqual(['0.11.0'])
        const prompt = run.agentLaunches.find(launch => launch.step === 'pick-version')?.prompt ?? ''

        expect(prompt).toContain('The release is tagged 0.11.0')
        expect(prompt).toContain('0.11.0 at gated-1 itself')
      })
    ))

  it('takes over a deploy target an earlier Release kept when it failed, asking nobody', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const holder = {
          runId: 'run-0',
          loopId: 'release',
          status: 'failed',
          reason: 'TAG_ELSEWHERE',
          sameLoop: true
        } as const

        const run = yield* testLoop(release, {
          input: {},
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          answers: { approve: 'Approve' },
          claims: {
            'deploy-target': { status: 'kept', resource: 'deploy:deploy', holder },
            'deploy-target-take-over': { status: 'granted', resource: 'deploy:deploy', takenOverFrom: holder }
          },
          events: { deploy: deployEvent('v1.4.0', 'succeeded') },
          activities: host().activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed' })
        expect(run.steps.map(step => step.name)).toEqual(
          expect.arrayContaining(['deploy-target', 'deploy-target-take-over'])
        )
        expect(run.steps.map(step => step.name)).not.toContain('deploy-target-offer')
      })
    ))

  it('creates the tag once when the Run resumes from its journal', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const first = host()

        const script = {
          input: {},
          outputs: { 'draft-notes': drafted, 'pick-version': drafted },
          answers: { approve: 'Approve' },
          events: { deploy: deployEvent('v1.4.0', 'succeeded') }
        }

        const ran = yield* testLoop(release, { ...script, activities: first.activities })
        const resumed = host()
        const replayed = yield* testLoop(release, { ...script, activities: resumed.activities, journal: ran.journal })

        expect(first.released).toHaveLength(1)
        expect(resumed.released).toEqual([])
        expect(replayed.result).toEqual(ran.result)
      })
    ))
  describe('when Release runs', () => {
    const scope = {
      kind: 'milestone' as const,
      projectId: 'project-1',
      projectName: '0.11.0',
      milestoneId: 'milestone-1',
      milestoneName: 'First',
      tasks: [
        { id: 'task-1', key: 'KIT-1', title: 'Faster order totals' },
        { id: 'task-2', key: 'KIT-2', title: 'Fix refund rounding' }
      ]
    }

    const shippedIds = {
      kind: 'milestone' as const,
      projectId: 'project-1',
      milestoneId: 'milestone-1',
      taskIds: ['task-1', 'task-2']
    }

    /** A forge on which these tags already point at these revisions, as the forge gateway refuses to move them. */
    const taggedAt = (tagged: ReadonlyMap<string, string>, releasedByOthers: ReadonlySet<string> = new Set()) => {
      const recorded = host()

      return {
        ...recorded,
        activities: {
          ...recorded.activities,
          release: {
            run: (request: (typeof recorded.released)[number], step: string) => {
              const at = tagged.get(request.tag)

              if (at !== undefined && at === request.revision && releasedByOthers.has(request.tag))
                return Effect.fail(
                  new StepFailed({ step, reason: `TAG_RELEASED: tag ${request.tag} is already released at ${at}` })
                )

              return at === undefined || at === request.revision
                ? recorded.activities.release.run(request)
                : Effect.fail(
                    new StepFailed({ step, reason: `TAG_ELSEWHERE: tag ${request.tag} already points at ${at}` })
                  )
            }
          }
        }
      }
    }

    const milestoneWhen = { trigger: 'milestone', layer: 'project' } as const
    const candidate = { version: '0.11.0', candidate: true, releaseScope: scope, releaseWhen: milestoneWhen }
    const gatedAt = { gate: { ...failing, revision: 'b43c6d97', passed: true, checks: [] } }

    it('cuts the candidate it picks under the deploy claim, drafts the notes from its Tasks, and records what triggered it by id', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, stored, activities } = host()

          const run = yield* testLoop(release, {
            input: candidate,
            outputs: {
              'draft-notes': { ...drafted, tag: '0.11.0-rc.1' },
              'pick-version': { ...drafted, tag: '0.11.0-rc.1' }
            },
            verifications: { gate: { ...failing, revision: 'gated-1', passed: true, checks: [] } },
            answers: { approve: 'Approve' },
            events: { deploy: deployEvent('0.11.0-rc.1', 'succeeded') },
            activities
          })

          expect(value(run.result)).toMatchObject({
            status: 'deployed',
            tag: '0.11.0-rc.1',
            releaseWhen: milestoneWhen
          })
          // Names stay behind the Run's header, which shows each reader only what they may see.
          expect(value(run.result)?.shipped).toEqual(shippedIds)
          expect(released.map(entry => entry.tag)).toEqual(['0.11.0-rc.1'])

          const prompt = run.agentLaunches.find(launch => launch.step === 'draft-notes')?.prompt ?? ''

          expect(prompt).toContain('Milestone First of 0.11.0')
          expect(prompt).toContain('KIT-1 Faster order totals')
          expect(prompt).toContain('KIT-2 Fix refund rounding')
          expect(prompt).toContain('a release candidate of 0.11.0')
          expect(stored[0]).toMatchObject({ kind: 'release_notes' })
          expect(stored[0]?.data).toEqual(expect.objectContaining({ shipped: shippedIds }))
        })
      ))

    it('cuts the next candidate after the latest tag when an earlier one exists that no release.due recorded', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          // rc.1 from an earlier Milestone, rc.2 from a merge-triggered Release that recorded no release.due.
          const { released, stored, activities } = taggedAt(
            new Map([
              ['0.11.0-rc.1', 'f5efec2c'],
              ['0.11.0-rc.2', 'daa374dc']
            ])
          )

          const run = yield* testLoop(release, {
            input: candidate,
            outputs: {
              'draft-notes': {
                ...drafted,
                tag: '0.11.0-rc.1',
                title: 'Release 0.11.0-rc.1',
                notes: '0.11.0-rc.1 notes'
              },
              'pick-version': {
                ...drafted,
                tag: '0.11.0-rc.3',
                title: 'Release 0.11.0-rc.1',
                notes: '0.11.0-rc.1 notes'
              }
            },
            verifications: gatedAt,
            answers: { approve: 'Approve' },
            events: { deploy: deployEvent('0.11.0-rc.3', 'succeeded') },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: '0.11.0-rc.3', revision: 'b43c6d97' })
          expect(released).toEqual([
            { tag: '0.11.0-rc.3', revision: 'b43c6d97', title: 'Release 0.11.0-rc.3', notes: '0.11.0-rc.3 notes' }
          ])
          expect(stored.filter(entry => entry.kind === 'release_notes').at(-1)?.data).toEqual(
            expect.objectContaining({ tag: '0.11.0-rc.3' })
          )

          const names = run.steps.map(step => step.name)
          const prompt = run.agentLaunches.find(launch => launch.step === 'pick-version')?.prompt ?? ''

          expect(names.indexOf('deploy-target')).toBeLessThan(names.indexOf('pick-version'))
          expect(names).not.toContain('tag:2')
          expect(prompt).toContain('git fetch origin --tags')
          expect(prompt).toContain('the next release candidate of 0.11.0 after the latest')
        })
      ))

    it('cuts its own candidate even when another tag already contains the revision', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = taggedAt(new Map([['0.11.0-rc.2', 'b43c6d97']]))

          const run = yield* testLoop(release, {
            input: candidate,
            outputs: {
              'draft-notes': { ...drafted, tag: '0.11.0-rc.3' },
              'pick-version': { ...drafted, tag: '0.11.0-rc.3', releasedIn: '0.11.0-rc.2' }
            },
            verifications: gatedAt,
            answers: { approve: 'Approve' },
            events: { deploy: deployEvent('0.11.0-rc.3', 'succeeded') },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: '0.11.0-rc.3', revision: 'b43c6d97' })
          expect(released.map(entry => [entry.tag, entry.revision])).toEqual([['0.11.0-rc.3', 'b43c6d97']])
        })
      ))

    it('moves to the next candidate when the forge finds its pick tagged elsewhere or released by another Run', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          // rc.3 tagged elsewhere since the pick; rc.4 released at this revision by a Milestone closed alongside.
          const { released, stored, activities } = taggedAt(
            new Map([
              ['0.11.0-rc.3', 'daa374dc'],
              ['0.11.0-rc.4', 'b43c6d97']
            ]),
            new Set(['0.11.0-rc.4'])
          )

          const draft = { ...drafted, tag: '0.11.0-rc.3', title: 'Release 0.11.0-rc.3', notes: '0.11.0-rc.3 notes' }

          const run = yield* testLoop(release, {
            input: candidate,
            outputs: { 'draft-notes': draft, 'pick-version': draft },
            verifications: gatedAt,
            answers: { approve: 'Approve' },
            events: { deploy: deployEvent('0.11.0-rc.5', 'succeeded') },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: '0.11.0-rc.5', revision: 'b43c6d97' })
          expect(released).toEqual([
            { tag: '0.11.0-rc.5', revision: 'b43c6d97', title: 'Release 0.11.0-rc.5', notes: '0.11.0-rc.5 notes' }
          ])
          expect(stored.filter(entry => entry.kind === 'release_notes').at(-1)?.data).toEqual(
            expect.objectContaining({ tag: '0.11.0-rc.5' })
          )
        })
      ))

    it('keeps to its version when the releaser picks a tag of another', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()

          const run = yield* testLoop(release, {
            input: candidate,
            outputs: {
              'draft-notes': { ...drafted, tag: 'v1.4.0' },
              'pick-version': { ...drafted, tag: 'v1.4.0' }
            },
            verifications: gatedAt,
            answers: { approve: 'Approve' },
            events: { deploy: deployEvent('0.11.0-rc.1', 'succeeded') },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: '0.11.0-rc.1' })
          expect(released.map(entry => entry.tag)).toEqual(['0.11.0-rc.1'])
        })
      ))

    it('releases a Project’s version at a revision a release candidate already tagged', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = taggedAt(new Map([['0.11.0-rc.1', 'b43c6d97']]))

          const run = yield* testLoop(release, {
            input: { version: '0.11.0', candidate: false, releaseScope: scope, releaseWhen: milestoneWhen },
            outputs: {
              'draft-notes': { ...drafted, tag: '0.11.0' },
              'pick-version': { ...drafted, tag: 'v9.9.9', releasedIn: '0.11.0-rc.1' }
            },
            verifications: gatedAt,
            answers: { approve: 'Approve' },
            events: { deploy: deployEvent('0.11.0', 'succeeded') },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: '0.11.0', revision: 'b43c6d97' })
          expect(released.map(entry => [entry.tag, entry.revision])).toEqual([['0.11.0', 'b43c6d97']])

          const prompt = run.agentLaunches.find(launch => launch.step === 'draft-notes')?.prompt ?? ''

          expect(prompt).toContain('The release is tagged 0.11.0.')
        })
      ))

    it('fails without moving a Project’s version that is already tagged at another revision', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = taggedAt(new Map([['0.11.0', 'f5efec2c']]))

          const run = yield* testLoop(release, {
            input: {
              version: '0.11.0',
              candidate: false,
              releaseScope: { ...scope, kind: 'project' as const },
              releaseWhen: { trigger: 'project', layer: 'project' } as const
            },
            outputs: { 'draft-notes': { ...drafted, tag: '0.11.0' }, 'pick-version': { ...drafted, tag: '0.11.0' } },
            verifications: gatedAt,
            answers: { approve: 'Approve' },
            activities
          })

          expect(Exit.isFailure(run.result)).toBe(true)
          expect(String(Exit.isFailure(run.result) ? run.result.cause : '')).toContain('TAG_ELSEWHERE')
          expect(run.steps.map(step => step.name)).not.toContain('tag:2')
          expect(released).toEqual([])
        })
      ))

    it('ends as nothing to release when a merge’s tag was already released at the revision by another Run', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = taggedAt(new Map([['v1.4.0', 'gated-1']]), new Set(['v1.4.0']))

          const run = yield* testLoop(release, {
            input: {},
            outputs: { 'draft-notes': drafted, 'pick-version': drafted },
            verifications: { gate: { ...failing, revision: 'gated-1', passed: true, checks: [] } },
            answers: { approve: 'Approve' },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'nothing_to_release', tag: 'v1.4.0', revision: 'gated-1' })
          expect(released).toEqual([])
        })
      ))

    it('starts on release.due as scheduled, and on an approved, green ChangeRequest no Run works only in a Team that opts in', () => {
      expect(release.when).toEqual([
        {
          event: 'release.due',
          input: {
            version: 'version',
            candidate: 'candidate',
            releaseScope: 'releaseScope',
            releaseWhen: 'releaseWhen',
            repoBindingId: 'repoBindingId'
          }
        },
        {
          event: 'change_request.ready',
          filter: { busy: false },
          input: { changeRequestId: 'changeRequestId', taskId: 'taskId' },
          optIn: true,
          description: expect.stringContaining('only under a merge release trigger')
        }
      ])
    })

    it('cuts the version of a Project hidden from its readers, not one the drafting agent proposes', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()
          const releaseWhen = { trigger: 'project', layer: 'team' } as const
          const hidden = { kind: 'project' as const, projectId: 'project-1', tasks: scope.tasks.slice(0, 1) }

          const run = yield* testLoop(release, {
            input: { version: '0.11.0', candidate: false, releaseScope: hidden, releaseWhen },
            outputs: { 'draft-notes': drafted, 'pick-version': drafted },
            verifications: { gate: { ...failing, revision: 'gated-1', passed: true, checks: [] } },
            answers: { approve: 'Approve' },
            events: { deploy: deployEvent('0.11.0', 'succeeded') },
            activities
          })

          expect(value(run.result)).toMatchObject({
            status: 'deployed',
            tag: '0.11.0',
            releaseWhen,
            shipped: { kind: 'project', projectId: 'project-1', taskIds: ['task-1'] }
          })
          expect(released.map(entry => entry.tag)).toEqual(['0.11.0'])

          const prompt = run.agentLaunches.find(launch => launch.step === 'draft-notes')?.prompt ?? ''

          expect(prompt).toContain('The release is tagged 0.11.0.')
          expect(prompt).not.toContain('Propose the next version tag')
          expect(prompt).toContain('This release ships its Project')
        })
      ))

    it('stops rather than choose a version when its Milestone was given none', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()
          const releaseWhen = { trigger: 'milestone', layer: 'project' } as const
          const hidden = { kind: 'milestone' as const, projectId: 'project-1', milestoneId: 'milestone-1', tasks: [] }

          const run = yield* testLoop(release, { input: { releaseScope: hidden, releaseWhen }, activities })

          expect(value(run.result)).toMatchObject({
            status: 'no_version',
            shipped: { kind: 'milestone', projectId: 'project-1', milestoneId: 'milestone-1', taskIds: [] }
          })
          expect(run.steps).toEqual([])
          expect(released).toEqual([])
        })
      ))

    it('releases nothing on a merge while its Project releases per Milestone, and says when it will', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()
          const releaseWhen = { trigger: 'milestone', layer: 'project' } as const

          const run = yield* testLoop(release, { input: { revision: 'merge-1', releaseWhen }, activities })

          expect(value(run.result)).toEqual({
            status: 'not_due',
            reason: 'Release runs when a Milestone is done, as its Project says; this Run did not override that',
            releaseWhen
          })
          expect(run.steps).toEqual([])
          expect(released).toEqual([])
        })
      ))

    it('releases on a merge when the Run overrides the trigger, as for a hotfix', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()
          const releaseWhen = { trigger: 'merge', layer: 'run' } as const

          const run = yield* testLoop(release, {
            input: { revision: 'merge-1', releaseTrigger: 'merge', releaseWhen },
            outputs: { 'draft-notes': drafted, 'pick-version': drafted },
            verifications: { gate: { ...failing, revision: 'merge-1', passed: true, checks: [] } },
            answers: { approve: 'Approve' },
            events: { deploy: deployEvent('v1.4.0', 'succeeded') },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', releaseWhen })
          expect(released.map(entry => entry.tag)).toEqual(['v1.4.0'])
        })
      ))
  })

  describe('under epic delivery', () => {
    const epic = {
      taskId: 'task-epic',
      key: 'KIT-1',
      branch: 'feature/KIT-1',
      defaultBranch: 'master',
      subTasksDone: true,
      done: false
    }

    it('releases nothing for a sub-task until its epic merges into the default branch', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()
          const deliversTo = { target: 'epic_branch', layer: 'project' } as const

          const run = yield* testLoop(release, { input: { revision: 'merge-1', deliversTo, epic }, activities })

          expect(value(run.result)).toEqual({
            status: 'not_due',
            reason:
              'Its Task lands on feature/KIT-1, as its Project says; Release runs once epic KIT-1 merges into master',
            deliversTo
          })
          expect(run.steps).toEqual([])
          expect(released).toEqual([])
        })
      ))

    it('releases once the epic is done', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()
          const deliversTo = { target: 'epic_branch', layer: 'project' } as const

          const run = yield* testLoop(release, {
            input: { revision: 'merge-1', deliversTo, epic: { ...epic, done: true } },
            outputs: { 'draft-notes': drafted, 'pick-version': drafted },
            verifications: { gate: { ...failing, revision: 'merge-1', passed: true, checks: [] } },
            answers: { approve: 'Approve' },
            events: { deploy: deployEvent('v1.4.0', 'succeeded') },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', deliversTo })
          expect(released.map(entry => entry.tag)).toEqual(['v1.4.0'])
        })
      ))
  })
})
