import type { Mutable } from 'effect/Types'
import { describe, expect, it } from '@effect/vitest'
import { journalSuccess, type OrchestrationWorkUnit, type RunJournal } from '@kitman/core'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import { Activity, DurableDeferred } from 'effect/workflow'
import { ask, claim, defineLoop, first, letGo, step, StepFailed, type LoopServices, type StepError } from '../loop'
import { runProgram, type ProgramCapabilities, type ProgramJournal } from './engine'

/** A RunJournal the test double writes into as the engine runs. */
type WritableJournal = { -readonly [Key in keyof RunJournal]: Mutable<RunJournal[Key]> }

type Body = Effect.Effect<unknown, StepError, LoopServices>

const stage = 'stage'

const loopOf = (body: Body) =>
  defineLoop({
    id: 'claiming',
    input: Schema.Struct({}),
    output: Schema.Void,
    title: 'Sample',
    agents: {},
    checkout: 'none',
    capabilities: ['claim', 'ask'],
    run: () => Effect.asVoid(Effect.orDie(body))
  })

const unavailable = new RunnerRpcError({ code: 'unavailable', message: 'Kitman is unavailable', status: 503 })

/**
 * One Run as Kitman keeps it: a lease reads the journal as it stood when it began, and a claim Kitman grants while it
 * runs reaches the program in the next.
 */
