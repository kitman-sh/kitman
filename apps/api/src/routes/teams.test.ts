import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import {
  TeamCommands,
  TeamQueries,
  TriageRules,
  type TeamDetail,
  type TeamListItem,
  type TriageRuleView
} from '@kitman/tasks/application'
import {
  MemberNotInWorkspace,
  StateNotInTeam,
  TeamId,
  TeamKey,
  TeamKeyTaken,
  TeamNotFound,
  TriageRuleId,
  TriageRuleInvalid,
  TriageRuleNotFound,
  WorkflowChangeRefused,
  WorkflowStateId,
  type UserId
} from '@kitman/tasks/domain'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import { ForbiddenError } from '../http-error'
import type { AppConfigValue } from '../infra/config'
import { WorkspaceAccessService } from '../services/workspace-access.service'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const platform: TeamListItem = {
  id: TeamId.make('team-1'),
  key: TeamKey.make('PLA'),
  name: 'Platform',
  visibility: 'workspace',
  memberCount: 2,
  isMember: true,
  openTaskCount: 4
}

const { openTaskCount: _, ...platformSummary } = platform

const platformDetail: TeamDetail = {
  ...platformSummary,
  states: [],
  defaultStateId: WorkflowStateId.make('s2'),
  milestoneMapping: {},
  members: [],
  nonMembers: [],
  triageRotation: { memberIds: [] }
}

const securityRule: TriageRuleView = {
  id: TriageRuleId.make('rule-1'),
  teamId: platform.id,
  position: 0,
  name: 'Security to SEC',
  enabled: true,
  match: 'all',
  conditions: [{ field: 'text', text: 'security', negate: false }],
  actions: [{ kind: 'setTeam', teamId: TeamId.make('team-sec') }]
}

type Session = 'human' | 'signed-out'

function testApp({
  session = 'human',
  member = true,
  commands = {},
  rules = {}
}: {
  readonly session?: Session
  readonly member?: boolean
  readonly commands?: Partial<typeof TeamCommands.Service>
  readonly rules?: Partial<typeof TriageRules.Service>
} = {}) {
  const viewers: (UserId | undefined)[] = []

  const context = Context.empty().pipe(
    Context.add(
      TeamQueries,
      TeamQueries.of({
        list: input =>
          Effect.sync(() => {
            viewers.push(input.viewer)

            return { items: [platform] }
          }),
        get: input =>
          input.teamId === platform.id ? Effect.succeed(platformDetail) : Effect.fail(new TeamNotFound(input))
      })
    ),
    Context.add(
      TeamCommands,
      TeamCommands.of({
        register: () => Effect.die('not used'),
        create: () => Effect.die('not used'),
        createFirstTeam: () => Effect.die('not used'),
        update: () => Effect.die('not used'),
        setVisibility: () => Effect.die('not used'),
        addMember: () => Effect.die('not used'),
        removeMember: () => Effect.die('not used'),
        addState: () => Effect.die('not used'),
        updateState: () => Effect.die('not used'),
        reorderStates: () => Effect.die('not used'),
        deleteState: () => Effect.die('not used'),
        setDefaultState: () => Effect.die('not used'),
        setMilestoneMapping: () => Effect.die('not used'),
        setTriageEnabled: () => Effect.die('not used'),
        setTriageResponsibility: () => Effect.die('not used'),
        ...commands
      })
    ),
    Context.add(
      TriageRules,
      TriageRules.of({
        list: () => Effect.succeed({ items: [securityRule] }),
        create: () => Effect.die('not used'),
        update: () => Effect.die('not used'),
        setEnabled: () => Effect.die('not used'),
        reorder: () => Effect.die('not used'),
        delete: () => Effect.die('not used'),
        ...rules
      })
    ),
    Context.add(
      WorkspaceAccessService,
      // SAFETY: test double; only the members this test exercises are provided.
      {
        requireWorkspaceMember: () =>
          member
            ? Effect.succeed({ workspaceRole: 'member' })
            : Effect.fail(new ForbiddenError('Workspace membership required'))
      } as never
    )
  )

  const app = createApp({
    context,
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () =>
          Promise.resolve(
            session === 'human' ? { user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } } : null
          ),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })

  return { app, viewers }
}

