import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId, LiveEventTypes, transcriptEnd, type AgentEvent, type TranscriptPage } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  teams,
  liveEvents,
  members,
  missionMembers,
  missions,
  notifications,
  organizations,
  questions,
  runMessages,
  runners,
  runs,
  stepAttempts,
  transcriptEntries,
  users,
  workUnits
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { KitStore, KitStoreLive } from './kit.store'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { secretKeyringFrom } from './secret-keyring'
import { newTestKey } from './secret-keyring.fixture'
import { SecretStore, SecretStoreLive } from './secret.store'
import { pruneExpiredTranscripts, TranscriptStore, TranscriptStoreLive } from './transcript.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `transcripts-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const unreadableTeamId = `${id}-unreadable`

const ownerId = `${id}-owner`

const otherId = `${id}-other`

const loopId = `${id}-loop`

const secretValue = `token-${createId()}`

const owner = { actorType: 'human' as const, actorId: ownerId, userId: ownerId, workspaceRole: 'owner' }

const message = (text: string): AgentEvent => ({ kind: 'message', role: 'assistant', text })

contract('Transcripts against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))

  const withSecrets = Layer.merge(
    database,
    SecretStoreLive.pipe(Layer.provide(Layer.merge(database, secretKeyringFrom(Redacted.make(newTestKey)))))
  )

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      withSecrets,
      ProgramRunStoreLive.pipe(Layer.provide(withSecrets)),
      KitStoreLive.pipe(Layer.provide(database)),
      TranscriptStoreLive.pipe(Layer.provide(withSecrets))
    )
  )

  type Services = KitmanDb | SecretStore | ProgramRunStore | KitStore | TranscriptStore

  const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

  const transcripts = <A, E>(use: (store: TranscriptStore['Service']) => Effect.Effect<A, E>) =>
    run(TranscriptStore.use(use))

  const db = <A, E>(use: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => run(KitmanDb.use(use))

  const admit = (requestedByUserId: string) =>
    run(
      ProgramRunStore.use(store =>
        store.admit({
          workspaceId,
          teamId,
          loop: loopId,
          input: {},
          actor: { actorType: 'human', actorId: requestedByUserId },
          requestedByUserId
        })
      )
    )

  /** An agent StepAttempt of `runId`, the Work Unit the Runner sends Transcript entries for. */
  const stepAttempt = (runId: string, attempt = 1, inTeam = teamId) =>
    Effect.gen(function* () {
      const attemptId = createId()
      const now = toDate(wallClockMillis())

      yield* db(db =>
        db.insert(stepAttempts).values({
          id: attemptId,
          workspaceId,
          teamId: inTeam,
          runId,
          stepKey: 'write',
          sequence: 0,
          required: false,
          outputRejections: 0,
          reviewEvidenceJson: [],
          attempt,
          status: 'waiting',
          inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
          executionJson: { agent: { id: 'writer' }, metadata: {} },
          deferredName: `write-${attempt}`,
          checkout: 'none',
          createdAt: now,
          updatedAt: now
        })
      )

      return attemptId
    })

  /** `ownerUserId`'s personal Runner, which leases the StepAttempt. */
  const leasingRunner = (ownerUserId: string, runId: string, stepAttemptId: string) =>
    Effect.gen(function* () {
      const runnerId = `${id}-runner-${createId()}`
      const now = toDate(wallClockMillis())

      yield* db(db =>
        Effect.gen(function* () {
          yield* db.insert(agentHosts).values({ id: `${runnerId}-host`, createdAt: now, updatedAt: now })
          yield* db.insert(agents).values({
            id: `${runnerId}-agent`,
            name: runnerId,
            hostId: `${runnerId}-host`,
            mode: 'autonomous',
            publicKey: '{}',
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(runners).values({
            id: runnerId,
            workspaceId,
            agentIdentityId: `${runnerId}-agent`,
            scopeKind: 'personal',
            ownerUserId,
            teamAccessMode: 'all',
            name: runnerId,
            status: 'active',
            capabilitiesJson: {
              harnesses: [],
              configWriters: [],
              sandboxBackends: [],
              deliveryTools: [],
              bun: { available: true },
              secretProviderTypes: [],
              resourceLimits: {},
              profile: true
            },
            createdAt: now,
            updatedAt: now
          })
          yield* db.insert(workUnits).values({
            id: stepAttemptId,
            workspaceId,
            teamId,
            runId,
            kind: 'agent_step',
            leaseOwnerId: runnerId
          })
        })
      )

      return runnerId
    })

  const sequences = (runId: string, stepAttemptId: string, limit: number) =>
    Effect.gen(function* () {
      const pages: number[][] = []
      let after: number | undefined

      do {
        const page = yield* transcripts(store =>
          store.page({ runId, stepAttemptId, limit, ...(after === undefined ? undefined : { after }) })
        )

        pages.push(page.items.map(entry => entry.sequence))
        after = page.next
      } while (after !== undefined)

      return pages
    })

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const now = toDate(wallClockMillis())

        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
        yield* db.insert(teams).values(
          [teamId, unreadableTeamId].map(team => ({
            id: team,
            organizationId: workspaceId,
            name: team,
            createdAt: now,
            updatedAt: now
          }))
        )

        for (const [userId, role] of [
          [ownerId, 'owner'],
          [otherId, 'member']
        ] as const) {
          yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
          yield* db
            .insert(members)
            .values({ id: `${userId}-member`, organizationId: workspaceId, userId, role, createdAt: now })
        }

        yield* (yield* SecretStore).set({
          workspaceId,
          teamId,
          name: 'TOKEN',
          value: Redacted.make(secretValue),
          actor: owner
        })

        const bytes = crypto.getRandomValues(new Uint8Array(64))
        const digest = digestSha256(bytes, 'hex')
        const packages = yield* KitStore
        yield* packages.uploadBundle({ bundle: bytes, digest })
        yield* packages.deploy({
          workspaceId,
          teamId,
          name: `@acme/${id}`,
          digest,
          declarations: {
            loops: [
              {
                id: loopId,
                title: loopId,
                input: { type: 'object' },
                output: {},
                agents: { writer: 'writer' },
                checkout: 'none',
                when: [],
                offers: [],
                capabilities: ['agent_work'],
                secrets: ['TOKEN']
              }
            ],
            agents: {}
          },
          protocolVersion: 1,
          provenance: { clean: true },
          expectedVersion: null,
          actor: owner
        })
      })
    )
  )

  afterAll(() => runtime.dispose())

  it.live('stores entries sent out of order once each, and reads them in pages oldest first per attempt', () =>
    Effect.gen(function* () {
      const admitted = yield* admit(ownerId)
      const first = yield* stepAttempt(admitted.id, 1)
      const second = yield* stepAttempt(admitted.id, 2)

      const append = (stepAttemptId: string, numbers: readonly number[]) =>
        transcripts(store =>
          store.append({
            stepAttemptId,
            entries: numbers.map(sequence => ({ sequence, event: message(`${stepAttemptId} said ${sequence}`) }))
          })
        )

      yield* append(first, [3, 1])
      yield* append(first, [2, 5, 4])
      yield* append(second, [1, 2])
      yield* transcripts(store =>
        store.append({ stepAttemptId: first, entries: [{ sequence: 2, event: message('a resend that differs') }] })
      )

      expect(yield* sequences(admitted.id, first, 2)).toEqual([[1, 2], [3, 4], [5]])
      expect(yield* sequences(admitted.id, second, 2)).toEqual([[1, 2]])

      const page = yield* transcripts(store => store.page({ runId: admitted.id, stepAttemptId: first, limit: 5 }))

      expect(page.items.map(entry => entry.event)).toEqual([1, 2, 3, 4, 5].map(n => message(`${first} said ${n}`)))
    })
  )

  it.live.each([{ kind: 'open_network_ignored', sandbox: 'vm' }, { kind: 'login_removed' }] satisfies AgentEvent[])(
    'says $kind once in a Run, whichever of its Steps say so first',
    event =>
      Effect.gen(function* () {
        const admitted = yield* admit(ownerId)
        const other = yield* admit(ownerId)
        const steps = [yield* stepAttempt(admitted.id, 1), yield* stepAttempt(admitted.id, 2)]
        const ofOther = yield* stepAttempt(other.id)

        const start = (stepAttemptId: string) =>
          transcripts(store =>
            store.append({
              stepAttemptId,
              entries: [
                { sequence: 1, event: { kind: 'lifecycle', state: 'started' } },
                { sequence: 2, event },
                { sequence: 3, event: message('starting') }
              ]
            })
          )

        const kinds = (runId: string, stepAttemptId: string) =>
          Effect.map(
            transcripts(store => store.page({ runId, stepAttemptId })),
            page => page.items.map(({ event }) => event.kind)
          )

        yield* Effect.forEach([...steps, ofOther], start, { concurrency: 'unbounded' })
        yield* start(steps[0] ?? '')

        const said = (yield* Effect.forEach(steps, step => kinds(admitted.id, step))).flat()

        expect(said.filter(kind => kind === event.kind)).toHaveLength(1)
        expect(said.filter(kind => kind === 'message')).toHaveLength(2)
        expect(yield* kinds(other.id, ofOther)).toEqual(['lifecycle', event.kind, 'message'])
      })
  )

  it.live('tells the owner of each Runner whose login was removed from a Run’s Transcripts, once, to revoke it', () =>
    Effect.gen(function* () {
      const admitted = yield* admit(ownerId)

      const steps = yield* Effect.forEach([ownerId, otherId], (userId, index) =>
        Effect.gen(function* () {
          const attemptId = yield* stepAttempt(admitted.id, index + 1)

          return { userId, attemptId, runnerId: yield* leasingRunner(userId, admitted.id, attemptId) }
        })
      )

      for (const { attemptId } of [...steps, ...steps])
        yield* transcripts(store =>
          store.append({ stepAttemptId: attemptId, entries: [{ sequence: 1, event: { kind: 'login_removed' } }] })
        )

      for (const { userId, runnerId } of steps) {
        const told = yield* db(db =>
          db
            .select({ recipient: notifications.recipientUserId, payload: notifications.payloadJson })
            .from(notifications)
            .where(eq(notifications.subjectId, runnerId))
        )

        expect(told).toEqual([
          {
            recipient: userId,
            payload: expect.objectContaining({
              problem: expect.stringContaining(admitted.id),
              fix: expect.stringMatching(/revoke/iu)
            })
          }
        ])
      }
    })
  )

  it.live('reads pages back from the newest entry, each oldest first, for a follower scrolling back', () =>
    Effect.gen(function* () {
      const admitted = yield* admit(ownerId)
      const attemptId = yield* stepAttempt(admitted.id)

      yield* transcripts(store =>
        store.append({
          stepAttemptId: attemptId,
          entries: [1, 2, 3, 4, 5, 6, 7].map(sequence => ({ sequence, event: message(`said ${sequence}`) }))
        })
      )

      const pages: number[][] = []
      let before: number | undefined = transcriptEnd

      while (before !== undefined) {
        const upTo = before

        const page: TranscriptPage = yield* transcripts(store =>
          store.page({ runId: admitted.id, stepAttemptId: attemptId, before: upTo, limit: 3 })
        )

        pages.push(page.items.map(entry => entry.sequence))
        before = page.previous
      }

      expect(pages).toEqual([[5, 6, 7], [2, 3, 4], [1]])
    })
  )

  it.live('stores an entry carrying a Secret with it redacted, and announces it without its content', () =>
    Effect.gen(function* () {
      const admitted = yield* admit(ownerId)
      const attemptId = yield* stepAttempt(admitted.id)
      const words = `pushing with ${secretValue} now`

      yield* transcripts(store =>
        store.append({
          stepAttemptId: attemptId,
          entries: [
            { sequence: 1, event: message(words) },
            {
              sequence: 2,
              event: { kind: 'tool_call', callId: 'call-1', name: 'Bash', arguments: { token: secretValue } }
            }
          ]
        })
      )

      const stored = yield* db(db =>
        db.select().from(transcriptEntries).where(eq(transcriptEntries.stepAttemptId, attemptId))
      )

      expect(encodeUnknownJsonStringSync(stored.map(({ createdAt: _createdAt, ...row }) => row))).not.toContain(
        secretValue
      )
      expect(stored.map(row => row.eventJson)).toEqual([
        message('pushing with [Secret TOKEN] now'),
        { kind: 'tool_call', callId: 'call-1', name: 'Bash', arguments: { token: '[Secret TOKEN]' } }
      ])

      const announced = yield* db(db =>
        db
          .select()
          .from(liveEvents)
          .where(
            and(eq(liveEvents.stepAttemptId, attemptId), eq(liveEvents.type, LiveEventTypes.RunTranscriptAppended))
          )
      )

      expect(announced.map(event => event.dataJson)).toEqual([
        {
          kind: 'run',
          operation: 'created',
          workspaceId,
          teamId,
          runId: admitted.id,
          stepAttemptId: attemptId,
          sequence: 2
        }
      ])

      const published = encodeUnknownJsonStringSync(
        announced.map(
          ({ createdAt: _createdAt, committedAt: _committed, commitPosition: _position, ...event }) => event
        )
      )

      expect(published).not.toContain(secretValue)
      expect(published).not.toContain('pushing with')
      expect(published).not.toContain('call-1')
    })
  )

  it.live('the lifecycle job deletes entries past retention, and deleting the Run deletes the rest', () =>
    Effect.gen(function* () {
      const admitted = yield* admit(ownerId)
      const attemptId = yield* stepAttempt(admitted.id)

      yield* transcripts(store =>
        store.append({
          stepAttemptId: attemptId,
          entries: [1, 2, 3].map(sequence => ({ sequence, event: message(`entry ${sequence}`) }))
        })
      )
      yield* db(db =>
        db
          .update(transcriptEntries)
          .set({ createdAt: toDate(wallClockMillis() - 31 * 24 * 60 * 60 * 1000) })
          .where(and(eq(transcriptEntries.stepAttemptId, attemptId), eq(transcriptEntries.sequence, 1)))
      )

      expect(yield* transcripts(store => store.setRetention(workspaceId, 30))).toEqual({ days: 30 })
      expect(yield* run(pruneExpiredTranscripts)).toBeGreaterThanOrEqual(1)
      expect(yield* sequences(admitted.id, attemptId, 10)).toEqual([[2, 3]])

      yield* transcripts(store => store.setRetention(workspaceId, null))
      yield* db(db => db.delete(runs).where(eq(runs.id, admitted.id)))

      expect(
        yield* db(db => db.select().from(transcriptEntries).where(eq(transcriptEntries.runId, admitted.id)))
      ).toEqual([])
    })
  )

  it.live('searches only the Transcripts whose repositories the person may read, and counts only those', () =>
    Effect.gen(function* () {
      const word = `flaky-${createId()}`
      const readable = yield* admit(ownerId)
      const unreadable = yield* admit(ownerId)
      yield* db(db => db.update(runs).set({ teamId: unreadableTeamId }).where(eq(runs.id, unreadable.id)))
      const readableAttempt = yield* stepAttempt(readable.id)
      const unreadableAttempt = yield* stepAttempt(unreadable.id, 1, unreadableTeamId)

      yield* transcripts(store =>
        store.append({
          stepAttemptId: readableAttempt,
          entries: [
            { sequence: 1, event: message('Reading the brief') },
            { sequence: 2, event: message(`The timing test is ${word} on CI`) },
            { sequence: 3, event: { kind: 'tool_result', callId: 'call-1', output: `1 failed: ${word}` } }
          ]
        })
      )
      yield* transcripts(store =>
        store.append({ stepAttemptId: unreadableAttempt, entries: [{ sequence: 1, event: message(`Also ${word}`) }] })
      )

      const asked: (string | undefined)[] = []

      const search = (may: (team: string | undefined) => boolean) =>
        transcripts(store =>
          store.search({
            workspaceId,
            query: ` ${word.toUpperCase()} `,
            readable: scope => Effect.sync(() => (asked.push(scope.teamId), may(scope.teamId)))
          })
        )

      expect(yield* search(team => team === teamId)).toEqual({
        total: 1,
        items: [
          {
            runId: readable.id,
            loop: loopId,
            stepAttemptId: readableAttempt,
            node: 'write-1',
            step: 'write',
            attempt: 1,
            agent: 'writer',
            ranAt: expect.any(String),
            sequence: 2,
            matches: 2,
            excerpt: `The timing test is ${word} on CI`
          }
        ]
      })
      expect(asked).toHaveLength(2)
      expect(asked).toEqual(expect.arrayContaining([teamId, unreadableTeamId]))
      expect(yield* search(() => false)).toEqual({ total: 0, items: [] })
    })
  )

  it.live('searches a teamless Run with no Task of a private Mission only for who may see that Mission', () =>
    Effect.gen(function* () {
      const word = `mission-only-${createId()}`
      const missionId = `${id}-private-mission`
      const admitted = yield* admit(ownerId)
      const attempt = yield* stepAttempt(admitted.id)

      yield* db(db =>
        Effect.gen(function* () {
          yield* db
            .insert(missions)
            .values({ id: missionId, workspaceId, name: 'Private', status: 'active', visibility: 'private' })

          // SAFETY: readers look only at the Run Context's Mission id.
          const context = { mission: { id: missionId } } as never

          yield* db.update(runs).set({ teamId: null, contextJson: context }).where(eq(runs.id, admitted.id))
        })
      )
      yield* transcripts(store =>
        store.append({ stepAttemptId: attempt, entries: [{ sequence: 1, event: message(`Planning ${word}`) }] })
      )

      const searchAs = (person: string) =>
        transcripts(store =>
          store
            .search({ workspaceId, query: word, readable: () => Effect.succeed(true) })
            .pipe(Effect.provideService(TeamReader, { person }))
        )

      expect(yield* searchAs(otherId)).toEqual({ total: 0, items: [] })

      yield* db(db => db.insert(missionMembers).values({ missionId, userId: otherId }))

      expect((yield* searchAs(otherId)).items.map(item => item.runId)).toEqual([admitted.id])
    })
  )

  it.live("erasing a person deletes their Run's Transcript and leaves their steer elsewhere reading removed", () =>
    Effect.gen(function* () {
      const theirs = yield* admit(ownerId)
      const others = yield* admit(otherId)
      const theirAttempt = yield* stepAttempt(theirs.id)
      const otherAttempt = yield* stepAttempt(others.id)
      const steerId = createId()

      yield* db(db =>
        db.insert(runMessages).values({
          id: steerId,
          workspaceId,
          teamId,
          rootRunId: others.id,
          senderJson: { actorType: 'human', actorId: ownerId },
          recipientJson: { kind: 'step_attempt', id: otherAttempt },
          type: 'instruction',
          streamKey: 'steer',
          sequence: 1,
          payloadJson: { type: 'instruction', instruction: 'Keep the API stable', authority: 'operator' },
          delivery: 'queued',
          idempotencyKey: steerId
        })
      )

      yield* transcripts(store =>
        store.append({ stepAttemptId: theirAttempt, entries: [{ sequence: 1, event: message('their Run') }] })
      )
      yield* db(db =>
        db.insert(questions).values({
          id: `${steerId}-question`,
          workspaceId,
          teamId,
          runId: others.id,
          stepKey: 'write',
          waitId: `${steerId}-wait`,
          prompt: 'Which branch?',
          stepAttemptId: otherAttempt,
          responderPolicyJson: { eligibleMemberIds: [ownerId], allowWorkspaceAdmins: true },
          status: 'answered',
          answerJson: {
            value: 'release/ada-private',
            answeredByUserId: ownerId,
            answeredAt: '2026-10-26T09:00:00.000Z',
            idempotencyKey: steerId
          }
        })
      )

      yield* transcripts(store =>
        store.append({
          stepAttemptId: otherAttempt,
          entries: [
            { sequence: 1, event: message('working') },
            { sequence: 2, event: { kind: 'steer', messageId: steerId, text: 'Keep the API stable' } },
            {
              sequence: 3,
              event: { kind: 'tool_call', callId: 'ask-1', name: 'kitman_ask', arguments: { prompt: 'Which branch?' } }
            },
            { sequence: 4, event: { kind: 'question', text: 'Which branch?' } }
          ]
        })
      )
      yield* transcripts(store =>
        store.append({
          stepAttemptId: otherAttempt,
          entries: [{ sequence: 5, event: { kind: 'tool_result', callId: 'ask-1', output: 'release/ada-private' } }]
        })
      )
      yield* transcripts(store =>
        store.append({
          stepAttemptId: otherAttempt,
          entries: [
            {
              sequence: 6,
              event: { kind: 'answer', callId: 'ask-1', questionId: `${steerId}-question`, text: 'release/ada-private' }
            }
          ]
        })
      )

      yield* transcripts(store => store.erasePerson(ownerId))

      expect(yield* sequences(theirs.id, theirAttempt, 10)).toEqual([[]])

      const left = yield* transcripts(store => store.page({ runId: others.id, stepAttemptId: otherAttempt }))

      expect(left.items.map(entry => entry.event)).toEqual([
        message('working'),
        { kind: 'steer', messageId: steerId, text: 'removed' },
        { kind: 'tool_call', callId: 'ask-1', name: 'kitman_ask', arguments: { prompt: 'Which branch?' } },
        { kind: 'question', text: 'Which branch?' },
        { kind: 'tool_result', callId: 'ask-1', output: 'removed' },
        { kind: 'answer', callId: 'ask-1', questionId: `${steerId}-question`, text: 'removed' }
      ])
      expect(
        yield* transcripts(store =>
          store.search({ workspaceId, query: 'ada-private', readable: () => Effect.succeed(true) })
        )
      ).toEqual({ total: 0, items: [] })
    })
  )

  it.live('erases the answer of the Question a person answered, whatever arrives first and however it is worded', () =>
    Effect.gen(function* () {
      const others = yield* admit(otherId)
      const attempt = yield* stepAttempt(others.id)

      const asked = (key: string, prompt: string, answeredByUserId: string, answeredAt: string) => ({
        id: `${attempt}-${key}`,
        workspaceId,
        teamId,
        runId: others.id,
        stepKey: 'write',
        waitId: `${attempt}-${key}-wait`,
        prompt,
        stepAttemptId: attempt,
        responderPolicyJson: { eligibleMemberIds: [ownerId, otherId], allowWorkspaceAdmins: true },
        status: 'answered' as const,
        answerJson: { value: 'yes', answeredByUserId, answeredAt, idempotencyKey: `${attempt}-${key}` }
      })

      yield* db(db =>
        db
          .insert(questions)
          .values([
            asked('deploy', 'Deploy now?', ownerId, '2026-10-26T09:00:00.000Z'),
            asked('merge', 'Merge it?', otherId, '2026-10-26T09:05:00.000Z')
          ])
      )

      const call = (sequence: number, key: string, prompt: string) => ({
        sequence,
        event: { kind: 'tool_call', callId: `ask-${key}`, name: 'kitman_ask', arguments: { prompt } } as const
      })

      const answer = (sequence: number, key: string) => [
        { sequence, event: { kind: 'tool_result', callId: `ask-${key}`, output: 'yes' } as const },
        {
          sequence: sequence + 1,
          event: { kind: 'answer', callId: `ask-${key}`, questionId: `${attempt}-${key}`, text: 'yes' } as const
        }
      ]

      const later = [call(1, 'deploy', 'Deploy now?'), ...answer(2, 'deploy'), call(4, 'merge', 'Merge it?')]

      yield* transcripts(store => store.append({ stepAttemptId: attempt, entries: answer(5, 'merge') }))
      yield* transcripts(store => store.append({ stepAttemptId: attempt, entries: later }))
      yield* transcripts(store => store.append({ stepAttemptId: attempt, entries: later }))
      yield* transcripts(store => store.erasePerson(ownerId))

      const left = yield* transcripts(store => store.page({ runId: others.id, stepAttemptId: attempt }))

      expect(left.items.map(entry => entry.event).filter(event => event.kind !== 'tool_call')).toEqual([
        { kind: 'tool_result', callId: 'ask-deploy', output: 'removed' },
        { kind: 'answer', callId: 'ask-deploy', questionId: `${attempt}-deploy`, text: 'removed' },
        { kind: 'tool_result', callId: 'ask-merge', output: 'yes' },
        { kind: 'answer', callId: 'ask-merge', questionId: `${attempt}-merge`, text: 'yes' }
      ])
    })
  )
})
