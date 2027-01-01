import { describe, expect, it } from 'bun:test'
import {
  defineLoop,
  mergeTurnResource,
  type MergeQueue,
  type MergeResult,
  type PipelineStatus,
  scriptedFailure,
  StepFailed,
  testLoop,
  type VerifyResult
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { ForgeClient } from '../../../apps/api/src/forge-gateway/client'
import { DeliveryForge } from '../../../apps/api/src/forge-gateway/forge'
import { forgeProvider } from '../../../apps/api/src/forge-gateway/provider'
import { mergeQueueOn } from '../../../apps/api/src/services/forge-writes.service'
import conductor, { stopLeftToPerson } from './conductor'
import { timedOutAt } from './overload.test-support'
import { type Baton, Car, TrainGate, trainTested, TrainTested, TrainOff, TrainTargetRed } from './train'

const sha = (digit: string) => digit.repeat(40)

const car = (digit: string): Car => ({ changeRequestId: `cr-${digit}`, head: sha(digit) })

const branch = 'kitman/train/main'

const targetHead = sha('0')

/** The train's revision once it has its first `count` cars. */
const upTo = (count: number) => `${count}`.padStart(40, 'e')

const built = (cars: readonly Car[]) => ({
  target: targetHead,
  revision: upTo(cars.length),
  cars: cars.map(({ head }, index) => ({ head, revision: upTo(index + 1) })),
  left: []
})

const verified = (revision: string, failed: readonly string[], checks = ['quality']): VerifyResult => ({
  revision,
  tree: revision,
  passed: failed.length === 0,
  checks: checks.map(name => ({
    name,
    command: `bun run ${name}`,
    status: failed.includes(name) ? ('failed' as const) : ('passed' as const),
    preExisting: false,
    durationMs: 1,
    evidenceId: `evidence-${name}`,
    ...(failed.includes(name) ? { failedTests: ['a.test.ts > parses'] } : undefined)
  }))
})

const jobs = (status: 'success' | 'failed' | 'running', name = 'test') => [{ name, status }]

const branchEnded = (revision: string) => ({
  type: 'branch.pipeline',
  payload: { branch, head: revision, status: 'success', passed: true }
})

const onRunner: TrainGate = { forge: false, checks: ['quality'] }

const onForge: TrainGate = { forge: true, checks: [] }

/** Runs `trainTested` alone. */
const testing = async (
  cars: readonly Car[],
  gate: TrainGate,
  script: Omit<Parameters<typeof testLoop>[1], 'input'> = {}
) => {
  const loop = defineLoop({
    id: 'train-of',
    version: '1.0.0',
    title: 'Train',
    description: 'Tests one train.',
    intent: { goal: 'Test a train.', doneWhen: ['It says what may land.'] },
    input: Schema.Struct({ cars: Schema.Array(Car), gate: TrainGate }),
    output: Schema.Struct({ tested: Schema.Union([TrainTested, TrainTargetRed, TrainOff]) }),
    checkout: 'read',
    agents: { reviewer: 'reviewer' },
    capabilities: ['agent_work', 'merge_change_request', 'read_change_request', 'verify'],
    run: input => Effect.map(trainTested({ target: 'main', ...input }), tested => ({ tested }))
  })

  const run = await Effect.runPromise(
    testLoop(loop, {
      ...script,
      trains: { 'trainTested/build': built(cars), ...script.trains },
      input: { cars, gate }
    })
  )

  if (!Exit.isSuccess(run.result)) throw new Error(String(run.result.cause))

  return { ...run, tested: run.result.value.tested }
}

/** A PM drives the Task, so it takes on a stop and no person is asked. */
const pmDrives = { stopLeftToPerson: stopLeftToPerson.succeeded(false) }

const names = (run: { readonly steps: readonly { readonly name: string }[] }) => run.steps.map(step => step.name)

describe('a train', () => {
  const eight = ['1', '2', '3', '4', '5', '6', '7', '8'].map(car)

  it('runs the Runner checks once for the whole train where the forge runs no CI', async () => {
    const run = await testing(eight, onRunner, {
      verifications: { 'trainTested/trainChecked/trainVerified/verify': verified(upTo(8), []) }
    })

    expect(run.tested).toMatchObject({ _tag: 'TrainTested', targetHead, riders: eight })
    expect(run.trainLaunches).toEqual([
      { step: 'trainTested/build', branch, target: 'main', heads: eight.map(({ head }) => head) }
    ])
    expect(run.verifyLaunches).toEqual([expect.objectContaining({ revision: upTo(8), checks: ['quality'] })])
  })

  it('watches the forge check the train and runs nothing on a Runner', async () => {
    const run = await testing(eight.slice(0, 2), onForge, {
      hostSteps: {
        'trainTested/trainChecked/trainWatched/read:1': { head: upTo(2), status: 'running', jobs: jobs('running') },
        'trainTested/trainChecked/trainWatched/read:2': { head: upTo(2), status: 'success', jobs: jobs('success') }
      },
      events: { 'trainTested/trainChecked/trainWatched/ended:1': branchEnded(upTo(2)) }
    })

    expect(run.tested).toMatchObject({ _tag: 'TrainTested', riders: eight.slice(0, 2) })
    expect(run.verifyLaunches).toEqual([])
  })

  it('does not take the first checks to pass for the whole pipeline before one ended', async () => {
    const run = await testing(eight.slice(0, 2), onForge, {
      hostSteps: {
        'trainTested/trainChecked/trainWatched/read:1': { head: upTo(2), status: 'success', jobs: jobs('success') },
        'trainTested/trainChecked/trainWatched/read:2': {
          head: upTo(2),
          status: 'failed',
          jobs: [...jobs('success'), ...jobs('failed', 'e2e')]
        }
      },
      events: { 'trainTested/trainChecked/trainWatched/ended:1': branchEnded(upTo(2)) }
    })

    expect(run.tested).toMatchObject({ _tag: 'TrainOff' })
    expect(names(run)).toContain('trainTested/trainRechecked/rerun')
  })

  describe('with a check the target does not require failing on the train alone', () => {
    const two = eight.slice(0, 2)
    const at = 'trainTested/trainChecked/trainWatched'
    const unrequired = { head: upTo(2), checks: ['e2e'] }

    const read = (status: 'running' | 'success' | 'failed', count = 2) => ({
      head: upTo(count),
      status: 'failed' as const,
      jobs: [...jobs(status), ...jobs('failed', 'e2e')],
      unrequired: { checks: ['e2e'], status }
    })

    it('lands the train and names the check, once the required ones pass', async () => {
      const run = await testing(two, onForge, {
        hostSteps: { [`${at}/read:1`]: read('running'), [`${at}/read:2`]: read('success') },
        events: { [`${at}/ended:1`]: branchEnded(upTo(2)) }
      })

      expect(run.tested).toMatchObject({ _tag: 'TrainTested', riders: two, unrequired })
      expect(run.tested).not.toHaveProperty('evicted')
      expect(names(run)).not.toContain('trainTested/trainRechecked/rerun')
    })

    it('names it after the Runner passes what it runs beside the forge, a flake among it', async () => {
      const run = await testing(
        two,
        { forge: true, checks: ['history'] },
        {
          hostSteps: { [`${at}/read:1`]: read('success'), [`${at}/read:2`]: read('success') },
          events: { [`${at}/ended:1`]: branchEnded(upTo(2)) },
          verifications: {
            'trainTested/trainChecked/trainVerified/verify': verified(upTo(2), ['history'], ['history']),
            'trainTested/trainRechecked/trainVerified/verify': verified(upTo(2), [], ['history'])
          }
        }
      )

      expect(run.tested).toMatchObject({ riders: two, unrequired })
    })

    it('blames only the required check for a train that fails both, and halves past the other', async () => {
      const half = 'trainTested/prefixChecked/trainChecked/trainWatched'
      const again = 'trainTested/trainRechecked/trainChecked/trainWatched'

      const run = await testing(two, onForge, {
        trains: { 'trainTested/prefixChecked/build': built(two.slice(0, 1)) },
        hostSteps: {
          [`${at}/read:1`]: read('failed'),
          [`${again}/read:1`]: read('failed'),
          [`${again}/read:2`]: read('failed'),
          'trainTested/trainTargetChecked/target': {
            head: targetHead,
            status: 'failed',
            jobs: [...jobs('success'), ...jobs('failed', 'e2e')]
          },
          [`${half}/read:1`]: read('running', 1),
          [`${half}/read:2`]: read('success', 1)
        },
        events: {
          [`${again}/ended:1`]: branchEnded(upTo(2)),
          [`${half}/ended:1`]: branchEnded(upTo(1))
        }
      })

      expect(run.tested).toMatchObject({
        _tag: 'TrainTested',
        riders: [two[0]],
        unrequired: { head: upTo(1), checks: ['e2e'] },
        evicted: { ...two[1], why: expect.not.stringContaining('e2e') }
      })
    })
  })

  it('runs only the checks that read the target on a Runner beside forge CI, less one the forge ran', async () => {
    const run = await testing(
      eight.slice(0, 2),
      { forge: true, checks: ['migration-history', 'test'] },
      {
        hostSteps: {
          'trainTested/trainChecked/trainWatched/read:1': { head: upTo(2), status: 'running', jobs: jobs('running') },
          'trainTested/trainChecked/trainWatched/read:2': { head: upTo(2), status: 'success', jobs: jobs('success') }
        },
        events: { 'trainTested/trainChecked/trainWatched/ended:1': branchEnded(upTo(2)) },
        verifications: {
          'trainTested/trainChecked/trainVerified/verify': verified(upTo(2), [], ['migration-history'])
        }
      }
    )

    expect(run.tested._tag).toBe('TrainTested')
    expect(run.verifyLaunches.map(({ checks }) => checks)).toEqual([['migration-history']])
  })

  it("runs a Runner check in the gate's tier on the train, and whole at the target, which no change affects", async () => {
    const watched = 'trainWatched/read:1'
    const passing = { head: upTo(2), status: 'success', jobs: jobs('success') }

    const run = await testing(
      eight.slice(0, 2),
      { forge: true, checks: ['history'], tier: 'landing' },
      {
        hostSteps: {
          [`trainTested/trainChecked/${watched}`]: passing,
          'trainTested/trainChecked/trainWatched/read:2': passing,
          'trainTested/trainTargetChecked/target': { head: targetHead, status: 'success', jobs: jobs('success') }
        },
        events: { 'trainTested/trainChecked/trainWatched/ended:1': branchEnded(upTo(2)) },
        verifications: {
          'trainTested/trainChecked/trainVerified/verify': verified(upTo(2), ['history'], ['history']),
          'trainTested/trainRechecked/trainVerified/verify': verified(upTo(2), ['history'], ['history']),
          'trainTested/trainTargetChecked/trainVerified/verify': verified(targetHead, [], ['history']),
          'trainTested/prefixChecked/trainVerified/verify': verified(upTo(1), [], ['history'])
        }
      }
    )

    expect(run.tested).toMatchObject({ _tag: 'TrainTested', evicted: car('2') })
    expect(run.verifyLaunches.map(({ revision, tier }) => [revision, tier])).toEqual([
      [upTo(2), 'landing'],
      [upTo(2), 'landing'],
      [targetHead, undefined],
      [upTo(1), 'landing']
    ])
  })

  it('says no train can be checked where the forge runs nothing on its branch', async () => {
    const run = await testing(eight.slice(0, 2), onForge, {
      hostSteps: { 'trainTested/trainChecked/trainWatched/read:1': { head: upTo(2), status: 'none', jobs: [] } }
    })

    expect(run.tested).toMatchObject({ _tag: 'TrainOff', single: true })
    expect(run.verifyLaunches).toEqual([])
  })

  it('lands the whole train when what failed was a flake', async () => {
    const run = await testing(eight, onRunner, {
      verifications: {
        'trainTested/trainChecked/trainVerified/verify': verified(upTo(8), ['quality']),
        'trainTested/trainRechecked/trainVerified/verify': verified(upTo(8), [])
      }
    })

    expect(run.tested).toMatchObject({ riders: eight })
    expect(run.tested).not.toHaveProperty('evicted')
    expect(run.verifyLaunches.at(-1)).toMatchObject({ rerunFailed: true })
  })

  it('blames no ChangeRequest for a failure the target has at its own head', async () => {
    const run = await testing(eight, onRunner, {
      verifications: {
        'trainTested/trainChecked/trainVerified/verify': verified(upTo(8), ['quality']),
        'trainTested/trainRechecked/trainVerified/verify': verified(upTo(8), ['quality']),
        'trainTested/trainTargetChecked/trainVerified/verify': verified(targetHead, ['quality'])
      }
    })

    expect(run.tested).toMatchObject({ _tag: 'TrainTargetRed', targetHead, checks: ['quality'] })
    expect(names(run).some(name => name.includes('prefixChecked'))).toBe(false)
  })

  const stoppedOnRunner = (revision: string): VerifyResult => {
    const failed = verified(revision, ['quality'])

    return {
      ...failed,
      checks: failed.checks.map(check => ({ ...check, failedTests: [], outputTail: 'No such container: 4f1c' }))
    }
  }

  const stoppedByRunner = { stopped: ['quality'], summary: "The Runner's Docker removed the job's containers" }

  const infrastructure = {
    _tag: 'TrainOff',
    reason:
      'The Runner kept the failing job from judging the code, an infrastructure failure: Docker failed to start or keep the job container running'
  }

  const quality = 'trainTested/trainChecked/trainVerified/verify'

  it('checks a train again alone, on its turn, when it only timed out on an overloaded Runner', async () => {
    const run = await testing(eight, onRunner, {
      verifications: {
        [quality]: timedOutAt(60, verified(upTo(8), ['quality'])),
        [`${quality}-alone`]: verified(upTo(8), [])
      }
    })

    expect(run.tested).toMatchObject({ _tag: 'TrainTested', riders: eight })
    expect(run.tested).not.toHaveProperty('evicted')
    expect(run.verifyLaunches).toMatchObject([
      { step: quality },
      {
        step: `${quality}-alone`,
        revision: upTo(8),
        checks: ['quality'],
        rerunFailed: true,
        resourceClass: 'exclusive'
      }
    ])
  })

  it('names the overload, blaming nobody, when the train times out alone on a Runner that stays overloaded', async () => {
    const slow = timedOutAt(60, verified(upTo(8), ['quality']))
    const run = await testing(eight, onRunner, { verifications: { [quality]: slow, [`${quality}-alone`]: slow } })

    expect(run.tested).toMatchObject({
      _tag: 'TrainOff',
      reason:
        'The Runner kept the failing job from judging the code, an infrastructure failure: its tests only ran past their time limits, likely because the Runner was overloaded, at a load of 60 on 24 cores'
    })
    expect(run.verifyLaunches).toHaveLength(2)
  })

  it('blames a ChangeRequest that times out alone, whatever load the work before it left', async () => {
    const recheck = 'trainTested/trainRechecked/trainVerified/verify'
    const slowAlone = timedOutAt(60, verified(upTo(2), ['quality']), { aloneAt: 12 })

    const run = await testing(eight.slice(0, 2), onRunner, {
      verifications: {
        [quality]: timedOutAt(60, verified(upTo(2), ['quality'])),
        [`${quality}-alone`]: slowAlone,
        [recheck]: slowAlone,
        'trainTested/trainTargetChecked/trainVerified/verify': verified(targetHead, []),
        'trainTested/prefixChecked/trainVerified/verify': verified(upTo(1), [])
      }
    })

    expect(run.tested).toMatchObject({ _tag: 'TrainTested', evicted: car('2') })
  })

  it('checks a train again alone when the target times out there too, as that fails a train as well', async () => {
    const slow = timedOutAt(60, verified(upTo(8), ['quality']))
    const shared = { ...slow, passed: true, checks: slow.checks.map(check => ({ ...check, preExisting: true })) }

    const run = await testing(eight, onRunner, {
      verifications: { [quality]: shared, [`${quality}-alone`]: verified(upTo(8), []) }
    })

    expect(run.tested).toMatchObject({ _tag: 'TrainTested', riders: eight })
  })

  it('takes a time-out for the change where the Runner had cores to spare, or another check failed too', async () => {
    const idle = timedOutAt(12, verified(upTo(8), ['quality']))

    const mixed = timedOutAt(60, verified(upTo(8), ['quality', 'lint'], ['quality', 'lint']))

    const lintFails = {
      ...mixed,
      checks: mixed.checks.map(({ timedOut, ...check }) =>
        check.name === 'lint' || timedOut === undefined ? check : { ...check, timedOut }
      )
    }

    const onBusyHost = timedOutAt(60, verified(upTo(8), ['quality']), { machineCores: 64 })

    for (const result of [idle, lintFails, onBusyHost]) {
      const run = await testing(eight, onRunner, { verifications: { [quality]: result } })

      expect(run.verifyLaunches.map(({ step }) => step)).not.toContain(`${quality}-alone`)
    }
  })

  it('goes on without a train the Runner stopped the checks of, blaming nobody', async () => {
    const run = await testing(eight, onRunner, {
      verifications: { 'trainTested/trainChecked/trainVerified/verify': stoppedOnRunner(upTo(8)) },
      outputs: { 'trainTested/trainChecked/trainVerified/runnerStopped/runner-stopped': stoppedByRunner }
    })

    expect(run.tested).toMatchObject(infrastructure)
    expect(run.verifyLaunches).toHaveLength(1)
  })

  it('calls neither the target red nor a ChangeRequest to blame when the Runner stopped the check at the target', async () => {
    const run = await testing(eight, onRunner, {
      verifications: {
        'trainTested/trainChecked/trainVerified/verify': verified(upTo(8), ['quality']),
        'trainTested/trainRechecked/trainVerified/verify': verified(upTo(8), ['quality']),
        'trainTested/trainTargetChecked/trainVerified/verify': stoppedOnRunner(targetHead)
      },
      outputs: { 'trainTested/trainTargetChecked/trainVerified/runnerStopped/runner-stopped': stoppedByRunner }
    })

    expect(run.tested).toMatchObject(infrastructure)
    expect(names(run).some(name => name.includes('prefixChecked'))).toBe(false)
  })

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('finds ChangeRequest %i of 8 breaking the train in three halvings', async bad => {
    const fails = (count: number) => (count >= bad ? ['quality'] : [])
    const probes: number[] = []
    let [low, high] = [0, 8]

    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2)

      probes.push(middle)

      if (middle >= bad) high = middle
      else low = middle
    }

    const run = await testing(eight, onRunner, {
      verifications: {
        'trainTested/trainChecked/trainVerified/verify': verified(upTo(8), ['quality']),
        'trainTested/trainRechecked/trainVerified/verify': verified(upTo(8), ['quality']),
        'trainTested/trainTargetChecked/trainVerified/verify': verified(targetHead, []),
        ...Object.fromEntries(
          probes.map((count, index) => [
            `trainTested/prefixChecked${index === 0 ? '' : `#${index + 1}`}/trainVerified/verify`,
            verified(upTo(count), fails(count))
          ])
        )
      }
    })

    expect(run.tested).toMatchObject({
      _tag: 'TrainTested',
      riders: eight.slice(0, bad - 1),
      evicted: { ...car(String(bad)), why: expect.stringContaining('quality: a.test.ts > parses') }
    })
    expect(run.verifyLaunches.slice(3).map(({ revision }) => revision)).toEqual(probes.map(upTo))
    // Each prefix is a commit the train already has, so nothing is built or pushed again.
    expect(run.trainLaunches).toHaveLength(1)
  })

  it('has the forge check half a failing train by building it that far, running nothing on a Runner', async () => {
    const two = eight.slice(0, 2)
    const failed = { head: upTo(2), status: 'failed', jobs: jobs('failed') }
    const half = 'trainTested/prefixChecked'

    const run = await testing(two, onForge, {
      trains: { [`${half}/build`]: built(two.slice(0, 1)) },
      hostSteps: {
        'trainTested/trainChecked/trainWatched/read:1': failed,
        'trainTested/trainRechecked/trainChecked/trainWatched/read:1': failed,
        'trainTested/trainRechecked/trainChecked/trainWatched/read:2': failed,
        'trainTested/trainTargetChecked/target': { head: targetHead, status: 'success', jobs: jobs('success') },
        [`${half}/trainChecked/trainWatched/read:1`]: { head: upTo(1), status: 'running', jobs: jobs('running') },
        [`${half}/trainChecked/trainWatched/read:2`]: { head: upTo(1), status: 'success', jobs: jobs('success') }
      },
      events: {
        'trainTested/trainRechecked/trainChecked/trainWatched/ended:1': branchEnded(upTo(2)),
        [`${half}/trainChecked/trainWatched/ended:1`]: branchEnded(upTo(1))
      }
    })

    expect(run.tested).toMatchObject({ riders: [two[0]], evicted: two[1] })
    expect(run.trainLaunches.map(({ heads }) => heads.length)).toEqual([2, 1])
    expect(run.verifyLaunches).toEqual([])
  })

  it('goes on without a train whose failed checks the forge refuses to run again', async () => {
    const run = await testing(eight.slice(0, 2), onForge, {
      hostSteps: {
        'trainTested/trainChecked/trainWatched/read:1': { head: upTo(2), status: 'failed', jobs: jobs('failed') },
        'trainTested/trainRechecked/rerun': scriptedFailure('No permission actions=write', 'step_refused')
      }
    })

    expect(run.tested).toMatchObject({
      _tag: 'TrainOff',
      reason: expect.stringContaining('No permission actions=write'),
      rerunRefused: true
    })
  })

  it('leaves a ChangeRequest that conflicts with the ones before it for a later train', async () => {
    const [first, second, third] = [car('1'), car('2'), car('3')]

    const run = await testing([first, second, third], onRunner, {
      trains: {
        'trainTested/build': {
          ...built([first, third]),
          left: [{ head: second.head, reason: 'conflicts', files: ['a.ts'] }]
        }
      },
      verifications: { 'trainTested/trainChecked/trainVerified/verify': verified(upTo(2), []) }
    })

    expect(run.tested).toMatchObject({ riders: [first, third] })
    expect(run.tested).not.toHaveProperty('evicted')
  })

  it('goes on without a train when none could be built', async () => {
    const run = await testing(eight, onRunner, { trains: { 'trainTested/build': scriptedFailure('No Runner') } })

    expect(run.tested).toMatchObject({ _tag: 'TrainOff', reason: 'The train could not be built: No Runner' })
  })
})