const call = (setup: ReturnType<typeof testApp>, method: string, path: string, body?: JsonValue) =>
  Effect.gen(function* () {
    const app = yield* setup.app

    const response = yield* Effect.promise(() =>
      app.handle(
        new Request(`http://localhost/v1/workspaces/ws_1${path}`, {
          method,
          ...(body === undefined
            ? undefined
            : { headers: { 'content-type': 'application/json' }, body: encodeJsonStringSync(body) })
        })
      )
    )

    const json: unknown = yield* Effect.promise(() => response.json())

    return { status: response.status, json }
  })

describe('Team routes', () => {
  it.effect('lists the Workspace’s Teams to a member, marking the ones they are in', () =>
    Effect.gen(function* () {
      const setup = testApp()
      const response = yield* call(setup, 'GET', '/teams')

      expect(response).toEqual({ status: 200, json: { items: [platform] } })
      expect(setup.viewers).toEqual(['user_1'])
    })
  )

  it.effect('refuses someone not signed in', () =>
    Effect.gen(function* () {
      const setup = testApp({ session: 'signed-out' })

      expect((yield* call(setup, 'GET', '/teams')).status).toBe(401)
      expect(setup.viewers).toEqual([])
    })
  )

  it.effect('refuses someone outside the Workspace', () =>
    Effect.gen(function* () {
      const setup = testApp({ member: false })

      expect((yield* call(setup, 'GET', '/teams')).status).toBe(403)
      expect((yield* call(setup, 'POST', '/teams/team-1/join')).status).toBe(403)
      expect(setup.viewers).toEqual([])
    })
  )

  it.effect('creates a Team with the person acting as its creator, giving it the Workspace’s default Kits', () =>
    Effect.gen(function* () {
      const created: unknown[] = []

      const setup = testApp({
        commands: {
          create: input =>
            Effect.sync(() => {
              created.push(input)

              // SAFETY: test double; the route reads only the id.
              return { id: platform.id } as never
            })
        }
      })

      const response = yield* call(setup, 'POST', '/teams', { name: 'Platform', key: 'PLA' })

      expect(response).toEqual({ status: 200, json: platformDetail })
      expect(created).toEqual([
        { name: 'Platform', key: 'PLA', workspaceId: 'ws_1', creator: 'user_1', actor: { type: 'human', id: 'user_1' } }
      ])
    })
  )

  it.effect('joins and leaves as the person acting', () =>
    Effect.gen(function* () {
      const changes: string[] = []

      const setup = testApp({
        commands: {
          addMember: input => Effect.sync(() => void changes.push(`add:${input.userId}`)),
          removeMember: input => Effect.sync(() => void changes.push(`remove:${input.userId}`))
        }
      })

      expect((yield* call(setup, 'POST', '/teams/team-1/join')).status).toBe(200)
      expect((yield* call(setup, 'POST', '/teams/team-1/leave')).status).toBe(200)
      expect((yield* call(setup, 'POST', '/teams/team-1/members', { userId: 'user_2' })).status).toBe(200)
      expect((yield* call(setup, 'DELETE', '/teams/team-1/members/user_2')).status).toBe(200)
      expect(changes).toEqual(['add:user_1', 'remove:user_1', 'add:user_2', 'remove:user_2'])
    })
  )

  it.effect('maps domain errors to statuses, naming the error', () =>
    Effect.gen(function* () {
      const setup = testApp({
        commands: {
          create: () => Effect.fail(new TeamKeyTaken({ key: 'PLA' })),
          update: input => Effect.fail(new TeamNotFound({ teamId: input.teamId })),
          addMember: input => Effect.fail(new MemberNotInWorkspace({ userId: input.userId }))
        }
      })

      const taken = yield* call(setup, 'POST', '/teams', { name: 'Platform', key: 'PLA' })
      const missing = yield* call(setup, 'PATCH', '/teams/team-9', { name: 'Gone' })
      const unknown = yield* call(setup, 'GET', '/teams/team-9')
      const outsider = yield* call(setup, 'POST', '/teams/team-1/members', { userId: 'stranger' })

      expect([taken, missing, unknown, outsider].map(response => response.status)).toEqual([409, 404, 404, 422])
      expect(taken.json).toHaveProperty(['error', '_tag'], 'TeamKeyTaken')
      expect(taken.json).toHaveProperty(['error', 'details'], { key: 'PLA' })
      expect(missing.json).toHaveProperty(['error', '_tag'], 'TeamNotFound')
      expect(unknown.json).toHaveProperty(['error', '_tag'], 'TeamNotFound')
      expect(outsider.json).toHaveProperty(['error', '_tag'], 'MemberNotInWorkspace')
    })
  )

  it.effect('refuses an invalid request with 422', () =>
    Effect.gen(function* () {
      const setup = testApp()

      expect(yield* call(setup, 'POST', '/teams', { name: 'Platform', key: 'pla' })).toMatchObject({ status: 422 })
      expect((yield* call(setup, 'POST', '/teams', { name: '' })).status).toBe(422)
      expect((yield* call(setup, 'PATCH', '/teams/team-1', { key: 'TOOLONGKEY' })).status).toBe(422)
    })
  )

  it.effect('changes a Team’s workflow as the person acting, answering with the Team', () =>
    Effect.gen(function* () {
      const changes: unknown[] = []

      // SAFETY: test double; the route reads only the id.
      const record = (input: JsonValue) => Effect.sync(() => (changes.push(input), { id: platform.id } as never))

      const setup = testApp({
        commands: {
          addState: record,
          updateState: record,
          reorderStates: record,
          deleteState: record,
          setDefaultState: record,
          setMilestoneMapping: record,
          setTriageEnabled: record
        }
      })

      const responses = [
        yield* call(setup, 'POST', '/teams/team-1/states', { name: 'Blocked', category: 'started', color: '#ef4444' }),
        yield* call(setup, 'POST', '/teams/team-1/states', {
          name: 'Agents',
          category: 'started',
          color: '#0ea5e9',
          agentPickup: true
        }),
        yield* call(setup, 'PATCH', '/teams/team-1/states/s3', { name: 'Next' }),
        yield* call(setup, 'PATCH', '/teams/team-1/states/s4', { agentPickup: false }),
        yield* call(setup, 'PUT', '/teams/team-1/states/order', { category: 'started', stateIds: ['s5', 's4'] }),
        yield* call(setup, 'DELETE', '/teams/team-1/states/s5?replacementStateId=s4'),
        yield* call(setup, 'PUT', '/teams/team-1/default-state', { stateId: 's3' }),
        yield* call(setup, 'PUT', '/teams/team-1/milestone-mapping', { started: 's4', failed: 's3' }),
        yield* call(setup, 'PUT', '/teams/team-1/triage', { enabled: false })
      ]

      const ref = { teamId: 'team-1', workspaceId: 'ws_1', actor: { type: 'human', id: 'user_1' } }

      expect(responses).toEqual(Array.from({ length: 9 }, () => ({ status: 200, json: platformDetail })))
      expect(changes).toEqual([
        { ...ref, name: 'Blocked', category: 'started', color: '#ef4444' },
        { ...ref, name: 'Agents', category: 'started', color: '#0ea5e9', agentPickup: true },
        { ...ref, stateId: 's3', name: 'Next' },
        { ...ref, stateId: 's4', agentPickup: false },
        { ...ref, category: 'started', stateIds: ['s5', 's4'] },
        { ...ref, stateId: 's5', replacementStateId: 's4' },
        { ...ref, stateId: 's3' },
        { ...ref, milestoneMapping: { started: 's4', failed: 's3' } },
        { ...ref, enabled: false }
      ])
    })
  )

  it.effect('maps refused workflow changes to 422, and a missing Team to 404', () =>
    Effect.gen(function* () {
      const setup = testApp({
        commands: {
          deleteState: () =>
            Effect.fail(new WorkflowChangeRefused({ reason: 'The duplicate state cannot be deleted' })),
          setDefaultState: input => Effect.fail(new StateNotInTeam({ stateId: input.stateId, teamId: input.teamId })),
          addState: input => Effect.fail(new TeamNotFound({ teamId: input.teamId }))
        }
      })

      const refused = yield* call(setup, 'DELETE', '/teams/team-1/states/s8?replacementStateId=s7')
      const stranger = yield* call(setup, 'PUT', '/teams/team-1/default-state', { stateId: 'elsewhere' })

      const missing = yield* call(setup, 'POST', '/teams/team-9/states', {
        name: 'X',
        category: 'started',
        color: '#000'
      })

      const unnamed = yield* call(setup, 'DELETE', '/teams/team-1/states/s3')
      const unflagged = yield* call(setup, 'PATCH', '/teams/team-1/states/s3', { agentPickup: 'yes' })

      expect([refused, stranger, missing, unnamed, unflagged].map(response => response.status)).toEqual([
        422, 422, 404, 422, 422
      ])
      expect(refused.json).toHaveProperty(['error', '_tag'], 'WorkflowChangeRefused')
      expect(refused.json).toHaveProperty(['error', 'message'], 'The duplicate state cannot be deleted')
      expect(stranger.json).toHaveProperty(['error', '_tag'], 'StateNotInTeam')
    })
  )

  it.effect('sets who takes triage duty', () =>
    Effect.gen(function* () {
      const received: unknown[] = []

      const setup = testApp({
        commands: {
          setTriageResponsibility: input =>
            Effect.sync(() => {
              received.push(input)

              // SAFETY: test double; the route answers with the Team as read again, not this value.
              return {} as never
            })
        }
      })

      expect(yield* call(setup, 'PUT', '/teams/team-1/triage/rotation', { memberIds: ['ada', 'bob'] })).toEqual({
        status: 200,
        json: platformDetail
      })
      expect(received).toEqual([
        { teamId: 'team-1', workspaceId: 'ws_1', actor: { type: 'human', id: 'user_1' }, memberIds: ['ada', 'bob'] }
      ])
    })
  )

  it.effect('lists, creates, edits, enables, reorders and deletes a Team’s Triage Rules', () =>
    Effect.gen(function* () {
      const received: unknown[] = []

      const record =
        <A>(name: string, value: A) =>
        <I>(input: I) =>
          Effect.sync(() => {
            received.push([name, input])

            return value
          })

      const setup = testApp({
        rules: {
          create: record('create', securityRule),
          update: record('update', securityRule),
          setEnabled: record('setEnabled', securityRule),
          reorder: record('reorder', { items: [securityRule] }),
          delete: record('delete', undefined)
        }
      })

      const { id: _, teamId: __, position: ___, ...draft } = securityRule
      const ref = { workspaceId: 'ws_1', teamId: 'team-1', actor: { type: 'human', id: 'user_1' } }

      expect(yield* call(setup, 'GET', '/teams/team-1/triage/rules')).toEqual({
        status: 200,
        json: { items: [securityRule] }
      })
      expect((yield* call(setup, 'POST', '/teams/team-1/triage/rules', draft)).json).toEqual(securityRule)
      expect((yield* call(setup, 'PATCH', '/teams/team-1/triage/rules/rule-1', draft)).status).toBe(200)
      expect((yield* call(setup, 'PUT', '/teams/team-1/triage/rules/rule-1/enabled', { enabled: false })).status).toBe(
        200
      )
      expect((yield* call(setup, 'PUT', '/teams/team-1/triage/rules/order', { ruleIds: ['rule-1'] })).status).toBe(200)
      expect(yield* call(setup, 'DELETE', '/teams/team-1/triage/rules/rule-1')).toEqual({
        status: 200,
        json: { items: [securityRule] }
      })
      expect(received).toEqual([
        ['create', { ...ref, rule: draft }],
        ['update', { ...ref, ruleId: 'rule-1', rule: draft }],
        ['setEnabled', { ...ref, ruleId: 'rule-1', enabled: false }],
        ['reorder', { ...ref, ruleIds: ['rule-1'] }],
        ['delete', { ...ref, ruleId: 'rule-1' }]
      ])
    })
  )

  it.effect('refuses rule JSON that does not decode, and answers the rules’ own refusals', () =>
    Effect.gen(function* () {
      const setup = testApp({
        rules: {
          create: () => Effect.fail(new TriageRuleInvalid({ reason: 'A rule hands Tasks to another Team' })),
          delete: input => Effect.fail(new TriageRuleNotFound(input))
        }
      })

      const { id: _, teamId: __, position: ___, ...draft } = securityRule

      const unknownField = yield* call(setup, 'POST', '/teams/team-1/triage/rules', {
        ...draft,
        conditions: [{ field: 'colour', negate: false }]
      })

      expect(unknownField.status).toBe(422)
      expect((yield* call(setup, 'POST', '/teams/team-1/triage/rules', { ...draft, actions: [] })).status).toBe(422)
      expect(yield* call(setup, 'POST', '/teams/team-1/triage/rules', draft)).toMatchObject({
        status: 422,
        json: { error: { message: 'A rule hands Tasks to another Team' } }
      })
      expect((yield* call(setup, 'DELETE', '/teams/team-1/triage/rules/rule-9')).status).toBe(404)
    })
  )
})
