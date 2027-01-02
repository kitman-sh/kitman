import { describe, expect, it } from 'bun:test'
import {
  bumpPolicyLayer,
  type CalledLoop,
  calver,
  capabilitiesOf,
  type ComparedChange,
  defineLoop,
  type DeployTargetResult,
  type LoopServices,
  type Comparison,
  type CommandReleaseVerificationResult,
  type CommandResult,
  type PrepareCommandReleaseResult,
  type ReleaseChange,
  type ReleaseScope,
  scriptedFailure,
  type TagVersions,
  testLoop,
  type TestLoopScript,
  type MergeResult,
  type PipelineStatus,
  type ReleaseResult,
  StepFailed,
  type VerifyResult,
  versionSchemeLayer
} from '@kitman-sh/sdk/loop'
import * as DateTime from 'effect/DateTime'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Schema from 'effect/Schema'
import { TestClock } from 'effect/testing'
import { releaseShortfall } from '@kitman/core'
import * as kit from '../kitman.config'
import deployLoop from './deploy'
import { loops } from './index'
import land from './land'
import release, { approve, Cut, cut, deployStep, Drafted, gate, landStep, notes, publish, releaseWith } from './release'

const drafted = { title: 'Release 1.4.0', notes: '- Faster order totals (!41)\n- Fix refund rounding (!42)' }

const mergedChange = (number: number, outcome: string, key: string): ComparedChange => ({
  id: `cr-${number}`,
  number: `!${number}`,
  title: `Change ${number}`,
  url: `https://code.example/acme/app/-/merge_requests/${number}`,
  mergedAt: '2026-11-20T10:00:00.000Z',
  tasks: [{ id: `task-${key}`, key, title: `Task ${key}`, outcome }]
})

const feature = mergedChange(41, 'feature', 'KIT-1')

const bug = mergedChange(42, 'bug', 'KIT-2')

const nothing = { commits: 0, changeRequests: [], unlinked: 0 }

/** What `compare` reads ahead of the previous tag. */
const ahead = (...changeRequests: readonly ComparedChange[]): Comparison => ({
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  mergeBase: 'a'.repeat(40),
  ahead: { commits: changeRequests.length, changeRequests, unlinked: 0 },
  behind: nothing
})

/** Release runs after each merge, as a Workspace says when nobody sets a trigger. */
const releaseContext = {
  releaseTrigger: { trigger: 'merge', layer: 'workspace' },
  repository: {
    repoBinding: { id: 'repo-1', provider: 'gitlab', host: 'code.example', owner: 'acme', name: 'app' },
    defaultBranch: 'main'
  }
} as const

/** The tags at the revision: v1.3.2 released before it. */
const tags: TagVersions = {
  revision: 'gated-1',
  previous: { tag: 'v1.3.2', version: '1.3.2', revision: 'tagged-1' },
  next: { major: 'v2.0.0', minor: 'v1.4.0', patch: 'v1.3.3' }
}

/**
 * Release, cutting from `tags` with a feature and a bug merged since v1.3.2, and the same again at a release
 * ChangeRequest's merge.
 */
const releaseRun = (script: TestLoopScript, loop = release) =>
  testLoop(loop, {
    ...script,
    context: { ...releaseContext, ...script.context },
    versions: { 'cut/version': tags, 'cut#2/version': { ...tags, revision: 'merge-1' }, ...script.versions },
    comparisons: { 'cut/contents': ahead(feature, bug), 'cut#2/contents': ahead(feature, bug), ...script.comparisons },
    children: { 'deploy/deploy': deployed('v1.4.0'), ...script.children }
  })

