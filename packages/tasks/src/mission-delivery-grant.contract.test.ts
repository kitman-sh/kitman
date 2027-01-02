import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import {
  MissionCommands,
  MissionQueries,
  TaskCommands,
  TeamCommands,
  TeamQueries,
  type MissionDeliveryGrantSet
} from './application'
import type { DecisionThroughAgent } from './application/ports'
import { DeliveryGrantNotAllowed, InvalidDeliveryGrant, PeopleOnly, UserId, type Actor, type MissionId } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `mission-delivery-grant-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const human = (userId: UserId): Actor => ({ type: 'human', id: userId })

/** What `person` decided in the conversation of the agent they signed in. */
const throughAgent = (person: UserId, words: string) => ({
  actor: human(person),
  through: {
    personId: person,
    agentId: 'agent-1',
    agentName: 'Claude Code',
    sessionId: 'session-1',
    words
  } satisfies DecisionThroughAgent
})

const member = (workspaceId: string, name: string, role = 'member') =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const userId = UserId.make(`${workspaceId}-${name}`)

    yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
      VALUES (${userId}, ${name}, ${`${userId}@example.com`}, true, now(), now())`
    yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
      VALUES (${`${userId}-member`}, ${workspaceId}, ${userId}, ${role}, now())`

    return userId
  })

/** An active Mission led by Ada, with Ben, a member, and Dee, an admin, in its Workspace. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

    const ada = yield* member(workspaceId, 'ada')
    const ben = yield* member(workspaceId, 'ben')
    const dee = yield* member(workspaceId, 'dee', 'admin')
    const asAda = human(ada)

    yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor: asAda })

    const mission = yield* (yield* MissionCommands).create({
      workspaceId,
      name: 'Launch',
      status: 'active',
      actor: asAda
    })

    return { workspaceId, ada, ben, dee, asAda, target: { workspaceId, projectId: mission.id } }
  })

const grantRows = (missionId: MissionId) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient

    return yield* sql`SELECT id, ceiling, revoked_at IS NOT NULL AS revoked, revoked_by_user_id, revoked_reason
      FROM mission_delivery_grants WHERE mission_id = ${missionId} ORDER BY granted_at, id`
  })

const record = (
  target: { readonly workspaceId: string; readonly projectId: MissionId },
  act: {
    readonly id: string
    readonly grantId?: string | undefined
    readonly act: string
    readonly outcome: string
    readonly actedAt: string
    readonly tag?: string
    readonly detail?: string
  }
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient

    yield* sql`INSERT INTO mission_delivery_grant_acts
      (id, workspace_id, mission_id, grant_id, step_key, act, outcome, tag, detail, acted_at, updated_at)
      VALUES (${act.id}, ${target.workspaceId}, ${target.projectId}, ${act.grantId ?? null}, 'land', ${act.act},
        ${act.outcome}, ${act.tag ?? null}, ${act.detail ?? null}, ${act.actedAt}::timestamptz, ${act.actedAt}::timestamptz)`
  })

type MissionTarget = { readonly workspaceId: string; readonly projectId: MissionId }

/** One act under the grant, and one refused with no live grant. */
const recordActs = (target: MissionTarget, grantId: string) =>
  Effect.gen(function* () {
    yield* record(target, {
      id: `${target.projectId}-started`,
      grantId,
      act: 'merge',
      outcome: 'started',
      actedAt: '2026-12-01T10:00:00Z'
    })
    yield* record(target, {
      id: `${target.projectId}-refused`,
      act: 'tag',
      outcome: 'refused',
      actedAt: '2026-12-01T11:00:00Z'
    })
  })

const expectRecordedActs = (target: MissionTarget, grantId: string) =>
  Effect.gen(function* () {
    const { items } = yield* (yield* MissionQueries).deliveryGrantActs(target)

    expect(items).toEqual([
      expect.objectContaining({ id: `${target.projectId}-refused`, outcome: 'refused' }),
      expect.objectContaining({ id: `${target.projectId}-started`, grantId, outcome: 'started' })
    ])
    expect(items[0]).not.toHaveProperty('grantId')
  })

const grantAudit = (missionId: MissionId) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient

    return yield* sql`SELECT actor_type, actor_id, delegated_by_user_id, action, metadata_json
      FROM audit_events WHERE entity_type = 'mission' AND entity_id = ${missionId} ORDER BY created_at, id`
  })

const inAnHour = Effect.map(Clock.currentTimeMillis, now => toDate(now + 3_600_000))

contract('Mission delivery grants on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect("lets the Mission's lead give, change, read and end its grant, keeping every grant given", () =>
      Effect.gen(function* () {
        const { ada, asAda, target } = yield* workspace('Lead')
        const commands = yield* MissionCommands
        const queries = yield* MissionQueries

        expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })

        const expiresAt = yield* inAnHour
        const merge = yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge', expiresAt })

        expect(merge).toMatchObject({
          active: true,
          ceiling: 'merge',
          deployTargets: [],
          grantedBy: ada,
          expiresAt: expiresAt.toISOString()
        })
        expect(yield* queries.deliveryGrant(target)).toEqual(merge)

        const deploy = yield* commands.setDeliveryGrant({
          ...target,
          actor: asAda,
          ceiling: 'deploy',
          deployTargets: [' production ', 'staging', 'production', ' ']
        })

        expect(deploy).toMatchObject({ active: true, ceiling: 'deploy', deployTargets: ['production', 'staging'] })
        expect(deploy).not.toHaveProperty('expiresAt')
        expect(yield* queries.deliveryGrant(target)).toEqual(deploy)

        expect(yield* commands.revokeDeliveryGrant({ ...target, actor: asAda })).toEqual({ active: false })
        expect(yield* commands.revokeDeliveryGrant({ ...target, actor: asAda })).toEqual({ active: false })
        expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })

        expect(yield* grantRows(target.projectId)).toEqual([
          expect.objectContaining({ ceiling: 'merge', revoked_by_user_id: ada, revoked_reason: 'Replaced' }),
          expect.objectContaining({ ceiling: 'deploy', revoked_by_user_id: ada, revoked_reason: 'Revoked' })
        ])
      })
    )

    it.effect('lets a Workspace admin who can see the Mission give, change and end its grant', () =>
      Effect.gen(function* () {
        const { dee, asAda, target } = yield* workspace('Admin')
        const commands = yield* MissionCommands

        yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' })

        expect(yield* commands.setDeliveryGrant({ ...target, actor: human(dee), ceiling: 'tag' })).toMatchObject({
          active: true,
          ceiling: 'tag',
          grantedBy: dee
        })
        expect(yield* commands.revokeDeliveryGrant({ ...target, actor: human(dee) })).toEqual({ active: false })
      })
    )

    it.effect("takes the decision of its lead or an admin through their own agent, keeping the person's words", () =>
      Effect.gen(function* () {
        const { ada, dee, target } = yield* workspace('Through')
        const commands = yield* MissionCommands

        const given = yield* commands.setDeliveryGrant({
          ...target,
          ...throughAgent(ada, 'Let the PM merge'),
          ceiling: 'merge'
        })

        const changed = yield* commands.setDeliveryGrant({
          ...target,
          ...throughAgent(dee, 'Let it tag too'),
          ceiling: 'tag'
        })

        expect(given).toMatchObject({ active: true, grantedBy: ada })
        expect(changed).toMatchObject({ active: true, ceiling: 'tag', grantedBy: dee })
        expect(yield* commands.revokeDeliveryGrant({ ...target, ...throughAgent(ada, 'Stop it') })).toEqual({
          active: false
        })
        expect(yield* grantRows(target.projectId)).toEqual([
          expect.objectContaining({ ceiling: 'merge', revoked_by_user_id: dee, revoked_reason: 'Replaced' }),
          expect.objectContaining({ ceiling: 'tag', revoked_by_user_id: ada, revoked_reason: 'Revoked' })
        ])

        const audited = (person: UserId, action: string, personsWords: string) => ({
          actor_type: 'delegated_agent',
          actor_id: 'agent-1',
          delegated_by_user_id: person,
          action,
          metadata_json: {
            title: 'Launch',
            missionId: target.projectId,
            agentName: 'Claude Code',
            agentSession: 'session-1',
            personsWords
          }
        })

        expect(yield* grantAudit(target.projectId)).toEqual([
          audited(ada, 'mission.delivery_granted', 'Let the PM merge'),
          audited(dee, 'mission.delivery_granted', 'Let it tag too'),
          audited(ada, 'mission.delivery_revoked', 'Stop it')
        ])
      })
    )

    it.effect('audits what a person did themselves as theirs, with no words', () =>
      Effect.gen(function* () {
        const { ada, asAda, target } = yield* workspace('Themselves')
        const commands = yield* MissionCommands

        yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' })

        expect(yield* grantAudit(target.projectId)).toEqual([
          {
            actor_type: 'human',
            actor_id: ada,
            delegated_by_user_id: null,
            action: 'mission.delivery_granted',
            metadata_json: {}
          }
        ])
      })
    )

    it.effect('leaves one active grant when two people give one at once', () =>
      Effect.gen(function* () {
        const { dee, asAda, target } = yield* workspace('Race')
        const commands = yield* MissionCommands

        yield* Effect.forEach(
          [asAda, human(dee), asAda, human(dee)],
          actor => commands.setDeliveryGrant({ ...target, actor, ceiling: 'merge' }),
          { concurrency: 'unbounded' }
        )

        const rows = yield* grantRows(target.projectId)

        expect(rows).toHaveLength(4)
        expect(rows.filter(row => row.revoked === false)).toHaveLength(1)
      })
    )

    it.effect('refuses agents, and people who neither lead the Mission nor administer it in sight', () =>
      Effect.gen(function* () {
        const { ada, ben, dee, asAda, target } = yield* workspace('Refused')
        const commands = yield* MissionCommands
        const given = yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' })

        const refusals = (deciding: { readonly actor: Actor; readonly through?: DecisionThroughAgent }) =>
          Effect.all([
            Effect.flip(commands.setDeliveryGrant({ ...target, ...deciding, ceiling: 'tag' })),
            Effect.flip(commands.revokeDeliveryGrant({ ...target, ...deciding }))
          ])

        const agents: readonly Actor[] = [
          // Ada's own agent without her words, a Step's agent, a Loop or PM acting for her, and an autonomous agent.
          { type: 'agent', id: 'agent-1', onBehalfOf: ada },
          { type: 'agent', id: 'step-attempt-1', onBehalfOf: ada },
          { type: 'agent', id: 'run:pm-1', onBehalfOf: ada },
          { type: 'agent', id: 'agent-identity-1' }
        ]

        for (const actor of agents)
          for (const refusal of yield* refusals({ actor })) expect(refusal).toBeInstanceOf(PeopleOnly)

        const refusedAsNotAllowed = (person: UserId) =>
          Effect.gen(function* () {
            for (const deciding of [{ actor: human(person) }, throughAgent(person, 'Let it tag')])
              for (const refusal of yield* refusals(deciding)) expect(refusal).toBeInstanceOf(DeliveryGrantNotAllowed)
          })

        yield* refusedAsNotAllowed(ben)
        yield* commands.update({ ...target, visibility: 'private', actor: asAda })
        yield* refusedAsNotAllowed(dee)

        expect(yield* (yield* MissionQueries).deliveryGrant(target)).toEqual(given)
      })
    )

    it.effect('refuses Deploy targets that do not fit the ceiling, and an expiry that has passed', () =>
      Effect.gen(function* () {
        const { asAda, target } = yield* workspace('Invalid')
        const commands = yield* MissionCommands
        const given = yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' })
        const past = toDate((yield* Clock.currentTimeMillis) - 1_000)

        const reasonOf = (grant: typeof MissionDeliveryGrantSet.Type) =>
          Effect.map(Effect.flip(commands.setDeliveryGrant({ ...target, actor: asAda, ...grant })), refusal => {
            expect(refusal).toBeInstanceOf(InvalidDeliveryGrant)

            return refusal instanceof InvalidDeliveryGrant ? refusal.reason : undefined
          })

        for (const grant of [{}, { deployTargets: [] }, { deployTargets: [' '] }])
          expect(yield* reasonOf({ ceiling: 'deploy', ...grant })).toBe('deploy_targets_missing')

        for (const ceiling of ['merge', 'tag'] as const)
          expect(yield* reasonOf({ ceiling, deployTargets: ['production'] })).toBe('deploy_targets_not_allowed')

        expect(yield* reasonOf({ ceiling: 'merge', expiresAt: past })).toBe('expiry_not_future')

        expect(yield* (yield* MissionQueries).deliveryGrant(target)).toEqual(given)
      })
    )

    it.effect('reads an expired grant as inactive, and lets another be given', () =>
      Effect.gen(function* () {
        const { asAda, target } = yield* workspace('Expired')
        const commands = yield* MissionCommands
        const queries = yield* MissionQueries
        const sql = yield* PgClient.PgClient

        yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge', expiresAt: yield* inAnHour })
        yield* sql`UPDATE mission_delivery_grants SET expires_at = ${toDate(0)} WHERE mission_id = ${target.projectId}`

        expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })

        yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'tag' })

        expect(yield* queries.deliveryGrant(target)).toMatchObject({ active: true, ceiling: 'tag' })
      })
    )

    for (const status of ['completed', 'canceled'] as const)
      it.effect(`ends the grant when the Mission is ${status}, and takes no new one`, () =>
        Effect.gen(function* () {
          const { asAda, target } = yield* workspace(`Ended-${status}`)
          const commands = yield* MissionCommands
          const queries = yield* MissionQueries

          const given = yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' })

          if (!given.active) return expect.unreachable('the grant was given')

          yield* recordActs(target, given.grantId)

          yield* commands.update({ ...target, status, actor: asAda })
          yield* expectRecordedActs(target, given.grantId)

          expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })
          expect(yield* grantRows(target.projectId)).toEqual([
            expect.objectContaining({ revoked: true, revoked_by_user_id: null, revoked_reason: 'The Mission ended' })
          ])

          const refusal = yield* Effect.flip(commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' }))

          expect(refusal).toBeInstanceOf(InvalidDeliveryGrant)
          expect(refusal).toMatchObject({ reason: 'mission_ended' })

          yield* commands.update({ ...target, status: 'active', actor: asAda })

          expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })
        })
      )

    it.effect('ends the grant when closing the gate Task completes the Mission', () =>
      Effect.gen(function* () {
        const { workspaceId, asAda, target } = yield* workspace('Gated')
        const commands = yield* MissionCommands
        const tasks = yield* TaskCommands
        const [team] = (yield* (yield* TeamQueries).list({ workspaceId })).items

        if (team === undefined) return expect.unreachable('the Workspace has a Team')

        const gate = yield* tasks.create({
          workspaceId,
          teamId: team.id,
          title: 'Gate',
          projectId: target.projectId,
          origin: { kind: 'manual' },
          actor: asAda
        })

        yield* commands.update({ ...target, gateTaskId: gate.id, actor: asAda })
        yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' })

        const { states } = yield* (yield* TeamQueries).get({ workspaceId, teamId: team.id })
        const done = states.find(state => state.category === 'completed')

        if (done === undefined) return expect.unreachable('the Team has a completed state')

        yield* tasks.changeState({ workspaceId, taskId: gate.id, stateId: done.id, actor: asAda })

        expect((yield* (yield* MissionQueries).get(target)).status).toBe('completed')
        expect(yield* grantRows(target.projectId)).toEqual([
          expect.objectContaining({ revoked: true, revoked_reason: 'The Mission ended' })
        ])
      })
    )

    it.effect(
      'keeps an unrevoked tag/deploy grant alive at completion when a completing merge is pending, and revokes on cancel or reopen',
      () =>
        Effect.gen(function* () {
          const { workspaceId, asAda, target } = yield* workspace('Completing-Release')
          const commands = yield* MissionCommands
          const queries = yield* MissionQueries
          const tasks = yield* TaskCommands
          const sql = yield* PgClient.PgClient
          const repoId = `${workspaceId}-repo`
          const crId = `${workspaceId}-cr`
          const revision = 'd'.repeat(40)
          const now = new Date()

          const [team] = (yield* (yield* TeamQueries).list({ workspaceId })).items

          if (team === undefined) return expect.unreachable('the Workspace has a Team')

          const finalTask = yield* tasks.create({
            workspaceId,
            teamId: team.id,
            title: 'Final',
            projectId: target.projectId,
            origin: { kind: 'manual' },
            actor: asAda
          })

          yield* sql`UPDATE missions SET release_trigger = 'manual' WHERE id = ${target.projectId}`
          yield* sql`INSERT INTO repo_bindings (id, workspace_id, provider, host, owner, name, default_target_branch, created_at, updated_at)
          VALUES (${repoId}, ${workspaceId}, 'gitlab', 'gitlab.com', ${workspaceId}, 'platform', 'main', ${now}, ${now})`
          yield* sql`INSERT INTO change_requests (id, workspace_id, team_id, repo_binding_id, provider, host, owner, repository_name, provider_repository_id, url, external_id, title, source_branch, target_branch, status, merge_revision, merged_at, last_observed_at, created_by_actor_type, created_by_actor_id, created_at, updated_at)
          VALUES (${crId}, ${workspaceId}, ${team.id}, ${repoId}, 'gitlab', 'gitlab.com', ${workspaceId}, 'platform', '1', 'https://gitlab.com/a/b/-/merge_requests/1', '1', 'Final MR', 'feat/final', 'main', 'merged', ${revision}, ${now}, ${now}, 'human', 'u', ${now}, ${now})`
          yield* sql`INSERT INTO change_request_tasks (change_request_id, task_id, workspace_id, linked_by_actor_type, linked_by_actor_id, created_at, updated_at)
          VALUES (${crId}, ${finalTask.id}, ${workspaceId}, 'human', 'u', ${now}, ${now})`

          // Seed an active pm-mission Run driving the Mission so the grant stays alive until pm-mission drains it.
          const pmRunId = `${workspaceId}-pm`

          yield* sql`INSERT INTO runs (id, workspace_id, team_id, loop_id, role, status, resource_version, claimable, input_json, state_json, context_json, trigger_json, created_at, updated_at)
          VALUES (
            ${pmRunId}, ${workspaceId}, ${team.id}, 'pm-mission', 'orchestrator', 'running', 1, false, '{}'::jsonb, '{}'::jsonb,
            ${JSON.stringify({ mission: { id: target.projectId, name: 'Completing' } })}::jsonb,
            '{"kind":"manual","metadata":{}}'::jsonb, ${now}, ${now}
          )`
          yield* sql`UPDATE missions SET pm_child_run_id = ${pmRunId} WHERE id = ${target.projectId}`

          yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'tag' })
          yield* commands.update({ ...target, status: 'completed', actor: asAda })

          expect((yield* queries.get(target)).status).toBe('completed')
          expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })
          expect(yield* grantRows(target.projectId)).toEqual([
            expect.objectContaining({ revoked: false, revoked_reason: null })
          ])

          // Explicit human revocation still succeeds while the Mission is completed and the grant is unrevoked.
          expect(yield* commands.revokeDeliveryGrant({ ...target, actor: asAda })).toEqual({ active: false })
          expect(yield* grantRows(target.projectId)).toEqual([
            expect.objectContaining({ revoked: true, revoked_reason: 'Revoked' })
          ])

          // Reopening a completed Mission with an unrevoked completing-merge grant revokes it.
          yield* commands.update({ ...target, status: 'active', actor: asAda })
          yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'tag' })
          yield* commands.update({ ...target, status: 'completed', actor: asAda })
          expect(yield* grantRows(target.projectId)).toEqual([
            expect.objectContaining({ revoked: true, revoked_reason: 'Revoked' }),
            expect.objectContaining({ revoked: false, revoked_reason: null })
          ])

          yield* commands.update({ ...target, status: 'active', actor: asAda })
          expect(yield* grantRows(target.projectId)).toEqual([
            expect.objectContaining({ revoked: true, revoked_reason: 'Revoked' }),
            expect.objectContaining({ revoked: true, revoked_reason: 'The Mission ended' })
          ])

          // Canceling always revokes immediately even with a pending completing merge and active pm-mission.
          yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'tag' })
          yield* commands.update({ ...target, status: 'canceled', actor: asAda })
          expect(yield* grantRows(target.projectId)).toEqual([
            expect.objectContaining({ revoked: true, revoked_reason: 'Revoked' }),
            expect.objectContaining({ revoked: true, revoked_reason: 'The Mission ended' }),
            expect.objectContaining({ revoked: true, revoked_reason: 'The Mission ended' })
          ])
        })
    )

    it.effect(
      'revokes immediately on completion when the grant is expired, the trigger is not manual, or no pm-mission runs',
      () =>
        Effect.gen(function* () {
          const { workspaceId, asAda, target } = yield* workspace('Completing-Revoked')
          const commands = yield* MissionCommands
          const tasks = yield* TaskCommands
          const sql = yield* PgClient.PgClient
          const repoId = `${workspaceId}-repo`
          const crId = `${workspaceId}-cr`
          const revision = 'e'.repeat(40)
          const now = new Date()

          const [team] = (yield* (yield* TeamQueries).list({ workspaceId })).items

          if (team === undefined) return expect.unreachable('the Workspace has a Team')

          const finalTask = yield* tasks.create({
            workspaceId,
            teamId: team.id,
            title: 'Final',
            projectId: target.projectId,
            origin: { kind: 'manual' },
            actor: asAda
          })

          yield* sql`INSERT INTO repo_bindings (id, workspace_id, provider, host, owner, name, default_target_branch, created_at, updated_at)
          VALUES (${repoId}, ${workspaceId}, 'gitlab', 'gitlab.com', ${workspaceId}, 'platform', 'main', ${now}, ${now})`
          yield* sql`INSERT INTO change_requests (id, workspace_id, team_id, repo_binding_id, provider, host, owner, repository_name, provider_repository_id, url, external_id, title, source_branch, target_branch, status, merge_revision, merged_at, last_observed_at, created_by_actor_type, created_by_actor_id, created_at, updated_at)
          VALUES (${crId}, ${workspaceId}, ${team.id}, ${repoId}, 'gitlab', 'gitlab.com', ${workspaceId}, 'platform', '1', 'https://gitlab.com/a/b/-/merge_requests/1', '1', 'Final MR', 'feat/final', 'main', 'merged', ${revision}, ${now}, ${now}, 'human', 'u', ${now}, ${now})`
          yield* sql`INSERT INTO change_request_tasks (change_request_id, task_id, workspace_id, linked_by_actor_type, linked_by_actor_id, created_at, updated_at)
          VALUES (${crId}, ${finalTask.id}, ${workspaceId}, 'human', 'u', ${now}, ${now})`

          // 1. No active pm-mission -> revoked immediately even under manual trigger.
          yield* sql`UPDATE missions SET release_trigger = 'manual' WHERE id = ${target.projectId}`
          yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'tag' })
          yield* commands.update({ ...target, status: 'completed', actor: asAda })
          expect(yield* grantRows(target.projectId)).toEqual([
            expect.objectContaining({ revoked: true, revoked_reason: 'The Mission ended' })
          ])

          // 2. Active pm-mission, non-manual release trigger -> revoked immediately.
          const pmRunId = `${workspaceId}-pm`

          yield* sql`INSERT INTO runs (id, workspace_id, team_id, loop_id, role, status, resource_version, claimable, input_json, state_json, context_json, trigger_json, created_at, updated_at)
          VALUES (
            ${pmRunId}, ${workspaceId}, ${team.id}, 'pm-mission', 'orchestrator', 'running', 1, false, '{}'::jsonb, '{}'::jsonb,
            ${JSON.stringify({ mission: { id: target.projectId, name: 'NonManual' } })}::jsonb,
            '{"kind":"manual","metadata":{}}'::jsonb, ${now}, ${now}
          )`
          yield* sql`UPDATE missions SET status = 'active', release_trigger = 'merge', pm_child_run_id = ${pmRunId} WHERE id = ${target.projectId}`
          yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'tag' })
          yield* commands.update({ ...target, status: 'completed', actor: asAda })
          expect((yield* grantRows(target.projectId)).at(-1)).toMatchObject({
            revoked: true,
            revoked_reason: 'The Mission ended'
          })

          // 3. Already-expired grant under manual trigger + active pm-mission -> revoked immediately.
          yield* sql`UPDATE missions SET status = 'active', release_trigger = 'manual' WHERE id = ${target.projectId}`
          yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'tag' })
          yield* sql`UPDATE mission_delivery_grants SET expires_at = ${toDate(0)} WHERE mission_id = ${target.projectId} AND revoked_at IS NULL`
          yield* commands.update({ ...target, status: 'completed', actor: asAda })
          expect((yield* grantRows(target.projectId)).at(-1)).toMatchObject({
            revoked: true,
            revoked_reason: 'The Mission ended'
          })
        })
    )

    it.effect("ends the grant when the Mission's lead changes, and no other edit ends it", () =>
      Effect.gen(function* () {
        const { ben, dee, asAda, target } = yield* workspace('Lead-changed')
        const commands = yield* MissionCommands
        const queries = yield* MissionQueries
        const given = yield* commands.setDeliveryGrant({ ...target, actor: human(dee), ceiling: 'merge' })

        if (!given.active) return expect.unreachable('the grant was given')

        yield* recordActs(target, given.grantId)

        yield* commands.update({ ...target, name: 'Launch day', status: 'paused', actor: asAda })
        expect(yield* queries.deliveryGrant(target)).toEqual(given)

        yield* commands.update({ ...target, leadId: ben, actor: asAda })
        expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })
        expect(yield* grantRows(target.projectId)).toEqual([
          expect.objectContaining({ revoked_by_user_id: null, revoked_reason: "The Mission's lead changed" })
        ])
        yield* expectRecordedActs(target, given.grantId)
      })
    )

    it.effect("ends an admin's grant when the Mission's lead leaves that Workspace, and in no other", () =>
      Effect.gen(function* () {
        const { workspaceId, ada, dee, target } = yield* workspace('Departed')
        const commands = yield* MissionCommands
        const queries = yield* MissionQueries
        const given = yield* commands.setDeliveryGrant({ ...target, actor: human(dee), ceiling: 'merge' })

        if (!given.active) return expect.unreachable('the grant was given')

        yield* recordActs(target, given.grantId)

        yield* commands.releaseAddressee({ userId: dee, workspaceId })
        yield* commands.releaseAddressee({ userId: ada, workspaceId: `${workspaceId}-other` })
        expect(yield* queries.deliveryGrant(target)).toEqual(given)

        yield* commands.releaseAddressee({ userId: ada, workspaceId })
        expect(yield* queries.deliveryGrant(target)).toEqual({ active: false })
        expect(yield* grantRows(target.projectId)).toEqual([
          expect.objectContaining({ revoked_by_user_id: null, revoked_reason: "The Mission's lead left" })
        ])
        yield* expectRecordedActs(target, given.grantId)
      })
    )

    it.effect('reads the acts under past and active grants newest first, in pages, after the Mission ended', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, dee, asAda, target } = yield* workspace('Acts')
        const commands = yield* MissionCommands
        const queries = yield* MissionQueries
        const first = yield* commands.setDeliveryGrant({ ...target, actor: asAda, ceiling: 'merge' })
        const second = yield* commands.setDeliveryGrant({ ...target, actor: human(dee), ceiling: 'tag' })
        const other = yield* commands.create({ workspaceId, name: 'Other', actor: asAda })

        if (!first.active || !second.active) return expect.unreachable('both grants were given')

        const act = (name: string) => `${workspaceId}-${name}`

        yield* record(target, {
          id: act('merged'),
          grantId: first.grantId,
          act: 'merge',
          outcome: 'merged',
          actedAt: '2026-12-01T10:00:00.000100Z'
        })
        // The same millisecond as the merge, and a microsecond later.
        yield* record(target, {
          id: act('started'),
          grantId: second.grantId,
          act: 'tag',
          outcome: 'started',
          tag: 'v1.0.0',
          actedAt: '2026-12-01T10:00:00.000101Z'
        })
        yield* record(target, {
          id: act('refused'),
          act: 'deploy',
          outcome: 'refused',
          detail: 'No live grant',
          actedAt: '2026-12-01T11:00:00Z'
        })
        yield* record(
          { workspaceId, projectId: other.id },
          { id: act('elsewhere'), act: 'merge', outcome: 'refused', actedAt: '2026-12-01T12:00:00Z' }
        )
        yield* commands.update({ ...target, status: 'completed', actor: asAda })

        const all = yield* queries.deliveryGrantActs(target)

        expect(all.items).toEqual([
          {
            id: act('refused'),
            stepKey: 'land',
            act: 'deploy',
            outcome: 'refused',
            detail: 'No live grant',
            actedAt: '2026-12-01T11:00:00.000Z',
            updatedAt: '2026-12-01T11:00:00.000Z'
          },
          expect.objectContaining({
            id: act('started'),
            grantId: second.grantId,
            grantedBy: dee,
            outcome: 'started',
            tag: 'v1.0.0'
          }),
          expect.objectContaining({ id: act('merged'), grantId: first.grantId, grantedBy: ada, outcome: 'merged' })
        ])
        expect(all).not.toHaveProperty('nextCursor')

        const paged: string[] = []
        let cursor: string | undefined

        do {
          const page = yield* queries.deliveryGrantActs({
            ...target,
            limit: 1,
            ...(cursor === undefined ? undefined : { cursor })
          })

          paged.push(...page.items.map(item => item.id))
          cursor = page.nextCursor
        } while (cursor !== undefined)

        expect(paged).toEqual(all.items.map(item => item.id))
        expect(yield* grantRows(target.projectId)).toHaveLength(2)
      })
    )
  })
})