const resource = mergeTurnResource('repo-1', 'main')

/** A ChangeRequest whose pipeline ran on a Runner and passed, approved at its head. */
const readyAt = (head: string): PipelineStatus => ({
  head,
  status: 'success',
  source: 'reported',
  jobs: [],
  runnerChecks: ['quality'],
  approved: head,
  repository: 'repo-1',
  conflicts: false,
  needsRebase: false
})

const inLine = 'looked/mergedOnTurn/landedInLine'

type Script = Parameters<typeof testLoop>[1]

/** Runs Conductor on `own` to its merge, granted the turn with `handed`, with `line` waiting behind it. */
const conducting = async (
  own: Car,
  {
    handed,
    line = [],
    merge = { status: 'merged', revision: sha('a') },
    reads = [readyAt(own.head)],
    input,
    ...script
  }: Omit<Script, 'input'> & {
    readonly handed?: Baton | undefined
    readonly line?: readonly Car[]
    /** Each merge's result in turn, the last one repeating. */
    readonly merge?: MergeResult | readonly (MergeResult | StepFailed)[]
    readonly reads?: readonly PipelineStatus[]
    readonly input?: {
      readonly level?: boolean
      readonly merge?: boolean
      readonly hold?: boolean
    }
  } = {}
) => {
  const merges: unknown[] = []
  const comments: string[] = []
  const artifacts: { readonly title: string }[] = []
  const hands: unknown[] = []
  const offers: unknown[] = []
  let read = 0

  const run = await Effect.runPromise(
    testLoop(conductor, {
      steps: pmDrives,
      ...script,
      input: { changeRequestId: own.changeRequestId, branch: 'main', merge: true, offersBackports: false, ...input },
      context: { continuing: undefined, team: undefined, releaseTrigger: { trigger: 'manual', layer: 'workspace' } },
      claimed: request =>
        Effect.sync(() => {
          if (request.step.endsWith('/landed/turn')) return undefined

          if (request.action === 'let_go') {
            hands.push(request.hand)

            return undefined
          }

          offers.push(request.offer)

          return { status: 'granted' as const, resource, ...(handed === undefined ? undefined : { handed }) }
        }),
      hostSteps: {
        [`${inLine}/line`]: {
          waiting: line.map(({ changeRequestId, head }) => ({
            runId: `run-${changeRequestId}`,
            changeRequestId,
            offer: { head }
          }))
        },
        [`${inLine}/target`]: { head: targetHead, status: 'none', jobs: [] },
        ...script.hostSteps
      },
      activities: {
        changeRequestRead: {
          pipeline: request =>
            Effect.sync(() => {
              const at = (index: number) => reads[Math.min(index, reads.length - 1)] ?? readyAt(own.head)

              // Asks only what the forge requires, of the ChangeRequest as it was last read.
              if (request.forgeChecksRequired === true) return at(Math.max(read - 1, 0))

              const { forgeChecksRequired: _, ...pipeline } = at(read++)

              return pipeline
            }),
          reviewThreads: () => Effect.succeed({ threads: [] })
        },
        comment: { run: request => Effect.sync(() => void comments.push(request.body)) },
        artifact: {
          run: request =>
            Effect.sync(() => {
              artifacts.push(request)

              return { artifactId: `artifact-${artifacts.length}` }
            })
        },
        mergeChangeRequest: {
          run: request =>
            Effect.suspend((): Effect.Effect<MergeResult, StepFailed> => {
              merges.push(request)
              const results = [merge].flat()
              const result = results[Math.min(merges.length, results.length) - 1] ?? { status: 'conflict' }

              return result instanceof StepFailed ? Effect.fail(result) : Effect.succeed(result)
            })
        }
      }
    })
  )

  if (!Exit.isSuccess(run.result)) throw new Error(String(run.result.cause))

  return { ...run, output: run.result.value, merges, comments, artifacts, hands, offers }
}