/** The Deploy Loop's Output for a Child Run that deployed `tag` to production. */
const deployed = (tag: string, status = 'deployed', reason = `${tag} deployed to production`) => ({
  status,
  reason,
  tag,
  target: 'production'
})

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
    readonly prerelease?: boolean | undefined
    readonly previousTag?: string | null | undefined
    readonly branch?: string | undefined
    readonly squashed?: boolean | undefined
  }[] = []

  const stored: {
    readonly kind: string
    readonly title: string
    readonly text: string
    readonly data?: unknown
  }[] = []

  const recorded: {
    readonly tag: string
    readonly revision: string
    readonly title: string
    readonly notes: string
    readonly previousTag?: string | null | undefined
    readonly branch?: string | undefined
  }[] = []

  const merged: { readonly changeRequestId: string; readonly head?: string | undefined }[] = []
  const reruns: { readonly ref?: string; readonly all?: boolean; readonly changeRequestId?: string }[] = []
  let read = 0

  return {
    released,
    recorded,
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
          }),
        record: (request: (typeof recorded)[number]) =>
          Effect.sync(() => {
            recorded.push(request)

            return { tag: request.tag, revision: request.revision }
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
            : Effect.fail(new StepFailed({ step, reason: `TAG_ELSEWHERE: tag ${request.tag} already points at ${at}` }))
        },
        record: (request: (typeof recorded.recorded)[number], step: string) => {
          const at = tagged.get(request.tag)

          return at === undefined || at === request.revision
            ? recorded.activities.release.record(request)
            : Effect.fail(new StepFailed({ step, reason: `TAG_ELSEWHERE: tag ${request.tag} points at ${at}` }))
        }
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

/** The Runner a verification ran on, busy with `others` other Work Units and `load` its 1 minute load. */
const environment = (isolated: boolean, others: number, load: number) => {
  const busy = {
    at: '2026-12-10T08:00:00.000Z',
    loadAverage: [load, load, load],
    freeMemoryMb: 2_000,
    otherWork: { verifications: others, agentSteps: others, programs: 0 }
  }

  return { cores: 8, totalMemoryMb: 32_000, isolated, started: busy, finished: busy }
}

/** What the gate's first verify found on a Runner running three other Builds' checks. */
const failingBusy: VerifyResult = { ...failing, environment: environment(false, 3, 14) }

/** The same check failing again, alone on its Runner process. */
const failingAlone: VerifyResult = {
  ...failing,
  checks: failing.checks.map(check => ({ ...check, evidenceId: 'e2', outputTail: 'expected 3 Runs, got 2' })),
  environment: environment(true, 0, 1)
}

/** A Release that lands release/next on main with the Land Loop, which merges it at merge-1 as ChangeRequest !9. */
const landing = {
  input: { branch: 'release/next', land: true },
  context: { baseBranch: { branch: 'release/next', layer: 'input' } },
  children: {
    'land/land': {
      status: 'landed',
      reason: 'Merged at merge-1',
      revision: 'merge-1',
      changeRequest: { id: 'cr-9', number: '!9', url: 'https://code.example/acme/app/-/merge_requests/9' }
    }
  }
} as const

describe('release', () => {
  it('gates on the checks, asks with no default, tags the commit the gate proved under a deploy claim, and reports the deploy', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* releaseRun({
          input: {},
          outputs: { 'notes/draft': drafted },
          // The branch may move after the gate; the tag still goes on the commit the gate proved.
          verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          answers: { 'approve/ask': 'release' },
          activities
        })

        expect(value(run.result)).toEqual({
          releaseWhen: releaseContext.releaseTrigger,
          status: 'deployed',
          reason: 'v1.4.0 deployed to production',
          tag: 'v1.4.0',
          notesArtifactId: 'artifact-1',
          revision: 'gated-1',
          url: 'https://code.example/acme/app/releases/v1.4.0',
          changeRequests: [feature, bug]
        })
        expect(run.steps.map(step => step.name)).toEqual([
          'gate/verify',
          'repository',
          'cut/version',
          'cut/contents',
          'grant-order:ready',
          'ready/target',
          'notes/draft',
          'approve/ask',
          'release-notes',
          'grant-order',
          'deploy-target',
          'ready#2/target',
          'publish/prepare',
          'publish/tag',
          'repository:let-go',
          'deploy/deploy',
          'report'
        ])
        // Release's run is its Steps, each ended in a result of its own.
        expect(run.visits.map(visit => [visit.name, visit.outcome])).toEqual([
          ['gate', 'Gated'],
          ['cut', 'Cut'],
          ['ready', 'DeployReady'],
          ['notes', 'Drafted'],
          ['approve', 'Approved'],
          ['ready#2', 'DeployReady'],
          ['publish', 'Published'],
          ['deploy', 'Deployed']
        ])
        expect(released).toEqual([
          { tag: 'v1.4.0', revision: 'gated-1', title: 'Release 1.4.0', notes: drafted.notes, previousTag: 'v1.3.2' }
        ])
        // The Deploy Loop deploys to production, told what the previous release was for a target with no Deploy yet.
        expect(run.childLaunches).toEqual([
          { step: 'deploy/deploy', loop: 'deploy', input: { tag: 'v1.4.0', target: 'production', previous: 'v1.3.2' } }
        ])
        expect(stored.map(artifact => artifact.kind)).toEqual(['release_notes', 'release_report'])
        // The repository says what is in the release, never the agent.
        expect(stored[0]?.data).toEqual({ tag: 'v1.4.0', previousTag: 'v1.3.2', changeRequests: [feature, bug] })
        expect(run.compareLaunches).toEqual([{ step: 'cut/contents', base: 'v1.3.2', head: 'gated-1' }])
        // One agent Step, for the notes.
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['notes/draft'])

        const prompt = run.agentLaunches[0]?.prompt ?? ''

        expect(prompt).toContain('Write the release notes for v1.4.0.')
        expect(prompt).toContain('read history up to gated-1, not HEAD')
        expect(prompt).toContain('These ChangeRequests merged since v1.3.2')
        expect(prompt).toContain(
          '- !41 Change 41 (https://code.example/acme/app/-/merge_requests/41): KIT-1 Task KIT-1 (feature)'
        )
      })
    ))

  it('stops before asking anyone when the gate fails and fails again alone on its Runner process, recording it as the code', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* releaseRun({
          input: { revision: 'abc123' },
          verifications: { 'gate/verify': failingBusy, 'gate/retry': failingAlone },
          activities
        })

        expect(value(run.result)).toEqual({
          releaseWhen: releaseContext.releaseTrigger,
          status: 'gate_failed',
          reason: 'The checks fail at abc123, and again alone on its Runner process in a fresh checkout: test',
          revision: 'abc123'
        })
        expect(run.steps.map(step => step.name)).toEqual([
          'gate/verify',
          'gate/retry',
          'gate/code-failure',
          'cut/version',
          'cut/contents',
          'notes/draft'
        ])
        // What tells the code's failure from the environment's: the retry ran with nothing beside it.
        expect(stored).toEqual([
          expect.objectContaining({
            kind: 'gate_code_failure',
            title: 'test failed at abc123, and again alone on its Runner process',
            data: {
              revision: 'abc123',
              checks: [
                { name: 'test', failedEvidenceId: 'e1', retryEvidenceId: 'e2', outputTail: 'expected 3 Runs, got 2' }
              ],
              environment: { gate: environment(false, 3, 14), retry: environment(true, 0, 1) }
            }
          })
        ])
        expect(released).toEqual([])
      })
    ))

  describe('when a Runner cannot start the services its checks need', () => {
    const reason = 'The checks need a Postgres, which this Runner could not start: docker is not running'
    const unstarted = scriptedFailure(reason, 'ServicesUnavailable')
    const passing: VerifyResult = { ...failing, passed: true, checks: [] }

    /** Runs the Release on a clock that moves on whenever it waits. */
    const releasedOverTime = (script: TestLoopScript) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const running = yield* Effect.forkChild(releaseRun(script))

          while (running.pollUnsafe() === undefined) {
            yield* TestClock.adjust('1 minute')
            yield* TestClock.withLive(Effect.sleep('1 millis'))
          }

          return yield* Fiber.join(running)
        }).pipe(Effect.provide(TestClock.layer()))
      )

    const waitsOf = (run: Awaited<ReturnType<typeof releasedOverTime>>) =>
      Object.keys(run.journal.deferreds).filter(name => name.startsWith('DurableClock/'))

    it.each([
      ['second', { 'gate/verify': unstarted, 'gate/verify:2': passing }, 1],
      ['third', { 'gate/verify': unstarted, 'gate/verify:2': unstarted, 'gate/verify:3': passing }, 2]
    ])('passes the gate when the %s try works, waiting before each', async (_, verifications, waits) => {
      const { released, stored, activities } = host()

      const run = await releasedOverTime({
        input: { revision: 'abc123' },
        outputs: { 'notes/draft': drafted },
        verifications,
        answers: { 'approve/ask': 'release' },
        activities
      })

      expect(value(run.result)).toMatchObject({ status: 'deployed', revision: 'abc123' })
      expect(run.verifyLaunches).toEqual(
        Object.keys(verifications).map(step => ({ step, revision: 'abc123', rerunFailed: true, reuseProof: true }))
      )
      expect(waitsOf(run)).toHaveLength(waits)
      expect(released).toHaveLength(1)
      expect(stored.map(artifact => artifact.kind)).not.toContain('gate_code_failure')
    })

    it('ends after the third try saying the services did not start, never that the code failed', async () => {
      const { released, stored, activities } = host()

      const run = await releasedOverTime({
        input: { revision: 'abc123' },
        verifications: { 'gate/verify': unstarted, 'gate/verify:2': unstarted, 'gate/verify:3': unstarted },
        activities
      })

      expect(value(run.result)).toEqual({
        releaseWhen: releaseContext.releaseTrigger,
        status: 'services_not_started',
        reason: `The services the checks need did not start in 3 tries, so the code at abc123 was not tested: ${reason}`,
        revision: 'abc123'
      })
      expect(run.verifyLaunches.map(launch => launch.step)).toEqual(['gate/verify', 'gate/verify:2', 'gate/verify:3'])
      expect(stored).toEqual([])
      expect(released).toEqual([])
    })

    it("ends the same way when a fork's own gate fails with the Kit's ServicesNotStarted", async () => {
      const fork = defineLoop({
        ...kit.loops.release,
        provide: kit.steps.gate.layer(() => Effect.fail(new kit.ServicesNotStarted({ reason, revision: 'abc123' })))
      })

      const run = await Effect.runPromise(releaseRun({ input: { revision: 'abc123' } }, fork))

      expect(value(run.result)).toMatchObject({ status: 'services_not_started', reason, revision: 'abc123' })
      expect(run.verifyLaunches).toEqual([])
    })

    it('tries the second run of a failed check again too, still only once when its services start', async () => {
      const { stored, activities } = host()

      const run = await releasedOverTime({
        input: { revision: 'abc123' },
        verifications: { 'gate/verify': failingBusy, 'gate/retry': unstarted, 'gate/retry:2': failingAlone },
        activities
      })

      expect(value(run.result)).toMatchObject({ status: 'gate_failed' })
      expect(run.verifyLaunches.map(launch => launch.step)).toEqual(['gate/verify', 'gate/retry', 'gate/retry:2'])
      expect(stored.map(artifact => artifact.kind)).toEqual(['gate_code_failure'])
    })

    it('does not charge the code with a failed check whose second run never got its services', async () => {
      const { stored, activities } = host()

      const run = await releasedOverTime({
        input: { revision: 'abc123' },
        verifications: {
          'gate/verify': failingBusy,
          'gate/retry': unstarted,
          'gate/retry:2': unstarted,
          'gate/retry:3': unstarted
        },
        activities
      })

      expect(value(run.result)).toMatchObject({
        status: 'services_not_started',
        reason: `The services the checks need did not start in 3 tries, so what failed once at abc123 (test) could not run again to tell whether the code fails it: ${reason}`
      })
      expect(stored).toEqual([])
    })

    it('fails at once, with no other try, when the verify fails for another reason', async () => {
      const run = await releasedOverTime({
        input: { revision: 'abc123' },
        verifications: { 'gate/verify': scriptedFailure('bun install failed') },
        activities: host().activities
      })

      expect(Exit.isFailure(run.result)).toBe(true)
      expect(run.verifyLaunches.map(launch => launch.step)).toEqual(['gate/verify'])
      expect(waitsOf(run)).toEqual([])
    })
  })

  describe('when the runs name their failed tests', () => {
    const engine = 'packages/oversight/src/runner-engine.test.ts > settles a Step'
    const vision = 'apps/web/app/VisionPage.nuxt.test.ts > shows the Vision'
    const outline = 'packages/core/src/run-outline.test.ts > reads an outline'

    const failingTests = (from: VerifyResult, failedTests: readonly string[]): VerifyResult => ({
      ...from,
      checks: from.checks.map(check => ({ ...check, failedTests }))
    })

    const gatedOn = async (first: VerifyResult, retry: VerifyResult) => {
      const { released, stored, activities } = host()

      const run = await Effect.runPromise(
        releaseRun({
          input: { revision: 'abc123' },
          verifications: { 'gate/verify': first, 'gate/retry': retry },
          activities
        })
      )

      expect(value(run.result)).toMatchObject({ status: 'gate_failed', revision: 'abc123' })
      expect(released).toEqual([])

      return { stored, reason: String(Object(value(run.result)).reason) }
    }

    it('does not charge the code when the retry failed other tests than the first run, naming both and the load', async () => {
      const { stored, reason } = await gatedOn(
        { ...failingTests(failingBusy, [engine]), environment: environment(false, 0, 40.123) },
        { ...failingTests(failingAlone, [vision, outline]), environment: environment(true, 0, 95) }
      )

      const said = `These checks failed at abc123, and again in a fresh checkout of it, but no test they name failed both times, so their named tests do not show that the code fails them: test (first run: \`${engine}\`, retry: \`${vision}\`; \`${outline}\`). A failure that names no test, such as a coverage threshold, would show only in their output. The first run's host had a load of 40.1 when it started and 40.1 when it finished, on 8 cores. The retry's host had a load of 95 when it started and 95 when it finished, on 8 cores.`

      expect(reason).toBe(said)
      expect(stored).toEqual([
        {
          kind: 'gate_unrepeated_failure',
          title: 'test failed twice at abc123, each time on other tests',
          text: said,
          data: {
            revision: 'abc123',
            checks: [
              {
                name: 'test',
                failedEvidenceId: 'e1',
                retryEvidenceId: 'e2',
                outputTail: 'expected 3 Runs, got 2',
                failedTests: [engine],
                retryFailedTests: [vision, outline]
              }
            ],
            environment: { gate: environment(false, 0, 40.123), retry: environment(true, 0, 95) }
          }
        }
      ])
    })

    it('charges the code with a test that failed in both runs, naming only that test', async () => {
      const { stored, reason } = await gatedOn(
        failingTests(failingBusy, [engine, vision]),
        failingTests(failingAlone, [outline, engine])
      )

      expect(stored).toEqual([
        expect.objectContaining({
          kind: 'gate_code_failure',
          text: expect.stringContaining(`the code fails them: test (failed both times: \`${engine}\`).`),
          data: expect.objectContaining({ checks: [expect.objectContaining({ failedInBoth: [engine] })] })
        })
      ])
      expect(reason).toBe(
        `The checks fail at abc123, and again alone on its Runner process in a fresh checkout: test (failed both times: \`${engine}\`)`
      )
    })

    it('charges the code only with the check whose test failed twice, when another failed on other tests', async () => {
      const two = (from: VerifyResult, unit: string): VerifyResult => ({
        ...from,
        checks: from.checks.flatMap(check => [
          { ...check, name: 'unit', failedTests: [unit] },
          { ...check, name: 'web', failedTests: [vision] }
        ])
      })

      const { stored, reason } = await gatedOn(two(failingBusy, engine), two(failingAlone, outline))

      expect(stored.map(artifact => [artifact.kind, artifact.title])).toEqual([
        ['gate_unrepeated_failure', 'unit failed twice at abc123, each time on other tests'],
        ['gate_code_failure', 'web failed at abc123, and again alone on its Runner process']
      ])
      expect(reason).toContain(`web (failed both times: \`${vision}\`)`)
      expect(reason).toContain(
        `no test they name failed both times, so their named tests do not show that the code fails them: unit (first run: \`${engine}\`, retry: \`${outline}\`)`
      )
    })

    it('does not blame other work either when a retry beside it failed other tests', async () => {
      const { stored } = await gatedOn(failingTests(failingBusy, [engine]), {
        ...failingTests(failingAlone, [vision]),
        environment: environment(true, 2, 9)
      })

      expect(stored.map(artifact => artifact.kind)).toEqual(['gate_unrepeated_failure'])
    })

    it('says so when a Runner did not report how busy it was', async () => {
      const { stored, reason } = await gatedOn(failingTests(failing, [engine]), failingTests(failing, [vision]))

      expect(stored.map(artifact => artifact.kind)).toEqual(['gate_unrepeated_failure'])
      expect(reason).toContain(
        "The first run's Runner did not report its load. The retry's Runner did not report its load."
      )
    })

    it('charges the code, naming the retry’s tests, when the names cannot tell whether one failed twice', async () => {
      const { stored, reason } = await gatedOn(
        failingTests(failingBusy, ['a.test.ts > reads /tmp/x-1a/in.json']),
        failingTests(failingAlone, ['a.test.ts > reads /tmp/x-2b/in.json'])
      )

      expect(stored.map(artifact => artifact.kind)).toEqual(['gate_code_failure'])
      expect(reason).toContain('test (failed in the retry: `a.test.ts > reads /tmp/x-2b/in.json`)')
    })

    it('charges the check as before when one run names no failed test', async () => {
      const { stored } = await gatedOn(failingTests(failingBusy, [engine]), failingAlone)

      expect(stored.map(artifact => artifact.kind)).toEqual(['gate_code_failure'])
    })
  })

  it('does not charge the code with a retry that failed beside other work', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* releaseRun({
          input: { revision: 'abc123' },
          verifications: {
            'gate/verify': failingBusy,
            'gate/retry': { ...failingAlone, environment: environment(true, 2, 9) }
          },
          activities
        })

        expect(value(run.result)).toEqual({
          releaseWhen: releaseContext.releaseTrigger,
          status: 'gate_failed',
          reason: 'The checks fail at abc123, and again in a fresh checkout that did not run alone: test',
          revision: 'abc123'
        })
        expect(run.steps.map(step => step.name)).toEqual([
          'gate/verify',
          'gate/retry',
          'gate/unisolated-failure',
          'cut/version',
          'cut/contents',
          'notes/draft'
        ])
        expect(stored).toEqual([
          expect.objectContaining({
            kind: 'gate_unisolated_failure',
            data: expect.objectContaining({
              environment: { gate: environment(false, 3, 14), retry: environment(true, 2, 9) }
            })
          })
        ])
        expect(released).toEqual([])
      })
    ))

  it('reruns a failure recorded at the revision, and retries only the failed checks at the commit the gate checked', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* releaseRun({
          input: { revision: 'master' },
          verifications: { 'gate/verify': failing, 'gate/retry': failing },
          activities
        })

        expect(run.verifyLaunches).toEqual([
          { step: 'gate/verify', revision: 'master', rerunFailed: true, reuseProof: true },
          { step: 'gate/retry', revision: 'abc123', checks: ['test'], rerunFailed: true, resourceClass: 'exclusive' }
        ])
      })
    ))

  it('fails the gate when the retry passes only because its failing check reads as pre-existing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* releaseRun({
          input: { revision: 'abc123' },
          verifications: {
            'gate/verify': failing,
            'gate/retry': {
              ...failing,
              passed: true,
              checks: failing.checks.map(check => ({ ...check, preExisting: true, evidenceId: 'e2' })),
              environment: environment(true, 0, 1)
            }
          },
          activities
        })

        expect(value(run.result)).toEqual({
          releaseWhen: releaseContext.releaseTrigger,
          status: 'gate_failed',
          reason: 'The checks fail at abc123, and again alone on its Runner process in a fresh checkout: test',
          revision: 'abc123'
        })
        expect(run.steps.map(step => step.name)).toEqual([
          'gate/verify',
          'gate/retry',
          'gate/code-failure',
          'cut/version',
          'cut/contents',
          'notes/draft'
        ])
        expect(stored).toEqual([expect.objectContaining({ kind: 'gate_code_failure' })])
        expect(released).toEqual([])
      })
    ))

  it('records a check that fails beside other work and passes alone on its Runner as an environment failure, and releases', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* releaseRun({
          input: { revision: 'abc123' },
          outputs: { 'notes/draft': drafted },
          verifications: {
            'gate/verify': failingBusy,
            'gate/retry': {
              ...failing,
              passed: true,
              checks: failing.checks.map(check => ({ ...check, status: 'passed' as const, evidenceId: 'e2' })),
              environment: environment(true, 0, 1)
            }
          },
          answers: { 'approve/ask': 'release' },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', revision: 'abc123' })
        expect(run.steps.map(step => step.name).slice(0, 3)).toEqual([
          'gate/verify',
          'gate/retry',
          'gate/environment-failure'
        ])
        expect(stored[0]).toMatchObject({
          kind: 'gate_environment_failure',
          data: {
            revision: 'abc123',
            checks: [{ name: 'test', failedEvidenceId: 'e1', retryEvidenceId: 'e2' }],
            environment: { gate: environment(false, 3, 14), retry: environment(true, 0, 1) }
          }
        })
        expect(released).toEqual([
          { tag: 'v1.4.0', revision: 'abc123', title: 'Release 1.4.0', notes: drafted.notes, previousTag: 'v1.3.2' }
        ])
      })
    ))

  it('redrafts the notes from a structured edit answer and puts them in the Release, with no extra approval round', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const run = yield* releaseRun({
          input: {},
          outputs: {
            'notes/draft': drafted,
            'notes#2/draft': { ...drafted, notes: '- Faster order totals' }
          },
          answers: {
            'approve/ask': 'edit',
            'approve/edit': JSON.stringify({ notes: 'Drop the refund line' }),
            'approve#2/ask': 'release'
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed' })
        expect(run.questions.find(question => question.step === 'approve/edit')?.decision?.answerSchema).toBeDefined()
        expect(run.questions.find(question => question.step === 'approve/edit')?.decision?.unanswered).toEqual({
          waits: true
        })
        expect(run.agentLaunches.find(launch => launch.step === 'notes#2/draft')?.prompt).toContain(
          'Drop the refund line'
        )
        expect(released[0]?.notes).toBe('- Faster order totals')
      })
    ))

  it('returns to the release decision when keep_notes is chosen on edit, and releases with the original notes', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const run = yield* releaseRun({
          input: {},
          outputs: { 'notes/draft': drafted },
          answers: {
            'approve/ask': 'edit',
            'approve/edit': 'keep_notes',
            'approve/ask:2': 'release'
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed' })
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['notes/draft'])
        expect(released[0]?.notes).toBe(drafted.notes)
      })
    ))

  it('carries a table of the Tasks and ChangeRequests it ships, the version, and a Release vX action with no applies rule', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* releaseRun({
          input: {
            releaseScope: {
              kind: 'milestone',
              missionId: 'm-1',
              missionName: 'Billing',
              milestoneId: 'ms-1',
              milestoneName: 'M1',
              tasks: [
                { id: 't-1', key: 'KIT-1', title: 'Faster order totals', outcome: 'feature' },
                { id: 't-2', key: 'KIT-2', title: 'Invoice PDF export' },
                { id: 't-3', key: 'KIT-3', title: 'Release checklist' }
              ]
            }
          },
          verifications: { 'gate/verify': { ...failing, revision: 'abc123', passed: true, checks: [] } },
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          activities
        })

        const question = run.questions.find(entry => entry.step === 'approve/ask')

        expect(question?.decision?.options?.find(option => option.id === 'release')?.action).toBe('Release v1.4.0')
        expect(question?.decision?.unanswered).toEqual({ waits: true })
        expect(question?.decision?.blocks).toEqual([
          {
            kind: 'table',
            columns: ['Field', 'Value'],
            rows: [
              ['Version', 'v1.4.0'],
              ['Head', 'abc123'],
              ['Previous tag', 'v1.3.2']
            ]
          },
          {
            kind: 'table',
            columns: ['Task', 'ChangeRequest', 'Title'],
            rows: [
              ['KIT-1', '!41', 'Task KIT-1'],
              ['KIT-2', '!42', 'Task KIT-2'],
              ['KIT-3', '—', 'Release checklist']
            ]
          }
        ])

        for (const entry of run.questions) {
          expect(entry.decision?.unanswered).not.toHaveProperty('applies')
        }
      })
    ))

  it('asks why on reject, accepts a structured reason or no_reason, keeps the draft and tags nothing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* releaseRun({
          input: {},
          outputs: { 'notes/draft': drafted },
          answers: {
            'approve/ask': 'reject',
            'approve/reject-why': JSON.stringify({ reason: 'Wait for the billing fix' })
          },
          activities
        })

        expect(value(run.result)).toEqual({
          releaseWhen: releaseContext.releaseTrigger,
          status: 'rejected',
          reason: 'Wait for the billing fix',
          tag: 'v1.4.0',
          notesArtifactId: 'artifact-1',
          changeRequests: [feature, bug]
        })
        expect(stored.map(artifact => artifact.text)).toEqual([drafted.notes])
        expect(released).toEqual([])
        expect(
          run.questions.find(question => question.step === 'approve/reject-why')?.decision?.answerSchema
        ).toBeDefined()

        const noReason = yield* releaseRun({
          input: {},
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'reject', 'approve/reject-why': 'no_reason' },
          activities: host().activities
        })

        expect(value(noReason.result)).toMatchObject({ status: 'rejected', reason: 'No reason given' })
      })
    ))

  it("reports the Deploy Loop's outcome, which asks itself about a failed deploy", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const left = yield* releaseRun({
          input: {},
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          children: {
            'deploy/deploy': {
              ...deployed('v1.4.0', 'deploy_failed', 'v1.4.0 was left undeployed'),
              leftUndeployed: true
            }
          },
          activities: host().activities
        })

        expect(value(left.result)).toMatchObject({
          status: 'deploy_failed',
          reason: 'v1.4.0 was left undeployed',
          leftUndeployed: true
        })

        const { stored, activities } = host()

        const rolledBack = yield* releaseRun({
          input: {},
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          children: { 'deploy/deploy': deployed('v1.4.0', 'rolled_back', 'Rolled back to v1.3.2') },
          activities
        })

        expect(value(rolledBack.result)).toMatchObject({ status: 'rolled_back', reason: 'Rolled back to v1.3.2' })
        expect(stored.map(artifact => artifact.title)).toContain('v1.4.0 rolled back')
      })
    ))

  it('deploys with the Deploy Loop as a Child Run, approving at once in a full-auto Team', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* releaseRun({
          input: { review: 'review-9' },
          fullAuto: true,
          outputs: { 'notes/draft': drafted },
          children: { 'deploy/deploy': deployed('v1.4.0', 'deployed', 'v1.4.0 at gated-1; /v1/health reports v1.4.0') },
          verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'deployed',
          reason: 'v1.4.0 at gated-1; /v1/health reports v1.4.0',
          tag: 'v1.4.0'
        })
        expect(run.steps.map(step => step.name)).toEqual([
          'gate/verify',
          'repository',
          'cut/version',
          'cut/contents',
          'grant-order:ready',
          'ready/target',
          'notes/draft',
          'approve/ask',
          'release-notes',
          'grant-order',
          'deploy-target',
          'ready#2/target',
          'publish/prepare',
          'publish/tag',
          'repository:let-go',
          'deploy/deploy',
          'report'
        ])
        expect(run.agentLaunches.map(launch => launch.step)).not.toContain('deploy')
        expect(released).toHaveLength(1)
        expect(stored.map(artifact => artifact.title)).toEqual(['Release 1.4.0', 'v1.4.0 deployed'])
        // Full auto's approval records the review it was given and the commit the gate proved in the decision body.
        expect(run.answers).toEqual([{ step: 'approve/ask', value: 'release', byAuto: true }])
        expect(run.questions[0]?.decision?.blocks).toContainEqual(
          expect.objectContaining({
            kind: 'table',
            columns: ['Field', 'Value'],
            rows: expect.arrayContaining([
              ['Version', 'v1.4.0'],
              ['Head', 'gated-1'],
              ['Review', 'review-9']
            ])
          })
        )
      })
    ))

  it('reports a deploy that rolled back, failed, failed to roll back or was held by its guard as itself', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const outcome = (status: string) =>
          Effect.flatMap(
            releaseRun({
              input: {},
              fullAuto: true,
              outputs: { 'notes/draft': drafted },
              children: { 'deploy/deploy': deployed('v1.4.0', status, `deploy ${status}`) },
              verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
              activities: host().activities
            }),
            run => Effect.sync(() => value(run.result).status)
          )

        expect(yield* outcome('rolled_back')).toBe('rolled_back')
        expect(yield* outcome('deploy_failed')).toBe('deploy_failed')
        expect(yield* outcome('rollback_failed')).toBe('rollback_failed')
        expect(yield* outcome('not_deployed')).toBe('not_deployed')
      })
    ))

  it('ends export_failed when the tag deployed but its export failed, carrying the export error and reporting it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { stored, activities } = host()

        const detail =
          'v1.4.0 at gated-1 deployed, but its public export failed: export: private terms left in the public copy'

        const run = yield* releaseRun({
          input: {},
          fullAuto: true,
          outputs: { 'notes/draft': drafted },
          children: { 'deploy/deploy': deployed('v1.4.0', 'export_failed', detail) },
          verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'export_failed', reason: detail, tag: 'v1.4.0' })
        expect(stored.map(artifact => artifact.title)).toContain('v1.4.0 deployed, but a step after the deploy failed')
      })
    ))

  it('ends a release candidate the Deploy Loop published, not deployed, as published, saying so', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { stored, activities } = host()
        const detail = 'v1.4.0 at gated-1 to npm under next; a release candidate, so production was not deployed'

        const run = yield* releaseRun({
          input: {},
          fullAuto: true,
          outputs: { 'notes/draft': drafted },
          children: { 'deploy/deploy': deployed('v1.4.0', 'published', detail) },
          verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'published', reason: detail, tag: 'v1.4.0' })
        expect(stored.map(artifact => artifact.title)).toContain('v1.4.0 published, not deployed')
      })
    ))

  it('waits for a person to approve when the Team is gated', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(
          releaseRun({
            input: {},
            outputs: { 'notes/draft': drafted },
            verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
            activities: host().activities
          })
        )

        yield* Effect.sleep('20 millis')
        expect(running.pollUnsafe()).toBeUndefined()
        yield* Fiber.interrupt(running)
      })
    ))

  it('ends published with deploy false, running no deploy and holding no deploy claim', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { stored, activities } = host()

        const run = yield* releaseRun({
          input: { deploy: false },
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'published',
          reason: 'v1.4.0 published; deploy: false, so it was not deployed',
          tag: 'v1.4.0'
        })
        expect(run.childLaunches).toEqual([])
        expect(run.waits).toEqual([])
        expect(run.commandLaunches).toEqual([])
        expect(run.steps.map(step => step.name)).not.toContain('deploy-target')
        expect(stored.map(artifact => artifact.title)).toEqual(['Release 1.4.0', 'v1.4.0 published, not deployed'])
      })
    ))

  it('deploys the tag a Release it continues published, gating, cutting and publishing nothing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const run = yield* releaseRun({
          input: {
            continues: {
              runId: 'run-0',
              tag: 'v1.4.0',
              revision: 'tagged-2',
              previousTag: 'v1.3.2',
              url: 'https://code.example/acme/app/releases/v1.4.0'
            }
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0', revision: 'tagged-2' })
        expect(released).toEqual([])
        expect(run.agentLaunches).toEqual([])
        expect(run.steps.map(step => step.name)).toEqual(['grant-order', 'deploy-target', 'deploy/deploy', 'report'])
        expect(run.childLaunches[0]?.input).toEqual({ tag: 'v1.4.0', target: 'production', previous: 'v1.3.2' })
      })
    ))

  describe("under its Mission's delivery grant", () => {
    type Grant = NonNullable<DeployTargetResult['missionDeliveryGrant']>

    const upToTag: Grant = { ceiling: 'tag', deployTargets: [] }

    const deploysTo = (...deployTargets: string[]): Grant => ({ ceiling: 'deploy', deployTargets })

    const continues = { runId: 'run-0', tag: 'v1.4.0', revision: 'tagged-2', previousTag: 'v1.3.2' }

    /** A Release that names no deploy, told of `grant` and `order` by each `deployTarget` read. */
    const underGrant = async (
      { grant, order }: { readonly grant?: Grant; readonly order?: readonly string[] },
      { answers, ...script }: Partial<TestLoopScript> = {}
    ) => {
      const { released, activities } = host()
      const claimed: string[] = []

      const run = await Effect.runPromise(
        releaseRun({
          input: {},
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release', ...answers },
          activities: {
            ...activities,
            deploy: {
              target: ({ target }: { readonly target: string }) =>
                Effect.succeed({
                  target,
                  ...(order === undefined ? undefined : { order }),
                  ...(grant === undefined ? undefined : { missionDeliveryGrant: grant })
                })
            }
          },
          claimed: ({ step, resource, action }) =>
            Effect.sync(() => {
              if (action === 'claim' && step === 'deploy-target') claimed.push(resource)

              return undefined
            }),
          ...script
        })
      )

      return { run, released, claimed, names: run.steps.map(step => step.name) }
    }

    const paths = [
      { path: 'a new tag', input: {}, before: 'publish/tag', after: 'release-notes' },
      { path: 'a tag it continues', input: { continues }, before: 'deploy/deploy', after: undefined }
    ] as const

    describe.each(paths)('deploying $path', ({ input, before, after }) => {
      it.each([
        { grant: deploysTo('staging'), order: ['staging', 'production'], target: 'staging', promote: false },
        {
          grant: deploysTo('dev', 'staging'),
          order: ['dev', 'staging', 'production'],
          target: 'staging',
          promote: true
        },
        { grant: deploysTo('eu'), order: undefined, target: 'eu', promote: false }
      ])('claims and deploys to $target, as far as the grant reaches in $order', async ({ target, promote, ...at }) => {
        const { run, claimed, names } = await underGrant(
          { grant: at.grant, ...(at.order === undefined ? undefined : { order: at.order }) },
          { input }
        )

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0' })
        expect(claimed).toEqual([`deploy:${target}`])
        expect(run.childLaunches.map(launch => launch.input)).toEqual([
          { tag: 'v1.4.0', target, promote, previous: 'v1.3.2' }
        ])
        expect(names.indexOf('grant-order')).toBeGreaterThan(after === undefined ? -1 : names.indexOf(after))
        expect(names.indexOf('grant-order')).toBeLessThan(names.indexOf('deploy-target'))
        expect(names.indexOf('deploy-target')).toBeLessThan(names.indexOf(before))
        expect(run.questions.map(({ step }) => step)).not.toContain('grant-deploy-target')
      })

      it('ends published under a grant up to `tag`, holding and deploying to no target', async () => {
        const { run, claimed } = await underGrant({ grant: upToTag, order: ['staging', 'production'] }, { input })

        expect(value(run.result)).toMatchObject({
          status: 'published',
          reason: "v1.4.0 published; the Mission's delivery grant covers no deploy, so it was not deployed",
          tag: 'v1.4.0'
        })
        expect(claimed).toEqual([])
        expect(run.childLaunches).toEqual([])
      })

      it.each([
        { grant: deploysTo('production'), order: ['staging', 'production'], says: 'staging, production' },
        { grant: deploysTo('staging', 'production'), order: undefined, says: 'lists no order' },
        { grant: deploysTo('staging', 'production'), order: [], says: 'lists no order' }
      ])('asks a person alone where to deploy under $grant with the order $order', async ({ grant, order, says }) => {
        const at = { grant, ...(order === undefined ? undefined : { order }) }

        const picked = await underGrant(at, {
          input,
          answers: { 'grant-deploy-target': 'deploy_to_production' }
        })

        const question = picked.run.questions.find(({ step }) => step === 'grant-deploy-target')

        expect(question?.humanOnly).toBe(true)
        expect(question?.decision?.unanswered).toEqual({ waits: true })
        expect(question?.prompt).toContain(says)
        expect(question?.prompt).toContain(grant.deployTargets.join(', '))
        expect(value(picked.run.result)).toMatchObject({ status: 'deployed' })
        expect(picked.claimed).toEqual(['deploy:production'])
        expect(picked.run.childLaunches[0]?.input).toMatchObject({ target: 'production', promote: false })

        const published = await underGrant(at, {
          input,
          answers: { 'grant-deploy-target': 'publish_only' }
        })

        expect(value(published.run.result)).toMatchObject({
          status: 'published',
          reason: 'v1.4.0 published; a person chose to publish it without deploying'
        })
        expect(published.claimed).toEqual([])
        expect(published.run.childLaunches).toEqual([])
      })

      it("keeps the default deploy when Kitman names no grant, as full auto or a person's approval covers it", async () => {
        for (const script of [{}, { fullAuto: true }]) {
          const { run, claimed } = await underGrant({ order: ['staging', 'production'] }, { input, ...script })

          expect(value(run.result)).toMatchObject({ status: 'deployed' })
          expect(claimed).toEqual(['deploy:production'])
          expect(run.childLaunches[0]?.input).toEqual({ tag: 'v1.4.0', target: 'production', previous: 'v1.3.2' })
          expect(run.questions.map(({ step }) => step)).not.toContain('grant-deploy-target')
        }
      })

      it.each([
        { given: { deploy: true }, claims: ['deploy:production'] },
        { given: { deployTarget: 'eu' }, claims: ['deploy:eu'] },
        { given: { deploy: false }, claims: [] }
      ] satisfies readonly { readonly given: object; readonly claims: string[] }[])(
        'keeps to the Input $given, whatever the grant covers',
        async ({ given, claims }) => {
          const { claimed, names } = await underGrant(
            { grant: deploysTo('staging') },
            { input: { ...input, ...given } }
          )

          expect(claimed).toEqual(claims)
          expect(names).not.toContain('grant-order')
        }
      )
    })

    it('settles where to deploy after an approval that lands, which may cover the default deploy', async () => {
      const { activities } = host()
      let approved = false

      const { run, claimed, names } = await underGrant(
        {},
        {
          ...landing,
          activities: {
            ...activities,
            artifact: {
              run: request => {
                approved = true

                return activities.artifact.run(request)
              }
            },
            deploy: {
              target: ({ target }: { readonly target: string }) =>
                Effect.sync(() => ({
                  target,
                  ...(approved ? undefined : { missionDeliveryGrant: deploysTo('staging') })
                }))
            }
          }
        }
      )

      expect(value(run.result)).toMatchObject({ status: 'deployed', revision: 'merge-1' })
      expect(names.indexOf('grant-order')).toBeGreaterThan(names.indexOf('land/land'))
      expect(claimed).toEqual(['deploy:production'])
    })

    it('checks only the granted target before drafting, ignoring an unusable default target agent', async () => {
      const { activities, released } = host()

      const { run, claimed, names } = await underGrant(
        {},
        {
          ...landing,
          activities: {
            ...activities,
            deploy: {
              target: ({ target }: { readonly target: string }) =>
                Effect.succeed({
                  target,
                  order: ['staging', 'production'],
                  missionDeliveryGrant: deploysTo('staging'),
                  ...(target === 'production'
                    ? { unusableSshAgents: [{ runner: 'ops', state: 'empty' as const }] }
                    : undefined)
                })
            }
          }
        }
      )

      expect(value(run.result)).toMatchObject({ status: 'deployed', revision: 'merge-1' })
      expect(claimed).toEqual(['deploy:staging'])
      expect(run.childLaunches.filter(launch => launch.loop === 'deploy').map(launch => launch.input)).toEqual([
        { tag: 'v1.4.0', target: 'staging', promote: false, previous: 'v1.3.2' }
      ])
      expect(names.filter(name => name === 'grant-order:ready')).toHaveLength(1)
      expect(names.filter(name => name === 'grant-order')).toHaveLength(1)
      expect(names.indexOf('grant-order:ready')).toBeLessThan(names.indexOf('ready/target'))
      expect(names.indexOf('grant-order')).toBeGreaterThan(names.indexOf('land/land'))
      expect(released).toHaveLength(1)
    })

    it('stops before drafting when the granted target itself has an unusable SSH agent', async () => {
      const { activities, released } = host()

      const { run, names } = await underGrant(
        {},
        {
          activities: {
            ...activities,
            deploy: {
              target: ({ target }: { readonly target: string }) =>
                Effect.succeed({
                  target,
                  order: ['staging', 'production'],
                  missionDeliveryGrant: deploysTo('staging'),
                  ...(target === 'staging'
                    ? { unusableSshAgents: [{ runner: 'ops', state: 'empty' as const }] }
                    : undefined)
                })
            }
          }
        }
      )

      expect(value(run.result)).toMatchObject({
        status: 'deploy_not_ready',
        reason: expect.stringContaining('The deploy to staging needs')
      })
      expect(names.at(-1)).toBe('ready/target')
      expect(run.questions).toEqual([])
      expect(released).toEqual([])
    })

    it('checks only the promoted targets the grant reaches, ignoring an unusable later target agent', async () => {
      const { activities } = host()
      const asked: string[] = []

      const { run } = await underGrant(
        {},
        {
          activities: {
            ...activities,
            deploy: {
              target: ({ target }: { readonly target: string }) =>
                Effect.sync(() => {
                  asked.push(target)

                  return {
                    target,
                    order: ['dev', 'staging', 'production'],
                    missionDeliveryGrant: deploysTo('dev', 'staging'),
                    ...(target === 'production'
                      ? { unusableSshAgents: [{ runner: 'ops', state: 'empty' as const }] }
                      : undefined)
                  }
                })
            }
          }
        }
      )

      expect(value(run.result)).toMatchObject({ status: 'deployed' })
      // grant-order:ready reads defaultTarget, then ready checks staging and dev (and again post-approval), never failing on production.
      expect(asked).toEqual(['production', 'staging', 'dev', 'production', 'staging', 'dev'])
    })

    it('respects `deployPromote: false` when checking a multi-target grant before drafting', async () => {
      const { activities } = host()
      const asked: string[] = []

      const { run } = await underGrant(
        {},
        {
          input: { deployPromote: false },
          activities: {
            ...activities,
            deploy: {
              target: ({ target }: { readonly target: string }) =>
                Effect.sync(() => {
                  asked.push(target)

                  return {
                    target,
                    order: ['dev', 'staging', 'production'],
                    missionDeliveryGrant: deploysTo('dev', 'staging'),
                    ...(target === 'dev'
                      ? { unusableSshAgents: [{ runner: 'dev-runner', state: 'empty' as const }] }
                      : undefined)
                  }
                })
            }
          }
        }
      )

      expect(value(run.result)).toMatchObject({ status: 'deployed' })
      expect(run.childLaunches[0]?.input).toMatchObject({ target: 'staging', promote: false })
      expect(asked).toEqual(['production', 'staging', 'production', 'staging'])
    })

    it('skips the pre-draft SSH-agent check when the delivery grant has ceiling `tag`', async () => {
      const { activities, released } = host()

      const { run, names } = await underGrant(
        {},
        {
          activities: {
            ...activities,
            deploy: {
              target: ({ target }: { readonly target: string }) =>
                Effect.succeed({
                  target,
                  order: ['staging', 'production'],
                  missionDeliveryGrant: upToTag,
                  unusableSshAgents: [{ runner: 'ops', state: 'empty' as const }]
                })
            }
          }
        }
      )

      expect(value(run.result)).toMatchObject({
        status: 'published',
        reason: "v1.4.0 published; the Mission's delivery grant covers no deploy, so it was not deployed"
      })
      expect(names).toContain('grant-order:ready')
      expect(names).not.toContain('ready/target')
      expect(names).not.toContain('ready#2/target')
      expect(released).toHaveLength(1)
    })

    it('skips the pre-draft SSH-agent check when `deriveGrantDeployPlan` asks a person', async () => {
      const { activities, released } = host()

      const { run, names } = await underGrant(
        {},
        {
          answers: { 'grant-deploy-target': 'Publish without deploying' },
          activities: {
            ...activities,
            deploy: {
              target: ({ target }: { readonly target: string }) =>
                Effect.succeed({
                  target,
                  order: ['staging', 'production'],
                  missionDeliveryGrant: deploysTo('production'),
                  ...(target === 'production'
                    ? { unusableSshAgents: [{ runner: 'ops', state: 'empty' as const }] }
                    : undefined)
                })
            }
          }
        }
      )

      expect(value(run.result)).toMatchObject({
        status: 'published',
        reason: 'v1.4.0 published; a person chose to publish it without deploying'
      })
      expect(names).toContain('grant-order:ready')
      expect(names).not.toContain('ready/target')
      expect(run.questions.map(({ step }) => step)).toContain('grant-deploy-target')
      expect(released).toHaveLength(1)
    })

    it('still checks the explicit `deployTarget` before drafting, ignoring the delivery grant', async () => {
      const { activities, released } = host()

      const { run, names } = await underGrant(
        {},
        {
          input: { deployTarget: 'production' },
          activities: {
            ...activities,
            deploy: {
              target: ({ target }: { readonly target: string }) =>
                Effect.succeed({
                  target,
                  order: ['staging', 'production'],
                  missionDeliveryGrant: deploysTo('staging'),
                  ...(target === 'production'
                    ? { unusableSshAgents: [{ runner: 'ops', state: 'empty' as const }] }
                    : undefined)
                })
            }
          }
        }
      )

      expect(value(run.result)).toMatchObject({
        status: 'deploy_not_ready',
        reason: expect.stringContaining('The deploy to production needs')
      })
      expect(names).not.toContain('grant-order:ready')
      expect(names.at(-1)).toBe('ready/target')
      expect(released).toEqual([])
    })

    it("looks at the SSH agents of the grant's targets right before it tags", async () => {
      const { activities } = host()
      let approved = false

      const { run, names } = await underGrant(
        {},
        {
          activities: {
            ...activities,
            artifact: {
              run: request => {
                approved = true

                return activities.artifact.run(request)
              }
            },
            deploy: {
              target: ({ target }: { readonly target: string }) =>
                Effect.sync(() => ({
                  target,
                  order: ['staging', 'production'],
                  missionDeliveryGrant: deploysTo('staging'),
                  ...(approved && target === 'staging'
                    ? { unusableSshAgents: [{ runner: 'ops', state: 'empty' as const }] }
                    : undefined)
                }))
            }
          }
        }
      )

      expect(value(run.result)).toMatchObject({
        status: 'deploy_not_ready',
        reason: expect.stringContaining('The deploy to staging needs')
      })
      expect(names.at(-1)).toBe('ready#2/target')
    })

    it('deploys to the last target alone with `deployPromote: false`, as the retry of an unfinished export needs', async () => {
      const { run, claimed } = await underGrant(
        { grant: deploysTo('staging', 'production'), order: ['staging', 'production'] },
        { input: { continues, deployPromote: false } }
      )

      expect(value(run.result)).toMatchObject({ status: 'deployed' })
      expect(claimed).toEqual(['deploy:production'])
      expect(run.childLaunches[0]?.input).toMatchObject({ target: 'production', promote: false })
    })

    describe('when a tag taken meanwhile has its notes approved again', () => {
      const afterTaken: TagVersions = {
        ...tags,
        previous: { tag: 'v1.4.0', version: '1.4.0', revision: 'daa374dc' },
        next: { major: 'v2.0.0', patch: 'v1.4.1' },
        taken: { minor: 'v1.5.0' }
      }

      /** Its grant decides at first; `covered` says whether the second approval is a person's, which takes its place. */
      const approvedAgain = async (grant: Grant, covered: boolean, answers: Readonly<Record<string, string>> = {}) => {
        const { activities, stored } = taggedAt(new Map([['v1.4.0', 'daa374dc']]))
        const claims: string[] = []

        const { run } = await underGrant(
          {},
          {
            outputs: {
              'notes/draft': drafted,
              'notes#2/draft': { title: 'Release v1.4.1', notes: '- Fix refund rounding (!42)' }
            },
            versions: { 'version:tag:2': afterTaken, 'cut#2/version': afterTaken },
            comparisons: { 'cut#2/contents': ahead(bug) },
            answers: { 'approve#2/ask': 'release', ...answers },
            activities: {
              ...activities,
              deploy: {
                target: ({ target }: { readonly target: string }) =>
                  Effect.sync(() => ({
                    target,
                    order: ['staging', 'production'],
                    ...(covered && stored.filter(({ kind }) => kind === 'release_notes').length > 1
                      ? undefined
                      : { missionDeliveryGrant: grant })
                  }))
              }
            },
            claimed: ({ resource, action }) =>
              Effect.sync(() => {
                if (resource.startsWith('deploy:')) claims.push(`${action} ${resource}`)

                return undefined
              })
          }
        )

        return { run, claims }
      }

      it.each([
        { grant: deploysTo('staging'), claims: ['claim deploy:staging', 'let_go deploy:staging'] },
        { grant: upToTag, claims: [] }
      ])(
        "goes back to the default deploy from $grant once a person's approval covers it",
        async ({ grant, claims }) => {
          const again = await approvedAgain(grant, true)

          expect(value(again.run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.1' })
          expect(again.claims).toEqual([...claims, 'claim deploy:production'])
          expect(again.run.childLaunches.map(launch => launch.input)).toEqual([
            { tag: 'v1.4.1', target: 'production', previous: 'v1.4.0' }
          ])
        }
      )

      it('keeps the plan and its claim while the grant still decides', async () => {
        const again = await approvedAgain(deploysTo('staging'), false)

        expect(again.claims).toEqual(['claim deploy:staging'])
        expect(again.run.childLaunches[0]?.input).toMatchObject({ target: 'staging', promote: false })
      })

      it('keeps where a person said to deploy, asking nothing again', async () => {
        const again = await approvedAgain(deploysTo('production'), true, {
          'grant-deploy-target': 'publish_only'
        })

        expect(value(again.run.result)).toMatchObject({ status: 'published', tag: 'v1.4.1' })
        expect(again.claims).toEqual([])
        expect(again.run.questions.filter(({ step }) => step.includes('grant-deploy-target'))).toHaveLength(1)
      })
    })
  })

  describe("when the Mission's delivery grant does not cover its tag", () => {
    const why = "The tag needs a person's approval or a live delivery grant"

    /** Kitman refuses the first `refusals` tags. */
    const ungranted = async (answers: Readonly<Record<string, string>>, refusals = 1) => {
      const { released, activities } = host()
      const asked: string[] = []

      const run = await Effect.runPromise(
        releaseRun({
          input: {},
          fullAuto: true,
          outputs: { 'notes/draft': drafted },
          verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          answers,
          activities: {
            ...activities,
            release: {
              ...activities.release,
              run: (request, step) => {
                asked.push(step)

                return asked.length <= refusals
                  ? Effect.fail(new StepFailed({ step, reason: why, code: 'DeliveryGrantRequired' }))
                  : activities.release.run(request)
              }
            }
          }
        })
      )

      return { run, released, asked }
    }

    it('asks a person alone about that tag at that revision, and publishes it on Approve', async () => {
      const { run, released, asked } = await ungranted({ 'publish/grant-fallback:v1.4.0': 'approve' })
      const [question] = run.questions.filter(({ step }) => step !== 'approve/ask')

      expect(question).toMatchObject({
        step: 'publish/grant-fallback:v1.4.0',
        prompt: expect.stringContaining(why),
        humanOnly: true,
        decision: {
          unanswered: { waits: true },
          blocks: [
            {
              kind: 'table',
              columns: ['Field', 'Value'],
              rows: [
                ['Tag', 'v1.4.0'],
                ['Head', 'gated-1']
              ]
            }
          ]
        }
      })
      expect(asked).toEqual(['publish/tag', 'publish/tag:2'])
      expect(released.map(({ tag, revision }) => ({ tag, revision }))).toEqual([{ tag: 'v1.4.0', revision: 'gated-1' }])
      expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0' })
    })

    it('ends rejected on Reject, with the notes kept and nothing tagged or deployed', async () => {
      const { run, released, asked } = await ungranted({ 'publish/grant-fallback:v1.4.0': 'reject' })

      expect(value(run.result)).toMatchObject({
        status: 'rejected',
        reason: expect.stringContaining(why),
        tag: 'v1.4.0',
        notesArtifactId: 'artifact-1',
        revision: 'gated-1'
      })
      expect(asked).toEqual(['publish/tag'])
      expect(released).toEqual([])
      expect(run.childLaunches).toEqual([])
    })

    it('waits for a person, in full auto too', async () => {
      const waits = await Effect.runPromise(
        Effect.gen(function* () {
          const running = yield* Effect.forkChild(Effect.promise(() => ungranted({})))

          yield* Effect.sleep('20 millis')
          const polled = running.pollUnsafe()

          if (polled === undefined) yield* Fiber.interrupt(running)

          return polled === undefined
        })
      )

      expect(waits).toBe(true)
    })

    it('fails when Kitman refuses the approved tag again, asking only once', async () => {
      const { run, asked } = await ungranted({ 'publish/grant-fallback:v1.4.0': 'approve' }, 2)

      expect(Exit.isFailure(run.result)).toBe(true)
      expect(asked).toHaveLength(2)
      expect(run.questions.filter(({ step }) => step.includes('grant-fallback'))).toHaveLength(1)
    })
  })

  describe("while a Runner's SSH agent the deploy needs is unusable", () => {
    /** Reads each Deploy Target as `reads` gives it, in turn, the last of them from then on. */
    const targets = (reads: readonly Partial<DeployTargetResult>[]) => {
      const asked: string[] = []

      return {
        asked,
        deploy: {
          target: ({ target }: { readonly target: string }) =>
            Effect.sync((): DeployTargetResult => {
              asked.push(target)

              return { target, ...reads[Math.min(asked.length, reads.length) - 1] }
            })
        }
      }
    }

    const empty = { unusableSshAgents: [{ runner: 'ops', state: 'empty' as const }] }

    const emptyReason =
      "The deploy to production needs its Runner's SSH agent, so nothing was tagged: the SSH agent of Runner ops holds no keys: load one into it with `ssh-add`, or unlock it with `ssh-add -X` if it is locked. Then start the Release again."

    it('stops once it has cut a version, asking nobody and tagging nothing', async () => {
      const { released, activities } = host()

      const run = await Effect.runPromise(
        releaseRun({ input: {}, activities: { ...activities, deploy: targets([empty]).deploy } })
      )

      expect(value(run.result)).toMatchObject({ status: 'deploy_not_ready', reason: emptyReason })
      expect(run.steps.map(step => step.name)).toEqual([
        'gate/verify',
        'repository',
        'cut/version',
        'cut/contents',
        'grant-order:ready',
        'ready/target'
      ])
      expect(released).toEqual([])
    })

    it('stops right before it tags when the agent failed since the gate', async () => {
      const { released, activities } = host()

      const run = await Effect.runPromise(
        releaseRun({
          input: {},
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          activities: { ...activities, deploy: targets([{}, {}, {}, empty]).deploy }
        })
      )

      expect(value(run.result)).toMatchObject({
        status: 'deploy_not_ready',
        reason: emptyReason,
        notesArtifactId: 'artifact-1'
      })
      expect(value(run.result)).not.toHaveProperty('tag')
      expect(run.steps.map(step => step.name).slice(-2)).toEqual(['deploy-target', 'ready#2/target'])
      expect(released).toEqual([])
      expect(run.childLaunches).toEqual([])
    })

    it('reads each target a promotion passes on its way, and none after', async () => {
      const { released, activities } = host()
      const order = ['dev', 'staging', 'production', 'later']

      const read = targets([
        { order },
        { order },
        {},
        { unusableSshAgents: [{ runner: 'stage', state: 'unreachable' }] }
      ])

      const run = await Effect.runPromise(
        releaseRun({ input: { deployPromote: true }, activities: { ...activities, deploy: read.deploy } })
      )

      expect(read.asked).toEqual(['production', 'production', 'dev', 'staging'])
      expect(value(run.result)).toMatchObject({
        status: 'deploy_not_ready',
        reason: expect.stringContaining('the SSH agent of Runner stage does not answer')
      })
      expect(released).toEqual([])
    })

    it("reads the targets the Deploy Loop's own Input Default has it promote through", async () => {
      const { released, activities } = host()
      const order = ['staging', 'production']

      const read = targets([
        { order, promotes: true },
        { order, promotes: true },
        { unusableSshAgents: [{ runner: 'stage', state: 'empty' }] }
      ])

      const run = await Effect.runPromise(releaseRun({ input: {}, activities: { ...activities, deploy: read.deploy } }))

      expect(read.asked).toEqual(['production', 'production', 'staging'])
      expect(value(run.result)).toMatchObject({
        status: 'deploy_not_ready',
        reason: expect.stringContaining('the SSH agent of Runner stage holds no keys')
      })
      expect(released).toEqual([])
    })

    it('reads only its target when `deployPromote: false` wins over that Input Default', async () => {
      const { released, activities } = host()
      const read = targets([{ order: ['staging', 'production'], promotes: true }])

      const run = await Effect.runPromise(
        releaseRun({
          input: { deployPromote: false },
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          activities: { ...activities, deploy: read.deploy }
        })
      )

      expect(value(run.result)).toMatchObject({ status: 'deployed' })
      expect(read.asked).toEqual(['production', 'production', 'production', 'production'])
      expect(released).toHaveLength(1)
    })

    it('drafts the notes all the same with `stopAfter: notes`, which tags nothing', async () => {
      const { activities } = host()
      const read = targets([empty])

      const run = await Effect.runPromise(
        releaseRun({
          input: { stopAfter: 'notes' },
          outputs: { 'notes/draft': drafted },
          activities: { ...activities, deploy: read.deploy }
        })
      )

      expect(value(run.result)).toMatchObject({ status: 'drafted' })
      expect(read.asked).toEqual([])
    })

    it('releases all the same with `deploy: false`, which needs no agent', async () => {
      const { released, activities } = host()
      const read = targets([empty])

      const run = await Effect.runPromise(
        releaseRun({
          input: { deploy: false },
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          activities: { ...activities, deploy: read.deploy }
        })
      )

      expect(value(run.result)).toMatchObject({ status: 'published' })
      expect(read.asked).toEqual([])
      expect(released).toHaveLength(1)
    })
  })

  it('grants its Deploy Child Run running the deploy command, as it does through every Loop that calls it', () => {
    const callers = Object.values(loops).filter(loop => loop.calls?.().includes(release))

    expect(callers.length).toBeGreaterThan(0)

    for (const loop of [release, ...callers]) expect(capabilitiesOf(loop), loop.id).toContain('run_command')
  })

  it('deploys to the Deploy Target it names', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* releaseRun({
          input: { deployTarget: 'staging', deployEvent: 'shipped', deployTimeoutMinutes: 5 },
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          activities: host().activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed' })
        expect(run.childLaunches[0]?.input).toEqual({
          tag: 'v1.4.0',
          target: 'staging',
          previous: 'v1.3.2',
          deployEvent: 'shipped',
          deployTimeoutMinutes: 5
        })
      })
    ))

  it("promotes along the repository's Deploy Targets up to `deployTarget` with `deployPromote`, holding that one", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const resources: string[] = []

        const run = yield* releaseRun({
          input: { deployTarget: 'staging', deployPromote: true },
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          activities: host().activities,
          claimed: request =>
            Effect.sync(() => {
              resources.push(request.resource)

              return undefined
            })
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed' })
        expect(run.childLaunches[0]?.input).toEqual({
          tag: 'v1.4.0',
          target: 'staging',
          promote: true,
          previous: 'v1.3.2'
        })
        expect(resources).toContain('deploy:staging')
      })
    ))

  it('passes `deployPromote: false` on, so a Team default for Deploy does not promote this Release', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* releaseRun({
          input: { deployTarget: 'production', deployPromote: false },
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          activities: host().activities
        })

        expect(run.childLaunches[0]?.input).toMatchObject({ target: 'production', promote: false })
      })
    ))

  it('holds the deploy target before tagging, so a second Release waits its turn to deploy', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* releaseRun({
          input: { deployTarget: 'production' },
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          activities: host().activities
        })

        const names = run.steps.map(step => step.name)

        expect(names.indexOf('deploy-target')).toBeLessThan(names.indexOf('publish/tag'))
        expect(run.steps.find(step => step.name === 'deploy-target')?.kind).toBe('claim')
        expect(release.capabilities).toContain('claim')
      })
    ))

  it("holds the repository's release claim from cutting its version until its tag is published", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const claims: { readonly step: string; readonly resource: string; readonly action: string }[] = []

        const run = yield* releaseRun({
          input: {},
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          claimed: ({ step, resource, action }) => Effect.sync(() => void claims.push({ step, resource, action })),
          activities: host().activities
        })

        const names = run.steps.map(step => step.name)

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0' })
        expect(claims.slice(0, 3)).toEqual([
          { step: 'repository', resource: 'release:repo-1', action: 'claim' },
          { step: 'deploy-target', resource: 'deploy:production', action: 'claim' },
          { step: 'repository:let-go', resource: 'release:repo-1', action: 'let_go' }
        ])
        expect(names.indexOf('repository')).toBeLessThan(names.indexOf('cut/version'))
        expect(names.indexOf('publish/tag')).toBeLessThan(names.indexOf('repository:let-go'))
        expect(names.indexOf('repository:let-go')).toBeLessThan(names.indexOf('deploy/deploy'))
      })
    ))

  it('records the previous version as the Release, starting no agent, when nothing has merged since it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, recorded, activities } = host()

        // v1.3.2 is on the gated commit itself, as when a person tagged the Task's merge commit by hand.
        const run = yield* releaseRun({
          input: {},
          versions: { 'cut/version': { ...tags, previous: { tag: 'v1.3.2', version: '1.3.2', revision: 'gated-1' } } },
          comparisons: { 'cut/contents': ahead() },
          verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          activities
        })

        expect(value(run.result)).toEqual({
          releaseWhen: releaseContext.releaseTrigger,
          status: 'already_released',
          reason:
            'Nothing has merged since v1.3.2, which already holds gated-1; v1.3.2 is recorded as the Release, and nothing was published or deployed',
          tag: 'v1.3.2',
          revision: 'gated-1',
          changeRequests: []
        })
        expect(recorded).toEqual([
          {
            tag: 'v1.3.2',
            revision: 'gated-1',
            title: 'v1.3.2',
            notes: 'v1.3.2 was tagged outside this Release, at gated-1.'
          }
        ])
        expect(run.agentLaunches).toEqual([])
        expect(run.questions).toEqual([])
        expect(run.childLaunches).toEqual([])
        expect(released).toEqual([])
      })
    ))

  it('tags what it is given, and still reads what the release holds from the repository', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()
        const bumped: (readonly ReleaseChange[])[] = []

        const run = yield* releaseRun(
          {
            input: { tag: '0.11.0', bumpPolicy: 'counting' },
            outputs: { 'notes/draft': drafted },
            verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
            answers: { 'approve/ask': 'release' },
            children: { 'deploy/deploy': deployed('0.11.0') },
            activities
          },
          releaseWith({
            bumpPolicy: bumpPolicyLayer({
              name: 'counting',
              bump: changes => Effect.sync(() => (bumped.push(changes), 'major' as const))
            })
          })
        )

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: '0.11.0', changeRequests: [feature, bug] })
        expect(released.map(entry => [entry.tag, entry.previousTag])).toEqual([['0.11.0', 'v1.3.2']])
        expect(run.compareLaunches).toEqual([{ step: 'cut/contents', base: 'v1.3.2', head: 'gated-1' }])
        expect(stored[0]?.data).toMatchObject({ tag: '0.11.0', changeRequests: [feature, bug] })
        // A given tag needs no bump.
        expect(bumped).toEqual([])
      })
    ))

  it.each([
    ['that deploy to one target', [{}, {}]],
    ['that deploy to different targets', [{ deployTarget: 'eu' }, { deployTarget: 'us' }]],
    ['that do not deploy', [{ deploy: false }, { deploy: false }]]
  ] as const)('cuts different tags for two Releases of one repository started together %s', async (_, inputs) => {
    // The repository's tags, which each Release's tag joins once it is published.
    const published: string[] = ['v1.3.2']
    const holders = new Map<string, string>()
    const waiting = new Map<string, Deferred.Deferred<void>[]>()
    // The first Release reads the tags only once the second asks to cut too, so unclaimed they would read the same tags.
    const secondAsks = Deferred.makeUnsafe<void>()
    let reads = 0

    const handOn = (resource: string) =>
      Effect.gen(function* () {
        const next = waiting.get(resource)?.shift()

        holders.delete(resource)

        if (next !== undefined) yield* Deferred.succeed(next, undefined)
      })

    // The Run's end lets go of what it still holds.
    const ended = (run: string) =>
      Effect.suspend(() =>
        Effect.forEach(
          [...holders].filter(([, holder]) => holder === run),
          ([resource]) => handOn(resource)
        )
      )

    const queue = (run: string) => (request: { readonly resource: string; readonly action: string }) =>
      Effect.gen(function* () {
        if (request.action === 'let_go') {
          yield* handOn(request.resource)

          return undefined
        }

        if (run === 'run-1' && request.resource.startsWith('release:')) yield* Deferred.succeed(secondAsks, undefined)

        const holder = holders.get(request.resource)

        if (holder !== undefined && holder !== run) {
          const granted = yield* Deferred.make<void>()

          waiting.set(request.resource, [...(waiting.get(request.resource) ?? []), granted])
          yield* Deferred.await(granted)
        }

        holders.set(request.resource, run)

        return { status: 'granted' as const, resource: request.resource }
      })

    const latest = () => published.at(-1) ?? 'v1.3.2'

    const fromTags = versionSchemeLayer({
      name: 'published',
      versions: request =>
        Effect.gen(function* () {
          const previous = latest()

          if (reads++ === 0) yield* Deferred.await(secondAsks)
          else yield* Deferred.succeed(secondAsks, undefined)
          const [major = 0, minor = 0] = previous.slice(1).split('.').map(Number)

          return {
            revision: request.revision,
            previous: { tag: previous, version: previous.slice(1), revision: `${previous}-commit` },
            next: { major: `v${major + 1}.0.0`, minor: `v${major}.${minor + 1}.0`, patch: `v${major}.${minor}.1` }
          }
        })
    })

    const releases = inputs.map((input, index) => {
      const forge = host()

      return releaseRun(
        {
          input: { ...input, scheme: 'published' },
          fullAuto: true,
          outputs: { 'notes/draft': drafted },
          verifications: { 'gate/verify': { ...failing, revision: `gated-${index}`, passed: true, checks: [] } },
          children: { 'deploy/deploy': deployed(`v1.${index + 4}.0`) },
          claimed: queue(`run-${index}`),
          activities: {
            ...forge.activities,
            release: {
              run: request =>
                Effect.flatMap(forge.activities.release.run(request), result =>
                  Effect.sync(() => (published.push(request.tag), result))
                )
            }
          }
        },
        releaseWith({ versionScheme: fromTags })
      ).pipe(Effect.ensuring(ended(`run-${index}`)))
    })

    const runs = await Effect.runPromise(Effect.all(releases, { concurrency: 'unbounded' }))
    const cut = runs.map(run => value(run.result).tag)

    expect(new Set(cut).size).toBe(2)
    expect(published).toEqual(['v1.3.2', 'v1.4.0', 'v1.5.0'])
  })

  it('takes over the release claim a Release kept when it failed, asking nobody', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const holder = { runId: 'run-0', loopId: 'release', status: 'failed', sameLoop: true } as const

        const run = yield* releaseRun({
          input: {},
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          claims: {
            repository: { status: 'kept', resource: 'release:repo-1', holder },
            'repository-take-over': { status: 'granted', resource: 'release:repo-1', takenOverFrom: holder }
          },
          activities: host().activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0' })
        expect(run.steps.map(step => step.name)).toContain('repository-take-over')
        expect(run.steps.map(step => step.name)).not.toContain('repository-offer')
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

        const run = yield* releaseRun({
          input: {},
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          claims: {
            'deploy-target': { status: 'kept', resource: 'deploy:deploy', holder },
            'deploy-target-take-over': { status: 'granted', resource: 'deploy:deploy', takenOverFrom: holder }
          },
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
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' }
        }

        const ran = yield* releaseRun({ ...script, activities: first.activities })
        const resumed = host()
        const replayed = yield* releaseRun({ ...script, activities: resumed.activities, journal: ran.journal })

        expect(first.released).toHaveLength(1)
        expect(resumed.released).toEqual([])
        expect(replayed.result).toEqual(ran.result)
      })
    ))
  describe('when Release runs', () => {
    const unplannedScope = {
      kind: 'milestone' as const,
      missionId: 'project-1',
      missionName: 'Release flows',
      milestoneId: 'milestone-1',
      milestoneName: 'First',
      tasks: [
        { id: 'task-1', key: 'KIT-1', title: 'Faster order totals', outcome: 'feature' },
        { id: 'task-2', key: 'KIT-2', title: 'Fix refund rounding', outcome: 'bug' }
      ]
    }

    const scope = { ...unplannedScope, plannedVersion: '0.11.0' }

    const shippedIds = {
      kind: 'milestone' as const,
      missionId: 'project-1',
      milestoneId: 'milestone-1',
      taskIds: ['task-1', 'task-2']
    }

    const milestoneWhen = { trigger: 'milestone', layer: 'mission' } as const
    const candidate = { closesMission: false, releaseScope: scope }
    const gatedAt = { 'gate/verify': { ...failing, revision: 'b43c6d97', passed: true, checks: [] } }

    /** The tags of a repository tagged without a prefix, as Kitman's own: 0.10.3 released before the revision. */
    const plain: TagVersions = {
      revision: 'b43c6d97',
      previous: { tag: '0.10.3', version: '0.10.3', revision: 'tagged-1' },
      next: { major: '1.0.0', minor: '0.11.0', patch: '0.10.4' }
    }

    /** Release in a repository tagged without a prefix. */
    const plainRun = (script: TestLoopScript, loop = release) =>
      releaseRun({ ...script, versions: { 'cut/version': plain, ...script.versions } }, loop)

    /** The tags at b43c6d97, whose highest 0.11.0 release candidate is rc.`highest`. */
    const candidates = (highest?: number): TagVersions => ({
      ...plain,
      series: [{ series: '0.11.0-rc.', ...(highest === undefined ? undefined : { highest }) }]
    })

    it('cuts the candidate it picks under the deploy claim, drafts the notes from its Tasks, and records what triggered it by id', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, stored, activities } = host()

          const run = yield* plainRun({
            context: { releaseTrigger: milestoneWhen },
            input: candidate,
            outputs: { 'notes/draft': drafted },
            verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
            answers: { 'approve/ask': 'release' },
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

          const prompt = run.agentLaunches.find(launch => launch.step === 'notes/draft')?.prompt ?? ''

          expect(prompt).toContain('Milestone First of Release flows')
          expect(prompt).toContain('KIT-1 Faster order totals')
          expect(prompt).toContain('KIT-2 Fix refund rounding')
          expect(run.questions[0]?.prompt).toContain('Release 0.11.0-rc.1 with these notes?')
          expect(run.versionsLaunches[0]).toEqual({
            step: 'cut/version',
            revision: 'gated-1',
            series: ['0.11.0-rc.', 'v0.11.0-rc.']
          })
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

          const run = yield* releaseRun({
            context: { releaseTrigger: milestoneWhen },
            input: candidate,
            outputs: { 'notes/draft': { title: 'Release 0.11.0-rc.3', notes: '0.11.0-rc.3 notes' } },
            verifications: gatedAt,
            versions: { 'cut/version': candidates(2) },
            answers: { 'approve/ask': 'release' },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: '0.11.0-rc.3', revision: 'b43c6d97' })
          expect(released).toEqual([
            {
              tag: '0.11.0-rc.3',
              revision: 'b43c6d97',
              title: 'Release 0.11.0-rc.3',
              notes: '0.11.0-rc.3 notes',
              previousTag: '0.10.3'
            }
          ])
          expect(stored.filter(entry => entry.kind === 'release_notes').at(-1)?.data).toEqual(
            expect.objectContaining({ tag: '0.11.0-rc.3' })
          )

          const prompt = run.agentLaunches.find(launch => launch.step === 'notes/draft')?.prompt ?? ''

          expect(run.steps.map(step => step.name)).not.toContain('publish#2/tag')
          expect(prompt).toContain('Write the release notes for 0.11.0-rc.3.')
        })
      ))

    it('cuts its own candidate even when another tag already contains the revision', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = taggedAt(new Map([['0.11.0-rc.2', 'b43c6d97']]))

          const run = yield* releaseRun({
            context: { releaseTrigger: milestoneWhen },
            input: candidate,
            outputs: { 'notes/draft': drafted },
            verifications: gatedAt,
            versions: { 'cut/version': candidates(2) },
            // Nothing merged since 0.10.3 is still released, so the Milestone's Tasks are published.
            comparisons: { 'cut/contents': ahead() },
            answers: { 'approve/ask': 'release' },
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

          const draft = { ...drafted, title: 'Release 0.11.0-rc.3', notes: '0.11.0-rc.3 notes' }

          const run = yield* releaseRun({
            context: { releaseTrigger: milestoneWhen },
            input: candidate,
            outputs: { 'notes/draft': draft },
            verifications: gatedAt,
            // The Runner reads each tag the forge found taken.
            versions: {
              'cut/version': candidates(2),
              'version:tag:2': candidates(3),
              'version:tag:3': candidates(4)
            },
            answers: { 'approve/ask': 'release' },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: '0.11.0-rc.5', revision: 'b43c6d97' })
          expect(released).toEqual([
            {
              tag: '0.11.0-rc.5',
              revision: 'b43c6d97',
              title: 'Release 0.11.0-rc.5',
              notes: '0.11.0-rc.5 notes',
              previousTag: '0.10.3'
            }
          ])
          expect(stored.filter(entry => entry.kind === 'release_notes').at(-1)?.data).toEqual(
            expect.objectContaining({ tag: '0.11.0-rc.5' })
          )
        })
      ))

    it('takes no tag from the releaser', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()

          const run = yield* plainRun({
            context: { releaseTrigger: milestoneWhen },
            input: candidate,
            outputs: { 'notes/draft': { ...drafted, tag: 'v1.4.0' } },
            verifications: gatedAt,
            answers: { 'approve/ask': 'release' },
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

          const run = yield* plainRun({
            context: { releaseTrigger: milestoneWhen },
            input: { closesMission: true, releaseScope: scope },
            outputs: { 'notes/draft': drafted },
            verifications: gatedAt,
            answers: { 'approve/ask': 'release' },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: '0.11.0', revision: 'b43c6d97' })
          expect(released.map(entry => [entry.tag, entry.revision])).toEqual([['0.11.0', 'b43c6d97']])

          expect(run.compareLaunches).toEqual([{ step: 'cut/contents', base: '0.10.3', head: 'b43c6d97' }])
        })
      ))

    it('releases the next patch when a revert reopened a Project whose version it released, and keeps the version otherwise', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const laterPatch = { 'cut/version': { ...plain, series: [{ series: '0.11.', highest: 0 }] } }
          const closing = { closesMission: true, releaseScope: { ...scope, kind: 'mission' as const } }

          const reopened = yield* plainRun({
            context: { releaseTrigger: milestoneWhen },
            input: { ...closing, reopened: true },
            outputs: { 'notes/draft': drafted },
            verifications: gatedAt,
            versions: laterPatch,
            answers: { 'approve/ask': 'release' },
            activities: host().activities
          })

          expect(value(reopened.result)).toMatchObject({ tag: '0.11.1' })

          const ordinary = yield* plainRun({
            context: { releaseTrigger: milestoneWhen },
            input: closing,
            outputs: { 'notes/draft': drafted },
            verifications: gatedAt,
            answers: { 'approve/ask': 'release' },
            activities: host().activities
          })

          expect(value(ordinary.result)).toMatchObject({ tag: '0.11.0' })
        })
      ))

    it('fails without moving a Project’s version that is already tagged at another revision', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = taggedAt(new Map([['0.11.0', 'f5efec2c']]))

          const run = yield* plainRun({
            context: { releaseTrigger: { trigger: 'mission', layer: 'mission' } as const },
            input: { closesMission: true, releaseScope: { ...scope, kind: 'mission' as const } },
            outputs: { 'notes/draft': drafted },
            verifications: gatedAt,
            versions: { 'version:tag:2': plain },
            answers: { 'approve/ask': 'release' },
            activities
          })

          // A tag collision it cannot give way from ends the Release as version_taken, an end its outline shows.
          expect(value(run.result)).toMatchObject({ status: 'version_taken', tag: '0.11.0' })
          expect(value(run.result).reason).toContain('TAG_ELSEWHERE')
          expect(run.steps.map(step => step.name)).not.toContain('publish#2/tag')
          expect(released).toEqual([])
        })
      ))

    it('records the tag as its Release, deploying nothing, when a merge’s tag was already released at the revision outside it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, recorded, activities } = taggedAt(new Map([['v1.4.0', 'gated-1']]), new Set(['v1.4.0']))

          const run = yield* releaseRun({
            input: {},
            outputs: { 'notes/draft': drafted },
            verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
            answers: { 'approve/ask': 'release' },
            activities
          })

          expect(value(run.result)).toMatchObject({
            status: 'already_released',
            tag: 'v1.4.0',
            revision: 'gated-1',
            notesArtifactId: 'artifact-1',
            changeRequests: [feature, bug]
          })
          expect(released).toEqual([])
          expect(recorded).toEqual([
            expect.objectContaining({ tag: 'v1.4.0', revision: 'gated-1', previousTag: 'v1.3.2' })
          ])
          expect(run.childLaunches).toEqual([])
        })
      ))

    it('starts on release.due as scheduled, and on an approved, green ChangeRequest no Run works only in a Team that opts in', () => {
      const due = {
        closesMission: 'closesMission',
        reopened: 'reopened',
        releaseScope: 'releaseScope',
        repoBindingId: 'repoBindingId',
        branch: 'branch'
      }

      // One release.due matches one of them, by whether it closes its Mission.
      expect(release.when).toEqual([
        {
          name: 'milestone',
          event: 'release.due',
          // One release.due for all of a Project's repositories starts release-set instead.
          filter: { closesMission: false, releaseSet: [false, null] },
          input: due,
          description: expect.stringContaining('does not close its Mission')
        },
        {
          name: 'mission',
          event: 'release.due',
          filter: { closesMission: true, releaseSet: [false, null] },
          input: due,
          description: expect.stringContaining('Mission once its Tasks are done')
        },
        {
          name: 'drain',
          event: 'release.due',
          filter: { drain: true },
          input: { repoBindingId: 'repoBindingId' },
          description: expect.stringContaining('merges that waited')
        },
        {
          event: 'change_request.ready',
          filter: { busy: false },
          // The ChangeRequest's own repository, over its Task's or its Team's.
          input: {
            branch: 'sourceBranch',
            land: 'targetBranch',
            repoBindingId: 'repoBindingId',
            taskId: 'taskId',
            readyHead: 'head'
          },
          optIn: true,
          description: expect.stringContaining('only when it releases on merge')
        }
      ])
    })

    it('cuts the next version from tags for a Project hidden from its readers, not one the drafting agent proposes', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()
          const releaseWhen = { trigger: 'mission', layer: 'team' } as const
          const hidden = { kind: 'mission' as const, missionId: 'project-1', tasks: scope.tasks.slice(0, 1) }

          const run = yield* plainRun({
            context: { releaseTrigger: releaseWhen },
            input: { closesMission: true, releaseScope: hidden },
            outputs: { 'notes/draft': drafted },
            verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
            answers: { 'approve/ask': 'release' },
            activities
          })

          // With no name to read, `auto` reads semver from the tags: a feature makes it the next minor.
          expect(run.versionsLaunches).toEqual([{ step: 'cut/version', revision: 'gated-1' }])

          expect(value(run.result)).toMatchObject({
            status: 'deployed',
            tag: '0.11.0',
            releaseWhen,
            shipped: { kind: 'mission', missionId: 'project-1', taskIds: ['task-1'] }
          })
          expect(released.map(entry => entry.tag)).toEqual(['0.11.0'])

          const prompt = run.agentLaunches.find(launch => launch.step === 'notes/draft')?.prompt ?? ''

          expect(prompt).toContain('Kitman reads the version and the ChangeRequests from the repository itself')
          expect(prompt).toContain('This release ships its Mission')
        })
      ))

    it('falls through to semver from tags when the mission-version scheme reads no planned version of a hidden Project', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()
          const releaseWhen = { trigger: 'milestone', layer: 'mission' } as const
          const hidden = { kind: 'milestone' as const, missionId: 'project-1', milestoneId: 'milestone-1', tasks: [] }

          const run = yield* plainRun({
            context: { releaseTrigger: releaseWhen },
            input: { closesMission: false, releaseScope: hidden, scheme: 'mission-version' },
            outputs: { 'notes/draft': drafted },
            verifications: gatedAt,
            answers: { 'approve/ask': 'release' },
            activities
          })

          // The feature that merged since 0.10.3 makes it the next minor.
          expect(value(run.result)).toMatchObject({
            status: 'deployed',
            tag: '0.11.0',
            shipped: { kind: 'milestone', missionId: 'project-1', milestoneId: 'milestone-1', taskIds: [] }
          })
          expect(run.versionsLaunches).toEqual([{ step: 'cut/version', revision: 'b43c6d97' }])
          expect(released.map(entry => entry.tag)).toEqual(['0.11.0'])
        })
      ))

    it('refuses an Input naming project-name, naming mission-version', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* plainRun({
            context: { releaseTrigger: milestoneWhen },
            input: { releaseScope: scope, scheme: 'project-name' },
            activities: host().activities
          })

          expect(Exit.isSuccess(run.result)).toBe(false)
          expect(String(Exit.isFailure(run.result) ? run.result.cause : '')).toContain(
            'The project-name Version Scheme is gone: name mission-version'
          )
        })
      ))

    it('takes no version from a Project named by one under semver-tags', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()

          const run = yield* plainRun({
            context: { releaseTrigger: { trigger: 'mission', layer: 'mission' } as const },
            input: {
              closesMission: true,
              releaseScope: { ...scope, kind: 'mission' as const, plannedVersion: '0.20.0' },
              scheme: 'semver-tags'
            },
            outputs: { 'notes/draft': drafted },
            verifications: gatedAt,
            answers: { 'approve/ask': 'release' },
            activities
          })

          // A feature among its Tasks makes it the next minor of 0.10.3, not the 0.20.0 it plans.
          expect(run.versionsLaunches).toEqual([{ step: 'cut/version', revision: 'b43c6d97' }])
          expect(released.map(entry => entry.tag)).toEqual(['0.11.0'])
        })
      ))

    it('uses the Project’s planned version when it has one, and semver from tags otherwise, even when its name holds one', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const releaseWhen = { trigger: 'mission', layer: 'mission' } as const
          const named = { ...scope, kind: 'mission' as const, plannedVersion: '0.14.0' }
          const unnamed = { ...unplannedScope, kind: 'mission' as const, missionName: 'Release 0.14.0' }

          const releasing = (releaseScope: typeof unnamed, tag: string) =>
            plainRun({
              context: { releaseTrigger: releaseWhen },
              input: { releaseScope },
              outputs: { 'notes/draft': drafted },
              verifications: gatedAt,
              answers: { 'approve/ask': 'release' },
              children: { 'deploy/deploy': deployed(tag) },
              activities: host().activities
            })

          expect(value((yield* releasing(named, '0.14.0')).result)).toMatchObject({ status: 'deployed', tag: '0.14.0' })
          expect(value((yield* releasing(unnamed, '0.11.0')).result)).toMatchObject({
            status: 'deployed',
            tag: '0.11.0'
          })
        })
      ))

    it('releases a Milestone whose Project has no planned version even at a revision another tag contains', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = taggedAt(new Map([['0.10.3', 'b43c6d97']]))
          const unnamed = unplannedScope

          const run = yield* plainRun({
            context: { releaseTrigger: milestoneWhen },
            input: { releaseScope: unnamed },
            outputs: { 'notes/draft': drafted },
            verifications: gatedAt,
            comparisons: { 'cut/contents': ahead() },
            answers: { 'approve/ask': 'release' },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: '0.11.0', revision: 'b43c6d97' })
          expect(released.map(entry => entry.tag)).toEqual(['0.11.0'])
        })
      ))

    it('gives way to the next tag its Version Scheme reads when the forge finds a beta candidate taken', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = taggedAt(new Map([['0.11.0-beta.1', 'daa374dc']]))

          const beta = (highest?: number): TagVersions => ({
            ...plain,
            series: [{ series: '0.11.0-beta.', ...(highest === undefined ? undefined : { highest }) }]
          })

          const run = yield* plainRun({
            input: { ...candidate, prerelease: 'beta' },
            outputs: { 'notes/draft': drafted },
            verifications: gatedAt,
            versions: { 'cut/version': beta(), 'version:tag:2': beta(1) },
            answers: { 'approve/ask': 'release' },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: '0.11.0-beta.2' })
          expect(released.map(entry => entry.tag)).toEqual(['0.11.0-beta.2'])
        })
      ))

    it('stops as version_taken when the forge finds a merge’s version tagged elsewhere and the scheme reads it taken', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = taggedAt(new Map([['v1.4.0', 'daa374dc']]))

          const run = yield* releaseRun({
            input: {},
            outputs: { 'notes/draft': drafted },
            verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
            versions: {
              'version:tag:2': { ...tags, next: { major: 'v2.0.0', patch: 'v1.3.3' }, taken: { minor: 'v1.4.0' } }
            },
            answers: { 'approve/ask': 'release' },
            activities
          })

          expect(value(run.result)).toMatchObject({
            status: 'version_taken',
            reason:
              'A minor release would be v1.4.0, which is tagged where gated-1 does not reach it. Give `tag`, or a `bump` whose tag is free: major gives v2.0.0, patch gives v1.3.3.',
            tag: 'v1.4.0'
          })
          expect(released).toEqual([])
        })
      ))

    /** v1.4.0 was tagged at an ancestor of gated-1 holding the feature, and v1.5.0 on another branch. */
    const afterTaken: TagVersions = {
      ...tags,
      previous: { tag: 'v1.4.0', version: '1.4.0', revision: 'daa374dc' },
      next: { major: 'v2.0.0', patch: 'v1.4.1' },
      taken: { minor: 'v1.5.0' }
    }

    const recutRun = (answers: NonNullable<TestLoopScript['answers']>) =>
      Effect.gen(function* () {
        const forge = taggedAt(
          new Map([
            ['v1.4.0', 'daa374dc'],
            ['v1.5.0', 'elsewhere']
          ])
        )

        const run = yield* releaseRun({
          input: {},
          outputs: {
            'notes/draft': drafted,
            'notes#2/draft': { title: 'Release v1.4.1', notes: '- Fix refund rounding (!42)' }
          },
          verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
          // v1.4.0 already holds the feature, so only the bug is left to release.
          versions: { 'version:tag:2': afterTaken, 'cut#2/version': afterTaken },
          comparisons: { 'cut#2/contents': ahead(bug) },
          answers,
          activities: forge.activities
        })

        return { run, ...forge }
      })

    it('cuts, drafts and asks again by the Bump Policy over what is left when a tag cut at an ancestor changes what the tag holds', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, released, stored } = yield* recutRun({
            'approve/ask': 'release',
            'approve#2/ask': 'release'
          })

          const output = value(run.result)

          expect(output).toMatchObject({ status: 'deployed', tag: 'v1.4.1', changeRequests: [bug] })
          expect(released).toEqual([
            expect.objectContaining({ tag: 'v1.4.1', notes: '- Fix refund rounding (!42)', previousTag: 'v1.4.0' })
          ])

          const names = run.steps.map(step => step.name)

          expect(names.indexOf('approve#2/ask')).toBeGreaterThan(names.indexOf('notes#2/draft'))
          expect(names.indexOf('approve#2/ask')).toBeLessThan(names.indexOf('publish#2/tag'))
          expect(output.notesArtifactId).toBe(
            `artifact-${stored.findLastIndex(entry => entry.kind === 'release_notes') + 1}`
          )
          expect(stored.findLast(entry => entry.kind === 'release_notes')).toEqual({
            kind: 'release_notes',
            title: 'Release v1.4.1',
            text: '- Fix refund rounding (!42)',
            data: { tag: 'v1.4.1', previousTag: 'v1.4.0', changeRequests: [bug] }
          })
          expect(run.agentLaunches.map(launch => launch.step)).toEqual(['notes/draft', 'notes#2/draft'])
          expect(run.agentLaunches[1]?.prompt).toContain('These ChangeRequests merged since v1.4.0')
          expect(run.agentLaunches[1]?.prompt).toContain('read history up to gated-1, not HEAD')
          expect(run.childLaunches[0]?.input).toMatchObject({ tag: 'v1.4.1', previous: 'v1.4.0' })
        })
      ))

    it('publishes nothing more when the notes drafted again for a changed range are rejected', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, released } = yield* recutRun({
            'approve/ask': 'release',
            'approve#2/ask': 'reject',
            'approve#2/reject-why': JSON.stringify({ reason: 'Not this week' })
          })

          expect(value(run.result)).toMatchObject({
            status: 'rejected',
            reason: 'Not this week',
            tag: 'v1.4.1',
            revision: 'gated-1'
          })
          expect(released).toEqual([])
          expect(run.steps.map(step => step.name)).not.toContain('publish#2/tag')
        })
      ))

    it('records the tag it gave way to as its Release, publishing nothing, when that tag now holds the revision', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, recorded, activities } = taggedAt(new Map([['2026.11.0', 'later-1']]))

          const calverOn = versionSchemeLayer(
            calver({ today: Effect.succeed(DateTime.makeUnsafe('2026-11-20T00:00:00.000Z')) })
          )

          const beforeTaken: TagVersions = {
            revision: 'gated-1',
            previous: { tag: '2026.10.0', version: '2026.10.0', revision: 'tagged-1' },
            next: {},
            series: [{ series: '2026.11.' }]
          }

          // Another publisher tagged 2026.11.0 at a descendant of gated-1.
          const afterTaken: TagVersions = {
            ...beforeTaken,
            containedIn: { tag: '2026.11.0', version: '2026.11.0', revision: 'later-1' },
            series: [{ series: '2026.11.', highest: 0 }]
          }

          const run = yield* releaseRun(
            {
              input: { scheme: 'calver' },
              outputs: { 'notes/draft': drafted },
              verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
              versions: { 'cut/version': beforeTaken, 'version:tag:2': afterTaken, 'cut#2/version': afterTaken },
              answers: { 'approve/ask': 'release' },
              activities
            },
            releaseWith({ versionScheme: calverOn })
          )

          expect(value(run.result)).toMatchObject({
            status: 'already_released',
            tag: '2026.11.0',
            revision: 'later-1',
            changeRequests: []
          })
          expect(value(run.result).notesArtifactId).toBeUndefined()
          expect(released).toEqual([])
          expect(recorded).toEqual([expect.objectContaining({ tag: '2026.11.0', revision: 'later-1' })])
          expect(run.childLaunches).toEqual([])
          expect(run.steps.map(step => step.name)).not.toContain('publish#2/tag')
          expect(run.agentLaunches.map(launch => launch.step)).toEqual(['notes/draft'])
        })
      ))

    it('renames only the tag when the candidate it gives way to has the same previous version', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = taggedAt(new Map([['v1.4.0-rc.1', 'elsewhere']]))

          const candidates = (number: number): TagVersions => ({
            ...tags,
            next: { major: `v2.0.0-rc.${number}`, minor: `v1.4.0-rc.${number}`, patch: `v1.3.3-rc.${number}` }
          })

          const run = yield* releaseRun({
            input: { prerelease: 'rc' },
            outputs: {
              'notes/draft': { title: 'Release v1.4.0-rc.1', notes: '- Faster order totals in v1.4.0-rc.1 (!41)' }
            },
            verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
            versions: { 'cut/version': candidates(1), 'version:tag:2': candidates(2) },
            answers: { 'approve/ask': 'release' },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0-rc.2' })
          expect(released).toEqual([
            expect.objectContaining({
              tag: 'v1.4.0-rc.2',
              title: 'Release v1.4.0-rc.2',
              notes: '- Faster order totals in v1.4.0-rc.2 (!41)',
              previousTag: 'v1.3.2'
            })
          ])
          expect(run.agentLaunches.map(launch => launch.step)).toEqual(['notes/draft'])
        })
      ))

    it('records the tag a merge gives way to as its Release when another Run released it at the revision', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          // Another Run released v1.4.0-rc.2 at gated-1 after v1.4.0-rc.1 was tagged elsewhere.
          const { released, recorded, activities } = taggedAt(
            new Map([
              ['v1.4.0-rc.1', 'elsewhere'],
              ['v1.4.0-rc.2', 'gated-1']
            ]),
            new Set(['v1.4.0-rc.2'])
          )

          const candidates = (number: number): TagVersions => ({
            ...tags,
            next: { major: `v2.0.0-rc.${number}`, minor: `v1.4.0-rc.${number}`, patch: `v1.3.3-rc.${number}` }
          })

          const run = yield* releaseRun({
            input: { prerelease: 'rc' },
            outputs: { 'notes/draft': drafted },
            verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
            versions: { 'cut/version': candidates(1), 'version:tag:2': candidates(2) },
            answers: { 'approve/ask': 'release' },
            activities
          })

          expect(value(run.result)).toMatchObject({
            status: 'already_released',
            tag: 'v1.4.0-rc.2',
            revision: 'gated-1'
          })
          expect(released).toEqual([])
          expect(recorded).toEqual([expect.objectContaining({ tag: 'v1.4.0-rc.2', revision: 'gated-1' })])
          expect(run.childLaunches).toEqual([])
        })
      ))

    it('bumps by the Outcomes Kitman holds for the Tasks a Milestone ships, over what compare read', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const unnamed = unplannedScope
          const readAsBug = ahead(mergedChange(42, 'bug', 'KIT-2'))

          const releasing = (releaseScope: ReleaseScope, tag: string, contents = readAsBug) =>
            plainRun({
              context: { releaseTrigger: milestoneWhen },
              input: { releaseScope },
              outputs: { 'notes/draft': drafted },
              verifications: gatedAt,
              comparisons: { 'cut/contents': contents },
              answers: { 'approve/ask': 'release' },
              activities: host().activities
            })

          const faster = { id: 'task-1', key: 'KIT-1', title: 'Faster order totals' }
          const refund = { id: 'task-2', key: 'KIT-2', title: 'Fix refund rounding' }

          // KIT-1 is a feature no ChangeRequest compare found delivers; KIT-2 a feature it read as a bug.
          const unnamedFeature = {
            ...unnamed,
            tasks: [
              { ...faster, outcome: 'feature' },
              { ...refund, outcome: 'bug' }
            ]
          }

          const misreadFeature = { ...unnamed, tasks: [{ ...refund, outcome: 'feature', labels: [] }] }
          const fixes = { ...unnamed, tasks: [{ ...refund, outcome: 'bug' }] }

          // KIT-2's Task Type has no Outcome, which compare read as a feature.
          const noOutcome = { ...unnamed, tasks: [refund] }

          expect(value((yield* releasing(unnamedFeature, '0.11.0')).result)).toMatchObject({ tag: '0.11.0' })
          expect(value((yield* releasing(misreadFeature, '0.11.0')).result)).toMatchObject({ tag: '0.11.0' })
          expect(value((yield* releasing(fixes, '0.10.4')).result)).toMatchObject({ tag: '0.10.4' })
          expect(
            value((yield* releasing(noOutcome, '0.10.4', ahead(mergedChange(42, 'feature', 'KIT-2')))).result)
          ).toMatchObject({ tag: '0.10.4' })
        })
      ))

    it('releases nothing on a merge while its Mission releases per Milestone, and says when it will', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()
          const releaseWhen = { trigger: 'milestone', layer: 'mission' } as const

          const run = yield* releaseRun({
            context: { releaseTrigger: releaseWhen },
            input: { revision: 'merge-1' },
            activities
          })

          expect(value(run.result)).toEqual({
            status: 'not_due',
            reason: 'Release runs when a Milestone is done, as its Mission says; this Run did not override that',
            releaseWhen
          })
          expect(run.steps).toEqual([])
          expect(released).toEqual([])
        })
      ))

    it('releases on a merge of a Task in no Project under a milestone trigger, keeping the trigger and saying why', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()

          const releaseWhen = {
            trigger: 'milestone',
            layer: 'workspace',
            fallback: { trigger: 'merge', reason: 'no_mission' }
          } as const

          const run = yield* releaseRun({
            context: { releaseTrigger: releaseWhen },
            input: { revision: 'merge-1' },
            outputs: { 'notes/draft': drafted },
            verifications: { 'gate/verify': { ...failing, revision: 'merge-1', passed: true, checks: [] } },
            answers: { 'approve/ask': 'release' },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', releaseWhen })
          expect(released.map(entry => entry.tag)).toEqual(['v1.4.0'])
        })
      ))

    it('releases what a person, a Schedule or another Loop starts under a manual trigger', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()
          const releaseWhen = { trigger: 'manual', layer: 'team' } as const

          const run = yield* releaseRun({
            context: { releaseTrigger: releaseWhen },
            input: { revision: 'merge-1' },
            outputs: { 'notes/draft': drafted },
            verifications: { 'gate/verify': { ...failing, revision: 'merge-1', passed: true, checks: [] } },
            answers: { 'approve/ask': 'release' },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', releaseWhen })
          expect(released.map(entry => entry.tag)).toEqual(['v1.4.0'])
        })
      ))

    it('releases the merges that waited under a drain trigger, and nothing a ready ChangeRequest starts', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()
          const releaseWhen = { trigger: 'drain', layer: 'team' } as const

          const ready = yield* testLoop(release, {
            context: { releaseTrigger: releaseWhen },
            input: { branch: 'feature/x', land: 'main', taskId: 'task-1', readyHead: 'h1' },
            activities
          })

          expect(value(ready.result)).toEqual({
            status: 'not_due',
            reason:
              'Release runs once for the merges that wait, when no Run is landing work any more, as its Team says; a ready ChangeRequest does not',
            releaseWhen
          })
          expect(released).toEqual([])

          const drained = yield* releaseRun({
            context: { releaseTrigger: releaseWhen },
            input: { repoBindingId: 'repo-1' },
            outputs: { 'notes/draft': drafted },
            verifications: { 'gate/verify': { ...failing, revision: 'merge-1', passed: true, checks: [] } },
            answers: { 'approve/ask': 'release' },
            activities
          })

          expect(value(drained.result)).toMatchObject({ status: 'deployed', releaseWhen })
          expect(released.map(entry => entry.tag)).toEqual(['v1.4.0'])
        })
      ))

    it('releases nothing a ready ChangeRequest starts under a manual trigger', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()
          const releaseWhen = { trigger: 'manual', layer: 'workspace' } as const

          const run = yield* testLoop(release, {
            context: { releaseTrigger: releaseWhen },
            input: { branch: 'feature/x', land: 'main', taskId: 'task-1', readyHead: 'h1' },
            activities
          })

          expect(value(run.result)).toEqual({
            status: 'not_due',
            reason:
              'Release runs only when a person, a Schedule or a Loop starts it, as the Workspace says; a ready ChangeRequest does not',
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

          const run = yield* releaseRun({
            context: { releaseTrigger: releaseWhen },
            input: { revision: 'merge-1', releaseTrigger: 'merge' },
            outputs: { 'notes/draft': drafted },
            verifications: { 'gate/verify': { ...failing, revision: 'merge-1', passed: true, checks: [] } },
            answers: { 'approve/ask': 'release' },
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
          const deliversTo = { target: 'epic_branch', layer: 'mission' } as const

          const run = yield* releaseRun({ input: { revision: 'merge-1', deliversTo, epic }, activities })

          expect(value(run.result)).toEqual({
            releaseWhen: releaseContext.releaseTrigger,
            status: 'not_due',
            reason:
              'Its Task lands on feature/KIT-1, as its Mission says; Release runs once epic KIT-1 merges into master',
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
          const deliversTo = { target: 'epic_branch', layer: 'mission' } as const

          const run = yield* releaseRun({
            input: { revision: 'merge-1', deliversTo, epic: { ...epic, done: true } },
            outputs: { 'notes/draft': drafted },
            verifications: { 'gate/verify': { ...failing, revision: 'merge-1', passed: true, checks: [] } },
            answers: { 'approve/ask': 'release' },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', deliversTo })
          expect(released.map(entry => entry.tag)).toEqual(['v1.4.0'])
        })
      ))
  })

  describe('versions', () => {
    const gated = { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } }

    const deploying = (tag: string) => ({
      outputs: { 'notes/draft': drafted },
      verifications: gated,
      answers: { 'approve/ask': 'release' },
      children: { 'deploy/deploy': deployed(tag) }
    })

    it('reaches versions only through the Version Scheme and Bump Policy, which a Kit replaces with Layers of its own', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()
          const asked: { readonly step: string; readonly revision: string }[] = []
          const bumped: (readonly ReleaseChange[])[] = []

          const ownScheme = versionSchemeLayer({
            name: 'build-number',
            versions: request =>
              Effect.sync(() => {
                asked.push({ step: request.step, revision: request.revision })

                return {
                  revision: request.revision,
                  previous: { tag: 'build-41', version: '41', revision: 'tagged-41' },
                  next: { major: 'build-100', minor: 'build-50', patch: 'build-42' }
                }
              })
          })

          const ownPolicy = bumpPolicyLayer({
            name: 'always-major',
            bump: changes => Effect.sync(() => (bumped.push(changes), 'major' as const))
          })

          const kits = releaseWith({ versionScheme: ownScheme, bumpPolicy: ownPolicy })

          const run = yield* releaseRun(
            { input: { scheme: 'build-number', bumpPolicy: 'always-major' }, ...deploying('build-100'), activities },
            kits
          )

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'build-100' })
          expect(released.map(entry => entry.tag)).toEqual(['build-100'])
          expect(asked).toEqual([{ step: 'version', revision: 'gated-1' }])
          expect(bumped).toEqual([
            [
              { changeRequest: '!41', title: 'Change 41', tasks: [{ key: 'KIT-1', outcome: 'feature' }] },
              { changeRequest: '!42', title: 'Change 42', tasks: [{ key: 'KIT-2', outcome: 'bug' }] }
            ]
          ])
          // The Runner read no tags: the Kit's scheme answered.
          expect(run.versionsLaunches).toEqual([])
          expect(run.compareLaunches).toEqual([{ step: 'cut/contents', base: 'build-41', head: 'gated-1' }])
          expect(run.childLaunches[0]?.input).toMatchObject({ tag: 'build-100', previous: 'build-41' })

          // A Run that names neither takes the shipped defaults.
          const shipped = yield* releaseRun({ input: {}, ...deploying('v1.4.0'), activities: host().activities }, kits)

          expect(value(shipped.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0' })
          expect(shipped.versionsLaunches.map(launch => launch.step)).toEqual(['cut/version'])

          const unknown = yield* releaseRun({ input: { scheme: 'nightly' }, ...deploying('v1.4.0') }, kits)

          expect(String(Exit.isFailure(unknown.result) ? unknown.result.cause : '')).toContain(
            'No Version Scheme is named nightly'
          )
          expect(unknown.agentLaunches).toEqual([])
        })
      ))

    it('gives way through a Kit’s own Version Scheme when the forge finds its tag taken', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const recorded = host()
          const builds = [42, 43]
          let reads = 0

          const ownScheme = versionSchemeLayer({
            name: 'build-number',
            versions: request =>
              Effect.sync(() => {
                const build = `build-${builds[reads++] ?? 0}`

                return { revision: request.revision, next: { major: build, minor: build, patch: build } }
              })
          })

          const run = yield* releaseRun(
            {
              input: { scheme: 'build-number' },
              ...deploying('build-43'),
              activities: {
                ...recorded.activities,
                release: {
                  run: (request: (typeof recorded.released)[number], step: string) =>
                    request.tag === 'build-42'
                      ? Effect.fail(new StepFailed({ step, reason: 'TAG_ELSEWHERE: tag build-42 already points at x' }))
                      : recorded.activities.release.run(request)
                }
              }
            },
            releaseWith({ versionScheme: ownScheme })
          )

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'build-43' })
          expect(recorded.released.map(entry => entry.tag)).toEqual(['build-43'])
          expect(reads).toBe(2)
        })
      ))

    it('bumps minor for a feature Task under the outcome policy, and patch with none', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const featured = yield* releaseRun({ input: {}, ...deploying('v1.4.0'), activities: host().activities })

          const fix = yield* releaseRun({
            input: {},
            ...deploying('v1.3.3'),
            comparisons: { 'cut/contents': ahead(bug) },
            activities: host().activities
          })

          expect(value(featured.result)).toMatchObject({ tag: 'v1.4.0' })
          expect(value(fix.result)).toMatchObject({ tag: 'v1.3.3' })
        })
      ))

    it('takes the Input’s bump over the policy, and passes its prerelease and prefix to the scheme', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* releaseRun({
            input: { bump: 'major', prerelease: 'rc', prefix: 'web-v', bumpPolicy: 'fixed', fixedBump: 'patch' },
            ...deploying('v2.0.0'),
            activities: host().activities
          })

          expect(value(run.result)).toMatchObject({ tag: 'v2.0.0' })
          expect(run.versionsLaunches[0]).toEqual({
            step: 'cut/version',
            revision: 'gated-1',
            prerelease: 'rc',
            prefix: 'web-v'
          })

          const policed = yield* releaseRun({
            input: { bumpPolicy: 'fixed', fixedBump: 'major' },
            ...deploying('v2.0.0'),
            activities: host().activities
          })

          expect(value(policed.result)).toMatchObject({ tag: 'v2.0.0' })
        })
      ))

    it('cuts semver from tags over the Project’s version when the Input names that scheme', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const releaseWhen = { trigger: 'mission', layer: 'mission' } as const

          const named = {
            kind: 'mission' as const,
            missionId: 'project-1',
            missionName: 'Release flows',
            plannedVersion: '0.14.0',
            tasks: []
          }

          const releasing = (scheme: string | undefined, tag: string) =>
            releaseRun({
              context: { releaseTrigger: releaseWhen },
              input: { releaseScope: named, ...(scheme === undefined ? undefined : { scheme }) },
              ...deploying(tag),
              activities: host().activities
            })

          // With no scheme named, a Project named by its version releases that version, with the tags' prefix.
          expect(value((yield* releasing(undefined, 'v0.14.0')).result)).toMatchObject({ tag: 'v0.14.0' })
          expect(value((yield* releasing('semver-tags', 'v1.4.0')).result)).toMatchObject({ tag: 'v1.4.0' })
        })
      ))

    it('renames only the tag in the approved notes when the merge of the landed branch holds the same changes', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, stored, activities } = host()

          // The merge holds the same changes since v1.3.2, and the landing ChangeRequest itself, which merged as it and
          // delivers a feature, so the merge bumps the minor version.
          const releasing = mergedChange(9, 'feature', 'KIT-9')

          const run = yield* releaseRun({
            ...landing,
            input: { ...landing.input },
            outputs: {
              'notes/draft': {
                title: 'Release v1.3.3',
                notes: '- Fix refund rounding in v1.3.3 (!42), first in v1.3.3-rc.1'
              }
            },
            answers: { 'approve/ask': 'release' },
            comparisons: {
              'cut/contents': ahead(bug),
              'cut#2/contents': ahead(bug, releasing),
              // The merge adds only its own commit to the drafted head.
              'merge:added': ahead(releasing)
            },
            activities
          })

          expect(value(run.result)).toMatchObject({
            status: 'deployed',
            tag: 'v1.4.0',
            changeRequests: [bug, releasing]
          })
          expect(released).toEqual([
            {
              tag: 'v1.4.0',
              revision: 'merge-1',
              title: 'Release v1.4.0',
              // A tag the notes name that only starts with the old one is another tag, and stays.
              notes: '- Fix refund rounding in v1.4.0 (!42), first in v1.3.3-rc.1',
              previousTag: 'v1.3.2',
              // The Release record names the branch landed on, not the one landed.
              branch: 'main'
            }
          ])
          expect(stored.filter(entry => entry.kind === 'release_notes').map(entry => entry.data)).toEqual([
            expect.objectContaining({ tag: 'v1.3.3' }),
            expect.objectContaining({ tag: 'v1.4.0', previousTag: 'v1.3.2', changeRequests: [bug, releasing] })
          ])
          expect(run.agentLaunches.map(launch => launch.step)).toEqual(['notes/draft'])
          expect(run.steps.map(step => step.name)).not.toContain('approve#2/ask')
          expect(run.compareLaunches).toContainEqual({ step: 'merge:added', base: 'head', head: 'merge-1' })
        })
      ))

    it('drafts and asks again when the merge holds a push to its target that no ChangeRequest merged as', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()
          const releasing = mergedChange(9, 'chore', 'KIT-9')

          const run = yield* releaseRun({
            ...landing,
            input: { ...landing.input, tag: 'v1.3.3' },
            outputs: {
              'notes/draft': { title: 'Release v1.3.3', notes: '- Fix refund rounding (!42)' },
              'notes#2/draft': {
                title: 'Release v1.3.3',
                notes: '- Fix refund rounding (!42)\n- Hotfix pushed to main'
              }
            },
            answers: { 'approve/ask': 'release', 'approve#2/ask': 'release' },
            comparisons: {
              'cut/contents': ahead(bug),
              'cut#2/contents': {
                ...ahead(bug, releasing),
                ahead: { commits: 3, changeRequests: [bug, releasing], unlinked: 1 }
              },
              'merge:added': {
                ...ahead(releasing),
                ahead: { commits: 2, changeRequests: [releasing], unlinked: 1 }
              }
            },
            children: { ...landing.children, 'deploy/deploy': deployed('v1.3.3') },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.3.3', revision: 'merge-1' })
          expect(run.agentLaunches.map(launch => launch.step)).toEqual(['notes/draft', 'notes#2/draft'])
          expect(run.agentLaunches[1]?.prompt).toContain('1 commits since v1.3.2 merged with no ChangeRequest')
          expect(run.steps.map(step => step.name)).toContain('approve#2/ask')
          expect(released).toEqual([
            expect.objectContaining({ tag: 'v1.3.3', notes: '- Fix refund rounding (!42)\n- Hotfix pushed to main' })
          ])
        })
      ))

    it.each([
      [
        'the drafted head can no longer be read, as after a squash deleted its branch',
        { 'merge:added': scriptedFailure('no commit h1') }
      ],
      [
        'the merge lands on a target that gained a ChangeRequest its readers may not see',
        {
          // The target's hidden squash and the landing ChangeRequest's merge commit: as many commits as a squash merged.
          'merge:added': {
            ...ahead(mergedChange(9, 'chore', 'KIT-9')),
            ahead: { commits: 2, changeRequests: [mergedChange(9, 'chore', 'KIT-9')], unlinked: 0 }
          },
          'merge:target': { ...ahead(), ahead: { commits: 1, changeRequests: [], unlinked: 0 } }
        }
      ],
      [
        'the merge adds more commits than a squash and its merge commit',
        {
          'merge:added': {
            ...ahead(mergedChange(9, 'chore', 'KIT-9')),
            ahead: { commits: 3, changeRequests: [mergedChange(9, 'chore', 'KIT-9')], unlinked: 0 }
          }
        }
      ]
    ])('drafts and asks again when %s', (_, added) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()
          const releasing = mergedChange(9, 'chore', 'KIT-9')

          const run = yield* releaseRun({
            ...landing,
            input: { ...landing.input, tag: 'v1.3.3' },
            outputs: {
              'notes/draft': { title: 'Release v1.3.3', notes: '- Fix refund rounding (!42)' },
              'notes#2/draft': { title: 'Release v1.3.3', notes: '- Fix refund rounding (!42)' }
            },
            answers: { 'approve/ask': 'release', 'approve#2/ask': 'release' },
            comparisons: { 'cut/contents': ahead(bug), 'cut#2/contents': ahead(bug, releasing), ...added },
            children: { ...landing.children, 'deploy/deploy': deployed('v1.3.3') },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.3.3' })
          expect(run.agentLaunches.map(launch => launch.step)).toEqual(['notes/draft', 'notes#2/draft'])
          expect(run.steps.map(step => step.name)).toContain('approve#2/ask')
        })
      )
    )

    it('keeps the approved notes when the merge lands the ChangeRequest as a squash under a merge commit', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()
          const releasing = mergedChange(9, 'chore', 'KIT-9')

          const run = yield* releaseRun({
            ...landing,
            input: { ...landing.input, tag: 'v1.3.3' },
            outputs: { 'notes/draft': { title: 'Release v1.3.3', notes: '- Fix refund rounding (!42)' } },
            answers: { 'approve/ask': 'release' },
            comparisons: {
              'cut/contents': ahead(bug),
              'cut#2/contents': ahead(bug, releasing),
              // The merge commit, linked to the landing ChangeRequest, and the squash commit under it.
              'merge:added': { ...ahead(releasing), ahead: { commits: 2, changeRequests: [releasing], unlinked: 0 } },
              'merge:target': ahead()
            },
            children: { ...landing.children, 'deploy/deploy': deployed('v1.3.3') },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.3.3' })
          expect(run.agentLaunches.map(launch => launch.step)).toEqual(['notes/draft'])
          expect(run.steps.map(step => step.name)).not.toContain('approve#2/ask')
          expect(run.compareLaunches).toContainEqual({ step: 'merge:target', base: 'head', head: 'merge-1^1' })
        })
      ))

    it('keeps the approved notes word for word when the merge keeps a tag holding dollar signs', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()

          const run = yield* releaseRun({
            ...landing,
            input: { ...landing.input, tag: 'release-$$' },
            outputs: {
              'notes/draft': { title: 'Release release-$$', notes: '- Fix refund rounding in release-$$ (!42)' }
            },
            answers: { 'approve/ask': 'release' },
            comparisons: { 'merge:added': ahead(mergedChange(9, 'chore', 'KIT-9')) },
            children: { ...landing.children, 'deploy/deploy': deployed('release-$$') },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'release-$$' })
          expect(released).toEqual([
            expect.objectContaining({
              tag: 'release-$$',
              title: 'Release release-$$',
              notes: '- Fix refund rounding in release-$$ (!42)'
            })
          ])
        })
      ))

    it('records the merge’s ChangeRequests with the approved notes when the merge keeps the tag', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { stored, activities } = host()
          const releasing = mergedChange(9, 'chore', 'KIT-9')

          const run = yield* releaseRun({
            ...landing,
            input: { ...landing.input, tag: 'v1.3.3' },
            outputs: { 'notes/draft': { title: 'Release v1.3.3', notes: '- Fix refund rounding (!42)' } },
            answers: { 'approve/ask': 'release' },
            comparisons: {
              'cut/contents': ahead(bug),
              'cut#2/contents': ahead(bug, releasing),
              'merge:added': ahead(releasing)
            },
            children: { ...landing.children, 'deploy/deploy': deployed('v1.3.3') },
            activities
          })

          const output = value(run.result)

          expect(output).toMatchObject({ status: 'deployed', tag: 'v1.3.3', changeRequests: [bug, releasing] })
          expect(output.notesArtifactId).toBe(
            `artifact-${stored.findLastIndex(entry => entry.kind === 'release_notes') + 1}`
          )
          expect(stored.filter(entry => entry.kind === 'release_notes')).toEqual([
            expect.objectContaining({ data: expect.objectContaining({ tag: 'v1.3.3', changeRequests: [bug] }) }),
            {
              kind: 'release_notes',
              title: 'Release v1.3.3',
              text: '- Fix refund rounding (!42)',
              data: { tag: 'v1.3.3', previousTag: 'v1.3.2', changeRequests: [bug, releasing] }
            }
          ])
          expect(run.agentLaunches.map(launch => launch.step)).toEqual(['notes/draft'])
          expect(run.steps.map(step => step.name)).not.toContain('approve#2/ask')
        })
      ))

    it('drafts and asks again when the merge of the landed branch reaches a tag tagged after the cut', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, stored, activities } = host()

          // v1.4.0 was tagged on the target after the cut; the merge reaches it.
          const atMerge: TagVersions = {
            revision: 'merge-1',
            previous: { tag: 'v1.4.0', version: '1.4.0', revision: 'tagged-2' },
            next: { major: 'v2.0.0', minor: 'v1.5.0', patch: 'v1.4.1' }
          }

          const later = mergedChange(43, 'bug', 'KIT-3')

          const run = yield* releaseRun({
            ...landing,
            input: { ...landing.input },
            outputs: {
              'notes/draft': drafted,
              'notes#2/draft': {
                title: 'Release v1.4.1',
                notes: '- Fix refund rounding (!42)\n- Fix tax display (!43)'
              }
            },
            answers: { 'approve/ask': 'release', 'approve#2/ask': 'release' },
            versions: { 'cut#2/version': atMerge },
            comparisons: { 'cut/contents': ahead(feature, bug), 'cut#2/contents': ahead(bug, later) },
            children: { ...landing.children, 'deploy/deploy': deployed('v1.4.1') },
            activities
          })

          expect(value(run.result)).toMatchObject({
            status: 'deployed',
            tag: 'v1.4.1',
            revision: 'merge-1',
            changeRequests: [bug, later]
          })
          expect(run.compareLaunches).toEqual([
            { step: 'cut/contents', base: 'v1.3.2', head: 'head' },
            { step: 'cut/contents:target', base: 'v1.3.2', head: 'origin/main' },
            { step: 'land/merged', base: 'head', head: 'merge-1' },
            { step: 'cut#2/contents', base: 'v1.4.0', head: 'merge-1' }
          ])
          expect(run.agentLaunches.map(launch => launch.step)).toEqual(['notes/draft', 'notes#2/draft'])
          expect(run.agentLaunches[1]?.prompt).toContain('These ChangeRequests merged since v1.4.0')
          expect(run.agentLaunches[1]?.prompt).toContain('!43')
          expect(run.agentLaunches[1]?.prompt).not.toContain('!41')
          expect(released).toEqual([
            {
              tag: 'v1.4.1',
              revision: 'merge-1',
              title: 'Release v1.4.1',
              notes: '- Fix refund rounding (!42)\n- Fix tax display (!43)',
              previousTag: 'v1.4.0',
              branch: 'main'
            }
          ])
          expect(stored.filter(entry => entry.kind === 'release_notes').map(entry => entry.data)).toEqual([
            expect.objectContaining({ tag: 'v1.4.0', previousTag: 'v1.3.2', changeRequests: [feature, bug] }),
            expect.objectContaining({ tag: 'v1.4.1', previousTag: 'v1.4.0', changeRequests: [bug, later] })
          ])
        })
      ))

    it('releases nothing when the notes for a merge holding other changes are rejected', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()

          const run = yield* releaseRun({
            ...landing,
            input: { ...landing.input },
            outputs: { 'notes/draft': drafted, 'notes#2/draft': drafted },
            answers: {
              'approve/ask': 'release',
              'approve#2/ask': 'reject',
              'approve#2/reject-why': JSON.stringify({ reason: 'Not this week' })
            },
            versions: {
              'cut#2/version': {
                revision: 'merge-1',
                previous: { tag: 'v1.4.0', version: '1.4.0', revision: 'tagged-2' },
                next: { major: 'v2.0.0', minor: 'v1.5.0', patch: 'v1.4.1' }
              }
            },
            comparisons: { 'cut#2/contents': ahead(bug) },
            activities
          })

          expect(value(run.result)).toMatchObject({
            status: 'rejected',
            reason: 'Not this week',
            tag: 'v1.4.1',
            revision: 'merge-1'
          })
          expect(released).toEqual([])
        })
      ))

    it('records a later version tagged where it holds the revision as its Release, starting no agent', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          // Another Release tagged and released v1.4.0 on a descendant of the revision first.
          const { released, recorded, activities } = taggedAt(new Map([['v1.4.0', 'later-1']]), new Set(['v1.4.0']))

          const covered: TagVersions = {
            ...tags,
            containedIn: { tag: 'v1.4.0', version: '1.4.0', revision: 'later-1' },
            next: { major: 'v2.0.0', patch: 'v1.3.3' },
            taken: { minor: 'v1.4.0' }
          }

          const run = yield* releaseRun({
            input: { bump: 'patch' },
            ...deploying('v1.3.3'),
            versions: { 'cut/version': covered },
            activities
          })

          expect(value(run.result)).toEqual({
            releaseWhen: releaseContext.releaseTrigger,
            status: 'already_released',
            reason:
              'v1.4.0 already holds gated-1, so releasing it would tag older code after newer; v1.4.0 is recorded as the Release, and nothing was published or deployed',
            tag: 'v1.4.0',
            revision: 'later-1',
            changeRequests: []
          })
          expect(run.agentLaunches).toEqual([])
          expect(run.compareLaunches).toEqual([])
          expect(run.questions).toEqual([])
          expect(run.childLaunches).toEqual([])
          expect(released).toEqual([])
          expect(recorded).toEqual([expect.objectContaining({ tag: 'v1.4.0', revision: 'later-1' })])
        })
      ))

    it('records a tag made outside Kitman that already holds the merge commit as its Release, ending as no shortfall (KIT-1002)', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, recorded, activities } = host()

          // A person tagged v1.4.0 by hand on a descendant of the Task's merge commit, and Kitman recorded no Release of it.
          const byHand: TagVersions = {
            ...tags,
            revision: 'merge-c2',
            containedIn: { tag: 'v1.4.0', version: '1.4.0', revision: 'hand-tagged-1' },
            next: { major: 'v2.0.0', patch: 'v1.3.3' },
            taken: { minor: 'v1.4.0' }
          }

          const run = yield* releaseRun({
            input: { revision: 'merge-c2' },
            ...deploying('v1.4.0'),
            verifications: { 'gate/verify': { ...failing, revision: 'merge-c2', passed: true, checks: [] } },
            versions: { 'cut/version': byHand },
            activities
          })

          const output = value(run.result)

          expect(output).toMatchObject({ status: 'already_released', tag: 'v1.4.0', revision: 'hand-tagged-1' })
          // Ending with a shortfall shows the Run as partial.
          expect(releaseShortfall(output)).toBeUndefined()
          // Kitman records the tag at the commit it already points at, so the Task's Release moves it to Done.
          expect(recorded).toEqual([expect.objectContaining({ tag: 'v1.4.0', revision: 'hand-tagged-1' })])
          // Whoever tagged it shipped it: nothing is published, asked or deployed again.
          expect(released).toEqual([])
          expect(run.questions).toEqual([])
          expect(run.childLaunches).toEqual([])
          expect(run.steps.map(step => step.name)).not.toContain('deploy-target')
        })
      ))

    it('records a later version that holds the merge of the branch it landed as its Release, on the branch landed on', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, recorded, activities } = host()

          // While the branch landed, a person tagged v1.4.0 by hand on a descendant of its merge.
          const run = yield* releaseRun({
            ...landing,
            input: { ...landing.input },
            outputs: { 'notes/draft': drafted },
            answers: { 'approve/ask': 'release' },
            versions: {
              'cut#2/version': {
                ...tags,
                revision: 'merge-1',
                containedIn: { tag: 'v1.4.0', version: '1.4.0', revision: 'hand-tagged-1' }
              }
            },
            activities
          })

          expect(value(run.result)).toMatchObject({
            status: 'already_released',
            tag: 'v1.4.0',
            revision: 'hand-tagged-1',
            notesArtifactId: 'artifact-1',
            landed: landing.children['land/land'].changeRequest
          })
          expect(recorded).toEqual([
            expect.objectContaining({ tag: 'v1.4.0', revision: 'hand-tagged-1', branch: 'main' })
          ])
          expect(released).toEqual([])
          expect(run.childLaunches.map(launch => launch.loop)).toEqual(['land'])
        })
      ))

    it('records nothing when it stops after the notes, even where a later version holds the revision', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, recorded, activities } = host()

          const run = yield* releaseRun({
            input: { stopAfter: 'notes' },
            verifications: gated,
            versions: {
              'cut/version': { ...tags, containedIn: { tag: 'v1.4.0', version: '1.4.0', revision: 'later-1' } }
            },
            activities
          })

          expect(value(run.result)).toMatchObject({ status: 'nothing_to_release', tag: 'v1.4.0', revision: 'gated-1' })
          expect(recorded).toEqual([])
          expect(released).toEqual([])
          expect(run.childLaunches).toEqual([])
        })
      ))

    it('ends as nothing to release, saying why, when Kitman cannot record the tag that holds the revision', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()

          const run = yield* releaseRun({
            input: {},
            verifications: gated,
            versions: {
              'cut/version': { ...tags, containedIn: { tag: 'v1.4.0', version: '1.4.0', revision: 'later-1' } }
            },
            activities: {
              ...activities,
              release: {
                ...activities.release,
                record: (_request, step) =>
                  Effect.fail(new StepFailed({ step, reason: 'Kitman takes no host Step "recordRelease"' }))
              }
            }
          })

          const output = value(run.result)

          expect(output).toMatchObject({
            status: 'nothing_to_release',
            reason:
              'v1.4.0 already holds gated-1, so releasing it would tag older code after newer; it could not be recorded as the Release: Kitman takes no host Step "recordRelease"',
            tag: 'v1.4.0'
          })
          expect(releaseShortfall(output)?.kind).toBe('unreleased')
          expect(released).toEqual([])
          expect(run.childLaunches).toEqual([])
        })
      ))

    it('lists what a given tag holds from semver tags behind a scheme that gives no version', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* releaseRun({
            input: { tag: 'v1.5.0', scheme: 'mission-version' },
            ...deploying('v1.5.0'),
            versions: { 'cut/version': tags },
            activities: host().activities
          })

          expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.5.0', changeRequests: [feature, bug] })
          expect(run.versionsLaunches.map(launch => launch.step)).toEqual(['cut/version'])
          expect(run.compareLaunches).toEqual([{ step: 'cut/contents', base: 'v1.3.2', head: 'gated-1' }])

          const prompt = run.agentLaunches[0]?.prompt ?? ''

          expect(prompt).toContain('These ChangeRequests merged since v1.3.2')
          expect(prompt).not.toContain('first release')
        })
      ))

    it('bumps by the labels on the Tasks compare found under the labels policy', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const labelled: ComparedChange = {
            ...bug,
            tasks: bug.tasks.map(task => ({ ...task, labels: ['semver:major'] }))
          }

          const run = yield* releaseRun({
            input: { bumpPolicy: 'labels', bumpLabels: { major: 'semver:major', minor: 'semver:minor' } },
            ...deploying('v2.0.0'),
            comparisons: { 'cut/contents': ahead(labelled) },
            activities: host().activities
          })

          expect(value(run.result)).toMatchObject({ tag: 'v2.0.0' })

          const plain = yield* releaseRun({
            input: { bumpPolicy: 'labels', bumpLabels: { major: 'semver:major' } },
            ...deploying('v1.3.3'),
            comparisons: { 'cut/contents': ahead(bug) },
            activities: host().activities
          })

          expect(value(plain.result)).toMatchObject({ tag: 'v1.3.3' })
        })
      ))

    it('bumps by every commit message compare read, a push straight to the branch too, under conventional-commits', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const read = (...messages: readonly string[]): Comparison => {
            const compared = ahead(bug)

            return { ...compared, ahead: { ...compared.ahead, commits: messages.length, unlinked: 1, messages } }
          }

          const releasing = (tag: string, ...messages: readonly string[]) =>
            releaseRun({
              input: { bumpPolicy: 'conventional-commits' },
              ...deploying(tag),
              comparisons: { 'cut/contents': read(...messages) },
              activities: host().activities
            })

          const featured = yield* releasing('v1.4.0', 'fix: rounding', 'feat: totals')
          const breaking = yield* releasing('v2.0.0', 'fix: rounding\n\nBREAKING CHANGE: refunds are cents')
          const fixed = yield* releasing('v1.3.3', 'fix: rounding', 'chore: deps')

          expect(value(featured.result)).toMatchObject({ tag: 'v1.4.0' })
          expect(value(breaking.result)).toMatchObject({ tag: 'v2.0.0' })
          expect(value(fixed.result)).toMatchObject({ tag: 'v1.3.3' })
        })
      ))

    it('stops, naming the bumps whose tags are free, when its bump’s version is tagged on another branch', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { released, activities } = host()

          const patched: TagVersions = {
            ...tags,
            next: { major: 'v2.0.0', minor: 'v1.4.0' },
            taken: { patch: 'v1.3.3' }
          }

          const run = yield* releaseRun({
            input: { bump: 'patch' },
            ...deploying('v1.3.3'),
            versions: { 'cut/version': patched },
            activities
          })

          expect(value(run.result)).toEqual({
            releaseWhen: releaseContext.releaseTrigger,
            status: 'version_taken',
            reason:
              'A patch release would be v1.3.3, which is tagged where gated-1 does not reach it. Give `tag`, or a `bump` whose tag is free: major gives v2.0.0, minor gives v1.4.0.',
            revision: 'gated-1'
          })
          expect(run.steps.map(step => step.name)).not.toContain('approve/ask')
          expect(run.agentLaunches).toEqual([])
          expect(released).toEqual([])
        })
      ))
  })
})