const kitman = () => {
  const journal: WritableJournal = { activities: {}, deferreds: {} }

  const log: string[] = []
  const failing = new Map<string, RunnerRpcError>()
  const unanswered = new Set<string>()
  const slow = new Map<string, number>()
  const heldByAnother = new Set<string>()
  const held = new Set<string>()
  const waits = new Map<string, string>()

  const request = (entry: string, apply: () => void = () => undefined) =>
    Effect.gen(function* () {
      log.push(entry)
      const failure = failing.get(entry)

      failing.delete(entry)

      if (failure === undefined) apply()
      yield* Effect.sleep(slow.get(entry) ?? 0)

      if (failure !== undefined) return yield* failure

      if (unanswered.delete(entry)) return yield* unavailable
    })

  /** Each claim granted and not ended, by its deferred. */
  const grants = new Map<string, string>()
  const ended = new Set<string>()
  /** The claims each let-go ended. */
  const letGos: (readonly string[])[] = []

  const grant = (name: string, resource: string) => {
    held.add(resource)
    grants.set(name, resource)
    journal.deferreds[name] ??= journalSuccess({ status: 'granted', resource })
  }

  const claimOf = (name: string, resource: string) => {
    if (name in journal.deferreds || ended.has(name)) return void log.push(`ignored ${name}`)

    if (heldByAnother.has(resource)) waits.set(name, resource)
    else grant(name, resource)
  }

  const letGoOf = (name: string, resource: string, claims?: readonly string[]) => {
    if (name in journal.deferreds) return
    const live = [...grants].flatMap(([claim, of]) => (of === resource ? [claim] : []))
    const ends = claims ?? live

    letGos.push(ends)
    journal.deferreds[name] = journalSuccess(null)

    for (const claim of ends) {
      ended.add(claim)
      waits.delete(claim)
      grants.delete(claim)
    }

    if (live.some(claim => !ends.includes(claim))) return
    held.delete(resource)

    for (const [waiting, wanted] of waits)
      if (wanted === resource && !heldByAnother.has(resource)) {
        waits.delete(waiting)
        grant(waiting, resource)
        break
      }
  }

  const port: ProgramJournal = {
    recordActivity: ({ name, attempt, exit }) =>
      Effect.suspend(() => {
        if (failing.delete(`record ${name}`)) return Effect.fail(unavailable)
        journal.activities[`${name}/${attempt}`] = exit

        return Effect.void
      }),
    deferredDone: ({ name, exit }) =>
      Effect.andThen(
        Effect.sleep(slow.get(`done ${name}`) ?? 0),
        Effect.sync(() => {
          journal.deferreds[name] ??= exit
        })
      ),
    scheduleClock: () => Effect.void,
    suspend: Effect.sync(() => void log.push('suspend')),
    finish: outcome => Effect.sync(() => void log.push(outcome.status))
  }

  const reached: Pick<ProgramCapabilities, 'claimResource' | 'putQuestion' | 'stopLaunches'> = {
    claimResource: ({ step, resource, action, deferredName, claims }) =>
      request(`${action} ${step}`, () => {
        if (action === 'let_go') letGoOf(deferredName, resource, claims)
        else claimOf(deferredName, resource)
      }),
    putQuestion: ({ step }) => Effect.as(request(`ask ${step}`), { questionId: step }),
    stopLaunches: ({ step, deferredNames }) =>
      request(`stop ${step}`, () => {
        for (const name of deferredNames) waits.delete(name)
      })
  }

  // SAFETY: the Loops here reach only these calls.
  const capabilities = reached as ProgramCapabilities

  const work = (): OrchestrationWorkUnit => ({
    kind: 'orchestration',
    id: 'work-1',
    teamId: 'team-1',
    runId: 'run-1',
    loopDigest: 'a'.repeat(64),
    input: {},
    granted: ['claim', 'ask'],
    lease: {
      leaseOwnerId: 'runner-1',
      runnerReplicaId: 'replica-1',
      leaseId: 'lease-1',
      attempt: 1,
      fencingToken: '1',
      capacitySlot: 'slot-1',
      leaseExpiresAt: '2999-01-01T00:00:00.000Z',
      lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
    },
    journal: { activities: { ...journal.activities }, deferreds: { ...journal.deferreds } },
    program: { loopId: 'claiming', credential: 'credential-1' }
  })

  return {
    log,
    failing,
    /** Requests Kitman takes but cannot answer. */
    unanswered,
    /** Milliseconds Kitman takes to answer a request. */
    slow,
    held,
    journal,
    waits,
    heldByAnother,
    resolve: (name: string) => {
      journal.deferreds[name] = journalSuccess(null)
    },
    answer: (name: string) => {
      journal.deferreds[`ask/${name}`] = journalSuccess('yes')
    },
    letGos,
    /** Puts the stopped Run, which holds nothing, back to running as Kitman does. */
    resume: () => {
      held.clear()
      grants.clear()
      ended.clear()
      waits.clear()

      for (const entries of [journal.activities, journal.deferreds])
        for (const name of Object.keys(entries))
          if (/^(claim|let_go|claim_end|step)\/|failing/.test(name)) delete entries[name]
    },
    /** Grants what waits for `resource`, as when another Run lets it go. */
    free: (resource: string) => {
      heldByAnother.delete(resource)

      for (const [waiting, wanted] of waits)
        if (wanted === resource) {
          waits.delete(waiting)
          grant(waiting, resource)
          break
        }
    },
    /** Runs the Loop for one lease, giving what it logged. */
    lease: (body: Body) =>
      Effect.suspend(() => {
        const from = log.length

        return runProgram(loopOf(body), work(), { journal: port, capabilities }).pipe(
          Effect.provide(Layer.merge(BunServices.layer, FetchHttpClient.layer)),
          Effect.timeoutOrElse({
            duration: '2 seconds',
            orElse: () => Effect.sync(() => void log.push('hung'))
          }),
          Effect.catch(error => Effect.sync(() => void log.push(error._tag))),
          Effect.map(() => log.slice(from))
        )
      }),
    note: (name: string) => Activity.make({ name, execute: Effect.sync(() => void log.push(name)) }),
    /** Notes whether the Run holds `resource` when the Loop first uses it. */
    use: (name: string, resource = stage) =>
      Activity.make({
        name: `use/${name}`,
        execute: Effect.sync(() => void log.push(held.has(resource) ? `${name} holding` : `${name} without`))
      })
  }
}

type Kitman = ReturnType<typeof kitman>

const waitingOn = (name: string) => DurableDeferred.await(DurableDeferred.make(name, { success: Schema.Null }))

const asking = (name: string) =>
  ask(name, { prompt: 'Go?', options: ['yes', 'no'], recommended: 'yes', recommendationReason: 'It is ready.' })

const holding = (name: string, end: Body, resource = stage) =>
  step(name, {
    payload: {},
    run: () => Effect.andThen(claim('hold', { resource }), Effect.asVoid(Effect.orDie(end)))
  })

