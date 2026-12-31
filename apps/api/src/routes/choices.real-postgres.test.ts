import * as BunServices from '@effect/platform-bun/BunServices'
import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import { createId, ChoiceExplainResponse, type ChoiceRecord } from '@kitman/core'
import * as Schema from 'effect/Schema'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentRuleRevisions,
  agentRules,
  classifierRevisions,
  classifiers,
  members,
  missionMembers,
  missions,
  organizations,
  runs,
  stepAttempts,
  teamMembers,
  teams,
  visionMembers,
  visions
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { createApp } from '../app'
import { BetterAuthService } from '../auth/auth'
import { AppConfig, AppConfigLive } from '../infra/config'
import { AppLayer } from '../layer'
import { ForgeContentAccess } from '../services/forge-content-access.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `choices-explain-${createId()}`

const apiUrl = 'http://localhost:3000'

const runtime = ManagedRuntime.make(
  Layer.mergeAll(AppLayer, AppConfigLive, BunServices.layer).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: apiUrl,
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const appWith = (contentReadable: boolean) =>
  Effect.runSync(
    Effect.cached(
      inApp(
        Effect.gen(function* () {
          const { auth } = yield* BetterAuthService
          const context = yield* Effect.context<never>()

          const refusing = Context.add(
            context,
            ForgeContentAccess,
            ForgeContentAccess.of({ readable: () => Effect.succeed(false) })
          )

          return yield* createApp({ context: contentReadable ? context : refusing, config: yield* AppConfig, auth })
        })
      )
    )
  )

const app = appWith(true)

const appWithoutContentAccess = appWith(false)

const signUp = (name: string) =>
  inApp(
    Effect.gen(function* () {
      const { auth } = yield* BetterAuthService

      const signedUp = yield* Effect.promise(() =>
        auth.api.signUpEmail({
          body: { email: `${name}-${createId()}@example.test`, password: 'correct-horse-battery', name },
          returnHeaders: true
        })
      )

      const cookie = signedUp.headers
        .getSetCookie()
        .map(value => value.split(';')[0])
        .join('; ')

      return { userId: signedUp.response.user.id, cookie }
    })
  )

const explainWith = (targetApp: typeof app, attemptId: string, cookie: string) =>
  Effect.gen(function* () {
    const handled = yield* targetApp

    const response = yield* Effect.promise(() =>
      handled.handle(new Request(new URL(`/v1/choices/${attemptId}/explain`, apiUrl), { headers: { cookie } }))
    )

    const rawText = yield* Effect.promise(() => response.text())

    const body =
      response.status === 200
        ? yield* Schema.decodeEffect(Schema.fromJsonString(ChoiceExplainResponse))(rawText)
        : undefined

    return { status: response.status, body, rawText }
  })

const explain = (attemptId: string, cookie: string) => explainWith(app, attemptId, cookie)

const recordedChoice: ChoiceRecord = {
  version: 1,
  agent: {
    id: 'code-reviewer',
    kit: '@kitman-sh/software-engineering',
    kitVersion: '2.0.0',
    extendsChain: ['code-reviewer', 'reviewer']
  },
  candidates: [
    {
      harness: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'high',
      source: {
        kind: 'kit_agent',
        kit: '@kitman-sh/software-engineering',
        agent: 'code-reviewer',
        fields: { harness: 'reviewer', model: 'code-reviewer', effort: 'reviewer' }
      }
    },
    {
      harness: 'claude',
      model: 'opus',
      source: {
        kind: 'kit_fallback',
        kit: '@kitman-sh/software-engineering',
        agent: 'reviewer',
        index: 0
      }
    }
  ],
  claim: {
    chosenIndex: 1,
    chosen: {
      harness: 'claude',
      model: 'opus',
      launchedModelId: 'claude-opus-5-5'
    },
    skipped: [
      {
        harness: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'high',
        reason: 'out_of_quota',
        until: '2026-12-30T22:00:00.000Z'
      }
    ],
    runnerId: `${id}-runner`,
    claimedAt: '2026-12-30T19:00:00.000Z'
  }
}

contract('choices.explain against Postgres', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(app)))

  it.live(
    'returns launched, candidates, skipped, reportedModel when different, no_record for older attempts, and 404 across private Teams and Workspaces',
    () =>
      Effect.gen(function* () {
        const workspaceId = `${id}-workspace`
        const otherWorkspaceId = `${id}-other-workspace`
        const openTeamId = `${id}-open-team`
        const privateTeamId = `${id}-private-team`
        const now = toDate(wallClockMillis())

        const insider = yield* signUp('insider')
        const outsider = yield* signUp('outsider')
        const stranger = yield* signUp('stranger')

        const openRunId = `${id}-open-run`
        const privateRunId = `${id}-private-run`
        const privateMissionId = `${id}-private-mission`
        const privateVisionId = `${id}-private-vision`
        const privateMissionRunId = `${id}-private-mission-run`
        const privateVisionRunId = `${id}-private-vision-run`
        const recordedAttemptId = `${id}-recorded`
        const legacyAttemptId = `${id}-legacy`
        const nullLaunchLegacyAttemptId = `${id}-null-launch-legacy`
        const malformedAttemptId = `${id}-malformed`
        const matchingModelAttemptId = `${id}-matching-model`
        const privateAttemptId = `${id}-private-attempt`
        const privateMissionAttemptId = `${id}-private-mission-attempt`
        const privateVisionAttemptId = `${id}-private-vision-attempt`

        yield* inApp(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db.insert(organizations).values([
              { id: workspaceId, name: 'Explain Workspace', slug: `${id}-ws`, createdAt: now },
              { id: otherWorkspaceId, name: 'Other Workspace', slug: `${id}-other-ws`, createdAt: now }
            ])

            yield* db.insert(members).values([
              {
                id: `${id}-m-insider`,
                organizationId: workspaceId,
                userId: insider.userId,
                role: 'member',
                createdAt: now
              },
              {
                id: `${id}-m-outsider`,
                organizationId: workspaceId,
                userId: outsider.userId,
                role: 'member',
                createdAt: now
              },
              {
                id: `${id}-m-stranger`,
                organizationId: otherWorkspaceId,
                userId: stranger.userId,
                role: 'owner',
                createdAt: now
              }
            ])

            yield* db.insert(teams).values([
              {
                id: openTeamId,
                organizationId: workspaceId,
                name: 'Open Team',
                visibility: 'workspace',
                createdAt: now,
                updatedAt: now
              },
              {
                id: privateTeamId,
                organizationId: workspaceId,
                name: 'Private Team',
                visibility: 'private',
                createdAt: now,
                updatedAt: now
              }
            ])

            yield* db
              .insert(teamMembers)
              .values([{ id: `${id}-tm-insider`, teamId: privateTeamId, userId: insider.userId, createdAt: now }])

            yield* db.insert(missions).values([
              {
                id: privateMissionId,
                workspaceId,
                name: 'Private Mission',
                status: 'active',
                visibility: 'private',
                createdAt: now,
                updatedAt: now
              }
            ])

            yield* db
              .insert(missionMembers)
              .values([{ missionId: privateMissionId, userId: insider.userId, createdAt: now }])

            yield* db.insert(visions).values([
              {
                id: privateVisionId,
                workspaceId,
                name: 'Private Vision',
                status: 'active',
                visibility: 'private',
                createdAt: now,
                updatedAt: now
              }
            ])

            yield* db
              .insert(visionMembers)
              .values([{ visionId: privateVisionId, userId: insider.userId, createdAt: now }])

            const runFixture = (
              runId: string,
              teamId: string,
              eventId: string,
              contextJson?: { readonly mission?: { readonly id: string }; readonly vision?: { readonly id: string } }
            ) => ({
              id: runId,
              workspaceId,
              teamId,
              loopId: 'review',
              // SAFETY: minimal manual trigger and empty state satisfy read-path visibility tests.
              triggerJson: {
                event: 'manual.requested',
                eventId,
                occurredAt: now.toISOString(),
                metadata: {}
              } as never,
              // SAFETY: minimal empty state satisfies read-path visibility tests.
              stateJson: { stepStates: [], resultMetadata: {} } as never,
              // SAFETY: minimal Run Context carries only the Mission/Vision ids read by readableRun.
              ...(contextJson === undefined ? undefined : { contextJson: contextJson as never }),
              resourceVersion: 1,
              claimable: false
            })

            const attemptFixture = (fields: {
              readonly id: string
              readonly teamId: string
              readonly runId: string
              readonly stepKey: string
              readonly sequence: number
              readonly attempt: number
              readonly agentId: string
              readonly role: string
              readonly harness: string
              readonly model: string
              readonly ranModel?: string
              readonly omitLaunchJson?: boolean
              readonly choiceRecordJson: ChoiceRecord | { readonly version: 99; readonly invalid: true } | null
            }) => ({
              id: fields.id,
              workspaceId,
              teamId: fields.teamId,
              runId: fields.runId,
              stepKey: fields.stepKey,
              sequence: fields.sequence,
              required: true,
              attempt: fields.attempt,
              status: 'completed' as const,
              // SAFETY: minimal manifest satisfies step_attempts NOT NULL jsonb object check.
              inputManifestJson: { contractVersion: 'step-attempt-input.v1', items: [] } as never,
              // SAFETY: minimal execution environment satisfies step_attempts NOT NULL jsonb object check.
              executionJson: { agent: { id: fields.agentId }, metadata: { role: fields.role } } as never,
              // SAFETY: minimal launch payload holds only the fields read by choices.explain.
              launchJson: fields.omitLaunchJson
                ? null
                : ({
                    role: fields.role,
                    agentId: fields.agentId,
                    harness: fields.harness,
                    model: fields.model,
                    ...(fields.ranModel === undefined ? undefined : { ranModel: fields.ranModel })
                  } as never),
              // SAFETY: malformed fixture intentionally stores an invalid payload to verify authz precedes decoding.
              choiceRecordJson: fields.choiceRecordJson as never
            })

            yield* db.insert(runs).values([
              runFixture(openRunId, openTeamId, `${id}-open-evt`),
              runFixture(privateRunId, privateTeamId, `${id}-priv-evt`),
              runFixture(privateMissionRunId, openTeamId, `${id}-priv-mission-evt`, {
                mission: { id: privateMissionId }
              }),
              runFixture(privateVisionRunId, openTeamId, `${id}-priv-vision-evt`, {
                vision: { id: privateVisionId }
              })
            ])

            yield* db.insert(stepAttempts).values([
              attemptFixture({
                id: recordedAttemptId,
                teamId: openTeamId,
                runId: openRunId,
                stepKey: 'review',
                sequence: 1,
                attempt: 1,
                agentId: 'code-reviewer',
                role: 'reviewer',
                harness: 'claude',
                model: 'opus',
                ranModel: 'claude-opus-5-5-20261201',
                choiceRecordJson: recordedChoice
              }),
              attemptFixture({
                id: matchingModelAttemptId,
                teamId: openTeamId,
                runId: openRunId,
                stepKey: 'review',
                sequence: 1,
                attempt: 2,
                agentId: 'code-reviewer',
                role: 'reviewer',
                harness: 'claude',
                model: 'opus',
                ranModel: 'opus',
                choiceRecordJson: recordedChoice
              }),
              attemptFixture({
                id: legacyAttemptId,
                teamId: openTeamId,
                runId: openRunId,
                stepKey: 'implement',
                sequence: 2,
                attempt: 1,
                agentId: 'implementer',
                role: 'implementer',
                harness: 'claude',
                model: 'sonnet',
                choiceRecordJson: null
              }),
              attemptFixture({
                id: nullLaunchLegacyAttemptId,
                teamId: openTeamId,
                runId: openRunId,
                stepKey: 'implement',
                sequence: 2,
                attempt: 2,
                agentId: 'legacy-exec-agent',
                role: 'implementer',
                harness: 'claude',
                model: 'sonnet',
                omitLaunchJson: true,
                choiceRecordJson: null
              }),
              attemptFixture({
                id: malformedAttemptId,
                teamId: openTeamId,
                runId: openRunId,
                stepKey: 'malformed-review',
                sequence: 3,
                attempt: 1,
                agentId: 'code-reviewer',
                role: 'reviewer',
                harness: 'claude',
                model: 'opus',
                choiceRecordJson: { version: 99, invalid: true }
              }),
              attemptFixture({
                id: privateAttemptId,
                teamId: privateTeamId,
                runId: privateRunId,
                stepKey: 'review',
                sequence: 1,
                attempt: 1,
                agentId: 'code-reviewer',
                role: 'reviewer',
                harness: 'claude',
                model: 'opus',
                choiceRecordJson: recordedChoice
              }),
              attemptFixture({
                id: privateMissionAttemptId,
                teamId: openTeamId,
                runId: privateMissionRunId,
                stepKey: 'review',
                sequence: 1,
                attempt: 1,
                agentId: 'code-reviewer',
                role: 'reviewer',
                harness: 'claude',
                model: 'opus',
                choiceRecordJson: recordedChoice
              }),
              attemptFixture({
                id: privateVisionAttemptId,
                teamId: openTeamId,
                runId: privateVisionRunId,
                stepKey: 'review',
                sequence: 1,
                attempt: 1,
                agentId: 'code-reviewer',
                role: 'reviewer',
                harness: 'claude',
                model: 'opus',
                choiceRecordJson: recordedChoice
              })
            ])
          })
        )

        // AC1 + AC2: recorded attempt with differing reportedModel
        const recorded = yield* explain(recordedAttemptId, outsider.cookie)

        expect(recorded.status).toBe(200)
        expect(recorded.body).toMatchObject({
          attemptId: recordedAttemptId,
          runId: openRunId,
          stepKey: 'review',
          agentId: 'code-reviewer',
          record: recordedChoice,
          reportedModel: 'claude-opus-5-5-20261201'
        })
        expect(recorded.body?.explanation.sections.map(section => section.kind)).toEqual([
          'launched',
          'candidates',
          'skipped'
        ])
        expect(recorded.body?.explanation.sections[0]?.items).toEqual([
          { label: 'claude · opus' },
          { label: 'Launched model id', detail: 'claude-opus-5-5' },
          { label: 'Reported model', detail: 'claude-opus-5-5-20261201' }
        ])
        expect(recorded.body?.explanation.sections[2]?.items).toEqual([
          {
            label: 'codex · gpt-6.3-astra · high effort',
            detail: 'out of quota (until 2026-12-30T22:00:00.000Z)'
          }
        ])

        // AC2: matching reportedModel is omitted from launched section
        const matching = yield* explain(matchingModelAttemptId, outsider.cookie)

        expect(matching.status).toBe(200)
        expect(matching.body?.reportedModel).toBe('opus')
        expect(matching.body?.explanation.sections[0]?.items).toEqual([
          { label: 'claude · opus' },
          { label: 'Launched model id', detail: 'claude-opus-5-5' }
        ])

        // AC1: older attempt without Choice Record returns no_record
        const legacy = yield* explain(legacyAttemptId, outsider.cookie)

        expect(legacy.status).toBe(200)
        expect(legacy.body).toMatchObject({
          attemptId: legacyAttemptId,
          runId: openRunId,
          stepKey: 'implement',
          agentId: 'implementer',
          record: null
        })
        expect(legacy.body?.explanation.sections.map(section => section.kind)).toEqual(['no_record'])

        // AC1: legacy attempt with null launchJson falls back to executionJson.agent.id
        const nullLaunchLegacy = yield* explain(nullLaunchLegacyAttemptId, outsider.cookie)

        expect(nullLaunchLegacy.status).toBe(200)
        expect(nullLaunchLegacy.body).toMatchObject({
          attemptId: nullLaunchLegacyAttemptId,
          runId: openRunId,
          stepKey: 'implement',
          agentId: 'legacy-exec-agent',
          record: null
        })
        expect(nullLaunchLegacy.body?.explanation.sections.map(section => section.kind)).toEqual(['no_record'])

        // AC1: private Team member sees it; non-member and cross-workspace caller get 404
        expect((yield* explain(privateAttemptId, insider.cookie)).status).toBe(200)
        expect((yield* explain(privateAttemptId, outsider.cookie)).status).toBe(404)
        expect((yield* explain(recordedAttemptId, stranger.cookie)).status).toBe(404)
        expect((yield* explain(`${id}-missing`, insider.cookie)).status).toBe(404)

        // Malformed choice_record_json: cross-workspace caller gets 404 before decoding (never 500)
        expect((yield* explain(malformedAttemptId, stranger.cookie)).status).toBe(404)
        expect((yield* explain(malformedAttemptId, outsider.cookie)).status).toBe(500)

        // ADR-0076: Run with no Task obeys private Mission and Vision visibility even in a workspace-visible Team
        expect((yield* explain(privateMissionAttemptId, insider.cookie)).status).toBe(200)
        expect((yield* explain(privateMissionAttemptId, outsider.cookie)).status).toBe(404)
        expect((yield* explain(privateMissionAttemptId, stranger.cookie)).status).toBe(404)
        expect((yield* explain(privateVisionAttemptId, insider.cookie)).status).toBe(200)
        expect((yield* explain(privateVisionAttemptId, outsider.cookie)).status).toBe(404)
        expect((yield* explain(privateVisionAttemptId, stranger.cookie)).status).toBe(404)
      }),
    60_000
  )

  it.live(
    'redacts work.paths.planned and work.paths.changed without ForgeContentAccess and shows them with it',
    () =>
      Effect.gen(function* () {
        const workspaceId = `${id}-redact-ws`
        const teamId = `${id}-redact-team`
        const runId = `${id}-redact-run`
        const attemptId = `${id}-redact-attempt`
        const now = toDate(wallClockMillis())
        const viewer = yield* signUp('redact-viewer')

        const plannedPaths = ['apps/web/app/x.vue', 'packages/core/src/facts.ts']
        const changedPaths = ['apps/api/src/routes/choices.ts']

        yield* inApp(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db.insert(organizations).values({
              id: workspaceId,
              name: 'Redact Workspace',
              slug: `${id}-redact-ws`,
              createdAt: now
            })

            yield* db.insert(members).values({
              id: `${id}-m-redact-viewer`,
              organizationId: workspaceId,
              userId: viewer.userId,
              role: 'member',
              createdAt: now
            })

            yield* db.insert(teams).values({
              id: teamId,
              organizationId: workspaceId,
              name: 'Redact Team',
              visibility: 'workspace',
              createdAt: now,
              updatedAt: now
            })

            yield* db.insert(runs).values({
              id: runId,
              workspaceId,
              teamId,
              loopId: 'review',
              // SAFETY: minimal manual trigger and empty state satisfy read-path redaction tests.
              triggerJson: {
                event: 'manual.requested',
                eventId: `${id}-redact-evt`,
                occurredAt: now.toISOString(),
                metadata: {}
              } as never,
              // SAFETY: minimal empty state satisfies read-path redaction tests.
              stateJson: { stepStates: [], resultMetadata: {} } as never,
              resourceVersion: 1,
              claimable: false
            })

            yield* db.insert(stepAttempts).values({
              id: attemptId,
              workspaceId,
              teamId,
              runId,
              stepKey: 'review',
              sequence: 1,
              required: true,
              attempt: 1,
              status: 'completed' as const,
              // SAFETY: minimal manifest satisfies step_attempts NOT NULL jsonb object check.
              inputManifestJson: { contractVersion: 'step-attempt-input.v1', items: [] } as never,
              // SAFETY: minimal execution environment satisfies step_attempts NOT NULL jsonb object check.
              executionJson: { agent: { id: 'code-reviewer' }, metadata: { role: 'reviewer' } } as never,
              launchJson: {
                role: 'reviewer',
                agentId: 'code-reviewer',
                harness: 'claude',
                model: 'opus',
                prompt: 'Review changes',
                outputSchema: { type: 'object' },
                facts: {
                  'work.paths.planned': { status: 'known' as const, value: plannedPaths },
                  'work.paths.changed': { status: 'known' as const, value: changedPaths },
                  'work.diff.lines': { status: 'known' as const, value: 18 },
                  'work.diff.files': { status: 'known' as const, value: 1 }
                }
              },
              choiceRecordJson: recordedChoice
            })
          })
        )

        const allowed = yield* explainWith(app, attemptId, viewer.cookie)
        expect(allowed.status).toBe(200)
        expect(allowed.body?.explanation.sections.find(section => section.kind === 'facts')).toEqual({
          kind: 'facts',
          title: 'Facts',
          items: [
            { label: 'work.diff.files', detail: '1' },
            { label: 'work.diff.lines', detail: '18' },
            { label: 'work.paths.changed', detail: 'apps/api/src/routes/choices.ts' },
            { label: 'work.paths.planned', detail: 'apps/web/app/x.vue, packages/core/src/facts.ts' }
          ]
        })

        const redacted = yield* explainWith(appWithoutContentAccess, attemptId, viewer.cookie)
        expect(redacted.status).toBe(200)
        expect(redacted.body?.explanation.sections.find(section => section.kind === 'facts')).toEqual({
          kind: 'facts',
          title: 'Facts',
          items: [
            { label: 'work.diff.files', detail: '1' },
            { label: 'work.diff.lines', detail: '18' },
            { label: 'work.paths.changed', detail: '1 (paths hidden)' },
            { label: 'work.paths.planned', detail: '2 (paths hidden)' }
          ]
        })

        for (const path of [...plannedPaths, ...changedPaths]) {
          expect(redacted.rawText).not.toContain(path)
        }
      }),
    60_000
  )

  it.live(
    'resolves conditional rule predicates and classifier names from immutable revisions and preserves conflicting-labels reason',
    () =>
      Effect.gen(function* () {
        const workspaceId = `${id}-meta-ws`
        const teamId = `${id}-meta-team`
        const runId = `${id}-meta-run`
        const attemptId = `${id}-meta-attempt`
        const ruleFeId = `${id}-rule-fe`
        const ruleBeId = `${id}-rule-be`
        const clfAreaId = `${id}-clf-area`
        const now = toDate(wallClockMillis())
        const viewer = yield* signUp('meta-viewer')

        const plannedPaths = ['apps/web/app/secret.vue']

        const metaRecord: ChoiceRecord = {
          version: 1,
          agent: recordedChoice.agent,
          candidates: recordedChoice.candidates,
          rules: [
            {
              ruleId: ruleFeId,
              revision: 1,
              owner: { workspaceId },
              fields: ['candidates'],
              matched: true
            },
            {
              ruleId: ruleBeId,
              revision: 1,
              owner: { workspaceId, teamId },
              fields: [],
              matched: false
            }
          ],
          facts: {
            'step.round': { status: 'unknown' },
            'tag.area': { status: 'known', value: 'frontend' },
            'work.paths.planned': { status: 'known', value: plannedPaths }
          },
          classifiers: [
            {
              classifierId: clfAreaId,
              revision: 1,
              stage: 'static',
              tags: ['frontend'],
              reasons: [
                { stage: 'human', code: 'conflicting_labels', labels: ['area:backend', 'area:frontend'] },
                {
                  stage: 'static',
                  code: 'entry_matched',
                  entryIndex: 0,
                  tags: ['frontend'],
                  facts: ['work.paths.planned']
                }
              ]
            }
          ]
        }

        yield* inApp(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db.insert(organizations).values({
              id: workspaceId,
              name: 'Meta Workspace',
              slug: `${id}-meta-ws`,
              createdAt: now
            })

            yield* db.insert(members).values({
              id: `${id}-m-meta-viewer`,
              organizationId: workspaceId,
              userId: viewer.userId,
              role: 'member',
              createdAt: now
            })

            yield* db.insert(teams).values({
              id: teamId,
              organizationId: workspaceId,
              name: 'Meta Team',
              visibility: 'workspace',
              createdAt: now,
              updatedAt: now
            })

            yield* db.insert(agentRules).values([
              {
                id: ruleFeId,
                workspaceId,
                teamId: null,
                matchJson: { facts: { fact: 'tag.area', is: 'docs' } },
                setJson: { effort: 'low' },
                position: 0,
                revision: 2,
                createdBy: viewer.userId,
                createdAt: now
              },
              {
                id: ruleBeId,
                workspaceId,
                teamId,
                matchJson: { facts: { fact: 'tag.area', in: ['backend', 'systems'] } },
                setJson: { effort: 'high' },
                position: 0,
                revision: 1,
                createdBy: viewer.userId,
                createdAt: now
              }
            ])

            yield* db.insert(agentRuleRevisions).values([
              {
                id: `${id}-rev-fe-1`,
                ruleId: ruleFeId,
                workspaceId,
                teamId: null,
                revision: 1,
                action: 'created',
                matchJson: { facts: { fact: 'tag.area', in: ['frontend', 'design'] } },
                setJson: { effort: 'high' },
                position: 0,
                createdBy: viewer.userId,
                createdAt: now
              },
              {
                id: `${id}-rev-fe-2`,
                ruleId: ruleFeId,
                workspaceId,
                teamId: null,
                revision: 2,
                action: 'updated',
                matchJson: { facts: { fact: 'tag.area', is: 'docs' } },
                setJson: { effort: 'low' },
                position: 0,
                createdBy: viewer.userId,
                createdAt: now
              },
              {
                id: `${id}-rev-be-1`,
                ruleId: ruleBeId,
                workspaceId,
                teamId,
                revision: 1,
                action: 'created',
                matchJson: { facts: { fact: 'tag.area', in: ['backend', 'systems'] } },
                setJson: { effort: 'high' },
                position: 0,
                createdBy: viewer.userId,
                createdAt: now
              }
            ])

            yield* db.insert(classifiers).values({
              id: clfAreaId,
              workspaceId,
              teamId: null,
              name: 'area-renamed',
              description: 'Area classifier',
              cardinality: 'one',
              tagsJson: [{ name: 'frontend', description: 'UI' }],
              stagesJson: [{ kind: 'human' }],
              revision: 2,
              createdBy: viewer.userId,
              createdAt: now
            })

            yield* db.insert(classifierRevisions).values([
              {
                id: `${id}-clf-rev-1`,
                classifierId: clfAreaId,
                workspaceId,
                teamId: null,
                name: 'area',
                revision: 1,
                action: 'created',
                description: 'Area classifier',
                cardinality: 'one',
                tagsJson: [{ name: 'frontend', description: 'UI' }],
                stagesJson: [{ kind: 'human' }],
                createdBy: viewer.userId,
                createdAt: now
              },
              {
                id: `${id}-clf-rev-2`,
                classifierId: clfAreaId,
                workspaceId,
                teamId: null,
                name: 'area-renamed',
                revision: 2,
                action: 'updated',
                description: 'Area classifier',
                cardinality: 'one',
                tagsJson: [{ name: 'frontend', description: 'UI' }],
                stagesJson: [{ kind: 'human' }],
                createdBy: viewer.userId,
                createdAt: now
              }
            ])

            yield* db.insert(runs).values({
              id: runId,
              workspaceId,
              teamId,
              loopId: 'review',
              // SAFETY: minimal manual trigger and empty state satisfy read-path metadata tests.
              triggerJson: {
                event: 'manual.requested',
                eventId: `${id}-meta-evt`,
                occurredAt: now.toISOString(),
                metadata: {}
              } as never,
              // SAFETY: minimal empty state satisfies read-path metadata tests.
              stateJson: { stepStates: [], resultMetadata: {} } as never,
              resourceVersion: 1,
              claimable: false
            })

            yield* db.insert(stepAttempts).values({
              id: attemptId,
              workspaceId,
              teamId,
              runId,
              stepKey: 'review',
              sequence: 1,
              required: true,
              attempt: 1,
              status: 'completed' as const,
              // SAFETY: minimal manifest satisfies step_attempts NOT NULL jsonb object check.
              inputManifestJson: { contractVersion: 'step-attempt-input.v1', items: [] } as never,
              // SAFETY: minimal execution environment satisfies step_attempts NOT NULL jsonb object check.
              executionJson: { agent: { id: 'code-reviewer' }, metadata: { role: 'reviewer' } } as never,
              launchJson: {
                role: 'reviewer',
                agentId: 'code-reviewer',
                harness: 'claude',
                model: 'opus',
                prompt: 'Review',
                outputSchema: { type: 'object' }
              },
              choiceRecordJson: metaRecord
            })
          })
        )

        const explained = yield* explainWith(appWithoutContentAccess, attemptId, viewer.cookie)
        expect(explained.status).toBe(200)

        expect(explained.body?.explanation.sections.find(section => section.kind === 'conditional_rules')).toEqual({
          kind: 'conditional_rules',
          title: 'Conditional rules',
          items: [
            {
              label: `Rule ${ruleFeId} (rev 1)`,
              detail: 'Workspace · matched · when tag.area in frontend, design · read tag.area · set candidates'
            },
            {
              label: `Rule ${ruleBeId} (rev 1)`,
              detail: `Team ${teamId} · did not match · when tag.area in backend, systems · read tag.area`
            }
          ]
        })

        expect(explained.body?.explanation.sections.find(section => section.kind === 'classifiers')).toEqual({
          kind: 'classifiers',
          title: 'Classifiers',
          items: [
            {
              label: `area (${clfAreaId}, rev 1)`,
              detail:
                'frontend via static (human conflicting labels: area:backend, area:frontend; static entry #1 matched from work.paths.planned)'
            }
          ]
        })

        expect(explained.body?.explanation.sections.find(section => section.kind === 'facts')).toEqual({
          kind: 'facts',
          title: 'Facts',
          items: [
            { label: 'step.round', detail: 'unknown' },
            { label: 'tag.area', detail: 'frontend' },
            { label: 'work.paths.planned', detail: '1 (paths hidden)' }
          ]
        })

        expect(explained.body?.record?.facts?.['work.paths.planned']).toEqual({ status: 'unknown' })
        expect(explained.rawText).not.toContain('apps/web/app/secret.vue')
      }),
    60_000
  )

  it.live(
    'does not leak rule predicates or classifier names from other workspaces or private teams',
    () =>
      Effect.gen(function* () {
        const workspaceId = `${id}-iso-ws`
        const otherWorkspaceId = `${id}-iso-other-ws`
        const teamId = `${id}-iso-team`
        const otherTeamId = `${id}-iso-other-team`
        const runId = `${id}-iso-run`
        const attemptId = `${id}-iso-attempt`
        const otherWsRuleId = `${id}-iso-other-ws-rule`
        const otherTeamRuleId = `${id}-iso-other-team-rule`
        const otherWsClfId = `${id}-iso-other-ws-clf`
        const otherTeamClfId = `${id}-iso-other-team-clf`
        const now = toDate(wallClockMillis())
        const viewer = yield* signUp('iso-viewer')

        const isoRecord: ChoiceRecord = {
          version: 1,
          agent: recordedChoice.agent,
          candidates: recordedChoice.candidates,
          rules: [
            {
              ruleId: otherWsRuleId,
              revision: 1,
              owner: { workspaceId },
              fields: [],
              matched: true
            },
            {
              ruleId: otherTeamRuleId,
              revision: 1,
              owner: { workspaceId, teamId },
              fields: [],
              matched: false
            }
          ],
          classifiers: [
            {
              classifierId: otherWsClfId,
              revision: 1,
              tags: ['alpha'],
              reasons: []
            },
            {
              classifierId: otherTeamClfId,
              revision: 1,
              tags: ['beta'],
              reasons: []
            }
          ]
        }

        yield* inApp(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db.insert(organizations).values([
              { id: workspaceId, name: 'Iso Workspace', slug: `${id}-iso-ws`, createdAt: now },
              { id: otherWorkspaceId, name: 'Other Iso Workspace', slug: `${id}-iso-other-ws`, createdAt: now }
            ])

            yield* db.insert(members).values({
              id: `${id}-m-iso-viewer`,
              organizationId: workspaceId,
              userId: viewer.userId,
              role: 'member',
              createdAt: now
            })

            yield* db.insert(teams).values([
              {
                id: teamId,
                organizationId: workspaceId,
                name: 'Iso Team',
                visibility: 'workspace',
                createdAt: now,
                updatedAt: now
              },
              {
                id: otherTeamId,
                organizationId: workspaceId,
                name: 'Other Private Team',
                visibility: 'private',
                createdAt: now,
                updatedAt: now
              }
            ])

            yield* db.insert(agentRules).values([
              {
                id: otherWsRuleId,
                workspaceId: otherWorkspaceId,
                teamId: null,
                matchJson: { facts: { fact: 'tag.secret', is: 'cross-workspace-leak' } },
                setJson: { effort: 'low' },
                position: 0,
                revision: 1,
                createdBy: viewer.userId,
                createdAt: now
              },
              {
                id: otherTeamRuleId,
                workspaceId,
                teamId: otherTeamId,
                matchJson: { facts: { fact: 'tag.secret', is: 'other-team-leak' } },
                setJson: { effort: 'high' },
                position: 0,
                revision: 1,
                createdBy: viewer.userId,
                createdAt: now
              }
            ])

            yield* db.insert(agentRuleRevisions).values([
              {
                id: `${id}-iso-rev-other-ws`,
                ruleId: otherWsRuleId,
                workspaceId: otherWorkspaceId,
                teamId: null,
                revision: 1,
                action: 'created',
                matchJson: { facts: { fact: 'tag.secret', is: 'cross-workspace-leak' } },
                setJson: { effort: 'low' },
                position: 0,
                createdBy: viewer.userId,
                createdAt: now
              },
              {
                id: `${id}-iso-rev-other-team`,
                ruleId: otherTeamRuleId,
                workspaceId,
                teamId: otherTeamId,
                revision: 1,
                action: 'created',
                matchJson: { facts: { fact: 'tag.secret', is: 'other-team-leak' } },
                setJson: { effort: 'high' },
                position: 0,
                createdBy: viewer.userId,
                createdAt: now
              }
            ])

            yield* db.insert(classifiers).values([
              {
                id: otherWsClfId,
                workspaceId: otherWorkspaceId,
                teamId: null,
                name: 'cross-ws-secret',
                description: 'Cross-workspace classifier',
                cardinality: 'one',
                tagsJson: [{ name: 'alpha', description: 'Alpha' }],
                stagesJson: [{ kind: 'human' }],
                revision: 1,
                createdBy: viewer.userId,
                createdAt: now
              },
              {
                id: otherTeamClfId,
                workspaceId,
                teamId: otherTeamId,
                name: 'other-team-secret',
                description: 'Other private team classifier',
                cardinality: 'one',
                tagsJson: [{ name: 'beta', description: 'Beta' }],
                stagesJson: [{ kind: 'human' }],
                revision: 1,
                createdBy: viewer.userId,
                createdAt: now
              }
            ])

            yield* db.insert(classifierRevisions).values([
              {
                id: `${id}-iso-clf-rev-other-ws`,
                classifierId: otherWsClfId,
                workspaceId: otherWorkspaceId,
                teamId: null,
                name: 'cross-ws-secret',
                revision: 1,
                action: 'created',
                description: 'Cross-workspace classifier',
                cardinality: 'one',
                tagsJson: [{ name: 'alpha', description: 'Alpha' }],
                stagesJson: [{ kind: 'human' }],
                createdBy: viewer.userId,
                createdAt: now
              },
              {
                id: `${id}-iso-clf-rev-other-team`,
                classifierId: otherTeamClfId,
                workspaceId,
                teamId: otherTeamId,
                name: 'other-team-secret',
                revision: 1,
                action: 'created',
                description: 'Other private team classifier',
                cardinality: 'one',
                tagsJson: [{ name: 'beta', description: 'Beta' }],
                stagesJson: [{ kind: 'human' }],
                createdBy: viewer.userId,
                createdAt: now
              }
            ])

            yield* db.insert(runs).values({
              id: runId,
              workspaceId,
              teamId,
              loopId: 'review',
              // SAFETY: minimal manual trigger and empty state satisfy tenant-isolation metadata tests.
              triggerJson: {
                event: 'manual.requested',
                eventId: `${id}-iso-evt`,
                occurredAt: now.toISOString(),
                metadata: {}
              } as never,
              // SAFETY: minimal empty state satisfies tenant-isolation metadata tests.
              stateJson: { stepStates: [], resultMetadata: {} } as never,
              resourceVersion: 1,
              claimable: false
            })

            yield* db.insert(stepAttempts).values({
              id: attemptId,
              workspaceId,
              teamId,
              runId,
              stepKey: 'review',
              sequence: 1,
              required: true,
              attempt: 1,
              status: 'completed' as const,
              // SAFETY: minimal manifest satisfies step_attempts NOT NULL jsonb object check.
              inputManifestJson: { contractVersion: 'step-attempt-input.v1', items: [] } as never,
              // SAFETY: minimal execution environment satisfies step_attempts NOT NULL jsonb object check.
              executionJson: { agent: { id: 'code-reviewer' }, metadata: { role: 'reviewer' } } as never,
              launchJson: {
                role: 'reviewer',
                agentId: 'code-reviewer',
                harness: 'claude',
                model: 'opus',
                prompt: 'Review',
                outputSchema: { type: 'object' }
              },
              choiceRecordJson: isoRecord
            })
          })
        )

        const explained = yield* explain(attemptId, viewer.cookie)
        expect(explained.status).toBe(200)

        expect(explained.body?.explanation.sections.find(section => section.kind === 'conditional_rules')).toEqual({
          kind: 'conditional_rules',
          title: 'Conditional rules',
          items: [
            { label: `Rule ${otherWsRuleId} (rev 1)`, detail: 'Workspace · matched' },
            { label: `Rule ${otherTeamRuleId} (rev 1)`, detail: `Team ${teamId} · did not match` }
          ]
        })

        expect(explained.body?.explanation.sections.find(section => section.kind === 'classifiers')).toEqual({
          kind: 'classifiers',
          title: 'Classifiers',
          items: [
            { label: `${otherWsClfId} (rev 1)`, detail: 'alpha' },
            { label: `${otherTeamClfId} (rev 1)`, detail: 'beta' }
          ]
        })

        for (const leaked of [
          'cross-workspace-leak',
          'other-team-leak',
          'tag.secret',
          'cross-ws-secret',
          'other-team-secret'
        ]) {
          expect(explained.rawText).not.toContain(leaked)
        }
      }),
    60_000
  )
})