describe('release with land', () => {
  const gatedAt = { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } }

  it('delivers the branch with the Land Loop after approval, under the release claim, and tags the merge', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()
        const claims: string[] = []

        const run = yield* releaseRun({
          ...landing,
          outputs: { 'notes/draft': drafted },
          verifications: gatedAt,
          answers: { 'approve/ask': 'release' },
          claimed: ({ step, action }) => Effect.sync(() => void claims.push(`${action} ${step}`)),
          activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'deployed',
          tag: 'v1.4.0',
          revision: 'merge-1',
          landed: { id: 'cr-9', number: '!9' }
        })
        expect(value(run.result)).not.toHaveProperty('squashed')
        expect(released[0]).toMatchObject({ branch: 'main' })
        expect(released[0]).not.toHaveProperty('squashed')
        // Land is told to merge without asking again and to start no Release of its own.
        expect(run.childLaunches[0]).toEqual({
          step: 'land/land',
          loop: 'land',
          input: { source: 'release/next', target: 'main', merge: true, head: 'gated-1', releaseTrigger: 'manual' }
        })
        // The version is cut for the landed result: the previous one is read on the branch it lands on.
        expect(run.versionsLaunches[0]).toMatchObject({ step: 'cut/version', revision: 'origin/main' })
        expect(run.compareLaunches[0]).toEqual({ step: 'cut/contents', base: 'v1.3.2', head: 'gated-1' })
        expect(released.map(entry => [entry.tag, entry.revision])).toEqual([['v1.4.0', 'merge-1']])
        expect(stored[0]?.data).not.toHaveProperty('squashed')

        const names = run.steps.map(step => step.name)

        // No other Release of the repository cuts or tags between the merge and the tag.
        expect(names.indexOf('repository')).toBeLessThan(names.indexOf('approve/ask'))
        expect(names.indexOf('approve/ask')).toBeLessThan(names.indexOf('land/land'))
        expect(names.indexOf('land/land')).toBeLessThan(names.indexOf('publish/tag'))
        expect(names.indexOf('publish/tag')).toBeLessThan(names.indexOf('repository:let-go'))
        // One claim, taken once, whatever cuts again after the merge.
        expect(claims.filter(claim => claim.includes('repository'))).toEqual([
          'claim repository',
          'let_go repository:let-go'
        ])
        expect(run.visits.map(visit => [visit.name, visit.outcome])).toContainEqual(['land', 'Landed'])
      })
    ))

  it('lands into the branch the base branch delivers into for `true`, or into the branch `land` names', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const script = {
          ...landing,
          outputs: { 'notes/draft': drafted },
          verifications: gatedAt,
          answers: { 'approve/ask': 'release' }
        }

        const into = yield* releaseRun({
          ...script,
          input: { ...landing.input, deliversInto: 'release/0.15' },
          activities: host().activities
        })

        const named = yield* releaseRun({
          ...script,
          input: { ...landing.input, land: 'release/1.x' },
          activities: host().activities
        })

        expect(into.childLaunches[0]?.input).toMatchObject({ source: 'release/next', target: 'release/0.15' })
        expect(into.versionsLaunches[0]).toMatchObject({ revision: 'origin/release/0.15' })
        expect(named.childLaunches[0]?.input).toMatchObject({ source: 'release/next', target: 'release/1.x' })
      })
    ))

  it('asks a gated Team before anything merges, and rejecting merges and tags nothing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const waiting = yield* Effect.forkChild(
          releaseRun({
            ...landing,
            outputs: { 'notes/draft': drafted },
            verifications: gatedAt,
            activities: host().activities
          })
        )

        // The approval waits for a person, and nothing lands meanwhile.
        yield* Effect.sleep('20 millis')
        expect(waiting.pollUnsafe()).toBeUndefined()
        yield* Fiber.interrupt(waiting)

        const run = yield* releaseRun({
          ...landing,
          outputs: { 'notes/draft': drafted },
          verifications: gatedAt,
          answers: {
            'approve/ask': 'reject',
            'approve/reject-why': JSON.stringify({ reason: 'Not before the freeze' })
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'rejected', reason: 'Not before the freeze' })
        expect(run.questions[0]?.prompt).toContain('Approving lands release/next into main first, and tags the merge.')
        expect(run.childLaunches).toEqual([])
        expect(released).toEqual([])
      })
    ))

  it('lands, tags and deploys in a full-auto Team with no Question left open', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const run = yield* releaseRun({
          ...landing,
          fullAuto: true,
          outputs: { 'notes/draft': drafted },
          verifications: gatedAt,
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', revision: 'merge-1' })
        expect(run.answers).toEqual([{ step: 'approve/ask', value: 'release', byAuto: true }])
        expect(run.questions[0]?.decision?.blocks).toContainEqual(
          expect.objectContaining({
            kind: 'table',
            columns: ['Field', 'Value'],
            rows: expect.arrayContaining([['Head', 'gated-1']])
          })
        )
        expect(run.childLaunches.map(launch => launch.loop)).toEqual(['land', 'deploy'])
        expect(released).toHaveLength(1)
      })
    ))

  it('tags the branch landed on when there is nothing to land, as the branches do not differ', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()
        const head = 'c'.repeat(40)

        const run = yield* releaseRun({
          ...landing,
          fullAuto: true,
          outputs: { 'notes/draft': drafted },
          verifications: { 'gate/verify': { ...failing, revision: head, passed: true, checks: [] } },
          children: { 'land/land': { status: 'nothing', reason: 'main already has every commit of release/next' } },
          commits: { 'origin/main': head },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0', revision: head })
        expect(run.visits.map(visit => [visit.name, visit.outcome])).toContainEqual(['land', 'NothingToLand'])
        expect(run.compareLaunches).toContainEqual({ step: 'land/landed-on', base: head, head: 'origin/main' })
        expect(released.map(entry => [entry.tag, entry.revision])).toEqual([['v1.4.0', head]])
        // The head of main is the gated revision, so nothing is cut again.
        expect(run.steps.map(step => step.name)).not.toContain('cut#2/version')
      })
    ))

  it('ends without a tag, naming the ChangeRequest to continue on, when Land cannot merge', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()
        const claims: string[] = []

        const run = yield* releaseRun({
          ...landing,
          fullAuto: true,
          outputs: { 'notes/draft': drafted },
          verifications: gatedAt,
          children: {
            'land/land': {
              status: 'needs_you',
              reason: 'Its pipeline failed twice',
              changeRequest: { id: 'cr-9', number: '!9', url: 'https://code.example/acme/app/-/merge_requests/9' }
            }
          },
          claimed: ({ action, resource }) => Effect.sync(() => void claims.push(`${action} ${resource}`)),
          activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'not_mergeable',
          reason: 'release/next did not land on main, so nothing was tagged: Its pipeline failed twice',
          tag: 'v1.4.0',
          revision: 'gated-1',
          landed: { id: 'cr-9' }
        })
        expect(run.visits.map(visit => [visit.name, visit.outcome])).toContainEqual(['land', 'NotLanded'])
        expect(released).toEqual([])
        // It took no deploy claim, and its release claim is the Run's, let go when it ends.
        expect(claims).toEqual(['claim release:repo-1'])
      })
    ))

  it('tags the branch landed on when it holds unreleased work and the branch landed holds none', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()
        const head = 'c'.repeat(40)

        const run = yield* releaseRun({
          ...landing,
          fullAuto: true,
          outputs: { 'notes/draft': drafted, 'notes#2/draft': drafted },
          verifications: gatedAt,
          // The gated head is v1.3.2 itself; main holds it and a feature since.
          comparisons: { 'cut/contents': ahead(), 'cut/contents:target': ahead(feature) },
          children: { 'land/land': { status: 'nothing', reason: 'main already has every commit of release/next' } },
          commits: { 'origin/main': head },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0', revision: head })
        expect(run.visits.map(visit => [visit.name, visit.outcome])).toContainEqual(['land', 'NothingToLand'])
        expect(released.map(entry => [entry.tag, entry.revision])).toEqual([['v1.4.0', head]])
        // The approval after the cut at main's head names that head in its decision body, and lands nothing more.
        expect(run.questions.at(-1)?.decision?.blocks).toContainEqual(
          expect.objectContaining({
            kind: 'table',
            columns: ['Field', 'Value'],
            rows: expect.arrayContaining([['Head', head]])
          })
        )
        expect(run.questions.at(-1)?.prompt).not.toContain('Approving lands')
      })
    ))

  it('lands what a later tag holding the branch landed on lacks, rather than ending as nothing to release', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const run = yield* releaseRun({
          ...landing,
          fullAuto: true,
          outputs: { 'notes/draft': drafted },
          verifications: gatedAt,
          versions: {
            'cut/version': { ...tags, containedIn: { tag: 'v1.5.0', version: '1.5.0', revision: 'later-1' } }
          },
          comparisons: { 'cut/contained': ahead(feature) },
          activities
        })

        expect(run.compareLaunches).toContainEqual({ step: 'cut/contained', base: 'v1.5.0', head: 'gated-1' })
        expect(run.childLaunches.map(launch => launch.loop)).toContain('land')
        expect(released).toHaveLength(1)
      })
    ))

  it('ends without a tag when Land merged nothing and the branch landed on lacks the gated head', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const run = yield* releaseRun({
          ...landing,
          fullAuto: true,
          outputs: { 'notes/draft': drafted },
          verifications: gatedAt,
          // A person closed the ChangeRequest unmerged while Land worked it.
          children: { 'land/land': { status: 'nothing', reason: 'The ChangeRequest no longer delivers it' } },
          comparisons: { 'land/landed-on': { ...ahead(), behind: { commits: 2, changeRequests: [], unlinked: 0 } } },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'not_mergeable' })
        expect(value(run.result).reason).toContain('main does not hold gated-1')
        expect(released).toEqual([])
      })
    ))

  it('ends without a tag when the branch moved past the gated head before it merged', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const run = yield* releaseRun({
          ...landing,
          fullAuto: true,
          outputs: { 'notes/draft': drafted },
          verifications: gatedAt,
          children: {
            'land/land': {
              status: 'moved',
              reason: 'release/next moved to pushed-2 after gated-1 was approved to merge, so nothing was merged',
              changeRequest: { id: 'cr-9', number: '!9', url: 'https://code.example/acme/app/-/merge_requests/9' }
            }
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'not_mergeable', landed: { id: 'cr-9' } })
        expect(value(run.result).reason).toContain('moved to pushed-2')
        expect(released).toEqual([])
      })
    ))

  it('says so in the Release record when the forge squashed the landed branch', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { stored, released, activities } = host()

        const run = yield* releaseRun({
          ...landing,
          fullAuto: true,
          outputs: { 'notes/draft': drafted },
          verifications: gatedAt,
          comparisons: {
            // The squash commit does not reach the gated head.
            'land/merged': { ...ahead(), behind: { commits: 3, changeRequests: [], unlinked: 0 } },
            'merge:added': ahead(mergedChange(9, 'chore', 'KIT-9'))
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', revision: 'merge-1', squashed: true })
        // Kitman's Release record is written from the publish request, on the branch landed on.
        expect(released[0]).toMatchObject({ revision: 'merge-1', branch: 'main', squashed: true })
        expect(stored.filter(entry => entry.kind === 'release_notes').at(-1)?.data).toMatchObject({ squashed: true })
        expect(stored.find(entry => entry.kind === 'release_report')?.data).toMatchObject({ squashed: true })

        // A gated head that no longer resolves after the merge was squashed away too.
        const gone = host()

        const unresolved = yield* releaseRun({
          ...landing,
          fullAuto: true,
          outputs: { 'notes/draft': drafted },
          verifications: gatedAt,
          comparisons: { 'land/merged': scriptedFailure('No commit named gated-1') },
          activities: gone.activities
        })

        expect(value(unresolved.result)).toMatchObject({ squashed: true })
        expect(gone.released[0]).toMatchObject({ squashed: true })
      })
    ))

  it.each([['with its own cut'], ['with a cut a fork replaced']] as const)(
    'makes another Release of the repository that starts between the merge and the tag wait for the tag, %s',
    async variant => {
      const published: string[] = ['v1.3.2']
      const holders = new Map<string, string>()
      const waiting = new Map<string, Deferred.Deferred<void>[]>()
      const order: string[] = []
      const merged = Deferred.makeUnsafe<void>()

      const handOn = (resource: string) =>
        Effect.gen(function* () {
          const next = waiting.get(resource)?.shift()

          holders.delete(resource)

          if (next !== undefined) yield* Deferred.succeed(next, undefined)
        })

      const ended = (run: string) =>
        Effect.suspend(() =>
          Effect.forEach(
            [...holders].filter(([, holder]) => holder === run),
            ([resource]) => handOn(resource)
          )
        )

      const queue = (run: string) => (request: { readonly resource: string; readonly action: string }) =>
        Effect.gen(function* () {
          if (request.action === 'let_go') {
            yield* handOn(request.resource)

            return undefined
          }

          const holder = holders.get(request.resource)

          if (holder !== undefined && holder !== run) {
            const granted = yield* Deferred.make<void>()

            waiting.set(request.resource, [...(waiting.get(request.resource) ?? []), granted])
            yield* Deferred.await(granted)
          }

          holders.set(request.resource, run)

          if (request.resource.startsWith('release:')) order.push(`${run} cuts`)

          return { status: 'granted' as const, resource: request.resource }
        })

      const fromTags = versionSchemeLayer({
        name: 'published',
        versions: request =>
          Effect.gen(function* () {
            // The landing Release cuts again at the merge, before its tag: the other one starts now.
            if (request.revision === 'merge-1') yield* Deferred.succeed(merged, undefined)

            const previous = published.at(-1) ?? 'v1.3.2'
            const [major = 0, minor = 0] = previous.slice(1).split('.').map(Number)

            return {
              revision: request.revision,
              previous: { tag: previous, version: previous.slice(1), revision: `${previous}-commit` },
              next: { major: `v${major + 1}.0.0`, minor: `v${major}.${minor + 1}.0`, patch: `v${major}.${minor}.1` }
            }
          })
      })

      // The claim is the Release's own, so a `cut` that takes none still holds the others off.
      const forked = defineLoop({
        ...releaseWith({ versionScheme: fromTags }),
        provide: cut.layer(({ revision }) =>
          Effect.gen(function* () {
            if (revision === 'merge-1') yield* Deferred.succeed(merged, undefined)

            const previous = published.at(-1) ?? 'v1.3.2'
            const [major = 0, minor = 0] = previous.slice(1).split('.').map(Number)

            return new Cut({
              tag: `v${major}.${minor + 1}.0`,
              previousTag: previous,
              bump: 'minor',
              changeRequests: [],
              unlinked: 0
            })
          })
        )
      })

      const releasing = (name: string, script: Omit<TestLoopScript, 'input'> & { readonly input: object }) => {
        const forge = host()

        return releaseRun(
          {
            ...script,
            input: { ...script.input, scheme: 'published', deploy: false },
            fullAuto: true,
            outputs: { 'notes/draft': drafted },
            claimed: queue(name),
            activities: {
              ...forge.activities,
              release: {
                run: request =>
                  Effect.flatMap(forge.activities.release.run(request), result =>
                    Effect.sync(() => (published.push(request.tag), order.push(`${name} tags ${request.tag}`), result))
                  )
              }
            }
          },
          variant === 'with its own cut' ? releaseWith({ versionScheme: fromTags }) : forked
        ).pipe(Effect.ensuring(ended(name)))
      }

      const landingRun = releasing('landing', { ...landing, verifications: gatedAt })

      // A Release of main that starts once the branch merged, before its tag.
      const other = Effect.andThen(Deferred.await(merged), releasing('other', { input: {} }))

      const runs = await Effect.runPromise(Effect.all([landingRun, other], { concurrency: 'unbounded' }))

      expect(runs.map(run => value(run.result).status)).toEqual(['published', 'published'])
      expect(order).toEqual(['landing cuts', 'landing tags v1.4.0', 'other cuts', 'other tags v1.5.0'])
    }
  )
})

