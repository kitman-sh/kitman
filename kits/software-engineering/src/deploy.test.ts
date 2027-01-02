import { describe, expect, it } from 'bun:test'
import {
  type ClaimResult,
  type CommandResult,
  type Comparison,
  type ComparedChange,
  type RecordDeployRequest,
  scriptedFailure,
  testLoop,
  type TestLoopScript
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import deploy from './deploy'

const waits = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(effect)

    yield* Effect.sleep('20 millis')
    const polled = running.pollUnsafe()

    if (polled === undefined) yield* Fiber.interrupt(running)

    return polled === undefined
  })

const value = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isFailure(exit)) throw new Error(`The Run failed: ${String(exit.cause)}`)

  return exit.value
}

const sha = (char: string) => char.repeat(40)

const repository = {
  repoBinding: { id: 'repo-1', provider: 'gitlab', host: 'gitlab.com', owner: 'acme', name: 'app' },
  defaultBranch: 'main'
}

const context = { repository, startedBy: { kind: 'person', userId: 'user-1', attended: false } } as const

const running = (tag: string, revision = sha('a')) => ({
  target: 'production',
  running: { tag, revision, since: '2026-11-20T10:00:00.000Z' }
})

/** What the target runs, read before the claim and again under it. */
const runs = (tag: string, revision = sha('a'), claimed = running(tag, revision)) => ({
  target: running(tag, revision),
  'target:claimed': claimed
})

const change = (number: string, title: string): ComparedChange => ({
  id: `cr-${number}`,
  number,
  title,
  url: `https://code.example/acme/app/-/merge_requests/${number}`,
  mergedAt: '2026-11-19T10:00:00.000Z',
  tasks: [{ id: `task-${number}`, key: `KIT-${number}`, title }]
})

const side = (changeRequests: readonly ComparedChange[] = []) => ({
  commits: changeRequests.length,
  changeRequests,
  unlinked: 0
})

const comparison = (behind: readonly ComparedChange[] = [], ahead: readonly ComparedChange[] = []): Comparison => ({
  base: sha('a'),
  head: sha('b'),
  mergeBase: sha('c'),
  ahead: side(ahead),
  behind: side(behind)
})

const exited = (exitCode: number, lastLine: string): CommandResult => ({
  status: 'exited',
  exitCode,
  lastLine,
  outputTail: lastLine,
  durationMs: 1000
})

const recording = (recorded: unknown[]) => (request: typeof RecordDeployRequest.Type) =>
  Effect.sync(() => {
    recorded.push(request)

    return {
      id: 'deploy-1',
      target: request.target,
      tag: request.tag,
      status: request.status,
      deployedAt: '2026-11-21T10:00:00.000Z'
    }
  })

const deployRun = (script: Partial<TestLoopScript> & Pick<TestLoopScript, 'input'>) =>
  testLoop(deploy, { context, ...script })

