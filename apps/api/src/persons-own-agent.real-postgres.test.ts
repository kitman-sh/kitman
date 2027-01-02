import { afterAll, describe, expect, it } from '@effect/vitest'
import { deployedLoop } from '@kitman/application/deployed-loop'
import { newTestKey } from '@kitman/application/secret-keyring-fixture'
import { createId, mintStepCredential } from '@kitman/core'
import { ConverseCredentialHeader } from '@kitman/core/converse-credential'
import { encodeConversationGrant } from '@kitman/core/conversation'
import { digestSha256 } from '@kitman/core/crypto'
import { agentSessionHeader } from '@kitman/core/persons-decision'
import type { JsonObject } from '@kitman/core/runtime-type'
import { currentDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  auditEvents,
  changeRequests,
  members,
  missions,
  questions,
  missionMembers,
  repoBindings,
  runConversations,
  runners,
  runs,
  taskTeams,
  teamMembers,
  teams,
  visionMeasures,
  visionMembers,
  visions
} from '@kitman/db'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { RunnerHeaders, RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import { and, eq, ne } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { agentCredential } from './agent-credential.test-support'
import { StepCredentialHeader } from './routes/step-attempts'
import { ProposalService } from './services/proposal.service'
import { stepCredentialSecret } from './services/runner.service'
import { jsonOf, signedInApp } from './signed-in.test-support'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const app = signedInApp({
  GITLAB_CLIENT_ID: 'gitlab-client',
  GITLAB_CLIENT_SECRET: 'gitlab-secret',
  GITHUB_APP_SLUG: 'kitman',
  GITHUB_APP_ID: '1',
  GITHUB_APP_PRIVATE_KEY: 'github-key',
  GITHUB_APP_CLIENT_ID: 'github-client',
  GITHUB_APP_CLIENT_SECRET: 'github-secret',
  GITHUB_APP_WEBHOOK_SECRET: 'github-webhook',
  KITMAN_SECRET_KEYRING: newTestKey
})

const personsWords = 'Yes, accept it for me'

afterAll(app.dispose)

const Identified = Schema.Struct({ id: Schema.String })

const seed = (visibility: 'workspace' | 'private' = 'workspace') =>
  Effect.gen(function* () {
    const owner = yield* app.person(`owner-${createId()}`)
    const member = yield* app.person(`member-${createId()}`)
    const workspaceId = yield* app.workspace({ owner, admin: undefined, member })
    const teamId = createId()
    const visionId = createId()
    const missionId = createId()
    const measureId = createId()
    const repoBindingId = createId()
    const now = yield* currentDate

    yield* app.db(db =>
      Effect.gen(function* () {
        yield* db
          .insert(teams)
          .values({ id: teamId, organizationId: workspaceId, name: 'Platform', createdAt: now, updatedAt: now })
        yield* db.insert(taskTeams).values({ teamId, workspaceId, key: 'PLA', defaultStateId: createId() })
        yield* db.insert(teamMembers).values({ id: createId(), teamId, userId: owner.id, createdAt: now })
        yield* db
          .insert(visions)
          .values({ id: visionId, workspaceId, name: 'Growth', ownerId: owner.id, status: 'active', visibility })

        if (visibility === 'private') yield* db.insert(visionMembers).values({ visionId, userId: owner.id })
        yield* db
          .insert(missions)
          .values({ id: missionId, workspaceId, name: 'Standalone', leadId: owner.id, status: 'active' })
        yield* db.insert(repoBindings).values({
          id: repoBindingId,
          workspaceId,
          provider: 'github',
          host: 'github.com',
          owner: 'acme',
          name: 'web',
          defaultTargetBranch: 'main',
          credentialRefsJson: [{ kind: 'none' }]
        })
        yield* db.insert(visionMeasures).values({
          id: measureId,
          visionId,
          name: 'Open bugs',
          unit: 'bugs',
          direction: 'down',
          target: 3,
          source: 'recorded'
        })
      })
    )
    yield* app.inApp(
      deployedLoop({
        workspaceId,
        digest: digestSha256(`${workspaceId}:pm`, 'hex'),
        loopSlug: 'pm',
        manifest: {
          id: 'pm',
          capabilities: ['call'],
          checkout: 'none',
          input: { type: 'object', properties: { visionId: { type: 'string' }, missionId: { type: 'string' } } }
        },
        bundle: 'pm'
      })
    )

    const own = yield* agentCredential(app.db, { userId: owner.id, name: 'Claude Code' })

    return { owner, member, workspaceId, teamId, visionId, missionId, measureId, repoBindingId, own }
  })

type Seeded = Effect.Success<ReturnType<typeof seed>>

/** An open mission Proposal for the Vision and the revision to review. */
const proposed = ({ owner, visionId, teamId, measureId }: Seeded) =>
  Effect.gen(function* () {
    const response = yield* app.call('POST', `/v1/visions/${visionId}/mission-proposals`, {
      cookie: owner.cookie,
      body: {
        name: 'Faster triage',
        promise: 'Every new bug is triaged within a day.',
        scope: { in: ['Triage rules'], out: [] },
        rationale: 'Open bugs falls when triage is quick.',
        measureIds: [measureId],
        rank: 1,
        teamId
      }
    })

    expect(response.status).toBe(200)

    const { id } = yield* jsonOf(Identified, response)

    const { revisions } = yield* jsonOf(
      Schema.Struct({ revisions: Schema.Array(Identified) }),
      yield* app.call('GET', `/v1/proposals/${id}`, { cookie: owner.cookie })
    )

    return { proposalId: id, revisionId: revisions[0]?.id ?? '' }
  })

type Decision = { readonly name: string; readonly method: string; readonly path: string; readonly body?: JsonObject }

const pmDecisions = ({ workspaceId, visionId, missionId }: Seeded): readonly Decision[] => {
  const workspace = `/v1/workspaces/${workspaceId}`

  return [
    { name: "turning a Vision's PM on", method: 'POST', path: `${workspace}/visions/${visionId}/pm`, body: {} },
    { name: "asking a Vision's PM to shape", method: 'POST', path: `${workspace}/visions/${visionId}/pm/shape` },
    { name: "turning a Vision's PM off", method: 'DELETE', path: `${workspace}/visions/${visionId}/pm` },
    { name: "turning a Mission's PM on", method: 'POST', path: `${workspace}/missions/${missionId}/pm`, body: {} },
    { name: "turning a Mission's PM off", method: 'DELETE', path: `${workspace}/missions/${missionId}/pm` }
  ]
}

const measureDecisions = ({ workspaceId, visionId, measureId }: Seeded): readonly Decision[] => {
  const measures = `/v1/workspaces/${workspaceId}/visions/${visionId}/measures`

  return [
    {
      name: 'adding a measure',
      method: 'POST',
      path: measures,
      body: { name: 'Signups', unit: 'people', direction: 'up', target: 100 }
    },
    { name: 'changing a measure', method: 'PATCH', path: `${measures}/${measureId}`, body: { target: 1 } },
    { name: 'removing a measure', method: 'DELETE', path: `${measures}/${measureId}` }
  ]
}

const surfaceOfferDecisions = ({ workspaceId, repoBindingId }: Seeded): readonly Decision[] => {
  const offer = `/v1/workspaces/${workspaceId}/repo-bindings/${repoBindingId}/surface-offer`

  return [
    { name: 'declining a Surface', method: 'POST', path: `${offer}/decline` },
    { name: 'having a Surface offered again', method: 'POST', path: `${offer}/reoffer` }
  ]
}

const proposalDecisions = ({ proposalId, revisionId }: Effect.Success<ReturnType<typeof proposed>>) =>
  (['approve', 'apply', 'reject'] as const).map((action): Decision => ({
    name: `${action} of a mission Proposal`,
    method: 'POST',
    path: `/v1/proposals/${proposalId}/${action}`,
    body: { revisionId }
  }))

const everyDecision = (seeded: Seeded) =>
  Effect.map(proposed(seeded), proposal => [
    ...proposalDecisions(proposal),
    ...pmDecisions(seeded),
    ...measureDecisions(seeded),
    ...surfaceOfferDecisions(seeded)
  ])

type Caller = { readonly bearer?: string; readonly headers?: Record<string, string>; readonly cookie?: string }

/** The decision made by `caller`, with these words when given; its status and what Kitman answered. */
const decide = (decision: Decision, caller: Caller, words?: string) =>
  Effect.gen(function* () {
    const body = words === undefined ? decision.body : { ...decision.body, personsWords: words }

    const response = yield* app.call(decision.method, decision.path, {
      ...caller,
      ...(body === undefined ? undefined : { body })
    })

    const text = yield* Effect.promise(() => response.text())

    return { name: decision.name, status: response.status, text: text.replace(/"requestId":"[^"]*",?/u, '') }
  })

const made = (decision: Decision, caller: Caller, words?: string) =>
  Effect.map(decide(decision, caller, words), answered =>
    expect(answered).toMatchObject({ name: decision.name, status: 200 })
  )

const ownAgent = (seeded: Pick<Seeded, 'own'>, sessionId = 'session-1') =>
  Effect.map(seeded.own.bearer, bearer => ({ bearer, headers: { [agentSessionHeader]: sessionId } }))

/** What the audit log holds of the Workspace, but for the Proposals the test itself made. */
const auditOf = (workspaceId: string) =>
  app.db(db =>
    db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.workspaceId, workspaceId), ne(auditEvents.action, 'proposal_proposed')))
  )

