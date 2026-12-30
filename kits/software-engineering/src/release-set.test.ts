import { describe, expect, it } from 'bun:test'
import { scriptedFailure, testLoop, type TestLoopScript } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import releaseSet, { ordered } from './release-set'

const draftOf = (tag: string, revision: string) => ({
  tag,
  revision,
  previousTag: null,
  changeRequests: [],
  unlinked: 0,
  title: `Release ${tag}`,
  notes: `- What ${tag} ships`
})

const drafted = (tag: string, revision: string) => ({
  status: 'drafted',
  reason: `${tag} is gated`,
  tag,
  revision,
  drafted: draftOf(tag, revision)
})

const ended = (status: string, tag: string, reason = `${tag} ${status}`) => ({ status, reason, tag })

const repositories = [
  { repoBindingId: 'repo-api', repository: 'acme/api' },
  { repoBindingId: 'repo-web', repository: 'acme/web' }
]

const context = { releaseTrigger: { trigger: 'mission', layer: 'mission' } } as const

const run = (script: TestLoopScript) => testLoop(releaseSet, { ...script, context: { ...context, ...script.context } })

const value = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`release-set failed: ${String(result.cause)}`)

  return result.value
}

const bothDrafted = {
  'setDrafted[repo-api]/release': drafted('v2.0.0', 'api-1'),
  'setDrafted[repo-web]/release': drafted('v3.1.0', 'web-1')
}

