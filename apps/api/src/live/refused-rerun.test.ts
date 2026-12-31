import { describe, expect, it } from '@effect/vitest'
import {
  EventService,
  ExternalEffectLedger,
  HostEffects,
  HostEffectsLive,
  KitmanDb,
  ProgramRunStore,
  ReleaseHistories,
  type ProgramRunStoreValue
} from '@kitman/application'
import { RunnerHeaders, RunnerRpcs } from '@kitman/live/rpc/runner'
// oxlint-disable-next-line no-restricted-imports -- runs the shipped Conductor against the API's own refusal; no API code does
import { RerunPipelineStep, testLoop, type PipelineStatus } from '@kitman-sh/sdk/loop'
import { hostStepCall, requested } from '@kitman-sh/sdk/program'
import { Notifications } from '@kitman/tasks/application'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import { RpcClient, RpcTest } from 'effect/rpc'
import conductor from '../../../../kits/software-engineering/src/conductor'
import { AgentBindings } from '../auth/agent-actor'
import { BetterAuthService } from '../auth/auth'
import { recorded } from '../forge-gateway/replay.test-support'
import { Db } from '../infra/db'
import { silentNotifications } from '../notifications.test-support'
import { ForgeConnectionService } from '../services/forge-connection.service'
import { ForgeWritesLive } from '../services/forge-writes.service'
import { RunnerService, type RunnerServiceValue } from '../services/runner.service'
import { withFakeFetch } from '../test/fake-fetch'
import { runnerRpcLayer } from './runner-rpc'

const repository = '/repos/forges-fixtures/forges-fixtures'

const head = '7e423f725601d2184b772243d32c0b65c4f5e322'

const target = '6c1cfa7b4e7847ef986e2d1c4038ff2679440f58'

const failedPipeline: PipelineStatus = {
  head,
  status: 'failed',
  source: 'forge',
  jobs: [{ name: 'test', status: 'failed', logTail: 'FAIL environment-snapshots.test.ts' }]
}

const lease = {
  workUnitId: 'work-1',
  leaseOwnerId: 'runner-1',
  runnerReplicaId: 'replica-1',
  leaseId: 'lease-1',
  attempt: 1,
  fencingToken: 'fence-1',
  capacitySlot: 'slot-1'
}

const programHeaders = {
  authorization: `Bearer kpc1.${Buffer.from('work-1').toString('base64url')}.mac`,
  [RunnerHeaders.runnerId]: 'runner-1',
  [RunnerHeaders.protocolVersion]: '1'
}

const withoutActions = () =>
  Response.json(
    { message: 'Resource not accessible by integration', status: '403' },
    { status: 403, headers: { 'x-accepted-github-permissions': 'actions=write' } }
  )

const stillRunning = () =>
  Response.json(
    { message: 'This workflow is already running', status: '403' },
    { status: 403, headers: { 'x-accepted-github-permissions': 'actions=write' } }
  )

/** GitHub with one failed job on the pull request, where every read answers and `rerun` answers a rerun. */
const githubAnswering = (rerun: () => Response) => {
  const answers = new Map([
    [`GET ${repository}/pulls/136`, () => Response.json(recorded('github', 'pull-update')[0]?.response.body)],
    [`GET ${repository}/branches/main`, () => Response.json({ name: 'main', commit: { sha: target } })],
    [
      `GET ${repository}/commits/${head}/check-runs`,
      () =>
        Response.json({
          total_count: 1,
          check_runs: [
            {
              id: 12,
              name: 'test',
              head_sha: head,
              status: 'completed',
              conclusion: 'failure',
              html_url: 'https://github.com/forges-fixtures/forges-fixtures/actions/runs/901/job/12'
            }
          ]
        })
    ],
    [`GET ${repository}/commits/${head}/status`, () => Response.json({ state: 'pending', statuses: [] })],
    [`POST ${repository}/actions/runs/901/rerun-failed-jobs`, rerun]
  ])

  return withFakeFetch((url, init) => {
    const request = `${init?.method ?? 'GET'} ${decodeURIComponent(new URL(url).pathname)}`

    return answers.get(request)?.() ?? Response.json({ message: `No answer for ${request}` }, { status: 501 })
  })
}

const connection = {
  id: 'connection-1',
  provider: 'github',
  status: 'connected',
  encryptedCredentialsJson: { version: 1, algorithm: 'AES-256-GCM' },
  settingsJson: { host: 'github.com', authKind: 'github_app', installationId: '42', externalAccountId: '7' }
}