const Listed = Schema.Struct({
  items: Schema.Array(Schema.Struct({ action: Schema.String, metadata: Schema.Record(Schema.String, Schema.Unknown) }))
})

const listed = (workspaceId: string, cookie: string, query = '?mine=true') =>
  app.call('GET', `/v1/workspaces/${workspaceId}/audit-events${query}`, { cookie })

const run = ({ workspaceId, teamId, owner }: Seeded, loopId: string) =>
  Effect.gen(function* () {
    const id = createId()

    yield* app.db(db =>
      db.insert(runs).values({
        id,
        workspaceId,
        teamId,
        loopId,
        status: 'running',
        triggerJson: {
          event: 'manual',
          eventId: createId(),
          occurredAt: toIso(wallClockMillis()),
          metadata: { requestedByUserId: owner.id }
        },
        // SAFETY: nothing here reads the Run's state.
        stateJson: { stepStates: [], resultMetadata: {} } as never,
        resourceVersion: 1,
        claimable: false
      })
    )

    return id
  })

/** What a Loop's own calls hold: the credential of the Runner its person keeps. */
const personalRunner = ({ owner, workspaceId }: Seeded) =>
  Effect.gen(function* () {
    const runner = yield* agentCredential(app.db, { userId: owner.id, name: 'Runner', workspaceId })
    const now = yield* currentDate

    yield* app.db(db =>
      db.insert(runners).values({
        id: createId(),
        workspaceId,
        agentIdentityId: runner.agentId,
        scopeKind: 'personal',
        ownerUserId: owner.id,
        teamAccessMode: 'all',
        name: 'Laptop',
        capabilitiesJson: {
          harnesses: [],
          configWriters: [],
          sandboxBackends: ['host'],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: [],
          resourceLimits: { ioConcurrency: 1, computeConcurrency: 1, maxRunSeconds: 3_600 }
        },
        credentialProvisionedAt: now
      })
    )

    return {
      caller: Effect.map(runner.bearer, (bearer): Caller => ({
        bearer,
        headers: { [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion) }
      }))
    }
  })

