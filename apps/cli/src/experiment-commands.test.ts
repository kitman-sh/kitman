import { describe, expect, it } from '@effect/vitest'
import {
  DefaultExperimentErrorRate,
  experimentPerIntervalErrorRate,
  type Experiment,
  type ExperimentDeleted,
  type ExperimentHistory,
  type ExperimentList,
  type ExperimentShow,
  type Proposal
} from '@kitman/core'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { writeAuthStore } from './auth'
import { commandHelp } from './command-help'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, fakeFetch, logged, loggedLines, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch))

describe('kitman experiment CLI (KIT-836)', () => {
  it('documents the --error-rate trade-off in help text', () => {
    for (const args of [
      ['experiment', '--help'],
      ['experiment', 'create', '--help'],
      ['experiment', 'update', '--help']
    ]) {
      const help = commandHelp(args)

      expect(help).toBeDefined()
      expect(help).toContain('--error-rate')
      expect(help).toMatch(/lower rate needs more clusters/i)
      expect(help).toMatch(/noise/i)
    }
  })

  it.live(
    'runs create (--error-rate override), update, start, show (with perInterval), history, stop, and delete',
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          yield* loggedIn
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-exp-cli-' })
          const jsonPath = path.join(tmpDir, 'exp.json')

          yield* fs.writeFileString(
            jsonPath,
            encodeJsonStringSync({
              name: 'Builder trial',
              match: { agent: 'builder' },
              arms: [
                { name: 'control', set: {} },
                { name: 'challenger', set: { effort: 'high' } }
              ],
              baseline: 'control',
              design: 'paired',
              unit: 'task',
              measure: { signals: ['latency.ms', 'tokens.input'] },
              errorRate: 0.2
            })
          )

          const calls: Array<{ readonly method: string; readonly path: string; readonly body?: unknown }> = []
          let state: Experiment | undefined
          const revisions: ExperimentHistory['items'][number][] = []

          const toShow = (exp: Experiment): ExperimentShow => ({
            ...exp,
            perInterval: experimentPerIntervalErrorRate(exp)
          })

          const fetch = fakeFetch((rawUrl, init) => {
            const url = new URL(rawUrl)
            const method = init?.method ?? 'GET'
            const parsedBody = RuntimeType.isString(init?.body) ? decodeJsonStringSync(init.body) : undefined

            if (parsedBody === undefined) calls.push({ method, path: url.pathname })
            else calls.push({ method, path: url.pathname, body: parsedBody })

            if (method === 'GET' && url.pathname === '/v1/workspaces/workspace-1/experiments') {
              const list: ExperimentList = { workspaceId: 'workspace-1', items: state === undefined ? [] : [state] }

              return Response.json(list)
            }

            if (method === 'POST' && url.pathname === '/v1/workspaces/workspace-1/experiments') {
              const obj = RuntimeType.isJsonObject(parsedBody) ? parsedBody : {}
              const rate = RuntimeType.isNumber(obj.errorRate) ? obj.errorRate : DefaultExperimentErrorRate

              state = {
                id: 'exp-1',
                owner: { workspaceId: 'workspace-1' },
                name: RuntimeType.isString(obj.name) ? obj.name : 'Builder trial',
                match: { agent: 'builder' },
                arms: [
                  { name: 'control', set: {} },
                  { name: 'challenger', set: { effort: 'high' } }
                ],
                baseline: 'control',
                design: 'paired',
                unit: 'task',
                measure: { signals: ['latency.ms', 'tokens.input'] },
                errorRate: rate,
                stop: 'auto',
                status: 'draft',
                revision: 1,
                createdBy: 'user-1',
                createdAt: '2027-01-01T00:00:00.000Z',
                updatedAt: '2027-01-01T00:00:00.000Z'
              }
              revisions.push({
                id: 'rev-1',
                experimentId: state.id,
                owner: state.owner,
                revision: 1,
                action: 'created',
                name: state.name,
                match: state.match,
                arms: state.arms,
                baseline: state.baseline,
                design: state.design,
                unit: state.unit,
                measure: state.measure,
                errorRate: state.errorRate,
                stop: state.stop,
                status: state.status,
                createdBy: 'user-1',
                createdAt: state.createdAt
              })

              return Response.json(state)
            }

            if (method === 'PATCH' && url.pathname === '/v1/workspaces/workspace-1/experiments/exp-1' && state) {
              const obj = RuntimeType.isJsonObject(parsedBody) ? parsedBody : {}

              state = {
                ...state,
                errorRate: RuntimeType.isNumber(obj.errorRate) ? obj.errorRate : state.errorRate,
                revision: state.revision + 1
              }
              revisions.push({
                id: `rev-${state.revision}`,
                experimentId: state.id,
                owner: state.owner,
                revision: state.revision,
                action: 'updated',
                name: state.name,
                match: state.match,
                arms: state.arms,
                baseline: state.baseline,
                design: state.design,
                unit: state.unit,
                measure: state.measure,
                errorRate: state.errorRate,
                stop: state.stop,
                status: state.status,
                createdBy: 'user-1',
                createdAt: '2027-01-01T00:01:00.000Z'
              })

              return Response.json(state)
            }

            if (method === 'POST' && url.pathname === '/v1/workspaces/workspace-1/experiments/exp-1/start' && state) {
              state = {
                ...state,
                status: 'running',
                revision: state.revision + 1,
                startedAt: '2027-01-01T00:02:00.000Z'
              }
              revisions.push({
                id: `rev-${state.revision}`,
                experimentId: state.id,
                owner: state.owner,
                revision: state.revision,
                action: 'started',
                name: state.name,
                match: state.match,
                arms: state.arms,
                baseline: state.baseline,
                design: state.design,
                unit: state.unit,
                measure: state.measure,
                errorRate: state.errorRate,
                stop: state.stop,
                status: state.status,
                createdBy: 'user-1',
                createdAt: '2027-01-01T00:02:00.000Z'
              })

              return Response.json(state)
            }

            if (method === 'GET' && url.pathname === '/v1/workspaces/workspace-1/experiments/exp-1' && state) {
              return Response.json(toShow(state))
            }

            if (method === 'GET' && url.pathname === '/v1/workspaces/workspace-1/experiments/exp-1/history' && state) {
              const history: ExperimentHistory = {
                experimentId: state.id,
                owner: state.owner,
                deleted: false,
                items: revisions
              }

              return Response.json(history)
            }

            if (method === 'POST' && url.pathname === '/v1/workspaces/workspace-1/experiments/exp-1/stop' && state) {
              state = {
                ...state,
                status: 'stopped',
                revision: state.revision + 1,
                stoppedAt: '2027-01-01T00:03:00.000Z'
              }
              revisions.push({
                id: `rev-${state.revision}`,
                experimentId: state.id,
                owner: state.owner,
                revision: state.revision,
                action: 'stopped',
                name: state.name,
                match: state.match,
                arms: state.arms,
                baseline: state.baseline,
                design: state.design,
                unit: state.unit,
                measure: state.measure,
                errorRate: state.errorRate,
                stop: state.stop,
                status: state.status,
                createdBy: 'user-1',
                createdAt: '2027-01-01T00:03:00.000Z'
              })

              return Response.json(state)
            }

            if (method === 'DELETE' && url.pathname === '/v1/workspaces/workspace-1/experiments/exp-1' && state) {
              const deleted: ExperimentDeleted = {
                id: state.id,
                owner: state.owner,
                revision: state.revision + 1,
                deleted: true,
                createdBy: 'user-1',
                createdAt: '2027-01-01T00:04:00.000Z'
              }

              return Response.json(deleted)
            }

            return Response.json(
              { error: { code: 'not_found', message: `Unhandled ${method} ${url.pathname}` } },
              { status: 404 }
            )
          })

          // create with --error-rate overriding JSON's 0.2 -> 0.1
          yield* kitman(['experiment', 'create', '--file', jsonPath, '--error-rate', '0.1'], fetch)
          expect(calls[0]?.body).toMatchObject({ name: 'Builder trial', errorRate: 0.1 })

          // update --error-rate -> 0.08
          yield* kitman(['experiment', 'update', 'exp-1', '--error-rate', '0.08'], fetch)
          expect(calls[1]?.body).toMatchObject({ errorRate: 0.08 })

          // start
          yield* kitman(['experiment', 'start', 'exp-1'], fetch)

          // show (prints errorRate and perInterval = 0.08 / 2 = 0.04)
          yield* kitman(['experiment', 'show', 'exp-1'], fetch)
          expect(yield* logged).toContain('errorRate=0.08')
          expect(yield* logged).toContain('perInterval=0.04')

          // history
          yield* kitman(['experiment', 'history', 'exp-1'], fetch)
          const lines = yield* loggedLines

          expect(lines.some(line => line.includes('created'))).toBe(true)
          expect(lines.some(line => line.includes('updated'))).toBe(true)
          expect(lines.some(line => line.includes('started'))).toBe(true)

          // stop
          yield* kitman(['experiment', 'stop', 'exp-1'], fetch)
          expect(yield* logged).toContain('stopped')

          // invalid --error-rate refused before request
          const outOfRange = yield* Effect.exit(
            kitman(['experiment', 'create', '--file', jsonPath, '--error-rate', '0'], fetch)
          )

          expect(outOfRange._tag).toBe('Failure')
        })
      )
  )

  it.live('prints errorRate, perInterval, and each measure verdict, interval, n, excluded counts, and A/A floor', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const showPayload: ExperimentShow = {
          id: 'exp-verdict-1',
          owner: { workspaceId: 'workspace-1' },
          name: 'Quality verdict trial',
          match: { agent: 'reviewer' },
          arms: [
            { name: 'control', set: {} },
            { name: 'challenger', set: { effort: 'high' } }
          ],
          baseline: 'control',
          design: 'paired',
          unit: 'run',
          measure: { signals: ['tokens.input'], quality: 'finding_fates' },
          errorRate: 0.05,
          perInterval: 0.025,
          stop: 'auto',
          status: 'concluded',
          concludedReason: 'all_decided',
          aaExperimentId: 'aa-1',
          aaFloor: 0.14,
          aaErrorRate: 0.05,
          revision: 4,
          createdBy: 'user-1',
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T01:00:00.000Z',
          verdicts: {
            errorRate: 0.05,
            perInterval: 0.025,
            isAA: false,
            concludedReason: 'all_decided',
            aaFloor: { experimentId: 'aa-1', floor: 0.14, errorRate: 0.05, nClusters: 12 },
            measures: [
              {
                challenger: 'challenger',
                baseline: 'control',
                measure: 'tokens.input',
                kind: 'sign',
                direction: 'lower_is_better',
                verdict: 'better',
                interval: { low: 0.54, high: 0.92 },
                nClusters: 18,
                excluded: { incomplete: 1, armUnavailable: 2, skipped: 0, missingData: 0, total: 3 }
              },
              {
                challenger: 'challenger',
                baseline: 'control',
                measure: 'finding_fates',
                kind: 'quality',
                direction: 'higher_is_better',
                verdict: 'not_worse',
                interval: { low: -0.09, high: 0.12 },
                nClusters: 18,
                excluded: { incomplete: 1, armUnavailable: 2, skipped: 0, missingData: 0, total: 3 },
                floor: { experimentId: 'aa-1', floor: 0.14, errorRate: 0.05, nClusters: 12 }
              }
            ]
          }
        }

        const fetch = fakeFetch((rawUrl, init) => {
          const url = new URL(rawUrl)

          if (
            (init?.method ?? 'GET') === 'GET' &&
            url.pathname === '/v1/workspaces/workspace-1/experiments/exp-verdict-1'
          ) {
            return Response.json(showPayload)
          }

          return Response.json({ error: { code: 'not_found', message: url.pathname } }, { status: 404 })
        })

        yield* kitman(['experiment', 'show', 'exp-verdict-1'], fetch)
        const output = yield* logged

        expect(output).toContain('errorRate=0.05')
        expect(output).toContain('perInterval=0.025')
        expect(output).toContain('concludedReason=all_decided')
        expect(output).toContain('aaFloor=0.1400 aaErrorRate=0.05')
        expect(output).toContain('tokens.input (challenger vs control): verdict=better interval=[0.5400, 0.9200] n=18')
        expect(output).toContain(
          'finding_fates (challenger vs control): verdict=not_worse interval=[-0.0900, 0.1200] n=18'
        )
        expect(output).toContain('floor=0.1400 (aaErrorRate=0.05)')
        expect(output.toLowerCase()).not.toContain('cost')
      })
    )
  )

  it.live('runs kitman experiment propose for qualifying and non-qualifying arms (AC5)', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const calls: Array<{ readonly method: string; readonly path: string; readonly body?: unknown }> = []

        const fetch = fakeFetch((rawUrl, init) => {
          const url = new URL(rawUrl)
          const method = init?.method ?? 'GET'
          const parsedBody = RuntimeType.isString(init?.body) ? decodeJsonStringSync(init.body) : undefined

          calls.push({ method, path: url.pathname, ...(parsedBody === undefined ? undefined : { body: parsedBody }) })

          if (method === 'POST' && url.pathname === '/v1/workspaces/workspace-1/experiments/exp-1/propose') {
            const obj = RuntimeType.isJsonObject(parsedBody) ? parsedBody : {}
            const armName = RuntimeType.isString(obj.arm) ? obj.arm : 'unknown'
            const qualifies = armName === 'astra'

            const proposal: Proposal = {
              id: `prop-${armName}`,
              workspaceId: 'workspace-1',
              target: { type: 'model_profile', id: 'prof-1' },
              title: qualifies
                ? 'Update Model Profile "reviewer" from "astra"'
                : '[Does not qualify] Update Model Profile "reviewer" from "sol-slow"',
              summary: qualifies
                ? 'Experiment "Reviewer trial" (exp-1), arm "astra" vs baseline "sol", errorRate=0.05.\ntokens.input: verdict=better interval=[0.6000, 0.9500] n=20\nfinding_fates: verdict=not_worse interval=[-0.0500, 0.1000] n=20'
                : 'Experiment "Reviewer trial" (exp-1), arm "sol-slow" vs baseline "sol", errorRate=0.05.\nArm "sol-slow" does not qualify: quality measure finding_fates is no_difference_shown_yet; worse on tokens.input (worse).\ntokens.input: verdict=worse interval=[0.0500, 0.4000] n=10\nfinding_fates: verdict=no_difference_shown_yet interval=[-0.3000, 0.2000] n=10',
              status: 'proposed',
              riskLevel: 'medium',
              approvalPolicy: {
                mode: 'require_workspace_owner_or_admin',
                autonomousAgentApprovalAllowed: false,
                deniedViolationCodes: ['autonomous_self_approval']
              },
              proposedByActorType: 'human',
              proposedByActorId: 'user-1',
              createdAt: '2027-01-01T00:00:00.000Z',
              updatedAt: '2027-01-01T00:00:00.000Z'
            }

            return Response.json(proposal)
          }

          return Response.json({ error: { code: 'not_found', message: url.pathname } }, { status: 404 })
        })

        yield* kitman(['experiment', 'propose', 'exp-1', '--arm', 'astra'], fetch)
        const astraOut = yield* logged

        expect(calls[0]).toEqual({
          method: 'POST',
          path: '/v1/workspaces/workspace-1/experiments/exp-1/propose',
          body: { arm: 'astra' }
        })
        expect(astraOut).toContain('prop-astra (model_profile:prof-1)')
        expect(astraOut).toContain('tokens.input: verdict=better')

        yield* kitman(['experiment', 'propose', 'exp-1', '--arm', 'sol-slow'], fetch)
        const slowOut = yield* logged

        expect(calls[1]).toEqual({
          method: 'POST',
          path: '/v1/workspaces/workspace-1/experiments/exp-1/propose',
          body: { arm: 'sol-slow' }
        })
        expect(slowOut).toContain('[Does not qualify]')
        expect(slowOut).toContain('does not qualify')
        expect(slowOut).toContain('finding_fates is no_difference_shown_yet')
        expect(slowOut).toContain('tokens.input (worse)')
      })
    )
  )

  it.live('prints "several arms qualify" when experiment show includes that proposalMessage', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const showPayload: ExperimentShow = {
          id: 'exp-multi-1',
          owner: { workspaceId: 'workspace-1' },
          name: 'Multi arm trial',
          match: { agent: 'reviewer' },
          arms: [
            { name: 'sol', set: {} },
            { name: 'astra', set: { effort: 'medium' } },
            { name: 'nova', set: { effort: 'low' } }
          ],
          baseline: 'sol',
          design: 'paired',
          unit: 'run',
          measure: { signals: ['tokens.input'] },
          errorRate: 0.05,
          perInterval: 0.025,
          stop: 'auto',
          status: 'concluded',
          concludedReason: 'all_decided',
          revision: 3,
          createdBy: 'user-1',
          createdAt: '2027-01-01T00:00:00.000Z',
          updatedAt: '2027-01-01T01:00:00.000Z',
          verdicts: {
            errorRate: 0.05,
            perInterval: 0.025,
            isAA: false,
            concludedReason: 'all_decided',
            proposalOutcome: 'several_arms_qualify',
            qualifyingArms: ['astra', 'nova'],
            proposalMessage: 'several arms qualify',
            measures: []
          }
        }

        const fetch = fakeFetch(() => Response.json(showPayload))

        yield* kitman(['experiment', 'show', 'exp-multi-1'], fetch)
        expect(yield* logged).toContain('several arms qualify (astra, nova)')
      })
    )
  )

  it.live('runs kitman experiment advance and prints canary step progress', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const calls: Array<{ readonly method: string; readonly path: string; readonly body?: unknown }> = []

        const fetch = fakeFetch((rawUrl, init) => {
          const url = new URL(rawUrl)
          const method = init?.method ?? 'GET'
          const parsedBody = RuntimeType.isString(init?.body) ? decodeJsonStringSync(init.body) : undefined

          calls.push({ method, path: url.pathname, ...(parsedBody === undefined ? undefined : { body: parsedBody }) })

          if (method === 'POST' && url.pathname === '/v1/workspaces/workspace-1/experiments/exp-canary-1/advance') {
            return Response.json({
              id: 'exp-canary-1',
              owner: { workspaceId: 'workspace-1' },
              name: 'Canary rollout',
              match: { agent: 'builder' },
              arms: [
                { name: 'baseline', set: { candidates: [{ harness: 'claude', model: 'claude-sonnet-4-5' }] } },
                { name: 'challenger', set: { candidates: [{ harness: 'codex', model: 'gpt-5' }] } }
              ],
              baseline: 'baseline',
              design: 'canary',
              steps: [10, 50, 100],
              currentStepIndex: 1,
              guardrails: [{ signal: 'served', margin: 0.1 }],
              unit: 'task',
              measure: { signals: ['latency.ms'] },
              errorRate: 0.05,
              stop: 'auto',
              status: 'running',
              revision: 3,
              createdBy: 'user-1',
              createdAt: '2027-01-01T00:00:00.000Z',
              updatedAt: '2027-01-01T00:05:00.000Z'
            })
          }

          return Response.json({ error: { code: 'not_found', message: url.pathname } }, { status: 404 })
        })

        yield* kitman(['experiment', 'advance', 'exp-canary-1'], fetch)
        const output = yield* logged

        expect(calls[0]).toEqual({
          method: 'POST',
          path: '/v1/workspaces/workspace-1/experiments/exp-canary-1/advance',
          body: {}
        })
        expect(output).toContain('step=2/3 (50%) steps=[10,50,100]')
      })
    )
  )
})
