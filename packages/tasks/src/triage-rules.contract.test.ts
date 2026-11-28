import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import {
  InboxQueries,
  LabelCommands,
  TaskCommands,
  TaskQueries,
  TeamCommands,
  TeamQueries,
  TriageRules,
  type TriageRuleView
} from './application'
import { LabelId, TeamKey, UserId, type Actor, type TriageRuleDraft } from './domain'
import { TasksLive } from './infrastructure'

const admin: Actor = { type: 'system', id: 'contract-test' }

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `triage-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

/** A Workspace where Ada, Bob and Cy are in Engineering, Bob alone in Security, and Zed in no Team. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`
    const person = (who: string) => UserId.make(`${workspaceId}-${who}`)
    const ada = person('ada')
    const bob = person('bob')
    const cy = person('cy')
    const zed = person('zed')

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

    for (const user of [ada, bob, cy, zed]) {
      yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
        VALUES (${user}, ${user}, ${`${user}@example.com`}, true, now(), now())`
      yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
        VALUES (${`${user}-member`}, ${workspaceId}, ${user}, 'member', now())`
    }

    const as = (user: UserId): Actor => ({ type: 'human', id: user })
    const teams = yield* TeamCommands
    const eng = yield* teams.createFirstTeam({ workspaceId, name: 'Engineering', member: ada, actor: as(ada) })

    for (const member of [bob, cy])
      yield* teams.addMember({ workspaceId, teamId: eng.id, userId: member, actor: as(ada) })

    const sec = yield* teams.create({
      workspaceId,
      name: 'Security',
      key: TeamKey.make('SEC'),
      creator: bob,
      actor: as(bob)
    })

    const intake = (title: string, from: UserId = zed) =>
      Effect.flatMap(TaskCommands, commands =>
        commands.create({ workspaceId, teamId: eng.id, title, origin: { kind: 'manual' }, actor: as(from) })
      )

    return { workspaceId, ada, bob, cy, zed, as, eng, sec, intake }
  })

const draft = (rule: Partial<TriageRuleDraft> & Pick<TriageRuleDraft, 'actions'>): TriageRuleDraft => ({
  name: 'Route it',
  enabled: true,
  match: 'all',
  conditions: [{ field: 'creatorIsMember', negate: true }],
  ...rule
})