const stepCredentialOf = (stepAttemptId: string) =>
  Effect.map(app.inApp(stepCredentialSecret), secret => ({
    [StepCredentialHeader]: mintStepCredential(secret, { stepAttemptId, leaseId: createId(), fencingToken: '1' })
  }))

/** A talk-to-pm conversation about the Vision, holding the one grant of these its Loop gives. */
const talkToPm = (seeded: Seeded) =>
  Effect.gen(function* () {
    const runId = yield* run(seeded, 'talk-to-pm')

    yield* app.db(db =>
      db.insert(runConversations).values({
        runId,
        deferredName: 'converse/talk',
        step: 'talk',
        role: 'pm',
        agentId: 'pm-agent',
        prompt: 'Shape the next Mission with me.',
        outputSchemaJson: { type: 'object', properties: {}, additionalProperties: false },
        grants: [encodeConversationGrant({ operation: 'visions.pm.shape', subject: { vision: seeded.visionId } })]
      })
    )

    const claimed = yield* jsonOf(
      Schema.Struct({ credential: Schema.String }),
      yield* app.call('POST', `/v1/runs/${runId}/conversation/claim`, {
        cookie: seeded.owner.cookie,
        body: { step: 'talk' }
      })
    )

    return { headers: { [ConverseCredentialHeader]: claimed.credential } }
  })

