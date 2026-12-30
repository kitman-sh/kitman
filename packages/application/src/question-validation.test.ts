import { mintStepCredential } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { Notifications } from '@kitman/tasks/application'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { identity } from 'effect/Function'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { ApplicationError } from './errors'
import { questionsStore } from './program-run/questions'
import { RunService, RunServiceLive } from './run.service'

const secretToken = ['ghp', 'K1tmanTestOnlyNotARealToken0000000000'].join('_')

const queryUrl = 'https://example.com/callback?code=secret123'

const stepSecret = 'question-validation-step-secret'

const lease = {
  workUnitId: 'wu-1',
  leaseOwnerId: 'runner-1',
  runnerReplicaId: 'rep-1',
  leaseId: 'lease-1',
  attempt: 1,
  fencingToken: '1',
  capacitySlot: 'slot-1'
}

interface QueryChain {
  readonly from: () => QueryChain
  readonly innerJoin: () => QueryChain
  readonly leftJoin: () => QueryChain
  readonly where: () => QueryChain
  readonly for: () => QueryChain
  readonly orderBy: () => QueryChain
  readonly limit: () => Effect.Effect<readonly unknown[]>
}

const makeQuery = (rows: readonly unknown[]): QueryChain => {
  const result = Effect.succeed(rows)

  const chain: QueryChain = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    for: () => chain,
    orderBy: () => chain,
    limit: () => result
  }

  return chain
}

const makePutQuestionStore = () => {
  const future = toDate(wallClockMillis() + 60_000)

  const db = {
    transaction: <A, E, R>(fn: (tx: never) => Effect.Effect<A, E, R>) => {
      const runRow = {
        id: 'run-1',
        workspaceId: 'ws-1',
        teamId: null,
        taskId: null,
        parentRunId: null,
        contextJson: {},
        grantedCapabilities: ['ask'],
        triggerJson: { metadata: {} }
      }

      const responses = [
        [{ run: runRow }],
        [{ runId: 'run-1', parentRunId: null }],
        [runRow],
        [
          {
            unit: {
              id: 'wu-1',
              status: 'active',
              leaseOwnerId: lease.leaseOwnerId,
              leaseRunnerReplicaId: lease.runnerReplicaId,
              leaseId: lease.leaseId,
              fencingToken: lease.fencingToken,
              capacitySlot: lease.capacitySlot,
              leaseExpiresAt: future
            },
            holderServes: true
          }
        ]
      ]

      let call = 0

      const tx = {
        select: () => makeQuery(responses[call++] ?? [])
      }

      // SAFETY: test double; only the reads performed before declaration validation are exercised.
      return fn(tx as never)
    }
  }

  // SAFETY: test double; declaration validation fails before any write, notification or feedback call.
  return questionsStore({
    db: db as never,
    noticed: identity,
    feedbackFiler: undefined
  } as never)
}

const makeAskFromStepLayer = () => {
  const db = {
    select: () =>
      makeQuery([
        {
          attempt: {
            id: 'attempt-1',
            stepKey: 'build',
            runId: 'run-1',
            deferredName: 'agent_work/build',
            status: 'waiting',
            launchJson: null
          },
          leaseId: lease.leaseId,
          fencingToken: lease.fencingToken
        }
      ])
  }

  // SAFETY: test double; askFromStep refuses invalid options before any transaction or notification runs.
  return RunServiceLive.pipe(
    Layer.provide(Layer.succeed(KitmanDb, db as never)),
    Layer.provide(Layer.succeed(Notifications, {} as never))
  )
}

const expectRefused = <A>(effect: Effect.Effect<A, Error>) =>
  effect.pipe(
    Effect.flip,
    Effect.filterOrElse(
      (error): error is ApplicationError => error instanceof ApplicationError,
      error => Effect.die(new Error(`Expected ApplicationError, got ${String(error)}`))
    )
  )