describe('a fork of Release', () => {
  it('replaces `notes` with a Layer and changes only the notes', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const fork = defineLoop({
          ...release,
          provide: notes.layer(({ cut }) =>
            Effect.succeed(new Drafted({ title: `Release ${cut.tag}`, notes: `${cut.changeRequests.length} changes` }))
          )
        })

        const run = yield* releaseRun(
          {
            input: {},
            fullAuto: true,
            verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
            activities
          },
          fork
        )

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0' })
        expect(run.agentLaunches).toEqual([])
        expect(released).toEqual([
          { tag: 'v1.4.0', revision: 'gated-1', title: 'Release v1.4.0', notes: '2 changes', previousTag: 'v1.3.2' }
        ])
        expect(run.steps.map(step => step.name)).toEqual([
          'gate/verify',
          'repository',
          'cut/version',
          'cut/contents',
          'grant-order:ready',
          'ready/target',
          'approve/ask',
          'release-notes',
          'grant-order',
          'deploy-target',
          'ready#2/target',
          'publish/prepare',
          'publish/tag',
          'repository:let-go',
          'deploy/deploy',
          'report'
        ])
      })
    ))

  it('replaces `cut` with a Layer and keeps the gate, the notes and the approval', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const fork = defineLoop({
          ...release,
          provide: cut.layer(({ revision }) =>
            Effect.succeed(new Cut({ tag: `build-${revision}`, previousTag: null, changeRequests: [], unlinked: 0 }))
          )
        })

        const run = yield* releaseRun(
          {
            input: {},
            outputs: { 'notes/draft': drafted },
            answers: { 'approve/ask': 'release' },
            verifications: { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } },
            children: { 'deploy/deploy': deployed('build-gated-1') },
            activities
          },
          fork
        )

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'build-gated-1' })
        expect(run.versionsLaunches).toEqual([])
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['notes/draft'])
        expect(run.agentLaunches[0]?.prompt).toContain('this is the first release')
        expect(released.map(entry => entry.tag)).toEqual(['build-gated-1'])
      })
    ))
})