contract("A person's own agent carries out what the person decided", () => {
  it.live(
    'accepts a mission Proposal, which creates its Mission led by the person, and rejects another',
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed()
        const [approve, apply] = proposalDecisions(yield* proposed(seeded))
        const rejected = yield* proposed(seeded)
        const reject = proposalDecisions(rejected)[2]

        for (const decision of [approve, apply, reject])
          if (decision !== undefined) yield* made(decision, yield* ownAgent(seeded), personsWords)

        const created = yield* app.db(db =>
          db
            .select({ name: missions.name, leadId: missions.leadId })
            .from(missions)
            .where(eq(missions.visionId, seeded.visionId))
        )

        expect(created).toEqual([{ name: 'Faster triage', leadId: seeded.owner.id }])

        const { proposal } = yield* jsonOf(
          Schema.Struct({ proposal: Schema.Struct({ status: Schema.String }) }),
          yield* app.call('GET', `/v1/proposals/${rejected.proposalId}`, { cookie: seeded.owner.cookie })
        )

        expect(proposal.status).toBe('rejected')
      }),
    60_000
  )

  it.live(
    'turns a PM on and off, asks it to shape, and adds, changes and removes a measure',
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed()

        for (const decision of [...pmDecisions(seeded), ...measureDecisions(seeded)])
          yield* made(decision, yield* ownAgent(seeded), personsWords)

        const kept = yield* app.db(db =>
          db
            .select({ name: visionMeasures.name })
            .from(visionMeasures)
            .where(eq(visionMeasures.visionId, seeded.visionId))
        )

        expect(kept).toEqual([{ name: 'Signups' }])
      }),
    60_000
  )

  it.live(
    'is refused without the words, and told what to send',
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed()

        for (const decision of yield* everyDecision(seeded))
          for (const words of [undefined, '  ']) {
            const refused = yield* decide(decision, yield* ownAgent(seeded), words)

            expect(refused).toMatchObject({ name: decision.name, status: 403 })
            expect(refused.text).toContain('persons_words_missing')
            expect(refused.text).toContain('`personsWords`')
            expect(refused.text).toContain('ask them first')
          }

        expect(yield* auditOf(seeded.workspaceId)).toEqual([])
      }),
    60_000
  )

  it.live(
    'is refused words that hold a credential, which Kitman does not keep',
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed()
        const [turnOn] = pmDecisions(seeded)

        if (turnOn === undefined) return yield* Effect.die('No decision')

        const refused = yield* decide(turnOn, yield* ownAgent(seeded), `Turn it on with ghp_${'a1B2c3D4e5'.repeat(4)}`)

        expect(refused.status).toBe(400)
        expect(refused.text).toContain('personsWords')
        expect(yield* auditOf(seeded.workspaceId)).toEqual([])
      }),
    60_000
  )

  it.live(
    'is refused what the person could not decide themselves',
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed()

        const membersOwn = yield* agentCredential(app.db, {
          userId: seeded.member.id,
          name: 'Codex'
        })

        for (const decision of yield* everyDecision(seeded)) {
          const themselves = yield* decide(decision, { cookie: seeded.member.cookie })
          const throughAgent = yield* decide(decision, yield* ownAgent({ own: membersOwn }), personsWords)

          expect(themselves.status).toBeGreaterThanOrEqual(400)
          expect(throughAgent).toEqual(themselves)
        }

        expect(yield* auditOf(seeded.workspaceId)).toEqual([])
      }),
    60_000
  )

  it.live(
    "leaves a person's own decisions as they were, with no words to send",
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed()

        for (const decision of [...pmDecisions(seeded), ...measureDecisions(seeded)])
          yield* made(decision, { cookie: seeded.owner.cookie })

        const actors = (yield* auditOf(seeded.workspaceId)).map(event => event.actorType)

        expect(new Set(actors)).toEqual(new Set(['human']))
      }),
    60_000
  )
})