contract('Triage Responsibility and Triage Rules through the application services on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('assigns Triage in turn, one at a time under concurrent intake, and tells each assignee', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob, as, eng, intake } = yield* workspace('Rotation')

        yield* (yield* TeamCommands).setTriageResponsibility({
          workspaceId,
          teamId: eng.id,
          memberIds: [ada, bob],
          actor: as(ada)
        })

        const tasks = yield* Effect.forEach(['One', 'Two', 'Three', 'Four', 'Five'], title => intake(title), {
          concurrency: 'unbounded'
        })

        const inTurn = tasks.toSorted((left, right) => left.number - right.number).map(task => task.assigneeId)
        const queries = yield* TaskQueries

        const [history] = yield* Effect.forEach(tasks.slice(0, 1), task =>
          queries.history({ workspaceId, taskId: task.id })
        )

        const inbox = yield* (yield* InboxQueries).items({ workspaceId, userId: bob, filter: 'inbox' })
        const team = yield* (yield* TeamQueries).get({ workspaceId, teamId: eng.id })

        expect(inTurn).toEqual([ada, bob, ada, bob, ada])
        expect(history?.items.at(-1)).toMatchObject({
          cause: { kind: 'triage_responsibility', teamId: eng.id },
          change: { event: 'TaskAssigned' }
        })
        expect(
          inbox.flatMap(item => item.notifications.filter(notification => notification.kind === 'assigned'))
        ).toHaveLength(2)
        expect(team.triageRotation).toEqual({ memberIds: [ada, bob], next: bob })
      })
    )

    it.effect('drops a member who leaves the Team from the rotation', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob, cy, as, eng, intake } = yield* workspace('Leaving')
        const teams = yield* TeamCommands

        yield* teams.setTriageResponsibility({ workspaceId, teamId: eng.id, memberIds: [cy, ada, bob], actor: as(ada) })
        yield* teams.removeMember({ workspaceId, teamId: eng.id, userId: cy, actor: as(ada) })

        const team = yield* (yield* TeamQueries).get({ workspaceId, teamId: eng.id })
        const task = yield* intake('After Cy left')

        expect(team.triageRotation).toEqual({ memberIds: [ada, bob], next: ada })
        expect(task.assigneeId).toBe(ada)
      })
    )

    it.effect('labels and assigns a Task by a rule before the rotation would, recording the rule', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob, cy, as, eng, intake } = yield* workspace('Labelling')
        const label = yield* (yield* LabelCommands).create({ actor: admin, workspaceId, name: 'Outside' })

        yield* (yield* TeamCommands).setTriageResponsibility({
          workspaceId,
          teamId: eng.id,
          memberIds: [ada],
          actor: as(ada)
        })

        const rule = yield* (yield* TriageRules).create({
          actor: admin,
          workspaceId,
          teamId: eng.id,
          rule: draft({
            name: 'Outside work',
            actions: [
              { kind: 'addLabels', labelIds: [label.id] },
              { kind: 'assign', assigneeId: cy }
            ]
          })
        })

        const task = yield* intake('Please help')
        const member = yield* intake('From inside', bob)
        const history = yield* (yield* TaskQueries).history({ workspaceId, taskId: task.id })
        const cause = { kind: 'triage_rule', ruleId: rule.id, ruleName: 'Outside work' }

        expect([task.labelIds, task.assigneeId, task.stateCategory]).toEqual([[label.id], cy, 'triage'])
        expect(history.items.slice(1).map(entry => [entry.change.event, entry.cause])).toEqual([
          ['TaskLabelsChanged', cause],
          ['TaskAssigned', cause],
          ['TriageRuleApplied', cause]
        ])
        expect(history.items.at(-1)?.change).toMatchObject({ ruleId: rule.id, actions: rule.actions })
        expect([member.labelIds, member.stateCategory]).toEqual([[], 'backlog'])
      })
    )

    it.effect('hands a Task to another Team’s Triage, where that Team’s rotation takes it', () =>
      Effect.gen(function* () {
        const { workspaceId, bob, as, eng, sec, intake } = yield* workspace('Handing')

        yield* (yield* TeamCommands).setTriageResponsibility({
          workspaceId,
          teamId: sec.id,
          memberIds: [bob],
          actor: as(bob)
        })
        yield* (yield* TriageRules).create({
          actor: admin,
          workspaceId,
          teamId: eng.id,
          rule: draft({
            conditions: [{ field: 'text', text: 'security', negate: false }],
            actions: [{ kind: 'setTeam', teamId: sec.id }]
          })
        })

        const task = yield* intake('A Security hole')
        const other = yield* intake('A typo')
        const triage = yield* (yield* TaskQueries).triage({ workspaceId, teamId: sec.id, person: bob })

        expect(task).toMatchObject({ teamId: sec.id, key: 'SEC-1', stateCategory: 'triage', assigneeId: bob })
        expect(other.teamId).toBe(eng.id)
        expect(triage.items.map(item => [item.key, item.appliedRules])).toEqual([['SEC-1', ['Route it']]])
        expect(triage.onDuty).toEqual([{ teamId: sec.id, userId: bob }])
      })
    )

    it.effect('runs the rules and the rotation on a Task moved back into Triage', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob, as, eng, intake } = yield* workspace('Returning')
        const label = yield* (yield* LabelCommands).create({ actor: admin, workspaceId, name: 'Returned' })
        const triage = eng.states.find(state => state.category === 'triage')

        if (triage === undefined) return yield* Effect.die('no Triage')

        yield* (yield* TeamCommands).setTriageResponsibility({
          workspaceId,
          teamId: eng.id,
          memberIds: [bob],
          actor: as(ada)
        })
        yield* (yield* TriageRules).create({
          actor: admin,
          workspaceId,
          teamId: eng.id,
          rule: draft({
            conditions: [{ field: 'text', text: 'flaky', negate: false }],
            actions: [{ kind: 'addLabels', labelIds: [label.id] }]
          })
        })

        const task = yield* intake('A flaky test', ada)

        const returned = yield* (yield* TaskCommands).changeState({
          workspaceId,
          taskId: task.id,
          stateId: triage.id,
          actor: as(ada)
        })

        expect(task.stateCategory).toBe('backlog')
        expect([returned.stateCategory, returned.labelIds, returned.assigneeId]).toEqual(['triage', [label.id], bob])
      })
    )

    it.effect('refuses a rule that is not valid, or acts on something the Team cannot use', () =>
      Effect.gen(function* () {
        const { workspaceId, eng } = yield* workspace('Invalid')
        const rules = yield* TriageRules
        const triage = eng.states.find(state => state.category === 'triage')

        const refused = (rule: TriageRuleDraft) =>
          Effect.map(
            Effect.flip(rules.create({ actor: admin, workspaceId, teamId: eng.id, rule })),
            error => error._tag
          )

        expect(
          yield* Effect.all([
            refused(draft({ name: '', actions: [{ kind: 'setPriority', priority: 'high' }] })),
            refused(
              draft({
                // SAFETY: deliberately not a condition, to check the rule is refused.
                conditions: [{ field: 'colour', negate: false }] as never,
                actions: [{ kind: 'setPriority', priority: 'high' }]
              })
            ),
            refused(draft({ actions: [] })),
            ...(triage === undefined ? [] : [refused(draft({ actions: [{ kind: 'accept', stateId: triage.id }] }))]),
            refused(draft({ actions: [{ kind: 'setTeam', teamId: eng.id }] })),
            refused(draft({ actions: [{ kind: 'assign', assigneeId: UserId.make('stranger') }] })),
            refused(draft({ actions: [{ kind: 'addLabels', labelIds: [LabelId.make('nowhere')] }] }))
          ])
        ).toEqual([
          'TriageRuleInvalid',
          'TriageRuleInvalid',
          'TriageRuleInvalid',
          'TriageRuleInvalid',
          'TriageRuleInvalid',
          'TriageRuleInvalid',
          'TriageRuleInvalid'
        ])
        expect((yield* rules.list({ workspaceId, teamId: eng.id })).items).toEqual<TriageRuleView[]>([])
      })
    )

    it.effect('reorders, disables, edits and deletes a Team’s rules', () =>
      Effect.gen(function* () {
        const { workspaceId, eng } = yield* workspace('Editing')
        const rules = yield* TriageRules

        const make = (name: string) =>
          rules.create({
            actor: admin,
            workspaceId,
            teamId: eng.id,
            rule: draft({ name, actions: [{ kind: 'setPriority', priority: 'low' }] })
          })

        const first = yield* make('First')

        const second = yield* make('Second')

        const ref = { workspaceId, teamId: eng.id }

        yield* rules.reorder({ actor: admin, ...ref, ruleIds: [second.id, first.id] })
        yield* rules.setEnabled({ actor: admin, ...ref, ruleId: second.id, enabled: false })
        yield* rules.update({
          actor: admin,
          ...ref,
          ruleId: first.id,
          rule: draft({ name: 'Renamed', actions: first.actions })
        })
        yield* rules.delete({ actor: admin, ...ref, ruleId: second.id })

        expect((yield* rules.list(ref)).items.map(rule => [rule.name, rule.position, rule.enabled])).toEqual([
          ['Renamed', 1, true]
        ])
        expect(yield* Effect.flip(rules.reorder({ actor: admin, ...ref, ruleIds: [] }))).toMatchObject({
          _tag: 'TriageRuleInvalid'
        })
      })
    )
  })
})