describe('deploy', () => {
  it('asks again, saying why, when the forge refuses to run a retry or a rollback', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const refusal = 'The forge did not run it again: no permission actions=write'

        const run = yield* deployRun({
          input: { tag: 'v1.4.0' },
          hostSteps: {
            ...runs('v1.3.2'),
            'recover/rerun:1': scriptedFailure(refusal, 'step_refused'),
            'recover/redeploy:2': scriptedFailure(refusal, 'step_refused')
          },
          comparisons: { 'guard/compare': comparison() },
          answers: {
            'recover/ask:1': 'retry',
            'recover/ask:2': 'rollback',
            'recover/ask:3': 'leave'
          },
          events: { 'run/event': { type: 'deploy', payload: { tag: 'v1.4.0', status: 'failed' } } }
        })

        expect(run.questions.map(({ step }) => step)).toEqual(['recover/ask:1', 'recover/ask:2', 'recover/ask:3'])
        expect(run.questions[0]?.prompt).not.toContain(refusal)
        expect(run.questions[1]?.prompt).toContain(`The retry did not start: ${refusal}`)
        expect(run.questions[2]?.prompt).toContain(`The rollback to v1.3.2 did not start: ${refusal}`)
        expect(value(run.result)).toMatchObject({
          status: 'deploy_failed',
          leftUndeployed: true,
          reason: expect.stringContaining(refusal)
        })
        expect(run.waits.map(({ step }) => step)).toEqual(['run/event'])
      })
    ))

  it("deploys a released tag with the repository's deploy command, the previous tag and the target, and records it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* deployRun({
          input: { tag: 'v1.4.0' },
          hostSteps: runs('v1.3.2'),
          comparisons: { 'guard/compare': comparison([], [change('41', 'Faster totals')]) },
          commands: { 'run/command': exited(0, 'kitman-deploy: deployed v1.4.0; /v1/health reports v1.4.0') }
        })

        expect(value(run.result)).toEqual({
          status: 'deployed',
          reason: 'v1.4.0; /v1/health reports v1.4.0',
          tag: 'v1.4.0',
          target: 'production',
          previous: 'v1.3.2'
        })
        expect(run.commandLaunches).toEqual([
          expect.objectContaining({
            step: 'run/command',
            run: 'deploy',
            args: ['v1.4.0', 'v1.3.2'],
            env: { KITMAN_DEPLOY_TARGET: 'production' }
          })
        ])
        expect(run.compareLaunches).toEqual([expect.objectContaining({ base: sha('a'), head: 'v1.4.0' })])
        expect(run.questions).toEqual([])
        expect(run.agentLaunches).toEqual([])
        expect(run.steps.find(step => step.name === 'record/deploy')?.kind).toBe('record_deploy')
      })
    ))

  it('records a deploy Kitman refused as failed, with the reason, and asks nothing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const recorded: unknown[] = []

        const reason =
          "kitman.config.ts at v1.3.2 does not evaluate, so nothing ran: a person can choose a newer released tag as the Run's scriptTag"

        const run = yield* deployRun({
          input: { tag: 'v1.3.2', rollback: true },
          hostSteps: runs('v1.4.0'),
          commands: { 'run/command': scriptedFailure(reason, 'DeployRefused') },
          activities: { deploy: { record: recording(recorded) } }
        })

        expect(value(run.result)).toMatchObject({
          status: 'deploy_failed',
          reason,
          tag: 'v1.3.2',
          previous: 'v1.4.0',
          rollback: true
        })
        expect(recorded).toEqual([expect.objectContaining({ tag: 'v1.3.2', status: 'failed', detail: reason })])
        expect(run.questions).toEqual([])
      })
    ))

  it('deploys nothing and records nothing when a person refuses the deploy files, also as a rollback', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const reason = 'A person refused the deploy files of production at v1.3.2, so nothing ran'

        for (const rollback of [true, false]) {
          const recorded: unknown[] = []

          const run = yield* deployRun({
            input: { tag: 'v1.3.2', rollback },
            hostSteps: runs('v1.3.1'),
            comparisons: { 'guard/compare': comparison() },
            commands: { 'run/command': scriptedFailure(reason, 'DeployNotApproved') },
            activities: { deploy: { record: recording(recorded) } }
          })

          expect(value(run.result)).toEqual({
            status: 'not_deployed',
            reason,
            tag: 'v1.3.2',
            target: 'production',
            previous: 'v1.3.1'
          })
          expect(recorded).toEqual([])
        }
      })
    ))

  it('fails on any other failed deploy command, which may have changed the target', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* deployRun({
          input: { tag: 'v1.4.0', scriptTag: 'v1.5.0' },
          commands: { 'run/command': scriptedFailure('The Runner was lost') }
        })

        expect(Exit.isFailure(run.result)).toBe(true)
      })
    ))

  it('claims the target of its repository, so deploys to two targets never wait on each other', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const resources: string[] = []

        const claimed = (request: { readonly resource: string; readonly action: string }) =>
          Effect.sync((): ClaimResult | undefined => {
            if (request.action === 'claim') resources.push(request.resource)

            return undefined
          })

        for (const target of ['production', 'staging'])
          yield* deployRun({
            input: { tag: 'v1.4.0', target },
            commands: { 'run/command': exited(0, 'done') },
            claimed
          })

        expect(resources).toEqual(['deploy:repo-1:production', 'deploy:repo-1:staging'])
      })
    ))

  it('asks before taking away ChangeRequests the target runs, listing them, and deploys when told to', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* deployRun({
          input: { tag: 'v1.3.3' },
          hostSteps: runs('v1.4.0'),
          comparisons: { 'guard/compare': comparison([change('41', 'Faster totals'), change('42', 'Refunds')]) },
          answers: { 'guard/take-away': 'deploy_anyway' },
          commands: { 'run/command': exited(0, 'done') }
        })

        const [question] = run.questions

        expect(question?.step).toBe('guard/take-away')
        expect(question?.prompt).toContain('production runs v1.4.0, which has 2 ChangeRequests v1.3.3 lacks')
        expect(question?.prompt).toContain('!41 Faster totals (KIT-41)')
        expect(question?.prompt).toContain('!42 Refunds (KIT-42)')
        expect(question?.decision?.unanswered).toEqual({ waits: true })
        expect(question?.decision?.blocks).toEqual([
          {
            kind: 'table',
            columns: ['ChangeRequest', 'Title', 'Tasks'],
            rows: [
              ['!41', 'Faster totals', 'KIT-41'],
              ['!42', 'Refunds', 'KIT-42']
            ]
          }
        ])
        expect(value(run.result)).toMatchObject({
          status: 'deployed',
          takesAway: [expect.objectContaining({ number: '41' }), expect.objectContaining({ number: '42' })]
        })
      })
    ))

  it('deploys nothing, saying why, when nobody answers or chooses not to deploy, even in a full-auto Team', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(
          yield* waits(
            deployRun({
              input: { tag: 'v1.3.3' },
              fullAuto: true,
              hostSteps: runs('v1.4.0'),
              comparisons: { 'guard/compare': comparison([change('41', 'Faster totals')]) }
            })
          )
        ).toBe(true)

        const run = yield* deployRun({
          input: { tag: 'v1.3.3' },
          fullAuto: true,
          hostSteps: runs('v1.4.0'),
          comparisons: { 'guard/compare': comparison([change('41', 'Faster totals')]) },
          answers: { 'guard/take-away': 'dont_deploy' }
        })

        expect(value(run.result)).toMatchObject({
          status: 'not_deployed',
          reason: 'production runs a ChangeRequest v1.3.3 lacks (!41), and nobody chose to deploy over them',
          takesAway: [{ number: '41', title: 'Faster totals', url: expect.any(String) }]
        })
        expect(run.questions[0]?.decision?.unanswered).toEqual({ waits: true })
        expect(run.questions[0]?.decision?.auto).toBeUndefined()
        expect(run.answers).toEqual([{ step: 'guard/take-away', value: 'dont_deploy' }])
        expect(run.commandLaunches).toEqual([])
      })
    ))

  it('guards before it holds the target, so an unanswered Question keeps no other deploy waiting', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* deployRun({
          input: { tag: 'v1.3.3' },
          hostSteps: runs('v1.4.0'),
          comparisons: { 'guard/compare': comparison([change('41', 'Faster totals')]) },
          answers: { 'guard/take-away': 'dont_deploy' }
        })

        const names = run.steps.map(step => step.name)

        expect(names.indexOf('target')).toBeLessThan(names.indexOf('guard/compare'))
        expect(names).not.toContain('claim/target')
      })
    ))

  it('guards again under the claim when a deploy finished while it waited for the target', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* deployRun({
          input: { tag: 'v1.4.0' },
          hostSteps: runs('v1.3.2', sha('a'), running('v1.4.1', sha('d'))),
          comparisons: { 'guard/compare': comparison(), 'guard#2/compare': comparison([change('43', 'Hotfix')]) },
          commands: { 'run/command': exited(0, 'done') },
          answers: { 'guard#2/take-away': 'dont_deploy' }
        })

        const names = run.steps.map(step => step.name)

        expect(names.indexOf('claim/target')).toBeLessThan(names.indexOf('target:claimed'))
        expect(names.indexOf('target:claimed')).toBeLessThan(names.indexOf('guard#2/compare'))
        expect(run.compareLaunches).toEqual([
          expect.objectContaining({ base: sha('a'), head: 'v1.4.0' }),
          expect.objectContaining({ base: sha('d'), head: 'v1.4.0' })
        ])
        expect(value(run.result)).toMatchObject({ status: 'not_deployed', previous: 'v1.4.1' })
        expect(run.commandLaunches).toEqual([])

        const unchanged = yield* deployRun({
          input: { tag: 'v1.4.0' },
          hostSteps: runs('v1.3.2'),
          comparisons: { 'guard/compare': comparison() },
          commands: { 'run/command': exited(0, 'done') }
        })

        expect(unchanged.compareLaunches).toHaveLength(1)
        expect(value(unchanged.result)).toMatchObject({ status: 'deployed' })
      })
    ))

  it('has no full-auto answer: a full-auto Run a person attends waits for them', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        expect(
          yield* waits(
            deployRun({
              input: { tag: 'v1.3.3' },
              fullAuto: true,
              attended: true,
              hostSteps: runs('v1.4.0'),
              comparisons: { 'guard/compare': comparison([change('41', 'Faster totals')]) }
            })
          )
        ).toBe(true)
      })
    ))

  it('rolls back to an earlier tag without the guard, recording it as a rollback', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const recorded: unknown[] = []

        const run = yield* deployRun({
          input: { tag: 'v1.3.2', rollback: true },
          hostSteps: runs('v1.4.0'),
          commands: { 'run/command': exited(0, 'done') },
          activities: {
            deploy: {
              record: request =>
                Effect.sync(() => {
                  recorded.push(request)

                  return {
                    id: 'deploy-1',
                    target: request.target,
                    tag: request.tag,
                    status: request.status,
                    deployedAt: '2026-11-21T10:00:00.000Z'
                  }
                })
            }
          }
        })

        expect(value(run.result)).toMatchObject({ status: 'rolled_back', rollback: true, previous: 'v1.4.0' })
        expect(run.compareLaunches).toEqual([])
        expect(run.questions).toEqual([])
        expect(recorded).toEqual([
          expect.objectContaining({ target: 'production', tag: 'v1.3.2', status: 'rolled_back' })
        ])
      })
    ))

  it('needs no guard on a target that runs nothing yet, and runs the script with the tag alone', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* deployRun({
          input: { tag: 'v1.0.0' },
          commands: { 'run/command': exited(0, 'done') }
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed' })
        expect(run.compareLaunches).toEqual([])
        expect(run.commandLaunches[0]?.args).toEqual(['v1.0.0'])
      })
    ))

  it('reports what the script did by its exit code, recording it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const outcome = (exitCode: number, lastLine: string) =>
          Effect.map(
            deployRun({
              input: { tag: 'v1.4.0' },
              hostSteps: runs('v1.4.0'),
              commands: { 'run/command': exited(exitCode, lastLine) }
            }),
            run => value(run.result).status
          )

        expect(yield* outcome(1, 'boom')).toBe('deploy_failed')
        expect(yield* outcome(2, 'rolled back')).toBe('rolled_back')
        expect(yield* outcome(3, 'rollback failed')).toBe('rollback_failed')
        expect(yield* outcome(0, 'kitman-deploy: published v1.4.0-rc.1 to npm')).toBe('published')
        expect(yield* outcome(4, 'no such cluster')).toBe('deploy_failed')
        expect(yield* outcome(4, 'kitman-deploy: failed no such cluster')).toBe('deploy_failed')
      })
    ))

  it('reads the export_failed line before output that followed it on the other stream', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* deployRun({
          input: { tag: 'v1.4.0' },
          hostSteps: runs('v1.4.0'),
          commands: {
            'run/command': {
              status: 'exited',
              exitCode: 4,
              lastLine: 'error: failed to push some refs',
              outputTail:
                'kitman-deploy: export_failed v1.4.0 deployed, but its export failed: rejected\nerror: failed to push some refs',
              durationMs: 1000
            }
          }
        })

        expect(value(run.result)).toMatchObject({
          status: 'export_failed',
          reason: 'v1.4.0 deployed, but its export failed: rejected'
        })
      })
    ))

  it('ends a deploy whose export failed as export_failed with its detail, recording the target as running the tag', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const recorded: unknown[] = []

        const detail =
          'v1.4.0 at abc deployed, but its public export failed: export: private terms left in the public copy: src/a.ts:1: Acme'

        const run = yield* deployRun({
          input: { tag: 'v1.4.0' },
          hostSteps: runs('v1.3.9'),
          comparisons: { 'guard/compare': comparison() },
          commands: { 'run/command': exited(4, `kitman-deploy: export_failed ${detail}`) },
          activities: { deploy: { record: recording(recorded) } }
        })

        expect(value(run.result)).toMatchObject({
          status: 'export_failed',
          reason: detail,
          tag: 'v1.4.0',
          unsettled: [`Left to do after the deploy: ${detail}`]
        })
        expect(run.questions).toEqual([])
        expect(recorded).toEqual([
          expect.objectContaining({ target: 'production', tag: 'v1.4.0', status: 'deployed', detail })
        ])
      })
    ))

  it('ends a rollback the script undid as deploy_failed, since the target runs what it ran', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const recorded: unknown[] = []

        const run = yield* deployRun({
          input: { tag: 'v1.3.2', rollback: true },
          hostSteps: runs('v1.4.0'),
          commands: { 'run/command': exited(2, 'kitman-deploy: rolled_back health check failed') },
          activities: { deploy: { record: recording(recorded) } }
        })

        expect(value(run.result)).toMatchObject({
          status: 'deploy_failed',
          reason: 'v1.3.2 failed to deploy, and production runs v1.4.0 again: health check failed',
          rollback: true
        })
        expect(recorded).toEqual([
          expect.objectContaining({ target: 'production', tag: 'v1.4.0', status: 'rolled_back' })
        ])
      })
    ))

  it.each([true, false])(
    'records nothing when the script undid a deploy to a target that ran nothing (rollback: %p)',
    rollback =>
      Effect.runPromise(
        Effect.gen(function* () {
          const recorded: unknown[] = []

          const run = yield* deployRun({
            input: { tag: 'v1.0.0', rollback },
            commands: { 'run/command': exited(2, 'kitman-deploy: rolled_back health check failed') },
            activities: { deploy: { record: recording(recorded) } }
          })

          expect(value(run.result)).toMatchObject({ status: rollback ? 'deploy_failed' : 'rolled_back' })
          expect(value(run.result)).not.toHaveProperty('previous')

          if (rollback)
            expect(value(run.result)).toMatchObject({
              reason: 'v1.0.0 failed to deploy, and production was left as it was: health check failed'
            })

          expect(recorded).toEqual([])
        })
      )
  )

  it('waits for the deploy Event when the repository has no deploy script', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* deployRun({
          input: { tag: 'v1.4.0' },
          events: { 'run/event': { type: 'deploy', payload: { tag: 'v1.4.0', status: 'succeeded' } } }
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', reason: 'v1.4.0 deployed to production' })
        expect(run.waits).toEqual([
          expect.objectContaining({
            step: 'run/event',
            event: 'deploy',
            // An Event that names no target deployed to production.
            filter: { tag: 'v1.4.0', target: ['production', null] }
          })
        ])
        expect(run.steps.map(step => step.name)).not.toContain('record/deploy')

        const staging = yield* deployRun({
          input: { tag: 'v1.4.0', target: 'staging' },
          events: { 'run/event': { type: 'deploy', payload: { tag: 'v1.4.0', target: 'staging' } } }
        })

        expect(value(staging.result)).toMatchObject({ status: 'deployed', target: 'staging' })
        expect(staging.waits[0]?.filter).toEqual({ tag: 'v1.4.0', target: 'staging' })
      })
    ))

  it("reads the deploy Event's status as Kitman records its Deploy, in CI's own words too", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const reporting = (status: string) =>
          deployRun({
            input: { tag: 'v1.4.0' },
            answers: { 'recover/ask:1': 'leave' },
            events: { 'run/event': { type: 'deploy', payload: { tag: 'v1.4.0', status } } }
          })

        const errored = yield* reporting('error')

        expect(value(errored.result)).toMatchObject({ status: 'deploy_failed', leftUndeployed: true })
        expect(errored.questions.map(question => question.step)).toEqual(['recover/ask:1'])

        const unknown = yield* reporting('wobbly')

        expect(value(unknown.result)).toMatchObject({ status: 'deploy_failed' })

        const rolledBack = yield* reporting('rolled_back')

        // Kitman records it as a rolled_back Deploy of v1.4.0, which leaves the target running v1.4.0.
        expect(value(rolledBack.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0' })
        expect(rolledBack.questions).toEqual([])
        expect(rolledBack.steps.map(step => step.name)).not.toContain('record/deploy')

        const rollbackFailed = yield* reporting('rollback_failed')

        expect(value(rollbackFailed.result)).toMatchObject({ status: 'rollback_failed' })
        expect(rollbackFailed.questions).toEqual([])
      })
    ))

  it('asks whether to retry, roll back or leave a deploy that did not report, with no default', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* deployRun({
          input: { tag: 'v1.4.0' },
          hostSteps: runs('v1.4.0'),
          answers: { 'recover/ask:1': 'rollback' },
          events: { 'recover/rollback:1': { type: 'deploy', payload: { tag: 'v1.4.0', status: 'succeeded' } } }
        })

        expect(run.questions.map(question => question.step)).toEqual(['recover/ask:1'])
        expect(run.questions[0]?.decision?.unanswered).toEqual({ waits: true })
        expect(value(run.result)).toMatchObject({ status: 'rolled_back', reason: 'Rolled back to v1.4.0' })

        const left = yield* deployRun({
          input: { tag: 'v1.4.0' },
          answers: { 'recover/ask:1': 'leave' },
          events: { 'run/event': { type: 'deploy', payload: { tag: 'v1.4.0', status: 'failed' } } }
        })

        expect(value(left.result)).toMatchObject({ status: 'deploy_failed', leftUndeployed: true })

        // A retry whose Event says rolled_back of the tag leaves the target running it, as Kitman records.
        const retried = yield* deployRun({
          input: { tag: 'v1.4.0' },
          answers: { 'recover/ask:1': 'retry' },
          events: {
            'run/event': { type: 'deploy', payload: { tag: 'v1.4.0', status: 'failed' } },
            'recover/retry:1': { type: 'deploy', payload: { tag: 'v1.4.0', status: 'rolled_back' } }
          }
        })

        expect(value(retried.result)).toMatchObject({ status: 'deployed', reason: 'v1.4.0 deployed, as a rollback' })
        expect(retried.questions.map(question => question.step)).toEqual(['recover/ask:1'])
        expect(retried.steps.map(step => step.name)).not.toContain('record/deploy')

        // A rollback whose retry Event says deployed is recorded as a rollback of the tag, as its first Event would be.
        const recorded: unknown[] = []

        const rolledBackRetry = yield* deployRun({
          input: { tag: 'v1.3.2', rollback: true },
          answers: { 'recover/ask:1': 'retry' },
          events: {
            'run/event': { type: 'deploy', payload: { tag: 'v1.3.2', status: 'failed' } },
            'recover/retry:1': { type: 'deploy', payload: { tag: 'v1.3.2', status: 'succeeded' } }
          },
          activities: {
            deploy: {
              record: request =>
                Effect.sync(() => {
                  recorded.push(request)

                  return {
                    id: 'deploy-1',
                    target: request.target,
                    tag: request.tag,
                    status: request.status,
                    deployedAt: '2026-11-21T10:00:00.000Z'
                  }
                })
            }
          }
        })

        expect(value(rolledBackRetry.result)).toMatchObject({ status: 'rolled_back', rollback: true })
        expect(recorded).toEqual([
          expect.objectContaining({ target: 'production', tag: 'v1.3.2', status: 'rolled_back' })
        ])

        // A retry's deploy Event records its own Deploy, which agrees with how the Loop ends.
        for (const [rollback, status, ended] of [
          [false, 'succeeded', 'deployed'],
          [true, 'rolled_back', 'rolled_back']
        ] as const) {
          const retry = yield* deployRun({
            input: { tag: 'v1.3.2', rollback },
            answers: { 'recover/ask:1': 'retry' },
            events: {
              'run/event': { type: 'deploy', payload: { tag: 'v1.3.2', status: 'failed' } },
              'recover/retry:1': { type: 'deploy', payload: { tag: 'v1.3.2', status } }
            }
          })

          expect(value(retry.result)).toMatchObject({ status: ended })
          expect(retry.steps.map(step => step.name)).not.toContain('record/deploy')
        }

        // A retry or rollback whose Event says rollback_failed ends as Kitman records it, with no further Question.
        const retryRollbackFailed = yield* deployRun({
          input: { tag: 'v1.4.0' },
          answers: { 'recover/ask:1': 'retry' },
          events: {
            'run/event': { type: 'deploy', payload: { tag: 'v1.4.0', status: 'failed' } },
            'recover/retry:1': { type: 'deploy', payload: { tag: 'v1.4.0', status: 'rollback_failed' } }
          }
        })

        expect(value(retryRollbackFailed.result)).toMatchObject({ status: 'rollback_failed' })
        expect(retryRollbackFailed.questions.map(question => question.step)).toEqual(['recover/ask:1'])

        const rollbackRollbackFailed = yield* deployRun({
          input: { tag: 'v1.4.0' },
          hostSteps: runs('v1.3.2'),
          answers: { 'recover/ask:1': 'rollback' },
          comparisons: { 'guard/compare': comparison() },
          events: {
            'run/event': { type: 'deploy', payload: { tag: 'v1.4.0', status: 'failed' } },
            'recover/rollback:1': { type: 'deploy', payload: { tag: 'v1.3.2', status: 'rollback_failed' } }
          }
        })

        expect(value(rollbackRollbackFailed.result)).toMatchObject({ status: 'rollback_failed' })

        // With unanswered: { waits: true }, nobody answering leaves no choice made for them.
        expect(
          yield* waits(
            deployRun({
              input: { tag: 'v1.4.0' },
              events: { 'run/event': { type: 'deploy', payload: { tag: 'v1.4.0', status: 'failed' } } }
            })
          )
        ).toBe(true)
      })
    ))

  it('runs a deploy cut off by its Runner stopping again once a Runner is back, and ends deployed', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const launched: string[] = []

        // The first deploy command is cut off by the Runner stopping; whatever runs after it, on the Runner's return, deploys.
        const commands = new Proxy<{ readonly [step: string]: CommandResult }>(
          {},
          {
            get: (_, property) => {
              const step = String(property)

              if (!launched.includes(step)) launched.push(step)

              return step === launched[0]
                ? ({ status: 'interrupted' } satisfies CommandResult)
                : exited(0, 'kitman-deploy: deployed v1.4.0; /v1/health reports v1.4.0')
            }
          }
        )

        const run = yield* deployRun({ input: { tag: 'v1.4.0' }, hostSteps: runs('v1.3.2'), commands })

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0', target: 'production' })
        expect(run.commandLaunches).toEqual([
          expect.objectContaining({ run: 'deploy', args: ['v1.4.0', 'v1.3.2'] }),
          expect.objectContaining({ run: 'deploy', args: ['v1.4.0', 'v1.3.2'] })
        ])
        expect(run.questions).toEqual([])
      })
    ))

  it('shows the cut-off and rerun in its reason and recorded Deploy, and reruns up to 3 attempts before failing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const recorded: unknown[] = []

        const once = yield* deployRun({
          input: { tag: 'v1.4.0' },
          hostSteps: runs('v1.3.2'),
          commands: {
            'run/command': { status: 'interrupted' },
            'run/command:2': exited(0, 'kitman-deploy: deployed v1.4.0; /v1/health reports v1.4.0')
          },
          activities: { deploy: { record: recording(recorded) } }
        })

        expect(value(once.result)).toMatchObject({
          status: 'deployed',
          reason: 'v1.4.0; /v1/health reports v1.4.0 (rerun after its Runner stopped)'
        })
        expect(once.commandLaunches.map(launch => launch.step)).toEqual(['run/command', 'run/command:2'])
        expect(recorded).toEqual([
          expect.objectContaining({
            target: 'production',
            tag: 'v1.4.0',
            status: 'deployed',
            detail: 'v1.4.0; /v1/health reports v1.4.0 (rerun after its Runner stopped)'
          })
        ])

        const twice = yield* deployRun({
          input: { tag: 'v1.4.0' },
          hostSteps: runs('v1.3.2'),
          commands: {
            'run/command': { status: 'interrupted' },
            'run/command:2': { status: 'interrupted' },
            'run/command:3': exited(0, 'kitman-deploy: deployed v1.4.0; /v1/health reports v1.4.0')
          }
        })

        expect(value(twice.result)).toMatchObject({
          status: 'deployed',
          reason: 'v1.4.0; /v1/health reports v1.4.0 (rerun after its Runner stopped 2 times)'
        })
        expect(twice.commandLaunches.map(launch => launch.step)).toEqual([
          'run/command',
          'run/command:2',
          'run/command:3'
        ])

        const exhausted = yield* deployRun({
          input: { tag: 'v1.4.0' },
          hostSteps: runs('v1.3.2'),
          commands: {
            'run/command': { status: 'interrupted' },
            'run/command:2': { status: 'interrupted' },
            'run/command:3': { status: 'interrupted' }
          }
        })

        expect(value(exhausted.result)).toMatchObject({
          status: 'deploy_failed',
          reason: 'Its Runner stopped while the deploy command ran on all 3 attempts'
        })
        expect(exhausted.commandLaunches.map(launch => launch.step)).toEqual([
          'run/command',
          'run/command:2',
          'run/command:3'
        ])
      })
    ))

  it('fails only when a rerun after a cut-off itself fails, keeping the rerun failure and noting the cut-off', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const failed = yield* deployRun({
          input: { tag: 'v1.4.0' },
          hostSteps: runs('v1.3.2'),
          commands: {
            'run/command': { status: 'interrupted' },
            'run/command:2': exited(1, 'kitman-deploy: failed /v1/health stayed 503')
          }
        })

        expect(value(failed.result)).toMatchObject({
          status: 'deploy_failed',
          reason: '/v1/health stayed 503 (rerun after its Runner stopped)'
        })
        expect(failed.commandLaunches.map(launch => launch.step)).toEqual(['run/command', 'run/command:2'])
      })
    ))

  describe("when the Mission's delivery grant does not cover the deploy", () => {
    const why = "The deploy needs a person's approval or a live delivery grant"
    const refused = scriptedFailure(why, 'DeliveryGrantRequired')

    const paths = [
      { path: 'a direct deploy', input: { tag: 'v1.4.0', target: 'production' }, at: 'run', order: [], first: [] },
      {
        path: 'a promotion',
        input: { tag: 'v1.4.0', target: 'production', promote: true },
        at: 'promote[production]/run',
        order: ['staging', 'production', 'edge'],
        first: ['staging']
      }
    ] as const

    describe.each(paths)('in $path', ({ input, at, order, first }) => {
      const question = `${at}/grant-fallback:production`

      const deploying = async (
        answers: Readonly<Record<string, string>>,
        commands: TestLoopScript['commands'] = { [`${at}/command:2`]: exited(0, 'done') }
      ) => {
        const recorded: unknown[] = []

        const run = await Effect.runPromise(
          deployRun({
            input,
            fullAuto: true,
            deployTargets: order,
            commands: { 'promote[staging]/run/command': exited(0, 'done'), [`${at}/command`]: refused, ...commands },
            answers,
            activities: { deploy: { record: recording(recorded) } }
          })
        )

        return { run, recorded, launched: run.commandLaunches.map(({ step }) => step) }
      }

      it('asks a person alone and deploys on their word', async () => {
        const { run, recorded, launched } = await deploying({ [question]: 'deploy' })

        expect(run.questions.filter(({ step }) => step !== 'promote:production')).toMatchObject([
          {
            step: question,
            prompt: expect.stringContaining(why),
            humanOnly: true,
            decision: { unanswered: { waits: true } }
          }
        ])
        expect(launched.slice(-2)).toEqual([`${at}/command`, `${at}/command:2`])
        expect(value(run.result)).toMatchObject({
          status: 'deployed',
          reason: expect.stringMatching(/done$/u),
          target: 'production'
        })
        expect(recorded).toHaveLength(first.length + 1)
      })

      it('deploys nothing there on Stop here, and goes no further', async () => {
        const { run, recorded, launched } = await deploying({ [question]: 'stop' })

        expect(launched.at(-1)).toBe(`${at}/command`)
        expect(value(run.result)).toMatchObject({
          status: 'not_deployed',
          reason: expect.stringContaining(why),
          target: 'production'
        })
        expect(recorded).toEqual(first.map(target => expect.objectContaining({ target, status: 'deployed' })))
      })

      it('waits for a person, in full auto too', async () => {
        expect(await Effect.runPromise(waits(Effect.promise(() => deploying({}))))).toBe(true)
      })

      it('still runs a cut-off deploy up to 3 times, not counting the refused one', async () => {
        const { run, launched } = await deploying(
          { [question]: 'deploy' },
          {
            [`${at}/command:2`]: { status: 'interrupted' },
            [`${at}/command:3`]: { status: 'interrupted' },
            [`${at}/command:4`]: exited(0, 'done')
          }
        )

        expect(launched.at(-1)).toBe(`${at}/command:4`)
        expect(value(run.result)).toMatchObject({
          status: 'deployed',
          reason: expect.stringContaining('(rerun after its Runner stopped 2 times)')
        })
      })

      it('asks when the grant ends before a cut-off deploy runs again', async () => {
        const { run } = await deploying(
          { [question]: 'deploy' },
          {
            [`${at}/command`]: { status: 'interrupted' },
            [`${at}/command:2`]: refused,
            [`${at}/command:3`]: exited(0, 'done')
          }
        )

        expect(run.questions.map(({ step }) => step)).toContain(question)
        expect(value(run.result)).toMatchObject({
          status: 'deployed',
          reason: expect.stringContaining('(rerun after its Runner stopped)')
        })
      })

      it('fails when Kitman refuses the approved deploy again, asking only once', async () => {
        const { run } = await deploying({ [question]: 'deploy' }, { [`${at}/command:2`]: refused })

        expect(Exit.isFailure(run.result)).toBe(true)
        expect(run.questions.filter(({ step }) => step.includes('grant-fallback'))).toHaveLength(1)
      })
    })
  })

  describe('building a tag before deploying it', () => {
    const digest = (char: string) => `sha256:${char.repeat(64)}`
    const amd64Digest = { api: digest('1') }
    const arm64Digest = { api: digest('2') }
    const bothPlatforms = ['linux/amd64', 'linux/arm64'] as const
    const threeHoursMs = 3 * 60 * 60 * 1000

    it('builds each missing platform at the Release commit before holding the target or deploying, and gives both digests to deploy (AC1)', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const commit = sha('b')
          const bothDigests = { 'linux/amd64': amd64Digest, 'linux/arm64': arm64Digest }

          const run = yield* deployRun({
            input: { tag: 'v1.4.0' },
            hostSteps: runs('v1.3.2'),
            comparisons: { 'guard/compare': comparison() },
            releaseBuilds: {
              'built/release-digests': {
                platforms: [...bothPlatforms, 'linux/amd64'],
                tagCommit: commit,
                release: { commit },
                digests: {}
              },
              'built/release-digests:built': {
                platforms: [...bothPlatforms],
                tagCommit: commit,
                release: { commit },
                digests: bothDigests
              }
            },
            commands: {
              'built/build:linux/amd64': exited(0, 'pushed amd64'),
              'built/build:linux/arm64': exited(0, 'pushed arm64'),
              'run/command': exited(0, 'kitman-deploy: deployed v1.4.0')
            }
          })

          expect(value(run.result)).toMatchObject({
            status: 'deployed',
            tag: 'v1.4.0',
            target: 'production',
            previous: 'v1.3.2'
          })

          const names = run.steps.map(step => step.name)

          expect(names.indexOf('guard/compare')).toBeLessThan(names.indexOf('built/release-digests'))
          expect(names.indexOf('built/build:linux/amd64')).toBeLessThan(names.indexOf('claim/target'))
          expect(names.indexOf('built/build:linux/arm64')).toBeLessThan(names.indexOf('claim/target'))
          expect(names.indexOf('claim/target')).toBeLessThan(names.indexOf('run/command'))

          expect(run.commandLaunches).toEqual([
            {
              step: 'built/build:linux/amd64',
              run: 'build',
              args: ['v1.4.0'],
              revision: commit,
              tag: 'v1.4.0',
              platform: 'linux/amd64',
              timeoutMillis: threeHoursMs
            },
            {
              step: 'built/build:linux/arm64',
              run: 'build',
              args: ['v1.4.0'],
              revision: commit,
              tag: 'v1.4.0',
              platform: 'linux/arm64',
              timeoutMillis: threeHoursMs
            },
            {
              step: 'run/command',
              run: 'deploy',
              args: ['v1.4.0', 'v1.3.2'],
              env: { KITMAN_DEPLOY_TARGET: 'production' },
              digests: bothDigests,
              timeoutMillis: threeHoursMs
            }
          ])
        })
      ))

    it('retries an interrupted platform build up to 3 attempts', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const commit = sha('b')
          const amd64Only = { 'linux/amd64': amd64Digest }

          const run = yield* deployRun({
            input: { tag: 'v1.4.0' },
            releaseBuilds: {
              'built/release-digests': {
                platforms: ['linux/amd64'],
                tagCommit: commit,
                release: { commit },
                digests: {}
              },
              'built/release-digests:built': {
                platforms: ['linux/amd64'],
                tagCommit: commit,
                release: { commit },
                digests: amd64Only
              }
            },
            commands: {
              'built/build:linux/amd64': { status: 'interrupted' },
              'built/build:linux/amd64:2': { status: 'interrupted' },
              'built/build:linux/amd64:3': exited(0, 'pushed amd64'),
              'run/command': exited(0, 'kitman-deploy: deployed v1.4.0')
            }
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed' })
          expect(run.commandLaunches.map(launch => launch.step)).toEqual([
            'built/build:linux/amd64',
            'built/build:linux/amd64:2',
            'built/build:linux/amd64:3',
            'run/command'
          ])

          const exhausted = yield* deployRun({
            input: { tag: 'v1.4.0' },
            releaseBuilds: {
              'built/release-digests': {
                platforms: ['linux/amd64'],
                tagCommit: commit,
                release: { commit },
                digests: {}
              }
            },
            commands: {
              'built/build:linux/amd64': { status: 'interrupted' },
              'built/build:linux/amd64:2': { status: 'interrupted' },
              'built/build:linux/amd64:3': { status: 'interrupted' }
            }
          })

          expect(value(exhausted.result)).toMatchObject({
            status: 'not_deployed',
            reason: expect.stringContaining('linux/amd64')
          })
          expect(exhausted.commandLaunches.map(launch => launch.step)).toEqual([
            'built/build:linux/amd64',
            'built/build:linux/amd64:2',
            'built/build:linux/amd64:3'
          ])
        })
      ))

    it('builds once before the first target of a promotion and gives both digests to every target', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const commit = sha('b')
          const bothDigests = { 'linux/amd64': amd64Digest, 'linux/arm64': arm64Digest }

          const run = yield* deployRun({
            input: { tag: 'v1.4.0', target: 'production', promote: true },
            deployTargets: ['staging', 'production'],
            fullAuto: true,
            releaseBuilds: {
              'built/release-digests': {
                platforms: [...bothPlatforms],
                tagCommit: commit,
                release: { commit },
                digests: {}
              },
              'built/release-digests:built': {
                platforms: [...bothPlatforms],
                tagCommit: commit,
                release: { commit },
                digests: bothDigests
              }
            },
            commands: {
              'built/build:linux/amd64': exited(0, 'pushed amd64'),
              'built/build:linux/arm64': exited(0, 'pushed arm64'),
              'promote[staging]/run/command': exited(0, 'kitman-deploy: deployed staging'),
              'promote[production]/run/command': exited(0, 'kitman-deploy: deployed production')
            }
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', target: 'production' })
          expect(run.releaseBuildLaunches).toEqual([
            { step: 'built/release-digests', tag: 'v1.4.0' },
            { step: 'built/release-digests:built', tag: 'v1.4.0' }
          ])
          expect(run.commandLaunches.filter(launch => launch.run === 'build')).toHaveLength(2)
          expect(run.commandLaunches.filter(launch => launch.run === 'deploy').map(launch => launch.digests)).toEqual([
            bothDigests,
            bothDigests
          ])
        })
      ))

    it('ends not_deployed naming the failed platform and its output tail after the other finishes, without deploying or recording (AC2)', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const commit = sha('b')
          const recorded: unknown[] = []

          const run = yield* deployRun({
            input: { tag: 'v1.4.0' },
            hostSteps: runs('v1.3.2'),
            comparisons: { 'guard/compare': comparison() },
            releaseBuilds: {
              'built/release-digests': {
                platforms: [...bothPlatforms],
                tagCommit: commit,
                release: { commit },
                digests: {}
              }
            },
            commands: {
              'built/build:linux/amd64': exited(0, 'pushed amd64'),
              'built/build:linux/arm64': {
                status: 'exited',
                exitCode: 1,
                lastLine: 'error: missing libfoo',
                outputTail: 'compiling...\nerror: missing libfoo',
                durationMs: 5000
              }
            },
            activities: { deploy: { record: recording(recorded) } }
          })

          expect(value(run.result)).toMatchObject({
            status: 'not_deployed',
            tag: 'v1.4.0',
            target: 'production',
            previous: 'v1.3.2',
            reason:
              'Image build failed for linux/arm64, so v1.4.0 was not deployed: exited with exit code 1: compiling...\nerror: missing libfoo'
          })
          expect(run.commandLaunches.map(launch => launch.step)).toEqual([
            'built/build:linux/amd64',
            'built/build:linux/arm64'
          ])
          expect(run.steps.map(step => step.name)).not.toContain('claim/target')
          expect(recorded).toEqual([])
        })
      ))

    it('starts no build when deploying the same tag again or rolling back to an earlier tag that already has digests (AC3)', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const bothDigests = { 'linux/amd64': amd64Digest, 'linux/arm64': arm64Digest }

          const redeploy = yield* deployRun({
            input: { tag: 'v1.4.0' },
            hostSteps: runs('v1.4.0'),
            releaseBuilds: {
              'built/release-digests': {
                platforms: [...bothPlatforms],
                tagCommit: sha('b'),
                release: { commit: sha('b') },
                digests: bothDigests
              }
            },
            commands: { 'run/command': exited(0, 'kitman-deploy: deployed v1.4.0') }
          })

          expect(value(redeploy.result)).toMatchObject({ status: 'deployed' })
          expect(redeploy.commandLaunches).toEqual([
            expect.objectContaining({ step: 'run/command', run: 'deploy', digests: bothDigests })
          ])

          const rollback = yield* deployRun({
            input: { tag: 'v1.3.2', rollback: true },
            hostSteps: runs('v1.4.0'),
            releaseBuilds: {
              'built/release-digests': {
                platforms: [...bothPlatforms],
                tagCommit: sha('a'),
                release: { commit: sha('a') },
                digests: bothDigests
              }
            },
            commands: { 'run/command': exited(0, 'kitman-deploy: deployed v1.3.2') }
          })

          expect(value(rollback.result)).toMatchObject({ status: 'rolled_back', rollback: true })
          expect(rollback.commandLaunches).toEqual([
            expect.objectContaining({ step: 'run/command', run: 'deploy', digests: bothDigests })
          ])
        })
      ))

    it('builds only the missing platform after a previous platform failure (AC4)', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const commit = sha('b')
          const bothDigests = { 'linux/amd64': amd64Digest, 'linux/arm64': arm64Digest }

          const run = yield* deployRun({
            input: { tag: 'v1.4.0' },
            hostSteps: runs('v1.3.2'),
            comparisons: { 'guard/compare': comparison() },
            releaseBuilds: {
              'built/release-digests': {
                platforms: [...bothPlatforms],
                tagCommit: commit,
                release: { commit },
                digests: { 'linux/amd64': amd64Digest }
              },
              'built/release-digests:built': {
                platforms: [...bothPlatforms],
                tagCommit: commit,
                release: { commit },
                digests: bothDigests
              }
            },
            commands: {
              'built/build:linux/arm64': exited(0, 'pushed arm64'),
              'run/command': exited(0, 'kitman-deploy: deployed v1.4.0')
            }
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed' })
          expect(run.commandLaunches.map(launch => launch.step)).toEqual(['built/build:linux/arm64', 'run/command'])
          expect(run.commandLaunches.at(-1)?.digests).toEqual(bothDigests)
        })
      ))

    it('deploys a tag without a Release or without a commit as before when build has no platforms (AC5)', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          for (const release of [undefined, {}]) {
            const run = yield* deployRun({
              input: { tag: 'v1.4.0' },
              releaseBuilds: {
                'built/release-digests': {
                  platforms: [],
                  tagCommit: sha('b'),
                  ...(release === undefined ? undefined : { release }),
                  digests: {}
                }
              },
              commands: { 'run/command': exited(0, 'kitman-deploy: deployed v1.4.0') }
            })

            expect(value(run.result)).toMatchObject({ status: 'deployed' })
            expect(run.commandLaunches).toEqual([expect.objectContaining({ step: 'run/command', run: 'deploy' })])
            expect(run.commandLaunches[0]).not.toHaveProperty('digests')
          }
        })
      ))

    it('ends not_deployed with distinct reasons for a tag without a Release, a Release without a commit, and a moved tag (AC6)', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const cases = [
            {
              read: { platforms: [...bothPlatforms], tagCommit: sha('b'), digests: {} },
              matches: /no Release.*release the tag/iu
            },
            {
              read: { platforms: [...bothPlatforms], tagCommit: sha('b'), release: {}, digests: {} },
              matches: /has not given.*deploy again later/iu
            },
            {
              read: {
                platforms: [...bothPlatforms],
                tagCommit: sha('c'),
                release: { commit: sha('b') },
                digests: {}
              },
              matches: /now names.*cut a new tag/iu
            }
          ] as const

          for (const { read, matches } of cases) {
            const recorded: unknown[] = []

            const run = yield* deployRun({
              input: { tag: 'v1.4.0' },
              releaseBuilds: { 'built/release-digests': read },
              activities: { deploy: { record: recording(recorded) } }
            })

            expect(value(run.result)).toMatchObject({
              status: 'not_deployed',
              tag: 'v1.4.0',
              target: 'production',
              reason: expect.stringMatching(matches)
            })
            expect(run.commandLaunches).toEqual([])
            expect(run.steps.map(step => step.name)).not.toContain('claim/target')
            expect(recorded).toEqual([])
          }
        })
      ))

    it('builds each of two tags on the same commit once, keeping each tag own digests (AC7)', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const commit = sha('b')

          for (const [tag, apiDigest] of [
            ['v1.4.0-rc.1', { api: digest('3') }],
            ['v1.4.0', { api: digest('4') }]
          ] as const) {
            const digests = { 'linux/amd64': apiDigest }

            const run = yield* deployRun({
              input: { tag },
              releaseBuilds: {
                'built/release-digests': {
                  platforms: ['linux/amd64'],
                  tagCommit: commit,
                  release: { commit },
                  digests: {}
                },
                'built/release-digests:built': {
                  platforms: ['linux/amd64'],
                  tagCommit: commit,
                  release: { commit },
                  digests
                }
              },
              commands: {
                'built/build:linux/amd64': exited(0, `pushed ${tag}`),
                'run/command': exited(0, `kitman-deploy: deployed ${tag}`)
              }
            })

            expect(value(run.result)).toMatchObject({ status: 'deployed', tag })
            expect(run.commandLaunches).toEqual([
              expect.objectContaining({
                step: 'built/build:linux/amd64',
                run: 'build',
                args: [tag],
                revision: commit,
                tag,
                platform: 'linux/amd64'
              }),
              expect.objectContaining({ step: 'run/command', run: 'deploy', args: [tag], digests })
            ])
          }
        })
      ))

    it('rolls back to a tag whose config does not evaluate without building, passing held digests and naming the error (AC8)', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const error = 'defineRepo is not a function'
          const heldDigests = { 'linux/arm64': arm64Digest }
          const recorded: unknown[] = []

          const run = yield* deployRun({
            input: { tag: 'v1.0.0', rollback: true },
            hostSteps: runs('v1.4.0'),
            releaseBuilds: {
              'built/release-digests': {
                platforms: [],
                configError: error,
                tagCommit: sha('a'),
                release: { commit: sha('a') },
                digests: heldDigests
              }
            },
            commands: { 'run/command': exited(0, 'kitman-deploy: deployed v1.0.0') },
            activities: { deploy: { record: recording(recorded) } }
          })

          expect(value(run.result)).toMatchObject({
            status: 'rolled_back',
            rollback: true,
            reason: `v1.0.0 (images were not checked: ${error})`
          })
          expect(run.commandLaunches).toEqual([
            expect.objectContaining({ step: 'run/command', run: 'deploy', digests: heldDigests })
          ])
          expect(recorded).toEqual([
            expect.objectContaining({
              target: 'production',
              tag: 'v1.0.0',
              status: 'rolled_back',
              detail: `v1.0.0 (images were not checked: ${error})`
            })
          ])

          const empty = yield* deployRun({
            input: { tag: 'v0.9.0', rollback: true },
            hostSteps: runs('v1.4.0'),
            releaseBuilds: {
              'built/release-digests': {
                platforms: [],
                configError: error,
                tagCommit: sha('9'),
                digests: {}
              }
            },
            commands: { 'run/command': exited(0, 'kitman-deploy: deployed v0.9.0') }
          })

          expect(value(empty.result)).toMatchObject({
            status: 'rolled_back',
            reason: `v0.9.0 (images were not checked: ${error})`
          })
          expect(empty.commandLaunches[0]).not.toHaveProperty('digests')
        })
      ))
  })

  describe('promote', () => {
    /** A repository listing `order`, each target running the tag in `runs`, and the Deploys recorded to it. */
    const listing = (order: readonly string[], runs: { readonly [target: string]: string } = {}) => {
      const running = new Map(Object.entries(runs))
      const recorded: (typeof RecordDeployRequest.Type)[] = []

      const deploy = {
        target: (request: { readonly target: string }) =>
          Effect.sync(() => {
            const tag = running.get(request.target)

            return {
              target: request.target,
              order,
              ...(tag === undefined ? undefined : { running: { tag, since: '2026-11-20T10:00:00.000Z' } })
            }
          }),
        record: (request: typeof RecordDeployRequest.Type) =>
          Effect.tap(recording(recorded)(request), () =>
            Effect.sync(() => {
              if (request.status === 'deployed' || request.status === 'rolled_back')
                running.set(request.target, request.tag)
            })
          )
      }

      return { recorded, running, activities: { deploy } }
    }

    const deploys = (...targets: string[]) =>
      Object.fromEntries(
        targets.map(target => [
          `promote[${target}]/run/command`,
          exited(0, `kitman-deploy: deployed done on ${target}`)
        ])
      )

    it('deploys to each target in order up to `target`, asking before each after the first', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const repository = listing(['staging', 'production', 'edge'], { production: 'v1.3.2' })

          const run = yield* deployRun({
            input: { tag: 'v1.4.0', target: 'production', promote: true },
            activities: repository.activities,
            commands: deploys('staging', 'production'),
            answers: { 'promote:production': 'deploy' }
          })

          expect(run.commandLaunches.map(launch => launch.env)).toEqual([
            { KITMAN_DEPLOY_TARGET: 'staging' },
            { KITMAN_DEPLOY_TARGET: 'production' }
          ])
          expect(run.questions.map(question => question.step)).toEqual(['promote:production'])
          expect(run.questions[0]?.prompt).toBe('v1.4.0 deployed to staging. Deploy it to production next?')
          expect(run.questions[0]?.decision?.unanswered).toEqual({ waits: true })
          expect(run.questions[0]?.decision?.blocks).toEqual([
            {
              kind: 'table',
              columns: ['Field', 'Value'],
              rows: [
                ['Target', 'production'],
                ['Release to deploy', 'v1.4.0'],
                ['Replaces', 'v1.3.2'],
                ['Previous target', 'staging'],
                ['Last deploy result', 'deployed: done on staging']
              ]
            }
          ])
          expect(repository.recorded).toEqual([
            expect.objectContaining({ target: 'staging', tag: 'v1.4.0', status: 'deployed' }),
            expect.objectContaining({ target: 'production', tag: 'v1.4.0', status: 'deployed' })
          ])
          expect(value(run.result)).toMatchObject({
            status: 'deployed',
            tag: 'v1.4.0',
            target: 'production',
            promoted: [
              { target: 'staging', status: 'deployed' },
              { target: 'production', status: 'deployed' }
            ]
          })
        })
      ))

    it('promotes through all in a full-auto Team, asking nobody', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const repository = listing(['dev', 'staging', 'production'])
          const claims: string[] = []
          const claimSteps: string[] = []

          const run = yield* deployRun({
            input: { tag: 'v1.4.0', target: 'production', promote: true },
            fullAuto: true,
            attended: true,
            activities: repository.activities,
            commands: deploys('dev', 'staging', 'production'),
            claimed: request =>
              Effect.sync(() => {
                claims.push(`${request.action} ${request.resource}`)

                if (request.action === 'claim') claimSteps.push(request.step)

                return undefined
              })
          })

          // Through the lent `claim` Step, so a Layer replacing it applies to each target.
          expect(claimSteps).toEqual([
            'promote[dev]/claim/target',
            'promote[staging]/claim/target',
            'promote[production]/claim/target'
          ])
          // Each target is let go before the next promotion Question, so it keeps no other deploy to it waiting.
          expect(claims).toEqual([
            'claim deploy:repo-1:dev',
            'let_go deploy:repo-1:dev',
            'claim deploy:repo-1:staging',
            'let_go deploy:repo-1:staging',
            'claim deploy:repo-1:production',
            'let_go deploy:repo-1:production'
          ])

          expect(run.answers).toEqual([
            { step: 'promote:staging', value: 'deploy', byAuto: true },
            { step: 'promote:production', value: 'deploy', byAuto: true }
          ])
          expect(repository.recorded.map(deploy => deploy.target)).toEqual(['dev', 'staging', 'production'])
          expect(value(run.result)).toMatchObject({ status: 'deployed', target: 'production' })
        })
      ))

    it('stops where a person says, leaving the targets after as they are', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const repository = listing(['staging', 'production'], { production: 'v1.3.2' })

          const run = yield* deployRun({
            input: { tag: 'v1.4.0', target: 'production', promote: true },
            activities: repository.activities,
            commands: deploys('staging', 'production'),
            answers: { 'promote:production': 'stop' }
          })

          expect(repository.recorded.map(deploy => deploy.target)).toEqual(['staging'])
          expect(repository.running.get('production')).toBe('v1.3.2')
          expect(value(run.result)).toMatchObject({
            status: 'deployed',
            target: 'staging',
            stoppedBefore: 'production',
            reason: 'v1.4.0 deployed to staging, and stopped before production: done on staging',
            promoted: [{ target: 'staging', status: 'deployed' }]
          })
        })
      ))

    it('waits for a gated Team before the next target, with no default', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const repository = listing(['staging', 'production'])

          expect(
            yield* waits(
              deployRun({
                input: { tag: 'v1.4.0', target: 'production', promote: true },
                activities: repository.activities,
                commands: deploys('staging', 'production')
              })
            )
          ).toBe(true)
          expect(repository.recorded.map(deploy => deploy.target)).toEqual(['staging'])
        })
      ))

    it('starts after the last target that runs the tag already, asking before it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const repository = listing(['dev', 'staging', 'production'], { dev: 'v1.3.2', staging: 'v1.4.0' })

          const run = yield* deployRun({
            input: { tag: 'v1.4.0', target: 'production', promote: true },
            activities: repository.activities,
            commands: deploys('production'),
            answers: { 'promote:production': 'deploy' }
          })

          expect(run.questions.map(question => question.prompt)).toEqual([
            'v1.4.0 runs on staging. Deploy it to production next?'
          ])
          expect(repository.recorded.map(deploy => deploy.target)).toEqual(['production'])
          expect(value(run.result)).toMatchObject({
            status: 'deployed',
            target: 'production',
            promoted: [
              { target: 'dev', status: 'already_running' },
              { target: 'staging', status: 'already_running' },
              { target: 'production', status: 'deployed' }
            ]
          })

          const declined = listing(['staging', 'production'], { staging: 'v1.4.0', production: 'v1.3.2' })

          const stopped = yield* deployRun({
            input: { tag: 'v1.4.0', target: 'production', promote: true },
            activities: declined.activities,
            answers: { 'promote:production': 'stop' }
          })

          expect(stopped.commandLaunches).toEqual([])
          expect(value(stopped.result)).toMatchObject({
            status: 'deployed',
            target: 'staging',
            stoppedBefore: 'production',
            reason: 'staging runs v1.4.0 already, and it stopped before production'
          })

          const done = yield* deployRun({
            input: { tag: 'v1.4.0', target: 'staging', promote: true },
            activities: repository.activities
          })

          expect(done.commandLaunches).toEqual([])
          expect(value(done.result)).toMatchObject({ status: 'deployed', reason: 'staging runs v1.4.0 already' })
        })
      ))

    it('stops at a failed deploy, leaving the targets before it as they are', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const repository = listing(['staging', 'production'], { staging: 'v1.3.2', production: 'v1.3.2' })

          const run = yield* deployRun({
            input: { tag: 'v1.4.0', target: 'production', promote: true },
            activities: repository.activities,
            comparisons: { 'promote[staging]/guard/compare': comparison() },
            commands: { 'promote[staging]/run/command': exited(1, 'kitman-deploy: failed migrations did not apply') }
          })

          expect(run.questions).toEqual([])
          expect(run.commandLaunches).toHaveLength(1)
          expect(repository.recorded).toEqual([
            expect.objectContaining({ target: 'staging', tag: 'v1.4.0', status: 'failed' })
          ])
          expect(repository.running.get('production')).toBe('v1.3.2')
          expect(value(run.result)).toMatchObject({
            status: 'deploy_failed',
            target: 'staging',
            promoted: [{ target: 'staging', status: 'deploy_failed' }]
          })

          const later = listing(['staging', 'production'], { staging: 'v1.3.2', production: 'v1.3.2' })

          const failedLater = yield* deployRun({
            input: { tag: 'v1.4.0', target: 'production', promote: true },
            activities: later.activities,
            comparisons: {
              'promote[staging]/guard/compare': comparison(),
              'promote[production]/guard/compare': comparison()
            },
            commands: {
              ...deploys('staging'),
              'promote[production]/run/command': exited(1, 'kitman-deploy: failed health check')
            },
            answers: { 'promote:production': 'deploy' }
          })

          expect(later.running.get('staging')).toBe('v1.4.0')
          expect(value(failedLater.result)).toMatchObject({
            status: 'deploy_failed',
            target: 'production',
            promoted: [
              { target: 'staging', status: 'deployed' },
              { target: 'production', status: 'deploy_failed' }
            ]
          })
        })
      ))

    it('goes on past a target whose export failed, ending export_failed when the last export failed', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const failedExport = (target: string) =>
            exited(4, `kitman-deploy: export_failed v1.4.0 deployed to ${target}, but its export failed`)

          const repository = listing(['staging', 'production'])

          const run = yield* deployRun({
            input: { tag: 'v1.4.0', target: 'production', promote: true },
            activities: repository.activities,
            commands: { 'promote[staging]/run/command': failedExport('staging'), ...deploys('production') },
            answers: { 'promote:production': 'deploy' }
          })

          expect(run.questions[0]?.prompt).toBe('v1.4.0 deployed to staging. Deploy it to production next?')
          expect(run.questions[0]?.decision?.unanswered).toEqual({ waits: true })
          expect(run.questions[0]?.decision?.blocks).toEqual([
            {
              kind: 'table',
              columns: ['Field', 'Value'],
              rows: [
                ['Target', 'production'],
                ['Release to deploy', 'v1.4.0'],
                ['Replaces', 'none'],
                ['Previous target', 'staging'],
                ['Last deploy result', 'export_failed: v1.4.0 deployed to staging, but its export failed']
              ]
            }
          ])
          expect(repository.running.get('production')).toBe('v1.4.0')
          expect(value(run.result)).toMatchObject({
            status: 'deployed',
            target: 'production',
            promoted: [
              { target: 'staging', status: 'export_failed' },
              { target: 'production', status: 'deployed' }
            ]
          })
          expect(value(run.result)).not.toHaveProperty('unsettled')

          const failedLast = yield* deployRun({
            input: { tag: 'v1.4.0', target: 'production', promote: true },
            activities: listing(['staging', 'production']).activities,
            commands: { ...deploys('staging'), 'promote[production]/run/command': failedExport('production') },
            fullAuto: true
          })

          expect(value(failedLast.result)).toMatchObject({
            status: 'export_failed',
            target: 'production',
            reason: 'v1.4.0 deployed to production, but its export failed',
            unsettled: ['Left to do after the deploy: v1.4.0 deployed to production, but its export failed']
          })

          const stopped = yield* deployRun({
            input: { tag: 'v1.4.0', target: 'production', promote: true },
            activities: listing(['staging', 'production']).activities,
            commands: { 'promote[staging]/run/command': failedExport('staging') },
            answers: { 'promote:production': 'stop' }
          })

          expect(value(stopped.result)).toMatchObject({
            status: 'export_failed',
            target: 'staging',
            stoppedBefore: 'production'
          })
        })
      ))

    it('deploys to `target` alone when the repository lists no Deploy Targets, or not that one', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          for (const order of [[], ['staging', 'production']]) {
            const repository = listing(order)

            const run = yield* deployRun({
              input: { tag: 'v1.4.0', target: 'preview', promote: true },
              activities: repository.activities,
              commands: deploys('preview')
            })

            expect(repository.recorded.map(deploy => deploy.target)).toEqual(['preview'])
            expect(value(run.result)).toMatchObject({
              status: 'deployed',
              target: 'preview',
              promoted: [{ target: 'preview', status: 'deployed' }]
            })
          }
        })
      ))

    it('deploys to one target as before without `promote`, whatever the repository lists', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const repository = listing(['staging', 'production'])

          const run = yield* deployRun({
            input: { tag: 'v1.4.0' },
            activities: repository.activities,
            commands: { 'run/command': exited(0, 'done') }
          })

          expect(repository.recorded.map(deploy => deploy.target)).toEqual(['production'])
          expect(value(run.result)).not.toHaveProperty('promoted')
        })
      ))
  })
})