contract('Every other agent is refused, with the words', () => {
  it.live.each(['build', 'pm'])(
    'one in a Step of a %s Run, whatever credential it adds to its own',
    loopId =>
      Effect.gen(function* () {
        const seeded = yield* seed()

        const runners = yield* agentCredential(app.db, {
          userId: seeded.owner.id,
          name: 'Runner',
          workspaceId: seeded.workspaceId
        })

        const headers = yield* stepCredentialOf(`${yield* run(seeded, loopId)}-step`)

        for (const decision of yield* everyDecision(seeded)) {
          expect(yield* decide(decision, { headers }, personsWords)).toMatchObject({ status: 401 })

          for (const credential of [runners, seeded.own]) {
            const refused = yield* decide(decision, { headers, bearer: yield* credential.bearer }, personsWords)

            expect([400, 403]).toContain(refused.status)
            expect(refused.text).not.toContain('persons_words_missing')
          }
        }

        expect(yield* auditOf(seeded.workspaceId)).toEqual([])
      }),
    60_000
  )

  it.live(
    'an autonomous AgentIdentity, even one of the person',
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed()

        const autonomous = yield* agentCredential(app.db, {
          userId: seeded.owner.id,
          name: 'Autonomous',
          workspaceId: seeded.workspaceId
        })

        for (const decision of yield* everyDecision(seeded)) {
          const refused = yield* decide(decision, { bearer: yield* autonomous.bearer }, personsWords)

          expect([400, 403]).toContain(refused.status)
        }

        expect(yield* auditOf(seeded.workspaceId)).toEqual([])
      }),
    60_000
  )

  it.live(
    "a Loop, on its person's own Runner or in Kitman",
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed()
        const runner = yield* personalRunner(seeded)

        for (const decision of yield* everyDecision(seeded)) {
          const refused = yield* decide(decision, yield* runner.caller, personsWords)

          expect([400, 403]).toContain(refused.status)
          expect(refused.text).not.toContain('persons_words_missing')
        }

        const { proposalId, revisionId } = yield* proposed(seeded)

        const loop = {
          actorType: 'delegated_agent',
          actorId: `run:${createId()}`,
          delegatedByUserId: seeded.owner.id,
          toolName: 'loop'
        } as const

        for (const action of ['approve', 'apply', 'reject'] as const) {
          const refused = yield* app.inApp(
            Effect.flatMap(ProposalService, proposals =>
              Effect.flip(
                Effect.asVoid<unknown, Error, never>(proposals[action](loop, proposalId, { revisionId, personsWords }))
              )
            )
          )

          expect(refused.message).toBe('Only a person decides or applies a mission Proposal.')
        }

        expect(yield* auditOf(seeded.workspaceId)).toEqual([])
      }),
    60_000
  )

  it.live(
    "a talk-to-pm conversation, but for asking its own Vision's PM to shape, which its Step grants",
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed()
        const [turnOn, askToPropose] = pmDecisions(seeded)
        const conversation = yield* talkToPm(seeded)

        if (turnOn === undefined || askToPropose === undefined) return yield* Effect.die('No decision')

        for (const decision of (yield* everyDecision(seeded)).filter(({ name }) => name !== askToPropose.name)) {
          const refused = yield* decide(decision, conversation, personsWords)

          expect(refused).toMatchObject({ status: 403 })
          expect(refused.text).toContain('NotGranted')
        }

        const otherVision = { ...askToPropose, path: askToPropose.path.replace(seeded.visionId, createId()) }

        expect((yield* decide(otherVision, conversation, personsWords)).text).toContain('NotGranted')

        yield* made(turnOn, { cookie: seeded.owner.cookie })
        yield* made(askToPropose, conversation)
      }),
    60_000
  )
})