describe('putQuestion declaration validation', () => {
  it.effect('refuses a credential or query URL inside optionDescriptions without echoing it', () =>
    Effect.gen(function* () {
      const store = makePutQuestionStore()

      const matched = yield* expectRefused(
        store.putQuestion(lease, {
          step: 'choose',
          prompt: 'Which path?',
          options: ['Keep', 'Rotate'],
          optionDescriptions: { Rotate: `Uses ${queryUrl}` },
          deferredName: 'ask/choose'
        })
      )

      expect(matched.code).toBe('question_declaration_invalid')
      expect(matched.message).toContain('options[1].description')
      expect(matched.message).toContain('credential-url')
      expect(matched.message).not.toContain('secret123')

      const extra = yield* expectRefused(
        store.putQuestion(lease, {
          step: 'choose',
          prompt: 'Which path?',
          options: ['Keep', 'Rotate'],
          optionDescriptions: { Other: `Bearer token ${secretToken}` },
          deferredName: 'ask/choose'
        })
      )

      expect(extra.code).toBe('question_declaration_invalid')
      expect(extra.message).toContain('optionDescriptions[0].description')
      expect(extra.message).not.toContain(secretToken)
    })
  )

  it.effect('refuses a credential-bearing option before mismatch errors can echo it', () =>
    Effect.gen(function* () {
      const store = makePutQuestionStore()
      const badOption = `Use ${secretToken}`

      for (const mismatch of [
        { default: 'other' },
        { recommended: 'other' },
        { auto: 'other' },
        { unattendedAuto: 'other' }
      ]) {
        const error = yield* expectRefused(
          store.putQuestion(lease, {
            step: 'choose',
            prompt: 'Which path?',
            options: [badOption, 'Keep'],
            deferredName: 'ask/choose',
            ...mismatch
          })
        )

        expect(error.code).toBe('question_declaration_invalid')
        expect(error.message).toContain('options[0]')
        expect(error.message).not.toContain(secretToken)
      }
    })
  )

  it.effect('refuses a credential-bearing default, auto, or unattendedAuto on a free-text Question', () =>
    Effect.gen(function* () {
      const store = makePutQuestionStore()

      for (const [field, value, label] of [
        ['default', queryUrl, 'default'],
        ['auto', `Use ${secretToken}`, 'full-auto answer'],
        ['unattendedAuto', queryUrl, 'unattended full-auto answer']
      ] as const) {
        const error = yield* expectRefused(
          store.putQuestion(lease, {
            step: 'explain',
            prompt: 'What next?',
            deferredName: 'ask/explain',
            [field]: value
          })
        )

        expect(error.code).toBe('question_declaration_invalid')
        expect(error.message).toContain(label)
        expect(error.message).not.toContain('secret123')
        expect(error.message).not.toContain(secretToken)
      }
    })
  )
})

describe('askFromStep option validation ordering', () => {
  it.effect('refuses a credential-bearing option before recommendation errors can echo it', () =>
    Effect.gen(function* () {
      const credential = mintStepCredential(stepSecret, {
        stepAttemptId: 'attempt-1',
        leaseId: lease.leaseId,
        fencingToken: lease.fencingToken
      })

      const service = yield* RunService

      if (service.askFromStep === undefined) return expect.fail('askFromStep is not available')

      const error = yield* expectRefused(
        service.askFromStep({
          attemptId: 'attempt-1',
          credential,
          secret: stepSecret,
          prompt: 'Which path?',
          options: [`Use ${secretToken}`, 'Keep'],
          recommended: 'other',
          recommendationReason: 'Testing ordering.'
        })
      )

      expect(error.code).toBe('question_declaration_invalid')
      expect(error.message).toContain('options[0]')
      expect(error.message).not.toContain(secretToken)

      const descriptionError = yield* expectRefused(
        service.askFromStep({
          attemptId: 'attempt-1',
          credential,
          secret: stepSecret,
          prompt: 'Which path?',
          options: [{ value: 'Rotate', description: `Uses ${queryUrl}` }, 'Keep']
        })
      )

      expect(descriptionError.code).toBe('question_declaration_invalid')
      expect(descriptionError.message).toContain('options[0].description')
      expect(descriptionError.message).not.toContain('secret123')
    }).pipe(Effect.provide(makeAskFromStepLayer()))
  )
})