describe('release-set', () => {
  it('drafts every repository, asks one Question with all their notes, then tags and deploys each in the order given', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* run({
          input: { repositories, order: ['acme/web'] },
          answers: { 'setApproved/ask': 'approve' },
          children: {
            ...bothDrafted,
            'setReleased[repo-web]/release': ended('deployed', 'v3.1.0'),
            'setReleased[repo-api]/release': ended('deployed', 'v2.0.0')
          }
        })

        expect(value(ran.result)).toEqual({
          status: 'released',
          reason: 'tagged and deployed: acme/web v3.1.0, acme/api v2.0.0',
          repositories: [
            {
              repoBindingId: 'repo-web',
              repository: 'acme/web',
              status: 'deployed',
              reason: 'v3.1.0 deployed',
              tag: 'v3.1.0',
              tagged: true,
              deployed: true
            },
            {
              repoBindingId: 'repo-api',
              repository: 'acme/api',
              status: 'deployed',
              reason: 'v2.0.0 deployed',
              tag: 'v2.0.0',
              tagged: true,
              deployed: true
            }
          ]
        })
        expect(ran.childLaunches.map(launch => [launch.step, launch.input])).toEqual([
          ['setDrafted[repo-web]/release', { repoBindingId: 'repo-web', stopAfter: 'notes' }],
          ['setDrafted[repo-api]/release', { repoBindingId: 'repo-api', stopAfter: 'notes' }],
          [
            'setReleased[repo-web]/release',
            { repoBindingId: 'repo-web', drafted: draftOf('v3.1.0', 'web-1'), approvedByCaller: true }
          ],
          [
            'setReleased[repo-api]/release',
            { repoBindingId: 'repo-api', drafted: draftOf('v2.0.0', 'api-1'), approvedByCaller: true }
          ]
        ])
        const questions = ran.steps.filter(step => step.name.endsWith('/ask'))

        expect(questions.map(step => step.name)).toEqual(['setApproved/ask'])
        expect(ran.questions[0]?.prompt).toContain('## 1. acme/web: v3.1.0')
        expect(ran.questions[0]?.prompt).toContain('- What v2.0.0 ships')
        expect(ran.questions[0]?.decision?.unanswered).toEqual({ waits: true })
        expect(ran.questions[0]?.decision?.options?.find(option => option.id === 'approve')?.action).toBe(
          'Release 2 repositories'
        )
        expect(ran.questions[0]?.decision?.blocks).toEqual([
          {
            kind: 'table',
            columns: ['Order', 'Repository', 'Tag', 'Lands first'],
            rows: [
              ['1', 'acme/web', 'v3.1.0', '—'],
              ['2', 'acme/api', 'v2.0.0', '—']
            ]
          }
        ])
      })
    ))

  it("tags no repository while another repository's gate fails, and asks nothing", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* run({
          input: { repositories },
          children: {
            'setDrafted[repo-api]/release': drafted('v2.0.0', 'api-1'),
            'setDrafted[repo-web]/release': {
              status: 'gate_failed',
              reason: 'The checks fail at web-1, and again in a fresh checkout: test',
              revision: 'web-1'
            }
          }
        })

        expect(value(ran.result)).toMatchObject({
          status: 'gate_failed',
          reason:
            'Nothing was tagged in any repository: acme/web ended gate_failed: The checks fail at web-1, and again in a fresh checkout: test',
          repositories: [
            { repoBindingId: 'repo-api', status: 'not_started', tagged: false, deployed: false },
            { repoBindingId: 'repo-web', status: 'gate_failed', tagged: false, deployed: false }
          ]
        })
        expect(ran.questions).toEqual([])
        expect(ran.childLaunches.map(launch => launch.step)).toEqual([
          'setDrafted[repo-api]/release',
          'setDrafted[repo-web]/release'
        ])
      })
    ))

  it('asks a full-auto Team nothing and releases every repository', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* run({
          input: { repositories },
          fullAuto: true,
          children: {
            ...bothDrafted,
            'setReleased[repo-api]/release': ended('deployed', 'v2.0.0'),
            'setReleased[repo-web]/release': ended('deployed', 'v3.1.0')
          }
        })

        expect(value(ran.result)).toMatchObject({ status: 'released' })
        expect(ran.answers).toEqual([{ step: 'setApproved/ask', value: 'approve', byAuto: true }])
      })
    ))

  it('counts an already_released repository as released and continues to the remaining repositories', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* run({
          input: { repositories },
          answers: { 'setApproved/ask': 'approve' },
          children: {
            ...bothDrafted,
            'setReleased[repo-api]/release': ended('already_released', 'v2.0.0', 'v2.0.0 already holds api-1'),
            'setReleased[repo-web]/release': ended('deployed', 'v3.1.0')
          }
        })

        expect(value(ran.result)).toEqual({
          status: 'released',
          reason: 'tagged and deployed: acme/web v3.1.0; tagged, not deployed: acme/api v2.0.0',
          repositories: [
            {
              repoBindingId: 'repo-api',
              repository: 'acme/api',
              status: 'already_released',
              reason: 'v2.0.0 already holds api-1',
              tag: 'v2.0.0',
              tagged: true,
              deployed: false
            },
            {
              repoBindingId: 'repo-web',
              repository: 'acme/web',
              status: 'deployed',
              reason: 'v3.1.0 deployed',
              tag: 'v3.1.0',
              tagged: true,
              deployed: true
            }
          ]
        })
      })
    ))

  it("leaves the first repository released when the second one's deploy fails, and says which is which", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* run({
          input: { repositories },
          answers: { 'setApproved/ask': 'approve' },
          children: {
            ...bothDrafted,
            'setReleased[repo-api]/release': ended('deployed', 'v2.0.0'),
            'setReleased[repo-web]/release': ended('rolled_back', 'v3.1.0', 'Rolled back to v3.0.0')
          }
        })

        expect(value(ran.result)).toMatchObject({
          status: 'partly_released',
          reason: 'tagged and deployed: acme/api v2.0.0; tagged, not deployed: acme/web v3.1.0',
          repositories: [
            { repoBindingId: 'repo-api', status: 'deployed', tagged: true, deployed: true },
            { repoBindingId: 'repo-web', status: 'rolled_back', tagged: true, deployed: false }
          ]
        })
      })
    ))

  it('starts no later repository once an earlier one ends without releasing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* run({
          input: { repositories },
          answers: { 'setApproved/ask': 'approve' },
          children: {
            ...bothDrafted,
            'setReleased[repo-api]/release': ended('deploy_failed', 'v2.0.0', 'The deploy script failed')
          }
        })

        expect(value(ran.result)).toMatchObject({
          status: 'partly_released',
          reason: 'tagged, not deployed: acme/api v2.0.0; not tagged: acme/web',
          repositories: [
            { repoBindingId: 'repo-api', status: 'deploy_failed', tagged: true, deployed: false },
            {
              repoBindingId: 'repo-web',
              status: 'not_started',
              reason: 'Not started, as acme/api before it ended deploy_failed',
              tagged: false
            }
          ]
        })
      })
    ))

  it('counts a Release whose export failed as deployed, yet starts no later repository', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* run({
          input: { repositories },
          answers: { 'setApproved/ask': 'approve' },
          children: {
            ...bothDrafted,
            'setReleased[repo-api]/release': ended('export_failed', 'v2.0.0', 'v2.0.0 deployed, but its export failed')
          }
        })

        expect(value(ran.result)).toMatchObject({
          status: 'partly_released',
          reason: 'tagged and deployed: acme/api v2.0.0; not tagged: acme/web',
          repositories: [
            { repoBindingId: 'repo-api', status: 'export_failed', tagged: true, deployed: true },
            {
              repoBindingId: 'repo-web',
              status: 'not_started',
              reason: 'Not started, as acme/api before it ended export_failed',
              tagged: false
            }
          ]
        })
      })
    ))

  it('says which repositories tagged when the second Release fails outright after the first deployed', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* run({
          input: { repositories },
          answers: { 'setApproved/ask': 'approve' },
          children: {
            ...bothDrafted,
            'setReleased[repo-api]/release': ended('deployed', 'v2.0.0'),
            'setReleased[repo-web]/release': scriptedFailure('The Deploy Child Run was canceled')
          }
        })

        expect(value(ran.result)).toMatchObject({
          status: 'partly_released',
          reason: 'tagged and deployed: acme/api v2.0.0; Release failed, may have tagged: acme/web',
          repositories: [
            { repoBindingId: 'repo-api', status: 'deployed', tagged: true, deployed: true },
            {
              repoBindingId: 'repo-web',
              status: 'failed',
              reason: 'The Deploy Child Run was canceled',
              tagged: 'unknown',
              deployed: false
            }
          ]
        })
      })
    ))

  it('tags nothing and asks nothing when a first half fails outright', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* run({
          input: { repositories },
          children: {
            'setDrafted[repo-api]/release': drafted('v2.0.0', 'api-1'),
            'setDrafted[repo-web]/release': scriptedFailure('The Runner was lost')
          }
        })

        expect(value(ran.result)).toMatchObject({
          status: 'not_drafted',
          repositories: [
            { repoBindingId: 'repo-api', status: 'not_started', tagged: false },
            { repoBindingId: 'repo-web', status: 'failed', reason: 'The Runner was lost', tagged: false }
          ]
        })
        expect(ran.questions).toEqual([])
      })
    ))

  it('refuses a repository listed twice before any Step runs', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const twice = yield* run({ input: { repositories: [...repositories, { repoBindingId: 'repo-api' }] } })

        expect(String(Exit.isFailure(twice.result) ? twice.result.cause : '')).toContain(
          'each repository is listed once'
        )
        expect(twice.childLaunches).toEqual([])
      })
    ))

  it('releases a set that shipped in fewer repositories than a Project-wide order names', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* run({
          input: {
            repositories: [{ repoBindingId: 'repo-api', repository: 'acme/api' }],
            order: ['acme/web', 'acme/api']
          },
          answers: { 'setApproved/ask': 'approve' },
          children: {
            'setDrafted[repo-api]/release': drafted('v2.0.0', 'api-1'),
            'setReleased[repo-api]/release': ended('deployed', 'v2.0.0')
          }
        })

        expect(value(ran.result)).toMatchObject({ status: 'released' })
        expect(ran.childLaunches.map(launch => launch.step)).toEqual([
          'setDrafted[repo-api]/release',
          'setReleased[repo-api]/release'
        ])
      })
    ))

  it('tags nothing when the Question is rejected', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ran = yield* run({
          input: { repositories },
          answers: { 'setApproved/ask': 'reject' },
          children: bothDrafted
        })

        expect(value(ran.result)).toMatchObject({ status: 'rejected' })
        expect(ran.childLaunches).toHaveLength(2)
      })
    ))

  it('passes each repository its scope, what closed and its branch', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const releaseScope = { kind: 'mission', missionId: 'p-1', missionName: '0.15.0', tasks: [] } as const

        const ran = yield* run({
          input: {
            repositories: [
              { repoBindingId: 'repo-api', releaseScope, closesMission: true, reopened: true, branch: 'release/0.15' }
            ]
          },
          answers: { 'setApproved/ask': 'reject' },
          children: { 'setDrafted[repo-api]/release': drafted('0.15.0', 'api-1') }
        })

        expect(ran.childLaunches[0]?.input).toEqual({
          repoBindingId: 'repo-api',
          releaseScope,
          closesMission: true,
          reopened: true,
          branch: 'release/0.15',
          stopAfter: 'notes'
        })
      })
    ))
})

describe('ordered', () => {
  it('puts the repositories order names first, by id or name, and keeps the rest as given', () => {
    const three = [...repositories, { repoBindingId: 'repo-docs' }]

    expect(ordered(three, ['repo-docs', 'acme/web']).map(repository => repository.repoBindingId)).toEqual([
      'repo-docs',
      'repo-web',
      'repo-api'
    ])
  })
})