contract('A decision made through an agent is recorded and shown as that', () => {
  it.live(
    'with the person, the agent, its session and the words, where the person sees their decisions',
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed()
        const [approve, apply] = proposalDecisions(yield* proposed(seeded))

        if (approve === undefined || apply === undefined) return yield* Effect.die('No decision')

        const decisions = [
          approve,
          apply,
          ...pmDecisions(seeded),
          ...measureDecisions(seeded),
          ...surfaceOfferDecisions(seeded)
        ]

        for (const decision of decisions) yield* made(decision, yield* ownAgent(seeded, 'session-7'), personsWords)

        const recorded = yield* auditOf(seeded.workspaceId)

        expect(recorded.map(event => event.action).toSorted()).toEqual([
          'mission.pm_turned_off',
          'mission.pm_turned_on',
          'proposal_applied',
          'proposal_approved',
          'surface_offer_declined',
          'surface_offer_reopened',
          'vision.measure_added',
          'vision.measure_removed',
          'vision.measure_updated',
          'vision.pm_turned_off',
          'vision.pm_turned_on',
          'vision.shape_requested'
        ])

        for (const event of recorded)
          expect(event).toMatchObject({
            actorType: 'delegated_agent',
            actorId: seeded.own.agentId,
            delegatedByUserId: seeded.owner.id,
            metadataJson: { agentName: 'Claude Code', agentSession: 'session-7', personsWords }
          })

        const mine = yield* jsonOf(Listed, yield* listed(seeded.workspaceId, seeded.owner.cookie))

        expect(mine.items.filter(event => event.action !== 'proposal_proposed')).toHaveLength(decisions.length)
      }),
    60_000
  )

  it.live(
    "on the page of the PM's Run",
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed()
        const byThemselves = yield* seed()
        const Started = Schema.Struct({ runId: Schema.String })

        const Shown = Schema.Struct({
          header: Schema.Struct({ startedBy: Schema.Record(Schema.String, Schema.String) })
        })

        const turnedOnBy = ({ owner }: Seeded, { path }: Decision, caller: Caller, body: JsonObject) =>
          Effect.gen(function* () {
            const { runId } = yield* jsonOf(Started, yield* app.call('POST', path, { ...caller, body }))

            const { header } = yield* jsonOf(
              Shown,
              yield* app.call('GET', `/v1/runs/${runId}/overview`, { cookie: owner.cookie })
            )

            return header.startedBy
          })

        const turnOns = (of: Seeded) => pmDecisions(of).filter(({ name }) => name.endsWith('PM on'))

        for (const turnOn of turnOns(byThemselves))
          expect(yield* turnedOnBy(byThemselves, turnOn, { cookie: byThemselves.owner.cookie }, {})).not.toHaveProperty(
            'through'
          )

        for (const turnOn of turnOns(seeded))
          expect(yield* turnedOnBy(seeded, turnOn, yield* ownAgent(seeded), { personsWords })).toMatchObject({
            kind: 'person',
            through: 'Claude Code'
          })
      }),
    60_000
  )

  it.live(
    "to a member who is no admin too, but only their own, and nobody a private Vision they can't see",
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed('private')
        const [turnOn] = pmDecisions(seeded)

        if (turnOn === undefined) return yield* Effect.die('No decision')

        yield* made(turnOn, yield* ownAgent(seeded), personsWords)

        const own = yield* jsonOf(Listed, yield* listed(seeded.workspaceId, seeded.owner.cookie))
        const membersOwn = yield* listed(seeded.workspaceId, seeded.member.cookie)

        expect(own.items).toMatchObject([{ action: 'vision.pm_turned_on', metadata: { title: 'Growth' } }])
        expect(membersOwn.status).toBe(200)
        expect((yield* jsonOf(Listed, membersOwn)).items).toEqual([])
        expect((yield* listed(seeded.workspaceId, seeded.member.cookie, '')).status).toBe(403)

        yield* app.db(db => db.update(members).set({ role: 'admin' }).where(eq(members.userId, seeded.member.id)))

        const admins = yield* jsonOf(Listed, yield* listed(seeded.workspaceId, seeded.member.cookie, ''))

        expect(admins.items.filter(event => event.action === 'vision.pm_turned_on')).toEqual([])
      }),
    60_000
  )
})