describe('Conductor in line for its target', () => {
  const [one, two, three] = [car('1'), car('2'), car('3')]

  it('merges alone at once when nobody else is ready, building and checking nothing', async () => {
    const run = await conducting(one)

    expect(run.output).toMatchObject({ status: 'merged', revision: sha('a') })
    expect(run.offers).toEqual([{ head: one.head }])
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: one.head }])
    expect(run.trainLaunches).toEqual([])
    expect(run.verifyLaunches).toEqual([])
    expect(run.hands).toEqual([undefined])
  })

  it('checks those ready behind it with it, lands itself and hands the rest on', async () => {
    const run = await conducting(one, {
      line: [two, three],
      trains: { [`${inLine}/trainTested/build`]: built([one, two, three]) },
      verifications: { [`${inLine}/trainTested/trainChecked/trainVerified/verify`]: verified(upTo(3), []) }
    })

    expect(run.output).toMatchObject({ status: 'merged', revision: sha('a') })
    expect(run.merges).toEqual([{ changeRequestId: 'cr-1', head: one.head, rebase: true }])
    expect(run.hands).toEqual([{ riders: [two, three], targetHead: sha('a'), evicted: [] }])
  })

  it('says on the Task, else the ChangeRequest, that the forge refused to run a train again, and lands alone', async () => {
    const at = `${inLine}/trainTested`
    const refusal = 'No permission actions=write'
    const { runnerChecks: _, ...onForgeAt } = readyAt(one.head)

    const onTrain = {
      line: [two],
      reads: [{ ...onForgeAt, source: 'forge' as const, jobs: jobs('success') }],
      trains: { [`${at}/build`]: built([one, two]) },
      hostSteps: {
        [`${at}/trainChecked/trainWatched/read:1`]: { head: upTo(2), status: 'failed', jobs: jobs('failed') },
        [`${at}/trainRechecked/rerun`]: scriptedFailure(refusal, 'step_refused')
      }
    }

    const told = await conducting(one, onTrain)

    expect(told.output).toMatchObject({ status: 'merged' })
    expect(names(told)).toContain(`${inLine}/train-rerun-refused`)
    expect(told.comments).toEqual([])

    const withoutTask = await conducting(one, {
      ...onTrain,
      hostSteps: { ...onTrain.hostSteps, [`${inLine}/train-rerun-refused`]: scriptedFailure('The Run has no Task') }
    })

    expect(withoutTask.output).toMatchObject({ status: 'merged' })
    expect(withoutTask.comments).toEqual([expect.stringContaining(refusal)])
  })

  it('lands past a check that fails only on the train and that its target does not require, naming it', async () => {
    const watched = `${inLine}/trainTested/trainChecked/trainWatched`

    const onForgeAt = (head: string): PipelineStatus => ({
      head,
      status: 'success',
      source: 'forge',
      jobs: jobs('success'),
      approved: head,
      repository: 'repo-1',
      conflicts: false,
      needsRebase: false
    })

    const read = {
      head: upTo(2),
      status: 'failed',
      jobs: [...jobs('success'), ...jobs('failed', 'e2e')],
      unrequired: { checks: ['e2e'], status: 'success' }
    }

    const unrequired = { head: upTo(2), checks: ['e2e'] }

    const run = await conducting(one, {
      line: [two],
      reads: [onForgeAt(one.head)],
      trains: { [`${inLine}/trainTested/build`]: built([one, two]) },
      hostSteps: { [`${watched}/read:1`]: read, [`${watched}/read:2`]: read },
      events: { [`${watched}/ended:1`]: branchEnded(upTo(2)) }
    })

    expect(run.output).toMatchObject({
      status: 'merged',
      reason: expect.stringContaining(`. e2e failed at ${upTo(2)}, which main does not require`),
      unrequired: [unrequired]
    })
    expect(run.output).not.toHaveProperty('handBack')
    expect(run.comments).toEqual([])
    expect(run.hands).toEqual([{ riders: [two], targetHead: sha('a'), evicted: [], unrequired }])

    const next = await conducting(two, {
      handed: { riders: [two], targetHead, evicted: [], unrequired },
      reads: [onForgeAt(two.head)]
    })

    expect(next.output).toMatchObject({ status: 'merged', unrequired: [unrequired] })
  })

  it('takes at most eight, in line order', async () => {
    const line = ['2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b'].map(car)
    const cars = [one, ...line.slice(0, 7)]

    const run = await conducting(one, {
      line,
      trains: { [`${inLine}/trainTested/build`]: built(cars) },
      verifications: { [`${inLine}/trainTested/trainChecked/trainVerified/verify`]: verified(upTo(8), []) }
    })

    expect(run.trainLaunches[0]?.heads).toEqual(cars.map(({ head }) => head))
  })

  it('merges the next of a train that passed with no check of its own', async () => {
    const run = await conducting(two, { handed: { riders: [two, three], targetHead, evicted: [] }, line: [three] })

    expect(run.merges).toEqual([{ changeRequestId: 'cr-2', head: two.head, rebase: true }])
    expect(run.trainLaunches).toEqual([])
    expect(run.verifyLaunches).toEqual([])
    expect(run.hands).toEqual([{ riders: [three], targetHead: sha('a'), evicted: [] }])
  })

  describe("when the Mission's delivery grant does not cover it", () => {
    const fallback = `${inLine}/carLanded/merge-grant-fallback`
    const handed = { riders: [two, three], targetHead, evicted: [] }

    const refusedThen = (answer: 'Merge' | 'Wait', reason = 'The grant was revoked') =>
      conducting(two, {
        handed,
        merge: [
          new StepFailed({ step: 'merge', reason, code: 'DeliveryGrantRequired' }),
          { status: 'merged', revision: sha('a') }
        ],
        answers: { [fallback]: answer }
      })

    it('passes the turn with no train, asks a person alone, and merges the head alone once they say Merge', async () => {
      const run = await refusedThen('Merge')
      const order = names(run)

      expect(run.questions).toEqual([
        {
          step: fallback,
          prompt: expect.stringContaining('The grant was revoked'),
          default: 'Wait',
          humanOnly: true,
          evidence: { head: two.head }
        }
      ])
      expect(run.hands[0]).toBeUndefined()
      expect(order.indexOf(`${inLine}/carLanded/pass-turn`)).toBeGreaterThan(-1)
      expect(order.indexOf(`${inLine}/carLanded/pass-turn`)).toBeLessThan(order.indexOf(fallback))
      expect(run.merges).toEqual([
        { changeRequestId: 'cr-2', head: two.head, rebase: true },
        { changeRequestId: 'cr-2', head: two.head }
      ])
      expect(run.output).toMatchObject({ status: 'merged' })
    })

    it('leaves it to a person on Wait, and merges nothing', async () => {
      const run = await refusedThen('Wait')

      expect(run.merges).toHaveLength(1)
      expect(run.visits.map(({ name }) => name)).toContain(`${inLine}/carLanded/targetWatched`)
      expect(run.output).toMatchObject({
        status: 'ready',
        reason:
          "Ready to merge, but the Mission's delivery grant no longer covers the merge; left for a person to merge"
      })
    })

    it('explains cross-Mission work instead of claiming the grant lapsed', async () => {
      const crossMissionWhy =
        "This merge needs a person's approval or a live delivery grant: it also merges work outside this Mission (Tasks: 1 in another Mission)"

      const run = await refusedThen('Wait', crossMissionWhy)

      expect(run.questions).toEqual([
        {
          step: fallback,
          prompt: expect.stringContaining('this merge brings work outside this Mission'),
          default: 'Wait',
          humanOnly: true,
          evidence: { head: two.head }
        }
      ])
      expect(run.questions[0]?.prompt).toContain(crossMissionWhy)
      expect(run.questions[0]?.prompt).not.toContain('no longer covers the merge')
      expect(run.output).toMatchObject({
        status: 'ready',
        reason: 'Ready to merge, but this merge brings work outside this Mission; left for a person to merge'
      })
    })
  })

  it('checks again rather than land a train on a target that moved under it', async () => {
    const run = await conducting(two, {
      handed: { riders: [two, three], targetHead: sha('f'), evicted: [] },
      line: [three],
      trains: { [`${inLine}/trainTested/build`]: built([two, three]) },
      verifications: { [`${inLine}/trainTested/trainChecked/trainVerified/verify`]: verified(upTo(2), []) }
    })

    expect(run.trainLaunches).toHaveLength(1)
    expect(run.output).toMatchObject({ status: 'merged' })
  })

  const draftLeft = 'The ChangeRequest is a draft, so it was not merged. A person marks it ready'

  it('leaves one made a draft during the checks of its train alone, and hands no train on', async () => {
    const run = await conducting(one, {
      line: [two],
      reads: [readyAt(one.head), { ...readyAt(one.head), draft: true }],
      trains: { [`${inLine}/trainTested/build`]: built([one, two]) },
      verifications: { [`${inLine}/trainTested/trainChecked/trainVerified/verify`]: verified(upTo(2), []) }
    })

    expect(run.trainLaunches).toHaveLength(1)
    expect(run.output).toMatchObject({ status: 'needs_you', reason: draftLeft })
    expect(run.merges).toEqual([])
    expect(run.hands).toEqual([undefined])
  })

  it('leaves one made a draft during the checks that read its target alone', async () => {
    const run = await conducting(one, {
      reads: [{ ...readyAt(one.head), targetChecks: ['quality'] }],
      hostSteps: { 'looked/mergedOnTurn/draft': { available: false, queued: false, draft: true } }
    })

    expect(run.verifyLaunches).toHaveLength(1)
    expect(run.output).toMatchObject({ status: 'needs_you', reason: draftLeft })
    expect(run.merges).toEqual([])
    expect(names(run)).toContain('looked/mergedOnTurn/pass-turn')
  })

  const draft = { available: false, queued: false, draft: true }

  it('leaves one made a draft during the checks of the train that threw it out alone', async () => {
    const at = `${inLine}/trainTested`
    const failing = verified(upTo(2), ['quality'])

    const run = await conducting(one, {
      line: [two],
      trains: { [`${at}/build`]: built([one, two]) },
      hostSteps: { [`${inLine}/draft`]: draft },
      verifications: {
        [`${at}/trainChecked/trainVerified/verify`]: failing,
        [`${at}/trainRechecked/trainVerified/verify`]: failing,
        [`${at}/trainTargetChecked/trainVerified/verify`]: verified(targetHead, []),
        [`${at}/prefixChecked/trainVerified/verify`]: verified(upTo(1), ['quality'])
      }
    })

    expect(run.output).toMatchObject({ status: 'needs_you', reason: draftLeft })
    expect(run.comments).toEqual([expect.stringContaining('quality')])
    expect(run.merges).toEqual([])
    expect(run.hands).toEqual([undefined])
    expect(names(run)).not.toContain('looked#2/pipeline')
  })

  it.each([
    ['Wait', { 'looked/merge': 'Wait' }],
    ['nothing', undefined]
  ])('says that one made a draft while its merge Question got %s is a draft', async (_, answers) => {
    const run = await conducting(one, {
      input: { merge: false },
      hostSteps: { 'looked/targetWatched/draft': draft },
      ...(answers === undefined ? undefined : { answers })
    })

    expect(names(run)).toContain('looked/merge')
    expect(run.output).toMatchObject({ status: 'needs_you', reason: draftLeft })
    expect(run.merges).toEqual([])
  })

  it('leaves the merge to a person when the draft state cannot be read after the Question', async () => {
    const run = await conducting(one, {
      input: { merge: false },
      hostSteps: { 'looked/targetWatched/draft': scriptedFailure('GitHub answered 502') }
    })

    expect(run.output).toMatchObject({ status: 'ready' })
  })

  it('stops watching the target for one a person made a draft', async () => {
    const read = { ...readyAt(one.head), targetChecks: ['quality'] }

    const run = await conducting(one, { input: { merge: false }, reads: [read, { ...read, draft: true }] })

    expect(names(run)).toContain('looked/targetWatched/targetLooked/watch-read')
    expect(names(run)).not.toContain('looked/targetWatched/targetLooked#2/watch')
    expect(run.output).toMatchObject({ status: 'needs_you', reason: draftLeft })
  })

  it('asks nothing about one made a draft since its read', async () => {
    const run = await conducting(one, { input: { merge: false }, hostSteps: { 'looked/draft': draft } })

    expect(run.output).toMatchObject({ status: 'needs_you', reason: draftLeft })
    expect(run.questions).toEqual([])
    expect(run.offers).toEqual([])
  })

  it('asks to merge when the draft state cannot be read before the Question', async () => {
    const run = await conducting(one, {
      input: { merge: false },
      hostSteps: { 'looked/draft': scriptedFailure('GitHub answered 502') }
    })

    expect(names(run)).toContain('looked/draft')
    expect(names(run)).toContain('looked/merge')
    expect(run.output).toMatchObject({ status: 'ready' })
    expect(run.merges).toEqual([])
  })

  it('says that one it holds is a draft', async () => {
    const run = await conducting(one, {
      input: { merge: false, hold: true },
      reads: [{ ...readyAt(one.head), behind: false, draft: true }]
    })

    expect(run.output).toMatchObject({
      status: 'ready',
      reason: expect.stringContaining('The ChangeRequest is a draft; a person marks it ready')
    })
    expect(run.merges).toEqual([])
  })

  it('hands on no train once one of it did not go in, as the rest were checked on top of it', async () => {
    const moved = readyAt(sha('d'))

    const run = await conducting(two, {
      handed: { riders: [two, three], targetHead, evicted: [] },
      reads: [readyAt(two.head), moved]
    })

    expect(run.hands[0]).toBeUndefined()
    expect(run.merges).not.toContainEqual(expect.objectContaining({ head: two.head }))
  })

  it('lands what passed before the one that broke the train, and hands its evidence on', async () => {
    const failing = verified(upTo(3), ['quality'])
    const at = `${inLine}/trainTested`

    const run = await conducting(one, {
      line: [two, three],
      trains: { [`${at}/build`]: built([one, two, three]) },
      verifications: {
        [`${at}/trainChecked/trainVerified/verify`]: failing,
        [`${at}/trainRechecked/trainVerified/verify`]: failing,
        [`${at}/trainTargetChecked/trainVerified/verify`]: verified(targetHead, []),
        [`${at}/prefixChecked/trainVerified/verify`]: verified(upTo(1), []),
        [`${at}/prefixChecked#2/trainVerified/verify`]: verified(upTo(2), ['quality'])
      }
    })

    expect(run.output).toMatchObject({ status: 'merged' })
    expect(run.hands).toEqual([
      { riders: [], targetHead: sha('a'), evicted: [{ ...two, why: expect.stringContaining('quality') }] }
    ])
  })

  it('comments why a train threw it out, lets the line go on, and catches up off the turn', async () => {
    const why = 'It breaks quality'
    const fresh = sha('c')

    const run = await conducting(two, {
      handed: { riders: [], evicted: [{ ...two, why }] },
      reads: [readyAt(two.head), readyAt(two.head), readyAt(fresh)],
      outputs: {
        'looked#2/caughtUp/level/sync': {
          status: 'merged',
          settled: [],
          catchUp: { from: two.head, head: fresh, conflicted: [], rewritten: [], changed: [], truncated: false }
        }
      }
    })

    const order = names(run)

    expect(run.comments).toEqual([why])
    expect(run.merges).not.toContainEqual(expect.objectContaining({ head: two.head }))
    expect(run.hands[0]).toBeUndefined()
    expect(order.indexOf(`${inLine}/pass-turn`)).toBeLessThan(order.indexOf('looked#2/caughtUp/level/sync'))
  })

  it('stops for a person when a head is thrown out twice though its own pipeline passes', async () => {
    const run = await conducting(two, {
      handed: { riders: [], evicted: [{ ...two, why: 'It breaks quality' }] },
      outputs: { 'looked#2/caughtUp/level/sync': { status: 'up_to_date', settled: [] } }
    })

    expect(run.output).toMatchObject({
      status: 'needs_you',
      reason: `${two.head} was kept from landing in main again, though its own pipeline passes: It breaks quality`
    })
    expect(run.merges).toEqual([])
  })

  it('rides no train and offers itself to none when it merges only level', async () => {
    const level = { ...readyAt(one.head), behind: false }
    const run = await conducting(one, { line: [two], input: { level: true }, reads: [level] })

    expect(run.offers).toEqual([undefined])
    expect(run.trainLaunches).toEqual([])
    expect(run.output).toMatchObject({ status: 'merged' })
  })

  it('runs the checks that read the target once on its turn, though the pipeline ran them before the target moved', async () => {
    const pipeline = { ...readyAt(one.head), targetChecks: ['quality'] }

    const run = await conducting(one, { reads: [pipeline] })

    expect(run.verifyLaunches.map(({ step, checks }) => [step, checks])).toEqual([
      ['looked/mergedOnTurn/targetVerified/target-verify', ['quality']]
    ])
    expect(run.output).toMatchObject({ status: 'merged' })
  })

  it.each([
    [true, 'landing'],
    [false, undefined]
  ] as const)(
    'runs the checks that read the target, at its head and on its train, by what the forge requires (%p)',
    async (forgeChecksRequired, tier) => {
      const { runnerChecks: _, ...onlyForge } = readyAt(one.head)
      const train = `${inLine}/trainTested/trainChecked`
      const passing = { head: upTo(2), status: 'success', jobs: jobs('success') }

      const pipeline: PipelineStatus = {
        ...onlyForge,
        source: 'forge',
        jobs: jobs('success'),
        targetChecks: ['history'],
        forgeChecksRequired
      }

      const alone = await conducting(one, { reads: [pipeline] })

      const riding = await conducting(one, {
        reads: [pipeline],
        line: [two],
        trains: { [`${inLine}/trainTested/build`]: built([one, two]) },
        hostSteps: { [`${train}/trainWatched/read:1`]: passing, [`${train}/trainWatched/read:2`]: passing },
        events: { [`${train}/trainWatched/ended:1`]: branchEnded(upTo(2)) },
        verifications: { [`${train}/trainVerified/verify`]: verified(upTo(2), [], ['history']) }
      })

      expect(alone.output).toMatchObject({ status: 'merged' })
      expect(alone.verifyLaunches.map(launch => [launch.step, launch.checks, launch.tier])).toEqual([
        ['looked/mergedOnTurn/targetVerified/target-verify', ['history'], tier]
      ])
      expect(riding.output).toMatchObject({ status: 'merged' })
      expect(riding.verifyLaunches.map(launch => [launch.step, launch.tier])).toEqual([
        [`${train}/trainVerified/verify`, tier]
      ])
    }
  )

  it('runs no check that reads the target when forge CI ran one of that name at the head', async () => {
    const pipeline: PipelineStatus = {
      ...readyAt(one.head),
      source: 'forge',
      jobs: jobs('success', 'history'),
      targetChecks: ['history']
    }

    const { runnerChecks: _, ...onlyForge } = pipeline
    const run = await conducting(one, { reads: [onlyForge] })

    expect(run.verifyLaunches).toEqual([])
    expect(run.output).toMatchObject({ status: 'merged' })
  })
})