describe("Release's Steps alone", () => {
  /** A Loop that calls one Step and ends with what it ended in. */
  const alone = (
    name: string,
    run: () => Effect.Effect<{ readonly _tag: string }, { readonly _tag: string }, LoopServices>
  ) =>
    defineLoop({
      id: `release-${name}`,
      title: `Release ${name}`,
      input: Schema.Struct({}),
      output: Schema.Json,
      agents: { releaser: 'releaser' },
      checkout: 'read',
      capabilities: release.capabilities,
      calls: (): readonly CalledLoop[] => [deployLoop, land],
      run: () =>
        run().pipe(
          Effect.catch(error => Effect.succeed(error)),
          // Its tag and fields, as JSON.
          Effect.map(ended =>
            Schema.decodeUnknownSync(Schema.Json)({ ...JSON.parse(JSON.stringify(ended)), _tag: ended._tag })
          )
        )
    })

  const ended = <A>(result: Exit.Exit<A, unknown>) => value(result)

  const input = {}

  it('gate: Gated at the revision it proved, or GateFailed after a fresh checkout alone on its Runner process fails too', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const loop = alone('gate', () => gate({ revision: 'abc123' }))
        const passed = yield* testLoop(loop, { input })

        const failed = yield* testLoop(loop, {
          input,
          verifications: { 'gate/verify': failing, 'gate/retry': failingAlone }
        })

        expect(ended(passed.result)).toEqual({ _tag: 'Gated', revision: 'abc123' })
        expect(ended(failed.result)).toEqual({
          _tag: 'GateFailed',
          reason: 'The checks fail at abc123, and again alone on its Runner process in a fresh checkout: test',
          revision: 'abc123'
        })
      })
    ))

  it('cut: Cut, NothingToRelease or VersionTaken, with semver from tags behind a scheme that gives no version', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const loop = (on?: string) =>
          alone('cut', () => cut({ input: {}, revision: 'gated-1', ...(on === undefined ? undefined : { on }) }))

        const script = { input, context: releaseContext, versions: { 'cut/version': tags } }

        const picked = yield* testLoop(loop(), { ...script, comparisons: { 'cut/contents': ahead(feature) } })
        const none = yield* testLoop(loop(), { ...script, comparisons: { 'cut/contents': ahead() } })

        const taken = yield* testLoop(loop('main'), {
          ...script,
          versions: { 'cut/version': { ...tags, next: {}, taken: { minor: 'v1.4.0' } } },
          comparisons: { 'cut/contents': ahead(feature) }
        })

        const unversioned = yield* testLoop(
          alone('cut', () => cut({ input: { scheme: 'mission-version' }, revision: 'gated-1' })),
          { ...script, comparisons: { 'cut/contents': ahead(feature) } }
        )

        expect(ended(picked.result)).toMatchObject({ _tag: 'Cut', tag: 'v1.4.0', previousTag: 'v1.3.2', bump: 'minor' })
        expect(ended(none.result)).toMatchObject({ _tag: 'NothingToRelease', tag: 'v1.3.2' })
        expect(ended(taken.result)).toMatchObject({ _tag: 'VersionTaken' })
        expect(taken.versionsLaunches[0]).toMatchObject({ revision: 'origin/main' })
        expect(ended(unversioned.result)).toMatchObject({ _tag: 'Cut', tag: 'v1.4.0', previousTag: 'v1.3.2' })
      })
    ))

  it('notes: Drafted from what the cut read, or redrafted from an edit', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const picked = new Cut({ tag: 'v1.4.0', previousTag: 'v1.3.2', changeRequests: [feature], unlinked: 0 })

        const run = yield* testLoop(
          alone('notes', () =>
            Effect.andThen(notes({ cut: picked, revision: 'gated-1' }), first =>
              notes({ cut: picked, revision: 'gated-1', redraft: { drafted: first, edit: 'Shorter' } })
            )
          ),
          { input, outputs: { 'notes/draft': drafted, 'notes#2/draft': { ...drafted, notes: '- Faster' } } }
        )

        expect(ended(run.result)).toEqual({ _tag: 'Drafted', title: drafted.title, notes: '- Faster' })
        expect(run.agentLaunches[0]?.prompt).toContain('Write the release notes for v1.4.0.')
        expect(run.agentLaunches[1]?.prompt).toContain('Asked: Shorter')
      })
    ))

  it('approve: Approved, Edit, or Rejected with the reason a person gave', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const loop = alone('approve', () => approve({ tag: 'v1.4.0', notes: drafted.notes, head: 'gated-1' }))

        const approved = yield* testLoop(loop, { input, fullAuto: true })

        const edit = yield* testLoop(loop, {
          input,
          answers: { 'approve/ask': 'edit', 'approve/edit': JSON.stringify({ notes: 'Drop the refund line' }) }
        })

        const rejected = yield* testLoop(loop, {
          input,
          answers: { 'approve/ask': 'reject', 'approve/reject-why': JSON.stringify({ reason: 'Not now' }) }
        })

        expect(ended(approved.result)).toEqual({ _tag: 'Approved' })
        expect(ended(edit.result)).toEqual({ _tag: 'Edit', edit: 'Drop the refund line' })
        expect(ended(rejected.result)).toEqual({ _tag: 'Rejected', reason: 'Not now' })
      })
    ))

  it('land: Landed at the merge, NothingToLand at the head landed on, or NotLanded', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const head = 'c'.repeat(40)
        const loop = alone('land', () => landStep({ source: 'release/next', target: 'main', gated: head }))

        const merged = yield* testLoop(loop, {
          input,
          children: { 'land/land': { status: 'landed', reason: 'Merged', revision: 'merge-1' } }
        })

        const nothing = yield* testLoop(loop, {
          input,
          children: { 'land/land': { status: 'nothing', reason: 'No difference' } },
          commits: { 'origin/main': head }
        })

        const stuck = yield* testLoop(loop, {
          input,
          children: { 'land/land': { status: 'busy', reason: 'Run r-1 works release/next' } }
        })

        expect(ended(merged.result)).toEqual({ _tag: 'Landed', revision: 'merge-1' })
        expect(ended(nothing.result)).toEqual({ _tag: 'NothingToLand', revision: head })
        expect(ended(stuck.result)).toEqual({ _tag: 'NotLanded', reason: 'Run r-1 works release/next' })
      })
    ))

  it('publish: Published, or TagTaken when the forge finds the tag elsewhere', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const loop = alone('publish', () =>
          publish({ tag: 'v1.4.0', revision: 'gated-1', title: 'Release 1.4.0', notes: drafted.notes })
        )

        const out = yield* testLoop(loop, { input, activities: host().activities })

        const taken = yield* testLoop(loop, {
          input,
          activities: {
            release: {
              run: () => Effect.fail(new StepFailed({ step: 'publish/tag', reason: 'TAG_ELSEWHERE: v1.4.0' }))
            }
          }
        })

        expect(ended(out.result)).toEqual({
          _tag: 'Published',
          tag: 'v1.4.0',
          revision: 'gated-1',
          url: 'https://code.example/acme/app/releases/v1.4.0'
        })
        expect(ended(taken.result)).toEqual({
          _tag: 'TagTaken',
          tag: 'v1.4.0',
          reason: 'TAG_ELSEWHERE: v1.4.0',
          releasedByOther: false
        })
      })
    ))

  it('deploy: Deployed, NotDeployed or DeployFailed, as the Deploy Loop ended', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const loop = alone('deploy', () => deployStep({ tag: 'v1.4.0', target: 'production' }))

        const ran = (status: string) =>
          testLoop(loop, { input, children: { 'deploy/deploy': deployed('v1.4.0', status) } })

        expect(ended((yield* ran('deployed')).result)).toMatchObject({ _tag: 'Deployed', status: 'deployed' })
        expect(ended((yield* ran('not_deployed')).result)).toMatchObject({ _tag: 'NotDeployed' })
        expect(ended((yield* ran('timed_out')).result)).toMatchObject({ _tag: 'DeployFailed', status: 'timed_out' })
      })
    ))

  it('deploy: shows a cut-off and rerun when its Deploy reruns after a Runner stop, and fails only when the rerun fails', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const deployAt = (commands: {
          readonly [step: string]:
            | { readonly status: 'interrupted' }
            | {
                readonly status: 'exited'
                readonly exitCode: number
                readonly lastLine: string
                readonly outputTail: string
                readonly durationMs: number
              }
        }) =>
          testLoop(deployLoop, {
            input: { tag: 'v1.4.0', target: 'production', previous: 'v1.3.2' },
            context: releaseContext,
            commands
          })

        const reran = yield* deployAt({
          'run/command': { status: 'interrupted' },
          'run/command:2': {
            status: 'exited',
            exitCode: 0,
            lastLine: 'kitman-deploy: deployed v1.4.0; /v1/health reports v1.4.0',
            outputTail: 'kitman-deploy: deployed v1.4.0; /v1/health reports v1.4.0',
            durationMs: 1000
          }
        })

        const { stored, activities } = host()

        const reranOutput = value(reran.result)

        const succeeded = yield* releaseRun({
          input: {},
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          verifications: { 'gate/verify': { revision: 'gated-1', tree: 't1', passed: true, checks: [] } },
          children: {
            'deploy/deploy': {
              status: reranOutput.status,
              reason: reranOutput.reason,
              tag: reranOutput.tag,
              target: reranOutput.target
            }
          },
          activities
        })

        expect(value(succeeded.result)).toMatchObject({
          status: 'deployed',
          tag: 'v1.4.0',
          reason: 'v1.4.0; /v1/health reports v1.4.0 (rerun after its Runner stopped)'
        })
        expect(stored.find(item => item.kind === 'release_report')?.text).toContain('rerun after its Runner stopped')

        const failedRerun = yield* deployAt({
          'run/command': { status: 'interrupted' },
          'run/command:2': {
            status: 'exited',
            exitCode: 1,
            lastLine: 'kitman-deploy: failed /v1/health stayed 503',
            outputTail: 'kitman-deploy: failed /v1/health stayed 503',
            durationMs: 1000
          }
        })

        const failedOutput = value(failedRerun.result)

        const failed = yield* releaseRun({
          input: {},
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'release' },
          verifications: { 'gate/verify': { revision: 'gated-1', tree: 't1', passed: true, checks: [] } },
          children: {
            'deploy/deploy': {
              status: failedOutput.status,
              reason: failedOutput.reason,
              tag: failedOutput.tag,
              target: failedOutput.target
            }
          },
          activities: host().activities
        })

        expect(value(failed.result)).toMatchObject({
          status: 'deploy_failed',
          tag: 'v1.4.0',
          reason: '/v1/health stayed 503 (rerun after its Runner stopped)'
        })
      })
    ))
})