contract('What a person decided through their agent stays theirs to list', () => {
  it.live(
    'once the private Vision or Mission is deleted, and no longer an admin who could not see it',
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed('private')
        const { workspaceId, visionId, missionId, owner, member } = seeded

        yield* app.db(db => db.update(missions).set({ visibility: 'private' }).where(eq(missions.id, missionId)))
        yield* app.db(db => db.insert(missionMembers).values({ missionId, userId: owner.id }))
        yield* app.db(db => db.update(members).set({ role: 'admin' }).where(eq(members.userId, member.id)))

        const [, , reject] = proposalDecisions(yield* proposed(seeded))

        if (reject === undefined) return yield* Effect.die('No decision')

        const decisions = [reject, ...pmDecisions(seeded), ...measureDecisions(seeded)]

        for (const decision of decisions) yield* made(decision, yield* ownAgent(seeded), personsWords)

        const withWords = (cookie: string) =>
          Effect.gen(function* () {
            const { items } = yield* jsonOf(Listed, yield* listed(workspaceId, cookie, ''))

            return items.filter(event => 'personsWords' in event.metadata)
          })

        expect(yield* withWords(member.cookie)).toEqual([])

        yield* app.db(db => db.delete(visions).where(eq(visions.id, visionId)))
        yield* app.db(db => db.delete(missions).where(eq(missions.id, missionId)))

        expect(yield* withWords(member.cookie)).toEqual([])
        expect(yield* withWords(owner.cookie)).toHaveLength(decisions.length)
      }),
    60_000
  )

  it.live(
    'and not to an autonomous agent on their own Runner, a Step or a conversation',
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed()
        const path = `/v1/workspaces/${seeded.workspaceId}/audit-events?mine=true`
        const runner = yield* personalRunner(seeded)
        const step = yield* stepCredentialOf(`${yield* run(seeded, 'build')}-step`)

        const others: readonly Caller[] = [
          yield* runner.caller,
          { bearer: yield* seeded.own.bearer, headers: step },
          yield* talkToPm(seeded)
        ]

        for (const caller of others) expect((yield* app.call('GET', path, caller)).status).toBe(403)

        expect((yield* app.call('GET', path, yield* ownAgent(seeded))).status).toBe(200)
      }),
    60_000
  )
})