const programs: Pick<ProgramRunStoreValue, 'hostEffectTarget'> = {
  hostEffectTarget: () =>
    Effect.succeed({
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      runId: 'run-1',
      rootRunId: 'run-1',
      repository: {
        workspaceId: 'workspace-1',
        repoBindingId: 'repo-1',
        provider: 'github',
        host: 'github.com',
        owner: 'forges-fixtures',
        name: 'forges-fixtures',
        providerRepositoryId: '1411702196'
      },
      changeRequestNumber: '136',
      sourceBranch: 'forges-fixtures/20261017151345-1',
      targetBranch: 'main'
    })
}

// SAFETY: test doubles; a rerun reads one connection row, its token and the ChangeRequest's target.
const hostEffects = HostEffectsLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      ForgeWritesLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Db, {
              select: () => ({ from: () => ({ where: () => ({ limit: () => Effect.succeed([connection]) }) }) })
            } as never),
            Layer.succeed(ForgeConnectionService, { access: () => Effect.succeed({ token: 'test-token' }) } as never)
          )
        )
      ),
      Layer.succeed(ProgramRunStore, programs as ProgramRunStoreValue),
      Layer.succeed(EventService, {} as never),
      Layer.succeed(ExternalEffectLedger, {} as never),
      Layer.succeed(KitmanDb, {} as never),
      Layer.succeed(ReleaseHistories, {} as never),
      Layer.succeed(Notifications, silentNotifications)
    )
  )
)

/** Runs a pipeline's failed jobs again as a Run's program does: over the Runner RPC, to Kitman's own host effects. */
const rerunOverRpc = Effect.gen(function* () {
  const effects = yield* HostEffects

  const runners: Partial<RunnerServiceValue> = { programHostEffects: () => Effect.succeed(effects) }

  const { layer } = yield* runnerRpcLayer.pipe(
    Effect.provideContext(
      // SAFETY: test doubles; a program's host Step reaches only programHostEffects.
      Context.make(RunnerService, runners as RunnerServiceValue).pipe(
        Context.add(BetterAuthService, {} as never),
        Context.add(AgentBindings, {} as never)
      )
    )
  )

  const client = yield* RpcTest.makeClient(RunnerRpcs).pipe(Effect.provide(layer))

  return hostStepCall(RerunPipelineStep, payload =>
    requested(payload.step, RpcClient.withHeaders(client.RunHostStep({ lease, ...payload }), programHeaders))
  )
}).pipe(Effect.provide(hostEffects))

describe('a rerun of failed jobs the forge refuses', () => {
  it.effect('tells a person which pull request and permission it needs when GitHub answers a rerun with 403', () => {
    const github = githubAnswering(withoutActions)

    return Effect.gen(function* () {
      const rerun = yield* rerunOverRpc

      const run = yield* testLoop(conductor, {
        input: { changeRequestId: 'cr-1', merge: true },
        context: {
          continuing: undefined,
          team: undefined,
          releaseTrigger: { trigger: 'merge', layer: 'workspace' }
        },
        outputs: { 'ciFixed/ci-fix': { verdict: 'flaky', summary: 'Passed locally twice' } },
        answers: { 'stopAsked/stopped': 'stop' },
        activities: {
          changeRequestRead: { pipeline: () => Effect.succeed(failedPipeline) },
          mergeChangeRequest: { rerun }
        }
      })

      expect(Exit.isFailure(run.result) ? String(run.result.cause) : '').not.toContain('Journal write failed')

      const ending = Exit.isSuccess(run.result) ? [`${run.result.value.status}: ${run.result.value.reason}`] : []
      const told = [...ending, ...run.questions.map(question => question.prompt)].join('\n')

      expect(told).toMatch(/\b136\b/)
      expect(told).toMatch(/\bactions\b.*\bpermission|\bpermission.*\bactions\b/is)
    }).pipe(github.provide, Effect.scoped)
  })

  it.effect('asks again, rather than give up, while GitHub refuses because the run still goes', () => {
    const answers = [stillRunning, () => Response.json({}, { status: 201 })]
    const github = githubAnswering(() => (answers.shift() ?? withoutActions)())

    return Effect.gen(function* () {
      const effects = yield* HostEffects
      const rerun = effects.rerunPipeline(lease, { step: 'rerun', changeRequestId: 'cr-1' })

      expect(yield* Effect.flip(rerun)).toMatchObject({
        code: 'effect_unconfirmed',
        message: expect.stringContaining('still running')
      })
      expect(yield* rerun).toMatchObject({ pipelines: 1 })
    }).pipe(Effect.provide(hostEffects), github.provide)
  })
})