describe('release in two halves', () => {
  const draft = {
    tag: 'v1.4.0',
    revision: 'gated-1',
    previousTag: 'v1.3.2',
    bump: 'minor',
    changeRequests: [feature, bug],
    unlinked: 0,
    title: drafted.title,
    notes: drafted.notes
  } as const

  const gatedAt = { 'gate/verify': { ...failing, revision: 'gated-1', passed: true, checks: [] } }

  it('stops after the notes with stopAfter, returning the tag, the revision and the notes, asking and tagging nothing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* releaseRun({
          input: { stopAfter: 'notes' },
          outputs: { 'notes/draft': drafted },
          verifications: gatedAt,
          activities
        })

        expect(value(run.result)).toMatchObject({
          status: 'drafted',
          tag: 'v1.4.0',
          revision: 'gated-1',
          drafted: draft
        })
        expect(run.steps.map(step => step.name)).toEqual([
          'gate/verify',
          'repository',
          'cut/version',
          'cut/contents',
          'notes/draft'
        ])
        expect(released).toEqual([])
        expect(stored).toEqual([])
      })
    ))

  it('goes on from approve with the drafted notes, asking nothing when the Run that started it approved them', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const run = yield* releaseRun({
          input: { drafted: draft, approvedByCaller: true },
          context: { startedBy: { kind: 'run', runId: 'set-1', attended: false } },
          verifications: gatedAt,
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0', revision: 'gated-1' })
        expect(run.steps.map(step => step.name)).toEqual([
          'gate/verify',
          'repository',
          'grant-order:ready',
          'ready/target',
          'release-notes',
          'grant-order',
          'deploy-target',
          'ready#2/target',
          'publish/prepare',
          'publish/tag',
          'repository:let-go',
          'deploy/deploy',
          'report'
        ])
        expect(released).toEqual([
          { tag: 'v1.4.0', revision: 'gated-1', title: 'Release 1.4.0', notes: drafted.notes, previousTag: 'v1.3.2' }
        ])
      })
    ))

  it('asks its own Question over drafted notes a person says another Run approved', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, activities } = host()

        const run = yield* releaseRun({
          input: { drafted: draft, approvedByCaller: true },
          context: { startedBy: { kind: 'person', userId: 'user-1', attended: true } },
          answers: { 'approve/ask': 'release' },
          verifications: gatedAt,
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0' })
        expect(run.steps.map(step => step.name).slice(0, 6)).toEqual([
          'gate/verify',
          'repository',
          'grant-order:ready',
          'ready/target',
          'approve/ask',
          'release-notes'
        ])
        expect(released).toHaveLength(1)
      })
    ))

  it('proves a drafted revision again, tagging nothing when its checks fail', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { released, stored, activities } = host()

        const run = yield* releaseRun({
          input: { drafted: draft, approvedByCaller: true },
          context: { startedBy: { kind: 'run', runId: 'set-1', attended: false } },
          verifications: {
            'gate/verify': { ...failing, revision: 'gated-1' },
            'gate/retry': { ...failingAlone, revision: 'gated-1' }
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'gate_failed', revision: 'gated-1' })
        expect(released).toEqual([])
        expect(stored.map(artifact => artifact.kind)).toEqual(['gate_code_failure'])
      })
    ))
})