/** Scripts each Step by what `answer` says of its name when it runs. */
const scriptedBy = <Answer>(answer: (step: string) => Answer | undefined) =>
  new Proxy<{ readonly [step: string]: Answer }>({}, { get: (_, step) => answer(String(step)) })

describe("Conductor where the target lands through the forge's merge queue", () => {
  const own = car('1')
  const queue = 'looked/mergedOnTurn/queue'
  const landing = 'looked/mergedOnTurn/queueLanded'
  const available = { available: true, queued: false, readAt: '2026-12-24T10:00:00.000Z' }

  const closed = {
    type: 'change_request.closed',
    payload: { changeRequestId: 'cr-1', merged: true, revision: sha('9') }
  }

  const closedUnmerged = { type: 'change_request.closed', payload: { changeRequestId: 'cr-1', merged: false } }

  const dequeued = (reason: string) => ({
    type: 'change_request.dequeued',
    payload: { changeRequestId: 'cr-1', reason }
  })

  it('queues it, gives the turn on and lands with the queue, merging and checking nothing itself', async () => {
    const run = await conducting(own, {
      line: [car('2')],
      hostSteps: { [queue]: available },
      events: { [`${landing}/queueLooked/moved`]: closed }
    })

    const order = names(run)

    expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
    expect(order.indexOf(`${landing}/enqueue`)).toBeLessThan(order.indexOf(`${landing}/pass-turn`))
    expect(order.indexOf(`${landing}/pass-turn`)).toBeLessThan(order.indexOf(`${landing}/queueLooked/moved`))
    expect(run.merges).toEqual([])
    expect(run.trainLaunches).toEqual([])
    expect(run.verifyLaunches).toEqual([])
    expect(order).toContain('write-back')
  })

  const refused =
    "GITHUB_HTTP_200: GitHub rejected the delivery operation (200): Could not resolve to a node with the global id of 'PR_doesnotexist'"

  it("ends with GitHub's own words once its merge queue kept refusing the same head", async () => {
    const looks = [1, 2, 3, 4, 5]

    const run = await conducting(own, {
      hostSteps: {
        ...inLooks(looks, 'queue', available),
        ...inLooks(looks, 'queueLanded/enqueue', { status: 'refused', reason: refused })
      }
    })

    expect(run.output).toMatchObject({ status: 'needs_you', reason: expect.stringContaining(refused) })
  })

  const draftLeft = 'The ChangeRequest is a draft, so it was not merged. A person marks it ready'

  it.each([
    ['has a merge queue', available],
    ['has none', { ...available, available: false }]
  ])('leaves one made a draft while it waited for the turn alone where the target %s', async (_, read) => {
    const run = await conducting(own, { line: [car('2')], hostSteps: { [queue]: { ...read, draft: true } } })
    const order = names(run)

    expect(run.output).toMatchObject({ status: 'needs_you', reason: draftLeft })
    expect(run.merges).toEqual([])
    expect(run.trainLaunches).toEqual([])
    expect(order).not.toContain(`${landing}/enqueue`)
    expect(order).toContain('looked/mergedOnTurn/pass-turn')
  })

  it.each([
    ['evicted', dequeued('CI_FAILURE')],
    ['conflicted', dequeued('MERGE_CONFLICT')],
    ['removed', dequeued('MANUAL')]
  ])('leaves a draft alone once the merge queue took it out as %s, catching nothing up', async (_, moved) => {
    const run = await conducting(own, {
      hostSteps: { [queue]: available, [`${landing}/draft`]: { ...available, draft: true } },
      events: { [`${landing}/queueLooked/moved`]: moved }
    })

    expect(run.output).toMatchObject({ status: 'needs_you', reason: draftLeft })
    expect(run.agentLaunches).toEqual([])
  })

  it('asks the merge queue once for one made a draft as it was queued', async () => {
    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        [`${landing}/enqueue`]: { status: 'refused', reason: refused },
        [`${landing}/draft`]: { ...available, draft: true }
      }
    })

    expect(run.output).toMatchObject({ status: 'needs_you', reason: draftLeft })
    expect(names(run).filter(name => name.endsWith('/enqueue'))).toHaveLength(1)
  })

  const outage = scriptedFailure('GitHub answered 502')

  it.each([
    ['CI_FAILURE', 'catches up', 'looked#2/caughtUp/level/sync'],
    ['MERGE_CONFLICT', 'waits for what is ahead of it', `${landing}/conflictLooked/target-moved`]
  ])('acts on an Event of %s while the forge cannot be read: it %s', async (reason, _, next) => {
    const run = await conducting(own, {
      hostSteps: { [queue]: available, [`${landing}/queueLooked/queue`]: outage, [`${landing}/draft`]: outage },
      events: { [`${landing}/queueLooked/moved`]: dequeued(reason) },
      outputs: { 'looked#2/caughtUp/level/sync': { status: 'up_to_date', settled: [] } }
    })

    expect(names(run)).toContain(`${landing}/draft`)
    expect(names(run)).toContain(next)
  })

  it('leaves it to whoever took it out of the queue while the forge cannot be read', async () => {
    const run = await conducting(own, {
      hostSteps: { [queue]: available, [`${landing}/queueLooked/queue`]: outage, [`${landing}/draft`]: outage },
      events: { [`${landing}/queueLooked/moved`]: dequeued('MANUAL') }
    })

    expect(run.output).toMatchObject({
      status: 'needs_you',
      reason: 'Someone took it out of the merge queue of main'
    })
  })

  it('queues it again after a refusal whose draft read failed too', async () => {
    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        [`${landing}/enqueue`]: { status: 'refused', reason: refused },
        [`${landing}/draft`]: outage,
        'looked#2/mergedOnTurn/queue': available
      },
      events: { 'looked#2/mergedOnTurn/queueLanded/queueLooked/moved': closed }
    })

    expect(names(run)).toContain(`${landing}/draft`)
    expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
  })

  it('takes no turn for a draft', async () => {
    const run = await conducting(own, {
      reads: [{ ...readyAt(own.head), draft: true }],
      hostSteps: { 'looked/draft': { ...available, draft: true } }
    })

    expect(run.output).toMatchObject({ status: 'needs_you', reason: draftLeft })
    expect(run.offers).toEqual([])
    expect(run.merges).toEqual([])
  })

  it('lands a draft a person marked ready since the look began', async () => {
    const run = await conducting(own, {
      reads: [{ ...readyAt(own.head), draft: true }],
      hostSteps: { 'looked/draft': available, [queue]: available },
      events: { [`${landing}/queueLooked/moved`]: closed }
    })

    expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
  })

  describe("when the Mission's delivery grant does not cover it", () => {
    const fallback = `${landing}/merge-grant-fallback`
    const again = 'looked#2/mergedOnTurn'

    const refusedThen = (answer: 'Merge' | 'Wait', reason = 'The grant was revoked') =>
      conducting(own, {
        hostSteps: {
          [queue]: available,
          [`${landing}/enqueue`]: scriptedFailure(reason, 'DeliveryGrantRequired'),
          [`${again}/queue`]: available
        },
        events: { [`${again}/queueLanded/queueLooked/moved`]: closed },
        answers: { [fallback]: answer }
      })

    const enqueued = (run: Awaited<ReturnType<typeof conducting>>) =>
      run.hostRequests.flatMap(({ kind, request }) => (kind === 'enqueue_change_request' ? [request] : []))

    const entry = { changeRequestId: own.changeRequestId, head: own.head }

    it('passes the turn, asks a person alone, and queues the head once they say Merge', async () => {
      const run = await refusedThen('Merge')
      const order = names(run)

      expect(run.questions).toEqual([
        {
          step: fallback,
          prompt: expect.stringContaining('The grant was revoked'),
          default: 'Wait',
          humanOnly: true,
          evidence: { head: own.head }
        }
      ])
      expect(order.indexOf(`${landing}/pass-turn`)).toBeGreaterThan(-1)
      expect(order.indexOf(`${landing}/pass-turn`)).toBeLessThan(order.indexOf(fallback))
      expect(enqueued(run)).toEqual([entry, entry])
      expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
    })

    it('leaves it to a person on Wait, and queues nothing', async () => {
      const run = await refusedThen('Wait')

      expect(enqueued(run)).toEqual([entry])
      expect(run.visits.map(({ name }) => name)).toContain(`${landing}/targetWatched`)
      expect(run.output).toMatchObject({
        status: 'ready',
        reason:
          "Ready to merge, but the Mission's delivery grant no longer covers the merge; left for a person to merge"
      })
    })

    it('explains cross-Mission work instead of claiming the grant lapsed', async () => {
      const crossMissionWhy =
        "This merge needs a person's approval or a live delivery grant: it also merges work outside this Mission (Tasks: 1 in another Mission)"

      const run = await refusedThen('Wait', crossMissionWhy)

      expect(run.questions).toEqual([
        {
          step: fallback,
          prompt: expect.stringContaining('this merge brings work outside this Mission'),
          default: 'Wait',
          humanOnly: true,
          evidence: { head: own.head }
        }
      ])
      expect(run.questions[0]?.prompt).toContain(crossMissionWhy)
      expect(run.questions[0]?.prompt).not.toContain('no longer covers the merge')
      expect(run.output).toMatchObject({
        status: 'ready',
        reason: 'Ready to merge, but this merge brings work outside this Mission; left for a person to merge'
      })
    })
  })

  it('watches one already queued, and keeps watching while it stays there', async () => {
    const run = await conducting(own, {
      hostSteps: {
        [queue]: { ...available, queued: true },
        [`${landing}/queueLooked/queue`]: { ...available, queued: true }
      },
      events: { [`${landing}/queueLooked#2/moved`]: closed }
    })

    expect(run.output).toMatchObject({ status: 'merged' })
    expect(names(run)).not.toContain(`${landing}/enqueue`)
  })

  it('catches up once the queue throws it out, and stops for a person when it does so again', async () => {
    const run = await conducting(own, {
      hostSteps: { [queue]: available, 'looked#3/mergedOnTurn/queue': available },
      events: {
        [`${landing}/queueLooked/moved`]: dequeued('CI_FAILURE'),
        'looked#3/mergedOnTurn/queueLanded/queueLooked/moved': dequeued('CI_FAILURE')
      },
      outputs: { 'looked#2/caughtUp/level/sync': { status: 'up_to_date', settled: [] } }
    })

    expect(names(run)).toContain('looked#2/caughtUp/level/sync')
    expect(run.output).toMatchObject({ status: 'needs_you', reason: expect.stringContaining('CI_FAILURE') })
    expect(run.merges).toEqual([])
  })

  const looked = (run: Awaited<ReturnType<typeof conducting>>) => {
    const visit = run.visits.find(({ name }) => name === `${landing}/queueLooked`)

    return visit?.status === 'succeeded' ? visit.result : undefined
  }

  const thrownOut = { ...available, removed: { reason: 'failed_checks', at: '2026-12-24T10:15:11Z' } }
  const twice = { 'looked#2/caughtUp/level/sync': { status: 'up_to_date' as const, settled: [] } }

  it('names the checks that failed in the queue', async () => {
    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        [`${landing}/queueLooked/queue`]: {
          ...thrownOut,
          removed: { ...thrownOut.removed, failedChecks: ['platform', 'desktop'] }
        }
      },
      events: { [`${landing}/queueLooked/moved`]: dequeued('CI_FAILURE') },
      outputs: twice
    })

    expect(looked(run)).toMatchObject({
      status: 'evicted',
      why: "The forge's merge queue took it out: failed_checks; failed there: platform, desktop",
      failedChecks: ['platform', 'desktop']
    })
    expect(run.artifacts).toMatchObject([
      { title: "The forge's merge queue took it out: failed_checks; failed there: platform, desktop" }
    ])
    expect(names(run)).toContain('looked#2/caughtUp/level/sync')
  })

  describe('when its own pipeline passes with the target merged in, after checks failed in the queue', () => {
    const removed = { ...thrownOut.removed, failedChecks: ['tests (3)', 'gate'] }

    const failedJobs = [
      { name: 'tests (3)', status: 'failed' as const, logTail: ' FAIL  src/services.test.ts > lists each field' },
      { name: 'gate', status: 'failed' as const, logTail: 'A job it needs failed' }
    ]

    const weighed = 'looked#3/queueFailureWeighed'
    const relanding = 'looked#4/mergedOnTurn/queueLanded'

    /** Thrown out once for failed checks, of which a read with their logs gives `logged`. */
    const failedInQueue = (
      logged: { readonly failedJobs?: typeof failedJobs; readonly failedAhead?: readonly string[] },
      script: Partial<Parameters<typeof conducting>[1]> = {}
    ) =>
      conducting(own, {
        ...script,
        hostSteps: {
          [queue]: available,
          [`${landing}/queueLooked/queue`]: { ...available, removed },
          [`${weighed}/failed`]: { ...available, removed: { ...removed, ...logged } },
          'looked#3/mergedOnTurn/queue': available,
          'looked#4/mergedOnTurn/queue': available,
          ...script.hostSteps
        },
        outputs: { ...twice, ...script.outputs }
      })

    const enqueued = (run: Awaited<ReturnType<typeof conducting>>) =>
      run.hostRequests.filter(({ kind }) => kind === 'enqueue_change_request').length

    const titles = (run: Awaited<ReturnType<typeof conducting>>) => run.artifacts.map(({ title }) => title)

    it('has an agent fix what failed there, from its output, before it queues it again', async () => {
      const mended = readyAt(sha('5'))

      const run = await failedInQueue(
        { failedJobs, failedAhead: ['gate'] },
        {
          reads: [readyAt(own.head), readyAt(own.head), readyAt(own.head), mended],
          outputs: { 'ciFixed/ci-fix': { verdict: 'fixed', summary: 'Lists the field' } },
          events: { [`${relanding}/queueLooked/moved`]: closed }
        }
      )

      const prompt = run.agentLaunches.find(({ step }) => step === 'ciFixed/ci-fix')?.prompt

      expect(prompt).toContain('src/services.test.ts > lists each field')
      expect(prompt).not.toContain('A job it needs failed')
      expect(names(run).indexOf('ciFixed/ci-fix')).toBeLessThan(names(run).indexOf(`${relanding}/enqueue`))
      expect(titles(run)).toContain('Fixing what failed in the merge queue: tests (3)')
      expect(run.output).toMatchObject({ status: 'merged', fixRounds: 1 })
    })

    it('queues it again as it is when the agent finds nothing here at fault', async () => {
      const run = await failedInQueue(
        { failedJobs, failedAhead: [] },
        {
          outputs: { 'ciFixed/ci-fix': { verdict: 'flaky', summary: 'It passes here' } },
          events: { [`${relanding}/queueLooked/moved`]: closed }
        }
      )

      expect(enqueued(run)).toBe(2)
      expect(titles(run)).toContain(
        'Queued again without a fix: tests (3), gate failed in the merge queue, and nothing here is at fault'
      )
      expect(run.output).toMatchObject({ status: 'merged', fixRounds: 0 })
    })

    it('starts no fix when what was ahead in the queue fails the same checks', async () => {
      const run = await failedInQueue(
        { failedJobs, failedAhead: ['tests (3)', 'gate'] },
        { events: { 'looked#3/mergedOnTurn/queueLanded/queueLooked/moved': closed } }
      )

      expect(names(run)).not.toContain('ciFixed')
      expect(enqueued(run)).toBe(2)
      expect(titles(run)).toContain(
        'Queued again without a fix: what was ahead in the merge queue fails tests (3), gate too'
      )
      expect(run.output).toMatchObject({ status: 'merged' })
    })

    it('starts no fix where the forge gives no output of the queue', async () => {
      const run = await failedInQueue({}, { events: { 'looked#3/mergedOnTurn/queueLanded/queueLooked/moved': closed } })

      expect(names(run)).not.toContain('ciFixed')
      expect(enqueued(run)).toBe(2)
      expect(run.output).toMatchObject({ status: 'merged' })
    })

    it('stops for a person when it is thrown out again at a head the agent left as it was', async () => {
      const run = await failedInQueue(
        { failedJobs },
        {
          hostSteps: { [`${relanding}/queueLooked/queue`]: { ...available, removed } },
          outputs: { 'ciFixed/ci-fix': { verdict: 'flaky', summary: 'It passes here' } }
        }
      )

      expect(names(run).filter(name => name === 'ciFixed/ci-fix')).toHaveLength(1)
      expect(run.output).toMatchObject({ status: 'needs_you', reason: expect.stringContaining('tests (3), gate') })
    })
  })

  it('acts on a removal no Event told it of at its next read of the queue, without waiting for a close', async () => {
    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        [`${landing}/queueLooked/queue`]: {
          ...thrownOut,
          removed: { ...thrownOut.removed, failedChecks: ['platform'] }
        }
      },
      outputs: twice
    })

    expect(looked(run)).toMatchObject({
      status: 'evicted',
      failedChecks: ['platform']
    })
    expect(names(run)).not.toContain(`${landing}/queueLooked/closed`)
    expect(names(run)).toContain('looked#2/caughtUp/level/sync')
  })

  it('leaves it to whoever took it out, also when no Event said so', async () => {
    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        [`${landing}/queueLooked/queue`]: {
          ...thrownOut,
          removed: { reason: 'manual', at: '2026-12-24T10:15:11Z' }
        }
      }
    })

    expect(run.output).toMatchObject({
      status: 'needs_you',
      reason: 'Someone took it out of the merge queue of main'
    })
  })

  it('counts a removal for a conflict that no Event told it of as no eviction', async () => {
    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        [`${landing}/queueLooked/queue`]: {
          ...thrownOut,
          removed: { ...thrownOut.removed, reason: 'merge_conflict' }
        }
      },
      events: { [`${landing}/conflictLooked/target-moved`]: closed }
    })

    expect(looked(run)).toMatchObject({ status: 'conflicted', withTarget: false })
    expect(names(run)).toContain(`${landing}/conflictLooked/target-moved`)
    expect(run.artifacts).toEqual([])
  })

  it('takes a removal from before it queued for no news of this entry', async () => {
    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        [`${landing}/queueLooked/queue`]: {
          ...thrownOut,
          removed: { ...thrownOut.removed, at: '2026-12-24T09:00:00Z', failedChecks: ['platform'] }
        }
      },
      events: { [`${landing}/queueLooked/closed`]: closed }
    })

    expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
  })

  it('waits for the closing of one the queue let go as it merged', async () => {
    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        [`${landing}/queueLooked/queue`]: {
          ...thrownOut,
          removed: { reason: 'merged', at: '2026-12-24T10:15:11Z' }
        }
      },
      events: { [`${landing}/queueLooked/closed`]: closed }
    })

    expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
  })

  const inQueue = { ...available, queued: true }

  it.each(['CI_FAILURE', 'MANUAL'])(
    'takes a late Event of an earlier removal (%s) for old news while it is queued',
    async reason => {
      const run = await conducting(own, {
        hostSteps: {
          [queue]: available,
          [`${landing}/queueLooked/queue`]: { ...inQueue, readAt: '2026-12-24T10:03:00.000Z' }
        },
        events: {
          [`${landing}/queueLooked/moved`]: dequeued(reason),
          [`${landing}/queueLooked#2/moved`]: closed
        }
      })

      expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
      expect(run.artifacts).toEqual([])
      expect(run.waits.find(({ step }) => step === `${landing}/queueLooked#2/moved`)?.or).toContainEqual(
        expect.objectContaining({ event: 'change_request.dequeued', since: '2026-12-24T10:03:00.000Z' })
      )
    }
  )

  it.each(['CI_FAILURE', 'MANUAL'])(
    'lands one that merged though a late Event tells of an earlier removal (%s)',
    async reason => {
      const run = await conducting(own, {
        hostSteps: {
          [queue]: available,
          [`${landing}/queueLooked/queue`]: { ...available, removed: { reason: 'merged', at: '2026-12-24T10:15:11Z' } }
        },
        events: {
          [`${landing}/queueLooked/moved`]: dequeued(reason),
          [`${landing}/queueLooked/closed`]: closed
        }
      })

      expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
      expect(run.artifacts).toEqual([])
    }
  )

  it('names the failed checks of a removal the forge still read as queued a moment after', async () => {
    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        [`${landing}/queueLooked/queue`]: { ...inQueue, readAt: '2026-12-24T10:15:13.000Z' },
        [`${landing}/queueLooked#2/queue`]: {
          ...thrownOut,
          removed: { ...thrownOut.removed, failedChecks: ['platform'] }
        }
      },
      events: { [`${landing}/queueLooked/moved`]: dequeued('CI_FAILURE') },
      outputs: twice
    })

    expect(run.artifacts).toMatchObject([
      { title: "The forge's merge queue took it out: failed_checks; failed there: platform" }
    ])
  })

  it('reads the queue every 2 minutes for the 6 hours a queue may test an entry, then every 30', async () => {
    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        [`${landing}/queueLooked/queue`]: { ...inQueue, readAt: '2026-12-24T15:59:00.000Z' },
        [`${landing}/queueLooked#2/queue`]: { ...inQueue, readAt: '2026-12-24T16:01:00.000Z' }
      },
      events: { [`${landing}/queueLooked#3/moved`]: closed }
    })

    const looks = run.waits.filter(({ step }) => /queueLooked[^/]*\/moved$/.test(step))

    expect(looks.map(({ timeoutMillis }) => timeoutMillis)).toEqual([120_000, 120_000, 1_800_000])
  })

  it('keeps watching when the queue cannot be read once', async () => {
    const run = await conducting(own, {
      hostSteps: { [queue]: available, [`${landing}/queueLooked/queue`]: scriptedFailure('GitHub answered 502') },
      events: { [`${landing}/queueLooked#2/moved`]: closed }
    })

    expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
  })

  it('stops for a person when the queue cannot be read 5 times in a row', async () => {
    const unread = scriptedFailure('GitHub answered 502')
    const looks = ['', '#2', '#4', '#5', '#6', '#7', '#8']

    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        ...Object.fromEntries(looks.map(look => [`${landing}/queueLooked${look}/queue`, unread])),
        [`${landing}/queueLooked#3/queue`]: inQueue
      }
    })

    expect(names(run)).toContain(`${landing}/queueLooked#8/queue`)
    expect(run.output).toMatchObject({
      status: 'needs_you',
      reason: expect.stringContaining('The merge queue of main could not be read 5 times in a row')
    })
  })

  /** Scripts `answer` at `step` of each of these looks' merges. */
  const inLooks = <Answer>(looks: readonly number[], step: string, answer: Answer) =>
    Object.fromEntries(looks.map(look => [`looked${look === 1 ? '' : `#${look}`}/mergedOnTurn/${step}`, answer]))

  const level = sha('b')

  const caughtUpFrom = (from: string) => ({
    status: 'merged',
    settled: [],
    catchUp: { from, head: level, conflicted: [], rewritten: [], changed: [], truncated: false }
  })

  const queuedAt = (head: string) => ({ changeRequestId: own.changeRequestId, head })

  const mergedAnother = { type: 'change_request.closed', payload: { changeRequestId: 'cr-2', merged: true } }

  type Forge = { head: string; conflicts: boolean | undefined; queued: boolean }

  /** Runs Conductor on `own` against a forge whose state its Steps change. */
  const landingOn = async (
    forge: Forge,
    {
      enqueued,
      queueRead = () => ({ ...available, queued: forge.queued }),
      synced,
      woken
    }: {
      readonly queueRead?: () => Omit<MergeQueue, 'removed'>
      readonly enqueued: () => NonNullable<Script['hostSteps']>[string]
      readonly synced: () => NonNullable<Script['outputs']>[string]
      readonly woken: (step: string) => typeof mergedAnother | ReturnType<typeof dequeued> | undefined
    }
  ) => {
    const run = await Effect.runPromise(
      testLoop(conductor, {
        steps: pmDrives,
        input: { changeRequestId: own.changeRequestId, branch: 'main', merge: true, offersBackports: false },
        context: { continuing: undefined, team: undefined, releaseTrigger: { trigger: 'manual', layer: 'workspace' } },
        hostSteps: scriptedBy(step => {
          if (/\/enqueue[^/]*$/.test(step)) return enqueued()

          return /\/queue[^/]*$/.test(step) ? queueRead() : undefined
        }),
        outputs: scriptedBy(step => (step.endsWith('/sync') ? synced() : undefined)),
        events: scriptedBy(woken),
        activities: {
          changeRequestRead: {
            pipeline: () =>
              Effect.sync(() => {
                const { conflicts: _, ...ready } = readyAt(forge.head)

                return forge.conflicts === undefined ? ready : { ...ready, conflicts: forge.conflicts }
              }),
            reviewThreads: () => Effect.succeed({ threads: [] })
          }
        }
      })
    )

    if (!Exit.isSuccess(run.result)) throw new Error(String(run.result.cause))

    return {
      ...run,
      output: run.result.value,
      enqueued: run.hostRequests.flatMap(({ kind, request }) => (kind === 'enqueue_change_request' ? [request] : []))
    }
  }

  /** The queue takes `own` out for a conflict with an entry ahead, until that entry merges; `wakes` says what merged at each wait. */
  const behindAnEntry = (reason: string, wakes: (wait: number) => 'ahead' | 'another' | 'undecided' | undefined) => {
    const forge: Forge = { head: own.head, conflicts: false, queued: false }
    let waits = 0

    return landingOn(forge, {
      enqueued: () => {
        forge.queued = forge.head === level

        return { status: 'queued' }
      },
      synced: () => {
        if (!forge.conflicts) return { status: 'up_to_date', settled: [] }

        Object.assign(forge, { head: level, conflicts: false })

        return caughtUpFrom(own.head)
      },
      woken: step => {
        if (step.includes('/queueLooked')) {
          if (forge.queued) return closed

          return step.endsWith('/moved') ? dequeued(reason) : undefined
        }

        if (!step.endsWith('/target-moved')) return undefined
        const merged = wakes(++waits)

        if (merged === 'ahead') forge.conflicts = true
        else if (merged === 'undecided') forge.conflicts = undefined

        return merged === undefined ? undefined : mergedAnother
      }
    })
  }

  it.each(['MERGE_CONFLICT', 'merge_conflict'])(
    'catches up and queues again once the entry ahead it was taken out for (%s) merged',
    async reason => {
      const run = await behindAnEntry(reason, () => 'ahead')

      expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
      expect(run.enqueued).toEqual([queuedAt(own.head), queuedAt(level)])
      expect(run.questions).toEqual([])
    }
  )

  it('keeps waiting for the entry ahead through quiet looks and other merges, trying the queue again only between', async () => {
    const run = await behindAnEntry('MERGE_CONFLICT', wait =>
      wait === 40 ? 'ahead' : wait % 3 === 0 ? 'another' : undefined
    )

    expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
    expect(run.enqueued.at(-1)).toEqual(queuedAt(level))
    expect(run.enqueued.length).toBeLessThanOrEqual(4)
    expect(run.questions).toEqual([])
  })

  /** What Kitman reads of the merge queue while GitHub holds an entry in `state` behind another one. */
  const readFromGitHub = async (state: 'QUEUED' | 'UNMERGEABLE'): Promise<MergeQueue> => {
    const pullRequest = {
      number: 1,
      node_id: 'PR_1',
      state: 'open',
      title: 'Task',
      head: { ref: 'task-1', sha: own.head, repo: { id: 42, full_name: 'group/kitman' } },
      base: { ref: 'main', sha: targetHead, repo: { id: 42, full_name: 'group/kitman' } }
    }

    const graph = {
      data: {
        repository: { mergeQueue: { id: 'MQ_1' } },
        node: { id: 'PR_1', mergeQueueEntry: { id: 'MQE_2', state, position: 2 }, timelineItems: { nodes: [] } }
      }
    }

    const provider = forgeProvider(
      { forge: 'github', host: 'github.example.test', token: 'secret', installation: true },
      url => {
        const { pathname } = new URL(url)

        if (pathname.endsWith('/graphql')) return Promise.resolve(Response.json(graph))

        if (pathname.endsWith('/pulls/1')) return Promise.resolve(Response.json(pullRequest))

        if (pathname.endsWith('/check-runs')) return Promise.resolve(Response.json({ total_count: 0, check_runs: [] }))

        return Promise.resolve(Response.json({ state: 'pending', statuses: [] }))
      }
    )

    const client = new ForgeClient(provider, { owner: 'group', name: 'kitman', id: '42' })

    return {
      ...(await Effect.runPromise(mergeQueueOn(new DeliveryForge(client, '9'), '1'))),
      readAt: available.readAt
    }
  }

  it('settles the conflict of an entry GitHub marks UNMERGEABLE without waiting for its turn in the queue', async () => {
    const [mergeable, unmergeable] = await Promise.all([readFromGitHub('QUEUED'), readFromGitHub('UNMERGEABLE')])
    const forge: Forge = { head: own.head, conflicts: false, queued: false }

    const run = await landingOn(forge, {
      enqueued: () => {
        forge.queued = true

        return { status: 'queued' }
      },
      queueRead: () => {
        if (!forge.queued) return available

        return forge.head === level ? mergeable : unmergeable
      },
      synced: () => {
        Object.assign(forge, { head: level, conflicts: false, queued: false })

        return caughtUpFrom(own.head)
      },
      woken: step => {
        // GitHub still tests the entry ahead, so no Event comes while Conductor only watches the queue.
        if (step.includes('/queueLooked')) return forge.head === level ? closed : undefined

        if (forge.head === own.head && forge.queued) forge.conflicts = true

        return step.endsWith('/target-moved') ? mergedAnother : undefined
      }
    })

    expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
    expect(run.enqueued).toEqual([own.head, level].map(queuedAt))
    expect(run.questions).toEqual([])
  })

  const conflicting = { ...inQueue, unmergeable: true, ahead: ['7', '8'], readAt: '2026-12-24T10:02:00.000Z' }
  const waits = `${landing}/conflictLooked`
  const step = (of: string, nth: number) => (nth === 1 ? of : `${of}#${nth}`)

  it('takes one that conflicts with its target out of the queue before it catches up, waiting for nothing', async () => {
    const run = await conducting(own, {
      reads: [readyAt(own.head), { ...readyAt(own.head), conflicts: true }],
      hostSteps: { [queue]: available, [`${landing}/queueLooked/queue`]: conflicting },
      outputs: twice
    })

    const order = names(run)

    expect(order).toContain(`${landing}/dequeue`)
    expect(order.indexOf(`${landing}/dequeue`)).toBeLessThan(order.indexOf('looked#2/caughtUp/level/sync'))
    expect(order).not.toContain(`${waits}/target-moved`)
  })

  it('stays out of the queue while what was ahead of it is there, and queues again once all of that left', async () => {
    const stillThere = Array.from({ length: 6 }, (_, look) => [
      `${step(waits, look + 1)}/queue`,
      { ...available, ahead: ['8', '9'], readAt: '2026-12-24T10:04:00.000Z' }
    ])

    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        [`${landing}/queueLooked/queue`]: conflicting,
        ...Object.fromEntries(stillThere),
        [`${waits}#7/queue`]: { ...available, ahead: ['9'] },
        'looked#2/mergedOnTurn/queue': available
      },
      events: { 'looked#2/mergedOnTurn/queueLanded/queueLooked/moved': closed }
    })

    const order = names(run)
    const looks = run.waits.filter(({ step }) => step.endsWith('/target-moved'))

    expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
    expect(looks.map(({ timeoutMillis }) => timeoutMillis)).toEqual(Array.from({ length: 7 }, () => 120_000))
    expect(order.filter(name => name.endsWith('/enqueue'))).toHaveLength(2)
    expect(order.filter(name => name.endsWith('/sync'))).toEqual([])
    expect(run.questions).toEqual([])
  })

  it('watches one again that a person put back in the queue while it waited', async () => {
    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        [`${landing}/queueLooked/queue`]: conflicting,
        [`${waits}/queue`]: inQueue,
        'looked#2/mergedOnTurn/queue': inQueue
      },
      events: { 'looked#2/mergedOnTurn/queueLanded/queueLooked/moved': closed }
    })

    expect(run.output).toMatchObject({ status: 'merged' })
    expect(names(run).filter(name => name.endsWith('/enqueue'))).toHaveLength(1)
  })

  it('leaves one a person took out just before it would to them', async () => {
    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        [`${landing}/queueLooked/queue`]: conflicting,
        [`${landing}/dequeue`]: { status: 'left' },
        [`${landing}/queueLooked#2/queue`]: {
          ...available,
          removed: { reason: 'manual', at: '2026-12-24T10:02:01Z' }
        }
      }
    })

    expect(run.output).toMatchObject({
      status: 'needs_you',
      reason: 'Someone took it out of the merge queue of main'
    })
    expect(names(run).filter(name => name.endsWith('/sync'))).toEqual([])
  })

  const conflictingRead = { ...readyAt(own.head), conflicts: true }
  const caughtUpNow = { 'looked/caughtUp/level/sync': { status: 'up_to_date' as const, settled: [] } }

  it('takes one queued before the Run out before it catches up with the target its first read conflicts with', async () => {
    const run = await conducting(own, {
      reads: [conflictingRead],
      hostSteps: { 'looked/outOfQueue/queue': inQueue },
      outputs: caughtUpNow
    })

    const order = names(run)

    expect(order).toContain('looked/outOfQueue/dequeue')
    expect(order.indexOf('looked/outOfQueue/dequeue')).toBeLessThan(order.indexOf('looked/caughtUp/level/sync'))
  })

  it('takes one queued during its look out before it catches up on a conflict the forge worked out since', async () => {
    const { conflicts: _, ...undecided } = readyAt(own.head)

    const run = await conducting(own, {
      reads: [undecided],
      hostSteps: { 'looked/outOfQueue/queue': available, 'looked/outOfQueue#2/queue': inQueue },
      events: {
        'looked/mergeable': { type: 'change_request.mergeable', payload: { changeRequestId: 'cr-1', mergeable: false } }
      },
      outputs: caughtUpNow
    })

    const order = names(run)

    expect(order).toContain('looked/outOfQueue#2/dequeue')
    expect(order.indexOf('looked/outOfQueue#2/dequeue')).toBeLessThan(order.indexOf('looked/caughtUp/level/sync'))
  })

  it.each(['running', 'failed', 'success'] as const)(
    'takes one queued before the Run out, its own pipeline %s, and waits only for what was ahead',
    async status => {
      const run = await conducting(own, {
        reads: [{ ...readyAt(own.head), status, jobs: status === 'success' ? [] : jobs(status) }, readyAt(own.head)],
        hostSteps: {
          'looked/outOfQueue/queue': conflicting,
          'looked/outOfQueue/conflictLooked/queue': { ...available, ahead: [] },
          'looked#2/mergedOnTurn/queue': available
        },
        events: { 'looked#2/mergedOnTurn/queueLanded/queueLooked/moved': closed }
      })

      const order = names(run)

      expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
      expect(order.indexOf('looked/outOfQueue/dequeue')).toBeLessThan(
        order.indexOf('looked/outOfQueue/conflictLooked/target-moved')
      )
      expect(order.filter(name => name.startsWith('looked/') && /green|failureRechecked|sync/.test(name))).toEqual([])
    }
  )

  it('leaves one queued before the Run to a person who took it out first', async () => {
    const run = await conducting(own, {
      reads: [conflictingRead],
      hostSteps: {
        'looked/outOfQueue/queue': conflicting,
        'looked/outOfQueue/dequeue': { status: 'left' },
        'looked/outOfQueue/queueLanded/queueLooked/queue': {
          ...available,
          removed: { reason: 'manual', at: '2026-12-24T10:02:01Z' }
        }
      }
    })

    expect(run.output).toMatchObject({
      status: 'needs_you',
      reason: 'Someone took it out of the merge queue of main'
    })
    expect(names(run).filter(name => name.endsWith('/sync'))).toEqual([])
  })

  it('watches one queued before the Run that the forge will not take out, pushing nothing', async () => {
    const run = await conducting(own, {
      reads: [conflictingRead],
      hostSteps: {
        'looked/outOfQueue/queue': conflicting,
        'looked/outOfQueue/dequeue': scriptedFailure('GitHub answered 403')
      },
      events: { 'looked/outOfQueue/queueLanded/queueLooked/moved': closed }
    })

    expect(run.output).toMatchObject({ status: 'merged' })
    expect(names(run).filter(name => name.endsWith('/sync'))).toEqual([])
  })

  it('catches up as before on a conflict where the forge cannot take an entry out, as GitLab', async () => {
    const run = await conducting(own, {
      reads: [conflictingRead],
      hostSteps: {
        'looked/outOfQueue/queue': inQueue,
        'looked/outOfQueue/dequeue': scriptedFailure('GitLab cannot do this')
      },
      outputs: caughtUpNow
    })

    expect(names(run)).toContain('looked/caughtUp/level/sync')
  })

  it('waits for its turn when the forge will not take it out of the queue', async () => {
    const run = await conducting(own, {
      hostSteps: {
        [queue]: available,
        [`${landing}/queueLooked/queue`]: conflicting,
        [`${landing}/dequeue`]: scriptedFailure('GitHub answered 403')
      },
      events: { [`${landing}/queueLooked#2/moved`]: closed }
    })

    expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
  })

  it('never takes out an entry that can merge', async () => {
    const run = await conducting(own, {
      hostSteps: { [queue]: available, [`${landing}/queueLooked/queue`]: { ...inQueue, unmergeable: false } },
      events: { [`${landing}/queueLooked#2/moved`]: closed }
    })

    expect(run.output).toMatchObject({ status: 'merged' })
    expect(names(run)).not.toContain(`${landing}/dequeue`)
  })

  it('stops for a person when the queue keeps finding a conflict the target never shows', async () => {
    const run = await behindAnEntry('MERGE_CONFLICT', () => undefined)

    const waited = run.waits.filter(({ step }) => step.endsWith('/target-moved'))
    const days = waited.reduce((total, { timeoutMillis }) => total + timeoutMillis, 0) / 86_400_000

    expect(run.enqueued).toHaveLength(5)
    expect(days).toBeGreaterThan(4)
    expect(run.output).toMatchObject({
      status: 'needs_you',
      reason: `The merge queue of main took ${own.head} out for a conflict 5 times, though it shows none with main`
    })
  })

  it('reads again soon while the forge works out whether it conflicts with the target that moved', async () => {
    const run = await behindAnEntry('MERGE_CONFLICT', wait => (wait === 1 ? 'undecided' : 'ahead'))
    const waited = run.waits.filter(({ step }) => step.endsWith('/target-moved'))

    expect(waited.map(({ timeoutMillis }) => timeoutMillis)).toEqual([1_800_000, 60_000])
    expect(run.output).toMatchObject({ status: 'merged' })
  })

  it('ends when someone closes the ChangeRequest while it waits for the entry ahead', async () => {
    const run = await conducting(own, {
      hostSteps: { [queue]: available },
      events: {
        [`${landing}/queueLooked/moved`]: dequeued('MERGE_CONFLICT'),
        [`${landing}/conflictLooked/target-moved`]: closedUnmerged
      }
    })

    expect(run.output).toMatchObject({ status: 'needs_you', reason: 'The ChangeRequest was closed' })
  })

  it('stops with the reason of the forge when it keeps refusing to queue a head, merging nothing in', async () => {
    const looks = [1, 2, 3, 4, 5]

    const run = await conducting(own, {
      hostSteps: {
        ...inLooks(looks, 'queue', available),
        ...inLooks(looks, 'queueLanded/enqueue', { status: 'refused', reason: 'A required check is expected' })
      }
    })

    expect(names(run).filter(name => name.endsWith('/enqueue'))).toHaveLength(5)
    expect(names(run).filter(name => name.endsWith('/sync'))).toEqual([])
    expect(run.output).toMatchObject({
      status: 'needs_you',
      reason: `The forge would not put ${own.head} in the merge queue of main, asked 5 times: A required check is expected`
    })
  })

  it('ends at once when the forge refuses to queue a ChangeRequest someone closed', async () => {
    const run = await conducting(own, {
      hostSteps: { [queue]: available, [`${landing}/enqueue`]: { status: 'refused', reason: 'It is closed' } },
      events: { [`${landing}/refused`]: closedUnmerged }
    })

    expect(run.output).toMatchObject({ status: 'needs_you', reason: 'The ChangeRequest was closed' })
  })

  it('counts refusals afresh once the forge queued the head', async () => {
    const refused = { status: 'refused', reason: 'A required check is expected' }
    const looks = [1, 2, 3, 4, 5, 6, 7]

    const run = await conducting(own, {
      hostSteps: {
        ...inLooks(looks, 'queue', available),
        ...inLooks([1, 2, 3, 4, 6], 'queueLanded/enqueue', refused)
      },
      events: {
        ...inLooks([5], 'queueLanded/queueLooked/moved', dequeued('MERGE_CONFLICT')),
        ...inLooks([7], 'queueLanded/queueLooked/moved', closed)
      }
    })

    expect(run.output).toMatchObject({ status: 'merged' })
  })

  it('merges the target in when the forge refuses to queue a head that needs it', async () => {
    const run = await conducting(own, {
      reads: [{ ...readyAt(own.head), needsRebase: true }],
      hostSteps: {
        [queue]: available,
        [`${landing}/enqueue`]: { status: 'refused', reason: 'The branch is out of date' },
        'looked#3/mergedOnTurn/queue': available
      },
      events: { 'looked#3/mergedOnTurn/queueLanded/queueLooked/moved': closed },
      outputs: { 'looked#2/caughtUp/level/sync': { status: 'up_to_date', settled: [] } }
    })

    expect(names(run)).not.toContain(`${landing}/refused`)
    expect(names(run)).toContain('looked#2/caughtUp/level/sync')
    expect(run.output).toMatchObject({ status: 'merged' })
  })

  it('leaves a ChangeRequest someone took out of the queue to them', async () => {
    const run = await conducting(own, {
      hostSteps: { [queue]: available },
      events: { [`${landing}/queueLooked/moved`]: dequeued('MANUAL') }
    })

    expect(run.output).toMatchObject({
      status: 'needs_you',
      reason: 'Someone took it out of the merge queue of main'
    })
  })

  it('lands a head the queue refused once and then took out for a conflict, asking nobody', async () => {
    const forge: Forge = { head: own.head, conflicts: false, queued: false }
    let refusals = 0

    const run = await landingOn(forge, {
      enqueued: () => {
        if (forge.conflicts) return { status: 'refused', reason: 'The pull request has conflicts' }

        if (refusals === 0) {
          refusals++

          return { status: 'refused', reason: 'GitHub rejected the delivery operation (200)' }
        }

        // Another ChangeRequest merges first, and the queue takes this head out at once without saying why.
        if (forge.head === own.head) forge.conflicts = true
        else forge.queued = true

        return { status: 'queued' }
      },
      synced: () => {
        if (forge.head === own.head && !forge.conflicts) return { status: 'up_to_date', settled: [] }

        Object.assign(forge, { head: level, conflicts: false })

        return caughtUpFrom(own.head)
      },
      woken: step => (forge.queued && step.includes('/queueLooked') ? closed : undefined)
    })

    expect(run.output).toMatchObject({ status: 'merged', revision: sha('9') })
    expect(run.enqueued).toEqual([own.head, own.head, level].map(queuedAt))
    expect(run.questions).toEqual([])
  })
})