contract('What only a person does themselves stays refused to their own agent', () => {
  it.live(
    'with the words or without them',
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed()
        const { workspaceId, teamId, owner } = seeded
        const repoBindingId = createId()
        const changeRequestId = createId()
        const questionId = createId()
        const runId = yield* run(seeded, 'build')
        const now = yield* currentDate

        yield* app.db(db =>
          Effect.gen(function* () {
            yield* db.insert(repoBindings).values({
              id: repoBindingId,
              workspaceId,
              teamId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: 'acme',
              name: 'platform',
              defaultTargetBranch: 'main'
            })
            yield* db.insert(changeRequests).values({
              id: changeRequestId,
              workspaceId,
              teamId,
              repoBindingId,
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: 'acme',
              repositoryName: 'platform',
              providerRepositoryId: '1',
              url: 'https://gitlab.com/acme/platform/-/merge_requests/1',
              externalId: '1',
              title: 'Land the fix',
              sourceBranch: 'fix',
              targetBranch: 'main',
              status: 'open',
              lastObservedAt: now,
              createdByActorType: 'agent',
              createdByActorId: 'run:build'
            })
            yield* db.insert(questions).values({
              id: questionId,
              workspaceId,
              teamId,
              runId,
              stepKey: 'approve',
              waitId: questionId,
              prompt: 'May I land it?',
              freeText: true,
              humanOnly: true,
              responderPolicyJson: { eligibleMemberIds: [owner.id], allowWorkspaceAdmins: true }
            })
          })
        )

        const refusals: readonly (Decision & { readonly says: string })[] = [
          {
            name: 'approving a ChangeRequest',
            method: 'POST',
            path: `/v1/change-requests/${changeRequestId}/reviews`,
            body: { outcome: 'approved', headCommitSha: 'a'.repeat(40), summary: 'Reads well' },
            says: 'Only a person can approve a ChangeRequest'
          },
          {
            name: 'answering a humanOnly Question',
            method: 'POST',
            path: `/v1/runs/${runId}/questions/${questionId}/answer`,
            body: { value: 'Yes', idempotencyKey: createId() },
            says: 'Only a person may answer this Question'
          },
          {
            name: "changing a Team's delivery mode",
            method: 'PATCH',
            path: `/v1/teams/${teamId}/delivery-settings`,
            body: { delivery: 'auto', expectedRevision: 1 },
            says: 'Only a person chooses how a Team delivers'
          },
          {
            name: 'entering a repository token',
            method: 'PUT',
            path: `/v1/workspaces/${workspaceId}/repo-bindings/${repoBindingId}/tokens/fetch`,
            body: { token: 'not-a-token' },
            says: 'Only a person, never an agent'
          },
          {
            name: 'removing a repository token',
            method: 'DELETE',
            path: `/v1/workspaces/${workspaceId}/repo-bindings/${repoBindingId}/tokens/fetch`,
            says: 'Only a person, never an agent'
          },
          {
            name: 'pairing a Runner',
            method: 'POST',
            path: `/v1/workspaces/${workspaceId}/pairing-codes`,
            says: 'Only a person can pair a machine'
          },
          {
            name: 'connecting GitLab',
            method: 'POST',
            path: `/v1/workspaces/${workspaceId}/forge-connections/gitlab`,
            says: 'Only a person can connect GitLab'
          },
          {
            name: 'connecting GitHub',
            method: 'POST',
            path: `/v1/workspaces/${workspaceId}/forge-connections/github`,
            says: 'Only a person can connect GitHub'
          },
          {
            name: 'binding the repositories of a connection',
            method: 'POST',
            path: `/v1/workspaces/${workspaceId}/forge-connections/${createId()}/repo-bindings`,
            body: { repositories: ['acme/platform'], teamId },
            says: 'Only a person can bind repositories'
          },
          {
            name: 'deleting the Workspace',
            method: 'DELETE',
            path: `/v1/workspaces/${workspaceId}`,
            body: { confirmation: 'Acme' },
            says: 'Only a person can delete a Workspace'
          }
        ]

        for (const refusal of refusals)
          for (const words of [undefined, personsWords]) {
            const refused = yield* decide(refusal, yield* ownAgent(seeded), words)

            expect([400, 403]).toContain(refused.status)
            expect(refused.text).toContain(refusal.says)
          }
      }),
    60_000
  )

  it.live(
    'and the words change nothing for a release trigger, a Secret or a connection, which their agent may set as before',
    () =>
      Effect.gen(function* () {
        const seeded = yield* seed()
        const { workspaceId, teamId } = seeded

        const settings: readonly (Decision & { readonly status: number })[] = [
          {
            name: "setting a Team's release trigger",
            method: 'PUT',
            path: `/v1/teams/${teamId}/release-trigger`,
            body: { trigger: 'manual' },
            status: 200
          },
          {
            name: "setting the Workspace's release trigger",
            method: 'PUT',
            path: `/v1/workspaces/${workspaceId}/release-trigger`,
            body: { trigger: 'manual' },
            status: 200
          },
          {
            name: 'setting a Secret',
            method: 'PUT',
            path: `/v1/workspaces/${workspaceId}/secrets/GRAFANA_TOKEN`,
            body: { value: 'not-a-secret', teamId },
            status: 200
          },
          {
            name: 'connecting a monitoring tool',
            method: 'PUT',
            path: `/v1/workspaces/${workspaceId}/monitoring-connections/grafana`,
            body: { teamId },
            status: 200
          },
          {
            name: 'deleting a Secret nobody set',
            method: 'DELETE',
            path: `/v1/workspaces/${workspaceId}/secrets/NOBODY_SET`,
            status: 404
          }
        ]

        for (const setting of settings)
          for (const words of [undefined, personsWords])
            expect(yield* decide(setting, yield* ownAgent(seeded), words)).toMatchObject({
              name: setting.name,
              status: setting.status
            })

        expect((yield* auditOf(workspaceId)).filter(event => 'personsWords' in event.metadataJson)).toEqual([])
      }),
    60_000
  )
})