const around = (body: Body) => step('around', { payload: {}, run: () => Effect.asVoid(Effect.orDie(body)) })({})

const requestsOf = (log: readonly string[]) => log.filter(entry => /^(claim|let_go) /.test(entry))

const after = (plane: Kitman, body: Body) =>
  Effect.gen(function* () {
    yield* body
    yield* plane.use('after')
    yield* waitingOn('later')
    yield* plane.note('done')
  })

/** Leases the Run until it waits on `later`, then once more after it is resolved, giving every request it made. */
const toEnd = (plane: Kitman, body: Body, leases = 4) =>
  Effect.gen(function* () {
    for (let lease = 0; lease < leases; lease++) yield* plane.lease(body)
    plane.resolve('later')
    yield* plane.lease(body)

    return requestsOf(plane.log)
  })

describe('a claim taken in a defined Step', () => {
  it.live('is let go once when the Step ends with an outcome, and a replay neither claims nor frees it again', () =>
    Effect.gen(function* () {
      const plane = kitman()
      const body = after(plane, holding('deploying', plane.use('deploying'))({}))

      expect(yield* toEnd(plane, body)).toEqual(['claim deploying/hold', 'let_go deploying/hold'])
      expect(plane.log).toContain('deploying holding')
      expect(plane.log).toContain('after without')
      expect(plane.log.at(-1)).toBe('completed')
      expect(plane.letGos).toEqual([['claim/deploying/hold']])
    })
  )

  it.live('is let go once when the Step fails', () =>
    Effect.gen(function* () {
      const plane = kitman()

      const failing = holding(
        'failing',
        Effect.andThen(
          plane.use('failing'),
          Effect.fail(new StepFailed({ step: 'failing', reason: 'Smoke test failed' }))
        )
      )({})

      const body = after(plane, Effect.exit(failing))

      expect(yield* toEnd(plane, body)).toEqual(['claim failing/hold', 'let_go failing/hold'])
      expect(plane.log).toContain('after without')
    })
  )

  it.live('is let go once when the Step fails with a defect beside an interrupt, as it did not park', () =>
    Effect.gen(function* () {
      const plane = kitman()
      const failing = holding('failing', Effect.failCause(Cause.combine(Cause.die('boom'), Cause.interrupt())))({})
      const body = after(plane, Effect.exit(failing))

      expect(yield* toEnd(plane, body)).toEqual(['claim failing/hold', 'let_go failing/hold'])
      expect(plane.log).toContain('after without')
    })
  )

  it.live('is kept while the Step waits across leases, and let go once it ends', () =>
    Effect.gen(function* () {
      const plane = kitman()
      const body = after(plane, holding('waiting', Effect.andThen(waitingOn('approved'), plane.use('waiting')))({}))

      for (let lease = 0; lease < 3; lease++) yield* plane.lease(body)
      expect(requestsOf(plane.log)).toEqual(['claim waiting/hold'])
      expect([...plane.held]).toEqual([stage])
      plane.resolve('approved')
      expect(yield* toEnd(plane, body)).toEqual(['claim waiting/hold', 'let_go waiting/hold'])
      expect(plane.log).toContain('waiting holding')
      expect(plane.log).toContain('after without')
    })
  )

  it.live('with `keep: "run"` is held across later Steps until the Run ends', () =>
    Effect.gen(function* () {
      const plane = kitman()

      const deploying = step('deploying', {
        payload: {},
        run: () => Effect.asVoid(claim('deploy', { resource: stage, keep: 'run' }))
      })

      const body = after(
        plane,
        Effect.andThen(deploying({}), step('smoke', { payload: {}, run: () => plane.use('smoke') })({}))
      )

      expect(yield* toEnd(plane, body)).toEqual(['claim deploying/deploy'])
      expect(plane.log).toContain('smoke holding')
      expect(plane.log).toContain('after holding')
    })
  )

  it.live('that a person stopped the Run around is claimed again by the resumed Run, and let go once', () =>
    Effect.gen(function* () {
      const plane = kitman()
      const body = after(plane, holding('waiting', Effect.andThen(waitingOn('approved'), plane.use('waiting')))({}))

      for (let lease = 0; lease < 2; lease++) yield* plane.lease(body)
      plane.resume()
      plane.resolve('approved')
      expect(yield* toEnd(plane, body)).toEqual(['claim waiting/hold', 'claim waiting/hold', 'let_go waiting/hold'])
      expect(plane.log).toContain('waiting holding')
      expect(plane.log).toContain('after without')
    })
  )

  it.live('is kept when the lease is lost as the Step asks, and let go once when it ends', () =>
    Effect.gen(function* () {
      const plane = kitman()
      const body = after(plane, holding('asks', Effect.andThen(asking('proceed'), plane.use('asks')))({}))

      yield* plane.lease(body)
      plane.failing.set('ask asks/proceed', unavailable)
      expect(yield* plane.lease(body)).toEqual(['ask asks/proceed', 'JournalWriteFailed'])
      yield* plane.lease(body)
      plane.answer('asks/proceed')
      expect(yield* toEnd(plane, body)).toEqual(['claim asks/hold', 'let_go asks/hold'])
      expect(plane.log).toContain('asks holding')
    })
  )

  it.live('is let go by the replay when Kitman failed the let-go its end sent', () =>
    Effect.gen(function* () {
      const plane = kitman()
      const body = after(plane, holding('outer', Effect.void)({}))

      yield* plane.lease(body)
      plane.failing.set('let_go outer/hold', unavailable)
      expect(yield* plane.lease(body)).toEqual(['let_go outer/hold', 'JournalWriteFailed'])
      expect(yield* toEnd(plane, body, 1)).toEqual(['claim outer/hold', 'let_go outer/hold', 'let_go outer/hold'])
      expect(plane.letGos).toEqual([['claim/outer/hold']])
      expect(plane.log).toContain('after without')
    })
  )

  it.live('stopped by a timeout is kept until the Step around it ends, and never claimed again', () =>
    Effect.gen(function* () {
      const plane = kitman()

      const body = after(
        plane,
        around(
          Effect.andThen(Effect.timeoutOption(holding('lost', Effect.never)({}), '100 millis'), plane.use('inside'))
        )
      )

      expect(yield* toEnd(plane, body)).toEqual(['claim around/lost/hold', 'let_go around/lost/hold'])
      expect(plane.log).toContain('inside holding')
      expect(plane.log).toContain('after without')
    })
  )

  it.live('stopped by a race at the top is claimed once however many leases replay it', () =>
    Effect.gen(function* () {
      const plane = kitman()

      const body = after(
        plane,
        Effect.race(holding('lost', Effect.never)({}), Effect.andThen(Effect.sleep('300 millis'), plane.note('won')))
      )

      expect(yield* toEnd(plane, body)).toEqual(['claim lost/hold'])
      expect(plane.log).toContain('after holding')
    })
  )

  it.live('in a `first` entry that lost is let go once the `first` settles, and not again on replay', () =>
    Effect.gen(function* () {
      const plane = kitman()

      const body = after(
        plane,
        Effect.andThen(
          first('gate', { drafted: holding('drafted', waitingOn('never'))({}), approved: waitingOn('approved') }),
          plane.use('settled')
        )
      )

      for (let lease = 0; lease < 2; lease++) yield* plane.lease(body)
      plane.resolve('approved')
      expect(yield* toEnd(plane, body)).toEqual(['claim drafted/hold', 'let_go drafted/hold'])
      expect(plane.log).toContain('settled without')
    })
  )

  it.live('in a `first` entry that is kept, and parked, is kept until the Run ends', () =>
    Effect.gen(function* () {
      const plane = kitman()

      const body = after(
        plane,
        around(
          Effect.andThen(
            first(
              'gate',
              { drafted: holding('drafted', waitingOn('never'))({}), approved: waitingOn('approved') },
              { keep: ['drafted'] }
            ),
            plane.use('settled')
          )
        )
      )

      for (let lease = 0; lease < 2; lease++) yield* plane.lease(body)
      plane.resolve('approved')
      expect(yield* toEnd(plane, body)).toEqual(['claim around/drafted/hold'])
      expect(plane.log).toContain('after holding')
    })
  )

  it.live('in a Step a race leaves parked is kept until the Step it was called in ends', () =>
    Effect.gen(function* () {
      const plane = kitman()

      const body = after(
        plane,
        around(
          Effect.andThen(
            Effect.race(holding('parked', waitingOn('never'))({}), Effect.sleep('50 millis')),
            plane.use('inside')
          )
        )
      )

      expect(yield* toEnd(plane, body)).toEqual(['claim around/parked/hold', 'let_go around/parked/hold'])
      expect(plane.log).toContain('inside holding')
      expect(plane.log).toContain('after without')
    })
  )

  it.live('parked at the top, a race leaves it kept until the Run ends', () =>
    Effect.gen(function* () {
      const plane = kitman()
      const body = after(plane, Effect.race(holding('parked', waitingOn('never'))({}), Effect.sleep('50 millis')))

      expect(yield* toEnd(plane, body)).toEqual(['claim parked/hold'])
      expect(plane.log).toContain('after holding')
    })
  )

  it.live('that fails beside an unanswered wait in a `first` settles the `first` with its failure', () =>
    Effect.gen(function* () {
      const plane = kitman()
      const failing = holding('failing', Effect.failCause(Cause.combine(Cause.die('boom'), Cause.interrupt())))({})
      const body = Effect.exit(first('gate', { failing, waiting: waitingOn('never') }))

      yield* plane.lease(Effect.andThen(body, plane.note('next')))
      expect(yield* plane.lease(Effect.andThen(body, plane.note('next')))).toEqual([
        'let_go failing/hold',
        'next',
        'completed'
      ])
    })
  )

  it.live('in a Step a detached fiber runs is not let go when the Step that forked it ends', () =>
    Effect.gen(function* () {
      const plane = kitman()

      const body = after(
        plane,
        Effect.andThen(
          around(Effect.asVoid(Effect.forkDetach(holding('lasting', waitingOn('never'))({})))),
          Effect.sleep('50 millis')
        )
      )

      expect(yield* toEnd(plane, body)).toEqual(['claim around/lasting/hold'])
      expect(plane.log).toContain('after holding')
    })
  )

  it.live('let go early ends only that claim, so a claim the Run holds of the same resource keeps it', () =>
    Effect.gen(function* () {
      const plane = kitman()

      const inner = step('inner', {
        payload: {},
        run: () => Effect.flatMap(claim('hold', { resource: stage }), held => letGo('let-go', held))
      })

      const body = after(plane, Effect.andThen(claim('deploy', { resource: stage }), inner({})))

      expect(yield* toEnd(plane, body)).toEqual(['claim deploy', 'claim inner/hold', 'let_go inner/let-go'])
      expect(plane.letGos).toEqual([['claim/inner/hold']])
      expect(plane.log).toContain('after holding')
    })
  )

  it.live('named as the let-go of another claim of the Step would be, keeps its own journal entries', () =>
    Effect.gen(function* () {
      const plane = kitman()

      const twice = step('twice', {
        payload: {},
        run: () => Effect.andThen(claim('stage', { resource: stage }), claim('let-go:stage', { resource: 'other' }))
      })

      const body = after(plane, twice({}))

      expect(yield* toEnd(plane, body)).toEqual([
        'claim twice/stage',
        'claim twice/let-go:stage',
        'let_go twice/stage',
        'let_go twice/let-go:stage'
      ])
      expect(plane.log.at(-1)).toBe('completed')
    })
  )

  it.live('taken and let go by many Steps names one claim in each let-go', () =>
    Effect.gen(function* () {
      const plane = kitman()
      const visits = 40

      const body = after(
        plane,
        Effect.forEach(
          Array.from({ length: visits }, (_, at) => at),
          at => holding(`s${at}`, Effect.void)({}),
          { discard: true }
        )
      )

      for (let lease = 0; lease < visits * 2; lease++) yield* plane.lease(body)
      plane.resolve('later')
      yield* plane.lease(body)
      expect(plane.letGos).toHaveLength(visits)
      expect(plane.letGos.every(ends => ends.length === 1)).toBe(true)
      expect(plane.log.at(-1)).toBe('completed')
    })
  )
})
