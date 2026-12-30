import { retriedChildStep, type LoopDefinition } from '@kitman-sh/sdk/loop'
import { runProgram, type ProgramPorts } from '@kitman-sh/sdk/program'
import { JournalChildFailed, journalFailure, journalSuccess } from '@kitman/core/run-journal'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type * as Schema from 'effect/Schema'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'

type Results = { readonly [step: string]: Schema.Json }

type Launch = { readonly step: string; readonly deferredName: string }

/**
 * A Run on the engine a Runner uses, suspended while anything it waits on is unsettled and replayed from its journal
 * each time something settles. `testLoop` settles every launch at once, so it cannot hold one open beside others.
 */
export const durableRun = <In, Out, E>(
  loop: LoopDefinition<In, Out, E>,
  options: {
    readonly input: Schema.Json
    readonly granted: readonly string[]
    readonly hostStep: (request: { readonly hostStep: string; readonly request: Schema.Json }) => Schema.Json
  }
) => {
  const activities: Record<string, Schema.Json> = {}
  const deferreds: Record<string, Schema.Json> = {}
  const settled = new Map<string, Schema.Json>()
  const launches = new Map<string, string>()
  const questions: string[] = []
  const children: { readonly step: string; readonly input: Schema.Json }[] = []
  const stopped: string[] = []
  const verifications: { readonly step: string; readonly revision: string | undefined }[] = []
  let output: Schema.Json | undefined
  let failure: string | undefined

  const launched = <Id>({ step, deferredName }: Launch, id: Id) =>
    Effect.sync(() => {
      launches.set(step, deferredName)

      return id
    })

  const unused = (what: string) => Effect.die(`durableRun does not take ${what}`)

  const ports: ProgramPorts = {
    journal: {
      recordActivity: ({ name, attempt, exit }) =>
        Effect.sync(() => {
          activities[`${name}/${attempt}`] = exit
        }),
      deferredDone: ({ name, exit }) =>
        Effect.sync(() => {
          deferreds[name] = exit
        }),
      scheduleClock: () => Effect.void,
      suspend: Effect.void,
      finish: outcome =>
        Effect.sync(() => {
          if (outcome.status === 'completed') output = outcome.output
          else failure = outcome.failureSummary
        })
    },
    capabilities: {
      putQuestion: question => {
        questions.push(question.step)

        return launched(question, { questionId: question.step })
      },
      startAgentStep: step => launched(step, { stepAttemptId: step.step }),
      startCapture: () => unused('captures'),
      putDecisionQuestion: question => {
        questions.push(question.step)

        return launched(
          { step: question.step, deferredName: question.deferredName ?? `ask/${question.step}` },
          { questionId: question.step, runId: 'run-1' }
        )
      },
      startVerification: verification => {
        verifications.push({ step: verification.step, revision: verification.revision })

        return launched(verification, { verificationId: verification.step })
      },
      admitChild: child => {
        children.push({ step: child.step, input: child.input })

        return launched(child, { runId: `run-${child.step}` })
      },
      awaitEvent: wait => launched(wait, undefined),
      claimResource: () => Effect.void,
      stopLaunches: ({ deferredNames }) =>
        Effect.sync(() => {
          stopped.push(...deferredNames)
        }),
      runHostStep: request => Effect.sync(() => options.hostStep(request)),
      createRunFile: () => unused('Run Files'),
      runFileParts: () => unused('Run Files'),
      completeRunFile: () => unused('Run Files')
    }
  }

  const execute = Effect.suspend(() =>
    runProgram(
      loop,
      {
        kind: 'orchestration',
        id: 'work-1',
        teamId: 'team-1',
        runId: 'run-1',
        loopDigest: 'a'.repeat(64),
        input: options.input,
        granted: [...options.granted],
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
        context: {
          branch: 'kitman/plan/run-1',
          startedBy: { kind: 'person', userId: 'user-1', attended: true },
          releaseTrigger: { trigger: 'milestone', layer: 'mission' }
        },
        journal: { activities: { ...activities }, deferreds: { ...deferreds } }
      },
      ports
    ).pipe(Effect.provide(Layer.merge(BunServices.layer, FetchHttpClient.layer)))
  )

  /** Writes each result whose Step was launched to the journal, and says whether there was one. */
  const deliver = () => {
    let delivered = false

    for (const [step, result] of settled) {
      const deferredName = launches.get(step)

      if (deferredName === undefined || deferreds[deferredName] !== undefined) continue
      deferreds[deferredName] = result
      delivered = true
    }

    return delivered
  }

  /** Holds each journal entry until its Step launches, and runs until the Run ends or waits on others. */
  const resume = (entries: Results) =>
    Effect.gen(function* () {
      for (const [step, entry] of Object.entries(entries)) settled.set(step, entry)
      deliver()

      let status = yield* execute

      while (status === 'suspended' && deliver()) status = yield* execute

      return status
    })

  const each = <A>(values: { readonly [step: string]: A }, entryOf: (value: A, step: string) => Schema.Json) =>
    Object.fromEntries(Object.entries(values).map(([step, value]) => [step, entryOf(value, step)]))

  return {
    questions,
    children,
    /** The journal entries of the Questions withdrawn and the Child Runs canceled, such as `ask/<step>`. */
    stopped,
    verifications,
    output: () => output,
    failure: () => failure,
    /** Settles these Steps, at once or when they launch, and runs until the Run ends or waits on others. */
    settle: (results: Results) => resume(each(results, journalSuccess)),
    /** Completes the retry a person started of this failed Child Run, as `settle` settles a Step. */
    settleRetry: (step: string, output: Schema.Json) => {
      const retry = retriedChildStep(step, `run-${step}`)

      launches.set(retry, `call/${retry}`)

      return resume({ [retry]: journalSuccess(output) })
    },
    /** Fails these Child Runs, each with its reason, as `settle` settles them. */
    fail: (reasons: { readonly [step: string]: string }) =>
      resume(
        each(reasons, (reason, step) =>
          journalFailure(JournalChildFailed.make({ step, loop: 'build', reason, runId: `run-${step}` }))
        )
      )
  }
}
