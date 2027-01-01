import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync } from '@kitman/core/json'
import type { ChoiceExplainResponse } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, logged, loggedLines, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const attempt = (id: string, stepKey: string, sequence: number, attemptNumber: number) => ({
  id,
  workspaceId: 'workspace-1',
  runId: 'run-1',
  stepKey,
  sequence,
  required: true,
  attempt: attemptNumber,
  status: 'completed',
  inputManifest: { contractVersion: 'step-attempt-input.v1', items: [] },
  execution: { agent: { id: 'code-reviewer' }, metadata: { role: 'reviewer' } },
  reviewEvidence: [],
  createdAt: '2026-12-30T19:00:00.000Z',
  updatedAt: '2026-12-30T19:00:00.000Z'
})

const explainResponse = (
  attemptId: string,
  stepKey: string,
  sections: ChoiceExplainResponse['explanation']['sections']
): ChoiceExplainResponse => ({
  attemptId,
  runId: 'run-1',
  stepKey,
  agentId: 'code-reviewer',
  record: null,
  explanation: { sections }
})

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch))

describe('kitman run explain', () => {
  it.live('prints each section of each matching attempt in order, including unknown future section kinds', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const requests: string[] = []

        const answers = new Map<string, ChoiceExplainResponse>([
          [
            'attempt-1',
            explainResponse('attempt-1', 'review', [
              { kind: 'launched', title: 'Launched', items: [{ label: 'claude · sonnet' }] },
              {
                kind: 'skipped',
                title: 'Skipped',
                items: [{ label: 'codex · gpt-6.3-astra', detail: 'out of quota' }]
              }
            ])
          ],
          [
            'attempt-2',
            explainResponse('attempt-2', 'review', [
              { kind: 'future_experiment', title: 'Experiment', items: [{ label: 'Arm B', detail: 'paired A/B' }] }
            ])
          ]
        ])

        const fetch = fakeFetch((url, init) => {
          const parsed = new URL(url)
          requests.push(`${init?.method ?? 'GET'} ${parsed.pathname}`)

          if (parsed.pathname === '/v1/runs/run-1/step-attempts')
            // Returned descending from API; CLI should explain ascending.
            return Response.json({
              items: [
                attempt('attempt-2', 'review', 2, 2),
                attempt('attempt-3', 'implement', 1, 1),
                attempt('attempt-1', 'review', 2, 1)
              ]
            })

          const match = /^\/v1\/choices\/([^/]+)\/explain$/.exec(parsed.pathname)
          const found = match?.[1] === undefined ? undefined : answers.get(match[1])

          return found === undefined ? new Response('not found', { status: 404 }) : Response.json(found)
        })

        yield* kitman(['run', 'explain', 'run-1', '--step', 'review'], fetch)

        expect(requests).toEqual([
          'GET /v1/runs/run-1/step-attempts',
          'GET /v1/choices/attempt-1/explain',
          'GET /v1/choices/attempt-2/explain'
        ])

        expect(yield* loggedLines).toEqual([
          'Step review attempt 1 (attempt-1)',
          '  Launched',
          '    - claude · sonnet',
          '  Skipped',
          '    - codex · gpt-6.3-astra — out of quota',
          '',
          'Step review attempt 2 (attempt-2)',
          '  Experiment',
          '    - Arm B — paired A/B'
        ])
      })
    )
  )

  it.live('--json prints the raw choices.explain answers', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const answer = explainResponse('attempt-1', 'review', [
          { kind: 'no_record', title: 'No Choice Record', items: [{ label: 'Before Choice Records.' }] }
        ])

        const fetch = fakeFetch(url => {
          const parsed = new URL(url)

          if (parsed.pathname === '/v1/runs/run-1/step-attempts')
            return Response.json({ items: [attempt('attempt-1', 'review', 1, 1)] })

          if (parsed.pathname === '/v1/choices/attempt-1/explain') return Response.json(answer)

          return new Response('not found', { status: 404 })
        })

        yield* kitman(['run', 'explain', 'run-1', '--step', 'review', '--json'], fetch)

        expect(decodeJsonStringSync(yield* logged)).toEqual([answer])
      })
    )
  )

  it.live(
    'prints Conditional rules, Classifiers, and Facts sections including conflicting labels and hidden paths',
    () =>
      cliTest(() =>
        Effect.gen(function* () {
          yield* loggedIn

          const answer = explainResponse('attempt-1', 'review', [
            {
              kind: 'conditional_rules',
              title: 'Conditional rules',
              items: [
                {
                  label: 'Rule rule-fe (rev 3)',
                  detail: 'Workspace · matched · when tag.area in frontend, design · read tag.area · set candidates'
                },
                {
                  label: 'Rule rule-be (rev 2)',
                  detail: 'Team team-1 · did not match · when tag.area in backend, systems · read tag.area'
                }
              ]
            },
            {
              kind: 'classifiers',
              title: 'Classifiers',
              items: [
                {
                  label: 'area (clf-area, rev 4)',
                  detail:
                    'frontend via static (human conflicting labels: area:backend, area:frontend; static entry #1 matched from work.paths.planned)'
                }
              ]
            },
            {
              kind: 'facts',
              title: 'Facts',
              items: [
                { label: 'step.round', detail: 'unknown' },
                { label: 'tag.area', detail: 'frontend' },
                { label: 'work.paths.planned', detail: '1 (paths hidden)' }
              ]
            }
          ])

          const fetch = fakeFetch(url => {
            const parsed = new URL(url)

            if (parsed.pathname === '/v1/runs/run-1/step-attempts')
              return Response.json({ items: [attempt('attempt-1', 'review', 1, 1)] })

            if (parsed.pathname === '/v1/choices/attempt-1/explain') return Response.json(answer)

            return new Response('not found', { status: 404 })
          })

          yield* kitman(['run', 'explain', 'run-1', '--step', 'review'], fetch)

          expect(yield* loggedLines).toEqual([
            'Step review attempt 1 (attempt-1)',
            '  Conditional rules',
            '    - Rule rule-fe (rev 3) — Workspace · matched · when tag.area in frontend, design · read tag.area · set candidates',
            '    - Rule rule-be (rev 2) — Team team-1 · did not match · when tag.area in backend, systems · read tag.area',
            '  Classifiers',
            '    - area (clf-area, rev 4) — frontend via static (human conflicting labels: area:backend, area:frontend; static entry #1 matched from work.paths.planned)',
            '  Facts',
            '    - step.round — unknown',
            '    - tag.area — frontend',
            '    - work.paths.planned — 1 (paths hidden)'
          ])
        })
      )
  )

  it.live('prints Classifier provenance and wait outcome from choices.explain', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const answer = explainResponse('attempt-1', 'review', [
          {
            kind: 'classifiers',
            title: 'Classifiers',
            items: [
              {
                label: 'complexity (clf-complexity, rev 2)',
                detail:
                  'deep via model · wait: waited · model: claude/haiku · head: deadbeef1234 · input: abc123def456 (model: model_matched)'
              }
            ]
          }
        ])

        const fetch = fakeFetch(url => {
          const parsed = new URL(url)

          if (parsed.pathname === '/v1/runs/run-1/step-attempts')
            return Response.json({ items: [attempt('attempt-1', 'review', 1, 1)] })

          if (parsed.pathname === '/v1/choices/attempt-1/explain') return Response.json(answer)

          return new Response('not found', { status: 404 })
        })

        yield* kitman(['run', 'explain', 'run-1', '--step', 'review'], fetch)

        expect(yield* loggedLines).toEqual([
          'Step review attempt 1 (attempt-1)',
          '  Classifiers',
          '    - complexity (clf-complexity, rev 2) — deep via model · wait: waited · model: claude/haiku · head: deadbeef1234 · input: abc123def456 (model: model_matched)'
        ])
      })
    )
  )

  it.live('fails clearly when no attempts match --step', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const fetch = fakeFetch(() => Response.json({ items: [attempt('attempt-1', 'implement', 1, 1)] }))

        const message = yield* failureMessage(kitman(['run', 'explain', 'run-1', '--step', 'review'], fetch))

        expect(message).toContain('Run run-1 has no attempt of review')
      })
    )
  )
})