describe('commands.release inside publish', () => {
  const proved = 'a'.repeat(40)
  const branchHead = 'b'.repeat(40)
  const otherCommit = 'c'.repeat(40)
  const newCommit = 'd'.repeat(40)

  const exited = (exitCode: number): CommandResult => ({
    status: 'exited',
    exitCode,
    lastLine: exitCode === 0 ? 'released' : 'failed',
    outputTail: exitCode === 0 ? 'released' : 'failed',
    durationMs: 25
  })

  const runWithCommand = (options: {
    readonly input?: { readonly [key: string]: Schema.Json }
    readonly prepare?: PrepareCommandReleaseResult
    readonly command?: CommandResult
    readonly verify?: CommandReleaseVerificationResult
  }) => {
    const h = host()

    const prepared: Array<{ readonly tag: string; readonly revision: string; readonly branch?: string | undefined }> =
      []

    const verified: Array<{
      readonly tag: string
      readonly revision: string
      readonly branch: string
      readonly preRunBranchHead: string | null
      readonly preRunTags: Readonly<Record<string, string>>
      readonly commandStatus: string
    }> = []

    const prepareResult: PrepareCommandReleaseResult = options.prepare ?? {
      status: 'ready',
      branch: 'main',
      preRunBranchHead: branchHead,
      preRunTags: { 'v1.3.2': branchHead }
    }

    const verifyResult: CommandReleaseVerificationResult = options.verify ?? {
      status: 'published',
      tag: 'v1.4.0',
      revision: proved,
      url: 'https://code.example/acme/app/releases/v1.4.0'
    }

    return Effect.gen(function* () {
      const run = yield* releaseRun({
        input: options.input ?? {},
        outputs: { 'notes/draft': drafted },
        answers: { 'approve/ask': 'Approve' },
        verifications: { 'gate/verify': { revision: proved, tree: 't1', passed: true, checks: [] } },
        commands: options.command === undefined ? {} : { 'publish/release': options.command },
        activities: {
          ...h.activities,
          release: {
            ...h.activities.release,
            prepareCommand: request =>
              Effect.sync(() => {
                prepared.push(request)

                return prepareResult
              }),
            verifyCommand: request =>
              Effect.sync(() => {
                verified.push(request)

                return verifyResult
              })
          }
        }
      })

      return { run, prepared, verified, released: h.released, stored: h.stored }
    })
  }

  it('falls through unchanged with zero command launches when commands.release is none', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, prepared, verified, released } = yield* runWithCommand({ prepare: { status: 'none' } })

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0', revision: proved })
        expect(prepared).toEqual([{ tag: 'v1.4.0', revision: proved }])
        expect(run.commandLaunches).toEqual([])
        expect(verified).toEqual([])
        expect(released).toHaveLength(1)
      })
    ))

  it('falls through unchanged to release host effect when commands.release is missing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, prepared, verified, released } = yield* runWithCommand({ command: { status: 'missing' } })

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0', revision: proved })
        expect(prepared).toEqual([{ tag: 'v1.4.0', revision: proved }])
        expect(verified).toEqual([])
        expect(released).toHaveLength(1)
        expect(run.commandLaunches).toEqual([
          {
            step: 'publish/release',
            run: 'release',
            revision: proved,
            release: { tag: 'v1.4.0', revision: proved, previousTag: 'v1.3.2' }
          }
        ])
      })
    ))

  it('refreshes prepareCommandRelease snapshot after grant-fallback approval before launching release:2', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const h = host()

        const prepareCalls: string[] = []

        const verifyRequests: Array<{
          readonly preRunBranchHead: string | null
          readonly commandStep?: string | undefined
        }> = []

        const freshHead = 'e'.repeat(40)

        const run = yield* releaseRun({
          input: {},
          outputs: { 'notes/draft': drafted },
          answers: { 'approve/ask': 'Approve', 'publish/grant-fallback:v1.4.0': 'Approve' },
          verifications: { 'gate/verify': { revision: proved, tree: 't1', passed: true, checks: [] } },
          commands: {
            'publish/release': scriptedFailure('grant required', 'DeliveryGrantRequired'),
            'publish/release:2': exited(0)
          },
          activities: {
            ...h.activities,
            release: {
              ...h.activities.release,
              prepareCommand: (_request, step) =>
                Effect.sync(() => {
                  prepareCalls.push(step)

                  return {
                    status: 'ready' as const,
                    branch: 'main',
                    preRunBranchHead: prepareCalls.length === 1 ? branchHead : freshHead,
                    preRunTags: prepareCalls.length === 1 ? { 'v1.3.2': branchHead } : { 'v1.3.2': freshHead }
                  }
                }),
              verifyCommand: request =>
                Effect.sync(() => {
                  verifyRequests.push({
                    preRunBranchHead: request.preRunBranchHead,
                    commandStep: request.commandStep
                  })

                  return { status: 'published' as const, tag: 'v1.4.0', revision: proved }
                })
            }
          }
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0', revision: proved })
        expect(prepareCalls).toEqual(['publish/prepare', 'publish/prepare:2'])
        expect(run.commandLaunches.map(launch => launch.step)).toEqual(['publish/release', 'publish/release:2'])
        expect(verifyRequests).toEqual([{ preRunBranchHead: freshHead, commandStep: 'publish/release:2' }])
        expect(h.released).toEqual([])
      })
    ))

  it('rejects a pre-existing tag as TagTaken before invoking commands.release', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, prepared, verified, released } = yield* runWithCommand({
          input: { tag: 'v1.4.0' },
          prepare: {
            status: 'taken',
            tag: 'v1.4.0',
            reason: 'TAG_ELSEWHERE: tag "v1.4.0" already points at ' + otherCommit,
            releasedByOther: false
          }
        })

        expect(value(run.result)).toMatchObject({
          status: 'version_taken',
          tag: 'v1.4.0',
          reason: expect.stringContaining('TAG_ELSEWHERE')
        })
        expect(prepared).toEqual([{ tag: 'v1.4.0', revision: proved }])
        expect(run.commandLaunches).toEqual([])
        expect(verified).toEqual([])
        expect(released).toEqual([])
        expect(run.childLaunches).toEqual([])
      })
    ))

  it('stops before invoking commands.release when pre-run snapshot is unverifiable', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, verified, released } = yield* runWithCommand({
          prepare: {
            status: 'unverifiable',
            tag: 'v1.4.0',
            reason: 'Unable to snapshot forge state before releasing "v1.4.0"',
            detail: 'forge 503'
          }
        })

        expect(Exit.isFailure(run.result)).toBe(true)
        expect(String(Exit.isFailure(run.result) ? run.result.cause : '')).toContain('forge 503')
        expect(run.commandLaunches).toEqual([])
        expect(verified).toEqual([])
        expect(released).toEqual([])
        expect(run.childLaunches).toEqual([])
      })
    ))

  it('succeeds and deploys when commands.release pushes the tag at the proved revision, never calling writer.publish', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, verified, released } = yield* runWithCommand({
          command: exited(0),
          verify: {
            status: 'published',
            tag: 'v1.4.0',
            revision: proved,
            url: 'https://code.example/acme/app/releases/v1.4.0'
          }
        })

        expect(value(run.result)).toMatchObject({
          status: 'deployed',
          tag: 'v1.4.0',
          revision: proved,
          url: 'https://code.example/acme/app/releases/v1.4.0'
        })
        expect(run.commandLaunches).toEqual([
          {
            step: 'publish/release',
            run: 'release',
            revision: proved,
            release: { tag: 'v1.4.0', revision: proved, previousTag: 'v1.3.2' }
          }
        ])
        expect(verified).toEqual([
          expect.objectContaining({
            tag: 'v1.4.0',
            revision: proved,
            branch: 'main',
            preRunBranchHead: branchHead,
            preRunTags: { 'v1.3.2': branchHead },
            commandStatus: 'succeeded',
            commandStep: 'publish/release'
          })
        ])
        expect(released).toEqual([])
        expect(run.childLaunches).toHaveLength(1)
      })
    ))

  it('stops before deployPublished when commands.release fails before pushing the tag', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, verified, released } = yield* runWithCommand({
          command: exited(1),
          verify: {
            status: 'tag-missing',
            tag: 'v1.4.0',
            reason: 'Release tag "v1.4.0" was not found on the forge after the release command ran'
          }
        })

        expect(verified[0]?.commandStatus).toBe('failed')
        expect(Exit.isFailure(run.result)).toBe(true)
        expect(String(Exit.isFailure(run.result) ? run.result.cause : '')).toContain('was not found on the forge')
        expect(released).toEqual([])
        expect(run.childLaunches).toEqual([])
      })
    ))

  it('stops before deployPublished on command-failed-after-push so retry uses continues without re-running commands.release', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, verified, released } = yield* runWithCommand({
          command: exited(1),
          verify: {
            status: 'command-failed-after-push',
            commandStatus: 'failed',
            tag: 'v1.4.0',
            revision: proved,
            reason: `The release command failed after pushing tag "v1.4.0" at ${proved}`
          }
        })

        expect(verified[0]?.commandStatus).toBe('failed')
        expect(Exit.isFailure(run.result)).toBe(true)
        expect(String(Exit.isFailure(run.result) ? run.result.cause : '')).toContain(
          `failed after pushing tag "v1.4.0" at ${proved}`
        )
        expect(released).toEqual([])
        expect(run.childLaunches).toEqual([])

        // Retry continues directly from the recorded release without re-cutting or re-running commands.release.
        const continued = yield* releaseRun({
          input: { continues: { runId: 'r-prev', tag: 'v1.4.0', revision: proved } },
          activities: host().activities
        })

        expect(value(continued.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0', revision: proved })
        expect(continued.commandLaunches).toEqual([])
        expect(continued.childLaunches).toHaveLength(1)
      })
    ))

  it.each([
    {
      name: 'tag missing after exit 0',
      verify: {
        status: 'tag-missing' as const,
        tag: 'v1.4.0',
        reason: 'Release tag "v1.4.0" was not found on the forge after the release command ran'
      },
      expected: 'was not found on the forge'
    },
    {
      name: 'wrong revision violation',
      verify: {
        status: 'violation' as const,
        tag: 'v1.4.0',
        violations: [
          { kind: 'wrong-revision' as const, tag: 'v1.4.0', expectedRevision: proved, actualRevision: otherCommit }
        ],
        reason: `Release verification failed for "v1.4.0": tag "v1.4.0" points at ${otherCommit}, expected ${proved}`
      },
      expected: `points at ${otherCommit}, expected ${proved}`
    },
    {
      name: 'moved default branch violation',
      verify: {
        status: 'violation' as const,
        tag: 'v1.4.0',
        violations: [
          { kind: 'branch-moved' as const, branch: 'main', expectedHead: branchHead, actualHead: newCommit }
        ],
        reason: `Release verification failed for "v1.4.0": branch "main" moved from ${branchHead} to ${newCommit}`
      },
      expected: `branch "main" moved from ${branchHead} to ${newCommit}`
    },
    {
      name: 'extra tag on proved/new commit violation',
      verify: {
        status: 'violation' as const,
        tag: 'v1.4.0',
        violations: [{ kind: 'extra-tag' as const, tags: [{ name: 'v1.4.0-extra', revision: proved }] }],
        reason: `Release verification failed for "v1.4.0": unexpected extra tag(s): v1.4.0-extra (${proved})`
      },
      expected: 'unexpected extra tag(s): v1.4.0-extra'
    },
    {
      name: 'unverifiable forge state',
      verify: {
        status: 'unverifiable' as const,
        tag: 'v1.4.0',
        reason: 'Unable to verify release tag "v1.4.0" on the forge',
        detail: 'listTags timed out'
      },
      expected: 'listTags timed out'
    }
  ])('stops before deployPublished on $name with exact reason', ({ verify, expected }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, released } = yield* runWithCommand({ command: exited(0), verify })

        expect(Exit.isFailure(run.result)).toBe(true)
        expect(String(Exit.isFailure(run.result) ? run.result.cause : '')).toContain(expected)
        expect(released).toEqual([])
        expect(run.childLaunches).toEqual([])
      })
    )
  )

  it('ignores unrelated new tag (verified published) and deploys, omitting empty url from report', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, released, stored } = yield* runWithCommand({
          command: exited(0),
          verify: { status: 'published', tag: 'v1.4.0', revision: proved }
        })

        expect(value(run.result)).toMatchObject({ status: 'deployed', tag: 'v1.4.0', revision: proved })
        expect(released).toEqual([])
        expect(run.childLaunches).toHaveLength(1)
        const report = stored.find(artifact => artifact.kind === 'release_report')

        expect(report?.data).not.toHaveProperty('url')
      })
    ))

  it('runs post-run check on Runner interrupted without re-running commands.release', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, verified, released } = yield* runWithCommand({
          command: { status: 'interrupted' },
          verify: {
            status: 'command-failed-after-push',
            commandStatus: 'interrupted',
            tag: 'v1.4.0',
            revision: proved,
            reason: `The release command was interrupted after pushing tag "v1.4.0" at ${proved}`
          }
        })

        expect(run.commandLaunches).toHaveLength(1)
        expect(verified[0]?.commandStatus).toBe('interrupted')
        expect(Exit.isFailure(run.result)).toBe(true)
        expect(String(Exit.isFailure(run.result) ? run.result.cause : '')).toContain('was interrupted after pushing')
        expect(released).toEqual([])
        expect(run.childLaunches).toEqual([])
      })
    ))
})
